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
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const INSTALL_SH = path.join(REPO_ROOT, 'public-docs', 'marketing', 'static', 'install.sh');
const INSTALL_SOURCE = readFileSync(INSTALL_SH, 'utf8');
const INSTALL_BYTES = readFileSync(INSTALL_SH);

const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const SHA_TREE = '1111111111111111111111111111111111111111';
const SHA_PARENT = '2222222222222222222222222222222222222222';
const SHA_DECOY = '3333333333333333333333333333333333333333';
const REPO_HTTPS_URL = 'https://github.com/PressWOW/gutendocs.git';
const COMMIT_API_BASE = 'https://api.github.com/repos/PressWOW/gutendocs/commits';
const ARCHIVE_BASE = 'https://codeload.github.com/PressWOW/gutendocs/tar.gz';

const REAL_BASH = findHostExecutable('bash');
const REAL_PYTHON = findHostExecutable('python3');

const FORBIDDEN_TOOLS = [
  'sudo',
  'su',
  'doas',
  'apt',
  'apt-get',
  'brew',
  'dnf',
  'yum',
  'pacman',
  'apk',
  'zypper',
];

const POSIX_UTILS = [
  'bash',
  'sh',
  'tr',
  'sed',
  'awk',
  'grep',
  'head',
  'tail',
  'dirname',
  'basename',
  'readlink',
  'cat',
  'mkdir',
  'mv',
  'rm',
  'rmdir',
  'chmod',
  'mktemp',
  'uname',
  'dd',
  'ls',
  'pwd',
  'env',
  'sleep',
  'printf',
  'test',
  '[',
  'true',
  'false',
  'cp',
  'ln',
];

function findHostExecutable(name) {
  for (const dir of ['/usr/bin', '/bin', '/usr/local/bin']) {
    const candidate = path.join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Keep checking.
    }
  }
  throw new Error(`Required host executable not found: ${name}`);
}

function findOptionalHostExecutable(name) {
  for (const dir of ['/usr/bin', '/bin', '/usr/local/bin']) {
    const candidate = path.join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Keep checking.
    }
  }
  return null;
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function restoreWritableRecursive(target) {
  let st;
  try {
    st = lstatSync(target);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    try {
      chmodSync(target, 0o700);
    } catch {
      // Ignore best-effort cleanup chmod failures.
    }
    let entries = [];
    try {
      entries = readdirSync(target);
    } catch {
      return;
    }
    for (const entry of entries) {
      restoreWritableRecursive(path.join(target, entry));
    }
  }
}

function writeExec(filePath, content, mode = 0o755) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  rmSync(filePath, { force: true });
  writeFileSync(filePath, content, { encoding: 'utf8', mode });
  chmodSync(filePath, mode);
}

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

const SPY_ENV_KEYS = [
  'GIT_TERMINAL_PROMPT',
  'GIT_SSH_COMMAND',
  'npm_config_prefix',
  'npm_config_update_notifier',
  'npm_config_fund',
  'npm_config_allow_git',
  'npm_config_allow_scripts',
  'npm_config_omit',
  'npm_config_unsafe_perm',
  'PATH',
];

function writeVerifiedInstall(prefixDir, sha, { markerContent, pkgName = '@presswow/gutendocs', versionOutput } = {}) {
  const pkgDir = path.join(prefixDir, 'lib', 'node_modules', '@presswow', 'gutendocs');
  const cliDir = path.join(pkgDir, 'src', 'cli');
  const binDir = path.join(prefixDir, 'bin');
  mkdirSync(cliDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({ name: pkgName, version: '0.0.0', bin: { gutendocs: 'src/cli/index.js' } }, null, 2) + '\n',
  );
  if (markerContent !== null) {
    writeFileSync(path.join(cliDir, 'public-revision.txt'), markerContent ?? `${sha}\n`);
  }
  const printed = versionOutput ?? `0.0.0 (github PressWOW/gutendocs#${sha})`;
  writeExec(
    path.join(cliDir, 'index.js'),
    [
      '#!/bin/sh',
      'if [ "${1:-}" = "--version" ]; then',
      `  printf '%s\\n' ${JSON.stringify(printed)}`,
      '  exit 0',
      'fi',
      'printf "unexpected invocation: %s\\n" "$*" >&2',
      'exit 64',
      '',
    ].join('\n'),
  );
  const launcher = path.join(binDir, 'gutendocs');
  rmSync(launcher, { force: true });
  symlinkSync('../lib/node_modules/@presswow/gutendocs/src/cli/index.js', launcher);
  return { pkgDir, launcher };
}

function readSpyRecords(spyLog) {
  if (!existsSync(spyLog)) return [];
  const raw = readFileSync(spyLog, 'utf8');
  if (!raw) return [];
  const parts = raw.split('\0');
  if (parts.length > 0 && parts[parts.length - 1] === '') {
    parts.pop();
  }
  const records = [];
  let i = 0;
  while (i < parts.length) {
    if (i + 13 > parts.length) {
      throw new Error(`Truncated spy record header at field ${i} of ${parts.length}`);
    }
    const tool = parts[i++];
    const cwd = parts[i++];
    const argc = Number(parts[i++]);
    if (!Number.isInteger(argc) || argc < 0 || i + 10 + argc > parts.length) {
      throw new Error(`Invalid spy record argc=${argc} at field ${i - 1} of ${parts.length}`);
    }
    const env = {};
    for (const key of SPY_ENV_KEYS) {
      const enc = parts[i++];
      if (enc === 'U') {
        env[key] = null;
      } else if (enc.startsWith('S')) {
        env[key] = enc.slice(1);
      } else {
        throw new Error(`Invalid spy env encoding for ${key}: ${JSON.stringify(enc)}`);
      }
    }
    const argv = parts.slice(i, i + argc);
    i += argc;
    records.push({ tool, argv, cwd, env });
  }
  return records;
}

function assertGlobalSafetyInvariants(records) {
  const forbiddenSet = new Set([...FORBIDDEN_TOOLS, 'bun']);
  for (const rec of records) {
    assert.equal(
      forbiddenSet.has(rec.tool),
      false,
      `Forbidden executable invoked: ${rec.tool} ${JSON.stringify(rec.argv)}`,
    );
    if (rec.tool === 'git') {
      assert.equal(rec.env.GIT_TERMINAL_PROMPT, '0', `git missing GIT_TERMINAL_PROMPT=0: ${JSON.stringify(rec)}`);
      assert.equal(rec.env.GIT_SSH_COMMAND, '/bin/false', `git missing GIT_SSH_COMMAND=/bin/false: ${JSON.stringify(rec)}`);
    }
    if (rec.tool === 'curl') {
      for (const arg of rec.argv) {
        assert.equal(/^-[A-Za-z]*k/.test(arg), false, `curl must never use -k (including combined flags): ${JSON.stringify(rec.argv)}`);
        assert.notEqual(arg, '--insecure', `curl must never use --insecure: ${JSON.stringify(rec.argv)}`);
      }
    }
    if (rec.tool === 'npm') {
      const joined = rec.argv.join(' ');
      assert.equal(/--allow-scripts/.test(joined), false, `npm must not pass --allow-scripts: ${joined}`);
      assert.equal(/--allow-git=all/.test(joined), false, `npm must not pass --allow-git=all: ${joined}`);
      assert.equal(/--omit=optional/.test(joined), false, `npm must not pass --omit=optional: ${joined}`);
      assert.equal(/--unsafe-perm/.test(joined), false, `npm must not pass --unsafe-perm: ${joined}`);
      const configIdx = rec.argv.indexOf('config');
      if (configIdx >= 0 && rec.argv[configIdx + 1] === 'set') {
        assert.equal(
          rec.argv.slice(configIdx + 2).some((a) => /^(?:allow-git|allow-scripts)(?:=|$)/.test(a)),
          false,
          `npm must not set global allow-git or allow-scripts: ${joined}`,
        );
      }
      for (const bannedEnv of ['npm_config_allow_git', 'npm_config_allow_scripts', 'npm_config_omit', 'npm_config_unsafe_perm']) {
        assert.equal(rec.env[bannedEnv] ?? null, null, `npm must not set ${bannedEnv}`);
      }
      if (rec.argv[0] === 'install') {
        assert.equal(rec.env.GIT_TERMINAL_PROMPT, '0', 'npm install must set GIT_TERMINAL_PROMPT=0');
        assert.equal(rec.env.GIT_SSH_COMMAND, '/bin/false', 'npm install must set GIT_SSH_COMMAND=/bin/false');
        assert.equal(rec.env.npm_config_update_notifier, 'false', 'npm install must disable update notifier');
        assert.equal(rec.env.npm_config_fund, 'false', 'npm install must disable fund');
      }
    }
    if (rec.tool === 'gutendocs') {
      assert.notEqual(rec.argv[0], 'init', `installer must not run gutendocs init: ${JSON.stringify(rec.argv)}`);
    }
  }
}

