import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  fchmodSync,
  fstatSync,
  futimesSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';

const MODULE_FILE = fileURLToPath(import.meta.url);
const MODULE_DIR = path.dirname(MODULE_FILE);
const DEFAULT_BRIDGE_DIR = path.resolve(MODULE_DIR, '..', 'wp-bridge');
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const SYNC_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));
const FUSED_COPY_CHUNK_BYTES = 256 * 1024;
const DEST_STORAGE_ERROR_CODES = new Set(['ENOSPC', 'EDQUOT', 'EROFS', 'EACCES', 'EPERM']);

export const BASELINE_SCHEMA_VERSION = 1;
export const BASELINE_PHP_VERSION = '8.3';
export const MAX_CACHED_BASELINES = 2;
export const MAX_CACHE_TOTAL_BYTES = 512 * 1024 * 1024; // 512 MiB

const REQUIRED_CORE_TABLES = Object.freeze([
  'wp_options',
  'wp_posts',
  'wp_postmeta',
  'wp_users',
  'wp_usermeta',
  'wp_comments',
  'wp_commentmeta',
  'wp_terms',
  'wp_term_taxonomy',
  'wp_term_relationships',
]);

const SECRET_OPTION_NAMES = Object.freeze([
  'secret',
  'auth_key',
  'secure_auth_key',
  'logged_in_key',
  'nonce_key',
  'auth_salt',
  'secure_auth_salt',
  'logged_in_salt',
  'nonce_salt',
  'recovery_mode_auth_key',
  'recovery_mode_auth_salt',
  'cron',
  'recently_edited',
  'rewrite_rules',
  'fresh_site',
  'new_admin_email',
]);

const WP_SALT_CONSTANTS = Object.freeze([
  'AUTH_KEY',
  'SECURE_AUTH_KEY',
  'LOGGED_IN_KEY',
  'NONCE_KEY',
  'AUTH_SALT',
  'SECURE_AUTH_SALT',
  'LOGGED_IN_SALT',
  'NONCE_SALT',
]);

const FORBIDDEN_RESIDUAL_ORIGINS = Object.freeze(['baseline.invalid', '127.0.0.1', 'localhost']);
const STOCK_WP_PLUGINS = new Set(['index.php', 'hello.php', 'akismet']);
const STOCK_WP_THEME_FALLBACK_NAMES = new Set(['index.php', 'ipsum']);
const STOCK_WP_THEME_RE = /^twenty[a-z0-9-]+$/;

const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CD_SIG = 0x02014b50;

/**
 * Pure-Node ZIP central-directory reader (zero external `unzip` binary).
 * Reads EOCD + Central Directory headers directly via `node:fs` in <3ms, handles both
 * `wordpress/wp-content/...` and `wp-content/...` prefixes, verifies `wp-includes/version.php`
 * is present, and returns the exact bundled stock themes/plugins sets plus per-file
 * `{ size, crc32 }` manifest and allowed directories under `wp-content/themes/` and `wp-content/plugins/`.
 *
 * @param {string} zipPath
 * @returns {{
 *   themes: Set<string>,
 *   plugins: Set<string>,
 *   dirs: Set<string>,
 *   files: Map<string, { size: number, crc32: number }>,
 * }}
 */
export function readStockManifestFromZip(zipPath) {
  const fd = openSync(zipPath, 'r');
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size < 22) {
      throw new Error(`Invalid stock WordPress ZIP "${zipPath}" (size=${st.size}).`);
    }

    const tailLen = Math.min(st.size, 65_557);
    const tail = Buffer.allocUnsafe(tailLen);
    let tailRead = 0;
    while (tailRead < tailLen) {
      const n = readSync(fd, tail, tailRead, tailLen - tailRead, st.size - tailLen + tailRead);
      if (n <= 0) break;
      tailRead += n;
    }
    if (tailRead !== tailLen) {
      throw new Error(`Short read while reading ZIP EOCD from "${zipPath}".`);
    }

    let eocdPos = -1;
    for (let i = tailLen - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === ZIP_EOCD_SIG) {
        const commentLen = tail.readUInt16LE(i + 20);
        if (i + 22 + commentLen === tailLen) {
          eocdPos = i;
          break;
        }
      }
    }
    if (eocdPos === -1) {
      throw new Error(`Could not locate ZIP End-of-Central-Directory in "${zipPath}".`);
    }

    const cdSize = tail.readUInt32LE(eocdPos + 12);
    const cdOffset = tail.readUInt32LE(eocdPos + 16);
    if (
      cdSize === 0xffffffff ||
      cdOffset === 0xffffffff ||
      cdSize === 0 ||
      cdOffset + cdSize > st.size
    ) {
      throw new Error(`Unsupported or corrupt ZIP central directory bounds in "${zipPath}".`);
    }

    const cdBuf = Buffer.allocUnsafe(cdSize);
    let cdRead = 0;
    while (cdRead < cdSize) {
      const n = readSync(fd, cdBuf, cdRead, cdSize - cdRead, cdOffset + cdRead);
      if (n <= 0) break;
      cdRead += n;
    }
    if (cdRead !== cdSize) {
      throw new Error(`Short read while reading ZIP central directory from "${zipPath}".`);
    }

    const themes = new Set(['index.php']);
    const plugins = new Set(['index.php']);
    const dirs = new Set();
    const files = new Map();
    let hasVersionPhp = false;

    function addAncestorDirs(relPath, prefix) {
      const parts = relPath.split('/');
      for (let i = 3; i < parts.length; i += 1) {
        dirs.add(parts.slice(0, i).join('/'));
      }
      void prefix;
    }

    let pos = 0;
    while (pos + 46 <= cdSize) {
      if (cdBuf.readUInt32LE(pos) !== ZIP_CD_SIG) {
        throw new Error(`Corrupt ZIP central directory entry at offset ${pos} in "${zipPath}".`);
      }
      const entryCrc32 = cdBuf.readUInt32LE(pos + 16) >>> 0;
      const uncompressedSize = cdBuf.readUInt32LE(pos + 24);
      const nameLen = cdBuf.readUInt16LE(pos + 28);
      const extraLen = cdBuf.readUInt16LE(pos + 30);
      const commentLen = cdBuf.readUInt16LE(pos + 32);
      const nameEnd = pos + 46 + nameLen;
      if (nameEnd > cdSize) {
        throw new Error(`Truncated ZIP entry filename in "${zipPath}".`);
      }

      let rawRel = cdBuf
        .toString('utf8', pos + 46, nameEnd)
        .replace(/\\/g, '/')
        .replace(/^\/+/, '');
      if (rawRel.startsWith('wordpress/')) {
        rawRel = rawRel.slice('wordpress/'.length);
      }

      const isDirEntry = rawRel.endsWith('/');
      const rel = isDirEntry ? rawRel.replace(/\/+$/, '') : rawRel;

      if (rel === 'wp-includes/version.php' && !isDirEntry) {
        hasVersionPhp = true;
      } else if (rel.startsWith('wp-content/themes/') || rel.startsWith('wp-content/plugins/')) {
        const isTheme = rel.startsWith('wp-content/themes/');
        const prefix = isTheme ? 'wp-content/themes/' : 'wp-content/plugins/';
        const rest = rel.slice(prefix.length);
        const seg = rest.split('/')[0];
        if (seg && seg !== '.' && seg !== '..') {
          if (isTheme) themes.add(seg);
          else plugins.add(seg);

          if (isDirEntry) {
            dirs.add(rel);
            addAncestorDirs(`${rel}/_`, prefix);
          } else {
            if (uncompressedSize === 0xffffffff) {
              throw new Error(`Unsupported ZIP64 entry size for "${rel}" in "${zipPath}".`);
            }
            addAncestorDirs(rel, prefix);
            files.set(rel, { size: uncompressedSize, crc32: entryCrc32 });
          }
        }
      }

      pos = nameEnd + extraLen + commentLen;
    }

    if (!hasVersionPhp) {
      throw new Error(`Stock WordPress ZIP "${zipPath}" is missing wp-includes/version.php.`);
    }

    return { themes, plugins, dirs, files };
  } finally {
    closeSync(fd);
  }
}

export const readStockExtensionsFromZip = readStockManifestFromZip;

function isUnderStockExtensionTree(relPosix) {
  return (
    relPosix.startsWith('wp-content/themes/') || relPosix.startsWith('wp-content/plugins/')
  );
}

function assertStockExtensionFileMatchesManifest(relPosix, buf, stockZipManifest) {
  const expected = stockZipManifest.files.get(relPosix);
  if (!expected) {
    throw new Error(
      `Unexpected file "${relPosix}" under baseline wp-content (not present in stock WordPress ZIP).`,
    );
  }
  if (buf.length !== expected.size) {
    throw new Error(
      `Modified stock file size for "${relPosix}" (got ${buf.length}, expected ${expected.size}).`,
    );
  }
  const actualCrc32 = crc32(buf) >>> 0;
  if (actualCrc32 !== expected.crc32) {
    throw new Error(
      `Modified stock file checksum for "${relPosix}" (crc32 mismatch against stock WordPress ZIP).`,
    );
  }
}

function isAllowedStockPlugin(name, allowedStockPlugins) {
  if (name === 'index.php') return true;
  if (allowedStockPlugins instanceof Set) {
    return allowedStockPlugins.has(name);
  }
  return STOCK_WP_PLUGINS.has(name);
}

function isAllowedStockTheme(name, allowedStockThemes) {
  if (name === 'index.php') return true;
  if (allowedStockThemes instanceof Set) {
    return allowedStockThemes.has(name);
  }
  return STOCK_WP_THEME_FALLBACK_NAMES.has(name) || STOCK_WP_THEME_RE.test(name);
}

const SANITIZE_POLICY_VERSION = 'gd37-sanitize-v1';

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function sha256File(filePath) {
  return sha256Buffer(readFileSync(filePath));
}

function isAbortError(signal) {
  return Boolean(signal?.aborted);
}

function createBaselineAbortError(cause) {
  const err = new Error('WordPress baseline operation aborted.', cause ? { cause } : undefined);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  err.stage = 'playground';
  return err;
}

function sleepInterruptible(ms, signal) {
  if (signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolve();
    }
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function isPidConfirmedDead(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return true;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err?.code === 'ESRCH';
  }
}

/**
 * Return an OS-specific process start identity token for `pid` to defend against PID reuse:
 * - string: confirmed live start token
 * - null: process confirmed non-existent
 * - undefined: unreadable / ambiguous (callers MUST fail closed and never reclaim)
 */
function getProcessStartId(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  if (process.platform === 'linux') {
    try {
      const statText = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const closeIdx = statText.lastIndexOf(')');
      if (closeIdx === -1) return undefined;
      const fields = statText.slice(closeIdx + 2).trim().split(/\s+/);
      // Field 22 of /proc/<pid>/stat (starttime) is index 19 after comm + ')'
      const startTime = fields[19];
      return startTime && /^\d+$/.test(startTime) ? `linux:${startTime}` : undefined;
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      return undefined;
    }
  }
  if (process.platform === 'darwin') {
    try {
      const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (out.length > 0) {
        return `darwin:${out}`;
      }
      return isPidConfirmedDead(pid) ? null : undefined;
    } catch {
      return isPidConfirmedDead(pid) ? null : undefined;
    }
  }
  return isPidConfirmedDead(pid) ? null : undefined;
}

/**
 * Confirm strictly whether a lock owner record belongs to a dead or recycled process.
 * Fails closed (`false`) whenever ownership or start identity is ambiguous.
 */
function isOwnerConfirmedDead(owner) {
  if (!owner || typeof owner !== 'object' || !Number.isInteger(owner.pid) || owner.pid <= 0) {
    return false;
  }
  if (isPidConfirmedDead(owner.pid)) {
    return true;
  }
  if (typeof owner.processStartId !== 'string' || owner.processStartId.length === 0) {
    return false;
  }
  const currentStartId = getProcessStartId(owner.pid);
  if (currentStartId === null) {
    return true;
  }
  if (currentStartId === undefined) {
    return false;
  }
  return currentStartId !== owner.processStartId;
}

