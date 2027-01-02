import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, describe, it } from 'node:test';
import * as parse5 from 'parse5';
import { discoverBlocks } from '../../src/blocks/index.js';
import { BuildError, runBuild } from '../../src/build/index.js';
import { findElements, getAttr, getTextContent, hasAttr } from '../../src/build/html-utils.js';
import { loadConfig } from '../../src/config/index.js';
import * as content from '../../src/content/index.js';
import { scanProjectDocuments, startPlaygroundSession } from '../../src/playground/index.js';
import {
  assertHtmlAssetLink,
  assertPopulatedGutendocsSlots,
  assertWordPressVersionConsistency,
  collectCookieJar,
  createBufferStream,
  createReusableBuildSession,
  formatCookieHeader,
  queryBuiltPagefind,
  withTempDir,
  writeChildTheme,
  writeClassicPhpTheme,
  writeDocsFixture,
  writeHybridTheme,
  writeTestModeFile,
} from '../helpers/compat-fixtures.js';

const BASE_CLASSIC_MODE = Object.freeze({
  withSlots: false,
  semanticWrapper: true,
  includeTitleTagSupport: true,
  includeProfileLink: true,
  includePingbackLink: true,
  includeSearchForm: false,
  includeCommentForm: false,
  includeExternalFormAction: false,
  includeFormactionButton: false,
  includeLocalRestRoute: false,
});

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

function writeConfig(projectDir, { siteTitle = 'Theme Compat Docs', theme }) {
  writeFileSync(
    path.join(projectDir, 'gutendocs.json'),
    JSON.stringify({ version: 1, siteTitle, theme }, null, 2),
    'utf8',
  );
}

/**
 * Wrap `writeHybridTheme` so PHP templates read `gd-test-mode.json` per request (never OPcached),
 * while non-PHP `parts/*.html` files are swapped directly inside the mounted theme root.
 */
