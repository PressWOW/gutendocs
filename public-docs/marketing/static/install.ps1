# Gutendocs website installer for Windows PowerShell 5.1 and PowerShell 7+.
# Copyright (c) 2026 EVERYWOW AG (PressWOW).
# Dedicated to the public domain under CC0 1.0 Universal (CC0-1.0).
# See https://github.com/PressWOW/gutendocs/blob/main/LICENSE

& {
  $ErrorActionPreference = 'Stop'

  $RepoSlug = 'PressWOW/gutendocs'
  $RepoHttpsUrl = 'https://github.com/PressWOW/gutendocs.git'
  $PkgName = '@presswow/gutendocs'
  $ScriptUrl = 'https://gutendocs.com/install.ps1'
  $RetryCmd = 'irm ' + $ScriptUrl + ' | iex'
  $NodeMin = '24.18.0'
  $NpmMin = '11.16.0'
  $NodeDownloadHint = 'WordPress Playground and PHP-WASM require real Node.js >=' + $NodeMin + ' (https://nodejs.org/en/download).'
  $ShimNames = @('gutendocs', 'gutendocs.cmd', 'gutendocs.ps1')
  $VersionPattern = '\A0\.0\.0 \(github ' + [regex]::Escape($RepoSlug) + '#[0-9a-fA-F]{40}\)\z'
  $IsWin = ([System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT)
  $SshBlocker = if ($IsWin) { 'cmd.exe /c exit 1' } else { '/bin/false' }

  function Set-ProcessEnv {
    param([hashtable]$Overrides)
    $saved = @{}
    foreach ($k in $Overrides.Keys) {
      $saved[$k] = [Environment]::GetEnvironmentVariable($k, 'Process')
      [Environment]::SetEnvironmentVariable($k, $Overrides[$k], 'Process')
    }
    return $saved
  }

  function Redact-Url {
    param([string]$UrlText)
    if ([string]::IsNullOrEmpty($UrlText)) { return '<empty>' }
    $out = [regex]::Replace($UrlText, '://[^/@\s]+@', '://[redacted]@')
    return [regex]::Replace($out, '([?&][^=&\s]*(?:token|key|pass|secret|auth)[^=&\s]*)=[^&\s]*', '$1=[redacted]', 'IgnoreCase')
  }

  function Parse-StrictVersion {
    param([string]$Raw, [bool]$RequireV = $false)
    if ([string]::IsNullOrEmpty($Raw)) { return $null }
    $prefix = if ($RequireV) { 'v' } else { '' }
    $m = [regex]::Match($Raw.Trim(), '\A' + $prefix + '((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))\z')
    if (-not $m.Success) { return $null }
    return [version]$m.Groups[1].Value
  }

  function Get-CanonicalPath {
    param([string]$InputPath)
    if ([string]::IsNullOrEmpty($InputPath)) { return '' }
    $clean = $InputPath.Trim().TrimEnd('\', '/')
    try { $full = [System.IO.Path]::GetFullPath($clean) } catch { $full = $clean }
    try {
      if (Test-Path -LiteralPath $full) {
        $item = Get-Item -LiteralPath $full -Force -ErrorAction Stop
        if ($item.PSObject.Properties['Target'] -and $item.Target) {
          $t = if ($item.Target -is [array]) { $item.Target[0] } else { $item.Target }
          if (-not [string]::IsNullOrEmpty($t)) {
            $joined = if ([System.IO.Path]::IsPathRooted($t)) { $t } else { Join-Path (Split-Path -Parent $full) $t }
            return [System.IO.Path]::GetFullPath($joined).TrimEnd('\', '/')
          }
        }
        return $item.FullName.TrimEnd('\', '/')
      }
    } catch {}
    return $full.TrimEnd('\', '/')
  }

  function Test-PathEqual {
    param([string]$PathA, [string]$PathB)
    return [string]::Equals((Get-CanonicalPath $PathA), (Get-CanonicalPath $PathB), [System.StringComparison]::OrdinalIgnoreCase)
  }

  function Test-IsReparsePoint {
    param([string]$TargetPath)
    if (-not (Test-Path -LiteralPath $TargetPath)) { return $false }
    try {
      return (((Get-Item -LiteralPath $TargetPath -Force -ErrorAction Stop).Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
    } catch {
      return $false
    }
  }

  function Test-DirectoriesWritableNoProbe {
    param([string[]]$TargetPaths)
    $fsr = [System.Security.AccessControl.FileSystemRights]
    $baseRights = [int]($fsr::CreateFiles -bor $fsr::CreateDirectories -bor $fsr::Traverse)
    $deleteRight = [int]$fsr::Delete
    $deleteAny = [int]($fsr::Delete -bor $fsr::DeleteSubdirectoriesAndFiles)
    $modifyRight = [int]$fsr::Modify
    $traverseInt = [int]$fsr::Traverse
    $sids = $null
    $checkedAncestors = @{}

    function Get-DirectoryAccessMasks {
      param([string]$DirToCheck)
      $acl = Get-Acl -LiteralPath $DirToCheck -ErrorAction Stop
      $allow = [int]0
      $deny = [int]0
      foreach ($rule in $acl.Access) {
        if (($rule.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly) -ne 0) { continue }
        try { $sid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value } catch { continue }
        if (-not $sids.Contains($sid)) { continue }
        $raw = [int]$rule.FileSystemRights
        $mapped = $raw
        if (($raw -band 0x10000000) -ne 0) { $mapped = $mapped -bor [int]$fsr::FullControl }
        if (($raw -band 0x40000000) -ne 0) { $mapped = $mapped -bor [int]($fsr::CreateFiles -bor $fsr::CreateDirectories -bor $fsr::Write) }
        if (($raw -band 0x20000000) -ne 0) { $mapped = $mapped -bor [int]($fsr::Traverse -bor $fsr::ExecuteFile) }
        if ($rule.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Deny) { $deny = $deny -bor $mapped }
        elseif ($rule.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow) { $allow = $allow -bor $mapped }
      }
      return [pscustomobject]@{ Allow = $allow; Deny = $deny }
    }

    try {
      if ($IsWin) {
        $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
        $sids = New-Object System.Collections.Generic.HashSet[string]
        [void]$sids.Add($identity.User.Value)
        foreach ($grp in $identity.Groups) { [void]$sids.Add($grp.Value) }
      }

      foreach ($targetPath in $TargetPaths) {
        if ([string]::IsNullOrEmpty($targetPath)) { return $false }
        $cur = $targetPath.TrimEnd('\', '/')
        while (-not [string]::IsNullOrEmpty($cur) -and -not (Test-Path -LiteralPath $cur)) {
          $parent = Split-Path -Parent $cur
          if ($parent -eq $cur) { break }
          $cur = $parent
        }
        if ([string]::IsNullOrEmpty($cur) -or -not (Test-Path -LiteralPath $cur -PathType Container)) { return $false }
        if (-not $IsWin) { continue }

        $curMasks = Get-DirectoryAccessMasks -DirToCheck $cur
        if (($curMasks.Deny -band ($baseRights -bor $deleteRight)) -ne 0) { return $false }
        if (($curMasks.Allow -band $baseRights) -ne $baseRights) { return $false }
        if ((($curMasks.Allow -band $deleteAny) -eq 0) -and (($curMasks.Allow -band $modifyRight) -ne $modifyRight)) { return $false }

        $anc = Split-Path -Parent $cur
        while (-not [string]::IsNullOrEmpty($anc) -and $anc -ne $cur) {
          if (-not $checkedAncestors.ContainsKey($anc)) {
            if (Test-Path -LiteralPath $anc -PathType Container) {
              $ancMasks = Get-DirectoryAccessMasks -DirToCheck $anc
              if (($ancMasks.Deny -band $traverseInt) -ne 0 -or ($ancMasks.Allow -band $traverseInt) -ne $traverseInt) { return $false }
            }
            $checkedAncestors[$anc] = $true
          }
          $nextAnc = Split-Path -Parent $anc
          if ($nextAnc -eq $anc) { break }
          $anc = $nextAnc
        }
      }
      return $true
    } catch {
      return $false
    }
  }

  function Invoke-NativeWithEnv {
    param([string]$Executable, [string[]]$Arguments, [hashtable]$EnvOverrides = @{})
    $saved = Set-ProcessEnv -Overrides $EnvOverrides
    $prevEap = $ErrorActionPreference
    try {
      $ErrorActionPreference = 'Continue'
      $global:LASTEXITCODE = 0
      $out = & $Executable @Arguments 2>&1
      $code = if ($null -eq $LASTEXITCODE) { 0 } else { [int]$LASTEXITCODE }
      $stdout = New-Object System.Collections.Generic.List[string]
      $combined = New-Object System.Collections.Generic.List[string]
      foreach ($item in $out) {
        if ($item -is [System.Management.Automation.ErrorRecord]) {
          if ($item.Exception -is [System.Management.Automation.PSSecurityException]) { throw $item.Exception }
          $combined.Add($item.ToString())
        } else {
          $text = [string]$item
          $stdout.Add($text)
          $combined.Add($text)
        }
      }
      return [pscustomobject]@{
        ExitCode  = $code
        FirstLine = if ($stdout.Count -gt 0) { $stdout[0].Trim() } else { '' }
        Text      = ($stdout -join '').Trim()
        Combined  = ($combined -join ' ')
      }
    } finally {
      $ErrorActionPreference = $prevEap
      [void](Set-ProcessEnv -Overrides $saved)
    }
  }

  function Assert-SafeDestination {
    param([string]$PrefixDir, [string]$PkgDir)
    $expectedShims = @($ShimNames | ForEach-Object { Get-CanonicalPath (Join-Path $PrefixDir $_) })

    foreach ($cmdItem in @(Get-Command gutendocs -All -ErrorAction SilentlyContinue)) {
      if ($cmdItem.CommandType -in @('Alias', 'Function', 'Filter')) {
        throw ('A PowerShell ' + $cmdItem.CommandType + ' named gutendocs shadows the CLI binary. Remove it and retry: ' + $RetryCmd)
      }
      if ([string]::IsNullOrEmpty($cmdItem.Source)) { continue }
      $candCanon = Get-CanonicalPath $cmdItem.Source
      if (-not ((Test-PathEqual (Split-Path -Parent $cmdItem.Source) $PrefixDir) -and ($expectedShims -contains $candCanon))) {
        $d = Split-Path -Parent $candCanon
        while (-not [string]::IsNullOrEmpty($d)) {
          if (Test-Path -LiteralPath (Join-Path $d '.git')) {
            throw ('Found a linked or checkout gutendocs install at ' + $cmdItem.Source + '. Unlink it first: npm unlink -g ' + $PkgName)
          }
          $p = Split-Path -Parent $d
          if ($p -eq $d) { break }
          $d = $p
        }
        throw ('Found a shadowing gutendocs command at ' + $cmdItem.Source + ' (expected inside ' + $PrefixDir + '). Leaving it untouched.')
      }
    }

    if (Test-Path -LiteralPath $PkgDir) {
      if ((Test-IsReparsePoint $PkgDir) -or (Test-Path -LiteralPath (Join-Path $PkgDir '.git'))) {
        throw ('Existing gutendocs package at ' + $PkgDir + ' is a linked checkout. Unlink it first: npm unlink -g ' + $PkgName)
      }
      $pkgJsonPath = Join-Path $PkgDir 'package.json'
      $cliEntry = Join-Path $PkgDir 'src\cli\index.js'
      $pkgOk = (Test-Path -LiteralPath $PkgDir -PathType Container) -and
               (Test-Path -LiteralPath $pkgJsonPath -PathType Leaf) -and (-not (Test-IsReparsePoint $pkgJsonPath)) -and
               (Test-Path -LiteralPath $cliEntry -PathType Leaf) -and (-not (Test-IsReparsePoint $cliEntry))
      if ($pkgOk) {
        try {
          $pkg = Get-Content -LiteralPath $pkgJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
          $binTarget = if ($pkg.bin -and $pkg.bin.gutendocs) { ([string]$pkg.bin.gutendocs).Replace('\', '/') } else { '' }
          $pkgOk = ([string]$pkg.name -eq $PkgName) -and ($binTarget -eq 'src/cli/index.js' -or $binTarget -eq './src/cli/index.js')
        } catch {
          $pkgOk = $false
        }
      }
      if (-not $pkgOk) {
        throw ('Existing package at ' + $PkgDir + ' is not a verified ' + $PkgName + ' install. Leaving it untouched.')
      }
    }

    $shimTargetRe = 'node_modules[\\/]@presswow[\\/]gutendocs[\\/]src[\\/]cli[\\/]index\.js'
    foreach ($sn in $ShimNames) {
      $sp = Join-Path $PrefixDir $sn
      if (-not (Test-Path -LiteralPath $sp)) { continue }
      $shimOk = $false
      if (Test-Path -LiteralPath $sp -PathType Leaf) {
        if (Test-IsReparsePoint $sp) {
          $shimOk = ((Get-CanonicalPath $sp) -match ($shimTargetRe + '$'))
        } else {
          try { $shimOk = ((Get-Content -LiteralPath $sp -Raw -Encoding UTF8) -match $shimTargetRe) } catch {}
        }
      }
      if (-not $shimOk) {
        throw ('Existing launcher shim at ' + $sp + ' does not target ' + $PkgName + '. Leaving it untouched.')
      }
    }
  }

  function Invoke-LauncherVersionCheck {
    param([string]$ResolvedSource, [string]$LauncherCmdPath)
    $isPs1 = $ResolvedSource.EndsWith('.ps1', [System.StringComparison]::OrdinalIgnoreCase)
    $policyBlocked = $false
    try {
      $res = Invoke-NativeWithEnv -Executable $ResolvedSource -Arguments @('--version')
    } catch [System.Management.Automation.PSSecurityException] {
      if (-not $isPs1) { throw }
      $policyBlocked = $true
      $res = Invoke-NativeWithEnv -Executable $LauncherCmdPath -Arguments @('--version')
    }
    return [pscustomobject]@{
      Ok            = ($res.ExitCode -eq 0 -and ($res.FirstLine -cmatch $VersionPattern))
      PolicyBlocked = $policyBlocked
      Line          = $res.FirstLine
    }
  }

  function Test-FreshTerminalPath {
    param([string]$ExpectedLauncherCmd, [string]$ExpectedLauncherPs1)
    $parts = @('Machine', 'User') | ForEach-Object { [Environment]::GetEnvironmentVariable('Path', $_) } |
             Where-Object { -not [string]::IsNullOrEmpty($_) } |
             ForEach-Object { [Environment]::ExpandEnvironmentVariables($_) }
    $freshPath = $parts -join [System.IO.Path]::PathSeparator
    if ([string]::IsNullOrEmpty($freshPath)) { return $false }

    $isCore = ($PSVersionTable.PSObject.Properties['PSEdition'] -and $PSVersionTable.PSEdition -eq 'Core')
    $hostCmd = Get-Command (if ($isCore) { 'pwsh' } else { 'powershell.exe' }) -ErrorAction SilentlyContinue
    if ($null -eq $hostCmd) { $hostCmd = Get-Command pwsh, powershell.exe -ErrorAction SilentlyContinue | Select-Object -First 1 }
    if ($null -eq $hostCmd) { return $false }

    $probe = '$c = Get-Command gutendocs -ErrorAction SilentlyContinue; if ($null -ne $c) { Write-Output $c.Source }'
    $res = Invoke-NativeWithEnv -Executable $hostCmd.Source -Arguments @('-NoProfile', '-Command', $probe) -EnvOverrides @{ 'Path' = $freshPath }
    return ($res.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($res.FirstLine) -and ((Test-PathEqual $res.FirstLine $ExpectedLauncherCmd) -or (Test-PathEqual $res.FirstLine $ExpectedLauncherPs1)))
  }

  $neutralRoot = [System.IO.Path]::GetPathRoot($env:USERPROFILE)
  if ([string]::IsNullOrEmpty($neutralRoot)) { $neutralRoot = [System.IO.Path]::GetPathRoot((Get-Location).Path) }

  Push-Location -LiteralPath $neutralRoot
  try {
    try {
      [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.ServicePointManager]::SecurityProtocol -bor 3072
    } catch {}

    if ($IsWin) {
      try {
        $principal = New-Object System.Security.Principal.WindowsPrincipal([System.Security.Principal.WindowsIdentity]::GetCurrent())
        $isAdmin = $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
      } catch {
        throw ('Unable to verify ordinary non-admin user context: ' + $_.Exception.Message)
      }
      if ($isAdmin) {
        throw ('Do not run this installer from an elevated Administrator terminal. Run as an ordinary user: ' + $RetryCmd)
      }
    }

    # 1. Tool preflight (Node, npm, Git).
    $blockers = New-Object System.Collections.Generic.List[string]
    $nodeCmd = Get-Command node.exe, node -ErrorAction SilentlyContinue | Select-Object -First 1
    $nodeVer = $null
    if ($null -eq $nodeCmd) {
      if ($null -ne (Get-Command bun -ErrorAction SilentlyContinue)) {
        $blockers.Add(('Bun was found on Path, but real Node.js >=' + $NodeMin + ' is missing. ' + $NodeDownloadHint))
      } else {
        $blockers.Add(('Node.js is not installed or not on Path. ' + $NodeDownloadHint))
      }
    } else {
      $nodeExe = $nodeCmd.Source
      $leaf = ([System.IO.Path]::GetFileNameWithoutExtension((Get-CanonicalPath $nodeExe))).ToLowerInvariant()
      $isBun = ($leaf -eq 'bun' -or $leaf -eq 'bunx' -or $leaf.StartsWith('bun-'))
      $nodeRes = $null
      if (-not $isBun) {
        $nodeRes = Invoke-NativeWithEnv -Executable $nodeExe -Arguments @('-v')
        if ($nodeRes.Combined -match '(?i)bun') {
          $isBun = $true
        } else {
          $bunProbe = Invoke-NativeWithEnv -Executable $nodeExe -Arguments @('-p', "process.versions && process.versions.bun ? 'bun' : ''")
          $isBun = ($bunProbe.ExitCode -eq 0 -and $bunProbe.Text -eq 'bun')
        }
      }
      if ($isBun) {
        $blockers.Add(('The node command at ' + $nodeExe + ' points to Bun. ' + $NodeDownloadHint))
      } else {
        $parsedNode = if ($nodeRes.ExitCode -eq 0) { Parse-StrictVersion -Raw $nodeRes.FirstLine -RequireV $true } else { $null }
        if ($null -eq $parsedNode -or $parsedNode -lt ([version]$NodeMin)) {
          $blockers.Add(('Unsupported Node.js version (' + $nodeRes.FirstLine + '). Requires stable Node.js >=' + $NodeMin + ' (https://nodejs.org/en/download).'))
        } else {
          $nodeVer = $parsedNode
        }
      }
    }

    $npmProbeEnv = @{ 'npm_config_update_notifier' = 'false'; 'npm_config_logs_max' = '0'; 'npm_config_loglevel' = 'silent' }
    $npmCmd = Get-Command npm.cmd, npm -ErrorAction SilentlyContinue | Select-Object -First 1
    $npmExe = if ($null -ne $npmCmd) { $npmCmd.Source } else { '' }
    $npmVer = $null
    if ([string]::IsNullOrEmpty($npmExe)) {
      $blockers.Add(('npm.cmd is not installed or not on Path (requires >=' + $NpmMin + ').'))
    } else {
      if ($IsWin -and -not $npmExe.EndsWith('.cmd', [System.StringComparison]::OrdinalIgnoreCase)) {
        $sibling = Join-Path (Split-Path -Parent $npmExe) 'npm.cmd'
        if (Test-Path -LiteralPath $sibling -PathType Leaf) {
          $npmExe = $sibling
        } else {
          $blockers.Add(('Expected npm.cmd paired with Node.js, but resolved ' + $npmExe + '.'))
          $npmExe = ''
        }
      }
      if (-not [string]::IsNullOrEmpty($npmExe)) {
        $npmRes = Invoke-NativeWithEnv -Executable $npmExe -Arguments @('-v') -EnvOverrides $npmProbeEnv
        $parsedNpm = if ($npmRes.ExitCode -eq 0) { Parse-StrictVersion -Raw $npmRes.FirstLine } else { $null }
        if ($null -eq $parsedNpm -or $parsedNpm -lt ([version]$NpmMin)) {
          $blockers.Add(('Unsupported npm version (' + $npmRes.FirstLine + '). Requires stable npm >=' + $NpmMin + '.'))
        } else {
          $npmVer = $parsedNpm
        }
      }
    }

    if ($null -ne $nodeVer -and $null -ne $npmVer -and $npmVer.Major -eq 12 -and $nodeVer.Major -eq 25) {
      $blockers.Add(('Node.js 25.x is incompatible with npm 12.x. Install Node.js 24 LTS (>=' + $NodeMin + ') or 26+ with its bundled npm.'))
    }

    $gitEnv = @{ 'GIT_TERMINAL_PROMPT' = '0'; 'GIT_SSH_COMMAND' = $SshBlocker }
    $gitCmd = Get-Command git.exe, git -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $gitCmd) {
      $blockers.Add('Git is not installed or not on Path (requires Git with HTTPS support; https://git-scm.com/downloads).')
    } else {
      $hasHttps = ($null -ne (Get-Command git-remote-https -ErrorAction SilentlyContinue))
      if (-not $hasHttps) {
        $execRes = Invoke-NativeWithEnv -Executable $gitCmd.Source -Arguments @('--exec-path') -EnvOverrides $gitEnv
        if ($execRes.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($execRes.FirstLine)) {
          $hasHttps = (Test-Path -LiteralPath (Join-Path $execRes.FirstLine 'git-remote-https.exe') -PathType Leaf) -or
                      (Test-Path -LiteralPath (Join-Path $execRes.FirstLine 'git-remote-https') -PathType Leaf)
        }
      }
      if (-not $hasHttps) { $blockers.Add('Git HTTPS transport helper (git-remote-https) was not found.') }
      $urlRes = Invoke-NativeWithEnv -Executable $gitCmd.Source -Arguments @('ls-remote', '--get-url', $RepoHttpsUrl) -EnvOverrides $gitEnv
      if ($urlRes.ExitCode -ne 0 -or $urlRes.FirstLine -ne $RepoHttpsUrl) {
        $blockers.Add(('Git rewrites ' + $RepoHttpsUrl + ' to ' + (Redact-Url $urlRes.FirstLine) + ' (inspect: git config --show-origin --get-regexp "^url\..*\.insteadOf$").'))
      }
    }

    if ($blockers.Count -gt 0) {
      Write-Host 'Preflight failed before making any changes:'
      foreach ($b in $blockers) { Write-Host ('- ' + $b) }
      Write-Host ('Then retry: ' + $RetryCmd)
      throw 'Preflight prerequisites are not satisfied.'
    }

    # 2. Resolve npm prefix and check writability without probe files.
    $prefixRes = Invoke-NativeWithEnv -Executable $npmExe -Arguments @('prefix', '-g') -EnvOverrides $npmProbeEnv
    $rootRes = Invoke-NativeWithEnv -Executable $npmExe -Arguments @('root', '-g') -EnvOverrides $npmProbeEnv
    if ($prefixRes.ExitCode -ne 0 -or $rootRes.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($prefixRes.FirstLine) -or [string]::IsNullOrWhiteSpace($rootRes.FirstLine)) {
      throw 'Unable to read global npm prefix or root.'
    }
    $npmPrefix = $prefixRes.FirstLine.TrimEnd('\', '/')
    $npmRoot = $rootRes.FirstLine.TrimEnd('\', '/')
    $scopeDir = Join-Path $npmRoot '@presswow'
    $pkgDir = Join-Path $scopeDir 'gutendocs'
    $launcherCmd = Join-Path $npmPrefix 'gutendocs.cmd'
    $launcherPs1 = Join-Path $npmPrefix 'gutendocs.ps1'

    if (-not (Test-DirectoriesWritableNoProbe @($npmPrefix, $npmRoot, $scopeDir))) {
      $userPrefix = Join-Path $env:LOCALAPPDATA 'npm'
      Write-Host ('Global npm prefix ' + $npmPrefix + ' is not writable by the current user.')
      Write-Host ''
      Write-Host 'Configure a user-local npm prefix and retry:'
      Write-Host ('  1. npm config set prefix "' + $userPrefix + '" --location=user')
      Write-Host ('  2. Add "' + $userPrefix + '" to your Windows User Path environment variable.')
      Write-Host '  3. Open a fresh PowerShell terminal.'
      Write-Host ('  4. Retry: ' + $RetryCmd)
      throw ('Global npm prefix ' + $npmPrefix + ' is not writable.')
    }

    # 3. Verify destination and run direct npm install from an empty temp directory.
    Assert-SafeDestination -PrefixDir $npmPrefix -PkgDir $pkgDir

    $workDir = Join-Path ([System.IO.Path]::GetTempPath()) ('gutendocs-install-' + [System.Guid]::NewGuid().ToString('N'))
    [void](New-Item -ItemType Directory -Path $workDir -Force)
    try {
      $savedEnv = Set-ProcessEnv -Overrides @{
        'GIT_TERMINAL_PROMPT'        = '0'
        'GIT_SSH_COMMAND'            = $SshBlocker
        'npm_config_update_notifier' = 'false'
        'npm_config_fund'            = 'false'
      }
      Push-Location -LiteralPath $workDir
      try {
        $global:LASTEXITCODE = 0
        & $npmExe install -g --allow-git=root ('github:' + $RepoSlug)
        if ($LASTEXITCODE -ne 0) {
          throw ('npm install failed with exit code ' + $LASTEXITCODE + '. Retry with: ' + $RetryCmd)
        }
      } finally {
        [void](Set-ProcessEnv -Overrides $savedEnv)
        Pop-Location
      }
    } finally {
      if (Test-Path -LiteralPath $workDir) {
        Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue
      }
    }

    # 4. Post-install verification.
    if (-not (Test-Path -LiteralPath $launcherCmd -PathType Leaf)) {
      throw ('Expected launcher was not found at ' + $launcherCmd + '. Retry with: ' + $RetryCmd)
    }
    $absCheck = Invoke-LauncherVersionCheck -ResolvedSource $launcherCmd -LauncherCmdPath $launcherCmd
    if (-not $absCheck.Ok) {
      throw ('Installed launcher verification failed at ' + $launcherCmd + ' (got "' + $absCheck.Line + '"). Retry with: ' + $RetryCmd)
    }

    $resolvedCmd = Get-Command gutendocs -ErrorAction SilentlyContinue
    $currentPathOk = $false
    $policyBlocked = $false
    if ($null -ne $resolvedCmd) {
      $src = $resolvedCmd.Source
      if (-not (Test-PathEqual (Split-Path -Parent $src) $npmPrefix) -or -not ((Test-PathEqual $src $launcherCmd) -or (Test-PathEqual $src $launcherPs1))) {
        throw ('Path resolves gutendocs to ' + $src + ' instead of ' + $launcherCmd + ' or ' + $launcherPs1 + '.')
      }
      if (-not (Test-PathEqual $src $launcherCmd)) {
        $pathCheck = Invoke-LauncherVersionCheck -ResolvedSource $src -LauncherCmdPath $launcherCmd
        if (-not $pathCheck.Ok) {
          throw ('Path verification failed for ' + $src + ' (got "' + $pathCheck.Line + '"). Retry with: ' + $RetryCmd)
        }
        $policyBlocked = $pathCheck.PolicyBlocked
      }
      $currentPathOk = $true
    }

    Write-Host ('Installed Gutendocs: ' + $absCheck.Line)
    Write-Host ('Launcher: ' + $launcherCmd)
    if ($policyBlocked) {
      Write-Host 'Note: Windows PowerShell execution policy blocked gutendocs.ps1; verified gutendocs.cmd instead. Run gutendocs.cmd directly without changing execution policy.'
    }
    if (-not $currentPathOk -or -not (Test-FreshTerminalPath -ExpectedLauncherCmd $launcherCmd -ExpectedLauncherPs1 $launcherPs1)) {
      Write-Host ''
      Write-Host ('Add "' + $npmPrefix + '" to your Windows User Path environment variable and open a fresh PowerShell terminal.')
    }
    Write-Host ''
    Write-Host 'Next step: gutendocs init my-docs'
  } finally {
    Pop-Location
  }
}
