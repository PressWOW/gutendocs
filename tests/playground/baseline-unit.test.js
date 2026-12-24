import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  closeSync,
  cpSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { crc32, inflateRawSync } from 'node:zlib';
import { createProgress, sanitizeCliText } from '../../src/cli/progress.js';
import { loadConfig } from '../../src/config/index.js';
import {
  acquireBaselineLock,
  BASELINE_PHP_VERSION,
  BASELINE_SCHEMA_VERSION,
  captureQuiescentSqliteBackup,
  cloneDirectoryFast,
  computeBaselineKey,
  copyFileFiclone,
  enforceBaselineDiskBudget,
  isBaselineDisabled,
  patchPrivateSqliteDb,
  patchPrivateWpConfig,
  quarantineBaselineEntry,
  readStockExtensionsFromZip,
  readStockManifestFromZip,
  redactSecrets,
  resolveBaselineCacheDir,
  resolvePlaygroundCliPath,
  resolvePlaygroundRuntimeIdentity,
  resolveWordPressVersion,
  restoreBaselineToSession,
  sanitizeAndVerifyBaselineDb,
  stageAndPublishBaseline,
  startEditGateway,
  startPlaygroundSession,
  supportsFiclone,
  verifyAndRestoreBaseline,
  verifyBaselineEntry,
  verifyWpRootHygiene,
} from '../../src/playground/index.js';

const REAL_HOME = process.env.HOME || os.homedir();
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BRIDGE_DIR = path.join(REPO_ROOT, 'src', 'wp-bridge');
const BASELINE_MODULE_URL = pathToFileURL(path.join(REPO_ROOT, 'src', 'playground', 'baseline.js')).href;

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function createCapturingStream({ isTTY = false, columns = 80 } = {}) {
  const chunks = [];
  return {
    isTTY,
    columns,
    chunks,
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
    toString() {
      return chunks.join('');
    },
    plain() {
      return chunks.join('').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
    },
  };
}

async function withIsolatedEnvAsync(dir, extraEnv, fn) {
  const homeDir = path.join(dir, 'home');
  const xdgDir = path.join(dir, 'xdg');
  const cacheDir = path.join(dir, 'env-cache');
  const tmpDir = path.join(dir, 'tmp');
  for (const d of [homeDir, xdgDir, cacheDir, tmpDir]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  const saved = {
    HOME: process.env.HOME,
    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
    GUTENDOCS_CACHE_DIR: process.env.GUTENDOCS_CACHE_DIR,
    GUTENDOCS_DISABLE_WP_BASELINE: process.env.GUTENDOCS_DISABLE_WP_BASELINE,
    TMPDIR: process.env.TMPDIR,
  };
  process.env.HOME = homeDir;
  process.env.XDG_CACHE_HOME = xdgDir;
  process.env.GUTENDOCS_CACHE_DIR = cacheDir;
  process.env.TMPDIR = tmpDir;
  delete process.env.GUTENDOCS_DISABLE_WP_BASELINE;
  for (const [k, v] of Object.entries(extraEnv || {})) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn({ homeDir, xdgDir, cacheDir, tmpDir });
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function snapshotTree(rootDir) {
  const out = {};
  if (!existsSync(rootDir)) return out;
  function walk(cur) {
    for (const name of readdirSync(cur).sort()) {
      const full = path.join(cur, name);
      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      const lst = lstatSync(full);
      if (lst.isDirectory()) {
        out[rel] = { type: 'dir' };
        walk(full);
      } else if (lst.isFile()) {
        out[rel] = {
          type: 'file',
          size: lst.size,
          mtimeMs: lst.mtimeMs,
          atimeMs: lst.atimeMs,
          sha256: sha256File(full),
        };
      } else {
        out[rel] = { type: 'other' };
      }
    }
  }
  walk(rootDir);
  return out;
}

function createFakeChild({ onSpawn } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.exitCode = null;
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    if (child.exitCode === null) {
      child.exitCode = 0;
      queueMicrotask(() => child.emit('exit', 0, 'SIGTERM'));
    }
    return true;
  };
  if (onSpawn) queueMicrotask(() => onSpawn(child));
  return child;
}

async function assertSessionRejects(opts, expected, message, startFn = startPlaygroundSession) {
  let leakedSession = null;
  try {
    await assert.rejects(
      async () => {
        leakedSession = await startFn(opts);
        return leakedSession;
      },
      expected,
      message,
    );
  } finally {
    if (leakedSession) {
      await leakedSession.stop().catch(() => {});
    }
  }
}

function snapshotDirIntegrity(rootDir) {
  const out = {};
  if (!existsSync(rootDir)) return out;
  function walk(cur) {
    for (const name of readdirSync(cur).sort()) {
      const full = path.join(cur, name);
      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      const lst = lstatSync(full);
      if (lst.isDirectory()) {
        out[rel] = { type: 'dir' };
        walk(full);
      } else if (lst.isFile()) {
        out[rel] = {
          type: 'file',
          size: lst.size,
          mtimeMs: lst.mtimeMs,
          ino: lst.ino,
          mode: lst.mode & 0o777,
          sha256: sha256File(full),
        };
      } else {
        out[rel] = { type: 'other' };
      }
    }
  }
  walk(rootDir);
  return out;
}

function snapshotStatOnly(rootDir) {
  const out = {};
  if (!existsSync(rootDir)) return out;
  function walk(cur) {
    for (const name of readdirSync(cur).sort()) {
      const full = path.join(cur, name);
      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      const lst = lstatSync(full);
      if (lst.isDirectory()) {
        out[rel] = { type: 'dir' };
        walk(full);
      } else if (lst.isFile()) {
        out[rel] = {
          type: 'file',
          size: lst.size,
          mtimeMs: lst.mtimeMs,
          atimeMs: lst.atimeMs,
          ino: lst.ino,
          mode: lst.mode & 0o777,
        };
      } else {
        out[rel] = { type: 'other' };
      }
    }
  }
  walk(rootDir);
  return out;
}

function createMinimalProject(baseDir, sub, { withPlugin = false, themeOverride = null, wpVersion = '7.2' } = {}) {
  const pDir = path.join(baseDir, sub);
  mkdirSync(path.join(pDir, 'docs', 'pages'), { recursive: true });
  const cfgObj = { version: 1, title: `Project ${sub}`, wordpress: wpVersion };
  if (themeOverride) cfgObj.theme = themeOverride.slug;
  writeFileSync(path.join(pDir, 'gutendocs.json'), JSON.stringify(cfgObj));
  writeFileSync(
    path.join(pDir, 'docs', 'pages', 'index.md'),
    `---\ntitle: Home ${sub}\n---\n\nHello ${sub}.\n`,
  );
  if (withPlugin) {
    mkdirSync(path.join(pDir, 'plugins', 'demo'), { recursive: true });
    writeFileSync(
      path.join(pDir, 'plugins', 'demo', 'demo.php'),
      '<?php\n/*\n * Plugin Name: Demo\n */\n',
    );
  }
  if (themeOverride) {
    const tDir = path.join(pDir, 'themes', themeOverride.slug);
    mkdirSync(tDir, { recursive: true });
    writeFileSync(path.join(tDir, 'style.css'), `/* Theme Name: Override ${themeOverride.slug} */\n`);
    if (themeOverride.withPhp) {
      writeFileSync(path.join(tDir, 'functions.php'), '<?php // custom php\n');
    }
  }
  return loadConfig(pDir);
}

async function waitForFilePoll(filePath, timeoutMs = 10_000, pollMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return true;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return false;
}

function spawnNodeModuleScript(script, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr, pid: child.pid }));
  });
}

function writeValidHealthResponse({ sessionId, challenge, mode = 'build', wordpressVersion = '7.2', theme = 'gutendocs', importedCount = 1 } = {}) {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'cache-control': 'no-store' }),
    json: async () => ({
      ok: true,
      protocolVersion: 1,
      sessionId,
      challenge,
      mode,
      wordpressVersion,
      theme,
      importedCount,
    }),
  };
}

function extractBridgeConfig(args) {
  const ipcIdx = args.indexOf('/gutendocs-ipc');
  const ipcDir = args[ipcIdx - 1];
  const cfgPath = path.join(ipcDir, 'bridge-config.json');
  return existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, 'utf8')) : null;
}

function writeBootstrapOk(ipcDir, { wpVersion = '7.2', theme = 'gutendocs', importedCount = 1, activatedPlugins = [] } = {}) {
  writeFileSync(
    path.join(ipcDir, 'bootstrap-status.json'),
    JSON.stringify({
      ok: true,
      protocolVersion: 1,
      wordpressVersion: wpVersion,
      theme,
      activatedPlugins,
      importedCount,
      homePostId: 100001,
      keyToPostId: { 'pages/index': 100001 },
    }),
  );
}

