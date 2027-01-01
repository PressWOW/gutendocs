import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const INSTALL_SH = path.join(REPO_ROOT, 'public-docs', 'marketing', 'static', 'install.sh');
const INSTALL_SOURCE = readFileSync(INSTALL_SH, 'utf8');
const INSTALL_BYTES = readFileSync(INSTALL_SH);

const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const ARCHIVE_URL = 'https://codeload.github.com/PressWOW/gutendocs/tar.gz/refs/heads/main';
const PKG_SPEC = '@presswow/gutendocs@latest';
const SCOPE_REGISTRY_ARG = '--@presswow:registry=https://registry.npmjs.org/';
const REAL_BASH = findHostExecutable('bash');
const REAL_SH = findHostExecutable('sh');

const FORBIDDEN_TOOLS = [
  'sudo', 'su', 'doas', 'apt', 'apt-get', 'brew', 'dnf', 'yum', 'pacman', 'apk', 'zypper',
];
const POSIX_UTILS = [
  'bash', 'sh', 'tr', 'grep', 'head', 'readlink',
  'mkdir', 'rm', 'chmod', 'mktemp', 'ln', 'cat',
];
const SPY_ENV_KEYS = [
  'npm_config_update_notifier', 'npm_config_fund',
];

function findHostExecutable(name) {
  for (const dir of ['/usr/bin', '/bin', '/usr/local/bin']) {
    const candidate = path.join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  throw new Error(`Required host executable not found: ${name}`);
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function writeExec(filePath, content, mode = 0o755) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  rmSync(filePath, { force: true });
  writeFileSync(filePath, content, { encoding: 'utf8', mode });
  chmodSync(filePath, mode);
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function restoreWritableRecursive(target) {
  let st;
  try {
    st = lstatSync(target);
  } catch {
    return;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return;
  try {
    chmodSync(target, 0o700);
  } catch {}
  for (const entry of readdirSync(target)) {
    restoreWritableRecursive(path.join(target, entry));
  }
}

async function runPool(items, concurrency, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      await fn(items[idx], idx);
    }
  }));
}

function readSpyRecords(spyLog) {
  if (!existsSync(spyLog)) return [];
  const raw = readFileSync(spyLog, 'utf8');
  if (!raw) return [];
  const parts = raw.split('\0');
  if (parts.at(-1) === '') parts.pop();
  const records = [];
  let i = 0;
  while (i < parts.length) {
    const tool = parts[i++];
    const cwd = parts[i++];
    const argc = Number(parts[i++]);
    const env = {};
    for (const key of SPY_ENV_KEYS) {
      const enc = parts[i++];
      env[key] = enc.startsWith('S') ? enc.slice(1) : null;
    }
    const argv = parts.slice(i, i + argc);
    i += argc;
    records.push({ tool, argv, cwd, env });
  }
  return records;
}

function assertGlobalSafetyInvariants(records, { mode = 'default' } = {}) {
  const banned = new Set([...FORBIDDEN_TOOLS, 'bun']);
  for (const rec of records) {
    assert.equal(banned.has(rec.tool), false, `Forbidden tool called: ${rec.tool}`);
    if (rec.tool === 'npm') {
      const joined = rec.argv.join(' ');
      const remoteBan = mode === 'main'
        ? /--allow-remote(?!=root\b)|--(?:allow-scripts|allow-git|omit=optional|unsafe-perm)\b/i
        : /--(?:allow-remote|allow-scripts|allow-git|omit=optional|unsafe-perm)\b/i;
      assert.equal(remoteBan.test(joined), false, joined);
      if ((rec.argv[0] === 'config' && rec.argv[1] === 'set') || rec.argv[0] === 'set') {
        assert.equal(rec.argv.slice(1).some((a) => /^(?:allow-remote|allow-git|allow-scripts)(?:=|$)/i.test(a)), false, joined);
      }
      if (rec.argv[0] === 'install') {
        const expectedArgv = mode === 'main'
          ? ['install', '-g', '--allow-remote=root', ARCHIVE_URL]
          : ['install', '-g', SCOPE_REGISTRY_ARG, PKG_SPEC];
        assert.deepEqual(rec.argv, expectedArgv);
        assert.equal(rec.env.npm_config_update_notifier, 'false');
        assert.equal(rec.env.npm_config_fund, 'false');
      }
    }
  }
}

