import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildPostContent,
  discoverBlocks as discoverBlockRegistry,
  stageLightweightBlocks,
} from '../blocks/index.js';
import { getContentTypes } from '../config/index.js';
import { exportBootstrapMetadataSchema } from '../content/metadata.js';
import {
  acquireBaselineLock,
  BASELINE_PHP_VERSION,
  captureQuiescentSqliteBackup,
  computeBaselineKey,
  copyFileFiclone,
  isBaselineDisabled,
  patchPrivateSqliteDb,
  patchPrivateWpConfig,
  quarantineBaselineEntry,
  readStockManifestFromZip,
  resolveBaselineCacheDir,
  resolvePlaygroundRuntimeIdentity,
  sanitizeAndVerifyBaselineDb,
  stageAndPublishBaseline,
  verifyAndRestoreBaseline,
  verifyWpRootHygiene,
} from './baseline.js';
import { DocumentStore } from './documents.js';
import { loadContentAdapter } from './fallback-content.js';
import { FileIpcServer, IPC_PROTOCOL_VERSION } from './ipc.js';
import { discoverPlugins, discoverThemes } from './plugins.js';
import {
  createWordPressDownloadObserver,
  findAnyCachedWordPressVersion,
  getPlaygroundCacheDir,
  resolveWordPressVersion,
} from './wp-version.js';

export { createWordPressDownloadObserver };

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_SRC_DIR = path.resolve(MODULE_DIR, '..');
const PACKAGE_ROOT_DIR = path.resolve(REPO_SRC_DIR, '..');
const LOOPBACK_GUARD_URL = pathToFileURL(path.join(MODULE_DIR, 'loopback-guard.js')).href;
const HEALTH_PROBE_PATH = '/wp-content/mu-plugins/gutendocs-bridge/health-probe.php';

export class PlaygroundRuntimeError extends Error {
  constructor(message, { stage = 'playground', path: filePath = null, hint = null, cause = undefined } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'PlaygroundRuntimeError';
    this.stage = stage;
    this.path = filePath;
    this.hint = hint;
  }
}

/**
 * Resolve the local `@wp-playground/cli` entrypoint strictly via filesystem walk (never importing it).
 *
 * @param {string} [startDir]
 * @returns {string}
 */
export function resolvePlaygroundCliPath(startDir = MODULE_DIR) {
  let cursor = path.resolve(startDir);
  while (true) {
    const pkgEntry = path.join(cursor, 'node_modules', '@wp-playground', 'cli', 'wp-playground.js');
    if (existsSync(pkgEntry)) {
      return pkgEntry;
    }
    const binCandidate = path.join(cursor, 'node_modules', '.bin', 'wp-playground-cli');
    if (existsSync(binCandidate)) {
      return binCandidate;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  throw new PlaygroundRuntimeError(
    'Could not locate the @wp-playground/cli executable in node_modules.',
    {
      stage: 'playground',
      hint: 'Run "npm install" so @wp-playground/cli is installed in node_modules.',
    },
  );
}

/**
 * Allocate an ephemeral free TCP port strictly on 127.0.0.1.
 *
 * @returns {Promise<number>}
 */
export function findFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else resolve(port);
      });
    });
  });
}

/**
 * Build a minimal, secret-free environment for the Playground child process.
 * Preserves HOME (for ~/.wordpress-playground WordPress zip cache), PATH, TMPDIR, locale, and proxy vars.
 */
export function buildMinimalChildEnv(baseEnv = process.env) {
  const allow = [
    'PATH',
    'HOME',
    'USERPROFILE',
    'TMPDIR',
    'TMP',
    'TEMP',
    'LANG',
    'LC_ALL',
    'TZ',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'no_proxy',
    'NODE_EXTRA_CA_CERTS',
    'SSL_CERT_FILE',
  ];
  const env = {};
  for (const key of allow) {
    if (typeof baseEnv[key] === 'string' && baseEnv[key].length > 0) {
      env[key] = baseEnv[key];
    }
  }
  env.NO_COLOR = '1';
  return env;
}

/**
 * Write a minimal valid pure-block fallback theme when `src/theme/` is not yet built (Wave 1).
 * Contains zero PHP.
 */
function writeFallbackBlockTheme(targetDir, siteTitle) {
  mkdirSync(path.join(targetDir, 'templates'), { recursive: true });
  writeFileSync(
    path.join(targetDir, 'style.css'),
    `/*\nTheme Name: Gutendocs\nText Domain: gutendocs\nVersion: 0.0.0\nRequires at least: 6.5\n*/\n`,
    'utf8',
  );
  writeFileSync(
    path.join(targetDir, 'theme.json'),
    JSON.stringify(
      {
        $schema: 'https://schemas.wp.org/trunk/theme.json',
        version: 3,
        settings: {
          layout: { contentSize: '46rem', wideSize: '72rem' },
        },
      },
      null,
      2,
    ),
    'utf8',
  );
  writeFileSync(
    path.join(targetDir, 'templates', 'index.html'),
    `<!-- wp:group {"tagName":"main","layout":{"type":"constrained"}} -->\n<main class="wp-block-group"><!-- wp:post-title {"level":1} /--><!-- wp:post-content /--></main>\n<!-- /wp:group -->\n`,
    'utf8',
  );
  writeFileSync(
    path.join(targetDir, 'templates', 'page.html'),
    `<!-- wp:group {"tagName":"main","layout":{"type":"constrained"}} -->\n<main class="wp-block-group"><!-- wp:post-title {"level":1} /--><!-- wp:post-content /--></main>\n<!-- /wp:group -->\n`,
    'utf8',
  );
  writeFileSync(
    path.join(targetDir, 'templates', 'singular.html'),
    `<!-- wp:group {"tagName":"main","layout":{"type":"constrained"}} -->\n<main class="wp-block-group"><!-- wp:post-title {"level":1} /--><!-- wp:post-content /--></main>\n<!-- /wp:group -->\n`,
    'utf8',
  );
  void siteTitle;
}

/**
 * Copy all non-markdown asset files from `docs/` into `stagedMediaDir` preserving relative paths.
 */
function stageDocAssets(docsDir, stagedMediaDir) {
  mkdirSync(stagedMediaDir, { recursive: true });
  if (!existsSync(docsDir)) {
    return;
  }

  function walk(currentDir) {
    const entries = readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && !entry.name.endsWith('.md') && !entry.name.endsWith('.php')) {
        const rel = path.relative(docsDir, fullPath);
        const dest = path.join(stagedMediaDir, rel);
        mkdirSync(path.dirname(dest), { recursive: true });
        cpSync(fullPath, dest);
      }
    }
  }
  walk(docsDir);
}

/**
 * Check whether the active theme is the exact bundled PHP-free `src/theme/` directory
 * (verifying realpath match and recursively confirming zero `.php` files and zero symlinks).
 * Only when `plugins.length === 0` AND this check passes is the single-request activate+import
 * Blueprint fast path allowed.
 */
export function evaluateSingleRequestBootstrap({ plugins, themeDiscovery, bundledThemeDir }) {
  if (Array.isArray(plugins) && plugins.length > 0) {
    return { enabled: false, reason: 'plugins_present' };
  }
  const active = themeDiscovery?.activeTheme;
  if (!active) {
    return { enabled: false, reason: 'no_active_theme' };
  }
  if (active.slug !== 'gutendocs') {
    return { enabled: false, reason: 'non_bundled_theme' };
  }
  if (active.isBundledFallback) {
    return { enabled: false, reason: 'bundled_fallback_theme' };
  }
  if (!active.dirPath || !bundledThemeDir) {
    return { enabled: false, reason: 'missing_theme_dir' };
  }
  if (!existsSync(active.dirPath) || !existsSync(bundledThemeDir)) {
    return { enabled: false, reason: 'theme_dir_not_found' };
  }
  try {
    if (realpathSync(active.dirPath) !== realpathSync(bundledThemeDir)) {
      return { enabled: false, reason: 'non_bundled_theme' };
    }
    function isCleanPhpFreeTree(dir) {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        const lst = lstatSync(full);
        if (lst.isSymbolicLink()) return false;
        if (lst.isDirectory()) {
          if (!isCleanPhpFreeTree(full)) return false;
        } else if (lst.isFile()) {
          if (name.toLowerCase().endsWith('.php')) return false;
        }
      }
      return true;
    }
    if (!isCleanPhpFreeTree(active.dirPath)) {
      return { enabled: false, reason: 'theme_contains_php_or_symlink' };
    }
    return { enabled: true, reason: 'bundled_php_free_theme_zero_plugins' };
  } catch {
    return { enabled: false, reason: 'theme_inspection_error' };
  }
}

/**
 * Verify that `127.0.0.1:port` is accepting connections AND that any non-loopback local IPv4 address
 * refuses connections on that port concurrently (proving Playground is isolated to loopback).
 */
async function verifyLoopbackIsolation(port) {
  // 1. Confirm loopback is reachable
  await new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port }, () => {
      sock.end();
      resolve();
    });
    sock.setTimeout(3000, () => {
      sock.destroy();
      reject(new Error(`Playground loopback port 127.0.0.1:${port} did not respond.`));
    });
    sock.on('error', reject);
  });

  // 2. Confirm non-loopback local IPv4 interfaces refuse connections concurrently
  const interfaces = os.networkInterfaces();
  const nonLoopbackIps = [];
  for (const entries of Object.values(interfaces)) {
    for (const info of entries ?? []) {
      if (info.family === 'IPv4' && !info.internal && info.address && info.address !== '127.0.0.1') {
        nonLoopbackIps.push(info.address);
      }
    }
  }

  const probeTargets = nonLoopbackIps.slice(0, 2);
  if (probeTargets.length === 0) {
    return;
  }

  const results = await Promise.all(
    probeTargets.map(
      (ip) =>
        new Promise((resolve) => {
          const sock = net.connect({ host: ip, port }, () => {
            sock.destroy();
            resolve({ ip, reachable: true });
          });
          sock.setTimeout(500, () => {
            sock.destroy();
            resolve({ ip, reachable: false });
          });
          sock.on('error', () => {
            resolve({ ip, reachable: false });
          });
        }),
    ),
  );

  const exposed = results.find((r) => r.reachable);
  if (exposed) {
    throw new PlaygroundRuntimeError(
      `Security isolation check failed: Playground listener on port ${port} accepted a connection on non-loopback interface ${exposed.ip}.`,
      {
        stage: 'security',
        hint: 'Playground must bind strictly to 127.0.0.1 behind the Node gateway.',
      },
    );
  }
}

function formatTimeoutDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0ms';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs}s`;
  return `${Math.floor(secs / 60)}m ${secs % 60}s`;
}

function createRunnerAbortError(cause) {
  const err = new Error('WordPress Playground startup aborted.', cause ? { cause } : undefined);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  err.stage = 'playground';
  return err;
}

function buildDownloadRetryHint(effectiveRetryCommand, cacheDir, failedVersion) {
  const cachedFallback = findAnyCachedWordPressVersion(cacheDir, {
    excludeVersion: failedVersion,
  });
  return cachedFallback
    ? `Check network connectivity and retry "${effectiveRetryCommand}", or pin "wordpress": "${cachedFallback}" in gutendocs.json to use your cached version.`
    : `Check network connectivity and retry "${effectiveRetryCommand}", or pin a cached version using the "wordpress" setting in gutendocs.json.`;
}

function waitInterruptible(ms, signal) {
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

function hasThirdPartyPrebuiltArchive(cacheDir) {
  if (!cacheDir || !existsSync(cacheDir)) {
    return false;
  }
  try {
    return readdirSync(cacheDir).some((name) => name.startsWith('prebuilt-'));
  } catch {
    return false;
  }
}

/**
 * Prepare a clean stock-ZIP-only child `HOME` if the real Playground cache directory contains any
 * third-party `prebuilt-*` archive so cold baseline capture only ever installs stock WordPress.
 */
function buildColdCaptureChildEnv({ sessionDir, cacheDir, wpVersion, initialCachedZip = null }) {
  const env = buildMinimalChildEnv();
  if (!hasThirdPartyPrebuiltArchive(cacheDir)) {
    return { env, effectiveCacheDir: cacheDir, effectiveInitialCachedZip: initialCachedZip };
  }

  const isolatedHome = path.join(sessionDir, 'cold-home');
  const isolatedCacheDir = path.join(isolatedHome, '.wordpress-playground');
  mkdirSync(isolatedCacheDir, { recursive: true, mode: 0o700 });

  let effectiveInitialCachedZip = null;
  const stockZip = path.join(cacheDir, `${wpVersion}.zip`);
  if (existsSync(stockZip)) {
    try {
      const st = lstatSync(stockZip);
      if (st.isFile() && st.size > 0) {
        const destZip = path.join(isolatedCacheDir, `${wpVersion}.zip`);
        copyFileFiclone(stockZip, destZip, { mode: 0o444 });
        effectiveInitialCachedZip = destZip;
      }
    } catch {
      // Allow Playground to download fresh stock archive into isolatedCacheDir
    }
  }

  env.HOME = isolatedHome;
  return { env, effectiveCacheDir: isolatedCacheDir, effectiveInitialCachedZip };
}

function writeAtomicJson(targetPath, payload) {
  const tmpPath = `${targetPath}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, targetPath);
}

/**
 * Register explicitly active stock WordPress core themes (the active theme and/or its parent
 * `Template` for child themes) in `assetRoots.themes` when `coreWpRoot` is available and no
 * project/bundled theme of the same slug is already registered.
 *
 * Preserves gateway containment: unregistered stock themes stay excluded and project themes
 * always shadow stock themes of the same slug.
 *
 * @param {{ coreWpRoot?: string|null, themes?: Record<string, string>|null }} assetRoots
 * @param {Array<string|null|undefined>} slugs
 */
export function registerStockThemeAssetRoots(assetRoots, slugs) {
  if (!assetRoots?.coreWpRoot || !assetRoots?.themes || !Array.isArray(slugs)) {
    return;
  }
  const stockThemesBase = path.join(assetRoots.coreWpRoot, 'wp-content', 'themes');
  let realStockThemesBase;
  try {
    realStockThemesBase = realpathSync(stockThemesBase);
  } catch {
    return;
  }

  for (const slug of slugs) {
    if (
      typeof slug !== 'string' ||
      slug.length === 0 ||
      slug.startsWith('.') ||
      !/^[a-z0-9._-]+$/i.test(slug)
    ) {
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(assetRoots.themes, slug)) {
      continue;
    }
    const candidateDir = path.join(realStockThemesBase, slug);
    try {
      const st = lstatSync(candidateDir);
      if (!st.isDirectory() || st.isSymbolicLink()) {
        continue;
      }
      const realCandidate = realpathSync(candidateDir);
      if (!realCandidate.startsWith(`${realStockThemesBase}${path.sep}`)) {
        continue;
      }
      assetRoots.themes[slug] = realCandidate;
    } catch {
      // Missing or inaccessible stock theme folder -> let gateway fall back to proxy
    }
  }
}

/**
 * Inspect IPC failure artifacts (`bootstrap-status.json` first, then in-flight
 * `bootstrap-activating.json`) before falling back to a generic child exit or timeout error.
 *
 * @param {string} ipcDir
 * @param {{ kind: 'exit'|'timeout', detail: string }} context
 * @returns {PlaygroundRuntimeError | null}
 */
export function readBootstrapFailureFromIpc(ipcDir, { kind, detail }) {
  const statusPath = path.join(ipcDir, 'bootstrap-status.json');
  if (existsSync(statusPath)) {
    try {
      const status = JSON.parse(readFileSync(statusPath, 'utf8'));
      if (status && status.ok === false) {
        return new PlaygroundRuntimeError(
          status.error || 'WordPress bridge bootstrap failed.',
          {
            stage: status.stage || 'bootstrap',
            hint: status.hint || 'Review plugin headers, custom post types, and document frontmatter.',
          },
        );
      }
    } catch {
      // Ignore unreadable/partial JSON and check activating marker below
    }
  }

  const activatingPath = path.join(ipcDir, 'bootstrap-activating.json');
  if (existsSync(activatingPath)) {
    try {
      const marker = JSON.parse(readFileSync(activatingPath, 'utf8'));
      const stage = marker?.stage === 'themes' ? 'themes' : marker?.stage === 'plugins' ? 'plugins' : null;
      const target = typeof marker?.target === 'string' && marker.target.trim().length > 0
        ? marker.target.trim()
        : null;
      if (stage && target) {
        const label = stage === 'themes' ? 'theme' : 'plugin';
        const message =
          kind === 'timeout'
            ? `Timed out while activating ${label} "${target}" (${detail}).`
            : `Failed to activate ${label} "${target}": WordPress exited unexpectedly during ${label} activation (${detail}).`;
        return new PlaygroundRuntimeError(message, {
          stage,
          hint: `Inspect ${label} "${target}" for fatal errors, wp_die(), infinite loops, or abrupt exit calls during activation.`,
        });
      }
    } catch {
      // Ignore malformed marker
    }
  }

  return null;
}

function buildBootstrapBlueprintSteps({
  singleRequestBootstrap,
  invalidateWpConfigOpcache = false,
  effectiveSiteUrl = null,
}) {
  const muShimCode = `<?php\ndefined( 'ABSPATH' ) || exit;\nrequire_once __DIR__ . '/gutendocs-bridge/gutendocs-bridge.php';\n`;
  let coldOriginPreamble = '';
  let coldOriginAssert = '';
  if (invalidateWpConfigOpcache) {
    coldOriginPreamble += `if ( function_exists( 'opcache_invalidate' ) ) { @opcache_invalidate( '/wordpress/wp-config.php', true ); }\n`;
    if (effectiveSiteUrl) {
      const parsedOrigin = new URL(effectiveSiteUrl);
      const phpHostHeader = JSON.stringify(parsedOrigin.host);
      const phpServerName = JSON.stringify(parsedOrigin.hostname);
      const phpServerPort = JSON.stringify(
        parsedOrigin.port || (parsedOrigin.protocol === 'https:' ? '443' : '80'),
      );
      coldOriginPreamble += `$_SERVER['HTTP_HOST'] = ${phpHostHeader};\n$_SERVER['SERVER_NAME'] = ${phpServerName};\n$_SERVER['SERVER_PORT'] = ${phpServerPort};\n`;
      coldOriginAssert = `if ( str_contains( strtolower( (string) home_url() ), 'baseline.invalid' ) || str_contains( strtolower( (string) site_url() ), 'baseline.invalid' ) ) {\n  throw new RuntimeException( 'Cold baseline capture leaked baseline.invalid origin into WordPress URLs.' );\n}\n`;
    }
  }

  const steps = [
    {
      step: 'writeFile',
      path: '/wordpress/wp-content/mu-plugins/00-gutendocs-bridge.php',
      data: muShimCode,
    },
  ];

  if (singleRequestBootstrap) {
    steps.push({
      step: 'runPHP',
      code: `<?php\n${coldOriginPreamble}require_once '/wordpress/wp-load.php';\n${coldOriginAssert}if ( ! function_exists( 'gutendocs_bootstrap_activate' ) ) {\n  require_once '/wordpress/wp-content/mu-plugins/gutendocs-bridge/gutendocs-bridge.php';\n}\ngutendocs_bootstrap_activate();\ngutendocs_bootstrap_import();\n`,
    });
  } else {
    steps.push(
      {
        step: 'runPHP',
        code: `<?php\n${coldOriginPreamble}require_once '/wordpress/wp-load.php';\n${coldOriginAssert}if ( ! function_exists( 'gutendocs_bootstrap_activate' ) ) {\n  require_once '/wordpress/wp-content/mu-plugins/gutendocs-bridge/gutendocs-bridge.php';\n}\ngutendocs_bootstrap_activate();\n`,
      },
      {
        step: 'runPHP',
        code: `<?php\n${coldOriginPreamble}require_once '/wordpress/wp-load.php';\n${coldOriginAssert}if ( ! function_exists( 'gutendocs_bootstrap_import' ) ) {\n  require_once '/wordpress/wp-content/mu-plugins/gutendocs-bridge/gutendocs-bridge.php';\n}\ngutendocs_bootstrap_import();\n`,
      },
    );
  }

  return steps;
}

/**
 * Start a fresh, isolated WordPress Playground subprocess with reusable clean baseline caching,
 * staged bridge, theme, plugins, blocks, media, deterministic SQLite import, and private file IPC.
 *
 * @param {{
 *   config: object,
 *   mode?: 'edit'|'build',
 *   includeDrafts?: boolean,
 *   workers?: number,
 *   siteUrl?: string,
 *   contentAdapter?: object,
 *   wpVersionFetcher?: typeof fetch,
 *   startupTimeoutMs?: number,
 *   bridgeDir?: string,
 *   bundledThemeDir?: string,
 *   bundledBlocksDir?: string,
 *   progress?: { start?: Function, phase?: Function, update?: Function, done?: Function } | null,
 *   signal?: AbortSignal,
 *   cacheDir?: string,
 *   baselineCacheDir?: string | null,
 *   disableBaseline?: boolean,
 *   retryCommand?: string | null,
 *   playgroundCliPath?: string | null,
 *   spawnImpl?: typeof spawn,
 *   fetchImpl?: typeof fetch,
 *   pollIntervalMs?: number,
 *   verifyLoopback?: typeof verifyLoopbackIsolation,
 * }} options
 */
export async function startPlaygroundSession({
  config,
  mode = 'edit',
  includeDrafts = mode === 'edit',
  workers = 1,
  siteUrl = null,
  contentAdapter: injectedContentAdapter = null,
  wpVersionFetcher = globalThis.fetch,
  startupTimeoutMs = 120_000,
  bridgeDir = path.join(REPO_SRC_DIR, 'wp-bridge'),
  bundledThemeDir = path.join(REPO_SRC_DIR, 'theme'),
  bundledBlocksDir = path.join(REPO_SRC_DIR, 'blocks'),
  progress = null,
  signal = undefined,
  cacheDir = getPlaygroundCacheDir(),
  baselineCacheDir = null,
  disableBaseline = false,
  retryCommand = null,
  playgroundCliPath: injectedPlaygroundCliPath = null,
  spawnImpl = spawn,
  fetchImpl = globalThis.fetch,
  pollIntervalMs = 150,
  verifyLoopback = verifyLoopbackIsolation,
}) {
  if (mode !== 'edit' && mode !== 'build') {
    throw new PlaygroundRuntimeError(`Unsupported session mode "${mode}".`);
  }
  if (!Number.isInteger(workers) || workers < 1) {
    throw new PlaygroundRuntimeError(`Invalid workers count "${workers}". Expected a positive integer >= 1.`);
  }
  if (signal?.aborted) {
    throw createRunnerAbortError(signal.reason);
  }

  const tSessionStart = performance.now();
  const roundTiming = (ms) => (typeof ms === 'number' && Number.isFinite(ms) ? Number(ms.toFixed(3)) : null);
  let runtimeIdentityMs = null;
  let lockWaitMs = null;
  let verifyAndRestoreMs = null;
  let restoreStrategy = null;
  let patchMs = null;
  let spawnToBootstrapMs = null;
  let healthMs = null;
  let loopbackMs = null;

  const effectiveRetryCommand = retryCommand || (mode === 'edit' ? 'gutendocs edit' : 'gutendocs build');
  const playgroundCliPath = injectedPlaygroundCliPath ?? resolvePlaygroundCliPath();

  // 1. Discover extensions and documents before spawning anything
  if (mode === 'build') {
    progress?.start?.('prepare', 'Preparing workspace');
  }
  const contentAdapter = await loadContentAdapter(injectedContentAdapter);
  const plugins = discoverPlugins(config.paths.plugins);
  const themeDiscovery = discoverThemes({
    projectThemesDir: config.paths.themes,
    bundledThemeDir,
    selectedTheme: config.theme,
  });
  const blockRegistry = discoverBlockRegistry({
    blocks: config.paths.blocks,
  });
  const usedBlockSlugs = new Map();
  const blocks = [];
  for (const plugin of blockRegistry.blocks.values()) {
    const baseSlug = path.basename(plugin.directory);
    const baseKey = baseSlug.toLowerCase();
    const stagedSlug = usedBlockSlugs.has(baseKey) ? plugin.name.replace('/', '--') : baseSlug;
    const stagedKey = stagedSlug.toLowerCase();
    if (usedBlockSlugs.has(stagedKey)) {
      const existing = usedBlockSlugs.get(stagedKey);
      throw new PlaygroundRuntimeError(
        `Block staging slug collision "${stagedSlug}" between "${existing.name}" (${existing.directory}) and "${plugin.name}" (${plugin.directory}).`,
        {
          stage: 'staging',
          path: plugin.directory,
          hint: 'Rename one of the conflicting block folders or block names so staged block slugs stay unique.',
        },
      );
    }
    usedBlockSlugs.set(stagedKey, plugin);
    blocks.push({
      slug: stagedSlug,
      name: plugin.name,
      dirPath: plugin.directory,
      metadata: plugin.metadata,
    });
  }
  const parseOptions = {
    directives: blockRegistry.directives,
    fencedCode: blockRegistry.fencedCode,
  };

  const store = new DocumentStore({
    config,
    contentAdapter,
    includeDrafts,
    readOnly: mode !== 'edit',
    parseOptions,
  });
  store.initialize();
  // Build mode completes `prepare`; edit mode completes `check` opened by edit shell.
  progress?.done?.();

  if (signal?.aborted) {
    throw createRunnerAbortError(signal.reason);
  }

  // 2. Resolve WordPress version once per invocation
  const wpVersionInfo = await resolveWordPressVersion(config.wordpress, {
    fetchImpl: wpVersionFetcher,
    cacheDir,
    progress,
    signal,
  });

  if (signal?.aborted) {
    throw createRunnerAbortError(signal.reason);
  }

  // 3. Open WordPress stage and create private per-run ephemeral storage (mode 0700)
  progress?.start?.('wordpress', `Starting WordPress ${wpVersionInfo.resolved}`);
  progress?.phase?.('setup', `Preparing WordPress ${wpVersionInfo.resolved}`);
  const sessionId = randomBytes(16).toString('hex');
  const healthChallenge = randomBytes(24).toString('hex');
  const loginSecret = mode === 'edit' ? randomBytes(32).toString('hex') : null;
  const proxySecret = mode === 'edit' ? randomBytes(32).toString('hex') : null;
  const sessionDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-run-'));
  chmodSync(sessionDir, 0o700);
  const stageDir = path.join(sessionDir, 'stage');
  const ipcDir = path.join(sessionDir, 'ipc');
  const stagedBridgeDir = path.join(stageDir, 'wp-bridge');
  const stagedThemesDir = path.join(stageDir, 'themes');
  const stagedPluginsDir = path.join(stageDir, 'plugins');
  const stagedBlocksDir = path.join(stageDir, 'blocks');
  const stagedMediaDir = path.join(stageDir, 'media');

  const childTmpDir = path.join(sessionDir, 'tmp');
  mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  mkdirSync(childTmpDir, { recursive: true, mode: 0o700 });
  mkdirSync(ipcDir, { recursive: true, mode: 0o700 });
  mkdirSync(path.join(ipcDir, 'inbox'), { recursive: true, mode: 0o700 });
  mkdirSync(path.join(ipcDir, 'outbox'), { recursive: true, mode: 0o700 });
  mkdirSync(stagedThemesDir, { recursive: true, mode: 0o700 });
  mkdirSync(stagedPluginsDir, { recursive: true, mode: 0o700 });
  mkdirSync(stagedBlocksDir, { recursive: true, mode: 0o700 });
  mkdirSync(stagedMediaDir, { recursive: true, mode: 0o700 });

  store.setStagedMediaDir(stagedMediaDir);

  let child = null;
  let ipcServer = null;
  let baselineLock = null;
  let stopped = false;

  function releaseBaselineLockSafe() {
    if (baselineLock) {
      const lock = baselineLock;
      baselineLock = null;
      try {
        lock.release();
      } catch {
        // ignore lock release errors
      }
    }
  }

  async function cleanup() {
    if (stopped) return;
    stopped = true;
    releaseBaselineLockSafe();
    try {
      await store.drain();
    } catch {
      // ignore drain errors during shutdown
    }
    if (ipcServer) {
      await ipcServer.stop();
      ipcServer = null;
    }
    if (child && child.exitCode == null && child.signalCode == null) {
      const proc = child;
      const waitForTermination = (timeoutMs) =>
        new Promise((resolve) => {
          if (proc.exitCode != null || proc.signalCode != null) {
            resolve(true);
            return;
          }
          let done = false;
          const finish = (exited) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            proc.off?.('close', onDone);
            proc.off?.('exit', onDone);
            resolve(exited);
          };
          const onDone = () => finish(true);
          const timer = setTimeout(() => finish(false), timeoutMs);
          timer.unref?.();
          proc.once('close', onDone);
          proc.once('exit', onDone);
        });

      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore if already exited
      }
      const exitedGracefully = await waitForTermination(4000);
      if (!exitedGracefully && proc.exitCode == null && proc.signalCode == null) {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        await waitForTermination(1500);
      }
    }
    child = null;
    try {
      rmSync(sessionDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }

  try {
    // 4. Verify bridge presence and build runtime bridge config payload
    if (!existsSync(path.join(bridgeDir, 'gutendocs-bridge.php'))) {
      throw new PlaygroundRuntimeError('Missing WordPress bridge mu-plugin in src/wp-bridge/.', {
        stage: 'staging',
        path: bridgeDir,
      });
    }

    const contentTypes = getContentTypes(config);
    const warnings = [];
    const seenWarnings = new Set();
    const recordBuildWarning = (warning) => {
      const dedupKey = `${warning.blockName}\0${warning.kind}`;
      if (seenWarnings.has(dedupKey)) return;
      seenWarnings.add(dedupKey);
      warnings.push(warning.message);
    };
    const bridgeConfig = {
      protocolVersion: IPC_PROTOCOL_VERSION,
      sessionId,
      healthChallenge,
      mode,
      includeDrafts: Boolean(includeDrafts),
      title: config.title,
      theme: themeDiscovery.activeTheme.slug,
      wordpressVersion: wpVersionInfo.resolved,
      ipcDir: '/gutendocs-ipc',
      blocksDir: '/wordpress/wp-content/mu-plugins/gutendocs-blocks',
      mediaBasePath: '/wp-content/gutendocs-media',
      metadataFields: exportBootstrapMetadataSchema(),
      contentTypes: contentTypes.map((ct) => ({
        folder: ct.folder,
        type: ct.type,
        label: ct.label,
        hierarchical: ct.hierarchical,
        builtin: ct.builtin,
      })),
      plugins: plugins.map((p) => ({
        slug: p.slug,
        name: p.name,
        pluginFile: p.pluginFile,
      })),
      blocks: blocks.map((b) => ({
        slug: b.slug,
        name: b.name,
      })),
      documents:
        mode === 'edit'
          ? store.projectBootstrapDocumentsForEdit()
          : store.documents.map((doc) => ({
              key: doc.key,
              folder: doc.folder,
              wpType: doc.wpType,
              hierarchical: doc.hierarchical,
              stem: doc.stem,
              slug: doc.slug,
              route: doc.route,
              postId: doc.postId,
              parentKey: doc.parentKey,
              baseHash: doc.baseHash,
              metadata: doc.metadata,
              overrides: doc.overrides ?? {},
              inherited: doc.inherited ?? {},
              effective: doc.effective ?? {},
              provenance: doc.provenance ?? {},
              featuredImage: doc.featuredImage ?? null,
              postContent: doc.parsedDocument?.tree
                ? buildPostContent(doc.parsedDocument, {
                    blocks: blockRegistry.blocks,
                    documentPath: doc.relPath,
                    onWarning: recordBuildWarning,
                  })
                : doc.postContent,
            })),
    };
    if (mode === 'edit' && loginSecret && proxySecret) {
      bridgeConfig.loginSecret = loginSecret;
      bridgeConfig.proxySecret = proxySecret;
    }

    const bridgeCopyFilter = (src) => path.basename(src) !== 'baseline-capture.php';

    function stageProjectToStageDirs() {
      cpSync(bridgeDir, stagedBridgeDir, { recursive: true, filter: bridgeCopyFilter });
      for (const themeEntry of themeDiscovery.themes) {
        cpSync(themeEntry.dirPath, path.join(stagedThemesDir, themeEntry.slug), { recursive: true });
      }
      if (themeDiscovery.activeTheme.isBundledFallback) {
        writeFallbackBlockTheme(path.join(stagedThemesDir, 'gutendocs'), config.title);
      }
      for (const plugin of plugins) {
        cpSync(plugin.dirPath, path.join(stagedPluginsDir, plugin.slug), { recursive: true });
      }
      stageLightweightBlocks(blocks, stagedBlocksDir);
      stageDocAssets(config.paths.docs, stagedMediaDir);
    }

    function stageProjectDirectlyIntoPrivateWpRoot(privateWpRoot) {
      const wpContent = path.join(privateWpRoot, 'wp-content');
      const muPluginsDir = path.join(wpContent, 'mu-plugins');
      const targetBridgeDir = path.join(muPluginsDir, 'gutendocs-bridge');
      const targetBlocksDir = path.join(muPluginsDir, 'gutendocs-blocks');
      const targetMediaDir = path.join(wpContent, 'gutendocs-media');
      const targetThemesDir = path.join(wpContent, 'themes');
      const targetPluginsDir = path.join(wpContent, 'plugins');

      mkdirSync(muPluginsDir, { recursive: true, mode: 0o700 });
      mkdirSync(targetBlocksDir, { recursive: true, mode: 0o700 });
      mkdirSync(targetMediaDir, { recursive: true, mode: 0o700 });
      mkdirSync(targetThemesDir, { recursive: true, mode: 0o700 });
      mkdirSync(targetPluginsDir, { recursive: true, mode: 0o700 });

      cpSync(bridgeDir, targetBridgeDir, { recursive: true, filter: bridgeCopyFilter });

      for (const themeEntry of themeDiscovery.themes) {
        const dest = path.join(targetThemesDir, themeEntry.slug);
        rmSync(dest, { recursive: true, force: true });
        cpSync(themeEntry.dirPath, dest, { recursive: true });
      }
      if (themeDiscovery.activeTheme.isBundledFallback) {
        const dest = path.join(targetThemesDir, 'gutendocs');
        rmSync(dest, { recursive: true, force: true });
        writeFallbackBlockTheme(dest, config.title);
      }

      for (const plugin of plugins) {
        const dest = path.join(targetPluginsDir, plugin.slug);
        rmSync(dest, { recursive: true, force: true });
        cpSync(plugin.dirPath, dest, { recursive: true });
      }

      stageLightweightBlocks(blocks, targetBlocksDir);

      stageDocAssets(config.paths.docs, targetMediaDir);
      // Point DocumentStore live media writes at the writable mounted private media dir
      store.setStagedMediaDir(targetMediaDir);
    }

    // 5. Start mounted file IPC server before spawning Playground
    ipcServer = new FileIpcServer({
      ipcDir,
      sessionId,
      handler: async (envelope) => {
        switch (envelope.operation) {
          case 'ping':
            return {
              status: 'ok',
              currentHash: null,
              mode,
              protocolVersion: IPC_PROTOCOL_VERSION,
              documentCount: store.documents.length,
            };
          case 'check':
            return store.check({
              key: envelope.key,
              baseHash: envelope.baseHash ?? null,
              projectionHash: envelope.payload?.projectionHash ?? null,
              sourceGeneration: envelope.payload?.sourceGeneration ?? null,
              includeDocument: Boolean(envelope.payload?.includeDocument),
              includeDocumentOnChange: Boolean(envelope.payload?.includeDocumentOnChange),
              includeAncestors: Boolean(envelope.payload?.includeAncestors),
            });
          case 'reconcile':
            if (mode !== 'edit') {
              return {
                status: 'invalid',
                currentHash: null,
                message: 'reconcile operation is only available in edit mode.',
              };
            }
            return store.reconcile({
              type: envelope.payload?.type ?? null,
              folder: envelope.payload?.folder ?? null,
              known: envelope.payload?.known ?? {},
              knownGenerations: envelope.payload?.knownGenerations ?? {},
            });
          case 'impact':
            return store.impact({
              oldKey: envelope.key,
              proposedKey: envelope.payload?.proposedKey ?? null,
              baseHash: envelope.baseHash ?? null,
            });
          case 'save': {
            const payload = envelope.payload ?? {};
            const hasOverrides = Object.prototype.hasOwnProperty.call(payload, 'overrides');
            const hasFeaturedImage = Object.prototype.hasOwnProperty.call(payload, 'featuredImage');
            return store.save({
              key: envelope.key,
              newKey: payload.newKey ?? null,
              baseHash: envelope.baseHash ?? null,
              sourceGeneration: payload.sourceGeneration ?? null,
              metadata: payload.metadata ?? {},
              postContent: payload.postContent ?? '',
              snapshotDigest: payload.snapshotDigest ?? null,
              keepOldUrlAsAlias: Boolean(payload.keepOldUrlAsAlias),
              hasOverrides,
              ...(hasOverrides ? { overrides: payload.overrides } : {}),
              hasFeaturedImage,
              ...(hasFeaturedImage ? { featuredImage: payload.featuredImage } : {}),
            });
          }
          case 'delete':
            return store.delete({
              key: envelope.key,
              baseHash: envelope.baseHash ?? null,
              sourceGeneration: envelope.payload?.sourceGeneration ?? null,
            });
          case 'media':
            return store.stageMedia({
              ownerKey: envelope.key ?? null,
              filename: envelope.payload?.filename ?? '',
              base64Data: envelope.payload?.base64Data ?? '',
            });
          default:
            return {
              status: 'invalid',
              currentHash: null,
              message: `Unknown IPC operation "${envelope.operation}".`,
            };
        }
      },
    });
    ipcServer.start();

    // 6. Pick a free loopback port & decide warm restore vs single-startup cold capture vs disabled/bypassed
    const playgroundPort = await findFreeLoopbackPort();
    const effectiveSiteUrl = siteUrl ?? `http://127.0.0.1:${playgroundPort}`;
    const singleBootstrapEval = evaluateSingleRequestBootstrap({
      plugins,
      themeDiscovery,
      bundledThemeDir,
    });
    const singleRequestBootstrap = singleBootstrapEval.enabled;
    const singleRequestBootstrapReason = singleBootstrapEval.reason;

    const baselineBypassedByFlag =
      isBaselineDisabled({ disableBaseline }) || (spawnImpl !== spawn && !baselineCacheDir);
    const tRuntimeIdStart = performance.now();
    const runtimeIdentity = baselineBypassedByFlag
      ? null
      : resolvePlaygroundRuntimeIdentity(playgroundCliPath);
    if (!baselineBypassedByFlag) {
      runtimeIdentityMs = roundTiming(performance.now() - tRuntimeIdStart);
    }
    const captureHelperSrc = path.join(bridgeDir, 'baseline-capture.php');
    const canUseBaseline = Boolean(runtimeIdentity && existsSync(captureHelperSrc));

    /** @type {'warm' | 'cold-capture' | 'disabled' | 'bypassed'} */
    let baselineMode = baselineBypassedByFlag ? 'disabled' : 'bypassed';
    let resolvedBaselineCacheDir = null;
    let baselineKey = null;
    let warmRestored = null;
    let coldCaptureState = null;

    if (canUseBaseline) {
      const excludedCacheRoots = [
        config.projectRoot,
        config.paths?.root,
        config.paths?.output,
        PACKAGE_ROOT_DIR,
        path.join(PACKAGE_ROOT_DIR, 'node_modules'),
      ];
      if (runtimeIdentity?.cliPackageDir) {
        const nmIdx = runtimeIdentity.cliPackageDir.lastIndexOf(`${path.sep}node_modules${path.sep}`);
        if (nmIdx !== -1) {
          excludedCacheRoots.push(runtimeIdentity.cliPackageDir.slice(0, nmIdx + `${path.sep}node_modules`.length));
        }
      }
      if (typeof process.env.npm_config_prefix === 'string' && process.env.npm_config_prefix.trim()) {
        excludedCacheRoots.push(process.env.npm_config_prefix.trim());
      }

      try {
        const tKeyStart = performance.now();
        resolvedBaselineCacheDir = resolveBaselineCacheDir({
          baselineCacheDir,
          excludedRoots: excludedCacheRoots,
        });
        baselineKey = computeBaselineKey({
          wpVersion: wpVersionInfo.resolved,
          phpVersion: BASELINE_PHP_VERSION,
          runtimeIdentity,
          bridgeDir,
        }).key;
        runtimeIdentityMs = roundTiming((runtimeIdentityMs ?? 0) + (performance.now() - tKeyStart));

        const entryDir = path.join(resolvedBaselineCacheDir, baselineKey);
        const tLockStart = performance.now();
        const lock = await acquireBaselineLock(resolvedBaselineCacheDir, baselineKey, {
          timeoutMs: startupTimeoutMs,
          signal,
        });
        lockWaitMs = roundTiming(performance.now() - tLockStart);
        if (lock.acquired) {
          baselineLock = lock;
          // Re-check cache validity AFTER acquiring per-key lock using fused verify-and-restore
          if (existsSync(entryDir)) {
            if (existsSync(path.join(entryDir, 'manifest.json'))) {
              progress?.phase?.('restore', `Restoring WordPress ${wpVersionInfo.resolved}`);
            }
            const tVerifyRestoreStart = performance.now();
            let restoredResult = null;
            try {
              restoredResult = verifyAndRestoreBaseline({
                entryDir,
                expectedKey: baselineKey,
                expectedWpVersion: wpVersionInfo.resolved,
                sessionDir,
                siteUrl: effectiveSiteUrl,
              });
            } catch (restoreErr) {
              restoredResult = {
                ok: false,
                reason: restoreErr?.message || String(restoreErr),
                isDestStorageError: Boolean(
                  restoreErr?.isDestStorageError ||
                    restoreErr?.code === 'ENOSPC' ||
                    restoreErr?.code === 'EDQUOT',
                ),
                code: restoreErr?.code,
                cause: restoreErr,
              };
            }
            verifyAndRestoreMs = roundTiming(performance.now() - tVerifyRestoreStart);

            if (restoredResult?.ok) {
              warmRestored = restoredResult;
              restoreStrategy = restoredResult.strategy ?? null;
              if (typeof restoredResult.timings?.patchMs === 'number') {
                patchMs = roundTiming(restoredResult.timings.patchMs);
              }
              baselineMode = 'warm';
              // Hold cache lock through verified restore copy, release BEFORE booting Playground
              releaseBaselineLockSafe();
            } else {
              // Always remove partial restored dirs so cold-capture never mounts half-copied files
              rmSync(path.join(sessionDir, 'wordpress'), { recursive: true, force: true });
              rmSync(path.join(sessionDir, 'db'), { recursive: true, force: true });
              warmRestored = null;

              // Never falsely quarantine a healthy cached entry on /tmp ENOSPC/EDQUOT
              const isDestStorageError = Boolean(
                restoredResult?.isDestStorageError ||
                  restoredResult?.code === 'ENOSPC' ||
                  restoredResult?.code === 'EDQUOT',
              );
              if (!isDestStorageError) {
                quarantineBaselineEntry(resolvedBaselineCacheDir, entryDir, baselineKey);
              }
            }
          }

          if (!warmRestored) {
            baselineMode = 'cold-capture';
          }
        } else {
          // Ambiguous lock timeout: cleanly bypass cache without hanging
          baselineMode = 'bypassed';
        }
      } catch (err) {
        if (err?.code === 'ABORT_ERR' || err?.code === 'ERR_INVALID_CACHE_DIR') {
          releaseBaselineLockSafe();
          throw err;
        }
        // Cache directory unavailable or unwritable: cleanly bypass cache
        releaseBaselineLockSafe();
        baselineMode = 'bypassed';
      }
    }

    // 7. Build Playground args, Blueprint, assetRoots, and child env according to active baselineMode
    const blueprintPath = path.join(sessionDir, 'blueprint.json');
    let args;
    let childEnv = buildMinimalChildEnv();
    let effectiveDownloadCacheDir = cacheDir;
    let effectiveInitialCachedZip = wpVersionInfo.cachedZip;

    /**
     * Explicit static asset mount roots derived directly from this session's actual mount/staging
     * table (used by the authenticated edit gateway to serve static assets directly without
     * falling through to shadowed stock files).
     */
    const assetRoots = {
      coreWpRoot: null,
      bridgeAssetsDir: path.join(stagedBridgeDir, 'assets'),
      blocksDir: stagedBlocksDir,
      mediaDir: stagedMediaDir,
      themes: Object.create(null),
      plugins: Object.create(null),
    };

    function populateStagedExtensionRoots(themesBaseDir, pluginsBaseDir) {
      for (const themeEntry of themeDiscovery.themes) {
        assetRoots.themes[themeEntry.slug] = path.join(themesBaseDir, themeEntry.slug);
      }
      if (themeDiscovery.activeTheme.isBundledFallback) {
        assetRoots.themes.gutendocs = path.join(themesBaseDir, 'gutendocs');
      }
      for (const plugin of plugins) {
        assetRoots.plugins[plugin.slug] = path.join(pluginsBaseDir, plugin.slug);
      }
    }

    if (baselineMode === 'warm' && warmRestored) {
      stageProjectToStageDirs();
      assetRoots.coreWpRoot = warmRestored.wpRootDir;
      populateStagedExtensionRoots(stagedThemesDir, stagedPluginsDir);
      writeFileSync(
        path.join(ipcDir, 'bridge-config.json'),
        JSON.stringify(bridgeConfig, null, 2),
        { encoding: 'utf8', mode: 0o600 },
      );

      const blueprint = {
        steps: buildBootstrapBlueprintSteps({ singleRequestBootstrap }),
      };
      writeFileSync(blueprintPath, JSON.stringify(blueprint, null, 2), { encoding: 'utf8', mode: 0o600 });

      args = [
        '--import',
        LOOPBACK_GUARD_URL,
        playgroundCliPath,
        'server',
        '--port',
        String(playgroundPort),
        '--site-url',
        effectiveSiteUrl,
        '--wp',
        wpVersionInfo.resolved,
        '--php',
        BASELINE_PHP_VERSION,
        '--workers',
        String(mode === 'build' && workers > 1 ? workers : 1),
        '--verbosity',
        'quiet',
        '--mount-dir-before-install',
        warmRestored.wpRootDir,
        '/wordpress',
        '--mount-dir-before-install',
        warmRestored.dbDir,
        '/gutendocs-db',
        '--define',
        'DB_PATH',
        '/gutendocs-db/site.sqlite',
        '--wordpress-install-mode',
        'do-not-attempt-installing',
        '--mount-dir',
        stagedBridgeDir,
        '/wordpress/wp-content/mu-plugins/gutendocs-bridge',
        '--mount-dir',
        ipcDir,
        '/gutendocs-ipc',
        '--mount-dir',
        stagedBlocksDir,
        '/wordpress/wp-content/mu-plugins/gutendocs-blocks',
        '--mount-dir',
        stagedMediaDir,
        '/wordpress/wp-content/gutendocs-media',
      ];
      for (const themeEntry of readdirSync(stagedThemesDir, { withFileTypes: true })) {
        if (themeEntry.isDirectory()) {
          args.push(
            '--mount-dir',
            path.join(stagedThemesDir, themeEntry.name),
            `/wordpress/wp-content/themes/${themeEntry.name}`,
          );
        }
      }
      for (const plugin of plugins) {
        args.push(
          '--mount-dir',
          path.join(stagedPluginsDir, plugin.slug),
          `/wordpress/wp-content/plugins/${plugin.slug}`,
        );
      }
      args.push('--blueprint', blueprintPath);
    } else if (baselineMode === 'cold-capture') {
      const privateWpRoot = path.join(sessionDir, 'wordpress');
      const privateDbDir = path.join(sessionDir, 'db');
      const captureDir = path.join(sessionDir, 'capture');
      mkdirSync(privateWpRoot, { recursive: true, mode: 0o700 });
      mkdirSync(privateDbDir, { recursive: true, mode: 0o700 });
      mkdirSync(captureDir, { recursive: true, mode: 0o700 });

      assetRoots.coreWpRoot = privateWpRoot;
      assetRoots.bridgeAssetsDir = path.join(
        privateWpRoot,
        'wp-content',
        'mu-plugins',
        'gutendocs-bridge',
        'assets',
      );
      assetRoots.blocksDir = path.join(privateWpRoot, 'wp-content', 'mu-plugins', 'gutendocs-blocks');
      assetRoots.mediaDir = path.join(privateWpRoot, 'wp-content', 'gutendocs-media');
      populateStagedExtensionRoots(
        path.join(privateWpRoot, 'wp-content', 'themes'),
        path.join(privateWpRoot, 'wp-content', 'plugins'),
      );

      const captureNonce = randomBytes(24).toString('hex');
      cpSync(captureHelperSrc, path.join(captureDir, 'baseline-capture.php'));
      writeAtomicJson(path.join(captureDir, 'capture-request.json'), {
        nonce: captureNonce,
        timeoutMs: Math.min(90_000, startupTimeoutMs),
      });

      const coldEnvInfo = buildColdCaptureChildEnv({
        sessionDir,
        cacheDir,
        wpVersion: wpVersionInfo.resolved,
        initialCachedZip: wpVersionInfo.cachedZip,
      });
      childEnv = coldEnvInfo.env;
      effectiveDownloadCacheDir = coldEnvInfo.effectiveCacheDir;
      effectiveInitialCachedZip = coldEnvInfo.effectiveInitialCachedZip;

      // Single-startup cold capture Blueprint:
      // Step 1: pause via private baseline-capture.php (no wp-load.php, zero project mounts)
      // Step 2: define real WP_HOME / WP_SITEURL via define-before-run (eliminating baseline.invalid)
      // Step 3+: write mu-shim + invalidate wp-config OPcache + activate/import
      const blueprint = {
        steps: [
          {
            step: 'runPHP',
            code: `<?php\nrequire '/gutendocs-capture/baseline-capture.php';\n`,
          },
          {
            step: 'defineWpConfigConsts',
            method: 'define-before-run',
            consts: {
              WP_HOME: effectiveSiteUrl,
              WP_SITEURL: effectiveSiteUrl,
            },
          },
          ...buildBootstrapBlueprintSteps({
            singleRequestBootstrap,
            invalidateWpConfigOpcache: true,
            effectiveSiteUrl,
          }),
        ],
      };
      writeFileSync(blueprintPath, JSON.stringify(blueprint, null, 2), { encoding: 'utf8', mode: 0o600 });

      coldCaptureState = {
        privateWpRoot,
        privateDbDir,
        privateDbPath: path.join(privateDbDir, 'site.sqlite'),
        captureDir,
        readyPath: path.join(captureDir, 'capture-ready.json'),
        ackPath: path.join(captureDir, 'capture-ack.json'),
        nonce: captureNonce,
        completed: false,
      };

      // ZERO per-project mounts before capture!
      args = [
        '--import',
        LOOPBACK_GUARD_URL,
        playgroundCliPath,
        'server',
        '--port',
        String(playgroundPort),
        '--site-url',
        'http://baseline.invalid',
        '--wp',
        wpVersionInfo.resolved,
        '--php',
        BASELINE_PHP_VERSION,
        '--workers',
        '1',
        '--verbosity',
        'quiet',
        '--wordpress-install-mode',
        'download-and-install',
        '--mount-dir-before-install',
        privateWpRoot,
        '/wordpress',
        '--mount-dir-before-install',
        privateDbDir,
        '/gutendocs-db',
        '--define',
        'DB_PATH',
        '/gutendocs-db/site.sqlite',
        '--mount-dir',
        ipcDir,
        '/gutendocs-ipc',
        '--mount-dir',
        captureDir,
        '/gutendocs-capture',
        '--blueprint',
        blueprintPath,
      ];
    } else {
      // Disabled or bypassed fallback (exact original uncached download-and-install path)
      stageProjectToStageDirs();
      assetRoots.coreWpRoot = null;
      populateStagedExtensionRoots(stagedThemesDir, stagedPluginsDir);
      writeFileSync(
        path.join(ipcDir, 'bridge-config.json'),
        JSON.stringify(bridgeConfig, null, 2),
        { encoding: 'utf8', mode: 0o600 },
      );

      const blueprint = {
        steps: buildBootstrapBlueprintSteps({ singleRequestBootstrap }),
      };
      writeFileSync(blueprintPath, JSON.stringify(blueprint, null, 2), { encoding: 'utf8', mode: 0o600 });

      args = [
        '--import',
        LOOPBACK_GUARD_URL,
        playgroundCliPath,
        'server',
        '--port',
        String(playgroundPort),
        '--site-url',
        effectiveSiteUrl,
        '--wp',
        wpVersionInfo.resolved,
        '--php',
        BASELINE_PHP_VERSION,
        '--workers',
        '1',
        '--verbosity',
        'quiet',
        '--mount-dir',
        stagedBridgeDir,
        '/wordpress/wp-content/mu-plugins/gutendocs-bridge',
        '--mount-dir',
        ipcDir,
        '/gutendocs-ipc',
        '--mount-dir',
        stagedBlocksDir,
        '/wordpress/wp-content/mu-plugins/gutendocs-blocks',
        '--mount-dir',
        stagedMediaDir,
        '/wordpress/wp-content/gutendocs-media',
      ];
      for (const themeEntry of readdirSync(stagedThemesDir, { withFileTypes: true })) {
        if (themeEntry.isDirectory()) {
          args.push(
            '--mount-dir',
            path.join(stagedThemesDir, themeEntry.name),
            `/wordpress/wp-content/themes/${themeEntry.name}`,
          );
        }
      }
      for (const plugin of plugins) {
        args.push(
          '--mount-dir',
          path.join(stagedPluginsDir, plugin.slug),
          `/wordpress/wp-content/plugins/${plugin.slug}`,
        );
      }
      args.push('--blueprint', blueprintPath);
    }

    // 8. Snapshot cache state and spawn Playground strictly as a child process (shell: false, minimal env)
    if (signal?.aborted) {
      throw createRunnerAbortError(signal.reason);
    }

    // Route child temporary files into private 0700 sessionDir/tmp for deterministic cleanup
    childEnv = {
      ...childEnv,
      TMPDIR: childTmpDir,
      TMP: childTmpDir,
      TEMP: childTmpDir,
    };

    const downloadObserver =
      progress && baselineMode !== 'warm'
        ? createWordPressDownloadObserver({
            version: wpVersionInfo.resolved,
            cacheDir: effectiveDownloadCacheDir,
            initialCachedZip: effectiveInitialCachedZip,
            ...(baselineMode === 'cold-capture'
              ? {
                  postDownloadPhase: {
                    id: 'baseline',
                    label: `Preparing a clean WordPress ${wpVersionInfo.resolved} installation`,
                  },
                }
              : {}),
          })
        : null;

    if (baselineMode === 'warm') {
      progress?.phase?.('launch', `Starting WordPress ${wpVersionInfo.resolved}`);
    } else if (baselineMode === 'cold-capture') {
      progress?.phase?.(
        'baseline',
        `Preparing a clean WordPress ${wpVersionInfo.resolved} installation`,
      );
    } else if (downloadObserver?.didUseCache()) {
      progress?.phase?.('cachedLaunch', `Starting WordPress ${wpVersionInfo.resolved} (cached)`);
    } else {
      progress?.phase?.('launch', `Starting WordPress ${wpVersionInfo.resolved}`);
    }

    const stderrChunks = [];
    const stdoutChunks = [];
    let exitedEarly = null;

    const tSpawnStart = performance.now();
    child = spawnImpl(process.execPath, args, {
      cwd: sessionDir,
      shell: false,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    child.stdout?.on('data', (chunk) => {
      if (stdoutChunks.length < 200) stdoutChunks.push(chunk.toString('utf8'));
    });
    child.stderr?.on('data', (chunk) => {
      if (stderrChunks.length < 200) stderrChunks.push(chunk.toString('utf8'));
    });

    const exitPromise = new Promise((resolve) => {
      child.once('exit', (code, exitSignal) => {
        exitedEarly = { code, signal: exitSignal };
        resolve(exitedEarly);
      });
    });

    // 9. Handle optional cold-capture handshake + wait for bootstrap-status.json + minimal health probe
    const statusPath = path.join(ipcDir, 'bootstrap-status.json');
    const phasePath = path.join(ipcDir, 'bootstrap-phase.json');
    const deadline = Date.now() + startupTimeoutMs;
    const healthProbeUrl = `http://127.0.0.1:${playgroundPort}${HEALTH_PROBE_PATH}`;
    const healthProbeHeaders = {
      'X-Gutendocs-Health-Challenge': healthChallenge,
      ...(proxySecret ? { 'X-Gutendocs-Proxy-Secret': proxySecret } : {}),
    };

    let bootstrapStatus = null;
    let tBootstrapObserved = null;
    let healthVerified = false;
    let healthPhaseEntered = false;
    let observedBridgePhase = null;

    while (Date.now() < deadline) {
      if (signal?.aborted) {
        downloadObserver?.stop();
        throw createRunnerAbortError(signal.reason);
      }

      if (exitedEarly) {
        downloadObserver?.stop();
        const exitDetail =
          exitedEarly.signal !== null && exitedEarly.signal !== undefined
            ? `signal ${exitedEarly.signal}`
            : `exit code ${exitedEarly.code}`;
        const structuredFailure = readBootstrapFailureFromIpc(ipcDir, {
          kind: 'exit',
          detail: exitDetail,
        });
        if (structuredFailure) {
          throw structuredFailure;
        }
        const wasDownloading = Boolean(
          downloadObserver?.wasDownloading() && !observedBridgePhase && !bootstrapStatus,
        );
        const hint = wasDownloading
          ? buildDownloadRetryHint(effectiveRetryCommand, cacheDir, wpVersionInfo.resolved)
          : `Retry "${effectiveRetryCommand}".`;
        throw new PlaygroundRuntimeError(
          wasDownloading
            ? `WordPress ${wpVersionInfo.resolved} download was interrupted (${exitDetail}).`
            : `WordPress ${wpVersionInfo.resolved} exited unexpectedly during startup (${exitDetail}).`,
          {
            stage: 'playground',
            hint,
          },
        );
      }

      // Cold-capture handshake while Playground's sole worker is paused in baseline-capture.php
      if (coldCaptureState && !coldCaptureState.completed) {
        if (existsSync(coldCaptureState.readyPath)) {
          let readyPayload = null;
          try {
            readyPayload = JSON.parse(readFileSync(coldCaptureState.readyPath, 'utf8'));
          } catch {
            // Wait for atomic rename
          }

          if (readyPayload) {
            downloadObserver?.stop();
            const tColdCaptureWorkStart = performance.now();
            try {
              if (
                !readyPayload.ok ||
                readyPayload.nonce !== coldCaptureState.nonce ||
                readyPayload.wpVersion !== wpVersionInfo.resolved ||
                readyPayload.dbPath !== '/gutendocs-db/site.sqlite'
              ) {
                throw new PlaygroundRuntimeError(
                  `Clean baseline capture validation failed (wpVersion=${readyPayload.wpVersion}, dbPath=${readyPayload.dbPath}).`,
                  { stage: 'baseline' },
                );
              }

              // Derive exact stock file manifest ({ size, crc32 } + dirs/themes/plugins) directly
              // from the verified stock <ver>.zip in effectiveDownloadCacheDir (pure Node, <3ms).
              let stockZipManifest = null;
              const stockZipCandidate = path.join(
                effectiveDownloadCacheDir,
                `${wpVersionInfo.resolved}.zip`,
              );
              if (existsSync(stockZipCandidate)) {
                try {
                  stockZipManifest = readStockManifestFromZip(stockZipCandidate);
                } catch (zipErr) {
                  // Synthetic unit-test stub zips (e.g. Buffer.alloc(4096)) fall back only under injected spawnImpl;
                  // real Playground cold captures fail closed on a corrupt stock ZIP!
                  if (spawnImpl === spawn) {
                    throw new PlaygroundRuntimeError(
                      `Failed to inspect stock WordPress archive "${stockZipCandidate}": ${zipErr.message}`,
                      { stage: 'baseline', cause: zipErr },
                    );
                  }
                }
              }

              // Capture, sanitize, and atomically publish baseline cache while worker is paused.
              // On cache-storage errors (e.g. unwritable cache dir / oversized), discard staging and
              // still sanitize a private DB cleanly; on isolation/DB validation errors, abort!
              let sanitizedDbSourcePath = null;
              try {
                const publishRes = stageAndPublishBaseline({
                  cacheBaseDir: resolvedBaselineCacheDir,
                  key: baselineKey,
                  wpVersion: wpVersionInfo.resolved,
                  sourceWpRootDir: coldCaptureState.privateWpRoot,
                  sourceDbPath: coldCaptureState.privateDbPath,
                  stockZipManifest,
                });
                if (publishRes.published && publishRes.sanitizedDbPath) {
                  sanitizedDbSourcePath = publishRes.sanitizedDbPath;
                }
              } catch (cacheErr) {
                const isStorageError =
                  cacheErr?.code === 'ENOSPC' ||
                  cacheErr?.code === 'EDQUOT' ||
                  cacheErr?.code === 'EACCES' ||
                  cacheErr?.code === 'EPERM' ||
                  cacheErr?.code === 'EROFS';
                if (!isStorageError) {
                  throw new PlaygroundRuntimeError(
                    `Baseline capture isolation/DB validation failed: ${cacheErr.message}`,
                    { stage: 'baseline', cause: cacheErr },
                  );
                }
              }

              if (!sanitizedDbSourcePath) {
                // Cache publish was bypassed (storage error/oversized/budget_locked):
                // still verify privateWpRoot hygiene & exact version AND sanitize private DB cleanly!
                verifyWpRootHygiene(coldCaptureState.privateWpRoot, wpVersionInfo.resolved, {
                  stockZipManifest,
                });
                const localSanitizedDb = path.join(sessionDir, 'sanitized-fallback.sqlite');
                captureQuiescentSqliteBackup(coldCaptureState.privateDbPath, localSanitizedDb);
                sanitizeAndVerifyBaselineDb(localSanitizedDb, {
                  allowedStockThemes: stockZipManifest?.themes ?? null,
                });
                sanitizedDbSourcePath = localSanitizedDb;
              }

              // Replace live private DB cleanly from sanitized snapshot (zero sidecars)
              for (const suffix of ['-wal', '-shm', '-journal']) {
                rmSync(`${coldCaptureState.privateDbPath}${suffix}`, { force: true });
              }
              const nextPrivateDbTmp = `${coldCaptureState.privateDbPath}.next`;
              copyFileFiclone(sanitizedDbSourcePath, nextPrivateDbTmp, { mode: 0o600 });
              renameSync(nextPrivateDbTmp, coldCaptureState.privateDbPath);
              chmodSync(coldCaptureState.privateDbPath, 0o600);

              // Patch live private DB (raw home/siteurl + unique unusable admin password) & wp-config.php (fresh 8 salts)
              const tPatchStart = performance.now();
              patchPrivateSqliteDb(coldCaptureState.privateDbPath, effectiveSiteUrl);
              rmSync(path.join(coldCaptureState.privateWpRoot, 'wp-content', 'debug.log'), { force: true });
              rmSync(path.join(coldCaptureState.privateWpRoot, 'wp-content', 'db.php'), { force: true });
              rmSync(path.join(coldCaptureState.privateWpRoot, 'wp-content', 'database'), {
                recursive: true,
                force: true,
              });
              rmSync(path.join(coldCaptureState.privateWpRoot, 'wp-content', 'uploads'), {
                recursive: true,
                force: true,
              });
              patchPrivateWpConfig(coldCaptureState.privateWpRoot);
              patchMs = roundTiming(performance.now() - tPatchStart);
              verifyAndRestoreMs = roundTiming(performance.now() - tColdCaptureWorkStart);

              // Stage project bridge, themes, plugins, blocks, and live writable media AFTER capture
              stageProjectDirectlyIntoPrivateWpRoot(coldCaptureState.privateWpRoot);
              writeFileSync(
                path.join(ipcDir, 'bridge-config.json'),
                JSON.stringify(bridgeConfig, null, 2),
                { encoding: 'utf8', mode: 0o600 },
              );

              // Release cache lock BEFORE resuming Playground
              releaseBaselineLockSafe();
              coldCaptureState.completed = true;
              progress?.phase?.('launch', `Starting WordPress ${wpVersionInfo.resolved}`);

              // Resume Blueprint Step 2 (defineWpConfigConsts -> mu-shim -> activate/import)
              writeAtomicJson(coldCaptureState.ackPath, {
                ok: true,
                nonce: coldCaptureState.nonce,
              });
            } catch (captureErr) {
              try {
                writeAtomicJson(coldCaptureState.ackPath, {
                  ok: false,
                  nonce: coldCaptureState.nonce,
                  error: captureErr?.message || String(captureErr),
                });
              } catch {
                // ignore ack write failure
              }
              releaseBaselineLockSafe();
              throw captureErr;
            }
          }
        } else {
          downloadObserver?.poll(progress);
          await waitInterruptible(20, signal);
          continue;
        }
      }

      if (!bootstrapStatus && existsSync(statusPath)) {
        try {
          bootstrapStatus = JSON.parse(readFileSync(statusPath, 'utf8'));
          tBootstrapObserved = performance.now();
          spawnToBootstrapMs = roundTiming(tBootstrapObserved - tSpawnStart);
        } catch {
          // Wait for atomic rename to complete
        }
      }

      if (!bootstrapStatus) {
        if (progress && existsSync(phasePath)) {
          try {
            const marker = JSON.parse(readFileSync(phasePath, 'utf8'));
            const markerPhase = typeof marker?.phase === 'string' ? marker.phase : null;
            if (markerPhase === 'bootstrap' && observedBridgePhase === null) {
              observedBridgePhase = 'bootstrap';
              downloadObserver?.stop();
              progress.phase?.('bootstrap', `Booting WordPress ${wpVersionInfo.resolved}`);
            } else if (markerPhase === 'import' && observedBridgePhase !== 'import') {
              observedBridgePhase = 'import';
              downloadObserver?.stop();
              progress.phase?.('import', 'Importing docs into WordPress');
            }
          } catch {
            // Wait for atomic rename to complete
          }
        }

        if (!observedBridgePhase) {
          downloadObserver?.poll(progress);
        }
      }

      if (bootstrapStatus) {
        downloadObserver?.stop();
        if (!bootstrapStatus.ok) {
          throw new PlaygroundRuntimeError(
            bootstrapStatus.error || 'WordPress bridge bootstrap failed.',
            {
              stage: bootstrapStatus.stage || 'bootstrap',
              hint: bootstrapStatus.hint || 'Review plugin headers, custom post types, and document frontmatter.',
            },
          );
        }

        if (!healthPhaseEntered) {
          healthPhaseEntered = true;
          progress?.phase?.('health', 'Checking WordPress readiness');
        }

        // Verify loopback HTTP server is accepting requests via zero-WP health-probe.php
        // (with immediate single retry on Playground's initial first-request 302 self-redirect;
        // fail fast on 403, foreign 302, or mismatched probe payload)
        let probeRes;
        try {
          probeRes = await fetchImpl(healthProbeUrl, {
            redirect: 'manual',
            signal,
            headers: healthProbeHeaders,
          });
        } catch {
          if (signal?.aborted) {
            throw createRunnerAbortError(signal.reason);
          }
          // Server still binding
          probeRes = null;
        }

        if (probeRes) {
          if (probeRes.status === 302) {
            const loc = probeRes.headers?.get?.('location') || '';
            await probeRes.body?.cancel?.().catch(() => {});
            if (loc !== HEALTH_PROBE_PATH && loc !== healthProbeUrl) {
              throw new PlaygroundRuntimeError(
                `WordPress readiness probe returned unexpected redirect to "${loc || '<empty>'}".`,
                { stage: 'health', hint: `Retry "${effectiveRetryCommand}".` },
              );
            }
            try {
              probeRes = await fetchImpl(healthProbeUrl, {
                redirect: 'manual',
                signal,
                headers: healthProbeHeaders,
              });
            } catch {
              if (signal?.aborted) {
                throw createRunnerAbortError(signal.reason);
              }
              probeRes = null;
            }
          }
        }

        if (probeRes) {
          if (probeRes.status === 403) {
            await probeRes.body?.cancel?.().catch(() => {});
            throw new PlaygroundRuntimeError(
              'WordPress readiness probe rejected session authentication (HTTP 403).',
              { stage: 'health', hint: `Retry "${effectiveRetryCommand}".` },
            );
          }
          if (probeRes.status === 302) {
            const loc = probeRes.headers?.get?.('location') || '';
            await probeRes.body?.cancel?.().catch(() => {});
            throw new PlaygroundRuntimeError(
              `WordPress readiness probe redirected repeatedly (Location: "${loc || '<empty>'}").`,
              { stage: 'health', hint: `Retry "${effectiveRetryCommand}".` },
            );
          }
          if (probeRes.ok) {
            const cacheControl = String(probeRes.headers?.get?.('cache-control') ?? '').toLowerCase();
            if (!cacheControl.includes('no-store')) {
              await probeRes.body?.cancel?.().catch(() => {});
              throw new PlaygroundRuntimeError(
                `WordPress readiness probe missing Cache-Control: no-store header (got "${cacheControl || '<empty>'}").`,
                { stage: 'health', hint: `Retry "${effectiveRetryCommand}".` },
              );
            }
            const health = await probeRes.json();
            let mismatchReason = null;
            if (health?.ok !== true) {
              mismatchReason = 'readiness probe reported ok=false';
            } else if (health.protocolVersion !== IPC_PROTOCOL_VERSION) {
              mismatchReason = `protocol version mismatch: expected ${IPC_PROTOCOL_VERSION}, got ${health.protocolVersion}`;
            } else if (health.sessionId !== sessionId || health.challenge !== healthChallenge) {
              mismatchReason = 'session or challenge mismatch';
            } else if (health.mode !== mode) {
              mismatchReason = `mode mismatch: expected "${mode}", got "${health.mode}"`;
            } else if (health.wordpressVersion !== wpVersionInfo.resolved) {
              mismatchReason = `WordPress version mismatch: expected "${wpVersionInfo.resolved}", got "${health.wordpressVersion}"`;
            } else if (health.theme !== themeDiscovery.activeTheme.slug) {
              mismatchReason = `active theme mismatch: expected "${themeDiscovery.activeTheme.slug}", got "${health.theme}"`;
            } else if (health.importedCount !== store.documents.length) {
              mismatchReason = `imported document count mismatch: expected ${store.documents.length}, got ${health.importedCount}`;
            }
            if (mismatchReason) {
              throw new PlaygroundRuntimeError(
                `WordPress readiness probe ${mismatchReason}.`,
                { stage: 'health', hint: `Retry "${effectiveRetryCommand}".` },
              );
            }
            healthVerified = true;
            if (tBootstrapObserved !== null) {
              healthMs = roundTiming(performance.now() - tBootstrapObserved);
            }
            break;
          }
          await probeRes.body?.cancel?.().catch(() => {});
        }
      }

      const activePollMs =
        observedBridgePhase || bootstrapStatus || coldCaptureState?.completed
          ? Math.min(pollIntervalMs, 25)
          : pollIntervalMs;
      await waitInterruptible(activePollMs, signal);
    }

    if (signal?.aborted) {
      downloadObserver?.stop();
      throw createRunnerAbortError(signal.reason);
    }

    if (!bootstrapStatus || !healthVerified) {
      downloadObserver?.stop();
      const timeoutLabel = formatTimeoutDuration(startupTimeoutMs);
      const structuredFailure = readBootstrapFailureFromIpc(ipcDir, {
        kind: 'timeout',
        detail: timeoutLabel,
      });
      if (structuredFailure) {
        throw structuredFailure;
      }
      const timedOutDownloading = Boolean(
        downloadObserver?.wasDownloading() && !observedBridgePhase && !bootstrapStatus,
      );
      if (timedOutDownloading) {
        throw new PlaygroundRuntimeError(
          `Timed out downloading WordPress ${wpVersionInfo.resolved} (${timeoutLabel}).`,
          {
            stage: 'playground',
            hint: buildDownloadRetryHint(effectiveRetryCommand, cacheDir, wpVersionInfo.resolved),
          },
        );
      }
      throw new PlaygroundRuntimeError(
        `Timed out waiting for WordPress ${wpVersionInfo.resolved} to ${bootstrapStatus ? 'pass readiness check' : 'start'} (${timeoutLabel}).`,
        {
          stage: 'playground',
          hint: `Retry "${effectiveRetryCommand}".`,
        },
      );
    }

    // 10. Verify strict loopback isolation and bootstrap invariants
    const tLoopbackStart = performance.now();
    await verifyLoopback(playgroundPort);
    loopbackMs = roundTiming(performance.now() - tLoopbackStart);

    if (bootstrapStatus.protocolVersion !== IPC_PROTOCOL_VERSION) {
      throw new PlaygroundRuntimeError(
        `Bridge protocol mismatch: expected ${IPC_PROTOCOL_VERSION}, got ${bootstrapStatus.protocolVersion}.`,
        { stage: 'bootstrap' },
      );
    }
    if (bootstrapStatus.wordpressVersion !== wpVersionInfo.resolved) {
      throw new PlaygroundRuntimeError(
        `WordPress version mismatch: expected "${wpVersionInfo.resolved}", got "${bootstrapStatus.wordpressVersion ?? 'unknown'}".`,
        { stage: 'bootstrap' },
      );
    }
    if (bootstrapStatus.theme !== themeDiscovery.activeTheme.slug) {
      throw new PlaygroundRuntimeError(
        `Active theme mismatch: expected "${themeDiscovery.activeTheme.slug}", got "${bootstrapStatus.theme}".`,
        { stage: 'bootstrap' },
      );
    }
    if (bootstrapStatus.importedCount !== store.documents.length) {
      throw new PlaygroundRuntimeError(
        `Imported document count mismatch: expected ${store.documents.length}, got ${bootstrapStatus.importedCount}.`,
        { stage: 'bootstrap' },
      );
    }

    // Register active stock theme (and stock parent theme of a child theme) in assetRoots.themes
    // so the authenticated edit gateway serves their static assets directly without shadowing project themes.
    registerStockThemeAssetRoots(assetRoots, [
      themeDiscovery.activeTheme.slug,
      bootstrapStatus.template,
    ]);

    const resolvedVersion = bootstrapStatus.wordpressVersion || wpVersionInfo.resolved;
    const readyLabel =
      baselineMode === 'warm'
        ? `WordPress ${resolvedVersion} ready (restored)`
        : downloadObserver?.didUseCache()
          ? `WordPress ${resolvedVersion} ready (cached)`
          : `WordPress ${resolvedVersion} ready`;
    progress?.done?.(readyLabel);

    const timings = {
      mode,
      baselineMode,
      singleRequestBootstrap,
      singleRequestBootstrapReason,
      runtimeIdentityMs,
      lockWaitMs,
      verifyAndRestoreMs,
      restoreStrategy,
      patchMs,
      spawnToBootstrapMs,
      healthMs,
      loopbackMs,
      totalSessionStartMs: roundTiming(performance.now() - tSessionStart),
    };

    const timingDumpPath = process.env.GD37_TIMING_FILE;
    if (typeof timingDumpPath === 'string' && timingDumpPath.trim().length > 0) {
      try {
        mkdirSync(path.dirname(timingDumpPath), { recursive: true });
        writeFileSync(timingDumpPath, `${JSON.stringify(timings, null, 2)}\n`, 'utf8');
      } catch {
        // Opt-in diagnostic dump must never break normal runs
      }
    }

    return {
      sessionId,
      mode,
      baselineMode,
      assetRoots,
      timings,
      playgroundPort,
      playgroundOrigin: `http://127.0.0.1:${playgroundPort}`,
      loginSecret,
      proxySecret,
      wordpressVersion: resolvedVersion,
      requestedWordPressVersion: wpVersionInfo.requested,
      theme: bootstrapStatus.theme,
      plugins: bootstrapStatus.activatedPlugins ?? [],
      importedCount: bootstrapStatus.importedCount,
      homePostId: bootstrapStatus.homePostId ?? null,
      keyToPostId: bootstrapStatus.keyToPostId ?? {},
      warnings,
      ipcDir,
      sessionDir,
      store,
      ipcServer,
      child,
      exitPromise,
      stop: cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