function createInvalidCacheDirError(message) {
  const err = new Error(message);
  err.code = 'ERR_INVALID_CACHE_DIR';
  err.stage = 'cache';
  return err;
}

function validateBaselineCacheRoot(candidatePath, { excludedRoots = [] } = {}) {
  const resolved = path.resolve(candidatePath);
  const parsedRoot = path.parse(resolved).root;
  if (resolved === parsedRoot) {
    throw createInvalidCacheDirError(`Baseline cache directory cannot be filesystem root "${resolved}".`);
  }

  // Walk from candidate up to filesystem root inspecting every existing ancestor via lstatSync
  const segmentsFromRoot = resolved.slice(parsedRoot.length).split(path.sep).filter(Boolean);
  let cursor = parsedRoot;
  let deepestExisting = parsedRoot;
  const remainingAfterExisting = [];
  let hitNonExistent = false;

  for (const seg of segmentsFromRoot) {
    cursor = path.join(cursor, seg);
    if (hitNonExistent) {
      remainingAfterExisting.push(seg);
      continue;
    }
    let lst;
    try {
      lst = lstatSync(cursor);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        hitNonExistent = true;
        remainingAfterExisting.push(seg);
        continue;
      }
      if (err?.code === 'EACCES' || err?.code === 'EPERM' || err?.code === 'EROFS') {
        throw err;
      }
      throw createInvalidCacheDirError(`Cannot inspect baseline cache path "${cursor}": ${err.message}`);
    }

    if (lst.isSymbolicLink()) {
      // On macOS, /tmp and /var are OS-level symlinks to /private/tmp and /private/var
      const isDarwinSystemSymlink =
        process.platform === 'darwin' && (cursor === '/tmp' || cursor === '/var');
      if (!isDarwinSystemSymlink) {
        throw createInvalidCacheDirError(
          `Baseline cache directory path contains a symlink: "${cursor}".`,
        );
      }
    } else if (!lst.isDirectory()) {
      throw createInvalidCacheDirError(
        `Baseline cache directory ancestor "${cursor}" is not a directory.`,
      );
    }
    deepestExisting = cursor;
  }

  let realBase;
  try {
    realBase = realpathSync(deepestExisting);
  } catch (err) {
    if (err?.code === 'EACCES' || err?.code === 'EPERM' || err?.code === 'EROFS') {
      throw err;
    }
    throw createInvalidCacheDirError(
      `Cannot resolve real path of baseline cache ancestor "${deepestExisting}": ${err.message}`,
    );
  }
  const realResolved = path.join(realBase, ...remainingAfterExisting);
  if (realResolved === path.parse(realResolved).root) {
    throw createInvalidCacheDirError(`Baseline cache directory resolved to filesystem root "${realResolved}".`);
  }

  for (const rawExcluded of excludedRoots) {
    if (typeof rawExcluded !== 'string' || rawExcluded.trim().length === 0) continue;
    const exResolved = path.resolve(rawExcluded.trim());
    let exReal = exResolved;
    try {
      exReal = realpathSync(exResolved);
    } catch {
      // Excluded path may not exist yet (e.g. output dist/ directory)
    }
    for (const ex of new Set([exResolved, exReal])) {
      if (
        realResolved === ex ||
        realResolved.startsWith(`${ex}${path.sep}`) ||
        resolved === ex ||
        resolved.startsWith(`${ex}${path.sep}`)
      ) {
        throw createInvalidCacheDirError(
          `Baseline cache directory "${realResolved}" must not be inside excluded path "${ex}".`,
        );
      }
    }
  }

  return realResolved;
}

/**
 * Determine whether reusable WordPress baseline caching is explicitly disabled.
 *
 * @param {{ disableBaseline?: boolean, env?: Record<string, string | undefined> }} [options]
 * @returns {boolean}
 */
