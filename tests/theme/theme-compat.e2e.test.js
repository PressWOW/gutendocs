import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as parse5 from 'parse5';
import { BuildError, resolveSearchResultUrl, runBuild } from '../../src/build/index.js';
import { findElements, getAttr, getTextContent, hasAttr } from '../../src/build/html-utils.js';
import { loadConfig } from '../../src/config/index.js';
import { startEditGateway, startPlaygroundSession } from '../../src/playground/index.js';
import {
  assertHtmlAssetLink,
  assertPopulatedGutendocsSlots,
  assertWordPressVersionConsistency,
  authenticateEditSession,
  createBufferStream,
  formatCookieHeader,
  queryBuiltPagefind,
  withTempDir,
  writeChildTheme,
  writeClassicPhpTheme,
  writeDocsFixture,
  writeHybridTheme,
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
      let gateway = null;
      let sessionVersion = null;
      try {
        session = await startPlaygroundSession({ config, mode: 'edit', includeDrafts: true });
        sessionVersion = session.wordpressVersion;
        assert.equal(session.theme, 'twentytwentyfive');

        gateway = await startEditGateway({ session, host: '127.0.0.1', port: 0 });
        const homeId = session.keyToPostId['pages/index'];
        const { cookieJar, authHeaders } = await authenticateEditSession(gateway, homeId);

        const stockCss = await fetchFirstOk(
          gateway.localOrigin,
          [
            '/wp-content/themes/twentytwentyfive/style.min.css',
            '/wp-content/themes/twentytwentyfive/style.css',
          ],
          formatCookieHeader(cookieJar),
        );
        assert.ok(stockCss, 'Expected stock twentytwentyfive stylesheet to return HTTP 200 via gateway');

        const homeEditRes = await fetch(`${gateway.localOrigin}/wp-json/wp/v2/pages/${homeId}?context=edit`, {
          headers: authHeaders,
        });
        assert.equal(homeEditRes.status, 200);
        const homeEdit = await homeEditRes.json();
        assert.ok(homeEdit.featured_media > 0, 'Expected Featured Image attachment on pages/index');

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
            title: 'Home Edited Stock',
            content:
              '<!-- wp:paragraph -->\n<p>Unique home token: gd34-home-alpha.</p>\n<!-- /wp:paragraph -->\n\n<!-- wp:heading -->\n<h2 class="wp-block-heading">Overview</h2>\n<!-- /wp:heading -->\n\n<!-- wp:paragraph -->\n<p>Welcome to the compatibility site.</p>\n<!-- /wp:paragraph -->\n\n<!-- wp:heading -->\n<h2 class="wp-block-heading">Setup</h2>\n<!-- /wp:heading -->\n\n<!-- wp:paragraph -->\n<p>Read the <a href="./guide.md">Guide</a> or the <a href="https://example.org/docs-ref">External Ref</a>.</p>\n<!-- /wp:paragraph -->',
          }),
        });
        assert.equal(saveRes.status, 200);
        assert.match(readFileSync(path.join(dir, 'docs', 'pages', 'index.md'), 'utf8'), /Home Edited Stock/);
      } finally {
        if (gateway) await gateway.stop().catch(() => {});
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
      const noSlotsSummary = await runBuild({
        config,
        includeDrafts: false,
        stdout: createBufferStream(),
      });
      assertWordPressVersionConsistency({ buildSummary: noSlotsSummary, projectRoot: dir });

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

      // Re-run with explicit Gutendocs slots and Pagefind markers
      writeStandardBlockTheme(dir, 'std-block', { withSlots: true, withFunctions: true });
      const withSlotsSummary = await runBuild({
        config,
        includeDrafts: false,
        stdout: createBufferStream(),
      });
      assertWordPressVersionConsistency({ buildSummary: withSlotsSummary, projectRoot: dir });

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
  'T2a: classic PHP theme (edit + Featured Image + profile/pingback + wp_list_pages + build without slots)',
  { timeout: 120_000 },
  async () => {
    await withTempDir('gd34-t2a-classic-', async (dir) => {
      writeConfig(dir, { theme: 'classic-php' });
      await writeDocsFixture(dir, { includePosts: true, includeFeaturedImage: true });
      writeClassicPhpTheme(dir, 'classic-php', {
        withSlots: false,
        semanticWrapper: true,
        includeTitleTagSupport: true,
        includeProfileLink: true,
        includePingbackLink: true,
      });

      const config = loadConfig(dir);
      let session = null;
      let gateway = null;
      let sessionVersion = null;
      try {
        session = await startPlaygroundSession({ config, mode: 'edit', includeDrafts: true });
        sessionVersion = session.wordpressVersion;
        assert.equal(session.theme, 'classic-php');

        gateway = await startEditGateway({ session, host: '127.0.0.1', port: 0 });
        const homeId = session.keyToPostId['pages/index'];
        const { cookieJar, editorHtml, authHeaders } = await authenticateEditSession(gateway, homeId);

        assertEditorStylesheetLink(editorHtml, /classic-editor\.css/);
        const editorCssRes = await fetch(
          `${gateway.localOrigin}/wp-content/themes/classic-php/assets/classic-editor.css`,
          { headers: { Cookie: formatCookieHeader(cookieJar) } },
        );
        assert.equal(editorCssRes.status, 200);

        const types = await (
          await fetch(`${gateway.localOrigin}/wp-json/wp/v2/types?context=edit`, {
            headers: authHeaders,
          })
        ).json();
        assert.equal(types.page?.supports?.thumbnail, true);
        assert.equal(types.post?.supports?.thumbnail, true);

        const homeEdit = await (
          await fetch(`${gateway.localOrigin}/wp-json/wp/v2/pages/${homeId}?context=edit`, {
            headers: authHeaders,
          })
        ).json();
        assert.ok(homeEdit.featured_media > 0);

        const saveRes = await fetch(`${gateway.localOrigin}/wp-json/wp/v2/pages/${homeId}`, {
          method: 'POST',
          headers: {
            ...authHeaders,
            'Content-Type': 'application/json',
            'X-Gutendocs-Key': 'pages/index',
            'X-Gutendocs-Source-Generation': homeEdit.gutendocs.sourceGeneration,
            'X-Gutendocs-Base-Hash': homeEdit.gutendocs.baseHash,
          },
          body: JSON.stringify({ title: 'Home Classic Saved' }),
        });
        assert.equal(saveRes.status, 200);
        assert.match(
          readFileSync(path.join(dir, 'docs', 'pages', 'index.md'), 'utf8'),
          /Home Classic Saved/,
        );
      } finally {
        if (gateway) await gateway.stop().catch(() => {});
        if (session) await session.stop().catch(() => {});
      }

      // Build pass 1: semantic wrapper without Gutendocs slots
      const summary1 = await runBuild({ config, includeDrafts: false, stdout: createBufferStream() });
      assertWordPressVersionConsistency({ sessionVersion, buildSummary: summary1, projectRoot: dir });

      const distDir = config.paths.output;
      const homeHtml = readFileSync(path.join(distDir, 'index.html'), 'utf8');
      const guideHtml = readFileSync(path.join(distDir, 'guide', 'index.html'), 'utf8');
      const postHtml = readFileSync(path.join(distDir, 'posts', 'release', 'index.html'), 'utf8');

      assert.match(homeHtml, /Home Classic Saved/);
      assert.match(homeHtml, /data-classic-template="page"/);
      assert.match(guideHtml, /data-classic-template="page"/);
      assert.match(postHtml, /data-classic-template="single"/);

      const homeAst = parse5.parse(homeHtml);
      assert.ok(
        findElements(
          homeAst,
          (n) => n.tagName === 'a' && getAttr(n, 'href') === 'https://example.org/docs-ref',
        ).length >= 1,
      );
      assert.ok(
        findElements(
          homeAst,
          (n) => n.tagName === 'a' && getAttr(n, 'href') === 'https://forms.example.invalid/contact',
        ).length >= 1,
        'Expected static external <a href> form alternative to remain allowed',
      );
      assert.equal(findElements(homeAst, (n) => n.tagName === 'title').length, 1);
      assert.equal(
        findElements(
          homeAst,
          (n) =>
            n.tagName === 'link' &&
            getAttr(n, 'rel') === 'profile' &&
            getAttr(n, 'href') === 'https://gmpg.org/xfn/11',
        ).length,
        1,
        'Expected exact rel="profile" link to be preserved',
      );
      assert.equal(
        findElements(homeAst, (n) => n.tagName === 'link' && getAttr(n, 'rel') === 'pingback').length,
        0,
        'Expected rel="pingback" to be stripped',
      );
      assert.doesNotMatch(homeHtml, /xmlrpc\.php/);

      const classicCss = assertHtmlAssetLink(homeAst, distDir, distDir, {
        tag: 'link',
        attr: 'href',
        filenamePattern: /^classic-[a-f0-9]+\.css$/,
      });
      const classicCssBody = readFileSync(classicCss.absPath, 'utf8');
      const badgeMatch = classicCssBody.match(/url\(\s*["']?([^"')]*badge-[a-f0-9]+\.svg)["']?\s*\)/i);
      assert.ok(badgeMatch, `Expected rewritten badge-*.svg url() inside classic CSS, got:\n${classicCssBody}`);
      assert.equal(
        existsSync(path.resolve(path.dirname(classicCss.absPath), badgeMatch[1])),
        true,
        `Expected CSS url("${badgeMatch[1]}") to exist on disk`,
      );
      assertHtmlAssetLink(homeAst, distDir, distDir, {
        tag: 'script',
        attr: 'src',
        filenamePattern: /^classic-[a-f0-9]+\.js$/,
      });

      const heroImg = findElements(homeAst, (n) => n.tagName === 'img')[0];
      assert.ok(heroImg, 'Expected the_post_thumbnail() image output');
      assert.match(getAttr(heroImg, 'src') || '', /^assets\/hero-[a-f0-9]+\.png$/);
      assert.match(getAttr(heroImg, 'srcset') || '', /480w/);
      assert.match(getAttr(heroImg, 'srcset') || '', /960w/);

      const guideAst = parse5.parse(guideHtml);
      assert.ok(
        findElements(homeAst, (n) => n.tagName === 'a' && getAttr(n, 'href') === 'guide/').length >= 1,
      );
      assert.ok(
        findElements(guideAst, (n) => n.tagName === 'a' && getAttr(n, 'href') === '../').length >= 1,
      );
      assert.match(guideHtml, /id="setup"/);
      assert.match(guideHtml, /id="setup-2"/);
      const homePfBody = findElements(homeAst, (n) => hasAttr(n, 'data-pagefind-body'));
      assert.equal(homePfBody.length, 1);
      assert.equal(homePfBody[0].tagName, 'article');
      assert.equal((await queryBuiltPagefind(distDir, 'gd34-guide-beta')).items.length, 1);
      assert.equal((await queryBuiltPagefind(distDir, 'gd34-post-gamma')).items.length, 1);
    });
  },
);