const SPY_ENV_PRINTF_ARGS = SPY_ENV_KEYS.map((k) => `"\${${k}+S}\${${k}-U}"`).join(' ');
const STUB_HELPER_SH = [
  '. "$GD_STUB_CFG"',
  `printf '%s\\0' "$_t" "$PWD" "$#" ${SPY_ENV_PRINTF_ARGS} "$@" >> "$GD_SPY_LOG"`,
  'case " $CFG_FORBIDDEN bun " in *" $_t "*) printf "FORBIDDEN: %s\\n" "$_t" >&2; exit 99 ;; esac',
  'if [ "$_t" = "id" ] && [ "${1:-}" = "-u" ]; then printf "%s\\n" "$CFG_UID"; exit 0; fi',
  'if [ "$_t" = "node" ]; then',
  '  if [ "${1:-}" = "-v" ]; then [ "$CFG_NODE_MODE" = "bun-v" ] && printf "bun v1.2.0\\n" || printf "%s\\n" "$CFG_NODE_VERSION"; exit 0; fi',
  '  if [ "${1:-}" = "-p" ]; then',
  '    case "$CFG_NODE_MODE" in',
  '      bun-p) printf "bun\\n" ;;',
  '      bun-v) ;;',
  '      *) printf "%s\\n" "$CFG_NODE_VERSION" ;;',
  '    esac',
  '    exit 0',
  '  fi',
  '  exit 0',
  'fi',
  'if [ "$_t" = "npm" ]; then',
  '  if export -p | "$CFG_POSIX_BIN/grep" -iEq "^(export|declare -x) npm_config_(allow_remote|allow_git|allow_scripts|omit|unsafe_perm)="; then',
  '    printf "FORBIDDEN NPM POLICY ENV\\n" >&2; exit 98',
  '  fi',
  '  case "$*" in',
  '    "-v") printf "%s\\n" "$CFG_NPM_VERSION"; exit 0 ;;',
  '    "prefix -g") printf "%s\\n" "$CFG_PREFIX"; exit 0 ;;',
  '  esac',
  '  if [ "${1:-}" = "install" ]; then',
  '    if [ "$CFG_NPM_INSTALL_MODE" = "fail-partial" ]; then',
  '      "$CFG_POSIX_BIN/mkdir" -p "$CFG_PREFIX/lib/node_modules/@presswow/gutendocs"',
  '      printf "partial\\n" > "$CFG_PREFIX/lib/node_modules/@presswow/gutendocs/partial.txt"',
  '      printf "simulated npm install failure\\n" >&2; exit 1',
  '    fi',
  '    if [ "$CFG_NPM_INSTALL_MODE" = "no-launcher" ]; then',
  '      "$CFG_POSIX_BIN/rm" -f "$CFG_PREFIX/bin/gutendocs"',
  '      exit 0',
  '    fi',
  '    _pkg="$CFG_PREFIX/lib/node_modules/@presswow/gutendocs"; _cli="$_pkg/src/cli"',
  '    "$CFG_POSIX_BIN/mkdir" -p "$_cli" "$CFG_PREFIX/bin"',
  '    printf \'{"name":"@presswow/gutendocs","version":"%s","bin":{"gutendocs":"src/cli/index.js"}}\\n\' "$CFG_INSTALL_VERSION" > "$_pkg/package.json"',
  '    if [ -n "$CFG_VERSION_OUTPUT" ]; then',
  '      printf \'%s\' "$CFG_VERSION_OUTPUT" > "$_pkg/version-out.txt"',
  '      printf \'#!/bin/sh\\nif [ "${1:-}" = "--version" ]; then "%s/cat" "%s/version-out.txt"; exit %s; fi\\nexit 64\\n\' "$CFG_POSIX_BIN" "$_pkg" "$CFG_VERSION_EXIT" > "$_cli/index.js"',
  '    else',
  '      _is_main=0',
  '      for _arg in "$@"; do [ "$_arg" = "--allow-remote=root" ] && _is_main=1; done',
  '      if [ "$_is_main" -eq 1 ]; then',
  '        printf \'#!/bin/sh\\nif [ "${1:-}" = "--version" ]; then printf "%s (github PressWOW/gutendocs#%s)\\\\n"; exit 0; fi\\nexit 64\\n\' "$CFG_INSTALL_VERSION" "$CFG_INSTALL_SHA" > "$_cli/index.js"',
  '      else',
  '        printf \'#!/bin/sh\\nif [ "${1:-}" = "--version" ]; then printf "%s\\\\n"; exit 0; fi\\nexit 64\\n\' "$CFG_INSTALL_VERSION" > "$_cli/index.js"',
  '      fi',
  '    fi',
  '    "$CFG_POSIX_BIN/chmod" 755 "$_cli/index.js"',
  '    "$CFG_POSIX_BIN/rm" -f "$CFG_PREFIX/bin/gutendocs"',
  '    "$CFG_POSIX_BIN/ln" -s "../lib/node_modules/@presswow/gutendocs/src/cli/index.js" "$CFG_PREFIX/bin/gutendocs"',
  '    exit 0',
  '  fi',
  '  printf "unexpected npm args: %s\\n" "$*" >&2; exit 64',
  'fi',
  'exit 0',
].join('\n') + '\n';

// Shared read-only host tool shims and POSIX /bin/sh stub scripts created once per test run.
const SHARED_ROOT = mkdtempSync(path.join(os.tmpdir(), 'gd-install-sh-shared-'));
const SHARED_POSIX_BIN = path.join(SHARED_ROOT, 'posix-bin');
const SHARED_STUBS_BIN = path.join(SHARED_ROOT, 'stubs');
const SHARED_FORBIDDEN_BIN = path.join(SHARED_ROOT, 'forbidden-bin');
const SHARED_HELPER = path.join(SHARED_ROOT, 'stub-helper.sh');