export function isBaselineDisabled({ disableBaseline = false, env = process.env } = {}) {
  if (disableBaseline) {
    return true;
  }
  const raw = String(env?.GUTENDOCS_DISABLE_WP_BASELINE ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

/**
 * Resolve the user-level Gutendocs cache directory for reusable WordPress baselines.
 * Precedence:
 * 1. Explicit `baselineCacheDir` option
 * 2. `GUTENDOCS_CACHE_DIR` env var
 * 3. Absolute `XDG_CACHE_HOME/gutendocs` (POSIX) or `LOCALAPPDATA/gutendocs` (Windows)
 * 4. `~/.cache/gutendocs`
 *
 * Never placed inside the installed package, project root, Git tree, or output directory.
 *
 * @param {{
 *   baselineCacheDir?: string | null,
 *   env?: Record<string, string | undefined>,
 *   platform?: NodeJS.Platform,
 *   homeDir?: string | null,
 *   excludedRoots?: string[],
 * }} [options]
 * @returns {string}
 */
export function resolveBaselineCacheDir({
  baselineCacheDir = null,
  env = process.env,
  platform = process.platform,
  homeDir = null,
  excludedRoots = [],
} = {}) {
  const isWin = platform === 'win32';
  const pathMod = isWin ? path.win32 : path.posix;
  const isAbs = (p) => (isWin ? path.win32.isAbsolute(p) : path.posix.isAbsolute(p));

  let candidate = null;

  if (typeof baselineCacheDir === 'string' && baselineCacheDir.trim().length > 0) {
    const trimmed = baselineCacheDir.trim();
    if (trimmed.includes('\0') || trimmed.split(/[\\/]/).includes('..')) {
      throw createInvalidCacheDirError(
        `baselineCacheDir must not contain ".." segments or NUL bytes (got "${trimmed}").`,
      );
    }
    if (!isAbs(trimmed)) {
      throw createInvalidCacheDirError(`baselineCacheDir must be an absolute path (got "${trimmed}").`);
    }
    candidate = pathMod.normalize(trimmed);
  } else if (typeof env?.GUTENDOCS_CACHE_DIR === 'string' && env.GUTENDOCS_CACHE_DIR.trim().length > 0) {
    const trimmed = env.GUTENDOCS_CACHE_DIR.trim();
    if (trimmed.includes('\0') || trimmed.split(/[\\/]/).includes('..')) {
      throw createInvalidCacheDirError(
        `GUTENDOCS_CACHE_DIR must not contain ".." segments or NUL bytes (got "${trimmed}").`,
      );
    }
    if (!isAbs(trimmed)) {
      throw createInvalidCacheDirError(
        `GUTENDOCS_CACHE_DIR must be an absolute path (got "${trimmed}").`,
      );
    }
    candidate = pathMod.join(trimmed, 'wp-baselines');
  } else {
    const effectiveHome =
      (typeof homeDir === 'string' && homeDir.trim().length > 0 ? homeDir.trim() : null) ||
      (typeof env?.HOME === 'string' && env.HOME.trim().length > 0 ? env.HOME.trim() : null) ||
      (typeof env?.USERPROFILE === 'string' && env.USERPROFILE.trim().length > 0
        ? env.USERPROFILE.trim()
        : null) ||
      os.homedir();

    if (isWin) {
      const localAppData = env?.LOCALAPPDATA;
      if (typeof localAppData === 'string' && path.win32.isAbsolute(localAppData.trim())) {
        candidate = path.win32.join(localAppData.trim(), 'gutendocs', 'wp-baselines');
      } else {
        candidate = path.win32.join(effectiveHome, '.cache', 'gutendocs', 'wp-baselines');
      }
    } else {
      const xdgCache = env?.XDG_CACHE_HOME;
      if (typeof xdgCache === 'string' && path.posix.isAbsolute(xdgCache.trim())) {
        candidate = path.posix.join(xdgCache.trim(), 'gutendocs', 'wp-baselines');
      } else {
        candidate = path.posix.join(effectiveHome, '.cache', 'gutendocs', 'wp-baselines');
      }
    }
  }

  if (platform === process.platform) {
    return validateBaselineCacheRoot(candidate, { excludedRoots });
  }
  return candidate;
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function findPackageDirUpward(startDir, scopedParts) {
  let cursor = path.resolve(startDir);
  while (true) {
    const candidate = path.join(cursor, 'node_modules', ...scopedParts);
    if (existsSync(path.join(candidate, 'package.json'))) {
      return candidate;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return null;
}

function hashPhpWasmNode83Package(pkgDir) {
  const hash = createHash('sha256');
  const entries = [];
  function walk(curDir, relPrefix) {
    for (const name of readdirSync(curDir).sort()) {
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const full = path.join(curDir, name);
      const lst = lstatSync(full);
      if (lst.isDirectory()) {
        walk(full, rel);
      } else if (lst.isFile()) {
        const lower = name.toLowerCase();
        if (
          rel === 'index.js' ||
          rel === 'package.json' ||
          lower.endsWith('.wasm') ||
          /^php_8_3\.js$/i.test(name)
        ) {
          entries.push({ rel, full });
        }
      }
    }
  }
  walk(pkgDir, '');
  for (const item of entries) {
    hash.update(item.rel);
    hash.update('\0');
    hash.update(sha256File(item.full));
    hash.update('\n');
  }
  return hash.digest('hex');
}

/**
 * Resolve installed Playground CLI, Playground WordPress, PHP-WASM Node 8.3 versions/digests,
 * and bundled `sqlite-database-integration.zip` SHA-256 strictly via filesystem reads from the
 * real resolved `playgroundCliPath` (ZERO in-process `@wp-playground/*` imports).
 *
 * @param {string} playgroundCliPath
 * @returns {{
 *   cliPackageDir: string,
 *   cliVersion: string,
 *   cliEntrySha256: string,
 *   wordpressVersionPkg: string,
 *   wordpressEntrySha256: string,
 *   phpWasmNodeVersion: string,
 *   phpWasmNodeEntrySha256: string,
 *   phpWasmNode83Version: string,
 *   phpWasmNode83Digest: string,
 *   sqliteZipPath: string,
 *   sqliteZipSha256: string,
 * } | null}
 */
export function resolvePlaygroundRuntimeIdentity(playgroundCliPath) {
  if (!playgroundCliPath || !existsSync(playgroundCliPath)) {
    return null;
  }

  let realEntry;
  try {
    realEntry = realpathSync(playgroundCliPath);
  } catch {
    realEntry = path.resolve(playgroundCliPath);
  }

  // Locate @wp-playground/cli/package.json walking up from the resolved binary entry
  let cliPackageDir = path.dirname(realEntry);
  let cliPkg = null;
  for (let i = 0; i < 6; i += 1) {
    const pkgPath = path.join(cliPackageDir, 'package.json');
    const parsed = readJsonSafe(pkgPath);
    if (parsed && parsed.name === '@wp-playground/cli' && typeof parsed.version === 'string') {
      cliPkg = parsed;
      break;
    }
    const parent = path.dirname(cliPackageDir);
    if (parent === cliPackageDir) break;
    cliPackageDir = parent;
  }
  if (!cliPkg) {
    return null;
  }

  const wpPkgDir = findPackageDirUpward(cliPackageDir, ['@wp-playground', 'wordpress']);
  const wpPkg = wpPkgDir ? readJsonSafe(path.join(wpPkgDir, 'package.json')) : null;
  if (!wpPkg || typeof wpPkg.version !== 'string') {
    return null;
  }

  const phpWasmNodeDir = findPackageDirUpward(cliPackageDir, ['@php-wasm', 'node']);
  const phpWasmNodePkg = phpWasmNodeDir ? readJsonSafe(path.join(phpWasmNodeDir, 'package.json')) : null;
  if (!phpWasmNodePkg || typeof phpWasmNodePkg.version !== 'string') {
    return null;
  }

  const phpWasmNode83Dir = findPackageDirUpward(cliPackageDir, ['@php-wasm', 'node-8-3']);
  const phpWasmNode83Pkg = phpWasmNode83Dir
    ? readJsonSafe(path.join(phpWasmNode83Dir, 'package.json'))
    : null;
  if (!phpWasmNode83Pkg || typeof phpWasmNode83Pkg.version !== 'string') {
    return null;
  }

  let sqliteZipPath = path.join(cliPackageDir, 'sqlite-database-integration.zip');
  if (!existsSync(sqliteZipPath)) {
    const wpBuildsDir = findPackageDirUpward(cliPackageDir, ['@wp-playground', 'wordpress-builds']);
    if (wpBuildsDir) {
      const alt = path.join(
        wpBuildsDir,
        'src',
        'sqlite-database-integration',
        'sqlite-database-integration-trunk.zip',
      );
      if (existsSync(alt)) {
        sqliteZipPath = alt;
      }
    }
  }
  if (!existsSync(sqliteZipPath)) {
    return null;
  }

  const wpEntryFile = existsSync(path.join(wpPkgDir, 'index.js'))
    ? path.join(wpPkgDir, 'index.js')
    : path.join(wpPkgDir, 'package.json');
  const phpNodeEntryFile = existsSync(path.join(phpWasmNodeDir, 'index.js'))
    ? path.join(phpWasmNodeDir, 'index.js')
    : path.join(phpWasmNodeDir, 'package.json');

  return {
    cliPackageDir,
    cliVersion: cliPkg.version,
    cliEntrySha256: sha256File(realEntry),
    wordpressVersionPkg: wpPkg.version,
    wordpressEntrySha256: sha256File(wpEntryFile),
    phpWasmNodeVersion: phpWasmNodePkg.version,
    phpWasmNodeEntrySha256: sha256File(phpNodeEntryFile),
    phpWasmNode83Version: phpWasmNode83Pkg.version,
    phpWasmNode83Digest: hashPhpWasmNode83Package(phpWasmNode83Dir),
    sqliteZipPath,
    sqliteZipSha256: sha256File(sqliteZipPath),
  };
}

/**
 * Compute the deterministic cache key for a clean initialized WordPress baseline.
 *
 * @param {{
 *   wpVersion: string,
 *   phpVersion?: string,
 *   runtimeIdentity: {
 *     cliVersion: string,
 *     cliEntrySha256?: string,
 *     wordpressVersionPkg: string,
 *     wordpressEntrySha256?: string,
 *     phpWasmNodeVersion?: string,
 *     phpWasmNodeEntrySha256?: string,
 *     phpWasmNode83Version?: string,
 *     phpWasmNode83Digest?: string,
 *     sqliteZipSha256: string,
 *   },
 *   bridgeDir?: string,
 * }} options
 * @returns {{ key: string, components: object }}
 */
export function computeBaselineKey({
  wpVersion,
  phpVersion = BASELINE_PHP_VERSION,
  runtimeIdentity,
  bridgeDir = DEFAULT_BRIDGE_DIR,
}) {
  const captureHelperPath = path.join(bridgeDir, 'baseline-capture.php');
  if (!existsSync(captureHelperPath)) {
    throw new Error(`Missing required baseline capture helper at ${captureHelperPath}.`);
  }
  const captureHelperSha256 = sha256File(captureHelperPath);
  const baselineModuleSha256 = sha256File(MODULE_FILE);

  const helperDigest = sha256Buffer(
    Buffer.from(
      JSON.stringify({
        schemaVersion: BASELINE_SCHEMA_VERSION,
        sanitizePolicy: SANITIZE_POLICY_VERSION,
        baselineModuleSha256,
        captureHelperSha256,
      }),
      'utf8',
    ),
  );

  const components = {
    schemaVersion: BASELINE_SCHEMA_VERSION,
    wpVersion: String(wpVersion),
    phpVersion: String(phpVersion),
    playgroundCliVersion: runtimeIdentity.cliVersion,
    playgroundCliEntrySha256: runtimeIdentity.cliEntrySha256 ?? null,
    playgroundWordPressVersion: runtimeIdentity.wordpressVersionPkg,
    playgroundWordPressEntrySha256: runtimeIdentity.wordpressEntrySha256 ?? null,
    phpWasmNodeVersion: runtimeIdentity.phpWasmNodeVersion ?? null,
    phpWasmNodeEntrySha256: runtimeIdentity.phpWasmNodeEntrySha256 ?? null,
    phpWasmNode83Version: runtimeIdentity.phpWasmNode83Version ?? null,
    phpWasmNode83Digest: runtimeIdentity.phpWasmNode83Digest ?? null,
    sqliteZipSha256: runtimeIdentity.sqliteZipSha256,
    helperDigest,
  };

  const fullHash = sha256Buffer(Buffer.from(JSON.stringify(components), 'utf8'));
  const safeWp = String(wpVersion).replace(/[^a-zA-Z0-9._-]/g, '_');
  const safePhp = String(phpVersion).replace(/[^a-zA-Z0-9._-]/g, '_');
  const key = `wp-${safeWp}-php-${safePhp}-${fullHash.slice(0, 16)}`;

  return { key, components };
}

function createLockHelpers(cacheBaseDir, key, staleNoOwnerMs) {
  mkdirSync(cacheBaseDir, { recursive: true, mode: 0o700 });
  const locksRoot = path.join(cacheBaseDir, '.locks');
  mkdirSync(locksRoot, { recursive: true, mode: 0o700 });

  const lockDir = path.join(locksRoot, `${key}.lock`);
  const ownerPath = path.join(lockDir, 'owner.json');
  const reclaimLockDir = path.join(locksRoot, `${key}.reclaim.lock`);
  const reclaimOwnerPath = path.join(reclaimLockDir, 'owner.json');
  const myOwner = {
    pid: process.pid,
    processStartId: getProcessStartId(process.pid) ?? null,
    startedAt: Date.now(),
    nonce: randomBytes(16).toString('hex'),
  };

  let released = false;
  function release() {
    if (released) return;
    released = true;
    try {
      const current = readJsonSafe(ownerPath);
      if (current && current.pid === myOwner.pid && current.nonce === myOwner.nonce) {
        rmSync(lockDir, { recursive: true, force: true });
      }
    } catch {
      // ignore release errors
    }
  }

  function tryAcquireOnce() {
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      const tmpOwner = path.join(lockDir, `owner.${myOwner.nonce}.tmp`);
      writeFileSync(tmpOwner, JSON.stringify(myOwner), { encoding: 'utf8', mode: 0o600 });
      renameSync(tmpOwner, ownerPath);
      return true;
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        throw err;
      }
      return false;
    }
  }

  function readOwnerStatus(filePath) {
    let raw;
    try {
      raw = readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return { state: 'missing', owner: null };
      }
      return { state: 'corrupt', owner: null };
    }
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        return { state: 'ok', owner: parsed };
      }
      return { state: 'corrupt', owner: null };
    } catch {
      return { state: 'corrupt', owner: null };
    }
  }

  function tryClaimDeadLock() {
    // Serialize dead-lock reclamation via a short-lived atomic reclaim lock
    const reclaimNonce = randomBytes(8).toString('hex');
    try {
      mkdirSync(reclaimLockDir, { mode: 0o700 });
      writeFileSync(
        reclaimOwnerPath,
        JSON.stringify({
          pid: process.pid,
          processStartId: myOwner.processStartId,
          startedAt: Date.now(),
          nonce: reclaimNonce,
        }),
        { encoding: 'utf8', mode: 0o600 },
      );
    } catch (err) {
      if (err?.code === 'EEXIST') {
        // Reclaim stale reclaimLockDir ONLY when its owner is confirmed dead (or ENOENT > 10s)
        const rStatus = readOwnerStatus(reclaimOwnerPath);
        if (rStatus.state === 'ok' && isOwnerConfirmedDead(rStatus.owner)) {
          try {
            rmSync(reclaimLockDir, { recursive: true, force: true });
          } catch {
            // ignore
          }
        } else if (rStatus.state === 'missing') {
          try {
            const rStat = statSync(reclaimLockDir);
            if (Date.now() - rStat.mtimeMs > 10_000) {
              rmSync(reclaimLockDir, { recursive: true, force: true });
            }
          } catch {
            // ignore
          }
        }
      }
      return false;
    }

    try {
      const currentStatus = readOwnerStatus(ownerPath);
      if (currentStatus.state === 'corrupt') {
        // Existing but unreadable/unparseable owner.json: ambiguous owner — fail closed, never reclaim
        return false;
      }
      const current = currentStatus.owner;
      let shouldReclaim = false;
      if (currentStatus.state === 'ok') {
        shouldReclaim = isOwnerConfirmedDead(current);
      } else {
        // Missing owner.json (ENOENT): only reclaim if lockDir is older than staleNoOwnerMs
        try {
          const st = statSync(lockDir);
          if (Date.now() - st.mtimeMs >= staleNoOwnerMs) {
            shouldReclaim = true;
          }
        } catch {
          return true;
        }
      }

      if (!shouldReclaim) {
        return false;
      }

      // Atomically move lockDir aside and re-verify owner nonce/liveness BEFORE deleting
      // so a paused reclaimer can NEVER delete a newly-acquired live holder's lock.
      const reclaimingDir = path.join(
        locksRoot,
        `.reclaiming-${key}-${process.pid}-${randomBytes(4).toString('hex')}`,
      );
      try {
        renameSync(lockDir, reclaimingDir);
      } catch (err) {
        if (err?.code === 'ENOENT') return true;
        return false;
      }

      const movedStatus = readOwnerStatus(path.join(reclaimingDir, 'owner.json'));
      const stillDead =
        movedStatus.state === 'corrupt'
          ? false
          : current
            ? Boolean(
                movedStatus.state === 'ok' &&
                  movedStatus.owner.nonce === current.nonce &&
                  isOwnerConfirmedDead(movedStatus.owner),
              )
            : movedStatus.state === 'missing' || isOwnerConfirmedDead(movedStatus.owner);

      if (!stillDead) {
        // A live or ambiguous holder raced in — restore its lock directory immediately and fail closed
        try {
          renameSync(reclaimingDir, lockDir);
        } catch {
          // ignore best-effort restore failure
        }
        return false;
      }

      rmSync(reclaimingDir, { recursive: true, force: true });
      return true;
    } finally {
      try {
        const curReclaim = readJsonSafe(reclaimOwnerPath);
        if (!curReclaim || curReclaim.nonce === reclaimNonce) {
          rmSync(reclaimLockDir, { recursive: true, force: true });
        }
      } catch {
        // ignore
      }
    }
  }

  return { lockDir, release, tryAcquireOnce, tryClaimDeadLock };
}

/**
 * Synchronous store-level atomic `mkdir` lock serializing cross-key admission and eviction.
 * Uses `Atomics.wait` for zero-CPU jitter polling.
 */
function acquireStoreLockSync(cacheBaseDir, { timeoutMs = 5_000, staleNoOwnerMs = 5_000 } = {}) {
  const { lockDir, release, tryAcquireOnce, tryClaimDeadLock } = createLockHelpers(
    cacheBaseDir,
    '__store__',
    staleNoOwnerMs,
  );
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (tryAcquireOnce()) {
      return { acquired: true, timedOut: false, lockDir, release };
    }
    if (tryClaimDeadLock()) {
      continue;
    }
    if (Date.now() >= deadline) {
      return { acquired: false, timedOut: true, lockDir, release: () => {} };
    }
    const jitterMs = 20 + (randomBytes(1)[0] % 35);
    Atomics.wait(SYNC_WAIT_BUF, 0, 0, jitterMs);
  }
}

/**
 * Acquire an atomic per-key directory lock using `mkdir` with `{ pid, processStartId, startedAt, nonce }`
 * owner metadata, PID-reuse-safe atomic nonce-checked dead-owner reclamation, and bounded abortable
 * jitter polling (no `fs.watch`).
 * On ambiguous timeout (live/unknown holder), returns `{ acquired: false, timedOut: true }`.
 *
 * @param {string} cacheBaseDir
 * @param {string} key
 * @param {{ timeoutMs?: number, staleNoOwnerMs?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<{ acquired: boolean, timedOut: boolean, lockDir: string, release: () => void }>}
 */
