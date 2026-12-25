import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const INSTALL_PS1 = path.join(REPO_ROOT, 'public-docs', 'marketing', 'static', 'install.ps1');
const INSTALL_SH = path.join(REPO_ROOT, 'public-docs', 'marketing', 'static', 'install.sh');

const PS1_BYTES = readFileSync(INSTALL_PS1);
const PS1_TEXT = PS1_BYTES.toString('utf8');
const SH_TEXT = readFileSync(INSTALL_SH, 'utf8');

function extractShConstant(name) {
  const match = new RegExp(`^\\s*${name}="([^"]+)"`, 'm').exec(SH_TEXT);
  assert.ok(match, `expected ${name} constant in install.sh`);
  return match[1];
}

function extractPs1Constant(name) {
  const match = new RegExp(`^\\s*\\$${name}\\s*=\\s*'([^']+)'`, 'm').exec(PS1_TEXT);
  assert.ok(match, `expected $${name} constant in install.ps1`);
  return match[1];
}

function isHereStringEnd(source, idx, quote) {
  return (idx === 0 || source[idx - 1] === '\n') && source[idx] === quote && source[idx + 1] === '@';
}

function scanPowerShell(source, { keepStrings = true } = {}) {
  let out = '';
  let depth = 0;
  let minDepth = 0;
  let maxDepth = 0;
  let zeroTransitions = 0;
  let inSingle = false;
  let inDouble = false;
  let inHereSingle = false;
  let inHereDouble = false;
  let inBlockComment = false;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];

    if (inBlockComment) {
      if (ch === '#' && next === '>') {
        inBlockComment = false;
        i++;
      } else if (ch === '\n') {
        out += '\n';
      }
      continue;
    }
    if (inHereSingle) {
      if (isHereStringEnd(source, i, "'")) {
        inHereSingle = false;
        if (keepStrings) out += "'@";
        i++;
      } else if (keepStrings || ch === '\n') {
        out += ch;
      }
      continue;
    }
    if (inHereDouble) {
      if (isHereStringEnd(source, i, '"')) {
        inHereDouble = false;
        if (keepStrings) out += '"@';
        i++;
      } else if (keepStrings || ch === '\n') {
        out += ch;
      }
      continue;
    }
    if (inSingle) {
      if (keepStrings) out += ch;
      if (ch === "'" && next === "'") {
        if (keepStrings) out += next;
        i++;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (keepStrings) out += ch;
      if (ch === '`' && next !== undefined) {
        if (keepStrings) out += next;
        i++;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === '<' && next === '#') {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === '#') {
      while (i < source.length && source[i] !== '\n') i++;
      if (i < source.length) out += '\n';
      continue;
    }
    if (ch === '@' && next === "'" && (source[i + 2] === '\n' || source[i + 2] === '\r')) {
      inHereSingle = true;
      if (keepStrings) out += "@'";
      i++;
      continue;
    }
    if (ch === '@' && next === '"' && (source[i + 2] === '\n' || source[i + 2] === '\r')) {
      inHereDouble = true;
      if (keepStrings) out += '@"';
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      if (keepStrings) out += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      if (keepStrings) out += ch;
      continue;
    }
    if (ch === '{') {
      depth++;
      if (depth > maxDepth) maxDepth = depth;
    } else if (ch === '}') {
      depth--;
      if (depth < minDepth) minDepth = depth;
      if (depth === 0) zeroTransitions++;
    }
    out += ch;
  }

  return { text: out, depth, minDepth, maxDepth, zeroTransitions };
}

