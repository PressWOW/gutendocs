import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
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
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createWordPressDownloadObserver, makeAbortError, writeAtomicJson } from './wp-version.js';

export { makeAbortError };
export const WP_PHP_VERSION = '8.3';
export const WP_INSTALL_SCHEMA_VERSION = 1;
const SQLITE_MAGIC = 'SQLite format 3\0';
const LOOPBACK_GUARD_URL = new URL('./loopback-guard.js', import.meta.url).href;

export class PlaygroundRuntimeError extends Error {
  constructor(
    message,
    { stage = 'playground', path: filePath = null, hint = null, cause = undefined } = {},
  ) {
    super(message, cause ? { cause } : undefined);
    this.name = 'PlaygroundRuntimeError';
    this.stage = stage;
    this.path = filePath;
    this.hint = hint;
  }
}

const makeError = (message, opts = {}) => new PlaygroundRuntimeError(message, { stage: 'wordpress', ...opts });

export function waitInterruptible(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function stopChildGracefully(proc) {
  if (!proc || proc.exitCode != null || proc.signalCode != null) return;
  const waitExit = (ms) =>
    new Promise((resolve) => {
      if (proc.exitCode != null || proc.signalCode != null) return resolve(true);
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        proc.off?.('exit', onDone);
        proc.off?.('close', onDone);
        resolve(v);
      };
      const onDone = () => finish(true);
      const t = setTimeout(() => finish(false), ms);
      t.unref?.();
      proc.once('exit', onDone);
      proc.once('close', onDone);
    });
  try {
    proc.kill('SIGTERM');
  } catch {
    return;
  }
  if (!(await waitExit(4000)) && proc.exitCode == null && proc.signalCode == null) {
    try {
      proc.kill('SIGKILL');
    } catch {
      // ignore
    }
    await waitExit(1500);
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function assertSafeProjectStateDir(projectRoot) {
  const realRoot = realpathSync(projectRoot);
  const gutendocsDir = path.join(realRoot, '.gutendocs');
  const wpDir = path.join(gutendocsDir, 'wordpress');
  let wpDirExists = false;
  for (const dir of [gutendocsDir, wpDir]) {
    const lst = lstatSync(dir, { throwIfNoEntry: false });
    if (lst) {
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        throw makeError(`Unsafe local state path "${dir}": must be a real directory.`, {
          path: dir,
          hint: `Remove "${dir}" and retry so Gutendocs can recreate its local WordPress state.`,
        });
      }
      const real = realpathSync(dir);
      if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
        throw makeError(`Local state path "${dir}" escapes project root.`, { path: dir });
      }
      if (dir === wpDir) wpDirExists = true;
    }
  }
  if (!wpDirExists) mkdirSync(wpDir, { recursive: true, mode: 0o700 });
  return {
    gutendocsDir,
    wpDir,
    coreDir: path.join(wpDir, 'core'),
    dbDir: path.join(wpDir, 'db'),
    seedDbPath: path.join(wpDir, 'db', 'seed.sqlite'),
    editorDbDir: path.join(wpDir, 'db', 'editor'),
    editorDbPath: path.join(wpDir, 'db', 'editor', 'site.sqlite'),
    buildDbDir: path.join(wpDir, 'db', 'build'),
    buildDbPath: path.join(wpDir, 'db', 'build', 'site.sqlite'),
    markerPath: path.join(wpDir, 'install.json'),
    installLockPath: path.join(wpDir, 'install.lock'),
    editLockPath: path.join(wpDir, 'edit.lock'),
    buildLockPath: path.join(wpDir, 'build.lock'),
  };
}

export function readLiveLockOwner(lockPath) {
  try {
    const data = JSON.parse(readFileSync(lockPath, 'utf8'));
    return data && Number.isInteger(data.pid) && isPidAlive(data.pid) ? data : null;
  } catch {
    return null;
  }
}