test(
  'T2a-variants: classic PHP theme with Gutendocs slots + hardcoded title replacement and div-only wrapper fallback',
  { timeout: 120_000 },
  async () => {
    await withTempDir('gd34-t2a-variants-', async (dir) => {
      writeConfig(dir, { theme: 'classic-php' });
      await writeDocsFixture(dir, { includePosts: true, includeFeaturedImage: false });
      const config = loadConfig(dir);
      const distDir = config.paths.output;

      // Build pass 2: with Gutendocs slots and hardcoded <title> (no title-tag theme support)
      writeClassicPhpTheme(dir, 'classic-php', {
        withSlots: true,
        semanticWrapper: true,
        includeTitleTagSupport: false,
        includeProfileLink: true,
        includePingbackLink: true,
      });
      const summary2 = await runBuild({ config, includeDrafts: false, stdout: createBufferStream() });
      assertWordPressVersionConsistency({ buildSummary: summary2, projectRoot: dir });
      const pass2GuideHtml = readFileSync(path.join(distDir, 'guide', 'index.html'), 'utf8');
      const pass2Guide = parse5.parse(pass2GuideHtml);
      const titles = findElements(pass2Guide, (n) => n.tagName === 'title');
      assert.equal(titles.length, 1);
      assert.match(getTextContent(titles[0]), /Guide/);
      assert.doesNotMatch(pass2GuideHtml, /Hardcoded Classic Theme Title/);
      assertPopulatedGutendocsSlots(pass2Guide, ['sidebar', 'toc', 'prev-next', 'search'], {
        expectTocAnchor: '#setup-2',
      });
      const classicClient = assertHtmlAssetLink(pass2Guide, distDir, path.join(distDir, 'guide'), {
        tag: 'script',
        attr: 'src',
        filenamePattern: /^gutendocs-client-[a-f0-9]+\.js$/,
      });
      assert.equal(getAttr(classicClient.node, 'data-gutendocs-root'), '../');
      assert.equal((await queryBuiltPagefind(distDir, 'gd34-guide-beta')).items.length, 1);
      assert.equal((await queryBuiltPagefind(distDir, 'ZebraNavSentinelOne')).items.length, 0);
      assert.equal((await queryBuiltPagefind(distDir, 'QuartzFootSentinelOne')).items.length, 0);

      // Build pass 3: div-only wrapper without <main>/<article>/.entry-content
      writeClassicPhpTheme(dir, 'classic-php', {
        withSlots: false,
        semanticWrapper: false,
        includeTitleTagSupport: true,
        includeProfileLink: true,
        includePingbackLink: true,
      });
      await runBuild({ config, includeDrafts: false, stdout: createBufferStream() });
      const pass3GuideHtml = readFileSync(path.join(distDir, 'guide', 'index.html'), 'utf8');
      const pass3GuideAst = parse5.parse(pass3GuideHtml);
      assert.equal(findElements(pass3GuideAst, (n) => hasAttr(n, 'data-pagefind-body')).length, 0);
      assert.doesNotMatch(pass3GuideHtml, /id="setup-2"/);
      assert.equal((await queryBuiltPagefind(distDir, 'gd34-guide-beta')).items.length, 1);
    });
  },
);

