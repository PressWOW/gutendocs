import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runBuild } from '../../src/build/index.js';
import { loadConfig } from '../../src/config/index.js';
import { BUILD_MANIFEST_RELATIVE_PATH } from '../../src/deploy/index.js';
import {
  MAX_CACHE_TOTAL_BYTES,
  MAX_CACHED_BASELINES,
  readStockManifestFromZip,
  startEditGateway,
  startPlaygroundSession,
  verifyBaselineEntry,
} from '../../src/playground/index.js';

const REAL_HOME = process.env.HOME || os.homedir();
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PLAYGROUND_INDEX_URL = pathToFileURL(path.join(REPO_ROOT, 'src', 'playground', 'index.js')).href;
const CONFIG_INDEX_URL = pathToFileURL(path.join(REPO_ROOT, 'src', 'config', 'index.js')).href;
const BUILD_INDEX_URL = pathToFileURL(path.join(REPO_ROOT, 'src', 'build', 'index.js')).href;
const HEALTH_PROBE_PATH = '/wp-content/mu-plugins/gutendocs-bridge/health-probe.php';

const SUITE_ROOT = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd37-e2e-suite-'));
const SUITE_ARCHIVE_MIRROR = path.join(SUITE_ROOT, 'suite-archives');
const FILE_WARM_CACHE_ROOT = path.join(SUITE_ROOT, 'shared-warm-cache');
const FILE_WARM_BASELINE_DIR = path.join(FILE_WARM_CACHE_ROOT, 'wp-baselines');
const SPAWN_OBSERVER_PATH = path.join(SUITE_ROOT, 'spawn-observer.mjs');
mkdirSync(SUITE_ARCHIVE_MIRROR, { recursive: true, mode: 0o700 });
mkdirSync(FILE_WARM_BASELINE_DIR, { recursive: true, mode: 0o700 });

// Seed the isolated suite archive mirror read-only from host ~/.wordpress-playground/*.zip
// when a valid stock archive already exists locally (avoids a 44 MB live download per run).
{
  const hostArchiveDir = path.join(REAL_HOME, '.wordpress-playground');
  if (existsSync(hostArchiveDir)) {
    for (const name of readdirSync(hostArchiveDir)) {
      if (!/^\d+\.\d+(?:\.\d+)?\.zip$/.test(name)) continue;
      const srcPath = path.join(hostArchiveDir, name);
      const destPath = path.join(SUITE_ARCHIVE_MIRROR, name);
      if (existsSync(destPath)) continue;
      try {
        readStockManifestFromZip(srcPath);
        copyFileSync(srcPath, destPath, fsConstants.COPYFILE_EXCL);
      } catch {
        // Ignore corrupt/partial host archives or races; Playground downloads cleanly when missing.
      }
    }
  }
}

// Preload observer for child test subprocesses that records real `@wp-playground/cli` spawns
// and Blueprint step shapes WITHOUT replacing runner.js's real `spawnImpl`.
writeFileSync(
  SPAWN_OBSERVER_PATH,
  `
import childProcess from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const logPath = process.env.GD37_SPAWN_LOG;
if (logPath) {
  const origSpawn = childProcess.spawn;
  childProcess.spawn = function observedSpawn(cmd, args = [], opts) {
    if (Array.isArray(args) && args.some((a) => String(a).includes('wp-playground'))) {
      let blueprintSteps = null;
      const bpIdx = args.indexOf('--blueprint');
      if (bpIdx !== -1 && args[bpIdx + 1]) {
        try {
          const bp = JSON.parse(readFileSync(args[bpIdx + 1], 'utf8'));
          blueprintSteps = (bp.steps || []).map((s) => ({
            step: s.step,
            path: s.path || null,
            hasCapture: typeof s.code === 'string' && s.code.includes('baseline-capture.php'),
          }));
        } catch {}
      }
      const modeIdx = args.indexOf('--wordpress-install-mode');
      const siteIdx = args.indexOf('--site-url');
      appendFileSync(logPath, JSON.stringify({
        installMode: modeIdx !== -1 ? args[modeIdx + 1] : null,
        siteUrl: siteIdx !== -1 ? args[siteIdx + 1] : null,
        blueprintSteps,
      }) + '\\n');
    }
    return origSpawn.call(this, cmd, args, opts);
  };
  syncBuiltinESMExports();
}
`,
  'utf8',
);

after(() => {
  rmSync(SUITE_ROOT, { recursive: true, force: true });
});

const TINY_PNG_A = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const TINY_PNG_B = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function readSpawnLog(logPath) {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function rawHttpGet(port, rawPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: rawPath,
        headers: { Host: `127.0.0.1:${port}`, ...headers },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function createIsolatedEnv(label, { copySuiteArchive = true, useSharedWarmCache = false } = {}) {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), `gutendocs-gd37-${label}-`));
  const homeDir = path.join(rootDir, 'home');
  const xdgDir = path.join(rootDir, 'xdg');
  const cacheDir = useSharedWarmCache ? FILE_WARM_CACHE_ROOT : path.join(rootDir, 'cache');
  const baselineCacheDir = useSharedWarmCache ? FILE_WARM_BASELINE_DIR : path.join(cacheDir, 'wp-baselines');
  const wpArchiveCacheDir = path.join(homeDir, '.wordpress-playground');
  const tmpDir = path.join(rootDir, 'tmp');

  for (const d of [homeDir, xdgDir, cacheDir, baselineCacheDir, wpArchiveCacheDir, tmpDir]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
  }

  if (copySuiteArchive && existsSync(SUITE_ARCHIVE_MIRROR)) {
    for (const name of readdirSync(SUITE_ARCHIVE_MIRROR)) {
      if (/^\d+\.\d+(?:\.\d+)?\.zip$/.test(name)) {
        try {
          copyFileSync(
            path.join(SUITE_ARCHIVE_MIRROR, name),
            path.join(wpArchiveCacheDir, name),
            fsConstants.COPYFILE_EXCL,
          );
        } catch (err) {
          if (err?.code !== 'EEXIST') throw err;
        }
      }
    }
  }

  const env = {
    HOME: homeDir,
    XDG_CACHE_HOME: xdgDir,
    GUTENDOCS_CACHE_DIR: cacheDir,
    TMPDIR: tmpDir,
  };

  return {
    rootDir,
    homeDir,
    xdgDir,
    cacheDir,
    baselineCacheDir,
    wpArchiveCacheDir,
    tmpDir,
    env,
    saveArchivesToSuite() {
      if (!existsSync(wpArchiveCacheDir)) return;
      for (const name of readdirSync(wpArchiveCacheDir)) {
        if (/^\d+\.\d+(?:\.\d+)?\.zip$/.test(name)) {
          const dest = path.join(SUITE_ARCHIVE_MIRROR, name);
          if (!existsSync(dest)) {
            const tmpDest = `${dest}.${process.pid}.tmp`;
            copyFileSync(path.join(wpArchiveCacheDir, name), tmpDest);
            try {
              renameSync(tmpDest, dest);
            } catch {
              rmSync(tmpDest, { force: true });
            }
          }
        }
      }
    },
    cleanup() {
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

async function withProcessEnv(overrides, fn) {
  const keys = ['HOME', 'XDG_CACHE_HOME', 'GUTENDOCS_CACHE_DIR', 'GUTENDOCS_DISABLE_WP_BASELINE', 'TMPDIR'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  delete process.env.GUTENDOCS_DISABLE_WP_BASELINE;
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function runSubprocess(script, env, { timeoutMs = 150_000, observeSpawnsLog = null } = {}) {
  const extraEnv = observeSpawnsLog
    ? {
        GD37_SPAWN_LOG: observeSpawnsLog,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : ''}--import=${pathToFileURL(SPAWN_OBSERVER_PATH).href}`,
      }
    : {};
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Subprocess timed out after ${timeoutMs}ms:\n${stderr}`));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, pid: child.pid });
    });
  });
}

function snapshotDigests(rootDir) {
  const out = {};
  if (!existsSync(rootDir)) return out;
  function walk(cur) {
    for (const name of readdirSync(cur).sort()) {
      const full = path.join(cur, name);
      const lst = lstatSync(full);
      if (lst.isDirectory()) walk(full);
      else if (lst.isFile()) out[path.relative(rootDir, full).replace(/\\/g, '/')] = sha256File(full);
    }
  }
  walk(rootDir);
  return out;
}

function listFilesRecursive(dir, prefix = '', acc = []) {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    const lst = lstatSync(full);
    assert.equal(lst.isSymbolicLink(), false, `Unexpected symlink in ${rel}`);
    if (lst.isDirectory()) listFilesRecursive(full, rel, acc);
    else if (lst.isFile()) acc.push(rel);
  }
  return acc;
}

function normalizeDist(projDir) {
  const dist = path.join(projDir, 'dist');
  const files = listFilesRecursive(dist);
  const digests = {};
  for (const rel of files) digests[rel] = sha256File(path.join(dist, rel));
  const manifest = JSON.parse(readFileSync(path.join(projDir, BUILD_MANIFEST_RELATIVE_PATH), 'utf8'));
  delete manifest.builtAt;
  return { files, digests, manifest };
}

