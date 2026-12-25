import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  constants as fsConstants,
  existsSync,
  linkSync,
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
import { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConfig } from '../../src/config/index.js';
import { BUILD_MANIFEST_RELATIVE_PATH } from '../../src/deploy/index.js';
import {
  computeBaselineKey,
  readStockManifestFromZip,
  resolveBaselineCacheDir,
  resolvePlaygroundCliPath,
  resolvePlaygroundRuntimeIdentity,
  resolveWordPressVersion,
  startPlaygroundSession,
  verifyBaselineEntry,
} from '../../src/playground/index.js';

const HOST_ENV = { ...process.env };
const REAL_HOME = HOST_ENV.HOME || os.homedir();
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const PLAYGROUND_INDEX_URL = pathToFileURL(path.join(REPO_ROOT, 'src', 'playground', 'index.js')).href;
export const CONFIG_INDEX_URL = pathToFileURL(path.join(REPO_ROOT, 'src', 'config', 'index.js')).href;
export const BUILD_INDEX_URL = pathToFileURL(path.join(REPO_ROOT, 'src', 'build', 'index.js')).href;
export const HEALTH_PROBE_PATH = '/wp-content/mu-plugins/gutendocs-bridge/health-probe.php';

export const SUITE_ROOT = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd37-e2e-suite-'));
export const SUITE_ARCHIVE_MIRROR = path.join(SUITE_ROOT, 'suite-archives');
export const FILE_WARM_CACHE_ROOT = path.join(SUITE_ROOT, 'shared-warm-cache');
export const FILE_WARM_BASELINE_DIR = path.join(FILE_WARM_CACHE_ROOT, 'wp-baselines');
export const SPAWN_OBSERVER_PATH = path.join(SUITE_ROOT, 'spawn-observer.mjs');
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
      let blueprintPath = null;
      let blueprintParseError = null;
      const bpIdx = args.indexOf('--blueprint');
      if (bpIdx !== -1 && args[bpIdx + 1]) {
        blueprintPath = args[bpIdx + 1];
      } else {
        const bpEq = args.find((a) => typeof a === 'string' && a.startsWith('--blueprint='));
        if (bpEq) blueprintPath = bpEq.slice('--blueprint='.length);
      }
      if (blueprintPath) {
        try {
          const bp = JSON.parse(readFileSync(blueprintPath, 'utf8'));
          blueprintSteps = (bp.steps || []).map((s) => ({
            step: s.step,
            path: s.path || null,
            hasCapture: typeof s.code === 'string' && s.code.includes('baseline-capture.php'),
          }));
        } catch (err) {
          blueprintParseError = String(err?.message || err);
          process.stderr.write(\`[spawn-observer] Failed to parse blueprint \${blueprintPath}: \${blueprintParseError}\\n\`);
        }
      }
      const modeIdx = args.indexOf('--wordpress-install-mode');
      const siteIdx = args.indexOf('--site-url');
      appendFileSync(logPath, JSON.stringify({
        installMode: modeIdx !== -1 ? args[modeIdx + 1] : null,
        siteUrl: siteIdx !== -1 ? args[siteIdx + 1] : null,
        blueprintSteps,
        ...(blueprintParseError ? { blueprintParseError } : {}),
      }) + '\\n');
    }
    return origSpawn.call(this, cmd, args, opts);
  };
  syncBuiltinESMExports();
}
`,
  'utf8',
);

function cleanupSuiteRoot() {
  try {
    rmSync(SUITE_ROOT, { recursive: true, force: true });
  } catch {
    // Ignore teardown races on exit.
  }
}

after(cleanupSuiteRoot);
process.once('exit', cleanupSuiteRoot);

export const TINY_PNG_A = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
export const TINY_PNG_B = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

export function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function readSpawnLog(logPath) {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function linkOrCopyFileSync(src, dest) {
  try {
    linkSync(src, dest);
  } catch (err) {
    if (err?.code === 'EEXIST') throw err;
    copyFileSync(src, dest, fsConstants.COPYFILE_EXCL);
  }
}

export function createIsolatedEnv(label, { copySuiteArchive = true, useSharedWarmCache = false } = {}) {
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
          linkOrCopyFileSync(
            path.join(SUITE_ARCHIVE_MIRROR, name),
            path.join(wpArchiveCacheDir, name),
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
            const tmpDest = `${dest}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
            try {
              copyFileSync(path.join(wpArchiveCacheDir, name), tmpDest);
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

export async function withProcessEnv(overrides, fn) {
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

export function runSubprocess(script, env, { timeoutMs = 150_000, observeSpawnsLog = null } = {}) {
  const extraEnv = observeSpawnsLog
    ? {
        GD37_SPAWN_LOG: observeSpawnsLog,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : ''}--import=${pathToFileURL(SPAWN_OBSERVER_PATH).href}`,
      }
    : {};
  return new Promise((resolve, reject) => {
    const useGroup = process.platform !== 'win32';
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env, ...extraEnv },
      detached: useGroup,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      if (useGroup && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {}
        }
      } else {
        try {
          child.kill('SIGKILL');
        } catch {}
      }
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

export function snapshotDigests(rootDir) {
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

export function listFilesRecursive(dir, prefix = '', acc = []) {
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

export function normalizeDist(projDir) {
  const dist = path.join(projDir, 'dist');
  const files = listFilesRecursive(dist);
  const digests = {};
  for (const rel of files) digests[rel] = sha256File(path.join(dist, rel));
  const manifest = JSON.parse(readFileSync(path.join(projDir, BUILD_MANIFEST_RELATIVE_PATH), 'utf8'));
  delete manifest.builtAt;
  return { files, digests, manifest };
}

export function verifyPublishedBaselineOffline(entryDir, expectedKey, expectedWpVersion, wpArchiveCacheDir = null) {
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

export function parseWpConfigSalts(wpConfigText) {
  const names = ['AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY', 'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT'];
  const values = {};
  for (const name of names) {
    const m = new RegExp(`define\\(\\s*'${name}'\\s*,\\s*'([^']*)'\\s*\\);`).exec(wpConfigText);
    assert.ok(m, `Missing ${name} in wp-config.php`);
    values[name] = m[1];
  }
  return values;
}

export function assertNoForbiddenTextInTree(rootDir, forbiddenStrings) {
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

export function assertRestoreStrategy(strategy, label = 'warm restore') {
  assert.ok(
    strategy === 'fused' || strategy === 'cow',
    `Expected ${label} restoreStrategy to be "fused" or "cow", got ${JSON.stringify(strategy)}`,
  );
}

export function createSiteFixture(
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

export async function queryBuiltPagefind(distDir, query, mountPrefix = '/') {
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

export async function waitForFilePoll(filePath, timeoutMs = 60_000, pollMs = 30) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return true;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return false;
}

export function measureDirBytes(dir) {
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

export function publishedBaselineKeys(baselineCacheDir) {
  if (!existsSync(baselineCacheDir)) return [];
  return readdirSync(baselineCacheDir).filter((n) => !n.startsWith('.'));
}

export async function seedWarmBaseline(iso, projectDir, targetCacheDir = iso.baselineCacheDir) {
  if (publishedBaselineKeys(targetCacheDir).length > 0) return;
  await withProcessEnv(iso.env, async () => {
    const s = await startPlaygroundSession({
      config: loadConfig(projectDir),
      mode: 'build',
      cacheDir: iso.wpArchiveCacheDir,
      baselineCacheDir: targetCacheDir,
    });
    await s.stop();
  });
  iso.saveArchivesToSuite();
}

/**
 * Seed a file-private isolated baseline cache directory from an existing verified
 * host baseline (read-only) so parallel E2E files keep strict inode/key isolation
 * without paying a cold WordPress capture per file. Falls back cleanly to a cold
 * `seedWarmBaseline()` only when no verified matching host entry exists.
 */
export async function seedIsolatedWarmBaseline(iso, projectDir, targetCacheDir = iso.baselineCacheDir) {
  if (publishedBaselineKeys(targetCacheDir).length > 0) {
    return { seededFromHost: false, alreadySeeded: true };
  }

  try {
    const hostBaselineDir = resolveBaselineCacheDir({ env: HOST_ENV });
    if (
      path.resolve(hostBaselineDir) !== path.resolve(targetCacheDir) &&
      existsSync(hostBaselineDir) &&
      publishedBaselineKeys(hostBaselineDir).length > 0
    ) {
      const config = loadConfig(projectDir);
      const resolvedWp = await resolveWordPressVersion(config.wordpress, {
        cacheDir: iso.wpArchiveCacheDir,
      });
      const cliPath = resolvePlaygroundCliPath();
      const runtimeIdentity = resolvePlaygroundRuntimeIdentity(cliPath);
      if (runtimeIdentity) {
        const { key: expectedKey } = computeBaselineKey({
          wpVersion: resolvedWp.resolved,
          runtimeIdentity,
        });
        const srcEntry = path.join(hostBaselineDir, expectedKey);
        if (existsSync(srcEntry)) {
          const lst = lstatSync(srcEntry);
          if (!lst.isSymbolicLink() && lst.isDirectory()) {
            let verified = false;
            try {
              verifyPublishedBaselineOffline(
                srcEntry,
                expectedKey,
                resolvedWp.resolved,
                iso.wpArchiveCacheDir,
              );
              verified = true;
            } catch (err) {
              process.stderr.write(
                `[wp-baseline-helpers] Warning: host baseline ${expectedKey} failed offline verification; falling back to cold seed: ${err?.message || err}\n`,
              );
            }
            if (verified) {
              mkdirSync(targetCacheDir, { recursive: true, mode: 0o700 });
              const destEntry = path.join(targetCacheDir, expectedKey);
              const tmpDest = path.join(
                targetCacheDir,
                `.import-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
              );
              try {
                cpSync(srcEntry, tmpDest, { recursive: true, preserveTimestamps: true });
                renameSync(tmpDest, destEntry);
                return { seededFromHost: true, key: expectedKey, wpVersion: resolvedWp.resolved };
              } catch (err) {
                rmSync(tmpDest, { recursive: true, force: true });
                if (err?.code === 'EEXIST' || err?.code === 'ENOTEMPTY') {
                  return { seededFromHost: true, key: expectedKey, wpVersion: resolvedWp.resolved };
                }
                // Host entry may have been evicted concurrently; fall back to cold seed.
                process.stderr.write(
                  `[wp-baseline-helpers] Warning: failed to copy host baseline ${expectedKey}; falling back to cold seed: ${err?.message || err}\n`,
                );
              }
            }
          }
        }
      }
    }
  } catch (err) {
    // Host cache absent, invalid, or offline; fall back cleanly to cold seedWarmBaseline().
    process.stderr.write(
      `[wp-baseline-helpers] Warning: unable to seed isolated baseline from host cache; falling back to cold seed: ${err?.message || err}\n`,
    );
  }

  await seedWarmBaseline(iso, projectDir, targetCacheDir);
  return { seededFromHost: false, alreadySeeded: false };
}