test(
  'T2b-forms: classic PHP theme rejects WP search form and comment form at build time',
  { timeout: 120_000 },
  async () => {
    for (const [label, opts, includePosts, matchesError] of [
      [
        'search form',
        { includeSearchForm: true },
        false,
        (err) =>
          /Leaked local Playground\/session URL/i.test(err.message) &&
          /^http:\/\/127\.0\.0\.1:\d+\/$/.test(err.target || ''),
      ],
      [
        'comment form',
        { includeCommentForm: true },
        true,
        (err) => err.path === 'posts/release.md' && /wp-comments-post\.php/i.test(err.message),
      ],
    ]) {
      await withTempDir('gd34-t2b-forms-', async (dir) => {
        writeConfig(dir, { theme: 'classic-forms' });
        await writeDocsFixture(dir, { includePosts, includeFeaturedImage: false });
        writeClassicPhpTheme(dir, 'classic-forms', { withSlots: false, ...opts });

        await assert.rejects(
          () => runBuild({ config: loadConfig(dir), includeDrafts: false, stdout: createBufferStream() }),
          (err) => err instanceof BuildError && err.stage === 'validate' && matchesError(err),
          `Expected ${label} to be rejected during static build validation with expected reason`,
        );
      });
    }
  },
);

test(
  'T2b-policy: classic PHP theme rejects external form action, formaction backend target, and local ?rest_route= link',
  { timeout: 120_000 },
  async () => {
    for (const [label, opts, pattern] of [
      ['external form action', { includeExternalFormAction: true }, /External runtime dependency.*forms\.example\.invalid.*<form>/i],
      ['formaction backend target', { includeFormactionButton: true }, /Forbidden WordPress backend endpoint.*admin-ajax\.php/i],
      ['local ?rest_route= link', { includeLocalRestRoute: true }, /Forbidden WordPress backend endpoint.*rest_route=/i],
    ]) {
      await withTempDir('gd34-t2b-policy-', async (dir) => {
        writeConfig(dir, { theme: 'classic-policy' });
        await writeDocsFixture(dir, { includePosts: false, includeFeaturedImage: false });
        writeClassicPhpTheme(dir, 'classic-policy', { withSlots: false, ...opts });

        await assert.rejects(
          () => runBuild({ config: loadConfig(dir), includeDrafts: false, stdout: createBufferStream() }),
          (err) => err instanceof BuildError && err.stage === 'validate' && pattern.test(err.message),
          `Expected ${label} to be rejected with message matching ${pattern}`,
        );
      });
    }
  },
);