function readOwnerFile(lockDir) {
  return JSON.parse(readFileSync(path.join(lockDir, 'owner.json'), 'utf8'));
}

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd37-unit-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempDirAsync(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd37-unit-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Create a realistic synthetic WordPress SQLite DB (with default posts, comments,
 * transients, sessions, secret options, orphan term relationships, privacy policy, and admin user)
 * for offline sanitization and restore testing without spawning Playground.
 */
function createSyntheticWordPressDb(dbPath, { wpOrigin = 'http://baseline.invalid', extraOptions = [], theme = 'twentytwentyfive' } = {}) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE wp_options (
        option_id INTEGER PRIMARY KEY AUTOINCREMENT,
        option_name TEXT NOT NULL UNIQUE,
        option_value TEXT NOT NULL,
        autoload TEXT NOT NULL DEFAULT 'yes'
      );
      CREATE TABLE wp_posts (
        ID INTEGER PRIMARY KEY AUTOINCREMENT,
        post_title TEXT NOT NULL,
        post_type TEXT NOT NULL,
        guid TEXT NOT NULL
      );
      CREATE TABLE wp_postmeta (
        meta_id INTEGER PRIMARY KEY AUTOINCREMENT,
        post_id INTEGER NOT NULL,
        meta_key TEXT,
        meta_value TEXT
      );
      CREATE TABLE wp_comments (
        comment_ID INTEGER PRIMARY KEY AUTOINCREMENT,
        comment_post_ID INTEGER NOT NULL,
        comment_content TEXT NOT NULL
      );
      CREATE TABLE wp_commentmeta (
        meta_id INTEGER PRIMARY KEY AUTOINCREMENT,
        comment_id INTEGER NOT NULL,
        meta_key TEXT,
        meta_value TEXT
      );
      CREATE TABLE wp_terms (
        term_id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        slug TEXT NOT NULL
      );
      CREATE TABLE wp_term_taxonomy (
        term_taxonomy_id INTEGER PRIMARY KEY AUTOINCREMENT,
        term_id INTEGER NOT NULL,
        taxonomy TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE wp_term_relationships (
        object_id INTEGER NOT NULL,
        term_taxonomy_id INTEGER NOT NULL,
        term_order INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (object_id, term_taxonomy_id)
      );
      CREATE TABLE wp_users (
        ID INTEGER PRIMARY KEY AUTOINCREMENT,
        user_login TEXT NOT NULL,
        user_pass TEXT NOT NULL,
        user_email TEXT NOT NULL DEFAULT '',
        user_url TEXT NOT NULL DEFAULT '',
        user_activation_key TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE wp_usermeta (
        umeta_id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        meta_key TEXT,
        meta_value TEXT
      );
    `);

    const insOpt = db.prepare('INSERT INTO wp_options (option_name, option_value) VALUES (?, ?)');
    const defaultOptions = [
      ['siteurl', wpOrigin],
      ['home', wpOrigin],
      ['blogname', 'Test Site'],
      ['active_plugins', 'a:0:{}'],
      ['template', theme],
      ['stylesheet', theme],
      ['wp_page_for_privacy_policy', '3'],
      ['secret', 'top-secret-seed'],
      ['recovery_mode_auth_key', 'rm-key'],
      ['_transient_doing_cron', '12345'],
      ['_site_transient_update_core', 'cached'],
      ...extraOptions,
    ];
    for (const [k, v] of defaultOptions) {
      insOpt.run(k, v);
    }

    db.prepare('INSERT INTO wp_posts (post_title, post_type, guid) VALUES (?, ?, ?)').run(
      'Hello world!',
      'post',
      `${wpOrigin}/?p=1`,
    );
    db.prepare('INSERT INTO wp_posts (post_title, post_type, guid) VALUES (?, ?, ?)').run(
      'Sample Page',
      'page',
      `${wpOrigin}/?page_id=2`,
    );
    db.prepare('INSERT INTO wp_postmeta (post_id, meta_key, meta_value) VALUES (?, ?, ?)').run(
      1,
      '_edit_lock',
      '1:1',
    );
    db.prepare('INSERT INTO wp_comments (comment_post_ID, comment_content) VALUES (?, ?)').run(
      1,
      'A WordPress Commenter',
    );
    db.prepare('INSERT INTO wp_commentmeta (comment_id, meta_key, meta_value) VALUES (?, ?, ?)').run(
      1,
      'akismet',
      '1',
    );
    db.prepare('INSERT INTO wp_terms (name, slug) VALUES (?, ?)').run('Uncategorized', 'uncategorized');
    db.prepare('INSERT INTO wp_term_taxonomy (term_id, taxonomy, count) VALUES (?, ?, ?)').run(
      1,
      'category',
      2,
    );
    db.prepare('INSERT INTO wp_term_relationships (object_id, term_taxonomy_id) VALUES (?, ?)').run(1, 1);

    db.prepare(
      'INSERT INTO wp_users (user_login, user_pass, user_email, user_url, user_activation_key) VALUES (?, ?, ?, ?, ?)',
    ).run('admin', '$P$Bseedpasswordhash', 'admin@example.invalid', wpOrigin, '12345:actkey');
    db.prepare('INSERT INTO wp_usermeta (user_id, meta_key, meta_value) VALUES (?, ?, ?)').run(
      1,
      'session_tokens',
      'a:1:{s:3:"tok";a:0:{}}',
    );
    db.prepare('INSERT INTO wp_usermeta (user_id, meta_key, meta_value) VALUES (?, ?, ?)').run(
      1,
      '_application_passwords',
      'a:1:{}',
    );
    db.prepare('INSERT INTO wp_usermeta (user_id, meta_key, meta_value) VALUES (?, ?, ?)').run(
      1,
      'wp_capabilities',
      'a:1:{s:13:"administrator";b:1;}',
    );
  } finally {
    db.close();
  }
}

/**
 * Create a minimal realistic WordPress root directory with `version.php` and `wp-config-sample.php`.
 */
function createSyntheticWpRoot(rootDir, { wpVersion = '7.2' } = {}) {
  mkdirSync(path.join(rootDir, 'wp-includes'), { recursive: true });
  mkdirSync(path.join(rootDir, 'wp-admin'), { recursive: true });
  mkdirSync(path.join(rootDir, 'wp-content', 'plugins'), { recursive: true });
  mkdirSync(path.join(rootDir, 'wp-content', 'themes', 'twentytwentyfive'), { recursive: true });

  writeFileSync(
    path.join(rootDir, 'wp-includes', 'version.php'),
    `<?php\n$wp_version = '${wpVersion}';\n`,
    'utf8',
  );
  writeFileSync(
    path.join(rootDir, 'wp-config-sample.php'),
    `<?php
define( 'DB_NAME', 'database_name_here' );
define( 'DB_USER', 'username_here' );
define( 'DB_PASSWORD', 'password_here' );
define( 'DB_HOST', 'localhost' );
define( 'AUTH_KEY',         'put your unique phrase here' );
define( 'SECURE_AUTH_KEY',  'put your unique phrase here' );
define( 'LOGGED_IN_KEY',    'put your unique phrase here' );
define( 'NONCE_KEY',        'put your unique phrase here' );
define( 'AUTH_SALT',        'put your unique phrase here' );
define( 'SECURE_AUTH_SALT', 'put your unique phrase here' );
define( 'LOGGED_IN_SALT',   'put your unique phrase here' );
define( 'NONCE_SALT',       'put your unique phrase here' );
$table_prefix = 'wp_';
require_once ABSPATH . 'wp-settings.php';
`,
    'utf8',
  );
  writeFileSync(path.join(rootDir, 'wp-load.php'), '<?php // synthetic\n', 'utf8');
  writeFileSync(
    path.join(rootDir, 'wp-content', 'themes', 'twentytwentyfive', 'style.css'),
    '/* Theme Name: Twenty Twenty-Five */\n',
    'utf8',
  );
}

test('isBaselineDisabled and resolveBaselineCacheDir follow strict env/option precedence', () => {
  assert.equal(isBaselineDisabled({ env: {} }), false);
  assert.equal(isBaselineDisabled({ disableBaseline: true, env: {} }), true);
  assert.equal(isBaselineDisabled({ env: { GUTENDOCS_DISABLE_WP_BASELINE: '1' } }), true);
  assert.equal(isBaselineDisabled({ env: { GUTENDOCS_DISABLE_WP_BASELINE: 'true' } }), true);
  assert.equal(isBaselineDisabled({ env: { GUTENDOCS_DISABLE_WP_BASELINE: '0' } }), false);

  assert.equal(
    resolveBaselineCacheDir({
      baselineCacheDir: '/custom/explicit',
      env: { GUTENDOCS_CACHE_DIR: '/env/cache', XDG_CACHE_HOME: '/xdg/cache' },
      platform: 'linux',
      homeDir: '/home/tester',
    }),
    '/custom/explicit',
  );
  assert.equal(
    resolveBaselineCacheDir({
      env: { GUTENDOCS_CACHE_DIR: '/env/cache', XDG_CACHE_HOME: '/xdg/cache' },
      platform: 'linux',
      homeDir: '/home/tester',
    }),
    path.join('/env/cache', 'wp-baselines'),
  );
  assert.equal(
    resolveBaselineCacheDir({
      env: { XDG_CACHE_HOME: '/xdg/cache' },
      platform: 'linux',
      homeDir: '/home/tester',
    }),
    path.join('/xdg/cache', 'gutendocs', 'wp-baselines'),
  );
  // Relative XDG_CACHE_HOME variants must be ignored per XDG Base Directory spec
  for (const relXdg of ['relative/cache', './cache', '../cache']) {
    assert.equal(
      resolveBaselineCacheDir({
        env: { XDG_CACHE_HOME: relXdg },
        platform: 'linux',
        homeDir: '/home/tester',
      }),
      path.join('/home/tester', '.cache', 'gutendocs', 'wp-baselines'),
    );
  }
  // macOS absolute XDG_CACHE_HOME and HOME fallback
  assert.equal(
    resolveBaselineCacheDir({
      env: { XDG_CACHE_HOME: '/Users/tester/Library/Caches' },
      platform: 'darwin',
      homeDir: '/Users/tester',
    }),
    path.join('/Users/tester/Library/Caches', 'gutendocs', 'wp-baselines'),
  );
  assert.equal(
    resolveBaselineCacheDir({
      env: { HOME: '/Users/envhome' },
      platform: 'darwin',
    }),
    path.join('/Users/envhome', '.cache', 'gutendocs', 'wp-baselines'),
  );
  // Linux HOME fallback when homeDir omitted
  assert.equal(
    resolveBaselineCacheDir({
      env: { HOME: '/home/envhome' },
      platform: 'linux',
    }),
    path.join('/home/envhome', '.cache', 'gutendocs', 'wp-baselines'),
  );
  // Windows LOCALAPPDATA plus missing / relative fallbacks under USERPROFILE / homeDir
  assert.equal(
    resolveBaselineCacheDir({
      env: { LOCALAPPDATA: 'C:\\Users\\Tester\\AppData\\Local' },
      platform: 'win32',
      homeDir: 'C:\\Users\\Tester',
    }),
    path.win32.join('C:\\Users\\Tester\\AppData\\Local', 'gutendocs', 'wp-baselines'),
  );
  assert.equal(
    resolveBaselineCacheDir({
      env: { LOCALAPPDATA: 'relative\\AppData\\Local', USERPROFILE: 'C:\\Users\\Fallback' },
      platform: 'win32',
    }),
    path.win32.join('C:\\Users\\Fallback', '.cache', 'gutendocs', 'wp-baselines'),
  );
  assert.equal(
    resolveBaselineCacheDir({
      env: {},
      platform: 'win32',
      homeDir: 'C:\\Users\\NoLocal',
    }),
    path.win32.join('C:\\Users\\NoLocal', '.cache', 'gutendocs', 'wp-baselines'),
  );
});

test('computeBaselineKey reacts to every runtime and helper input; resolvePlaygroundRuntimeIdentity reads disk without importing @wp-playground', () => {
  const cliPath = resolvePlaygroundCliPath();
  const id = resolvePlaygroundRuntimeIdentity(cliPath);
  assert.ok(id, 'Expected runtime identity when @wp-playground/cli is installed');
  assert.match(id.cliVersion, /^\d+\.\d+/);
  assert.match(id.wordpressVersionPkg, /^\d+\.\d+/);
  assert.match(id.sqliteZipSha256, /^[a-f0-9]{64}$/);

  const base = computeBaselineKey({
    wpVersion: '7.2',
    phpVersion: BASELINE_PHP_VERSION,
    runtimeIdentity: id,
    bridgeDir: BRIDGE_DIR,
  });
  const diffWp = computeBaselineKey({
    wpVersion: '6.9',
    phpVersion: BASELINE_PHP_VERSION,
    runtimeIdentity: id,
    bridgeDir: BRIDGE_DIR,
  });
  const diffCli = computeBaselineKey({
    wpVersion: '7.2',
    phpVersion: BASELINE_PHP_VERSION,
    runtimeIdentity: { ...id, cliVersion: '9.9.9' },
    bridgeDir: BRIDGE_DIR,
  });
  const diffSqlite = computeBaselineKey({
    wpVersion: '7.2',
    phpVersion: BASELINE_PHP_VERSION,
    runtimeIdentity: { ...id, sqliteZipSha256: '0'.repeat(64) },
    bridgeDir: BRIDGE_DIR,
  });

  assert.notEqual(base.key, diffWp.key);
  assert.notEqual(base.key, diffCli.key);
  assert.notEqual(base.key, diffSqlite.key);
});

test('acquireBaselineLock enforces mutual exclusion, reclaims dead owners, and bypasses cleanly on timeout', async () => {
  await withTempDirAsync(async (dir) => {
    const key = 'test-key-01';
    const lock1 = await acquireBaselineLock(dir, key, { timeoutMs: 2000 });
    assert.equal(lock1.acquired, true);

    // Second waiter times out cleanly while live owner holds lock
    const lock2 = await acquireBaselineLock(dir, key, { timeoutMs: 120 });
    assert.equal(lock2.acquired, false);
    assert.equal(lock2.timedOut, true);

    lock1.release();

    // Dead owner PID should be safely reclaimed at the real .locks/<key>.lock path
    const lockDir = path.join(dir, '.locks', `${key}.lock`);
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(lockDir, 'owner.json'),
      JSON.stringify({ pid: 999_999_999, startedAt: Date.now() - 60_000, nonce: 'dead' }),
    );

    const reclaimed = await acquireBaselineLock(dir, key, { timeoutMs: 2000 });
    assert.equal(reclaimed.acquired, true);
    assert.notEqual(readOwnerFile(lockDir).nonce, 'dead');
    reclaimed.release();
  });
});

test('sanitizeAndVerifyBaselineDb purges seed state, rejects WAL/journal sidecars, and rejects residual origins or unexpected plugins', () => {
  withTempDir((dir) => {
    // 1. Clean sanitize succeeds and wipes all transient/default/secret/orphan records
    const dbPath = path.join(dir, 'clean.sqlite');
    createSyntheticWordPressDb(dbPath);
    const result = sanitizeAndVerifyBaselineDb(dbPath);
    assert.ok(result.size > 0);
    assert.match(result.sha256, /^[a-f0-9]{64}$/);
    assert.ok(result.tableCount >= 10);

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM wp_posts').get().c, 0);
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM wp_postmeta').get().c, 0);
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM wp_comments').get().c, 0);
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM wp_commentmeta').get().c, 0);
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM wp_term_relationships').get().c, 0);
      assert.equal(db.prepare('SELECT SUM(count) AS s FROM wp_term_taxonomy').get().s, 0);
      assert.equal(
        db.prepare("SELECT COUNT(*) AS c FROM wp_options WHERE option_name = 'wp_page_for_privacy_policy'").get().c,
        0,
      );
      assert.equal(
        db.prepare("SELECT COUNT(*) AS c FROM wp_options WHERE option_name LIKE '%transient%' OR option_name IN ('secret', 'recovery_mode_auth_key')").get().c,
        0,
      );
      assert.equal(
        db.prepare("SELECT COUNT(*) AS c FROM wp_usermeta WHERE meta_key IN ('session_tokens', '_application_passwords')").get().c,
        0,
      );
      assert.equal(
        db.prepare("SELECT COUNT(*) AS c FROM wp_usermeta WHERE meta_key = 'wp_capabilities'").get().c,
        1,
        'administrator capabilities must be preserved after sanitization',
      );
      const admin = db.prepare("SELECT user_pass, user_email, user_url, user_activation_key FROM wp_users WHERE user_login = 'admin'").get();
      assert.ok(admin.user_pass.startsWith('!disabled-'), 'admin password must be disabled in baseline');
      assert.equal(admin.user_email, 'admin@gutendocs.invalid');
      assert.equal(admin.user_url, '');
      assert.equal(admin.user_activation_key, '');
    } finally {
      db.close();
    }

    // 2. WAL, SHM, and journal sidecars must all be rejected without unlinking
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const sidecarDb = path.join(dir, `sidecar${suffix}.sqlite`);
      createSyntheticWordPressDb(sidecarDb);
      writeFileSync(`${sidecarDb}${suffix}`, `dirty${suffix}`);
      assert.throws(() => sanitizeAndVerifyBaselineDb(sidecarDb), /sidecar/i);
      assert.equal(existsSync(`${sidecarDb}${suffix}`), true, `dirty ${suffix} sidecar must not be silently unlinked`);
    }

    // 3. Residual origins (baseline.invalid, 127.0.0.1, localhost) in options/users/usermeta must be rejected
    for (const [label, val] of [
      ['baseline-invalid', 'http://baseline.invalid/leaked'],
      ['loopback-ip', 'http://127.0.0.1:8888/leaked'],
      ['localhost', 'http://localhost:8888/leaked'],
    ]) {
      const originDb = path.join(dir, `origin-${label}.sqlite`);
      createSyntheticWordPressDb(originDb, { extraOptions: [['custom_residual_url', val]] });
      assert.throws(() => sanitizeAndVerifyBaselineDb(originDb), /residual/i);
    }

    // Direct captureQuiescentSqliteBackup smoke check + handle close
    const backupSrc = path.join(dir, 'backup-src.sqlite');
    const backupDst = path.join(dir, 'backup-dst.sqlite');
    createSyntheticWordPressDb(backupSrc);
    captureQuiescentSqliteBackup(backupSrc, backupDst);
    assert.equal(statSync(backupDst).mode & 0o777, 0o600);
    assert.equal(sanitizeAndVerifyBaselineDb(backupDst).tableCount >= 10, true);

    // 4. Unexpected active plugin must be rejected
    const pluginDb = path.join(dir, 'plugin.sqlite');
    createSyntheticWordPressDb(pluginDb);
    const pdb = new DatabaseSync(pluginDb);
    pdb.prepare("UPDATE wp_options SET option_value = ? WHERE option_name = 'active_plugins'").run(
      'a:1:{i:0;s:19:"evil/evil-plugin.php";}',
    );
    pdb.close();
    assert.throws(() => sanitizeAndVerifyBaselineDb(pluginDb), /active_plugins/i);
  });
});

test('stageAndPublishBaseline, verifyBaselineEntry, quarantine, disk budget, and private restore with fresh salts & stock DB_NAME', () => {
  withTempDir((dir) => {
    const cacheBaseDir = path.join(dir, 'cache');
    const sourceWpRoot = path.join(dir, 'src-wp');
    const sourceDbPath = path.join(dir, 'src-db.sqlite');
    createSyntheticWpRoot(sourceWpRoot, { wpVersion: '7.2' });
    createSyntheticWordPressDb(sourceDbPath);

    // Reject webroot wp-content/database directory
    const badWpRoot = path.join(dir, 'bad-wp');
    createSyntheticWpRoot(badWpRoot, { wpVersion: '7.2' });
    mkdirSync(path.join(badWpRoot, 'wp-content', 'database', '.ht.secret'), { recursive: true });
    writeFileSync(path.join(badWpRoot, 'wp-content', 'database', '.ht.secret', '.ht.sqlite'), 'nope');
    assert.throws(
      () =>
        stageAndPublishBaseline({
          cacheBaseDir,
          key: 'bad-key',
          wpVersion: '7.2',
          sourceWpRootDir: badWpRoot,
          sourceDbPath,
        }),
      /database/i,
    );

    // Publish valid baseline
    const pub = stageAndPublishBaseline({
      cacheBaseDir,
      key: 'wp72-key-a',
      wpVersion: '7.2',
      sourceWpRootDir: sourceWpRoot,
      sourceDbPath,
    });
    assert.equal(pub.published, true);
    assert.equal(verifyBaselineEntry(pub.entryDir, 'wp72-key-a', '7.2').ok, true);

    // Restore into two independent sessions -> fresh unique salts, preserved stock DB_NAME, per-run siteurl, cache untouched
    const sess1 = path.join(dir, 'sess-1');
    const sess2 = path.join(dir, 'sess-2');
    mkdirSync(sess1, { recursive: true });
    mkdirSync(sess2, { recursive: true });

    const r1 = restoreBaselineToSession({
      entryDir: pub.entryDir,
      sessionDir: sess1,
      siteUrl: 'http://127.0.0.1:41111',
    });
    const r2 = restoreBaselineToSession({
      entryDir: pub.entryDir,
      sessionDir: sess2,
      siteUrl: 'http://127.0.0.1:42222',
    });

    const cfg1 = readFileSync(path.join(r1.wpRootDir, 'wp-config.php'), 'utf8');
    const cfg2 = readFileSync(path.join(r2.wpRootDir, 'wp-config.php'), 'utf8');
    assert.match(cfg1, /define\(\s*'DB_NAME',\s*'database_name_here'\s*\)/);
    assert.doesNotMatch(cfg1, /put your unique phrase here/);
    assert.notEqual(cfg1, cfg2, 'each run must receive unique cryptographic WP auth keys/salts');
    assert.equal(statSync(path.join(r1.wpRootDir, 'wp-config.php')).mode & 0o777, 0o600);

    const checkPrivateDb = (dbPath, expectedUrl) => {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const home = db.prepare("SELECT option_value FROM wp_options WHERE option_name = 'home'").get().option_value;
        const siteurl = db.prepare("SELECT option_value FROM wp_options WHERE option_name = 'siteurl'").get().option_value;
        const adminPass = db.prepare("SELECT user_pass FROM wp_users WHERE user_login = 'admin'").get().user_pass;
        assert.equal(home, expectedUrl);
        assert.equal(siteurl, expectedUrl);
        assert.ok(adminPass.startsWith('!disabled-session-'));
        return adminPass;
      } finally {
        db.close();
      }
    };
    const pass1 = checkPrivateDb(r1.dbPath, 'http://127.0.0.1:41111');
    const pass2 = checkPrivateDb(r2.dbPath, 'http://127.0.0.1:42222');
    assert.notEqual(pass1, pass2, 'each run must receive a unique unusable admin password');

    // 1. Verify 8 distinct salts inside cfg1 and cfg2, fresh across sessions, DB outside webroot
    const extractSalts = (cfgText) =>
      ['AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY', 'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT'].map((k) => {
        const m = new RegExp(`define\\(\\s*'${k}'\\s*,\\s*'([^']*)'\\s*\\);`).exec(cfgText);
        assert.ok(m, `Missing ${k} in wp-config.php`);
        return m[1];
      });
    const salts1 = extractSalts(cfg1);
    const salts2 = extractSalts(cfg2);
    assert.equal(new Set(salts1).size, 8, 'all 8 auth keys/salts must be distinct within session 1');
    assert.equal(new Set(salts2).size, 8, 'all 8 auth keys/salts must be distinct within session 2');
    for (let i = 0; i < 8; i += 1) {
      assert.notEqual(salts1[i], salts2[i], `salt index ${i} must differ across sessions`);
    }
    assert.equal(statSync(r1.wpRootDir).mode & 0o777, 0o700);
    assert.equal(statSync(r1.dbDir).mode & 0o777, 0o700);
    assert.equal(r1.dbPath.startsWith(r1.wpRootDir + path.sep), false, 'SQLite DB must live outside webroot');

    // Direct patchPrivateWpConfig / patchPrivateSqliteDb verification
    const directWp = path.join(dir, 'direct-wp');
    createSyntheticWpRoot(directWp);
    patchPrivateWpConfig(directWp);
    assert.equal(new Set(extractSalts(readFileSync(path.join(directWp, 'wp-config.php'), 'utf8'))).size, 8);
    const directDb = path.join(dir, 'direct.sqlite');
    createSyntheticWordPressDb(directDb);
    patchPrivateSqliteDb(directDb, 'http://127.0.0.1:43333');
    const ddb = new DatabaseSync(directDb, { readOnly: true });
    assert.equal(ddb.prepare("SELECT option_value FROM wp_options WHERE option_name = 'siteurl'").get().option_value, 'http://127.0.0.1:43333');
    ddb.close();

    // Cache entry itself remains pristine and valid
    assert.equal(verifyBaselineEntry(pub.entryDir, 'wp72-key-a', '7.2').ok, true);

    // Tampered file fails verification -> quarantine moves it out of live slot
    writeFileSync(path.join(pub.entryDir, 'wordpress', 'wp-load.php'), '<?php // tampered\n');
    const badVerify = verifyBaselineEntry(pub.entryDir, 'wp72-key-a', '7.2');
    assert.equal(badVerify.ok, false);
    quarantineBaselineEntry(cacheBaseDir, pub.entryDir, 'wp72-key-a');
    assert.equal(existsSync(pub.entryDir), false);

    // Disk budget enforces <= 2 cached entries
    for (const k of ['wp-7.2-k1', 'wp-7.2-k2', 'wp-7.2-k3']) {
      stageAndPublishBaseline({
        cacheBaseDir,
        key: k,
        wpVersion: '7.2',
        sourceWpRootDir: sourceWpRoot,
        sourceDbPath,
      });
    }
    enforceBaselineDiskBudget(cacheBaseDir, { maxVersions: 2 });
    const remainingEntries = readdirSync(cacheBaseDir).filter((n) => !n.startsWith('.'));
    assert.ok(remainingEntries.length <= 2, `Expected <=2 entries, got ${remainingEntries.join(', ')}`);

    // Symlink inside cached wordpress fails verification
    const remainingPath = path.join(cacheBaseDir, remainingEntries[0]);
    symlinkSync('/etc/hosts', path.join(remainingPath, 'wordpress', 'evil-link'));
    assert.equal(verifyBaselineEntry(remainingPath, remainingEntries[0], '7.2').ok, false);
  });
});

