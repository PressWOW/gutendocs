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

function scanPowerShell(source) {
  let out = '';
  let depth = 0;
  let minDepth = 0;
  let maxDepth = 0;
  let zeroTransitions = 0;
  let state = 'code';

  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];

    if (state === 'blockComment') {
      if (ch === '#' && next === '>') { state = 'code'; i++; }
      else if (ch === '\n') out += '\n';
      continue;
    }
    if (state === 'hereSingle' || state === 'hereDouble') {
      const q = state === 'hereSingle' ? "'" : '"';
      if ((i === 0 || source[i - 1] === '\n') && ch === q && next === '@') {
        state = 'code';
        out += q + '@';
        i++;
      } else {
        out += ch;
      }
      continue;
    }
    if (state === 'single') {
      out += ch;
      if (ch === "'" && next === "'") { out += next; i++; }
      else if (ch === "'") state = 'code';
      continue;
    }
    if (state === 'double') {
      out += ch;
      if (ch === '`' && next !== undefined) { out += next; i++; }
      else if (ch === '"') state = 'code';
      continue;
    }
    if (ch === '<' && next === '#') { state = 'blockComment'; i++; continue; }
    if (ch === '#') { while (i < source.length && source[i] !== '\n') i++; if (i < source.length) out += '\n'; continue; }
    if (ch === '@' && (next === "'" || next === '"') && (source[i + 2] === '\n' || source[i + 2] === '\r')) {
      state = next === "'" ? 'hereSingle' : 'hereDouble';
      out += ch + next;
      i++;
      continue;
    }
    if (ch === "'") { state = 'single'; out += ch; continue; }
    if (ch === '"') { state = 'double'; out += ch; continue; }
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

const PS1_SCAN = scanPowerShell(PS1_TEXT);