const STUB_HELPER_SH = String.raw`
. "$GD_STUB_CFG"
_gd_tool="$1"
shift

_gd_log_spy() {
  local _tool="$1"
  shift
  local _argc="$#"
  local _e1 _e2 _e3 _e4 _e5 _e6 _e7 _e8 _e9 _e10
  if [ "\${GIT_TERMINAL_PROMPT+x}" = "x" ]; then _e1="S\${GIT_TERMINAL_PROMPT}"; else _e1="U"; fi
  if [ "\${GIT_SSH_COMMAND+x}" = "x" ]; then _e2="S\${GIT_SSH_COMMAND}"; else _e2="U"; fi
  if [ "\${npm_config_prefix+x}" = "x" ]; then _e3="S\${npm_config_prefix}"; else _e3="U"; fi
  if [ "\${npm_config_update_notifier+x}" = "x" ]; then _e4="S\${npm_config_update_notifier}"; else _e4="U"; fi
  if [ "\${npm_config_fund+x}" = "x" ]; then _e5="S\${npm_config_fund}"; else _e5="U"; fi
  if [ "\${npm_config_allow_git+x}" = "x" ]; then _e6="S\${npm_config_allow_git}"; else _e6="U"; fi
  if [ "\${npm_config_allow_scripts+x}" = "x" ]; then _e7="S\${npm_config_allow_scripts}"; else _e7="U"; fi
  if [ "\${npm_config_omit+x}" = "x" ]; then _e8="S\${npm_config_omit}"; else _e8="U"; fi
  if [ "\${npm_config_unsafe_perm+x}" = "x" ]; then _e9="S\${npm_config_unsafe_perm}"; else _e9="U"; fi
  if [ "\${PATH+x}" = "x" ]; then _e10="S\${PATH}"; else _e10="U"; fi
  if [ "$_argc" -gt 0 ]; then
    printf '%s\0' "$_tool" "$PWD" "$_argc" \
      "$_e1" "$_e2" "$_e3" "$_e4" "$_e5" "$_e6" "$_e7" "$_e8" "$_e9" "$_e10" \
      "$@" >> "$GD_SPY_LOG"
  else
    printf '%s\0' "$_tool" "$PWD" "0" \
      "$_e1" "$_e2" "$_e3" "$_e4" "$_e5" "$_e6" "$_e7" "$_e8" "$_e9" "$_e10" \
      >> "$GD_SPY_LOG"
  fi
}

_gd_log_spy "$_gd_tool" "$@"

_gd_user_npmrc() {
  if [ -n "\${NPM_CONFIG_USERCONFIG:-}" ]; then
    _GD_NPMRC="$NPM_CONFIG_USERCONFIG"
  else
    _GD_NPMRC="$CFG_HOME/.npmrc"
  fi
}

_gd_read_npmrc_prefix() {
  local _line _val _after
  _GD_RC_PREFIX=""
  _gd_user_npmrc
  [ -f "$_GD_NPMRC" ] || return 1
  while IFS= read -r _line || [ -n "$_line" ]; do
    _line="\${_line%$'\r'}"
    _val="\${_line#"\${_line%%[!$' \t']*}"}"
    case "$_val" in
      prefix=*|prefix' '*|prefix$'\t'*)
        _after="\${_val#prefix}"
        _after="\${_after#"\${_after%%[!$' \t']*}"}"
        case "$_after" in
          =*)
            _after="\${_after#=}"
            _after="\${_after#"\${_after%%[!$' \t']*}"}"
            _after="\${_after%"\${_after##*[!$' \t']}"}"
            if [ -n "$_after" ]; then
              _GD_RC_PREFIX="$_after"
              return 0
            fi
            ;;
        esac
        ;;
    esac
  done < "$_GD_NPMRC"
  return 1
}

_gd_write_npmrc_key() {
  local _key="$1"
  local _has_val="$2"
  local _val="\${3:-}"
  local _out _replaced _last_had_nl _has_out _line _trim _after _is_match _had_nl
  _gd_user_npmrc
  _out=""
  _replaced=0
  _last_had_nl=1
  _has_out=0
  if [ -f "$_GD_NPMRC" ]; then
    while true; do
      _had_nl=1
      if ! IFS= read -r _line; then
        _had_nl=0
        [ -n "$_line" ] || break
      fi
      _trim="\${_line#"\${_line%%[!$' \t']*}"}"
      _is_match=0
      case "$_trim" in
        "\${_key}"=*|"\${_key}"' '*|"\${_key}"$'\t'*)
          _after="\${_trim#"$_key"}"
          _after="\${_after#"\${_after%%[!$' \t']*}"}"
          case "$_after" in
            =*) _is_match=1 ;;
          esac
          ;;
      esac
      if [ "$_is_match" -eq 1 ]; then
        if [ "$_has_val" -eq 1 ] && [ "$_replaced" -eq 0 ]; then
          _out+="\${_key}=\${_val}"$'\n'
          _replaced=1
          _last_had_nl=1
          _has_out=1
        fi
      else
        if [ "$_had_nl" -eq 1 ]; then
          _out+="\${_line}"$'\n'
        else
          _out+="\${_line}"
        fi
        _last_had_nl="$_had_nl"
        _has_out=1
      fi
      [ "$_had_nl" -eq 1 ] || break
    done < "$_GD_NPMRC"
  fi
  if [ "$_has_val" -eq 1 ] && [ "$_replaced" -eq 0 ]; then
    if [ "$_has_out" -eq 1 ] && [ "$_last_had_nl" -eq 0 ]; then
      _out+=$'\n'
    fi
    _out+="\${_key}=\${_val}"$'\n'
  fi
  printf '%s' "$_out" > "$_GD_NPMRC"
}

_gd_effective_prefix() {
  if [ -n "\${npm_config_prefix:-}" ]; then
    _GD_PREFIX="$npm_config_prefix"
    return 0
  fi
  if [ -n "\${NPM_CONFIG_PREFIX:-}" ]; then
    _GD_PREFIX="$NPM_CONFIG_PREFIX"
    return 0
  fi
  if _gd_read_npmrc_prefix && [ -n "$_GD_RC_PREFIX" ]; then
    _GD_PREFIX="$_GD_RC_PREFIX"
    return 0
  fi
  _GD_PREFIX="$CFG_DEFAULT_PREFIX"
}

_gd_json_str() {
  local _s="$1"
  _s="\${_s//\\/\\\\}"
  _s="\${_s//\"/\\\"}"
  _s="\${_s//$'\n'/\\n}"
  _s="\${_s//$'\r'/\\r}"
  _s="\${_s//$'\t'/\\t}"
  _GD_JSON="\"$_s\""
}

_gd_create_installed_pkg() {
  local _prefix_dir="$1"
  local _sha="$2"
  local _printed_ver="\${3:-0.0.0 (github PressWOW/gutendocs#\${_sha})}"
  local _pkg_dir="\${_prefix_dir}/lib/node_modules/@presswow/gutendocs"
  local _cli_dir="\${_pkg_dir}/src/cli"
  local _bin_dir="\${_prefix_dir}/bin"
  local _idx="\${_cli_dir}/index.js"
  local _launcher="\${_bin_dir}/gutendocs"
  _gd_json_str "$_printed_ver"
  "$CFG_POSIX_BIN/mkdir" -p "$_cli_dir" "$_bin_dir"
  printf '{\n  "name": "@presswow/gutendocs",\n  "version": "0.0.0",\n  "bin": {\n    "gutendocs": "src/cli/index.js"\n  }\n}\n' > "\${_pkg_dir}/package.json"
  printf '%s\n' "$_sha" > "\${_cli_dir}/public-revision.txt"
  printf '#!/bin/sh\nif [ "\${1:-}" = "--version" ]; then\n  printf '\''%%s\\n'\'' %s\n  exit 0\nfi\nprintf "unexpected cli call: %%s\\n" "$*" >&2\nexit 64\n' "$_GD_JSON" > "$_idx"
  "$CFG_POSIX_BIN/chmod" 755 "$_idx"
  if [ -e "$_launcher" ] || [ -L "$_launcher" ]; then
    "$CFG_POSIX_BIN/rm" -f "$_launcher"
  fi
  "$CFG_POSIX_BIN/ln" -s "../lib/node_modules/@presswow/gutendocs/src/cli/index.js" "$_launcher"
}

case " $CFG_FORBIDDEN bun " in
  *" $_gd_tool "*)
    printf 'FORBIDDEN TOOL CALLED: %s\n' "$_gd_tool" >&2
    exit 99
    ;;
esac

if [ "$_gd_tool" = "id" ]; then
  if [ "$#" -eq 1 ] && [ "$1" = "-u" ]; then
    printf '%s\n' "$CFG_UID"
    exit 0
  fi
  exec /usr/bin/id "$@"
fi

if [ "$_gd_tool" = "node" ]; then
  if [ "$#" -eq 1 ] && [ "$1" = "-v" ]; then
    if [ "$CFG_NODE_MODE" = "bun-v" ]; then
      printf 'bun v1.2.0\n'
    else
      printf '%s\n' "$CFG_NODE_VERSION"
    fi
    exit 0
  fi
  if [ "$#" -ge 1 ] && [ "$1" = "-p" ]; then
    if [ "$CFG_NODE_MODE" = "bun-p" ]; then
      printf 'bun\n'
    else
      printf '\n'
    fi
    exit 0
  fi
  if [ "$#" -ge 1 ] && [ "$1" = "-e" ]; then
    exec "$CFG_REAL_NODE" "$@"
  fi
  exit 0
fi

if [ "$_gd_tool" = "npm" ]; then
  if [ "$#" -eq 1 ] && [ "$1" = "-v" ]; then
    printf '%s\n' "$CFG_NPM_VERSION"
    exit 0
  fi
  if [ "$#" -eq 2 ] && [ "$1" = "prefix" ] && [ "$2" = "-g" ]; then
    _gd_effective_prefix
    printf '%s\n' "$_GD_PREFIX"
    exit 0
  fi
  if [ "$#" -eq 2 ] && [ "$1" = "root" ] && [ "$2" = "-g" ]; then
    _gd_effective_prefix
    printf '%s/lib/node_modules\n' "$_GD_PREFIX"
    exit 0
  fi
  if [ "$#" -eq 3 ] && [ "$1" = "config" ] && [ "$2" = "get" ] && [ "$3" = "registry" ]; then
    printf '%s\n' "$CFG_NPM_REGISTRY"
    exit 0
  fi
  if [ "$#" -eq 3 ] && [ "$1" = "config" ] && [ "$2" = "get" ] && [ "$3" = "userconfig" ]; then
    _gd_user_npmrc
    printf '%s\n' "$_GD_NPMRC"
    exit 0
  fi
  if [ "$#" -ge 4 ] && [ "$1" = "config" ] && [ "$2" = "set" ] && [ "$3" = "prefix" ]; then
    if [ "$CFG_NPM_CONFIG_SET_FAIL" = "1" ]; then
      printf 'simulated npm config set failure\n' >&2
      exit 1
    fi
    _gd_write_npmrc_key "prefix" 1 "$4"
    exit 0
  fi
  if [ "$#" -ge 3 ] && [ "$1" = "config" ] && [ "$2" = "delete" ] && [ "$3" = "prefix" ]; then
    _gd_write_npmrc_key "prefix" 0
    exit 0
  fi
  if [ "$#" -ge 1 ] && [ "$1" = "uninstall" ]; then
    _gd_has_g=0
    _gd_has_pkg=0
    for _gd_arg in "$@"; do
      if [ "$_gd_arg" = "-g" ]; then _gd_has_g=1; fi
      if [ "$_gd_arg" = "@presswow/gutendocs" ]; then _gd_has_pkg=1; fi
    done
    if [ "$_gd_has_g" -eq 1 ] && [ "$_gd_has_pkg" -eq 1 ]; then
      _gd_effective_prefix
      _gd_pref="$_GD_PREFIX"
      _gd_pkg_dir="\${_gd_pref}/lib/node_modules/@presswow/gutendocs"
      _gd_launcher="\${_gd_pref}/bin/gutendocs"
      if [ -e "$_gd_pkg_dir" ] || [ -L "$_gd_pkg_dir" ]; then
        "$CFG_POSIX_BIN/rm" -rf "$_gd_pkg_dir"
      fi
      if [ -e "$_gd_launcher" ] || [ -L "$_gd_launcher" ]; then
        "$CFG_POSIX_BIN/rm" -f "$_gd_launcher"
      fi
      exit 0
    fi
  fi
  if [ "$#" -ge 1 ] && [ "$1" = "install" ]; then
    _gd_effective_prefix
    _gd_pref="$_GD_PREFIX"
    _gd_mode="$CFG_NPM_INSTALL_MODE"
    if [ "$_gd_mode" = "sleep" ]; then
      if [ -n "$CFG_SLEEP_SENTINEL" ]; then
        printf 'ready\n' > "$CFG_SLEEP_SENTINEL"
      fi
      exec "$CFG_POSIX_BIN/sleep" 10
      exit 1
    fi
    if [ "$_gd_mode" = "fail-partial" ]; then
      _gd_pkg_dir="\${_gd_pref}/lib/node_modules/@presswow/gutendocs"
      "$CFG_POSIX_BIN/mkdir" -p "$_gd_pkg_dir"
      printf 'partial\n' > "\${_gd_pkg_dir}/partial.txt"
      printf 'simulated npm install failure after partial extract\n' >&2
      exit 1
    fi
    if [ "$_gd_mode" = "fail" ]; then
      printf 'simulated npm install failure\n' >&2
      exit 1
    fi
    _gd_spec="\${!#}"
    _gd_sha=""
    case "$_gd_spec" in
      *#*) _gd_sha="\${_gd_spec#*#}" ;;
    esac
    if [ "$_gd_mode" = "bad-version" ]; then
      _gd_create_installed_pkg "$_gd_pref" "$_gd_sha" "0.0.0 (github PressWOW/gutendocs#0000000000000000000000000000000000000000)"
      exit 0
    fi
    if [ "$_gd_mode" = "post-shadow" ]; then
      _gd_create_installed_pkg "$_gd_pref" "$_gd_sha"
      "$CFG_POSIX_BIN/mkdir" -p "$CFG_SHADOW_BIN"
      printf '#!/bin/sh\necho '\''rogue'\''\n' > "\${CFG_SHADOW_BIN}/gutendocs"
      "$CFG_POSIX_BIN/chmod" 755 "\${CFG_SHADOW_BIN}/gutendocs"
      exit 0
    fi
    _gd_create_installed_pkg "$_gd_pref" "$_gd_sha"
    exit 0
  fi
  printf 'unexpected npm args: %s\n' "$*" >&2
  exit 64
fi

if [ "$_gd_tool" = "git" ]; then
  if [ "$#" -eq 1 ] && [ "$1" = "--exec-path" ]; then
    printf '%s\n' "$CFG_GIT_EXEC_PATH"
    exit 0
  fi
  if [ "$#" -eq 3 ] && [ "$1" = "ls-remote" ] && [ "$2" = "--get-url" ]; then
    printf '%s\n' "$CFG_GIT_EFFECTIVE_URL"
    exit 0
  fi
  if [ "$#" -eq 3 ] && [ "$1" = "ls-remote" ] && [ "$3" = "refs/heads/main" ]; then
    if [ "$CFG_GIT_LS_REMOTE_FAIL" = "1" ]; then
      printf 'fatal: unable to access repository\n' >&2
      exit 128
    fi
    if [ "$CFG_GIT_MAIN_OLD_BEFORE_MAIN" = "1" ]; then
      printf '9999999999999999999999999999999999999999\trefs/heads/main-old\n'
    fi
    printf '%s\trefs/heads/main\n' "$CFG_MAIN_SHA"
    exit 0
  fi
  printf 'unexpected git args: %s\n' "$*" >&2
  exit 64
fi

if [ "$_gd_tool" = "curl" ]; then
  _gd_url=""
  if [ "$#" -gt 0 ]; then
    _gd_url="\${!#}"
  fi
  _gd_is_head=0
  _gd_is_range=0
  for _gd_arg in "$@"; do
    if [ "$_gd_arg" = "-I" ]; then _gd_is_head=1; fi
    if [ "$_gd_arg" = "-r" ]; then _gd_is_range=1; fi
  done
  case "$_gd_url" in
    */commits/*)
      _gd_req_sha="\${_gd_url##*/}"
      if [ "$CFG_COMMIT_API_MODE" = "404" ]; then exit 22; fi
      if [ "$CFG_COMMIT_API_MODE" = "tls" ]; then exit 60; fi
      _gd_top_sha="$_gd_req_sha"
      if [ "$CFG_COMMIT_API_MODE" = "mismatch" ]; then
        _gd_top_sha="ffffffffffffffffffffffffffffffffffffffff"
      fi
      printf '{"commit": {"tree": {"sha": "%s"}, "sha": "%s", "message": "fixture"}, "tree": {"sha": "%s"}, "parents": [{"sha": "%s"}], "sha": "%s"}' \
        "$CFG_TREE_SHA" "$CFG_DECOY_SHA" "$CFG_TREE_SHA" "$CFG_PARENT_SHA" "$_gd_top_sha"
      exit 0
      ;;
  esac
  case "$_gd_url" in
    *codeload.github.com*)
      if [ "$CFG_ARCHIVE_FAIL" = "1" ]; then exit 60; fi
      if [ "$_gd_is_head" -eq 1 ] && [ "$CFG_HEAD_RETURNS_405" = "1" ]; then exit 22; fi
      if [ "$_gd_is_head" -eq 1 ] || [ "$_gd_is_range" -eq 1 ]; then exit 0; fi
      ;;
  esac
  _gd_reg_trimmed="$CFG_NPM_REGISTRY"
  while [ "\${_gd_reg_trimmed%/}" != "$_gd_reg_trimmed" ]; do
    _gd_reg_trimmed="\${_gd_reg_trimmed%/}"
  done
  if [ -n "$_gd_reg_trimmed" ]; then
    case "$_gd_url" in
      *"$_gd_reg_trimmed"*)
        if [ "$CFG_REGISTRY_FAIL" = "1" ]; then exit 60; fi
        if [ "$_gd_is_head" -eq 1 ] && [ "$CFG_HEAD_RETURNS_405" = "1" ]; then exit 22; fi
        if [ "$_gd_is_head" -eq 1 ] || [ "$_gd_is_range" -eq 1 ]; then exit 0; fi
        ;;
    esac
  fi
  exit 22
fi

printf 'unhandled tool: %s\n' "$_gd_tool" >&2
exit 64
`.replaceAll('\\${', '${');