test('src/build/images.js lazy-loads sharp only on raster images (zero sharp load for SVG passthrough)', () => {
  const script = `
    import { registerHooks } from 'node:module';
    import { mkdtempSync, rmSync } from 'node:fs';
    import os from 'node:os';
    import path from 'node:path';

    let sharpRequested = false;
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === 'sharp' || specifier.startsWith('sharp/')) {
          sharpRequested = true;
          throw new Error('sharp must not be imported for SVG passthrough');
        }
        return nextResolve(specifier, context);
      },
    });

    const { ResponsiveImageProcessor } = await import('./src/build/images.js');
    const stagingDir = mkdtempSync(path.join(os.tmpdir(), 'gd37-lazy-sharp-'));
    try {
      const processor = new ResponsiveImageProcessor({ stagingDir });
      const res = await processor.processImage({
        buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"></svg>'),
        filename: 'logo.svg',
      });
      console.log(JSON.stringify({ ok: true, sharpRequested, kind: res.kind, width: res.width, height: res.height }));
    } finally {
      rmSync(stagingDir, { recursive: true, force: true });
    }
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.sharpRequested, false);
  assert.equal(parsed.kind, 'svg');
  assert.equal(parsed.width, 120);
  assert.equal(parsed.height, 40);
});

test('startEditGateway blocks internal bridge PHP probes externally and streams upstream GET bodies', async () => {
  let releaseSecondChunk;
  const secondChunkGate = new Promise((resolve) => {
    releaseSecondChunk = resolve;
  });

  const mockUpstream = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.searchParams.get('gutendocs_internal_login') === '1') {
      res.setHeader('Set-Cookie', 'wordpress_logged_in_test=abc; Path=/; HttpOnly');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, editUrl: '/wp-admin/post.php?post=100001&action=edit' }));
      return;
    }
    if (url.pathname === '/stream-test') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.write('chunk-one:');
      secondChunkGate.then(() => {
        res.end('chunk-two');
      });
      return;
    }
    if (url.pathname === '/stream-error') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.write('partial-ok');
      setTimeout(() => {
        res.socket?.destroy();
      }, 20);
      return;
    }
    if (url.pathname === '/no-content') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (url.pathname === '/not-modified') {
      res.writeHead(304);
      res.end();
      return;
    }
    if (url.pathname === '/echo-headers') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ headers: req.headers, url: req.url }));
      return;
    }
    if (url.pathname === '/redirect-test') {
      const port = mockUpstream.address().port;
      res.writeHead(302, { Location: `http://127.0.0.1:${port}/wp-admin/` });
      res.end();
      return;
    }
    if (url.pathname === '/wp-content/mu-plugins/gutendocs-bridge/assets/editor.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end('/* editor asset ok */');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`upstream:${url.pathname}`);
  });

  await new Promise((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = mockUpstream.address().port;

  const gateway = await startEditGateway({
    session: {
      mode: 'edit',
      loginSecret: 'login-sec-test',
      proxySecret: 'proxy-sec-test',
      playgroundPort: upstreamPort,
      playgroundOrigin: `http://127.0.0.1:${upstreamPort}`,
      homePostId: 100001,
    },
    host: '127.0.0.1',
    port: 0,
  });

  try {
    // Exchange launch token for gateway cookie
    const { token } = gateway.issueLaunchUrl();
    const sessRes = await fetch(`${gateway.localOrigin}/_gutendocs/session`, {
      method: 'POST',
      headers: {
        Origin: gateway.localOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ token }),
    });
    assert.equal(sessRes.status, 200);
    const cookieHeader = (sessRes.headers.getSetCookie?.() ?? [])
      .map((c) => c.split(';')[0])
      .join('; ');
    assert.match(cookieHeader, /gutendocs_gateway_session=/);

    // 1. Block internal PHP probes (including percent-encoded, double-encoded, backslash, traversal, PATH_INFO, malformed escapes, and mixed-case variants)
    const blockedPaths = [
      '/wp-content/mu-plugins/gutendocs-bridge/health-probe.php',
      '/wp-content/mu-plugins/gutendocs-bridge/HEALTH-PROBE.PHP',
      '/wp-content/mu-plugins/gutendocs-bridge/health-probe.php/foo',
      '/wp-content/mu-plugins/gutendocs-bridge/%68ealth-probe.php',
      '/wp-content/mu-plugins/gutendocs-bridge/%2568ealth-probe.php',
      '/wp-content/mu-plugins/gutendocs-bridge/assets/%2e%2e/health-probe.php/x',
      '/wp-content/mu-plugins/gutendocs-bridge/%ZZhealth-probe.php',
      '/wp-content/mu-plugins/gutendocs-bridge/%E0%A4%A',
      '/wp-content/mu-plugins/gutendocs-bridge\\health-probe.php',
      '/wp-content/mu-plugins/gutendocs-bridge/assets/../health-probe.php',
      '/wp-content/mu-plugins/gutendocs-bridge//health-probe.php',
      '/wp-content/mu-plugins/gutendocs-bridge/./health-probe.php',
      '/wp-content/mu-plugins/gutendocs-bridge/baseline-capture.php',
      '/wp-content/mu-plugins/gutendocs-bridge/gutendocs-bridge.php',
      '/wp-content/mu-plugins/gutendocs-bridge/includes/helper.php',
      '/?gutendocs_health=1',
      '/?gutendocs.health=1',
      '/?gutendocs_internal_login=1',
      '/?gutendocs.internal_login=1',
    ];
    for (const p of blockedPaths) {
      const r = await fetch(`${gateway.localOrigin}${p}`, {
        headers: { Cookie: cookieHeader },
      });
      assert.equal(r.status, 403, `Expected 403 for internal bridge route ${p}, got ${r.status}`);
    }
    const postHealth = await fetch(`${gateway.localOrigin}/?gutendocs_health=1`, {
      method: 'POST',
      headers: { Cookie: cookieHeader, Origin: gateway.localOrigin },
    });
    assert.equal(postHealth.status, 403, 'POST /?gutendocs_health=1 must be rejected');

    // 1c. Redaction helpers must scrub X-Gutendocs-Health-Challenge
    const rawHeaderLine = 'X-Gutendocs-Health-Challenge: secret-challenge-value-123456';
    assert.equal(redactSecrets(rawHeaderLine), 'X-Gutendocs-Health-Challenge: [REDACTED]');
    assert.equal(sanitizeCliText(rawHeaderLine), 'X-Gutendocs-Health-Challenge: [REDACTED]');

    // 1b. Client-supplied internal secret/challenge headers must be stripped before proxying
    const hdrRes = await fetch(`${gateway.localOrigin}/echo-headers`, {
      headers: {
        Cookie: cookieHeader,
        'X-Gutendocs-Health-Challenge': 'spoofed-challenge',
        'X-Gutendocs-Login-Secret': 'spoofed-login',
        'X-Gutendocs-Proxy-Secret': 'spoofed-proxy',
      },
    });
    assert.equal(hdrRes.status, 200);
    const echoed = await hdrRes.json();
    assert.equal(echoed.headers['x-gutendocs-health-challenge'], undefined);
    assert.equal(echoed.headers['x-gutendocs-login-secret'], undefined);
    assert.equal(echoed.headers['x-gutendocs-proxy-secret'], 'proxy-sec-test');

    // 2. Allow legitimate static assets under gutendocs-bridge/assets/
    const assetRes = await fetch(
      `${gateway.localOrigin}/wp-content/mu-plugins/gutendocs-bridge/assets/editor.js`,
      { headers: { Cookie: cookieHeader } },
    );
    assert.equal(assetRes.status, 200);
    assert.match(await assetRes.text(), /editor asset ok/);

    // 3. Prove GET body streaming delivers chunk 1 BEFORE upstream ends
    const streamRes = await fetch(`${gateway.localOrigin}/stream-test`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(streamRes.status, 200);
    assert.equal(streamRes.headers.get('cache-control'), 'no-store');
    assert.equal(streamRes.headers.get('content-length'), null, 'streamed GET must not buffer content-length');
    const reader = streamRes.body.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    assert.equal(Buffer.from(first.value).toString('utf8'), 'chunk-one:');
    // Now release chunk 2 from upstream
    releaseSecondChunk();
    const restChunks = [];
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      restChunks.push(Buffer.from(next.value).toString('utf8'));
    }
    assert.equal(restChunks.join(''), 'chunk-two');

    // 3b. Streaming error after headers sent must destroy the response instead of appending JSON error text
    const streamErrRes = await fetch(`${gateway.localOrigin}/stream-error`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(streamErrRes.status, 200);
    let errText = '';
    try {
      errText = await streamErrRes.text();
    } catch {
      errText = '';
    }
    assert.doesNotMatch(errText, /Gateway proxy error/i, 'Post-header stream error must never append JSON error body');

    // 4. 204, 304, HEAD, and 302 Location rewrite still work cleanly
    const res204 = await fetch(`${gateway.localOrigin}/no-content`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(res204.status, 204);

    const res304 = await fetch(`${gateway.localOrigin}/not-modified`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(res304.status, 304);

    const resHead = await fetch(`${gateway.localOrigin}/wp-content/mu-plugins/gutendocs-bridge/assets/editor.js`, {
      method: 'HEAD',
      headers: { Cookie: cookieHeader },
    });
    assert.equal(resHead.status, 200);

    const res302 = await fetch(`${gateway.localOrigin}/redirect-test`, {
      redirect: 'manual',
      headers: { Cookie: cookieHeader },
    });
    assert.equal(res302.status, 302);
    assert.equal(res302.headers.get('location'), `${gateway.localOrigin}/wp-admin/`);
  } finally {
    releaseSecondChunk();
    await gateway.stop();
    await new Promise((resolve) => mockUpstream.close(resolve));
  }
});

test('startPlaygroundSession Cut 2 selects single-request Blueprint only for bundled PHP-free theme + zero plugins, and Cut 3 immediately retries initial 302 self-redirect on health-probe.php', async () => {
  await withTempDirAsync(async (dir) => {
    const createProject = (sub, { withPlugin = false, withProjectPhpTheme = false } = {}) => {
      const pDir = path.join(dir, sub);
      mkdirSync(path.join(pDir, 'docs', 'pages'), { recursive: true });
      writeFileSync(
        path.join(pDir, 'gutendocs.json'),
        JSON.stringify({ version: 1, title: 'Cut Test', wordpress: '7.2' }),
      );
      writeFileSync(
        path.join(pDir, 'docs', 'pages', 'index.md'),
        '---\ntitle: Home\n---\n\nHello.\n',
      );
      if (withPlugin) {
        mkdirSync(path.join(pDir, 'plugins', 'demo'), { recursive: true });
        writeFileSync(
          path.join(pDir, 'plugins', 'demo', 'demo.php'),
          '<?php\n/*\n * Plugin Name: Demo\n */\n',
        );
      }
      if (withProjectPhpTheme) {
        // Even if named "gutendocs", a project override theme must NEVER take single-request fast path
        mkdirSync(path.join(pDir, 'themes', 'gutendocs'), { recursive: true });
        writeFileSync(
          path.join(pDir, 'themes', 'gutendocs', 'style.css'),
          '/* Theme Name: Custom Gutendocs */\n',
        );
        writeFileSync(
          path.join(pDir, 'themes', 'gutendocs', 'functions.php'),
          '<?php // custom php\n',
        );
      }
      return loadConfig(pDir);
    };

    const runWithMock = async (config, { simulateInitial302 = false } = {}) => {
      let capturedBlueprint = null;
      let capturedCfg = null;
      const fetchCalls = [];
      const session = await startPlaygroundSession({
        config,
        mode: 'build',
        playgroundCliPath: '/fake/wp-playground.js',
        pollIntervalMs: simulateInitial302 ? 500 : 10, // Large poll interval only on 302 retry case
        verifyLoopback: async () => {},
        spawnImpl: (_bin, args) => {
          const bpIdx = args.indexOf('--blueprint');
          capturedBlueprint = JSON.parse(readFileSync(args[bpIdx + 1], 'utf8'));
          const ipcIdx = args.indexOf('/gutendocs-ipc');
          const ipcDir = args[ipcIdx - 1];
          capturedCfg = extractBridgeConfig(args);
          const child = new EventEmitter();
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.exitCode = null;
          child.killed = false;
          child.kill = () => {
            child.killed = true;
            child.exitCode = 0;
            queueMicrotask(() => child.emit('exit', 0, 'SIGTERM'));
            return true;
          };
          queueMicrotask(() => {
            writeFileSync(
              path.join(ipcDir, 'bootstrap-status.json'),
              JSON.stringify({
                ok: true,
                protocolVersion: 1,
                wordpressVersion: '7.2',
                theme: config.theme || 'gutendocs',
                activatedPlugins: [],
                importedCount: 1,
                homePostId: 100001,
                keyToPostId: { 'pages/index': 100001 },
              }),
            );
          });
          return child;
        },
        fetchImpl: async (url, init) => {
          fetchCalls.push({ url, headers: init?.headers || {}, t: performance.now() });
          if (simulateInitial302 && fetchCalls.length === 1) {
            return {
              ok: false,
              status: 302,
              headers: new Headers({ location: '/wp-content/mu-plugins/gutendocs-bridge/health-probe.php' }),
            };
          }
          return writeValidHealthResponse({
            sessionId: capturedCfg?.sessionId,
            challenge: init?.headers?.['X-Gutendocs-Health-Challenge'] ?? capturedCfg?.healthChallenge,
            theme: config.theme || 'gutendocs',
          });
        },
      });
      await session.stop();
      return { blueprint: capturedBlueprint, fetchCalls };
    };

    // 1. Bundled PHP-free theme + 0 plugins -> single runPHP step + immediate 302 self-retry
    const bundled = await runWithMock(createProject('bundled'), { simulateInitial302: true });
    const bundledRunPhp = bundled.blueprint.steps.filter((s) => s.step === 'runPHP');
    assert.equal(bundledRunPhp.length, 1, 'Expected single runPHP step for bundled PHP-free theme with 0 plugins');
    assert.match(bundledRunPhp[0].code, /gutendocs_bootstrap_activate\(\);[\s\S]*gutendocs_bootstrap_import\(\);/);
    assert.equal(bundled.fetchCalls.length, 2, 'Expected immediate retry after initial 302 self-redirect');
    assert.match(bundled.fetchCalls[0].url, /\/wp-content\/mu-plugins\/gutendocs-bridge\/health-probe\.php$/);
    assert.ok(bundled.fetchCalls[0].headers['X-Gutendocs-Health-Challenge'], 'Expected per-run health challenge header');
    assert.ok(
      bundled.fetchCalls[1].t - bundled.fetchCalls[0].t < 200,
      `Expected immediate 302 retry without sleeping 500ms pollIntervalMs (delta=${(bundled.fetchCalls[1].t - bundled.fetchCalls[0].t).toFixed(1)}ms)`,
    );

    // 2. With plugin -> must keep 2-request activate + import Blueprint
    const withPlugin = await runWithMock(createProject('with-plugin', { withPlugin: true }));
    const pluginRunPhp = withPlugin.blueprint.steps.filter((s) => s.step === 'runPHP');
    assert.equal(pluginRunPhp.length, 2, 'Expected 2 runPHP steps when project plugins exist');

    // 3. With project theme override (even named "gutendocs") -> must keep 2-request Blueprint
    const withTheme = await runWithMock(createProject('with-theme', { withProjectPhpTheme: true }));
    const themeRunPhp = withTheme.blueprint.steps.filter((s) => s.step === 'runPHP');
    assert.equal(themeRunPhp.length, 2, 'Expected 2 runPHP steps when project overrides theme');

    // 4. Same-slug PHP-free project theme named "gutendocs" -> must STILL keep 2-request Blueprint
    const withSameSlugNoPhp = await runWithMock(
      createMinimalProject(dir, 'same-slug-no-php', { themeOverride: { slug: 'gutendocs', withPhp: false } }),
    );
    assert.equal(
      withSameSlugNoPhp.blueprint.steps.filter((s) => s.step === 'runPHP').length,
      2,
      'Same-slug project replacement must never take single-request fast path',
    );

    // 5. Different project theme slug -> must keep 2-request Blueprint
    const withOtherTheme = await runWithMock(
      createMinimalProject(dir, 'other-theme', { themeOverride: { slug: 'docs-custom', withPhp: false } }),
    );
    assert.equal(
      withOtherTheme.blueprint.steps.filter((s) => s.step === 'runPHP').length,
      2,
      'Non-bundled project theme must keep 2-request Blueprint',
    );

    // 6. Missing bundled theme fallback -> must keep 2-request Blueprint
    let fallbackBlueprint = null;
    let fallbackCfg = null;
    const fallbackSession = await startPlaygroundSession({
      config: createMinimalProject(dir, 'missing-bundled-theme'),
      mode: 'build',
      bundledThemeDir: path.join(dir, 'nonexistent-bundled-theme'),
      playgroundCliPath: '/fake/wp-playground.js',
      pollIntervalMs: 10,
      verifyLoopback: async () => {},
      spawnImpl: (_bin, args) => {
        const bpIdx = args.indexOf('--blueprint');
        fallbackBlueprint = JSON.parse(readFileSync(args[bpIdx + 1], 'utf8'));
        const ipcDir = args[args.indexOf('/gutendocs-ipc') - 1];
        fallbackCfg = extractBridgeConfig(args);
        return createFakeChild({ onSpawn: () => writeBootstrapOk(ipcDir) });
      },
      fetchImpl: async () => writeValidHealthResponse({ sessionId: fallbackCfg?.sessionId, challenge: fallbackCfg?.healthChallenge }),
    });
    await fallbackSession.stop();
    assert.equal(
      fallbackBlueprint.steps.filter((s) => s.step === 'runPHP').length,
      2,
      'Missing bundled theme fallback must keep 2-request Blueprint',
    );
  });
});

// =============================================================================
// GD-37 comprehensive acceptance coverage (internal-docs/architecture/wp-baseline-tests.md)
// =============================================================================

test('resolveBaselineCacheDir rejects unsafe destinations (traversal, symlinks, special files, package/prefix/project/output) and cleanup preserves sibling sentinels', async () => {
  await withTempDirAsync(async (dir) => {
    await withIsolatedEnvAsync(dir, {}, async () => {
      const outside = path.join(dir, 'outside');
      mkdirSync(outside, { recursive: true, mode: 0o700 });

      const linkDest = path.join(dir, 'cache-link');
      symlinkSync(outside, linkDest);

      const linkParent = path.join(dir, 'parent-link');
      symlinkSync(outside, linkParent);
      const viaParentLink = path.join(linkParent, 'wp-baselines');

      const regularFile = path.join(dir, 'not-a-dir');
      writeFileSync(regularFile, 'sentinel');

      let fifoPath = null;
      if (process.platform === 'linux') {
        fifoPath = path.join(dir, 'cache-fifo');
        try {
          execFileSync('mkfifo', [fifoPath], { stdio: 'ignore' });
        } catch {
          fifoPath = null;
        }
      }

      const npmPrefix = path.join(dir, 'npm-prefix');
      mkdirSync(npmPrefix, { recursive: true });

      const unsafeCases = [
        ['relative GUTENDOCS_CACHE_DIR', { env: { GUTENDOCS_CACHE_DIR: 'relative/cache' } }],
        ['filesystem root', { baselineCacheDir: '/' }],
        ['traversal in GUTENDOCS_CACHE_DIR', { env: { GUTENDOCS_CACHE_DIR: `${dir}/a/../../escape` } }],
        ['traversal in baselineCacheDir', { baselineCacheDir: `${dir}/a/../b` }],
        ['symlink destination', { baselineCacheDir: linkDest }],
        ['symlink parent escape', { baselineCacheDir: viaParentLink }],
        ['regular file destination', { baselineCacheDir: regularFile }],
        ['installed package root', { baselineCacheDir: REPO_ROOT, excludedRoots: [REPO_ROOT] }],
        ['inside installed package', { baselineCacheDir: path.join(REPO_ROOT, '.cache-bad'), excludedRoots: [REPO_ROOT] }],
        ['npm prefix', { baselineCacheDir: npmPrefix, excludedRoots: [npmPrefix], env: { npm_config_prefix: npmPrefix } }],
      ];
      if (fifoPath) {
        unsafeCases.push(['FIFO special file', { baselineCacheDir: fifoPath }]);
      }

      for (const [label, opts] of unsafeCases) {
        assert.throws(
          () => resolveBaselineCacheDir(opts),
          `Expected resolveBaselineCacheDir to reject ${label}`,
        );
      }

      // Project root and build output must fail closed promptly (never spawn Playground, zero mutations)
      const cfg = createMinimalProject(dir, 'unsafe-proj');
      mkdirSync(cfg.paths.output, { recursive: true });
      for (const [label, badCache] of [
        ['projectRoot', cfg.projectRoot],
        ['outputDir', cfg.paths.output],
      ]) {
        assert.throws(
          () => resolveBaselineCacheDir({ baselineCacheDir: badCache, excludedRoots: [cfg.projectRoot, cfg.paths.output] }),
          `Expected resolveBaselineCacheDir to reject ${label} via excludedRoots`,
        );
        const beforeIntegrity = snapshotDirIntegrity(cfg.projectRoot);
        let spawnCount = 0;
        let badCfg = null;
        await assertSessionRejects(
          {
            config: cfg,
            mode: 'build',
            baselineCacheDir: badCache,
            startupTimeoutMs: 5000,
            playgroundCliPath: resolvePlaygroundCliPath(),
            pollIntervalMs: 10,
            verifyLoopback: async () => {},
            spawnImpl: (_bin, args) => {
              spawnCount += 1;
              const ipcDir = args[args.indexOf('/gutendocs-ipc') - 1];
              badCfg = extractBridgeConfig(args);
              return createFakeChild({ onSpawn: () => writeBootstrapOk(ipcDir) });
            },
            fetchImpl: async () => writeValidHealthResponse({ sessionId: badCfg?.sessionId, challenge: badCfg?.healthChallenge }),
          },
          (err) => err?.code === 'ERR_INVALID_CACHE_DIR' && err?.stage === 'cache',
          `${label} must fail closed on invalid baselineCacheDir instead of bypassing`,
        );
        assert.equal(spawnCount, 0, `${label} must never spawn Playground`);
        // Compare integrity (type, size, mtimeMs, ino, mode, sha256), excluding atimeMs which DocumentStore.initialize() updates on read
        assert.deepEqual(snapshotDirIntegrity(cfg.projectRoot), beforeIntegrity, `${label} must leave projectRoot files and metadata untouched`);
        assert.equal(existsSync(path.join(badCache, '.locks')), false, `${label} must never receive .locks/`);
        assert.equal(existsSync(path.join(badCache, 'wp-baselines')), false, `${label} must never receive wp-baselines/`);
      }

      // Sibling sentinel preservation during disk budget enforcement and quarantine
      const cacheRoot = path.join(dir, 'good-cache');
      const baselineDir = path.join(cacheRoot, 'wp-baselines');
      const siblingFile = path.join(cacheRoot, 'sibling-sentinel.txt');
      const siblingDir = path.join(cacheRoot, 'sibling-dir');
      mkdirSync(siblingDir, { recursive: true });
      writeFileSync(siblingFile, 'keep-me-intact');
      writeFileSync(path.join(siblingDir, 'keep.json'), '{"ok":true}');

      const srcWp = path.join(dir, 'src-wp');
      const srcDb = path.join(dir, 'src-db.sqlite');
      createSyntheticWpRoot(srcWp);
      createSyntheticWordPressDb(srcDb);

      for (const k of ['k1', 'k2', 'k3']) {
        stageAndPublishBaseline({ cacheBaseDir: baselineDir, key: k, wpVersion: '7.2', sourceWpRootDir: srcWp, sourceDbPath: srcDb });
      }
      quarantineBaselineEntry(baselineDir, path.join(baselineDir, 'k2'), 'k2');
      enforceBaselineDiskBudget(baselineDir, { maxVersions: 1 });

      assert.equal(readFileSync(siblingFile, 'utf8'), 'keep-me-intact');
      assert.equal(readFileSync(path.join(siblingDir, 'keep.json'), 'utf8'), '{"ok":true}');
    });
  });
});

test('GUTENDOCS_DISABLE_WP_BASELINE=1 and disableBaseline leave seeded cache bytes, mtime, and atime untouched', async () => {
  await withTempDirAsync(async (dir) => {
    await withIsolatedEnvAsync(dir, {}, async ({ cacheDir: envCacheDir }) => {
      const baselineDir = path.join(envCacheDir, 'wp-baselines');
      const srcWp = path.join(dir, 'src-wp');
      const srcDb = path.join(dir, 'src-db.sqlite');
      createSyntheticWpRoot(srcWp);
      createSyntheticWordPressDb(srcDb);

      const cliPath = resolvePlaygroundCliPath();
      const rt = resolvePlaygroundRuntimeIdentity(cliPath);
      const { key } = computeBaselineKey({ wpVersion: '7.2', phpVersion: BASELINE_PHP_VERSION, runtimeIdentity: rt, bridgeDir: BRIDGE_DIR });

      stageAndPublishBaseline({ cacheBaseDir: baselineDir, key, wpVersion: '7.2', sourceWpRootDir: srcWp, sourceDbPath: srcDb });

      // Seed an old staging dir that eviction would sweep if bypass failed
      const staleStaging = path.join(baselineDir, `.staging-old-999999999-deadbeef`);
      mkdirSync(staleStaging, { recursive: true });
      writeFileSync(path.join(staleStaging, 'leftover.txt'), 'untouched-staging');

      const backdated = new Date('2020-01-01T00:00:00.000Z');
      const backdateAll = (root) => {
        for (const name of readdirSync(root)) {
          const full = path.join(root, name);
          if (statSync(full).isDirectory()) backdateAll(full);
          utimesSync(full, backdated, backdated);
        }
        utimesSync(root, backdated, backdated);
      };
      backdateAll(baselineDir);

      const beforeStat = snapshotStatOnly(baselineDir);
      const cfg = createMinimalProject(dir, 'bypass-proj');

      for (const [label, envVal, optDisable] of [
        ['GUTENDOCS_DISABLE_WP_BASELINE=1', '1', false],
        ['disableBaseline: true', undefined, true],
      ]) {
        if (envVal !== undefined) process.env.GUTENDOCS_DISABLE_WP_BASELINE = envVal;
        else delete process.env.GUTENDOCS_DISABLE_WP_BASELINE;

        let bypassCfg = null;
        const session = await startPlaygroundSession({
          config: cfg,
          mode: 'build',
          disableBaseline: optDisable,
          baselineCacheDir: baselineDir,
          playgroundCliPath: cliPath,
          pollIntervalMs: 10,
          verifyLoopback: async () => {},
          spawnImpl: (_bin, args) => {
            const ipcDir = args[args.indexOf('/gutendocs-ipc') - 1];
            bypassCfg = extractBridgeConfig(args);
            return createFakeChild({ onSpawn: () => writeBootstrapOk(ipcDir) });
          },
          fetchImpl: async () => writeValidHealthResponse({ sessionId: bypassCfg?.sessionId, challenge: bypassCfg?.healthChallenge }),
        });
        assert.equal(session.baselineMode, 'disabled', `${label} must report disabled`);
        await session.stop();

        // Check stat (incl. atimeMs, mtimeMs, ino, mode) BEFORE reading any file bytes so the test itself never bumps atimeMs
        assert.deepEqual(snapshotStatOnly(baselineDir), beforeStat, `${label} must leave seeded cache stat/mtime/atime untouched`);
      }
      // Now verify file contents/digests were preserved as well
      const afterDigests = snapshotTree(baselineDir);
      assert.equal(Object.keys(afterDigests).length, Object.keys(beforeStat).length);
      assert.equal(readFileSync(path.join(staleStaging, 'leftover.txt'), 'utf8'), 'untouched-staging');
    });
  });
});

test('computeBaselineKey reacts to all compatibility inputs with package version fixed at 0.0.0; project/mode/theme/credentials reuse key; exact pins never drift', async () => {
  await withTempDirAsync(async (dir) => {
    const cliPath = resolvePlaygroundCliPath();
    const id = resolvePlaygroundRuntimeIdentity(cliPath);
    const bridgeCopy = path.join(dir, 'bridge-copy');
    cpSync(BRIDGE_DIR, bridgeCopy, { recursive: true });

    const base = computeBaselineKey({ wpVersion: '7.2', phpVersion: '8.3', runtimeIdentity: id, bridgeDir: bridgeCopy });

    // Vary phpVersion, wordpressVersionPkg, and @php-wasm/node / @php-wasm/node-8-3 fields independently
    assert.notEqual(
      base.key,
      computeBaselineKey({ wpVersion: '7.2', phpVersion: '8.2', runtimeIdentity: id, bridgeDir: bridgeCopy }).key,
    );
    assert.notEqual(
      base.key,
      computeBaselineKey({ wpVersion: '7.2', phpVersion: '8.3', runtimeIdentity: { ...id, wordpressVersionPkg: '9.9.9' }, bridgeDir: bridgeCopy }).key,
    );
    for (const [field, value] of [
      ['phpWasmNodeVersion', '9.9.9'],
      ['phpWasmNodeEntrySha256', '1'.repeat(64)],
      ['phpWasmNode83Version', '9.9.9'],
      ['phpWasmNode83Digest', '2'.repeat(64)],
    ]) {
      assert.notEqual(
        base.key,
        computeBaselineKey({ wpVersion: '7.2', phpVersion: '8.3', runtimeIdentity: { ...id, [field]: value }, bridgeDir: bridgeCopy }).key,
        `Varying ${field} must change baseline key`,
      );
    }

    // Missing baseline-capture.php must throw rather than hashing a placeholder
    const emptyBridge = path.join(dir, 'empty-bridge');
    mkdirSync(emptyBridge, { recursive: true });
    assert.throws(
      () => computeBaselineKey({ wpVersion: '7.2', phpVersion: '8.3', runtimeIdentity: id, bridgeDir: emptyBridge }),
      /baseline-capture\.php|capture helper/i,
    );

    // Mutate baseline-capture.php with package.json fixed at 0.0.0
    const capPath = path.join(bridgeCopy, 'baseline-capture.php');
    writeFileSync(capPath, `${readFileSync(capPath, 'utf8')}\n// capture change\n`);
    assert.notEqual(
      base.key,
      computeBaselineKey({ wpVersion: '7.2', phpVersion: '8.3', runtimeIdentity: id, bridgeDir: bridgeCopy }).key,
      'Changing baseline-capture.php must change cache key even when package.json version is 0.0.0',
    );

    // Mutate sanitization/schema logic and format revision in a copied baseline.js loaded in a child process
    const modCopyDir = path.join(dir, 'mod-copy');
    mkdirSync(modCopyDir, { recursive: true });
    const baselineCopyPath = path.join(modCopyDir, 'baseline.js');
    const origSource = readFileSync(path.join(REPO_ROOT, 'src', 'playground', 'baseline.js'), 'utf8');
    writeFileSync(baselineCopyPath, origSource);
    writeFileSync(path.join(modCopyDir, 'package.json'), JSON.stringify({ name: 'test', version: '0.0.0', type: 'module' }));

    const keyFromCopy = async (mutatedSource) => {
      writeFileSync(baselineCopyPath, mutatedSource);
      const res = await spawnNodeModuleScript(`
        import { computeBaselineKey } from ${JSON.stringify(pathToFileURL(baselineCopyPath).href)};
        const out = computeBaselineKey({
          wpVersion: '7.2',
          phpVersion: '8.3',
          runtimeIdentity: ${JSON.stringify(id)},
          bridgeDir: ${JSON.stringify(BRIDGE_DIR)},
        });
        console.log(JSON.stringify(out));
      `);
      assert.equal(res.code, 0, res.stderr);
      return JSON.parse(res.stdout.trim());
    };

    const origFromCopy = await keyFromCopy(origSource);
    const schemaMutated = await keyFromCopy(origSource.replace('export const BASELINE_SCHEMA_VERSION = 1;', 'export const BASELINE_SCHEMA_VERSION = 2;'));
    assert.notEqual(origFromCopy.key, schemaMutated.key, 'Changing format/schema revision must change key');

    const sanitizeMutated = await keyFromCopy(
      origSource.replace("db.exec('DELETE FROM wp_posts');", "db.exec('DELETE FROM wp_posts'); /* schema-sanitize-change */"),
    );
    assert.notEqual(
      origFromCopy.key,
      sanitizeMutated.key,
      'Changing sanitization/schema code in baseline.js must change key even when package.json version stays 0.0.0',
    );

    // Exact key reuse across project, mode, active theme, plugins, and session credentials
    assert.deepEqual(
      computeBaselineKey({ wpVersion: '7.2', phpVersion: '8.3', runtimeIdentity: id, bridgeDir: BRIDGE_DIR, projectRoot: '/proj/a', mode: 'edit', theme: 'alpha', plugins: ['p1'], loginSecret: 's1' }),
      computeBaselineKey({ wpVersion: '7.2', phpVersion: '8.3', runtimeIdentity: id, bridgeDir: BRIDGE_DIR, projectRoot: '/proj/b', mode: 'build', theme: 'beta', plugins: [], loginSecret: 's2' }),
    );

    // Exact WordPress pin never calls network and never drifts; latest resolves once
    let fetchCalls = 0;
    const pinned = await resolveWordPressVersion('6.8.1', {
      cacheDir: path.join(dir, 'empty-wp-cache'),
      fetchImpl: async () => {
        fetchCalls += 1;
        throw new Error('exact pin must not query network');
      },
    });
    assert.equal(pinned.resolved, '6.8.1');
    assert.equal(fetchCalls, 0);

    const latest = await resolveWordPressVersion('latest', {
      cacheDir: path.join(dir, 'empty-wp-cache'),
      fetchImpl: async () => {
        fetchCalls += 1;
        return { ok: true, json: async () => ({ offers: [{ response: 'upgrade', current: '7.2' }] }) };
      },
    });
    assert.equal(latest.resolved, '7.2');
    assert.equal(fetchCalls, 1);
  });
});

test('stageAndPublishBaseline rejects failures before backup, during copy, before manifest, and before rename with no partial hit or staging remnants', () => {
  withTempDir((dir) => {
    const cacheBaseDir = path.join(dir, 'cache');
    const goodWp = path.join(dir, 'good-wp');
    const goodDb = path.join(dir, 'good.sqlite');
    createSyntheticWpRoot(goodWp, { wpVersion: '7.2' });
    createSyntheticWordPressDb(goodDb);

    const assertNoRemnants = (key) => {
      assert.equal(existsSync(path.join(cacheBaseDir, key)), false, `No partial live entry allowed for ${key}`);
      const leftovers = existsSync(cacheBaseDir) ? readdirSync(cacheBaseDir).filter((n) => n.startsWith('.staging-')) : [];
      assert.deepEqual(leftovers, [], `Staging must be cleaned up after failed publish for ${key}`);
    };

    // 1. Before backup: missing and empty DB
    const emptyDb = path.join(dir, 'empty.sqlite');
    writeFileSync(emptyDb, '');
    for (const [key, dbPath] of [['no-db', path.join(dir, 'missing.sqlite')], ['empty-db', emptyDb]]) {
      assert.throws(() => stageAndPublishBaseline({ cacheBaseDir, key, wpVersion: '7.2', sourceWpRootDir: goodWp, sourceDbPath: dbPath }));
      assertNoRemnants(key);
    }

    // 2. During copy: symlink, wp-content/db.php, unexpected plugin, unexpected theme, .log, .sqlite
    const variants = [
      ['symlink-root', (r) => symlinkSync('/etc/hosts', path.join(r, 'leak-link'))],
      ['db-dropin', (r) => writeFileSync(path.join(r, 'wp-content', 'db.php'), '<?php // bad')],
      ['extra-plugin', (r) => { mkdirSync(path.join(r, 'wp-content', 'plugins', 'evil'), { recursive: true }); writeFileSync(path.join(r, 'wp-content', 'plugins', 'evil', 'evil.php'), '<?php'); }],
      ['extra-theme', (r) => { mkdirSync(path.join(r, 'wp-content', 'themes', 'custom'), { recursive: true }); writeFileSync(path.join(r, 'wp-content', 'themes', 'custom', 'style.css'), '/* */'); }],
      ['log-file', (r) => writeFileSync(path.join(r, 'wp-content', 'leftover.log'), 'secret')],
      ['sqlite-file', (r) => writeFileSync(path.join(r, 'wp-content', 'stray.sqlite'), 'db')],
      ['wrong-version', (r) => writeFileSync(path.join(r, 'wp-includes', 'version.php'), "<?php\n$wp_version = '6.9';\n")],
      ['missing-version', (r) => rmSync(path.join(r, 'wp-includes', 'version.php'))],
    ];
    for (const [label, mutate] of variants) {
      const wpDir = path.join(dir, `bad-${label}`);
      createSyntheticWpRoot(wpDir, { wpVersion: '7.2' });
      mutate(wpDir);
      assert.throws(
        () => stageAndPublishBaseline({ cacheBaseDir, key: label, wpVersion: '7.2', sourceWpRootDir: wpDir, sourceDbPath: goodDb }),
        `Expected rejection for ${label}`,
      );
      assertNoRemnants(label);
    }

    // 3. Before manifest: oversized returns { published: false, reason: 'oversized' }
    const oversized = stageAndPublishBaseline({
      cacheBaseDir,
      key: 'too-big',
      wpVersion: '7.2',
      sourceWpRootDir: goodWp,
      sourceDbPath: goodDb,
      maxTotalBytes: 128,
    });
    assert.equal(oversized.published, false);
    assert.equal(oversized.reason, 'oversized');
    assertNoRemnants('too-big');

    // 4. Before rename / partial live dir without manifest.json
    const partialEntry = path.join(cacheBaseDir, 'partial-no-manifest');
    mkdirSync(path.join(partialEntry, 'wordpress'), { recursive: true });
    assert.equal(verifyBaselineEntry(partialEntry, 'partial-no-manifest', '7.2').ok, false);
  });
});

test('verifyBaselineEntry detects corrupt DB, missing core schema table, bad manifest, same-length digest mismatch, count mismatch, core tamper, forbidden dirs, and sidecars', () => {
  withTempDir((dir) => {
    const cacheBaseDir = path.join(dir, 'cache');
    const srcWp = path.join(dir, 'src-wp');
    const srcDb = path.join(dir, 'src.sqlite');
    createSyntheticWpRoot(srcWp, { wpVersion: '7.2' });
    createSyntheticWordPressDb(srcDb);

    const makeCopy = (name) => {
      const pub = stageAndPublishBaseline({ cacheBaseDir, key: name, wpVersion: '7.2', sourceWpRootDir: srcWp, sourceDbPath: srcDb });
      assert.equal(verifyBaselineEntry(pub.entryDir, name, '7.2').ok, true);
      return pub.entryDir;
    };
    const readManifest = (entryDir) => JSON.parse(readFileSync(path.join(entryDir, 'manifest.json'), 'utf8'));
    const writeManifest = (entryDir, m) => writeFileSync(path.join(entryDir, 'manifest.json'), JSON.stringify(m, null, 2));

    // 1. Corrupt DB bytes
    const corruptDb = makeCopy('corrupt-db');
    writeFileSync(path.join(corruptDb, 'db', 'site.sqlite'), 'not a sqlite db');
    assert.equal(verifyBaselineEntry(corruptDb, 'corrupt-db', '7.2').ok, false);

    // 2. Missing core schema table EVEN when manifest DB size+sha256 match
    const missingTable = makeCopy('missing-table');
    const dbPath = path.join(missingTable, 'db', 'site.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec('DROP TABLE wp_posts');
    db.close();
    const mtManifest = readManifest(missingTable);
    mtManifest.db.size = statSync(dbPath).size;
    mtManifest.db.sha256 = sha256File(dbPath);
    writeManifest(missingTable, mtManifest);
    assert.equal(verifyBaselineEntry(missingTable, 'missing-table', '7.2').ok, false, 'Missing core table must fail verification even when digest matches');

    // 3. Corrupt manifest JSON & metadata mismatches
    const badJson = makeCopy('bad-json');
    writeFileSync(path.join(badJson, 'manifest.json'), '{broken');
    assert.equal(verifyBaselineEntry(badJson, 'bad-json', '7.2').ok, false);

    const badMeta = makeCopy('bad-meta');
    const bm = readManifest(badMeta);
    writeManifest(badMeta, { ...bm, schemaVersion: BASELINE_SCHEMA_VERSION + 1 });
    assert.equal(verifyBaselineEntry(badMeta, 'bad-meta', '7.2').ok, false);
    writeManifest(badMeta, { ...bm, key: 'wrong-key' });
    assert.equal(verifyBaselineEntry(badMeta, 'bad-meta', '7.2').ok, false);
    writeManifest(badMeta, { ...bm, wpVersion: '6.9' });
    assert.equal(verifyBaselineEntry(badMeta, 'bad-meta', '7.2').ok, false);
    writeManifest(badMeta, { ...bm, db: { ...bm.db, relPath: '../escape.sqlite' } });
    assert.equal(verifyBaselineEntry(badMeta, 'bad-meta', '7.2').ok, false, 'Traversal in manifest.db.relPath must be rejected');
    writeManifest(badMeta, { ...bm, files: [...bm.files, { relPath: '../evil.php', size: 1, sha256: 'a'.repeat(64) }] });
    assert.equal(verifyBaselineEntry(badMeta, 'bad-meta', '7.2').ok, false, 'Traversal in manifest.files[].relPath must be rejected');
    writeManifest(badMeta, { ...bm, files: [...bm.files, bm.files[0]] });
    assert.equal(verifyBaselineEntry(badMeta, 'bad-meta', '7.2').ok, false, 'Duplicate manifest.files[].relPath must be rejected');

    // 4. Same-length digest mismatch on wp-load.php
    const sameLen = makeCopy('same-len');
    const loadPath = path.join(sameLen, 'wordpress', 'wp-load.php');
    const origLoad = readFileSync(loadPath, 'utf8');
    const mutatedLoad = origLoad.replace('synthetic', 'tampered!');
    assert.equal(mutatedLoad.length, origLoad.length);
    writeFileSync(loadPath, mutatedLoad);
    assert.equal(verifyBaselineEntry(sameLen, 'same-len', '7.2').ok, false);

    // 5. File count mismatch: extra file & missing file
    const extraFile = makeCopy('extra-file');
    writeFileSync(path.join(extraFile, 'wordpress', 'extra.txt'), 'nope');
    assert.equal(verifyBaselineEntry(extraFile, 'extra-file', '7.2').ok, false);

    const missingFile = makeCopy('missing-file');
    rmSync(path.join(missingFile, 'wordpress', 'wp-includes', 'version.php'));
    assert.equal(verifyBaselineEntry(missingFile, 'missing-file', '7.2').ok, false);

    // 6. Forbidden wp-config.php, wp-content/uploads, DB sidecar
    const wpCfg = makeCopy('has-wp-config');
    writeFileSync(path.join(wpCfg, 'wordpress', 'wp-config.php'), '<?php');
    assert.equal(verifyBaselineEntry(wpCfg, 'has-wp-config', '7.2').ok, false);

    const hasUploads = makeCopy('has-uploads');
    mkdirSync(path.join(hasUploads, 'wordpress', 'wp-content', 'uploads'), { recursive: true });
    assert.equal(verifyBaselineEntry(hasUploads, 'has-uploads', '7.2').ok, false);

    const hasSidecar = makeCopy('has-sidecar');
    writeFileSync(path.join(hasSidecar, 'db', 'site.sqlite-wal'), 'wal');
    assert.equal(verifyBaselineEntry(hasSidecar, 'has-sidecar', '7.2').ok, false);
  });
});

test('startPlaygroundSession quarantines corrupt cache, regenerates once, surfaces repeated failure, and never regenerates on plugin/import errors', async () => {
  await withTempDirAsync(async (dir) => {
    await withIsolatedEnvAsync(dir, {}, async () => {
      const cliPath = resolvePlaygroundCliPath();
      const rt = resolvePlaygroundRuntimeIdentity(cliPath);
      const { key } = computeBaselineKey({ wpVersion: '7.2', phpVersion: BASELINE_PHP_VERSION, runtimeIdentity: rt, bridgeDir: BRIDGE_DIR });
      const cacheBaseDir = path.join(dir, 'baselines');
      const cfg = createMinimalProject(dir, 'recover');

      // Seed corrupt entry
      const entryDir = path.join(cacheBaseDir, key);
      mkdirSync(path.join(entryDir, 'wordpress'), { recursive: true });
      writeFileSync(path.join(entryDir, 'manifest.json'), '{corrupt');

      // 1. Corrupt cache -> quarantined, regenerated once via cold-capture, succeeds
      let spawns = 0;
      let capturedMode = null;
      let s1Cfg = null;
      const s1 = await startPlaygroundSession({
        config: cfg,
        mode: 'build',
        baselineCacheDir: cacheBaseDir,
        playgroundCliPath: cliPath,
        pollIntervalMs: 10,
        verifyLoopback: async () => {},
        spawnImpl: (_bin, args) => {
          spawns += 1;
          const capIdx = args.indexOf('/gutendocs-capture');
          const ipcDir = args[args.indexOf('/gutendocs-ipc') - 1];
          if (capIdx !== -1) {
            capturedMode = 'cold-capture';
            const capDir = args[capIdx - 1];
            const wpRoot = args[args.indexOf('/wordpress') - 1];
            const dbDir = args[args.indexOf('/gutendocs-db') - 1];
            return createFakeChild({
              onSpawn: () => {
                createSyntheticWpRoot(wpRoot, { wpVersion: '7.2' });
                createSyntheticWordPressDb(path.join(dbDir, 'site.sqlite'));
                const req = JSON.parse(readFileSync(path.join(capDir, 'capture-request.json'), 'utf8'));
                writeFileSync(path.join(capDir, 'capture-ready.json'), JSON.stringify({
                  ok: true,
                  nonce: req.nonce,
                  wpVersion: '7.2',
                  dbPath: '/gutendocs-db/site.sqlite',
                }));
                waitForFilePoll(path.join(capDir, 'capture-ack.json'), 5000, 10).then(() => {
                  s1Cfg = extractBridgeConfig(args);
                  writeBootstrapOk(ipcDir);
                });
              },
            });
          }
          return createFakeChild({
            onSpawn: () => {
              s1Cfg = extractBridgeConfig(args);
              writeBootstrapOk(ipcDir);
            },
          });
        },
        fetchImpl: async () => writeValidHealthResponse({ sessionId: s1Cfg?.sessionId, challenge: s1Cfg?.healthChallenge }),
      });
      assert.equal(spawns, 1);
      assert.equal(capturedMode, 'cold-capture');
      assert.equal(s1.baselineMode, 'cold-capture');
      await s1.stop();
      assert.equal(verifyBaselineEntry(entryDir, key, '7.2').ok, true);

      // 2. Corrupt cache + capture validation failure -> attempts regeneration at most once, cleans staging & lock, surfaces error
      rmSync(entryDir, { recursive: true, force: true });
      mkdirSync(entryDir, { recursive: true });
      writeFileSync(path.join(entryDir, 'manifest.json'), '{bad');
      let badSpawns = 0;
      await assertSessionRejects(
        {
          config: cfg,
          mode: 'build',
          baselineCacheDir: cacheBaseDir,
          playgroundCliPath: cliPath,
          pollIntervalMs: 10,
          startupTimeoutMs: 5000,
          verifyLoopback: async () => {},
          spawnImpl: (_bin, args) => {
            badSpawns += 1;
            const capDir = args[args.indexOf('/gutendocs-capture') - 1];
            const wpRoot = args[args.indexOf('/wordpress') - 1];
            const dbDir = args[args.indexOf('/gutendocs-db') - 1];
            return createFakeChild({
              onSpawn: () => {
                createSyntheticWpRoot(wpRoot, { wpVersion: '7.2' });
                createSyntheticWordPressDb(path.join(dbDir, 'site.sqlite'), {
                  extraOptions: [['leaked_origin', 'http://baseline.invalid/bad']],
                });
                const req = JSON.parse(readFileSync(path.join(capDir, 'capture-request.json'), 'utf8'));
                writeFileSync(path.join(capDir, 'capture-ready.json'), JSON.stringify({
                  ok: true,
                  nonce: req.nonce,
                  wpVersion: '7.2',
                  dbPath: '/gutendocs-db/site.sqlite',
                }));
              },
            });
          },
          fetchImpl: async () => writeValidHealthResponse({}),
        },
        /residual|baseline/i,
      );
      assert.equal(badSpawns, 1, 'Failed regeneration must NOT retry infinitely');
      assert.deepEqual(readdirSync(cacheBaseDir).filter((n) => n.startsWith('.staging-')), []);
      assert.deepEqual(existsSync(path.join(cacheBaseDir, '.locks')) ? readdirSync(path.join(cacheBaseDir, '.locks')) : [], []);

      // 3. Valid cache + plugin or import error -> NEVER quarantines or regenerates baseline
      const srcWp = path.join(dir, 'good-wp');
      const srcDb = path.join(dir, 'good.sqlite');
      createSyntheticWpRoot(srcWp, { wpVersion: '7.2' });
      createSyntheticWordPressDb(srcDb);
      stageAndPublishBaseline({ cacheBaseDir, key, wpVersion: '7.2', sourceWpRootDir: srcWp, sourceDbPath: srcDb });
      const beforeGood = snapshotTree(entryDir);

      for (const failStage of ['plugins', 'import']) {
        let stageSpawns = 0;
        await assertSessionRejects(
          {
            config: cfg,
            mode: 'build',
            baselineCacheDir: cacheBaseDir,
            playgroundCliPath: cliPath,
            pollIntervalMs: 10,
            verifyLoopback: async () => {},
            spawnImpl: (_bin, args) => {
              stageSpawns += 1;
              const ipcDir = args[args.indexOf('/gutendocs-ipc') - 1];
              return createFakeChild({
                onSpawn: () => {
                  writeFileSync(path.join(ipcDir, 'bootstrap-status.json'), JSON.stringify({
                    ok: false,
                    stage: failStage,
                    error: `Synthetic ${failStage} failure`,
                  }));
                },
              });
            },
            fetchImpl: async () => writeValidHealthResponse({}),
          },
          (err) => err.stage === failStage,
        );
        assert.equal(stageSpawns, 1, `${failStage} error must never trigger regeneration`);
        assert.equal(verifyBaselineEntry(entryDir, key, '7.2').ok, true, `Valid baseline must survive ${failStage} error`);
        const afterManifest = snapshotTree(entryDir)['manifest.json'];
        const beforeManifest = beforeGood['manifest.json'];
        assert.deepEqual(
          { type: afterManifest.type, size: afterManifest.size, mtimeMs: afterManifest.mtimeMs, sha256: afterManifest.sha256 },
          { type: beforeManifest.type, size: beforeManifest.size, mtimeMs: beforeManifest.mtimeMs, sha256: beforeManifest.sha256 },
        );
      }
    });
  });
});

test('multi-process contention: two independent Node processes synchronized at the same miss produce one publisher and one validated reader', async () => {
  await withTempDirAsync(async (dir) => {
    const cacheBaseDir = path.join(dir, 'cache');
    const barrierDir = path.join(dir, 'barrier');
    const srcWp = path.join(dir, 'src-wp');
    const srcDb = path.join(dir, 'src.sqlite');
    mkdirSync(barrierDir, { recursive: true });
    createSyntheticWpRoot(srcWp, { wpVersion: '7.2' });
    createSyntheticWordPressDb(srcDb);

    const key = 'contention-key';
    const workerScript = (id) => `
      import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
      import path from 'node:path';
      import {
        acquireBaselineLock,
        restoreBaselineToSession,
        stageAndPublishBaseline,
        verifyBaselineEntry,
      } from ${JSON.stringify(BASELINE_MODULE_URL)};

      const cacheBaseDir = ${JSON.stringify(cacheBaseDir)};
      const barrierDir = ${JSON.stringify(barrierDir)};
      const srcWp = ${JSON.stringify(srcWp)};
      const srcDb = ${JSON.stringify(srcDb)};
      const key = ${JSON.stringify(key)};
      const entryDir = path.join(cacheBaseDir, key);
      const sessionDir = ${JSON.stringify(path.join(dir, `sess-${id}`))};
      mkdirSync(sessionDir, { recursive: true, mode: 0o700 });

      writeFileSync(path.join(barrierDir, 'ready-${id}'), '1');
      const deadline = Date.now() + 10000;
      while (!existsSync(path.join(barrierDir, 'go'))) {
        if (Date.now() > deadline) throw new Error('barrier timeout');
        await new Promise((r) => setTimeout(r, 15));
      }

      const lock = await acquireBaselineLock(cacheBaseDir, key, { timeoutMs: 10000 });
      if (!lock.acquired) throw new Error('lock not acquired');
      let role;
      try {
        if (existsSync(entryDir) && verifyBaselineEntry(entryDir, key, '7.2').ok) {
          role = 'reader';
        } else {
          const pub = stageAndPublishBaseline({
            cacheBaseDir,
            key,
            wpVersion: '7.2',
            sourceWpRootDir: srcWp,
            sourceDbPath: srcDb,
          });
          if (!pub.published) throw new Error('publish failed');
          role = 'publisher';
        }
        restoreBaselineToSession({
          entryDir,
          sessionDir,
          siteUrl: 'http://127.0.0.1:${id === 1 ? 45111 : 45222}',
        });
      } finally {
        lock.release();
      }
      console.log(JSON.stringify({ id: ${id}, role }));
    `;

    const p1 = spawnNodeModuleScript(workerScript(1));
    const p2 = spawnNodeModuleScript(workerScript(2));
    assert.equal(await waitForFilePoll(path.join(barrierDir, 'ready-1')), true);
    assert.equal(await waitForFilePoll(path.join(barrierDir, 'ready-2')), true);
    writeFileSync(path.join(barrierDir, 'go'), '1');

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.code, 0, r1.stderr);
    assert.equal(r2.code, 0, r2.stderr);

    const roles = [JSON.parse(r1.stdout.trim()).role, JSON.parse(r2.stdout.trim()).role].sort();
    assert.deepEqual(roles, ['publisher', 'reader'], 'Exactly one process must publish and one must read the validated entry');
    assert.equal(verifyBaselineEntry(path.join(cacheBaseDir, key), key, '7.2').ok, true);
    assert.deepEqual(readdirSync(path.join(cacheBaseDir, '.locks')), [], 'Zero leaked locks allowed');
  });
});

test('acquireBaselineLock supports bounded cancellation, killed-owner reclamation, stale-token safety, PID reuse, and live/ambiguous owner protection', async () => {
  await withTempDirAsync(async (dir) => {
    const key = 'lock-cases';
    const lockDir = path.join(dir, '.locks', `${key}.lock`);

    // 1. Bounded AbortSignal cancellation while live owner holds lock
    const owner = await acquireBaselineLock(dir, key, { timeoutMs: 2000 });
    const ac = new AbortController();
    const startMs = performance.now();
    setTimeout(() => ac.abort(), 80);
    await assert.rejects(
      () => acquireBaselineLock(dir, key, { timeoutMs: 30_000, signal: ac.signal }),
      (err) => err.code === 'ABORT_ERR',
    );
    assert.ok(performance.now() - startMs < 1500, 'Waiter abort must be bounded');
    assert.equal(existsSync(lockDir), true, 'Cancelled waiter must never delete live owner lock');
    owner.release();

    // 2. Real killed owner reclamation + stale owner release() cannot delete newer owner token
    const holderReady = path.join(dir, 'holder-ready');
    const holder = spawn(process.execPath, ['--input-type=module', '-e', `
      import { writeFileSync } from 'node:fs';
      import { acquireBaselineLock } from ${JSON.stringify(BASELINE_MODULE_URL)};
      const lock = await acquireBaselineLock(${JSON.stringify(dir)}, ${JSON.stringify(key)}, { timeoutMs: 5000 });
      if (!lock.acquired) process.exit(2);
      writeFileSync(${JSON.stringify(holderReady)}, '1');
      setInterval(() => {}, 10_000);
    `], { cwd: REPO_ROOT, stdio: 'ignore' });
    try {
      assert.equal(await waitForFilePoll(holderReady, 5000, 15), true);
      const blocked = await acquireBaselineLock(dir, key, { timeoutMs: 120 });
      assert.equal(blocked.acquired, false);
      assert.equal(blocked.timedOut, true);
      holder.kill('SIGKILL');
      await new Promise((r) => holder.once('exit', r));
    } finally {
      if (holder.exitCode === null) holder.kill('SIGKILL');
    }

    const reclaimed = await acquireBaselineLock(dir, key, { timeoutMs: 2000 });
    assert.equal(reclaimed.acquired, true);
    const newerNonce = readOwnerFile(lockDir).nonce;
    // Simulate a stale release attempt from an older owner with a different nonce
    const oldOwnerObj = await acquireBaselineLock(dir, 'other-key', { timeoutMs: 1000 });
    assert.equal(oldOwnerObj.acquired, true);
    const otherLockDir = path.join(dir, '.locks', 'other-key.lock');
    writeFileSync(path.join(otherLockDir, 'owner.json'), JSON.stringify({ pid: process.pid, startedAt: Date.now(), nonce: 'replacement-nonce' }));
    oldOwnerObj.release();
    assert.equal(existsSync(otherLockDir), true, 'Stale release() must never delete a lock owned by a different nonce');
    rmSync(otherLockDir, { recursive: true, force: true });
    assert.equal(readOwnerFile(lockDir).nonce, newerNonce);
    reclaimed.release();

    // 3. Ambiguous owner files (corrupt JSON, missing pid, pid: 1 EPERM) must NEVER be reclaimed
    const oldDate = new Date(Date.now() - 60_000);
    for (const [label, content] of [
      ['corrupt-json', '{not-json'],
      ['missing-pid', JSON.stringify({ startedAt: Date.now() - 60_000, nonce: 'n' })],
      ['invalid-pid', JSON.stringify({ pid: 'abc', startedAt: Date.now() - 60_000, nonce: 'n' })],
      ['missing-processStartId', JSON.stringify({ pid: process.pid, startedAt: Date.now() - 60_000, nonce: 'n' })],
      ...(process.getuid?.() !== 0 ? [['eperm-pid-1', JSON.stringify({ pid: 1, startedAt: Date.now() - 60_000, nonce: 'init' })]] : []),
    ]) {
      mkdirSync(lockDir, { recursive: true, mode: 0o700 });
      const ownerPath = path.join(lockDir, 'owner.json');
      writeFileSync(ownerPath, content);
      utimesSync(ownerPath, oldDate, oldDate);
      utimesSync(lockDir, oldDate, oldDate);
      const res = await acquireBaselineLock(dir, key, { timeoutMs: 120, staleNoOwnerMs: 50 });
      assert.equal(res.acquired, false, `Ambiguous owner (${label}) must never be reclaimed`);
      assert.equal(res.timedOut, true);
      rmSync(lockDir, { recursive: true, force: true });
    }

    // 3b. Lock dir with NO owner.json: protected while younger than staleNoOwnerMs, reclaimed once older
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    const youngRes = await acquireBaselineLock(dir, key, { timeoutMs: 100, staleNoOwnerMs: 5_000 });
    assert.equal(youngRes.acquired, false, 'Fresh ownerless lock dir must not be reclaimed prematurely');
    utimesSync(lockDir, oldDate, oldDate);
    const oldNoOwnerRes = await acquireBaselineLock(dir, key, { timeoutMs: 300, staleNoOwnerMs: 50 });
    assert.equal(oldNoOwnerRes.acquired, true, 'Abandoned ownerless lock dir past staleNoOwnerMs must be reclaimed');
    oldNoOwnerRes.release();

    // 4. PID reuse: owner.json with current live PID but stale OS process start identity must be reclaimed
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(lockDir, 'owner.json'),
      JSON.stringify({ pid: process.pid, startedAt: Date.now() - 3_600_000, processStartId: 'stale-boot-token', nonce: 'reused-pid' }),
    );
    const pidReuseRes = await acquireBaselineLock(dir, key, { timeoutMs: 300 });
    assert.equal(pidReuseRes.acquired, true, 'Lock with live PID but mismatched process start identity must be reclaimed as PID reuse');
    pidReuseRes.release();
  });
});

test('enforceBaselineDiskBudget and stageAndPublishBaseline enforce 3-key byte cap, count active staging/quarantine, protect in-use entries, and handle oversized/concurrent eviction', async () => {
  await withTempDirAsync(async (dir) => {
    const cacheBaseDir = path.join(dir, 'cache');
    const srcWp = path.join(dir, 'src-wp');
    const srcDb = path.join(dir, 'src.sqlite');
    createSyntheticWpRoot(srcWp, { wpVersion: '7.2' });
    createSyntheticWordPressDb(srcDb);

    // Measure single entry size first
    const probe = stageAndPublishBaseline({ cacheBaseDir, key: 'probe', wpVersion: '7.2', sourceWpRootDir: srcWp, sourceDbPath: srcDb });
    const singleBytes = probe.totalBytes;
    rmSync(probe.entryDir, { recursive: true, force: true });

    // 1. Small cap fitting 2 entries (2.4x singleBytes): publishing k1 & k2 must keep BOTH; k3 evicts oldest k1
    const cap = Math.ceil(singleBytes * 2.4);
    const p1 = stageAndPublishBaseline({ cacheBaseDir, key: 'k1', wpVersion: '7.2', sourceWpRootDir: srcWp, sourceDbPath: srcDb, maxVersions: 2, maxTotalBytes: cap });
    utimesSync(p1.entryDir, new Date(Date.now() - 20_000), new Date(Date.now() - 20_000));
    const p2 = stageAndPublishBaseline({ cacheBaseDir, key: 'k2', wpVersion: '7.2', sourceWpRootDir: srcWp, sourceDbPath: srcDb, maxVersions: 2, maxTotalBytes: cap });
    utimesSync(p2.entryDir, new Date(Date.now() - 10_000), new Date(Date.now() - 10_000));
    assert.equal(existsSync(path.join(cacheBaseDir, 'k1')), true, 'k1 must survive k2 publication when both fit under cap');
    assert.equal(existsSync(path.join(cacheBaseDir, 'k2')), true);

    stageAndPublishBaseline({ cacheBaseDir, key: 'k3', wpVersion: '7.2', sourceWpRootDir: srcWp, sourceDbPath: srcDb, maxVersions: 2, maxTotalBytes: cap });
    assert.equal(existsSync(path.join(cacheBaseDir, 'k1')), false, 'Oldest eligible k1 must be evicted for k3');
    assert.equal(existsSync(path.join(cacheBaseDir, 'k2')), true);
    assert.equal(existsSync(path.join(cacheBaseDir, 'k3')), true);

    // 2. Active live-PID .staging-* and .quarantine-* count toward cap; dead-PID remnants are swept
    const liveStaging = path.join(cacheBaseDir, `.staging-live-${process.pid}-aabbccdd`);
    const liveQuar = path.join(cacheBaseDir, `.quarantine-live-${process.pid}-11223344`);
    const deadStaging = path.join(cacheBaseDir, '.staging-dead-999999999-deadbeef');
    mkdirSync(liveStaging, { recursive: true });
    mkdirSync(liveQuar, { recursive: true });
    mkdirSync(deadStaging, { recursive: true });
    writeFileSync(path.join(liveStaging, 'blob.bin'), Buffer.alloc(Math.ceil(singleBytes * 0.6)));
    writeFileSync(path.join(liveQuar, 'blob.bin'), Buffer.alloc(Math.ceil(singleBytes * 0.6)));
    writeFileSync(path.join(deadStaging, 'blob.bin'), Buffer.alloc(1024));
    enforceBaselineDiskBudget(cacheBaseDir, { maxVersions: 5, maxTotalBytes: cap });
    assert.equal(existsSync(deadStaging), false, 'Abandoned dead-PID staging must be swept');
    assert.equal(existsSync(liveStaging), true);
    assert.equal(existsSync(liveQuar), true);
    const liveAfterActiveCap = readdirSync(cacheBaseDir).filter((n) => !n.startsWith('.'));
    assert.ok(liveAfterActiveCap.length <= 1, `Active staging+quarantine must count toward byte cap, kept: ${liveAfterActiveCap.join(',')}`);
    rmSync(liveStaging, { recursive: true, force: true });
    rmSync(liveQuar, { recursive: true, force: true });

    // 3. In-use locked entry protected during eviction; bypasses publication if locked + new > cap
    const lockK2 = await acquireBaselineLock(cacheBaseDir, 'k2', { timeoutMs: 1000 });
    const lockK3 = await acquireBaselineLock(cacheBaseDir, 'k3', { timeoutMs: 1000 });
    try {
      const k2Entry = path.join(cacheBaseDir, 'k2');
      const k3Entry = path.join(cacheBaseDir, 'k3');
      if (!existsSync(k2Entry)) stageAndPublishBaseline({ cacheBaseDir, key: 'k2', wpVersion: '7.2', sourceWpRootDir: srcWp, sourceDbPath: srcDb, maxVersions: 5, maxTotalBytes: cap });
      if (!existsSync(k3Entry)) stageAndPublishBaseline({ cacheBaseDir, key: 'k3', wpVersion: '7.2', sourceWpRootDir: srcWp, sourceDbPath: srcDb, maxVersions: 5, maxTotalBytes: cap });
      utimesSync(k2Entry, new Date(Date.now() - 20_000), new Date(Date.now() - 20_000));
      const overCapPub = stageAndPublishBaseline({
        cacheBaseDir,
        key: 'k4',
        wpVersion: '7.2',
        sourceWpRootDir: srcWp,
        sourceDbPath: srcDb,
        maxVersions: 2,
        maxTotalBytes: cap,
      });
      assert.equal(existsSync(k2Entry), true, 'In-use locked entry k2 must never be evicted');
      assert.equal(existsSync(k3Entry), true, 'In-use locked entry k3 must never be evicted');
      assert.equal(overCapPub.published, false, 'Must bypass publication when locked entries prevent fitting under maxVersions/maxTotalBytes');
    } finally {
      lockK2.release();
      lockK3.release();
    }

    // 4. Deterministic concurrent reader clone vs writer eviction (locked k2 survives while unlocked k3 is evicted)
    const readerLocked = path.join(dir, 'reader-locked');
    const writerEvicted = path.join(dir, 'writer-evicted');
    const reader = spawnNodeModuleScript(`
      import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
      import path from 'node:path';
      import { acquireBaselineLock, restoreBaselineToSession } from ${JSON.stringify(BASELINE_MODULE_URL)};
      const lock = await acquireBaselineLock(${JSON.stringify(cacheBaseDir)}, 'k2', { timeoutMs: 5000 });
      if (!lock.acquired) throw new Error('reader failed to lock k2');
      let clonesOk = 0;
      try {
        writeFileSync(${JSON.stringify(readerLocked)}, '1');
        const dl = Date.now() + 5000;
        while (!existsSync(${JSON.stringify(writerEvicted)})) {
          if (Date.now() > dl) throw new Error('timed out waiting for writer eviction');
          await new Promise((r) => setTimeout(r, 15));
        }
        const entryDir = path.join(${JSON.stringify(cacheBaseDir)}, 'k2');
        const out = ${JSON.stringify(path.join(dir, 'clone-stress-0'))};
        mkdirSync(out, { recursive: true });
        restoreBaselineToSession({ entryDir, sessionDir: out, siteUrl: 'http://127.0.0.1:45555' });
        rmSync(out, { recursive: true, force: true });
        clonesOk += 1;
      } finally {
        lock.release();
      }
      // Second pass confirms restored cache stays usable after eviction finished
      const lock2 = await acquireBaselineLock(${JSON.stringify(cacheBaseDir)}, 'k2', { timeoutMs: 5000 });
      if (!lock2.acquired) throw new Error('reader failed second k2 lock');
      try {
        const entryDir = path.join(${JSON.stringify(cacheBaseDir)}, 'k2');
        const out = ${JSON.stringify(path.join(dir, 'clone-stress-1'))};
        mkdirSync(out, { recursive: true });
        restoreBaselineToSession({ entryDir, sessionDir: out, siteUrl: 'http://127.0.0.1:45556' });
        rmSync(out, { recursive: true, force: true });
        clonesOk += 1;
      } finally {
        lock2.release();
      }
      console.log(JSON.stringify({ clonesOk }));
    `);
    const writer = spawnNodeModuleScript(`
      import { existsSync, writeFileSync } from 'node:fs';
      import path from 'node:path';
      import { enforceBaselineDiskBudget } from ${JSON.stringify(BASELINE_MODULE_URL)};
      const dl = Date.now() + 5000;
      while (!existsSync(${JSON.stringify(readerLocked)})) {
        if (Date.now() > dl) throw new Error('timed out waiting for reader lock');
        await new Promise((r) => setTimeout(r, 15));
      }
      enforceBaselineDiskBudget(${JSON.stringify(cacheBaseDir)}, { maxVersions: 1 });
      const k2SurvivedWhileLocked = existsSync(path.join(${JSON.stringify(cacheBaseDir)}, 'k2'));
      const k3Evicted = !existsSync(path.join(${JSON.stringify(cacheBaseDir)}, 'k3'));
      writeFileSync(${JSON.stringify(writerEvicted)}, '1');
      console.log(JSON.stringify({ evictRuns: 1, k2SurvivedWhileLocked, k3Evicted }));
    `);
    const [rr, wr] = await Promise.all([reader, writer]);
    assert.equal(rr.code, 0, rr.stderr);
    assert.equal(wr.code, 0, wr.stderr);
    const readerOut = JSON.parse(rr.stdout.trim());
    const writerOut = JSON.parse(wr.stdout.trim());
    assert.equal(readerOut.clonesOk, 2, 'Expected both concurrent and follow-up restores of locked k2 to succeed');
    assert.equal(writerOut.k2SurvivedWhileLocked, true, 'Locked k2 must survive concurrent eviction');
    assert.equal(writerOut.k3Evicted, true, 'Unlocked k3 must be evicted under maxVersions: 1');
  });
});

test('read-only cache fails publish cleanly and runner bypasses; copyFileFiclone and cloneDirectoryFast produce independent inodes and reject symlinks', async () => {
  await withTempDirAsync(async (dir) => {
    const srcWp = path.join(dir, 'src-wp');
    const srcDb = path.join(dir, 'src.sqlite');
    createSyntheticWpRoot(srcWp, { wpVersion: '7.2' });
    createSyntheticWordPressDb(srcDb);

    // 1. copyFileFiclone: independent inode, preserves mtime, sets mode
    const copied = path.join(dir, 'copied-file.php');
    const srcFile = path.join(srcWp, 'wp-load.php');
    const origTime = new Date('2022-05-06T07:08:09.000Z');
    utimesSync(srcFile, origTime, origTime);
    copyFileFiclone(srcFile, copied, { mode: 0o600, preserveTimestamps: true });
    assert.notEqual(statSync(srcFile).ino, statSync(copied).ino, 'copyFileFiclone must never hardlink');
    assert.equal(statSync(copied).mode & 0o777, 0o600);
    assert.equal(Math.floor(statSync(copied).mtimeMs / 1000), Math.floor(origTime.getTime() / 1000));

    // 2. cloneDirectoryFast fallback with PATH='' -> pure-Node COPYFILE_FICLONE, independent inodes, rejects symlinks
    const cloneDest = path.join(dir, 'clone-fallback');
    const savedPath = process.env.PATH;
    process.env.PATH = '';
    try {
      cloneDirectoryFast(srcWp, cloneDest);
    } finally {
      process.env.PATH = savedPath;
    }
    assert.equal(statSync(cloneDest).mode & 0o777, 0o700);
    assert.notEqual(
      statSync(path.join(srcWp, 'wp-load.php')).ino,
      statSync(path.join(cloneDest, 'wp-load.php')).ino,
      'cloneDirectoryFast fallback must create independent inodes',
    );
    const symSrc = path.join(dir, 'sym-wp');
    createSyntheticWpRoot(symSrc);
    symlinkSync('/etc/hosts', path.join(symSrc, 'bad-sym'));
    process.env.PATH = '';
    try {
      assert.throws(() => cloneDirectoryFast(symSrc, path.join(dir, 'clone-sym')), /symlink/i);
    } finally {
      process.env.PATH = savedPath;
    }

    // 3. Read-only cache directory (skip only when running as root)
    if (process.getuid?.() !== 0) {
      const roCache = path.join(dir, 'ro-cache');
      mkdirSync(roCache, { recursive: true, mode: 0o700 });
      chmodSync(roCache, 0o500);
      try {
        assert.throws(
          () => stageAndPublishBaseline({ cacheBaseDir: roCache, key: 'ro-key', wpVersion: '7.2', sourceWpRootDir: srcWp, sourceDbPath: srcDb }),
          (err) => err.code === 'EACCES' || err.code === 'EPERM',
        );
        const cfg = createMinimalProject(dir, 'ro-proj');
        let roCfg = null;
        const s = await startPlaygroundSession({
          config: cfg,
          mode: 'build',
          baselineCacheDir: roCache,
          playgroundCliPath: resolvePlaygroundCliPath(),
          pollIntervalMs: 10,
          verifyLoopback: async () => {},
          spawnImpl: (_bin, args) => {
            const ipcDir = args[args.indexOf('/gutendocs-ipc') - 1];
            roCfg = extractBridgeConfig(args);
            return createFakeChild({ onSpawn: () => writeBootstrapOk(ipcDir) });
          },
          fetchImpl: async () => writeValidHealthResponse({ sessionId: roCfg?.sessionId, challenge: roCfg?.healthChallenge }),
        });
        assert.equal(s.baselineMode, 'bypassed');
        await s.stop();
      } finally {
        chmodSync(roCache, 0o700);
      }
    }
  });
});

test('startPlaygroundSession closes real child and grandchild before cleanup and preserves sibling temp files on abort, timeout, SIGINT, and SIGTERM', async () => {
  await withTempDirAsync(async (dir) => {
    const siblingSentinel = path.join(dir, 'unrelated-sibling-sentinel.txt');
    writeFileSync(siblingSentinel, 'do-not-delete');

    const runLifecycleCase = async (mode) => {
      const pidFile = path.join(dir, `pids-${mode}.json`);
      let capturedSessionDir = null;
      const ac = new AbortController();

      const spawnRealHangingChild = (_bin, _args, opts) => {
        capturedSessionDir = opts.cwd;
        return spawn(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `
              import { spawn } from 'node:child_process';
              import { writeFileSync } from 'node:fs';
              const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
              writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ childPid: process.pid, grandPid: grand.pid }));
              const stop = () => { try { grand.kill('SIGTERM'); } catch {} process.exit(0); };
              process.on('SIGTERM', stop);
              process.on('SIGINT', stop);
              setInterval(() => {}, 10000);
            `,
          ],
          { cwd: opts.cwd, stdio: 'ignore' },
        );
      };

      const cfg = createMinimalProject(dir, `life-${mode}`);
      const p = startPlaygroundSession({
        config: cfg,
        mode: 'build',
        disableBaseline: true,
        startupTimeoutMs: mode === 'timeout' ? 400 : 10_000,
        signal: mode === 'timeout' ? undefined : ac.signal,
        playgroundCliPath: '/fake/wp-playground.js',
        pollIntervalMs: 25,
        verifyLoopback: async () => {},
        spawnImpl: spawnRealHangingChild,
      });

      assert.equal(await waitForFilePoll(pidFile, 5000, 15), true, `child should start for ${mode}`);
      const { childPid, grandPid } = JSON.parse(readFileSync(pidFile, 'utf8'));
      if (mode === 'abort') ac.abort();
      if (mode === 'SIGINT') ac.abort('SIGINT');
      if (mode === 'SIGTERM') ac.abort('SIGTERM');

      await assert.rejects(() => p);
      // Verify child has ALREADY exited before startPlaygroundSession returned (no race-masking sleep!)
      const isAlive = (pid) => {
        try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }
      };
      assert.equal(isAlive(childPid), false, `${mode}: child process must be closed before cleanup returns`);
      assert.equal(existsSync(capturedSessionDir), false, `${mode}: sessionDir must be removed`);
      await waitForFilePoll(path.join(dir, 'never-exists-short-wait'), 100, 15);
      assert.equal(isAlive(grandPid), false, `${mode}: grandchild orphan must not survive`);
      assert.equal(readFileSync(siblingSentinel, 'utf8'), 'do-not-delete');
    };

    for (const mode of ['abort', 'timeout', 'SIGINT', 'SIGTERM']) {
      await runLifecycleCase(mode);
    }
  });
});

