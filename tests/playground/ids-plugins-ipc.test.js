import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { discoverBlocks as discoverCanonicalBlocks } from '../../src/blocks/index.js';
import { readPackageVersion } from '../../src/cli/version.js';
import { validateConfig } from '../../src/config/index.js';
import { loadConfig } from '../../src/config/index.js';
import * as playgroundModule from '../../src/playground/index.js';
import * as pluginsModule from '../../src/playground/plugins.js';
import {
  allocateDeterministicPostIds,
  computeBasePostId,
  computeCanonicalRoute,
  discoverPlugins,
  discoverThemes,
  DocumentStore,
  DocumentStoreError,
  ExtensionDiscoveryError,
  fallbackContentAdapter,
  FileIpcServer,
  loadContentAdapter,
  parsePluginHeaders,
  PlaygroundRuntimeError,
  POST_ID_MAX,
  POST_ID_MIN,
  resolvePlaygroundCliPath,
  resolveWordPressVersion,
  rewritePlaygroundLocationHeader,
  scanProjectDocuments,
  sha256Hex,
  startPlaygroundSession,
  WordPressVersionError,
} from '../../src/playground/index.js';
import {
  evaluateSingleRequestBootstrap,
  readBootstrapFailureFromIpc,
  registerStockThemeAssetRoots,
} from '../../src/playground/runner.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-pg-unit-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('deterministic post IDs stay within [100000, 1000099999] and are stable across input order', () => {
  const itemsA = [
    { key: 'pages/index', wpType: 'page', stem: 'index' },
    { key: 'pages/getting-started/install', wpType: 'page', stem: 'getting-started/install' },
    { key: 'posts/hello', wpType: 'post', stem: 'hello' },
  ];
  const itemsB = [...itemsA].reverse();

  const mapA = allocateDeterministicPostIds(itemsA);
  const mapB = allocateDeterministicPostIds(itemsB);

  for (const item of itemsA) {
    const id = mapA.get(item.key);
    assert.equal(id, mapB.get(item.key));
    assert.equal(id, computeBasePostId(item.wpType, item.stem));
    assert.ok(id >= POST_ID_MIN && id <= POST_ID_MAX);
  }
});

test('canonical routes and document scanner validate slugs, duplicates, parents, and cycles', () => {
  assert.equal(computeCanonicalRoute('pages', 'index'), '/');
  assert.equal(computeCanonicalRoute('pages', 'guide/index'), '/guide/');
  assert.equal(computeCanonicalRoute('pages', 'guide/install'), '/guide/install/');
  assert.equal(computeCanonicalRoute('posts', 'hello'), '/posts/hello/');
  assert.equal(computeCanonicalRoute('guides', 'index'), '/guides/');

  withTempDir((dir) => {
    const cfg = validateConfig({ version: 1, title: 'Docs' }, { projectRoot: dir });
    mkdirSync(path.join(dir, 'docs', 'pages', 'sub'), { recursive: true });
    writeFileSync(path.join(dir, 'docs', 'pages', 'index.md'), '---\ntitle: Home\n---\n\nHi\n');
    writeFileSync(path.join(dir, 'docs', 'pages', 'sub.md'), '---\ntitle: Sub\n---\n\nA\n');
    writeFileSync(path.join(dir, 'docs', 'pages', 'sub', 'index.md'), '---\ntitle: Sub Dir\n---\n\nB\n');

    // Duplicate route /sub/
    assert.throws(
      () => scanProjectDocuments(cfg, fallbackContentAdapter),
      (err) => err instanceof DocumentStoreError && /Duplicate route/i.test(err.message),
    );

    // Remove duplicate, test parent cycle
    rmSync(path.join(dir, 'docs', 'pages', 'sub.md'));
    writeFileSync(
      path.join(dir, 'docs', 'pages', 'sub', 'a.md'),
      '---\ntitle: A\nparent: sub/b\n---\n\nA\n',
    );
    writeFileSync(
      path.join(dir, 'docs', 'pages', 'sub', 'b.md'),
      '---\ntitle: B\nparent: sub/a\n---\n\nB\n',
    );
    assert.throws(
      () => scanProjectDocuments(cfg, fallbackContentAdapter),
      (err) => err instanceof DocumentStoreError && /Parent cycle/i.test(err.message),
    );
  });
});

