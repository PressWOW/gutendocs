import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildPostContent, discoverBlocks as discoverBlockRegistry } from '../blocks/index.js';
import { getContentTypes } from '../config/index.js';
import { exportBootstrapMetadataSchema } from '../content/metadata.js';
import { DocumentStore } from './documents.js';
import { loadContentAdapter } from './fallback-content.js';
import { FileIpcServer, IPC_PROTOCOL_VERSION } from './ipc.js';
import { discoverPlugins, discoverThemes } from './plugins.js';
import { resolveWordPressVersion } from './wp-version.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_SRC_DIR = path.resolve(MODULE_DIR, '..');
const LOOPBACK_GUARD_URL = pathToFileURL(path.join(MODULE_DIR, 'loopback-guard.js')).href;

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
    const binCandidate = path.join(cursor, 'node_modules', '.bin', 'wp-playground-cli');
    if (existsSync(binCandidate)) {
      return binCandidate;
    }
    const pkgEntry = path.join(cursor, 'node_modules', '@wp-playground', 'cli', 'wp-playground.js');
    if (existsSync(pkgEntry)) {
      return pkgEntry;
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
    `<!-- wp:group {"tagName":"main","layout":{"type":"constrained"}} -->\n<main class="wp-block-group"><!-- wp:post-title {"level":1} /--><!-- wp:post-content /--></main>\n<!-- /wp-group -->\n`,
    'utf8',
  );
  // Keep siteTitle referenced to avoid unused arg lint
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
 * Verify that `127.0.0.1:port` is accepting connections AND that any non-loopback local IPv4 address
 * refuses connections on that port (proving Playground is isolated to loopback).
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

  // 2. Confirm non-loopback local IPv4 interfaces refuse connections on the Playground port
  const interfaces = os.networkInterfaces();
  const nonLoopbackIps = [];
  for (const entries of Object.values(interfaces)) {
    for (const info of entries ?? []) {
      if (info.family === 'IPv4' && !info.internal && info.address && info.address !== '127.0.0.1') {
        nonLoopbackIps.push(info.address);
      }
    }
  }

  for (const ip of nonLoopbackIps.slice(0, 2)) {
    const reachableExternally = await new Promise((resolve) => {
      const sock = net.connect({ host: ip, port }, () => {
        sock.destroy();
        resolve(true);
      });
      sock.setTimeout(500, () => {
        sock.destroy();
        resolve(false);
      });
      sock.on('error', () => {
        resolve(false);
      });
    });

    if (reachableExternally) {
      throw new PlaygroundRuntimeError(
        `Security isolation check failed: Playground listener on port ${port} accepted a connection on non-loopback interface ${ip}.`,
        {
          stage: 'security',
          hint: 'Playground must bind strictly to 127.0.0.1 behind the Node gateway.',
        },
      );
    }
  }
}

/**
 * Start a fresh, isolated WordPress Playground subprocess with staged bridge, theme, plugins, blocks,
 * media, deterministic SQLite import, and private mounted file IPC.
 *
 * @param {{
 *   config: object,
 *   mode?: 'edit'|'build',
 *   includeDrafts?: boolean,
 *   siteUrl?: string,
 *   contentAdapter?: object,
 *   wpVersionFetcher?: typeof fetch,
 *   startupTimeoutMs?: number,
 *   bridgeDir?: string,
 *   bundledThemeDir?: string,
 *   bundledBlocksDir?: string,
 * }} options
 */