for (const d of [SHARED_POSIX_BIN, SHARED_STUBS_BIN, SHARED_FORBIDDEN_BIN]) {
  mkdirSync(d, { recursive: true });
}
for (const util of POSIX_UTILS) {
  symlinkSync(findHostExecutable(util), path.join(SHARED_POSIX_BIN, util));
}
writeFileSync(SHARED_HELPER, STUB_HELPER_SH, 'utf8');
for (const name of ['id', 'node', 'npm', 'bun']) {
  writeExec(
    path.join(SHARED_STUBS_BIN, name),
    `#!${REAL_SH}\nset -eu\n_t=${shQuote(name)}\n. ${shQuote(SHARED_HELPER)}\n`,
  );
}
for (const tool of FORBIDDEN_TOOLS) {
  writeExec(
    path.join(SHARED_FORBIDDEN_BIN, tool),
    `#!${REAL_SH}\nset -eu\n_t=${shQuote(tool)}\n. ${shQuote(SHARED_HELPER)}\n`,
  );
}
after(() => {
  rmSync(SHARED_ROOT, { recursive: true, force: true });
});

function createSandbox(options = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gd-install-sh-'));
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  const fakeBin = path.join(root, 'fake-bin');
  const prefix = path.join(root, 'prefix');
  const shadowBin = path.join(root, 'shadow-bin');
  const project = path.join(root, 'project');
  for (const d of [home, tmp, fakeBin, path.join(prefix, 'bin'), shadowBin, project]) {
    mkdirSync(d, { recursive: true });
  }

  const spyLog = path.join(root, 'spy.log');
  const cfgPath = path.join(root, 'stub-cfg.sh');

  const cfg = {
    uid: options.uid ?? '1000',
    nodeVersion: options.nodeVersion ?? 'v24.18.0',
    nodeMode: options.nodeMode ?? 'real',
    npmVersion: options.npmVersion ?? '11.16.0',
    npmInstallMode: options.npmInstallMode ?? 'ok',
    installVersion: options.installVersion ?? '0.9.0',
    installSha: options.installSha ?? SHA_A,
    versionOutput: options.versionOutput ?? '',
    versionExit: options.versionExit ?? '0',
  };
  const writeCfg = () => writeFileSync(
    cfgPath,
    [
      `CFG_POSIX_BIN=${shQuote(SHARED_POSIX_BIN)}`,
      `CFG_FORBIDDEN=${shQuote(FORBIDDEN_TOOLS.join(' '))}`,
      `CFG_UID=${shQuote(cfg.uid)}`,
      `CFG_NODE_VERSION=${shQuote(cfg.nodeVersion)}`,
      `CFG_NODE_MODE=${shQuote(cfg.nodeMode)}`,
      `CFG_NPM_VERSION=${shQuote(cfg.npmVersion)}`,
      `CFG_PREFIX=${shQuote(prefix)}`,
      `CFG_NPM_INSTALL_MODE=${shQuote(cfg.npmInstallMode)}`,
      `CFG_INSTALL_VERSION=${shQuote(cfg.installVersion)}`,
      `CFG_INSTALL_SHA=${shQuote(cfg.installSha)}`,
      `CFG_VERSION_OUTPUT=${shQuote(cfg.versionOutput)}`,
      `CFG_VERSION_EXIT=${shQuote(cfg.versionExit)}`,
    ].join('\n') + '\n',
    'utf8',
  );
  writeCfg();

  const linkStub = (name) => symlinkSync(path.join(SHARED_STUBS_BIN, name), path.join(fakeBin, name));
  linkStub('id');
  if (options.hasNode !== false) linkStub('node');
  if (options.hasNpm !== false) linkStub('npm');
  if (options.hasBun) linkStub('bun');

  const pathParts = [];
  if (options.includeShadowOnPath) pathParts.push(shadowBin);
  if (options.includePrefixOnPath !== false) pathParts.push(path.join(prefix, 'bin'));
  pathParts.push(fakeBin, SHARED_FORBIDDEN_BIN, SHARED_POSIX_BIN);
  for (const dir of pathParts) {
    assert.equal(existsSync(path.join(dir, 'git')), false, `sandbox PATH must not contain git (${dir})`);
  }

  const baseEnv = {
    HOME: home,
    TMPDIR: tmp,
    PATH: pathParts.join(':'),
    SHELL: REAL_BASH,
    LC_ALL: 'C',
    GD_STUB_CFG: cfgPath,
    GD_SPY_LOG: spyLog,
    ...(options.env ?? {}),
  };

  function run(args, stdinScript = null, { extraEnv = {}, cwd = project, timeoutMs = 15000 } = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn(REAL_BASH, args, { env: { ...baseEnv, ...extraEnv }, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
      const out = [];
      const err = [];
      const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
      child.stdout.on('data', (c) => out.push(c));
      child.stderr.on('data', (c) => err.push(c));
      child.on('error', (e) => { clearTimeout(timer); reject(e); });
      child.on('close', (status) => {
        clearTimeout(timer);
        resolve({ status, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), spy: readSpyRecords(spyLog) });
      });
      child.stdin.on('error', () => {});
      if (stdinScript !== null) child.stdin.end(stdinScript);
      else child.stdin.end();
    });
  }

  return {
    root, home, tmp, fakeBin, posixBin: SHARED_POSIX_BIN, prefix, shadowBin, project,
    updateConfig(patch) { Object.assign(cfg, patch); writeCfg(); },
    clearSpy() { rmSync(spyLog, { force: true }); },
    runPiped(script = INSTALL_SOURCE, { scriptArgs = [], ...opts } = {}) {
      const bashArgs = scriptArgs.length > 0 ? ['-s', '--', ...scriptArgs] : ['-s'];
      return run(bashArgs, script, opts);
    },
    runFile(scriptPath = INSTALL_SH, { scriptArgs = [], ...opts } = {}) {
      return run([scriptPath, ...scriptArgs], null, opts);
    },
    cleanup() { restoreWritableRecursive(root); rmSync(root, { recursive: true, force: true }); },
  };
}