test('discoverPlugins resolves deterministic topological dependency order and catches errors', () => {
  withTempDir((dir) => {
    const pluginsDir = path.join(dir, 'plugins');
    mkdirSync(path.join(pluginsDir, 'zeta'), { recursive: true });
    mkdirSync(path.join(pluginsDir, 'alpha'), { recursive: true });
    mkdirSync(path.join(pluginsDir, 'mid'), { recursive: true });

    writeFileSync(
      path.join(pluginsDir, 'zeta', 'zeta.php'),
      '<?php\n/*\n * Plugin Name: Zeta\n * Requires Plugins: mid\n */\n',
    );
    writeFileSync(
      path.join(pluginsDir, 'mid', 'mid.php'),
      '<?php\n/*\n * Plugin Name: Mid\n * Requires Plugins: alpha\n */\n',
    );
    writeFileSync(
      path.join(pluginsDir, 'alpha', 'alpha.php'),
      '<?php\n/*\n * Plugin Name: Alpha\n */\n',
    );

    const ordered = discoverPlugins(pluginsDir);
    assert.deepEqual(
      ordered.map((p) => p.slug),
      ['alpha', 'mid', 'zeta'],
    );

    // Missing dependency
    mkdirSync(path.join(pluginsDir, 'broken'), { recursive: true });
    writeFileSync(
      path.join(pluginsDir, 'broken', 'broken.php'),
      '<?php\n/*\n * Plugin Name: Broken\n * Requires Plugins: nonexistent\n */\n',
    );
    assert.throws(
      () => discoverPlugins(pluginsDir),
      (err) => err instanceof ExtensionDiscoveryError && /broken/.test(err.message) && /nonexistent/.test(err.message),
    );

    // Ambiguous multiple plugin header files
    rmSync(path.join(pluginsDir, 'broken'), { recursive: true, force: true });
    writeFileSync(
      path.join(pluginsDir, 'alpha', 'second.php'),
      '<?php\n/*\n * Plugin Name: Second Alpha\n */\n',
    );
    assert.throws(
      () => discoverPlugins(pluginsDir),
      (err) => err instanceof ExtensionDiscoveryError && /Ambiguous plugin "alpha"/.test(err.message),
    );
    rmSync(path.join(pluginsDir, 'alpha', 'second.php'));

    // Circular Requires Plugins dependency
    mkdirSync(path.join(pluginsDir, 'cycle-a'), { recursive: true });
    mkdirSync(path.join(pluginsDir, 'cycle-b'), { recursive: true });
    writeFileSync(
      path.join(pluginsDir, 'cycle-a', 'cycle-a.php'),
      '<?php\n/*\n * Plugin Name: Cycle A\n * Requires Plugins: cycle-b\n */\n',
    );
    writeFileSync(
      path.join(pluginsDir, 'cycle-b', 'cycle-b.php'),
      '<?php\n/*\n * Plugin Name: Cycle B\n * Requires Plugins: cycle-a\n */\n',
    );
    assert.throws(
      () => discoverPlugins(pluginsDir),
      (err) =>
        err instanceof ExtensionDiscoveryError &&
        err.stage === 'plugins' &&
        /Circular plugin dependency/i.test(err.message) &&
        /cycle-a/.test(err.message) &&
        /cycle-b/.test(err.message),
    );
    rmSync(path.join(pluginsDir, 'cycle-a'), { recursive: true, force: true });
    rmSync(path.join(pluginsDir, 'cycle-b'), { recursive: true, force: true });

    // Missing Plugin Name header
    mkdirSync(path.join(pluginsDir, 'no-header'), { recursive: true });
    writeFileSync(
      path.join(pluginsDir, 'no-header', 'index.php'),
      '<?php\n// Just PHP code without a WordPress Plugin Name header.\n',
    );
    assert.throws(
      () => discoverPlugins(pluginsDir),
      (err) =>
        err instanceof ExtensionDiscoveryError &&
        err.stage === 'plugins' &&
        /no-header/.test(err.message) &&
        /Plugin Name:/i.test(err.message),
    );
    rmSync(path.join(pluginsDir, 'no-header'), { recursive: true, force: true });

    // Case-insensitive plugin slug collision (when filesystem allows distinct casing)
    const upperDir = path.join(pluginsDir, 'Alpha');
    mkdirSync(upperDir, { recursive: true });
    const dirNames = readdirSync(pluginsDir);
    if (dirNames.includes('alpha') && dirNames.includes('Alpha')) {
      writeFileSync(
        path.join(upperDir, 'alpha-upper.php'),
        '<?php\n/*\n * Plugin Name: Upper Alpha\n */\n',
      );
      assert.throws(
        () => discoverPlugins(pluginsDir),
        (err) =>
          err instanceof ExtensionDiscoveryError &&
          err.stage === 'plugins' &&
          /case-insensitive collision/i.test(err.message),
      );
      rmSync(upperDir, { recursive: true, force: true });
    }
  });
});

test('parsePluginHeaders and discoverPlugins enforce exact 8192-byte header boundary including multi-byte UTF-8', () => {
  const header = '/*\n * Plugin Name: Boundary Plugin\n * Requires Plugins: base-lib\n */\n';
  const prefixWithin = `<?php\n// ${'a'.repeat(8192 - Buffer.byteLength('<?php\n// \n') - Buffer.byteLength(header))}\n`;
  const exactWithin = `${prefixWithin}${header}`;
  assert.equal(Buffer.byteLength(exactWithin, 'utf8'), 8192);
  const parsedWithin = parsePluginHeaders(exactWithin);
  assert.equal(parsedWithin.pluginName, 'Boundary Plugin');
  assert.deepEqual(parsedWithin.requiresPlugins, ['base-lib']);

  // ASCII padding pushing Plugin Name past 8192 bytes -> ignored
  const pastAscii = `<?php\n// ${'a'.repeat(8192)}\n${header}`;
  assert.equal(parsePluginHeaders(pastAscii).pluginName, null);

  // Multi-byte UTF-8 padding: 2800 '€' chars = 2800 JS chars (< 8192) but 8400 UTF-8 bytes (> 8192)
  const utf8Pad = '€'.repeat(2800);
  assert.ok(utf8Pad.length < 8192, 'UTF-16 character length must be < 8192');
  assert.ok(Buffer.byteLength(utf8Pad, 'utf8') > 8192, 'UTF-8 byte length must be > 8192');
  const pastUtf8 = `<?php\n// ${utf8Pad}\n${header}`;
  assert.equal(
    parsePluginHeaders(pastUtf8).pluginName,
    null,
    'Plugin Name past 8192 UTF-8 bytes must not be detected even when JS string length < 8192',
  );

  // Also verify discoverPlugins reads strictly 8192 bytes from disk
  withTempDir((dir) => {
    const pluginsDir = path.join(dir, 'plugins');
    mkdirSync(path.join(pluginsDir, 'utf8-late'), { recursive: true });
    writeFileSync(path.join(pluginsDir, 'utf8-late', 'main.php'), pastUtf8, 'utf8');
    assert.throws(
      () => discoverPlugins(pluginsDir),
      (err) => err instanceof ExtensionDiscoveryError && /utf8-late/.test(err.message),
    );

    // Fits within 8192 bytes even with multi-byte UTF-8 comment before header
    const utf8Short = `<?php\n// ${'€'.repeat(1000)}\n/*\n * Plugin Name: UTF8 OK\n */\n`;
    assert.ok(Buffer.byteLength(utf8Short, 'utf8') < 8192);
    writeFileSync(path.join(pluginsDir, 'utf8-late', 'main.php'), utf8Short, 'utf8');
    const found = discoverPlugins(pluginsDir);
    assert.equal(found.length, 1);
    assert.equal(found[0].name, 'UTF8 OK');
  });
});