function verifyPublishedBaselineOffline(entryDir, expectedKey, expectedWpVersion, wpArchiveCacheDir = null) {
  const entryCheck = verifyBaselineEntry(entryDir, expectedKey, expectedWpVersion);
  assert.equal(entryCheck.ok, true, `verifyBaselineEntry failed: ${entryCheck.reason ?? 'unknown'}`);

  const wpRoot = path.join(entryDir, 'wordpress');
  const dbPath = path.join(entryDir, 'db', 'site.sqlite');
  assert.equal(existsSync(path.join(wpRoot, 'wp-config.php')), false, 'baseline must not contain wp-config.php');
  assert.equal(existsSync(path.join(wpRoot, 'wp-content', 'database')), false, 'no webroot SQLite dir');
  assert.equal(existsSync(path.join(wpRoot, 'wp-content', 'db.php')), false, 'no webroot db.php drop-in');
  assert.equal(existsSync(path.join(wpRoot, 'wp-content', 'uploads')), false, 'no uploads in baseline');
  assert.equal(existsSync(path.join(wpRoot, 'wp-content', 'mu-plugins')), false, 'no mu-plugins in baseline');
  assert.match(
    readFileSync(path.join(wpRoot, 'wp-config-sample.php'), 'utf8'),
    /define\(\s*'DB_NAME'\s*,\s*'database_name_here'\s*\)/,
  );

  const themesDir = path.join(wpRoot, 'wp-content', 'themes');
  const pluginsDir = path.join(wpRoot, 'wp-content', 'plugins');
  const presentThemes = existsSync(themesDir) ? readdirSync(themesDir) : [];
  const presentPlugins = existsSync(pluginsDir) ? readdirSync(pluginsDir) : [];
  const themeDirs = presentThemes.filter((name) => lstatSync(path.join(themesDir, name)).isDirectory());
  assert.ok(themeDirs.length >= 1, 'Expected at least one stock theme directory in baseline');

  const stockZip = wpArchiveCacheDir ? path.join(wpArchiveCacheDir, `${expectedWpVersion}.zip`) : null;
  if (stockZip && existsSync(stockZip)) {
    const stockManifest = readStockManifestFromZip(stockZip);
    for (const themeName of presentThemes) {
      if (themeName === 'index.php') continue;
      assert.equal(stockManifest.themes.has(themeName), true, `Unexpected non-stock theme "${themeName}" in baseline`);
    }
    for (const pluginName of presentPlugins) {
      if (pluginName === 'index.php') continue;
      assert.equal(stockManifest.plugins.has(pluginName), true, `Unexpected non-stock plugin "${pluginName}" in baseline`);
    }
    assert.ok(
      themeDirs.some((name) => stockManifest.themes.has(name)),
      'Expected at least one stock theme directory from stock WordPress ZIP manifest',
    );
  }

  for (const rel of listFilesRecursive(wpRoot)) {
    assert.equal(/\.(?:log|sqlite|sqlite-journal|sqlite-wal|sqlite-shm)$/i.test(rel), false, `unexpected runtime artifact: ${rel}`);
  }
  for (const suffix of ['-wal', '-shm', '-journal']) {
    assert.equal(existsSync(`${dbPath}${suffix}`), false, `baseline DB must not have ${suffix} sidecar`);
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    for (const emptyTbl of ['wp_posts', 'wp_postmeta', 'wp_comments', 'wp_commentmeta', 'wp_term_relationships']) {
      assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${emptyTbl}`).get().n, 0, `${emptyTbl} must be empty`);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM wp_term_taxonomy WHERE count != 0').get().n, 0);
    assert.equal(
      db.prepare("SELECT option_value FROM wp_options WHERE option_name = 'home'").get()?.option_value ?? '',
      '',
    );
    assert.equal(
      db.prepare("SELECT option_value FROM wp_options WHERE option_name = 'siteurl'").get()?.option_value ?? '',
      '',
    );
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM wp_options WHERE option_name LIKE '_transient_%' OR option_name LIKE '_site_transient_%' OR option_name IN ('wp_page_for_privacy_policy','secret','cron','rewrite_rules')").get().n,
      0,
    );
    assert.equal(
      db.prepare("SELECT option_value FROM wp_options WHERE option_name = 'active_plugins'").get().option_value,
      'a:0:{}',
    );
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM wp_usermeta WHERE meta_key IN ('session_tokens','_application_passwords')").get().n,
      0,
    );
    const admin = db.prepare("SELECT user_pass, user_activation_key FROM wp_users WHERE user_login = 'admin'").get();
    assert.ok(admin.user_pass.startsWith('!disabled-'));
    assert.equal(admin.user_activation_key, '');

    for (const [table, col] of [
      ['wp_options', 'option_value'],
      ['wp_users', 'user_url'],
      ['wp_users', 'user_email'],
      ['wp_usermeta', 'meta_value'],
    ]) {
      for (const origin of ['baseline.invalid', '127.0.0.1', 'localhost']) {
        assert.equal(
          db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE LOWER(CAST(${col} AS TEXT)) LIKE ?`).get(`%${origin}%`).n,
          0,
          `residual ${origin} in ${table}.${col}`,
        );
      }
    }
  } finally {
    db.close();
  }
}

function parseWpConfigSalts(wpConfigText) {
  const names = ['AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY', 'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT'];
  const values = {};
  for (const name of names) {
    const m = new RegExp(`define\\(\\s*'${name}'\\s*,\\s*'([^']*)'\\s*\\);`).exec(wpConfigText);
    assert.ok(m, `Missing ${name} in wp-config.php`);
    values[name] = m[1];
  }
  return values;
}

function assertNoForbiddenTextInTree(rootDir, forbiddenStrings) {
  const textExtRe = /\.(?:html|xml|json|txt|js|css|svg)$/i;
  for (const rel of listFilesRecursive(rootDir)) {
    if (!textExtRe.test(rel)) continue;
    const content = readFileSync(path.join(rootDir, ...rel.split('/')), 'utf8');
    for (const token of forbiddenStrings) {
      if (!token) continue;
      assert.equal(content.includes(token), false, `Forbidden string leaked in ${rel}`);
    }
  }
}

function assertRestoreStrategy(strategy, label = 'warm restore') {
  assert.ok(
    strategy === 'fused' || strategy === 'cow',
    `Expected ${label} restoreStrategy to be "fused" or "cow", got ${JSON.stringify(strategy)}`,
  );
}

function createSiteFixture(
  dir,
  {
    label,
    sentinel,
    draftSentinel,
    themeSlug = null,
    themePhp = false,
    pluginSlug = null,
    withImage = null,
    aliases = null,
    extraPage = false,
    extraOrder = 2,
  },
) {
  mkdirSync(path.join(dir, 'docs', 'pages', 'assets'), { recursive: true });
  const cfgObj = {
    version: 1,
    title: `GD-37 ${label}`,
    wordpress: 'latest',
  };
  if (themeSlug) cfgObj.theme = themeSlug;
  writeFileSync(path.join(dir, 'gutendocs.json'), JSON.stringify(cfgObj, null, 2));

  const frontmatter = [
    '---',
    `title: Home ${label}`,
    'order: 1',
    ...(withImage ? [`featuredImage: ./assets/${withImage.name}`] : []),
    ...(aliases ? ['aliases:', ...aliases.map((a) => `  - ${a}`)] : []),
    '---',
  ].join('\n');
  const imgMd = withImage ? `\n![Pic](./assets/${withImage.name})\n` : '';
  writeFileSync(path.join(dir, 'docs', 'pages', 'index.md'), `${frontmatter}\n\n${sentinel}\n${imgMd}`);
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'secret-draft.md'),
    `---\ntitle: Draft ${label}\nstatus: draft\n---\n\n${draftSentinel}\n`,
  );
  if (extraPage) {
    writeFileSync(
      path.join(dir, 'docs', 'pages', 'extra.md'),
      `---\ntitle: Extra ${label}\norder: ${extraOrder}\n---\n\nExtra page ${sentinel}.\n`,
    );
  }
  if (withImage) {
    writeFileSync(path.join(dir, 'docs', 'pages', 'assets', withImage.name), withImage.bytes);
  }
  if (themeSlug) {
    const tDir = path.join(dir, 'themes', themeSlug);
    mkdirSync(path.join(tDir, 'templates'), { recursive: true });
    writeFileSync(path.join(tDir, 'style.css'), `/*\nTheme Name: ${themeSlug}\nVersion: 1.0.0\n*/\n`);
    writeFileSync(
      path.join(tDir, 'theme.json'),
      JSON.stringify({ version: 3, settings: { layout: { contentSize: '46rem' } } }),
    );
    writeFileSync(
      path.join(tDir, 'templates', 'index.html'),
      `<!-- wp:group {"tagName":"main"} --><main class="wp-block-group" data-theme-sentinel="${sentinel}"><!-- wp:site-title /--><!-- wp:post-title {"level":1} /--><!-- wp:post-content /--></main><!-- /wp:group -->\n`,
    );
    if (themePhp) {
      writeFileSync(
        path.join(tDir, 'functions.php'),
        `<?php\nadd_action('init', function () { update_option('gd37_theme_opt', '${sentinel}'); });\n`,
      );
    }
  }
  if (pluginSlug) {
    const pDir = path.join(dir, 'plugins', pluginSlug);
    mkdirSync(pDir, { recursive: true });
    writeFileSync(
      path.join(pDir, `${pluginSlug}.php`),
      `<?php\n/*\n * Plugin Name: ${pluginSlug}\n */\ndefined('ABSPATH') || exit;\nadd_action('init', function () { update_option('gd37_plugin_opt', '${sentinel}'); });\n`,
    );
  }
  return dir;
}

async function queryBuiltPagefind(distDir, query, mountPrefix = '/') {
  const server = http.createServer((req, res) => {
    const cleanPath = (req.url || '/').split('?')[0].replace(new RegExp(`^${mountPrefix}`), '');
    const full = path.join(distDir, ...cleanPath.split('/'));
    if (existsSync(full) && statSync(full).isFile()) {
      res.writeHead(200);
      res.end(readFileSync(full));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}${mountPrefix}`;
  const savedHas = {
    location: Object.prototype.hasOwnProperty.call(globalThis, 'location'),
    window: Object.prototype.hasOwnProperty.call(globalThis, 'window'),
    document: Object.prototype.hasOwnProperty.call(globalThis, 'document'),
    fetch: Object.prototype.hasOwnProperty.call(globalThis, 'fetch'),
  };
  const savedVals = {
    location: globalThis.location,
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
  };
  try {
    globalThis.location = { origin: `http://127.0.0.1:${server.address().port}`, href: base };
    globalThis.window = { location: globalThis.location };
    globalThis.document = { currentScript: null, querySelector: () => ({ getAttribute: () => 'en' }) };
    globalThis.fetch = (u, opts) => savedVals.fetch(new URL(u, base).href, opts);
    const pf = await import(`${pathToFileURL(path.join(distDir, 'pagefind', 'pagefind.js')).href}?q=${Date.now()}-${Math.random()}`);
    await pf.options({ basePath: `${mountPrefix}pagefind/`, baseUrl: mountPrefix });
    await pf.init();
    const res = await pf.search(query);
    const items = await Promise.all(res.results.map((r) => r.data()));
    await pf.destroy?.();
    return items;
  } finally {
    for (const k of ['location', 'window', 'document', 'fetch']) {
      if (savedHas[k]) globalThis[k] = savedVals[k];
      else delete globalThis[k];
    }
    await new Promise((resolve) => server.close(resolve));
  }
}

async function waitForFilePoll(filePath, timeoutMs = 60_000, pollMs = 30) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return true;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return false;
}

function measureDirBytes(dir) {
  let total = 0;
  function walk(cur) {
    if (!existsSync(cur)) return;
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) total += statSync(full).size;
    }
  }
  walk(dir);
  return total;
}

function publishedBaselineKeys(baselineCacheDir) {
  if (!existsSync(baselineCacheDir)) return [];
  return readdirSync(baselineCacheDir).filter((n) => !n.startsWith('.'));
}

function exportVerifiedBaselineToSharedWarm(sourceBaselineDir) {
  if (publishedBaselineKeys(FILE_WARM_BASELINE_DIR).length > 0) return;
  const srcKey = publishedBaselineKeys(sourceBaselineDir)[0];
  if (!srcKey) return;
  const srcEntry = path.join(sourceBaselineDir, srcKey);
  const destEntry = path.join(FILE_WARM_BASELINE_DIR, srcKey);
  const tmpDest = path.join(FILE_WARM_BASELINE_DIR, `.import-${process.pid}-${Date.now()}`);
  try {
    cpSync(srcEntry, tmpDest, { recursive: true, preserveTimestamps: true });
    renameSync(tmpDest, destEntry);
  } catch (err) {
    rmSync(tmpDest, { recursive: true, force: true });
    if (err?.code !== 'EEXIST' && err?.code !== 'ENOTEMPTY') throw err;
  }
}

async function seedWarmBaseline(iso, projectDir) {
  if (publishedBaselineKeys(iso.baselineCacheDir).length > 0) return;
  await withProcessEnv(iso.env, async () => {
    const s = await startPlaygroundSession({
      config: loadConfig(projectDir),
      mode: 'build',
      cacheDir: iso.wpArchiveCacheDir,
      baselineCacheDir: iso.baselineCacheDir,
    });
    await s.stop();
  });
  iso.saveArchivesToSuite();
}

