import { execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const SHA_40_RE = /^[0-9a-f]{40}$/;

const MAX_SEMVER_LENGTH = 128;
const MAX_MARKER_BYTES = 128;
const GIT_TIMEOUT_MS = 2000;

function resolveRealPathSafe(filePath) {
  try {
    return realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

const MODULE_REAL_PATH = resolveRealPathSafe(fileURLToPath(import.meta.url));
const DEFAULT_PACKAGE_ROOT = path.resolve(path.dirname(MODULE_REAL_PATH), '..', '..');

/**
 * Validate a strict SemVer 2.0.0 version string (`X.Y.Z`, optional `-prerelease`, optional `+build`).
 * Rejects URLs, refs, paths, whitespace, control characters, and arbitrary strings.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidSemver(value) {
  return typeof value === 'string' && value.length <= MAX_SEMVER_LENGTH && SEMVER_RE.test(value);
}

/**
 * Read and strictly validate the package version from `<packageRoot>/package.json`.
 * Defaults to `'0.0.0'` when missing, unreadable, or invalid.
 *
 * @param {string} [packageRoot]
 * @returns {string}
 */
export function readPackageVersion(packageRoot = DEFAULT_PACKAGE_ROOT) {
  const root = resolveRealPathSafe(packageRoot);
  try {
    const raw = readFileSync(path.join(root, 'package.json'), 'utf8');
    const pkg = JSON.parse(raw);
    if (isValidSemver(pkg?.version)) {
      return pkg.version;
    }
  } catch {
    // Missing, unreadable, or malformed package.json falls back to 0.0.0
  }
  return '0.0.0';
}

function buildSanitizedGitEnv(baseEnv, rootDir) {
  const sanitized = {};
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (/^GIT_/i.test(key)) continue;
    sanitized[key] = value;
  }
  sanitized.GIT_CONFIG_GLOBAL = '/dev/null';
  sanitized.GIT_CONFIG_SYSTEM = '/dev/null';
  sanitized.GIT_CONFIG_NOSYSTEM = '1';
  sanitized.GIT_OPTIONAL_LOCKS = '0';
  sanitized.GIT_TERMINAL_PROMPT = '0';
  sanitized.GIT_NO_LAZY_FETCH = '1';
  const parentDir = path.dirname(rootDir);
  if (parentDir && parentDir !== rootDir) {
    sanitized.GIT_CEILING_DIRECTORIES = parentDir;
  }
  return sanitized;
}

function hasOwnGitEntry(rootDir) {
  try {
    const stat = lstatSync(path.join(rootDir, '.git'));
    return stat.isDirectory() || stat.isFile();
  } catch {
    return false;
  }
}

function readPublicRevisionSha(rootDir) {
  const srcDir = path.join(rootDir, 'src');
  const cliDir = path.join(srcDir, 'cli');
  const markerPath = path.join(cliDir, 'public-revision.txt');

  try {
    if (!lstatSync(srcDir).isDirectory()) return null;
    if (!lstatSync(cliDir).isDirectory()) return null;
    const markerStat = lstatSync(markerPath);
    if (!markerStat.isFile() || markerStat.size < 40 || markerStat.size > MAX_MARKER_BYTES) {
      return null;
    }
  } catch {
    return null;
  }

  let fd;
  try {
    fd = openSync(markerPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile() || fdStat.size < 40 || fdStat.size > MAX_MARKER_BYTES) {
      return null;
    }
    const sha = readFileSync(fd, 'utf8').trim();
    return SHA_40_RE.test(sha) ? sha : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

/**
 * Resolve the single-line CLI version and provenance string without network I/O or writes.
 *
 * Resolution order:
 * 1. Own `<packageRoot>/.git` dir or worktree file -> `<version> (checkout <sha>)` or `<version> (checkout revision unknown)`
 * 2. Expanded `<packageRoot>/src/cli/public-revision.txt` regular file -> `<version> (github PressWOW/gutendocs#<sha>)`
 * 3. Validated semver `version !== '0.0.0'` -> `<version>`
 * 4. Fallback -> `'0.0.0 (revision unknown)'`
 *
 * @param {{
 *   packageRoot?: string,
 *   execFileSync?: typeof execFileSync,
 *   gitBin?: string,
 *   env?: Record<string, string | undefined>,
 * }} [options]
 * @returns {string}
 */
export function resolveCliVersion({
  packageRoot = DEFAULT_PACKAGE_ROOT,
  execFileSync: execFileSyncImpl = execFileSync,
  gitBin = 'git',
  env = process.env,
} = {}) {
  const root = resolveRealPathSafe(packageRoot);
  const version = readPackageVersion(root);

  if (hasOwnGitEntry(root)) {
    try {
      const stdout = execFileSyncImpl(gitBin, ['-C', root, 'rev-parse', '--verify', 'HEAD'], {
        cwd: root,
        encoding: 'utf8',
        timeout: GIT_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: buildSanitizedGitEnv(env, root),
      });
      const sha = typeof stdout === 'string' ? stdout.trim() : '';
      if (SHA_40_RE.test(sha)) {
        return `${version} (checkout ${sha})`;
      }
    } catch {
      // Fall through to checkout revision unknown
    }
    return `${version} (checkout revision unknown)`;
  }

  const publicSha = readPublicRevisionSha(root);
  if (publicSha) {
    return `${version} (github PressWOW/gutendocs#${publicSha})`;
  }

  if (version !== '0.0.0') {
    return version;
  }

  return '0.0.0 (revision unknown)';
}