function extractFunctionBody(source, fnName) {
  const startMatch = new RegExp(`function\\s+${fnName}\\s*\\{`).exec(source);
  assert.ok(startMatch, `expected function ${fnName} in install.ps1`);
  const braceIdx = startMatch.index + startMatch[0].length - 1;
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inHereSingle = false;
  let inHereDouble = false;
  let inBlockComment = false;

  for (let i = braceIdx; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (inBlockComment) {
      if (ch === '#' && next === '>') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inHereSingle) {
      if (isHereStringEnd(source, i, "'")) {
        inHereSingle = false;
        i++;
      }
      continue;
    }
    if (inHereDouble) {
      if (isHereStringEnd(source, i, '"')) {
        inHereDouble = false;
        i++;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'" && next === "'") i++;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '`' && next !== undefined) i++;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === '<' && next === '#') {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === '#') {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '@' && next === "'" && (source[i + 2] === '\n' || source[i + 2] === '\r')) {
      inHereSingle = true;
      i++;
      continue;
    }
    if (ch === '@' && next === '"' && (source[i + 2] === '\n' || source[i + 2] === '\r')) {
      inHereDouble = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return {
          body: source.slice(braceIdx + 1, i),
          endIndex: i,
        };
      }
    }
  }
  throw new Error(`unclosed function body: ${fnName}`);
}