let sharedStubAssets = null;
function getSharedStubAssets() {
  if (sharedStubAssets !== null) return sharedStubAssets;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gd-install-shared-'));
  const posixBin = path.join(dir, 'posix-bin');
  const helperPath = path.join(dir, 'stub-helper.sh');
  mkdirSync(posixBin, { recursive: true });
  for (const util of POSIX_UTILS) {
    const found = findOptionalHostExecutable(util);
    if (!found) continue;
    symlinkSync(found, path.join(posixBin, util));
  }
  writeFileSync(helperPath, STUB_HELPER_SH, 'utf8');
  sharedStubAssets = { dir, posixBin, helperPath };
  return sharedStubAssets;
}
process.on('exit', () => {
  if (sharedStubAssets) {
    try {
      rmSync(sharedStubAssets.dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup on process exit.
    }
  }
});

function serializeStubCfg(cfg, posixBin) {
  const entries = [
    ['CFG_HOME', cfg.home],
    ['CFG_DEFAULT_PREFIX', cfg.defaultPrefix],
    ['CFG_SHADOW_BIN', cfg.shadowBin],
    ['CFG_REAL_NODE', cfg.realNode],
    ['CFG_POSIX_BIN', posixBin],
    ['CFG_UID', String(cfg.uid)],
    ['CFG_NODE_MODE', cfg.nodeMode],
    ['CFG_NODE_VERSION', cfg.nodeVersion],
    ['CFG_NPM_VERSION', cfg.npmVersion],
    ['CFG_NPM_REGISTRY', cfg.npmRegistry],
    ['CFG_NPM_INSTALL_MODE', cfg.npmInstallMode],
    ['CFG_NPM_CONFIG_SET_FAIL', cfg.npmConfigSetFail ? '1' : '0'],
    ['CFG_SLEEP_SENTINEL', cfg.sleepSentinel ?? ''],
    ['CFG_GIT_EXEC_PATH', cfg.gitExecPath],
    ['CFG_GIT_EFFECTIVE_URL', cfg.gitEffectiveUrl],
    ['CFG_GIT_LS_REMOTE_FAIL', cfg.gitLsRemoteFail ? '1' : '0'],
    ['CFG_GIT_MAIN_OLD_BEFORE_MAIN', cfg.gitMainOldBeforeMain ? '1' : '0'],
    ['CFG_MAIN_SHA', cfg.mainSha],
    ['CFG_COMMIT_API_MODE', cfg.commitApiMode],
    ['CFG_ARCHIVE_FAIL', cfg.archiveFail ? '1' : '0'],
    ['CFG_REGISTRY_FAIL', cfg.registryFail ? '1' : '0'],
    ['CFG_HEAD_RETURNS_405', cfg.headReturns405 ? '1' : '0'],
    ['CFG_TREE_SHA', cfg.treeSha],
    ['CFG_PARENT_SHA', cfg.parentSha],
    ['CFG_DECOY_SHA', cfg.decoySha],
    ['CFG_FORBIDDEN', cfg.forbidden.join(' ')],
  ];
  return entries.map(([key, val]) => `${key}=${shQuote(val)}`).join('\n') + '\n';
}

function createSandbox(options = {}) {
  const { posixBin, helperPath } = getSharedStubAssets();
  const root = mkdtempSync(path.join(os.tmpdir(), 'gd-install-sh-'));
  const home = path.join(root, 'home');
  const xdgConfig = path.join(root, 'xdg-config');
  const xdgCache = path.join(root, 'xdg-cache');
  const xdgData = path.join(root, 'xdg-data');
  const tmp = path.join(root, 'tmp');
  const fakeBin = path.join(root, 'fake-bin');
  const prefix = path.join(root, 'prefix');
  const shadowBin = path.join(root, 'shadow-bin');
  const project = path.join(root, 'project');
  const spyLog = path.join(root, 'spy.log');
  const cfgPath = path.join(root, 'stub-cfg.sh');

  for (const dir of [home, xdgConfig, xdgCache, xdgData, tmp, fakeBin, prefix, path.join(prefix, 'bin'), project]) {
    mkdirSync(dir, { recursive: true });
  }
  if (options.includeShadowBinOnPath) {
    mkdirSync(shadowBin, { recursive: true });
  }

  if (options.uname) {
    writeExec(
      path.join(fakeBin, 'uname'),
      [
        '#!/bin/sh',
        'case "${1:-}" in',
        `  -s) printf '%s\\n' ${JSON.stringify(options.uname)} ;;`,
        "  -m) printf 'arm64\\n' ;;",
        `  *) printf '%s\\n' ${JSON.stringify(options.uname)} ;;`,
        'esac',
        '',
      ].join('\n'),
    );
  }
  if (options.withZshStub) {
    writeExec(
      path.join(fakeBin, 'zsh'),
      [
        '#!/bin/sh',
        'if [ "${1:-}" = "-ic" ]; then',
        '  if [ -f "${HOME:-}/.zshrc" ]; then',
        '    . "${HOME}/.zshrc"',
        '  fi',
        `  exec ${JSON.stringify(REAL_BASH)} -c "$2"`,
        'fi',
        `exec ${JSON.stringify(REAL_BASH)} "$@"`,
        '',
      ].join('\n'),
    );
  }

  const cfg = {
    home,
    defaultPrefix: prefix,
    shadowBin,
    realNode: process.execPath,
    uid: options.uid ?? 1000,
    nodeMode: options.nodeMode ?? 'real',
    nodeVersion: options.nodeVersion ?? 'v26.15.1',
    npmVersion: options.npmVersion ?? '12.2.3',
    npmRegistry: options.npmRegistry ?? 'https://registry.npmjs.org/',
    npmInstallMode: options.npmInstallMode ?? 'ok',
    npmConfigSetFail: options.npmConfigSetFail ?? false,
    sleepSentinel: options.sleepSentinel ?? null,
    gitExecPath: options.gitExecPath ?? '/nonexistent',
    gitEffectiveUrl: options.gitEffectiveUrl ?? REPO_HTTPS_URL,
    gitLsRemoteFail: options.gitLsRemoteFail ?? false,
    gitMainOldBeforeMain: options.gitMainOldBeforeMain ?? false,
    mainSha: options.mainSha ?? SHA_A,
    commitApiMode: options.commitApiMode ?? 'ok',
    archiveFail: options.archiveFail ?? false,
    registryFail: options.registryFail ?? false,
    headReturns405: options.headReturns405 ?? false,
    treeSha: SHA_TREE,
    parentSha: SHA_PARENT,
    decoySha: SHA_DECOY,
    forbidden: FORBIDDEN_TOOLS,
  };
  writeFileSync(cfgPath, serializeStubCfg(cfg, posixBin), 'utf8');

  const makeShim = (name, destDir = fakeBin) => {
    const target = path.join(destDir, name);
    writeExec(target, `#!${REAL_BASH}\n. ${shQuote(helperPath)} ${shQuote(name)} "$@"\n`);
    return target;
  };

  if (!options.omitNode) {
    if (options.nodeMode === 'bun-symlink') {
      const bunReal = makeShim('bun');
      symlinkSync(bunReal, path.join(fakeBin, 'node'));
    } else if (options.nodeMode === 'bun-shebang') {
      makeShim('bun');
      writeExec(
        path.join(fakeBin, 'node'),
        '#!/bin/sh\nif [ "${1:-}" = "-v" ]; then echo "v26.15.1"; exit 0; fi\nif [ "${1:-}" = "-p" ]; then echo ""; exit 0; fi\nexec bun "$@"\n',
      );
    } else {
      makeShim('node');
    }
  }
  if (options.withBun && !existsSync(path.join(fakeBin, 'bun'))) {
    makeShim('bun');
  }

  if (!options.omitNpm) {
    if (options.npmManifestEnginesNode || options.npmManifestObj) {
      const npmPkgDir = path.join(root, 'npm-pkg');
      const npmBinDir = path.join(npmPkgDir, 'bin');
      mkdirSync(npmBinDir, { recursive: true });
      const pkgObj = options.npmManifestObj ?? {
        name: 'npm',
        version: cfg.npmVersion,
        engines: { node: options.npmManifestEnginesNode },
      };
      writeFileSync(path.join(npmPkgDir, 'package.json'), JSON.stringify(pkgObj));
      const realNpm = makeShim('npm', npmBinDir);
      symlinkSync(realNpm, path.join(fakeBin, 'npm'));
    } else {
      makeShim('npm');
    }
  }

  if (!options.omitGit) {
    makeShim('git');
    if (!options.omitGitRemoteHttps) {
      writeExec(path.join(fakeBin, 'git-remote-https'), '#!/bin/sh\nexit 0\n');
    }
  }
  if (!options.omitCurl) {
    makeShim('curl');
  }
  makeShim('id');
  for (const forbidden of FORBIDDEN_TOOLS) {
    makeShim(forbidden);
  }

  const pathParts = [];
  if (options.includeShadowBinOnPath) pathParts.push(shadowBin);
  if (!options.omitPrefixFromPath) pathParts.push(path.join(prefix, 'bin'));
  pathParts.push(fakeBin, posixBin);

  const env = {
    HOME: home,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_CACHE_HOME: xdgCache,
    XDG_DATA_HOME: xdgData,
    NPM_CONFIG_USERCONFIG: path.join(home, '.npmrc'),
    NPM_CONFIG_GLOBALCONFIG: path.join(root, 'empty-global-npmrc'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    TMPDIR: tmp,
    PATH: pathParts.join(':'),
    SHELL: REAL_BASH,
    LC_ALL: 'C',
    GD_STUB_CFG: cfgPath,
    GD_SPY_LOG: spyLog,
    ...(options.env ?? {}),
  };

  function updateConfig(patch) {
    Object.assign(cfg, patch);
    writeFileSync(cfgPath, serializeStubCfg(cfg, posixBin), 'utf8');
  }

  function runDetached(script = INSTALL_SOURCE, { extraEnv = {}, cwd = project, timeoutMs = 15000 } = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn(REAL_BASH, ['-s'], {
        env: { ...env, ...extraEnv },
        cwd,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const outChunks = [];
      const errChunks = [];
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            // Process already exited.
          }
        }
      }, timeoutMs);
      child.stdout.on('data', (c) => outChunks.push(c));
      child.stderr.on('data', (c) => errChunks.push(c));
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        const stderrBase = Buffer.concat(errChunks).toString('utf8');
        resolve({
          status: timedOut ? 124 : code,
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: timedOut ? `${stderrBase}\nTIMEOUT\n` : stderrBase,
          spy: readSpyRecords(spyLog),
        });
      });
      child.stdin.on('error', () => {
        // Ignore EPIPE when scripts exit early before reading stdin.
      });
      child.stdin.end(script);
    });
  }

  function runWithPty(answers, script = INSTALL_SOURCE, { extraEnv = {}, cwd = project, timeoutMs = 15000, closeOnPrompt = false } = {}) {
    const driver = [
      'import fcntl, json, os, pty, select, signal, subprocess, sys, termios, time',
      'answers = json.loads(sys.argv[1])',
      'cwd = sys.argv[2]',
      'timeout_s = float(sys.argv[3])',
      'close_on_prompt = sys.argv[4] == "1"',
      'script_bytes = sys.stdin.buffer.read()',
      'master, slave = pty.openpty()',
      'def setup_ctty():',
      '    os.setsid()',
      '    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)',
      '    os.close(master)',
      '    os.close(slave)',
      'proc = subprocess.Popen(',
      `    [${JSON.stringify(REAL_BASH)}, "-s"],`,
      '    stdin=subprocess.PIPE,',
      '    stdout=subprocess.PIPE,',
      '    stderr=subprocess.PIPE,',
      '    cwd=cwd,',
      '    preexec_fn=setup_ctty,',
      ')',
      'proc.stdin.write(script_bytes)',
      'proc.stdin.close()',
      'os.set_blocking(master, False)',
      'os.set_blocking(proc.stdout.fileno(), False)',
      'os.set_blocking(proc.stderr.fileno(), False)',
      'out_buf = bytearray()',
      'err_buf = bytearray()',
      'pty_buf = bytearray()',
      'prompts_seen = 0',
      'sent = 0',
      'deadline = time.monotonic() + timeout_s',
      'master_open = True',
      'open_fds = [proc.stdout.fileno(), proc.stderr.fileno()]',
      'if master_open: open_fds.append(master)',
      'while open_fds:',
      '    rem = deadline - time.monotonic()',
      '    if rem <= 0:',
      '        try: os.killpg(proc.pid, signal.SIGKILL)',
      '        except ProcessLookupError: pass',
      '        err_buf.extend(b"\\nPTY_TIMEOUT\\n")',
      '        break',
      '    poll_timeout = 0.01 if (proc.poll() is not None or len(open_fds) <= 1) else 0.2',
      '    rlist, _, _ = select.select(open_fds, [], [], min(rem, poll_timeout))',
      '    for fd in list(rlist):',
      '        try:',
      '            chunk = os.read(fd, 4096)',
      '        except OSError:',
      '            chunk = b""',
      '        if not chunk:',
      '            if fd in open_fds: open_fds.remove(fd)',
      '            if fd == master: master_open = False',
      '            continue',
      '        if fd == proc.stdout.fileno():',
      '            out_buf.extend(chunk)',
      '        elif fd == proc.stderr.fileno():',
      '            err_buf.extend(chunk)',
      '        elif fd == master:',
      '            pty_buf.extend(chunk)',
      '            count = pty_buf.count(b"[y/N]:")',
      '            while count > prompts_seen:',
      '                prompts_seen += 1',
      '                if close_on_prompt:',
      '                    os.write(master, b"\\x04")',
      '                    break',
      '                if sent < len(answers):',
      '                    os.write(master, (answers[sent] + "\\n").encode("utf-8"))',
      '                    sent += 1',
      '                else:',
      '                    os.write(master, b"\\n")',
      '    if proc.poll() is not None and not rlist:',
      '        break',
      'if master_open:',
      '    try: os.close(master)',
      '    except OSError: pass',
      'try: os.close(slave)',
      'except OSError: pass',
      'try:',
      '    rc = proc.wait(timeout=2)',
      'except subprocess.TimeoutExpired:',
      '    try: os.killpg(proc.pid, signal.SIGKILL)',
      '    except ProcessLookupError: pass',
      '    rc = proc.wait(timeout=2)',
      'payload = {',
      '    "status": rc,',
      '    "stdout": out_buf.decode("utf-8", "replace"),',
      '    "stderr": err_buf.decode("utf-8", "replace"),',
      '    "pty": pty_buf.decode("utf-8", "replace"),',
      '    "prompts": prompts_seen,',
      '}',
      'sys.stdout.write(json.dumps(payload))',
    ].join('\n');

    return new Promise((resolve, reject) => {
      const child = spawn(
        REAL_PYTHON,
        ['-c', driver, JSON.stringify(answers), cwd, String(timeoutMs / 1000), closeOnPrompt ? '1' : '0'],
        {
          env: { ...env, ...extraEnv },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      const outChunks = [];
      const errChunks = [];
      child.stdout.on('data', (c) => outChunks.push(c));
      child.stderr.on('data', (c) => errChunks.push(c));
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) {
          reject(new Error(`PTY driver failed (${code}): ${Buffer.concat(errChunks).toString('utf8')}`));
          return;
        }
        const parsed = JSON.parse(Buffer.concat(outChunks).toString('utf8'));
        resolve({ ...parsed, spy: readSpyRecords(spyLog) });
      });
      child.stdin.end(script);
    });
  }

  function runWithSigterm(sentinelPath, script = INSTALL_SOURCE, { extraEnv = {}, cwd = project, timeoutMs = 15000 } = {}) {
    const detached = process.platform !== 'win32';
    const killGroup = (proc, sig) => {
      if (!proc.pid) return;
      if (detached) {
        try {
          process.kill(-proc.pid, sig);
          return;
        } catch {
          // Fall through to direct child kill.
        }
      }
      try {
        proc.kill(sig);
      } catch {
        // Already exited.
      }
    };
    return new Promise((resolve, reject) => {
      const child = spawn(REAL_BASH, ['-s'], {
        env: { ...env, ...extraEnv },
        cwd,
        detached,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const outChunks = [];
      const errChunks = [];
      child.stdout.on('data', (c) => outChunks.push(c));
      child.stderr.on('data', (c) => errChunks.push(c));
      let signaled = false;
      const timer = setInterval(() => {
        if (!signaled && existsSync(sentinelPath)) {
          signaled = true;
          clearInterval(timer);
          child.kill('SIGTERM');
        }
      }, 10);
      const killTimer = setTimeout(() => {
        clearInterval(timer);
        killGroup(child, 'SIGKILL');
      }, timeoutMs);
      child.on('error', (err) => {
        clearInterval(timer);
        clearTimeout(killTimer);
        killGroup(child, 'SIGKILL');
        reject(err);
      });
      child.on('close', (code, signal) => {
        clearInterval(timer);
        clearTimeout(killTimer);
        killGroup(child, 'SIGKILL');
        resolve({
          status: code,
          signal,
          signaled,
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: Buffer.concat(errChunks).toString('utf8'),
          spy: readSpyRecords(spyLog),
        });
      });
      child.stdin.end(script);
    });
  }

  function clearSpy() {
    rmSync(spyLog, { force: true });
  }

  function cleanup() {
    restoreWritableRecursive(root);
    rmSync(root, { recursive: true, force: true });
  }

  return {
    root,
    home,
    tmp,
    fakeBin,
    posixBin,
    prefix,
    shadowBin,
    project,
    spyLog,
    env,
    updateConfig,
    runDetached,
    runWithPty,
    runWithSigterm,
    clearSpy,
    cleanup,
  };
}

function stripCommentsAndSingleQuotes(source) {
  // Tracks multiline single quotes, heredocs, and comments while preserving double-quoted expansions
  // so Bash 4+ constructs inside "$(...)" or "${var,,}" remain visible to static checks.
  const lines = source.split('\n');
  const codeLines = [];
  let inSingle = false;
  let heredocEnd = null;
  for (const line of lines) {
    if (heredocEnd !== null) {
      if (line.trim() === heredocEnd) heredocEnd = null;
      continue;
    }
    if (!inSingle && /^\s*#/.test(line)) continue;
    const hd = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line);
    let out = '';
    let inDouble = false;
    let escaped = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (escaped) {
        escaped = false;
        out += ch;
        continue;
      }
      if (!inSingle && ch === '\\') {
        escaped = true;
        out += ch;
        continue;
      }
      if (!inDouble && ch === "'") {
        inSingle = !inSingle;
        continue;
      }
      if (!inSingle && ch === '"') {
        inDouble = !inDouble;
        out += ch;
        continue;
      }
      if (!inSingle && !inDouble && ch === '#') {
        break;
      }
      if (!inSingle) out += ch;
    }
    codeLines.push(out);
    if (hd && !inSingle) heredocEnd = hd[2];
  }
  return codeLines.join('\n');
}

