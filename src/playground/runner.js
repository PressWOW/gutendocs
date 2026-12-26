import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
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
import { emitClientScript } from '../build/client.js';
import { renderSearchSlotHtml } from '../build/html-utils.js';
import { getContentTypes } from '../config/index.js';
import * as content from '../content/index.js';
import { exportBootstrapMetadataSchema } from '../content/metadata.js';
import { DocumentStore, projectDocumentForBridge } from './documents.js';
import { FileIpcServer, IPC_PROTOCOL_VERSION } from './ipc.js';
import { isTailscaleIp, normalizeIp } from './loopback-guard.js';
import { discoverPlugins, discoverThemes, readThemeTemplate } from './plugins.js';
import {
  acquireFileLock,
  ensureModeDatabase,
  ensureProjectWordPressInstall,
  findFreeLoopbackPort,
  getSharedWordPressCacheRoot,
  makeAbortError,
  PlaygroundRuntimeError,
  readLiveLockOwner,
  stopChildGracefully,
  waitInterruptible,
  WP_PHP_VERSION,
} from './wp-install.js';
import {
  createWordPressDownloadObserver,
  getPlaygroundCacheDir,
  resolveWordPressVersion,
  writeAtomicJson,
} from './wp-version.js';

export { createWordPressDownloadObserver, findFreeLoopbackPort, PlaygroundRuntimeError };

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_SRC_DIR = path.resolve(MODULE_DIR, '..');
const LOOPBACK_GUARD_URL = pathToFileURL(path.join(MODULE_DIR, 'loopback-guard.js')).href;
export const HEALTH_PROBE_PATH = '/wp-content/mu-plugins/gutendocs-bridge/health-probe.php';

