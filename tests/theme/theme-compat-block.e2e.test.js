import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as parse5 from 'parse5';
import { discoverBlocks } from '../../src/blocks/index.js';
import { BuildError, resolveSearchResultUrl, runBuild } from '../../src/build/index.js';
import { findElements, getAttr, getTextContent, hasAttr } from '../../src/build/html-utils.js';
import { loadConfig } from '../../src/config/index.js';
import * as content from '../../src/content/index.js';
import {
  resolveWordPressStorageLayout,
  scanProjectDocuments,
  startPlaygroundSession,
} from '../../src/playground/index.js';
import {
  assertHtmlAssetLink,
  assertPopulatedGutendocsSlots,
  assertWordPressVersionConsistency,
  collectCookieJar,
  createBufferStream,
  createReusableBuildSession,
  extractThemesPhpSlugs,
  formatCookieHeader,
  queryBuiltPagefind,
  withTempDir,
  writeChildTheme,
  writeDocsFixture,
  writeStandardBlockTheme,
} from '../helpers/compat-fixtures.js';

const LEAKED_HTML_RE =
  /127\.0\.0\.1|localhost|\/wp-admin|\/wp-json|\?rest_route=|admin-ajax\.php|wp-comments-post\.php|wp-login\.php|xmlrpc\.php/i;

function assertEditorStylesheetLink(editorHtml, filenameRe) {
  const ast = parse5.parse(editorHtml);
  const found = findElements(ast, (node) => {
    if (node.tagName !== 'link') return false;
    const relTokens = (getAttr(node, 'rel') || '').toLowerCase().trim().split(/\s+/);
    if (!relTokens.includes('stylesheet')) return false;
    return filenameRe.test(getAttr(node, 'href') || '');
  });
  assert.ok(found.length >= 1, `Expected editor <link rel="stylesheet"> matching ${filenameRe}`);
}

async function startDirectEditSession(config) {
  const blockRegistry = discoverBlocks({ blocks: config.paths.blocks });
  const { documents } = scanProjectDocuments(config, content, {
    includeDrafts: true,
    parseOptions: { directives: blockRegistry.directives, fencedCode: blockRegistry.fencedCode },
    collectErrors: false,
  });
  return startPlaygroundSession({
    config,
    documents,
    blockRegistry,
    mode: 'edit',
    host: '127.0.0.1',
    port: 0,
  });
}

async function openDirectEditSession(session, postId) {
  const origin = session.playgroundOrigin;
  const editorRes = await fetch(`${origin}/wp-admin/post.php?post=${postId}&action=edit`, {
    redirect: 'manual',
  });
  assert.equal(editorRes.status, 200, `Expected block editor for post ${postId} to return HTTP 200`);
  const cookieJar = collectCookieJar(new Map(), editorRes);
  const editorHtml = await editorRes.text();
  const nonceMatch =
    editorHtml.match(/wpApiSettings\s*=\s*\{[^}]*"nonce"\s*:\s*"([a-f0-9]+)"/i) ||
    editorHtml.match(/createNonceMiddleware\(\s*"([a-f0-9]+)"\s*\)/i);
  assert.ok(nonceMatch, 'Expected WP REST nonce in block editor HTML');
  const restNonce = nonceMatch[1];
  return {
    origin,
    cookieJar,
    restNonce,
    editorHtml,
    authHeaders: {
      Cookie: formatCookieHeader(cookieJar),
      Origin: origin,
      'X-WP-Nonce': restNonce,
    },
  };
}

