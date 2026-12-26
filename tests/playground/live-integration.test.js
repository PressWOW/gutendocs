import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discoverBlocks } from '../../src/blocks/index.js';
import { runBuild } from '../../src/build/index.js';
import { runEditCommand } from '../../src/cli/commands/edit.js';
import { loadConfig } from '../../src/config/index.js';
import * as content from '../../src/content/index.js';
import { startPlaygroundSession } from '../../src/playground/runner.js';

const SKIP_LIVE = process.env.GUTENDOCS_SKIP_LIVE_PLAYGROUND === '1';

function extractCookieHeader(res) {
  const cookies = res.headers.getSetCookie?.() || [];
  return cookies.map((c) => c.split(';')[0]).filter(Boolean).join('; ');
}

test(
  'Project-local WP lifecycle: empty-folder edit, direct Pages/View, all statuses, direct media, simultaneous build, warm vs clean build parity, and recovery',
  { skip: SKIP_LIVE, timeout: 240_000 },
  async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'gd50-live-int-'));
    const cleanDir = mkdtempSync(path.join(os.tmpdir(), 'gd50-clean-parity-'));
    const sharedCacheDir = mkdtempSync(path.join(os.tmpdir(), 'gd50-shared-wp-'));
    const prevWpCacheDir = process.env.GUTENDOCS_WP_CACHE_DIR;
    process.env.GUTENDOCS_WP_CACHE_DIR = sharedCacheDir;
    try {
      // Row 1: First edit in empty folder -> 1 install into shared cache, auto-init, zero gutendocs.json
      const edit1 = await runEditCommand({ args: ['--no-open'], cwd: dir, stdout: { write() {} }, waitForSignal: false });
      const installedWpVer = edit1.session.wordpressVersion;
      try {
        assert.equal(edit1.session.installed, true, 'first run must perform 1 core install');
        assert.equal(existsSync(path.join(dir, 'gutendocs.json')), false, 'Workflow 2: must not create gutendocs.json');
        assert.equal(edit1.links.localUrl, `${edit1.session.playgroundOrigin}/wp-admin/edit.php?post_type=page`);

        // Direct Pages without login screen or redirects
        const pagesRes = await fetch(edit1.links.localUrl, { redirect: 'manual' });
        assert.equal(pagesRes.status, 200);
        const pagesHtml = await pagesRes.text();
        assert.ok(pagesHtml.includes('id="the-list"'));
        const cookieHeader = extractCookieHeader(pagesRes);
        assert.ok(cookieHeader.includes('wordpress_logged_in_'), 'native WP auth cookie must be issued');

        // Native REST nonce security preserved (unauthenticated context=edit rejected)
        const unauthRest = await fetch(`${edit1.session.playgroundOrigin}/wp-json/wp/v2/pages?context=edit`, { redirect: 'manual' });
        assert.ok(unauthRest.status === 401 || unauthRest.status === 403);

        // Security boundary: bad Origin rejected with 403
        const badOrigin = await fetch(`${edit1.session.playgroundOrigin}/`, { headers: { Origin: 'http://evil.example:9999' } });
        assert.equal(badOrigin.status, 403);

        // Direct project media + live agent replacement without restart + query busting + .md blocked
        const assetsDir = path.join(dir, 'docs', 'pages', 'assets');
        mkdirSync(assetsDir, { recursive: true });
        writeFileSync(path.join(assetsDir, 'live.png'), Buffer.from('IMG_V1'));
        const m1 = await fetch(`${edit1.session.playgroundOrigin}/wp-content/gutendocs-media/pages/assets/live.png`);
        assert.equal(m1.status, 200);
        assert.equal(await m1.text(), 'IMG_V1');

        writeFileSync(path.join(assetsDir, 'live.png'), Buffer.from('IMG_V2_REPLACED'));
        const m2 = await fetch(`${edit1.session.playgroundOrigin}/wp-content/gutendocs-media/pages/assets/live.png?_gd_m=abc123`);
        assert.equal(m2.status, 200);
        assert.equal(await m2.text(), 'IMG_V2_REPLACED');

        const rawMd = await fetch(`${edit1.session.playgroundOrigin}/wp-content/gutendocs-media/pages/index.md`);
        assert.equal(rawMd.status, 403);

        // Seed all non-published statuses (draft, private, pending, future) + a page to trash + posts + recovery file
        writeFileSync(
          path.join(dir, 'docs', 'pages', 'draft-note.md'),
          [
            '---',
            'title: Draft Note',
            'status: draft',
            'order: 2',
            '---',
            '',
            'DRAFT_ONLY_BODY.',
            '',
            '## Draft Sec',
            '',
            '- [Private Page](./private-note.md#priv-sec)',
            '- [Private Post](../posts/priv-post.md#post-sec)',
            '',
          ].join('\n'),
        );
        writeFileSync(
          path.join(dir, 'docs', 'pages', 'private-note.md'),
          '---\ntitle: Private Note\nstatus: private\norder: 3\n---\n\nPRIVATE_ONLY_BODY.\n\n## Priv Sec\n\nPrivate details.\n',
        );
        writeFileSync(
          path.join(dir, 'docs', 'pages', 'pending-note.md'),
          '---\ntitle: Pending Note\nstatus: pending\norder: 4\n---\n\nPENDING_ONLY_BODY.\n',
        );
        writeFileSync(
          path.join(dir, 'docs', 'pages', 'sched-note.md'),
          '---\ntitle: Scheduled Note\nstatus: future\norder: 5\n---\n\nFUTURE_ONLY_BODY.\n',
        );
        writeFileSync(path.join(dir, 'docs', 'pages', 'trash-me.md'), '---\ntitle: Trash Me\n---\n\nTRASH_BODY.\n');
        mkdirSync(path.join(dir, 'docs', 'posts'), { recursive: true });
        writeFileSync(path.join(dir, 'docs', 'posts', 'pub-post.md'), '---\ntitle: Pub Post\n---\n\nPUB_POST_BODY.\n');
        writeFileSync(path.join(dir, 'docs', 'posts', 'draft-post.md'), '---\ntitle: Draft Post\nstatus: draft\n---\n\nDRAFT_POST_BODY.\n');
        writeFileSync(
          path.join(dir, 'docs', 'posts', 'priv-post.md'),
          '---\ntitle: Private Post\nstatus: private\n---\n\nPRIV_POST_BODY.\n\n## Post Sec\n\n[Draft Page](../pages/draft-note.md#draft-sec)\n',
        );
        mkdirSync(path.join(dir, '.gutendocs', 'recovery'), { recursive: true });
        writeFileSync(path.join(dir, '.gutendocs', 'recovery', 'keep.md'), '---\ntitle: Recovery Draft\nstatus: draft\n---\n\nKEEP_RECOVERY.\n');

        // Row 2: Simultaneous build while edit is running -> 0 additional installs, published-only!
        const cfg = loadConfig(dir);
        const br = discoverBlocks({ blocks: cfg.paths.blocks });
        const pubScan = content.scanProjectDocuments(cfg, content, {
          includeDrafts: false,
          parseOptions: { directives: br.directives, fencedCode: br.fencedCode },
          collectErrors: false,
        });
        const buildSess = await startPlaygroundSession({ config: cfg, documents: pubScan.documents, blockRegistry: br, mode: 'build' });
        try {
          assert.equal(buildSess.installed, false, 'simultaneous build must reuse project-local WP core');
          assert.equal(buildSess.ipcServer, null, 'build mode must not start FileIpcServer');
          assert.equal((await fetch(`${buildSess.playgroundOrigin}/`)).status, 200);
          for (const hiddenRoute of ['/draft-note/', '/private-note/', '/pending-note/', '/sched-note/']) {
            const res = await fetch(`${buildSess.playgroundOrigin}${hiddenRoute}`);
            assert.equal(res.status, 404, `public build must exclude ${hiddenRoute}`);
          }
        } finally {
          await buildSess.stop();
        }
      } finally {
        await edit1.stop();
      }

      const port1 = edit1.session.playgroundPort;

      // Row 3: Restart edit -> 0 installs, port reused, active-theme View shows publish/draft/private/pending/future, excludes trashed!
      const edit2 = await runEditCommand({ args: ['--no-open'], cwd: dir, stdout: { write() {} }, waitForSignal: false });
      try {
        assert.equal(edit2.session.installed, false, 'second edit must reuse project-local WP core');
        assert.equal(edit2.session.playgroundPort, port1, 'Workflow 4: remembered port must be reused');

        for (const [route, marker] of [
          ['/draft-note/', /DRAFT_ONLY_BODY/],
          ['/private-note/', /PRIVATE_ONLY_BODY/],
          ['/pending-note/', /PENDING_ONLY_BODY/],
          ['/sched-note/', /FUTURE_ONLY_BODY/],
        ]) {
          const res = await fetch(`${edit2.session.playgroundOrigin}${route}`);
          assert.equal(res.status, 200, `local View must render ${route}`);
          assert.match(await res.text(), marker);
        }
        assert.match(readFileSync(path.join(dir, 'docs', 'pages', 'sched-note.md'), 'utf8'), /status:\s*future/);

        // Trash trash-me.md via authenticated REST DELETE -> local View must exclude trashed page (404)
        const trashId = edit2.session.keyToPostId['pages/trash-me'];
        assert.ok(trashId > 0);
        const edPage = await fetch(`${edit2.session.playgroundOrigin}/wp-admin/post.php?post=${trashId}&action=edit`, { redirect: 'manual' });
        const edHtml = await edPage.text();
        const edCookies = extractCookieHeader(edPage);
        const nonceMatch = edHtml.match(/wpApiSettings\s*=\s*\{[^}]*"nonce"\s*:\s*"([^"]+)"/) || edHtml.match(/createNonceMiddleware\(\s*"([^"]+)"\s*\)/);
        assert.ok(nonceMatch);
        const delRes = await fetch(`${edit2.session.playgroundOrigin}/wp-json/wp/v2/pages/${trashId}`, {
          method: 'DELETE',
          headers: { Cookie: edCookies, 'X-WP-Nonce': nonceMatch[1] },
        });
        assert.equal(delRes.status, 200);
        assert.equal((await fetch(`${edit2.session.playgroundOrigin}/trash-me/`)).status, 404, 'trashed page must be excluded from local View');

        // GD-45: Seed a real empty auto-draft page in SQLite and verify local View navigation, links, search, and exclusions
        const newPageRes = await fetch(`${edit2.session.playgroundOrigin}/wp-admin/post-new.php?post_type=page`, {
          headers: { Cookie: edCookies },
        });
        assert.equal(newPageRes.status, 200);
        const newPageHtml = await newPageRes.text();
        const autoDraftMatch =
          newPageHtml.match(/<input[^>]*\bid=["']post_ID["'][^>]*\bvalue=["'](\d+)["']/i) ||
          newPageHtml.match(/<input[^>]*\bname=["']post_ID["'][^>]*\bvalue=["'](\d+)["']/i);
        assert.ok(autoDraftMatch, 'must extract auto-draft post_ID from post-new.php');
        const autoDraftId = autoDraftMatch[1];

        const authHeaders = { Cookie: edCookies };
        const homeRes = await fetch(`${edit2.session.playgroundOrigin}/`, { headers: authHeaders });
        assert.equal(homeRes.status, 200);
        const homeHtml = await homeRes.text();
        const sidebarHtml = homeHtml.match(/<aside\b[^>]*\bid=["']gd-sidebar["'][^>]*>[\s\S]*?<\/aside>/i)?.[0] || '';
        for (const expectedRoute of ['/draft-note/', '/private-note/', '/pending-note/', '/sched-note/']) {
          assert.ok(sidebarHtml.includes(expectedRoute), `local View #gd-sidebar must include ${expectedRoute}`);
        }
        assert.doesNotMatch(sidebarHtml, /trash-me|Auto Draft/i, 'sidebar must exclude trashed and auto-draft pages');
        assert.match(homeHtml, /<form class="gd-search-controls" method="get" action="\/">/);
        assert.match(homeHtml, /data-gutendocs-search-trigger/);
        assert.match(homeHtml, /data-gutendocs-local-frontend="1"/);

        // Relative .md#fragment links rewritten for display only; page prev-next spans unpublished pages
        const draftRes = await fetch(`${edit2.session.playgroundOrigin}/draft-note/`, { headers: authHeaders });
        assert.equal(draftRes.status, 200);
        const draftHtml = await draftRes.text();
        assert.match(draftHtml, /href="[^"]*\/private-note\/#priv-sec"/, 'relative page .md#fragment must rewrite for display');
        assert.match(draftHtml, /href="[^"]*\/posts\/priv-post\/#post-sec"/, 'relative post .md#fragment must rewrite for display');
        const draftDisk = readFileSync(path.join(dir, 'docs', 'pages', 'draft-note.md'), 'utf8');
        assert.ok(draftDisk.includes('./private-note.md#priv-sec'), 'disk Markdown link must remain untouched');
        assert.ok(draftDisk.includes('../posts/priv-post.md#post-sec'), 'disk Markdown post link must remain untouched');
        const pagePrevNext = draftHtml.match(/<nav\b[^>]*data-gutendocs=["']prev-next["'][^>]*>[\s\S]*?<\/nav>/i)?.[0] || '';
        assert.match(pagePrevNext, /rel="prev"/, 'page prev-next must include rel=prev');
        assert.match(pagePrevNext, /rel="next"[^>]*href="[^"]*\/private-note\/"/, 'page prev-next must link to adjacent unpublished page');

        // Post core/post-navigation-link spans unpublished posts
        const pubPostHtml = await (await fetch(`${edit2.session.playgroundOrigin}/posts/pub-post/`, { headers: authHeaders })).text();
        const privPostHtml = await (await fetch(`${edit2.session.playgroundOrigin}/posts/priv-post/`, { headers: authHeaders })).text();
        const pubPostPrevNext = pubPostHtml.match(/<nav\b[^>]*class=["'][^"']*gd-prev-next[^"']*["'][^>]*>[\s\S]*?<\/nav>/i)?.[0] || '';
        const privPostPrevNext = privPostHtml.match(/<nav\b[^>]*class=["'][^"']*gd-prev-next[^"']*["'][^>]*>[\s\S]*?<\/nav>/i)?.[0] || '';
        assert.match(
          `${pubPostPrevNext}\n${privPostPrevNext}`,
          /\/posts\/(draft-post|priv-post)\//,
          'post prev-next must include adjacent unpublished post routes',
        );

        // Fresh unvisited disk edits appear immediately in native /?s= search without building
        writeFileSync(
          path.join(dir, 'docs', 'pages', 'draft-note.md'),
          `${draftDisk.trimEnd()}\n\nLIVE_DISK_SEARCH_PAGE_45\n`,
          'utf8',
        );
        const privPostPath = path.join(dir, 'docs', 'posts', 'priv-post.md');
        writeFileSync(
          privPostPath,
          `${readFileSync(privPostPath, 'utf8').trimEnd()}\n\nLIVE_DISK_SEARCH_POST_45\n`,
          'utf8',
        );

        const sPageRes = await fetch(`${edit2.session.playgroundOrigin}/?s=LIVE_DISK_SEARCH_PAGE_45`, { headers: authHeaders });
        assert.equal(sPageRes.status, 200);
        const sPageHtml = await sPageRes.text();
        assert.match(sPageHtml, /Search results for “LIVE_DISK_SEARCH_PAGE_45”/);
        assert.match(sPageHtml, /href="[^"]*\/draft-note\/"/);

        const sPostRes = await fetch(`${edit2.session.playgroundOrigin}/?s=LIVE_DISK_SEARCH_POST_45`, { headers: authHeaders });
        assert.equal(sPostRes.status, 200);
        const sPostHtml = await sPostRes.text();
        assert.match(sPostHtml, /href="[^"]*\/posts\/priv-post\/"/);

        for (const [emptyTerm, label] of [
          ['ZZZ_NO_MATCH_GD45', 'empty search'],
          ['TRASH_BODY', 'trashed content search'],
          ['Auto+Draft', 'auto-draft search'],
        ]) {
          const emptyRes = await fetch(`${edit2.session.playgroundOrigin}/?s=${emptyTerm}`, { headers: authHeaders });
          assert.equal(emptyRes.status, 200, label);
          const emptyHtml = await emptyRes.text();
          assert.match(emptyHtml, /No matching documents found\./, `${label} must render search empty state`);
          assert.doesNotMatch(emptyHtml, /No documents published yet\./, `${label} must not show archive empty state`);
        }

        // Direct ID URLs for trash and empty auto-draft return 404 even with logged-in admin cookie
        assert.equal(
          (await fetch(`${edit2.session.playgroundOrigin}/?page_id=${trashId}`, { headers: authHeaders })).status,
          404,
          'trashed page_id must return 404 for logged-in admin',
        );
        assert.equal(
          (await fetch(`${edit2.session.playgroundOrigin}/?page_id=${autoDraftId}`, { headers: authHeaders })).status,
          404,
          'empty auto-draft page_id must return 404 for logged-in admin',
        );

        // Local View makes zero writes to dist/ or build-manifest.json
        assert.equal(existsSync(path.join(dir, 'dist')), false, 'local View must not create dist/');
        assert.equal(existsSync(path.join(dir, '.gutendocs', 'build-manifest.json')), false, 'local View must not write build-manifest.json');
      } finally {
        await edit2.stop();
      }

      // Verify deleted/trashed page NEVER resurrects from reused SQLite on next edit restart
      const edit3 = await runEditCommand({ args: ['--no-open'], cwd: dir, stdout: { write() {} }, waitForSignal: false });
      try {
        assert.equal(edit3.session.installed, false);
        assert.equal(edit3.session.keyToPostId['pages/trash-me'], undefined, 'trashed page must not resurrect from SQLite');
        assert.equal((await fetch(`${edit3.session.playgroundOrigin}/trash-me/`)).status, 404);
      } finally {
        await edit3.stop();
      }

      // Warm static build excludes ALL non-published pages and .gutendocs/recovery/ and matches a clean checkout build
      const warmCfg = loadConfig(dir);
      await runBuild({ config: warmCfg });
      const warmDist = path.join(dir, 'dist');
      assert.equal(existsSync(path.join(warmDist, 'index.html')), true);
      for (const excluded of ['draft-note', 'private-note', 'pending-note', 'sched-note', 'trash-me']) {
        assert.equal(existsSync(path.join(warmDist, excluded, 'index.html')), false, `static build must exclude ${excluded}`);
      }
      assert.doesNotMatch(readFileSync(path.join(warmDist, 'index.html'), 'utf8'), /KEEP_RECOVERY|DRAFT_ONLY_BODY|PRIVATE_ONLY_BODY|PENDING_ONLY_BODY|FUTURE_ONLY_BODY/);

      // Clean checkout parity: copy docs/ only into cleanDir (no .gutendocs/) and build -> same published pages
      mkdirSync(path.join(cleanDir, 'docs', 'pages'), { recursive: true });
      writeFileSync(path.join(cleanDir, 'docs', 'pages', 'index.md'), readFileSync(path.join(dir, 'docs', 'pages', 'index.md'), 'utf8'));
      const cleanCfg = loadConfig(cleanDir);
      await runBuild({ config: cleanCfg });
      assert.equal(existsSync(path.join(cleanDir, 'dist', 'index.html')), true);
      const extractMain = (html) => (html.match(/<main[\s\S]*?<\/main>/i)?.[0] || '').replace(/\s+/g, ' ').trim();
      assert.equal(
        extractMain(readFileSync(path.join(warmDist, 'index.html'), 'utf8')),
        extractMain(readFileSync(path.join(cleanDir, 'dist', 'index.html'), 'utf8')),
        'warm project build must match clean checkout build output',
      );

      // Row 6: Corrupt marker -> recreates cleanly without touching docs/ or .gutendocs/recovery/
      writeFileSync(path.join(sharedCacheDir, installedWpVer, 'install.json'), '{broken');
      const edit4 = await runEditCommand({ args: ['--no-open'], cwd: dir, stdout: { write() {} }, waitForSignal: false });
      try {
        assert.equal(edit4.session.installed, true, 'corrupt WP state must recreate cleanly');
        assert.match(readFileSync(path.join(dir, '.gutendocs', 'recovery', 'keep.md'), 'utf8'), /KEEP_RECOVERY/);
      } finally {
        await edit4.stop();
      }
    } finally {
      if (prevWpCacheDir === undefined) delete process.env.GUTENDOCS_WP_CACHE_DIR;
      else process.env.GUTENDOCS_WP_CACHE_DIR = prevWpCacheDir;
      rmSync(dir, { recursive: true, force: true });
      rmSync(cleanDir, { recursive: true, force: true });
      rmSync(sharedCacheDir, { recursive: true, force: true });
    }
  },
);

test(
  'Cut 3: project theme sharing stock slug completely hides stock-only sentinel and leaves no stale files after removal',
  { skip: SKIP_LIVE, timeout: 120_000 },
  async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'gd50-cut3-theme-'));
    try {
      mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
      writeFileSync(path.join(dir, 'gutendocs.json'), JSON.stringify({ version: 1, title: 'Shadow Test', wordpressStorage: 'project' }, null, 2));
      writeFileSync(path.join(dir, 'docs', 'pages', 'index.md'), '---\ntitle: Home\n---\n\nTheme shadow check.\n');

      // First boot establishes .gutendocs/wordpress/core with stock themes
      const boot1 = await runEditCommand({ args: ['--no-open'], cwd: dir, stdout: { write() {} }, waitForSignal: false });
      await boot1.stop();

      // Shadow a real stock theme shipped with WP core (e.g. twentytwentyfive) if present, else gutendocs
      const stockThemesDir = path.join(dir, '.gutendocs', 'wordpress', 'core', 'wp-content', 'themes');
      const stockSlugs = existsSync(stockThemesDir)
        ? readdirSync(stockThemesDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
        : [];
      const slug = stockSlugs.includes('twentytwentyfive') ? 'twentytwentyfive' : (stockSlugs[0] || 'gutendocs');
      mkdirSync(path.join(stockThemesDir, slug), { recursive: true });
      writeFileSync(path.join(stockThemesDir, slug, 'stock-sentinel.txt'), 'STOCK_LEAK');

      // Configure project to select that theme slug and mount project-owned themes/<slug>/
      if (slug !== 'gutendocs') {
        writeFileSync(path.join(dir, 'gutendocs.json'), JSON.stringify({ version: 1, title: 'Shadow Test', theme: slug, wordpressStorage: 'project' }, null, 2));
      }
      const projThemeDir = path.join(dir, 'themes', slug);
      mkdirSync(path.join(projThemeDir, 'templates'), { recursive: true });
      writeFileSync(path.join(projThemeDir, 'style.css'), `/*\nTheme Name: Project Override ${slug}\n*/\n`);
      writeFileSync(path.join(projThemeDir, 'theme.json'), JSON.stringify({ version: 3 }));
      writeFileSync(path.join(projThemeDir, 'templates', 'index.html'), '<!-- wp:post-content /-->');
      writeFileSync(path.join(projThemeDir, 'proj-only.txt'), 'PROJECT_FILE');

      const boot2 = await runEditCommand({ args: ['--no-open'], cwd: dir, stdout: { write() {} }, waitForSignal: false });
      try {
        const sentinelRes = await fetch(`${boot2.session.playgroundOrigin}/wp-content/themes/${slug}/stock-sentinel.txt`);
        assert.equal(sentinelRes.status, 404, `project theme "${slug}" mount must completely hide stock-only sentinel`);
        const projRes = await fetch(`${boot2.session.playgroundOrigin}/wp-content/themes/${slug}/proj-only.txt`);
        assert.equal(projRes.status, 200);
        assert.equal(await projRes.text(), 'PROJECT_FILE');
      } finally {
        await boot2.stop();
      }

      // Remove proj-only.txt and restart -> must return 404 (no stale staged file)
      rmSync(path.join(projThemeDir, 'proj-only.txt'));
      const boot3 = await runEditCommand({ args: ['--no-open'], cwd: dir, stdout: { write() {} }, waitForSignal: false });
      try {
        const goneRes = await fetch(`${boot3.session.playgroundOrigin}/wp-content/themes/${slug}/proj-only.txt`);
        assert.equal(goneRes.status, 404, 'removed project theme file must not remain after restart');
      } finally {
        await boot3.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