test('discoverBlocks is removed from src/playground while discoverThemes (stock, override, malformed fail-fast) and canonical src/blocks discovery work', () => {
  assert.equal(Object.hasOwn(pluginsModule, 'discoverBlocks'), false);
  assert.equal(Object.hasOwn(playgroundModule, 'discoverBlocks'), false);
  withTempDir((dir) => {
    const themesDir = path.join(dir, 'themes');
    const bundledDir = path.join(dir, 'bundled-gutendocs');
    mkdirSync(path.join(themesDir, 'my-theme'), { recursive: true });
    writeFileSync(path.join(themesDir, 'my-theme', 'style.css'), '/* Theme Name: My Theme */\n');
    mkdirSync(bundledDir, { recursive: true });
    writeFileSync(path.join(bundledDir, 'style.css'), '/* Theme Name: Gutendocs */\n');

    // 1. Local project theme resolves with dirPath
    const themeRes = discoverThemes({
      projectThemesDir: themesDir,
      bundledThemeDir: bundledDir,
      selectedTheme: 'my-theme',
    });
    assert.deepEqual(themeRes.activeTheme, {
      slug: 'my-theme',
      dirPath: path.join(themesDir, 'my-theme'),
      isBundledFallback: false,
    });
    assert.deepEqual(
      themeRes.themes.map((t) => t.slug),
      ['gutendocs', 'my-theme'],
    );

    // 2. Nonlocal stock theme slug returns dirPath: null, isBundledFallback: false, and does not pollute themes[]
    const stockRes = discoverThemes({
      projectThemesDir: themesDir,
      bundledThemeDir: bundledDir,
      selectedTheme: 'twentytwentyfive',
    });
    assert.deepEqual(stockRes.activeTheme, {
      slug: 'twentytwentyfive',
      dirPath: null,
      isBundledFallback: false,
    });
    assert.deepEqual(
      stockRes.themes.map((t) => t.slug),
      ['gutendocs', 'my-theme'],
    );

    // 3. Project copy in <paths.themes>/<slug>/style.css ALWAYS wins over stock theme of the same slug
    mkdirSync(path.join(themesDir, 'twentytwentyfive'), { recursive: true });
    writeFileSync(
      path.join(themesDir, 'twentytwentyfive', 'style.css'),
      '/* Theme Name: Project Twenty Twenty-Five */\n',
    );
    const overrideRes = discoverThemes({
      projectThemesDir: themesDir,
      bundledThemeDir: bundledDir,
      selectedTheme: 'twentytwentyfive',
    });
    assert.deepEqual(overrideRes.activeTheme, {
      slug: 'twentytwentyfive',
      dirPath: path.join(themesDir, 'twentytwentyfive'),
      isBundledFallback: false,
    });
    assert.ok(overrideRes.themes.some((t) => t.slug === 'twentytwentyfive'));

    // 4. Malformed project folder without style.css fails fast (never silently falls through to stock theme)
    rmSync(path.join(themesDir, 'twentytwentyfive', 'style.css'));
    assert.throws(
      () =>
        discoverThemes({
          projectThemesDir: themesDir,
          bundledThemeDir: bundledDir,
          selectedTheme: 'twentytwentyfive',
        }),
      (err) =>
        err instanceof ExtensionDiscoveryError &&
        err.stage === 'themes' &&
        err.target === 'twentytwentyfive' &&
        /style\.css/i.test(err.message),
    );

    // Malformed non-directory entry at <paths.themes>/<slug> also fails fast
    writeFileSync(path.join(themesDir, 'twentytwentyfour'), 'not a directory\n');
    assert.throws(
      () =>
        discoverThemes({
          projectThemesDir: themesDir,
          bundledThemeDir: bundledDir,
          selectedTheme: 'twentytwentyfour',
        }),
      (err) =>
        err instanceof ExtensionDiscoveryError &&
        err.stage === 'themes' &&
        err.target === 'twentytwentyfour',
    );

    // Malformed project themes/gutendocs without style.css also fails fast instead of falling back to bundled
    mkdirSync(path.join(themesDir, 'gutendocs'), { recursive: true });
    assert.throws(
      () =>
        discoverThemes({
          projectThemesDir: themesDir,
          bundledThemeDir: bundledDir,
          selectedTheme: 'gutendocs',
        }),
      (err) =>
        err instanceof ExtensionDiscoveryError &&
        err.stage === 'themes' &&
        err.target === 'gutendocs',
    );

    const blocksDir = path.join(dir, 'blocks');
    mkdirSync(path.join(blocksDir, 'callout'), { recursive: true });
    writeFileSync(
      path.join(blocksDir, 'callout', 'block.json'),
      JSON.stringify({
        apiVersion: 3,
        name: 'docs/callout',
        title: 'Callout',
        category: 'design',
        editorScript: 'file:./editor.js',
      }),
    );
    writeFileSync(path.join(blocksDir, 'callout', 'editor.js'), '// block\n');

    const registry = discoverCanonicalBlocks({ blocks: blocksDir });
    assert.ok(registry.blocks.has('docs/callout'));
    assert.equal(registry.blocks.size, 9);

    // PHP inside lightweight block is rejected
    writeFileSync(path.join(blocksDir, 'callout', 'bad.php'), '<?php // illegal');
    assert.throws(
      () => discoverCanonicalBlocks({ blocks: blocksDir }),
      /plugins\//,
    );
  });
});