function atomicCopyFileSync(src, dest) {
  const tmpPath = path.join(
    path.dirname(dest),
    `.${path.basename(dest)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  try {
    copyFileSync(src, tmpPath);
    renameSync(tmpPath, dest);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

function listAssets(distDir) {
  const assetsDir = path.join(distDir, 'assets');
  if (!existsSync(assetsDir)) return [];
  return readdirSync(assetsDir).sort();
}

function writeConfig(projectDir, { title = 'Theme Compat Docs', theme }) {
  writeFileSync(
    path.join(projectDir, 'gutendocs.json'),
    JSON.stringify({ version: 1, title, theme }, null, 2),
    'utf8',
  );
}

async function fetchFirstOk(origin, candidatePaths, cookieHeader) {
  const headers = cookieHeader ? { Cookie: cookieHeader } : {};
  for (const relPath of candidatePaths) {
    const res = await fetch(`${origin}${relPath}`, { redirect: 'manual', headers });
    if (res.status === 200) {
      return { path: relPath, body: await res.text() };
    }
    await res.body?.cancel?.().catch(() => {});
  }
  return null;
}

test(
  'T1a: stock twentytwentyfive direct selection (edit + build + assets/importmap + Pagefind + version)',
  { timeout: 120_000 },
  async () => {
    await withTempDir('gd34-t1a-stock-', async (dir) => {
      writeConfig(dir, { theme: 'twentytwentyfive' });
      await writeDocsFixture(dir, { includePosts: false, includeFeaturedImage: true });

      const config = loadConfig(dir);
      let session = null;
      let sessionVersion = null;
      try {
        session = await startDirectEditSession(config);
        sessionVersion = session.wordpressVersion;
        assert.equal(session.theme, 'twentytwentyfive');

        const homeId = session.keyToPostId['pages/index'];
        const { origin, cookieJar, authHeaders } = await openDirectEditSession(session, homeId);

        const stockCss = await fetchFirstOk(
          origin,
          [
            '/wp-content/themes/twentytwentyfive/style.min.css',
            '/wp-content/themes/twentytwentyfive/style.css',
          ],
          formatCookieHeader(cookieJar),
        );
        assert.ok(stockCss, 'Expected stock twentytwentyfive stylesheet to return HTTP 200');

        const homeEditRes = await fetch(`${origin}/wp-json/wp/v2/pages/${homeId}?context=edit`, {
          headers: authHeaders,
        });
        assert.equal(homeEditRes.status, 200);
        const homeEdit = await homeEditRes.json();
        assert.ok(homeEdit.featured_media > 0, 'Expected Featured Image attachment on pages/index');

        const themesRes = await fetch(`${origin}/wp-admin/themes.php`, {
          redirect: 'manual',
          headers: { Cookie: formatCookieHeader(cookieJar) },
        });
        assert.equal(themesRes.status, 200);
        assert.deepEqual(extractThemesPhpSlugs(await themesRes.text()), ['gutendocs', 'twentytwentyfive']);

        const sharedLayout = resolveWordPressStorageLayout(dir, {
          storage: config.wordpressStorage ?? 'shared',
          wpVersion: session.wordpressVersion,
        });
        const sharedHeaderPath = path.join(sharedLayout.coreDir, 'wp-content', 'themes', 'twentytwentyfive', 'parts', 'header.html');
        const sharedHeaderBefore = readFileSync(sharedHeaderPath, 'utf8');
        const themeSaveRes = await fetch(`${origin}/wp-json/wp/v2/template-parts`, {
          method: 'POST',
          headers: { ...authHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            slug: 'header',
            title: 'Header',
            status: 'publish',
            area: 'header',
            content: `${sharedHeaderBefore}\n<!-- wp:paragraph {"className":"gd54-stock-save"} -->\n<p class="gd54-stock-save">GD54_STOCK_HEADER</p>\n<!-- /wp:paragraph -->`,
          }),
        });
        assert.ok(themeSaveRes.status === 200 || themeSaveRes.status === 201, `template-part save failed: ${themeSaveRes.status}`);
        assert.equal(existsSync(path.join(dir, 'themes', 'twentytwentyfive', 'style.css')), true);
        assert.match(readFileSync(path.join(dir, 'themes', 'twentytwentyfive', 'parts', 'header.html'), 'utf8'), /GD54_STOCK_HEADER/);
        assert.equal(readFileSync(sharedHeaderPath, 'utf8'), sharedHeaderBefore, 'shared cache stock theme must stay untouched');

        const saveRes = await fetch(`${origin}/wp-json/wp/v2/pages/${homeId}`, {
          method: 'POST',
          headers: {
            ...authHeaders,
            'Content-Type': 'application/json',
            'X-Gutendocs-Key': 'pages/index',
            'X-Gutendocs-Base-Hash': homeEdit.gutendocs.baseHash,
          },
          body: JSON.stringify({
            title: 'Home Edited Stock',
            content:
              '<!-- wp:paragraph -->\n<p>Unique home token: gd34-home-alpha.</p>\n<!-- /wp:paragraph -->\n\n<!-- wp:heading -->\n<h2 class="wp-block-heading">Overview</h2>\n<!-- /wp:heading -->\n\n<!-- wp:paragraph -->\n<p>Welcome to the compatibility site.</p>\n<!-- /wp:paragraph -->\n\n<!-- wp:heading -->\n<h2 class="wp-block-heading">Setup</h2>\n<!-- /wp:heading -->\n\n<!-- wp:paragraph -->\n<p>Read the <a href="./guide.md">Guide</a> or the <a href="https://example.org/docs-ref">External Ref</a>.</p>\n<!-- /wp:paragraph -->',
          }),
        });
        assert.equal(saveRes.status, 200);
        assert.match(readFileSync(path.join(dir, 'docs', 'pages', 'index.md'), 'utf8'), /Home Edited Stock/);
      } finally {
        if (session) await session.stop().catch(() => {});
      }

      const summary = await runBuild({ config, includeDrafts: false, stdout: createBufferStream() });
      assertWordPressVersionConsistency({ sessionVersion, buildSummary: summary, projectRoot: dir });

      const distDir = config.paths.output;
      const homeHtml = readFileSync(path.join(distDir, 'index.html'), 'utf8');
      const guideHtml = readFileSync(path.join(distDir, 'guide', 'index.html'), 'utf8');

      for (const html of [homeHtml, guideHtml]) {
        assert.doesNotMatch(html, LEAKED_HTML_RE);
      }
      assert.match(homeHtml, /Home Edited Stock/);
      assert.match(homeHtml, /gd34-home-alpha/);
      assert.equal(homeHtml.includes('data-gutendocs='), false);
      assert.match(guideHtml, /id="setup"/);
      assert.match(guideHtml, /id="setup-2"/);

      const homeAst = parse5.parse(homeHtml);
      const guideAst = parse5.parse(guideHtml);
      const assets = listAssets(distDir);
      assert.equal(assets.some((f) => /^gutendocs-client-/.test(f)), false);
      for (const assetFile of assets) {
        if (/\.(?:js|css)$/i.test(assetFile)) {
          const assetBody = readFileSync(path.join(distDir, 'assets', assetFile), 'utf8');
          assert.doesNotMatch(assetBody, LEAKED_HTML_RE, `Unexpected leak in dist/assets/${assetFile}`);
        }
      }

      // twentytwentyfive calls wp_style_add_data(..., 'path', ...), so WordPress inlines its
      // small style.min.css into <style id="twentytwentyfive-style-inline-css"> rather than
      // emitting an external stylesheet link. Accept either bundled .css or non-empty inline CSS.
      const hasBundledCss = assets.some((f) => /\.css$/.test(f));
      const inlineThemeStyle = findElements(
        homeAst,
        (n) => n.tagName === 'style' && getAttr(n, 'id') === 'twentytwentyfive-style-inline-css',
      )[0];
      assert.ok(
        hasBundledCss || (inlineThemeStyle && getTextContent(inlineThemeStyle).trim().length > 0),
        `Expected twentytwentyfive CSS via dist/assets/*.css or <style id="twentytwentyfive-style-inline-css">; assets=${assets.join(', ')}`,
      );
      assert.equal(
        findElements(
          homeAst,
          (n) => n.tagName === 'style' && getAttr(n, 'id') === 'global-styles-inline-css',
        ).length,
        1,
        'Expected WordPress global-styles-inline-css in twentytwentyfive output',
      );
      assert.ok(
        assets.some((f) => /\.woff2$/.test(f)),
        `Expected bundled twentytwentyfive .woff2 fonts in dist/assets/, got: ${assets.join(', ')}`,
      );
      assert.match(homeHtml, /assets\/[^"'\s()]+\.woff2/);
      assert.match(guideHtml, /\.\.\/assets\/[^"'\s()]+\.woff2/);

      assert.ok(
        assets.some((f) => /\.js$/.test(f)),
        `Expected bundled twentytwentyfive JS script modules in dist/assets/, got: ${assets.join(', ')}`,
      );
      for (const [label, ast, pageDir, expectedPrefix] of [
        ['index.html', homeAst, distDir, './assets/'],
        ['guide/index.html', guideAst, path.join(distDir, 'guide'), '../assets/'],
      ]) {
        const importMaps = findElements(
          ast,
          (n) =>
            n.tagName === 'script' &&
            (getAttr(n, 'type') || '').trim().toLowerCase() === 'importmap',
        );
        assert.ok(importMaps.length >= 1, `Expected <script type="importmap"> in ${label}`);
        for (const mapNode of importMaps) {
          const parsed = JSON.parse(getTextContent(mapNode));
          assert.ok(parsed && typeof parsed.imports === 'object', `Expected imports object in ${label}`);
          const entries = Object.entries(parsed.imports);
          assert.ok(entries.length > 0, `Expected non-empty importmap entries in ${label}`);
          for (const [specifier, mappedUrl] of entries) {
            assert.equal(typeof mappedUrl, 'string', `Expected string URL for "${specifier}" in ${label}`);
            assert.ok(
              mappedUrl.startsWith(expectedPrefix),
              `Expected importmap "${specifier}" in ${label} to start with "${expectedPrefix}", got "${mappedUrl}"`,
            );
            assert.doesNotMatch(mappedUrl, /127\.0\.0\.1|localhost/);
            assert.equal(
              existsSync(path.resolve(pageDir, mappedUrl)),
              true,
              `Expected importmap target "${mappedUrl}" from ${label} to exist on disk`,
            );
          }
        }
      }

      const heroImg = findElements(homeAst, (n) => n.tagName === 'img')[0];
      assert.ok(heroImg, 'Expected Featured Image <img> rendered by twentytwentyfive');
      assert.match(getAttr(heroImg, 'src') || '', /^assets\/hero-[a-f0-9]+\.png$/);
      assert.match(getAttr(heroImg, 'srcset') || '', /480w/);

      const pfBodies = findElements(guideAst, (n) => hasAttr(n, 'data-pagefind-body'));
      assert.equal(pfBodies.length, 1);
      assert.equal(pfBodies[0].tagName, 'main');
      assert.ok(
        findElements(homeAst, (n) => n.tagName === 'a' && getAttr(n, 'href') === 'guide/').length >= 1,
      );
      assert.ok(
        findElements(
          homeAst,
          (n) => n.tagName === 'a' && getAttr(n, 'href') === 'https://example.org/docs-ref',
        ).length >= 1,
      );

      const homeSearch = await queryBuiltPagefind(distDir, 'gd34-home-alpha', { mountPrefix: '/' });
      assert.equal(homeSearch.items.length, 1);

      const rootSearch = await queryBuiltPagefind(distDir, 'gd34-guide-beta', { mountPrefix: '/' });
      assert.equal(rootSearch.items.length, 1);
      assert.equal(
        resolveSearchResultUrl(rootSearch.items[0].url, `${rootSearch.base}guide/`, '../'),
        `${rootSearch.base}guide/`,
      );

      const subSearch = await queryBuiltPagefind(distDir, 'gd34-guide-beta', {
        mountPrefix: '/sub/docs/',
      });
      assert.equal(subSearch.items.length, 1);
      assert.equal(
        resolveSearchResultUrl(subSearch.items[0].url, `${subSearch.base}guide/`, '../'),
        `${subSearch.base}guide/`,
      );

      // GD-54: a default project on the exact same shared cache still sees zero stock themes
      await withTempDir('gd54-default-cache-', async (defaultDir) => {
        writeConfig(defaultDir, { theme: 'gutendocs' });
        await writeDocsFixture(defaultDir, { includePosts: false, includeFeaturedImage: false });
        const defaultSession = await startDirectEditSession(loadConfig(defaultDir));
        try {
          assert.equal(defaultSession.installed, false);
          assert.equal(defaultSession.wordpressVersion, sessionVersion);
          const defThemesRes = await fetch(`${defaultSession.playgroundOrigin}/wp-admin/themes.php`, { redirect: 'manual' });
          assert.equal(defThemesRes.status, 200);
          assert.deepEqual(extractThemesPhpSlugs(await defThemesRes.text()), ['gutendocs']);
        } finally {
          await defaultSession.stop().catch(() => {});
        }
      });
    });
  },
);

test(
  'T1a-precedence: themes/<slug> overrides stock twentytwentyfive and malformed/missing theme slugs fail fast',
  { timeout: 120_000 },
  async () => {
    await withTempDir('gd34-t1a-override-', async (dir) => {
      writeConfig(dir, { theme: 'twentytwentyfive' });
      await writeDocsFixture(dir, { includePosts: false, includeFeaturedImage: false });

      const overrideDir = path.join(dir, 'themes', 'twentytwentyfive');
      mkdirSync(path.join(overrideDir, 'templates'), { recursive: true });
      writeFileSync(
        path.join(overrideDir, 'style.css'),
        '/*\nTheme Name: Project Override TTF\nVersion: 1.0.0\n*/\n',
        'utf8',
      );
      writeFileSync(path.join(overrideDir, 'theme.json'), JSON.stringify({ version: 3 }), 'utf8');
      writeFileSync(
        path.join(overrideDir, 'templates', 'index.html'),
        '<!-- wp:group {"tagName":"main"} --><main class="wp-block-group"><!-- wp:html --><span data-gd34-project-override="1"></span><!-- /wp:html --><!-- wp:post-title {"level":1} /--><!-- wp:post-content /--></main><!-- /wp:group -->',
        'utf8',
      );

      const config = loadConfig(dir);
      const summary = await runBuild({ config, includeDrafts: false, stdout: createBufferStream() });
      assertWordPressVersionConsistency({ buildSummary: summary, projectRoot: dir });
      assert.match(readFileSync(path.join(config.paths.output, 'index.html'), 'utf8'), /data-gd34-project-override="1"/);

      // Malformed project theme folder without style.css fails fast
      mkdirSync(path.join(dir, 'themes', 'broken-no-style'), { recursive: true });
      writeConfig(dir, { theme: 'broken-no-style' });
      await assert.rejects(
        () => runBuild({ config: loadConfig(dir), includeDrafts: false, stdout: createBufferStream() }),
        (err) => err.stage === 'themes' && /broken-no-style/.test(err.message) && /style\.css/i.test(err.message),
      );

      // Missing stock theme slug fails cleanly at preflight
      writeConfig(dir, { theme: 'missing-stock-theme-gd34' });
      await assert.rejects(
        () => runBuild({ config: loadConfig(dir), includeDrafts: false, stdout: createBufferStream() }),
        (err) => err.stage === 'themes' && /missing-stock-theme-gd34/.test(err.message),
      );
    });
  },
);

