import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import * as parse5 from 'parse5';
import { findElements, getAttr, getTextContent } from '../../src/build/html-utils.js';
import { runEditCommand, runPreviewCommand } from '../../src/cli/commands/edit.js';

const SKIP_LIVE = process.env.GUTENDOCS_SKIP_LIVE_PLAYGROUND === '1';

async function openDirectEditorSession(origin, postId) {
  const res = await fetch(`${origin}/wp-admin/post.php?post=${postId}&action=edit`, { redirect: 'manual' });
  assert.equal(res.status, 200, 'direct post editor must open without login');
  const html = await res.text();
  const cookies = (res.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).filter(Boolean).join('; ');
  const nonceMatch = html.match(/wpApiSettings\s*=\s*\{[^}]*"nonce"\s*:\s*"([^"]+)"/) || html.match(/createNonceMiddleware\(\s*"([^"]+)"\s*\)/);
  assert.ok(nonceMatch, 'must extract native WP REST nonce from editor HTML');
  return { cookie: cookies, nonce: nonceMatch[1], html };
}

const EXPECTED_WELCOME_GUIDES = {
  'core/edit-post': { welcomeGuide: false, welcomeGuideTemplate: false },
  'core/edit-site': { welcomeGuide: false, welcomeGuidePage: false, welcomeGuideStyles: false, welcomeGuideTemplate: false },
};

async function assertWelcomeGuidesDisabled(origin, auth, keyToPostId, label) {
  const checkHtml = (html, ctx) => {
    const match = html.match(/var\s+serverData\s*=\s*(\{[\s\S]*?\});\s*\n?\s*var\s+userId\s*=/);
    assert.ok(match, `${ctx}: expected preloaded wp.preferencesPersistence serverData`);
    const prefs = JSON.parse(match[1]);
    for (const [scope, expected] of Object.entries(EXPECTED_WELCOME_GUIDES)) {
      for (const [k, v] of Object.entries(expected)) {
        assert.equal(prefs?.[scope]?.[k], v, `${ctx}: ${scope}.${k} must be ${v}`);
      }
    }
  };
  checkHtml(auth.html, `${label} page`);
  for (const [key, kind] of [['posts/default-post', 'post'], ['guides/default-guide', 'CPT guide']]) {
    const res = await fetch(`${origin}/wp-admin/post.php?post=${keyToPostId[key]}&action=edit`, {
      redirect: 'manual',
      headers: { Cookie: auth.cookie },
    });
    assert.equal(res.status, 200, `${label} ${kind} editor must return 200`);
    checkHtml(await res.text(), `${label} ${kind}`);
  }
}