async function withSandbox(options, fn) {
  const sb = createSandbox(options);
  try {
    return await fn(sb);
  } finally {
    sb.cleanup();
  }
}

function stripCommentsAndSingleQuotes(source) {
  const outLines = [];
  let inSingle = false;
  let heredocEnd = null;
  for (const line of source.split('\n')) {
    if (heredocEnd !== null) {
      if (line.trim() === heredocEnd) heredocEnd = null;
      continue;
    }
    if (!inSingle && /^\s*#/.test(line)) continue;
    const hd = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line);
    let out = '';
    let inDouble = false;
    let esc = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (esc) { esc = false; out += ch; continue; }
      if (!inSingle && ch === '\\') { esc = true; out += ch; continue; }
      if (!inDouble && ch === "'") { inSingle = !inSingle; continue; }
      if (!inSingle && ch === '"') { inDouble = !inDouble; out += ch; continue; }
      if (!inSingle && !inDouble && ch === '#') break;
      if (!inSingle) out += ch;
    }
    outLines.push(out);
    if (hd && !inSingle) heredocEnd = hd[2];
  }
  return outLines.join('\n');
}

describe('install.sh', () => {
test('install.sh hygiene, mode 0644, Bash 3.2 portability, policy bans, no revision-pin env vars, and real npm scoped-registry flag', () => {
  const st = lstatSync(INSTALL_SH);
  assert.equal(st.isFile(), true);
  if (process.platform !== 'win32') {
    const mode = st.mode & 0o777;
    assert.equal(mode & 0o111, 0, `must not be executable: 0${mode.toString(8)}`);
    assert.equal(mode & 0o444, 0o444);
    assert.equal(mode & 0o002, 0);
  }
  if (existsSync(path.join(REPO_ROOT, '.git'))) {
    const gitMode = spawnSync('git', ['ls-files', '-s', '--', 'public-docs/marketing/static/install.sh'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.equal(gitMode.status, 0);
    assert.match(gitMode.stdout, /^100644\s+[0-9a-f]{40,64}\s+0\tpublic-docs\/marketing\/static\/install\.sh$/m);
  }
  assert.equal(INSTALL_BYTES.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false);
  assert.equal(INSTALL_SOURCE.includes('\r'), false);
  execFileSync(REAL_BASH, ['-n', INSTALL_SH], { stdio: 'pipe' });

  const code = stripCommentsAndSingleQuotes(INSTALL_SOURCE);
  const nonCommentSource = INSTALL_SOURCE.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  for (const [label, re, text] of [
    ['declare/local/typeset -A/-g/-n', /\b(?:declare|local|typeset)\s+-[A-Za-z]*[Agn]/, code],
    ['mapfile/readarray', /\b(?:mapfile|readarray)\b/, code],
    ['Bash 4+ operators', /\|&|&>>|;;&|;&|\$\{[^}]*(?:,,|\^\^|@[QqEePpAaKk])/, code],
    ['GNU-only flags', /\b(?:sed\s+(?:-[A-Za-z]+\s+)*-r|grep\s+(?:-[A-Za-z]+\s+)*-P|readlink\s+-f|realpath|stat\s+-c)\b/, code],
    ['policy weakening', /--allow-remote(?!=root\b)|--(?:allow-scripts|allow-git|omit=optional|unsafe-perm)\b|npm_config_(?:allow_remote|allow_git|allow_scripts|omit|unsafe_perm)\b|\b(?:config\s+set|npm[^\n]*\bset)\b[^\n]*\ballow-(?:remote|git|scripts)\b/i, nonCommentSource],
    ['obsolete Git transport', /\b(?:git-remote-https|EALLOWGIT|GIT_TERMINAL_PROMPT|GIT_SSH_COMMAND|insteadOf)\b|github:PressWOW\/gutendocs|https:\/\/github\.com\/PressWOW\/gutendocs\.git/i, nonCommentSource],
    ['absolute-path forbidden tool', /(?:^|[\s;|&(])\/(?:usr\/)?(?:local\/)?s?bin\/(?:git|sudo|su|doas|apt|apt-get|brew|dnf|yum|pacman|apk|zypper)\b/, code],
    ['removed pin/replace env vars', /\bGUTENDOCS_(?:COMMIT|REPLACE_SHA)\b/, nonCommentSource],
  ]) {
    assert.equal(re.test(text), false, `disallowed construct: ${label}`);
  }

  // Offline check against real host npm: --@presswow:registry=... is accepted without warnings and overrides userconfig.
  const tmpCfgDir = mkdtempSync(path.join(os.tmpdir(), 'gd-npm-scope-flag-'));
  try {
    const tmpNpmrc = path.join(tmpCfgDir, 'npmrc');
    writeFileSync(tmpNpmrc, '@presswow:registry=https://custom.invalid/\n', 'utf8');
    const res = spawnSync(
      'npm',
      ['config', 'get', '@presswow:registry', `--userconfig=${tmpNpmrc}`, SCOPE_REGISTRY_ARG],
      { encoding: 'utf8' },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), 'https://registry.npmjs.org/');
    assert.equal(res.stderr.trim(), '');
  } finally {
    rmSync(tmpCfgDir, { recursive: true, force: true });
  }
});

test('install.sh executes nothing when truncated, succeeds without trailing newline, and rejects unknown flags', async () => {
  const mainCallIdx = INSTALL_SOURCE.lastIndexOf('main "$@"');
  const tasks = [
    ['10%', INSTALL_SOURCE.slice(0, Math.floor(INSTALL_SOURCE.length * 0.1)), []],
    ['50%', INSTALL_SOURCE.slice(0, Math.floor(INSTALL_SOURCE.length * 0.5)), []],
    ['before main', INSTALL_SOURCE.slice(0, mainCallIdx), []],
    ['missing }', INSTALL_SOURCE.slice(0, INSTALL_SOURCE.lastIndexOf('}')), []],
    ['missing } (--main)', INSTALL_SOURCE.slice(0, INSTALL_SOURCE.lastIndexOf('}')), ['--main']],
    ['complete-no-nl', INSTALL_SOURCE.replace(/\n+$/, ''), []],
    ['complete-no-nl (--main)', INSTALL_SOURCE.replace(/\n+$/, ''), ['--main']],
  ];
  await runPool(tasks, 4, ([label, script, scriptArgs]) =>
    withSandbox({}, async (sb) => {
      const mode = scriptArgs.includes('--main') ? 'main' : 'default';
      const res = await sb.runPiped(script, { scriptArgs });
      if (label.startsWith('complete-no-nl')) {
        assert.equal(res.status, 0, res.stderr);
        assertGlobalSafetyInvariants(res.spy, { mode });
      } else {
        assert.notEqual(res.status, 0, `${label} must fail`);
        assert.deepEqual(res.spy, [], `${label} must run zero commands`);
        assert.deepEqual(readdirSync(path.join(sb.prefix, 'bin')), []);
      }
    }),
  );

  await runPool(
    [['--unknown'], ['--main', '--extra'], ['extra'], ['']],
    4,
    (badArgs) =>
      withSandbox({}, async (sb) => {
        const res = await sb.runPiped(INSTALL_SOURCE, { scriptArgs: badArgs });
        assert.equal(res.status, 2, `args ${JSON.stringify(badArgs)} must exit 2`);
        assert.match(res.stderr, /Usage: install\.sh \[--main\]/);
        assert.deepEqual(res.spy, [], `args ${JSON.stringify(badArgs)} must run zero commands`);
      }),
  );
});

test('install.sh enforces root refusal, tool prerequisites, Bun rejection, and safety invariants without git', async () => {
  const cases = [
    ['root UID 0', { uid: '0' }, /root/i, true, []],
    ['root UID 0 (--main)', { uid: '0' }, /bash -s -- --main/, true, ['--main']],
    ['missing node', { hasNode: false }, /node\.js/i, false, []],
    ['missing npm', { hasNpm: false }, /\bnpm\b/i, false, []],
    ['old node', { nodeVersion: 'v24.17.9' }, /node\.js/i, false, []],
    ['prerelease node', { nodeVersion: 'v26.0.0-rc.1' }, /node\.js/i, false, []],
    ['old npm', { npmVersion: '11.15.9' }, /\bnpm\b/i, false, []],
    ['Node 25 + npm 12', { nodeVersion: 'v25.1.0', npmVersion: '12.2.3' }, /25.*12/i, false, []],
    ['Bun only', { hasNode: false, hasBun: true }, /\bbun\b/i, false, []],
    ['Bun node -v', { nodeMode: 'bun-v' }, /\bbun\b/i, false, []],
    ['Bun process.versions.bun', { nodeMode: 'bun-p' }, /\bbun\b/i, false, []],
    ['Bun wrapper script', {}, /\bbun\b/i, false, []],
    ['Bun beside real Node', { hasBun: true }, null, false, []],
  ];

  await runPool(cases, 4, ([label, opts, pattern, rootOnly, scriptArgs]) =>
    withSandbox(opts, async (sb) => {
      if (label === 'Bun wrapper script') {
        writeExec(path.join(sb.fakeBin, 'node'), '#!/bin/sh\nexec "/opt/bun/bin/bun" "$@"\n');
      }
      const mode = scriptArgs.includes('--main') ? 'main' : 'default';
      const res = await sb.runPiped(INSTALL_SOURCE, { scriptArgs });
      if (pattern === null) {
        assert.equal(res.status, 0, res.stderr);
        assertGlobalSafetyInvariants(res.spy, { mode });
        return;
      }
      assert.notEqual(res.status, 0, `${label} must fail`);
      assert.match(res.stderr, pattern, label);
      assertGlobalSafetyInvariants(res.spy, { mode });
      assert.equal(res.spy.some((r) => r.tool === 'npm' && r.argv[0] === 'install'), false, `${label} must not install`);
      if (rootOnly) assert.deepEqual(res.spy.map((r) => r.tool), ['id']);
    }),
  );
});

test('install.sh refuses unwritable npm prefix or bin subdir without elevation, prompts, or config edits', async () => {
  await Promise.all([
    ['read-only prefix (piped default)', '', false, []],
    ['read-only prefix/bin (non-piped --main)', 'bin', true, ['--main']],
  ].map(([label, targetRel, useFile, scriptArgs]) =>
    withSandbox({}, async (sb) => {
      const npmrc = path.join(sb.home, '.npmrc');
      const bashrc = path.join(sb.home, '.bashrc');
      writeFileSync(npmrc, 'registry=https://registry.npmjs.org/\n');
      writeFileSync(bashrc, '# user bashrc\n');
      const before = [sha256File(npmrc), sha256File(bashrc)];

      chmodSync(targetRel ? path.join(sb.prefix, targetRel) : sb.prefix, 0o555);
      const res = useFile
        ? await sb.runFile(INSTALL_SH, { scriptArgs })
        : await sb.runPiped(INSTALL_SOURCE, { scriptArgs });
      const mode = scriptArgs.includes('--main') ? 'main' : 'default';
      assert.notEqual(res.status, 0, label);
      assert.match(res.stderr, /not writable/i, label);
      assert.match(res.stderr, /npm config set prefix/i, label);
      assert.match(res.stderr, /export PATH=/i, label);
      if (mode === 'main') {
        assert.match(res.stderr, /curl -fsSL https:\/\/gutendocs\.com\/install\.sh \| bash -s -- --main/, label);
      } else {
        assert.match(res.stderr, /curl -fsSL https:\/\/gutendocs\.com\/install\.sh \| bash\n/, label);
      }
      assertGlobalSafetyInvariants(res.spy, { mode });
      assert.equal(res.spy.some((r) => r.tool === 'npm' && (r.argv[0] === 'install' || r.argv[0] === 'config')), false);
      assert.deepEqual([sha256File(npmrc), sha256File(bashrc)], before);
    }),
  ));
});

test('install.sh protects unrelated launchers, shell shadows, and linked checkouts without executing them', async () => {
  await Promise.all([
    withSandbox({ includeShadowOnPath: true }, async (shadow) => {
      const sentinel = path.join(shadow.root, 'shadow-ran');
      const rogue = path.join(shadow.shadowBin, 'gutendocs');
      writeExec(rogue, `#!/bin/sh\ntouch ${shQuote(sentinel)}\n`);
      const hashBefore = sha256File(rogue);
      const res = await shadow.runPiped();
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /shadowing gutendocs binary/i);
      assertGlobalSafetyInvariants(res.spy);
      assert.equal(existsSync(sentinel), false, 'must not execute unknown shadowing binary');
      assert.equal(sha256File(rogue), hashBefore);
    }),

    withSandbox({ includeShadowOnPath: true }, async (shadowCheckout) => {
      const checkout = path.join(shadowCheckout.root, 'worktree-checkout');
      const checkoutBin = path.join(checkout, 'src', 'cli', 'index.js');
      writeExec(checkoutBin, '#!/bin/sh\nexit 0\n');
      writeFileSync(path.join(checkout, '.git'), 'gitdir: /tmp/fake-worktree\n', 'utf8');
      symlinkSync(checkoutBin, path.join(shadowCheckout.shadowBin, 'gutendocs'));
      const res = await shadowCheckout.runPiped();
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /npm unlink -g/i);
      assertGlobalSafetyInvariants(res.spy);
    }),

    withSandbox({}, async (foreign) => {
      const launcher = path.join(foreign.prefix, 'bin', 'gutendocs');
      writeExec(launcher, '#!/bin/sh\necho foreign\n');
      const hashBefore = sha256File(launcher);
      const res = await foreign.runPiped();
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /does not link to/i);
      assertGlobalSafetyInvariants(res.spy);
      assert.equal(sha256File(launcher), hashBefore);
    }),

    withSandbox({}, async (linked) => {
      const checkout = path.join(linked.root, 'local-checkout');
      mkdirSync(path.join(checkout, '.git'), { recursive: true });
      const scopeDir = path.join(linked.prefix, 'lib', 'node_modules', '@presswow');
      mkdirSync(scopeDir, { recursive: true });
      const pkgLink = path.join(scopeDir, 'gutendocs');
      symlinkSync(checkout, pkgLink);
      const res = await linked.runPiped();
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /npm unlink -g/i);
      assert.equal(lstatSync(pkgLink).isSymbolicLink(), true);
    }),

    withSandbox({}, async (dotGitDir) => {
      const pkgDir = path.join(dotGitDir.prefix, 'lib', 'node_modules', '@presswow', 'gutendocs');
      mkdirSync(path.join(pkgDir, '.git'), { recursive: true });
      const res = await dotGitDir.runPiped();
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /npm unlink -g/i);
      assert.equal(existsSync(path.join(pkgDir, '.git')), true);
    }),

    withSandbox({}, async (fnShadow) => {
      const res = await fnShadow.runPiped(`gutendocs() { :; }\n${INSTALL_SOURCE}`);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /function/i);
    }),
  ]);
});

