import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, describe, it } from 'node:test';
import vm from 'node:vm';
import * as parse5 from 'parse5';
import { BuildError, runBuild } from '../../src/build/index.js';
import { findElements, getAttr } from '../../src/build/html-utils.js';
import { loadConfig } from '../../src/config/index.js';
import { startEditGateway, startPlaygroundSession } from '../../src/playground/index.js';
import {
  assertHtmlAssetLink,
  assertPopulatedGutendocsSlots,
  assertWordPressVersionConsistency,
  authenticateEditSession,
  createBufferStream,
  createReusableBuildSession,
  formatCookieHeader,
  queryBuiltPagefind,
  serveStaticDirectory,
  TINY_PNG,
  withTempDir,
  writeBuildRenderPlugin,
  writeDepBasePlugin,
  writeEditorControlsPlugin,
  writeFailingActivationPlugin,
  writeLiveBackendPlugin,
  writePersistenceProbePlugin,
  writeTestModeFile,
} from '../helpers/compat-fixtures.js';

function writeMinimalProject(dir, { title = 'Plugin Compat Docs', homeContent = 'Hello plugin docs.' } = {}) {
  writeFileSync(
    path.join(dir, 'gutendocs.json'),
    JSON.stringify({ version: 1, title }, null, 2),
    'utf8',
  );
  mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'index.md'),
    `---\ntitle: Home\n---\n\n${homeContent}\n`,
    'utf8',
  );
}

function listAssets(distDir) {
  const assetsDir = path.join(distDir, 'assets');
  if (!existsSync(assetsDir)) return [];
  return readdirSync(assetsDir).sort();
}