test('install.ps1 metadata, LF-only, no BOM, ASCII-only, and single complete-download wrapper', () => {
  const st = lstatSync(INSTALL_PS1);
  assert.equal(st.isFile(), true);
  if (process.platform !== 'win32') {
    const mode = st.mode & 0o777;
    assert.equal(mode & 0o111, 0, `must not be executable: 0${mode.toString(8)}`);
    assert.equal(mode & 0o444, 0o444);
    assert.equal(mode & 0o002, 0);
  }
  if (existsSync(path.join(REPO_ROOT, '.git'))) {
    const gitMode = spawnSync('git', ['ls-files', '-s', '--', 'public-docs/marketing/static/install.ps1'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.equal(gitMode.status, 0);
    assert.match(gitMode.stdout, /^100644\s+[0-9a-f]{40,64}\s+0\tpublic-docs\/marketing\/static\/install\.ps1$/m);
  }
  assert.equal(PS1_BYTES.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, 'no UTF-8 BOM');
  assert.equal(PS1_BYTES.includes(0x0d), false, 'LF-only');
  for (let i = 0; i < PS1_BYTES.length; i++) {
    const b = PS1_BYTES[i];
    assert.ok(b === 0x09 || b === 0x0a || (b >= 0x20 && b <= 0x7e), `non-ASCII byte 0x${b.toString(16)} at ${i}`);
  }

  const codeLines = PS1_SCAN.text.split('\n').map((l) => l.trim()).filter(Boolean);
  const wrapperStartIdx = codeLines.findIndex((l) => /^&\s*\{$/.test(l));
  assert.ok(wrapperStartIdx >= 0, 'install.ps1 must wrap executable body in & { ... }');
  const preamble = codeLines.slice(0, wrapperStartIdx).join('\n');
  assert.match(
    preamble,
    /^\[CmdletBinding\(\)\]\s*param\s*\(\s*\[switch\]\$Main\s*\)$/,
    'only declarative [CmdletBinding()] param([switch]$Main) may appear before & { so truncated transfers execute nothing',
  );
  assert.equal(codeLines.at(-1), '}');
  assert.equal(PS1_SCAN.depth, 0);
  assert.equal(PS1_SCAN.minDepth, 0);
  assert.ok(PS1_SCAN.maxDepth >= 2);
  assert.equal(PS1_SCAN.zeroTransitions, 1, 'top-level wrapper must close once at EOF so truncated transfers execute nothing');
});

test('install.ps1 bans execution-policy bypass, global npm weakening, obsolete Git transport, elevation, TLS bypass, and removed pin env vars', () => {
  for (const [label, re] of [
    ['-ExecutionPolicy Bypass/Unrestricted', /-(?:executionpolicy|ep|ex|exec)[\s:]+['"]?(?:bypass|unrestricted)/i],
    ['Set-ExecutionPolicy', /\bSet-ExecutionPolicy\b/i],
    ['PSExecutionPolicyPreference', /\bPSExecutionPolicyPreference\b/i],
    ['npm config set allow-remote/allow-git/allow-scripts', /(?:config\s+['"]?set['"]?|npm(?:\.cmd)?\s+set)\s+(?:--?[\w-]+(?:=[\w-]+)?\s+)*['"]?allow-(?:remote|git|scripts)\b/i],
    ['npm config set array args', /['"]config['"]\s*,\s*['"]set['"][\s\S]{0,80}['"]allow-(?:remote|git|scripts)\b/i],
    ['npm_config policy override', /\bnpm_config_(?:allow_remote|allow_git|allow_scripts|omit|unsafe_perm)\b/i],
    ['policy weakening flags', /--allow-remote(?!=root\b)|--(?:allow-scripts|allow-git|omit=optional|unsafe-perm)\b/i],
    ['obsolete Git transport', /\b(?:git-remote-https|EALLOWGIT|GIT_TERMINAL_PROMPT|GIT_SSH_COMMAND|insteadOf)\b|github:PressWOW\/gutendocs|https:\/\/github\.com\/PressWOW\/gutendocs\.git|\bGet-Command\s+git(?:\.exe)?\b|&\s*['"]?git(?:\.exe)?\b/i],
    ['elevation', /-Verb\s+['"]?RunAs\b/i],
    ['TLS bypass', /\b(?:SkipCertificateCheck|ServerCertificateValidationCallback)\b/i],
    ['curl insecure', /\bcurl(?:\.exe)?\b[^\n]*(?:\s-[A-Za-z]*k[A-Za-z]*\b|--insecure\b)/i],
    ['removed pin/replace env vars', /\bGUTENDOCS_(?:COMMIT|REPLACE_SHA)\b/],
  ]) {
    assert.equal(re.test(PS1_TEXT), false, `banned pattern in install.ps1: ${label}`);
  }
});

test('install.ps1 enforces PowerShell safety contract and version/package parity with install.sh', () => {
  const code = PS1_SCAN.text;
  const shNonComment = SH_TEXT.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

  // Shared release/package minimums, scoped registry override, and archive URL stay aligned with install.sh.
  for (const token of [
    'PressWOW/gutendocs',
    'https://codeload.github.com/PressWOW/gutendocs/tar.gz/refs/heads/main',
    '--@presswow:registry=https://registry.npmjs.org/',
    '@presswow/gutendocs',
    '24.18.0',
    '11.16.0',
  ]) {
    assert.equal(shNonComment.includes(token), true, `expected ${token} in install.sh code`);
    assert.equal(code.includes(token), true, `expected ${token} in install.ps1 code`);
  }

  assert.match(code, /\$ErrorActionPreference\s*=\s*'Stop'/);
  const nativeCalls = [...code.matchAll(/&\s*\$([A-Za-z_][A-Za-z0-9_]*)\b/g)];
  assert.ok(nativeCalls.length >= 2);
  for (const call of nativeCalls) {
    assert.match(code.slice(call.index, call.index + 240), /\$LASTEXITCODE\b/, `& $${call[1]} must check $LASTEXITCODE`);
  }
  assert.match(code, /\$ErrorActionPreference\s*=\s*'Continue'[\s\S]{0,160}2>&1/, 'PS 5.1 2>&1 stderr safety');
  assert.match(code, /PSSecurityException/);
  assert.match(code, /SecurityProtocol[\s\S]{0,40}3072/);
  assert.match(code, /'npm_config_update_notifier'\s*=\s*'false'/);
  assert.match(code, /'npm_config_fund'\s*=\s*'false'/);

  // Default mode: installs @presswow/gutendocs@latest via npmjs.org without --allow-remote, retries with irm | iex.
  assert.match(code, /'irm '\s*\+\s*\$[A-Za-z_]\w*\s*\+\s*' \| iex'|'irm https:\/\/gutendocs\.com\/install\.ps1 \| iex'/);
  assert.match(code, /--@presswow:registry=https:\/\/registry\.npmjs\.org\/[\s\S]{0,80}@latest/);
  assert.match(code, /&\s*\$[A-Za-z_]\w*\s+install\s+-g\s+@\w+\b/);

  // -Main mode: the only place --allow-remote=root appears; switches to archive URL, 40-hex GitHub revision regex, and .\install.ps1 -Main retry.
  const allowRemoteMatches = [...code.matchAll(/--allow-remote=root/g)];
  assert.equal(allowRemoteMatches.length, 1, '--allow-remote=root must appear only once (in the -Main branch)');
  const mainIfMatch = /if\s*\(\s*\$Main\s*\)\s*\{/.exec(code);
  assert.ok(mainIfMatch, 'install.ps1 must branch on $Main');
  const blockStart = mainIfMatch.index + mainIfMatch[0].length;
  let blockDepth = 1;
  let blockEnd = blockStart;
  for (let i = blockStart; i < code.length; i++) {
    if (code[i] === '{') blockDepth++;
    else if (code[i] === '}') {
      blockDepth--;
      if (blockDepth === 0) {
        blockEnd = i;
        break;
      }
    }
  }
  assert.equal(blockDepth, 0, 'unclosed if ($Main) block');
  const mainBranch = code.slice(blockStart, blockEnd);
  assert.match(mainBranch, /--allow-remote=root/, '-Main branch must pass --allow-remote=root');
  assert.match(mainBranch, /\$ArchiveUrl|codeload\.github\.com\/PressWOW\/gutendocs\/tar\.gz\/refs\/heads\/main/, '-Main branch must target archive URL');
  assert.match(mainBranch, /\+=\s*['"] \\\(github ['"][\s\S]{0,80}#\[0-9a-fA-F\]\{40\}\\\)['"]/, '-Main branch must append GitHub 40-hex SHA revision pattern onto semver');
  assert.match(mainBranch, /\.\\install\.ps1 -Main/, '-Main branch must keep -Main in retry command');

  // Post-install verification uses anchored case-sensitive regex over full stdout (not first line only) and reports full checked text.
  assert.match(code, /\\A\(0\|\[1-9\]\[0-9\]\*\)\\\.\(0\|\[1-9\]\[0-9\]\*\)\\\.\(0\|\[1-9\]\[0-9\]\*\)/);
  assert.match(code, /\\z/);
  assert.match(code, /\$[A-Za-z_]\w*\.Text\s*-cmatch\s*\$\w+/, 'version check must match full stdout text against anchored regex');
  assert.match(code, /Text\s*=\s*\$[A-Za-z_]\w*\.Text/, 'version check must return full checked stdout text for diagnostics');
  assert.match(code, /WindowsBuiltInRole\]::Administrator/);
  assert.match(code, /process\.versions\.bun/);
  assert.match(code, /\bGet-Acl\b/);
  assert.match(code, /Get-Command\s+gutendocs/);
  assert.ok([...code.matchAll(/Join-Path\s+\$\w+\s+'\.git'/g)].length >= 2, 'install.ps1 must check .git on both shadowing paths and package dir');
  assert.match(code, /\bgutendocs\s+init\b/);
});

test('install.ps1 parses cleanly under PowerShell (pwsh) when available', (t) => {
  const probe = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], { encoding: 'utf8' });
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