test(
  'T1b: standard project block theme with functions.php & local fonts (without vs with placeholders)',
  { timeout: 120_000 },
  async () => {
    await withTempDir('gd34-t1b-std-block-', async (dir) => {
      writeConfig(dir, { theme: 'std-block' });
      await writeDocsFixture(dir, { includePosts: true, includeFeaturedImage: true });
      writeStandardBlockTheme(dir, 'std-block', { withSlots: false, withFunctions: true });

      const config = loadConfig(dir);
      const rawSession = await startPlaygroundSession({
        config,
        mode: 'build',
        includeDrafts: false,
      });
      const reusable = createReusableBuildSession(rawSession);

      try {
        const noSlotsSummary = await runBuild({
          config,
          includeDrafts: false,
          startSession: () => reusable,
          stdout: createBufferStream(),
        });
        assertWordPressVersionConsistency({
          sessionVersion: rawSession.wordpressVersion,
          buildSummary: noSlotsSummary,
          projectRoot: dir,
        });

        const distDir = config.paths.output;
        const noSlotsHome = readFileSync(path.join(distDir, 'index.html'), 'utf8');
        const noSlotsHomeAst = parse5.parse(noSlotsHome);
        const noSlotsAssets = listAssets(distDir);
        assertHtmlAssetLink(noSlotsHomeAst, distDir, distDir, {
          tag: 'link',
          attr: 'href',
          filenamePattern: /^block-theme-[a-f0-9]+\.css$/,
        });
        assert.ok(noSlotsAssets.some((f) => /^test-font-[a-f0-9]+\.woff2$/.test(f)));
        assert.match(noSlotsHome, /assets\/test-font-[a-f0-9]+\.woff2/);
        assert.equal(noSlotsHome.includes('data-gutendocs='), false);
        assert.equal(noSlotsAssets.some((f) => /^gutendocs-client-/.test(f)), false);
        assert.equal(
          findElements(noSlotsHomeAst, (n) => hasAttr(n, 'data-pagefind-body')).length,
          1,
        );
        const postHitNoSlots = await queryBuiltPagefind(distDir, 'gd34-post-gamma', {
          mountPrefix: '/',
        });
        assert.equal(postHitNoSlots.items.length, 1);

        // Swap non-PHP template parts and templates inside the mounted theme root for pass 2
        await withTempDir('gd34-t1b-slots-', async (slotsTmpDir) => {
          const slotsThemeDir = writeStandardBlockTheme(slotsTmpDir, 'std-block', {
            withSlots: true,
            withFunctions: true,
          });
          const mountedThemeDir = path.join(config.paths.themes, 'std-block');
          for (const rel of [
            path.join('parts', 'header.html'),
            path.join('parts', 'footer.html'),
            path.join('templates', 'index.html'),
            path.join('templates', 'page.html'),
            path.join('templates', 'single.html'),
          ]) {
            atomicCopyFileSync(path.join(slotsThemeDir, rel), path.join(mountedThemeDir, rel));
          }
        });

        const withSlotsSummary = await runBuild({
          config,
          includeDrafts: false,
          startSession: () => reusable,
          stdout: createBufferStream(),
        });
        assertWordPressVersionConsistency({
          sessionVersion: rawSession.wordpressVersion,
          buildSummary: withSlotsSummary,
          projectRoot: dir,
        });

        const withSlotsGuide = readFileSync(path.join(distDir, 'guide', 'index.html'), 'utf8');
        const guideAst = parse5.parse(withSlotsGuide);
        assertPopulatedGutendocsSlots(guideAst, ['sidebar', 'toc', 'prev-next', 'search'], {
          expectTocAnchor: '#setup-2',
        });
        const clientScript = assertHtmlAssetLink(guideAst, distDir, path.join(distDir, 'guide'), {
          tag: 'script',
          attr: 'src',
          filenamePattern: /^gutendocs-client-[a-f0-9]+\.js$/,
        });
        assert.equal(getAttr(clientScript.node, 'data-gutendocs-root'), '../');
        assert.equal(findElements(guideAst, (n) => hasAttr(n, 'data-pagefind-body')).length, 1);
        assert.ok(findElements(guideAst, (n) => hasAttr(n, 'data-pagefind-ignore')).length >= 3);

        const guideHit = await queryBuiltPagefind(distDir, 'gd34-guide-beta', {
          mountPrefix: '/sub/docs/',
        });
        assert.equal(guideHit.items.length, 1);
        assert.equal(
          (await queryBuiltPagefind(distDir, 'HeaderChromeUniqueToken', { mountPrefix: '/' })).items
            .length,
          0,
        );
        assert.equal(
          (await queryBuiltPagefind(distDir, 'FooterChromeUniqueToken', { mountPrefix: '/' })).items
            .length,
          0,
        );
      } finally {
        await reusable.dispose().catch(() => {});
      }
    });
  },
);