test('startPlaygroundSession argv and Blueprint ordering match cold-capture and warm contracts and release lock before spawn', async () => {
  await withTempDirAsync(async (dir) => {
    await withIsolatedEnvAsync(dir, {}, async () => {
      const cliPath = resolvePlaygroundCliPath();
      const rt = resolvePlaygroundRuntimeIdentity(cliPath);
      const { key } = computeBaselineKey({ wpVersion: '7.2', phpVersion: BASELINE_PHP_VERSION, runtimeIdentity: rt, bridgeDir: BRIDGE_DIR });
      const cacheBaseDir = path.join(dir, 'baselines');
      const cfg = createMinimalProject(dir, 'argv-proj');

      // 1. Cold-capture argv & Blueprint ordering
      let coldArgs = null;
      let coldBp = null;
      let coldCfg = null;
      let lockPresentAtColdSpawn = null;
      let coldWpRoot = null;
      const coldSession = await startPlaygroundSession({
        config: cfg,
        mode: 'build',
        baselineCacheDir: cacheBaseDir,
        playgroundCliPath: cliPath,
        pollIntervalMs: 10,
        verifyLoopback: async () => {},
        spawnImpl: (_bin, args) => {
          coldArgs = args;
          coldBp = JSON.parse(readFileSync(args[args.indexOf('--blueprint') + 1], 'utf8'));
          lockPresentAtColdSpawn = existsSync(path.join(cacheBaseDir, '.locks', `${key}.lock`));
          const capDir = args[args.indexOf('/gutendocs-capture') - 1];
          const wpRoot = args[args.indexOf('/wordpress') - 1];
          coldWpRoot = wpRoot;
          const dbDir = args[args.indexOf('/gutendocs-db') - 1];
          const ipcDir = args[args.indexOf('/gutendocs-ipc') - 1];
          return createFakeChild({
            onSpawn: () => {
              createSyntheticWpRoot(wpRoot, { wpVersion: '7.2' });
              createSyntheticWordPressDb(path.join(dbDir, 'site.sqlite'));
              const req = JSON.parse(readFileSync(path.join(capDir, 'capture-request.json'), 'utf8'));
              writeFileSync(path.join(capDir, 'capture-ready.json'), JSON.stringify({
                ok: true, nonce: req.nonce, wpVersion: '7.2', dbPath: '/gutendocs-db/site.sqlite',
              }));
              waitForFilePoll(path.join(capDir, 'capture-ack.json'), 5000, 10).then(() => {
                // Verify baseline-capture.php is excluded from webroot bridge staging after capture
                assert.equal(
                  existsSync(path.join(coldWpRoot, 'wp-content', 'mu-plugins', 'gutendocs-bridge', 'baseline-capture.php')),
                  false,
                  'baseline-capture.php must never be staged into webroot bridge on cold-capture',
                );
                coldCfg = extractBridgeConfig(args);
                writeBootstrapOk(ipcDir);
              });
            },
          });
        },
        fetchImpl: async () => writeValidHealthResponse({ sessionId: coldCfg?.sessionId, challenge: coldCfg?.healthChallenge }),
      });
      await coldSession.stop();

      assert.equal(lockPresentAtColdSpawn, true, 'Cold capture holds per-key lock until capture completes');
      assert.equal(coldArgs[coldArgs.indexOf('--workers') + 1], '1');
      assert.equal(coldArgs[coldArgs.indexOf('--site-url') + 1], 'http://baseline.invalid');
      assert.equal(coldArgs[coldArgs.indexOf('--wordpress-install-mode') + 1], 'download-and-install');
      assert.equal(coldArgs.includes('--skip-sqlite-setup'), false);
      assert.equal(coldArgs[coldArgs.indexOf('--define') + 1], 'DB_PATH');
      assert.equal(coldArgs[coldArgs.indexOf('--define') + 2], '/gutendocs-db/site.sqlite');
      assert.equal(coldArgs.includes('/wordpress/wp-content/mu-plugins/gutendocs-bridge'), false, 'Zero project bridge mount before capture');
      assert.equal(coldArgs.includes('/wordpress/wp-content/gutendocs-media'), false, 'Zero media mount before capture');
      assert.equal(coldBp.steps[0].step, 'runPHP');
      assert.match(coldBp.steps[0].code, /\/gutendocs-capture\/baseline-capture\.php/);
      assert.equal(coldBp.steps[1].step, 'defineWpConfigConsts');
      assert.equal(coldBp.steps[1].method, 'define-before-run');
      assert.equal(coldBp.steps[2].step, 'writeFile');
      assert.equal(coldBp.steps[2].path, '/wordpress/wp-content/mu-plugins/00-gutendocs-bridge.php');
      assert.equal(coldBp.steps[3].step, 'runPHP');

      // 2. Warm restore argv & lock released before spawn
      let warmArgs = null;
      let warmCfg = null;
      let lockPresentAtWarmSpawn = null;
      const warmSession = await startPlaygroundSession({
        config: cfg,
        mode: 'build',
        baselineCacheDir: cacheBaseDir,
        playgroundCliPath: cliPath,
        pollIntervalMs: 10,
        verifyLoopback: async () => {},
        spawnImpl: (_bin, args) => {
          warmArgs = args;
          warmCfg = extractBridgeConfig(args);
          lockPresentAtWarmSpawn = existsSync(path.join(cacheBaseDir, '.locks', `${key}.lock`));
          const bridgeMountSrc = args[args.indexOf('/wordpress/wp-content/mu-plugins/gutendocs-bridge') - 1];
          assert.equal(
            existsSync(path.join(bridgeMountSrc, 'baseline-capture.php')),
            false,
            'baseline-capture.php must never be staged into webroot bridge on warm restore',
          );
          const ipcDir = args[args.indexOf('/gutendocs-ipc') - 1];
          return createFakeChild({ onSpawn: () => writeBootstrapOk(ipcDir) });
        },
        fetchImpl: async () => writeValidHealthResponse({ sessionId: warmCfg?.sessionId, challenge: warmCfg?.healthChallenge }),
      });
      await warmSession.stop();

      assert.equal(warmSession.baselineMode, 'warm');
      assert.equal(lockPresentAtWarmSpawn, false, 'Warm lock must be released BEFORE spawning Playground');
      assert.equal(warmArgs[warmArgs.indexOf('--wordpress-install-mode') + 1], 'do-not-attempt-installing');
      assert.equal(warmArgs[warmArgs.indexOf('--workers') + 1], '1');
      assert.equal(warmArgs.includes('--skip-sqlite-setup'), false);
      assert.equal(warmArgs[warmArgs.indexOf('--define') + 1], 'DB_PATH');
      assert.equal(warmArgs[warmArgs.indexOf('--define') + 2], '/gutendocs-db/site.sqlite');
    });
  });
});