export async function acquireFileLock(lockPath, { timeoutMs = 120_000, signal = undefined, pollMs = 50, purpose = 'operation' } = {}) {
  mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + timeoutMs;
  const token = randomBytes(8).toString('hex');

  while (true) {
    if (signal?.aborted) throw makeAbortError('Lock wait aborted.', 'wordpress', signal.reason);
    try {
      const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, token, purpose, startedAt: new Date().toISOString() }), 'utf8');
      } finally {
        closeSync(fd);
      }
      let released = false;
      return {
        lockPath,
        release() {
          if (released) return;
          released = true;
          try {
            if (JSON.parse(readFileSync(lockPath, 'utf8'))?.token === token) unlinkSync(lockPath);
          } catch {
            // already removed
          }
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }

    try {
      const existing = JSON.parse(readFileSync(lockPath, 'utf8'));
      if (existing && Number.isInteger(existing.pid) && !isPidAlive(existing.pid)) {
        unlinkSync(lockPath);
        continue;
      }
    } catch {
      // lock released or raced
    }

    if (Date.now() >= deadline) {
      throw makeError(`Timed out waiting for project lock (${purpose}).`, {
        path: lockPath,
        hint: 'Wait for the other Gutendocs command in this project to finish, or stop it and retry.',
      });
    }
    await waitInterruptible(pollMs, signal);
  }
}

export function isValidSqliteFile(filePath) {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size < 4096) return false;
    const fd = openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(16);
      return readSync(fd, buf, 0, 16, 0) === 16 && buf.toString('utf8') === SQLITE_MAGIC;
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