export async function acquireBaselineLock(
  cacheBaseDir,
  key,
  { timeoutMs = 15_000, staleNoOwnerMs = 5_000, signal = undefined } = {},
) {
  const { lockDir, release, tryAcquireOnce, tryClaimDeadLock } = createLockHelpers(
    cacheBaseDir,
    key,
    staleNoOwnerMs,
  );

  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (isAbortError(signal)) {
      throw createBaselineAbortError(signal.reason);
    }

    if (tryAcquireOnce()) {
      return { acquired: true, timedOut: false, lockDir, release };
    }

    // Attempt safe dead-owner reclamation before sleeping
    if (tryClaimDeadLock()) {
      continue;
    }

    if (Date.now() >= deadline) {
      return { acquired: false, timedOut: true, lockDir, release: () => {} };
    }

    const jitterMs = 30 + (randomBytes(1)[0] % 45);
    await sleepInterruptible(jitterMs, signal);
  }
}

/**
 * Copy a single file using COPYFILE_FICLONE with safe fallback (never hardlinks).
 * Accepts an optional pre-fetched `stat` to avoid redundant `statSync(src)` calls.
 *
 * @param {string} src
 * @param {string} dest
 * @param {{ mode?: number | null, preserveTimestamps?: boolean, stat?: import('node:fs').Stats | null }} [options]
 */
export function copyFileFiclone(
  src,
  dest,
  { mode = null, preserveTimestamps = false, stat = null } = {},
) {
  try {
    copyFileSync(src, dest, fsConstants.COPYFILE_FICLONE);
  } catch (err) {
    const code = err?.code;
    if (
      code === 'EXDEV' ||
      code === 'ENOTSUP' ||
      code === 'EOPNOTSUPP' ||
      code === 'ENOSYS' ||
      code === 'EINVAL' ||
      code === 'EPERM'
    ) {
      copyFileSync(src, dest);
    } else {
      throw err;
    }
  }
  if (preserveTimestamps) {
    try {
      const st = stat || statSync(src);
      utimesSync(dest, st.atime, st.mtime);
    } catch {
      // ignore timestamp errors
    }
  }
  if (typeof mode === 'number') {
    chmodSync(dest, mode);
  }
}

/**
 * Recursively copy a directory tree using pure Node `COPYFILE_FICLONE` (copy fallback,
 * `preserveTimestamps`, zero hardlinks, rejecting symlinks).
 *
 * @param {string} srcDir
 * @param {string} destDir
 */
function cloneDirectoryNodeFiclone(srcDir, destDir) {
  mkdirSync(destDir, { recursive: true, mode: 0o700 });

  function walk(curSrc, curDest) {
    const entries = readdirSync(curSrc, { withFileTypes: true });
    for (const entry of entries) {
      const from = path.join(curSrc, entry.name);
      const to = path.join(curDest, entry.name);
      const lst = lstatSync(from);
      if (lst.isSymbolicLink()) {
        throw new Error(`Refusing symlink in WordPress baseline directory: ${from}`);
      }
      if (lst.isDirectory()) {
        mkdirSync(to, { recursive: true, mode: 0o700 });
        walk(from, to);
      } else if (lst.isFile()) {
        copyFileFiclone(from, to, { preserveTimestamps: true, stat: lst });
      } else {
        throw new Error(`Unexpected non-regular entry in WordPress baseline directory: ${from}`);
      }
    }
  }

  walk(srcDir, destDir);
  chmodSync(destDir, 0o700);
}

/**
 * Fast private per-run directory clone:
 * - On Linux: attempts native `cp -a --reflink=auto` (instant CoW reflinks where supported, fast copy otherwise).
 * - On macOS: attempts native `cp -c -p -R` (APFS clonefile).
 * - Always falls back cleanly to pure-Node `COPYFILE_FICLONE` copy with timestamp preservation and zero hardlinks.
 *
 * @param {string} srcDir
 * @param {string} destDir
 */
export function cloneDirectoryFast(srcDir, destDir) {
  mkdirSync(destDir, { recursive: true, mode: 0o700 });

  if (process.platform === 'linux') {
    try {
      execFileSync('cp', ['-a', '--reflink=auto', `${srcDir}${path.sep}.`, destDir], {
        stdio: 'ignore',
        timeout: 60_000,
      });
      chmodSync(destDir, 0o700);
      return;
    } catch {
      rmSync(destDir, { recursive: true, force: true });
      mkdirSync(destDir, { recursive: true, mode: 0o700 });
    }
  } else if (process.platform === 'darwin') {
    try {
      execFileSync('cp', ['-c', '-p', '-R', `${srcDir}${path.sep}.`, destDir], {
        stdio: 'ignore',
        timeout: 60_000,
      });
      chmodSync(destDir, 0o700);
      return;
    } catch {
      rmSync(destDir, { recursive: true, force: true });
      mkdirSync(destDir, { recursive: true, mode: 0o700 });
    }
  }

  cloneDirectoryNodeFiclone(srcDir, destDir);
}

/**
 * Capture a clean standalone SQLite snapshot from a quiescent database via `VACUUM INTO`
 * (never copying a live SQLite file directly).
 *
 * @param {string} sourceDbPath
 * @param {string} destDbPath
 */
export function captureQuiescentSqliteBackup(sourceDbPath, destDbPath) {
  if (!existsSync(sourceDbPath) || statSync(sourceDbPath).size === 0) {
    throw new Error(`Source SQLite database missing or empty at ${sourceDbPath}.`);
  }
  mkdirSync(path.dirname(destDbPath), { recursive: true, mode: 0o700 });
  rmSync(destDbPath, { force: true });

  const db = new DatabaseSync(sourceDbPath, { readOnly: true });
  try {
    const escapedDest = destDbPath.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escapedDest}'`);
  } finally {
    db.close();
  }
  chmodSync(destDbPath, 0o600);
}

/**
 * Sanitize and strictly verify a captured clean baseline SQLite database offline via `node:sqlite`.
 *
 * @param {string} dbPath
 * @param {{ allowedStockThemes?: Set<string> | null }} [options]
 * @returns {{ size: number, sha256: string, tableCount: number }}
 */