test('startPlaygroundSession health probe rejects bad challenge/session/protocol/mode/version/theme/count, missing no-store, external listener, and foreign 302 redirect', async () => {
  await withTempDirAsync(async (dir) => {
    const cfg = createMinimalProject(dir, 'health-proj');

    const cases = [
      { name: 'wrong challenge', body: (b) => ({ ...b, challenge: 'wrong-challenge' }), errRe: /session or challenge mismatch/i },
      { name: 'wrong sessionId', body: (b) => ({ ...b, sessionId: 'wrong-session' }), errRe: /session or challenge mismatch/i },
      { name: 'wrong protocolVersion', body: (b) => ({ ...b, protocolVersion: 999 }), errRe: /protocol version mismatch/i },
      { name: 'wrong mode', body: (b) => ({ ...b, mode: 'edit' }), errRe: /mode mismatch/i },
      { name: 'wrong wordpressVersion', body: (b) => ({ ...b, wordpressVersion: '6.0' }), errRe: /WordPress version mismatch/i },
      { name: 'wrong theme', body: (b) => ({ ...b, theme: 'wrong-theme' }), errRe: /active theme mismatch/i },
      { name: 'HTTP 403 auth rejection', status: 403, errRe: /403|rejected/i },
      { name: 'repeated 302 self-redirect', status: 302, headers: new Headers({ location: '/wp-content/mu-plugins/gutendocs-bridge/health-probe.php' }), errRe: /redirected repeatedly/i },
      { name: 'missing Cache-Control: no-store', headers: new Headers(), errRe: /missing Cache-Control: no-store/i },
      { name: 'foreign 302 redirect', status: 302, headers: new Headers({ location: 'http://evil.example/steal' }), errRe: /unexpected redirect/i },
    ];

    for (const c of cases) {
      let fetchCount = 0;
      let followedForeign = false;
      let bridgeCfg = null;
      await assertSessionRejects(
        {
          config: cfg,
          mode: 'build',
          disableBaseline: true,
          startupTimeoutMs: 250,
          pollIntervalMs: 10,
          playgroundCliPath: '/fake/wp-playground.js',
          verifyLoopback: async () => {},
          spawnImpl: (_bin, args) => {
            const ipcDir = args[args.indexOf('/gutendocs-ipc') - 1];
            bridgeCfg = extractBridgeConfig(args);
            return createFakeChild({
              onSpawn: () => {
                writeBootstrapOk(ipcDir);
              },
            });
          },
          fetchImpl: async (url, init) => {
            fetchCount += 1;
            if (url.includes('evil.example')) {
              followedForeign = true;
              throw new Error('must never follow foreign 302 or forward secrets');
            }
            if (c.status === 302 || c.status === 403) {
              return { ok: false, status: c.status, headers: c.headers ?? new Headers() };
            }
            const baseBody = {
              ok: true,
              protocolVersion: 1,
              sessionId: bridgeCfg?.sessionId,
              challenge: init?.headers?.['X-Gutendocs-Health-Challenge'],
              mode: 'build',
              wordpressVersion: '7.2',
              theme: 'gutendocs',
              importedCount: 1,
            };
            return {
              ok: true,
              status: 200,
              headers: c.headers ?? new Headers({ 'cache-control': 'no-store' }),
              json: async () => (c.body ? c.body(baseBody) : baseBody),
            };
          },
        },
        c.errRe,
        `Expected anchored health probe rejection for: ${c.name}`,
      );
      assert.equal(followedForeign, false, `${c.name}: must never follow foreign redirect`);
      if (c.name === 'foreign 302 redirect') {
        assert.equal(fetchCount, 1, 'foreign 302 must fail immediately without retry');
      }
      if (c.name === 'repeated 302 self-redirect') {
        assert.equal(fetchCount, 2, '302 self-redirect must retry exactly once');
      }
    }

    // Wrong importedCount in health probe AND in bootstrapStatus, plus external listener rejection
    let countCfg = null;
    await assertSessionRejects(
      {
        config: cfg,
        mode: 'build',
        disableBaseline: true,
        playgroundCliPath: '/fake/wp-playground.js',
        pollIntervalMs: 10,
        verifyLoopback: async () => {},
        spawnImpl: (_bin, args) => {
          const ipcDir = args[args.indexOf('/gutendocs-ipc') - 1];
          countCfg = extractBridgeConfig(args);
          return createFakeChild({ onSpawn: () => writeBootstrapOk(ipcDir, { importedCount: 99 }) });
        },
        fetchImpl: async () => writeValidHealthResponse({ sessionId: countCfg?.sessionId, challenge: countCfg?.healthChallenge, importedCount: 99 }),
      },
      /imported document count mismatch: expected 1, got 99/i,
    );

    let bootCountCfg = null;
    await assertSessionRejects(
      {
        config: cfg,
        mode: 'build',
        disableBaseline: true,
        playgroundCliPath: '/fake/wp-playground.js',
        pollIntervalMs: 10,
        verifyLoopback: async () => {},
        spawnImpl: (_bin, args) => {
          const ipcDir = args[args.indexOf('/gutendocs-ipc') - 1];
          bootCountCfg = extractBridgeConfig(args);
          return createFakeChild({ onSpawn: () => writeBootstrapOk(ipcDir, { importedCount: 99 }) });
        },
        fetchImpl: async () => writeValidHealthResponse({ sessionId: bootCountCfg?.sessionId, challenge: bootCountCfg?.healthChallenge, importedCount: 1 }),
      },
      /count mismatch/i,
    );

    let extCfg = null;
    await assertSessionRejects(
      {
        config: cfg,
        mode: 'build',
        disableBaseline: true,
        playgroundCliPath: '/fake/wp-playground.js',
        pollIntervalMs: 10,
        verifyLoopback: async () => {
          throw new Error('Security isolation check failed: exposed on non-loopback interface');
        },
        spawnImpl: (_bin, args) => {
          const ipcDir = args[args.indexOf('/gutendocs-ipc') - 1];
          extCfg = extractBridgeConfig(args);
          return createFakeChild({ onSpawn: () => writeBootstrapOk(ipcDir) });
        },
        fetchImpl: async () => writeValidHealthResponse({ sessionId: extCfg?.sessionId, challenge: extCfg?.healthChallenge }),
      },
      /non-loopback/i,
    );
  });
});