test(
  'Live direct WP REST E2E: save write-through, conflict disk-reimport, clean refresh, Save my copy recovery, mixed-case lowercase preview/edits, and Site Editor persistence',
  { skip: SKIP_LIVE, timeout: 180_000 },
  async () => {
    const TINY_PNG = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );
    const dir = mkdtempSync(path.join(os.tmpdir(), 'gd50-live-rest-'));
    try {
      const pagesDir = path.join(dir, 'docs', 'pages');
      const guidesDir = path.join(pagesDir, 'Guides');
      const guidesAssetsDir = path.join(guidesDir, 'assets');
      const virtualDir = path.join(pagesDir, 'Virtual-Section');
      const postsDir = path.join(dir, 'docs', 'posts');
      const handbooksRootDir = path.join(dir, 'docs', 'handbooks');
      const handbooksDir = path.join(handbooksRootDir, 'Getting-Started');
      for (const d of [guidesAssetsDir, path.join(pagesDir, 'Alt'), virtualDir, postsDir, path.join(dir, 'docs', 'notes'), handbooksDir]) {
        mkdirSync(d, { recursive: true });
      }
      writeFileSync(
        path.join(dir, 'gutendocs.json'),
        JSON.stringify(
          {
            version: 1,
            siteTitle: 'Live Preview Docs',
            siteTagline: 'Instant Handbook',
            postTypes: {
              pages: { titlePattern: '%title% (| %parent%) | %site-title% - %site-tagline%' },
              posts: { permalink: '/Blog/%year%/%postname%/' },
              notes: { type: 'note', label: 'Notes', hierarchical: false, titlePattern: '%date%' },
              handbooks: { type: 'handbook', label: 'Handbooks', hierarchical: true, permalink: '/Docs/%path%/' },
            },
          },
          null,
          2,
        ),
        'utf8',
      );
      writeFileSync(path.join(guidesAssetsDir, 'Hero.png'), TINY_PNG);
      const indexPath = path.join(pagesDir, 'Index.md');
      writeFileSync(
        indexPath,
        '---\ncustom_owner: steffi # keep comment\ntitle: Live Home\nnavTitle: Live Nav Home\n---\n\n' +
          'Initial paragraph. Links: [Release MD](./Guides/Release-Notes.MD#install-step) | ' +
          '[Release Lower MD](./guides/release-notes.md) | [Release Route](/Guides/Release-Notes/) | ' +
          '[Alias Route](/Old-Path/Setup/) | [Blog Post](/Blog/2026/News/) | ' +
          '[Handbook MD](../handbooks/getting-started/install.md) | ' +
          '[External Upper](https://Other.Example.com/Docs/MixedCase/).\n',
        'utf8',
      );
      const guidesIndexPath = path.join(guidesDir, 'Index.md');
      writeFileSync(guidesIndexPath, '---\ntitle: Guides\nnavTitle: Nav Guides\n---\n\nGuides overview.\n', 'utf8');
      const releasePath = path.join(guidesDir, 'Release-Notes.MD');
      writeFileSync(
        releasePath,
        '---\ncustom_note: keep-me # keep comment\ntitle: Release Notes\naliases:\n  - /Old-Path/Setup\n---\n\n## Install Step\n\nOriginal release text.\n\n![Hero Diagram](./assets/Hero.png)\n',
        'utf8',
      );
      writeFileSync(path.join(pagesDir, 'alt.md'), '---\ntitle: Alt\n---\n\nAlt parent.\n', 'utf8');
      writeFileSync(path.join(pagesDir, 'Alt', 'Leaf.md'), '---\ntitle: Alt Leaf\n---\n\nLeaf body.\n', 'utf8');
      writeFileSync(path.join(virtualDir, 'Leaf.md'), '---\ntitle: Leaf Page\n---\n\nLeaf body.\n', 'utf8');
      writeFileSync(
        path.join(pagesDir, 'custom-seo.md'),
        '---\ntitle: Custom Page\nseo:\n  title: Explicit Live & SEO\n---\n\nCustom SEO body.\n\n<!-- wp:html -->\n<nav class="gd79-live-slot" data-gutendocs="sidebar"></nav>\n<!-- /wp:html -->\n',
        'utf8',
      );
      const postPath = path.join(postsDir, 'News.md');
      writeFileSync(postPath, '---\ntitle: Live Release\ndate: 2026-05-14\n---\n\nRelease announcement.\n', 'utf8');
      writeFileSync(
        path.join(dir, 'docs', 'notes', 'empty-pattern.md'),
        '---\ntitle: Undated Live Note\n---\n\nEmpty resolved title body.\n',
        'utf8',
      );
      const handbookPath = path.join(handbooksDir, 'Install.MD');
      writeFileSync(handbookPath, '---\ntitle: Install Handbook\n---\n\nMixed-case handbook body.\n', 'utf8');

      const edit = await runEditCommand({ args: ['--no-open'], cwd: dir, stdout: { write() {} }, waitForSignal: false });
      try {
        const origin = edit.session.playgroundOrigin;
        const postId = edit.session.keyToPostId['pages/index'];
        assert.ok(postId > 0);

        // GD-73: `gutendocs preview` reuses active session cleanly and renders mixed-case links/media at canonical lowercase URLs
        const previewReuse = await runPreviewCommand({ args: ['--no-open'], cwd: dir, stdout: { write() {} }, waitForSignal: true });
        assert.equal(previewReuse.reused, true);
        assert.equal(previewReuse.links.localUrl, `${origin}/`);

        const initHomeHtml = await (await fetch(`${origin}/`, { redirect: 'manual' })).text();
        const homeAst = parse5.parse(initHomeHtml);
        const hrefByLabel = (ast, label) => {
          const el = findElements(ast, (n) => n.tagName === 'a' && getTextContent(n).trim() === label)[0];
          assert.ok(el, `Missing rendered link "${label}"`);
          return getAttr(el, 'href');
        };
        for (const [label, expected] of [
          ['Release MD', `${origin}/guides/release-notes/#install-step`],
          ['Release Lower MD', `${origin}/guides/release-notes/`],
          ['Release Route', '/guides/release-notes/'],
          ['Alias Route', '/guides/release-notes/'],
          ['Blog Post', '/blog/2026/news/'],
          ['Handbook MD', `${origin}/docs/getting-started/install/`],
          ['External Upper', 'https://Other.Example.com/Docs/MixedCase/'],
        ]) {
          assert.equal(hrefByLabel(homeAst, label), expected);
        }

        // GD-79: live preview bundled theme core/page-list sidebar + prev-next + data-gutendocs="sidebar" use navTitle while <h1> and titlePattern (%parent%) keep title
        assert.equal(getTextContent(findElements(homeAst, (n) => n.tagName === 'h1')[0]).trim(), 'Live Home');
        const liveSidebar = findElements(homeAst, (n) => getAttr(n, 'id') === 'gd-sidebar')[0];
        const liveSidebarLabels = findElements(liveSidebar, (n) => n.tagName === 'a').map((a) => getTextContent(a).trim());
        assert.ok(liveSidebarLabels.includes('Live Nav Home'), `expected navTitle "Live Nav Home" in live sidebar: ${JSON.stringify(liveSidebarLabels)}`);
        assert.ok(liveSidebarLabels.includes('Nav Guides'), `expected navTitle "Nav Guides" in live sidebar: ${JSON.stringify(liveSidebarLabels)}`);
        assert.ok(liveSidebarLabels.includes('Release Notes'), `expected fallback title "Release Notes" in live sidebar: ${JSON.stringify(liveSidebarLabels)}`);
        assert.equal(liveSidebarLabels.includes('Live Home'), false);

        const releaseLiveHtml = await (await fetch(`${origin}/guides/release-notes/`, { redirect: 'manual' })).text();
        assert.ok(releaseLiveHtml.includes('<title>Release Notes | Guides | Live Preview Docs - Instant Handbook</title>'));
        const releasePrevNext = findElements(parse5.parse(releaseLiveHtml), (n) => n.tagName === 'nav' && getAttr(n, 'data-gutendocs') === 'prev-next')[0];
        assert.equal(getTextContent(findElements(releasePrevNext, (n) => getAttr(n, 'rel') === 'prev')[0]).trim(), 'Nav Guides');

        const liveCustomSidebarHtml = await (await fetch(`${origin}/custom-seo/`, { redirect: 'manual' })).text();
        const liveCustomSlot = findElements(
          parse5.parse(liveCustomSidebarHtml),
          (n) => n.tagName === 'nav' && getAttr(n, 'data-gutendocs') === 'sidebar',
        )[0];
        const liveSlotLabels = findElements(liveCustomSlot, (n) => n.tagName === 'a').map((a) => getTextContent(a).trim());
        assert.ok(liveSlotLabels.includes('Live Nav Home'));
        assert.ok(liveSlotLabels.includes('Nav Guides'));
        assert.ok(liveSlotLabels.includes('Custom Page'));

        const { cookie, nonce } = await openDirectEditorSession(origin, postId);
        const baseHeaders = { Cookie: cookie, 'X-WP-Nonce': nonce, 'Content-Type': 'application/json' };

        const assertSeoSnapshot = (postJson, expected) => {
          assert.equal(postJson.gutendocs.effective.seo.title, expected.effective);
          assert.equal(postJson.gutendocs.inherited.seo.title, expected.inherited);
          assert.equal(postJson.gutendocs.provenance['seo.title'], expected.provenance);
        };
        const assertPreviewTitles = (html, expectedEscaped) => {
          assert.ok(html.includes(`<title>${expectedEscaped}</title>`), `expected <title>${expectedEscaped}</title>`);
          assert.ok(html.includes(`<meta property="og:title" content="${expectedEscaped}">`), `expected og:title="${expectedEscaped}"`);
          assert.ok(html.includes(`<meta name="twitter:title" content="${expectedEscaped}">`), `expected twitter:title="${expectedEscaped}"`);
        };

        // 1. Read post in edit context to obtain current baseHash and verify Document Settings title snapshot
        const get1 = await fetch(`${origin}/wp-json/wp/v2/pages/${postId}?context=edit`, { headers: baseHeaders });
        assert.equal(get1.status, 200);
        const page1 = await get1.json();
        const hash1 = page1.gutendocs.baseHash;
        assert.match(hash1, /^[a-f0-9]{64}$/);
        assertSeoSnapshot(page1, {
          effective: 'Live Home | Live Preview Docs - Instant Handbook',
          inherited: 'Live Home | Live Preview Docs - Instant Handbook',
          provenance: 'postType',
        });
        assert.equal(page1.gutendocs.effective.navTitle, 'Live Nav Home');
        assert.equal(page1.gutendocs.inherited.navTitle, 'Live Home');
        assert.equal(page1.gutendocs.provenance.navTitle, 'entry');

        const newsEdit = await (await fetch(`${origin}/wp-json/wp/v2/posts/${edit.session.keyToPostId['posts/news']}?context=edit`, { headers: baseHeaders })).json();
        assertSeoSnapshot(newsEdit, {
          effective: 'Live Release | Live Preview Docs',
          inherited: 'Live Release | Live Preview Docs',
          provenance: 'builtin',
        });

        const customSeoId = edit.session.keyToPostId['pages/custom-seo'];
        const customSeoEdit = await (await fetch(`${origin}/wp-json/wp/v2/pages/${customSeoId}?context=edit`, { headers: baseHeaders })).json();
        assertSeoSnapshot(customSeoEdit, {
          effective: 'Explicit Live & SEO',
          inherited: 'Custom Page | Live Preview Docs - Instant Handbook',
          provenance: 'entry',
        });
        assert.equal(customSeoEdit.gutendocs.effective.navTitle, 'Custom Page');
        assert.equal(customSeoEdit.gutendocs.inherited.navTitle, 'Custom Page');
        assert.equal(customSeoEdit.gutendocs.provenance.navTitle, 'builtin');

        // 2. Save via WP REST -> writes through to Markdown preserving unrelated YAML & comment
        const saveRes = await fetch(`${origin}/wp-json/wp/v2/pages/${postId}`, {
          method: 'POST',
          headers: { ...baseHeaders, 'X-Gutendocs-Base-Hash': hash1 },
          body: JSON.stringify({
            title: 'Live Home',
            content: '<!-- wp:paragraph -->\n<p>Human saved paragraph.</p>\n<!-- /wp:paragraph -->',
          }),
        });
        assert.equal(saveRes.status, 200);
        const savedJson = await saveRes.json();
        const hash2 = savedJson.gutendocs.baseHash;
        assert.notEqual(hash2, hash1);
        const mdAfterSave = readFileSync(indexPath, 'utf8');
        assert.match(mdAfterSave, /custom_owner: steffi # keep comment/);
        assert.match(mdAfterSave, /Human saved paragraph\./);

        // 3. Agent edits file on disk -> stale save rejected with 409, status?includeRecord=1 returns updated record
        writeFileSync(indexPath, '---\ncustom_owner: steffi # keep comment\ntitle: Agent Updated\n---\n\nAgent paragraph.\n');
        const staleSave = await fetch(`${origin}/wp-json/wp/v2/pages/${postId}`, {
          method: 'POST',
          headers: { ...baseHeaders, 'X-Gutendocs-Base-Hash': hash2 },
          body: JSON.stringify({ title: 'Stale Human', content: '<!-- wp:paragraph --><p>Stale</p><!-- /wp:paragraph -->' }),
        });
        assert.equal(staleSave.status, 409);

        // 4. Workflow 6: Save my copy writes exclusive private draft under .gutendocs/recovery/ without touching agent bytes
        const recRes = await fetch(`${origin}/wp-json/gutendocs/v1/recover/${postId}`, {
          method: 'POST',
          headers: { ...baseHeaders, 'X-Gutendocs-Base-Hash': hash2 },
          body: JSON.stringify({ title: 'My Unsaved Copy', content: '<!-- wp:paragraph --><p>RESCUED_TEXT</p><!-- /wp:paragraph -->' }),
        });
        assert.equal(recRes.status, 200);
        const recJson = await recRes.json();
        assert.equal(recJson.ok, true);
        assert.ok(recJson.relativePath.startsWith('.gutendocs/recovery/'));
        const recDisk = readFileSync(path.join(dir, recJson.relativePath), 'utf8');
        assert.match(recDisk, /RESCUED_TEXT/);
        assert.doesNotMatch(recDisk, /Agent paragraph/);
        assert.match(readFileSync(indexPath, 'utf8'), /Agent paragraph\./);

        // 5. Merged GET /status/<id>?includeRecord=1&force=1 sends Cache-Control: no-store, requires auth, and replaces removed /reload/<id>
        const unauthStatus = await fetch(`${origin}/wp-json/gutendocs/v1/status/${postId}?includeRecord=1&force=1`, { redirect: 'manual' });
        assert.ok(unauthStatus.status === 401 || unauthStatus.status === 403, `unauth /status must be rejected, got ${unauthStatus.status}`);
        const removedReload = await fetch(`${origin}/wp-json/gutendocs/v1/reload/${postId}`, { method: 'POST', headers: baseHeaders });
        assert.equal(removedReload.status, 404, 'removed /gutendocs/v1/reload/<id> must return 404');

        const statusRes = await fetch(`${origin}/wp-json/gutendocs/v1/status/${postId}?includeRecord=1&force=1`, {
          headers: { ...baseHeaders, 'X-Gutendocs-Base-Hash': hash2 },
        });
        assert.equal(statusRes.status, 200);
        assert.match(statusRes.headers.get('cache-control') || '', /no-store/i);
        const statusJson = await statusRes.json();
        assert.equal(statusJson.status, 'ok');
        assert.equal(statusJson.refreshed, true);
        assert.equal(statusJson.record?.title?.raw, 'Agent Updated');

        // 6. Direct local frontend reflects agent edits/adds/deletes WITHOUT any intervening admin refresh
        writeFileSync(
          indexPath,
          '---\ncustom_owner: steffi # keep comment\ntitle: Direct Frontend Updated\n---\n\nDirect frontend edit body.\n',
          'utf8',
        );
        const homeRes = await fetch(`${origin}/`, { redirect: 'manual' });
        assert.equal(homeRes.status, 200);
        const homeHtml = await homeRes.text();
        assert.match(homeHtml, /Direct Frontend Updated/);
        assert.match(homeHtml, /Direct frontend edit body\./);
        assertPreviewTitles(homeHtml, 'Direct Frontend Updated | Live Preview Docs - Instant Handbook');

        const addedPath = path.join(dir, 'docs', 'pages', 'agent-frontend.md');
        writeFileSync(addedPath, '---\ntitle: Agent Frontend Page\n---\n\nFreshly added by agent.\n', 'utf8');
        const addedRes = await fetch(`${origin}/agent-frontend/`, { redirect: 'manual' });
        assert.equal(addedRes.status, 200, 'newly agent-added page must render directly on frontend without admin visit');
        const addedHtml = await addedRes.text();
        assert.match(addedHtml, /Agent Frontend Page/);
        assert.match(addedHtml, /Freshly added by agent\./);

        rmSync(addedPath, { force: true });
        const deletedRes = await fetch(`${origin}/agent-frontend/`, { redirect: 'manual' });
        assert.equal(deletedRes.status, 404, 'deleted page must return 404 directly on frontend without admin visit');

        // 6b. GD-66 / GD-76 live preview: custom post permalink, default & custom titlePattern + explicit seo.title across <title>, og:title, twitter:title, and synthesized folder placeholder without disk writes
        const newsRes = await fetch(`${origin}/blog/2026/news/`, { redirect: 'manual' });
        assert.equal(newsRes.status, 200, 'post must be reachable at its custom permalink in live preview');
        assertPreviewTitles(await newsRes.text(), 'Live Release | Live Preview Docs');

        const leafRes = await fetch(`${origin}/virtual-section/leaf/`, { redirect: 'manual' });
        assert.equal(leafRes.status, 200);
        assertPreviewTitles(await leafRes.text(), 'Leaf Page | Virtual Section | Live Preview Docs - Instant Handbook');

        const customSeoRes = await fetch(`${origin}/custom-seo/`, { redirect: 'manual' });
        assert.equal(customSeoRes.status, 200);
        const customSeoHtml = await customSeoRes.text();
        assertPreviewTitles(customSeoHtml, 'Explicit Live &amp; SEO');
        assert.doesNotMatch(customSeoHtml, /&amp;amp;/);

        // Clearing seo.title via REST restores pattern title in edit snapshot and live preview
        const clearedSeoRes = await fetch(`${origin}/wp-json/wp/v2/pages/${customSeoId}`, {
          method: 'POST',
          headers: { ...baseHeaders, 'X-Gutendocs-Base-Hash': customSeoEdit.gutendocs.baseHash },
          body: JSON.stringify({ meta: { _gutendocs_overrides: {} } }),
        });
        assert.equal(clearedSeoRes.status, 200);
        assertSeoSnapshot(await clearedSeoRes.json(), {
          effective: 'Custom Page | Live Preview Docs - Instant Handbook',
          inherited: 'Custom Page | Live Preview Docs - Instant Handbook',
          provenance: 'postType',
        });
        assertPreviewTitles(
          await (await fetch(`${origin}/custom-seo/`, { redirect: 'manual' })).text(),
          'Custom Page | Live Preview Docs - Instant Handbook',
        );

        // Empty resolved pattern stays "" in live preview instead of falling back to WordPress default site title
        const emptyPatRes = await fetch(`${origin}/notes/empty-pattern/`, { redirect: 'manual' });
        assert.equal(emptyPatRes.status, 200);
        assertPreviewTitles(await emptyPatRes.text(), '');

        // Non-singular search view does not emit singular social title meta tags and displays title (not navTitle)
        const searchRes = await fetch(`${origin}/?s=Guides`, { redirect: 'manual' });
        assert.equal(searchRes.status, 200);
        const searchHtml = await searchRes.text();
        assert.doesNotMatch(searchHtml, /<meta property="og:title"/);
        assert.doesNotMatch(searchHtml, /<meta name="twitter:title"/);
        const searchMain = findElements(parse5.parse(searchHtml), (n) => n.tagName === 'main')[0];
        const searchResultLinks = findElements(searchMain, (n) => n.tagName === 'a').map((a) => getTextContent(a).trim());
        assert.ok(searchResultLinks.includes('Guides'), `search results must show title "Guides", got ${JSON.stringify(searchResultLinks)}`);
        assert.equal(searchResultLinks.includes('Nav Guides'), false, 'search results must not replace title with navTitle');

        assert.ok(edit.session.keyToPostId['pages/virtual-section/index'] > 0, 'synthesized folder placeholder must be imported');
        const synthRes = await fetch(`${origin}/virtual-section/`, { redirect: 'manual' });
        assert.equal(synthRes.status, 200, 'synthesized folder placeholder must render 200 in live preview');
        assert.equal(
          existsSync(path.join(virtualDir, 'index.md')),
          false,
          'synthesized folder placeholder must never create index.md on disk',
        );

        // 6c. GD-73: mixed-case routes, rendered media + Media Library, post_parent hierarchy, in-place saves, and lowercase creates
        const releaseId = edit.session.keyToPostId['pages/guides/release-notes'];
        const guidesIndexId = edit.session.keyToPostId['pages/guides/index'];
        const altId = edit.session.keyToPostId['pages/alt'];
        const altLeafId = edit.session.keyToPostId['pages/alt/leaf'];
        const virtualIndexId = edit.session.keyToPostId['pages/virtual-section/index'];
        const virtualLeafId = edit.session.keyToPostId['pages/virtual-section/leaf'];
        const newsId = edit.session.keyToPostId['posts/news'];
        const handbookId = edit.session.keyToPostId['handbooks/getting-started/install'];
        for (const [route, marker] of [
          ['/guides/', /Guides overview\./],
          ['/guides/release-notes/', /Original release text\./],
          ['/alt/', /Alt parent\./],
          ['/alt/leaf/', /Leaf body\./],
          ['/docs/getting-started/install/', /Mixed-case handbook body\./],
        ]) {
          const r = await fetch(`${origin}${route}`, { redirect: 'manual' });
          assert.equal(r.status, 200, `Expected 200 on ${route}`);
          const html = await r.text();
          assert.match(html, marker);
          if (route === '/guides/release-notes/') {
            const heroImg = findElements(parse5.parse(html), (n) => n.tagName === 'img' && getAttr(n, 'alt') === 'Hero Diagram')[0];
            const imgSrc = getAttr(heroImg, 'src');
            assert.ok(imgSrc?.includes('/wp-content/gutendocs-media/'), `Unexpected img src: ${imgSrc}`);
            const mediaRes = await fetch(new URL(imgSrc, origin));
            assert.equal(mediaRes.status, 200);
            assert.deepEqual(Buffer.from(await mediaRes.arrayBuffer()), TINY_PNG);
          }
        }

        const mediaItems = await (await fetch(`${origin}/wp-json/wp/v2/media?per_page=50`, { headers: baseHeaders })).json();
        const heroAtt = mediaItems.find((m) => String(m.source_url || '').includes('pages/Guides/assets/Hero.png'));
        assert.equal(heroAtt?.post, releaseId);

        const fetchEdit = async (endpoint, id) => {
          const r = await fetch(`${origin}/wp-json/wp/v2/${endpoint}/${id}?context=edit`, { headers: baseHeaders });
          assert.equal(r.status, 200);
          return r.json();
        };
        const [releaseJson, altLeafJson, virtualLeafJson] = await Promise.all([
          fetchEdit('pages', releaseId),
          fetchEdit('pages', altLeafId),
          fetchEdit('pages', virtualLeafId),
        ]);
        assert.equal(releaseJson.parent, guidesIndexId);
        assert.equal(releaseJson.link, `${origin}/guides/release-notes/`);
        assert.equal(altLeafJson.parent, altId);
        assert.equal(virtualLeafJson.parent, virtualIndexId);

        for (const { endpoint, id, existing, title, replace, extra, expectedLink, file, checkDir, expectedEntries, diskRe } of [
          {
            endpoint: 'pages', id: releaseId, existing: releaseJson, title: 'Release Notes Revised',
            replace: ['Original release text.', 'Edited mixed-case text.'],
            extra: { meta: { _gutendocs_overrides: { aliases: ['/New-Alias/Path'] } } },
            expectedLink: `${origin}/guides/release-notes/`, file: releasePath,
            checkDir: guidesDir, expectedEntries: ['Index.md', 'Release-Notes.MD', 'assets'],
            diskRe: [/custom_note: keep-me # keep comment/, /title: Release Notes Revised/, /Edited mixed-case text\./, /- \/new-alias\/path\//],
          },
          {
            endpoint: 'pages', id: guidesIndexId, title: 'Guides',
            replace: ['Guides overview.', 'Guides overview revised.'],
            expectedLink: `${origin}/guides/`, file: guidesIndexPath,
            checkDir: guidesDir, expectedEntries: ['Index.md', 'Release-Notes.MD', 'assets'],
            diskRe: [/Guides overview revised\./],
          },
          {
            endpoint: 'posts', id: newsId, title: 'Live Release',
            replace: ['Release announcement.', 'Revised post body.'],
            expectedLink: `${origin}/blog/2026/news/`, file: postPath,
            checkDir: postsDir, expectedEntries: ['News.md'],
            diskRe: [/Revised post body\./],
          },
          {
            endpoint: 'handbook', id: handbookId, title: 'Install Handbook',
            replace: ['Mixed-case handbook body.', 'Revised handbook body.'],
            expectedLink: `${origin}/docs/getting-started/install/`, file: handbookPath,
            checkDir: handbooksDir, expectedEntries: ['Install.MD'],
            diskRe: [/Revised handbook body\./],
          },
        ]) {
          const cur = existing ?? (await fetchEdit(endpoint, id));
          const r = await fetch(`${origin}/wp-json/wp/v2/${endpoint}/${id}`, {
            method: 'POST',
            headers: { ...baseHeaders, 'X-Gutendocs-Base-Hash': cur.gutendocs.baseHash },
            body: JSON.stringify({ title, content: cur.content.raw.replace(replace[0], replace[1]), ...extra }),
          });
          assert.equal(r.status, 200);
          assert.equal((await r.json()).link, expectedLink);
          const disk = readFileSync(file, 'utf8');
          for (const re of diskRe) assert.match(disk, re);
          assert.deepEqual(readdirSync(checkDir).sort(), expectedEntries);
        }
        assert.deepEqual(readdirSync(handbooksRootDir), ['Getting-Started']);

        for (const [title, parent, expectedUrl, expectedPath] of [
          ['Fresh Page', undefined, `${origin}/fresh-page/`, path.join(pagesDir, 'fresh-page.md')],
          ['Fresh Child', guidesIndexId, `${origin}/guides/fresh-child/`, path.join(guidesDir, 'fresh-child.md')],
          ['Ref Child', virtualIndexId, `${origin}/virtual-section/ref-child/`, path.join(virtualDir, 'ref-child.md')],
        ]) {
          const r = await fetch(`${origin}/wp-json/wp/v2/pages`, {
            method: 'POST',
            headers: baseHeaders,
            body: JSON.stringify({ title, ...(parent ? { parent } : {}), status: 'publish', content: '<!-- wp:paragraph --><p>Created.</p><!-- /wp:paragraph -->' }),
          });
          assert.equal(r.status, 201);
          assert.equal((await r.json()).link, expectedUrl);
          assert.equal(existsSync(expectedPath), true);
        }
        assert.deepEqual(readdirSync(pagesDir).sort(), ['Alt', 'Guides', 'Index.md', 'Virtual-Section', 'alt.md', 'custom-seo.md', 'fresh-page.md']);

        // 7. Arch #10: Site Editor template-part save copies bundled theme into project themes/gutendocs/ and writes parts/header.html
        const partSave = await fetch(`${origin}/wp-json/wp/v2/template-parts`, {
          method: 'POST',
          headers: baseHeaders,
          body: JSON.stringify({
            slug: 'header',
            title: 'Header',
            status: 'publish',
            area: 'header',
            content: '<!-- wp:site-title /--><!-- wp:paragraph --><p>CUSTOM_HEADER_MARKER</p><!-- /wp:paragraph -->',
          }),
        });
        assert.ok(partSave.status === 200 || partSave.status === 201, `template-part save failed: ${partSave.status}`);
        const persistedPart = path.join(dir, 'themes', 'gutendocs', 'parts', 'header.html');
        assert.equal(existsSync(persistedPart), true, 'Site Editor customization must persist to project themes/gutendocs/parts/header.html');
        assert.match(readFileSync(persistedPart, 'utf8'), /CUSTOM_HEADER_MARKER/);
      } finally {
        await edit.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'Mixed-type status save, reopen, future-to-publish transitions, trash exclusion, and zero build side effects',
  { skip: SKIP_LIVE, timeout: 240_000 },
  async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'gd44-status-e2e-'));
    const projectDir = path.join(workDir, 'project');

    const assertNoBuildOutput = (label) => {
      assert.equal(existsSync(path.join(projectDir, 'dist')), false, `${label}: dist/ must not be created`);
      assert.equal(
        existsSync(path.join(projectDir, '.gutendocs', 'builds')),
        false,
        `${label}: build manifests must not be created`,
      );
      assert.equal(
        existsSync(path.join(projectDir, '.gutendocs', 'build-manifest.json')),
        false,
        `${label}: legacy build manifest must not be created`,
      );
    };

    try {
      mkdirSync(path.join(projectDir, 'docs', 'pages'), { recursive: true });
      mkdirSync(path.join(projectDir, 'docs', 'posts'), { recursive: true });
      mkdirSync(path.join(projectDir, 'docs', 'guides'), { recursive: true });

      writeFileSync(
        path.join(projectDir, 'gutendocs.json'),
        JSON.stringify(
          {
            version: 1,
            siteTitle: 'Mixed Status Edit',
            postTypes: {
              guides: { type: 'guide', label: 'Guides', hierarchical: true },
            },
          },
          null,
          2,
        ),
      );

      const files = {
        'docs/pages/index.md': '---\ntitle: Home\n---\n\nInitial home.\n',
        'docs/pages/draft-page.md': '---\ntitle: Draft Page\nstatus: draft\n---\n\nDraft page body.\n',
        'docs/pages/future-page.md': '---\ntitle: Future Page\nstatus: future\n---\n\nFuture page body.\n',
        'docs/pages/future-disk-page.md': '---\ntitle: Future Disk Page\nstatus: future\n---\n\nFuture disk body.\n',
        'docs/posts/default-post.md': '---\ntitle: Default Post\n---\n\nInitial post.\n',
        'docs/posts/pending-post.md': '---\ntitle: Pending Post\nstatus: pending\n---\n\nPending post body.\n',
        'docs/posts/future-post.md': '---\ntitle: Future Post\nstatus: future\n---\n\nFuture post body.\n',
        'docs/posts/trash-post.md': '---\ntitle: Trash Post\nstatus: publish\n---\n\nTrash post body.\n',
        'docs/guides/default-guide.md': '---\ntitle: Default Guide\n---\n\nInitial guide.\n',
        'docs/guides/private-guide.md': '---\ntitle: Private Guide\nstatus: private\n---\n\nPrivate guide body.\n',
        'docs/guides/future-guide.md': '---\ntitle: Future Guide\nstatus: future\n---\n\nFuture guide body.\n',
        'docs/guides/sched-guide.md': '---\ntitle: Sched Guide\nstatus: future\n---\n\nSched guide body.\n',
        'docs/guides/trash-guide.md': '---\ntitle: Trash Guide\nstatus: publish\n---\n\nTrash guide body.\n',
      };
      for (const [rel, body] of Object.entries(files)) {
        writeFileSync(path.join(projectDir, ...rel.split('/')), body, 'utf8');
      }

      const restBaseForKey = (key) => {
        if (key.startsWith('pages/')) return 'pages';
        if (key.startsWith('posts/')) return 'posts';
        return 'guide';
      };

      const makeRestClient = (origin, auth, keyToPostId) => {
        const headers = { Cookie: auth.cookie, 'X-WP-Nonce': auth.nonce, 'Content-Type': 'application/json' };
        return {
          async listAllEdit() {
            const byKey = new Map();
            for (const restBase of ['pages', 'posts', 'guide']) {
              const res = await fetch(
                `${origin}/wp-json/wp/v2/${restBase}?context=edit&per_page=100&status=publish,draft,pending,private,future`,
                { headers },
              );
              assert.equal(res.status, 200, `GET list ${restBase} failed: ${res.status}`);
              for (const rec of await res.json()) {
                if (rec?.gutendocs?.key) byKey.set(rec.gutendocs.key, rec);
              }
            }
            return byKey;
          },
          async getEdit(key) {
            const postId = keyToPostId[key];
            assert.ok(postId > 0, `Missing postId for ${key}`);
            const res = await fetch(`${origin}/wp-json/wp/v2/${restBaseForKey(key)}/${postId}?context=edit`, { headers });
            assert.equal(res.status, 200, `GET ${key} failed: ${res.status}`);
            return res.json();
          },
          async save(key, baseHash, payload) {
            const postId = keyToPostId[key];
            const res = await fetch(`${origin}/wp-json/wp/v2/${restBaseForKey(key)}/${postId}`, {
              method: 'POST',
              headers: { ...headers, 'X-Gutendocs-Base-Hash': baseHash },
              body: JSON.stringify(payload),
            });
            assert.equal(res.status, 200, `POST ${key} failed (${res.status}): ${await res.clone().text()}`);
            return res.json();
          },
          async trash(key) {
            const postId = keyToPostId[key];
            const res = await fetch(`${origin}/wp-json/wp/v2/${restBaseForKey(key)}/${postId}`, {
              method: 'DELETE',
              headers: { Cookie: auth.cookie, 'X-WP-Nonce': auth.nonce },
            });
            assert.equal(res.status, 200, `DELETE ${key} failed: ${res.status}`);
            return res.json();
          },
        };
      };

      // Session 1: verify statuses, omitted-status saves, status transitions, future -> publish via REST & disk refresh, trash
      const edit1 = await runEditCommand({ args: ['--no-open'], cwd: projectDir, stdout: { write() {} }, waitForSignal: false });
      try {
        const origin = edit1.session.playgroundOrigin;
        const auth = await openDirectEditorSession(origin, edit1.session.keyToPostId['pages/index']);
        const client = makeRestClient(origin, auth, edit1.session.keyToPostId);

        // GD-70 (fresh DB): Welcome Guide disabled for page, post, and CPT; Plugins & user menu hidden while CPT menu stays visible
        await assertWelcomeGuidesDisabled(origin, auth, edit1.session.keyToPostId, 'fresh DB');
        const listRes = await fetch(`${origin}/wp-admin/edit.php?post_type=page`, { redirect: 'manual', headers: { Cookie: auth.cookie } });
        assert.equal(listRes.status, 200);
        const listHtml = await listRes.text();
        assert.equal(listHtml.includes('id="menu-plugins"'), false, 'menu-plugins must be hidden');
        assert.equal(listHtml.includes('id="menu-posts-guide"'), true, 'configured CPT menu-posts-guide must remain visible');
        assert.equal(listHtml.includes('id="wp-admin-bar-my-account"'), false, 'top-bar user menu must be hidden');

        const initialStatuses = {
          'pages/index': 'publish',
          'pages/draft-page': 'draft',
          'pages/future-page': 'future',
          'pages/future-disk-page': 'future',
          'posts/default-post': 'publish',
          'posts/pending-post': 'pending',
          'posts/future-post': 'future',
          'posts/trash-post': 'publish',
          'guides/default-guide': 'publish',
          'guides/private-guide': 'private',
          'guides/future-guide': 'future',
          'guides/sched-guide': 'future',
          'guides/trash-guide': 'publish',
        };
        const initialRecords = await client.listAllEdit();
        const hashes = {};
        for (const [key, expectedStatus] of Object.entries(initialStatuses)) {
          const rec = initialRecords.get(key);
          assert.ok(rec, `Missing REST record for ${key}`);
          assert.equal(rec.status, expectedStatus, `Initial status mismatch for ${key}`);
          hashes[key] = rec.gutendocs.baseHash;
        }

        // Omitted-status entries stay publish across edits without injecting status: publish
        for (const [key, relPath, title, text] of [
          ['pages/index', 'docs/pages/index.md', 'Home', 'Edited omitted-status home.'],
          ['posts/default-post', 'docs/posts/default-post.md', 'Default Post', 'Edited omitted-status post.'],
          ['guides/default-guide', 'docs/guides/default-guide.md', 'Default Guide', 'Edited omitted-status guide.'],
        ]) {
          const saved = await client.save(key, hashes[key], {
            title,
            status: 'publish',
            content: `<!-- wp:paragraph -->\n<p>${text}</p>\n<!-- /wp:paragraph -->`,
          });
          assert.equal(saved.status, 'publish', `${key} must remain publish`);
          const disk = readFileSync(path.join(projectDir, ...relPath.split('/')), 'utf8');
          assert.match(disk, new RegExp(text));
          assert.doesNotMatch(disk, /^status:/m, `${key} must not inject status: into frontmatter`);
        }

        // Gutenberg status changes update only disk and never trigger a build; returning to publish omits status:
        const draftToPub = await client.save('pages/draft-page', hashes['pages/draft-page'], { status: 'publish' });
        assert.equal(draftToPub.status, 'publish');
        assert.doesNotMatch(readFileSync(path.join(projectDir, 'docs/pages/draft-page.md'), 'utf8'), /^status:/m);
        assertNoBuildOutput('after draft -> publish');

        const pubToPriv = await client.save('pages/draft-page', draftToPub.gutendocs.baseHash, { status: 'private' });
        assert.equal(pubToPriv.status, 'private');
        assert.match(readFileSync(path.join(projectDir, 'docs/pages/draft-page.md'), 'utf8'), /^status:\s*private$/m);
        assertNoBuildOutput('after publish -> private');

        // Pending post edit preserves pending; private guide -> draft; future guide edit preserves future
        const pendSaved = await client.save('posts/pending-post', hashes['posts/pending-post'], {
          title: 'Pending Post',
          status: 'pending',
          content: '<!-- wp:paragraph -->\n<p>Edited pending post.</p>\n<!-- /wp:paragraph -->',
        });
        assert.equal(pendSaved.status, 'pending');
        assert.match(readFileSync(path.join(projectDir, 'docs/posts/pending-post.md'), 'utf8'), /^status:\s*pending$/m);

        const privToDraft = await client.save('guides/private-guide', hashes['guides/private-guide'], { status: 'draft' });
        assert.equal(privToDraft.status, 'draft');
        assert.match(readFileSync(path.join(projectDir, 'docs/guides/private-guide.md'), 'utf8'), /^status:\s*draft$/m);

        const schedSaved = await client.save('guides/sched-guide', hashes['guides/sched-guide'], {
          title: 'Sched Guide',
          status: 'future',
          content: '<!-- wp:paragraph -->\n<p>Edited future guide.</p>\n<!-- /wp:paragraph -->',
        });
        assert.equal(schedSaved.status, 'future');
        assert.match(readFileSync(path.join(projectDir, 'docs/guides/sched-guide.md'), 'utf8'), /^status:\s*future$/m);

        // future -> publish via REST save (no date/date_gmt supplied) must NOT coerce back to future and omits status:
        for (const [key, relPath] of [
          ['pages/future-page', 'docs/pages/future-page.md'],
          ['guides/future-guide', 'docs/guides/future-guide.md'],
        ]) {
          const pubRes = await client.save(key, hashes[key], { status: 'publish' });
          assert.equal(pubRes.status, 'publish', `${key} future -> publish must not coerce back to future`);
          assert.doesNotMatch(readFileSync(path.join(projectDir, ...relPath.split('/')), 'utf8'), /^status:/m);
          assert.equal((await client.getEdit(key)).status, 'publish', `${key} follow-up GET must return publish`);
        }

        // future -> publish via disk edit + live status refresh/reconcile
        const futureDiskPath = path.join(projectDir, 'docs/pages/future-disk-page.md');
        writeFileSync(
          futureDiskPath,
          readFileSync(futureDiskPath, 'utf8').replace('status: future', 'status: publish'),
          'utf8',
        );
        const futureDiskId = edit1.session.keyToPostId['pages/future-disk-page'];
        const refreshRes = await fetch(
          `${origin}/wp-json/gutendocs/v1/status/${futureDiskId}?includeRecord=1`,
          { headers: { Cookie: auth.cookie, 'X-WP-Nonce': auth.nonce, 'X-Gutendocs-Base-Hash': hashes['pages/future-disk-page'] } },
        );
        assert.equal(refreshRes.status, 200);
        const refreshJson = await refreshRes.json();
        assert.equal(refreshJson.refreshed, true);
        assert.equal(refreshJson.record?.status, 'publish', 'disk refresh future -> publish must not coerce back to future');
        assert.equal((await client.getEdit('pages/future-disk-page')).status, 'publish');

        // Trash post and custom post type entry
        await client.trash('posts/trash-post');
        await client.trash('guides/trash-guide');
        assert.equal(existsSync(path.join(projectDir, 'docs/posts/trash-post.md')), false);
        assert.equal(existsSync(path.join(projectDir, 'docs/guides/trash-guide.md')), false);
        assert.equal((await fetch(`${origin}/posts/trash-post/`)).status, 404);
        assert.equal((await fetch(`${origin}/guides/trash-guide/`)).status, 404);
        assertNoBuildOutput('end of session 1');
      } finally {
        await edit1.stop();
      }

      // Edit future post -> publish while stopped (tests import.php against reused editor SQLite DB)
      const futurePostPath = path.join(projectDir, 'docs/posts/future-post.md');
      writeFileSync(
        futurePostPath,
        readFileSync(futurePostPath, 'utf8').replace('status: future', 'status: publish'),
        'utf8',
      );

      // Simulate a reused pre-GD-70 SQLite DB where wp_persisted_preferences is missing before Session 2
      const db = new DatabaseSync(path.join(projectDir, '.gutendocs', 'wordpress', 'db', 'site.sqlite'));
      let deletedPrefs = 0;
      try {
        deletedPrefs = db.prepare("DELETE FROM wp_usermeta WHERE meta_key LIKE '%persisted_preferences'").run().changes;
      } finally {
        db.close();
      }
      assert.ok(deletedPrefs >= 1, `Expected persisted_preferences row in wp_usermeta before reuse check, got ${deletedPrefs}`);

      // Session 2: reopen reusing project-local WP & SQLite DB
      const edit2 = await runEditCommand({ args: ['--no-open'], cwd: projectDir, stdout: { write() {} }, waitForSignal: false });
      try {
        assert.equal(edit2.session.installed, false, 'session 2 must reuse project-local WP install and SQLite DB');
        const origin = edit2.session.playgroundOrigin;
        const auth = await openDirectEditorSession(origin, edit2.session.keyToPostId['pages/index']);
        const client = makeRestClient(origin, auth, edit2.session.keyToPostId);

        // GD-70 (reused DB): Welcome Guide re-disabled for page, post, and custom post type
        await assertWelcomeGuidesDisabled(origin, auth, edit2.session.keyToPostId, 'reused DB');

        const expectedReopened = {
          'pages/index': 'publish',
          'posts/default-post': 'publish',
          'guides/default-guide': 'publish',
          'pages/draft-page': 'private',
          'pages/future-page': 'publish',
          'pages/future-disk-page': 'publish',
          'posts/pending-post': 'pending',
          'posts/future-post': 'publish',
          'guides/private-guide': 'draft',
          'guides/future-guide': 'publish',
          'guides/sched-guide': 'future',
        };
        const reopenedRecords = await client.listAllEdit();
        for (const [key, expectedStatus] of Object.entries(expectedReopened)) {
          const rec = reopenedRecords.get(key);
          assert.ok(rec, `Missing reopened REST record for ${key}`);
          assert.equal(rec.status, expectedStatus, `Reopened status mismatch for ${key}`);
        }
        assert.equal(reopenedRecords.has('posts/trash-post'), false, 'trashed post must not appear in REST list');
        assert.equal(reopenedRecords.has('guides/trash-guide'), false, 'trashed guide must not appear in REST list');

        // Omitted-status files still omit status: on disk
        for (const relPath of [
          'docs/pages/index.md',
          'docs/posts/default-post.md',
          'docs/guides/default-guide.md',
        ]) {
          assert.doesNotMatch(readFileSync(path.join(projectDir, ...relPath.split('/')), 'utf8'), /^status:/m);
        }

        // Trashed post and custom post type entry must not resurrect from SQLite
        assert.equal(edit2.session.keyToPostId['posts/trash-post'], undefined);
        assert.equal(edit2.session.keyToPostId['guides/trash-guide'], undefined);
        assert.equal((await fetch(`${origin}/posts/trash-post/`)).status, 404);
        assert.equal((await fetch(`${origin}/guides/trash-guide/`)).status, 404);
        assertNoBuildOutput('end of session 2');
      } finally {
        await edit2.stop();
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);