export function readInstalledWpVersion(coreDir) {
  try {
    const m = readFileSync(path.join(coreDir, 'wp-includes', 'version.php'), 'utf8').match(/\$wp_version\s*=\s*['"]([^'"]+)['"]\s*;/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

export function matchesWordPressPin(installedVersion, expectedPin) {
  if (!installedVersion || !expectedPin) {
    return false;
  }
  if (installedVersion === expectedPin) {
    return true;
  }
  // 2-segment pins like "6.8" accept any matching patch release "6.8.x"
  if (/^\d+\.\d+$/.test(expectedPin) && installedVersion.startsWith(`${expectedPin}.`)) {
    return true;
  }
  return false;
}

export function inspectProjectWordPressInstall(layout, expectedVersion) {
  if (!existsSync(layout.markerPath)) return { valid: false, reason: 'missing_marker', installedVersion: null };
  let marker;
  try {
    marker = JSON.parse(readFileSync(layout.markerPath, 'utf8'));
  } catch {
    return { valid: false, reason: 'corrupt_marker', installedVersion: null };
  }
  if (!marker || marker.schemaVersion !== WP_INSTALL_SCHEMA_VERSION || marker.phpVersion !== WP_PHP_VERSION || typeof marker.wordpressVersion !== 'string') {
    return { valid: false, reason: 'stale_marker', installedVersion: marker?.wordpressVersion ?? null };
  }
  if (!existsSync(path.join(layout.coreDir, 'wp-load.php')) || !existsSync(path.join(layout.coreDir, 'wp-config.php'))) {
    return { valid: false, reason: 'missing_core', installedVersion: marker.wordpressVersion };
  }
  const actualVersion = readInstalledWpVersion(layout.coreDir);
  if (!actualVersion || !matchesWordPressPin(actualVersion, marker.wordpressVersion)) {
    return { valid: false, reason: 'core_version_mismatch', installedVersion: actualVersion };
  }
  if (!isValidSqliteFile(layout.seedDbPath)) return { valid: false, reason: 'missing_seed_db', installedVersion: actualVersion };
  if (expectedVersion && !matchesWordPressPin(actualVersion, expectedVersion)) {
    return { valid: false, reason: 'version_changed', installedVersion: actualVersion };
  }
  return { valid: true, reason: 'ok', installedVersion: actualVersion, marker };
}

function copyFileAtomic(src, dst) {
  mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
  const tmp = `${dst}.${randomBytes(4).toString('hex')}.tmp`;
  copyFileSync(src, tmp);
  chmodSync(tmp, 0o600);
  renameSync(tmp, dst);
}

function cleanInstalledWpConfig(coreDir) {
  const configPath = path.join(coreDir, 'wp-config.php');
  if (!existsSync(configPath)) return;
  const content = readFileSync(configPath, 'utf8').replace(
    /define\(\s*['"](WP_HOME|WP_SITEURL|DB_PATH)['"]\s*,/g,
    "if (!defined('$1')) define('$1',",
  );
  writeFileSync(configPath, content, 'utf8');
}

function ensureBridgeLayout(coreDir) {
  for (const rel of [
    ['wp-content', 'uploads'],
    ['wp-content', 'gutendocs-client'],
    ['wp-content', 'mu-plugins', 'gutendocs-bridge'],
    ['wp-content', 'mu-plugins', 'gutendocs-blocks'],
  ]) {
    const dir = path.join(coreDir, ...rel);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }
  const shimPath = path.join(coreDir, 'wp-content', 'mu-plugins', '00-gutendocs-bridge.php');
  if (!existsSync(shimPath)) {
    writeFileSync(
      shimPath,
      "<?php\ndefined( 'ABSPATH' ) || exit;\nif ( file_exists( __DIR__ . '/gutendocs-bridge/gutendocs-bridge.php' ) ) {\n\trequire_once __DIR__ . '/gutendocs-bridge/gutendocs-bridge.php';\n}\n",
      'utf8',
    );
  }
}

export function removeBundledCorePlugins(coreDir) {
  const pluginsDir = path.join(coreDir, 'wp-content', 'plugins');
  for (const name of ['hello.php', 'akismet']) {
    rmSync(path.join(pluginsDir, name), { recursive: true, force: true });
  }
}

export function findFreeLoopbackPort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, host, () => {
      const port = s.address()?.port || 0;
      s.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

export function getSharedWordPressCacheRoot(env = process.env, homeDir = os.homedir()) {
  if (typeof env?.GUTENDOCS_WP_CACHE_DIR === 'string' && env.GUTENDOCS_WP_CACHE_DIR.trim()) {
    return path.resolve(env.GUTENDOCS_WP_CACHE_DIR.trim());
  }
  const baseCache =
    typeof env?.XDG_CACHE_HOME === 'string' && env.XDG_CACHE_HOME.trim()
      ? path.resolve(env.XDG_CACHE_HOME.trim())
      : path.join(homeDir, '.cache');
  return path.join(baseCache, 'gutendocs', 'wordpress');
}

function assertSafeDirNoSymlink(targetDir, label) {
  const lst = lstatSync(targetDir, { throwIfNoEntry: false });
  if (lst) {
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw makeError(`Unsafe ${label} path "${targetDir}": must be a real directory.`, {
        path: targetDir,
        hint: `Remove "${targetDir}" and retry so Gutendocs can recreate its WordPress cache.`,
      });
    }
  } else {
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  }
  return realpathSync(targetDir);
}

export function resolveWordPressStorageLayout(
  projectRoot,
  { storage = 'shared', wpVersion = null, sharedCacheRoot = getSharedWordPressCacheRoot() } = {},
) {
  const projectLayout = assertSafeProjectStateDir(projectRoot);
  if (storage === 'project' || !wpVersion) {
    return {
      ...projectLayout,
      storage: 'project',
      sharedCacheRoot: null,
      installDir: projectLayout.wpDir,
    };
  }
  const safeSharedRoot = assertSafeDirNoSymlink(sharedCacheRoot, 'shared WordPress cache');
  const versionDir = path.join(safeSharedRoot, wpVersion);
  const safeVersionDir = assertSafeDirNoSymlink(versionDir, `shared WordPress ${wpVersion} cache`);
  return {
    ...projectLayout,
    storage: 'shared',
    sharedCacheRoot: safeSharedRoot,
    installDir: safeVersionDir,
    coreDir: path.join(safeVersionDir, 'core'),
    seedDbPath: path.join(safeVersionDir, 'seed.sqlite'),
    markerPath: path.join(safeVersionDir, 'install.json'),
    installLockPath: path.join(safeVersionDir, 'install.lock'),
  };
}

export function listInstalledSharedWordPressVersions(sharedCacheRoot = getSharedWordPressCacheRoot()) {
  if (!sharedCacheRoot || !existsSync(sharedCacheRoot)) return [];
  let entries;
  try {
    entries = readdirSync(sharedCacheRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const installed = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const versionDir = path.join(sharedCacheRoot, entry.name);
    const fakeLayout = {
      coreDir: path.join(versionDir, 'core'),
      seedDbPath: path.join(versionDir, 'seed.sqlite'),
      markerPath: path.join(versionDir, 'install.json'),
    };
    const check = inspectProjectWordPressInstall(fakeLayout, entry.name);
    if (check.valid) installed.push(check.installedVersion);
  }
  return installed;
}

export function ensureModeDatabase(layout, mode, { wpVersion = null } = {}) {
  const targetDir = mode === 'edit' ? layout.editorDbDir : layout.buildDbDir;
  const targetDb = mode === 'edit' ? layout.editorDbPath : layout.buildDbPath;
  const metaPath = path.join(targetDir, 'db-meta.json');
  if (!existsSync(targetDir)) mkdirSync(targetDir, { recursive: true, mode: 0o700 });

  let needsSeed = !isValidSqliteFile(targetDb);
  if (!needsSeed && wpVersion) {
    let meta = null;
    try {
      meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    } catch {
      meta = null;
    }
    if (meta && meta.wordpressVersion && !matchesWordPressPin(meta.wordpressVersion, wpVersion)) {
      needsSeed = true;
    } else if (!meta) {
      writeAtomicJson(metaPath, { wordpressVersion: wpVersion });
    }
  }

  if (needsSeed) {
    for (const suffix of ['-wal', '-shm', '-journal']) rmSync(`${targetDb}${suffix}`, { force: true });
    copyFileAtomic(layout.seedDbPath, targetDb);
    if (wpVersion) {
      writeAtomicJson(metaPath, { wordpressVersion: wpVersion });
    }
  }
  return { dbDir: targetDir, dbPath: targetDb };
}

function tryNativeUnzipWordPress(zipPath, targetCoreDir, signal) {
  if (!zipPath || !existsSync(zipPath)) return Promise.resolve(false);
  const extractParent = `${targetCoreDir}.unzip-${randomBytes(4).toString('hex')}`;
  mkdirSync(extractParent, { recursive: true, mode: 0o700 });
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      rmSync(extractParent, { recursive: true, force: true });
      resolve(ok);
    };
    const proc = execFile('unzip', ['-q', zipPath, '-d', extractParent], { windowsHide: true }, (err) => {
      if (err || signal?.aborted) {
        finish(false);
        return;
      }
      const extractedWp = path.join(extractParent, 'wordpress');
      if (!existsSync(path.join(extractedWp, 'wp-load.php'))) {
        finish(false);
        return;
      }
      try {
        rmSync(targetCoreDir, { recursive: true, force: true });
        renameSync(extractedWp, targetCoreDir);
        finish(true);
      } catch {
        finish(false);
      }
    });
    if (signal) {
      const onAbort = () => {
        try { proc.kill('SIGTERM'); } catch {}
        finish(false);
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

export async function ensureProjectWordPressInstall({
  projectRoot, wpVersion, playgroundCliPath, childEnv, cacheDir,
  storage = 'shared', sharedCacheRoot = getSharedWordPressCacheRoot(),
  cachedZip = null, progress = null, onInspect = null, signal = undefined, startupTimeoutMs = 120_000, spawnImpl = spawn,
}) {
  const layout = resolveWordPressStorageLayout(projectRoot, { storage, wpVersion, sharedCacheRoot });
  const initial = inspectProjectWordPressInstall(layout, wpVersion);
  onInspect?.(initial);
  if (initial.valid) {
    ensureBridgeLayout(layout.coreDir);
    return { layout, installed: false, wordpressVersion: initial.installedVersion };
  }

  if (layout.storage === 'project') {
    const activeEdit = readLiveLockOwner(layout.editLockPath);
    if (activeEdit && activeEdit.pid !== process.pid) {
      throw makeError(`Cannot update local WordPress to ${wpVersion} while "gutendocs edit" is running.`, {
        path: layout.wpDir,
        hint: 'Stop the running "gutendocs edit" session, then retry your command.',
      });
    }
  }

  const lock = await acquireFileLock(layout.installLockPath, {
    timeoutMs: startupTimeoutMs,
    signal,
    purpose: `install WordPress ${wpVersion}`,
  });

  const stagingDir = path.join(layout.installDir, `.staging-${randomBytes(6).toString('hex')}`);
  let installProc = null;

  try {
    const recheck = inspectProjectWordPressInstall(layout, wpVersion);
    if (recheck.valid) {
      ensureBridgeLayout(layout.coreDir);
      return { layout, installed: false, wordpressVersion: recheck.installedVersion };
    }
    if (layout.storage === 'project') {
      const activeEditNow = readLiveLockOwner(layout.editLockPath);
      if (activeEditNow && activeEditNow.pid !== process.pid) {
        throw makeError('Cannot update local WordPress while "gutendocs edit" is running.', {
          path: layout.wpDir,
          hint: 'Stop the running "gutendocs edit" session, then retry your command.',
        });
      }
    }

    const stagingCore = path.join(stagingDir, 'core');
    const stagingDbDir = path.join(stagingDir, 'db');
    const stagingIpc = path.join(stagingDir, 'ipc');
    const stagingTmp = path.join(stagingDir, 'tmp');
    for (const d of [stagingCore, stagingDbDir, stagingIpc, stagingTmp]) mkdirSync(d, { recursive: true, mode: 0o700 });

    const port = await findFreeLoopbackPort();
    const readyPath = path.join(stagingIpc, 'install-ready.json');
    const blueprintPath = path.join(stagingDir, 'install-blueprint.json');
    const installPhp = `<?php
require_once '/wordpress/wp-load.php';
global $wp_version;
$db_ready = function_exists('get_option') && get_option('siteurl') !== false;
if (class_exists('PDO') && is_file('/gutendocs-db/seed.sqlite')) {
  try {
    $pdo = new PDO('sqlite:/gutendocs-db/seed.sqlite');
    $pdo->exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;');
    $pdo = null;
  } catch (Throwable $ignored) {
    // Best-effort WAL checkpoint before snapshotting seed DB
  }
}
file_put_contents('/gutendocs-ipc/.install-ready.tmp', json_encode(['ok' => $db_ready, 'wpVersion' => (string) $wp_version]));
rename('/gutendocs-ipc/.install-ready.tmp', '/gutendocs-ipc/install-ready.json');
`;
    writeFileSync(blueprintPath, JSON.stringify({ steps: [{ step: 'runPHP', code: installPhp }] }), { mode: 0o600 });

    const observer = progress
      ? createWordPressDownloadObserver({ version: wpVersion, cacheDir, initialCachedZip: cachedZip, postDownloadPhase: { id: 'install', label: `Installing WordPress ${wpVersion}` } })
      : null;
    progress?.phase?.('install', `Installing WordPress ${wpVersion}`);

    // Fast path: when the WordPress zip is already cached locally, extract natively (~1.5s)
    // instead of unpacking 4,700+ files across the PHP-WASM filesystem boundary (~6s).
    const preExtracted = await tryNativeUnzipWordPress(cachedZip, stagingCore, signal);
    if (signal?.aborted) {
      observer?.stop();
      throw makeAbortError('WordPress installation aborted.', 'wordpress', signal.reason);
    }

    const installMode = preExtracted ? 'install-from-existing-files' : 'download-and-install';
    const args = [
      '--import', LOOPBACK_GUARD_URL, playgroundCliPath, 'server',
      '--port', String(port), '--site-url', `http://127.0.0.1:${port}`,
      '--wp', wpVersion, '--php', WP_PHP_VERSION, '--workers', '1', '--verbosity', 'quiet',
      '--wordpress-install-mode', installMode,
      '--mount-dir-before-install', stagingCore, '/wordpress',
      '--mount-dir-before-install', stagingDbDir, '/gutendocs-db',
      '--define', 'DB_PATH', '/gutendocs-db/seed.sqlite',
      '--mount-dir', stagingIpc, '/gutendocs-ipc',
      '--blueprint', blueprintPath,
    ];

    let exited = null;
    installProc = spawnImpl(process.execPath, args, {
      cwd: stagingDir,
      shell: false,
      env: { ...childEnv, TMPDIR: stagingTmp, TMP: stagingTmp, TEMP: stagingTmp, GUTENDOCS_GUARD_ACTIVE: '1', GUTENDOCS_LISTEN_HOST: '127.0.0.1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    installProc.stdout?.resume?.();
    installProc.stderr?.resume?.();
    installProc.once('exit', (code, sig) => { exited = { code, signal: sig }; });

    const deadline = Date.now() + startupTimeoutMs;
    let readyPayload = null;
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        observer?.stop();
        throw makeAbortError('WordPress installation aborted.', 'wordpress', signal.reason);
      }
      if (existsSync(readyPath)) {
        try {
          readyPayload = JSON.parse(readFileSync(readyPath, 'utf8'));
          break;
        } catch {
          // wait for rename
        }
      }
      if (exited) {
        observer?.stop();
        const detail = exited.signal ? `signal ${exited.signal}` : `exit code ${exited.code}`;
        throw makeError(`WordPress ${wpVersion} installation exited unexpectedly (${detail}).`, {
          hint: 'Check network connectivity and retry, or pin a cached version in gutendocs.json.',
        });
      }
      observer?.poll(progress);
      await waitInterruptible(100, signal);
    }
    observer?.stop();
    await stopChildGracefully(installProc);
    installProc = null;

    if (!readyPayload?.ok) {
      throw makeError(`WordPress ${wpVersion} installation did not verify core and database readiness.`, {
        hint: 'Retry the command. Previous local WordPress state was preserved.',
      });
    }
    const installedCoreVersion = readInstalledWpVersion(stagingCore);
    if (!matchesWordPressPin(installedCoreVersion, wpVersion)) {
      throw makeError(`WordPress version mismatch after install: expected "${wpVersion}", found "${installedCoreVersion ?? 'unknown'}".`);
    }
    const stagingSeedDb = path.join(stagingDbDir, 'seed.sqlite');
    if (!isValidSqliteFile(stagingSeedDb)) {
      throw makeError(`WordPress ${wpVersion} installation produced an invalid SQLite database.`);
    }

    cleanInstalledWpConfig(stagingCore);
    ensureBridgeLayout(stagingCore);
    removeBundledCorePlugins(stagingCore);
    rmSync(path.join(stagingCore, 'wp-content', 'debug.log'), { force: true });

    const oldCoreBackup = path.join(layout.installDir, `.old-core-${randomBytes(4).toString('hex')}`);
    const hadOldCore = existsSync(layout.coreDir);
    if (hadOldCore) renameSync(layout.coreDir, oldCoreBackup);
    try {
      renameSync(stagingCore, layout.coreDir);
      copyFileAtomic(stagingSeedDb, layout.seedDbPath);
      if (layout.storage === 'project') {
        for (const [dbDirPath, dbPath] of [
          [layout.editorDbDir, layout.editorDbPath],
          [layout.buildDbDir, layout.buildDbPath],
        ]) {
          for (const suffix of ['-wal', '-shm', '-journal']) rmSync(`${dbPath}${suffix}`, { force: true });
          copyFileAtomic(layout.seedDbPath, dbPath);
          writeAtomicJson(path.join(dbDirPath, 'db-meta.json'), { wordpressVersion: installedCoreVersion });
        }
      }
      writeAtomicJson(layout.markerPath, {
        schemaVersion: WP_INSTALL_SCHEMA_VERSION,
        wordpressVersion: installedCoreVersion,
        requestedVersion: wpVersion,
        phpVersion: WP_PHP_VERSION,
        installedAt: new Date().toISOString(),
      });
    } catch (swapErr) {
      if (!existsSync(layout.coreDir) && hadOldCore && existsSync(oldCoreBackup)) {
        try {
          renameSync(oldCoreBackup, layout.coreDir);
        } catch {
          // ignore restore failure
        }
      }
      throw swapErr;
    }
    if (hadOldCore) rmSync(oldCoreBackup, { recursive: true, force: true });
    return { layout, installed: true, wordpressVersion: installedCoreVersion };
  } finally {
    if (installProc) await stopChildGracefully(installProc);
    rmSync(stagingDir, { recursive: true, force: true });
    lock.release();
  }
}