test(
  'T3a: hybrid theme (theme.json + PHP templates + block-template-parts) edit and build without slots',
  { timeout: 120_000 },
  async () => {
    await withTempDir('gd34-t3-hybrid-', async (dir) => {
      writeConfig(dir, { theme: 'hybrid-docs' });
      await writeDocsFixture(dir, { includePosts: true, includeFeaturedImage: true });
      writeHybridTheme(dir, 'hybrid-docs', { withSlots: false });

      const config = loadConfig(dir);
      let session = null;
      let gateway = null;
      let sessionVersion = null;
      try {
        session = await startPlaygroundSession({ config, mode: 'edit', includeDrafts: true });
        sessionVersion = session.wordpressVersion;
        assert.equal(session.theme, 'hybrid-docs');

        gateway = await startEditGateway({ session, host: '127.0.0.1', port: 0 });
        const homeId = session.keyToPostId['pages/index'];
        const { cookieJar, editorHtml, authHeaders } = await authenticateEditSession(gateway, homeId);

        assertEditorStylesheetLink(editorHtml, /hybrid-editor\.css/);
        const editorCssRes = await fetch(
          `${gateway.localOrigin}/wp-content/themes/hybrid-docs/assets/hybrid-editor.css`,
          { headers: { Cookie: formatCookieHeader(cookieJar) } },
        );
        assert.equal(editorCssRes.status, 200);

        const homeEdit = await (
          await fetch(`${gateway.localOrigin}/wp-json/wp/v2/pages/${homeId}?context=edit`, {
            headers: authHeaders,
          })
        ).json();
        assert.ok(homeEdit.featured_media > 0);
        const saveRes = await fetch(`${gateway.localOrigin}/wp-json/wp/v2/pages/${homeId}`, {
          method: 'POST',
          headers: {
            ...authHeaders,
            'Content-Type': 'application/json',
            'X-Gutendocs-Key': 'pages/index',
            'X-Gutendocs-Source-Generation': homeEdit.gutendocs.sourceGeneration,
            'X-Gutendocs-Base-Hash': homeEdit.gutendocs.baseHash,
          },
          body: JSON.stringify({ title: 'Home Hybrid Saved' }),
        });
        assert.equal(saveRes.status, 200);
        assert.match(
          readFileSync(path.join(dir, 'docs', 'pages', 'index.md'), 'utf8'),
          /Home Hybrid Saved/,
        );
      } finally {
        if (gateway) await gateway.stop().catch(() => {});
        if (session) await session.stop().catch(() => {});
      }

      // Pass 1: without slots
      const summary1 = await runBuild({ config, includeDrafts: false, stdout: createBufferStream() });
      assertWordPressVersionConsistency({ sessionVersion, buildSummary: summary1, projectRoot: dir });

      const distDir = config.paths.output;
      const homeHtml = readFileSync(path.join(distDir, 'index.html'), 'utf8');
      const guideHtml = readFileSync(path.join(distDir, 'guide', 'index.html'), 'utf8');
      const postHtml = readFileSync(path.join(distDir, 'posts', 'release', 'index.html'), 'utf8');
      const homeAst = parse5.parse(homeHtml);
      assert.match(homeHtml, /Home Hybrid Saved/);
      assert.match(homeHtml, /ZebraNavSentinelTwo/);
      assert.match(homeHtml, /QuartzFootSentinelTwo/);
      assert.match(postHtml, /data-hybrid-template="single"/);
      const homePfBody = findElements(homeAst, (n) => hasAttr(n, 'data-pagefind-body'));
      assert.equal(homePfBody.length, 1);
      assert.equal(homePfBody[0].tagName, 'article');
      assertHtmlAssetLink(homeAst, distDir, distDir, {
        tag: 'link',
        attr: 'href',
        filenamePattern: /^hybrid-[a-f0-9]+\.css$/,
      });
      const heroImg = findElements(homeAst, (n) => n.tagName === 'img')[0];
      assert.ok(heroImg && /480w/.test(getAttr(heroImg, 'srcset') || ''));
      assert.match(guideHtml, /id="setup-2"/);
      assert.equal((await queryBuiltPagefind(distDir, 'gd34-guide-beta')).items.length, 1);
      assert.equal((await queryBuiltPagefind(distDir, 'gd34-post-gamma')).items.length, 1);
    });
  },
);