test('GD-30 progress distinguishes archive-only, baseline creation, warm restore, fallback, failures, TTY/plain/quiet, and redacts secrets and paths', async () => {
  await withTempDirAsync(async (dir) => {
    await withIsolatedEnvAsync(dir, {}, async () => {
      const cliPath = resolvePlaygroundCliPath();
      const cacheBaseDir = path.join(dir, 'baselines');
      const archiveCache = path.join(dir, 'wp-archives');
      mkdirSync(archiveCache, { recursive: true });
      writeFileSync(path.join(archiveCache, '7.2.zip'), Buffer.alloc(4096, 7));
      const cfg = createMinimalProject(dir, 'progress-proj');

      const runCase = async ({ label, isTTY = true, quiet = false, disableBaseline = false, baselineCacheDir = cacheBaseDir, coldCapture = false, fail = false }) => {
        const stream = createCapturingStream({ isTTY, columns: 100 });
        let tick = null;
        const rawProgress = createProgress({
          stream,
          quiet,
          env: { LANG: 'en_US.UTF-8', NO_COLOR: '1' },
          setInterval: (cb) => {
            tick = cb;
            return { unref() {} };
          },
          clearInterval: () => {
            tick = null;
          },
          projectRoot: cfg.projectRoot,
        });
        const progress = {
          ...rawProgress,
          phase(...args) {
            rawProgress.phase(...args);
            tick?.();
          },
        };
        let bridgeCfg = null;
        const p = startPlaygroundSession({
          config: cfg,
          mode: 'edit',
          disableBaseline,
          baselineCacheDir,
          cacheDir: archiveCache,
          progress,
          playgroundCliPath: cliPath,
          pollIntervalMs: 10,
          verifyLoopback: async () => {},
          spawnImpl: (_bin, args) => {
            const ipcDir = args[args.indexOf('/gutendocs-ipc') - 1];
            const capIdx = args.indexOf('/gutendocs-capture');
            return createFakeChild({
              onSpawn: () => {
                if (coldCapture && capIdx !== -1) {
                  const capDir = args[capIdx - 1];
                  const wpRoot = args[args.indexOf('/wordpress') - 1];
                  const dbDir = args[args.indexOf('/gutendocs-db') - 1];
                  createSyntheticWpRoot(wpRoot, { wpVersion: '7.2' });
                  createSyntheticWordPressDb(path.join(dbDir, 'site.sqlite'));
                  const req = JSON.parse(readFileSync(path.join(capDir, 'capture-request.json'), 'utf8'));
                  writeFileSync(path.join(capDir, 'capture-ready.json'), JSON.stringify({
                    ok: true, nonce: req.nonce, wpVersion: '7.2', dbPath: '/gutendocs-db/site.sqlite',
                  }));
                  waitForFilePoll(path.join(capDir, 'capture-ack.json'), 5000, 10).then(() => {
                    bridgeCfg = extractBridgeConfig(args);
                    writeFileSync(path.join(ipcDir, 'bootstrap-phase.json'), JSON.stringify({ phase: 'bootstrap' }));
                    setTimeout(() => writeFileSync(path.join(ipcDir, 'bootstrap-phase.json'), JSON.stringify({ phase: 'import' })), 15);
                    setTimeout(() => writeBootstrapOk(ipcDir), 30);
                  });
                } else {
                  bridgeCfg = extractBridgeConfig(args);
                  if (fail) {
                    writeFileSync(path.join(ipcDir, 'bootstrap-status.json'), JSON.stringify({ ok: false, stage: 'bootstrap', error: 'Boom' }));
                  } else {
                    writeFileSync(path.join(ipcDir, 'bootstrap-phase.json'), JSON.stringify({ phase: 'bootstrap' }));
                    setTimeout(() => writeFileSync(path.join(ipcDir, 'bootstrap-phase.json'), JSON.stringify({ phase: 'import' })), 15);
                    setTimeout(() => writeBootstrapOk(ipcDir), 30);
                  }
                }
              },
            });
          },
          fetchImpl: async () => writeValidHealthResponse({ mode: 'edit', sessionId: bridgeCfg?.sessionId, challenge: bridgeCfg?.healthChallenge }),
        });

        let session = null;
        if (fail) {
          await assert.rejects(async () => {
            session = await p;
            return session;
          });
          if (session) {
            await session.stop().catch(() => {});
          }
        } else {
          session = await p;
          await session.stop();
        }
        const raw = stream.toString();
        const plain = stream.plain();
        const timings = rawProgress.getTimings();
        // Redaction check: assert secrets actually existed and never leaked into output
        assert.ok(bridgeCfg, `${label}: expected bridge-config.json to be written`);
        for (const secret of [bridgeCfg.loginSecret, bridgeCfg.proxySecret, bridgeCfg.healthChallenge, bridgeCfg.sessionId]) {
          assert.ok(typeof secret === 'string' && secret.length >= 16, `${label}: expected non-empty secret`);
          assert.equal(raw.includes(secret), false, `${label}: secret leaked in progress output`);
        }
        assert.equal(raw.includes(cacheBaseDir), false, `${label}: raw cache path leaked in progress output`);
        return { raw, plain, ids: timings.map((t) => `${t.parentId ?? 'stage'}:${t.id}`), baselineMode: session?.baselineMode };
      };

      // 1. Archive-only (baseline disabled): cached ZIP only, must NOT claim restored installation
      const archiveOnly = await runCase({ label: 'archive-only', disableBaseline: true });
      assert.doesNotMatch(archiveOnly.plain, /Restoring WordPress|restored/i);
      assert.ok(archiveOnly.ids.includes('wordpress:cachedLaunch'), `Expected wordpress:cachedLaunch phase, got ${archiveOnly.ids.join(',')}`);
      assert.match(archiveOnly.plain, /WordPress 7\.2 ready \(cached\)/);

      // 2. Cold creation
      const created = await runCase({ label: 'cold-capture', coldCapture: true });
      assert.equal(created.baselineMode, 'cold-capture');
      assert.match(created.plain, /Preparing a clean WordPress 7\.2 installation/);
      assert.match(created.plain, /Booting WordPress 7\.2/);
      assert.match(created.plain, /Importing docs into WordPress/);
      assert.match(created.plain, /Checking WordPress readiness/);

      // 3. Warm restore (TTY, plain, quiet)
      const warmTty = await runCase({ label: 'warm-tty', isTTY: true });
      assert.equal(warmTty.baselineMode, 'warm');
      assert.match(warmTty.plain, /Restoring WordPress 7\.2/);
      assert.match(warmTty.plain, /WordPress 7\.2 ready \(restored\)/);

      const warmPlain = await runCase({ label: 'warm-plain', isTTY: false });
      assert.equal(warmPlain.baselineMode, 'warm');
      assert.match(warmPlain.plain, /WordPress 7\.2 ready \(restored\)/);
      assert.doesNotMatch(warmPlain.raw, /\x1b|\r/, 'Plain non-TTY output must contain zero ANSI or CR escapes');

      const warmQuiet = await runCase({ label: 'warm-quiet', quiet: true });
      assert.equal(warmQuiet.raw, '');

      // 4. Fallback progress (read-only cache dir, non-root) must NOT claim restored
      if (process.getuid?.() !== 0) {
        const roCache = path.join(dir, 'ro-progress-cache');
        mkdirSync(roCache, { recursive: true, mode: 0o700 });
        chmodSync(roCache, 0o500);
        try {
          const fallback = await runCase({ label: 'ro-fallback', baselineCacheDir: roCache });
          assert.equal(fallback.baselineMode, 'bypassed');
          assert.doesNotMatch(fallback.plain, /Restoring WordPress|restored/i);
        } finally {
          chmodSync(roCache, 0o700);
        }
      }

      // 5. Failure during warm run must NOT announce ready/restored
      const failed = await runCase({ label: 'warm-fail', fail: true });
      assert.doesNotMatch(failed.plain, /WordPress 7\.2 ready|restored/i);
    });
  });
});