function writeModeAwareHybridTheme(projectDir, slug) {
  const themeDir = writeHybridTheme(projectDir, slug, { withSlots: false });
  const writeHybridTpl = (filename, templateName) => {
    writeFileSync(
      path.join(themeDir, filename),
      `<?php
$gd_mode_path = __DIR__ . '/gd-test-mode.json';
clearstatcache( true, $gd_mode_path );
$gd_with_slots = false;
if ( is_file( $gd_mode_path ) ) {
	$gd_raw = file_get_contents( $gd_mode_path );
	$gd_decoded = is_string( $gd_raw ) ? json_decode( $gd_raw, true ) : null;
	if ( is_array( $gd_decoded ) && array_key_exists( 'withSlots', $gd_decoded ) ) {
		$gd_with_slots = ! empty( $gd_decoded['withSlots'] );
	}
}
$gd_ignore = $gd_with_slots ? ' data-pagefind-ignore' : '';
$gd_body_pf = $gd_with_slots ? ' data-pagefind-body' : '';
?>
<!doctype html>
<html <?php language_attributes(); ?>>
<head>
<meta charset="utf-8">
<?php wp_head(); ?>
</head>
<body <?php body_class(); ?>>
<header class="hybrid-header"<?php echo $gd_ignore; ?>><?php block_template_part( 'header' ); ?></header>
<?php if ( $gd_with_slots ) : ?>
<aside id="gd-sidebar" data-pagefind-ignore><nav data-gutendocs="sidebar"></nav></aside>
<?php endif; ?>
<main>
<article class="hybrid-article" data-hybrid-template="${templateName}"<?php echo $gd_body_pf; ?>>
<?php while ( have_posts() ) : the_post(); ?>
  <?php the_title( '<h1>', '</h1>' ); ?>
  <?php if ( has_post_thumbnail() ) { the_post_thumbnail( 'full' ); } ?>
  <div class="entry-content"><?php the_content(); ?></div>
<?php endwhile; ?>
</article>
</main>
<?php if ( $gd_with_slots ) : ?>
<aside class="hybrid-toc" data-pagefind-ignore><nav data-gutendocs="toc"></nav></aside>
<nav data-gutendocs="prev-next"></nav>
<?php endif; ?>
<footer class="hybrid-footer"<?php echo $gd_ignore; ?>><?php block_template_part( 'footer' ); ?></footer>
<?php wp_footer(); ?>
</body>
</html>
`,
      'utf8',
    );
  };

  writeHybridTpl('index.php', 'index');
  writeHybridTpl('page.php', 'page');
  writeHybridTpl('single.php', 'single');
  return themeDir;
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

async function applyHybridMode(mountedThemeDir, withSlots) {
  writeTestModeFile(mountedThemeDir, { withSlots });
  await withTempDir('gd34-hybrid-parts-', async (partsTmpDir) => {
    const partsThemeDir = writeHybridTheme(partsTmpDir, 'hybrid-docs', { withSlots });
    for (const rel of [path.join('parts', 'header.html'), path.join('parts', 'footer.html')]) {
      atomicCopyFileSync(path.join(partsThemeDir, rel), path.join(mountedThemeDir, rel));
    }
  });
}

describe('classic-php theme compatibility', () => {
  let classicDir = null;
  let classicConfig = null;
  let classicReusable = null;
  let classicSessionVersion = null;
  let classicInitPromise = null;

  async function ensureClassicProject() {
    if (!classicDir) {
      classicDir = mkdtempSync(path.join(os.tmpdir(), 'gd34-classic-shared-'));
      writeConfig(classicDir, { theme: 'classic-php' });
      await writeDocsFixture(classicDir, { includePosts: true, includeFeaturedImage: true });
      const guideMdPath = path.join(classicDir, 'docs', 'pages', 'guide.md');
      writeFileSync(
        guideMdPath,
        readFileSync(guideMdPath, 'utf8').replace(/^title: Guide$/m, 'title: Guide\nnavTitle: Short Guide'),
        'utf8',
      );
      writeClassicPhpTheme(classicDir, 'classic-php', BASE_CLASSIC_MODE);
      classicConfig = loadConfig(classicDir);
    }
    return { dir: classicDir, config: classicConfig };
  }

  async function ensureClassicBuildSession() {
    if (classicReusable) {
      return {
        dir: classicDir,
        config: classicConfig,
        reusable: classicReusable,
        sessionVersion: classicSessionVersion,
      };
    }
    if (!classicInitPromise) {
      classicInitPromise = (async () => {
        const { config } = await ensureClassicProject();
        const rawSession = await startPlaygroundSession({
          config,
          mode: 'build',
          includeDrafts: false,
        });
        classicSessionVersion = rawSession.wordpressVersion;
        classicReusable = createReusableBuildSession(rawSession);
        return classicReusable;
      })();
    }
    await classicInitPromise;
    return {
      dir: classicDir,
      config: classicConfig,
      reusable: classicReusable,
      sessionVersion: classicSessionVersion,
    };
  }

  function setClassicMode(reusable, overrides = {}) {
    void reusable;
    writeTestModeFile(path.join(classicConfig.paths.themes, 'classic-php'), {
      ...BASE_CLASSIC_MODE,
      ...overrides,
    });
  }

  after(async () => {
    if (classicReusable) {
      await classicReusable.dispose().catch(() => {});
      classicReusable = null;
    } else if (classicInitPromise) {
      const s = await classicInitPromise.catch(() => null);
      await s?.dispose?.().catch(() => {});
    }
    if (classicDir) {
      rmSync(classicDir, { recursive: true, force: true });
      classicDir = null;
    }
  });

  it(
    'T2a: classic PHP theme (edit + Featured Image + profile/pingback + wp_list_pages + build without slots)',
    { timeout: 120_000 },
    async () => {
      const { dir, config } = await ensureClassicProject();

      let session = null;
      let sessionVersion = null;
      try {
        session = await startDirectEditSession(config);
        sessionVersion = session.wordpressVersion;
        assert.equal(session.theme, 'classic-php');

        const homeId = session.keyToPostId['pages/index'];
        const { origin, cookieJar, editorHtml, authHeaders } = await openDirectEditSession(session, homeId);

        assertEditorStylesheetLink(editorHtml, /classic-editor\.css/);
        const editorCssRes = await fetch(
          `${origin}/wp-content/themes/classic-php/assets/classic-editor.css`,
          { headers: { Cookie: formatCookieHeader(cookieJar) } },
        );
        assert.equal(editorCssRes.status, 200);

        const types = await (
          await fetch(`${origin}/wp-json/wp/v2/types?context=edit`, {
            headers: authHeaders,
          })
        ).json();
        assert.equal(types.page?.supports?.thumbnail, true);
        assert.equal(types.post?.supports?.thumbnail, true);

        const homeEdit = await (
          await fetch(`${origin}/wp-json/wp/v2/pages/${homeId}?context=edit`, {
            headers: authHeaders,
          })
        ).json();
        assert.ok(homeEdit.featured_media > 0);

        const saveRes = await fetch(`${origin}/wp-json/wp/v2/pages/${homeId}`, {
          method: 'POST',
          headers: {
            ...authHeaders,
            'Content-Type': 'application/json',
            'X-Gutendocs-Base-Hash': homeEdit.gutendocs.baseHash,
          },
          body: JSON.stringify({ title: 'Home Classic Saved' }),
        });
        assert.equal(saveRes.status, 200);
        assert.match(
          readFileSync(path.join(dir, 'docs', 'pages', 'index.md'), 'utf8'),
          /Home Classic Saved/,
        );

        // GD-79: live local preview classic wp_list_pages() and wp_page_menu() show navTitle while keeping <h1> on title
        const liveHomeAst = parse5.parse(await (await fetch(`${origin}/`, { headers: { Cookie: formatCookieHeader(cookieJar) } })).text());
        const liveListLabels = findElements(
          findElements(liveHomeAst, (n) => n.tagName === 'nav' && (getAttr(n, 'class') || '').includes('classic-pages-nav'))[0],
          (n) => n.tagName === 'a',
        ).map((a) => getTextContent(a).trim());
        assert.ok(liveListLabels.includes('Short Guide'), `live wp_list_pages expected "Short Guide", got ${JSON.stringify(liveListLabels)}`);
        assert.ok(liveListLabels.includes('Home Classic Saved'), `live wp_list_pages fallback expected "Home Classic Saved", got ${JSON.stringify(liveListLabels)}`);
        const liveMenuLabels = findElements(
          findElements(liveHomeAst, (n) => n.tagName === 'div' && (getAttr(n, 'class') || '').split(/\s+/).includes('menu'))[0],
          (n) => n.tagName === 'a',
        ).map((a) => getTextContent(a).trim());
        assert.ok(liveMenuLabels.includes('Short Guide'), `live wp_page_menu expected "Short Guide", got ${JSON.stringify(liveMenuLabels)}`);
        const liveGuideAst = parse5.parse(await (await fetch(`${origin}/guide/`, { headers: { Cookie: formatCookieHeader(cookieJar) } })).text());
        assert.equal(getTextContent(findElements(liveGuideAst, (n) => n.tagName === 'h1')[0]).trim(), 'Guide');
      } finally {
        if (session) await session.stop().catch(() => {});
      }

      // Build pass 1: semantic wrapper without Gutendocs slots (imports the edited title from disk)
      const { reusable } = await ensureClassicBuildSession();
      setClassicMode(reusable);
      const summary1 = await runBuild({
        config,
        includeDrafts: false,
        startSession: () => reusable,
        stdout: createBufferStream(),
      });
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
      const builtClassicListLabels = findElements(
        findElements(homeAst, (n) => n.tagName === 'nav' && (getAttr(n, 'class') || '').includes('classic-pages-nav'))[0],
        (n) => n.tagName === 'a',
      ).map((a) => getTextContent(a).trim());
      assert.ok(builtClassicListLabels.includes('Short Guide'));
      assert.ok(builtClassicListLabels.includes('Home Classic Saved'));
      const builtPageMenuLabels = findElements(
        findElements(homeAst, (n) => n.tagName === 'div' && (getAttr(n, 'class') || '').split(/\s+/).includes('menu'))[0],
        (n) => n.tagName === 'a',
      ).map((a) => getTextContent(a).trim());
      assert.ok(builtPageMenuLabels.includes('Short Guide'));
      assert.equal(getTextContent(findElements(guideAst, (n) => n.tagName === 'h1')[0]).trim(), 'Guide');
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
    },
  );

  it(
    'T2a-variants: classic PHP theme with Gutendocs slots + hardcoded title replacement and div-only wrapper fallback',
    { timeout: 120_000 },
    async () => {
      const { dir, config, reusable, sessionVersion } = await ensureClassicBuildSession();
      const distDir = config.paths.output;

      // Build pass 2: with Gutendocs slots and hardcoded <title> (no title-tag theme support)
      setClassicMode(reusable, { withSlots: true, includeTitleTagSupport: false });
      const summary2 = await runBuild({
        config,
        includeDrafts: false,
        startSession: () => reusable,
        stdout: createBufferStream(),
      });
      assertWordPressVersionConsistency({ sessionVersion, buildSummary: summary2, projectRoot: dir });
      const pass2GuideHtml = readFileSync(path.join(distDir, 'guide', 'index.html'), 'utf8');
      const pass2Guide = parse5.parse(pass2GuideHtml);
      const titles = findElements(pass2Guide, (n) => n.tagName === 'title');
      assert.equal(titles.length, 1);
      assert.match(getTextContent(titles[0]), /Guide/);
      assert.doesNotMatch(pass2GuideHtml, /Hardcoded Classic Theme Title/);
      assertPopulatedGutendocsSlots(pass2Guide, ['sidebar', 'toc', 'prev-next', 'search'], {
        expectTocAnchor: '#setup-2',
      });
      // GD-79: built data-gutendocs="sidebar" and "prev-next" use navTitle while keeping toggle button untouched
      const pass2Home = parse5.parse(readFileSync(path.join(distDir, 'index.html'), 'utf8'));
      const pass2SidebarLabels = findElements(
        findElements(pass2Home, (n) => getAttr(n, 'data-gutendocs') === 'sidebar')[0],
        (n) => n.tagName === 'a',
      ).map((a) => getTextContent(a).trim());
      assert.deepEqual(pass2SidebarLabels, ['Home Classic Saved', 'Short Guide']);
      const pass2Next = findElements(
        findElements(pass2Home, (n) => getAttr(n, 'data-gutendocs') === 'prev-next')[0],
        (n) => n.tagName === 'a' && getAttr(n, 'rel') === 'next',
      )[0];
      assert.equal(getTextContent(pass2Next).trim(), 'Short Guide');
      const pass2Toggle = findElements(pass2Home, (n) => getAttr(n, 'data-gutendocs-toggle') === 'sidebar')[0];
      assert.equal(getTextContent(pass2Toggle).trim(), 'Menu');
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
      setClassicMode(reusable, { semanticWrapper: false });
      await runBuild({
        config,
        includeDrafts: false,
        startSession: () => reusable,
        stdout: createBufferStream(),
      });
      const pass3GuideHtml = readFileSync(path.join(distDir, 'guide', 'index.html'), 'utf8');
      const pass3GuideAst = parse5.parse(pass3GuideHtml);
      assert.equal(findElements(pass3GuideAst, (n) => hasAttr(n, 'data-pagefind-body')).length, 0);
      assert.doesNotMatch(pass3GuideHtml, /id="setup-2"/);
      assert.equal((await queryBuiltPagefind(distDir, 'gd34-guide-beta')).items.length, 1);
    },
  );

  it(
    'T2b-forms: classic PHP theme rejects WP search form and comment form at build time',
    { timeout: 120_000 },
    async () => {
      const { config, reusable } = await ensureClassicBuildSession();

      for (const [label, opts, matchesError] of [
        [
          'search form',
          { includeSearchForm: true },
          (err) =>
            /Leaked local Playground\/session URL/i.test(err.message) &&
            /^http:\/\/127\.0\.0\.1:\d+\/$/.test(err.target || ''),
        ],
        [
          'comment form',
          { includeCommentForm: true },
          (err) => err.path === 'posts/release.md' && /wp-comments-post\.php/i.test(err.message),
        ],
      ]) {
        setClassicMode(reusable, opts);
        await assert.rejects(
          () =>
            runBuild({
              config,
              includeDrafts: false,
              startSession: () => reusable,
              stdout: createBufferStream(),
            }),
          (err) => err instanceof BuildError && err.stage === 'validate' && matchesError(err),
          `Expected ${label} to be rejected during static build validation with expected reason`,
        );
      }
    },
  );

  it(
    'T2b-policy: classic PHP theme rejects external form action, formaction backend target, and local ?rest_route= link',
    { timeout: 120_000 },
    async () => {
      const { config, reusable } = await ensureClassicBuildSession();

      for (const [label, opts, pattern] of [
        ['external form action', { includeExternalFormAction: true }, /External runtime dependency.*forms\.example\.invalid.*<form>/i],
        ['formaction backend target', { includeFormactionButton: true }, /Forbidden WordPress backend endpoint.*admin-ajax\.php/i],
        ['local ?rest_route= link', { includeLocalRestRoute: true }, /Forbidden WordPress backend endpoint.*rest_route=/i],
      ]) {
        setClassicMode(reusable, opts);
        await assert.rejects(
          () =>
            runBuild({
              config,
              includeDrafts: false,
              startSession: () => reusable,
              stdout: createBufferStream(),
            }),
          (err) => err instanceof BuildError && err.stage === 'validate' && pattern.test(err.message),
          `Expected ${label} to be rejected with message matching ${pattern}`,
        );
      }
    },
  );
});

describe('hybrid-docs theme compatibility', () => {
  let hybridDir = null;
  let hybridConfig = null;
  let hybridReusable = null;
  let hybridSessionVersion = null;
  let hybridInitPromise = null;

  async function ensureHybridProject() {
    if (!hybridDir) {
      hybridDir = mkdtempSync(path.join(os.tmpdir(), 'gd34-hybrid-shared-'));
      writeConfig(hybridDir, { theme: 'hybrid-docs' });
      await writeDocsFixture(hybridDir, { includePosts: true, includeFeaturedImage: true });
      writeModeAwareHybridTheme(hybridDir, 'hybrid-docs');
      hybridConfig = loadConfig(hybridDir);
    }
    return { dir: hybridDir, config: hybridConfig };
  }

  async function ensureHybridBuildSession() {
    if (hybridReusable) {
      return {
        dir: hybridDir,
        config: hybridConfig,
        reusable: hybridReusable,
        sessionVersion: hybridSessionVersion,
      };
    }
    if (!hybridInitPromise) {
      hybridInitPromise = (async () => {
        const { config } = await ensureHybridProject();
        const rawSession = await startPlaygroundSession({
          config,
          mode: 'build',
          includeDrafts: false,
        });
        hybridSessionVersion = rawSession.wordpressVersion;
        hybridReusable = createReusableBuildSession(rawSession);
        return hybridReusable;
      })();
    }
    await hybridInitPromise;
    return {
      dir: hybridDir,
      config: hybridConfig,
      reusable: hybridReusable,
      sessionVersion: hybridSessionVersion,
    };
  }

  after(async () => {
    if (hybridReusable) {
      await hybridReusable.dispose().catch(() => {});
      hybridReusable = null;
    } else if (hybridInitPromise) {
      const s = await hybridInitPromise.catch(() => null);
      await s?.dispose?.().catch(() => {});
    }
    if (hybridDir) {
      rmSync(hybridDir, { recursive: true, force: true });
      hybridDir = null;
    }
  });

  it(
    'T3a: hybrid theme (theme.json + PHP templates + block-template-parts) edit and build without slots',
    { timeout: 120_000 },
    async () => {
      const { dir, config } = await ensureHybridProject();

      let session = null;
      let sessionVersion = null;
      try {
        session = await startDirectEditSession(config);
        sessionVersion = session.wordpressVersion;
        assert.equal(session.theme, 'hybrid-docs');

        const homeId = session.keyToPostId['pages/index'];
        const { origin, cookieJar, editorHtml, authHeaders } = await openDirectEditSession(session, homeId);

        assertEditorStylesheetLink(editorHtml, /hybrid-editor\.css/);
        const editorCssRes = await fetch(
          `${origin}/wp-content/themes/hybrid-docs/assets/hybrid-editor.css`,
          { headers: { Cookie: formatCookieHeader(cookieJar) } },
        );
        assert.equal(editorCssRes.status, 200);

        const homeEdit = await (
          await fetch(`${origin}/wp-json/wp/v2/pages/${homeId}?context=edit`, {
            headers: authHeaders,
          })
        ).json();
        assert.ok(homeEdit.featured_media > 0);
        const saveRes = await fetch(`${origin}/wp-json/wp/v2/pages/${homeId}`, {
          method: 'POST',
          headers: {
            ...authHeaders,
            'Content-Type': 'application/json',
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
        if (session) await session.stop().catch(() => {});
      }

      // Pass 1: without slots (imports the edited title from disk)
      const { reusable } = await ensureHybridBuildSession();
      await applyHybridMode(path.join(config.paths.themes, 'hybrid-docs'), false);
      const summary1 = await runBuild({
        config,
        includeDrafts: false,
        startSession: () => reusable,
        stdout: createBufferStream(),
      });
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
    },
  );

  it(
    'T3b: hybrid theme with Gutendocs slots (search slot inside parts/header.html) and Pagefind ignore markers',
    { timeout: 120_000 },
    async () => {
      const { dir, config, reusable, sessionVersion } = await ensureHybridBuildSession();
      await applyHybridMode(path.join(config.paths.themes, 'hybrid-docs'), true);

      const summary = await runBuild({
        config,
        includeDrafts: false,
        startSession: () => reusable,
        stdout: createBufferStream(),
      });
      assertWordPressVersionConsistency({ sessionVersion, buildSummary: summary, projectRoot: dir });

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
    },
  );
});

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