test(
  'T1b-stock-post: unmodified stock twentytwentyfive single.html rejects posts at build validation',
  { timeout: 120_000 },
  async () => {
    // Unmodified stock twentytwentyfive single.html emits author/category/comments markup rejected at build validation
    await withTempDir('gd34-t1b-stock-post-', async (dir) => {
      writeConfig(dir, { theme: 'twentytwentyfive' });
      await writeDocsFixture(dir, { includePosts: true, includeFeaturedImage: false });

      await assert.rejects(
        () => runBuild({ config: loadConfig(dir), includeDrafts: false, stdout: createBufferStream() }),
        (err) =>
          err instanceof BuildError &&
          err.stage === 'validate' &&
          err.path === 'posts/release.md' &&
          /wp-comments-post\.php|Leaked local Playground\/session URL|author|category/i.test(err.message),
      );
    });
  },
);

test(
  'T4b: child theme with stock twentytwentyfive parent across edit, build, slots, and Pagefind',
  { timeout: 120_000 },
  async () => {
    // Subcase B: stock twentytwentyfive parent + thin block child overriding page.html and single.html
    await withTempDir('gd34-t4-stock-child-', async (dir) => {
      writeConfig(dir, { theme: 'ttf-child' });
      await writeDocsFixture(dir, { includePosts: true, includeFeaturedImage: true });
      writeChildTheme(dir, 'ttf-child', {
        parentSlug: 'twentytwentyfive',
        withSlots: true,
        isBlockChild: true,
      });

      const config = loadConfig(dir);
      let session = null;
      let sessionVersion = null;
      try {
        session = await startDirectEditSession(config);
        sessionVersion = session.wordpressVersion;
        assert.equal(session.theme, 'ttf-child');

        const homeId = session.keyToPostId['pages/index'];
        const { origin, cookieJar, editorHtml } = await openDirectEditSession(session, homeId);
        const cookieHeader = formatCookieHeader(cookieJar);
        assertEditorStylesheetLink(editorHtml, /ttf-child\/assets\/child\.css/);

        const childCssRes = await fetch(
          `${origin}/wp-content/themes/ttf-child/assets/child.css`,
          { headers: { Cookie: cookieHeader } },
        );
        assert.equal(childCssRes.status, 200, 'Expected child theme asset to return HTTP 200');

        const parentCss = await fetchFirstOk(
          origin,
          [
            '/wp-content/themes/twentytwentyfive/style.min.css',
            '/wp-content/themes/twentytwentyfive/style.css',
          ],
          cookieHeader,
        );
        assert.ok(parentCss, 'Expected stock parent twentytwentyfive stylesheet to return HTTP 200');
        const childThemesRes = await fetch(`${origin}/wp-admin/themes.php`, {
          redirect: 'manual',
          headers: { Cookie: cookieHeader },
        });
        assert.equal(childThemesRes.status, 200);
        assert.deepEqual(extractThemesPhpSlugs(await childThemesRes.text()), ['gutendocs', 'ttf-child', 'twentytwentyfive']);
      } finally {
        if (session) await session.stop().catch(() => {});
      }

      const summary = await runBuild({ config, includeDrafts: false, stdout: createBufferStream() });
      assertWordPressVersionConsistency({ sessionVersion, buildSummary: summary, projectRoot: dir });

      const distDir = config.paths.output;
      const homeHtml = readFileSync(path.join(distDir, 'index.html'), 'utf8');
      const guideHtml = readFileSync(path.join(distDir, 'guide', 'index.html'), 'utf8');
      const postHtml = readFileSync(path.join(distDir, 'posts', 'release', 'index.html'), 'utf8');
      assert.match(homeHtml, /data-gd34-child-template="1"/);
      assert.match(guideHtml, /data-gd34-child-template="1"/);
      assert.match(postHtml, /data-gd34-child-template="1"/);

      const guideAst = parse5.parse(guideHtml);
      assertPopulatedGutendocsSlots(guideAst, ['sidebar', 'toc', 'prev-next', 'search']);

      const postAst = parse5.parse(postHtml);
      assertHtmlAssetLink(postAst, distDir, path.join(distDir, 'posts', 'release'), {
        tag: 'link',
        attr: 'href',
        filenamePattern: /^child-[a-f0-9]+\.css$/,
      });
      assertPopulatedGutendocsSlots(postAst, ['sidebar', 'toc', 'search']);
      const postPrevNext = findElements(postAst, (n) => getAttr(n, 'data-gutendocs') === 'prev-next')[0];
      assert.ok(postPrevNext, 'Expected hidden empty prev-next slot on singleton post');
      assert.equal(hasAttr(postPrevNext, 'hidden'), true, 'Singleton post prev-next slot must be hidden');
      assert.equal(
        findElements(postPrevNext, (n) => n.tagName === 'a').length,
        0,
        'Singleton post prev-next slot must not link to pages',
      );
      const postHit = await queryBuiltPagefind(distDir, 'gd34-post-gamma', {
        mountPrefix: '/sub/docs/',
      });
      assert.equal(postHit.items.length, 1);
      assert.equal((await queryBuiltPagefind(distDir, 'ChildFooterChrome')).items.length, 0);
    });
  },
);