export function sanitizeAndVerifyBaselineDb(dbPath, { allowedStockThemes = null } = {}) {
  if (!existsSync(dbPath) || statSync(dbPath).size === 0) {
    throw new Error(`Baseline SQLite database missing or empty at ${dbPath}.`);
  }

  // Reject dirty DB if any WAL/SHM/journal sidecar exists
  const dirtySidecars = ['-wal', '-shm', '-journal']
    .map((suffix) => `${dbPath}${suffix}`)
    .filter((sidecar) => existsSync(sidecar));
  if (dirtySidecars.length > 0) {
    throw new Error(
      `Rejecting dirty baseline SQLite DB: journal/WAL sidecar(s) present: ${dirtySidecars.join(', ')}`,
    );
  }

  const db = new DatabaseSync(dbPath);
  try {
    const preIntegrity = db.prepare('PRAGMA integrity_check').all();
    if (preIntegrity.length !== 1 || preIntegrity[0].integrity_check !== 'ok') {
      throw new Error(`Baseline DB failed pre-sanitization integrity_check: ${JSON.stringify(preIntegrity)}`);
    }

    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => row.name),
    );
    for (const required of REQUIRED_CORE_TABLES) {
      if (!tables.has(required)) {
        throw new Error(`Baseline DB missing required WordPress core table "${required}".`);
      }
    }

    // Reject any unexpected active plugins BEFORE sanitization (clean seed must have zero active plugins)
    const preActivePlugins = db
      .prepare("SELECT option_value FROM wp_options WHERE option_name = 'active_plugins'")
      .get()?.option_value;
    if (
      preActivePlugins !== undefined &&
      preActivePlugins !== null &&
      preActivePlugins !== '' &&
      preActivePlugins !== 'a:0:{}'
    ) {
      throw new Error(`Unexpected active_plugins in baseline DB: ${JSON.stringify(preActivePlugins)}`);
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      // Purge default posts/pages/GUIDs/revisions/comments, orphan term relationships,
      // reset taxonomy counts, and clear privacy policy pointer BEFORE resetting sequences.
      db.exec('DELETE FROM wp_posts');
      db.exec('DELETE FROM wp_postmeta');
      db.exec('DELETE FROM wp_comments');
      db.exec('DELETE FROM wp_commentmeta');
      db.exec('DELETE FROM wp_term_relationships');
      db.exec('UPDATE wp_term_taxonomy SET count = 0');
      db.exec("DELETE FROM wp_options WHERE option_name = 'wp_page_for_privacy_policy'");

      if (tables.has('sqlite_sequence')) {
        db.exec(
          "DELETE FROM sqlite_sequence WHERE name IN ('wp_posts', 'wp_postmeta', 'wp_comments', 'wp_commentmeta')",
        );
      }

      // Purge transients
      db.exec("DELETE FROM wp_options WHERE option_name LIKE '_transient_%' OR option_name LIKE '_site_transient_%'");

      // Purge sessions, app passwords, user UI settings, activation keys; disable admin password
      db.exec(
        "DELETE FROM wp_usermeta WHERE meta_key IN ('session_tokens', '_application_passwords') OR meta_key LIKE 'wp_user-settings%'",
      );
      const disabledPass = `!disabled-baseline-${randomBytes(24).toString('hex')}`;
      db.prepare(
        "UPDATE wp_users SET user_pass = ?, user_activation_key = '', user_url = '', user_email = 'admin@gutendocs.invalid'",
      ).run(disabledPass);

      // Purge generated secret/salt/cron/rewrite/origin options
      const deleteOpt = db.prepare('DELETE FROM wp_options WHERE option_name = ?');
      for (const optName of SECRET_OPTION_NAMES) {
        deleteOpt.run(optName);
      }

      // Reset plugins, origins, admin email, tagline
      db.prepare("UPDATE wp_options SET option_value = 'a:0:{}' WHERE option_name = 'active_plugins'").run();
      db.prepare("UPDATE wp_options SET option_value = '' WHERE option_name IN ('siteurl', 'home')").run();
      db.prepare("UPDATE wp_options SET option_value = 'admin@gutendocs.invalid' WHERE option_name = 'admin_email'").run();
      db.prepare("UPDATE wp_options SET option_value = '' WHERE option_name = 'blogdescription'").run();

      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    db.exec('VACUUM');

    const postIntegrity = db.prepare('PRAGMA integrity_check').all();
    if (postIntegrity.length !== 1 || postIntegrity[0].integrity_check !== 'ok') {
      throw new Error(`Baseline DB failed post-VACUUM integrity_check: ${JSON.stringify(postIntegrity)}`);
    }

    for (const emptyTable of [
      'wp_posts',
      'wp_postmeta',
      'wp_comments',
      'wp_commentmeta',
      'wp_term_relationships',
    ]) {
      const count = db.prepare(`SELECT COUNT(*) AS n FROM ${emptyTable}`).get().n;
      if (count !== 0) {
        throw new Error(`Expected 0 rows in ${emptyTable} after sanitization, found ${count}.`);
      }
    }

    const nonZeroTerms = db.prepare('SELECT COUNT(*) AS n FROM wp_term_taxonomy WHERE count != 0').get().n;
    if (nonZeroTerms !== 0) {
      throw new Error(`Expected all wp_term_taxonomy.count = 0, found ${nonZeroTerms} non-zero row(s).`);
    }

    const privacyOpt = db
      .prepare("SELECT option_value FROM wp_options WHERE option_name = 'wp_page_for_privacy_policy'")
      .get();
    if (privacyOpt && String(privacyOpt.option_value || '').trim() !== '') {
      throw new Error(`Expected wp_page_for_privacy_policy cleared, got ${JSON.stringify(privacyOpt.option_value)}.`);
    }

    const activePlugins = db
      .prepare("SELECT option_value FROM wp_options WHERE option_name = 'active_plugins'")
      .get()?.option_value;
    if (activePlugins !== 'a:0:{}') {
      throw new Error(`Unexpected active_plugins in baseline DB: ${JSON.stringify(activePlugins)}`);
    }

    if (allowedStockThemes instanceof Set) {
      for (const optName of ['template', 'stylesheet']) {
        const val = db
          .prepare('SELECT option_value FROM wp_options WHERE option_name = ?')
          .get(optName)?.option_value;
        if (typeof val === 'string' && val.length > 0 && !allowedStockThemes.has(val)) {
          throw new Error(
            `Unexpected stock ${optName} "${val}" in baseline DB (not present in stock WordPress ZIP).`,
          );
        }
      }
    }

    const originQueries = [
      { table: 'wp_options', col: 'option_value' },
      { table: 'wp_users', col: 'user_url' },
      { table: 'wp_users', col: 'user_email' },
      { table: 'wp_usermeta', col: 'meta_value' },
    ];
    for (const { table, col } of originQueries) {
      for (const forbidden of FORBIDDEN_RESIDUAL_ORIGINS) {
        const hit = db
          .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE LOWER(CAST(${col} AS TEXT)) LIKE ?`)
          .get(`%${forbidden}%`).n;
        if (hit > 0) {
          throw new Error(`Residual origin "${forbidden}" found in baseline DB (${table}.${col}: ${hit}).`);
        }
      }
    }

    return {
      size: statSync(dbPath).size,
      sha256: sha256File(dbPath),
      tableCount: tables.size,
    };
  } finally {
    db.close();
  }
}

function isForbiddenRuntimeArtifactName(name) {
  const lower = name.toLowerCase();
  return (
    lower.endsWith('.log') ||
    lower.endsWith('.sqlite') ||
    lower.endsWith('.sqlite-journal') ||
    lower.endsWith('.sqlite-wal') ||
    lower.endsWith('.sqlite-shm')
  );
}

/**
 * Verify a WordPress root's hygiene and exact version in-place without copying files
 * (used when cache publication is bypassed due to storage errors or disk budget).
 *
 * @param {string} sourceWpRoot
 * @param {string} expectedWpVersion
 * @param {{ allowedStockThemes?: Set<string> | null, allowedStockPlugins?: Set<string> | null }} [options]
 * @returns {{ wpVersion: string }}
 */
export function verifyWpRootHygiene(
  sourceWpRoot,
  expectedWpVersion,
  {
    allowedStockThemes = null,
    allowedStockPlugins = null,
    stockZipManifest = null,
  } = {},
) {
  const effectiveThemes = stockZipManifest?.themes ?? allowedStockThemes;
  const effectivePlugins = stockZipManifest?.plugins ?? allowedStockPlugins;

  if (existsSync(path.join(sourceWpRoot, 'wp-content', 'database'))) {
    throw new Error('Rejecting baseline capture: forbidden wp-content/database directory inside WordPress root.');
  }
  if (existsSync(path.join(sourceWpRoot, 'wp-content', 'db.php'))) {
    throw new Error('Rejecting baseline capture: forbidden wp-content/db.php drop-in inside WordPress root.');
  }

  const skipRelPaths = new Set([
    'wp-config.php',
    'wp-content/debug.log',
    'wp-content/uploads',
    'wp-content/fonts',
    'wp-content/mu-plugins',
  ]);

  function walk(curSrc, relPrefix) {
    const entries = readdirSync(curSrc).sort();
    for (const name of entries) {
      const relPosix = relPrefix ? `${relPrefix}/${name}` : name;
      if (skipRelPaths.has(relPosix)) continue;
      const from = path.join(curSrc, name);
      const lst = lstatSync(from);
      if (lst.isSymbolicLink()) {
        throw new Error(`Rejecting symlink in baseline WordPress root: ${relPosix}`);
      }
      if (relPrefix === 'wp-content/plugins' && !isAllowedStockPlugin(name, effectivePlugins)) {
        throw new Error(`Unexpected plugin "${name}" found in baseline wp-content/plugins.`);
      }
      if (relPrefix === 'wp-content/themes' && !isAllowedStockTheme(name, effectiveThemes)) {
        throw new Error(`Unexpected theme "${name}" found in baseline wp-content/themes.`);
      }
      if (lst.isDirectory()) {
        if (stockZipManifest && isUnderStockExtensionTree(relPosix) && !stockZipManifest.dirs.has(relPosix)) {
          throw new Error(
            `Unexpected directory "${relPosix}" under baseline wp-content (not present in stock WordPress ZIP).`,
          );
        }
        walk(from, relPosix);
      } else if (lst.isFile()) {
        if (isForbiddenRuntimeArtifactName(name)) {
          throw new Error(`Unexpected runtime artifact in baseline WordPress root: ${relPosix}`);
        }
        if (stockZipManifest && isUnderStockExtensionTree(relPosix)) {
          const expected = stockZipManifest.files.get(relPosix);
          if (!expected) {
            throw new Error(
              `Unexpected file "${relPosix}" under baseline wp-content (not present in stock WordPress ZIP).`,
            );
          }
          if (lst.size !== expected.size) {
            throw new Error(
              `Modified stock file size for "${relPosix}" (got ${lst.size}, expected ${expected.size}).`,
            );
          }
          assertStockExtensionFileMatchesManifest(relPosix, readFileSync(from), stockZipManifest);
        }
      } else {
        throw new Error(`Unexpected non-regular filesystem entry in baseline WordPress root: ${relPosix}`);
      }
    }
  }

  walk(sourceWpRoot, '');

  const versionFile = path.join(sourceWpRoot, 'wp-includes', 'version.php');
  if (!existsSync(versionFile)) {
    throw new Error('Captured baseline WordPress root is missing wp-includes/version.php.');
  }
  const verMatch = /\$wp_version\s*=\s*['"]([^'"]+)['"]/.exec(readFileSync(versionFile, 'utf8'));
  if (!verMatch || verMatch[1] !== expectedWpVersion) {
    throw new Error(
      `Captured baseline WordPress version mismatch: got "${verMatch?.[1] ?? 'unknown'}", expected "${expectedWpVersion}".`,
    );
  }
  return { wpVersion: verMatch[1] };
}

/**
 * Copy a pristine WordPress root into `destWpRoot` (excluding generated `wp-config.php`, logs,
 * uploads, fonts, mu-plugins, and any webroot database files) while building a verified file
 * manifest, enforcing a running byte cap, and verifying strict hygiene.
 *
 * @param {string} sourceWpRoot
 * @param {string} destWpRoot
 * @param {string} expectedWpVersion
 * @param {{
 *   maxBytes?: number,
 *   allowedStockThemes?: Set<string> | null,
 *   allowedStockPlugins?: Set<string> | null,
 * }} [options]
 * @returns {{ wpVersion: string, files: Array<{ relPath: string, size: number, sha256: string }>, totalBytes: number }}
 */
export function copyAndVerifyPristineWpRoot(
  sourceWpRoot,
  destWpRoot,
  expectedWpVersion,
  {
    maxBytes = MAX_CACHE_TOTAL_BYTES,
    allowedStockThemes = null,
    allowedStockPlugins = null,
    stockZipManifest = null,
  } = {},
) {
  const effectiveThemes = stockZipManifest?.themes ?? allowedStockThemes;
  const effectivePlugins = stockZipManifest?.plugins ?? allowedStockPlugins;

  // Reject forbidden webroot database artifacts in source before copying
  if (existsSync(path.join(sourceWpRoot, 'wp-content', 'database'))) {
    throw new Error('Rejecting baseline capture: forbidden wp-content/database directory inside WordPress root.');
  }
  if (existsSync(path.join(sourceWpRoot, 'wp-content', 'db.php'))) {
    throw new Error('Rejecting baseline capture: forbidden wp-content/db.php drop-in inside WordPress root.');
  }

  mkdirSync(destWpRoot, { recursive: true, mode: 0o700 });

  const skipRelPaths = new Set([
    'wp-config.php',
    'wp-content/debug.log',
    'wp-content/uploads',
    'wp-content/fonts',
    'wp-content/mu-plugins',
  ]);

  const files = [];
  let totalBytes = 0;

  function walk(curSrc, relPrefix) {
    const entries = readdirSync(curSrc).sort();
    for (const name of entries) {
      const relPosix = relPrefix ? `${relPrefix}/${name}` : name;
      if (skipRelPaths.has(relPosix)) {
        continue;
      }

      const from = path.join(curSrc, name);
      const to = path.join(destWpRoot, ...relPosix.split('/'));
      const lst = lstatSync(from);

      if (lst.isSymbolicLink()) {
        throw new Error(`Rejecting symlink in baseline WordPress root: ${relPosix}`);
      }

      // Enforce stock-only plugins and themes (exact stock ZIP manifest when available)
      if (relPrefix === 'wp-content/plugins' && !isAllowedStockPlugin(name, effectivePlugins)) {
        throw new Error(`Unexpected plugin "${name}" found in baseline wp-content/plugins.`);
      }
      if (relPrefix === 'wp-content/themes' && !isAllowedStockTheme(name, effectiveThemes)) {
        throw new Error(`Unexpected theme "${name}" found in baseline wp-content/themes.`);
      }

      if (lst.isDirectory()) {
        if (stockZipManifest && isUnderStockExtensionTree(relPosix) && !stockZipManifest.dirs.has(relPosix)) {
          throw new Error(
            `Unexpected directory "${relPosix}" under baseline wp-content (not present in stock WordPress ZIP).`,
          );
        }
        mkdirSync(to, { recursive: true, mode: 0o700 });
        walk(from, relPosix);
      } else if (lst.isFile()) {
        if (isForbiddenRuntimeArtifactName(name)) {
          throw new Error(`Unexpected runtime artifact in baseline WordPress root: ${relPosix}`);
        }
        if (stockZipManifest && isUnderStockExtensionTree(relPosix)) {
          const expected = stockZipManifest.files.get(relPosix);
          if (!expected) {
            throw new Error(
              `Unexpected file "${relPosix}" under baseline wp-content (not present in stock WordPress ZIP).`,
            );
          }
          if (lst.size !== expected.size) {
            throw new Error(
              `Modified stock file size for "${relPosix}" (got ${lst.size}, expected ${expected.size}).`,
            );
          }
        }
        if (Number.isFinite(maxBytes) && totalBytes + lst.size > maxBytes) {
          const oversizedErr = new Error(
            `Baseline WordPress root exceeds max cache byte budget (${totalBytes + lst.size} > ${maxBytes}).`,
          );
          oversizedErr.code = 'ERR_BASELINE_OVERSIZED';
          oversizedErr.totalBytes = totalBytes + lst.size;
          throw oversizedErr;
        }
        // Read & hash source buffer once while copying with CoW reflink + reused stat timestamps
        const buf = readFileSync(from);
        if (stockZipManifest && isUnderStockExtensionTree(relPosix)) {
          assertStockExtensionFileMatchesManifest(relPosix, buf, stockZipManifest);
        }
        if (Number.isFinite(maxBytes) && totalBytes + buf.length > maxBytes) {
          const oversizedErr = new Error(
            `Baseline WordPress root exceeds max cache byte budget (${totalBytes + buf.length} > ${maxBytes}).`,
          );
          oversizedErr.code = 'ERR_BASELINE_OVERSIZED';
          oversizedErr.totalBytes = totalBytes + buf.length;
          throw oversizedErr;
        }
        copyFileFiclone(from, to, { preserveTimestamps: true, stat: lst });
        totalBytes += buf.length;
        files.push({
          relPath: relPosix,
          size: buf.length,
          sha256: sha256Buffer(buf),
        });
      } else {
        throw new Error(`Unexpected non-regular filesystem entry in baseline WordPress root: ${relPosix}`);
      }
    }
  }

  walk(sourceWpRoot, '');

  const versionFile = path.join(destWpRoot, 'wp-includes', 'version.php');
  if (!existsSync(versionFile)) {
    throw new Error('Captured baseline WordPress root is missing wp-includes/version.php.');
  }
  const verMatch = /\$wp_version\s*=\s*['"]([^'"]+)['"]/.exec(readFileSync(versionFile, 'utf8'));
  if (!verMatch || verMatch[1] !== expectedWpVersion) {
    throw new Error(
      `Captured baseline WordPress version mismatch: got "${verMatch?.[1] ?? 'unknown'}", expected "${expectedWpVersion}".`,
    );
  }

  return { wpVersion: verMatch[1], files, totalBytes };
}

/**
 * Patch a private per-run `wp-config.php` (mode 0600) from `wp-config-sample.php`,
 * preserving stock `DB_NAME` (`database_name_here`) and generating 8 fresh cryptographically
 * random WordPress auth keys and salts.
 *
 * @param {string} wpRootDir
 */
export function patchPrivateWpConfig(wpRootDir) {
  const samplePath = path.join(wpRootDir, 'wp-config-sample.php');
  const configPath = path.join(wpRootDir, 'wp-config.php');
  if (!existsSync(samplePath)) {
    throw new Error(`Missing wp-config-sample.php in ${wpRootDir}.`);
  }

  let content = readFileSync(samplePath, 'utf8');
  for (const name of WP_SALT_CONSTANTS) {
    const secret = randomBytes(48).toString('base64url');
    const re = new RegExp(`define\\(\\s*'${name}'\\s*,\\s*'[^']*'\\s*\\);`);
    if (!re.test(content)) {
      throw new Error(`Could not locate ${name} definition in ${samplePath}.`);
    }
    content = content.replace(re, `define( '${name}', '${secret}' );`);
  }

  writeFileSync(configPath, content, { encoding: 'utf8', mode: 0o600 });
  chmodSync(configPath, 0o600);
}

/**
 * Patch a private per-run SQLite database before the first WordPress request:
 * sets raw `siteurl` and `home` to `siteUrl` and replaces the admin password with a unique
 * per-run unusable random token.
 *
 * @param {string} dbPath
 * @param {string} siteUrl
 */
export function patchPrivateSqliteDb(dbPath, siteUrl) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const updateOpt = db.prepare('UPDATE wp_options SET option_value = ? WHERE option_name = ?');
      const rSiteUrl = updateOpt.run(siteUrl, 'siteurl');
      const rHome = updateOpt.run(siteUrl, 'home');
      if (rSiteUrl.changes === 0) {
        db.prepare("INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('siteurl', ?, 'yes')").run(
          siteUrl,
        );
      }
      if (rHome.changes === 0) {
        db.prepare("INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('home', ?, 'yes')").run(
          siteUrl,
        );
      }

      const unusablePassword = `!disabled-session-${randomBytes(24).toString('hex')}`;
      const rUsers = db
        .prepare("UPDATE wp_users SET user_pass = ?, user_activation_key = ''")
        .run(unusablePassword);
      if (rUsers.changes < 1) {
        throw new Error(`Expected at least one administrator row in wp_users (${dbPath}).`);
      }

      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  } finally {
    db.close();
  }
}