export function formatUrlHost(host) {
  return typeof host === 'string' && host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

export function resolvePlaygroundCliPath(startDir = MODULE_DIR) {
  let cursor = path.resolve(startDir);
  while (true) {
    const pkgEntry = path.join(cursor, 'node_modules', '@wp-playground', 'cli', 'wp-playground.js');
    if (existsSync(pkgEntry)) {
      return pkgEntry;
    }
    const binEntry = path.join(cursor, 'node_modules', '.bin', 'wp-playground-cli');
    if (existsSync(binEntry)) {
      return binEntry;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  throw new PlaygroundRuntimeError('Could not locate @wp-playground/cli in node_modules.', {
    stage: 'playground',
    hint: 'Run "npm install" so @wp-playground/cli is installed in node_modules.',
  });
}

export function checkPortAvailable(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.listen(port, host, () => server.close(() => resolve(true)));
  });
}

const ALLOWED_CHILD_ENV_KEYS = [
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

export function buildMinimalChildEnv(baseEnv = process.env) {
  const env = { NO_COLOR: '1' };
  for (const key of ALLOWED_CHILD_ENV_KEYS) {
    if (typeof baseEnv[key] === 'string' && baseEnv[key].length > 0) {
      env[key] = baseEnv[key];
    }
  }
  return env;
}

export function detectTailscaleNetwork(interfaces = os.networkInterfaces()) {
  const ips = [];
  for (const entries of Object.values(interfaces)) {
    for (const info of entries ?? []) {
      if (info && !info.internal && info.address && isTailscaleIp(info.address)) {
        ips.push(normalizeIp(info.address));
      }
    }
  }

  let hostName = null;
  let dnsName = null;
  if (ips.length > 0) {
    try {
      const raw = execFileSync('tailscale', ['status', '--json'], {
        encoding: 'utf8',
        timeout: 1500,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const parsed = JSON.parse(raw);
      if (typeof parsed?.Self?.HostName === 'string' && parsed.Self.HostName.trim()) {
        hostName = parsed.Self.HostName.trim().toLowerCase();
      }
      if (typeof parsed?.Self?.DNSName === 'string' && parsed.Self.DNSName.trim()) {
        dnsName = parsed.Self.DNSName.trim().replace(/\.$/, '').toLowerCase();
      }
    } catch {
      // Optional hostname enrichment
    }
  }
  return {
    ips: [...new Set(ips)],
    hostName,
    dnsName,
  };
}

export function resolveListenerPolicy({
  host = '127.0.0.1',
  mode = 'edit',
  interfaces = os.networkInterfaces(),
}) {
  const trimmed = String(host || '127.0.0.1').trim();
  const lower = trimmed.toLowerCase();
  const isLoopback = lower === '127.0.0.1' || lower === 'localhost' || lower === '::1';

  if (mode === 'build' && !isLoopback) {
    throw new PlaygroundRuntimeError('Build mode is restricted to loopback addresses.', {
      stage: 'security',
    });
  }
  if (isLoopback) {
    return {
      accessMode: 'loopback',
      listenHost: lower === '::1' ? '::1' : '127.0.0.1',
      allowTailscale: false,
      allowedLocalIps: [],
      allowedHosts: ['127.0.0.1', 'localhost', '::1'],
      networkHost: null,
    };
  }

  const ts = detectTailscaleNetwork(interfaces);
  if (ts.ips.length === 0) {
    throw new PlaygroundRuntimeError(
      `Cannot enable private network access for --host "${trimmed}": no local Tailscale interface found.`,
      {
        stage: 'security',
        hint: 'Connect Tailscale on this machine, or omit --host to bind strictly to 127.0.0.1.',
      },
    );
  }

  const isWildcard = lower === '0.0.0.0' || lower === '::';
  const normalizedHost = normalizeIp(lower);
  const matchesTailscale =
    isWildcard ||
    ts.ips.includes(normalizedHost) ||
    lower === ts.hostName ||
    lower === ts.dnsName;
  if (!matchesTailscale) {
    throw new PlaygroundRuntimeError(
      `Refusing to bind edit server to non-Tailscale host "${trimmed}".`,
      {
        stage: 'security',
        hint: `Use 127.0.0.1 for local-only editing, or --host 0.0.0.0 / ${ts.hostName || ts.ips[0]} for private Tailscale access.`,
      },
    );
  }

  const allowedHosts = ['127.0.0.1', 'localhost', '::1', ...ts.ips];
  if (ts.hostName) {
    allowedHosts.push(ts.hostName);
  }
  if (ts.dnsName) {
    allowedHosts.push(ts.dnsName);
  }

  const listenHost = !isWildcard && ts.ips.includes(normalizedHost) ? normalizedHost : '0.0.0.0';
  return {
    accessMode: 'private',
    listenHost,
    allowTailscale: true,
    allowedLocalIps: ts.ips,
    allowedHosts: [...new Set(allowedHosts)],
    networkHost: ts.hostName || ts.ips[0],
  };
}

export function buildExtensionMounts({
  bridgeDir,
  themeDiscovery,
  plugins,
  blocks,
  stageDir,
  coreDir = null,
}) {
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true, mode: 0o700 });

  const stagedBlocksDir = path.join(stageDir, 'blocks');
  const stagedThemesDir = path.join(stageDir, 'themes');
  const stagedPluginsDir = path.join(stageDir, 'plugins');
  for (const dir of [stagedBlocksDir, stagedThemesDir, stagedPluginsDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  writeFileSync(path.join(stagedThemesDir, 'index.php'), "<?php\n// Silence is golden.\n", 'utf8');
  writeFileSync(path.join(stagedPluginsDir, 'index.php'), "<?php\n// Silence is golden.\n", 'utf8');
  if (blocks.length > 0) {
    stageLightweightBlocks(blocks, stagedBlocksDir);
  }

  // Isolate themes/ and plugins/ per session so mounting project extensions never
  // creates empty mountpoint directories inside a shared read-only WordPress coreDir.
  // Mount only stock core themes that are actually selected or referenced as a parent Template.
  const overrideThemeSlugs = new Set(themeDiscovery.themes.map((t) => t.slug.toLowerCase()));
  const stockThemeMounts = [];
  if (coreDir) {
    const candidateSlugs = [
      themeDiscovery.activeTheme?.slug,
      ...themeDiscovery.themes.map((t) => readThemeTemplate(t.dirPath)),
    ].filter((slug) => slug && !overrideThemeSlugs.has(slug.toLowerCase()));

    if (candidateSlugs.length > 0) {
      const coreThemesDir = path.join(coreDir, 'wp-content', 'themes');
      const coreDirNames = statSync(coreThemesDir, { throwIfNoEntry: false })?.isDirectory()
        ? new Set(
            readdirSync(coreThemesDir, { withFileTypes: true })
              .filter((e) => !e.name.startsWith('.') && e.isDirectory())
              .map((e) => e.name),
          )
        : null;

      const mounted = new Set();
      for (let i = 0; coreDirNames && i < candidateSlugs.length; i += 1) {
        const slug = candidateSlugs[i];
        if (mounted.has(slug) || overrideThemeSlugs.has(slug.toLowerCase()) || !coreDirNames.has(slug)) {
          continue;
        }
        const themeDir = path.join(coreThemesDir, slug);
        if (!statSync(path.join(themeDir, 'style.css'), { throwIfNoEntry: false })?.isFile()) {
          continue;
        }
        mounted.add(slug);
        stockThemeMounts.push({ hostDir: themeDir, vfsDir: `/wordpress/wp-content/themes/${slug}` });
        const parent = readThemeTemplate(themeDir);
        if (parent) {
          candidateSlugs.push(parent);
        }
      }
    }
  }

  return [
    { hostDir: bridgeDir, vfsDir: '/wordpress/wp-content/mu-plugins/gutendocs-bridge' },
    { hostDir: stagedBlocksDir, vfsDir: '/wordpress/wp-content/mu-plugins/gutendocs-blocks' },
    { hostDir: stagedThemesDir, vfsDir: '/wordpress/wp-content/themes' },
    ...stockThemeMounts,
    ...themeDiscovery.themes.map((t) => ({
      hostDir: t.dirPath,
      vfsDir: `/wordpress/wp-content/themes/${t.slug}`,
    })),
    { hostDir: stagedPluginsDir, vfsDir: '/wordpress/wp-content/plugins' },
    ...plugins.map((p) => ({
      hostDir: p.dirPath,
      vfsDir: `/wordpress/wp-content/plugins/${p.slug}`,
    })),
  ];
}

export function readBootstrapFailureFromIpc(ipcDir, { kind, detail }) {
  const readJson = (name) => {
    const filePath = path.join(ipcDir, name);
    if (!existsSync(filePath)) return null;
    try {
      return JSON.parse(readFileSync(filePath, 'utf8'));
    } catch {
      return null;
    }
  };

  const status = readJson('bootstrap-status.json');
  if (status?.ok === false) {
    return new PlaygroundRuntimeError(status.error || 'WordPress bridge bootstrap failed.', {
      stage: status.stage || 'bootstrap',
      hint: status.hint || 'Review plugin headers, custom post types, and document frontmatter.',
    });
  }

  const marker = readJson('bootstrap-activating.json');
  const stage = marker?.stage === 'themes' || marker?.stage === 'plugins' ? marker.stage : null;
  const target = typeof marker?.target === 'string' && marker.target.trim() ? marker.target.trim() : null;
  if (stage && target) {
    const label = stage === 'themes' ? 'theme' : 'plugin';
    const message =
      kind === 'timeout'
        ? `Timed out while activating ${label} "${target}" (${detail}).`
        : `Failed to activate ${label} "${target}": WordPress exited unexpectedly (${detail}).`;
    return new PlaygroundRuntimeError(message, {
      stage,
      hint: `Inspect ${label} "${target}" for fatal errors or abrupt exit calls.`,
    });
  }
  return null;
}

function collectBlockEntries(blockRegistry) {
  const used = new Map();
  const entries = [];
  for (const block of blockRegistry.blocks.values()) {
    const baseSlug = block.slug || path.basename(block.directory);
    const stagedSlug = used.has(baseSlug.toLowerCase()) ? block.name.replace('/', '--') : baseSlug;
    const key = stagedSlug.toLowerCase();
    if (used.has(key)) {
      throw new PlaygroundRuntimeError(
        `Block staging slug collision "${stagedSlug}" between "${used.get(key).name}" and "${block.name}".`,
        { stage: 'staging', path: block.directory },
      );
    }
    used.set(key, block);
    entries.push({
      slug: stagedSlug,
      name: block.name,
      dirPath: block.directory,
      metadata: block.metadata,
    });
  }
  return entries;
}

function createEditIpcHandler(store, config, mode) {
  const ops = {
    ping: () => ({
      status: 'ok',
      currentHash: null,
      mode,
      protocolVersion: IPC_PROTOCOL_VERSION,
      documentCount: store.documents.length,
    }),
    check: (env, p) =>
      store.check({
        key: env.key,
        baseHash: env.baseHash ?? null,
        includeDocument: Boolean(p.includeDocument),
        includeDocumentOnChange: Boolean(p.includeDocumentOnChange),
        includeAncestors: Boolean(p.includeAncestors),
      }),
    reconcile: (_env, p) =>
      store.reconcile({ type: p.type ?? null, folder: p.folder ?? null, known: p.known ?? {} }),
    reorder: (env, p) =>
      store.reorder({
        key: env.key,
        baseHash: env.baseHash,
        type: p.type,
        position: p.position,
        targetKey: p.targetKey,
        known: p.known,
      }),
    save: (env, p) =>
      store.save({
        key: env.key,
        newKey: p.newKey ?? null,
        baseHash: env.baseHash ?? null,
        metadata: p.metadata ?? {},
        postContent: p.postContent ?? '',
        hasOverrides: Object.prototype.hasOwnProperty.call(p, 'overrides'),
        overrides: p.overrides,
        hasFeaturedImage: Object.prototype.hasOwnProperty.call(p, 'featuredImage'),
        featuredImage: p.featuredImage,
        hasCustomMeta: Object.prototype.hasOwnProperty.call(p, 'customMeta'),
        customMeta: p.customMeta,
      }),
    delete: (env) => store.delete({ key: env.key, baseHash: env.baseHash ?? null }),
    media: (env, p) =>
      store.stageMedia({ ownerKey: env.key ?? null, filename: p.filename ?? '', base64Data: p.base64Data ?? '' }),
    recover: (env, p) =>
      store.saveRecoveryCopy({
        key: env.key,
        baseHash: env.baseHash ?? null,
        metadata: p.metadata ?? {},
        postContent: p.postContent ?? '',
      }),
    'save-theme': (_env, p) =>
      store.saveThemeFiles({
        files: p.files ?? [],
        themeSlug: p.themeSlug ?? config.theme,
        settings: p.settings ?? null,
      }),
  };

  return async (env) => {
    const fn = ops[env.operation];
    if (!fn) {
      return { status: 'invalid', currentHash: null, message: `Unknown IPC operation "${env.operation}".` };
    }
    return fn(env, env.payload ?? {});
  };
}

export async function startPlaygroundSession({
  config,
  documents = null,
  blockRegistry = null,
  mode = 'edit',
  includeDrafts = mode === 'edit',
  host = '127.0.0.1',
  port = 0,
  workers = 1,
  siteUrl = null,
  progress = null,
  signal = undefined,
  retryCommand = null,
  wpVersionFetcher = globalThis.fetch,
  startupTimeoutMs = 120_000,
  bridgeDir = path.join(REPO_SRC_DIR, 'wp-bridge'),
  bundledThemeDir = fileURLToPath(new URL('../theme/', import.meta.url)),
  cacheDir = getPlaygroundCacheDir(),
  sharedCacheRoot = getSharedWordPressCacheRoot(),
  playgroundCliPath: injectedCliPath = null,
  spawnImpl = spawn,
  fetchImpl = globalThis.fetch,
  pollIntervalMs = 100,
  interfaces = os.networkInterfaces(),
  listenerPolicy: preResolvedListenerPolicy = null,
}) {
  if (mode !== 'edit' && mode !== 'build') {
    throw new PlaygroundRuntimeError(`Unsupported session mode "${mode}".`);
  }
  if (!Number.isInteger(workers) || workers < 1) {
    throw new PlaygroundRuntimeError(`Invalid workers count "${workers}".`);
  }
  if (signal?.aborted) {
    throw makeAbortError('WordPress Playground startup aborted.', 'playground', signal.reason);
  }

  const listenerPolicy = preResolvedListenerPolicy ?? resolveListenerPolicy({ host, mode, interfaces });
  const effectiveRetry = retryCommand || (mode === 'edit' ? 'gutendocs edit' : 'gutendocs build');
  const playgroundCliPath = injectedCliPath ?? resolvePlaygroundCliPath();
  if (!existsSync(path.join(bridgeDir, 'gutendocs-bridge.php'))) {
    throw new PlaygroundRuntimeError('Missing WordPress bridge mu-plugin in src/wp-bridge/.', {
      stage: 'staging',
      path: bridgeDir,
    });
  }

  const resolvedBlockRegistry =
    blockRegistry ?? discoverBlockRegistry({ blocks: config.paths.blocks });
  const parseOptions = {
    directives: resolvedBlockRegistry.directives,
    fencedCode: resolvedBlockRegistry.fencedCode,
  };
  const plugins = discoverPlugins(config.paths.plugins);
  const themeDiscovery = discoverThemes({
    projectThemesDir: config.paths.themes,
    bundledThemeDir,
    selectedTheme: config.theme,
  });
  const blocks = collectBlockEntries(resolvedBlockRegistry);
  const resolvedDocs = Array.isArray(documents)
    ? documents
    : content.scanProjectDocuments(config, content, {
        includeDrafts,
        parseOptions,
        collectErrors: false,
      }).documents;

  const wordpressStorage = config.wordpressStorage ?? 'shared';
  const wpVersionInfo = await resolveWordPressVersion(config.wordpress, {
    fetchImpl: wpVersionFetcher,
    cacheDir,
    installedVersionsDir: wordpressStorage === 'shared' ? sharedCacheRoot : null,
    progress,
    signal,
  });
  if (signal?.aborted) {
    throw makeAbortError('WordPress Playground startup aborted.', 'playground', signal.reason);
  }

  const baseChildEnv = buildMinimalChildEnv();
  const { layout, installed } = await ensureProjectWordPressInstall({
    projectRoot: config.projectRoot,
    wpVersion: wpVersionInfo.resolved,
    storage: wordpressStorage,
    sharedCacheRoot,
    playgroundCliPath,
    childEnv: baseChildEnv,
    cacheDir,
    cachedZip: wpVersionInfo.cachedZip,
    progress,
    onInspect: (check) =>
      progress?.start?.(
        'wordpress',
        check.valid
          ? `Starting WordPress ${wpVersionInfo.resolved}`
          : `Installing WordPress ${wpVersionInfo.resolved}`,
      ),
    signal,
    startupTimeoutMs,
    spawnImpl,
  });

  const lockPath = mode === 'edit' ? layout.editLockPath : layout.buildLockPath;
  const modeLock = await acquireFileLock(lockPath, {
    timeoutMs: mode === 'edit' ? 200 : startupTimeoutMs,
    signal,
    purpose: mode,
  });

  const sessionId = randomBytes(16).toString('hex');
  const healthChallenge = randomBytes(24).toString('hex');
  const sessionDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-run-'));
  chmodSync(sessionDir, 0o700);
  const stageDir = path.join(sessionDir, 'stage');
  const ipcDir = path.join(sessionDir, 'ipc');
  const uploadsDir = path.join(sessionDir, 'uploads');
  const childTmpDir = path.join(sessionDir, 'tmp');
  for (const dir of [ipcDir, uploadsDir, childTmpDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  let child = null;
  let ipcServer = null;
  let store = null;
  let stopped = false;

  async function cleanup() {
    if (stopped) {
      return;
    }
    stopped = true;
    await store?.drain?.().catch(() => {});
    if (ipcServer) {
      await ipcServer.stop();
      ipcServer = null;
    }
    await stopChildGracefully(child);
    child = null;
    modeLock.release();
    rmSync(sessionDir, { recursive: true, force: true });
  }

  try {
    const { dbDir } = ensureModeDatabase(layout, mode, { wpVersion: wpVersionInfo.resolved });
    const playgroundPort =
      port > 0 ? port : await findFreeLoopbackPort(listenerPolicy.listenHost);
    const localOriginHost =
      listenerPolicy.listenHost === '0.0.0.0'
        ? '127.0.0.1'
        : listenerPolicy.listenHost === '::'
          ? '::1'
          : listenerPolicy.listenHost;
    const playgroundOrigin = `http://${formatUrlHost(localOriginHost)}:${playgroundPort}`;
    const effectiveSiteUrl = siteUrl ?? playgroundOrigin;
    const networkOrigin = listenerPolicy.networkHost
      ? `http://${formatUrlHost(listenerPolicy.networkHost)}:${playgroundPort}`
      : null;

    const warnings = [];
    const seenWarnings = new Set();
    const recordWarning = (warning) => {
      const key = `${warning.blockName}\0${warning.kind}`;
      if (!seenWarnings.has(key)) {
        seenWarnings.add(key);
        warnings.push(warning.message);
      }
    };

    let bridgeDocuments;
    if (mode === 'edit') {
      store = new DocumentStore({
        config,
        initialDocuments: resolvedDocs,
        parseOptions,
        bundledThemeDir,
        coreThemesDir: path.join(layout.coreDir, 'wp-content', 'themes'),
      });
      store.initialize();
      bridgeDocuments = store.projectBootstrapDocumentsForEdit();
      ipcServer = new FileIpcServer({
        ipcDir,
        sessionId,
        handler: createEditIpcHandler(store, config, mode),
      });
      ipcServer.start();
    } else {
      const docsDir = config.paths?.docs ?? null;
      bridgeDocuments = resolvedDocs.map((doc) => {
        const rawPostContent =
          typeof doc._cachedPostContent === 'string'
            ? doc._cachedPostContent
            : doc.parsedDocument?.tree
              ? buildPostContent(doc.parsedDocument, {
                  blocks: resolvedBlockRegistry.blocks,
                  documentPath: doc.relPath,
                  onWarning: recordWarning,
                })
              : doc.postContent;
        const docAbsPath = doc.absPath ?? (docsDir && doc.relPath ? path.resolve(docsDir, doc.relPath) : null);
        return projectDocumentForBridge(doc, { docsDir, rawPostContent, docAbsPath, stripComments: true });
      });
    }

    let localFrontend = null;
    let clientAssetsDir = null;
    if (mode === 'edit') {
      const clientAsset = emitClientScript(sessionDir, { localFrontend: true });
      clientAssetsDir = path.join(sessionDir, 'assets');
      localFrontend = {
        searchHtml: renderSearchSlotHtml({ native: true }),
        client: path.basename(clientAsset.relPath),
      };
    }

    const bridgeConfig = {
      protocolVersion: IPC_PROTOCOL_VERSION,
      sessionId,
      healthChallenge,
      mode,
      includeDrafts: Boolean(includeDrafts),
      siteUrl: effectiveSiteUrl,
      title: config.title,
      tagline: config.tagline ?? '',
      logo: config.logo ?? null,
      theme: themeDiscovery.activeTheme.slug,
      wordpressVersion: wpVersionInfo.resolved,
      ipcDir: '/gutendocs-ipc',
      blocksDir: '/wordpress/wp-content/mu-plugins/gutendocs-blocks',
      mediaBasePath: '/wp-content/gutendocs-media',
      ...(localFrontend ? { localFrontend } : {}),
      metadataFields: exportBootstrapMetadataSchema(),
      contentTypes: getContentTypes(config).map((ct) => ({
        folder: ct.folder,
        type: ct.type,
        label: ct.label,
        hierarchical: ct.hierarchical,
        builtin: ct.builtin,
      })),
      plugins: plugins.map(({ slug, name, pluginFile }) => ({ slug, name, pluginFile })),
      blocks: blocks.map(({ slug, name }) => {
        const entry = { slug, name };
        if (mode === 'edit') {
          const renderPlan = resolvedBlockRegistry.blocks.get(name)?.renderPlan ?? null;
          if (renderPlan) {
            entry.renderPlan = renderPlan;
          }
        }
        return entry;
      }),
    };
    writeFileSync(path.join(ipcDir, 'bridge-config.json'), JSON.stringify(bridgeConfig), {
      encoding: 'utf8',
      mode: 0o600,
    });
    writeFileSync(path.join(ipcDir, 'bootstrap-documents.json'), JSON.stringify(bridgeDocuments), {
      encoding: 'utf8',
      mode: 0o600,
    });

    const activeThemeDir = themeDiscovery.activeTheme?.dirPath;
    const singleBootstrap =
      plugins.length === 0 &&
      Boolean(activeThemeDir) &&
      !existsSync(path.join(activeThemeDir, 'functions.php')) &&
      !readThemeTemplate(activeThemeDir);
    const runPhp = (code) => ({ step: 'runPHP', code: `<?php\nrequire_once '/wordpress/wp-load.php';\n${code}\n` });
    const blueprintSteps = singleBootstrap
      ? [runPhp('gutendocs_bootstrap_activate();\ngutendocs_bootstrap_import();')]
      : [runPhp('gutendocs_bootstrap_activate();'), runPhp('gutendocs_bootstrap_import();')];
    const blueprintPath = path.join(sessionDir, 'blueprint.json');
    writeFileSync(blueprintPath, JSON.stringify({ steps: blueprintSteps }), {
      encoding: 'utf8',
      mode: 0o600,
    });

    const extensionMounts = buildExtensionMounts({
      bridgeDir,
      themeDiscovery,
      plugins,
      blocks,
      stageDir,
      coreDir: layout.coreDir,
    });
    if (clientAssetsDir) {
      extensionMounts.push({
        hostDir: clientAssetsDir,
        vfsDir: '/wordpress/wp-content/gutendocs-client',
      });
    }
    const workerCount = mode === 'build' && workers > 1 ? workers : 1;
    const args = [
      '--import', LOOPBACK_GUARD_URL,
      playgroundCliPath,
      'server',
      '--port', String(playgroundPort),
      '--site-url', effectiveSiteUrl,
      '--wp', wpVersionInfo.resolved,
      '--php', WP_PHP_VERSION,
      '--workers', String(workerCount),
      '--verbosity', 'quiet',
      '--wordpress-install-mode', 'do-not-attempt-installing',
      '--mount-dir-before-install', layout.coreDir, '/wordpress',
      '--mount-dir-before-install', dbDir, '/gutendocs-db',
      '--define', 'DB_PATH', '/gutendocs-db/site.sqlite',
      ...(mode === 'build'
        ? ['--define', 'WP_HOME', effectiveSiteUrl, '--define', 'WP_SITEURL', effectiveSiteUrl]
        : []),
      '--define', 'DISALLOW_FILE_MODS', 'true',
      '--define', 'DISALLOW_FILE_EDIT', 'true',
      '--define', 'DISABLE_WP_CRON', 'true',
      '--define-bool', 'WP_POST_REVISIONS', 'false',
      '--mount-dir', ipcDir, '/gutendocs-ipc',
      '--mount-dir', uploadsDir, '/wordpress/wp-content/uploads',
      ...extensionMounts.flatMap((m) => ['--mount-dir', m.hostDir, m.vfsDir]),
      '--blueprint', blueprintPath,
    ];

    const childEnv = {
      ...baseChildEnv,
      TMPDIR: childTmpDir,
      TMP: childTmpDir,
      TEMP: childTmpDir,
      GUTENDOCS_GUARD_ACTIVE: '1',
      GUTENDOCS_LISTEN_HOST: listenerPolicy.listenHost,
      GUTENDOCS_ALLOW_TAILSCALE: listenerPolicy.allowTailscale ? '1' : '0',
      GUTENDOCS_ALLOWED_LOCAL_IPS: listenerPolicy.allowedLocalIps.join(','),
      GUTENDOCS_ALLOWED_HOSTS: listenerPolicy.allowedHosts.join(','),
    };
    if (config.paths?.docs && existsSync(config.paths.docs)) {
      childEnv.GUTENDOCS_MEDIA_DOCS_DIR = realpathSync(config.paths.docs);
      if (mode === 'edit') {
        childEnv.GUTENDOCS_WATCH_DOCS = '1';
      }
    }

    progress?.phase?.('launch', `Starting WordPress ${wpVersionInfo.resolved}`);

    let exitedEarly = null;
    child = spawnImpl(process.execPath, args, {
      cwd: sessionDir,
      shell: false,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.resume?.();
    child.stderr?.resume?.();
    const exitPromise = new Promise((resolve) => {
      child.once('exit', (code, sig) => {
        exitedEarly = { code, signal: sig };
        resolve(exitedEarly);
      });
    });

    const statusPath = path.join(ipcDir, 'bootstrap-status.json');
    const healthProbeUrl = `${playgroundOrigin}${HEALTH_PROBE_PATH}`;
    const probeHeaders = { 'X-Gutendocs-Health-Challenge': healthChallenge };
    const deadline = Date.now() + startupTimeoutMs;
    let bootstrapStatus = null;
    let healthVerified = false;

    while (Date.now() < deadline) {
      if (signal?.aborted) {
        throw makeAbortError('WordPress Playground startup aborted.', 'playground', signal.reason);
      }
      if (exitedEarly) {
        const detail = exitedEarly.signal
          ? `signal ${exitedEarly.signal}`
          : `exit code ${exitedEarly.code}`;
        throw (
          readBootstrapFailureFromIpc(ipcDir, { kind: 'exit', detail }) ??
          new PlaygroundRuntimeError(
            `WordPress ${wpVersionInfo.resolved} exited unexpectedly during startup (${detail}).`,
            { stage: 'playground', hint: `Retry "${effectiveRetry}".` },
          )
        );
      }
      if (!bootstrapStatus && existsSync(statusPath)) {
        try {
          bootstrapStatus = JSON.parse(readFileSync(statusPath, 'utf8'));
        } catch {
          // Wait for atomic rename to complete
        }
      }
      if (bootstrapStatus) {
        if (!bootstrapStatus.ok) {
          throw new PlaygroundRuntimeError(
            bootstrapStatus.error || 'WordPress bridge bootstrap failed.',
            {
              stage: bootstrapStatus.stage || 'bootstrap',
              hint:
                bootstrapStatus.hint ||
                'Review plugin headers, custom post types, and document frontmatter.',
            },
          );
        }
        let probeRes = null;
        try {
          probeRes = await fetchImpl(healthProbeUrl, {
            redirect: 'manual',
            signal,
            headers: probeHeaders,
          });
          if (probeRes?.status === 302) {
            await probeRes.body?.cancel?.().catch(() => {});
            probeRes = await fetchImpl(healthProbeUrl, {
              redirect: 'manual',
              signal,
              headers: probeHeaders,
            });
          }
        } catch {
          if (signal?.aborted) {
            throw makeAbortError(
              'WordPress Playground startup aborted.',
              'playground',
              signal.reason,
            );
          }
          probeRes = null;
        }
        if (probeRes?.ok) {
          const health = await probeRes.json();
          const validHealth =
            health?.ok === true &&
            health.sessionId === sessionId &&
            health.challenge === healthChallenge &&
            health.mode === mode;
          if (validHealth) {
            healthVerified = true;
            break;
          }
          throw new PlaygroundRuntimeError(
            'WordPress readiness probe returned mismatched session metadata.',
            { stage: 'health' },
          );
        }
        await probeRes?.body?.cancel?.().catch(() => {});
      }
      await waitInterruptible(bootstrapStatus ? 25 : pollIntervalMs, signal);
    }

    if (!bootstrapStatus || !healthVerified) {
      const timeoutDetail = `${Math.round(startupTimeoutMs / 1000)}s`;
      throw (
        readBootstrapFailureFromIpc(ipcDir, { kind: 'timeout', detail: timeoutDetail }) ??
        new PlaygroundRuntimeError(
          `Timed out waiting for WordPress ${wpVersionInfo.resolved} to start.`,
          { stage: 'playground', hint: `Retry "${effectiveRetry}".` },
        )
      );
    }

    const expectedCount = mode === 'edit' ? store.documents.length : bridgeDocuments.length;
    if (bootstrapStatus.importedCount !== expectedCount) {
      throw new PlaygroundRuntimeError(
        `Imported document count mismatch: expected ${expectedCount}, got ${bootstrapStatus.importedCount}.`,
        { stage: 'bootstrap' },
      );
    }

    const wordpressVersion = bootstrapStatus.wordpressVersion || wpVersionInfo.resolved;
    if (mode === 'edit') {
      const lockOwner = readLiveLockOwner(layout.editLockPath);
      if (lockOwner) {
        writeAtomicJson(layout.editLockPath, {
          ...lockOwner,
          projectRoot: realpathSync(config.projectRoot),
          sessionId,
          healthChallenge,
          accessMode: listenerPolicy.accessMode,
          listenHost: listenerPolicy.listenHost,
          port: playgroundPort,
          localOrigin: playgroundOrigin,
          networkOrigin,
          wordpressVersion,
          importedCount: bootstrapStatus.importedCount,
        });
      }
    }

    progress?.done?.(
      `WordPress ${wpVersionInfo.resolved} ready${installed ? '' : ' (reused)'}`,
    );

    return {
      sessionId,
      healthChallenge,
      mode,
      installed,
      accessMode: listenerPolicy.accessMode,
      listenHost: listenerPolicy.listenHost,
      playgroundPort,
      playgroundOrigin,
      networkOrigin,
      wordpressVersion,
      theme: bootstrapStatus.theme,
      plugins: bootstrapStatus.activatedPlugins ?? [],
      importedCount: bootstrapStatus.importedCount,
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