// =============================================================================
// Suite 1: Cold start, capture barrier, recovery, and warm hit
// =============================================================================
describe('GD-37 E2E 1: cold start, capture barrier, recovery, and warm hit', { concurrency: false }, () => {
  let iso = null;
  let projS1Template = null;
  let projS1Cold = null;
  let projS1Warm = null;

  before(() => {
    iso = createIsolatedEnv('s1', { copySuiteArchive: true, useSharedWarmCache: false });
    projS1Template = createSiteFixture(path.join(iso.rootDir, 'proj-s1'), {
      label: 'S1',
      sentinel: 'GD37_S1_MARKER',
      draftSentinel: 'GD37_S1_DRAFT',
      themeSlug: 'custom-s1-theme',
      pluginSlug: 'custom-s1-plugin',
    });
    projS1Cold = path.join(iso.rootDir, 'proj-s1-cold');
    projS1Warm = path.join(iso.rootDir, 'proj-s1-warm');
    cpSync(projS1Template, projS1Cold, { recursive: true, preserveTimestamps: true });
    cpSync(projS1Template, projS1Warm, { recursive: true, preserveTimestamps: true });
  });

  after(() => {
    iso?.cleanup();
  });

  async function runS1ColdBuild() {
    const spawnLogCold = path.join(iso.rootDir, 'spawns-cold.jsonl');
    const timingColdPath = path.join(iso.rootDir, 'timing-cold.json');
    const coldRes = await runSubprocess(`
      import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
      import { runBuild } from ${JSON.stringify(BUILD_INDEX_URL)};
      await runBuild({ config: loadConfig(${JSON.stringify(projS1Cold)}), includeDrafts: false });
    `, { ...iso.env, GD37_TIMING_FILE: timingColdPath }, { observeSpawnsLog: spawnLogCold });

    assert.equal(coldRes.code, 0, coldRes.stderr);
    const coldSpawns = readSpawnLog(spawnLogCold);
    assert.equal(coldSpawns.length, 1, 'Empty baseline must launch Playground exactly once');
    assert.equal(coldSpawns[0].installMode, 'download-and-install');
    assert.equal(coldSpawns[0].blueprintSteps.some((s) => s.hasCapture), true, 'Cold start must run capture step');

    const coldTimings = JSON.parse(readFileSync(timingColdPath, 'utf8'));
    assert.equal(coldTimings.baselineMode, 'cold-capture');
    const coldDist = path.join(projS1Cold, 'dist');
    assert.equal(readFileSync(path.join(coldDist, 'index.html'), 'utf8').includes('GD37_S1_MARKER'), true);
    assertNoForbiddenTextInTree(coldDist, ['baseline.invalid']);
    assert.deepEqual(
      readdirSync(iso.tmpDir).filter((n) => n.startsWith('gutendocs-run-')),
      [],
      'sessionDir must be cleaned up on stop',
    );
    assert.deepEqual(existsSync(path.join(iso.baselineCacheDir, '.locks')) ? readdirSync(path.join(iso.baselineCacheDir, '.locks')) : [], []);
    iso.saveArchivesToSuite();

    const entries = publishedBaselineKeys(iso.baselineCacheDir);
    assert.equal(entries.length, 1);
    const entryDir = path.join(iso.baselineCacheDir, entries[0]);
    const manifest = JSON.parse(readFileSync(path.join(entryDir, 'manifest.json'), 'utf8'));
    verifyPublishedBaselineOffline(entryDir, entries[0], manifest.wpVersion, iso.wpArchiveCacheDir);
    exportVerifiedBaselineToSharedWarm(iso.baselineCacheDir);
  }

  it('cold start with cached archive and empty baseline launches Playground once and publishes verified sanitized baseline', { timeout: 180_000 }, async () => {
    await runS1ColdBuild();
  });

  it('warm hit in a fresh process skips installer and capture, reports restore strategy, and matches cold-capture output', { timeout: 120_000 }, async () => {
    if (!existsSync(path.join(projS1Cold, 'dist'))) {
      await runS1ColdBuild();
    }
    const spawnLogWarm = path.join(iso.rootDir, 'spawns-warm.jsonl');
    const timingWarmPath = path.join(iso.rootDir, 'timing-warm.json');
    const warmRes = await runSubprocess(`
      import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
      import { runBuild } from ${JSON.stringify(BUILD_INDEX_URL)};
      await runBuild({ config: loadConfig(${JSON.stringify(projS1Warm)}), includeDrafts: false });
    `, { ...iso.env, GD37_TIMING_FILE: timingWarmPath }, { observeSpawnsLog: spawnLogWarm });

    assert.equal(warmRes.code, 0, warmRes.stderr);
    const warmSpawns = readSpawnLog(spawnLogWarm);
    assert.equal(warmSpawns.length, 1);
    assert.equal(warmSpawns[0].installMode, 'do-not-attempt-installing');
    assert.equal(warmSpawns[0].blueprintSteps.some((s) => s.hasCapture), false, 'Warm hit must skip capture step');

    const warmTimings = JSON.parse(readFileSync(timingWarmPath, 'utf8'));
    assert.equal(warmTimings.baselineMode, 'warm');
    assertRestoreStrategy(warmTimings.restoreStrategy, 'Scenario 1 warm hit');
    assert.deepEqual(
      readdirSync(iso.tmpDir).filter((n) => n.startsWith('gutendocs-run-')),
      [],
      'sessionDir must be cleaned up on stop',
    );
    const warmDist = path.join(projS1Warm, 'dist');
    assertNoForbiddenTextInTree(warmDist, ['baseline.invalid']);
    assert.deepEqual(normalizeDist(projS1Warm), normalizeDist(projS1Cold));
  });

  it('interrupted capture at barrier preserves pristine hygiene and recovers cleanly in one launch', { timeout: 180_000 }, async () => {
    const recoverIso = createIsolatedEnv('s1-stock-recover');
    const recLog = path.join(recoverIso.rootDir, 'spawns-rec.jsonl');
    let interrupter = null;
    try {
      interrupter = spawn(process.execPath, ['--input-type=module', '-e', `
        import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
        import { startPlaygroundSession } from ${JSON.stringify(PLAYGROUND_INDEX_URL)};
        const cfg = loadConfig(${JSON.stringify(projS1Template)});
        await startPlaygroundSession({ config: cfg, mode: 'build', cacheDir: ${JSON.stringify(recoverIso.wpArchiveCacheDir)}, baselineCacheDir: ${JSON.stringify(recoverIso.baselineCacheDir)} });
      `], { cwd: REPO_ROOT, env: { ...process.env, ...recoverIso.env }, detached: true, stdio: 'pipe' });

      const deadline = Date.now() + 90_000;
      let sawBarrier = false;
      while (Date.now() < deadline && !sawBarrier) {
        for (const name of existsSync(recoverIso.tmpDir) ? readdirSync(recoverIso.tmpDir) : []) {
          const runDir = path.join(recoverIso.tmpDir, name);
          const capReady = path.join(runDir, 'capture', 'capture-ready.json');
          if (existsSync(capReady)) {
            const pausedWp = path.join(runDir, 'wordpress');
            const pausedIpc = path.join(runDir, 'ipc');
            assert.equal(existsSync(path.join(pausedWp, 'wp-content', 'mu-plugins', 'gutendocs-bridge')), false);
            assert.equal(existsSync(path.join(pausedWp, 'wp-content', 'mu-plugins', '00-gutendocs-bridge.php')), false);
            assert.equal(existsSync(path.join(pausedWp, 'wp-content', 'gutendocs-media')), false);
            assert.equal(existsSync(path.join(pausedWp, 'wp-content', 'themes', 'custom-s1-theme')), false);
            assert.equal(existsSync(path.join(pausedWp, 'wp-content', 'plugins', 'custom-s1-plugin')), false);
            assert.equal(existsSync(path.join(pausedIpc, 'bridge-config.json')), false, 'No bridge-config/IPC secret before capture');
            assert.equal(readFileSync(path.join(pausedWp, 'wp-includes', 'version.php'), 'utf8').includes('GD37_S1_MARKER'), false);
            try { process.kill(-interrupter.pid, 'SIGKILL'); } catch {}
            sawBarrier = true;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      if (interrupter.exitCode === null && interrupter.signalCode === null) {
        try { process.kill(-interrupter.pid, 'SIGKILL'); } catch {}
        await new Promise((r) => interrupter.once('exit', r));
      }
      assert.equal(sawBarrier, true, 'Expected to observe baseline capture barrier');
      assert.deepEqual(publishedBaselineKeys(recoverIso.baselineCacheDir), []);

      const recRes = await runSubprocess(`
        import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
        import { startPlaygroundSession } from ${JSON.stringify(PLAYGROUND_INDEX_URL)};
        const cfg = loadConfig(${JSON.stringify(projS1Template)});
        const s = await startPlaygroundSession({ config: cfg, mode: 'build', cacheDir: ${JSON.stringify(recoverIso.wpArchiveCacheDir)}, baselineCacheDir: ${JSON.stringify(recoverIso.baselineCacheDir)} });
        let out;
        try {
          out = { baselineMode: s.baselineMode, wpVersion: s.wordpressVersion, sessionDir: s.sessionDir };
        } finally {
          await s.stop();
        }
        console.log(JSON.stringify(out));
      `, recoverIso.env, { observeSpawnsLog: recLog });

      assert.equal(recRes.code, 0, recRes.stderr);
      const rec = JSON.parse(recRes.stdout.trim().split('\n').pop());
      assert.equal(readSpawnLog(recLog).length, 1);
      assert.equal(rec.baselineMode, 'cold-capture');
      assert.equal(existsSync(rec.sessionDir), false);
      assert.deepEqual(existsSync(path.join(recoverIso.baselineCacheDir, '.locks')) ? readdirSync(path.join(recoverIso.baselineCacheDir, '.locks')) : [], []);
      recoverIso.saveArchivesToSuite();

      const recEntries = publishedBaselineKeys(recoverIso.baselineCacheDir);
      assert.equal(recEntries.length, 1);
      verifyPublishedBaselineOffline(
        path.join(recoverIso.baselineCacheDir, recEntries[0]),
        recEntries[0],
        rec.wpVersion,
        recoverIso.wpArchiveCacheDir,
      );
    } finally {
      if (interrupter && interrupter.exitCode === null && interrupter.signalCode === null) {
        try { process.kill(-interrupter.pid, 'SIGKILL'); } catch {}
      }
      recoverIso.cleanup();
    }
  });
});

// =============================================================================
// Suite 2: Zero identity leakage across edit A -> build B -> edit B -> build A
// =============================================================================
describe('GD-37 E2E 2: zero identity leakage across edit A -> build B -> edit B -> build A', { concurrency: false }, () => {
  let iso = null;
  let projA = null;
  let projB = null;
  let editAState = null;

  before(() => {
    iso = createIsolatedEnv('s2', { useSharedWarmCache: true });
    projA = createSiteFixture(path.join(iso.rootDir, 'proj-a'), {
      label: 'A',
      sentinel: 'GD37_ALPHA_SENTINEL',
      draftSentinel: 'GD37_ALPHA_DRAFT',
      themeSlug: 'theme-a',
      themePhp: true,
      pluginSlug: 'plugin-a',
      withImage: { name: 'alpha.png', bytes: TINY_PNG_A },
      aliases: ['/old-route-a/'],
    });
    projB = createSiteFixture(path.join(iso.rootDir, 'proj-b'), {
      label: 'B',
      sentinel: 'GD37_BETA_SENTINEL',
      draftSentinel: 'GD37_BETA_DRAFT',
      themeSlug: 'theme-b',
      themePhp: true,
      pluginSlug: 'plugin-b',
      withImage: { name: 'beta.png', bytes: TINY_PNG_B },
      aliases: ['/old-route-b/'],
    });
  });

  after(() => {
    iso?.cleanup();
  });

  async function ensureEditARun() {
    if (editAState) return editAState;
    await seedWarmBaseline(iso, projA);
    const baselineDigestsBefore = snapshotDigests(iso.baselineCacheDir);
    const editARes = await runSubprocess(`
      import { readFileSync, statSync, writeFileSync } from 'node:fs';
      import path from 'node:path';
      import { DatabaseSync } from 'node:sqlite';
      import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
      import { startEditGateway, startPlaygroundSession } from ${JSON.stringify(PLAYGROUND_INDEX_URL)};
      const s = await startPlaygroundSession({ config: loadConfig(${JSON.stringify(projA)}), mode: 'edit', includeDrafts: true, cacheDir: ${JSON.stringify(iso.wpArchiveCacheDir)}, baselineCacheDir: ${JSON.stringify(iso.baselineCacheDir)} });
      let gw = null;
      let out;
      try {
        gw = await startEditGateway({ session: s, host: '127.0.0.1', port: 0 });
        const { token } = gw.issueLaunchUrl();
        const login = await fetch(gw.localOrigin + '/_gutendocs/session', { method: 'POST', headers: { Origin: gw.localOrigin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
        const cookies = login.headers.getSetCookie?.() ?? [];
        const bCfg = JSON.parse(readFileSync(path.join(s.ipcDir, 'bridge-config.json'), 'utf8'));
        const wpCfgPath = path.join(s.sessionDir, 'wordpress', 'wp-config.php');
        const wpCfg = readFileSync(wpCfgPath, 'utf8');
        const dbPath = path.join(s.sessionDir, 'db', 'site.sqlite');
        const db = new DatabaseSync(dbPath);
        const adminPass = db.prepare("SELECT user_pass FROM wp_users WHERE user_login = 'admin'").get().user_pass;
        const themeOpt = db.prepare("SELECT option_value FROM wp_options WHERE option_name = 'gd37_theme_opt'").get()?.option_value;
        const pluginOpt = db.prepare("SELECT option_value FROM wp_options WHERE option_name = 'gd37_plugin_opt'").get()?.option_value;
        db.prepare("INSERT OR REPLACE INTO wp_options (option_name, option_value) VALUES ('gd37_run_a_marker', 'MUST_NOT_LEAK')").run();
        db.close();
        writeFileSync(path.join(s.sessionDir, 'wordpress', 'wp-load.php'), readFileSync(path.join(s.sessionDir, 'wordpress', 'wp-load.php'), 'utf8') + '\\n// mutated-clone-a\\n');
        out = {
          baselineMode: s.baselineMode,
          restoreStrategy: s.timings?.restoreStrategy ?? null,
          gwPort: gw.port,
          token,
          cookies,
          sessionId: s.sessionId,
          loginSecret: s.loginSecret,
          proxySecret: s.proxySecret,
          healthChallenge: bCfg.healthChallenge,
          wpCfgMode: statSync(wpCfgPath).mode & 0o777,
          sessionMode: statSync(s.sessionDir).mode & 0o777,
          wpCfg,
          adminPass,
          themeOpt,
          pluginOpt,
        };
      } finally {
        if (gw) await gw.stop();
        await s.stop();
      }
      console.log(JSON.stringify(out));
    `, iso.env);
    assert.equal(editARes.code, 0, editARes.stderr);
    const editA = JSON.parse(editARes.stdout.trim().split('\n').pop());
    for (const sec of [editA.loginSecret, editA.proxySecret, editA.healthChallenge, editA.token]) {
      assert.equal(editARes.stderr.includes(sec), false, 'stderr must never log secrets');
    }
    iso.saveArchivesToSuite();

    const keysAfterA = publishedBaselineKeys(iso.baselineCacheDir);
    assert.equal(keysAfterA.length, 1);
    const baselineKey = keysAfterA[0];
    assert.deepEqual(snapshotDigests(iso.baselineCacheDir), baselineDigestsBefore);
    editAState = {
      editA,
      saltsA: parseWpConfigSalts(editA.wpCfg),
      baselineKey,
      baselineDigests: baselineDigestsBefore,
      cachedLoadIno: statSync(path.join(iso.baselineCacheDir, baselineKey, 'wordpress', 'wp-load.php')).ino,
      cachedDbIno: statSync(path.join(iso.baselineCacheDir, baselineKey, 'db', 'site.sqlite')).ino,
    };
    return editAState;
  }

  it('edit A reuses shared baseline key with private permissions, 8 distinct salts, and zero secret logs', { timeout: 180_000 }, async () => {
    const state = await ensureEditARun();
    assert.equal(state.editA.baselineMode, 'warm');
    assertRestoreStrategy(state.editA.restoreStrategy, 'Scenario 2 warm edit A');
    assert.equal(state.editA.themeOpt, 'GD37_ALPHA_SENTINEL');
    assert.equal(state.editA.pluginOpt, 'GD37_ALPHA_SENTINEL');
    assert.equal(state.editA.wpCfgMode, 0o600);
    assert.equal(state.editA.sessionMode, 0o700);
    assert.equal(new Set(Object.values(state.saltsA)).size, 8);
  });

  it('warm build B renders only project B content, media, and routes without touching shared baseline', { timeout: 120_000 }, async () => {
    const state = await ensureEditARun();
    const { editA, baselineKey, baselineDigests } = state;
    const buildBRes = await runSubprocess(`
      import { existsSync, readFileSync } from 'node:fs';
      import path from 'node:path';
      import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
      import { runBuild } from ${JSON.stringify(BUILD_INDEX_URL)};
      const cfg = loadConfig(${JSON.stringify(projB)});
      await runBuild({ config: cfg, includeDrafts: false });
      const html = readFileSync(path.join(cfg.paths.output, 'index.html'), 'utf8');
      console.log(JSON.stringify({
        hasB: html.includes('GD37_BETA_SENTINEL'),
        hasA: html.includes('GD37_ALPHA_SENTINEL'),
        hasDraft: html.includes('GD37_BETA_DRAFT'),
        hasRouteB: existsSync(path.join(cfg.paths.output, 'old-route-b', 'index.html')),
        hasRouteA: existsSync(path.join(cfg.paths.output, 'old-route-a', 'index.html')),
        hasAlphaImg: html.includes('alpha-'),
        hasBetaImg: html.includes('beta-'),
      }));
    `, iso.env);
    assert.equal(buildBRes.code, 0, buildBRes.stderr);
    assert.deepEqual(JSON.parse(buildBRes.stdout.trim().split('\n').pop()), {
      hasB: true,
      hasA: false,
      hasDraft: false,
      hasRouteB: true,
      hasRouteA: false,
      hasAlphaImg: false,
      hasBetaImg: true,
    });
    assertNoForbiddenTextInTree(path.join(projB, 'dist'), [
      'baseline.invalid',
      'GD37_ALPHA_SENTINEL',
      'GD37_ALPHA_DRAFT',
      'GD37_BETA_DRAFT',
      editA.loginSecret,
      editA.proxySecret,
      editA.healthChallenge,
      editA.sessionId,
      editA.token,
    ]);
    assert.deepEqual(snapshotDigests(iso.baselineCacheDir), baselineDigests);
    assert.deepEqual(publishedBaselineKeys(iso.baselineCacheDir), [baselineKey]);
  });

  it('warm edit B reuses exact gateway port with fresh salts/passwords/inodes and rejects all prior edit A credentials', { timeout: 120_000 }, async () => {
    const state = await ensureEditARun();
    const { editA, saltsA, baselineDigests, cachedLoadIno, cachedDbIno } = state;
    const editBRes = await runSubprocess(`
      import { existsSync, readFileSync, statSync } from 'node:fs';
      import path from 'node:path';
      import { DatabaseSync } from 'node:sqlite';
      import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
      import { startEditGateway, startPlaygroundSession } from ${JSON.stringify(PLAYGROUND_INDEX_URL)};
      const prior = ${JSON.stringify({
        port: editA.gwPort,
        token: editA.token,
        cookies: editA.cookies,
        loginSecret: editA.loginSecret,
        proxySecret: editA.proxySecret,
        healthChallenge: editA.healthChallenge,
      })};
      const s = await startPlaygroundSession({ config: loadConfig(${JSON.stringify(projB)}), mode: 'edit', includeDrafts: true, cacheDir: ${JSON.stringify(iso.wpArchiveCacheDir)}, baselineCacheDir: ${JSON.stringify(iso.baselineCacheDir)} });
      let gw = null;
      let out;
      try {
        gw = await startEditGateway({ session: s, host: '127.0.0.1', port: prior.port });
        const bCfg = JSON.parse(readFileSync(path.join(s.ipcDir, 'bridge-config.json'), 'utf8'));
        const wpCfgPath = path.join(s.sessionDir, 'wordpress', 'wp-config.php');
        const wpCfg = readFileSync(wpCfgPath, 'utf8');
        const dbPath = path.join(s.sessionDir, 'db', 'site.sqlite');
        const db = new DatabaseSync(dbPath, { readOnly: true });
        const adminPass = db.prepare("SELECT user_pass FROM wp_users WHERE user_login = 'admin'").get().user_pass;
        const home = db.prepare("SELECT option_value FROM wp_options WHERE option_name = 'home'").get().option_value;
        const siteurl = db.prepare("SELECT option_value FROM wp_options WHERE option_name = 'siteurl'").get().option_value;
        const themeOpt = db.prepare("SELECT option_value FROM wp_options WHERE option_name = 'gd37_theme_opt'").get()?.option_value;
        const pluginOpt = db.prepare("SELECT option_value FROM wp_options WHERE option_name = 'gd37_plugin_opt'").get()?.option_value;
        const runAMarker = db.prepare("SELECT option_value FROM wp_options WHERE option_name = 'gd37_run_a_marker'").get()?.option_value ?? null;
        const integrity = db.prepare('PRAGMA integrity_check').get().integrity_check;
        db.close();

        const priorCookieHeader = prior.cookies.map((c) => c.split(';')[0]).join('; ');
        const replayTok = await fetch(gw.localOrigin + '/_gutendocs/session', { method: 'POST', headers: { Origin: gw.localOrigin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: prior.token }) });
        const replayCookie = await fetch(gw.localOrigin + '/wp-admin/', { headers: { Cookie: priorCookieHeader } });
        const replayRestCookie = await fetch(gw.localOrigin + '/wp-json/wp/v2/pages', { headers: { Cookie: priorCookieHeader } });
        const replayLogin = await fetch(s.playgroundOrigin + '/?gutendocs_internal_login=1', { method: 'POST', headers: { 'X-Gutendocs-Login-Secret': prior.loginSecret } });
        const replayProbe = await fetch(s.playgroundOrigin + ${JSON.stringify(HEALTH_PROBE_PATH)}, { headers: { 'X-Gutendocs-Health-Challenge': prior.healthChallenge, 'X-Gutendocs-Proxy-Secret': prior.proxySecret } });
        const mixed1 = await fetch(s.playgroundOrigin + ${JSON.stringify(HEALTH_PROBE_PATH)}, { headers: { 'X-Gutendocs-Health-Challenge': prior.healthChallenge, 'X-Gutendocs-Proxy-Secret': s.proxySecret } });
        const mixed2 = await fetch(s.playgroundOrigin + ${JSON.stringify(HEALTH_PROBE_PATH)}, { headers: { 'X-Gutendocs-Health-Challenge': bCfg.healthChallenge, 'X-Gutendocs-Proxy-Secret': prior.proxySecret } });
        const front = await fetch(s.playgroundOrigin + '/', { redirect: 'manual' });
        const frontHtml = await front.text();
        const hdrText = JSON.stringify(Object.fromEntries(front.headers.entries()));

        out = {
          baselineMode: s.baselineMode,
          restoreStrategy: s.timings?.restoreStrategy ?? null,
          gwPort: gw.port,
          loadIno: statSync(path.join(s.sessionDir, 'wordpress', 'wp-load.php')).ino,
          dbIno: statSync(dbPath).ino,
          dbMode: statSync(dbPath).mode & 0o777,
          wpCfgMode: statSync(wpCfgPath).mode & 0o777,
          sessionMode: statSync(s.sessionDir).mode & 0o777,
          hasDbNameStock: /define\\(\\s*'DB_NAME'\\s*,\\s*'database_name_here'\\s*\\)/.test(wpCfg),
          webrootDbExists: existsSync(path.join(s.sessionDir, 'wordpress', 'wp-content', 'database')) || existsSync(path.join(s.sessionDir, 'wordpress', 'wp-content', 'db.php')),
          wpCfg,
          adminPass,
          home,
          siteurl,
          expectedOrigin: s.playgroundOrigin,
          themeOpt,
          pluginOpt,
          runAMarker,
          integrity,
          replayTokStatus: replayTok.status,
          replayCookieStatus: replayCookie.status,
          replayRestCookieStatus: replayRestCookie.status,
          replayLoginStatus: replayLogin.status,
          replayProbeStatus: replayProbe.status,
          mixed1Status: mixed1.status,
          mixed2Status: mixed2.status,
          frontHasB: frontHtml.includes('GD37_BETA_SENTINEL'),
          frontHasA: frontHtml.includes('GD37_ALPHA_SENTINEL') || frontHtml.includes('GD37_ALPHA_DRAFT'),
          frontHasInvalid: frontHtml.includes('baseline.invalid') || hdrText.includes('baseline.invalid'),
          frontHasSecrets: [bCfg.healthChallenge, s.proxySecret, s.loginSecret, s.sessionId].some((sec) => frontHtml.includes(sec) || hdrText.includes(sec)),
        };
      } finally {
        if (gw) await gw.stop();
        await s.stop();
      }
      console.log(JSON.stringify(out));
    `, iso.env);
    assert.equal(editBRes.code, 0, editBRes.stderr);
    const editB = JSON.parse(editBRes.stdout.trim().split('\n').pop());
    assert.equal(editB.baselineMode, 'warm');
    assertRestoreStrategy(editB.restoreStrategy, 'Scenario 2 warm edit B');
    assert.equal(editB.gwPort, editA.gwPort, 'Must verify exact same-port reuse without swallowing bind errors');
    assert.notEqual(editB.loadIno, cachedLoadIno);
    assert.notEqual(editB.dbIno, cachedDbIno);
    assert.equal(editB.dbMode, 0o600);
    assert.equal(editB.wpCfgMode, 0o600);
    assert.equal(editB.sessionMode, 0o700);
    assert.equal(editB.hasDbNameStock, true);
    assert.equal(editB.webrootDbExists, false);
    assert.equal(editB.integrity, 'ok');
    assert.equal(editB.themeOpt, 'GD37_BETA_SENTINEL');
    assert.equal(editB.pluginOpt, 'GD37_BETA_SENTINEL');
    assert.equal(editB.runAMarker, null);
    assert.equal(editB.home, editB.expectedOrigin);
    assert.equal(editB.siteurl, editB.expectedOrigin);
    assert.ok(editB.adminPass.startsWith('!disabled-session-'));
    assert.notEqual(editB.adminPass, editA.adminPass);
    const saltsB = parseWpConfigSalts(editB.wpCfg);
    assert.equal(new Set(Object.values(saltsB)).size, 8);
    for (const k of Object.keys(saltsA)) assert.notEqual(saltsA[k], saltsB[k]);
    assert.equal(editB.replayTokStatus, 401);
    assert.equal(editB.replayCookieStatus, 401);
    assert.equal(editB.replayRestCookieStatus, 401);
    assert.equal(editB.replayLoginStatus, 403);
    assert.equal(editB.replayProbeStatus, 403);
    assert.equal(editB.mixed1Status, 403);
    assert.equal(editB.mixed2Status, 403);
    assert.equal(editB.frontHasB, true);
    assert.equal(editB.frontHasA, false);
    assert.equal(editB.frontHasInvalid, false);
    assert.equal(editB.frontHasSecrets, false);
    assert.deepEqual(snapshotDigests(iso.baselineCacheDir), baselineDigests);
  });

  it('warm build A restores only project A content and routes on the same single baseline key', { timeout: 120_000 }, async () => {
    const state = await ensureEditARun();
    const { baselineKey, baselineDigests } = state;
    const buildARes = await runSubprocess(`
      import { existsSync, readFileSync } from 'node:fs';
      import path from 'node:path';
      import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
      import { runBuild } from ${JSON.stringify(BUILD_INDEX_URL)};
      const cfg = loadConfig(${JSON.stringify(projA)});
      await runBuild({ config: cfg, includeDrafts: false });
      const html = readFileSync(path.join(cfg.paths.output, 'index.html'), 'utf8');
      console.log(JSON.stringify({
        hasA: html.includes('GD37_ALPHA_SENTINEL'),
        hasB: html.includes('GD37_BETA_SENTINEL'),
        hasDraft: html.includes('GD37_ALPHA_DRAFT'),
        hasRouteA: existsSync(path.join(cfg.paths.output, 'old-route-a', 'index.html')),
        hasRouteB: existsSync(path.join(cfg.paths.output, 'old-route-b', 'index.html')),
      }));
    `, iso.env);
    assert.equal(buildARes.code, 0, buildARes.stderr);
    assert.deepEqual(JSON.parse(buildARes.stdout.trim().split('\n').pop()), {
      hasA: true,
      hasB: false,
      hasDraft: false,
      hasRouteA: true,
      hasRouteB: false,
    });
    assertNoForbiddenTextInTree(path.join(projA, 'dist'), [
      'baseline.invalid',
      'GD37_BETA_SENTINEL',
      'GD37_BETA_DRAFT',
      'GD37_ALPHA_DRAFT',
    ]);
    assert.deepEqual(snapshotDigests(iso.baselineCacheDir), baselineDigests);
    assert.deepEqual(publishedBaselineKeys(iso.baselineCacheDir), [baselineKey]);
  });
});

// =============================================================================
// Suite 3: Concurrent live workers (lightweight build/edit REST workers, no Chromium)
// =============================================================================
describe('GD-37 E2E 3: concurrent live workers and cache caps', { concurrency: false }, () => {
  let iso = null;
  let barrierDir = null;
  let projA = null;
  let projB = null;
  let workerEnv = null;

  before(() => {
    iso = createIsolatedEnv('s3');
    barrierDir = path.join(iso.rootDir, 'barrier');
    mkdirSync(barrierDir, { recursive: true });
    projA = createSiteFixture(path.join(iso.rootDir, 'w-proj-a'), {
      label: 'WA',
      sentinel: 'GD37_WA_MARKER',
      draftSentinel: 'GD37_WA_DRAFT',
    });
    projB = createSiteFixture(path.join(iso.rootDir, 'w-proj-b'), {
      label: 'WB',
      sentinel: 'GD37_WB_MARKER',
      draftSentinel: 'GD37_WB_DRAFT',
    });
    workerEnv = { ...iso.env, GUTENDOCS_TEST_CONCURRENCY: '2' };
  });

  after(() => {
    iso?.cleanup();
  });

  it('two competing first starts with empty baseline synchronize on one key with separate writable sessions and DB inodes', { timeout: 180_000 }, async () => {
    const makeColdWorker = (id, projectDir) => `
      import { existsSync, statSync, writeFileSync } from 'node:fs';
      import path from 'node:path';
      import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
      import { startPlaygroundSession } from ${JSON.stringify(PLAYGROUND_INDEX_URL)};
      writeFileSync(${JSON.stringify(path.join(barrierDir, `cold-ready-${id}`))}, '1');
      const dl = Date.now() + 30000;
      while (!existsSync(${JSON.stringify(path.join(barrierDir, 'cold-go'))})) {
        if (Date.now() > dl) throw new Error('barrier timeout');
        await new Promise((r) => setTimeout(r, 20));
      }
      const s = await startPlaygroundSession({ config: loadConfig(${JSON.stringify(projectDir)}), mode: 'build', cacheDir: ${JSON.stringify(iso.wpArchiveCacheDir)}, baselineCacheDir: ${JSON.stringify(iso.baselineCacheDir)} });
      let out;
      try {
        const res = await fetch(s.playgroundOrigin + '/');
        const body = await res.text();
        out = {
          id: ${id},
          baselineMode: s.baselineMode,
          sessionDir: s.sessionDir,
          ipcDir: s.ipcDir,
          dbIno: statSync(path.join(s.sessionDir, 'db', 'site.sqlite')).ino,
          hasOwn: body.includes(${JSON.stringify(id === 1 ? 'GD37_WA_MARKER' : 'GD37_WB_MARKER')}),
          hasOther: body.includes(${JSON.stringify(id === 1 ? 'GD37_WB_MARKER' : 'GD37_WA_MARKER')}),
        };
      } finally {
        await s.stop();
      }
      console.log(JSON.stringify(out));
    `;

    const c1 = runSubprocess(makeColdWorker(1, projA), workerEnv);
    const c2 = runSubprocess(makeColdWorker(2, projB), workerEnv);
    assert.equal(await waitForFilePoll(path.join(barrierDir, 'cold-ready-1')), true);
    assert.equal(await waitForFilePoll(path.join(barrierDir, 'cold-ready-2')), true);
    writeFileSync(path.join(barrierDir, 'cold-go'), '1');
    const [cr1, cr2] = await Promise.all([c1, c2]);
    assert.equal(cr1.code, 0, cr1.stderr);
    assert.equal(cr2.code, 0, cr2.stderr);

    const coldOut = [
      JSON.parse(cr1.stdout.trim().split('\n').pop()),
      JSON.parse(cr2.stdout.trim().split('\n').pop()),
    ];
    assert.deepEqual(coldOut.map((o) => o.baselineMode).sort(), ['cold-capture', 'warm']);
    assert.notEqual(coldOut[0].sessionDir, coldOut[1].sessionDir);
    assert.notEqual(coldOut[0].ipcDir, coldOut[1].ipcDir);
    assert.notEqual(coldOut[0].dbIno, coldOut[1].dbIno);
    for (const o of coldOut) {
      assert.equal(o.hasOwn, true);
      assert.equal(o.hasOther, false);
      assert.equal(existsSync(o.sessionDir), false);
    }
    iso.saveArchivesToSuite();

    const locksDir = path.join(iso.baselineCacheDir, '.locks');
    assert.deepEqual(existsSync(locksDir) ? readdirSync(locksDir) : [], []);
    const published = publishedBaselineKeys(iso.baselineCacheDir);
    assert.equal(published.length, 1, 'Competing first starts must publish one clean entry');
    assert.ok(published.length <= MAX_CACHED_BASELINES);
    assert.ok(measureDirBytes(iso.baselineCacheDir) <= MAX_CACHE_TOTAL_BYTES);
  });

  it('two simultaneous warm workers edit-save and build-render independently across peer stop', { timeout: 150_000 }, async () => {
    await seedWarmBaseline(iso, projA);
    const w1 = runSubprocess(`
      import { existsSync, readFileSync, writeFileSync } from 'node:fs';
      import path from 'node:path';
      import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
      import { startEditGateway, startPlaygroundSession } from ${JSON.stringify(PLAYGROUND_INDEX_URL)};
      writeFileSync(${JSON.stringify(path.join(barrierDir, 'warm-ready-1'))}, '1');
      while (!existsSync(${JSON.stringify(path.join(barrierDir, 'warm-go'))})) await new Promise((r) => setTimeout(r, 20));
      const s = await startPlaygroundSession({ config: loadConfig(${JSON.stringify(projA)}), mode: 'edit', cacheDir: ${JSON.stringify(iso.wpArchiveCacheDir)}, baselineCacheDir: ${JSON.stringify(iso.baselineCacheDir)} });
      let gw = null;
      let out;
      try {
        gw = await startEditGateway({ session: s, host: '127.0.0.1', port: 0 });
        const { token } = gw.issueLaunchUrl();
        const login = await fetch(gw.localOrigin + '/_gutendocs/session', { method: 'POST', headers: { Origin: gw.localOrigin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
        const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
        const homeId = s.keyToPostId['pages/index'];
        const edHtml = await (await fetch(gw.localOrigin + '/wp-admin/post.php?post=' + homeId + '&action=edit', { headers: { Cookie: cookie } })).text();
        const nonce = (edHtml.match(/wpApiSettings\\s*=\\s*\\{[^}]*"nonce"\\s*:\\s*"([a-f0-9]+)"/i) || edHtml.match(/createNonceMiddleware\\(\\s*"([a-f0-9]+)"\\s*\\)/i))[1];
        const st = await (await fetch(gw.localOrigin + '/wp-json/gutendocs/v1/status/' + homeId, { headers: { Cookie: cookie, 'X-WP-Nonce': nonce } })).json();
        const saveRes = await fetch(gw.localOrigin + '/wp-json/wp/v2/pages/' + homeId, {
          method: 'POST',
          headers: { Cookie: cookie, Origin: gw.localOrigin, 'Content-Type': 'application/json', 'X-WP-Nonce': nonce, 'X-Gutendocs-Key': 'pages/index', 'X-Gutendocs-Source-Generation': st.sourceGeneration, 'X-Gutendocs-Base-Hash': st.currentHash },
          body: JSON.stringify({ title: 'WA Saved Live' }),
        });
        out = {
          baselineMode: s.baselineMode,
          restoreStrategy: s.timings?.restoreStrategy ?? null,
          saveStatus: saveRes.status,
          sessionDir: s.sessionDir,
          diskHasSave: readFileSync(${JSON.stringify(path.join(projA, 'docs', 'pages', 'index.md'))}, 'utf8').includes('WA Saved Live'),
        };
      } finally {
        if (gw) await gw.stop();
        await s.stop();
        writeFileSync(${JSON.stringify(path.join(barrierDir, 'w1-stopped'))}, '1');
      }
      console.log(JSON.stringify(out));
    `, workerEnv);

    const w2 = runSubprocess(`
      import { existsSync, writeFileSync } from 'node:fs';
      import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
      import { startPlaygroundSession } from ${JSON.stringify(PLAYGROUND_INDEX_URL)};
      writeFileSync(${JSON.stringify(path.join(barrierDir, 'warm-ready-2'))}, '1');
      while (!existsSync(${JSON.stringify(path.join(barrierDir, 'warm-go'))})) await new Promise((r) => setTimeout(r, 20));
      const s = await startPlaygroundSession({ config: loadConfig(${JSON.stringify(projB)}), mode: 'build', cacheDir: ${JSON.stringify(iso.wpArchiveCacheDir)}, baselineCacheDir: ${JSON.stringify(iso.baselineCacheDir)} });
      let out;
      try {
        const dl = Date.now() + 90000;
        while (!existsSync(${JSON.stringify(path.join(barrierDir, 'w1-stopped'))}) && Date.now() < dl) await new Promise((r) => setTimeout(r, 30));
        const after = await fetch(s.playgroundOrigin + '/');
        const body = await after.text();
        out = {
          baselineMode: s.baselineMode,
          restoreStrategy: s.timings?.restoreStrategy ?? null,
          peerStatus: after.status,
          hasOwn: body.includes('GD37_WB_MARKER'),
          hasOther: body.includes('GD37_WA_MARKER') || body.includes('WA Saved Live'),
          sessionDir: s.sessionDir,
        };
      } finally {
        await s.stop();
      }
      console.log(JSON.stringify(out));
    `, workerEnv);

    assert.equal(await waitForFilePoll(path.join(barrierDir, 'warm-ready-1')), true);
    assert.equal(await waitForFilePoll(path.join(barrierDir, 'warm-ready-2')), true);
    writeFileSync(path.join(barrierDir, 'warm-go'), '1');
    const [wr1, wr2] = await Promise.all([w1, w2]);
    assert.equal(wr1.code, 0, wr1.stderr);
    assert.equal(wr2.code, 0, wr2.stderr);

    const o1 = JSON.parse(wr1.stdout.trim().split('\n').pop());
    const o2 = JSON.parse(wr2.stdout.trim().split('\n').pop());
    assert.equal(o1.baselineMode, 'warm');
    assertRestoreStrategy(o1.restoreStrategy, 'Scenario 3 warm worker 1');
    assert.equal(o1.saveStatus, 200);
    assert.equal(o1.diskHasSave, true);
    assert.equal(existsSync(o1.sessionDir), false);
    assert.equal(o2.baselineMode, 'warm');
    assertRestoreStrategy(o2.restoreStrategy, 'Scenario 3 warm worker 2');
    assert.equal(o2.peerStatus, 200);
    assert.equal(o2.hasOwn, true);
    assert.equal(o2.hasOther, false);
    assert.equal(existsSync(o2.sessionDir), false);

    const locksDir = path.join(iso.baselineCacheDir, '.locks');
    assert.deepEqual(existsSync(locksDir) ? readdirSync(locksDir) : [], []);
    const published = publishedBaselineKeys(iso.baselineCacheDir);
    assert.equal(published.length, 1);
    assert.ok(published.length <= MAX_CACHED_BASELINES);
    assert.ok(measureDirBytes(iso.baselineCacheDir) <= MAX_CACHE_TOTAL_BYTES);
  });
});

// =============================================================================
// Suite 4: Bootstrap paths, gateway static offload, health probe security, invalid cache fail-closed
// =============================================================================
describe('GD-37 E2E 4: bootstrap paths, gateway static offload, health probe security, and invalid cache fail-closed', { concurrency: false }, () => {
  let iso = null;

  before(() => {
    iso = createIsolatedEnv('s4', { useSharedWarmCache: true });
  });

  after(() => {
    iso?.cleanup();
  });

  it('rejects unsafe projectRoot baselineCacheDir fail-closed with ERR_INVALID_CACHE_DIR without spawning Playground', { timeout: 30_000 }, async () => {
    const unsafeProj = createSiteFixture(path.join(iso.rootDir, 's4-unsafe-cache'), {
      label: 'Unsafe',
      sentinel: 'GD37_S4_UNSAFE',
      draftSentinel: 'GD37_S4_UNSAFE_DRAFT',
    });
    let leakedSession = null;
    try {
      await withProcessEnv(iso.env, async () => {
        await assert.rejects(
          async () => {
            leakedSession = await startPlaygroundSession({
              config: loadConfig(unsafeProj),
              mode: 'build',
              startupTimeoutMs: 5_000,
              cacheDir: iso.wpArchiveCacheDir,
              baselineCacheDir: unsafeProj,
            });
            return leakedSession;
          },
          (err) => err?.code === 'ERR_INVALID_CACHE_DIR' && err?.stage === 'cache',
        );
      });
    } finally {
      if (leakedSession) await leakedSession.stop().catch(() => {});
    }
    assert.equal(existsSync(path.join(unsafeProj, '.locks')), false);
    assert.equal(existsSync(path.join(unsafeProj, 'wp-baselines')), false);
  });

  it('bundled PHP-free theme uses single-request bootstrap, serves authenticated static assets directly, and blocks external/tampered health probes', { timeout: 150_000 }, async () => {
    const bundledLog = path.join(iso.rootDir, 'spawns-bundled.jsonl');
    const bundledProj = createSiteFixture(path.join(iso.rootDir, 's4-bundled'), {
      label: 'Bundled',
      sentinel: 'GD37_S4_BUNDLED',
      draftSentinel: 'GD37_S4_DRAFT',
      withImage: { name: 'feat.png', bytes: TINY_PNG_A },
      extraPage: true,
    });
    const bundledRes = await runSubprocess(`
      import { readFileSync } from 'node:fs';
      import http from 'node:http';
      import path from 'node:path';
      import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
      import { startEditGateway, startPlaygroundSession } from ${JSON.stringify(PLAYGROUND_INDEX_URL)};
      function rawGet(port, rawPath, headers = {}) {
        return new Promise((resolve, reject) => {
          const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: rawPath, headers: { Host: '127.0.0.1:' + port, ...headers } }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          });
          req.on('error', reject);
          req.end();
        });
      }
      const s = await startPlaygroundSession({ config: loadConfig(${JSON.stringify(bundledProj)}), mode: 'edit', includeDrafts: true, cacheDir: ${JSON.stringify(iso.wpArchiveCacheDir)}, baselineCacheDir: ${JSON.stringify(iso.baselineCacheDir)} });
      let gw = null;
      let out;
      try {
        const bCfg = JSON.parse(readFileSync(path.join(s.ipcDir, 'bridge-config.json'), 'utf8'));
        const okProbe = await fetch(s.playgroundOrigin + ${JSON.stringify(HEALTH_PROBE_PATH)}, { redirect: 'manual', headers: { 'X-Gutendocs-Health-Challenge': bCfg.healthChallenge, 'X-Gutendocs-Proxy-Secret': s.proxySecret } });
        const okJson = await okProbe.json();
        const badStatuses = [];
        for (const headers of [
          { 'X-Gutendocs-Health-Challenge': 'wrong', 'X-Gutendocs-Proxy-Secret': s.proxySecret },
          { 'X-Gutendocs-Proxy-Secret': s.proxySecret },
          { 'X-Gutendocs-Health-Challenge': bCfg.healthChallenge },
          { 'X-Gutendocs-Health-Challenge': bCfg.healthChallenge, 'X-Gutendocs-Proxy-Secret': 'wrong-proxy' },
        ]) {
          const r = await fetch(s.playgroundOrigin + ${JSON.stringify(HEALTH_PROBE_PATH)}, { redirect: 'manual', headers });
          badStatuses.push(r.status);
        }

        gw = await startEditGateway({ session: s, host: '127.0.0.1', port: 0 });
        const staticAssetPath = '/wp-content/mu-plugins/gutendocs-bridge/assets/editor-sync.js';
        const unauthStaticStatus = (await fetch(gw.localOrigin + staticAssetPath)).status;

        const { token } = gw.issueLaunchUrl();
        const sessRes = await fetch(gw.localOrigin + '/_gutendocs/session', { method: 'POST', headers: { Origin: gw.localOrigin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
        const cookie = (sessRes.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');

        const authStaticRes = await fetch(gw.localOrigin + staticAssetPath, { headers: { Cookie: cookie } });
        const authStaticBody = await authStaticRes.text();
        const mediaRes = await fetch(gw.localOrigin + '/wp-content/gutendocs-media/pages/assets/feat.png', { headers: { Cookie: cookie } });
        await mediaRes.arrayBuffer();

        const gwStatuses = [];
        for (const p of [
          ${JSON.stringify(HEALTH_PROBE_PATH)},
          '/wp-content/mu-plugins/gutendocs-bridge/HEALTH-PROBE.PHP',
          '/wp-content/mu-plugins/gutendocs-bridge/%68ealth-probe.php',
          '/wp-content/mu-plugins/gutendocs-bridge/health-probe.php/foo',
          '/wp-content/mu-plugins/gutendocs-bridge/assets/%2e%2e/health-probe.php/x',
          '/wp-content/mu-plugins/gutendocs-bridge/%ZZhealth-probe.php',
        ]) {
          gwStatuses.push(await rawGet(gw.port, p, { Cookie: cookie }));
        }

        const captureInWebrootStatus = (await fetch(s.playgroundOrigin + '/wp-content/mu-plugins/gutendocs-bridge/baseline-capture.php', { redirect: 'manual' })).status;
        const extraPageRes = await fetch(gw.localOrigin + '/index/extra/', { headers: { Cookie: cookie } });
        const unnestedExtraRes = await fetch(gw.localOrigin + '/extra/', { headers: { Cookie: cookie } });
        const homeHtml = await (await fetch(gw.localOrigin + '/', { headers: { Cookie: cookie } })).text();
        const editorHtml = await (await fetch(gw.localOrigin + '/wp-admin/post.php?post=' + s.homePostId + '&action=edit', { headers: { Cookie: cookie } })).text();
        const gwStats = gw.getStats();

        out = {
          singleRequestBootstrap: s.timings?.singleRequestBootstrap === true,
          hasCoreAssetRoot: Boolean(s.assetRoots?.coreWpRoot),
          okStatus: okProbe.status,
          noStore: (okProbe.headers.get('cache-control') || '').includes('no-store'),
          probeMatches: okJson.sessionId === s.sessionId && okJson.challenge === bCfg.healthChallenge && okJson.mode === 'edit' && okJson.wordpressVersion === s.wordpressVersion && okJson.theme === 'gutendocs' && okJson.importedCount === s.importedCount,
          badStatuses,
          unauthStaticStatus,
          authStaticStatus: authStaticRes.status,
          authStaticCacheControl: authStaticRes.headers.get('cache-control'),
          authStaticVary: authStaticRes.headers.get('vary'),
          authStaticHasEtag: Boolean(authStaticRes.headers.get('etag')),
          authStaticNonEmpty: authStaticBody.length > 0,
          mediaStatus: mediaRes.status,
          mediaCacheControl: mediaRes.headers.get('cache-control'),
          directStaticHits: gwStats.directStaticHits,
          gwStatuses,
          captureInWebrootStatus,
          extraPageStatus: extraPageRes.status,
          unnestedExtraStatus: unnestedExtraRes.status,
          hasFeaturedImg: homeHtml.includes('feat.png'),
          hasBlockScript: editorHtml.includes('gutendocs-blocks') || editorHtml.includes('gutendocs-editor-sync'),
        };
      } finally {
        if (gw) await gw.stop();
        await s.stop();
      }
      console.log(JSON.stringify(out));
    `, iso.env, { observeSpawnsLog: bundledLog });

    assert.equal(bundledRes.code, 0, bundledRes.stderr);
    const bOut = JSON.parse(bundledRes.stdout.trim().split('\n').pop());
    assert.equal(bOut.singleRequestBootstrap, true);
    assert.equal(bOut.hasCoreAssetRoot, true);
    assert.equal(bOut.okStatus, 200);
    assert.equal(bOut.noStore, true);
    assert.equal(bOut.probeMatches, true);
    assert.deepEqual(bOut.badStatuses, [403, 403, 403, 403]);
    assert.equal(bOut.unauthStaticStatus, 401);
    assert.equal(bOut.authStaticStatus, 200);
    assert.equal(bOut.authStaticCacheControl, 'private, no-cache');
    assert.equal(bOut.authStaticVary, 'Cookie');
    assert.equal(bOut.authStaticHasEtag, true);
    assert.equal(bOut.authStaticNonEmpty, true);
    assert.equal(bOut.mediaStatus, 200);
    assert.equal(bOut.mediaCacheControl, 'no-store');
    assert.ok(bOut.directStaticHits >= 1, `Expected directStaticHits >= 1, got ${bOut.directStaticHits}`);
    assert.deepEqual(bOut.gwStatuses, [403, 403, 403, 403, 403, 403]);
    assert.equal(bOut.captureInWebrootStatus, 404, 'baseline-capture.php must not be staged in webroot bridge');
    assert.equal(bOut.extraPageStatus, 200, 'Hierarchical child page under pages/index must resolve at /index/extra/ in edit mode');
    assert.equal(bOut.unnestedExtraStatus, 404, 'Unnested /extra/ must return 404 in edit mode with fuzzy redirect guessing disabled');
    assert.equal(bOut.hasFeaturedImg, true);
    assert.equal(bOut.hasBlockScript, true);
    const bundledRunPhp = readSpawnLog(bundledLog)[0].blueprintSteps.filter((s) => s.step === 'runPHP' && !s.hasCapture);
    assert.equal(bundledRunPhp.length, 1, 'Bundled PHP-free theme + 0 plugins must use single runPHP fast path');
    iso.saveArchivesToSuite();
  });

  it('same-slug theme override and plugin force 2-request bootstrap and detect late CPT conflicts cleanly', { timeout: 150_000 }, async () => {
    const clashLog = path.join(iso.rootDir, 'spawns-clash.jsonl');
    const clashProj = createSiteFixture(path.join(iso.rootDir, 's4-clash'), {
      label: 'Clash',
      sentinel: 'GD37_S4_CLASH',
      draftSentinel: 'GD37_S4_CLASH_DRAFT',
      themeSlug: 'gutendocs',
      themePhp: false,
    });
    const rawCfg = JSON.parse(readFileSync(path.join(clashProj, 'gutendocs.json'), 'utf8'));
    rawCfg.postTypes = { guides: { type: 'guide', label: 'Guides', hierarchical: false } };
    writeFileSync(path.join(clashProj, 'gutendocs.json'), JSON.stringify(rawCfg, null, 2));
    mkdirSync(path.join(clashProj, 'plugins', 'clash-cpt'), { recursive: true });
    writeFileSync(
      path.join(clashProj, 'plugins', 'clash-cpt', 'clash-cpt.php'),
      `<?php\n/*\n * Plugin Name: Clash CPT\n */\ndefined('ABSPATH') || exit;\nadd_action('init', function () { register_post_type('guide', array('label' => 'Other', 'public' => true)); });\n`,
    );

    const clashRes = await runSubprocess(`
      import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
      import { startPlaygroundSession } from ${JSON.stringify(PLAYGROUND_INDEX_URL)};
      let leaked = null;
      try {
        leaked = await startPlaygroundSession({ config: loadConfig(${JSON.stringify(clashProj)}), mode: 'build', cacheDir: ${JSON.stringify(iso.wpArchiveCacheDir)}, baselineCacheDir: ${JSON.stringify(iso.baselineCacheDir)} });
        console.log(JSON.stringify({ threw: false }));
      } catch (err) {
        console.log(JSON.stringify({ threw: true, stage: err.stage, message: err.message }));
      } finally {
        if (leaked) await leaked.stop().catch(() => {});
      }
    `, iso.env, { observeSpawnsLog: clashLog });

    assert.equal(clashRes.code, 0, clashRes.stderr);
    const clashOut = JSON.parse(clashRes.stdout.trim().split('\n').pop());
    assert.equal(clashOut.threw, true);
    assert.equal(clashOut.stage, 'postTypes');
    assert.match(clashOut.message, /guide/);
    const clashRunPhp = readSpawnLog(clashLog)[0].blueprintSteps.filter((s) => s.step === 'runPHP' && !s.hasCapture);
    assert.equal(clashRunPhp.length, 2, 'Same-slug override + plugin must force 2 runPHP requests');
    iso.saveArchivesToSuite();

    const entryName = publishedBaselineKeys(iso.baselineCacheDir)[0];
    if (entryName) {
      verifyPublishedBaselineOffline(
        path.join(iso.baselineCacheDir, entryName),
        entryName,
        JSON.parse(readFileSync(path.join(iso.baselineCacheDir, entryName, 'manifest.json'), 'utf8')).wpVersion,
        iso.wpArchiveCacheDir,
      );
    }
  });

  it('plugin activation failure fails cleanly at plugins stage without corrupting published baseline', { timeout: 150_000 }, async () => {
    const failPlugProj = createSiteFixture(path.join(iso.rootDir, 's4-act-fail'), {
      label: 'ActFail',
      sentinel: 'GD37_S4_ACTFAIL',
      draftSentinel: 'GD37_S4_ACTFAIL_DRAFT',
    });
    // Use an unsatisfiable Requires PHP header so activate_plugin() returns a clean WP_Error
    // instead of crashing the PHP worker via wp_die().
    mkdirSync(path.join(failPlugProj, 'plugins', 'boom-activate'), { recursive: true });
    writeFileSync(
      path.join(failPlugProj, 'plugins', 'boom-activate', 'boom-activate.php'),
      `<?php\n/*\n * Plugin Name: Boom Activate\n * Requires PHP: 99.0\n */\ndefined('ABSPATH') || exit;\n`,
    );

    let leakedSession = null;
    try {
      await withProcessEnv(iso.env, async () => {
        await assert.rejects(
          async () => {
            leakedSession = await startPlaygroundSession({
              config: loadConfig(failPlugProj),
              mode: 'build',
              cacheDir: iso.wpArchiveCacheDir,
              baselineCacheDir: iso.baselineCacheDir,
            });
            return leakedSession;
          },
          (err) => err?.stage === 'plugins' && /Failed to activate plugin "boom-activate"/i.test(String(err?.message || '')),
        );
      });
    } finally {
      if (leakedSession) await leakedSession.stop().catch(() => {});
    }
    iso.saveArchivesToSuite();

    const entryName = publishedBaselineKeys(iso.baselineCacheDir)[0];
    assert.ok(entryName);
    verifyPublishedBaselineOffline(
      path.join(iso.baselineCacheDir, entryName),
      entryName,
      JSON.parse(readFileSync(path.join(iso.baselineCacheDir, entryName, 'manifest.json'), 'utf8')).wpVersion,
      iso.wpArchiveCacheDir,
    );
  });
});

// =============================================================================
// Suite 6: Output parity (bypass vs warm), drafts, mutations, rollback, leak checks
// (Browser warm editor round-trip is verified inside tests/playground/gd29-refresh-browser.test.js)
// =============================================================================
describe('GD-37 E2E 6: warm-vs-bypass-vs-first-use build output parity, mutations, rollback, and leak checks', { concurrency: false }, () => {
  let iso = null;
  let projTemplate = null;
  let projBypass = null;
  let projWarm = null;

  before(() => {
    iso = createIsolatedEnv('s6', { useSharedWarmCache: true });
    projTemplate = createSiteFixture(path.join(iso.rootDir, 'p-template'), {
      label: 'Parity',
      sentinel: 'qxmvzkrbtplw',
      draftSentinel: 'zplqnrwmkbvx',
      themeSlug: 'parity-theme',
      themePhp: false,
      pluginSlug: 'parity-plugin',
      withImage: { name: 'pic.png', bytes: TINY_PNG_A },
      aliases: ['/old-home/'],
      extraPage: true,
      extraOrder: 2,
    });
    const cfg = JSON.parse(readFileSync(path.join(projTemplate, 'gutendocs.json'), 'utf8'));
    cfg.siteUrl = 'https://docs.example.com/';
    writeFileSync(path.join(projTemplate, 'gutendocs.json'), JSON.stringify(cfg, null, 2));
    writeFileSync(path.join(projTemplate, 'docs', 'pages', 'assets', 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"></svg>');
    mkdirSync(path.join(projTemplate, 'blocks', 'gd37-badge'), { recursive: true });
    writeFileSync(path.join(projTemplate, 'blocks', 'gd37-badge', 'block.json'), JSON.stringify({ apiVersion: 3, name: 'docs/gd37-badge', title: 'Badge', category: 'text', attributes: {}, editorScript: 'file:./editor.js' }));
    writeFileSync(path.join(projTemplate, 'blocks', 'gd37-badge', 'editor.js'), '/* gd37 badge v1 */\n');

    projBypass = path.join(iso.rootDir, 'p-bypass');
    projWarm = path.join(iso.rootDir, 'p-warm');
    for (const dest of [projBypass, projWarm]) {
      cpSync(projTemplate, dest, { recursive: true, preserveTimestamps: true });
    }
  });

  after(() => {
    iso?.cleanup();
  });

  it('bypass and warm builds produce identical multi-page dist output and manifests with zero cache or draft leaks', { timeout: 180_000 }, async () => {
    const bypassIso = createIsolatedEnv('s6-bypass', { useSharedWarmCache: false });
    try {
      const bypassLog = path.join(bypassIso.rootDir, 's6-bypass.jsonl');
      const warmLog = path.join(iso.rootDir, 's6-warm.jsonl');

      const bRes = await runSubprocess(`
        import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
        import { runBuild } from ${JSON.stringify(BUILD_INDEX_URL)};
        await runBuild({ config: loadConfig(${JSON.stringify(projBypass)}), includeDrafts: false });
      `, { ...bypassIso.env, GUTENDOCS_DISABLE_WP_BASELINE: '1' }, { observeSpawnsLog: bypassLog });
      assert.equal(bRes.code, 0, bRes.stderr);
      assert.deepEqual(publishedBaselineKeys(bypassIso.baselineCacheDir), []);
      bypassIso.saveArchivesToSuite();
      const bypass = normalizeDist(projBypass);

      await seedWarmBaseline(iso, projWarm);
      const wRes = await runSubprocess(`
        import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
        import { runBuild } from ${JSON.stringify(BUILD_INDEX_URL)};
        await runBuild({ config: loadConfig(${JSON.stringify(projWarm)}), includeDrafts: false });
      `, iso.env, { observeSpawnsLog: warmLog });
      assert.equal(wRes.code, 0, wRes.stderr);
      assert.equal(readSpawnLog(warmLog)[0].installMode, 'do-not-attempt-installing', 'Warm build must skip installer');
      const warm = normalizeDist(projWarm);

      assert.deepEqual(warm.files, bypass.files);
      assert.deepEqual(warm.digests, bypass.digests);
      assert.deepEqual(warm.manifest, bypass.manifest);
      assertNoForbiddenTextInTree(path.join(projWarm, 'dist'), ['baseline.invalid', '.sqlite', 'wp-baselines', 'zplqnrwmkbvx']);
    } finally {
      bypassIso.cleanup();
    }
  });

  it('draft-preview warm build matches bypass output byte-for-byte', { timeout: 180_000 }, async () => {
    const bypassDraftIso = createIsolatedEnv('s6-draft-bypass', { useSharedWarmCache: false });
    const draftBypassProj = path.join(iso.rootDir, 'p-draft-bypass');
    const draftWarmProj = path.join(iso.rootDir, 'p-draft-warm');
    cpSync(projTemplate, draftBypassProj, { recursive: true, preserveTimestamps: true });
    cpSync(projTemplate, draftWarmProj, { recursive: true, preserveTimestamps: true });
    try {
      await withProcessEnv({ ...bypassDraftIso.env, GUTENDOCS_DISABLE_WP_BASELINE: '1' }, async () => {
        await runBuild({ config: loadConfig(draftBypassProj), includeDrafts: true });
      });
      assert.deepEqual(publishedBaselineKeys(bypassDraftIso.baselineCacheDir), []);
      bypassDraftIso.saveArchivesToSuite();

      await seedWarmBaseline(iso, draftWarmProj);
      await withProcessEnv(iso.env, async () => {
        await runBuild({ config: loadConfig(draftWarmProj), includeDrafts: true });
      });

      const bypassDraft = normalizeDist(draftBypassProj);
      const warmDraft = normalizeDist(draftWarmProj);
      assert.deepEqual(warmDraft.digests, bypassDraft.digests);
      assert.equal(readFileSync(path.join(draftWarmProj, 'dist', 'secret-draft', 'index.html'), 'utf8').includes('zplqnrwmkbvx'), true);
    } finally {
      bypassDraftIso.cleanup();
    }
  });

  it('warm rebuild reflects 1-line edit, page deletion, config/theme/plugin/block/image/redirect mutations and updates Pagefind tokens', { timeout: 120_000 }, async () => {
    const mutatedProj = path.join(iso.rootDir, 'p-mutated');
    cpSync(projTemplate, mutatedProj, { recursive: true, preserveTimestamps: true });
    await seedWarmBaseline(iso, mutatedProj);

    writeFileSync(
      path.join(mutatedProj, 'docs', 'pages', 'index.md'),
      readFileSync(path.join(mutatedProj, 'docs', 'pages', 'index.md'), 'utf8')
        .replace('qxmvzkrbtplw', 'wjfnchdygspq')
        .replace('/old-home/', '/renamed-home/'),
    );
    rmSync(path.join(mutatedProj, 'docs', 'pages', 'extra.md'));
    const warmCfg = JSON.parse(readFileSync(path.join(mutatedProj, 'gutendocs.json'), 'utf8'));
    warmCfg.title = 'GD-37 Mutated Title';
    writeFileSync(path.join(mutatedProj, 'gutendocs.json'), JSON.stringify(warmCfg, null, 2));
    writeFileSync(path.join(mutatedProj, 'docs', 'pages', 'assets', 'pic.png'), TINY_PNG_B);
    writeFileSync(path.join(mutatedProj, 'themes', 'parity-theme', 'templates', 'index.html'), '<!-- wp:group {"tagName":"main"} --><main class="wp-block-group" data-theme-v2="yes"><!-- wp:site-title /--><!-- wp:post-title {"level":1} /--><!-- wp:post-content /--></main><!-- /wp:group -->\n');
    writeFileSync(path.join(mutatedProj, 'plugins', 'parity-plugin', 'parity-plugin.php'), `<?php\n/*\n * Plugin Name: parity-plugin\n */\ndefined('ABSPATH') || exit;\nadd_action('init', function () { update_option('gd37_plugin_opt', 'v2'); });\n`);
    writeFileSync(path.join(mutatedProj, 'blocks', 'gd37-badge', 'editor.js'), '/* gd37 badge v2 */\n');

    await withProcessEnv(iso.env, async () => {
      await runBuild({ config: loadConfig(mutatedProj), includeDrafts: false });
    });

    assert.equal(existsSync(path.join(mutatedProj, 'dist', 'extra', 'index.html')), false);
    assert.equal(existsSync(path.join(mutatedProj, 'dist', 'old-home', 'index.html')), false);
    assert.equal(existsSync(path.join(mutatedProj, 'dist', 'renamed-home', 'index.html')), true);
    const mutatedHome = readFileSync(path.join(mutatedProj, 'dist', 'index.html'), 'utf8');
    assert.match(mutatedHome, /GD-37 Mutated Title/);
    assert.match(mutatedHome, /data-theme-v2="yes"/);
    assert.equal(mutatedHome.includes('wjfnchdygspq'), true);
    assert.equal(mutatedHome.includes('qxmvzkrbtplw'), false);
    const assetFiles = listFilesRecursive(path.join(mutatedProj, 'dist', 'assets'));
    const pngMatch = assetFiles.find((f) => f.startsWith('pic-') && f.endsWith('.png'));
    assert.ok(pngMatch && readFileSync(path.join(mutatedProj, 'dist', 'assets', pngMatch)).equals(TINY_PNG_B));
    assert.ok((await queryBuiltPagefind(path.join(mutatedProj, 'dist'), 'wjfnchdygspq')).length >= 1);
    assert.equal((await queryBuiltPagefind(path.join(mutatedProj, 'dist'), 'qxmvzkrbtplw')).length, 0);
    assert.equal((await queryBuiltPagefind(path.join(mutatedProj, 'dist'), 'zplqnrwmkbvx')).length, 0);
  });

  it('failed build preserves prior dist output byte-for-byte and repository tracks zero caches, SQLite files, or secrets', { timeout: 90_000 }, async () => {
    const rollbackProj = path.join(iso.rootDir, 'p-rollback');
    cpSync(projTemplate, rollbackProj, { recursive: true, preserveTimestamps: true });
    await seedWarmBaseline(iso, rollbackProj);

    await withProcessEnv(iso.env, async () => {
      await runBuild({ config: loadConfig(rollbackProj), includeDrafts: false });
      const goodDistDigests = snapshotDigests(path.join(rollbackProj, 'dist'));
      writeFileSync(path.join(rollbackProj, 'docs', 'pages', 'broken.md'), '---\ntitle: Broken\nparent: does-not-exist\n---\n\nFail.\n');
      await assert.rejects(() => runBuild({ config: loadConfig(rollbackProj), includeDrafts: false }));
      assert.deepEqual(snapshotDigests(path.join(rollbackProj, 'dist')), goodDistDigests);
    });

    const tracked = execFileSync('git', ['ls-files'], { cwd: REPO_ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);
    assert.deepEqual(
      tracked.filter((f) => /wp-baselines|\.sqlite3?(?:-wal|-shm|-journal)?$|\.locks\/|\.staging-|\.quarantine-|(?:^|\/)\.env(?:\.|$)/i.test(f)),
      [],
      'Git must never track baseline caches, SQLite DBs, locks, or secrets',
    );
  });
});
