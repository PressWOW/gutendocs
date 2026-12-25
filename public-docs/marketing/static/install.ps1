# Gutendocs website installer for Windows PowerShell 5.1 and PowerShell 7+.
# Copyright (c) 2026 EVERYWOW AG (PressWOW).
# Dedicated to the public domain under CC0 1.0 Universal (CC0-1.0).
# See https://github.com/PressWOW/gutendocs/blob/main/LICENSE

& {
  function Main {
    $ErrorActionPreference = 'Stop'

    $RepoSlug = 'PressWOW/gutendocs'
    $RepoHttpsUrl = 'https://github.com/PressWOW/gutendocs.git'
    $CommitApiBase = 'https://api.github.com/repos/PressWOW/gutendocs/commits'
    $ArchiveBase = 'https://codeload.github.com/PressWOW/gutendocs/tar.gz'
    $PkgName = '@presswow/gutendocs'
    $ScriptUrl = 'https://gutendocs.com/install.ps1'
    $NodeMin = '24.18.0'
    $NpmMin = '11.16.0'
    $ShimNames = @('gutendocs', 'gutendocs.cmd', 'gutendocs.ps1')

    $script:PinnedSha = ''
    $script:TargetSha = ''
    $script:ReplaceShaEnv = ''
    $script:HasReplaceShaEnv = $false
    $script:UsedSessionPrefix = $false
    $script:InheritedSessionPrefix = $false
    $script:PersistedVerified = $false
    $script:FreshTerminalPolicyBlocked = $false
    $script:UserNpmrcPath = ''
    $script:WorkDir = ''
    $script:LockDir = ''
    $script:StateDir = ''
    $script:RecoveryDir = ''
    $script:JournalFile = ''
    $script:InMutation = $false

    function Test-Hex40 {
      param([string]$Value)
      if ($null -eq $Value) { return $false }
      return ($Value -cmatch '\A[0-9a-fA-F]{40}\z')
    }

    function Redact-Url {
      param([string]$UrlText)
      if ([string]::IsNullOrEmpty($UrlText)) { return '<empty>' }
      $redacted = [regex]::Replace($UrlText, '://[^/@\s]+@', '://[redacted]@')
      $redacted = [regex]::Replace($redacted, '([?&][^=&\s]*(?:token|key|pass|secret|auth)[^=&\s]*)=[^&\s]*', '$1=[redacted]', 'IgnoreCase')
      return $redacted
    }

    function Get-RetryCommand {
      if (-not [string]::IsNullOrEmpty($script:PinnedSha)) {
        return ('$env:GUTENDOCS_COMMIT = ''' + $script:PinnedSha + '''; irm ' + $ScriptUrl + ' | iex')
      }
      return ('irm ' + $ScriptUrl + ' | iex')
    }

    function Parse-StrictSemver {
      param(
        [string]$Raw,
        [bool]$RequireLeadingV = $false
      )
      if ([string]::IsNullOrEmpty($Raw)) { return $null }
      $trimmed = $Raw.Trim()
      $pattern = if ($RequireLeadingV) { '\Av(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\z' } else { '\A(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\z' }
      $m = [regex]::Match($trimmed, $pattern)
      if (-not $m.Success) { return $null }
      return [pscustomobject]@{
        Major = [int]$m.Groups[1].Value
        Minor = [int]$m.Groups[2].Value
        Patch = [int]$m.Groups[3].Value
        Text  = ($m.Groups[1].Value + '.' + $m.Groups[2].Value + '.' + $m.Groups[3].Value)
      }
    }

    function Compare-SemverGe {
      param($Ver, [int]$Maj, [int]$Min, [int]$Pat)
      if ($Ver.Major -gt $Maj) { return $true }
      if ($Ver.Major -lt $Maj) { return $false }
      if ($Ver.Minor -gt $Min) { return $true }
      if ($Ver.Minor -lt $Min) { return $false }
      return ($Ver.Patch -ge $Pat)
    }

    function Get-CanonicalPath {
      param([string]$InputPath)
      if ([string]::IsNullOrEmpty($InputPath)) { return '' }
      $clean = $InputPath.Trim().TrimEnd('\', '/')
      if ([string]::IsNullOrEmpty($clean)) { return $InputPath }
      try {
        $full = [System.IO.Path]::GetFullPath($clean)
      } catch {
        $full = $clean
      }
      try {
        if (Test-Path -LiteralPath $full) {
          $item = Get-Item -LiteralPath $full -Force -ErrorAction Stop
          if ($item.PSObject.Properties['Target'] -and $item.Target) {
            $targetVal = $item.Target
            if ($targetVal -is [array]) { $targetVal = $targetVal[0] }
            if (-not [string]::IsNullOrEmpty($targetVal)) {
              $parent = Split-Path -Parent $full
              $combined = if ([System.IO.Path]::IsPathRooted($targetVal)) { $targetVal } else { Join-Path $parent $targetVal }
              return [System.IO.Path]::GetFullPath($combined).TrimEnd('\', '/')
            }
          }
          return $item.FullName.TrimEnd('\', '/')
        }
      } catch {
        # Fall back to normalized full path when path does not yet exist.
      }
      return $full.TrimEnd('\', '/')
    }

    function Test-PathEqual {
      param([string]$PathA, [string]$PathB)
      $ca = Get-CanonicalPath $PathA
      $cb = Get-CanonicalPath $PathB
      return [string]::Equals($ca, $cb, [System.StringComparison]::OrdinalIgnoreCase)
    }

    function Test-IsReparsePoint {
      param([string]$TargetPath)
      if (-not (Test-Path -LiteralPath $TargetPath)) { return $false }
      try {
        $item = Get-Item -LiteralPath $TargetPath -Force -ErrorAction Stop
        return (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
      } catch {
        return $false
      }
    }

    function Test-PathInsideDirectory {
      param([string]$ChildPath, [string]$ParentDir)
      $child = (Get-CanonicalPath $ChildPath).TrimEnd('\', '/')
      $parent = (Get-CanonicalPath $ParentDir).TrimEnd('\', '/')
      if ([string]::IsNullOrEmpty($child) -or [string]::IsNullOrEmpty($parent)) { return $false }
      $prefix = $parent + [System.IO.Path]::DirectorySeparatorChar
      return $child.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)
    }

    function Test-EntryInsideDirectory {
      param([string]$EntryPath, [string]$ParentDir)
      if ([string]::IsNullOrEmpty($EntryPath) -or [string]::IsNullOrEmpty($ParentDir)) { return $false }
      $clean = $EntryPath.Trim().TrimEnd('\', '/')
      $leaf = Split-Path -Leaf $clean
      if ([string]::IsNullOrEmpty($leaf) -or $leaf -eq '.' -or $leaf -eq '..') { return $false }
      $entryParent = (Get-CanonicalPath (Split-Path -Parent $clean)).TrimEnd('\', '/')
      $parent = (Get-CanonicalPath $ParentDir).TrimEnd('\', '/')
      if ([string]::Equals($entryParent, $parent, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
      $prefix = $parent + [System.IO.Path]::DirectorySeparatorChar
      return $entryParent.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)
    }

    function Test-IsAdminUser {
      if ([System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT) {
        try {
          $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
          $principal = New-Object System.Security.Principal.WindowsPrincipal($identity)
          return $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
        } catch {
          # Fail closed if ordinary non-admin context cannot be verified on Windows.
          throw ('Unable to verify ordinary non-admin user context: ' + $_.Exception.Message)
        }
      }
      return $false
    }

    function Test-DirectoryWritableNoProbe {
      param([string]$TargetPath)
      if ([string]::IsNullOrEmpty($TargetPath)) { return $false }
      $cur = $TargetPath.TrimEnd('\', '/')
      while (-not [string]::IsNullOrEmpty($cur) -and -not (Test-Path -LiteralPath $cur)) {
        $parent = Split-Path -Parent $cur
        if ($parent -eq $cur) { break }
        $cur = $parent
      }
      if ([string]::IsNullOrEmpty($cur) -or -not (Test-Path -LiteralPath $cur -PathType Container)) {
        return $false
      }

      function Get-DirectoryAccessMasks {
        param(
          [string]$DirToCheck,
          [System.Collections.Generic.HashSet[string]]$Sids
        )
        $acl = Get-Acl -LiteralPath $DirToCheck -ErrorAction Stop
        $allow = [int]0
        $deny = [int]0
        foreach ($rule in $acl.Access) {
          if (($rule.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly) -ne 0) {
            continue
          }
          try {
            $ruleSid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
          } catch {
            continue
          }
          if (-not $Sids.Contains($ruleSid)) { continue }
          $rawRights = [int]$rule.FileSystemRights
          $mappedRights = $rawRights
          # Map Windows generic access mask bits to specific FileSystemRights.
          if (($rawRights -band 0x10000000) -ne 0) {
            $mappedRights = $mappedRights -bor [int][System.Security.AccessControl.FileSystemRights]::FullControl
          }
          if (($rawRights -band 0x40000000) -ne 0) {
            $mappedRights = $mappedRights -bor [int][System.Security.AccessControl.FileSystemRights]::CreateFiles -bor
                            [int][System.Security.AccessControl.FileSystemRights]::CreateDirectories -bor
                            [int][System.Security.AccessControl.FileSystemRights]::Write
          }
          if (($rawRights -band 0x20000000) -ne 0) {
            $mappedRights = $mappedRights -bor [int][System.Security.AccessControl.FileSystemRights]::Traverse -bor
                            [int][System.Security.AccessControl.FileSystemRights]::ExecuteFile
          }
          if ($rule.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Deny) {
            $deny = $deny -bor $mappedRights
          } elseif ($rule.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow) {
            $allow = $allow -bor $mappedRights
          }
        }
        return [pscustomobject]@{ Allow = $allow; Deny = $deny }
      }

      try {
        if ([System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT) {
          $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
          $sids = New-Object System.Collections.Generic.HashSet[string]
          [void]$sids.Add($identity.User.Value)
          foreach ($grp in $identity.Groups) {
            [void]$sids.Add($grp.Value)
          }

          # Check target directory: create, traverse, and delete/modify permissions required for npm install -g and recovery backups.
          $baseRights = [int]([System.Security.AccessControl.FileSystemRights]::CreateFiles -bor
                              [System.Security.AccessControl.FileSystemRights]::CreateDirectories -bor
                              [System.Security.AccessControl.FileSystemRights]::Traverse)
          $deleteRight = [int][System.Security.AccessControl.FileSystemRights]::Delete
          $deleteChildRight = [int][System.Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles
          $modifyRight = [int][System.Security.AccessControl.FileSystemRights]::Modify
          $curMasks = Get-DirectoryAccessMasks -DirToCheck $cur -Sids $sids
          if (($curMasks.Deny -band ($baseRights -bor $deleteRight)) -ne 0) { return $false }
          if (($curMasks.Allow -band $baseRights) -ne $baseRights) { return $false }
          $hasDeleteOrModify = (($curMasks.Allow -band ($deleteRight -bor $deleteChildRight)) -ne 0) -or
                               (($curMasks.Allow -band $modifyRight) -eq $modifyRight)
          if (-not $hasDeleteOrModify) { return $false }

          # Verify every ancestor directory allows Traverse without explicit Deny.
          $traverseInt = [int][System.Security.AccessControl.FileSystemRights]::Traverse
          $anc = Split-Path -Parent $cur
          while (-not [string]::IsNullOrEmpty($anc) -and $anc -ne $cur) {
            if (Test-Path -LiteralPath $anc -PathType Container) {
              $ancMasks = Get-DirectoryAccessMasks -DirToCheck $anc -Sids $sids
              if (($ancMasks.Deny -band $traverseInt) -ne 0) { return $false }
              if (($ancMasks.Allow -band $traverseInt) -ne $traverseInt) { return $false }
            }
            $nextAnc = Split-Path -Parent $anc
            if ($nextAnc -eq $anc) { break }
            $anc = $nextAnc
          }
          return $true
        }
        return $true
      } catch {
        return $false
      }
    }

    function Test-DirOnPath {
      param([string]$DirectoryPath)
      $wanted = Get-CanonicalPath $DirectoryPath
      $sep = [System.IO.Path]::PathSeparator
      foreach ($entry in ($env:Path -split [regex]::Escape([string]$sep))) {
        if ([string]::IsNullOrWhiteSpace($entry)) { continue }
        if (Test-PathEqual $entry $wanted) { return $true }
      }
      return $false
    }

    function Invoke-NativeWithEnv {
      param(
        [string]$Executable,
        [string[]]$Arguments,
        [hashtable]$EnvOverrides
      )
      $saved = @{}
      foreach ($k in $EnvOverrides.Keys) {
        if (Test-Path -LiteralPath ('Env:' + $k)) {
          $saved[$k] = (Get-Item -LiteralPath ('Env:' + $k)).Value
        } else {
          $saved[$k] = $null
        }
        Set-Item -LiteralPath ('Env:' + $k) -Value $EnvOverrides[$k]
      }
      $prevEap = $ErrorActionPreference
      try {
        # In Windows PowerShell 5.1, ErrorActionPreference Stop turns native stderr under 2>&1 into a terminating RemoteException.
        $ErrorActionPreference = 'Continue'
        $global:LASTEXITCODE = 0
        $out = & $Executable @Arguments 2>&1
        $code = if ($null -eq $LASTEXITCODE) { 0 } else { [int]$LASTEXITCODE }
        $stdoutLines = @()
        $stderrLines = @()
        $combinedLines = @()
        foreach ($item in $out) {
          if ($item -is [System.Management.Automation.ErrorRecord]) {
            if ($item.Exception -is [System.Management.Automation.PSSecurityException]) { throw $item.Exception }
            $errText = $item.ToString()
            $stderrLines += $errText
            $combinedLines += $errText
          } else {
            $outText = [string]$item
            $stdoutLines += $outText
            $combinedLines += $outText
          }
        }
        return [pscustomobject]@{
          ExitCode      = $code
          Output        = $stdoutLines
          StdoutLines   = $stdoutLines
          StderrLines   = $stderrLines
          CombinedLines = $combinedLines
        }
      } finally {
        $ErrorActionPreference = $prevEap
        foreach ($k in $saved.Keys) {
          if ($null -eq $saved[$k]) {
            Remove-Item -LiteralPath ('Env:' + $k) -ErrorAction SilentlyContinue
          } else {
            Set-Item -LiteralPath ('Env:' + $k) -Value $saved[$k]
          }
        }
      }
    }

    function Invoke-GitSafe {
      param([string]$GitExe, [string[]]$Arguments)
      $sshBlocker = if ([System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT) { 'cmd.exe /c exit 1' } else { '/bin/false' }
      return Invoke-NativeWithEnv -Executable $GitExe -Arguments $Arguments -EnvOverrides @{
        'GIT_TERMINAL_PROMPT' = '0'
        'GIT_SSH_COMMAND'     = $sshBlocker
      }
    }

    function Invoke-NpmProbe {
      param([string]$NpmExe, [string[]]$Arguments)
      return Invoke-NativeWithEnv -Executable $NpmExe -Arguments $Arguments -EnvOverrides @{
        'npm_config_update_notifier' = 'false'
        'npm_config_logs_max'        = '0'
        'npm_config_loglevel'        = 'silent'
      }
    }

    function Enable-Tls12 {
      try {
        $proto = [System.Net.ServicePointManager]::SecurityProtocol
        [System.Net.ServicePointManager]::SecurityProtocol = $proto -bor 3072
      } catch {
        # Ignore on platforms where .NET negotiates TLS automatically.
      }
    }

    function Invoke-HttpsRequest {
      param(
        [string]$Uri,
        [string]$Method = 'GET',
        [hashtable]$Headers = @{}
      )
      Enable-Tls12
      $params = @{
        Uri         = $Uri
        Method      = $Method
        TimeoutSec  = 30
        ErrorAction = 'Stop'
      }
      if ($Headers.Count -gt 0) {
        $params['Headers'] = $Headers
      }
      $cmd = Get-Command Invoke-WebRequest -ErrorAction Stop
      if ($cmd.Parameters.ContainsKey('UseBasicParsing')) {
        $params['UseBasicParsing'] = $true
      }
      return Invoke-WebRequest @params
    }

    function Test-HttpsReachable {
      param([string]$Uri)
      try {
        $resp = Invoke-HttpsRequest -Uri $Uri -Method 'HEAD'
        return ($resp.StatusCode -ge 200 -and $resp.StatusCode -lt 400)
      } catch {
        # Bounded 1-byte Range GET using HttpWebRequest so large archives are never buffered into memory.
        $webResp = $null
        try {
          Enable-Tls12
          $req = [System.Net.HttpWebRequest]::Create($Uri)
          $req.Method = 'GET'
          $req.Timeout = 30000
          $req.ReadWriteTimeout = 30000
          $req.UserAgent = 'gutendocs-installer'
          $req.AddRange(0, 0)
          $webResp = $req.GetResponse()
          $statusNum = [int]$webResp.StatusCode
          $stream = $webResp.GetResponseStream()
          if ($null -ne $stream) {
            $buf = New-Object byte[] 1
            [void]$stream.Read($buf, 0, 1)
            $stream.Dispose()
          }
          return ($statusNum -ge 200 -and $statusNum -lt 400)
        } catch {
          return $false
        } finally {
          if ($null -ne $webResp) {
            try { $webResp.Close() } catch {}
          }
        }
      }
    }

    function Test-InteractiveConsole {
      if (-not [string]::IsNullOrEmpty($env:CI) -and $env:CI -ne '0' -and $env:CI -ne 'false') {
        return $false
      }
      if (-not [Environment]::UserInteractive) {
        return $false
      }
      try {
        if ([Console]::IsInputRedirected -or [Console]::IsOutputRedirected) {
          return $false
        }
      } catch {
        return $false
      }
      return $true
    }

    function Prompt-YesNo {
      param([string]$Question)
      if (-not (Test-InteractiveConsole)) {
        return $false
      }
      try {
        [Console]::Write($Question + ' [y/N]: ')
        $answer = [Console]::ReadLine()
      } catch {
        return $false
      }
      if ($null -eq $answer) { return $false }
      $norm = $answer.Trim().ToLowerInvariant()
      return ($norm -eq 'y' -or $norm -eq 'yes')
    }

    function Test-NodeIsBunShim {
      param([string]$NodeExe)
      $resolved = Get-CanonicalPath $NodeExe
      $leaf = ([System.IO.Path]::GetFileNameWithoutExtension($resolved)).ToLowerInvariant()
      if ($leaf -eq 'bun' -or $leaf -eq 'bunx' -or $leaf.StartsWith('bun-')) {
        return $true
      }
      $vRes = Invoke-NativeWithEnv -Executable $NodeExe -Arguments @('-v') -EnvOverrides @{}
      $vText = ($vRes.CombinedLines -join ' ')
      if ($vText -match '(?i)bun') {
        return $true
      }
      $pRes = Invoke-NativeWithEnv -Executable $NodeExe -Arguments @('-p', "process.versions && process.versions.bun ? 'bun' : ''") -EnvOverrides @{}
      if ($pRes.ExitCode -eq 0 -and (($pRes.Output -join '').Trim() -eq 'bun')) {
        return $true
      }
      return $false
    }

    function Test-NpmNodeCompatibility {
      param($NodeSemver, $NpmSemver, [string]$NpmExe, [System.Collections.Generic.List[string]]$BlockerList)
      $expectedRange = ''
      if ($NpmSemver.Major -eq 11 -and $NpmSemver.Minor -ge 16 -and $NpmSemver.Minor -le 21) {
        $expectedRange = '^20.17.0 || >=22.9.0'
      } elseif ($NpmSemver.Major -eq 12 -and $NpmSemver.Minor -ge 0 -and $NpmSemver.Minor -le 2) {
        $expectedRange = '^22.22.2 || ^24.15.0 || >=26.0.0'
      } else {
        $BlockerList.Add(('npm ' + $NpmSemver.Text + ' is outside the reviewed npm-to-Node compatibility table (unknown engines.node range; failing closed).'))
        return $false
      }

      # Cross-check npm package.json engines.node when present beside the resolved npm binary.
      $npmReal = Get-CanonicalPath $NpmExe
      $npmDir = Split-Path -Parent $npmReal
      $candidatePkgs = @(
        (Join-Path $npmDir 'node_modules\npm\package.json'),
        (Join-Path $npmDir '..\package.json'),
        (Join-Path $npmDir '..\..\package.json')
      )
      foreach ($cand in $candidatePkgs) {
        if (Test-Path -LiteralPath $cand -PathType Leaf) {
          $rawManifest = ''
          try {
            $rawManifest = Get-Content -LiteralPath $cand -Raw -Encoding UTF8
          } catch {
            $BlockerList.Add(('npm ' + $NpmSemver.Text + ' manifest (' + $cand + ') could not be read. Failing closed.'))
            return $false
          }
          $parsed = $null
          try {
            $parsed = $rawManifest | ConvertFrom-Json
          } catch {
            if ($rawManifest -match '"name"\s*:\s*"npm"') {
              $BlockerList.Add(('npm ' + $NpmSemver.Text + ' manifest (' + $cand + ') is unparseable JSON. Failing closed.'))
              return $false
            }
            continue
          }
          if ($null -ne $parsed -and [string]$parsed.name -eq 'npm') {
            $manifestNode = ''
            if ($parsed.engines -and $parsed.engines.node) {
              $manifestNode = ([string]$parsed.engines.node).Trim()
            }
            if ([string]::IsNullOrEmpty($manifestNode)) {
              $BlockerList.Add(('npm ' + $NpmSemver.Text + ' manifest (' + $cand + ') has a missing or empty engines.node range. Failing closed.'))
              return $false
            }
            if ($manifestNode -ne $expectedRange) {
              $BlockerList.Add(('npm ' + $NpmSemver.Text + ' declares an unreviewed engines.node range (' + $manifestNode + '; expected ' + $expectedRange + '). Failing closed.'))
              return $false
            }
            break
          }
        }
      }

      if ($expectedRange -eq '^20.17.0 || >=22.9.0') {
        if (Compare-SemverGe $NodeSemver 24 18 0) { return $true }
      } elseif ($expectedRange -eq '^22.22.2 || ^24.15.0 || >=26.0.0') {
        if ($NodeSemver.Major -eq 24 -and $NodeSemver.Minor -ge 18) { return $true }
        if ($NodeSemver.Major -ge 26) { return $true }
      }

      $BlockerList.Add(('Node.js v' + $NodeSemver.Text + ' is incompatible with npm ' + $NpmSemver.Text + ' (npm requires ' + $expectedRange + '; Node 25 is excluded by npm 12.0-12.2).'))
      return $false
    }

    function Test-VerifiedPackageDir {
      param([string]$PkgDir)
      if (-not (Test-Path -LiteralPath $PkgDir -PathType Container)) { return $false }
      if (Test-IsReparsePoint $PkgDir) { return $false }
      if (Test-Path -LiteralPath (Join-Path $PkgDir '.git')) { return $false }
      $pkgJsonPath = Join-Path $PkgDir 'package.json'
      if (-not (Test-Path -LiteralPath $pkgJsonPath -PathType Leaf) -or (Test-IsReparsePoint $pkgJsonPath)) {
        return $false
      }
      try {
        $pkg = Get-Content -LiteralPath $pkgJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
      } catch {
        return $false
      }
      if ([string]$pkg.name -ne $PkgName) { return $false }
      if (-not $pkg.bin -or -not $pkg.bin.gutendocs) { return $false }
      $binTarget = ([string]$pkg.bin.gutendocs).Replace('\', '/')
      if ($binTarget -ne 'src/cli/index.js' -and $binTarget -ne './src/cli/index.js') { return $false }
      $cliEntry = Join-Path $PkgDir 'src\cli\index.js'
      if (-not (Test-Path -LiteralPath $cliEntry -PathType Leaf) -or (Test-IsReparsePoint $cliEntry)) {
        return $false
      }
      return $true
    }

    function Read-MarkerSha {
      param([string]$PkgDir)
      $marker = Join-Path $PkgDir 'src\cli\public-revision.txt'
      if (-not (Test-Path -LiteralPath $marker -PathType Leaf) -or (Test-IsReparsePoint $marker)) {
        return ''
      }
      try {
        $raw = (Get-Content -LiteralPath $marker -Raw -Encoding UTF8).Trim()
      } catch {
        return ''
      }
      if (-not (Test-Hex40 $raw)) { return '' }
      return $raw.ToLowerInvariant()
    }

    function Test-ShimTargetsPackage {
      param([string]$ShimPath)
      if (-not (Test-Path -LiteralPath $ShimPath -PathType Leaf)) { return $false }
      if (Test-IsReparsePoint $ShimPath) {
        $target = Get-CanonicalPath $ShimPath
        return ($target -match 'node_modules[\\/]@presswow[\\/]gutendocs[\\/]src[\\/]cli[\\/]index\.js$')
      }
      try {
        $text = Get-Content -LiteralPath $ShimPath -Raw -Encoding UTF8
      } catch {
        return $false
      }
      return ($text -match 'node_modules[\\/]@presswow[\\/]gutendocs[\\/]src[\\/]cli[\\/]index\.js')
    }

    function Write-NodeGuidance {
      param([bool]$BunDetected)
      $arch = if ($env:PROCESSOR_ARCHITECTURE -match 'ARM64') { 'arm64' } else { 'x64' }
      $nodeDir = Join-Path $env:LOCALAPPDATA 'Programs\nodejs'
      Write-Host ''
      Write-Host 'Node.js setup (official Windows ZIP, user-owned):'
      if ($BunDetected) {
        Write-Host ('  Gutendocs uses WordPress Playground and PHP-WASM, which require real Node.js >=' + $NodeMin + '.')
        Write-Host '  Bun alone cannot run this supported installation (do not use bun install -g).'
      }
      Write-Host ('  1. Download the official Node.js LTS Windows ZIP (>=' + $NodeMin + ' with compatible bundled npm) for win-' + $arch + ' from:')
      Write-Host '     https://nodejs.org/en/download'
      Write-Host '  2. Verify the published SHASUMS256.txt checksum for the downloaded ZIP.'
      Write-Host ('  3. Extract the archive so node.exe and npm.cmd live in: ' + $nodeDir)
      Write-Host ('  4. Add ' + $nodeDir + ' to your user Path environment variable and reopen PowerShell.')
    }

    function Write-GitGuidance {
      Write-Host ''
      Write-Host 'Git setup:'
      Write-Host '  1. Download Git for Windows from: https://git-scm.com/downloads'
      Write-Host '  2. Enable Git from the command line (Path integration) with HTTPS support (git-remote-https).'
      Write-Host '  3. Reopen PowerShell and verify git --version.'
    }

    function Resolve-UserNpmrcPath {
      param([string]$NpmExe)
      if (-not [string]::IsNullOrEmpty($script:UserNpmrcPath)) {
        return $script:UserNpmrcPath
      }
      $rc = ''
      if (-not [string]::IsNullOrEmpty($NpmExe)) {
        $res = Invoke-NpmProbe -NpmExe $NpmExe -Arguments @('config', 'get', 'userconfig')
        if ($res.ExitCode -eq 0) {
          $rc = (($res.Output | Select-Object -First 1) -as [string])
          if ($null -ne $rc) { $rc = $rc.Trim() }
        }
      }
      if ([string]::IsNullOrEmpty($rc) -or $rc -eq 'undefined' -or $rc -eq 'null') {
        $rc = if (-not [string]::IsNullOrEmpty($env:NPM_CONFIG_USERCONFIG)) { $env:NPM_CONFIG_USERCONFIG } else { Join-Path $env:USERPROFILE '.npmrc' }
      }
      $script:UserNpmrcPath = $rc
      return $rc
    }

    function Send-EnvironmentChangeBroadcast {
      try {
        if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) { return }
        if (-not ('GutendocsNativeEnvNotify' -as [type])) {
          Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class GutendocsNativeEnvNotify { [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult); }'
        }
        $result = [UIntPtr]::Zero
        [void][GutendocsNativeEnvNotify]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result)
      } catch {
        # Best-effort notification only; fresh terminals still read registry Environment on start.
      }
    }

    function Invoke-LauncherVersionCheck {
      param(
        [string]$ResolvedSource,
        [string]$LauncherCmdPath,
        [string]$ExpectedVer
      )
      $isPs1 = $ResolvedSource.EndsWith('.ps1', [System.StringComparison]::OrdinalIgnoreCase)
      try {
        $res = Invoke-NativeWithEnv -Executable $ResolvedSource -Arguments @('--version') -EnvOverrides @{}
        $line = (($res.Output | Select-Object -First 1) -as [string])
        if ($null -ne $line) { $line = $line.Trim() }
        return [pscustomobject]@{
          Ok            = ($res.ExitCode -eq 0 -and $line -eq $ExpectedVer)
          PolicyBlocked = $false
          Line          = $line
          ExitCode      = $res.ExitCode
        }
      } catch [System.Management.Automation.PSSecurityException] {
        if ($isPs1) {
          $cmdRes = Invoke-NativeWithEnv -Executable $LauncherCmdPath -Arguments @('--version') -EnvOverrides @{}
          $cmdLine = (($cmdRes.Output | Select-Object -First 1) -as [string])
          if ($null -ne $cmdLine) { $cmdLine = $cmdLine.Trim() }
          return [pscustomobject]@{
            Ok            = ($cmdRes.ExitCode -eq 0 -and $cmdLine -eq $ExpectedVer)
            PolicyBlocked = $true
            Line          = $cmdLine
            ExitCode      = $cmdRes.ExitCode
          }
        }
        throw
      }
    }

    function Write-PrefixManualSteps {
      param([string]$NpmExe = '')
      $userPrefix = Join-Path $env:LOCALAPPDATA 'npm'
      $rcPath = Resolve-UserNpmrcPath -NpmExe $NpmExe
      $retryCmd = Get-RetryCommand
      Write-Host ''
      Write-Host 'Manual user-local npm prefix setup (nothing has been installed yet; recommended for ordinary users):'
      Write-Host '  For this PowerShell session only:'
      Write-Host ('    $env:npm_config_prefix = "' + $userPrefix + '"')
      Write-Host '    $env:Path = "$env:npm_config_prefix;$env:Path"'
      Write-Host ('    ' + $retryCmd)
      Write-Host ''
      Write-Host ('  To persist across future terminals (user npmrc ' + $rcPath + ', manual):')
      Write-Host '    1. Set user npm prefix:'
      Write-Host ('         npm config set prefix "' + $userPrefix + '" --location=user')
      Write-Host ('    2. Add "' + $userPrefix + '" once to your Windows user Path environment variable.')
      Write-Host '    3. Open a fresh PowerShell terminal.'
      Write-Host '    4. Rerun the installer:'
      Write-Host ('         ' + $retryCmd)
      Write-Host '    5. Then verify:'
      Write-Host '         gutendocs --version'
      Write-Host '         gutendocs init my-docs'
      Write-Host '  To restore your previous npm prefix later:'
      Write-Host '    npm config delete prefix --location=user'
    }

    function Write-RetryFooter {
      Write-Host ''
      Write-Host 'Verify prerequisites in a fresh PowerShell terminal:'
      Write-Host '  node -v; npm -v; git --version'
      Write-Host 'Then retry safely:'
      Write-Host ('  ' + (Get-RetryCommand))
    }

    function Get-CurrentPowerShellHost {
      $isCore = ($PSVersionTable.PSObject.Properties['PSEdition'] -and $PSVersionTable.PSEdition -eq 'Core')
      if ($isCore) {
        $c = Get-Command pwsh -ErrorAction SilentlyContinue
        if ($null -ne $c) { return $c.Source }
      } else {
        $c = Get-Command powershell.exe -ErrorAction SilentlyContinue
        if ($null -ne $c) { return $c.Source }
      }
      $fallback = Get-Command pwsh -ErrorAction SilentlyContinue
      if ($null -ne $fallback) { return $fallback.Source }
      $fallback2 = Get-Command powershell.exe -ErrorAction SilentlyContinue
      if ($null -ne $fallback2) { return $fallback2.Source }
      return ''
    }

    function Test-FreshTerminalResolution {
      param(
        [string]$ExpectedPrefix,
        [string]$ExpectedLauncherCmd,
        [string]$ExpectedLauncherPs1,
        [string]$ExpectedVer,
        [string]$NpmExe
      )
      $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
      $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
      $parts = @()
      if (-not [string]::IsNullOrEmpty($machinePath)) { $parts += [Environment]::ExpandEnvironmentVariables($machinePath) }
      if (-not [string]::IsNullOrEmpty($userPath)) { $parts += [Environment]::ExpandEnvironmentVariables($userPath) }
      $freshPath = ($parts -join [System.IO.Path]::PathSeparator)
      if ([string]::IsNullOrEmpty($freshPath)) { return $false }

      # 1. Verify persisted user npmrc prefix without session npm_config_prefix/NPM_CONFIG_PREFIX overrides.
      $savedLower = $null
      $hadLower = Test-Path -LiteralPath 'Env:npm_config_prefix'
      if ($hadLower) { $savedLower = $env:npm_config_prefix; Remove-Item -LiteralPath 'Env:npm_config_prefix' -ErrorAction SilentlyContinue }
      $savedUpper = $null
      $hadUpper = Test-Path -LiteralPath 'Env:NPM_CONFIG_PREFIX'
      if ($hadUpper) { $savedUpper = $env:NPM_CONFIG_PREFIX; Remove-Item -LiteralPath 'Env:NPM_CONFIG_PREFIX' -ErrorAction SilentlyContinue }
      try {
        $prefCheck = Invoke-NpmProbe -NpmExe $NpmExe -Arguments @('prefix', '-g')
        $persistedPrefix = (($prefCheck.Output | Select-Object -First 1) -as [string])
        if ($prefCheck.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($persistedPrefix) -or -not (Test-PathEqual $persistedPrefix $ExpectedPrefix)) {
          return $false
        }
      } finally {
        if ($hadLower) { $env:npm_config_prefix = $savedLower }
        if ($hadUpper) { $env:NPM_CONFIG_PREFIX = $savedUpper }
      }

      # 2. Verify fresh child PowerShell resolution matching the current PowerShell host edition.
      $script:FreshTerminalPolicyBlocked = $false
      $psHostSource = Get-CurrentPowerShellHost
      if ([string]::IsNullOrEmpty($psHostSource)) { return $false }

      $probeScript = '$ErrorActionPreference = ''Stop''; Remove-Item Env:npm_config_prefix -ErrorAction SilentlyContinue; Remove-Item Env:NPM_CONFIG_PREFIX -ErrorAction SilentlyContinue; $c = Get-Command gutendocs -ErrorAction SilentlyContinue; if ($null -eq $c) { exit 2 }; Write-Output ("GD_FRESH_BIN=" + $c.Source); try { $v = & $c.Source --version; if ($LASTEXITCODE -ne 0) { exit 3 }; Write-Output ("GD_FRESH_VER=" + $v) } catch [System.Management.Automation.PSSecurityException] { if (-not $c.Source.EndsWith(".ps1", [System.StringComparison]::OrdinalIgnoreCase)) { exit 4 }; $cmd = Join-Path (Split-Path -Parent $c.Source) "gutendocs.cmd"; if (-not (Test-Path -LiteralPath $cmd -PathType Leaf)) { exit 4 }; Write-Output "GD_FRESH_POLICY_BLOCKED=1"; Write-Output ("GD_FRESH_CMD=" + $cmd); $v = & $cmd --version; if ($LASTEXITCODE -ne 0) { exit 5 }; Write-Output ("GD_FRESH_VER=" + $v) }'
      $freshRes = Invoke-NativeWithEnv -Executable $psHostSource -Arguments @('-NoProfile', '-Command', $probeScript) -EnvOverrides @{
        'Path'              = $freshPath
        'npm_config_prefix' = ''
        'NPM_CONFIG_PREFIX' = ''
      }
      if ($freshRes.ExitCode -ne 0) { return $false }
      $freshBin = ''
      $freshCmd = ''
      $freshVer = ''
      $freshPolicyBlocked = $false
      foreach ($ln in $freshRes.Output) {
        if ($ln.StartsWith('GD_FRESH_BIN=')) { $freshBin = $ln.Substring(13).Trim() }
        if ($ln.StartsWith('GD_FRESH_CMD=')) { $freshCmd = $ln.Substring(13).Trim() }
        if ($ln.StartsWith('GD_FRESH_VER=')) { $freshVer = $ln.Substring(13).Trim() }
        if ($ln.Trim() -eq 'GD_FRESH_POLICY_BLOCKED=1') { $freshPolicyBlocked = $true }
      }
      if ([string]::IsNullOrEmpty($freshBin) -or [string]::IsNullOrEmpty($freshVer)) { return $false }
      if (-not ((Test-PathEqual $freshBin $ExpectedLauncherCmd) -or (Test-PathEqual $freshBin $ExpectedLauncherPs1))) {
        return $false
      }
      if ($freshPolicyBlocked -and (-not (Test-PathEqual $freshCmd $ExpectedLauncherCmd))) {
        return $false
      }
      if ($freshVer -ne $ExpectedVer) { return $false }
      $script:FreshTerminalPolicyBlocked = $freshPolicyBlocked
      return $true
    }

    function Invoke-OfferPersistentPrefix {
      param(
        [string]$PrefixDir,
        [string]$LauncherCmdPath,
        [string]$ExpectedVer,
        [string]$NpmExe
      )
      $script:PersistedVerified = $false
      $script:FreshTerminalPolicyBlocked = $false
      $launcherPs1Path = Join-Path $PrefixDir 'gutendocs.ps1'
      $rcPath = Resolve-UserNpmrcPath -NpmExe $NpmExe

      Write-Host ''
      Write-Host ('Session-only prefix used (' + $PrefixDir + '). Without persistent setup, fresh terminals will not find gutendocs.')
      Write-Host 'To make gutendocs available in fresh terminals, this installer can apply these exact user-local changes:'
      Write-Host ('  1. User npm config (' + $rcPath + '): npm config set prefix "' + $PrefixDir + '" --location=user')
      Write-Host ('  2. Windows User Path registry value (HKCU:\Environment\Path): append "' + $PrefixDir + '" once (preserving existing entries and %VAR% expansions).')
      Write-Host ('  Undo later: npm config delete prefix --location=user and remove "' + $PrefixDir + '" from User Path.')

      if (Prompt-YesNo ('Apply these user-local prefix and User Path changes and verify in a fresh PowerShell session?')) {
        $persistOk = $true
        $envKey = $null
        $rawUserPath = ''
        $valueKind = [Microsoft.Win32.RegistryValueKind]::ExpandString
        $alreadyOnUserPath = $false
        $newUserPath = ''

        try {
          # Pre-open HKCU\Environment writable BEFORE mutating user npmrc so a registry failure never leaves partial state.
          try {
            $envKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
            if ($null -eq $envKey) {
              throw 'Could not open HKCU\Environment registry key.'
            }
            $rawUserPath = [string]$envKey.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
            if ($null -ne $envKey.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)) {
              $valueKind = $envKey.GetValueKind('Path')
            }
            $sep = [System.IO.Path]::PathSeparator
            $entries = @()
            if (-not [string]::IsNullOrEmpty($rawUserPath)) {
              $entries = @($rawUserPath -split [regex]::Escape([string]$sep) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
            }
            foreach ($e in $entries) {
              $expandedEntry = [Environment]::ExpandEnvironmentVariables($e)
              if (Test-PathEqual $expandedEntry $PrefixDir) {
                $alreadyOnUserPath = $true
                break
              }
            }
            if (-not $alreadyOnUserPath) {
              $newUserPath = if ([string]::IsNullOrEmpty($rawUserPath)) {
                $PrefixDir
              } elseif ($rawUserPath.EndsWith([string]$sep)) {
                $rawUserPath + $PrefixDir
              } else {
                $rawUserPath + [string]$sep + $PrefixDir
              }
            }
          } catch {
            Write-Error ('Cannot open Windows User Path registry key for writing (user npmrc was not modified): ' + $_.Exception.Message) -ErrorAction Continue
            $persistOk = $false
          }

          $rcExisted = $false
          $rcBackupBytes = $null
          $npmrcMutated = $false
          if ($persistOk) {
            if (Test-Path -LiteralPath $rcPath -PathType Leaf) {
              $rcExisted = $true
              $rcBackupBytes = [System.IO.File]::ReadAllBytes($rcPath)
            }
            $savedLower = $null
            $hadLower = Test-Path -LiteralPath 'Env:npm_config_prefix'
            if ($hadLower) { $savedLower = $env:npm_config_prefix; Remove-Item -LiteralPath 'Env:npm_config_prefix' -ErrorAction SilentlyContinue }
            $savedUpper = $null
            $hadUpper = Test-Path -LiteralPath 'Env:NPM_CONFIG_PREFIX'
            if ($hadUpper) { $savedUpper = $env:NPM_CONFIG_PREFIX; Remove-Item -LiteralPath 'Env:NPM_CONFIG_PREFIX' -ErrorAction SilentlyContinue }
            try {
              $cfgRes = Invoke-NativeWithEnv -Executable $NpmExe -Arguments @('config', 'set', 'prefix', $PrefixDir, '--location=user') -EnvOverrides @{
                'npm_config_update_notifier' = 'false'
                'npm_config_logs_max'        = '0'
              }
              if ($cfgRes.ExitCode -ne 0) {
                Write-Error 'Failed to save user npm prefix via npm config set prefix --location=user.' -ErrorAction Continue
                $persistOk = $false
              } else {
                $npmrcMutated = $true
              }
            } finally {
              if ($hadLower) { $env:npm_config_prefix = $savedLower }
              if ($hadUpper) { $env:NPM_CONFIG_PREFIX = $savedUpper }
            }
          }

          if ($persistOk -and (-not $alreadyOnUserPath)) {
            try {
              $envKey.SetValue('Path', $newUserPath, $valueKind)
              Send-EnvironmentChangeBroadcast
            } catch {
              Write-Error ('Failed to update Windows User Path: ' + $_.Exception.Message) -ErrorAction Continue
              $persistOk = $false
              if ($npmrcMutated) {
                try {
                  if ($rcExisted) {
                    [System.IO.File]::WriteAllBytes($rcPath, $rcBackupBytes)
                  } elseif (Test-Path -LiteralPath $rcPath -PathType Leaf) {
                    Remove-Item -LiteralPath $rcPath -Force -ErrorAction Stop
                  }
                } catch {
                  Write-Error ('Could not restore ' + $rcPath + '. Undo manually with: npm config delete prefix --location=user') -ErrorAction Continue
                }
              }
            }
          }
        } finally {
          if ($null -ne $envKey) { $envKey.Close() }
        }

        if ($persistOk -and (Test-FreshTerminalResolution -ExpectedPrefix $PrefixDir -ExpectedLauncherCmd $LauncherCmdPath -ExpectedLauncherPs1 $launcherPs1Path -ExpectedVer $ExpectedVer -NpmExe $NpmExe)) {
          $script:PersistedVerified = $true
          return
        }
        Write-Error 'Fresh-terminal verification did not confirm persistent resolution with User Path.' -ErrorAction Continue
      }
    }

    function Write-SessionOnlyRemainingSteps {
      param(
        [string]$PrefixDir,
        [string]$LauncherCmdPath,
        [string]$VerLine,
        [string]$NpmExe = ''
      )
      $rcPath = Resolve-UserNpmrcPath -NpmExe $NpmExe
      Write-Host ''
      Write-Host ('Session-only installation verified in ' + $PrefixDir + ': ' + $VerLine)
      Write-Host ('Launcher: ' + $LauncherCmdPath)
      Write-Host ('Verification scope: current shell Path only (user npmrc: ' + $rcPath + ').')
      Write-Host 'Status: NOT verified for fresh terminals (user npmrc / Windows User Path not verified).'
      Write-Host ''
      Write-Host 'Remaining manual steps required before gutendocs works in a fresh terminal:'
      Write-Host ('  1. npm config set prefix "' + $PrefixDir + '" --location=user')
      Write-Host ('  2. Add "' + $PrefixDir + '" once to your Windows User Path environment variable.')
      Write-Host '  3. Open a fresh PowerShell terminal and verify:'
      Write-Host '       gutendocs --version'
      Write-Host '  4. Then start your first project:'
      Write-Host '       gutendocs init my-docs'
    }

    function Write-VerifiedReceipt {
      param(
        [string]$PrefixDir,
        [string]$LauncherCmdPath,
        [string]$VerLine,
        [string]$NpmExe,
        [bool]$AlreadyInstalled = $false,
        [bool]$Ps1PolicyBlocked = $false
      )
      if ($Ps1PolicyBlocked) {
        Write-Host ''
        Write-Host 'Note: Windows PowerShell script execution policy blocked running gutendocs.ps1 directly.'
        Write-Host ('Verified gutendocs.cmd instead: ' + $VerLine)
        Write-Host 'You can run gutendocs.cmd directly without changing PowerShell policy, or review Windows PowerShell script policy documentation manually.'
      }

      if ($script:UsedSessionPrefix) {
        Invoke-OfferPersistentPrefix -PrefixDir $PrefixDir -LauncherCmdPath $LauncherCmdPath -ExpectedVer $VerLine -NpmExe $NpmExe
        if ($script:PersistedVerified) {
          if ($AlreadyInstalled) {
            Write-Host 'Gutendocs is already installed and verified at the requested revision.'
          }
          Write-Host ('Installed Gutendocs: ' + $VerLine)
          Write-Host ('Launcher: ' + $LauncherCmdPath)
          Write-Host 'Verification scope: fresh terminal (Windows User Path)'
          Write-Host ('Fresh-terminal verification passed (Windows User Path): ' + $VerLine)
          if ($script:FreshTerminalPolicyBlocked) {
            Write-Host 'Note: In a fresh PowerShell terminal, Windows PowerShell execution policy blocked gutendocs.ps1; verified gutendocs.cmd on Windows User Path instead.'
            if (-not $Ps1PolicyBlocked) {
              Write-Host 'You can run gutendocs.cmd directly without changing PowerShell policy, or review Windows PowerShell script policy documentation manually.'
            }
          }
          Write-Host ''
          Write-Host 'Next step:'
          Write-Host '  gutendocs init my-docs'
        } else {
          if ($AlreadyInstalled) {
            Write-Host 'Gutendocs is already installed at the requested revision in this session prefix only (not yet configured for fresh terminals).'
          }
          Write-SessionOnlyRemainingSteps -PrefixDir $PrefixDir -LauncherCmdPath $LauncherCmdPath -VerLine $VerLine -NpmExe $NpmExe
        }
        return
      }

      if ($script:InheritedSessionPrefix) {
        $persistedMatches = $false
        $savedLower = $null
        $hadLower = Test-Path -LiteralPath 'Env:npm_config_prefix'
        if ($hadLower) { $savedLower = $env:npm_config_prefix; Remove-Item -LiteralPath 'Env:npm_config_prefix' -ErrorAction SilentlyContinue }
        $savedUpper = $null
        $hadUpper = Test-Path -LiteralPath 'Env:NPM_CONFIG_PREFIX'
        if ($hadUpper) { $savedUpper = $env:NPM_CONFIG_PREFIX; Remove-Item -LiteralPath 'Env:NPM_CONFIG_PREFIX' -ErrorAction SilentlyContinue }
        try {
          $prefRes = Invoke-NpmProbe -NpmExe $NpmExe -Arguments @('prefix', '-g')
          $pLine = (($prefRes.Output | Select-Object -First 1) -as [string])
          if ($prefRes.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($pLine) -and (Test-PathEqual $pLine $PrefixDir)) {
            $persistedMatches = $true
          }
        } finally {
          if ($hadLower) { $env:npm_config_prefix = $savedLower }
          if ($hadUpper) { $env:NPM_CONFIG_PREFIX = $savedUpper }
        }
        if (-not $persistedMatches) {
          if ($AlreadyInstalled) {
            Write-Host 'Gutendocs is already installed at the requested revision in this session prefix only (not yet configured for fresh terminals).'
          }
          Write-SessionOnlyRemainingSteps -PrefixDir $PrefixDir -LauncherCmdPath $LauncherCmdPath -VerLine $VerLine -NpmExe $NpmExe
          return
        }
      }

      if ($AlreadyInstalled) {
        Write-Host 'Gutendocs is already installed and verified at the requested revision.'
      }
      Write-Host ('Installed Gutendocs: ' + $VerLine)
      Write-Host ('Launcher: ' + $LauncherCmdPath)
      Write-Host 'Verification scope: current shell Path'
      Write-Host ''
      Write-Host 'Next step:'
      Write-Host '  gutendocs init my-docs'
    }

    function Remove-FailedFreshInstall {
      param(
        [string]$PrefixDir,
        [string]$ScopePath,
        [string]$PkgPath
      )
      foreach ($sn in $ShimNames) {
        $shimDest = Join-Path $PrefixDir $sn
        if (Test-Path -LiteralPath $shimDest) {
          if (Test-ShimTargetsPackage $shimDest) {
            Remove-Item -LiteralPath $shimDest -Force -ErrorAction SilentlyContinue
          } else {
            Write-Error ('Preserving unrecognized launcher shim at ' + $shimDest + ' after failed fresh install.') -ErrorAction Continue
          }
        }
      }

      if (Test-Path -LiteralPath $PkgPath) {
        $provenFresh = (Test-VerifiedPackageDir $PkgPath)
        if (-not $provenFresh -and (Test-Path -LiteralPath $PkgPath -PathType Container) -and -not (Test-IsReparsePoint $PkgPath) -and -not (Test-Path -LiteralPath (Join-Path $PkgPath '.git'))) {
          $pj = Join-Path $PkgPath 'package.json'
          if (-not (Test-Path -LiteralPath $pj)) {
            $provenFresh = $true
          } elseif (-not (Test-IsReparsePoint $pj)) {
            try {
              $parsedPj = Get-Content -LiteralPath $pj -Raw -Encoding UTF8 | ConvertFrom-Json
              if ([string]$parsedPj.name -eq $PkgName) { $provenFresh = $true }
            } catch {
              $provenFresh = $false
            }
          }
        }
        if ($provenFresh) {
          Remove-Item -LiteralPath $PkgPath -Recurse -Force -ErrorAction SilentlyContinue
          if (-not [string]::IsNullOrEmpty($ScopePath) -and (Test-Path -LiteralPath $ScopePath -PathType Container)) {
            $leftover = Get-ChildItem -LiteralPath $ScopePath -Force -ErrorAction SilentlyContinue
            if (-not $leftover -or $leftover.Count -eq 0) {
              Remove-Item -LiteralPath $ScopePath -Force -ErrorAction SilentlyContinue
            }
          }
        } else {
          Write-Error ('Preserving unrecognized package entry at ' + $PkgPath + ' after failed fresh install.') -ErrorAction Continue
        }
      }
    }

    function Release-LockAndWorkDir {
      if (-not [string]::IsNullOrEmpty($script:WorkDir) -and (Test-Path -LiteralPath $script:WorkDir)) {
        Remove-Item -LiteralPath $script:WorkDir -Recurse -Force -ErrorAction SilentlyContinue
        $script:WorkDir = ''
      }
      if (-not [string]::IsNullOrEmpty($script:LockDir) -and (Test-Path -LiteralPath $script:LockDir)) {
        Remove-Item -LiteralPath $script:LockDir -Recurse -Force -ErrorAction SilentlyContinue
        $script:LockDir = ''
      }
      if (-not [string]::IsNullOrEmpty($script:StateDir) -and (Test-Path -LiteralPath $script:StateDir)) {
        $remaining = Get-ChildItem -LiteralPath $script:StateDir -Force -ErrorAction SilentlyContinue
        if (-not $remaining -or $remaining.Count -eq 0) {
          Remove-Item -LiteralPath $script:StateDir -Force -ErrorAction SilentlyContinue
        }
      }
    }

    function Restore-FromRecoveryJournal {
      param(
        [string]$JournalPath,
        [string]$RecDir,
        [string]$ExpectedPrefixDir = '',
        [string]$ExpectedPkgDir = ''
      )
      try {
        $journal = Get-Content -LiteralPath $JournalPath -Raw -Encoding UTF8 | ConvertFrom-Json
      } catch {
        Write-Error ('Recovery journal is unreadable. Keeping backup intact at ' + $RecDir + ' for manual recovery.') -ErrorAction Continue
        return $false
      }

      if (-not (Test-Hex40 ([string]$journal.oldSha)) -or [string]::IsNullOrEmpty([string]$journal.pkgDir) -or [string]::IsNullOrEmpty([string]$journal.backupPkg) -or [string]::IsNullOrEmpty([string]$journal.prefixDir)) {
        Write-Error ('Recovery journal is incomplete. Keeping backup intact at ' + $RecDir + ' for manual recovery.') -ErrorAction Continue
        return $false
      }
      if (-not (Test-PathInsideDirectory ([string]$journal.backupPkg) $RecDir)) {
        Write-Error ('Backup package path is outside recovery directory. Keeping backup intact at ' + $RecDir + ' for manual recovery.') -ErrorAction Continue
        return $false
      }
      if (-not [string]::IsNullOrEmpty($ExpectedPrefixDir) -and -not (Test-PathEqual ([string]$journal.prefixDir) $ExpectedPrefixDir)) {
        Write-Error ('Journal prefix does not match active prefix. Keeping backup intact at ' + $RecDir + ' for manual recovery.') -ErrorAction Continue
        return $false
      }
      if (-not [string]::IsNullOrEmpty($ExpectedPkgDir) -and -not (Test-PathEqual ([string]$journal.pkgDir) $ExpectedPkgDir)) {
        Write-Error ('Journal package path does not match active prefix package. Keeping backup intact at ' + $RecDir + ' for manual recovery.') -ErrorAction Continue
        return $false
      }

      $hasBakPkg = Test-Path -LiteralPath ([string]$journal.backupPkg)
      if ($hasBakPkg) {
        if (-not (Test-VerifiedPackageDir ([string]$journal.backupPkg))) {
          Write-Error ('Backup package ownership is ambiguous. Keeping backup intact at ' + $RecDir + ' for manual recovery.') -ErrorAction Continue
          return $false
        }
        if ((Read-MarkerSha ([string]$journal.backupPkg)) -ne ([string]$journal.oldSha)) {
          Write-Error ('Backup revision does not match journal. Keeping backup intact at ' + $RecDir + ' for manual recovery.') -ErrorAction Continue
          return $false
        }
      }

      $savedShimsList = @($journal.savedShims)
      $backedUpShimNames = New-Object System.Collections.Generic.HashSet[string]([System.StringComparer]::OrdinalIgnoreCase)
      foreach ($shimEntry in $savedShimsList) {
        $bakPath = [string]$shimEntry.backup
        if (-not (Test-EntryInsideDirectory $bakPath $RecDir)) {
          Write-Error ('Backup shim path is outside recovery directory. Keeping backup intact at ' + $RecDir + ' for manual recovery.') -ErrorAction Continue
          return $false
        }
        if (Test-Path -LiteralPath $bakPath) {
          [void]$backedUpShimNames.Add([string]$shimEntry.name)
        }
      }

      # Isolate ONLY proven new shims when a backup for that shim exists; preserve untouched original shims from partial moves.
      $prefixDir = [string]$journal.prefixDir
      foreach ($shimName in $ShimNames) {
        $shimDest = Join-Path $prefixDir $shimName
        if (Test-Path -LiteralPath $shimDest) {
          if ($backedUpShimNames.Contains($shimName)) {
            if (Test-ShimTargetsPackage $shimDest) {
              $isoShim = Join-Path $RecDir ('failed-' + $shimName)
              if (Test-Path -LiteralPath $isoShim) { Remove-Item -LiteralPath $isoShim -Force -ErrorAction SilentlyContinue }
              Move-Item -LiteralPath $shimDest -Destination $isoShim -Force
            } else {
              Write-Error ('Ambiguous ownership at ' + $shimDest + '. Keeping backup intact at ' + $RecDir + ' for manual recovery.') -ErrorAction Continue
              return $false
            }
          } else {
            if (-not (Test-ShimTargetsPackage $shimDest)) {
              Write-Error ('Ambiguous shim ownership at ' + $shimDest + ' without backup. Keeping recovery directory at ' + $RecDir + ' for manual recovery.') -ErrorAction Continue
              return $false
            }
          }
        }
      }

      # Isolate package directory ONLY when backupPkg exists; if absent (interrupted mid-move), verify untouched original matches oldSha.
      $pkgDest = [string]$journal.pkgDir
      if (Test-Path -LiteralPath $pkgDest) {
        if ($hasBakPkg) {
          $provenNew = (Test-VerifiedPackageDir $pkgDest)
          if (-not $provenNew -and (Test-Path -LiteralPath $pkgDest -PathType Container) -and -not (Test-IsReparsePoint $pkgDest) -and -not (Test-Path -LiteralPath (Join-Path $pkgDest '.git'))) {
            $pj = Join-Path $pkgDest 'package.json'
            if (-not (Test-Path -LiteralPath $pj)) {
              $provenNew = $true
            } else {
              try {
                $parsedPj = Get-Content -LiteralPath $pj -Raw -Encoding UTF8 | ConvertFrom-Json
                if ([string]$parsedPj.name -eq $PkgName) { $provenNew = $true }
              } catch {
                $provenNew = $false
              }
            }
          }
          if ($provenNew) {
            $isoPkg = Join-Path $RecDir 'failed-package'
            if (Test-Path -LiteralPath $isoPkg) { Remove-Item -LiteralPath $isoPkg -Recurse -Force -ErrorAction SilentlyContinue }
            Move-Item -LiteralPath $pkgDest -Destination $isoPkg -Force
          } else {
            Write-Error ('Ambiguous ownership at ' + $pkgDest + '. Keeping backup intact at ' + $RecDir + ' for manual recovery.') -ErrorAction Continue
            return $false
          }
        } else {
          if (-not (Test-VerifiedPackageDir $pkgDest) -or (Read-MarkerSha $pkgDest) -ne ([string]$journal.oldSha)) {
            Write-Error ('Package at ' + $pkgDest + ' does not match prior SHA and no backupPkg exists. Keeping recovery directory at ' + $RecDir + ' for manual recovery.') -ErrorAction Continue
            return $false
          }
        }
      }

      if ($hasBakPkg) {
        $pkgParent = Split-Path -Parent $pkgDest
        if (-not [string]::IsNullOrEmpty($pkgParent) -and -not (Test-Path -LiteralPath $pkgParent)) {
          [void](New-Item -ItemType Directory -Path $pkgParent -Force)
        }
        Move-Item -LiteralPath ([string]$journal.backupPkg) -Destination $pkgDest -Force
      }
      foreach ($shimEntry in $savedShimsList) {
        $bakPath = [string]$shimEntry.backup
        $origPath = [string]$shimEntry.original
        if ((Test-EntryInsideDirectory $bakPath $RecDir) -and (Test-Path -LiteralPath $bakPath)) {
          $origParent = Split-Path -Parent $origPath
          if (-not [string]::IsNullOrEmpty($origParent) -and -not (Test-Path -LiteralPath $origParent)) {
            [void](New-Item -ItemType Directory -Path $origParent -Force)
          }
          Move-Item -LiteralPath $bakPath -Destination $origPath -Force
        }
      }

      $launcherCmd = Join-Path $prefixDir 'gutendocs.cmd'
      $expectedOld = '0.0.0 (github ' + $RepoSlug + '#' + ([string]$journal.oldSha) + ')'
      $vCheck = Invoke-NativeWithEnv -Executable $launcherCmd -Arguments @('--version') -EnvOverrides @{}
      $vLine = (($vCheck.Output | Select-Object -First 1) -as [string])
      if ($null -ne $vLine) { $vLine = $vLine.Trim() }
      if ($vCheck.ExitCode -ne 0 -or $vLine -ne $expectedOld) {
        Write-Error ('Restored launcher did not verify as ' + $expectedOld + ' (got: ' + $vLine + '). Backup kept at ' + $RecDir + '.') -ErrorAction Continue
        return $false
      }

      Remove-Item -LiteralPath $RecDir -Recurse -Force -ErrorAction SilentlyContinue
      Write-Host ('Restored and verified previous Gutendocs installation: ' + $expectedOld)
      return $true
    }

    $neutralRoot = [System.IO.Path]::GetPathRoot($env:USERPROFILE)
    if ([string]::IsNullOrEmpty($neutralRoot)) { $neutralRoot = [System.IO.Path]::GetPathRoot((Get-Location).Path) }

    Push-Location -LiteralPath $neutralRoot
    try {
      if ((Test-Path -LiteralPath 'Env:npm_config_prefix') -or (Test-Path -LiteralPath 'Env:NPM_CONFIG_PREFIX')) {
        if (-not [string]::IsNullOrEmpty($env:npm_config_prefix) -or -not [string]::IsNullOrEmpty($env:NPM_CONFIG_PREFIX)) {
          $script:InheritedSessionPrefix = $true
        }
      }

      # 1. Validate GUTENDOCS_COMMIT BEFORE any network call or tool execution.
      if (Test-Path -LiteralPath 'Env:GUTENDOCS_COMMIT') {
        $rawPin = $env:GUTENDOCS_COMMIT
        if (-not (Test-Hex40 $rawPin)) {
          throw 'Invalid GUTENDOCS_COMMIT value. Leave it unset for current main or set an exact 40-character hexadecimal commit SHA.'
        }
        $script:PinnedSha = $rawPin.ToLowerInvariant()
        $script:TargetSha = $script:PinnedSha
      }

      if (Test-Path -LiteralPath 'Env:GUTENDOCS_REPLACE_SHA') {
        $script:HasReplaceShaEnv = $true
        if (Test-Hex40 $env:GUTENDOCS_REPLACE_SHA) {
          $script:ReplaceShaEnv = $env:GUTENDOCS_REPLACE_SHA.ToLowerInvariant()
        } else {
          $script:ReplaceShaEnv = '__invalid__'
        }
      }

      # 2. Refuse elevated Administrator installation; require ordinary user context.
      if (Test-IsAdminUser) {
        throw ('Do not run this installer from an elevated Administrator terminal. Run as an ordinary user: ' + (Get-RetryCommand))
      }

      # 3. Read-only tool preflight.
      $blockers = New-Object System.Collections.Generic.List[string]
      $needNodeHelp = $false
      $needBunHelp = $false
      $needGitHelp = $false

      $bunCmd = Get-Command bun -ErrorAction SilentlyContinue
      $hasBun = ($null -ne $bunCmd)

      $nodeCmdObj = Get-Command node.exe -ErrorAction SilentlyContinue
      if ($null -eq $nodeCmdObj) {
        $nodeCmdObj = Get-Command node -ErrorAction SilentlyContinue
      }
      $nodeExe = if ($null -ne $nodeCmdObj) { $nodeCmdObj.Source } else { '' }
      $nodeSemver = $null

      if ([string]::IsNullOrEmpty($nodeExe)) {
        if ($hasBun) {
          $blockers.Add(('Bun was found on Path, but real Node.js >=' + $NodeMin + ' is missing. WordPress Playground and PHP-WASM require Node.js >=' + $NodeMin + '; Bun alone cannot run this supported installation.'))
          $needBunHelp = $true
          $needNodeHelp = $true
        } else {
          $blockers.Add(('Node.js is not installed or not on Path (requires >=' + $NodeMin + ').'))
          $needNodeHelp = $true
        }
      } elseif (Test-NodeIsBunShim $nodeExe) {
        $blockers.Add(('The node command at ' + $nodeExe + ' points to or shims Bun. WordPress Playground and PHP-WASM require real Node.js >=' + $NodeMin + '; Bun alone cannot run this supported installation.'))
        $needBunHelp = $true
        $needNodeHelp = $true
      } else {
        $nodeRes = Invoke-NativeWithEnv -Executable $nodeExe -Arguments @('-v') -EnvOverrides @{}
        $rawNodeVer = (($nodeRes.Output | Select-Object -First 1) -as [string])
        if ($nodeRes.ExitCode -ne 0) {
          $blockers.Add(('Failed to inspect Node.js version via ' + $nodeExe + '.'))
          $needNodeHelp = $true
        } else {
          $parsedNode = Parse-StrictSemver -Raw $rawNodeVer -RequireLeadingV $true
          if ($null -eq $parsedNode) {
            $blockers.Add(('Unsupported or prerelease Node.js version output (' + $rawNodeVer + '). Requires stable Node.js >=' + $NodeMin + '.'))
            $needNodeHelp = $true
          } elseif (-not (Compare-SemverGe $parsedNode 24 18 0)) {
            if ($hasBun) {
              $blockers.Add(('Node.js v' + $parsedNode.Text + ' is too old (requires >=' + $NodeMin + '), and Bun alone cannot run WordPress Playground or PHP-WASM.'))
              $needBunHelp = $true
            } else {
              $blockers.Add(('Node.js v' + $parsedNode.Text + ' is too old (requires >=' + $NodeMin + ').'))
            }
            $needNodeHelp = $true
          } else {
            $nodeSemver = $parsedNode
          }
        }
      }

      # Confirm actual npm.cmd launcher pairing with node.exe on Windows.
      $npmCmdObj = Get-Command npm.cmd -ErrorAction SilentlyContinue
      if ($null -eq $npmCmdObj) {
        $npmCmdObj = Get-Command npm -ErrorAction SilentlyContinue
      }
      $npmExe = if ($null -ne $npmCmdObj) { $npmCmdObj.Source } else { '' }
      $npmSemver = $null

      if ([string]::IsNullOrEmpty($npmExe)) {
        $blockers.Add(('npm.cmd is not installed or not on Path (requires >=' + $NpmMin + ').'))
        $needNodeHelp = $true
      } else {
        $npmLauncherOk = $true
        if ([System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT -and -not $npmExe.EndsWith('.cmd', [System.StringComparison]::OrdinalIgnoreCase)) {
          $siblingNpmCmd = Join-Path (Split-Path -Parent $npmExe) 'npm.cmd'
          if (Test-Path -LiteralPath $siblingNpmCmd -PathType Leaf) {
            $npmExe = $siblingNpmCmd
          } else {
            $blockers.Add(('Expected npm.cmd launcher paired with Node.js, but resolved ' + $npmExe + '.'))
            $needNodeHelp = $true
            $npmLauncherOk = $false
          }
        }
        if ($npmLauncherOk) {
          $npmRes = Invoke-NpmProbe -NpmExe $npmExe -Arguments @('-v')
          $rawNpmVer = (($npmRes.Output | Select-Object -First 1) -as [string])
          if ($npmRes.ExitCode -ne 0) {
            $blockers.Add(('Failed to inspect npm version via ' + $npmExe + '.'))
            $needNodeHelp = $true
          } else {
            $parsedNpm = Parse-StrictSemver -Raw $rawNpmVer -RequireLeadingV $false
            if ($null -eq $parsedNpm) {
              $blockers.Add(('Unsupported or prerelease npm version output (' + $rawNpmVer + '). Requires stable npm >=' + $NpmMin + '.'))
              $needNodeHelp = $true
            } elseif (-not (Compare-SemverGe $parsedNpm 11 16 0)) {
              $blockers.Add(('npm ' + $parsedNpm.Text + ' is too old (requires >=' + $NpmMin + ').'))
              $needNodeHelp = $true
            } else {
              $npmSemver = $parsedNpm
            }
          }
        }
      }

      if ($null -ne $nodeSemver -and $null -ne $npmSemver) {
        if (-not (Test-NpmNodeCompatibility -NodeSemver $nodeSemver -NpmSemver $npmSemver -NpmExe $npmExe -BlockerList $blockers)) {
          $needNodeHelp = $true
        }
      }

      $gitCmdObj = Get-Command git.exe -ErrorAction SilentlyContinue
      if ($null -eq $gitCmdObj) {
        $gitCmdObj = Get-Command git -ErrorAction SilentlyContinue
      }
      $gitExe = if ($null -ne $gitCmdObj) { $gitCmdObj.Source } else { '' }

      if ([string]::IsNullOrEmpty($gitExe)) {
        $blockers.Add('Git is not installed or not on Path (requires Git with HTTPS support).')
        $needGitHelp = $true
      } else {
        $hasHttpsHelper = ($null -ne (Get-Command git-remote-https -ErrorAction SilentlyContinue))
        if (-not $hasHttpsHelper) {
          $execRes = Invoke-GitSafe -GitExe $gitExe -Arguments @('--exec-path')
          $gitExecPath = (($execRes.Output | Select-Object -First 1) -as [string])
          if ($execRes.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($gitExecPath)) {
            $helperExe = Join-Path $gitExecPath.Trim() 'git-remote-https.exe'
            $helperBin = Join-Path $gitExecPath.Trim() 'git-remote-https'
            if ((Test-Path -LiteralPath $helperExe -PathType Leaf) -or (Test-Path -LiteralPath $helperBin -PathType Leaf)) {
              $hasHttpsHelper = $true
            }
          }
        }
        if (-not $hasHttpsHelper) {
          $blockers.Add('Git HTTPS transport helper (git-remote-https) was not found.')
          $needGitHelp = $true
        }

        # Check url.*.insteadOf rewrites BEFORE contacting GitHub.
        $urlRes = Invoke-GitSafe -GitExe $gitExe -Arguments @('ls-remote', '--get-url', $RepoHttpsUrl)
        $effectiveUrl = (($urlRes.Output | Select-Object -First 1) -as [string])
        if ($null -ne $effectiveUrl) { $effectiveUrl = $effectiveUrl.Trim() }
        if ($urlRes.ExitCode -ne 0 -or $effectiveUrl -ne $RepoHttpsUrl) {
          $safeUrl = Redact-Url $effectiveUrl
          $blockers.Add(('Git rewrites ' + $RepoHttpsUrl + ' to ' + $safeUrl + ' (likely via url.*.insteadOf). Inspect with: git config --show-origin --get-regexp "^url\..*\.insteadOf$" and allow anonymous HTTPS for public GitHub.'))
        }
      }

      if ($blockers.Count -gt 0) {
        Write-Host 'Preflight failed before making any changes:'
        foreach ($b in $blockers) {
          Write-Host ('- ' + $b)
        }
        if ($needNodeHelp) { Write-NodeGuidance -BunDetected $needBunHelp }
        if ($needGitHelp) { Write-GitGuidance }
        Write-RetryFooter
        throw 'Preflight prerequisites are not satisfied.'
      }

      # 4. Anonymous HTTPS reachability and exact source SHA selection.
      if (-not [string]::IsNullOrEmpty($script:PinnedSha)) {
        try {
          $commitResp = Invoke-HttpsRequest -Uri ($CommitApiBase + '/' + $script:PinnedSha) -Method 'GET' -Headers @{
            'Accept'     = 'application/vnd.github+json'
            'User-Agent' = 'gutendocs-installer'
          }
          $commitObj = $commitResp.Content | ConvertFrom-Json
          $foundSha = ([string]$commitObj.sha).Trim().ToLowerInvariant()
          if ($foundSha -ne $script:PinnedSha) {
            $blockers.Add(('Commit SHA mismatch from ' + $CommitApiBase + '/' + $script:PinnedSha + '.'))
          }
        } catch {
          $blockers.Add(('Could not verify commit ' + $script:PinnedSha + ' against ' + $CommitApiBase + '/' + $script:PinnedSha + ' (not found, TLS error, or network failure).'))
        }
      } else {
        $lsRes = Invoke-GitSafe -GitExe $gitExe -Arguments @('ls-remote', $RepoHttpsUrl, 'refs/heads/main')
        $resolvedMain = ''
        if ($lsRes.ExitCode -eq 0) {
          foreach ($line in $lsRes.Output) {
            $m = [regex]::Match($line, '^([0-9a-fA-F]{40})\s+refs/heads/main$')
            if ($m.Success) {
              $resolvedMain = $m.Groups[1].Value.ToLowerInvariant()
              break
            }
          }
        }
        if (-not (Test-Hex40 $resolvedMain)) {
          $blockers.Add(('Could not resolve refs/heads/main from ' + $RepoHttpsUrl + ' over anonymous HTTPS.'))
        } else {
          $script:TargetSha = $resolvedMain
        }
      }

      if (-not [string]::IsNullOrEmpty($script:TargetSha)) {
        if (-not (Test-HttpsReachable ($ArchiveBase + '/' + $script:TargetSha))) {
          $blockers.Add(('Could not reach GitHub archive host (' + $ArchiveBase + '/' + $script:TargetSha + ') over HTTPS.'))
        }
      }

      $regRes = Invoke-NpmProbe -NpmExe $npmExe -Arguments @('config', 'get', 'registry')
      $npmRegistry = (($regRes.Output | Select-Object -First 1) -as [string])
      if ($null -ne $npmRegistry) { $npmRegistry = $npmRegistry.Trim() }
      if ([string]::IsNullOrEmpty($npmRegistry) -or $npmRegistry -eq 'undefined' -or $npmRegistry -eq 'null') {
        $npmRegistry = 'https://registry.npmjs.org/'
      }
      if (-not (Test-HttpsReachable $npmRegistry)) {
        $blockers.Add(('Could not reach configured npm registry (' + (Redact-Url $npmRegistry) + ') over HTTPS.'))
      }

      if ($blockers.Count -gt 0) {
        Write-Host 'Network or source verification failed before making any changes:'
        foreach ($b in $blockers) {
          Write-Host ('- ' + $b)
        }
        Write-Host ''
        Write-Host 'Check anonymous HTTPS access, TLS certificates, or proxy settings for GitHub, codeload.github.com, and your npm registry.'
        Write-RetryFooter
        throw 'Network or source verification failed.'
      }

      # 5. Prefix, pending recovery, permissions, Path, and collision/shadow checks.
      $npmPrefix = ''
      $npmRoot = ''
      $scopeDir = ''
      $pkgDir = ''
      $launcherCmd = ''
      $oldSha = ''
      $existingMode = 'fresh'

      $attempts = 0
      while ($true) {
        $attempts++
        if ($attempts -gt 4) {
          throw 'Exceeded preflight re-check limit.'
        }

        $prefixRes = Invoke-NpmProbe -NpmExe $npmExe -Arguments @('prefix', '-g')
        $rootRes = Invoke-NpmProbe -NpmExe $npmExe -Arguments @('root', '-g')
        if ($prefixRes.ExitCode -ne 0 -or $rootRes.ExitCode -ne 0) {
          throw 'Unable to read global npm prefix or root (npm prefix -g / npm root -g).'
        }
        $npmPrefix = (($prefixRes.Output | Select-Object -First 1) -as [string]).Trim().TrimEnd('\', '/')
        $npmRoot = (($rootRes.Output | Select-Object -First 1) -as [string]).Trim().TrimEnd('\', '/')
        if ([string]::IsNullOrEmpty($npmPrefix) -or [string]::IsNullOrEmpty($npmRoot)) {
          throw 'Global npm prefix or root is empty.'
        }

        $scopeDir = Join-Path $npmRoot '@presswow'
        $pkgDir = Join-Path $scopeDir 'gutendocs'
        $launcherCmd = Join-Path $npmPrefix 'gutendocs.cmd'
        $script:StateDir = Join-Path $npmPrefix '.gutendocs-install-state'
        $script:LockDir = Join-Path $script:StateDir 'lock'
        $script:RecoveryDir = Join-Path $script:StateDir 'recovery'
        $script:JournalFile = Join-Path $script:RecoveryDir 'journal.json'

        # 5a. Detect pending recovery BEFORE ordinary collision checks.
        if (Test-Path -LiteralPath $script:JournalFile) {
          if (Test-IsReparsePoint $script:JournalFile) {
            throw ('Unsafe recovery journal at ' + $script:JournalFile + '. Backup preserved at ' + $script:RecoveryDir + ' for manual recovery.')
          }
          Write-Host ('Pending Gutendocs recovery detected from an interrupted install in ' + $npmPrefix + '.')
          Write-Host ('  Backup directory: ' + $script:RecoveryDir)
          Write-Host 'Recovery will restore the saved package and launcher shims, re-verify the previous revision, and restart preflight.'
          if (Prompt-YesNo 'Restore the previous Gutendocs installation now?') {
            if (-not (Restore-FromRecoveryJournal -JournalPath $script:JournalFile -RecDir $script:RecoveryDir -ExpectedPrefixDir $npmPrefix -ExpectedPkgDir $pkgDir)) {
              throw ('Manual recovery required. Backup preserved at ' + $script:RecoveryDir + '.')
            }
            continue
          } else {
            throw ('Recovery requires explicit interactive consent. No files were changed. Backup remains at ' + $script:RecoveryDir + '.')
          }
        }

        # 5b. Effective write/traversal permission check (no probe files) and Path presence.
        $prefixWritable = (Test-DirectoryWritableNoProbe $npmPrefix) -and
                          (Test-DirectoryWritableNoProbe $npmRoot) -and
                          (Test-DirectoryWritableNoProbe $scopeDir)
        $prefixOnPath = Test-DirOnPath $npmPrefix

        if (-not $prefixWritable -or -not $prefixOnPath) {
          if (-not $prefixWritable) {
            Write-Host ('Global npm prefix ' + $npmPrefix + ' is not writable by the current user.')
          }
          if (-not $prefixOnPath) {
            Write-Host ('Global npm executable directory ' + $npmPrefix + ' is not on Path.')
          }

          if (-not $script:UsedSessionPrefix -and -not [string]::IsNullOrEmpty($env:LOCALAPPDATA)) {
            $sessionPrefix = Join-Path $env:LOCALAPPDATA 'npm'
            Write-Host ''
            Write-Host 'Gutendocs can install into a session-only user prefix without editing user npmrc or Windows user Path:'
            Write-Host ('  $env:npm_config_prefix = "' + $sessionPrefix + '"')
            Write-Host '  $env:Path = "$env:npm_config_prefix;$env:Path"'
            Write-PrefixManualSteps -NpmExe $npmExe
            if (Prompt-YesNo ('Use session-only prefix ' + $sessionPrefix + ' for this install?')) {
              $env:npm_config_prefix = $sessionPrefix
              $env:Path = $sessionPrefix + [System.IO.Path]::PathSeparator + $env:Path
              $script:UsedSessionPrefix = $true
              continue
            } else {
              throw 'Installation cancelled before making any changes.'
            }
          } else {
            throw ('User-local prefix ' + $npmPrefix + ' is not writable or not on Path. Choose a writable user directory and retry.')
          }
        }

        # 5c. Check all gutendocs candidates on Path via Get-Command -All without executing unknown binaries.
        $expectedShims = @()
        foreach ($sn in $ShimNames) {
          $expectedShims += (Get-CanonicalPath (Join-Path $npmPrefix $sn))
        }
        $allCommands = @(Get-Command gutendocs -All -ErrorAction SilentlyContinue)
        foreach ($cmdItem in $allCommands) {
          if ($cmdItem.CommandType -eq 'Alias' -or $cmdItem.CommandType -eq 'Function' -or $cmdItem.CommandType -eq 'Filter') {
            throw ('A PowerShell ' + $cmdItem.CommandType + ' named gutendocs shadows the CLI binary. Remove it and retry: ' + (Get-RetryCommand))
          }
          $candSource = $cmdItem.Source
          if ([string]::IsNullOrEmpty($candSource)) { continue }
          $candParent = Split-Path -Parent $candSource
          $candCanon = Get-CanonicalPath $candSource
          $isExpected = $false
          if (Test-PathEqual $candParent $npmPrefix) {
            foreach ($es in $expectedShims) {
              if ([string]::Equals($candCanon, $es, [System.StringComparison]::OrdinalIgnoreCase)) {
                $isExpected = $true
                break
              }
            }
          }
          if (-not $isExpected) {
            throw ('Found an existing or shadowing gutendocs command on Path at ' + $candSource + ' (expected inside ' + $npmPrefix + '). Remove or unlink it or adjust Path, then retry: ' + (Get-RetryCommand))
          }
        }

        # 5d. Inspect target package directory and all Windows shims (extensionless, .cmd, .ps1).
        $pkgExists = Test-Path -LiteralPath $pkgDir
        $existingShims = @()
        foreach ($sn in $ShimNames) {
          $sp = Join-Path $npmPrefix $sn
          if (Test-Path -LiteralPath $sp) {
            $existingShims += $sp
          }
        }

        if (-not $pkgExists -and $existingShims.Count -eq 0) {
          $existingMode = 'fresh'
          $oldSha = ''
          break
        }

        if ($pkgExists -and ((Test-IsReparsePoint $pkgDir) -or (Test-Path -LiteralPath (Join-Path $pkgDir '.git')))) {
          throw ('Existing gutendocs package at ' + $pkgDir + ' is a linked contributor checkout. Unlink it with: npm unlink -g ' + $PkgName + ' and retry: ' + (Get-RetryCommand))
        }

        if (-not $pkgExists -or -not (Test-Path -LiteralPath $launcherCmd -PathType Leaf)) {
          throw ('Found a stale or incomplete installation (package=' + $pkgDir + ', launcher=' + $launcherCmd + '). Run npm uninstall -g ' + $PkgName + ' and inspect shims in ' + $npmPrefix + ', then retry: ' + (Get-RetryCommand))
        }

        if (-not (Test-VerifiedPackageDir $pkgDir)) {
          throw ('Existing installation at ' + $pkgDir + ' is foreign or not a verified ' + $PkgName + ' global install.')
        }

        foreach ($sp in $existingShims) {
          if (-not (Test-ShimTargetsPackage $sp)) {
            throw ('Existing launcher shim at ' + $sp + ' does not target ' + $PkgName + '. Remove or fix it manually before retrying.')
          }
        }

        $oldSha = Read-MarkerSha $pkgDir
        if (-not (Test-Hex40 $oldSha)) {
          throw ('Existing ' + $PkgName + ' installation at ' + $pkgDir + ' lacks a valid GD-31 public revision marker. Run npm uninstall -g ' + $PkgName + ' first.')
        }

        $curVerRes = Invoke-NativeWithEnv -Executable $launcherCmd -Arguments @('--version') -EnvOverrides @{}
        $curVerLine = (($curVerRes.Output | Select-Object -First 1) -as [string])
        if ($null -ne $curVerLine) { $curVerLine = $curVerLine.Trim() }
        $expectedOldVer = '0.0.0 (github ' + $RepoSlug + '#' + $oldSha + ')'
        if ($curVerRes.ExitCode -ne 0 -or $curVerLine -ne $expectedOldVer) {
          throw ('Existing launcher reported "' + $curVerLine + '" instead of expected "' + $expectedOldVer + '". Run npm uninstall -g ' + $PkgName + ' first.')
        }

        # Same-SHA rerun: verify through Path and exit 0 without calling npm install.
        if ($oldSha -eq $script:TargetSha) {
          $launcherPs1 = Join-Path $npmPrefix 'gutendocs.ps1'
          $resolvedCmd = Get-Command gutendocs -ErrorAction SilentlyContinue
          $resolvedValid = ($null -ne $resolvedCmd) -and (Test-PathEqual (Split-Path -Parent $resolvedCmd.Source) $npmPrefix) -and ((Test-PathEqual $resolvedCmd.Source $launcherCmd) -or (Test-PathEqual $resolvedCmd.Source $launcherPs1))
          if (-not $resolvedValid) {
            throw ('Path does not resolve gutendocs to ' + $launcherCmd + ' or ' + $launcherPs1 + '.')
          }
          $pathCheck = Invoke-LauncherVersionCheck -ResolvedSource $resolvedCmd.Source -LauncherCmdPath $launcherCmd -ExpectedVer $expectedOldVer
          if (-not $pathCheck.Ok) {
            throw ('Path verification mismatch: expected "' + $expectedOldVer + '", got "' + $pathCheck.Line + '".')
          }
          Write-VerifiedReceipt -PrefixDir $npmPrefix -LauncherCmdPath $launcherCmd -VerLine $expectedOldVer -NpmExe $npmExe -AlreadyInstalled $true -Ps1PolicyBlocked $pathCheck.PolicyBlocked
          return
        }

        # Different-SHA upgrade or rollback: require explicit consent or matching GUTENDOCS_REPLACE_SHA.
        $existingMode = 'replace'
        Write-Host ('Existing verified Gutendocs installation found in ' + $npmPrefix + ':')
        Write-Host ('  Current SHA: ' + $oldSha)
        Write-Host ('  Target SHA:  ' + $script:TargetSha)
        Write-Host ('  Package:     ' + $pkgDir)
        Write-Host ('  Launcher:    ' + $launcherCmd)
        Write-Host 'Make sure any running gutendocs edit or gutendocs preview sessions are stopped before replacing.'

        if ($script:HasReplaceShaEnv) {
          if ($script:ReplaceShaEnv -ne $oldSha) {
            throw ('GUTENDOCS_REPLACE_SHA does not match verified installed SHA (' + $oldSha + '). Set $env:GUTENDOCS_REPLACE_SHA = ''' + $oldSha + ''' to replace unattended.')
          }
        } else {
          if (-not (Prompt-YesNo ('Replace Gutendocs ' + $oldSha + ' with ' + $script:TargetSha + '?'))) {
            throw ('Replacement requires explicit confirmation. No files were changed. To replace unattended, set $env:GUTENDOCS_REPLACE_SHA = ''' + $oldSha + ''' and run: ' + (Get-RetryCommand))
          }
        }
        break
      }

      # 6. Explain exact changes before any writes.
      Write-Host 'Installing Gutendocs:'
      Write-Host ('  Source:            github:' + $RepoSlug + '#' + $script:TargetSha)
      Write-Host ('  Commit SHA:        ' + $script:TargetSha)
      Write-Host ('  Global prefix:     ' + $npmPrefix)
      Write-Host ('  Package path:      ' + $pkgDir)
      Write-Host ('  Launcher path:     ' + $launcherCmd)
      if ($existingMode -eq 'replace') {
        Write-Host ('  Previous revision: ' + $oldSha)
      } else {
        Write-Host '  Previous revision: none (fresh install)'
      }

      # 7. Acquire single-writer lock on the prefix filesystem and create private empty work directory.
      if (Test-IsReparsePoint $script:StateDir) {
        throw ('Refusing to use unsafe state path ' + $script:StateDir + '.')
      }
      if (-not (Test-Path -LiteralPath $script:StateDir)) {
        [void](New-Item -ItemType Directory -Path $script:StateDir -Force)
      }
      $lockAcquired = $false
      try {
        [void][System.IO.Directory]::CreateDirectory($script:LockDir)
        $lockMarker = Join-Path $script:LockDir 'pid'
        if (Test-Path -LiteralPath $lockMarker) {
          throw ('Another Gutendocs installation appears to be running (lock exists at ' + $script:LockDir + ').')
        }
        try {
          $fs = [System.IO.File]::Open($lockMarker, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
        } catch [System.IO.IOException] {
          if (Test-Path -LiteralPath $lockMarker) {
            throw ('Another Gutendocs installation appears to be running (lock exists at ' + $script:LockDir + ').')
          }
          throw ('Could not create installer lock file at ' + $lockMarker + ': ' + $_.Exception.Message)
        }
        try {
          $pidBytes = [System.Text.Encoding]::ASCII.GetBytes([string]$PID)
          $fs.Write($pidBytes, 0, $pidBytes.Length)
        } finally {
          $fs.Dispose()
        }
        $lockAcquired = $true

        $tempBase = [System.IO.Path]::GetTempPath()
        $script:WorkDir = Join-Path $tempBase ('gutendocs-install-' + [System.Guid]::NewGuid().ToString('N'))
        [void](New-Item -ItemType Directory -Path $script:WorkDir -Force)

        # 8. Preserve previous working package tree and all Windows shims by rename with a journal.
        if ($existingMode -eq 'replace') {
          if (-not (Test-VerifiedPackageDir $pkgDir)) {
            throw 'Existing installation ownership changed before backup. Aborting without modifying files.'
          }
          [void](New-Item -ItemType Directory -Path $script:RecoveryDir -Force)
          $bakPkg = Join-Path $script:RecoveryDir 'package'
          $savedShims = @()
          foreach ($sn in $ShimNames) {
            $origShim = Join-Path $npmPrefix $sn
            if (Test-Path -LiteralPath $origShim) {
              if (-not (Test-ShimTargetsPackage $origShim)) {
                throw ('Ownership changed on launcher shim ' + $origShim + '. Aborting without modifying files.')
              }
              $savedShims += @{
                name     = $sn
                original = $origShim
                backup   = (Join-Path $script:RecoveryDir ('shim-' + $sn))
              }
            }
          }

          $journalObj = @{
            oldSha     = $oldSha
            targetSha  = $script:TargetSha
            prefixDir  = $npmPrefix
            pkgDir     = $pkgDir
            backupPkg  = $bakPkg
            savedShims = $savedShims
            stage      = 'moving'
          }
          [System.IO.File]::WriteAllText($script:JournalFile, ($journalObj | ConvertTo-Json -Depth 4), [System.Text.Encoding]::ASCII)

          $script:InMutation = $true
          $movedShims = @()
          try {
            foreach ($s in $savedShims) {
              Move-Item -LiteralPath $s.original -Destination $s.backup -Force
              $movedShims += $s
            }
            Move-Item -LiteralPath $pkgDir -Destination $bakPkg -Force
          } catch {
            foreach ($ms in $movedShims) {
              if (Test-Path -LiteralPath $ms.backup) {
                Move-Item -LiteralPath $ms.backup -Destination $ms.original -Force -ErrorAction SilentlyContinue
              }
            }
            Remove-Item -LiteralPath $script:RecoveryDir -Recurse -Force -ErrorAction SilentlyContinue
            $script:InMutation = $false
            throw ('Could not move existing installation into recovery backup (file may be locked by a running session): ' + $_.Exception.Message)
          }

          $journalObj.stage = 'installing'
          [System.IO.File]::WriteAllText($script:JournalFile, ($journalObj | ConvertTo-Json -Depth 4), [System.Text.Encoding]::ASCII)
        }

        # 9. Run verified GD-31 npm global install from private empty temp work directory.
        $script:InMutation = $true
        $sshBlocker = if ([System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT) { 'cmd.exe /c exit 1' } else { '/bin/false' }
        $installSpec = 'github:' + $RepoSlug + '#' + $script:TargetSha
        Push-Location -LiteralPath $script:WorkDir
        try {
          $savedEnv = @{}
          $installEnv = @{
            'GIT_TERMINAL_PROMPT'        = '0'
            'GIT_SSH_COMMAND'            = $sshBlocker
            'npm_config_update_notifier' = 'false'
            'npm_config_fund'            = 'false'
          }
          foreach ($k in $installEnv.Keys) {
            if (Test-Path -LiteralPath ('Env:' + $k)) {
              $savedEnv[$k] = (Get-Item -LiteralPath ('Env:' + $k)).Value
            } else {
              $savedEnv[$k] = $null
            }
            Set-Item -LiteralPath ('Env:' + $k) -Value $installEnv[$k]
          }
          try {
            $global:LASTEXITCODE = 0
            & $npmExe install -g --allow-git=root $installSpec
            if ($LASTEXITCODE -ne 0) {
              throw ('npm install failed with exit code ' + $LASTEXITCODE + '.')
            }
          } finally {
            foreach ($k in $savedEnv.Keys) {
              if ($null -eq $savedEnv[$k]) {
                Remove-Item -LiteralPath ('Env:' + $k) -ErrorAction SilentlyContinue
              } else {
                Set-Item -LiteralPath ('Env:' + $k) -Value $savedEnv[$k]
              }
            }
          }
        } finally {
          Pop-Location
        }

        # 10. Post-install verification: absolute launcher path AND refreshed Path.
        $expectedVer = '0.0.0 (github ' + $RepoSlug + '#' + $script:TargetSha + ')'
        if (-not (Test-Path -LiteralPath $launcherCmd -PathType Leaf)) {
          throw ('Expected installed launcher was not found at ' + $launcherCmd + '.')
        }

        $absRes = Invoke-NativeWithEnv -Executable $launcherCmd -Arguments @('--version') -EnvOverrides @{}
        $absLine = (($absRes.Output | Select-Object -First 1) -as [string])
        if ($null -ne $absLine) { $absLine = $absLine.Trim() }
        if ($absRes.ExitCode -ne 0 -or $absLine -ne $expectedVer) {
          throw ('Installed launcher verification failed: expected "' + $expectedVer + '", got "' + $absLine + '".')
        }

        $launcherPs1 = Join-Path $npmPrefix 'gutendocs.ps1'
        $resolvedAll = @(Get-Command gutendocs -All -ErrorAction SilentlyContinue)
        if ($resolvedAll.Count -eq 0) {
          throw 'Installed gutendocs command was not found on Path after installation.'
        }
        $firstResolved = $resolvedAll[0].Source
        if (-not (Test-PathEqual (Split-Path -Parent $firstResolved) $npmPrefix) -or -not ((Test-PathEqual $firstResolved $launcherCmd) -or (Test-PathEqual $firstResolved $launcherPs1))) {
          throw ('Path resolves gutendocs to ' + $firstResolved + ' instead of ' + $launcherCmd + ' or ' + $launcherPs1 + '.')
        }

        $pathCheck = Invoke-LauncherVersionCheck -ResolvedSource $firstResolved -LauncherCmdPath $launcherCmd -ExpectedVer $expectedVer
        if (-not $pathCheck.Ok) {
          throw ('Path verification failed: expected "' + $expectedVer + '", got "' + $pathCheck.Line + '".')
        }

        # 11. Verification succeeded: remove recovery backup.
        $script:InMutation = $false
        if (Test-Path -LiteralPath $script:RecoveryDir) {
          Remove-Item -LiteralPath $script:RecoveryDir -Recurse -Force -ErrorAction SilentlyContinue
        }

        Write-VerifiedReceipt -PrefixDir $npmPrefix -LauncherCmdPath $launcherCmd -VerLine $expectedVer -NpmExe $npmExe -AlreadyInstalled $false -Ps1PolicyBlocked $pathCheck.PolicyBlocked
      } catch {
        $installErr = $_.Exception.Message
        Write-Error $installErr -ErrorAction Continue
        if ($script:InMutation) {
          if (Test-Path -LiteralPath $script:JournalFile) {
            Write-Host 'Attempting to restore the previous verified Gutendocs installation...'
            if (-not (Restore-FromRecoveryJournal -JournalPath $script:JournalFile -RecDir $script:RecoveryDir -ExpectedPrefixDir $npmPrefix -ExpectedPkgDir $pkgDir)) {
              Write-Error ('Manual recovery required. Backup preserved at: ' + $script:RecoveryDir) -ErrorAction Continue
            }
          } elseif ($existingMode -eq 'fresh') {
            Remove-FailedFreshInstall -PrefixDir $npmPrefix -ScopePath $scopeDir -PkgPath $pkgDir
          }
        }
        $script:InMutation = $false
        throw
      } finally {
        if ($lockAcquired) {
          Release-LockAndWorkDir
        }
      }
    } finally {
      Pop-Location
    }
  }

  Main
}