test('install.sh runs default npm and --main archive installs, verifies fresh-shell PATH, and rejects crossed or invalid version output', async () => {
  await Promise.all([
    // Default mode: fresh + repeat install from npmjs.org without --allow-remote.
    withSandbox({ nodeVersion: 'v24.18.0', npmVersion: '11.16.0', installVersion: '0.9.0' }, async (sb) => {
      const first = await sb.runPiped();
      assert.equal(first.status, 0, first.stderr);
      assertGlobalSafetyInvariants(first.spy, { mode: 'default' });
      const installRec = first.spy.find((r) => r.tool === 'npm' && r.argv[0] === 'install');
      assert.ok(installRec && installRec.cwd !== sb.project, 'npm install must run from temp work dir');
      assert.match(first.stdout, /Installed Gutendocs: 0\.9\.0\n/);
      assert.match(first.stdout, /gutendocs init\b/);

      sb.clearSpy();
      sb.updateConfig({ installVersion: '0.9.1' });
      const repeat = await sb.runPiped();
      assert.equal(repeat.status, 0, repeat.stderr);
      assertGlobalSafetyInvariants(repeat.spy, { mode: 'default' });
      assert.match(repeat.stdout, /Installed Gutendocs: 0\.9\.1\n/);
      assert.deepEqual(readdirSync(path.join(sb.prefix, 'lib', 'node_modules', '@presswow')), ['gutendocs']);
      assert.deepEqual(readdirSync(sb.tmp), [], 'temp work dir must be cleaned up on exit');

      // Mode switching on an existing install: default -> --main -> default.
      sb.clearSpy();
      sb.updateConfig({ installVersion: '0.9.1', installSha: SHA_A });
      const toMain = await sb.runPiped(INSTALL_SOURCE, { scriptArgs: ['--main'] });
      assert.equal(toMain.status, 0, toMain.stderr);
      assertGlobalSafetyInvariants(toMain.spy, { mode: 'main' });
      assert.match(toMain.stdout, new RegExp(`0\\.9\\.1 \\(github PressWOW/gutendocs#${SHA_A}\\)`));

      sb.clearSpy();
      sb.updateConfig({ installVersion: '0.9.2' });
      const backToDefault = await sb.runPiped();
      assert.equal(backToDefault.status, 0, backToDefault.stderr);
      assertGlobalSafetyInvariants(backToDefault.spy, { mode: 'default' });
      assert.match(backToDefault.stdout, /Installed Gutendocs: 0\.9\.2\n/);
    }),

    // --main mode: fresh (piped) + repeat (file) install from GitHub archive with --allow-remote=root.
    withSandbox({ nodeVersion: 'v24.18.0', npmVersion: '11.16.0', installVersion: '0.9.0', installSha: SHA_A }, async (sb) => {
      const first = await sb.runPiped(INSTALL_SOURCE, { scriptArgs: ['--main'] });
      assert.equal(first.status, 0, first.stderr);
      assertGlobalSafetyInvariants(first.spy, { mode: 'main' });
      assert.match(first.stdout, new RegExp(`0\\.9\\.0 \\(github PressWOW/gutendocs#${SHA_A}\\)`));

      sb.clearSpy();
      sb.updateConfig({ installSha: SHA_B });
      const repeat = await sb.runFile(INSTALL_SH, { scriptArgs: ['--main'] });
      assert.equal(repeat.status, 0, repeat.stderr);
      assertGlobalSafetyInvariants(repeat.spy, { mode: 'main' });
      assert.match(repeat.stdout, new RegExp(`0\\.9\\.0 \\(github PressWOW/gutendocs#${SHA_B}\\)`));
    }),

    // Fresh install where prefix/bin is absent from current PATH prints PATH export instructions.
    withSandbox({ includePrefixOnPath: false, installVersion: '0.9.0' }, async (offPath) => {
      const res = await offPath.runPiped();
      assert.equal(res.status, 0, res.stderr);
      assertGlobalSafetyInvariants(res.spy, { mode: 'default' });
      assert.match(res.stdout, /export PATH=".*\/prefix\/bin:\$PATH"/);
    }),

    // Fresh-shell PATH mismatch: prefix/bin is on current PATH, but fresh bash resets PATH without it.
    withSandbox({ nodeVersion: 'v26.15.1', npmVersion: '12.2.3', installVersion: '0.9.0' }, async (freshMismatch) => {
      const resetPath = `export PATH=${shQuote(`${freshMismatch.fakeBin}:${freshMismatch.posixBin}`)}\n`;
      writeFileSync(path.join(freshMismatch.home, '.bashrc'), resetPath, 'utf8');
      writeFileSync(path.join(freshMismatch.home, '.bash_profile'), resetPath, 'utf8');
      const res = await freshMismatch.runFile();
      assert.equal(res.status, 0, res.stderr);
      assertGlobalSafetyInvariants(res.spy, { mode: 'default' });
      assert.match(res.stdout, /export PATH=".*\/prefix\/bin:\$PATH"/);
    }),

    // Missing launcher after npm install exits 0 must fail with retry guidance.
    withSandbox({ npmInstallMode: 'no-launcher' }, async (noLauncher) => {
      const res = await noLauncher.runPiped();
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /launcher not found/i);
      assert.match(res.stderr, /\| bash$/m);
      assert.deepEqual(readdirSync(noLauncher.tmp), [], 'temp work dir must be cleaned up on verification failure');
    }),
  ]);

  // Reject crossed default/--main version outputs, non-zero launcher exit, prereleases, checkouts, multiline spoofing, and corrupt output.
  const badVersionCases = [
    ['default rejects github archive output', [], `0.9.0 (github PressWOW/gutendocs#${SHA_A})\n`, '0', /\| bash$/m],
    ['default rejects non-zero launcher exit even with valid semver', [], '0.9.0\n', '1', /\| bash$/m],
    ['default rejects prerelease', [], '0.9.0-rc.1\n', '0', /\| bash$/m],
    ['default rejects revision unknown', [], '0.0.0 (revision unknown)\n', '0', /\| bash$/m],
    ['default rejects checkout output', [], `0.9.0 (checkout ${SHA_A})\n`, '0', /\| bash$/m],
    ['default rejects multiline output', [], '0.9.0\nspoofed\n', '0', /\| bash$/m],
    ['default rejects corrupt output', [], 'corrupt-version\n', '0', /\| bash$/m],
    ['--main rejects plain semver output', ['--main'], '0.9.0\n', '0', /\| bash -s -- --main$/m, {}],
    ['--main rejects short sha', ['--main'], `0.9.0 (github PressWOW/gutendocs#${SHA_A.slice(0, 39)})\n`, '0', /\| bash -s -- --main$/m, {}],
    ['--main rejects non-ASCII accented hex under UTF-8 locale', ['--main'], `0.9.0 (github PressWOW/gutendocs#á${SHA_A.slice(1)})\n`, '0', /\| bash -s -- --main$/m, { LC_ALL: 'en_US.UTF-8' }],
    ['--main rejects multiline output', ['--main'], `0.9.0 (github PressWOW/gutendocs#${SHA_A})\nspoofed\n`, '0', /\| bash -s -- --main$/m, {}],
  ];
  await runPool(badVersionCases, 4, ([label, scriptArgs, versionOutput, versionExit, retryRe, extraEnv = {}]) =>
    withSandbox({ versionOutput, versionExit }, async (sb) => {
      const mode = scriptArgs.includes('--main') ? 'main' : 'default';
      const res = await sb.runPiped(INSTALL_SOURCE, { scriptArgs, extraEnv });
      assert.notEqual(res.status, 0, `${label} must fail`);
      assert.match(res.stderr, /verification failed/i, label);
      assert.match(res.stderr, retryRe, label);
      assertGlobalSafetyInvariants(res.spy, { mode });
    }),
  );
});