test(
  'P1 + P2 + P5-order: editor-controls plugin, build-time rendering plugin (shortcode, render_callback, render.php, filters, assets), and Requires Plugins topological order across edit and build',
  { timeout: 120_000 },
  async () => {
    await withTempDir('gd34-p1-p2-', async (dir) => {
      writeMinimalProject(dir, {
        homeContent: [
          'Plugin prose paragraph.',
          '',
          '[gd34_callout]',
          '',
          '<!-- wp:gd34/dynamic-cb {"label":"CB"} /-->',
          '',
          '<!-- wp:gd34/dynamic-tpl {"label":"TPL"} /-->',
        ].join('\n'),
      });
      writeEditorControlsPlugin(dir, 'gd34-editor-controls');
      writeDepBasePlugin(dir, 'gd34-dep-base');
      writeBuildRenderPlugin(dir, 'gd34-build-render', { requiresPlugins: ['gd34-dep-base'] });

      const config = loadConfig(dir);
      let session = null;
      let gateway = null;
      let sessionVersion = null;
      try {
        session = await startPlaygroundSession({ config, mode: 'edit', includeDrafts: true });
        sessionVersion = session.wordpressVersion;
        const depIdx = session.plugins.indexOf('gd34-dep-base');
        const renderIdx = session.plugins.indexOf('gd34-build-render');
        assert.ok(depIdx >= 0 && renderIdx >= 0 && depIdx < renderIdx, `Unexpected plugin order: ${JSON.stringify(session.plugins)}`);

        gateway = await startEditGateway({ session, host: '127.0.0.1', port: 0 });
        const homeId = session.keyToPostId['pages/index'];
        const { cookieJar, editorHtml, authHeaders } = await authenticateEditSession(gateway, homeId);
        const cookieHeader = formatCookieHeader(cookieJar);

        const editorAst = parse5.parse(editorHtml);
        assert.ok(
          findElements(
            editorAst,
            (n) => n.tagName === 'script' && /editor-controls\.js/.test(getAttr(n, 'src') || ''),
          ).length >= 1,
          'Expected editor <script src> for editor-controls.js',
        );
        assert.ok(
          findElements(editorAst, (n) => {
            if (n.tagName !== 'link') return false;
            const relTokens = (getAttr(n, 'rel') || '').toLowerCase().trim().split(/\s+/);
            return relTokens.includes('stylesheet') && /editor-controls\.css/.test(getAttr(n, 'href') || '');
          }).length >= 1,
          'Expected editor <link rel="stylesheet"> for editor-controls.css',
        );

        const jsRes = await fetch(
          `${gateway.localOrigin}/wp-content/plugins/gd34-editor-controls/assets/editor-controls.js`,
          { headers: { Cookie: cookieHeader } },
        );
        assert.equal(jsRes.status, 200);
        const jsBody = await jsRes.text();
        assert.doesNotMatch(jsBody, /127\.0\.0\.1|localhost/);

        const cssRes = await fetch(
          `${gateway.localOrigin}/wp-content/plugins/gd34-editor-controls/assets/editor-controls.css`,
          { headers: { Cookie: cookieHeader } },
        );
        assert.equal(cssRes.status, 200);

        const pagesListHtml = await (
          await fetch(`${gateway.localOrigin}/wp-admin/edit.php?post_type=page`, {
            headers: { Cookie: cookieHeader },
          })
        ).text();
        const pagesListLinks = findElements(parse5.parse(pagesListHtml), (n) => n.tagName === 'a').map(
          (a) => getAttr(a, 'href') || '',
        );
        assert.ok(pagesListLinks.some((href) => href.includes('gd34-controls-top')));
        assert.ok(pagesListLinks.some((href) => href.includes('gd34-controls-nested')));

        const topPage = await fetch(`${gateway.localOrigin}/wp-admin/admin.php?page=gd34-controls-top`, {
          headers: { Cookie: cookieHeader },
        });
        assert.equal(topPage.status, 200);
        assert.match(await topPage.text(), /GD34 Controls Page/);

        const nestedPage = await fetch(
          `${gateway.localOrigin}/wp-admin/options-general.php?page=gd34-controls-nested`,
          { headers: { Cookie: cookieHeader } },
        );
        assert.equal(nestedPage.status, 200);
        assert.match(await nestedPage.text(), /GD34 Nested Settings Page/);

        const homeEdit = await (
          await fetch(`${gateway.localOrigin}/wp-json/wp/v2/pages/${homeId}?context=edit`, {
            headers: authHeaders,
          })
        ).json();
        const saveRes = await fetch(`${gateway.localOrigin}/wp-json/wp/v2/pages/${homeId}`, {
          method: 'POST',
          headers: {
            ...authHeaders,
            'Content-Type': 'application/json',
            'X-Gutendocs-Key': 'pages/index',
            'X-Gutendocs-Source-Generation': homeEdit.gutendocs.sourceGeneration,
            'X-Gutendocs-Base-Hash': homeEdit.gutendocs.baseHash,
          },
          body: JSON.stringify({
            title: 'Home With Plugins',
            content: [
              '<!-- wp:paragraph -->',
              '<p>Updated plugin prose paragraph.</p>',
              '<!-- /wp:paragraph -->',
              '',
              '<!-- wp:shortcode -->',
              '[gd34_callout]',
              '<!-- /wp:shortcode -->',
              '',
              '<!-- wp:gd34/dynamic-cb {"label":"CB"} /-->',
              '',
              '<!-- wp:gd34/dynamic-tpl {"label":"TPL"} /-->',
            ].join('\n'),
          }),
        });
        assert.equal(saveRes.status, 200);
        const savedDisk = readFileSync(path.join(dir, 'docs', 'pages', 'index.md'), 'utf8');
        assert.match(savedDisk, /Home With Plugins/);
        assert.match(savedDisk, /\[gd34_callout\]/);
        assert.match(savedDisk, /wp:gd34\/dynamic-cb/);
        assert.match(savedDisk, /wp:gd34\/dynamic-tpl/);
      } finally {
        if (gateway) await gateway.stop().catch(() => {});
        if (session) await session.stop().catch(() => {});
      }

      const summary = await runBuild({ config, includeDrafts: false, stdout: createBufferStream() });
      assertWordPressVersionConsistency({ sessionVersion, buildSummary: summary, projectRoot: dir });

      const distDir = config.paths.output;
      const homeHtml = readFileSync(path.join(distDir, 'index.html'), 'utf8');
      assert.match(homeHtml, /Home With Plugins/);
      assert.match(homeHtml, /Updated plugin prose paragraph\./);
      assert.match(homeHtml, /gd34-shortcode-search-hit/);
      assert.match(homeHtml, /gd34-cb-search-hit/);
      assert.match(homeHtml, /gd34-tpl-search-hit/);
      assert.match(homeHtml, /Filtered by GD34 plugin/);
      assert.match(homeHtml, /gd34-dep-base,gd34-build-render/);
      assert.match(homeHtml, /data-gd34-render-block="1"/);
      assert.doesNotMatch(homeHtml, /editor-controls|wpadminbar/);

      const homeAst = parse5.parse(homeHtml);
      const pluginCss = assertHtmlAssetLink(homeAst, distDir, distDir, {
        tag: 'link',
        attr: 'href',
        filenamePattern: /^plugin-front-[a-f0-9]+\.css$/,
      });
      const pluginCssBody = readFileSync(pluginCss.absPath, 'utf8');
      const dotMatch = pluginCssBody.match(/url\(\s*["']?([^"')]*dot-[a-f0-9]+\.svg)["']?\s*\)/i);
      assert.ok(dotMatch, `Expected rewritten dot-*.svg url() inside plugin CSS, got:\n${pluginCssBody}`);
      assert.equal(
        existsSync(path.resolve(path.dirname(pluginCss.absPath), dotMatch[1])),
        true,
        `Expected plugin CSS url("${dotMatch[1]}") to exist on disk`,
      );
      assertHtmlAssetLink(homeAst, distDir, distDir, {
        tag: 'script',
        attr: 'src',
        filenamePattern: /^plugin-front-[a-f0-9]+\.js$/,
      });
      const assets = listAssets(distDir);
      assert.equal(assets.some((f) => /editor-controls/.test(f)), false);

      assert.match(homeHtml, /id="shortcode-heading"/);
      assert.match(homeHtml, /id="dynamic-callback-heading"/);
      assertPopulatedGutendocsSlots(homeAst, ['toc'], { expectTocAnchor: '#shortcode-heading' });
      const tocSlot = findElements(homeAst, (n) => getAttr(n, 'data-gutendocs') === 'toc')[0];
      const tocLinks = findElements(tocSlot, (n) => n.tagName === 'a').map((a) => getAttr(a, 'href'));
      assert.ok(tocLinks.includes('#dynamic-callback-heading'));

      for (const token of [
        'gd34-shortcode-search-hit',
        'gd34-cb-search-hit',
        'gd34-tpl-search-hit',
      ]) {
        const rootHits = await queryBuiltPagefind(distDir, token, { mountPrefix: '/' });
        assert.equal(rootHits.items.length, 1, `Expected Pagefind hit at / for "${token}"`);
        const subHits = await queryBuiltPagefind(distDir, token, { mountPrefix: '/sub/docs/' });
        assert.equal(subHits.items.length, 1, `Expected Pagefind hit at /sub/docs/ for "${token}"`);
      }
    });
  },
);