function isValidManifestRelPath(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0) return false;
  if (relPath.includes('\0') || relPath.includes('\\')) return false;
  if (relPath.startsWith('/') || relPath.endsWith('/')) return false;
  const segments = relPath.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') return false;
  }
  return true;
}

function isDestStorageErrorCode(code) {
  return typeof code === 'string' && DEST_STORAGE_ERROR_CODES.has(code);
}

function tagDestStorageError(err) {
  if (err && typeof err === 'object') {
    if (
      isDestStorageErrorCode(err.code) ||
      (err.code === 'ERR_SQLITE_ERROR' &&
        (err.errcode === 13 || /disk is full/i.test(String(err.message || ''))))
    ) {
      err.isDestStorageError = true;
    }
  }
  return err;
}

function findExistingProbeFile(srcDir) {
  const preferred = [
    path.join(srcDir, 'manifest.json'),
    path.join(srcDir, 'db', 'site.sqlite'),
    path.join(srcDir, 'wordpress', 'wp-includes', 'version.php'),
  ];
  for (const candidate of preferred) {
    try {
      const lst = lstatSync(candidate);
      if (lst.isFile() && !lst.isSymbolicLink() && lst.size > 0) {
        return candidate;
      }
    } catch {
      // try next candidate
    }
  }
  try {
    for (const name of readdirSync(srcDir)) {
      const candidate = path.join(srcDir, name);
      try {
        const lst = lstatSync(candidate);
        if (lst.isFile() && !lst.isSymbolicLink() && lst.size > 0) {
          return candidate;
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Probe whether true copy-on-write reflinks (`COPYFILE_FICLONE_FORCE`) are supported between
 * `srcDir` and `destDir` without modifying existing cache files in `srcDir`.
 *
 * @param {string} srcDir
 * @param {string} destDir
 * @returns {boolean}
 */
export function supportsFiclone(srcDir, destDir) {
  let probeSrc = findExistingProbeFile(srcDir);
  let createdTempSrc = false;
  const suffix = `${process.pid}-${randomBytes(6).toString('hex')}`;
  const probeDest = path.join(destDir, `.ficlone-probe-${suffix}`);

  try {
    if (!probeSrc) {
      probeSrc = path.join(srcDir, `.ficlone-src-${suffix}`);
      writeFileSync(probeSrc, '1', { mode: 0o600 });
      createdTempSrc = true;
    }
    copyFileSync(probeSrc, probeDest, fsConstants.COPYFILE_FICLONE_FORCE);
    return true;
  } catch {
    return false;
  } finally {
    try {
      rmSync(probeDest, { force: true });
    } catch {
      // ignore
    }
    if (createdTempSrc && probeSrc) {
      try {
        rmSync(probeSrc, { force: true });
      } catch {
        // ignore
      }
    }
  }
}

function validateBaselineManifestAndDb(entryDir, expectedKey, expectedWpVersion) {
  const manifestPath = path.join(entryDir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    return { ok: false, reason: 'missing manifest.json' };
  }
  const manifest = readJsonSafe(manifestPath);
  if (!manifest || typeof manifest !== 'object') {
    return { ok: false, reason: 'corrupt manifest.json' };
  }
  if (
    manifest.schemaVersion !== BASELINE_SCHEMA_VERSION ||
    manifest.key !== expectedKey ||
    manifest.wpVersion !== expectedWpVersion ||
    manifest.phpVersion !== BASELINE_PHP_VERSION ||
    !Array.isArray(manifest.files) ||
    manifest.files.length === 0 ||
    !manifest.db ||
    manifest.db.relPath !== 'db/site.sqlite' ||
    !Number.isInteger(manifest.db.size) ||
    manifest.db.size <= 0 ||
    typeof manifest.db.sha256 !== 'string' ||
    !SHA256_HEX_RE.test(manifest.db.sha256)
  ) {
    return { ok: false, reason: 'manifest metadata mismatch' };
  }

  const wpRootDir = path.join(entryDir, 'wordpress');
  const dbPath = path.join(entryDir, 'db', 'site.sqlite');
  if (!existsSync(wpRootDir) || !existsSync(dbPath)) {
    return { ok: false, reason: 'missing wordpress/ or db/site.sqlite' };
  }

  try {
    const wpRootStat = lstatSync(wpRootDir);
    if (!wpRootStat.isDirectory() || wpRootStat.isSymbolicLink()) {
      return { ok: false, reason: 'wordpress entry is not a regular directory' };
    }
  } catch (err) {
    return { ok: false, reason: `wordpress stat error: ${err.message}` };
  }

  // Reject any DB sidecar files
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (existsSync(`${dbPath}${suffix}`)) {
      return { ok: false, reason: `unexpected DB sidecar ${suffix}` };
    }
  }

  // Verify DB size, SHA-256, core WordPress schema tables, and SQLite integrity
  let dbBuf;
  let dbStat;
  try {
    dbStat = lstatSync(dbPath);
    if (!dbStat.isFile() || dbStat.isSymbolicLink() || dbStat.size !== manifest.db.size) {
      return { ok: false, reason: 'DB size mismatch' };
    }
    dbBuf = readFileSync(dbPath);
    if (dbBuf.length !== manifest.db.size) {
      return { ok: false, reason: 'DB size mismatch' };
    }
    if (sha256Buffer(dbBuf) !== manifest.db.sha256) {
      return { ok: false, reason: 'DB sha256 mismatch' };
    }
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const check = db.prepare('PRAGMA integrity_check').all();
      if (check.length !== 1 || check[0].integrity_check !== 'ok') {
        return { ok: false, reason: 'DB integrity_check failed' };
      }
      const tables = new Set(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all()
          .map((row) => row.name),
      );
      for (const requiredTable of REQUIRED_CORE_TABLES) {
        if (!tables.has(requiredTable)) {
          return { ok: false, reason: `DB missing required table ${requiredTable}` };
        }
      }
    } finally {
      db.close();
    }
  } catch (err) {
    return { ok: false, reason: `DB verification error: ${err.message}` };
  }

  // Verify WordPress root manifest paths, sizes, hashes, and required core files
  const expectedByRel = new Map();
  for (const f of manifest.files) {
    if (
      !f ||
      !isValidManifestRelPath(f.relPath) ||
      !Number.isInteger(f.size) ||
      f.size < 0 ||
      typeof f.sha256 !== 'string' ||
      !SHA256_HEX_RE.test(f.sha256)
    ) {
      return { ok: false, reason: 'invalid manifest file entry' };
    }
    if (expectedByRel.has(f.relPath)) {
      return { ok: false, reason: `duplicate manifest relPath ${f.relPath}` };
    }
    expectedByRel.set(f.relPath, f);
  }

  if (!expectedByRel.has('wp-includes/version.php') || !expectedByRel.has('wp-config-sample.php')) {
    return { ok: false, reason: 'manifest missing required WordPress core files' };
  }

  return { ok: true, manifest, expectedByRel, wpRootDir, dbPath, dbBuf, dbStat };
}

/**
 * Verify a cached baseline entry against its manifest, file checksums, hygiene rules,
 * required core tables, and SQLite `PRAGMA integrity_check`.
 *
 * @param {string} entryDir
 * @param {string} expectedKey
 * @param {string} expectedWpVersion
 * @returns {{ ok: boolean, reason?: string, manifest?: object }}
 */
export function verifyBaselineEntry(entryDir, expectedKey, expectedWpVersion) {
  const pre = validateBaselineManifestAndDb(entryDir, expectedKey, expectedWpVersion);
  if (!pre.ok) {
    return pre;
  }

  const { manifest, expectedByRel, wpRootDir } = pre;
  let seenCount = 0;
  try {
    function walkVerify(curDir, relPrefix) {
      for (const name of readdirSync(curDir)) {
        const relPosix = relPrefix ? `${relPrefix}/${name}` : name;
        const full = path.join(curDir, name);
        const lst = lstatSync(full);
        if (lst.isSymbolicLink()) {
          throw new Error(`unexpected symlink ${relPosix}`);
        }
        if (lst.isDirectory()) {
          if (relPosix === 'wp-content/database' || relPosix === 'wp-content/uploads') {
            throw new Error(`forbidden directory ${relPosix}`);
          }
          walkVerify(full, relPosix);
        } else if (lst.isFile()) {
          const expected = expectedByRel.get(relPosix);
          if (!expected) {
            throw new Error(`unexpected extra file ${relPosix}`);
          }
          if (lst.size !== expected.size) {
            throw new Error(`file size mismatch ${relPosix}`);
          }
          if (sha256File(full) !== expected.sha256) {
            throw new Error(`file sha256 mismatch ${relPosix}`);
          }
          seenCount += 1;
        } else {
          throw new Error(`non-regular entry ${relPosix}`);
        }
      }
    }
    walkVerify(wpRootDir, '');
  } catch (err) {
    return { ok: false, reason: err.message };
  }

  if (seenCount !== expectedByRel.size) {
    return { ok: false, reason: `missing files (${seenCount}/${expectedByRel.size})` };
  }

  return { ok: true, manifest };
}

/**
 * Quarantine and remove a corrupt or incomplete cached baseline entry safely.
 *
 * @param {string} cacheBaseDir
 * @param {string} entryDir
 * @param {string} key
 */
export function quarantineBaselineEntry(cacheBaseDir, entryDir, key) {
  if (!existsSync(entryDir)) return;
  const quarantineDir = path.join(
    cacheBaseDir,
    `.quarantine-${key}-${process.pid}-${randomBytes(4).toString('hex')}`,
  );
  try {
    renameSync(entryDir, quarantineDir);
    rmSync(quarantineDir, { recursive: true, force: true });
  } catch {
    try {
      rmSync(entryDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

function measureDirBytesSafe(dirPath) {
  let total = 0;
  function walk(cur) {
    let entries;
    try {
      entries = readdirSync(cur);
    } catch {
      return;
    }
    for (const name of entries) {
      const full = path.join(cur, name);
      try {
        const lst = lstatSync(full);
        if (lst.isDirectory()) walk(full);
        else if (lst.isFile()) total += lst.size;
      } catch {
        // ignore races
      }
    }
  }
  walk(dirPath);
  return total;
}

function isKeyCurrentlyLocked(cacheBaseDir, key) {
  const lockDir = path.join(cacheBaseDir, '.locks', `${key}.lock`);
  if (!existsSync(lockDir)) return false;
  const owner = readJsonSafe(path.join(lockDir, 'owner.json'));
  if (!owner) {
    try {
      return Date.now() - statSync(lockDir).mtimeMs < 5_000;
    } catch {
      return false;
    }
  }
  return !isOwnerConfirmedDead(owner);
}

/**
 * Sweep abandoned staging/quarantine directories and enforce bounded cache growth:
 * `<= MAX_CACHED_BASELINES` (2) versions AND `<= MAX_CACHE_TOTAL_BYTES` (512 MiB total).
 * Serialized across keys with the store-level atomic lock.
 *
 * @param {string} cacheBaseDir
 * @param {{
 *   preserveKey?: string | null,
 *   replacingKey?: string | null,
 *   maxVersions?: number,
 *   maxTotalBytes?: number,
 *   _holdingStoreLock?: boolean,
 * }} [options]
 * @returns {{ liveCount: number, totalBytes: number, activeStagingBytes: number, fitsBudget: boolean }}
 */
export function enforceBaselineDiskBudget(
  cacheBaseDir,
  {
    preserveKey = null,
    replacingKey = null,
    maxVersions = MAX_CACHED_BASELINES,
    maxTotalBytes = MAX_CACHE_TOTAL_BYTES,
    _holdingStoreLock = false,
  } = {},
) {
  if (!existsSync(cacheBaseDir)) {
    return { liveCount: 0, totalBytes: 0, activeStagingBytes: 0, fitsBudget: true };
  }

  let storeLock = null;
  if (!_holdingStoreLock) {
    try {
      storeLock = acquireStoreLockSync(cacheBaseDir, { timeoutMs: 5_000 });
    } catch {
      storeLock = null;
    }
  }

  try {
    let names;
    try {
      names = readdirSync(cacheBaseDir);
    } catch {
      return { liveCount: 0, totalBytes: 0, activeStagingBytes: 0, fitsBudget: false };
    }

    // 1. Sweep abandoned staging and quarantine directories (dead PID or >10 minutes old)
    const abandonedRe = /^\.(?:staging|quarantine)-.+-(\d+)-[a-f0-9]+$/;
    for (const name of names) {
      if (!name.startsWith('.staging-') && !name.startsWith('.quarantine-')) continue;
      const full = path.join(cacheBaseDir, name);
      const match = abandonedRe.exec(name);
      let canRemove = false;
      if (match) {
        canRemove = isPidConfirmedDead(Number(match[1]));
      }
      if (!canRemove) {
        try {
          if (Date.now() - statSync(full).mtimeMs > 10 * 60 * 1000) {
            canRemove = true;
          }
        } catch {
          // ignore
        }
      }
      if (canRemove) {
        try {
          rmSync(full, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }

    // 2. Collect live baseline entries + active staging byte overhead
    const liveEntries = [];
    let activeStagingBytes = 0;

    try {
      names = readdirSync(cacheBaseDir);
    } catch {
      return { liveCount: 0, totalBytes: 0, activeStagingBytes: 0, fitsBudget: false };
    }

    for (const name of names) {
      const full = path.join(cacheBaseDir, name);
      if (name === '.locks') continue;
      if (name.startsWith('.staging-') || name.startsWith('.quarantine-')) {
        activeStagingBytes += measureDirBytesSafe(full);
        continue;
      }
      if (name.startsWith('.')) continue;
      if (replacingKey && name === replacingKey) {
        // About to be replaced atomically by caller's stagingDir; avoid double-counting its bytes/slot
        continue;
      }
      try {
        const st = lstatSync(full);
        if (!st.isDirectory()) continue;
        const manifest = readJsonSafe(path.join(full, 'manifest.json'));
        const bytes =
          typeof manifest?.totalBytes === 'number' && manifest.totalBytes > 0
            ? manifest.totalBytes
            : measureDirBytesSafe(full);
        liveEntries.push({
          key: name,
          dir: full,
          bytes,
          mtimeMs: st.mtimeMs,
          locked: name === preserveKey || isKeyCurrentlyLocked(cacheBaseDir, name),
        });
      } catch {
        // ignore race
      }
    }

    // Sort oldest first for LRU eviction
    liveEntries.sort((a, b) => a.mtimeMs - b.mtimeMs);

    let totalBytes = activeStagingBytes + liveEntries.reduce((acc, e) => acc + e.bytes, 0);
    let remainingCount = liveEntries.length;

    for (const entry of liveEntries) {
      if (remainingCount <= maxVersions && totalBytes <= maxTotalBytes) {
        break;
      }
      if (entry.locked) {
        continue;
      }
      try {
        rmSync(entry.dir, { recursive: true, force: true });
        totalBytes -= entry.bytes;
        remainingCount -= 1;
      } catch {
        // ignore
      }
    }

    return {
      liveCount: remainingCount,
      totalBytes,
      activeStagingBytes,
      fitsBudget: remainingCount <= maxVersions && totalBytes <= maxTotalBytes,
    };
  } finally {
    storeLock?.release?.();
  }
}

/**
 * Stage, sanitize, verify, and atomically publish a clean baseline entry from a paused
 * cold-capture Playground session into `cacheBaseDir/<key>`.
 * Caller must already hold the per-key lock.
 *
 * @param {{
 *   cacheBaseDir: string,
 *   key: string,
 *   wpVersion: string,
 *   sourceWpRootDir: string,
 *   sourceDbPath: string,
 *   maxVersions?: number,
 *   maxTotalBytes?: number,
 * }} options
 * @returns {{
 *   published: boolean,
 *   reason?: string,
 *   entryDir?: string,
 *   sanitizedDbPath: string | null,
 *   totalBytes?: number,
 * }}
 */
export function stageAndPublishBaseline({
  cacheBaseDir,
  key,
  wpVersion,
  sourceWpRootDir,
  sourceDbPath,
  maxVersions = MAX_CACHED_BASELINES,
  maxTotalBytes = MAX_CACHE_TOTAL_BYTES,
  allowedStockThemes = null,
  allowedStockPlugins = null,
  stockZipManifest = null,
}) {
  const effectiveThemes = stockZipManifest?.themes ?? allowedStockThemes;
  mkdirSync(cacheBaseDir, { recursive: true, mode: 0o700 });

  // Pre-copy reservation/eviction under the store lock BEFORE copying files into staging
  const preLock = acquireStoreLockSync(cacheBaseDir, { timeoutMs: 5_000 });
  if (preLock.acquired) {
    try {
      enforceBaselineDiskBudget(cacheBaseDir, {
        preserveKey: key,
        replacingKey: key,
        maxVersions: Math.max(0, maxVersions - 1),
        maxTotalBytes,
        _holdingStoreLock: true,
      });
    } finally {
      preLock.release();
    }
  }

  const stagingDir = path.join(
    cacheBaseDir,
    `.staging-${key}-${process.pid}-${randomBytes(6).toString('hex')}`,
  );
  mkdirSync(stagingDir, { recursive: true, mode: 0o700 });

  const stagedWpRoot = path.join(stagingDir, 'wordpress');
  const stagedDbDir = path.join(stagingDir, 'db');
  const stagedDbPath = path.join(stagedDbDir, 'site.sqlite');
  mkdirSync(stagedDbDir, { recursive: true, mode: 0o700 });

  let keepStaging = false;
  try {
    // 1. Capture quiescent DB via VACUUM INTO + sanitize & verify offline
    captureQuiescentSqliteBackup(sourceDbPath, stagedDbPath);
    const dbInfo = sanitizeAndVerifyBaselineDb(stagedDbPath, { allowedStockThemes: effectiveThemes });
    if (dbInfo.size > maxTotalBytes) {
      return {
        published: false,
        reason: 'oversized',
        sanitizedDbPath: null,
        totalBytes: dbInfo.size,
      };
    }

    // 2. Copy pristine WP root with running byte cap (rejects oversized before writing more)
    let wpInfo;
    try {
      wpInfo = copyAndVerifyPristineWpRoot(sourceWpRootDir, stagedWpRoot, wpVersion, {
        maxBytes: Math.max(0, maxTotalBytes - dbInfo.size),
        allowedStockThemes,
        allowedStockPlugins,
        stockZipManifest,
      });
    } catch (copyErr) {
      if (copyErr?.code === 'ERR_BASELINE_OVERSIZED') {
        return {
          published: false,
          reason: 'oversized',
          sanitizedDbPath: null,
          totalBytes: (copyErr.totalBytes ?? 0) + dbInfo.size,
        };
      }
      throw copyErr;
    }

    const totalBytes = wpInfo.totalBytes + dbInfo.size;
    if (totalBytes > maxTotalBytes) {
      return {
        published: false,
        reason: 'oversized',
        sanitizedDbPath: null,
        totalBytes,
      };
    }

    // 3. Write manifest.json LAST before atomic rename
    const manifest = {
      schemaVersion: BASELINE_SCHEMA_VERSION,
      key,
      wpVersion: wpInfo.wpVersion,
      phpVersion: BASELINE_PHP_VERSION,
      createdAt: new Date().toISOString(),
      totalBytes,
      db: {
        relPath: 'db/site.sqlite',
        size: dbInfo.size,
        sha256: dbInfo.sha256,
      },
      files: wpInfo.files,
    };
    writeFileSync(path.join(stagingDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });

    // 4. Serialize cross-key eviction and atomic admission under the store lock.
    //    `stagingDir` is already accounted for in `activeStagingBytes` (no double-counting).
    const publishLock = acquireStoreLockSync(cacheBaseDir, { timeoutMs: 5_000 });
    if (!publishLock.acquired) {
      return {
        published: false,
        reason: 'store_lock_timeout',
        sanitizedDbPath: null,
        totalBytes,
      };
    }
    try {
      const budget = enforceBaselineDiskBudget(cacheBaseDir, {
        preserveKey: key,
        replacingKey: key,
        maxVersions: Math.max(0, maxVersions - 1),
        maxTotalBytes,
        _holdingStoreLock: true,
      });

      if (!budget.fitsBudget) {
        // Locked/in-use entries prevent fitting within maxTotalBytes/maxVersions — bypass cleanly
        return {
          published: false,
          reason: 'budget_locked',
          sanitizedDbPath: null,
          totalBytes,
        };
      }

      const targetDir = path.join(cacheBaseDir, key);
      if (existsSync(targetDir)) {
        quarantineBaselineEntry(cacheBaseDir, targetDir, key);
      }
      renameSync(stagingDir, targetDir);
      keepStaging = true;

      return {
        published: true,
        entryDir: targetDir,
        sanitizedDbPath: path.join(targetDir, 'db', 'site.sqlite'),
        totalBytes,
      };
    } finally {
      publishLock.release();
    }
  } finally {
    if (!keepStaging) {
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Restore a validated cached baseline entry into private `0700` per-run directories inside
 * `sessionDir`, generating fresh 8 WP salts and setting per-run `home`/`siteurl` + unique
 * unusable admin password. Never writes back to the cache entry.
 *
 * @param {{
 *   entryDir: string,
 *   sessionDir: string,
 *   siteUrl: string,
 * }} options
 * @returns {{ wpRootDir: string, dbDir: string, dbPath: string }}
 */
export function restoreBaselineToSession({ entryDir, sessionDir, siteUrl }) {
  const cachedWpRoot = path.join(entryDir, 'wordpress');
  const cachedDbPath = path.join(entryDir, 'db', 'site.sqlite');

  const wpRootDir = path.join(sessionDir, 'wordpress');
  const dbDir = path.join(sessionDir, 'db');
  const dbPath = path.join(dbDir, 'site.sqlite');
  mkdirSync(dbDir, { recursive: true, mode: 0o700 });

  cloneDirectoryFast(cachedWpRoot, wpRootDir);
  copyFileFiclone(cachedDbPath, dbPath, { mode: 0o600 });

  patchPrivateWpConfig(wpRootDir);
  patchPrivateSqliteDb(dbPath, siteUrl);

  // Touch entry directory mtime for LRU eviction ordering (does not alter cached files)
  try {
    const now = new Date();
    utimesSync(entryDir, now, now);
  } catch {
    // ignore
  }

  return { wpRootDir, dbDir, dbPath };
}

function writeAllSync(fd, buf, offset, length) {
  let written = 0;
  while (written < length) {
    try {
      const n = writeSync(fd, buf, offset + written, length - written);
      if (n <= 0) {
        const err = new Error('Short write while restoring baseline file.');
        err.code = 'ENOSPC';
        err.isDestStorageError = true;
        throw err;
      }
      written += n;
    } catch (err) {
      throw tagDestStorageError(err);
    }
  }
}

function writeBufferExclusive(destPath, buf, mode, stat = null) {
  const createFlags =
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY;
  let fd = -1;
  try {
    try {
      fd = openSync(destPath, createFlags, mode);
    } catch (err) {
      throw tagDestStorageError(err);
    }
    if (buf.length > 0) {
      writeAllSync(fd, buf, 0, buf.length);
    }
    try {
      fchmodSync(fd, mode);
    } catch {
      // ignore on platforms without fchmod semantics
    }
    if (stat) {
      try {
        futimesSync(fd, stat.atime, stat.mtime);
      } catch {
        // ignore timestamp preservation failure
      }
    }
  } finally {
    if (fd !== -1) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Single-pass fused verify-and-copy of `sourceWpRoot` into an exclusive private `destWpRoot`.
 * Reads every source file once through a bounded reusable 256 KiB slab, computing SHA-256 while
 * writing identical bytes to exclusive `O_CREAT | O_EXCL | O_WRONLY` files with preserved mode
 * and `atime`/`mtime` via `futimesSync` (zero hardlinks, zero shared writes).
 */
function fusedVerifyAndCopyWpRoot(sourceWpRoot, destWpRoot, expectedByRel) {
  try {
    mkdirSync(destWpRoot, { recursive: true, mode: 0o700 });
    chmodSync(destWpRoot, 0o700);
  } catch (err) {
    throw tagDestStorageError(err);
  }

  const readFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0);
  const createFlags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY;
  const slab = Buffer.allocUnsafe(FUSED_COPY_CHUNK_BYTES);
  let seenCount = 0;

  function walk(curSrc, curDest, relPrefix) {
    const entries = readdirSync(curSrc, { withFileTypes: true });
    for (const entry of entries) {
      const name = entry.name;
      const relPosix = relPrefix ? `${relPrefix}/${name}` : name;
      const from = path.join(curSrc, name);
      const to = path.join(curDest, name);

      if (entry.isSymbolicLink()) {
        throw new Error(`unexpected symlink ${relPosix}`);
      }

      if (entry.isDirectory()) {
        if (relPosix === 'wp-content/database' || relPosix === 'wp-content/uploads') {
          throw new Error(`forbidden directory ${relPosix}`);
        }
        try {
          mkdirSync(to, { mode: 0o700 });
          chmodSync(to, 0o700);
        } catch (err) {
          throw tagDestStorageError(err);
        }
        walk(from, to, relPosix);
        continue;
      }

      if (!entry.isFile()) {
        // Double-check via lstatSync on filesystems where Dirent d_type is DT_UNKNOWN
        const lst = lstatSync(from);
        if (lst.isSymbolicLink()) {
          throw new Error(`unexpected symlink ${relPosix}`);
        }
        if (lst.isDirectory()) {
          if (relPosix === 'wp-content/database' || relPosix === 'wp-content/uploads') {
            throw new Error(`forbidden directory ${relPosix}`);
          }
          try {
            mkdirSync(to, { mode: 0o700 });
            chmodSync(to, 0o700);
          } catch (err) {
            throw tagDestStorageError(err);
          }
          walk(from, to, relPosix);
          continue;
        }
        if (!lst.isFile()) {
          throw new Error(`non-regular entry ${relPosix}`);
        }
      }

      const expected = expectedByRel.get(relPosix);
      if (!expected) {
        throw new Error(`unexpected extra file ${relPosix}`);
      }

      let srcFd = -1;
      let destFd = -1;
      try {
        try {
          srcFd = openSync(from, readFlags);
        } catch (openErr) {
          if (openErr?.code === 'ELOOP') {
            throw new Error(`unexpected symlink ${relPosix}`);
          }
          throw openErr;
        }
        const srcStat = fstatSync(srcFd);
        if (!srcStat.isFile()) {
          throw new Error(`non-regular entry ${relPosix}`);
        }
        if (srcStat.size !== expected.size) {
          throw new Error(`file size mismatch ${relPosix}`);
        }

        // Preserve user execute bit within strict private 0600/0700 permissions
        const createMode = srcStat.mode & 0o100 ? 0o700 : 0o600;
        try {
          destFd = openSync(to, createFlags, createMode);
        } catch (err) {
          throw tagDestStorageError(err);
        }

        const hash = createHash('sha256');
        let totalRead = 0;
        while (true) {
          const bytesRead = readSync(srcFd, slab, 0, slab.length, null);
          if (bytesRead === 0) break;
          totalRead += bytesRead;
          if (totalRead > expected.size) {
            throw new Error(`file size mismatch ${relPosix}`);
          }
          const chunk = bytesRead === slab.length ? slab : slab.subarray(0, bytesRead);
          hash.update(chunk);
          writeAllSync(destFd, slab, 0, bytesRead);
        }

        if (totalRead !== expected.size) {
          throw new Error(`file size mismatch ${relPosix}`);
        }
        if (hash.digest('hex') !== expected.sha256) {
          throw new Error(`file sha256 mismatch ${relPosix}`);
        }

        try {
          fchmodSync(destFd, createMode);
        } catch {
          // ignore on platforms without fchmod semantics
        }
        try {
          futimesSync(destFd, srcStat.atime, srcStat.mtime);
        } catch {
          // ignore timestamp errors
        }
      } finally {
        if (destFd !== -1) {
          try {
            closeSync(destFd);
          } catch {
            // ignore
          }
        }
        if (srcFd !== -1) {
          try {
            closeSync(srcFd);
          } catch {
            // ignore
          }
        }
      }

      seenCount += 1;
    }
  }

  walk(sourceWpRoot, destWpRoot, '');

  if (seenCount !== expectedByRel.size) {
    throw new Error(`missing files (${seenCount}/${expectedByRel.size})`);
  }
}

/**
 * Verify a cached baseline entry and restore it into private `0700` per-run directories inside
 * `sessionDir`, choosing automatically between:
 * - CoW reflink path (`verifyBaselineEntry` + native `cp` reflink) when `supportsFiclone()` is true, or
 * - Single-pass fused verify-and-copy walk on non-CoW filesystems (e.g. ext4), reading each file once
 *   while hashing and writing to exclusive private files with preserved timestamps.
 *
 * Always discards partial `sessionDir/wordpress` and `sessionDir/db` on ANY failure before returning,
 * and tags destination storage errors (`ENOSPC`/`EDQUOT`/`EROFS`/`EACCES`/`EPERM`) with
 * `isDestStorageError: true` so callers never falsely quarantine a healthy cache entry.
 *
 * @param {{
 *   entryDir: string,
 *   expectedKey: string,
 *   expectedWpVersion: string,
 *   sessionDir: string,
 *   siteUrl: string,
 *   forceFused?: boolean,
 * }} options
 * @returns {
 *   | { ok: true, wpRootDir: string, dbDir: string, dbPath: string, manifest: object, strategy: 'cow' | 'fused' }
 *   | { ok: false, reason: string, isDestStorageError: boolean, code?: string, cause?: unknown }
 * }
 */
export function verifyAndRestoreBaseline({
  entryDir,
  expectedKey,
  expectedWpVersion,
  sessionDir,
  siteUrl,
  forceFused = false,
}) {
  const wpRootDir = path.join(sessionDir, 'wordpress');
  const dbDir = path.join(sessionDir, 'db');
  const dbPath = path.join(dbDir, 'site.sqlite');
  let succeeded = false;

  try {
    const useCow = !forceFused && supportsFiclone(entryDir, sessionDir);
    if (useCow) {
      const verification = verifyBaselineEntry(entryDir, expectedKey, expectedWpVersion);
      if (!verification.ok) {
        return {
          ok: false,
          reason: verification.reason || 'baseline verification failed',
          isDestStorageError: false,
        };
      }
      try {
        const restored = restoreBaselineToSession({ entryDir, sessionDir, siteUrl });
        succeeded = true;
        return {
          ok: true,
          ...restored,
          manifest: verification.manifest,
          strategy: 'cow',
        };
      } catch (err) {
        return {
          ok: false,
          reason: err?.message || String(err),
          isDestStorageError: Boolean(err?.isDestStorageError || isDestStorageErrorCode(err?.code)),
          code: err?.code,
          cause: err,
        };
      }
    }

    // Non-CoW (e.g. ext4) single-pass fused verify + exclusive copy
    const pre = validateBaselineManifestAndDb(entryDir, expectedKey, expectedWpVersion);
    if (!pre.ok) {
      return {
        ok: false,
        reason: pre.reason || 'baseline verification failed',
        isDestStorageError: false,
      };
    }

    try {
      mkdirSync(dbDir, { recursive: true, mode: 0o700 });
      chmodSync(dbDir, 0o700);
    } catch (err) {
      throw tagDestStorageError(err);
    }

    fusedVerifyAndCopyWpRoot(pre.wpRootDir, wpRootDir, pre.expectedByRel);
    writeBufferExclusive(dbPath, pre.dbBuf, 0o600, pre.dbStat);

    try {
      patchPrivateWpConfig(wpRootDir);
      patchPrivateSqliteDb(dbPath, siteUrl);
    } catch (err) {
      throw tagDestStorageError(err);
    }

    // Touch entry directory mtime for LRU eviction ordering (never mutates cached files)
    try {
      const now = new Date();
      utimesSync(entryDir, now, now);
    } catch {
      // ignore
    }

    succeeded = true;
    return {
      ok: true,
      wpRootDir,
      dbDir,
      dbPath,
      manifest: pre.manifest,
      strategy: 'fused',
    };
  } catch (err) {
    return {
      ok: false,
      reason: err?.message || String(err),
      isDestStorageError: Boolean(err?.isDestStorageError),
      code: err?.code,
      cause: err,
    };
  } finally {
    if (!succeeded) {
      try {
        rmSync(wpRootDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      try {
        rmSync(dbDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}