test('install.sh handles forced npm failure without restore, retries cleanly, and preserves user project, customized SKILL.md, and dotfiles', async () => {
  await withSandbox({ installVersion: '0.9.0', installSha: SHA_A }, async (sb) => {
    const files = [
      [path.join(sb.project, 'gutendocs.json'), '{"version":1,"siteTitle":"My Docs"}\n'],
      [path.join(sb.project, 'docs', 'pages', 'index.md'), '# Home\n'],
      [path.join(sb.project, '.agents', 'skills', 'gutendocs', 'SKILL.md'), '# Custom team skill\n'],
      [path.join(sb.home, '.bashrc'), '# existing bashrc\n'],
      [path.join(sb.home, '.npmrc'), 'fund=false\n'],
    ];
    for (const [f, content] of files) {
      mkdirSync(path.dirname(f), { recursive: true });
      writeFileSync(f, content, 'utf8');
    }
    const hashesBefore = files.map(([f]) => sha256File(f));

    const initial = await sb.runPiped();
    assert.equal(initial.status, 0, initial.stderr);
    assertGlobalSafetyInvariants(initial.spy, { mode: 'default' });

    sb.clearSpy();
    sb.updateConfig({ npmInstallMode: 'fail-partial' });
    const failed = await sb.runPiped();
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /npm install failed/i);
    assert.match(failed.stderr, /curl -fsSL https:\/\/gutendocs\.com\/install\.sh \| bash$/m);
    assertGlobalSafetyInvariants(failed.spy, { mode: 'default' });
    assert.equal(failed.spy.some((r) => r.tool === 'npm' && r.argv[0] === 'uninstall'), false, 'must not uninstall/restore');
    assert.equal(existsSync(path.join(sb.prefix, 'lib', 'node_modules', '@presswow', 'gutendocs', 'partial.txt')), true);
    assert.deepEqual(readdirSync(path.join(sb.prefix, 'lib', 'node_modules', '@presswow')), ['gutendocs']);

    sb.clearSpy();
    const failedMain = await sb.runPiped(INSTALL_SOURCE, { scriptArgs: ['--main'] });
    assert.notEqual(failedMain.status, 0);
    assert.match(failedMain.stderr, /curl -fsSL https:\/\/gutendocs\.com\/install\.sh \| bash -s -- --main$/m);
    assertGlobalSafetyInvariants(failedMain.spy, { mode: 'main' });

    sb.clearSpy();
    sb.updateConfig({ npmInstallMode: 'ok', installVersion: '0.9.1' });
    const retried = await sb.runPiped();
    assert.equal(retried.status, 0, retried.stderr);
    assertGlobalSafetyInvariants(retried.spy, { mode: 'default' });
    assert.match(retried.stdout, /Installed Gutendocs: 0\.9\.1\n/);

    assert.deepEqual(files.map(([f]) => sha256File(f)), hashesBefore);
  });
});
});