// 1. Static syntax, encoding, Bash 3.2 lint, and wrapper structure
test('install.sh static hygiene, mode 0644, Bash 3.2 compatibility, and single wrapper', () => {
  const st = lstatSync(INSTALL_SH);
  assert.equal(st.isFile(), true, 'install.sh must be a regular non-symlink file');
  if (process.platform !== 'win32') {
    const mode = st.mode & 0o777;
    assert.equal(mode & 0o111, 0, `install.sh must not be executable, got 0${mode.toString(8)}`);
    assert.equal(mode & 0o444, 0o444, `install.sh must be world-readable, got 0${mode.toString(8)}`);
    assert.equal(mode & 0o002, 0, `install.sh must not be world-writable, got 0${mode.toString(8)}`);
  }
  if (existsSync(path.join(REPO_ROOT, '.git'))) {
    const gitMode = spawnSync('git', ['ls-files', '-s', '--', 'public-docs/marketing/static/install.sh'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.equal(gitMode.error, undefined);
    assert.equal(gitMode.status, 0, gitMode.stderr);
    assert.match(gitMode.stdout, /^100644\s+[0-9a-f]{40,64}\s+0\tpublic-docs\/marketing\/static\/install\.sh$/m);
  }
  assert.equal(INSTALL_BYTES.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, 'no UTF-8 BOM allowed');
  assert.equal(INSTALL_SOURCE.includes('\r'), false, 'must use LF-only line endings');
  assert.match(INSTALL_SOURCE, /Business Source License 1\.1 \(BSL 1\.1\)/);

  execFileSync(REAL_BASH, ['-n', INSTALL_SH], { stdio: 'pipe' });

  const lines = INSTALL_SOURCE.split('\n');
  const nonEmptyCode = lines
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  assert.equal(nonEmptyCode[0], '{', 'first non-comment line must open wrapper {');
  assert.equal(nonEmptyCode[1], 'main() {', 'second non-comment line must declare main() {');
  assert.equal(nonEmptyCode.at(-2), 'main "$@"', 'penultimate non-comment line must invoke main "$@"');
  assert.equal(nonEmptyCode.at(-1), '}', 'last non-comment line must close wrapper }');

  const codeOnly = stripCommentsAndSingleQuotes(INSTALL_SOURCE);
  for (const [label, pattern] of [
    ['declare/local/typeset -A/-g/-n', /\b(?:declare|local|typeset)\s+-[A-Za-z]*[Agn]/],
    ['mapfile', /\bmapfile\b/],
    ['readarray', /\breadarray\b/],
    ['|& pipe operator', /\|&/],
    ['&>> redirect', /&>>/],
    ['${var,,} lowercase expansion', /\$\{[^}]*,,/],
    ['${var^^} uppercase expansion', /\$\{[^}]*\^\^/],
    ['${var@Q} transform expansion', /\$\{[^}]*@[QqEePpAaKk]/],
    [';;& case fallthrough', /;;&/],
    [';& case fallthrough', /;&/],
    ['read -i', /\bread\s+(?:-[A-Za-z]+\s+)*-i\b/],
    ['exec {fd}<>', /\bexec\s+\{[A-Za-z_]/],
    ['wait -n', /\bwait\s+-n\b/],
    ['COPROC', /\bcoproc\b/i],
    ['sed -r', /\bsed\s+(?:-[A-Za-z]+\s+)*-r\b/],
    ['grep -P', /\bgrep\s+(?:-[A-Za-z]+\s+)*-P\b/],
    ['readlink -f', /\breadlink\s+-f\b/],
    ['realpath', /\brealpath\b/],
    ['stat -c', /\bstat\s+-c\b/],
    ['absolute-path forbidden tool', /(?:^|[\s;|&(])\/(?:usr\/)?(?:local\/)?s?bin\/(?:sudo|su|doas|apt|apt-get|brew|dnf|yum|pacman|apk|zypper)\b/],
  ]) {
    assert.equal(pattern.test(codeOnly), false, `disallowed Bash 4+/non-portable construct found: ${label}`);
  }
});

// 2. Truncation slices
test('install.sh executes nothing when truncated and succeeds without trailing newline', async () => {
  const mainCallIdx = INSTALL_SOURCE.lastIndexOf('main "$@"');
  const slices = [
    ['10%', INSTALL_SOURCE.slice(0, Math.floor(INSTALL_SOURCE.length * 0.1))],
    ['50%', INSTALL_SOURCE.slice(0, Math.floor(INSTALL_SOURCE.length * 0.5))],
    ['90%', INSTALL_SOURCE.slice(0, Math.floor(INSTALL_SOURCE.length * 0.9))],
    ['before main "$@"', INSTALL_SOURCE.slice(0, mainCallIdx)],
    ['mid-token in main "$@"', INSTALL_SOURCE.slice(0, mainCallIdx + 6)],
    ['missing closing }', INSTALL_SOURCE.slice(0, INSTALL_SOURCE.lastIndexOf('}'))],
  ];
  await runPool(
    [
      ...slices.map(([label, slice]) => ({ kind: 'slice', label, slice })),
      { kind: 'full' },
    ],
    4,
    async (task) => {
      const sb = createSandbox();
      try {
        if (task.kind === 'slice') {
          const res = await sb.runDetached(task.slice);
          assert.notEqual(res.status, 0, `truncated slice (${task.label}) must exit non-zero`);
          assert.deepEqual(res.spy, [], `truncated slice (${task.label}) must execute zero commands`);
          assert.deepEqual(readdirSync(path.join(sb.prefix, 'bin')), [], `truncated slice (${task.label}) must not write prefix/bin`);
          assert.deepEqual(readdirSync(sb.home), [], `truncated slice (${task.label}) must not write HOME`);
        } else {
          const noTrailingNl = INSTALL_SOURCE.replace(/\n+$/, '');
          const full = await sb.runDetached(noTrailingNl);
          assert.equal(full.status, 0, `complete script without trailing newline failed:\n${full.stderr}`);
          assertGlobalSafetyInvariants(full.spy);
        }
      } finally {
        sb.cleanup();
      }
    },
  );
});

// 3. Happy path (floor + current pairs)
test('install.sh happy path succeeds for floor (24.18.0/11.16.0) and current (26.15.1/12.2.3) pairs', async () => {
  await runPool(
    [
      { nodeVersion: 'v24.18.0', npmVersion: '11.16.0', headReturns405: false, gitMainOldBeforeMain: true },
      { nodeVersion: 'v26.15.1', npmVersion: '12.2.3', headReturns405: true },
      { nodeVersion: 'v24.18.0', npmVersion: '12.2.3', headReturns405: false },
    ],
    4,
    async (pair) => {
      const sb = createSandbox(pair);
      try {
        const res = await sb.runDetached();
        assert.equal(res.status, 0, `${pair.nodeVersion}/${pair.npmVersion} failed:\n${res.stderr}`);
        assertGlobalSafetyInvariants(res.spy);

        const lsRemoteCalls = res.spy.filter(
          (r) => r.tool === 'git' && r.argv[0] === 'ls-remote' && r.argv[2] === 'refs/heads/main',
        );
        assert.equal(lsRemoteCalls.length, 1, 'must resolve refs/heads/main exactly once');

        if (pair.headReturns405) {
          const rangeProbes = res.spy.filter((r) => r.tool === 'curl' && r.argv.includes('-r') && r.argv.includes('0-0'));
          assert.ok(rangeProbes.length >= 2, 'must fall back to curl -r 0-0 GET probe when HEAD returns exit 22');
        }

        const installCalls = res.spy.filter((r) => r.tool === 'npm' && r.argv[0] === 'install');
        assert.equal(installCalls.length, 1);
        assert.deepEqual(installCalls[0].argv, ['install', '-g', '--allow-git=root', `github:PressWOW/gutendocs#${SHA_A}`]);
        assert.ok(installCalls[0].cwd.startsWith(sb.tmp + path.sep), `npm install must run inside private temp dir, got ${installCalls[0].cwd}`);
        assert.notEqual(installCalls[0].cwd, sb.project);

        assert.match(res.stdout, /Installing Gutendocs:/);
        assert.match(res.stdout, new RegExp(`Source:\\s+github:PressWOW/gutendocs#${SHA_A}`));
        assert.match(res.stdout, new RegExp(`0\\.0\\.0 \\(github PressWOW/gutendocs#${SHA_A}\\)`));
        assert.match(res.stdout, /Next step:\s+gutendocs init my-docs/);
        assert.equal(existsSync(path.join(sb.home, '.npmrc')), false, 'must not touch ~/.npmrc on writable prefix');
        assert.equal(existsSync(path.join(sb.home, '.bashrc')), false, 'must not touch ~/.bashrc on writable prefix');
        assert.equal(existsSync(path.join(sb.prefix, '.gutendocs-install-state')), false, 'must clean up lock/state dir');
        assert.deepEqual(readdirSync(sb.tmp), [], 'must remove private temp work directory');
      } finally {
        sb.cleanup();
      }
    },
  );
});

// 4. Missing/old tools, Git HTTPS & url.*.insteadOf redaction, HTTPS probe failures
test('install.sh rejects missing/old/prerelease tools, redacts insteadOf credentials, and handles probe failures', async () => {
  const cases = [
    { name: 'missing node', opts: { omitNode: true }, match: /Node\.js is not installed/ },
    { name: 'old node', opts: { nodeVersion: 'v24.17.9' }, match: /Node\.js v24\.17\.9 is too old/ },
    { name: 'prerelease node', opts: { nodeVersion: 'v24.18.0-rc.1' }, match: /Unsupported or prerelease Node\.js/ },
    { name: 'node missing v', opts: { nodeVersion: '24.18.0' }, match: /Unsupported or prerelease Node\.js/ },
    { name: 'node empty', opts: { nodeVersion: '' }, match: /Unsupported or prerelease Node\.js/ },
    { name: 'node garbage', opts: { nodeVersion: 'garbage' }, match: /Unsupported or prerelease Node\.js/ },
    { name: 'node two segments', opts: { nodeVersion: 'v24.18' }, match: /Unsupported or prerelease Node\.js/ },
    { name: 'node four segments', opts: { nodeVersion: 'v24.18.0.0' }, match: /Unsupported or prerelease Node\.js/ },
    { name: 'node leading zero', opts: { nodeVersion: 'v24.018.0' }, match: /Unsupported or prerelease Node\.js/ },
    { name: 'missing npm', opts: { omitNpm: true }, match: /npm is not installed/ },
    { name: 'old npm', opts: { npmVersion: '11.15.9' }, match: /npm 11\.15\.9 is too old/ },
    { name: 'prerelease npm', opts: { npmVersion: '11.16.0-beta.1' }, match: /Unsupported or prerelease npm/ },
    { name: 'missing git', opts: { omitGit: true }, match: /Git is not installed/ },
    { name: 'missing git-remote-https', opts: { omitGitRemoteHttps: true }, match: /git-remote-https/ },
    { name: 'missing curl', opts: { omitCurl: true }, match: /curl is not installed/ },
    { name: 'multiple blockers', opts: { omitNode: true, omitGit: true, omitCurl: true }, match: /Node\.js is not installed[\s\S]*Git is not installed[\s\S]*curl is not installed/ },
  ];
  const rewrittenUrls = [
    'ssh://git@github.com/PressWOW/gutendocs.git',
    'https://alice:s3cr3t@corp.example/PressWOW/gutendocs.git?token=topsecret123&api_key=k999',
  ];
  const netFails = [
    { label: 'git ls-remote failure', opts: { gitLsRemoteFail: true }, match: /Could not resolve refs\/heads\/main/ },
    { label: 'codeload failure', opts: { archiveFail: true }, match: /codeload\.github\.com/ },
    { label: 'registry failure', opts: { registryFail: true }, match: /configured npm registry/ },
    {
      label: 'credentialed registry failure redacts secrets',
      opts: { registryFail: true, npmRegistry: 'https://bob:regsecret@npm.corp.example/?auth=authtok99' },
      match: /\[redacted\]/,
      noContain: ['regsecret', 'authtok99'],
    },
  ];

  await runPool(
    [
      ...cases.map((tc) => async () => {
        const sb = createSandbox(tc.opts);
        try {
          const res = await sb.runDetached();
          assert.notEqual(res.status, 0, `${tc.name} must fail`);
          assertGlobalSafetyInvariants(res.spy);
          assert.match(res.stderr, tc.match);
          assert.equal(res.spy.filter((r) => r.tool === 'npm' && r.argv[0] === 'install').length, 0);
          assert.equal(res.spy.filter((r) => r.tool === 'curl').length, 0, `${tc.name} must stop before network probes`);
          if (tc.opts.omitNode || tc.opts.nodeVersion) {
            assert.match(res.stderr, /nodejs\.org\/en\/download/);
            assert.match(res.stderr, /SHASUMS256\.txt/);
          }
          if (tc.opts.omitGit || tc.opts.omitGitRemoteHttps) {
            assert.match(res.stderr, /git-scm\.com\/downloads/);
          }
        } finally {
          sb.cleanup();
        }
      }),
      ...rewrittenUrls.map((rewritten) => async () => {
        const sb = createSandbox({ gitEffectiveUrl: rewritten });
        try {
          const res = await sb.runDetached();
          assert.notEqual(res.status, 0);
          assertGlobalSafetyInvariants(res.spy);
          assert.match(res.stderr, /git config --show-origin --get-regexp/);
          assert.equal(res.stderr.includes('s3cr3t'), false, 'password must be redacted');
          assert.equal(res.stderr.includes('topsecret123'), false, 'token must be redacted');
          assert.equal(res.stderr.includes('k999'), false, 'api_key must be redacted');
          if (rewritten.includes('s3cr3t')) assert.match(res.stderr, /\[redacted\]/);
          assert.equal(res.spy.filter((r) => r.tool === 'curl').length, 0, 'must abort before contacting GitHub/curl');
          assert.equal(
            res.spy.filter((r) => r.tool === 'git' && r.argv[2] === 'refs/heads/main').length,
            0,
            'must not invoke ls-remote refs/heads/main on rewritten URL',
          );
        } finally {
          sb.cleanup();
        }
      }),
      ...netFails.map((netFail) => async () => {
        const sb = createSandbox(netFail.opts);
        try {
          const extraEnv = netFail.opts.gitLsRemoteFail ? {} : { GUTENDOCS_COMMIT: SHA_A };
          const res = await sb.runDetached(INSTALL_SOURCE, { extraEnv });
          assert.notEqual(res.status, 0, `${netFail.label} must fail`);
          assertGlobalSafetyInvariants(res.spy);
          assert.match(res.stderr, netFail.match);
          for (const secret of netFail.noContain ?? []) {
            assert.equal(res.stderr.includes(secret), false, `secret ${secret} leaked in stderr`);
          }
          if (!netFail.opts.gitLsRemoteFail) {
            assert.match(res.stderr, new RegExp(`GUTENDOCS_COMMIT=${SHA_A} curl -fsSL https://gutendocs\\.com/install\\.sh \\| bash`));
          }
          assert.equal(res.spy.filter((r) => r.tool === 'npm' && r.argv[0] === 'install').length, 0);
        } finally {
          sb.cleanup();
        }
      }),
      // git-remote-https found via git --exec-path succeeds
      async () => {
        const sb = createSandbox({ omitGitRemoteHttps: true });
        try {
          const execDir = path.join(sb.root, 'git-core');
          writeExec(path.join(execDir, 'git-remote-https'), '#!/bin/sh\nexit 0\n');
          sb.updateConfig({ gitExecPath: execDir });
          const res = await sb.runDetached();
          assert.equal(res.status, 0, `git-remote-https via --exec-path should succeed:\n${res.stderr}`);
          assertGlobalSafetyInvariants(res.spy);
        } finally {
          sb.cleanup();
        }
      },
    ],
    4,
    (fn) => fn(),
  );
});

// 5. Incompatible Node/npm pair & fail-closed unknown npm
test('install.sh fails closed on Node 25 + npm 12.2.3, unknown npm versions, and unreviewed engines.node', async () => {
  const cases = [
    { label: 'Node 25 + npm 12.2.3', opts: { nodeVersion: 'v25.1.0', npmVersion: '12.2.3' }, match: /Node 25 is excluded/ },
    { label: 'unknown npm 11.22.0', opts: { nodeVersion: 'v26.15.1', npmVersion: '11.22.0' }, match: /outside the reviewed npm-to-Node compatibility table/ },
    { label: 'unknown npm 12.3.0', opts: { nodeVersion: 'v26.15.1', npmVersion: '12.3.0' }, match: /outside the reviewed npm-to-Node compatibility table/ },
    { label: 'unknown npm 13.0.0', opts: { nodeVersion: 'v26.15.1', npmVersion: '13.0.0' }, match: /outside the reviewed npm-to-Node compatibility table/ },
    {
      label: 'unreviewed sibling engines.node',
      opts: { nodeVersion: 'v26.15.1', npmVersion: '12.2.3', npmManifestEnginesNode: '^24.0.0' },
      match: /unreviewed engines\.node range/,
    },
    {
      label: 'missing or unparseable sibling engines.node fails closed',
      opts: { nodeVersion: 'v26.15.1', npmVersion: '12.2.3', npmManifestObj: { name: 'npm', version: '12.2.3', engines: {} } },
      match: /missing or unparseable engines\.node range/,
    },
  ];
  await runPool(cases, 4, async (tc) => {
    const sb = createSandbox(tc.opts);
    try {
      const res = await sb.runDetached();
      assert.notEqual(res.status, 0, `${tc.label} must fail closed`);
      assertGlobalSafetyInvariants(res.spy);
      assert.match(res.stderr, tc.match);
      assert.equal(res.spy.filter((r) => r.tool === 'curl').length, 0);
      assert.equal(res.spy.filter((r) => r.tool === 'npm' && r.argv[0] === 'install').length, 0);
    } finally {
      sb.cleanup();
    }
  });
});

// 6. Bun-only & Bun-shimmed node detection
test('install.sh rejects Bun-only and Bun-shimmed node while allowing Bun beside real Node', async () => {
  const rejectCases = [
    { label: 'bun only', opts: { omitNode: true, withBun: true }, match: /Bun was found on PATH/ },
    { label: 'bun + old node', opts: { nodeVersion: 'v22.0.0', withBun: true }, match: /Bun alone cannot run/ },
    { label: 'node symlink to bun', opts: { nodeMode: 'bun-symlink' }, match: /points to or shims Bun/ },
    { label: 'node -v reports bun', opts: { nodeMode: 'bun-v' }, match: /points to or shims Bun/ },
    { label: 'node -p reports bun', opts: { nodeMode: 'bun-p' }, match: /points to or shims Bun/ },
    { label: 'node #! wrapper execs bun', opts: { nodeMode: 'bun-shebang' }, match: /points to or shims Bun/ },
  ];
  await runPool(
    [
      ...rejectCases.map((tc) => async () => {
        const sb = createSandbox(tc.opts);
        try {
          const res = await sb.runDetached();
          assert.notEqual(res.status, 0, `${tc.label} must fail`);
          assertGlobalSafetyInvariants(res.spy);
          assert.match(res.stderr, tc.match);
          assert.match(res.stderr, /WordPress Playground and PHP-WASM/);
          assert.equal(res.spy.filter((r) => r.tool === 'npm' && r.argv[0] === 'install').length, 0);
        } finally {
          sb.cleanup();
        }
      }),
      async () => {
        const sb = createSandbox({ withBun: true, nodeVersion: 'v26.15.1', npmVersion: '12.2.3' });
        try {
          const res = await sb.runDetached();
          assert.equal(res.status, 0, `Bun alongside real Node should succeed:\n${res.stderr}`);
          assertGlobalSafetyInvariants(res.spy);
        } finally {
          sb.cleanup();
        }
      },
    ],
    4,
    (fn) => fn(),
  );
});

// 7. Root refusal, unwritable prefix, off-PATH prefix, and PTY /dev/tty consent (session-only vs persistent)
test('install.sh refuses root UID 0 before any tool call', async () => {
  const sb = createSandbox({ uid: 0 });
  try {
    const res = await sb.runDetached();
    assert.notEqual(res.status, 0);
    assertGlobalSafetyInvariants(res.spy);
    assert.match(res.stderr, /Do not run this installer as root/);
    assert.equal(res.spy.filter((r) => r.tool !== 'id').length, 0);
  } finally {
    sb.cleanup();
  }
});

test('install.sh handles unwritable prefix with PTY consent for declined, session-only, persisted fresh-shell, and symlink rc', async () => {
  await runPool(
    [
      // (a) Session-only declined ('n') and default empty Enter ('')
      ...['n', ''].map((ans) => async () => {
        const sb = createSandbox();
        try {
          chmodSync(path.join(sb.prefix, 'bin'), 0o555);
          chmodSync(sb.prefix, 0o555);
          const res = await sb.runWithPty([ans]);
          assert.notEqual(res.status, 0, `answer ${JSON.stringify(ans)} must cancel`);
          assertGlobalSafetyInvariants(res.spy);
          assert.equal(res.prompts, 1);
          assert.match(res.stderr, /Installation cancelled before making any changes/, `status=${res.status} prompts=${res.prompts} pty=${JSON.stringify(res.pty)} stdout=${JSON.stringify(res.stdout)}`);
          assert.equal(existsSync(path.join(sb.home, '.local')), false);
          assert.equal(existsSync(path.join(sb.home, '.npmrc')), false);
          assert.equal(existsSync(path.join(sb.home, '.bashrc')), false);
        } finally {
          sb.cleanup();
        }
      }),
      // (b) Session-only accepted ('y'), persistence declined ('n') -> honest NOT verified message
      async () => {
        const sb = createSandbox();
        try {
          chmodSync(path.join(sb.prefix, 'bin'), 0o555);
          chmodSync(sb.prefix, 0o555);
          const res = await sb.runWithPty(['y', 'n']);
          assert.equal(res.status, 0, `session-only install failed:\n${res.stderr}`);
          assertGlobalSafetyInvariants(res.spy);
          assert.equal(res.prompts, 2);
          assert.match(res.stdout, /Status: NOT verified for fresh terminals \(user npmrc \/ .*\.bashrc not verified\)\./);
          assert.ok(res.stdout.includes(`user npmrc: ${path.join(sb.home, '.npmrc')}`), 'session-only receipt must show resolved user npmrc path');
          assert.match(res.stdout, /npm config set prefix .* --location=user/);
          assert.match(res.stdout, /export PATH=".*\.local\/bin:\$PATH"/);
          assert.match(res.stdout, /gutendocs --version/);
          assert.match(res.stdout, /gutendocs init my-docs/);
          assert.equal(res.stdout.includes('Fresh-terminal verification passed'), false);
          assert.equal(existsSync(path.join(sb.home, '.npmrc')), false);
          assert.equal(existsSync(path.join(sb.home, '.bashrc')), false);
        } finally {
          sb.cleanup();
        }
      },
      // (c) Session-only accepted ('y'), persistence accepted ('y') -> preserves bytes, verifies fresh bash -ic, idempotent rerun
      async () => {
        const sb = createSandbox();
        try {
          const npmrcPath = path.join(sb.home, '.npmrc');
          const bashrcPath = path.join(sb.home, '.bashrc');
          writeFileSync(npmrcPath, 'registry=https://registry.npmjs.org/\n');
          writeFileSync(bashrcPath, '# existing config without trailing newline');
          chmodSync(path.join(sb.prefix, 'bin'), 0o555);
          chmodSync(sb.prefix, 0o555);

          const res = await sb.runWithPty(['y', 'y']);
          assert.equal(res.status, 0, `persisted prefix install failed:\n${res.stderr}`);
          assertGlobalSafetyInvariants(res.spy);
          assert.equal(res.prompts, 2);
          assert.match(res.stdout, /Fresh-terminal verification passed \(.*\.bashrc\):/);
          assert.ok(res.stdout.includes(npmrcPath), 'persistence offer must show resolved user npmrc path');
          assert.match(res.stdout, /Next step:\s+gutendocs init my-docs/);

          const expectedPrefix = path.join(sb.home, '.local');
          const expectedExport = `export PATH="${expectedPrefix}/bin:$PATH"`;
          const npmrcText = readFileSync(npmrcPath, 'utf8');
          assert.match(npmrcText, /^registry=https:\/\/registry\.npmjs\.org\/\n/);
          assert.ok(npmrcText.includes(`prefix=${expectedPrefix}\n`));
          const bashrcText = readFileSync(bashrcPath, 'utf8');
          assert.equal(bashrcText, `# existing config without trailing newline\n${expectedExport}\n`);

          // Fresh interactive bash -ic rerun (sourcing ~/.bashrc with original PATH, no session override) skips reinstall.
          const freshPath = `${path.join(sb.prefix, 'bin')}:${sb.fakeBin}:${sb.posixBin}`;
          const freshRerun = await new Promise((resolve, reject) => {
            const child = spawn(REAL_BASH, ['-ic', `${JSON.stringify(REAL_BASH)} -s`], {
              env: { ...sb.env, PATH: freshPath },
              cwd: sb.project,
              stdio: ['pipe', 'pipe', 'pipe'],
            });
            const out = [];
            const err = [];
            child.stdout.on('data', (c) => out.push(c));
            child.stderr.on('data', (c) => err.push(c));
            child.on('error', reject);
            child.on('close', (code) => {
              resolve({ status: code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), spy: readSpyRecords(sb.spyLog) });
            });
            child.stdin.end(INSTALL_SOURCE);
          });
          assert.equal(freshRerun.status, 0, `fresh bash -ic rerun failed:\n${freshRerun.stderr}`);
          assert.match(freshRerun.stdout, /already installed and verified/);
          assert.equal(freshRerun.spy.filter((r) => r.tool === 'npm' && r.argv[0] === 'install').length, 1, 'fresh rerun must not reinstall');
        } finally {
          sb.cleanup();
        }
      },
      // Re-running persistence offer itself (via PTY ['y','y'] with session prefix) must not duplicate export PATH.
      async () => {
        const persistSb = createSandbox();
        try {
          const pPrefix = path.join(persistSb.home, '.local');
          const pExport = `export PATH="${pPrefix}/bin:$PATH"`;
          const pBashrc = path.join(persistSb.home, '.bashrc');
          writeFileSync(pBashrc, `# existing\n${pExport}\n`);
          chmodSync(path.join(persistSb.prefix, 'bin'), 0o555);
          chmodSync(persistSb.prefix, 0o555);
          const dupCheck = await persistSb.runWithPty(['y', 'y']);
          assert.equal(dupCheck.status, 0, dupCheck.stderr);
          assert.equal(dupCheck.prompts, 2);
          const count = readFileSync(pBashrc, 'utf8').split('\n').filter((line) => line === pExport).length;
          assert.equal(count, 1, 'offer_and_verify_persistent_prefix must not duplicate export PATH line');
        } finally {
          persistSb.cleanup();
        }
      },
      // (c2) npm config set failure falls back truthfully to NOT verified
      async () => {
        const sb = createSandbox({ npmConfigSetFail: true });
        try {
          chmodSync(path.join(sb.prefix, 'bin'), 0o555);
          chmodSync(sb.prefix, 0o555);
          const res = await sb.runWithPty(['y', 'y']);
          assert.equal(res.status, 0, res.stderr);
          assert.match(res.stderr, /Failed to save user npm prefix/);
          assert.match(res.stdout, /Status: NOT verified for fresh terminals/);
        } finally {
          sb.cleanup();
        }
      },
      // (d) Symlinked ~/.bashrc refused cleanly -> falls back truthfully to NOT verified
      async () => {
        const sb = createSandbox();
        try {
          const target = path.join(sb.root, 'real-bashrc');
          writeFileSync(target, '# untouchable\n');
          symlinkSync(target, path.join(sb.home, '.bashrc'));
          chmodSync(path.join(sb.prefix, 'bin'), 0o555);
          chmodSync(sb.prefix, 0o555);

          const res = await sb.runWithPty(['y', 'y']);
          assert.equal(res.status, 0, `symlink rc fallback should still finish session-only:\n${res.stderr}`);
          assertGlobalSafetyInvariants(res.spy);
          assert.match(res.stderr, /Refusing to edit symlinked shell startup file/);
          assert.match(res.stdout, /Status: NOT verified for fresh terminals/);
          assert.equal(existsSync(path.join(sb.home, '.npmrc')), false, 'symlinked rc must abort before mutating ~/.npmrc');
          assert.equal(readFileSync(target, 'utf8'), '# untouchable\n');
        } finally {
          sb.cleanup();
        }
      },
      // (e) Writable prefix whose bin/ is NOT on PATH triggers session-only offer
      async () => {
        const sb = createSandbox({ omitPrefixFromPath: true });
        try {
          const res = await sb.runDetached();
          assert.notEqual(res.status, 0);
          assertGlobalSafetyInvariants(res.spy);
          assert.match(res.stderr, /is not on PATH/);
          assert.match(res.stderr, /Manual user-local npm prefix setup/);
          assert.equal(res.spy.filter((r) => r.tool === 'npm' && r.argv[0] === 'install').length, 0);
        } finally {
          sb.cleanup();
        }
      },
    ],
    4,
    (fn) => fn(),
  );
});

// 8. Detached non-TTY stdin, CI=1, and PTY EOF
test('install.sh exits cleanly with manual steps on detached non-TTY, CI=1, and PTY EOF', async () => {
  const cases = [
    { name: 'detached non-TTY', run: (sb) => sb.runDetached(INSTALL_SOURCE, { extraEnv: { GUTENDOCS_COMMIT: SHA_A } }) },
    { name: 'CI=1 with PTY', run: (sb) => sb.runWithPty(['y'], INSTALL_SOURCE, { extraEnv: { CI: '1', GUTENDOCS_COMMIT: SHA_A } }) },
    { name: 'PTY EOF', run: (sb) => sb.runWithPty([], INSTALL_SOURCE, { closeOnPrompt: true, extraEnv: { GUTENDOCS_COMMIT: SHA_A } }) },
  ];
  await runPool(cases, 4, async (tc) => {
    const sb = createSandbox();
    try {
      chmodSync(path.join(sb.prefix, 'bin'), 0o555);
      chmodSync(sb.prefix, 0o555);
      const res = await tc.run(sb);
      assert.notEqual(res.status, 0, `${tc.name} must exit non-zero`);
      assert.equal(res.status, 1, `${tc.name} should return exit 1, got ${res.status} (${res.stderr})`);
      assertGlobalSafetyInvariants(res.spy);
      assert.match(res.stderr, /Manual user-local npm prefix setup/);
      assert.match(res.stderr, new RegExp(`GUTENDOCS_COMMIT=${SHA_A}`));
      assert.equal(existsSync(path.join(sb.home, '.local')), false);
      assert.equal(existsSync(path.join(sb.home, '.npmrc')), false);
      assert.equal(res.spy.filter((r) => r.tool === 'npm' && r.argv[0] === 'install').length, 0);
    } finally {
      sb.cleanup();
    }
  });
});

// 9. Shadowed, linked, foreign, stale, and post-install-shadowed existing gutendocs
test('install.sh stops without executing unknown shadows or clobbering linked/foreign/stale installs', async () => {
  await runPool(
    [
      // Earlier PATH shadow binary must NOT be executed
      async () => {
        const sb = createSandbox({ includeShadowBinOnPath: true });
        try {
          const sentinel = path.join(sb.root, 'shadow-executed');
          writeExec(path.join(sb.shadowBin, 'gutendocs'), `#!/bin/sh\ntouch ${JSON.stringify(sentinel)}\nexit 0\n`);
          const res = await sb.runDetached();
          assert.notEqual(res.status, 0);
          assertGlobalSafetyInvariants(res.spy);
          assert.equal(existsSync(sentinel), false, 'installer must never execute an unknown shadow binary');
          assert.match(res.stderr, /existing or shadowing gutendocs command on PATH/);
        } finally {
          sb.cleanup();
        }
      },
      // Linked checkout via earlier PATH symlink into a git repo
      async () => {
        const sb = createSandbox({ includeShadowBinOnPath: true });
        try {
          const checkout = path.join(sb.root, 'checkout');
          mkdirSync(path.join(checkout, '.git'), { recursive: true });
          mkdirSync(path.join(checkout, 'src', 'cli'), { recursive: true });
          writeExec(path.join(checkout, 'src', 'cli', 'index.js'), '#!/bin/sh\nexit 99\n');
          symlinkSync(path.join(checkout, 'src', 'cli', 'index.js'), path.join(sb.shadowBin, 'gutendocs'));
          const res = await sb.runDetached();
          assert.notEqual(res.status, 0);
          assertGlobalSafetyInvariants(res.spy);
          assert.match(res.stderr, /linked or checkout gutendocs installation/);
          assert.match(res.stderr, /npm unlink -g @presswow\/gutendocs/);
        } finally {
          sb.cleanup();
        }
      },
      // Linked PKG_DIR (.git inside PKG_DIR)
      async () => {
        const sb = createSandbox();
        try {
          const { pkgDir } = writeVerifiedInstall(sb.prefix, SHA_A);
          mkdirSync(path.join(pkgDir, '.git'), { recursive: true });
          const res = await sb.runDetached();
          assert.notEqual(res.status, 0);
          assert.match(res.stderr, /linked contributor checkout/);
        } finally {
          sb.cleanup();
        }
      },
      // Foreign package at PKG_DIR
      async () => {
        const sb = createSandbox();
        try {
          writeVerifiedInstall(sb.prefix, SHA_A, { pkgName: 'other-pkg' });
          const res = await sb.runDetached();
          assert.notEqual(res.status, 0);
          assert.match(res.stderr, /foreign, stale, or not a verified/);
        } finally {
          sb.cleanup();
        }
      },
      // PKG_DIR as symlink
      async () => {
        const sb = createSandbox();
        try {
          const targetPkg = path.join(sb.root, 'real-pkg');
          mkdirSync(targetPkg, { recursive: true });
          const scopeDir = path.join(sb.prefix, 'lib', 'node_modules', '@presswow');
          mkdirSync(scopeDir, { recursive: true });
          symlinkSync(targetPkg, path.join(scopeDir, 'gutendocs'));
          const res = await sb.runDetached();
          assert.notEqual(res.status, 0);
          assert.match(res.stderr, /linked contributor checkout/);
        } finally {
          sb.cleanup();
        }
      },
      // PKG_DIR without launcher
      async () => {
        const sb = createSandbox();
        try {
          const { launcher } = writeVerifiedInstall(sb.prefix, SHA_A);
          rmSync(launcher, { force: true });
          const res = await sb.runDetached();
          assert.notEqual(res.status, 0);
          assert.match(res.stderr, /stale or incomplete installation/);
        } finally {
          sb.cleanup();
        }
      },
      // Conflicting binary BEHIND expected launcher on PATH still rejected
      async () => {
        const sb = createSandbox({ includeShadowBinOnPath: true });
        try {
          writeVerifiedInstall(sb.prefix, SHA_A);
          writeExec(path.join(sb.shadowBin, 'gutendocs'), '#!/bin/sh\nexit 99\n');
          const behindPath = `${path.join(sb.prefix, 'bin')}:${sb.shadowBin}:${sb.fakeBin}:${sb.posixBin}`;
          const res = await sb.runDetached(INSTALL_SOURCE, { extraEnv: { PATH: behindPath } });
          assert.notEqual(res.status, 0);
          assert.match(res.stderr, /existing or shadowing gutendocs command on PATH/);
        } finally {
          sb.cleanup();
        }
      },
      // Stale launcher without package
      async () => {
        const sb = createSandbox();
        try {
          const launcher = path.join(sb.prefix, 'bin', 'gutendocs');
          writeExec(launcher, '#!/bin/sh\nexit 0\n');
          const res = await sb.runDetached();
          assert.notEqual(res.status, 0);
          assert.match(res.stderr, /stale or incomplete installation/);
        } finally {
          sb.cleanup();
        }
      },
      // Missing GD-31 public revision marker
      async () => {
        const sb = createSandbox();
        try {
          writeVerifiedInstall(sb.prefix, SHA_A, { markerContent: null });
          const res = await sb.runDetached();
          assert.notEqual(res.status, 0);
          assert.match(res.stderr, /lacks a valid GD-31 public revision marker/);
        } finally {
          sb.cleanup();
        }
      },
      // Post-install PATH shadow
      async () => {
        const sb = createSandbox({ includeShadowBinOnPath: true, npmInstallMode: 'post-shadow' });
        try {
          const res = await sb.runDetached();
          assert.notEqual(res.status, 0);
          assertGlobalSafetyInvariants(res.spy);
          assert.match(res.stderr, /PATH resolves 'gutendocs' to/);
          assert.equal(res.stdout.includes('Installed Gutendocs:'), false);
          assert.equal(res.stdout.includes('gutendocs init my-docs'), false);
          assert.equal(existsSync(path.join(sb.prefix, '.gutendocs-install-state', 'lock')), false);
        } finally {
          sb.cleanup();
        }
      },
    ],
    4,
    (fn) => fn(),
  );
});

// 10. Explicit 40-hex GUTENDOCS_COMMIT pinning & invalid-ref rejection
test('install.sh normalizes valid 40-hex pins, reads top-level sha only, and rejects invalid pins before tool calls', async () => {
  const upperPin = SHA_B.toUpperCase();
  const invalidPins = ['', '   ', 'main', 'v1.0.0', 'abcdef1', '../', '$(id)', ` ${SHA_A}`, 'a'.repeat(39), 'a'.repeat(41), 'g'.repeat(40), 'a'.repeat(39) + '; rm -rf /'];
  await runPool(
    [
      async () => {
        const sb = createSandbox({ mainSha: SHA_A });
        try {
          const res = await sb.runDetached(INSTALL_SOURCE, { extraEnv: { GUTENDOCS_COMMIT: upperPin } });
          assert.equal(res.status, 0, `valid uppercase pin failed:\n${res.stderr}`);
          assertGlobalSafetyInvariants(res.spy);
          assert.equal(
            res.spy.filter((r) => r.tool === 'git' && r.argv[2] === 'refs/heads/main').length,
            0,
            'pinned install must not resolve refs/heads/main',
          );
          const apiCall = res.spy.find((r) => r.tool === 'curl' && r.argv.at(-1) === `${COMMIT_API_BASE}/${SHA_B}`);
          assert.ok(apiCall, 'must verify lowercase commit SHA via GitHub commit API');
          const installCall = res.spy.find((r) => r.tool === 'npm' && r.argv[0] === 'install');
          assert.deepEqual(installCall.argv, ['install', '-g', '--allow-git=root', `github:PressWOW/gutendocs#${SHA_B}`]);
          assert.equal(installCall.argv[3].includes(SHA_TREE), false);
          assert.equal(installCall.argv[3].includes(SHA_PARENT), false);
          assert.equal(installCall.argv[3].includes(SHA_DECOY), false);
        } finally {
          sb.cleanup();
        }
      },
      ...['404', 'mismatch', 'tls'].map((mode) => async () => {
        const sbFail = createSandbox({ commitApiMode: mode });
        try {
          const res = await sbFail.runDetached(INSTALL_SOURCE, { extraEnv: { GUTENDOCS_COMMIT: SHA_B } });
          assert.notEqual(res.status, 0);
          assert.match(res.stderr, /Could not verify commit/);
          assert.equal(res.spy.filter((r) => r.tool === 'npm' && r.argv[0] === 'install').length, 0);
        } finally {
          sbFail.cleanup();
        }
      }),
      ...invalidPins.map((bad) => async () => {
        const sbBad = createSandbox();
        try {
          const res = await sbBad.runDetached(INSTALL_SOURCE, { extraEnv: { GUTENDOCS_COMMIT: bad } });
          assert.notEqual(res.status, 0, `invalid pin ${JSON.stringify(bad)} must fail`);
          assert.match(res.stderr, /Invalid GUTENDOCS_COMMIT value/);
          assert.deepEqual(res.spy, [], `invalid pin ${JSON.stringify(bad)} must fail before any tool or network call`);
        } finally {
          sbBad.cleanup();
        }
      }),
    ],
    4,
    (fn) => fn(),
  );
});

// 11. Same-SHA rerun, upgrade consent, rollback, SIGTERM, recovery journal, and lock contention
test('install.sh handles same-SHA rerun, replacement consent, automatic rollback, SIGTERM, recovery journal, and lock', async () => {
  await runPool(
    [
      // Multi-run tasks scheduled first to avoid tail idle time.
      // Pending recovery journal: non-TTY refuses, ambiguous backup kept intact, PTY 'y' recovers and completes
      async () => {
        const sb = createSandbox({ mainSha: SHA_B });
        try {
          const recDir = path.join(sb.prefix, '.gutendocs-install-state', 'recovery');
          const bakPrefix = path.join(recDir, 'bak-prefix');
          mkdirSync(recDir, { recursive: true });
          const { pkgDir: bakPkg, launcher: bakLauncher } = writeVerifiedInstall(bakPrefix, SHA_A);
          const destPkg = path.join(sb.prefix, 'lib', 'node_modules', '@presswow', 'gutendocs');
          const destLauncher = path.join(sb.prefix, 'bin', 'gutendocs');
          const journalPath = path.join(recDir, 'journal');
          writeFileSync(
            journalPath,
            [
              `OLD_SHA=${SHA_A}`,
              `TARGET_SHA=${SHA_B}`,
              `PKG_DIR=${destPkg}`,
              `LAUNCHER_PATH=${destLauncher}`,
              `BACKUP_PKG=${bakPkg}`,
              `BACKUP_LAUNCHER=${bakLauncher}`,
              'STAGE=installing',
              '',
            ].join('\n'),
          );

          // Non-TTY refuses and keeps backup
          const nonTty = await sb.runDetached(INSTALL_SOURCE, { extraEnv: { GUTENDOCS_REPLACE_SHA: SHA_A } });
          assert.notEqual(nonTty.status, 0);
          assert.match(nonTty.stderr, /Recovery requires explicit interactive consent/);
          assert.equal(existsSync(journalPath), true);

          // Interactive PTY 'y' restores SHA_A, restarts preflight, then replaces with SHA_B
          const recovered = await sb.runWithPty(['y'], INSTALL_SOURCE, { extraEnv: { GUTENDOCS_REPLACE_SHA: SHA_A } });
          assert.equal(recovered.status, 0, `recovery + upgrade failed:\n${recovered.stderr}`);
          assert.match(recovered.stdout, new RegExp(`Restored and verified previous Gutendocs installation: 0\\.0\\.0 \\(github PressWOW/gutendocs#${SHA_A}\\)`));
          assert.equal(execFileSync(destLauncher, ['--version'], { encoding: 'utf8' }).trim(), `0.0.0 (github PressWOW/gutendocs#${SHA_B})`);
          assert.equal(existsSync(recDir), false);
        } finally {
          sb.cleanup();
        }
      },
      // Fresh-install failures (partial extract and bad --version) clean up proven new artifacts so retries succeed
      ...['fail-partial', 'bad-version'].map((mode) => async () => {
        const sb = createSandbox({ mainSha: SHA_A, npmInstallMode: mode });
        try {
          const res = await sb.runDetached();
          assert.notEqual(res.status, 0, `fresh ${mode} must exit non-zero`);
          assertGlobalSafetyInvariants(res.spy);
          assert.equal(res.stdout.includes('Installed Gutendocs:'), false);
          assert.equal(res.stdout.includes('gutendocs init my-docs'), false);
          assert.equal(existsSync(path.join(sb.prefix, 'lib', 'node_modules', '@presswow', 'gutendocs')), false, `fresh ${mode} must remove partial package`);
          assert.equal(existsSync(path.join(sb.prefix, 'bin', 'gutendocs')), false, `fresh ${mode} must remove broken launcher`);
          assert.equal(existsSync(path.join(sb.prefix, '.gutendocs-install-state', 'lock')), false);

          sb.updateConfig({ npmInstallMode: 'ok' });
          const retry = await sb.runDetached();
          assert.equal(retry.status, 0, `retry after fresh ${mode} failed:\n${retry.stderr}`);
          assert.match(retry.stdout, new RegExp(`0\\.0\\.0 \\(github PressWOW/gutendocs#${SHA_A}\\)`));
        } finally {
          sb.cleanup();
        }
      }),
      // Same-SHA rerun skips npm install
      async () => {
        const sb = createSandbox({ mainSha: SHA_A });
        try {
          writeVerifiedInstall(sb.prefix, SHA_A);
          const res = await sb.runDetached();
          assert.equal(res.status, 0, `same-SHA rerun failed:\n${res.stderr}`);
          assertGlobalSafetyInvariants(res.spy);
          assert.match(res.stdout, /already installed and verified/);
          assert.equal(res.spy.filter((r) => r.tool === 'npm' && r.argv[0] === 'install').length, 0);
        } finally {
          sb.cleanup();
        }
      },
      // Different-SHA upgrade refused on non-TTY, PTY 'n', and mismatched GUTENDOCS_REPLACE_SHA
      ...[
        { name: 'non-TTY', run: (sb) => sb.runDetached() },
        { name: 'PTY declined', run: (sb) => sb.runWithPty(['n']) },
        { name: 'mismatched replace SHA', run: (sb) => sb.runDetached(INSTALL_SOURCE, { extraEnv: { GUTENDOCS_REPLACE_SHA: SHA_B } }) },
      ].map((tc) => async () => {
        const sb = createSandbox({ mainSha: SHA_B });
        try {
          const { launcher } = writeVerifiedInstall(sb.prefix, SHA_A);
          const res = await tc.run(sb);
          assert.notEqual(res.status, 0, `${tc.name} must refuse replacement`);
          assert.match(res.stderr, new RegExp(`GUTENDOCS_REPLACE_SHA=${SHA_A}`), `case=${tc.name} status=${res.status} prompts=${res.prompts ?? 'n/a'} pty=${JSON.stringify(res.pty ?? '')} stdout=${JSON.stringify(res.stdout)}`);
          assert.equal(execFileSync(launcher, ['--version'], { encoding: 'utf8' }).trim(), `0.0.0 (github PressWOW/gutendocs#${SHA_A})`);
        } finally {
          sb.cleanup();
        }
      }),
      // Failed npm install (plain fail, partial extract) and bad --version all roll back to SHA_A
      ...['fail', 'fail-partial', 'bad-version'].map((mode) => async () => {
        const sb = createSandbox({ mainSha: SHA_B, npmInstallMode: mode });
        try {
          const { launcher } = writeVerifiedInstall(sb.prefix, SHA_A);
          const res = await sb.runDetached(INSTALL_SOURCE, { extraEnv: { GUTENDOCS_REPLACE_SHA: SHA_A } });
          assert.notEqual(res.status, 0, `${mode} must exit non-zero`);
          assertGlobalSafetyInvariants(res.spy);
          assert.equal(res.stdout.includes('Installed Gutendocs:'), false);
          assert.equal(res.stdout.includes('gutendocs init my-docs'), false);
          assert.match(res.stdout, new RegExp(`Restored and verified previous Gutendocs installation: 0\\.0\\.0 \\(github PressWOW/gutendocs#${SHA_A}\\)`));
          assert.equal(execFileSync(launcher, ['--version'], { encoding: 'utf8' }).trim(), `0.0.0 (github PressWOW/gutendocs#${SHA_A})`);
          assert.equal(existsSync(path.join(sb.prefix, '.gutendocs-install-state', 'recovery')), false);
          assert.equal(existsSync(path.join(sb.prefix, '.gutendocs-install-state', 'lock')), false);
        } finally {
          sb.cleanup();
        }
      }),
      // SIGTERM mid-install restores SHA_A and exits 130
      async () => {
        const sb = createSandbox({ mainSha: SHA_B, npmInstallMode: 'sleep' });
        try {
          const sentinel = path.join(sb.root, 'npm-started');
          sb.updateConfig({ sleepSentinel: sentinel });
          const { launcher } = writeVerifiedInstall(sb.prefix, SHA_A);
          const res = await sb.runWithSigterm(sentinel, INSTALL_SOURCE, { extraEnv: { GUTENDOCS_REPLACE_SHA: SHA_A } });
          assert.equal(res.signaled, true, 'expected SIGTERM to be sent while npm install slept');
          assert.equal(res.status, 130, `expected exit 130 on SIGTERM, got ${res.status} (signal=${res.signal})\n${res.stderr}`);
          assert.equal(execFileSync(launcher, ['--version'], { encoding: 'utf8' }).trim(), `0.0.0 (github PressWOW/gutendocs#${SHA_A})`);
          assert.equal(existsSync(path.join(sb.prefix, '.gutendocs-install-state', 'lock')), false);
          assert.deepEqual(readdirSync(sb.tmp), []);
        } finally {
          sb.cleanup();
        }
      },
      // Ambiguous recovery journal (backup outside recovery dir, foreign launcher, foreign pkg, SHA mismatch, symlinked journal) keeps backup intact
      async () => {
        const sb = createSandbox({ mainSha: SHA_B });
        try {
          const recDir = path.join(sb.prefix, '.gutendocs-install-state', 'recovery');
          mkdirSync(recDir, { recursive: true });
          const outside = path.join(sb.root, 'outside-backup');
          mkdirSync(outside, { recursive: true });
          const journalPath = path.join(recDir, 'journal');
          writeFileSync(
            journalPath,
            [
              `OLD_SHA=${SHA_A}`,
              `TARGET_SHA=${SHA_B}`,
              `PKG_DIR=${path.join(sb.prefix, 'lib', 'node_modules', '@presswow', 'gutendocs')}`,
              `LAUNCHER_PATH=${path.join(sb.prefix, 'bin', 'gutendocs')}`,
              `BACKUP_PKG=${outside}`,
              `BACKUP_LAUNCHER=${path.join(recDir, 'launcher')}`,
              'STAGE=installing',
              '',
            ].join('\n'),
          );
          const res = await sb.runWithPty(['y']);
          assert.notEqual(res.status, 0);
          assert.match(res.stderr, /ownership is ambiguous/);
          assert.equal(existsSync(journalPath), true, 'must retain backup journal on ambiguity');
          assert.equal(existsSync(outside), true);
        } finally {
          sb.cleanup();
        }
      },
      // Foreign regular file at LAUNCHER_PATH during recovery is preserved intact
      async () => {
        const sb = createSandbox({ mainSha: SHA_B });
        try {
          const recDir = path.join(sb.prefix, '.gutendocs-install-state', 'recovery');
          const bakPrefix = path.join(recDir, 'bak-prefix');
          mkdirSync(recDir, { recursive: true });
          const { pkgDir: bakPkg, launcher: bakLauncher } = writeVerifiedInstall(bakPrefix, SHA_A);
          const destLauncher = path.join(sb.prefix, 'bin', 'gutendocs');
          writeExec(destLauncher, '#!/bin/sh\necho foreign\n');
          const journalPath = path.join(recDir, 'journal');
          writeFileSync(
            journalPath,
            [
              `OLD_SHA=${SHA_A}`,
              `TARGET_SHA=${SHA_B}`,
              `PKG_DIR=${path.join(sb.prefix, 'lib', 'node_modules', '@presswow', 'gutendocs')}`,
              `LAUNCHER_PATH=${destLauncher}`,
              `BACKUP_PKG=${bakPkg}`,
              `BACKUP_LAUNCHER=${bakLauncher}`,
              'STAGE=installing',
              '',
            ].join('\n'),
          );
          const res = await sb.runWithPty(['y']);
          assert.notEqual(res.status, 0);
          assert.equal(readFileSync(destLauncher, 'utf8'), '#!/bin/sh\necho foreign\n');
          assert.equal(existsSync(journalPath), true);
        } finally {
          sb.cleanup();
        }
      },
      // P1 regression: interrupted STAGE=moving (launcher moved, intact old PKG_DIR still in place, no BACKUP_PKG)
      // must restore launcher and preserve old verified PKG_DIR instead of deleting PKG_DIR.
      async () => {
        const sb = createSandbox({ mainSha: SHA_B });
        try {
          const { pkgDir: destPkg, launcher: destLauncher } = writeVerifiedInstall(sb.prefix, SHA_A);
          const recDir = path.join(sb.prefix, '.gutendocs-install-state', 'recovery');
          mkdirSync(recDir, { recursive: true });
          const bakLauncher = path.join(recDir, 'launcher');
          renameSync(destLauncher, bakLauncher);
          const journalPath = path.join(recDir, 'journal');
          writeFileSync(
            journalPath,
            [
              `OLD_SHA=${SHA_A}`,
              `TARGET_SHA=${SHA_B}`,
              `PKG_DIR=${destPkg}`,
              `LAUNCHER_PATH=${destLauncher}`,
              `BACKUP_PKG=${path.join(recDir, 'package')}`,
              `BACKUP_LAUNCHER=${bakLauncher}`,
              'STAGE=moving',
              '',
            ].join('\n'),
          );
          const res = await sb.runWithPty(['y'], INSTALL_SOURCE, { extraEnv: { GUTENDOCS_REPLACE_SHA: SHA_A } });
          assert.equal(existsSync(destPkg), true, 'STAGE=moving recovery must never delete intact old PKG_DIR');
          assert.equal(res.status, 0, `STAGE=moving recovery failed:\n${res.stderr}`);
          assert.equal(execFileSync(destLauncher, ['--version'], { encoding: 'utf8' }).trim(), `0.0.0 (github PressWOW/gutendocs#${SHA_B})`);
        } finally {
          sb.cleanup();
        }
      },
      // P1 regression: dangling foreign symlink at LAUNCHER_PATH during recovery must NOT be removed as "proven new".
      async () => {
        const sb = createSandbox({ mainSha: SHA_B });
        try {
          const recDir = path.join(sb.prefix, '.gutendocs-install-state', 'recovery');
          const bakPrefix = path.join(recDir, 'bak-prefix');
          mkdirSync(recDir, { recursive: true });
          const { pkgDir: bakPkg, launcher: bakLauncher } = writeVerifiedInstall(bakPrefix, SHA_A);
          const destLauncher = path.join(sb.prefix, 'bin', 'gutendocs');
          symlinkSync('/nonexistent/foreign-tool', destLauncher);
          const journalPath = path.join(recDir, 'journal');
          writeFileSync(
            journalPath,
            [
              `OLD_SHA=${SHA_A}`,
              `TARGET_SHA=${SHA_B}`,
              `PKG_DIR=${path.join(sb.prefix, 'lib', 'node_modules', '@presswow', 'gutendocs')}`,
              `LAUNCHER_PATH=${destLauncher}`,
              `BACKUP_PKG=${bakPkg}`,
              `BACKUP_LAUNCHER=${bakLauncher}`,
              'STAGE=installing',
              '',
            ].join('\n'),
          );
          const res = await sb.runWithPty(['y']);
          assert.notEqual(res.status, 0);
          assert.equal(lstatSync(destLauncher).isSymbolicLink(), true, 'dangling foreign symlink must remain untouched');
          assert.equal(existsSync(journalPath), true, 'backup journal must remain intact on dangling foreign symlink');
        } finally {
          sb.cleanup();
        }
      },
      // Foreign backup package inside recovery dir keeps backup and journal intact
      async () => {
        const sb = createSandbox({ mainSha: SHA_B });
        try {
          const recDir = path.join(sb.prefix, '.gutendocs-install-state', 'recovery');
          const bakPkg = path.join(recDir, 'package');
          mkdirSync(bakPkg, { recursive: true });
          writeFileSync(path.join(bakPkg, 'package.json'), JSON.stringify({ name: 'foreign-pkg', version: '1.0.0' }) + '\n');
          const journalPath = path.join(recDir, 'journal');
          writeFileSync(
            journalPath,
            [
              `OLD_SHA=${SHA_A}`,
              `TARGET_SHA=${SHA_B}`,
              `PKG_DIR=${path.join(sb.prefix, 'lib', 'node_modules', '@presswow', 'gutendocs')}`,
              `LAUNCHER_PATH=${path.join(sb.prefix, 'bin', 'gutendocs')}`,
              `BACKUP_PKG=${bakPkg}`,
              `BACKUP_LAUNCHER=${path.join(recDir, 'launcher')}`,
              'STAGE=installing',
              '',
            ].join('\n'),
          );
          const res = await sb.runWithPty(['y']);
          assert.notEqual(res.status, 0);
          assert.match(res.stderr, /Backup ownership is ambiguous/);
          assert.equal(existsSync(journalPath), true, 'must retain backup journal for foreign backup package');
          assert.equal(existsSync(bakPkg), true);
        } finally {
          sb.cleanup();
        }
      },
      // Backup revision SHA mismatch keeps backup and journal intact
      async () => {
        const sb = createSandbox({ mainSha: SHA_B });
        try {
          const recDir = path.join(sb.prefix, '.gutendocs-install-state', 'recovery');
          const bakPrefix = path.join(recDir, 'bak-prefix');
          mkdirSync(recDir, { recursive: true });
          const { pkgDir: bakPkg, launcher: bakLauncher } = writeVerifiedInstall(bakPrefix, SHA_DECOY);
          const journalPath = path.join(recDir, 'journal');
          writeFileSync(
            journalPath,
            [
              `OLD_SHA=${SHA_A}`,
              `TARGET_SHA=${SHA_B}`,
              `PKG_DIR=${path.join(sb.prefix, 'lib', 'node_modules', '@presswow', 'gutendocs')}`,
              `LAUNCHER_PATH=${path.join(sb.prefix, 'bin', 'gutendocs')}`,
              `BACKUP_PKG=${bakPkg}`,
              `BACKUP_LAUNCHER=${bakLauncher}`,
              'STAGE=installing',
              '',
            ].join('\n'),
          );
          const res = await sb.runWithPty(['y']);
          assert.notEqual(res.status, 0);
          assert.match(res.stderr, /Backup revision does not match journal/);
          assert.equal(existsSync(journalPath), true, 'must retain backup journal on SHA mismatch');
          assert.equal(existsSync(bakPkg), true);
        } finally {
          sb.cleanup();
        }
      },
      // Symlinked journal refused without touching backup
      async () => {
        const sb = createSandbox({ mainSha: SHA_B });
        try {
          const recDir = path.join(sb.prefix, '.gutendocs-install-state', 'recovery');
          mkdirSync(recDir, { recursive: true });
          const realJournal = path.join(sb.root, 'real-journal');
          writeFileSync(realJournal, `OLD_SHA=${SHA_A}\n`);
          symlinkSync(realJournal, path.join(recDir, 'journal'));
          const res = await sb.runWithPty(['y']);
          assert.notEqual(res.status, 0);
          assert.match(res.stderr, /Unsafe or unreadable recovery journal/);
        } finally {
          sb.cleanup();
        }
      },
      // Single-writer lock contention preserves existing lock
      async () => {
        const sb = createSandbox({ mainSha: SHA_A });
        try {
          const lockDir = path.join(sb.prefix, '.gutendocs-install-state', 'lock');
          mkdirSync(lockDir, { recursive: true });
          writeFileSync(path.join(lockDir, 'pid'), '99999\n');
          const res = await sb.runDetached();
          assert.notEqual(res.status, 0);
          assert.match(res.stderr, /Another Gutendocs installation appears to be running/);
          assert.equal(readFileSync(path.join(lockDir, 'pid'), 'utf8'), '99999\n');
        } finally {
          sb.cleanup();
        }
      },
    ],
    4,
    (fn) => fn(),
  );
});

// 12. Byte-for-byte project and customized skill preservation across lifecycle
test('install.sh preserves user project, customized SKILL.md, and unrelated dotfiles byte-for-byte across lifecycle', async () => {
  const sb = createSandbox({ mainSha: SHA_A });
  try {
    // Seed unrelated global package alongside user project files
    const unrelatedPkg = path.join(sb.prefix, 'lib', 'node_modules', 'other-tool', 'index.js');
    mkdirSync(path.dirname(unrelatedPkg), { recursive: true });
    writeFileSync(unrelatedPkg, 'module.exports = "keep";\n', 'utf8');
    const trackedFiles = {
      [unrelatedPkg]: null,
      [path.join(sb.project, 'gutendocs.json')]: '{\n  "version": 1,\n  "title": "Team Docs"\n}\n',
      [path.join(sb.project, 'docs', 'pages', 'index.md')]: '---\ntitle: Home\n---\n\nCustom user note.\n',
      [path.join(sb.project, '.agents', 'skills', 'gutendocs', 'SKILL.md')]: '---\nname: gutendocs\n---\n\nCustomized team guidance - do not overwrite.\n',
      [path.join(sb.project, '.gitignore')]: 'dist/\n.gutendocs/\n',
      [path.join(sb.project, 'notes.txt')]: 'unrelated bytes\r\nwith CRLF\n',
      [path.join(sb.home, '.npmrc')]: 'registry=https://registry.npmjs.org/\n# keep me\n',
      [path.join(sb.home, '.bashrc')]: '# keep shell profile\n',
    };
    const digests = new Map();
    for (const [file, content] of Object.entries(trackedFiles)) {
      if (content !== null) {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, content, 'utf8');
      }
      digests.set(file, sha256File(file));
    }

    const assertUntouched = (stage) => {
      for (const [file, expected] of digests.entries()) {
        assert.equal(sha256File(file), expected, `file mutated during ${stage}: ${file}`);
      }
    };

    // Fresh install SHA_A
    let res = await sb.runDetached();
    assert.equal(res.status, 0, res.stderr);
    assertGlobalSafetyInvariants(res.spy);
    assertUntouched('fresh install');

    // Same-SHA rerun SHA_A
    res = await sb.runDetached();
    assert.equal(res.status, 0, res.stderr);
    assertUntouched('same-SHA rerun');

    // Upgrade SHA_A -> SHA_B
    sb.updateConfig({ mainSha: SHA_B });
    res = await sb.runDetached(INSTALL_SOURCE, { extraEnv: { GUTENDOCS_REPLACE_SHA: SHA_A } });
    assert.equal(res.status, 0, res.stderr);
    assertUntouched('upgrade');

    // Rollback SHA_B -> SHA_A via GUTENDOCS_COMMIT
    res = await sb.runDetached(INSTALL_SOURCE, {
      extraEnv: { GUTENDOCS_COMMIT: SHA_A, GUTENDOCS_REPLACE_SHA: SHA_B },
    });
    assert.equal(res.status, 0, res.stderr);
    assertUntouched('rollback');

    // Uninstall via npm uninstall -g @presswow/gutendocs removes launcher & package and preserves unrelated files
    execFileSync(path.join(sb.fakeBin, 'npm'), ['uninstall', '-g', '@presswow/gutendocs'], { env: sb.env });
    assert.equal(existsSync(path.join(sb.prefix, 'bin', 'gutendocs')), false, 'launcher must be removed by uninstall');
    assert.equal(existsSync(path.join(sb.prefix, 'lib', 'node_modules', '@presswow', 'gutendocs')), false, 'package must be removed by uninstall');
    assertUntouched('uninstall');

    // Clean reinstall SHA_A
    sb.updateConfig({ mainSha: SHA_A });
    res = await sb.runDetached();
    assert.equal(res.status, 0, res.stderr);
    assertUntouched('reinstall');
  } finally {
    sb.cleanup();
  }
});

// 13. Non-piped execution, Darwin/zsh persistence, PTY upgrade without env var, inherited session prefix, and valid sibling engines.node
test('install.sh succeeds when run directly via bash file path (non-piped)', async () => {
  const sb = createSandbox({ mainSha: SHA_A });
  try {
    const res = await new Promise((resolve, reject) => {
      const child = spawn(REAL_BASH, [INSTALL_SH], {
        env: sb.env,
        cwd: sb.project,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const out = [];
      const err = [];
      child.stdout.on('data', (c) => out.push(c));
      child.stderr.on('data', (c) => err.push(c));
      child.on('error', reject);
      child.on('close', (code) => {
        resolve({
          status: code,
          stdout: Buffer.concat(out).toString('utf8'),
          stderr: Buffer.concat(err).toString('utf8'),
          spy: readSpyRecords(sb.spyLog),
        });
      });
    });
    assert.equal(res.status, 0, `non-piped execution failed:\n${res.stderr}`);
    assertGlobalSafetyInvariants(res.spy);
    assert.match(res.stdout, new RegExp(`Installed Gutendocs:\\s+0\\.0\\.0 \\(github PressWOW/gutendocs#${SHA_A}\\)`));
    assert.match(res.stdout, /Next step:\s+gutendocs init my-docs/);
  } finally {
    sb.cleanup();
  }
});

test('install.sh persists ~/.zshrc and verifies fresh zsh on Darwin when SHELL is zsh', async () => {
  const sb = createSandbox({ uname: 'Darwin', withZshStub: true });
  try {
    chmodSync(path.join(sb.prefix, 'bin'), 0o555);
    chmodSync(sb.prefix, 0o555);
    const expectedPrefix = path.join(sb.home, '.local');
    const zshPath = path.join(sb.fakeBin, 'zsh');
    const res = await sb.runWithPty(['y', 'y'], INSTALL_SOURCE, {
      extraEnv: { SHELL: zshPath },
    });
    assert.equal(res.status, 0, `Darwin/zsh persistent install failed:\n${res.stderr}`);
    assertGlobalSafetyInvariants(res.spy);
    assert.equal(res.prompts, 2);
    assert.match(res.stdout, /Fresh-terminal verification passed \(.*\.zshrc\):/);
    const zshrcPath = path.join(sb.home, '.zshrc');
    assert.ok(readFileSync(zshrcPath, 'utf8').includes(`export PATH="${expectedPrefix}/bin:$PATH"`));
    assert.ok(readFileSync(path.join(sb.home, '.npmrc'), 'utf8').includes(`prefix=${expectedPrefix}\n`));
    assert.equal(existsSync(path.join(sb.home, '.bashrc')), false);
  } finally {
    sb.cleanup();
  }
});

test('install.sh upgrades via interactive PTY consent without GUTENDOCS_REPLACE_SHA', async () => {
  const sb = createSandbox({ mainSha: SHA_B });
  try {
    const { launcher } = writeVerifiedInstall(sb.prefix, SHA_A);
    const res = await sb.runWithPty(['y']);
    assert.equal(res.status, 0, `PTY upgrade failed:\n${res.stderr}`);
    assertGlobalSafetyInvariants(res.spy);
    assert.equal(res.prompts, 1);
    assert.equal(
      execFileSync(launcher, ['--version'], { encoding: 'utf8' }).trim(),
      `0.0.0 (github PressWOW/gutendocs#${SHA_B})`,
    );
  } finally {
    sb.cleanup();
  }
});

test('install.sh reports unverified fresh-terminal status for inherited unpersisted npm_config_prefix', async () => {
  const sb = createSandbox({ mainSha: SHA_A });
  try {
    const inheritedPrefix = path.join(sb.root, 'inherited-prefix');
    mkdirSync(path.join(inheritedPrefix, 'bin'), { recursive: true });
    const res = await sb.runDetached(INSTALL_SOURCE, {
      extraEnv: {
        npm_config_prefix: inheritedPrefix,
        PATH: `${path.join(inheritedPrefix, 'bin')}:${sb.env.PATH}`,
      },
    });
    assert.equal(res.status, 0, `inherited session prefix install failed:\n${res.stderr}`);
    assertGlobalSafetyInvariants(res.spy);
    assert.match(res.stdout, /Status: NOT verified for fresh terminals/);
    assert.match(res.stdout, /Verification scope: current shell PATH only/);
    assert.equal(res.stdout.includes('Fresh-terminal verification passed'), false);
    assert.equal(res.stdout.includes('Installed Gutendocs:'), false);
    assert.equal(existsSync(path.join(sb.home, '.npmrc')), false);
  } finally {
    sb.cleanup();
  }
});

test('install.sh accepts passing sibling npm/package.json engines.node manifest', async () => {
  const sb = createSandbox({
    nodeVersion: 'v26.15.1',
    npmVersion: '12.2.3',
    npmManifestEnginesNode: '^22.22.2 || ^24.15.0 || >=26.0.0',
  });
  try {
    const res = await sb.runDetached();
    assert.equal(res.status, 0, `valid sibling engines.node failed:\n${res.stderr}`);
    assertGlobalSafetyInvariants(res.spy);
    assert.match(res.stdout, new RegExp(`Installed Gutendocs:\\s+0\\.0\\.0 \\(github PressWOW/gutendocs#${SHA_A}\\)`));
  } finally {
    sb.cleanup();
  }
});

// 14. macOS Lane C regressions: Mach-O LC_ALL=C tr, quoted Bun wrappers, and inherited session-prefix same-SHA rerun
test('install.sh probes Mach-O non-UTF-8 bytes and shell RC trailing bytes under LC_ALL=C tr without stderr errors', () => {
  assert.match(
    INSTALL_SOURCE,
    /LC_ALL=C dd if="\$_resolved" bs=2 count=1 2>\/dev\/null \| LC_ALL=C tr -d '\\0'/,
    'node_is_bun_shim must run tr -d "\\0" under LC_ALL=C for Mach-O 0xCF 0xFA binaries',
  );
  assert.match(
    INSTALL_SOURCE,
    /tail -c 1 "\$SHELL_RC" 2>\/dev\/null \| LC_ALL=C tr -d '\\n'/,
    'SHELL_RC trailing-byte check must run tr -d "\\n" under LC_ALL=C for multibyte UTF-8 characters',
  );

  const dir = mkdtempSync(path.join(os.tmpdir(), 'gd-macho-tr-'));
  try {
    const machoFile = path.join(dir, 'node-macho');
    writeFileSync(machoFile, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00]));
    const magicProbe = spawnSync(
      'bash',
      ['-c', 'LC_ALL=C dd if="$1" bs=2 count=1 2>/dev/null | LC_ALL=C tr -d "\\0"', '--', machoFile],
      { env: { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' } },
    );
    assert.equal(magicProbe.status, 0);
    assert.equal(magicProbe.stderr.toString('utf8'), '', 'expected zero stderr from LC_ALL=C tr on 0xCF 0xFA');
    assert.deepEqual(magicProbe.stdout, Buffer.from([0xcf, 0xfa]));

    const rcFile = path.join(dir, 'zshrc-utf8');
    writeFileSync(rcFile, Buffer.from([0x23, 0x20, 0xcf]));
    const tailProbe = spawnSync(
      'bash',
      ['-c', 'tail -c 1 "$1" 2>/dev/null | LC_ALL=C tr -d "\\n"', '--', rcFile],
      { env: { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' } },
    );
    assert.equal(tailProbe.status, 0);
    assert.equal(tailProbe.stderr.toString('utf8'), '', 'expected zero stderr from LC_ALL=C tr on truncated UTF-8 byte');
    assert.deepEqual(tailProbe.stdout, Buffer.from([0xcf]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('install.sh detects quoted Bun wrapper paths before execution with dedicated Bun refusal and zero writes', async () => {
  await runPool(
    [
      { label: 'double-quoted bun path with spaces', body: '#!/bin/sh\nexec "/tmp/custom path/bun" "$@"\n' },
      { label: 'single-quoted bun path', body: "#!/bin/sh\nexec '/tmp/custom/bun' \"$@\"\n" },
    ],
    2,
    async (tc) => {
      const sb = createSandbox();
      try {
        const nodePath = path.join(sb.fakeBin, 'node');
        writeExec(nodePath, tc.body);
        const res = await sb.runDetached();
        assert.notEqual(res.status, 0, `${tc.label} must fail`);
        assertGlobalSafetyInvariants(res.spy);
        assert.match(res.stderr, /points to or shims Bun/, `${tc.label} must emit dedicated Bun refusal:\n${res.stderr}`);
        assert.match(res.stderr, /WordPress Playground and PHP-WASM/);
        assert.equal(/Node\.js .* is below the minimum|Could not parse Node\.js version/.test(res.stderr), false, `${tc.label} must not fall through to generic Node version failure`);
        assert.equal(res.spy.filter((r) => r.tool === 'npm' && r.argv[0] === 'install').length, 0);
        assert.equal(existsSync(path.join(sb.prefix, 'bin', 'gutendocs')), false);
        assert.equal(existsSync(path.join(sb.home, '.npmrc')), false);
      } finally {
        sb.cleanup();
      }
    },
  );
});

test('install.sh qualifies same-SHA rerun under inherited session prefix without claiming fresh-terminal verification', async () => {
  const sb = createSandbox({ mainSha: SHA_A });
  try {
    const inheritedPrefix = path.join(sb.root, 'inherited-prefix');
    mkdirSync(path.join(inheritedPrefix, 'bin'), { recursive: true });
    writeVerifiedInstall(inheritedPrefix, SHA_A);
    const res = await sb.runDetached(INSTALL_SOURCE, {
      extraEnv: {
        npm_config_prefix: inheritedPrefix,
        PATH: `${path.join(inheritedPrefix, 'bin')}:${sb.env.PATH}`,
      },
    });
    assert.equal(res.status, 0, `inherited session-prefix same-SHA rerun failed:\n${res.stderr}`);
    assertGlobalSafetyInvariants(res.spy);
    assert.equal(
      res.spy.filter((r) => r.tool === 'npm' && r.argv[0] === 'install').length,
      0,
      'same-SHA rerun must skip npm install',
    );
    assert.ok(
      res.stdout.includes(
        'Gutendocs is already installed at the requested revision in this session prefix only (not yet configured for fresh terminals).',
      ),
      `expected qualified session-only repeat message in stdout:\n${res.stdout}`,
    );
    assert.match(res.stdout, /Remaining manual steps required before `gutendocs` works in a fresh terminal:/);
    assert.match(res.stdout, /Status: NOT verified for fresh terminals/);
    assert.equal(res.stdout.includes('Fresh-terminal verification passed'), false);
    assert.equal(
      res.stdout.includes('Gutendocs is already installed and verified at the requested revision.'),
      false,
      'must not print unqualified fresh-terminal-implied repeat message',
    );
    assert.equal(existsSync(path.join(sb.home, '.npmrc')), false);
  } finally {
    sb.cleanup();
  }
});

test('install.sh distinguishes Case A pre-install manual steps (ordered 1..5 with optional pin) from Case B existing session-only installs', async () => {
  const assertCaseAOrderedSteps = (stderr, { pinnedSha = null, label }) => {
    assert.match(
      stderr,
      /Manual user-local npm prefix setup \(nothing has been installed yet/,
      `${label}: Case A must clearly state nothing has been installed yet`,
    );
    const persistIdx = stderr.indexOf('To persist across future terminals');
    assert.ok(persistIdx >= 0, `${label}: missing persistent manual setup heading`);
    const persistBlock = stderr.slice(persistIdx);

    const expectedRetry = pinnedSha
      ? `GUTENDOCS_COMMIT=${pinnedSha} curl -fsSL https://gutendocs.com/install.sh | bash`
      : 'curl -fsSL https://gutendocs.com/install.sh | bash';
    const idxSetPrefix = persistBlock.indexOf('npm config set prefix ');
    const idxExportPath = persistBlock.indexOf('export PATH=');
    const idxFreshTerm = persistBlock.indexOf('Open a fresh terminal');
    const idxRerun = persistBlock.indexOf(expectedRetry);
    const idxVerify = persistBlock.indexOf('gutendocs --version');
    const idxInit = persistBlock.indexOf('gutendocs init my-docs');

    assert.ok(idxSetPrefix >= 0, `${label}: missing npm config set prefix in persistent block`);
    assert.ok(idxExportPath > idxSetPrefix, `${label}: export PATH must follow npm config set prefix`);
    assert.ok(idxFreshTerm > idxExportPath, `${label}: Open a fresh terminal must follow export PATH`);
    assert.ok(idxRerun > idxFreshTerm, `${label}: rerun installer (${expectedRetry}) must follow Open a fresh terminal`);
    assert.ok(idxVerify > idxRerun, `${label}: gutendocs --version must follow rerunning the installer`);
    assert.ok(idxInit > idxVerify, `${label}: gutendocs init my-docs must follow gutendocs --version`);
    if (!pinnedSha) {
      assert.equal(persistBlock.includes('GUTENDOCS_COMMIT='), false, `${label}: unpinned Case A must not include GUTENDOCS_COMMIT=`);
    }
    assert.equal(stderr.includes('Session-only installation verified'), false, `${label}: Case A must not claim anything was installed`);
  };

  // Case A: declined PTY and detached non-TTY, both unpinned and pinned GUTENDOCS_COMMIT (unwritable and off-PATH prefixes)
  // Case B: existing successful session-only install (PTY y, n) stays distinct from Case A
  await runPool(
    [
      ...[
        { label: 'declined PTY unpinned (unwritable)', mode: 'pty', pinnedSha: null, unwritable: true },
        { label: 'declined PTY pinned (unwritable)', mode: 'pty', pinnedSha: SHA_A, unwritable: true },
        { label: 'non-TTY unpinned (unwritable)', mode: 'detached', pinnedSha: null, unwritable: true },
        { label: 'non-TTY pinned (off-PATH)', mode: 'detached', pinnedSha: SHA_A, unwritable: false },
      ].map((tc) => async () => {
        const sb = createSandbox({ omitPrefixFromPath: !tc.unwritable });
        try {
          if (tc.unwritable) {
            chmodSync(path.join(sb.prefix, 'bin'), 0o555);
            chmodSync(sb.prefix, 0o555);
          }
          const extraEnv = tc.pinnedSha ? { GUTENDOCS_COMMIT: tc.pinnedSha } : {};
          const res = tc.mode === 'pty'
            ? await sb.runWithPty(['n'], INSTALL_SOURCE, { extraEnv })
            : await sb.runDetached(INSTALL_SOURCE, { extraEnv });
          assert.notEqual(res.status, 0, `${tc.label}: must exit non-zero`);
          assertGlobalSafetyInvariants(res.spy);
          assert.equal(res.spy.filter((r) => r.tool === 'npm' && r.argv[0] === 'install').length, 0);
          assertCaseAOrderedSteps(res.stderr, { pinnedSha: tc.pinnedSha, label: tc.label });
          assert.equal(existsSync(path.join(sb.home, '.local')), false);
          assert.equal(existsSync(path.join(sb.home, '.npmrc')), false);
          assert.equal(existsSync(path.join(sb.home, '.bashrc')), false);
        } finally {
          sb.cleanup();
        }
      }),
      async () => {
        const sb = createSandbox({ mainSha: SHA_A });
        try {
          chmodSync(path.join(sb.prefix, 'bin'), 0o555);
          chmodSync(sb.prefix, 0o555);
          const res = await sb.runWithPty(['y', 'n']);
          assert.equal(res.status, 0, `Case B session-only install failed:\n${res.stderr}`);
          assertGlobalSafetyInvariants(res.spy);
          assert.equal(res.stdout.includes('nothing has been installed yet'), false, 'Case B stdout must not say nothing was installed');
          assert.equal(res.stdout.includes('Rerun the installer'), false, 'Case B must not instruct rerunning installer after successful session install');
          assert.match(res.stdout, /Session-only installation verified in /);
          assert.match(res.stdout, /Status: NOT verified for fresh terminals/);
          assert.match(res.stdout, /Remaining manual steps required before `gutendocs` works in a fresh terminal:/);
          const remBlock = res.stdout.slice(res.stdout.indexOf('Remaining manual steps required'));
          const bSetPrefix = remBlock.indexOf('npm config set prefix ');
          const bExportPath = remBlock.indexOf('export PATH=');
          const bFresh = remBlock.indexOf('Open a fresh terminal');
          const bVerify = remBlock.indexOf('gutendocs --version');
          const bInit = remBlock.indexOf('gutendocs init my-docs');
          assert.ok(bSetPrefix >= 0 && bExportPath > bSetPrefix && bFresh > bExportPath && bVerify > bFresh && bInit > bVerify);
          assert.equal(res.stdout.includes('Fresh-terminal verification passed'), false);
        } finally {
          sb.cleanup();
        }
      },
    ],
    4,
    (fn) => fn(),
  );
});