test(
  'P4: persistence across restarts (repo files survive; DB-only wp_options, Customizer theme_mods, Site Editor overrides, nav menus, and widgets reset)',
  { timeout: 120_000 },
  async () => {
    await withTempDir('gd34-p4-persist-', async (dir) => {
      writeMinimalProject(dir, { homeContent: 'Initial session content.' });
      writePersistenceProbePlugin(dir, 'gd34-persistence-probe');
      const config = loadConfig(dir);

      // Session 1: verify clean defaults, mutate repo files AND DB-only state
      let session1 = null;
      let gateway1 = null;
      try {
        session1 = await startPlaygroundSession({ config, mode: 'edit', includeDrafts: true });
        gateway1 = await startEditGateway({ session: session1, host: '127.0.0.1', port: 0 });
        const homeId = session1.keyToPostId['pages/index'];
        const { authHeaders } = await authenticateEditSession(gateway1, homeId);

        const initialInspect = await (
          await fetch(`${gateway1.localOrigin}/wp-json/gd34-persist/v1/inspect`, {
            headers: authHeaders,
          })
        ).json();
        assert.deepEqual(initialInspect, {
          option: null,
          themeMod: null,
          templateCount: 0,
          globalStylesCount: 0,
          navMenuExists: false,
          widgetTitle: null,
        });

        const homeEdit = await (
          await fetch(`${gateway1.localOrigin}/wp-json/wp/v2/pages/${homeId}?context=edit`, {
            headers: authHeaders,
          })
        ).json();
        const saveRes = await fetch(`${gateway1.localOrigin}/wp-json/wp/v2/pages/${homeId}`, {
          method: 'POST',
          headers: {
            ...authHeaders,
            'Content-Type': 'application/json',
            'X-Gutendocs-Key': 'pages/index',
            'X-Gutendocs-Source-Generation': homeEdit.gutendocs.sourceGeneration,
            'X-Gutendocs-Base-Hash': homeEdit.gutendocs.baseHash,
          },
          body: JSON.stringify({
            title: 'Persisted Home Title',
            content: '<!-- wp:paragraph -->\n<p>Persisted across restart.</p>\n<!-- /wp:paragraph -->',
          }),
        });
        assert.equal(saveRes.status, 200);

        const mediaRes = await fetch(`${gateway1.localOrigin}/wp-json/wp/v2/media?post=${homeId}`, {
          method: 'POST',
          headers: {
            ...authHeaders,
            'Content-Type': 'image/png',
            'Content-Disposition': 'attachment; filename="persisted.png"',
          },
          body: TINY_PNG,
        });
        assert.equal(mediaRes.status, 201);
        assert.equal(existsSync(path.join(dir, 'docs', 'pages', 'assets', 'persisted.png')), true);

        const mutateRes = await fetch(`${gateway1.localOrigin}/wp-json/gd34-persist/v1/mutate`, {
          method: 'POST',
          headers: authHeaders,
        });
        assert.equal(mutateRes.status, 200);
        const mutated = await mutateRes.json();
        assert.equal(mutated.option, 'written-in-session-1');
        assert.equal(mutated.themeMod, 'custom-accent');
        assert.ok(mutated.templateCount >= 1);
        assert.ok(mutated.globalStylesCount >= 1);
        assert.equal(mutated.navMenuExists, true);
        assert.equal(mutated.widgetTitle, 'Ephemeral Widget');
      } finally {
        if (gateway1) await gateway1.stop().catch(() => {});
        if (session1) await session1.stop().catch(() => {});
      }

      // Session 2: confirm repo files persisted and every DB-only mutation reset cleanly
      let session2 = null;
      let gateway2 = null;
      try {
        session2 = await startPlaygroundSession({ config, mode: 'edit', includeDrafts: true });
        assert.equal(existsSync(path.join(dir, 'gutendocs.json')), true);
        assert.equal(
          existsSync(path.join(dir, 'plugins', 'gd34-persistence-probe', 'gd34-persistence-probe.php')),
          true,
        );
        assert.equal(session2.plugins.includes('gd34-persistence-probe'), true);
        gateway2 = await startEditGateway({ session: session2, host: '127.0.0.1', port: 0 });
        const homeId = session2.keyToPostId['pages/index'];
        const { cookieJar, authHeaders } = await authenticateEditSession(gateway2, homeId);

        const reloadedHome = await (
          await fetch(`${gateway2.localOrigin}/wp-json/wp/v2/pages/${homeId}?context=edit`, {
            headers: authHeaders,
          })
        ).json();
        assert.equal(reloadedHome.title.raw, 'Persisted Home Title');
        assert.match(reloadedHome.content.raw, /Persisted across restart\./);

        const persistedMediaRes = await fetch(
          `${gateway2.localOrigin}/wp-content/gutendocs-media/pages/assets/persisted.png`,
          { headers: { Cookie: formatCookieHeader(cookieJar) } },
        );
        assert.equal(persistedMediaRes.status, 200);

        const afterRestartInspect = await (
          await fetch(`${gateway2.localOrigin}/wp-json/gd34-persist/v1/inspect`, {
            headers: authHeaders,
          })
        ).json();
        assert.deepEqual(afterRestartInspect, {
          option: null,
          themeMod: null,
          templateCount: 0,
          globalStylesCount: 0,
          navMenuExists: false,
          widgetTitle: null,
        });
      } finally {
        if (gateway2) await gateway2.stop().catch(() => {});
        if (session2) await session2.stop().catch(() => {});
      }
    });
  },
);