test('runner disables singleRequestBootstrap for stock/custom themes and plugins, registers active stock/parent theme assetRoots safely, and prefers structured plugin failure on early exit or timeout', async () => {
  withTempDir((dir) => {
    const bundledDir = path.join(dir, 'bundled-theme');
    const customDir = path.join(dir, 'project-themes', 'custom');
    mkdirSync(bundledDir, { recursive: true });
    mkdirSync(customDir, { recursive: true });
    writeFileSync(path.join(bundledDir, 'style.css'), '/* Theme Name: Gutendocs */\n');
    writeFileSync(path.join(customDir, 'style.css'), '/* Theme Name: Custom */\n');

    // Bundled PHP-free theme + zero plugins => singleRequestBootstrap enabled
    assert.equal(
      evaluateSingleRequestBootstrap({
        plugins: [],
        themeDiscovery: { activeTheme: { slug: 'gutendocs', dirPath: bundledDir, isBundledFallback: false } },
        bundledThemeDir: bundledDir,
      }).enabled,
      true,
    );

    // Stock theme (dirPath: null) => disabled
    const stockEval = evaluateSingleRequestBootstrap({
      plugins: [],
      themeDiscovery: { activeTheme: { slug: 'twentytwentyfive', dirPath: null, isBundledFallback: false } },
      bundledThemeDir: bundledDir,
    });
    assert.equal(stockEval.enabled, false);
    assert.equal(stockEval.reason, 'non_bundled_theme');

    // Custom project theme => disabled
    assert.equal(
      evaluateSingleRequestBootstrap({
        plugins: [],
        themeDiscovery: { activeTheme: { slug: 'custom', dirPath: customDir, isBundledFallback: false } },
        bundledThemeDir: bundledDir,
      }).enabled,
      false,
    );

    // Plugins present => disabled
    assert.equal(
      evaluateSingleRequestBootstrap({
        plugins: [{ slug: 'demo' }],
        themeDiscovery: { activeTheme: { slug: 'gutendocs', dirPath: bundledDir, isBundledFallback: false } },
        bundledThemeDir: bundledDir,
      }).enabled,
      false,
    );

    // registerStockThemeAssetRoots adds active stock theme & stock parent without shadowing project themes or leaking symlinks
    const coreWpRoot = path.join(dir, 'wp-core');
    const stockTtf = path.join(coreWpRoot, 'wp-content', 'themes', 'twentytwentyfive');
    const stockUnused = path.join(coreWpRoot, 'wp-content', 'themes', 'twentytwentyfour');
    const stockShadowed = path.join(coreWpRoot, 'wp-content', 'themes', 'ipsum');
    const outsideDir = path.join(dir, 'outside');
    mkdirSync(stockTtf, { recursive: true });
    mkdirSync(stockUnused, { recursive: true });
    mkdirSync(stockShadowed, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const stockHidden = path.join(coreWpRoot, 'wp-content', 'themes', '.hidden-theme');
    mkdirSync(stockHidden, { recursive: true });
    symlinkSync(outsideDir, path.join(coreWpRoot, 'wp-content', 'themes', 'linked-theme'));

    const projectIpsum = path.join(dir, 'stage', 'themes', 'ipsum');
    const assetRoots = {
      coreWpRoot,
      themes: Object.assign(Object.create(null), {
        ipsum: projectIpsum,
      }),
    };
    registerStockThemeAssetRoots(assetRoots, [
      'ipsum',
      'twentytwentyfive',
      '.hidden-theme',
      'linked-theme',
      '../outside',
      'missing-theme',
    ]);
    assert.equal(assetRoots.themes.ipsum, projectIpsum, 'project theme must never be overwritten by stock theme');
    assert.equal(assetRoots.themes.twentytwentyfive, stockTtf);
    assert.equal(assetRoots.themes.twentytwentyfour, undefined, 'inactive stock theme must stay unregistered');
    assert.equal(assetRoots.themes['.hidden-theme'], undefined, 'dot-prefixed theme slug must be rejected');
    assert.equal(assetRoots.themes['linked-theme'], undefined, 'symlinked theme dir must be rejected');
    assert.equal(assetRoots.themes['../outside'], undefined);

    // readBootstrapFailureFromIpc prefers bootstrap-status.json over activating marker, and uses activating marker when fatal/exit left no status
    const ipcDir = path.join(dir, 'ipc');
    mkdirSync(ipcDir, { recursive: true });
    writeFileSync(
      path.join(ipcDir, 'bootstrap-activating.json'),
      JSON.stringify({ stage: 'plugins', target: 'bad-plugin' }),
    );
    const fromExitMarker = readBootstrapFailureFromIpc(ipcDir, { kind: 'exit', detail: 'exit code 255' });
    assert.ok(fromExitMarker instanceof PlaygroundRuntimeError);
    assert.equal(fromExitMarker.stage, 'plugins');
    assert.match(fromExitMarker.message, /bad-plugin/);
    assert.match(fromExitMarker.message, /exit code 255/);

    const fromTimeoutMarker = readBootstrapFailureFromIpc(ipcDir, { kind: 'timeout', detail: '5s' });
    assert.ok(fromTimeoutMarker instanceof PlaygroundRuntimeError);
    assert.equal(fromTimeoutMarker.stage, 'plugins');
    assert.match(fromTimeoutMarker.message, /Timed out while activating plugin "bad-plugin"/);

    // Structured bootstrap-status.json wins over activating marker
    writeFileSync(
      path.join(ipcDir, 'bootstrap-status.json'),
      JSON.stringify({
        ok: false,
        stage: 'plugins',
        error: 'Fatal error while activating plugin "bad-plugin": Call to undefined function nope()',
        hint: 'Inspect plugin "bad-plugin".',
      }),
    );
    const fromStatus = readBootstrapFailureFromIpc(ipcDir, { kind: 'exit', detail: 'exit code 255' });
    assert.ok(fromStatus instanceof PlaygroundRuntimeError);
    assert.equal(fromStatus.stage, 'plugins');
    assert.match(fromStatus.message, /Call to undefined function nope\(\)/);
  });

  // End-to-end offline runner check with mock spawnImpl: early child exit prefers structured IPC failure over generic exit error
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-runner-exit-'));
  try {
    mkdirSync(path.join(workDir, 'docs', 'pages'), { recursive: true });
    writeFileSync(path.join(workDir, 'docs', 'pages', 'index.md'), '---\ntitle: Home\n---\n\nHi\n');
    const cfg = validateConfig({ version: 1, title: 'Exit Test', wordpress: '6.9.1' }, { projectRoot: workDir });

    const mockSpawn = (_cmd, args) => {
      const ipcMountIdx = args.indexOf('/gutendocs-ipc');
      const mountedIpcDir = ipcMountIdx > 0 ? args[ipcMountIdx - 1] : null;
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.exitCode = null;
      proc.signalCode = null;
      proc.kill = () => {};
      setTimeout(() => {
        if (mountedIpcDir) {
          writeFileSync(
            path.join(mountedIpcDir, 'bootstrap-activating.json'),
            JSON.stringify({ stage: 'plugins', target: 'crashy-plugin' }),
          );
        }
        proc.exitCode = 1;
        proc.emit('exit', 1, null);
        proc.emit('close', 1, null);
      }, 20);
      return proc;
    };

    await assert.rejects(
      () =>
        startPlaygroundSession({
          config: cfg,
          mode: 'build',
          disableBaseline: true,
          playgroundCliPath: '/fake/wp-playground.js',
          spawnImpl: mockSpawn,
          startupTimeoutMs: 5000,
          pollIntervalMs: 10,
        }),
      (err) =>
        err instanceof PlaygroundRuntimeError &&
        err.stage === 'plugins' &&
        /crashy-plugin/.test(err.message),
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('DocumentStore enforces byte-preserving no-op, two-tab conflict races, rename collisions, journal recovery, delete recovery, and media staging', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-store-test-'));
  try {
    const cfg = validateConfig({ version: 1, title: 'Docs' }, { projectRoot: dir });
    mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
    const homePath = path.join(dir, 'docs', 'pages', 'index.md');
    const otherPath = path.join(dir, 'docs', 'pages', 'other.md');
    writeFileSync(homePath, '---\ntitle: Home\n---\n\nHello world.\n');
    writeFileSync(otherPath, '---\ntitle: Other\n---\n\nExisting.\n');

    const store = new DocumentStore({ config: cfg, contentAdapter: fallbackContentAdapter });
    store.initialize();

    const homeDoc = store.byKey.get('pages/index');
    const initialHash = homeDoc.baseHash;

    // 1. No-op save skips disk write
    const noopRes = await store.save({
      key: 'pages/index',
      baseHash: initialHash,
      metadata: homeDoc.metadata,
      postContent: homeDoc.postContent,
    });
    assert.equal(noopRes.status, 'ok');
    assert.equal(noopRes.written, false);
    assert.equal(noopRes.currentHash, initialHash);

    // 2. Two-tab conflict race: Tab A saves -> Tab B with old hash gets 409 conflict
    const tabARes = await store.save({
      key: 'pages/index',
      baseHash: initialHash,
      metadata: { title: 'Tab A Title', status: 'publish', order: 0 },
      postContent: '<!-- wp:paragraph -->\n<p>Tab A body.</p>\n<!-- /wp:paragraph -->',
    });
    assert.equal(tabARes.status, 'ok');
    assert.notEqual(tabARes.currentHash, initialHash);

    const tabBRes = await store.save({
      key: 'pages/index',
      baseHash: initialHash,
      metadata: { title: 'Tab B Stale', status: 'publish', order: 0 },
      postContent: '<!-- wp:paragraph -->\n<p>Tab B stale body.</p>\n<!-- /wp:paragraph -->',
    });
    assert.equal(tabBRes.status, 'conflict');
    assert.equal(tabBRes.currentHash, tabARes.currentHash);

    // 3. Explicit overwrite tied to reviewed hash succeeds; another external change triggers conflict again
    const externalBytes = Buffer.from('---\ntitle: Disk Race\n---\n\nExternal change.\n');
    writeFileSync(homePath, externalBytes);
    const secondConflict = await store.save({
      key: 'pages/index',
      baseHash: tabARes.currentHash,
      metadata: { title: 'Overwrite Attempt', status: 'publish', order: 0 },
      postContent: '<!-- wp:paragraph -->\n<p>Overwrite.</p>\n<!-- /wp:paragraph -->',
    });
    assert.equal(secondConflict.status, 'conflict');
    assert.equal(secondConflict.currentHash, sha256Hex(externalBytes));

    // 4. Rename collision against occupied destination is rejected
    const renameCollision = await store.save({
      key: 'pages/index',
      newKey: 'pages/other',
      baseHash: secondConflict.currentHash,
      metadata: { title: 'Collide', status: 'publish', order: 0 },
      postContent: '<!-- wp:paragraph -->\n<p>Nope.</p>\n<!-- /wp:paragraph -->',
    });
    assert.equal(renameCollision.status, 'conflict');
    assert.match(renameCollision.message, /already exists/);

    // 5. Media staging writes adjacent assets/ and rejects PHP uploads
    const mediaOk = await store.stageMedia({
      ownerKey: 'pages/other',
      filename: 'diagram.png',
      base64Data: Buffer.from('fake-png-bytes').toString('base64'),
    });
    assert.equal(mediaOk.status, 'ok');
    assert.equal(mediaOk.relativePath, './assets/diagram.png');
    assert.equal(existsSync(path.join(dir, 'docs', 'pages', 'assets', 'diagram.png')), true);

    const mediaBad = await store.stageMedia({
      ownerKey: 'pages/other',
      filename: 'shell.php',
      base64Data: Buffer.from('<?php echo 1;').toString('base64'),
    });
    assert.equal(mediaBad.status, 'invalid');

    // 6. Interrupted rename journal recovery on startup:
    //    a) Matching oldHash + newHash cleans up old file safely
    const oldFile = path.join(dir, 'docs', 'pages', 'old-draft.md');
    const newFile = path.join(dir, 'docs', 'pages', 'new-draft.md');
    const draftBytes = Buffer.from('---\ntitle: Draft\n---\n\nBody.\n');
    writeFileSync(oldFile, draftBytes);
    writeFileSync(newFile, draftBytes);
    mkdirSync(path.join(dir, '.gutendocs', 'journal'), { recursive: true });
    writeFileSync(
      path.join(dir, '.gutendocs', 'journal', 'rename-interrupted.json'),
      JSON.stringify({
        op: 'rename',
        oldPath: oldFile,
        newPath: newFile,
        oldHash: sha256Hex(draftBytes),
        newHash: sha256Hex(draftBytes),
      }),
    );

    //    b) Partial/corrupted newPath (hash mismatch) MUST preserve intact oldPath
    const oldCorruptSrc = path.join(dir, 'docs', 'pages', 'keep-me.md');
    const partialDst = path.join(dir, 'docs', 'pages', 'partial-dst.md');
    const keepBytes = Buffer.from('---\ntitle: Keep Me\n---\n\nIntact.\n');
    writeFileSync(oldCorruptSrc, keepBytes);
    writeFileSync(partialDst, Buffer.from('truncated'));
    writeFileSync(
      path.join(dir, '.gutendocs', 'journal', 'rename-partial.json'),
      JSON.stringify({
        op: 'rename',
        oldPath: oldCorruptSrc,
        newPath: partialDst,
        oldHash: sha256Hex(keepBytes),
        newHash: sha256Hex(Buffer.from('---\ntitle: Complete\n---\n\nFull.\n')),
      }),
    );

    const recoveredStore = new DocumentStore({ config: cfg, contentAdapter: fallbackContentAdapter });
    recoveredStore.initialize();
    assert.equal(existsSync(oldFile), false, 'Completed interrupted rename old file should be cleaned up');
    assert.equal(existsSync(newFile), true, 'Completed interrupted rename destination should remain');
    assert.equal(existsSync(oldCorruptSrc), true, 'Intact source must NOT be unlinked when destination hash mismatches');
    assert.equal(readdirSync(path.join(dir, '.gutendocs', 'journal')).length, 0);

    // 7. Sibling rename requires confirmed snapshotDigest, prunes old key from store.documents, and validates explicit parents/cycles
    rmSync(partialDst, { force: true });
    recoveredStore.rescan();
    const keepDoc = recoveredStore.byKey.get('pages/keep-me');
    const unconfirmedRename = await recoveredStore.save({
      key: 'pages/keep-me',
      newKey: 'pages/kept-renamed',
      baseHash: keepDoc.baseHash,
      metadata: { title: 'Kept Renamed', status: 'publish', order: 0 },
      postContent: '<!-- wp:paragraph -->\n<p>Intact.</p>\n<!-- /wp:paragraph -->',
    });
    assert.equal(unconfirmedRename.status, 'conflict');
    assert.equal(unconfirmedRename.code, 'IMPACT_STALE');
    assert.ok(unconfirmedRename.report?.snapshotDigest);

    const keepImpact = recoveredStore.impact({
      oldKey: 'pages/keep-me',
      proposedKey: 'pages/kept-renamed',
      baseHash: keepDoc.baseHash,
    });
    assert.equal(keepImpact.status, 'ok');
    const renamedRes = await recoveredStore.save({
      key: 'pages/keep-me',
      newKey: 'pages/kept-renamed',
      baseHash: keepDoc.baseHash,
      snapshotDigest: keepImpact.report.snapshotDigest,
      metadata: { title: 'Kept Renamed', status: 'publish', order: 0 },
      postContent: '<!-- wp:paragraph -->\n<p>Intact.</p>\n<!-- /wp:paragraph -->',
    });
    assert.equal(renamedRes.status, 'ok');
    assert.equal(
      recoveredStore.documents.some((d) => d.key === 'pages/keep-me'),
      false,
      'old key must be pruned from store.documents after rename',
    );
    assert.equal(
      recoveredStore.documents.some((d) => d.key === 'pages/kept-renamed'),
      true,
    );

    // Missing explicit parent on create is rejected
    const badCreateParent = await recoveredStore.save({
      key: 'pages/orphan',
      baseHash: null,
      metadata: { title: 'Orphan', parent: 'does-not-exist', status: 'publish', order: 0 },
      postContent: '',
    });
    assert.equal(badCreateParent.status, 'invalid');

    // Explicit parent cycle on update is rejected
    const childCreate = await recoveredStore.save({
      key: 'pages/child-node',
      baseHash: null,
      metadata: { title: 'Child Node', parent: 'kept-renamed', status: 'publish', order: 0 },
      postContent: '',
    });
    assert.equal(childCreate.status, 'ok');
    const cycleAttempt = await recoveredStore.save({
      key: 'pages/kept-renamed',
      baseHash: renamedRes.currentHash,
      metadata: { title: 'Cycle', parent: 'child-node', status: 'publish', order: 0 },
      postContent: '',
    });
    assert.equal(cycleAttempt.status, 'invalid');
    assert.match(cycleAttempt.message, /cycle/i);

    // 8. Read-only mode blocks all mutations
    const roStore = new DocumentStore({
      config: cfg,
      contentAdapter: fallbackContentAdapter,
      readOnly: true,
    });
    roStore.initialize();
    const roSave = await roStore.save({
      key: 'pages/other',
      baseHash: roStore.byKey.get('pages/other').baseHash,
      metadata: { title: 'Blocked' },
      postContent: '',
    });
    assert.equal(roSave.status, 'error');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FileIpcServer caches outcomes by requestId, reconciles via result, and validates envelopes', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-ipc-test-'));
  let handlerCalls = 0;
  const server = new FileIpcServer({
    ipcDir: dir,
    sessionId: 'sess-12345',
    pollIntervalMs: 10,
    handler: async (env) => {
      handlerCalls += 1;
      return { status: 'ok', currentHash: 'abc', echoed: env.payload?.msg ?? null };
    },
  });
  server.start();

  async function sendAndWait(filename, envelope) {
    const tmp = path.join(dir, 'inbox', `.tmp-${filename}`);
    const dst = path.join(dir, 'inbox', filename);
    writeFileSync(tmp, JSON.stringify(envelope), 'utf8');
    renameSync(tmp, dst);

    const outPath = path.join(dir, 'outbox', filename);
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (existsSync(outPath)) {
        const data = JSON.parse(readFileSync(outPath, 'utf8'));
        rmSync(outPath, { force: true });
        return data;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`Timed out waiting for IPC reply ${filename}`);
  }

  try {
    // Valid request
    const r1 = await sendAndWait('req_alpha12345.json', {
      version: 1,
      session: 'sess-12345',
      requestId: 'req_alpha12345',
      operation: 'ping',
      key: null,
      baseHash: null,
      payload: { msg: 'hello' },
    });
    assert.equal(r1.status, 'ok');
    assert.equal(r1.echoed, 'hello');
    assert.equal(handlerCalls, 1);

    // Retry with same requestId returns cached outcome without re-running handler
    const r1Retry = await sendAndWait('req_alpha12345.json', {
      version: 1,
      session: 'sess-12345',
      requestId: 'req_alpha12345',
      operation: 'ping',
      key: null,
      baseHash: null,
      payload: { msg: 'should-not-rerun' },
    });
    assert.equal(r1Retry.status, 'ok');
    assert.equal(r1Retry.echoed, 'hello');
    assert.equal(handlerCalls, 1);

    // Reconcile via `result` operation
    const reconciled = await sendAndWait('req_reconcile1.json', {
      version: 1,
      session: 'sess-12345',
      requestId: 'req_reconcile1',
      operation: 'result',
      key: null,
      baseHash: null,
      payload: { targetRequestId: 'req_alpha12345' },
    });
    assert.equal(reconciled.status, 'ok');
    assert.equal(reconciled.reconciledRequestId, 'req_alpha12345');

    // Wrong session rejected
    const badSess = await sendAndWait('req_badsess123.json', {
      version: 1,
      session: 'wrong-session',
      requestId: 'req_badsess123',
      operation: 'ping',
      key: null,
      baseHash: null,
      payload: {},
    });
    assert.equal(badSess.status, 'invalid');
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveWordPressVersion handles exact pins, latest API resolution, dynamic User-Agent, and offline errors cleanly', async () => {
  const pinned = await resolveWordPressVersion('6.8.1');
  assert.equal(pinned.requested, '6.8.1');
  assert.equal(pinned.resolved, '6.8.1');

  const pkgVersion = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;
  assert.equal(readPackageVersion(REPO_ROOT), pkgVersion);

  let capturedHeaders = null;
  const latest = await resolveWordPressVersion('latest', {
    fetchImpl: async (_url, init) => {
      capturedHeaders = init?.headers ?? null;
      return {
        ok: true,
        json: async () => ({ offers: [{ response: 'upgrade', current: '6.9.1' }] }),
      };
    },
  });
  assert.equal(latest.resolved, '6.9.1');
  assert.equal(capturedHeaders?.['User-Agent'], `Gutendocs/${pkgVersion}`);
  assert.equal(capturedHeaders?.Accept, 'application/json');

  await assert.rejects(
    () =>
      resolveWordPressVersion('latest', {
        fetchImpl: async () => ({ ok: false, status: 503 }),
      }),
    (err) => err instanceof WordPressVersionError && /pin/i.test(err.hint),
  );
});

test('resolvePlaygroundCliPath prefers node_modules/@wp-playground/cli/wp-playground.js over .bin shim, handles hoisted global layout, falls back to .bin, and throws when missing', () => {
  withTempDir((dir) => {
    const nestedStart = path.join(dir, 'packages', 'sub');
    const pkgEntry = path.join(dir, 'node_modules', '@wp-playground', 'cli', 'wp-playground.js');
    const binEntry = path.join(dir, 'node_modules', '.bin', 'wp-playground-cli');

    mkdirSync(nestedStart, { recursive: true });
    mkdirSync(path.dirname(pkgEntry), { recursive: true });
    mkdirSync(path.dirname(binEntry), { recursive: true });
    writeFileSync(pkgEntry, '// js entry\n', 'utf8');
    writeFileSync(binEntry, '#!/bin/sh\n', 'utf8');

    assert.equal(resolvePlaygroundCliPath(nestedStart), pkgEntry);
    assert.equal(resolvePlaygroundCliPath(dir), pkgEntry);

    // Removing wp-playground.js falls back to .bin/wp-playground-cli
    rmSync(pkgEntry);
    assert.equal(resolvePlaygroundCliPath(nestedStart), binEntry);

    // Global hoisted install layout (no .bin directory anywhere)
    const globalModuleDir = path.join(
      dir,
      'global-prefix',
      'lib',
      'node_modules',
      '@presswow',
      'gutendocs',
      'src',
      'playground',
    );
    const globalPkgEntry = path.join(
      dir,
      'global-prefix',
      'lib',
      'node_modules',
      '@wp-playground',
      'cli',
      'wp-playground.js',
    );
    mkdirSync(globalModuleDir, { recursive: true });
    mkdirSync(path.dirname(globalPkgEntry), { recursive: true });
    writeFileSync(globalPkgEntry, '// hoisted js entry\n', 'utf8');
    assert.equal(resolvePlaygroundCliPath(globalModuleDir), globalPkgEntry);

    // Missing executable throws PlaygroundRuntimeError with stage=playground
    const emptyDir = path.join(dir, 'no-cli-here');
    mkdirSync(emptyDir, { recursive: true });
    rmSync(binEntry);
    rmSync(globalPkgEntry);
    assert.throws(
      () => resolvePlaygroundCliPath(emptyDir),
      (err) => err instanceof PlaygroundRuntimeError && err.stage === 'playground',
    );
  });
});

test('runtime module graph of src/ loads zero direct or transitive @wp-playground/* modules', () => {
  // Spawn a clean Node process with a module register hook / import inspection that loads
  // all first-party src/ modules (including lazy CLI command modules) and verifies no
  // @wp-playground/* module is ever resolved or loaded in-process.
  const checkScript = `
    import { registerHooks } from 'node:module';
    const loaded = [];
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier.includes('@wp-playground')) {
          throw new Error('Forbidden in-process Playground import: ' + specifier);
        }
        const res = nextResolve(specifier, context);
        if (res.url && res.url.includes('@wp-playground')) {
          throw new Error('Forbidden transitive Playground import: ' + res.url);
        }
        loaded.push(res.url);
        return res;
      }
    });
    await import('./src/blocks/index.js');
    await import('./src/build/index.js');
    await import('./src/content/index.js');
    await import('./src/deploy/index.js');
    await import('./src/config/index.js');
    await import('./src/playground/index.js');
    await import('./src/cli/index.js');
    await import('./src/cli/commands/init.js');
    await import('./src/cli/commands/check.js');
    await import('./src/cli/commands/preview.js');
    await import('./src/cli/commands/build.js');
    await import('./src/cli/commands/edit.js');
    await import('./src/cli/commands/deploy.js');
    console.log(JSON.stringify({ ok: true, count: loaded.length }));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', checkScript], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.ok, true);
  assert.ok(parsed.count > 0);
});

test('shared tests/fixtures/nested-docs scans and round-trips cleanly with real GD-5 content adapter', async () => {
  const fixtureRoot = path.join(REPO_ROOT, 'tests', 'fixtures', 'nested-docs');
  const adapter = await loadContentAdapter();
  assert.equal(adapter.isFallback, false, 'expected real GD-5 src/content/index.js adapter');

  const cfg = loadConfig(fixtureRoot);
  const scanned = scanProjectDocuments(cfg, adapter);
  assert.equal(scanned.documents.length, 2);
  assert.deepEqual(
    scanned.documents.map((d) => ({ key: d.key, route: d.route, parentKey: d.parentKey })),
    [
      { key: 'pages/index', route: '/', parentKey: null },
      { key: 'pages/guide/install', route: '/guide/install/', parentKey: 'pages/index' },
    ],
  );
  // Byte-preserving no-op round-trip via GD-5 serializeDocument
  for (const doc of scanned.documents) {
    const outBuf = adapter.serializeDocument(doc.parsedDocument, {
      metadata: doc.metadata,
      postContent: doc.postContent,
    });
    assert.deepEqual(outBuf, readFileSync(doc.absPath));
  }
});

test('rewritePlaygroundLocationHeader rewrites both 127.0.0.1 and localhost playground redirects without touching other origins', () => {
  assert.equal(
    rewritePlaygroundLocationHeader(
      'http://127.0.0.1:45678/wp-admin/post.php?post=101&action=edit#top',
      45678,
      'http://dev-1:4321',
    ),
    'http://dev-1:4321/wp-admin/post.php?post=101&action=edit#top',
  );
  assert.equal(
    rewritePlaygroundLocationHeader(
      'http://localhost:45678/wp-admin/',
      45678,
      'http://dev-1:4321',
    ),
    'http://dev-1:4321/wp-admin/',
  );
  assert.equal(
    rewritePlaygroundLocationHeader(
      'http://LOCALHOST:45678/wp-login.php?reauth=1',
      45678,
      'http://127.0.0.1:4321',
    ),
    'http://127.0.0.1:4321/wp-login.php?reauth=1',
  );
  // Different port must not be rewritten
  assert.equal(
    rewritePlaygroundLocationHeader('http://127.0.0.1:45679/other', 45678, 'http://dev-1:4321'),
    'http://127.0.0.1:45679/other',
  );
  // External and relative locations stay untouched
  assert.equal(
    rewritePlaygroundLocationHeader('https://example.com/docs', 45678, 'http://dev-1:4321'),
    'https://example.com/docs',
  );
  assert.equal(
    rewritePlaygroundLocationHeader('/wp-admin/edit.php', 45678, 'http://dev-1:4321'),
    '/wp-admin/edit.php',
  );
  // Default port 80, trailing slash on forwardedOrigin, non-HTTP schemes, and empty/malformed values
  assert.equal(
    rewritePlaygroundLocationHeader('http://127.0.0.1/wp-admin/', 80, 'http://dev-1:4321/'),
    'http://dev-1:4321/wp-admin/',
  );
  assert.equal(
    rewritePlaygroundLocationHeader('http://127.0.0.1/wp-admin/', 45678, 'http://dev-1:4321'),
    'http://127.0.0.1/wp-admin/',
  );
  assert.equal(
    rewritePlaygroundLocationHeader('ws://127.0.0.1:45678/socket', 45678, 'http://dev-1:4321'),
    'ws://127.0.0.1:45678/socket',
  );
  assert.equal(rewritePlaygroundLocationHeader('', 45678, 'http://dev-1:4321'), '');
  assert.equal(rewritePlaygroundLocationHeader(null, 45678, 'http://dev-1:4321'), null);
});