test('install.ps1 metadata, LF-only, no BOM, strictly ASCII-only, and single complete-download wrapper', () => {
  const st = lstatSync(INSTALL_PS1);
  assert.equal(st.isFile(), true, 'install.ps1 must be a regular non-symlink file');
  if (process.platform !== 'win32') {
    const mode = st.mode & 0o777;
    assert.equal(mode & 0o111, 0, `install.ps1 must not be executable, got 0${mode.toString(8)}`);
    assert.equal(mode & 0o444, 0o444, `install.ps1 must be world-readable, got 0${mode.toString(8)}`);
    assert.equal(mode & 0o002, 0, `install.ps1 must not be world-writable, got 0${mode.toString(8)}`);
  }
  if (existsSync(path.join(REPO_ROOT, '.git'))) {
    const gitMode = spawnSync('git', ['ls-files', '-s', '--', 'public-docs/marketing/static/install.ps1'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.equal(gitMode.error, undefined);
    assert.equal(gitMode.status, 0, gitMode.stderr);
    assert.match(gitMode.stdout, /^100644\s+[0-9a-f]{40,64}\s+0\tpublic-docs\/marketing\/static\/install\.ps1$/m);
  }
  assert.match(PS1_TEXT, /Business Source License 1\.1 \(BSL 1\.1\)/);

  assert.equal(PS1_BYTES.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, 'no UTF-8 BOM allowed');
  assert.equal(PS1_BYTES.includes(0x0d), false, 'must use LF-only line endings (no CR)');

  const badBytes = [];
  for (let i = 0; i < PS1_BYTES.length; i++) {
    const b = PS1_BYTES[i];
    if (b !== 0x09 && b !== 0x0a && (b < 0x20 || b > 0x7e)) {
      badBytes.push({ offset: i, byte: `0x${b.toString(16).padStart(2, '0')}` });
    }
  }
  assert.deepEqual(badBytes, [], `install.ps1 must be strictly ASCII-only for PS 5.1 safety: ${JSON.stringify(badBytes.slice(0, 5))}`);

  const scan = scanPowerShell(PS1_TEXT, { keepStrings: true });
  const codeLines = scan.text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  assert.equal(codeLines[0], '& {', 'first non-comment statement must open & {');
  assert.equal(codeLines[1], 'function Main {', 'second statement must declare function Main {');
  assert.equal(codeLines.at(-2), 'Main', 'penultimate statement must call Main');
  assert.equal(codeLines.at(-1), '}', 'last statement must close wrapper }');

  assert.equal(scan.depth, 0, 'brace depth must end at 0');
  assert.equal(scan.minDepth, 0, 'brace depth must never go negative');
  assert.ok(scan.maxDepth >= 2, 'expected nested wrapper + function braces');
  assert.equal(scan.zeroTransitions, 1, 'wrapper must close once at the very end of the file');

  // Verify nothing sits between function Main's closing } and the final Main call.
  const mainFn = extractFunctionBody(PS1_TEXT, 'Main');
  const afterMain = scanPowerShell(PS1_TEXT.slice(mainFn.endIndex + 1), { keepStrings: true })
    .text.split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  assert.deepEqual(afterMain, ['Main', '}'], 'only Main and closing } may follow function Main');
});

test('install.ps1 bans execution-policy bypass, global npm weakening, array-arg policy flags, elevation, and TLS bypass', () => {
  const codeOnly = scanPowerShell(PS1_TEXT, { keepStrings: true }).text;
  const bannedPatterns = [
    ['-ExecutionPolicy Bypass/Unrestricted (space or colon)', /-(?:executionpolicy|ep|ex|exec)[\s:]+['"]?(?:bypass|unrestricted)/i],
    ['Set-ExecutionPolicy', /\bSet-ExecutionPolicy\b/i],
    ['PSExecutionPolicyPreference', /\bPSExecutionPolicyPreference\b/i],
    ['npm config set allow-git/allow-scripts (string)', /config\s+['"]?set['"]?\s+(?:--[\w-]+(?:=[\w-]+)?\s+)*['"]?allow-(?:git|scripts)\b/i],
    ['npm config set allow-git/allow-scripts (array args)', /'config'\s*,\s*'set'[\s\S]{0,80}'allow-(?:git|scripts)\b/i],
    ['npm_config policy override env var', /\bnpm_config_(?:allow_git|allow_scripts|omit|unsafe_perm)\b/i],
    ['--allow-scripts', /--allow-scripts\b/i],
    ['--allow-git=all', /--allow-git=all\b/i],
    ['--omit=optional', /--omit=optional\b/i],
    ['--unsafe-perm', /--unsafe-perm\b/i],
    ['-Verb RunAs', /-Verb\s+['"]?RunAs\b/i],
    ['SkipCertificateCheck', /\bSkipCertificateCheck\b/i],
    ['ServerCertificateValidationCallback', /\bServerCertificateValidationCallback\b/i],
    ['curl insecure flag', /\bcurl(?:\.exe)?\b[^\n]*(?:\s-[A-Za-z]*k[A-Za-z]*\b|--insecure\b)/i],
  ];
  for (const [label, pattern] of bannedPatterns) {
    assert.equal(pattern.test(PS1_TEXT), false, `banned pattern found in install.ps1: ${label}`);
    assert.equal(pattern.test(codeOnly), false, `banned pattern found in install.ps1 code: ${label}`);
  }
});

test('install.ps1 enforces strict error handling, PS 5.1 stderr safety, $LASTEXITCODE checks, TLS 1.2, and npm install env', () => {
  const codeOnly = scanPowerShell(PS1_TEXT, { keepStrings: true }).text;
  assert.match(codeOnly, /function Main\s*\{\s*\$ErrorActionPreference\s*=\s*'Stop'/);

  // Scan every native `& $...` invocation in code and verify $LASTEXITCODE is checked nearby.
  const nativeCalls = [...codeOnly.matchAll(/&\s*\$([A-Za-z_][A-Za-z0-9_]*)\b/g)];
  assert.ok(nativeCalls.length >= 2, 'expected Invoke-NativeWithEnv and npm install native calls');
  for (const call of nativeCalls) {
    const window = codeOnly.slice(call.index, call.index + 240);
    assert.match(
      window,
      /\$LASTEXITCODE\b/,
      `native invocation "& $${call[1]}" must check $LASTEXITCODE within 240 chars`,
    );
  }

  // Windows PowerShell 5.1 turns any native stderr output into a terminating NativeCommandError under
  // $ErrorActionPreference = 'Stop' when merged with 2>&1 unless locally scoped to 'Continue'.
  const invokeFn = extractFunctionBody(PS1_TEXT, 'Invoke-NativeWithEnv').body;
  assert.match(invokeFn, /\$global:LASTEXITCODE\s*=\s*0/);
  assert.match(
    invokeFn,
    /\$ErrorActionPreference\s*=\s*'Continue'[\s\S]*2>&1/,
    'Invoke-NativeWithEnv must scope $ErrorActionPreference = \'Continue\' locally before merging native stderr with 2>&1 (PS 5.1 safety)',
  );

  // Verify the npm install block specifically sets non-interactive git/npm env and runs inside private WorkDir.
  const installIdx = codeOnly.indexOf("'install', '-g'") >= 0
    ? codeOnly.indexOf("'install', '-g'")
    : codeOnly.indexOf('install -g --allow-git=root');
  assert.ok(installIdx > 0, 'expected npm install -g --allow-git=root invocation');
  const installWindow = codeOnly.slice(Math.max(0, installIdx - 1200), installIdx + 300);
  assert.match(installWindow, /Push-Location\s+-LiteralPath\s+\$script:WorkDir/);
  assert.match(installWindow, /'GIT_TERMINAL_PROMPT'\s*=\s*'0'/);
  assert.match(installWindow, /'GIT_SSH_COMMAND'\s*=\s*\$sshBlocker/);
  assert.match(installWindow, /'npm_config_update_notifier'\s*=\s*'false'/);
  assert.match(installWindow, /'npm_config_fund'\s*=\s*'false'/);
  assert.match(installWindow, /\$global:LASTEXITCODE\s*=\s*0[\s\S]{0,180}&\s*\$npmExe\s+install\s+-g\s+--allow-git=root\s+\$installSpec[\s\S]{0,140}if\s*\(\$LASTEXITCODE\s*-ne\s*0\)\s*\{\s*throw/);

  assert.match(codeOnly, /SecurityProtocol\s*=\s*\$proto\s*-bor\s*3072/);
  assert.match(codeOnly, /ContainsKey\('UseBasicParsing'\)/);
  assert.match(codeOnly, /cmd\.exe \/c exit 1/);
});

test('install.ps1 stays in contract and call-site parity with install.sh', () => {
  const codeOnly = scanPowerShell(PS1_TEXT, { keepStrings: true }).text;

  const constantPairs = [
    ['REPO_SLUG', 'RepoSlug'],
    ['REPO_HTTPS_URL', 'RepoHttpsUrl'],
    ['COMMIT_API_BASE', 'CommitApiBase'],
    ['ARCHIVE_BASE', 'ArchiveBase'],
    ['PKG_NAME', 'PkgName'],
    ['NODE_MIN', 'NodeMin'],
    ['NPM_MIN', 'NpmMin'],
  ];
  for (const [shKey, psKey] of constantPairs) {
    assert.equal(extractPs1Constant(psKey), extractShConstant(shKey), `parity mismatch for ${shKey} / $${psKey}`);
  }

  // Extract compatibility table branch pairs from install.sh and verify identical pairing in install.ps1.
  const shCompatBody = SH_TEXT.slice(
    SH_TEXT.indexOf('check_npm_node_compatibility() {'),
    SH_TEXT.indexOf('print_node_steps() {'),
  );
  const shRanges = [...shCompatBody.matchAll(/_expected_range="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(shRanges.length, 2, 'expected two reviewed npm-to-Node ranges in install.sh');
  const compatBody = extractFunctionBody(PS1_TEXT, 'Test-NpmNodeCompatibility').body;
  const psRanges = [...compatBody.matchAll(/\$expectedRange\s*=\s*'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(psRanges, shRanges, 'npm-to-Node compatibility ranges must match install.sh in order');
  assert.match(compatBody, /outside the reviewed npm-to-Node compatibility table/);
  assert.match(compatBody, /\$parsed\.engines\.node/);
  assert.match(compatBody, /Node 25 is excluded by npm 12\.0-12\.2/);

  // Test-Hex40 must use \A...\z (in .NET regex, $ matches before a trailing \n!).
  const hexFn = extractFunctionBody(PS1_TEXT, 'Test-Hex40').body;
  assert.match(
    hexFn,
    /\\A\[0-9a-fA-F\]\{40\}\\z/,
    'Test-Hex40 must anchor with \\A...\\z so trailing newlines cannot bypass 40-hex SHA validation in .NET regex',
  );

  // Pin validation before admin/tool checks & unattended replace guard compared against $oldSha.
  const pinIdx = codeOnly.indexOf("Test-Path -LiteralPath 'Env:GUTENDOCS_COMMIT'");
  const adminIdx = codeOnly.indexOf('if (Test-IsAdminUser)');
  const nodeIdx = codeOnly.indexOf('Get-Command node.exe');
  assert.ok(pinIdx > 0 && pinIdx < adminIdx && pinIdx < nodeIdx, 'GUTENDOCS_COMMIT must validate before admin/tool checks');
  assert.match(codeOnly, /\$script:ReplaceShaEnv\s*-ne\s*\$oldSha/);
  assert.match(codeOnly, /WindowsBuiltInRole\]::Administrator/);

  // Neutral cwd & pre-write summary before npm install
  assert.match(codeOnly, /\$neutralRoot\s*=\s*\[System\.IO\.Path\]::GetPathRoot/);
  const summaryIdx = codeOnly.indexOf("Write-Host 'Installing Gutendocs:'");
  const npmInstallIdx = codeOnly.indexOf('& $npmExe install -g --allow-git=root $installSpec');
  assert.ok(summaryIdx > 0 && summaryIdx < npmInstallIdx, 'pre-write summary must print before npm install');

  // Bun detection + Windows npm.cmd pairing (verified at call sites)
  assert.match(extractFunctionBody(PS1_TEXT, 'Test-NodeIsBunShim').body, /\$leaf -eq 'bun' -or \$leaf -eq 'bunx' -or \$leaf\.StartsWith\('bun-'\)/);
  assert.match(extractFunctionBody(PS1_TEXT, 'Test-NodeIsBunShim').body, /process\.versions && process\.versions\.bun/);
  assert.match(codeOnly, /elseif\s*\(Test-NodeIsBunShim\s+\$nodeExe\)/);
  assert.match(codeOnly, /WordPress Playground and PHP-WASM/);
  assert.match(codeOnly, /bun install -g/);
  assert.match(codeOnly, /Expected npm\.cmd launcher paired with Node\.js/);

  // Git insteadOf + credential redaction (verified at call sites)
  assert.match(codeOnly, /git-remote-https/);
  assert.match(codeOnly, /'ls-remote',\s*'--get-url',\s*\$RepoHttpsUrl/);
  assert.match(extractFunctionBody(PS1_TEXT, 'Redact-Url').body, /token\|key\|pass\|secret\|auth/);
  assert.match(codeOnly, /\$safeUrl\s*=\s*Redact-Url\s+\$effectiveUrl/);

  // Official download links & undo command
  assert.ok(codeOnly.includes('https://nodejs.org/en/download'));
  assert.ok(codeOnly.includes('SHASUMS256.txt'));
  assert.ok(codeOnly.includes('https://git-scm.com/downloads'));
  assert.ok(codeOnly.includes('npm config delete prefix --location=user'));

  // Read-only ACL probe + fail-closed admin check + Windows 3-shim handling + lock + recovery + fresh cleanup + full receipt + next step
  const adminFn = extractFunctionBody(PS1_TEXT, 'Test-IsAdminUser').body;
  assert.match(adminFn, /catch\s*\{[\s\S]*throw\s+/, 'Test-IsAdminUser must fail closed by throwing on exception');
  assert.equal(/catch\s*\{[^}]*return\s+\$false/s.test(adminFn), false, 'Test-IsAdminUser must not fail open by returning $false');

  const aclFn = extractFunctionBody(PS1_TEXT, 'Test-DirectoryWritableNoProbe').body;
  assert.match(aclFn, /Get-Acl/);
  assert.match(aclFn, /function\s+Get-DirectoryAccessMasks/);
  assert.match(aclFn, /PropagationFlags\]::InheritOnly/, 'ACL check must skip InheritOnly ACEs');
  assert.match(aclFn, /0x10000000/, 'ACL check must map GENERIC_ALL');
  assert.match(aclFn, /0x40000000/, 'ACL check must map GENERIC_WRITE');
  assert.match(aclFn, /0x20000000/, 'ACL check must map GENERIC_EXECUTE');
  assert.match(aclFn, /FileSystemRights\]::Delete\b/, 'ACL check must check Delete permission');
  assert.match(aclFn, /FileSystemRights\]::DeleteSubdirectoriesAndFiles/, 'ACL check must check DeleteSubdirectoriesAndFiles permission');
  assert.match(aclFn, /FileSystemRights\]::Modify/, 'ACL check must check Modify permission');
  assert.match(aclFn, /\$hasDeleteOrModify/, 'ACL check must require Delete/DeleteSubdirectoriesAndFiles or Modify');
  assert.match(aclFn, /\$curMasks\.Deny\s+-band\s+\(\$baseRights\s+-bor\s+\$deleteRight\)/, 'ACL check must reject explicit Deny on base rights or Delete');
  assert.match(aclFn, /while\s*\(-not\s+\[string\]::IsNullOrEmpty\(\$anc\)\s+-and\s+\$anc\s+-ne\s+\$cur\)/, 'ACL check must walk all ancestor directories for Traverse');
  assert.match(aclFn, /\$ancMasks\.Deny\s+-band\s+\$traverseInt/);
  assert.match(aclFn, /\$ancMasks\.Allow\s+-band\s+\$traverseInt/);

  const invokeNativeFn = extractFunctionBody(PS1_TEXT, 'Invoke-NativeWithEnv').body;
  assert.match(invokeNativeFn, /\$stdoutLines\s*=\s*@\(/);
  assert.match(invokeNativeFn, /\$stderrLines\s*=\s*@\(/);
  assert.match(invokeNativeFn, /\$combinedLines\s*=\s*@\(/);
  assert.match(invokeNativeFn, /Output\s*=\s*\$stdoutLines/);
  assert.match(invokeNativeFn, /StdoutLines\s*=\s*\$stdoutLines/);
  assert.match(invokeNativeFn, /StderrLines\s*=\s*\$stderrLines/);
  assert.match(invokeNativeFn, /CombinedLines\s*=\s*\$combinedLines/);
  assert.match(invokeNativeFn, /PSSecurityException\]\)\s*\{\s*throw\s+\$item\.Exception\s*\}/);

  assert.match(codeOnly, /\$ShimNames\s*=\s*@\(\s*'gutendocs',\s*'gutendocs\.cmd',\s*'gutendocs\.ps1'\s*\)/);
  assert.match(codeOnly, /Get-Command gutendocs -All/);
  assert.match(codeOnly, /CommandType -eq 'Alias' -or \$cmdItem\.CommandType -eq 'Function'/);
  assert.match(codeOnly, /Test-PathEqual\s+\$firstResolved\s+\$launcherCmd/);
  assert.match(codeOnly, /Test-ShimTargetsPackage\s+\$sp/);
  assert.match(codeOnly, /journal\.json/);

  const restoreFn = extractFunctionBody(PS1_TEXT, 'Restore-FromRecoveryJournal').body;
  assert.match(restoreFn, /Test-PathInsideDirectory/);
  assert.match(restoreFn, /\$hasBakPkg/);
  assert.match(restoreFn, /\$backedUpShimNames/);
  const freshCleanupFn = extractFunctionBody(PS1_TEXT, 'Remove-FailedFreshInstall').body;
  assert.match(freshCleanupFn, /Test-ShimTargetsPackage/);
  assert.match(freshCleanupFn, /Test-VerifiedPackageDir/);
  assert.match(codeOnly, /Remove-FailedFreshInstall/);

  assert.match(codeOnly, /FileMode\]::CreateNew/);
  assert.match(codeOnly, /'0\.0\.0 \(github '\s*\+\s*\$RepoSlug\s*\+\s*'#'/);
  assert.match(codeOnly, /Write-Host\s+'\s*gutendocs init my-docs'/);

  // Consent-gated persistent prefix (REG_EXPAND_SZ-safe Registry update) + fresh-shell verification + honest unverified status
  assert.match(extractFunctionBody(PS1_TEXT, 'Test-InteractiveConsole').body, /UserInteractive[\s\S]*IsInputRedirected/);
  const persistFn = extractFunctionBody(PS1_TEXT, 'Invoke-OfferPersistentPrefix').body;
  assert.match(persistFn, /Resolve-UserNpmrcPath/);
  assert.match(persistFn, /--location=user/);
  assert.match(persistFn, /\[Microsoft\.Win32\.Registry\]::CurrentUser\.OpenSubKey\('Environment',\s*\$true\)/);
  const regOpenIdx = persistFn.indexOf("OpenSubKey('Environment', $true)");
  const npmSetIdx = persistFn.indexOf("'config', 'set', 'prefix'");
  assert.ok(regOpenIdx > 0 && npmSetIdx > regOpenIdx, 'Invoke-OfferPersistentPrefix must pre-open HKCU\\Environment writable before mutating user npmrc');
  assert.match(persistFn, /\$rcExisted\s*=\s*\$false/);
  assert.match(persistFn, /\$rcBackupBytes\s*=\s*\$null/);
  assert.match(persistFn, /\$npmrcMutated\s*=\s*\$false/);
  assert.match(persistFn, /\$rcBackupBytes\s*=\s*\[System\.IO\.File\]::ReadAllBytes\(\$rcPath\)/);
  assert.match(persistFn, /if\s*\(\$npmrcMutated\)[\s\S]*WriteAllBytes\(\$rcPath,\s*\$rcBackupBytes\)[\s\S]*Remove-Item\s+-LiteralPath\s+\$rcPath/);
  assert.match(persistFn, /\[Microsoft\.Win32\.RegistryValueOptions\]::DoNotExpandEnvironmentNames/);
  assert.match(persistFn, /\[Microsoft\.Win32\.RegistryValueKind\]::ExpandString/);
  assert.match(persistFn, /\$envKey\.GetValueKind\('Path'\)/);
  assert.match(persistFn, /\$envKey\.SetValue\('Path',\s*\$newUserPath,\s*\$valueKind\)/);
  assert.match(persistFn, /Send-EnvironmentChangeBroadcast/);
  assert.equal(/SetEnvironmentVariable\('Path',/.test(persistFn), false, 'must not flatten REG_EXPAND_SZ via SetEnvironmentVariable');
  const broadcastFn = extractFunctionBody(PS1_TEXT, 'Send-EnvironmentChangeBroadcast').body;
  assert.match(broadcastFn, /SendMessageTimeout/);
  assert.match(broadcastFn, /0x001A/);
  assert.match(broadcastFn, /'Environment'/);

  const freshFn = extractFunctionBody(PS1_TEXT, 'Test-FreshTerminalResolution').body;
  assert.match(freshFn, /GD_FRESH_BIN=[\s\S]*GD_FRESH_VER=/);
  assert.match(freshFn, /PSSecurityException/);
  assert.match(freshFn, /gutendocs\.cmd/);
  assert.match(freshFn, /GD_FRESH_POLICY_BLOCKED=1/);
  assert.match(freshFn, /GD_FRESH_CMD=/);
  assert.match(freshFn, /Test-PathEqual\s+\$freshCmd\s+\$ExpectedLauncherCmd/);
  assert.match(freshFn, /\$script:FreshTerminalPolicyBlocked\s*=\s*\$freshPolicyBlocked/);
  assert.match(codeOnly, /Status: NOT verified for fresh terminals \(user npmrc \/ Windows User Path not verified\)\./);
  assert.match(codeOnly, /Fresh-terminal verification passed \(Windows User Path\):/);

  // Case A (declined/non-interactive pre-install manual steps) vs Case B (existing session-only install) parity
  const retryFn = extractFunctionBody(PS1_TEXT, 'Get-RetryCommand').body;
  assert.match(retryFn, /\$script:PinnedSha/);
  assert.match(retryFn, /\$env:GUTENDOCS_COMMIT = /);
  assert.match(retryFn, /irm .* \| iex/);

  const caseAFn = extractFunctionBody(PS1_TEXT, 'Write-PrefixManualSteps').body;
  assert.match(caseAFn, /nothing has been installed yet/);
  assert.match(caseAFn, /\$retryCmd\s*=\s*Get-RetryCommand/);
  const psPersistIdx = caseAFn.indexOf('To persist across future terminals');
  assert.ok(psPersistIdx >= 0, 'Write-PrefixManualSteps must include persistent setup instructions');
  const psPersistBlock = caseAFn.slice(psPersistIdx);
  const psSetPrefix = psPersistBlock.indexOf('npm config set prefix');
  const psUserPath = psPersistBlock.indexOf('Windows user Path');
  const psFreshTerm = psPersistBlock.indexOf('Open a fresh PowerShell terminal');
  const psRerun = psPersistBlock.indexOf('$retryCmd');
  const psVerify = psPersistBlock.indexOf('gutendocs --version');
  const psInit = psPersistBlock.indexOf('gutendocs init my-docs');
  assert.ok(psSetPrefix >= 0, 'Case A persistent block must include npm config set prefix');
  assert.ok(psUserPath > psSetPrefix, 'Case A: Windows user Path step must follow npm config set prefix');
  assert.ok(psFreshTerm > psUserPath, 'Case A: Open a fresh PowerShell terminal must follow Windows user Path');
  assert.ok(psRerun > psFreshTerm, 'Case A: rerun installer ($retryCmd preserving GUTENDOCS_COMMIT) must follow Open a fresh PowerShell terminal');
  assert.ok(psVerify > psRerun, 'Case A: gutendocs --version must follow rerunning the installer');
  assert.ok(psInit > psVerify, 'Case A: gutendocs init my-docs must follow gutendocs --version');

  const caseBFn = extractFunctionBody(PS1_TEXT, 'Write-SessionOnlyRemainingSteps').body;
  assert.equal(caseBFn.includes('nothing has been installed yet'), false, 'Case B must not say nothing was installed');
  assert.equal(caseBFn.includes('Rerun the installer'), false, 'Case B must not instruct rerunning the installer after a successful session install');
  assert.match(caseBFn, /Session-only installation verified in /);
  assert.match(caseBFn, /Status: NOT verified for fresh terminals \(user npmrc \/ Windows User Path not verified\)\./);
  const receiptFn = extractFunctionBody(PS1_TEXT, 'Write-VerifiedReceipt').body;
  const qualifiedRepeatMatches = receiptFn.match(/Gutendocs is already installed at the requested revision in this session prefix only \(not yet configured for fresh terminals\)\./g) ?? [];
  assert.equal(qualifiedRepeatMatches.length, 2, 'Write-VerifiedReceipt must qualify same-SHA reruns in both non-persisted session-only branches');
});

test('install.ps1 parses cleanly under PowerShell (pwsh) when available', (t) => {
  const probe = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
    encoding: 'utf8',
  });
  if (probe.status !== 0) {
    t.skip('pwsh unavailable on this host; native Windows PowerShell 5.1 and 7+ execution remains unverified');
    return;
  }

  const parseCmd = [
    '$tokens = $null; $errors = $null;',
    `[void][System.Management.Automation.Language.Parser]::ParseFile(${JSON.stringify(INSTALL_PS1)}, [ref]$tokens, [ref]$errors);`,
    'if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.ToString() }; exit 1 }',
  ].join(' ');
  const res = spawnSync('pwsh', ['-NoProfile', '-Command', parseCmd], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr || res.stdout);
});