describe('P3 live-backend plugin compatibility', () => {
  let liveDir = null;
  let liveConfig = null;
  let liveReusable = null;
  let liveSessionVersion = null;
  let liveInitPromise = null;

  async function ensureLiveBackendSession() {
    if (liveReusable) {
      return {
        dir: liveDir,
        config: liveConfig,
        reusable: liveReusable,
        sessionVersion: liveSessionVersion,
      };
    }
    if (!liveInitPromise) {
      liveInitPromise = (async () => {
        liveDir = mkdtempSync(path.join(os.tmpdir(), 'gd34-p3-shared-'));
        writeMinimalProject(liveDir);
        // Initialize with client-js-fetch so assets/live-fetch.js exists on disk for P3b
        writeLiveBackendPlugin(liveDir, 'gd34-live-backend', { mode: 'client-js-fetch' });
        liveConfig = loadConfig(liveDir);
        const rawSession = await startPlaygroundSession({
          config: liveConfig,
          mode: 'build',
          includeDrafts: false,
        });
        liveSessionVersion = rawSession.wordpressVersion;
        liveReusable = createReusableBuildSession(rawSession);
        return liveReusable;
      })();
    }
    await liveInitPromise;
    return {
      dir: liveDir,
      config: liveConfig,
      reusable: liveReusable,
      sessionVersion: liveSessionVersion,
    };
  }

  function setLiveBackendMode(reusable, mode) {
    const pluginDir = reusable.assetRoots.plugins['gd34-live-backend'];
    writeTestModeFile(pluginDir, { mode });
    const modePath = path.join(pluginDir, 'gd-test-mode.json');
    assert.equal(existsSync(modePath), true, `Expected gd-test-mode.json to exist for mode "${mode}"`);
    const parsed = JSON.parse(readFileSync(modePath, 'utf8'));
    assert.equal(parsed.mode, mode, `Expected gd-test-mode.json mode to be "${mode}"`);
  }

  after(async () => {
    if (liveReusable) {
      await liveReusable.dispose().catch(() => {});
      liveReusable = null;
    } else if (liveInitPromise) {
      const s = await liveInitPromise.catch(() => null);
      await s?.dispose?.().catch(() => {});
    }
    if (liveDir) {
      rmSync(liveDir, { recursive: true, force: true });
      liveDir = null;
    }
  });

  it(
    'P3a-forms: live-backend plugin HTML forms to admin-ajax.php and wp-comments-post.php are rejected at build time',
    { timeout: 120_000 },
    async () => {
      const { config, reusable } = await ensureLiveBackendSession();
      const cases = [
        ['admin-ajax-form', /admin-ajax\.php/i],
        ['comments-post-form', /wp-comments-post\.php/i],
      ];

      for (const [mode, expectedRe] of cases) {
        setLiveBackendMode(reusable, mode);
        await assert.rejects(
          () =>
            runBuild({
              config,
              includeDrafts: false,
              startSession: () => reusable,
              stdout: createBufferStream(),
            }),
          (err) => err instanceof BuildError && err.stage === 'validate' && expectedRe.test(err.message),
          `Expected mode "${mode}" to fail static validation matching ${expectedRe}`,
        );
      }
    },
  );

  it(
    'P3a-links: live-backend plugin HTML links to wp-json, wp-login.php, and xmlrpc.php are rejected at build time',
    { timeout: 120_000 },
    async () => {
      const { config, reusable } = await ensureLiveBackendSession();
      const cases = [
        ['wp-json-link', /wp-json/i],
        ['wp-login-link', /wp-login\.php/i],
        ['xmlrpc-link', /xmlrpc\.php/i],
      ];

      for (const [mode, expectedRe] of cases) {
        setLiveBackendMode(reusable, mode);
        await assert.rejects(
          () =>
            runBuild({
              config,
              includeDrafts: false,
              startSession: () => reusable,
              stdout: createBufferStream(),
            }),
          (err) => err instanceof BuildError && err.stage === 'validate' && expectedRe.test(err.message),
          `Expected mode "${mode}" to fail static validation matching ${expectedRe}`,
        );
      }
    },
  );

  it(
    'P3b: local ?rest_route= link rejected at build time, while client-side JS fetch builds and fails with HTTP 404 after static deploy',
    { timeout: 120_000 },
    async () => {
      const { dir, config, reusable, sessionVersion } = await ensureLiveBackendSession();

      setLiveBackendMode(reusable, 'rest-route-link');
      await assert.rejects(
        () =>
          runBuild({
            config,
            includeDrafts: false,
            startSession: () => reusable,
            stdout: createBufferStream(),
          }),
        (err) => err instanceof BuildError && err.stage === 'validate' && /rest_route=/i.test(err.message),
      );

      setLiveBackendMode(reusable, 'client-js-fetch');
      const summary = await runBuild({
        config,
        includeDrafts: false,
        startSession: () => reusable,
        stdout: createBufferStream(),
      });
      assertWordPressVersionConsistency({ sessionVersion, buildSummary: summary, projectRoot: dir });

      const distDir = config.paths.output;
      const homeAst = parse5.parse(readFileSync(path.join(distDir, 'index.html'), 'utf8'));
      const liveFetchScript = assertHtmlAssetLink(homeAst, distDir, distDir, {
        tag: 'script',
        attr: 'src',
        filenamePattern: /^live-fetch-[a-f0-9]+\.js$/,
      });
      const jsBody = readFileSync(liveFetchScript.absPath, 'utf8');
      assert.match(jsBody, /\/wp-json\/gd34\/v1\/ping/);
      assert.match(jsBody, /\/wp-admin\/admin-ajax\.php/);

      const staticSrv = await serveStaticDirectory(distDir);
      try {
        assert.equal((await fetch(`${staticSrv.origin}/`)).status, 200);
        const sandbox = {
          window: {},
          fetch: (url, opts) => globalThis.fetch(new URL(url, staticSrv.origin), opts),
        };
        vm.runInNewContext(jsBody, sandbox, { filename: liveFetchScript.absPath });
        assert.equal(typeof sandbox.window.__gd34RunLiveRequests, 'function');
        const statuses = await sandbox.window.__gd34RunLiveRequests();
        assert.strictEqual(statuses.rest, 404);
        assert.strictEqual(statuses.ajax, 404);
      } finally {
        await staticSrv.close();
      }
    },
  );
});

test(
  'P5-failures: live plugin activation failures (WP_Error, uncaught Throwable, and abrupt fatal/exit) fail cleanly naming the plugin',
  { timeout: 120_000 },
  async () => {
    for (const [slug, failureKind, reasonRe] of [
      ['gd34-wp-error-plugin', 'wp_error', /Requires PHP|99\.0/i],
      ['gd34-throw-plugin', 'throwable', /gd34-activation-throw-boom/],
      ['gd34-fatal-plugin', 'fatal_exit', /terminated abruptly|exited abruptly|exit\/die/i],
    ]) {
      await withTempDir(`gd34-p5-${failureKind}-`, async (dir) => {
        writeMinimalProject(dir);
        writeFailingActivationPlugin(dir, slug, { failureKind });

        await assert.rejects(
          () => startPlaygroundSession({ config: loadConfig(dir), mode: 'build', includeDrafts: false }),
          (err) => err.stage === 'plugins' && err.message.includes(slug) && reasonRe.test(err.message),
          `Expected activation failure "${failureKind}" to report stage="plugins" naming "${slug}" and matching ${reasonRe}`,
        );
      });
    }
  },
);