test(
  'T3b: hybrid theme with Gutendocs slots (search slot inside parts/header.html) and Pagefind ignore markers',
  { timeout: 120_000 },
  async () => {
    await withTempDir('gd34-t3b-hybrid-', async (dir) => {
      writeConfig(dir, { theme: 'hybrid-docs' });
      await writeDocsFixture(dir, { includePosts: true, includeFeaturedImage: true });
      writeHybridTheme(dir, 'hybrid-docs', { withSlots: true });

      const config = loadConfig(dir);
      const summary = await runBuild({ config, includeDrafts: false, stdout: createBufferStream() });
      assertWordPressVersionConsistency({ buildSummary: summary, projectRoot: dir });

      const distDir = config.paths.output;
      const guideAst = parse5.parse(readFileSync(path.join(distDir, 'guide', 'index.html'), 'utf8'));
      assertPopulatedGutendocsSlots(guideAst, ['sidebar', 'toc', 'prev-next', 'search'], {
        expectTocAnchor: '#setup-2',
      });
      const hybridClient = assertHtmlAssetLink(guideAst, distDir, path.join(distDir, 'guide'), {
        tag: 'script',
        attr: 'src',
        filenamePattern: /^gutendocs-client-[a-f0-9]+\.js$/,
      });
      assert.equal(getAttr(hybridClient.node, 'data-gutendocs-root'), '../');
      assert.equal((await queryBuiltPagefind(distDir, 'gd34-guide-beta')).items.length, 1);
      assert.equal((await queryBuiltPagefind(distDir, 'ZebraNavSentinelTwo')).items.length, 0);
      assert.equal((await queryBuiltPagefind(distDir, 'QuartzFootSentinelTwo')).items.length, 0);
    });
  },
);