test('assertSessionRejects cleans up leaked ref-counted handle on unexpected resolution and exits naturally', async () => {
  // 1. Direct in-process proof against assertSessionRejects
  let stopped = false;
  let refTimer = null;
  await assert.rejects(
    () =>
      assertSessionRejects(
        {},
        (err) => err?.code === 'ERR_INVALID_CACHE_DIR',
        'Expected rejection when session unexpectedly resolves',
        async () => {
          refTimer = setInterval(() => {}, 60_000);
          return {
            stop: async () => {
              clearInterval(refTimer);
              stopped = true;
            },
          };
        },
      ),
    (err) => err?.code === 'ERR_ASSERTION',
  );
  assert.equal(stopped, true, 'assertSessionRejects must invoke leakedSession.stop() in finally on unexpected resolution');
  // Safety net in case stop() somehow failed to clear the interval
  if (refTimer) clearInterval(refTimer);

  // 2. Child-process natural exit proof (no process.exit call)
  await withTempDirAsync(async (dir) => {
    const markerPath = path.join(dir, 'stopped.marker');
    const startedAt = Date.now();
    const res = await spawnNodeModuleScript(`
      import assert from 'node:assert/strict';
      import { writeFileSync } from 'node:fs';

      const markerPath = ${JSON.stringify(markerPath)};
      async function assertSessionRejectsChild(opts, expected, message, startFn) {
        let leakedSession = null;
        try {
          await assert.rejects(
            async () => {
              leakedSession = await startFn(opts);
              return leakedSession;
            },
            expected,
            message,
          );
        } finally {
          if (leakedSession) {
            await leakedSession.stop().catch(() => {});
          }
        }
      }

      await assertSessionRejectsChild(
        {},
        (err) => err?.code === 'ERR_INVALID_CACHE_DIR',
        'Expected rejection on simulated leak',
        async () => {
          const timer = setInterval(() => {}, 60_000);
          return {
            stop: async () => {
              writeFileSync(markerPath, 'stopped');
              clearInterval(timer);
            },
          };
        },
      );
    `);
    const elapsedMs = Date.now() - startedAt;
    assert.equal(res.code, 1, `Expected natural exit code 1, got ${res.code} (signal=${res.signal}, stderr=${res.stderr})`);
    assert.equal(res.signal, null, `Expected natural exit without signal, got ${res.signal}`);
    assert.match(res.stderr, /ERR_ASSERTION/, `Expected ERR_ASSERTION in stderr, got: ${res.stderr}`);
    assert.equal(existsSync(markerPath), true, 'Expected finally cleanup to run leakedSession.stop() and write marker');
    assert.equal(readFileSync(markerPath, 'utf8'), 'stopped');
    assert.ok(elapsedMs < 3000, `Expected prompt natural exit (<3000ms), took ${elapsedMs}ms`);
  });
});

function buildSyntheticZip(zipPath, entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const data = entry.isDir
      ? Buffer.alloc(0)
      : Buffer.isBuffer(entry.content)
        ? entry.content
        : Buffer.from(entry.content ?? '', 'utf8');
    const crc = crc32(data) >>> 0;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(data.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, data);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(0, 8);
    cdHeader.writeUInt16LE(0, 10);
    cdHeader.writeUInt16LE(0, 12);
    cdHeader.writeUInt16LE(0, 14);
    cdHeader.writeUInt32LE(crc, 16);
    cdHeader.writeUInt32LE(data.length, 20);
    cdHeader.writeUInt32LE(data.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt16LE(0, 30);
    cdHeader.writeUInt16LE(0, 32);
    cdHeader.writeUInt16LE(0, 34);
    cdHeader.writeUInt16LE(0, 36);
    cdHeader.writeUInt32LE(entry.isDir ? 0x10 : 0, 38);
    cdHeader.writeUInt32LE(offset, 42);
    cdParts.push(cdHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + data.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  writeFileSync(zipPath, Buffer.concat([...localParts, cdBuf, eocd]));
}

function readExactAt(fd, size, position) {
  const buf = Buffer.allocUnsafe(size);
  let total = 0;
  while (total < size) {
    const n = readSync(fd, buf, total, size - total, position + total);
    if (n <= 0) throw new Error(`Short read at offset ${position + total} (wanted ${size}, got ${total}).`);
    total += n;
  }
  return buf;
}

function extractZipEntries(zipPath, wantedRelPaths) {
  const wanted = new Set(wantedRelPaths);
  const out = new Map();
  const fd = openSync(zipPath, 'r');
  try {
    const st = fstatSync(fd);
    const tailLen = Math.min(st.size, 65_557);
    const tail = readExactAt(fd, tailLen, st.size - tailLen);
    let eocdPos = -1;
    for (let i = tailLen - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tailLen) {
        eocdPos = i;
        break;
      }
    }
    if (eocdPos === -1) throw new Error(`Missing EOCD in ${zipPath}`);
    const cdSize = tail.readUInt32LE(eocdPos + 12);
    const cdOffset = tail.readUInt32LE(eocdPos + 16);
    const cdBuf = readExactAt(fd, cdSize, cdOffset);

    let pos = 0;
    while (pos + 46 <= cdSize && out.size < wanted.size) {
      if (cdBuf.readUInt32LE(pos) !== 0x02014b50) {
        throw new Error(`Corrupt CD entry at ${pos} in ${zipPath}`);
      }
      const method = cdBuf.readUInt16LE(pos + 10);
      const compSize = cdBuf.readUInt32LE(pos + 20);
      const nameLen = cdBuf.readUInt16LE(pos + 28);
      const extraLen = cdBuf.readUInt16LE(pos + 30);
      const commentLen = cdBuf.readUInt16LE(pos + 32);
      const localOffset = cdBuf.readUInt32LE(pos + 42);
      let rel = cdBuf
        .toString('utf8', pos + 46, pos + 46 + nameLen)
        .replace(/\\/g, '/')
        .replace(/^\/+/, '');
      if (rel.startsWith('wordpress/')) rel = rel.slice('wordpress/'.length);

      if (!rel.endsWith('/') && wanted.has(rel)) {
        const lh = readExactAt(fd, 30, localOffset);
        if (lh.readUInt32LE(0) !== 0x04034b50) {
          throw new Error(`Corrupt local header for ${rel} in ${zipPath}`);
        }
        const lNameLen = lh.readUInt16LE(26);
        const lExtraLen = lh.readUInt16LE(28);
        const compBuf = readExactAt(fd, compSize, localOffset + 30 + lNameLen + lExtraLen);
        if (method === 0) {
          out.set(rel, compBuf);
        } else if (method === 8) {
          out.set(rel, inflateRawSync(compBuf));
        } else {
          throw new Error(`Unsupported ZIP compression method ${method} for ${rel}`);
        }
      }

      pos += 46 + nameLen + extraLen + commentLen;
    }
    return out;
  } finally {
    closeSync(fd);
  }
}

function writeRelFile(rootDir, relPosix, content) {
  const full = path.join(rootDir, ...relPosix.split('/'));
  mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 });
  writeFileSync(full, content);
}

