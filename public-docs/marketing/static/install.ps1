# Gutendocs website installer for Windows PowerShell 5.1 and PowerShell 7+.
# Copyright (c) 2026 Stefanie Hetjens
# Licensed under the MIT License: https://github.com/PressWOW/gutendocs/blob/main/LICENSE

[CmdletBinding()]
param([switch]$Main)

& {
  $ErrorActionPreference = 'Stop'

  $RepoSlug = 'PressWOW/gutendocs'
  $ArchiveUrl = 'https://codeload.github.com/PressWOW/gutendocs/tar.gz/refs/heads/main'
  $PkgName = '@presswow/gutendocs'
  $ScriptUrl = 'https://gutendocs.com/install.ps1'
  $RetryCmd = 'irm ' + $ScriptUrl + ' | iex'
  $NodeMin = '24.18.0'
  $NpmMin = '11.16.0'
  $NodeHint = "WordPress Playground and PHP-WASM require real Node.js >=$NodeMin (https://nodejs.org/en/download)."
  $ShimNames = @('gutendocs', 'gutendocs.cmd', 'gutendocs.ps1')
  $SemverRe = '(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)'
  $VersionPattern = '\A(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)'
  $InstallArgs = @('--@presswow:registry=https://registry.npmjs.org/', ($PkgName + '@latest'))
  if ($Main) {
    $InstallArgs = @('--allow-remote=root', $ArchiveUrl)
    $VersionPattern += ' \(github ' + [regex]::Escape($RepoSlug) + '#[0-9a-fA-F]{40}\)'
    $RetryCmd = '.\install.ps1 -Main'
  }
  $VersionPattern += '\z'
  $IsWin = ([Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT)

  function Set-ProcessEnv([hashtable]$Overrides) {
    $saved = @{}
    foreach ($k in $Overrides.Keys) {
      $saved[$k] = [Environment]::GetEnvironmentVariable($k, 'Process')
      [Environment]::SetEnvironmentVariable($k, $Overrides[$k], 'Process')
    }
    return $saved
  }

  function Parse-StrictVersion([string]$Raw, [bool]$RequireV = $false) {
    if ([string]::IsNullOrEmpty($Raw)) { return $null }
    $prefix = if ($RequireV) { 'v' } else { '' }
    $m = [regex]::Match($Raw.Trim(), "\A$prefix($SemverRe)\z")
    if ($m.Success) { return [version]$m.Groups[1].Value }
    return $null
  }

  function Get-CanonicalPath([string]$InputPath) {
    if ([string]::IsNullOrEmpty($InputPath)) { return '' }
    $clean = $InputPath.Trim().TrimEnd('\', '/')
    try { $full = [IO.Path]::GetFullPath($clean) } catch { $full = $clean }
    try {
      if (Test-Path -LiteralPath $full) {
        $item = Get-Item -LiteralPath $full -Force -ErrorAction Stop
        if ($item.PSObject.Properties['Target'] -and $item.Target) {
          $t = if ($item.Target -is [array]) { $item.Target[0] } else { $item.Target }
          if (-not [string]::IsNullOrEmpty($t)) {
            $joined = if ([IO.Path]::IsPathRooted($t)) { $t } else { Join-Path (Split-Path -Parent $full) $t }
            return [IO.Path]::GetFullPath($joined).TrimEnd('\', '/')
          }
        }
        return $item.FullName.TrimEnd('\', '/')
      }
    } catch {}
    return $full.TrimEnd('\', '/')
  }

  function Test-PathEqual([string]$A, [string]$B) {
    [string]::Equals((Get-CanonicalPath $A), (Get-CanonicalPath $B), [StringComparison]::OrdinalIgnoreCase)
  }

  function Test-IsReparsePoint([string]$TargetPath) {
    if (-not (Test-Path -LiteralPath $TargetPath)) { return $false }
    try {
      (((Get-Item -LiteralPath $TargetPath -Force -ErrorAction Stop).Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)
    } catch {
      $false
    }
  }

  function Test-DirectoriesWritableNoProbe([string[]]$TargetPaths) {
    $fsr = [Security.AccessControl.FileSystemRights]
    $baseRights = [int]($fsr::CreateFiles -bor $fsr::CreateDirectories -bor $fsr::Traverse)
    $deleteRight = [int]$fsr::Delete
    $deleteAny = [int]($fsr::Delete -bor $fsr::DeleteSubdirectoriesAndFiles)
    $traverseInt = [int]$fsr::Traverse
    $checkedDirs = @{}
    $checkedAncestors = @{}
    $sidCache = @{}

    function Get-DirectoryAccessMasks([string]$DirToCheck) {
      $allow = 0
      $deny = 0
      foreach ($rule in (Get-Acl -LiteralPath $DirToCheck -ErrorAction Stop).Access) {
        if (($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -ne 0) { continue }
        $idKey = $rule.IdentityReference.Value
        if (-not $sidCache.ContainsKey($idKey)) {
          try { $sidCache[$idKey] = $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } catch { $sidCache[$idKey] = '' }
        }
        if (-not $sids.Contains($sidCache[$idKey])) { continue }
        $raw = [int]$rule.FileSystemRights
        $mapped = $raw
        if (($raw -band 0x10000000) -ne 0) { $mapped = $mapped -bor [int]$fsr::FullControl }
        if (($raw -band 0x40000000) -ne 0) { $mapped = $mapped -bor [int]($fsr::CreateFiles -bor $fsr::CreateDirectories -bor $fsr::Write) }
        if (($raw -band 0x20000000) -ne 0) { $mapped = $mapped -bor [int]($fsr::Traverse -bor $fsr::ExecuteFile) }
        if ($rule.AccessControlType -eq [Security.AccessControl.AccessControlType]::Deny) { $deny = $deny -bor $mapped }
        elseif ($rule.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow) { $allow = $allow -bor $mapped }
      }
      return [pscustomobject]@{ Allow = $allow; Deny = $deny }
    }

    try {
      $sids = $null
      if ($IsWin) {
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        $sids = [Collections.Generic.HashSet[string]]::new()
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
        if (-not $IsWin -or $checkedDirs.ContainsKey($cur)) { continue }

        $curMasks = Get-DirectoryAccessMasks $cur
        if (($curMasks.Deny -band ($baseRights -bor $deleteRight)) -ne 0) { return $false }
        if (($curMasks.Allow -band $baseRights) -ne $baseRights -or ($curMasks.Allow -band $deleteAny) -eq 0) { return $false }
        $checkedDirs[$cur] = $true

        $anc = Split-Path -Parent $cur
        while (-not [string]::IsNullOrEmpty($anc) -and $anc -ne $cur -and -not $checkedAncestors.ContainsKey($anc)) {
          if (Test-Path -LiteralPath $anc -PathType Container) {
            $ancMasks = Get-DirectoryAccessMasks $anc
            if (($ancMasks.Deny -band $traverseInt) -ne 0 -or ($ancMasks.Allow -band $traverseInt) -ne $traverseInt) { return $false }
          }
          $checkedAncestors[$anc] = $true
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

  function Invoke-NativeWithEnv([string]$Executable, [string[]]$Arguments, [hashtable]$EnvOverrides = @{}) {
    $saved = Set-ProcessEnv $EnvOverrides
    $prevEap = $ErrorActionPreference
    try {
      $ErrorActionPreference = 'Continue'
      $global:LASTEXITCODE = 0
      $out = & $Executable @Arguments 2>&1
      $code = if ($null -eq $LASTEXITCODE) { 0 } else { [int]$LASTEXITCODE }
      $stdout = [Collections.Generic.List[string]]::new()
      $combined = [Collections.Generic.List[string]]::new()
      foreach ($item in $out) {
        if ($item -is [Management.Automation.ErrorRecord]) {
          if ($item.Exception -is [Management.Automation.PSSecurityException]) { throw $item.Exception }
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
        Text      = ($stdout -join "`n")
        Combined  = ($combined -join ' ')
      }
    } finally {
      $ErrorActionPreference = $prevEap
      [void](Set-ProcessEnv $saved)
    }
  }

  function Assert-SafeDestination([string]$PrefixDir, [string]$PkgDir) {
    $expectedShims = @($ShimNames | ForEach-Object { Get-CanonicalPath (Join-Path $PrefixDir $_) })

    foreach ($cmdItem in @(Get-Command gutendocs -All -ErrorAction SilentlyContinue)) {
      if ($cmdItem.CommandType -in @('Alias', 'Function', 'Filter')) {
        throw "A PowerShell $($cmdItem.CommandType) named gutendocs shadows the CLI binary. Remove it and retry: $RetryCmd"
      }
      if ([string]::IsNullOrEmpty($cmdItem.Source)) { continue }
      $candCanon = Get-CanonicalPath $cmdItem.Source
      if (-not ((Test-PathEqual (Split-Path -Parent $cmdItem.Source) $PrefixDir) -and ($expectedShims -contains $candCanon))) {
        $d = Split-Path -Parent $candCanon
        while (-not [string]::IsNullOrEmpty($d)) {
          if (Test-Path -LiteralPath (Join-Path $d '.git')) {
            throw "Found a linked or checkout gutendocs install at $($cmdItem.Source). Unlink it first: npm unlink -g $PkgName"
          }
          $p = Split-Path -Parent $d
          if ($p -eq $d) { break }
          $d = $p
        }
        throw "Found a shadowing gutendocs command at $($cmdItem.Source) (expected inside $PrefixDir). Leaving it untouched."
      }
    }

    if (Test-Path -LiteralPath $PkgDir) {
      if ((Test-IsReparsePoint $PkgDir) -or (Test-Path -LiteralPath (Join-Path $PkgDir '.git'))) {
        throw "Existing gutendocs package at $PkgDir is a linked checkout. Unlink it first: npm unlink -g $PkgName"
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
        throw "Existing package at $PkgDir is not a verified $PkgName install. Leaving it untouched."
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
        throw "Existing launcher shim at $sp does not target $PkgName. Leaving it untouched."
      }
    }
  }

  function Invoke-LauncherVersionCheck([string]$ResolvedSource, [string]$LauncherCmdPath) {
    $policyBlocked = $false
    try {
      $res = Invoke-NativeWithEnv $ResolvedSource @('--version')
    } catch [Management.Automation.PSSecurityException] {
      if (-not $ResolvedSource.EndsWith('.ps1', [StringComparison]::OrdinalIgnoreCase)) { throw }
      $policyBlocked = $true
      $res = Invoke-NativeWithEnv $LauncherCmdPath @('--version')
    }
    return [pscustomobject]@{
      Ok            = ($res.ExitCode -eq 0 -and ($res.Text -cmatch $VersionPattern))
      PolicyBlocked = $policyBlocked
      Text          = $res.Text
    }
  }

  function Test-FreshTerminalPath([string]$ExpectedLauncherCmd, [string]$ExpectedLauncherPs1) {
    $parts = @('Machine', 'User') | ForEach-Object { [Environment]::GetEnvironmentVariable('Path', $_) } |
             Where-Object { -not [string]::IsNullOrEmpty($_) } |
             ForEach-Object { [Environment]::ExpandEnvironmentVariables($_) }
    $freshPath = $parts -join [IO.Path]::PathSeparator
    if ([string]::IsNullOrEmpty($freshPath)) { return $false }

    $saved = Set-ProcessEnv @{ 'Path' = $freshPath }
    try {
      $cmd = Get-Command gutendocs -CommandType Application, ExternalScript -ErrorAction SilentlyContinue | Select-Object -First 1
      return ($null -ne $cmd -and -not [string]::IsNullOrWhiteSpace($cmd.Source) -and ((Test-PathEqual $cmd.Source $ExpectedLauncherCmd) -or (Test-PathEqual $cmd.Source $ExpectedLauncherPs1)))
    } finally {
      [void](Set-ProcessEnv $saved)
    }
  }

  $neutralRoot = [IO.Path]::GetPathRoot($env:USERPROFILE)
  if ([string]::IsNullOrEmpty($neutralRoot)) { $neutralRoot = [IO.Path]::GetPathRoot((Get-Location).Path) }

  Push-Location -LiteralPath $neutralRoot
  try {
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072 } catch {}

    if ($IsWin) {
      try {
        $principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
        $isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
      } catch {
        throw "Unable to verify ordinary non-admin user context: $($_.Exception.Message)"
      }
      if ($isAdmin) {
        throw "Do not run this installer from an elevated Administrator terminal. Run as an ordinary user: $RetryCmd"
      }
    }

    # 1. Tool preflight (Node, npm).
    $blockers = [Collections.Generic.List[string]]::new()
    $nodeCmd = Get-Command node.exe, node -ErrorAction SilentlyContinue | Select-Object -First 1
    $nodeVer = $null
    if ($null -eq $nodeCmd) {
      if ($null -ne (Get-Command bun -ErrorAction SilentlyContinue)) {
        $blockers.Add("Bun was found on Path, but real Node.js >=$NodeMin is missing. $NodeHint")
      } else {
        $blockers.Add("Node.js is not installed or not on Path. $NodeHint")
      }
    } else {
      $nodeExe = $nodeCmd.Source
      $leaf = ([IO.Path]::GetFileNameWithoutExtension((Get-CanonicalPath $nodeExe))).ToLowerInvariant()
      $isBun = ($leaf -eq 'bun' -or $leaf -eq 'bunx' -or $leaf.StartsWith('bun-'))
      $nodeVersionRaw = ''
      if (-not $isBun) {
        $nodeRes = Invoke-NativeWithEnv $nodeExe @('-p', "process.versions && process.versions.bun ? 'bun' : process.version")
        if ($nodeRes.Combined -match '(?i)bun') {
          $isBun = $true
        } elseif ($nodeRes.ExitCode -eq 0 -and -not [string]::IsNullOrEmpty($nodeRes.FirstLine)) {
          $nodeVersionRaw = $nodeRes.FirstLine
        } else {
          $verRes = Invoke-NativeWithEnv $nodeExe @('-v')
          if ($verRes.Combined -match '(?i)bun') { $isBun = $true }
          elseif ($verRes.ExitCode -eq 0) { $nodeVersionRaw = $verRes.FirstLine }
        }
      }
      if ($isBun) {
        $blockers.Add("The node command at $nodeExe points to Bun. $NodeHint")
      } else {
        $nodeVer = Parse-StrictVersion $nodeVersionRaw $true
        if ($null -eq $nodeVer -or $nodeVer -lt ([version]$NodeMin)) {
          $nodeVer = $null
          $blockers.Add("Unsupported Node.js version ($nodeVersionRaw). Requires stable Node.js >=$NodeMin (https://nodejs.org/en/download).")
        }
      }
    }

    $npmProbeEnv = @{ 'npm_config_update_notifier' = 'false'; 'npm_config_logs_max' = '0'; 'npm_config_loglevel' = 'silent' }
    $npmCmd = Get-Command npm.cmd, npm -ErrorAction SilentlyContinue | Select-Object -First 1
    $npmExe = if ($null -ne $npmCmd) { $npmCmd.Source } else { '' }
    $npmVer = $null
    if ([string]::IsNullOrEmpty($npmExe)) {
      $blockers.Add("npm.cmd is not installed or not on Path (requires >=$NpmMin).")
    } else {
      if ($IsWin -and -not $npmExe.EndsWith('.cmd', [StringComparison]::OrdinalIgnoreCase)) {
        $sibling = Join-Path (Split-Path -Parent $npmExe) 'npm.cmd'
        if (Test-Path -LiteralPath $sibling -PathType Leaf) {
          $npmExe = $sibling
        } else {
          $blockers.Add("Expected npm.cmd paired with Node.js, but resolved $npmExe.")
          $npmExe = ''
        }
      }
      if (-not [string]::IsNullOrEmpty($npmExe)) {
        $npmRes = Invoke-NativeWithEnv $npmExe @('-v') $npmProbeEnv
        $npmVer = if ($npmRes.ExitCode -eq 0) { Parse-StrictVersion $npmRes.FirstLine } else { $null }
        if ($null -eq $npmVer -or $npmVer -lt ([version]$NpmMin)) {
          $npmVer = $null
          $blockers.Add("Unsupported npm version ($($npmRes.FirstLine)). Requires stable npm >=$NpmMin.")
        }
      }
    }

    if ($null -ne $nodeVer -and $null -ne $npmVer -and $npmVer.Major -eq 12 -and $nodeVer.Major -eq 25) {
      $blockers.Add("Node.js 25.x is incompatible with npm 12.x. Install Node.js 24 LTS (>=$NodeMin) or 26+ with its bundled npm.")
    }

    if ($blockers.Count -gt 0) {
      Write-Host 'Preflight failed before making any changes:'
      foreach ($b in $blockers) { Write-Host "- $b" }
      Write-Host "Then retry: $RetryCmd"
      throw 'Preflight prerequisites are not satisfied.'
    }

    # 2. Resolve npm prefix and check writability without probe files.
    $prefixRes = Invoke-NativeWithEnv $npmExe @('prefix', '-g') $npmProbeEnv
    if ($prefixRes.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($prefixRes.FirstLine)) {
      throw 'Unable to read global npm prefix.'
    }
    $npmPrefix = $prefixRes.FirstLine.TrimEnd('\', '/')
    $npmRoot = if ($IsWin) { Join-Path $npmPrefix 'node_modules' } else { Join-Path (Join-Path $npmPrefix 'lib') 'node_modules' }
    $scopeDir = Join-Path $npmRoot '@presswow'
    $pkgDir = Join-Path $scopeDir 'gutendocs'
    $launcherCmd = Join-Path $npmPrefix 'gutendocs.cmd'
    $launcherPs1 = Join-Path $npmPrefix 'gutendocs.ps1'

    if (-not (Test-DirectoriesWritableNoProbe @($npmPrefix, $npmRoot, $scopeDir))) {
      $userPrefix = Join-Path $env:LOCALAPPDATA 'npm'
      Write-Host "Global npm prefix $npmPrefix is not writable by the current user.`n`nConfigure a user-local npm prefix and retry:`n  1. npm config set prefix `"$userPrefix`" --location=user`n  2. Add `"$userPrefix`" to your Windows User Path environment variable.`n  3. Open a fresh PowerShell terminal.`n  4. Retry: $RetryCmd"
      throw "Global npm prefix $npmPrefix is not writable."
    }

    # 3. Verify destination and run direct npm install from an empty temp directory.
    Assert-SafeDestination $npmPrefix $pkgDir

    $workDir = Join-Path ([IO.Path]::GetTempPath()) ('gutendocs-install-' + [Guid]::NewGuid().ToString('N'))
    [void](New-Item -ItemType Directory -Path $workDir -Force)
    try {
      $savedEnv = Set-ProcessEnv @{
        'npm_config_update_notifier' = 'false'
        'npm_config_fund'            = 'false'
      }
      Push-Location -LiteralPath $workDir
      try {
        $global:LASTEXITCODE = 0
        & $npmExe install -g @InstallArgs
        if ($LASTEXITCODE -ne 0) {
          throw "npm install failed with exit code $LASTEXITCODE. Retry with: $RetryCmd"
        }
      } finally {
        [void](Set-ProcessEnv $savedEnv)
        Pop-Location
      }
    } finally {
      if (Test-Path -LiteralPath $workDir) {
        Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue
      }
    }

    # 4. Post-install verification.
    if (-not (Test-Path -LiteralPath $launcherCmd -PathType Leaf)) {
      throw "Expected launcher was not found at $launcherCmd. Retry with: $RetryCmd"
    }
    $absCheck = Invoke-LauncherVersionCheck $launcherCmd $launcherCmd
    if (-not $absCheck.Ok) {
      throw "Installed launcher verification failed at $launcherCmd (got `"$($absCheck.Text)`"). Retry with: $RetryCmd"
    }

    $resolvedCmd = Get-Command gutendocs -ErrorAction SilentlyContinue
    $currentPathOk = $false
    $policyBlocked = $false
    if ($null -ne $resolvedCmd) {
      $src = $resolvedCmd.Source
      if (-not (Test-PathEqual (Split-Path -Parent $src) $npmPrefix) -or -not ((Test-PathEqual $src $launcherCmd) -or (Test-PathEqual $src $launcherPs1))) {
        throw "Path resolves gutendocs to $src instead of $launcherCmd or $launcherPs1."
      }
      if (-not (Test-PathEqual $src $launcherCmd)) {
        $pathCheck = Invoke-LauncherVersionCheck $src $launcherCmd
        if (-not $pathCheck.Ok) {
          throw "Path verification failed for $src (got `"$($pathCheck.Text)`"). Retry with: $RetryCmd"
        }
        $policyBlocked = $pathCheck.PolicyBlocked
      }
      $currentPathOk = $true
    }

    Write-Host "Installed Gutendocs: $($absCheck.Text)"
    Write-Host "Launcher: $launcherCmd"
    if ($policyBlocked) {
      Write-Host 'Note: Windows PowerShell execution policy blocked gutendocs.ps1; verified gutendocs.cmd instead. Run gutendocs.cmd directly without changing execution policy.'
    }
    if (-not $currentPathOk -or -not (Test-FreshTerminalPath $launcherCmd $launcherPs1)) {
      Write-Host "`nAdd `"$npmPrefix`" to your Windows User Path environment variable and open a fresh PowerShell terminal."
    }
    Write-Host "`nNext step: gutendocs init my-docs"
  } finally {
    Pop-Location
  }
}