export async function startPlaygroundSession({
  config,
  mode = 'edit',
  includeDrafts = mode === 'edit',
  siteUrl = null,
  contentAdapter: injectedContentAdapter = null,
  wpVersionFetcher = globalThis.fetch,
  startupTimeoutMs = 120_000,
  bridgeDir = path.join(REPO_SRC_DIR, 'wp-bridge'),
  bundledThemeDir = path.join(REPO_SRC_DIR, 'theme'),
  bundledBlocksDir = path.join(REPO_SRC_DIR, 'blocks'),
}) {
  if (mode !== 'edit' && mode !== 'build') {
    throw new PlaygroundRuntimeError(`Unsupported session mode "${mode}".`);
  }

  const playgroundCliPath = resolvePlaygroundCliPath();
  const contentAdapter = await loadContentAdapter(injectedContentAdapter);

  // 1. Discover extensions and documents before spawning anything
  const plugins = discoverPlugins(config.paths.plugins);
  const themeDiscovery = discoverThemes({
    projectThemesDir: config.paths.themes,
    bundledThemeDir,
    selectedTheme: config.theme,
  });
  const blockRegistry = discoverBlockRegistry({
    blocks: config.paths.blocks,
  });
  const usedBlockSlugs = new Set();
  const blocks = [];
  for (const plugin of blockRegistry.blocks.values()) {
    const baseSlug = path.basename(plugin.directory);
    const stagedSlug = usedBlockSlugs.has(baseSlug) ? plugin.name.replace('/', '--') : baseSlug;
    usedBlockSlugs.add(stagedSlug);
    blocks.push({
      slug: stagedSlug,
      name: plugin.name,
      dirPath: plugin.directory,
      blockJson: plugin.metadata,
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

  // 2. Resolve WordPress version once per invocation
  const wpVersionInfo = await resolveWordPressVersion(config.wordpress, {
    fetchImpl: wpVersionFetcher,
  });

  // 3. Create private per-run ephemeral storage (mode 0700)
  const sessionId = randomBytes(16).toString('hex');
  const loginSecret = mode === 'edit' ? randomBytes(32).toString('hex') : null;
  const proxySecret = mode === 'edit' ? randomBytes(32).toString('hex') : null;
  const sessionDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-run-'));
  const stageDir = path.join(sessionDir, 'stage');
  const ipcDir = path.join(sessionDir, 'ipc');
  const stagedBridgeDir = path.join(stageDir, 'wp-bridge');
  const stagedThemesDir = path.join(stageDir, 'themes');
  const stagedPluginsDir = path.join(stageDir, 'plugins');
  const stagedBlocksDir = path.join(stageDir, 'blocks');
  const stagedMediaDir = path.join(stageDir, 'media');

  mkdirSync(stageDir, { recursive: true, mode: 0o700 });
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
  let stopped = false;

  async function cleanup() {
    if (stopped) return;
    stopped = true;
    try {
      await store.drain();
    } catch {
      // ignore drain errors during shutdown
    }
    if (ipcServer) {
      await ipcServer.stop();
      ipcServer = null;
    }
    if (child && child.exitCode === null && !child.killed) {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        const forceTimer = setTimeout(() => {
          try {
            if (child && child.exitCode === null) {
              child.kill('SIGKILL');
            }
          } catch {
            // ignore
          }
          resolve();
        }, 4000);
        forceTimer.unref?.();
        child.once('exit', () => {
          clearTimeout(forceTimer);
          resolve();
        });
      });
    }
    child = null;
    try {
      rmSync(sessionDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }

  try {
    // 4. Stage copies (never mount raw project sources or secrets into webroot)
    if (!existsSync(path.join(bridgeDir, 'gutendocs-bridge.php'))) {
      throw new PlaygroundRuntimeError('Missing WordPress bridge mu-plugin in src/wp-bridge/.', {
        stage: 'staging',
        path: bridgeDir,
      });
    }
    cpSync(bridgeDir, stagedBridgeDir, { recursive: true });

    // Stage themes
    for (const themeEntry of themeDiscovery.themes) {
      cpSync(themeEntry.dirPath, path.join(stagedThemesDir, themeEntry.slug), { recursive: true });
    }
    if (themeDiscovery.activeTheme.isBundledFallback) {
      writeFallbackBlockTheme(path.join(stagedThemesDir, 'gutendocs'), config.title);
    }

    // Stage plugins
    for (const plugin of plugins) {
      cpSync(plugin.dirPath, path.join(stagedPluginsDir, plugin.slug), { recursive: true });
    }

    // Stage lightweight blocks
    for (const block of blocks) {
      cpSync(block.dirPath, path.join(stagedBlocksDir, block.slug), { recursive: true });
    }

    // Stage media assets
    stageDocAssets(config.paths.docs, stagedMediaDir);

    // 5. Write private runtime bridge config & import manifest into /gutendocs-ipc (OUTSIDE webroot)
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

    writeFileSync(
      path.join(ipcDir, 'bridge-config.json'),
      JSON.stringify(bridgeConfig, null, 2),
      { encoding: 'utf8', mode: 0o600 },
    );

    // 6. Generate Blueprint JSON:
    // Step 1: write mu-plugin shim
    // Step 2: activate user plugins & switch theme in a first PHP request
    // Step 3: fresh PHP request boots with active plugins loaded (plugins_loaded -> init)
    //         so plugin CPT conflicts are accurately caught before importing documents
    const blueprintPath = path.join(sessionDir, 'blueprint.json');
    const muShimCode = `<?php\ndefined( 'ABSPATH' ) || exit;\nrequire_once __DIR__ . '/gutendocs-bridge/gutendocs-bridge.php';\n`;
    const blueprint = {
      steps: [
        {
          step: 'writeFile',
          path: '/wordpress/wp-content/mu-plugins/00-gutendocs-bridge.php',
          data: muShimCode,
        },
        {
          step: 'runPHP',
          code: `<?php\nrequire_once '/wordpress/wp-load.php';\nif ( ! function_exists( 'gutendocs_bootstrap_activate' ) ) {\n  require_once '/wordpress/wp-content/mu-plugins/gutendocs-bridge/gutendocs-bridge.php';\n}\ngutendocs_bootstrap_activate();\n`,
        },
        {
          step: 'runPHP',
          code: `<?php\nrequire_once '/wordpress/wp-load.php';\nif ( ! function_exists( 'gutendocs_bootstrap_import' ) ) {\n  require_once '/wordpress/wp-content/mu-plugins/gutendocs-bridge/gutendocs-bridge.php';\n}\ngutendocs_bootstrap_import();\n`,
        },
      ],
    };
    writeFileSync(blueprintPath, JSON.stringify(blueprint, null, 2), { encoding: 'utf8', mode: 0o600 });

    // 7. Start mounted file IPC server before spawning Playground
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

    // 8. Pick a free loopback port and build argument array
    const playgroundPort = await findFreeLoopbackPort();
    const effectiveSiteUrl = siteUrl ?? `http://127.0.0.1:${playgroundPort}`;

    const args = [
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

    // 9. Spawn Playground strictly as a child process (shell: false, minimal env)
    const stderrChunks = [];
    const stdoutChunks = [];
    let exitedEarly = null;

    child = spawn(process.execPath, args, {
      cwd: sessionDir,
      shell: false,
      env: buildMinimalChildEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    child.stdout?.on('data', (chunk) => {
      if (stdoutChunks.length < 200) stdoutChunks.push(chunk.toString('utf8'));
    });
    child.stderr?.on('data', (chunk) => {
      if (stderrChunks.length < 200) stderrChunks.push(chunk.toString('utf8'));
    });

    const exitPromise = new Promise((resolve) => {
      child.once('exit', (code, signal) => {
        exitedEarly = { code, signal };
        resolve(exitedEarly);
      });
    });

    // 10. Wait for bootstrap-status.json + loopback HTTP readiness
    const statusPath = path.join(ipcDir, 'bootstrap-status.json');
    const deadline = Date.now() + startupTimeoutMs;
    let bootstrapStatus = null;
    let healthVerified = false;

    while (Date.now() < deadline) {
      if (exitedEarly) {
        const stderrText = stderrChunks.join('').trim();
        const stdoutText = stdoutChunks.join('').trim();
        throw new PlaygroundRuntimeError(
          `WordPress Playground exited during startup (code=${exitedEarly.code}, signal=${exitedEarly.signal}).` +
            (stderrText ? `\n${stderrText}` : stdoutText ? `\n${stdoutText}` : ''),
          {
            stage: 'playground',
            hint: `Check WordPress version "${wpVersionInfo.resolved}" and network connectivity, or pin a cached version in gutendocs.json.`,
          },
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
              hint: bootstrapStatus.hint || 'Review plugin headers, custom post types, and document frontmatter.',
            },
          );
        }

        // Verify loopback HTTP server is accepting requests and bridge health matches protocol
        try {
          const probeRes = await fetch(`http://127.0.0.1:${playgroundPort}/?gutendocs_health=1`, {
            redirect: 'manual',
            headers: proxySecret ? { 'X-Gutendocs-Proxy-Secret': proxySecret } : {},
          });
          if (probeRes.ok) {
            const health = await probeRes.json();
            if (health?.ok && health.protocolVersion === IPC_PROTOCOL_VERSION) {
              healthVerified = true;
              break;
            }
          }
        } catch {
          // Server still binding
        }
      }

      await new Promise((r) => setTimeout(r, 150));
    }

    if (!bootstrapStatus || !healthVerified) {
      const stderrText = stderrChunks.join('').trim();
      throw new PlaygroundRuntimeError(
        `Timed out waiting for WordPress Playground ${bootstrapStatus ? 'HTTP health check' : 'bootstrap'} after ${startupTimeoutMs}ms.` +
          (stderrText ? `\n${stderrText}` : ''),
        {
          stage: 'playground',
          hint: 'Retry or pin an exact cached WordPress version in gutendocs.json.',
        },
      );
    }

    // 11. Verify strict loopback isolation and bootstrap invariants
    await verifyLoopbackIsolation(playgroundPort);

    if (bootstrapStatus.protocolVersion !== IPC_PROTOCOL_VERSION) {
      throw new PlaygroundRuntimeError(
        `Bridge protocol mismatch: expected ${IPC_PROTOCOL_VERSION}, got ${bootstrapStatus.protocolVersion}.`,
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

    return {
      sessionId,
      mode,
      playgroundPort,
      playgroundOrigin: `http://127.0.0.1:${playgroundPort}`,
      loginSecret,
      proxySecret,
      wordpressVersion: bootstrapStatus.wordpressVersion || wpVersionInfo.resolved,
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