test('readStockManifestFromZip enforces exact stock ZIP themes, plugins, directories, sizes, and CRC32 (synthetic + local 7.2.zip)', () => {
  assert.equal(readStockExtensionsFromZip, readStockManifestFromZip);

  withTempDir((dir) => {
    const cacheBaseDir = path.join(dir, 'cache', 'wp-baselines');

    // Part 1: Synthetic ZIP (always runs)
    const styleBuf = Buffer.from('/* Theme Name: Ipsum\n * Version: 1.0\n */\n', 'utf8');
    const synthFiles = new Map([
      ['wp-includes/version.php', Buffer.from("<?php\n$wp_version = '7.2';\n", 'utf8')],
      ['wp-content/themes/index.php', Buffer.from('<?php\n// Silence is golden.\n', 'utf8')],
      ['wp-content/themes/ipsum/style.css', styleBuf],
      ['wp-content/themes/ipsum/templates/index.html', Buffer.from('<!-- wp:paragraph --><p>Ipsum</p><!-- /wp:paragraph -->\n', 'utf8')],
      ['wp-content/plugins/index.php', Buffer.from('<?php\n// Silence is golden.\n', 'utf8')],
      ['wp-content/plugins/hello.php', Buffer.from('<?php /* Plugin Name: Hello Dolly */\n', 'utf8')],
      ['wp-content/plugins/akismet/akismet.php', Buffer.from('<?php /* Plugin Name: Akismet */\n', 'utf8')],
    ]);
    const synthZip = path.join(dir, 'synth-7.2.zip');
    buildSyntheticZip(synthZip, [
      { name: 'wordpress/wp-content/themes/ipsum/', isDir: true },
      { name: 'wordpress/wp-content/themes/ipsum/templates/', isDir: true },
      { name: 'wordpress/wp-content/plugins/akismet/', isDir: true },
      ...[...synthFiles.entries()].map(([rel, content]) => ({ name: `wordpress/${rel}`, content })),
    ]);

    const manifest = readStockManifestFromZip(synthZip);
    assert.equal(manifest.themes.has('index.php'), true);
    assert.equal(manifest.themes.has('ipsum'), true);
    assert.equal(manifest.themes.has('twentyninety'), false);
    assert.equal(manifest.themes.has('twentytwentyfive'), false);
    assert.deepEqual([...manifest.plugins].sort(), ['akismet', 'hello.php', 'index.php']);
    assert.equal(manifest.dirs.has('wp-content/themes/ipsum'), true);
    assert.equal(manifest.dirs.has('wp-content/themes/ipsum/templates'), true);
    assert.equal(manifest.dirs.has('wp-content/plugins/akismet'), true);
    assert.deepEqual(manifest.files.get('wp-content/themes/ipsum/style.css'), {
      size: styleBuf.length,
      crc32: crc32(styleBuf) >>> 0,
    });

    // Clean synthetic WP root matching the ZIP manifest
    const cleanWp = path.join(dir, 'synth-wp');
    writeRelFile(cleanWp, 'wp-settings.php', '<?php\n');
    writeRelFile(cleanWp, 'wp-config-sample.php', "<?php\n$table_prefix = 'wp_';\n");
    for (const [rel, content] of synthFiles.entries()) {
      writeRelFile(cleanWp, rel, content);
    }
    const ipsumDb = path.join(dir, 'ipsum.sqlite');
    createSyntheticWordPressDb(ipsumDb, { theme: 'ipsum' });

    assert.deepEqual(verifyWpRootHygiene(cleanWp, '7.2', { stockZipManifest: manifest }), { wpVersion: '7.2' });
    const pubOk = stageAndPublishBaseline({
      cacheBaseDir,
      key: 'k-synth-ok',
      wpVersion: '7.2',
      sourceWpRootDir: cleanWp,
      sourceDbPath: ipsumDb,
      stockZipManifest: manifest,
    });
    assert.equal(pubOk.published, true);
    assert.equal(verifyBaselineEntry(pubOk.entryDir, 'k-synth-ok', '7.2').ok, true);

    const synthMutations = [
      {
        label: 'spoofed theme absent from ZIP',
        key: 'k-synth-spoof',
        mutate: (root) => writeRelFile(root, 'wp-content/themes/twentyninety/style.css', '/* Theme Name: Spoof */\n'),
        re: /Unexpected theme "twentyninety"/i,
      },
      {
        label: 'unexpected extra file inside ipsum',
        key: 'k-synth-extra-file',
        mutate: (root) => writeRelFile(root, 'wp-content/themes/ipsum/extra.php', '<?php // extra\n'),
        re: /Unexpected file.*wp-content\/themes\/ipsum\/extra\.php/i,
      },
      {
        label: 'unexpected extra directory inside ipsum',
        key: 'k-synth-extra-dir',
        mutate: (root) => mkdirSync(path.join(root, 'wp-content', 'themes', 'ipsum', 'custom-dir'), { recursive: true }),
        re: /Unexpected directory.*wp-content\/themes\/ipsum\/custom-dir/i,
      },
      {
        label: 'modified ipsum style.css with different byte size',
        key: 'k-synth-size',
        mutate: (root) => writeRelFile(root, 'wp-content/themes/ipsum/style.css', `${styleBuf.toString('utf8')}/* extra */\n`),
        re: /Modified stock file size/i,
      },
      {
        label: 'modified ipsum style.css with identical byte size (1-byte flip)',
        key: 'k-synth-crc',
        mutate: (root) => {
          const tampered = Buffer.from(styleBuf);
          tampered[0] = tampered[0] === 0x20 ? 0x21 : 0x20;
          assert.equal(tampered.length, styleBuf.length);
          writeRelFile(root, 'wp-content/themes/ipsum/style.css', tampered);
        },
        re: /crc32 mismatch/i,
      },
      {
        label: 'unexpected plugin absent from ZIP',
        key: 'k-synth-plugin',
        mutate: (root) => writeRelFile(root, 'wp-content/plugins/custom-plugin/index.php', '<?php\n'),
        re: /Unexpected plugin "custom-plugin"/i,
      },
    ];

    for (const m of synthMutations) {
      const mutatedWp = path.join(dir, `synth-${m.key}`);
      cpSync(cleanWp, mutatedWp, { recursive: true });
      m.mutate(mutatedWp);
      assert.throws(
        () => verifyWpRootHygiene(mutatedWp, '7.2', { stockZipManifest: manifest }),
        m.re,
        `verifyWpRootHygiene must reject ${m.label}`,
      );
      assert.throws(
        () =>
          stageAndPublishBaseline({
            cacheBaseDir: path.join(dir, `cache-${m.key}`, 'wp-baselines'),
            key: m.key,
            wpVersion: '7.2',
            sourceWpRootDir: mutatedWp,
            sourceDbPath: ipsumDb,
            stockZipManifest: manifest,
          }),
        m.re,
        `stageAndPublishBaseline must reject ${m.label}`,
      );
    }

    // DB theme check against manifest.themes
    const dbOkPath = path.join(dir, 'db-ipsum-ok.sqlite');
    createSyntheticWordPressDb(dbOkPath, { theme: 'ipsum' });
    assert.ok(sanitizeAndVerifyBaselineDb(dbOkPath, { allowedStockThemes: manifest.themes }).sha256);

    const dbBadPath = path.join(dir, 'db-spoof-bad.sqlite');
    createSyntheticWordPressDb(dbBadPath, { theme: 'twentyninety' });
    assert.throws(
      () => sanitizeAndVerifyBaselineDb(dbBadPath, { allowedStockThemes: manifest.themes }),
      /twentyninety/i,
    );

    // Invalid ZIPs must throw
    const noVerZip = path.join(dir, 'no-version.zip');
    buildSyntheticZip(noVerZip, [
      { name: 'wordpress/wp-content/themes/ipsum/style.css', content: styleBuf },
    ]);
    assert.throws(() => readStockManifestFromZip(noVerZip), /wp-includes\/version\.php/i);

    const corruptZip = path.join(dir, 'corrupt.zip');
    writeFileSync(corruptZip, Buffer.alloc(128, 0xaa));
    assert.throws(() => readStockManifestFromZip(corruptZip), /End-of-Central-Directory|Invalid/i);

    // Part 2: Read-only offline check against real host ~/.wordpress-playground/7.2.zip (when present)
    const local72Zip = path.join(REAL_HOME, '.wordpress-playground', '7.2.zip');
    if (existsSync(local72Zip)) {
      const beforeStat = statSync(local72Zip);
      const realManifest = readStockManifestFromZip(local72Zip);
      for (const expectedTheme of ['index.php', 'ipsum', 'twentytwentythree', 'twentytwentyfour', 'twentytwentyfive']) {
        assert.equal(realManifest.themes.has(expectedTheme), true, `Expected stock theme "${expectedTheme}" in 7.2.zip`);
      }
      assert.equal(realManifest.themes.has('twentyninety'), false);
      for (const expectedPlugin of ['akismet', 'hello.php', 'index.php']) {
        assert.equal(realManifest.plugins.has(expectedPlugin), true, `Expected stock plugin "${expectedPlugin}" in 7.2.zip`);
      }
      assert.equal(realManifest.dirs.has('wp-content/themes/ipsum'), true);
      assert.equal(realManifest.files.has('wp-content/themes/ipsum/style.css'), true);

      const wantedPaths = [
        'wp-content/themes/ipsum/style.css',
        'wp-content/themes/index.php',
        'wp-content/plugins/index.php',
        'wp-content/plugins/hello.php',
      ];
      const extracted = extractZipEntries(local72Zip, wantedPaths);
      assert.equal(extracted.size, wantedPaths.length, 'Expected all requested entries extracted from 7.2.zip');

      const realSampleWp = path.join(dir, 'real-72-sample-wp');
      writeRelFile(realSampleWp, 'wp-includes/version.php', "<?php\n$wp_version = '7.2';\n");
      writeRelFile(realSampleWp, 'wp-settings.php', '<?php\n');
      writeRelFile(realSampleWp, 'wp-config-sample.php', "<?php\n$table_prefix = 'wp_';\n");
      for (const [rel, content] of extracted.entries()) {
        writeRelFile(realSampleWp, rel, content);
      }
      const realDb = path.join(dir, 'real-72-ipsum.sqlite');
      createSyntheticWordPressDb(realDb, { theme: 'ipsum' });

      assert.deepEqual(verifyWpRootHygiene(realSampleWp, '7.2', { stockZipManifest: realManifest }), { wpVersion: '7.2' });
      const realPub = stageAndPublishBaseline({
        cacheBaseDir: path.join(dir, 'real-cache', 'wp-baselines'),
        key: 'k-real-72-ok',
        wpVersion: '7.2',
        sourceWpRootDir: realSampleWp,
        sourceDbPath: realDb,
        stockZipManifest: realManifest,
      });
      assert.equal(realPub.published, true);
      assert.equal(verifyBaselineEntry(realPub.entryDir, 'k-real-72-ok', '7.2').ok, true);

      const realStyleBuf = extracted.get('wp-content/themes/ipsum/style.css');
      const realMutations = [
        {
          label: 'extra file inside real ipsum',
          key: 'k-real-extra',
          mutate: (root) => writeRelFile(root, 'wp-content/themes/ipsum/extra.php', '<?php // extra\n'),
          re: /Unexpected file/i,
        },
        {
          label: '1-byte same-length tamper inside real ipsum/style.css',
          key: 'k-real-crc',
          mutate: (root) => {
            const tampered = Buffer.from(realStyleBuf);
            tampered[0] = tampered[0] === 0x20 ? 0x21 : 0x20;
            writeRelFile(root, 'wp-content/themes/ipsum/style.css', tampered);
          },
          re: /crc32 mismatch/i,
        },
        {
          label: 'spoofed theme alongside real 7.2 stock files',
          key: 'k-real-spoof',
          mutate: (root) => writeRelFile(root, 'wp-content/themes/twentyninety/style.css', '/* Theme Name: Spoof */\n'),
          re: /Unexpected theme "twentyninety"/i,
        },
      ];

      for (const m of realMutations) {
        const mutatedWp = path.join(dir, `real-${m.key}`);
        cpSync(realSampleWp, mutatedWp, { recursive: true });
        m.mutate(mutatedWp);
        assert.throws(
          () => verifyWpRootHygiene(mutatedWp, '7.2', { stockZipManifest: realManifest }),
          m.re,
          `verifyWpRootHygiene(7.2.zip) must reject ${m.label}`,
        );
        assert.throws(
          () =>
            stageAndPublishBaseline({
              cacheBaseDir: path.join(dir, `real-cache-${m.key}`, 'wp-baselines'),
              key: m.key,
              wpVersion: '7.2',
              sourceWpRootDir: mutatedWp,
              sourceDbPath: realDb,
              stockZipManifest: realManifest,
            }),
          m.re,
          `stageAndPublishBaseline(7.2.zip) must reject ${m.label}`,
        );
      }

      const afterStat = statSync(local72Zip);
      assert.equal(afterStat.size, beforeStat.size, 'Host 7.2.zip size must remain untouched');
      assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs, 'Host 7.2.zip mtime must remain untouched');
    }
  });
});

test('verifyAndRestoreBaseline fuses single-pass verification and exclusive copy with tamper/symlink/storage-error safety', () => {
  withTempDir((dir) => {
    const cacheBaseDir = path.join(dir, 'cache', 'wp-baselines');
    const srcWp = path.join(dir, 'src-wp');
    const srcDb = path.join(dir, 'src-db.sqlite');
    createSyntheticWpRoot(srcWp, { wpVersion: '7.2' });
    createSyntheticWordPressDb(srcDb);

    // Include a 0-byte file, an executable script, and a >256 KiB file to exercise chunked streaming
    const emptyFile = path.join(srcWp, 'wp-includes', 'empty.txt');
    const execFile = path.join(srcWp, 'wp-includes', 'helper.sh');
    const largeFile = path.join(srcWp, 'wp-includes', 'large-bundle.js');
    writeFileSync(emptyFile, '');
    writeFileSync(execFile, '#!/bin/sh\necho ok\n', { mode: 0o755 });
    chmodSync(execFile, 0o755);
    writeFileSync(largeFile, Buffer.alloc(320 * 1024, 0x5a));

    const fixedTime = new Date('2024-03-15T12:34:56.000Z');
    for (const f of [
      path.join(srcWp, 'wp-load.php'),
      emptyFile,
      execFile,
      largeFile,
    ]) {
      utimesSync(f, fixedTime, fixedTime);
    }

    const pub = stageAndPublishBaseline({
      cacheBaseDir,
      key: 'k-fused-ok',
      wpVersion: '7.2',
      sourceWpRootDir: srcWp,
      sourceDbPath: srcDb,
    });
    assert.equal(pub.published, true);

    // 1. supportsFiclone probes without mutating entryDir
    const probeSession = path.join(dir, 'probe-sess');
    mkdirSync(probeSession, { recursive: true, mode: 0o700 });
    const beforeProbeNames = readdirSync(pub.entryDir).sort();
    const hasFiclone = supportsFiclone(pub.entryDir, probeSession);
    assert.equal(typeof hasFiclone, 'boolean');
    assert.deepEqual(readdirSync(pub.entryDir).sort(), beforeProbeNames, 'supportsFiclone must not leave files in entryDir');
    assert.deepEqual(readdirSync(probeSession), [], 'supportsFiclone must clean probe file from sessionDir');

    // 2. Clean fused restore: exact hashes, independent inodes, preserved mtimes & exec bit, fresh salts & DB_NAME
    const sess1 = path.join(dir, 'sess-fused-1');
    const sess2 = path.join(dir, 'sess-fused-2');
    mkdirSync(sess1, { recursive: true, mode: 0o700 });
    mkdirSync(sess2, { recursive: true, mode: 0o700 });

    const r1 = verifyAndRestoreBaseline({
      entryDir: pub.entryDir,
      expectedKey: 'k-fused-ok',
      expectedWpVersion: '7.2',
      sessionDir: sess1,
      siteUrl: 'http://127.0.0.1:46111',
      forceFused: true,
    });
    const r2 = verifyAndRestoreBaseline({
      entryDir: pub.entryDir,
      expectedKey: 'k-fused-ok',
      expectedWpVersion: '7.2',
      sessionDir: sess2,
      siteUrl: 'http://127.0.0.1:46222',
      forceFused: true,
    });

    assert.equal(r1.ok, true);
    assert.equal(r1.strategy, 'fused');
    assert.equal(r2.ok, true);
    assert.equal(r2.strategy, 'fused');

    for (const rel of ['wp-load.php', 'wp-includes/empty.txt', 'wp-includes/helper.sh', 'wp-includes/large-bundle.js']) {
      const srcStat = statSync(path.join(pub.entryDir, 'wordpress', ...rel.split('/')));
      const dstStat = statSync(path.join(r1.wpRootDir, ...rel.split('/')));
      assert.notEqual(dstStat.ino, srcStat.ino, `${rel} must have an independent inode (no hardlink)`);
      assert.equal(
        Math.floor(dstStat.mtimeMs / 1000),
        Math.floor(srcStat.mtimeMs / 1000),
        `${rel} must preserve mtime`,
      );
      assert.equal(
        sha256File(path.join(r1.wpRootDir, ...rel.split('/'))),
        sha256File(path.join(pub.entryDir, 'wordpress', ...rel.split('/'))),
        `${rel} bytes must match exactly`,
      );
    }

    assert.equal(statSync(r1.wpRootDir).mode & 0o777, 0o700);
    assert.equal(statSync(r1.dbDir).mode & 0o777, 0o700);
    assert.equal(statSync(r1.dbPath).mode & 0o777, 0o600);
    assert.equal(statSync(path.join(r1.wpRootDir, 'wp-load.php')).mode & 0o777, 0o600);
    assert.equal(statSync(path.join(r1.wpRootDir, 'wp-includes', 'helper.sh')).mode & 0o777, 0o700);

    const cfg1 = readFileSync(path.join(r1.wpRootDir, 'wp-config.php'), 'utf8');
    const cfg2 = readFileSync(path.join(r2.wpRootDir, 'wp-config.php'), 'utf8');
    assert.match(cfg1, /define\(\s*'DB_NAME',\s*'database_name_here'\s*\)/);
    assert.doesNotMatch(cfg1, /put your unique phrase here/);
    assert.notEqual(cfg1, cfg2, 'each fused restore must generate fresh unique salts');
    assert.equal(statSync(path.join(r1.wpRootDir, 'wp-config.php')).mode & 0o777, 0o600);

    const db1 = new DatabaseSync(r1.dbPath, { readOnly: true });
    try {
      assert.equal(db1.prepare("SELECT option_value FROM wp_options WHERE option_name = 'siteurl'").get().option_value, 'http://127.0.0.1:46111');
      assert.equal(db1.prepare("SELECT option_value FROM wp_options WHERE option_name = 'home'").get().option_value, 'http://127.0.0.1:46111');
      assert.ok(db1.prepare("SELECT user_pass FROM wp_users WHERE user_login = 'admin'").get().user_pass.startsWith('!disabled-session-'));
    } finally {
      db1.close();
    }

    // 3. 1-byte same-size, same-mtime tamper MUST fail and discard partial sessionDir/wordpress & db
    const tamperCopy = path.join(dir, 'entry-tamper');
    cpSync(pub.entryDir, tamperCopy, { recursive: true });
    const tamperTarget = path.join(tamperCopy, 'wordpress', 'wp-load.php');
    const origStat = statSync(tamperTarget);
    const origBuf = readFileSync(tamperTarget);
    const flipped = Buffer.from(origBuf);
    flipped[flipped.length - 1] = flipped[flipped.length - 1] === 0x0a ? 0x20 : 0x0a;
    assert.equal(flipped.length, origBuf.length);
    writeFileSync(tamperTarget, flipped);
    utimesSync(tamperTarget, origStat.atime, origStat.mtime);

    const tamperSess = path.join(dir, 'sess-tamper');
    mkdirSync(tamperSess, { recursive: true, mode: 0o700 });
    const tamperRes = verifyAndRestoreBaseline({
      entryDir: tamperCopy,
      expectedKey: 'k-fused-ok',
      expectedWpVersion: '7.2',
      sessionDir: tamperSess,
      siteUrl: 'http://127.0.0.1:46333',
      forceFused: true,
    });
    assert.equal(tamperRes.ok, false);
    assert.equal(tamperRes.isDestStorageError, false);
    assert.match(tamperRes.reason, /sha256 mismatch/i);
    assert.equal(existsSync(path.join(tamperSess, 'wordpress')), false, 'partial wordpress/ must be discarded on tamper');
    assert.equal(existsSync(path.join(tamperSess, 'db')), false, 'partial db/ must be discarded on tamper');

    // 4. Extra file, missing file, symlink, forbidden dir, corrupt DB all fail cleanly and clean partials
    const failureCases = [
      {
        label: 'extra file',
        mutate: (e) => writeFileSync(path.join(e, 'wordpress', 'extra.php'), '<?php // extra'),
        re: /extra file/i,
      },
      {
        label: 'missing file',
        mutate: (e) => rmSync(path.join(e, 'wordpress', 'wp-includes', 'empty.txt')),
        re: /missing files/i,
      },
      {
        label: 'symlink',
        mutate: (e) => symlinkSync('/etc/hosts', path.join(e, 'wordpress', 'evil-link')),
        re: /symlink/i,
      },
      {
        label: 'forbidden uploads dir',
        mutate: (e) => mkdirSync(path.join(e, 'wordpress', 'wp-content', 'uploads'), { recursive: true }),
        re: /forbidden directory/i,
      },
      {
        label: 'corrupt DB',
        mutate: (e) => writeFileSync(path.join(e, 'db', 'site.sqlite'), 'not sqlite'),
        re: /DB (?:size|sha256|integrity)/i,
      },
    ];

    for (const fc of failureCases) {
      const badEntry = path.join(dir, `entry-${fc.label.replace(/\s+/g, '-')}`);
      const badSess = path.join(dir, `sess-${fc.label.replace(/\s+/g, '-')}`);
      cpSync(pub.entryDir, badEntry, { recursive: true });
      mkdirSync(badSess, { recursive: true, mode: 0o700 });
      fc.mutate(badEntry);

      const res = verifyAndRestoreBaseline({
        entryDir: badEntry,
        expectedKey: 'k-fused-ok',
        expectedWpVersion: '7.2',
        sessionDir: badSess,
        siteUrl: 'http://127.0.0.1:46444',
        forceFused: true,
      });
      assert.equal(res.ok, false, `${fc.label} must fail`);
      assert.equal(res.isDestStorageError, false, `${fc.label} must not be classified as destination storage error`);
      assert.match(res.reason, fc.re, `${fc.label} reason mismatch: ${res.reason}`);
      assert.equal(existsSync(path.join(badSess, 'wordpress')), false, `${fc.label} must clean partial wordpress/`);
      assert.equal(existsSync(path.join(badSess, 'db')), false, `${fc.label} must clean partial db/`);
    }

    // 5. Destination storage error (read-only sessionDir, non-root) sets isDestStorageError: true
    if (process.getuid?.() !== 0) {
      const roSess = path.join(dir, 'ro-sess');
      mkdirSync(roSess, { recursive: true, mode: 0o700 });
      chmodSync(roSess, 0o500);
      try {
        const roRes = verifyAndRestoreBaseline({
          entryDir: pub.entryDir,
          expectedKey: 'k-fused-ok',
          expectedWpVersion: '7.2',
          sessionDir: roSess,
          siteUrl: 'http://127.0.0.1:46555',
          forceFused: true,
        });
        assert.equal(roRes.ok, false);
        assert.equal(roRes.isDestStorageError, true, 'Read-only destination must be tagged isDestStorageError: true');
      } finally {
        chmodSync(roSess, 0o700);
      }
    }

    // Cache entry itself remains 100% valid after all restore attempts
    assert.equal(verifyBaselineEntry(pub.entryDir, 'k-fused-ok', '7.2').ok, true);
  });
});