test(
  'T4a: child themes with sibling parent override and missing parent preflight failure',
  { timeout: 120_000 },
  async () => {
    // Subcase A: classic sibling parent + child override
    await withTempDir('gd34-t4-sibling-', async (dir) => {
      writeConfig(dir, { theme: 'classic-child' });
      await writeDocsFixture(dir, { includePosts: false, includeFeaturedImage: false });
      writeClassicPhpTheme(dir, 'classic-parent', { withSlots: false });
      writeChildTheme(dir, 'classic-child', {
        parentSlug: 'classic-parent',
        withSlots: true,
        isBlockChild: false,
      });

      const config = loadConfig(dir);
      const summary = await runBuild({ config, includeDrafts: false, stdout: createBufferStream() });
      assertWordPressVersionConsistency({ buildSummary: summary, projectRoot: dir });

      const distDir = config.paths.output;
      const homeHtml = readFileSync(path.join(distDir, 'index.html'), 'utf8');
      assert.match(homeHtml, /data-gd34-child-override="1"/);
      const homeAst = parse5.parse(homeHtml);
      assertHtmlAssetLink(homeAst, distDir, distDir, {
        tag: 'link',
        attr: 'href',
        filenamePattern: /^classic-[a-f0-9]+\.css$/,
      });
      assertHtmlAssetLink(homeAst, distDir, distDir, {
        tag: 'link',
        attr: 'href',
        filenamePattern: /^child-[a-f0-9]+\.css$/,
      });
      assertPopulatedGutendocsSlots(homeAst, ['sidebar', 'toc', 'search']);
      assert.equal((await queryBuiltPagefind(distDir, 'gd34-guide-beta')).items.length, 1);
    });

    // Subcase C: missing parent slug fails cleanly at preflight
    await withTempDir('gd34-t4-missing-parent-', async (dir) => {
      writeConfig(dir, { theme: 'orphan-child' });
      await writeDocsFixture(dir, { includePosts: false, includeFeaturedImage: false });
      writeChildTheme(dir, 'orphan-child', {
        parentSlug: 'nonexistent-parent-gd34',
        withSlots: false,
        isBlockChild: true,
      });

      await assert.rejects(
        () => runBuild({ config: loadConfig(dir), includeDrafts: false, stdout: createBufferStream() }),
        (err) =>
          err.stage === 'themes' &&
          /nonexistent-parent-gd34/.test(err.message) &&
          /orphan-child/.test(err.message),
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
      let gateway = null;
      let sessionVersion = null;
      try {
        session = await startPlaygroundSession({ config, mode: 'edit', includeDrafts: true });
        sessionVersion = session.wordpressVersion;
        assert.equal(session.theme, 'ttf-child');

        gateway = await startEditGateway({ session, host: '127.0.0.1', port: 0 });
        const homeId = session.keyToPostId['pages/index'];
        const { cookieJar, editorHtml } = await authenticateEditSession(gateway, homeId);
        const cookieHeader = formatCookieHeader(cookieJar);
        assertEditorStylesheetLink(editorHtml, /ttf-child\/assets\/child\.css/);

        const childCssRes = await fetch(
          `${gateway.localOrigin}/wp-content/themes/ttf-child/assets/child.css`,
          { headers: { Cookie: cookieHeader } },
        );
        assert.equal(childCssRes.status, 200, 'Expected child theme asset to return HTTP 200');

        const parentCss = await fetchFirstOk(
          gateway.localOrigin,
          [
            '/wp-content/themes/twentytwentyfive/style.min.css',
            '/wp-content/themes/twentytwentyfive/style.css',
          ],
          cookieHeader,
        );
        assert.ok(parentCss, 'Expected stock parent twentytwentyfive stylesheet to return HTTP 200 via gateway');
      } finally {
        if (gateway) await gateway.stop().catch(() => {});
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

      const postAst = parse5.parse(postHtml);
      assertHtmlAssetLink(postAst, distDir, path.join(distDir, 'posts', 'release'), {
        tag: 'link',
        attr: 'href',
        filenamePattern: /^child-[a-f0-9]+\.css$/,
      });
      assertPopulatedGutendocsSlots(postAst, ['sidebar', 'toc', 'prev-next', 'search']);
      const postHit = await queryBuiltPagefind(distDir, 'gd34-post-gamma', {
        mountPrefix: '/sub/docs/',
      });
      assert.equal(postHit.items.length, 1);
      assert.equal((await queryBuiltPagefind(distDir, 'ChildFooterChrome')).items.length, 0);
    });
  },
);
