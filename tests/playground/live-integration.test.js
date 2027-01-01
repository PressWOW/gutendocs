import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { discoverBlocks } from '../../src/blocks/index.js';
import { runBuild } from '../../src/build/index.js';
import { runEditCommand, runPreviewCommand } from '../../src/cli/commands/edit.js';
import { loadConfig } from '../../src/config/index.js';
import * as content from '../../src/content/index.js';
import { startPlaygroundSession } from '../../src/playground/runner.js';
import { extractThemesPhpSlugs } from '../helpers/compat-fixtures.js';

const SKIP_LIVE = process.env.GUTENDOCS_SKIP_LIVE_PLAYGROUND === '1';
const CLI_ENTRY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'cli', 'index.js');

function runCliSubprocess(args, cwd, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`Timed out running "gutendocs ${args.join(' ')}" after ${timeoutMs}ms\nstderr:\n${stderr}`));
        return;
      }
      resolve({ code, stdout, stderr });
    });
  });
}

function extractCookieHeader(res) {
  const cookies = res.headers.getSetCookie?.() || [];
  return cookies.map((c) => c.split(';')[0]).filter(Boolean).join('; ');
}

async function assertCleanExtensions(origin, cookieHeader) {
  const headers = { Cookie: cookieHeader };
  const pluginsHtml = await (await fetch(`${origin}/wp-admin/plugins.php`, { redirect: 'manual', headers })).text();
  assert.doesNotMatch(pluginsHtml, /data-plugin="(?:hello\.php|akismet\/)/i);
  const themesHtml = await (await fetch(`${origin}/wp-admin/themes.php`, { redirect: 'manual', headers })).text();
  assert.deepEqual(extractThemesPhpSlugs(themesHtml), ['gutendocs']);
}

test(
  'Project-local WP lifecycle: empty-folder edit, direct Pages/View, all statuses, direct media, simultaneous build, warm vs clean build parity, and recovery',
  { skip: SKIP_LIVE, timeout: 360_000 },
  async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'gd50-live-int-'));
    const cleanDir = mkdtempSync(path.join(os.tmpdir(), 'gd50-clean-parity-'));
    const sharedCacheDir = mkdtempSync(path.join(os.tmpdir(), 'gd50-shared-wp-'));
    const prevWpCacheDir = process.env.GUTENDOCS_WP_CACHE_DIR;
    process.env.GUTENDOCS_WP_CACHE_DIR = sharedCacheDir;
    try {
      let installedWpVer = '';
      let port1 = 0;

      await t.test('first edit auto-inits empty folder, serves direct Pages and media, and allows simultaneous build', async () => {
        // Row 1: First edit in empty folder -> 1 install into shared cache, auto-init, zero gutendocs.json
        const edit1 = await runEditCommand({ args: ['--no-open'], cwd: dir, stdout: { write() {} }, waitForSignal: false });
        installedWpVer = edit1.session.wordpressVersion;
      try {
        assert.equal(edit1.session.installed, true, 'first run must perform 1 core install');
        assert.equal(existsSync(path.join(dir, 'gutendocs.json')), false, 'Workflow 2: must not create gutendocs.json');
        assert.equal(existsSync(path.join(dir, '.gutendocs', 'wordpress', 'db', 'site.sqlite')), true, 'single project DB must exist');
        assert.equal(existsSync(path.join(dir, '.gutendocs', 'wordpress', 'db', 'db-meta.json')), true, 'db-meta.json must exist');
        assert.equal(existsSync(path.join(dir, '.gutendocs', 'wordpress', 'db.lock')), true, 'db.lock must be held during edit');
        assert.equal(existsSync(path.join(dir, '.gutendocs', 'wordpress', 'db', 'editor')), false, 'legacy db/editor must be absent');
        assert.equal(existsSync(path.join(dir, '.gutendocs', 'wordpress', 'db', 'build')), false, 'legacy db/build must be absent');
        assert.equal(existsSync(path.join(dir, '.gutendocs', 'wordpress', 'build.lock')), false, 'legacy build.lock must be absent');
        assert.equal(edit1.links.localUrl, `${edit1.session.playgroundOrigin}/wp-admin/edit.php?post_type=page`);

        // Direct Pages without login screen or redirects
        const pagesRes = await fetch(edit1.links.localUrl, { redirect: 'manual' });
        assert.equal(pagesRes.status, 200);
        const pagesHtml = await pagesRes.text();
        assert.ok(pagesHtml.includes('id="the-list"'));
        const cookieHeader = extractCookieHeader(pagesRes);
        assert.ok(cookieHeader.includes('wordpress_logged_in_'), 'native WP auth cookie must be issued');

        // GD-54: fresh install omits bundled plugins from core while preserving stock themes in core
        const corePluginsDir = path.join(sharedCacheDir, installedWpVer, 'core', 'wp-content', 'plugins');
        assert.equal(existsSync(path.join(corePluginsDir, 'hello.php')), false);
        assert.equal(existsSync(path.join(corePluginsDir, 'akismet')), false);
        assert.equal(existsSync(path.join(sharedCacheDir, installedWpVer, 'core', 'wp-content', 'themes', 'twentytwentyfive', 'style.css')), true);
        for (const id of ['menu-users', 'menu-tools', 'menu-comments', 'menu-settings', 'menu-plugins']) {
          assert.equal(pagesHtml.includes(`id="${id}"`), false, `${id} must be hidden by default`);
        }
        await assertCleanExtensions(edit1.session.playgroundOrigin, cookieHeader);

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

        // Row 2: Simultaneous build while edit is running -> 0 additional installs, ephemeral DB copy, published-only, live replaced media!
        const cfg = loadConfig(dir);
        const br = discoverBlocks({ blocks: cfg.paths.blocks });
        const pubScan = content.scanProjectDocuments(cfg, content, {
          includeDrafts: false,
          parseOptions: { directives: br.directives, fencedCode: br.fencedCode },
          collectErrors: false,
        });
        const buildSess = await startPlaygroundSession({ config: cfg, documents: pubScan.documents, blockRegistry: br, mode: 'build' });
        const buildSessionDir = buildSess.sessionDir;
        try {
          assert.equal(buildSess.installed, false, 'simultaneous build must reuse shared WP core');
          assert.equal(buildSess.ephemeralDb, true, 'concurrent build while edit holds db.lock must use ephemeral DB');
          assert.equal(buildSess.ipcServer, null, 'build mode must not start FileIpcServer');
          assert.equal((await fetch(`${buildSess.playgroundOrigin}/`)).status, 200);
          const buildMedia = await fetch(`${buildSess.playgroundOrigin}/wp-content/gutendocs-media/pages/assets/live.png`);
          assert.equal(buildMedia.status, 200);
          assert.equal(await buildMedia.text(), 'IMG_V2_REPLACED', 'concurrent build must serve replaced disk media without restart');
          for (const hiddenRoute of ['/draft-note/', '/private-note/', '/pending-note/', '/sched-note/']) {
            const res = await fetch(`${buildSess.playgroundOrigin}${hiddenRoute}`);
            assert.equal(res.status, 404, `public build must exclude ${hiddenRoute}`);
          }
        } finally {
          await buildSess.stop();
        }
        if (buildSessionDir) {
          assert.equal(existsSync(buildSessionDir), false, 'concurrent build must remove its ephemeral sessionDir on exit');
        }
      } finally {
        await edit1.stop();
      }
      assert.equal(existsSync(path.join(dir, '.gutendocs', 'wordpress', 'db.lock')), false, 'edit.stop() must release db.lock');

      port1 = edit1.session.playgroundPort;
      });

      await t.test('restarted edit reuses port, renders unpublished statuses and native search, and shares session with preview', async () => {
      // Row 3: Restart edit -> 0 installs, port reused, active-theme View shows publish/draft/private/pending/future, excludes trashed!
      // Seed dummy bundled core plugins before restart to verify reused-install isolation keeps plugins.php and themes.php clean.
      const coreHello = path.join(sharedCacheDir, installedWpVer, 'core', 'wp-content', 'plugins', 'hello.php');
      const coreAkismetDir = path.join(sharedCacheDir, installedWpVer, 'core', 'wp-content', 'plugins', 'akismet');
      mkdirSync(coreAkismetDir, { recursive: true });
      writeFileSync(coreHello, '<?php /* Plugin Name: Hello Dolly */');
      writeFileSync(path.join(coreAkismetDir, 'akismet.php'), '<?php /* Plugin Name: Akismet */');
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
        await assertCleanExtensions(edit2.session.playgroundOrigin, edCookies);
        assert.equal(
          (await fetch(`${edit2.session.playgroundOrigin}/wp-json/wp/v2/settings`, {
            headers: { Cookie: edCookies, 'X-WP-Nonce': nonceMatch[1] },
          })).status,
          200,
        );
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

        // GD-55 Direction 1: spawned child `gutendocs preview --no-open` reuses running edit session across PIDs, zero dist/
        const cliPreview = await runCliSubprocess(['preview', '--no-open'], dir);
        assert.equal(cliPreview.code, 0, cliPreview.stderr);
        assert.match(cliPreview.stdout, /reused WordPress/);
        assert.ok(cliPreview.stdout.includes(`Local:   ${edit2.session.playgroundOrigin}/`), cliPreview.stdout);
        assert.equal(existsSync(path.join(dir, 'dist')), false, 'reused preview must not create dist/');
        assert.equal(existsSync(path.join(dir, '.gutendocs', 'session.json')), false);
        assert.equal(existsSync(path.join(dir, '.gutendocs', 'wordpress', 'edit.lock')), true);
        assert.equal((await fetch(`${edit2.session.playgroundOrigin}/`)).status, 200, 'primary edit session must stay alive after preview reuse');

        // GD-55: Saving edits to draft and private pages renders updated text natively on local frontend immediately
        const restAuth = { Cookie: edCookies, 'X-WP-Nonce': nonceMatch[1], 'Content-Type': 'application/json' };
        for (const [key, route, marker] of [
          ['pages/draft-note', '/draft-note/', 'LIVE_DRAFT_SAVE_55'],
          ['pages/private-note', '/private-note/', 'LIVE_PRIVATE_SAVE_55'],
        ]) {
          const postId = edit2.session.keyToPostId[key];
          assert.ok(postId > 0, `missing postId for ${key}`);
          const getRec = await (await fetch(`${edit2.session.playgroundOrigin}/wp-json/wp/v2/pages/${postId}?context=edit`, { headers: restAuth })).json();
          const saveRes = await fetch(`${edit2.session.playgroundOrigin}/wp-json/wp/v2/pages/${postId}`, {
            method: 'POST',
            headers: {
              ...restAuth,
              'X-Gutendocs-Base-Hash': getRec.gutendocs.baseHash,
            },
            body: JSON.stringify({
              content: `${getRec.content.raw}\n\n<!-- wp:paragraph -->\n<p>${marker}</p>\n<!-- /wp:paragraph -->`,
            }),
          });
          assert.equal(saveRes.status, 200, `REST save failed for ${key}`);
          const viewRes = await fetch(`${edit2.session.playgroundOrigin}${route}`, { headers: authHeaders });
          assert.equal(viewRes.status, 200, `local frontend must return 200 for ${route}`);
          assert.match(await viewRes.text(), new RegExp(marker), `local frontend must render saved text for ${route}`);
        }

        // GD-71: docs/patterns/ is non-public (404, excluded from local search/sidebar/prev-next) while nested synced patterns & pattern-local media resolve on deep pages in local View
        const patDir = path.join(dir, 'docs', 'patterns');
        const nestedHostDir = path.join(dir, 'docs', 'pages', 'nested');
        mkdirSync(patDir, { recursive: true });
        mkdirSync(nestedHostDir, { recursive: true });
        const patAssetPath = path.join(patDir, 'pat-badge.png');
        const liveLeafPath = path.join(patDir, 'LiveLeaf.md');
        const livePatPath = path.join(patDir, 'LivePromo.md');
        const patHostPath = path.join(nestedHostDir, 'pat-host.md');
        writeFileSync(patAssetPath, Buffer.from('PAT_IMG_V1'));
        writeFileSync(
          liveLeafPath,
          '---\ntitle: Live Leaf Pattern\n---\n\nGD71LiveLeafToken - [Draft Link](../pages/draft-note.md)\n',
          'utf8',
        );
        writeFileSync(
          livePatPath,
          '---\ntitle: Live Promo Pattern\n---\n\nGD71LivePatternToken - [Home Link](../pages/index.md)\n\n![Live Pat Img](./pat-badge.png)\n\n<!-- wp:block {"ref":"./LiveLeaf.md"} /-->\n',
          'utf8',
        );
        writeFileSync(
          patHostPath,
          '---\ntitle: Nested Pattern Host\norder: 6\n---\n\n<!-- wp:block {"ref":"../../patterns/LivePromo.md"} /-->\n',
          'utf8',
        );
        try {
          const patHostRes = await fetch(`${edit2.session.playgroundOrigin}/nested/pat-host/`, { headers: authHeaders });
          assert.equal(patHostRes.status, 200);
          const patHostHtml = await patHostRes.text();
          assert.match(patHostHtml, /GD71LivePatternToken/, 'embedded synced pattern must render on deep page in local View');
          assert.match(patHostHtml, /GD71LiveLeafToken/, 'nested synced pattern must render in local View');
          assert.ok(
            patHostHtml.includes(`href="${edit2.session.playgroundOrigin}/">Home Link</a>`),
            `pattern relative .md link must resolve to exact origin root in local View`,
          );
          assert.ok(
            patHostHtml.includes(`href="${edit2.session.playgroundOrigin}/draft-note/">Draft Link</a>`),
            `nested pattern relative .md link must resolve to /draft-note/ in local View`,
          );
          assert.match(patHostHtml, /\/wp-content\/gutendocs-media\/patterns\/pat-badge\.png/, 'pattern-local media must resolve against docs/patterns/');
          assert.equal((await fetch(`${edit2.session.playgroundOrigin}/patterns/livepromo/`, { headers: authHeaders })).status, 404, 'non-public pattern must not expose a frontend route');
          const patSearchRes = await fetch(`${edit2.session.playgroundOrigin}/?s=GD71LivePatternToken`, { headers: authHeaders });
          assert.equal(patSearchRes.status, 200);
          const patSearchHtml = await patSearchRes.text();
          assert.doesNotMatch(patSearchHtml, /Live Promo Pattern/, 'non-public wp_block must be excluded from local frontend search');
          const pubSearchRes = await fetch(`${edit2.session.playgroundOrigin}/?s=PUB_POST_BODY`, { headers: authHeaders });
          assert.equal(pubSearchRes.status, 200);
          assert.match(await pubSearchRes.text(), /Pub Post/, 'local frontend search must still return matching public docs');
          const hostSidebar = patHostHtml.match(/<aside\b[^>]*\bid=["']gd-sidebar["'][^>]*>[\s\S]*?<\/aside>/i)?.[0] || '';
          assert.ok(hostSidebar.length > 0, 'expected non-empty #gd-sidebar on /nested/pat-host/');
          assert.doesNotMatch(hostSidebar, /Live Promo Pattern|Live Leaf Pattern/, 'non-public wp_block must be excluded from sidebar page list');
          const hostPrevNext = patHostHtml.match(/<nav\b[^>]*data-gutendocs=["']prev-next["'][^>]*>[\s\S]*?<\/nav>/i)?.[0] || '';
          assert.ok(hostPrevNext.length > 0, 'expected non-empty prev-next nav on /nested/pat-host/');
          assert.doesNotMatch(hostPrevNext, /Live Promo Pattern|Live Leaf Pattern/, 'non-public wp_block must be excluded from prev-next');
        } finally {
          rmSync(nestedHostDir, { recursive: true, force: true });
          rmSync(patDir, { recursive: true, force: true });
        }

        // Local View makes zero writes to dist/ or private build manifests
        assert.equal(existsSync(path.join(dir, 'dist')), false, 'local View must not create dist/');
        assert.equal(existsSync(path.join(dir, '.gutendocs', 'builds')), false, 'local View must not write .gutendocs/builds/');
        assert.equal(existsSync(path.join(dir, '.gutendocs', 'build-manifest.json')), false, 'local View must not write build-manifest.json');
      } finally {
        await edit2.stop();
        rmSync(coreHello, { force: true });
        rmSync(coreAkismetDir, { recursive: true, force: true });
      }
      });

      await t.test('preview starts first without dist, shares session with edit, and next edit keeps trashed page deleted', async () => {
      // GD-55 Direction 2: gutendocs preview starts first with no dist/, then gutendocs edit reuses same session and opens Pages
      const previewFirst = await runPreviewCommand({ args: ['--no-open'], cwd: dir, stdout: { write() {} }, waitForSignal: false });
      try {
        assert.equal(previewFirst.reused, false);
        assert.equal(previewFirst.session.installed, false);
        assert.equal(previewFirst.links.localUrl, `${previewFirst.session.playgroundOrigin}/`);
        assert.equal(existsSync(path.join(dir, 'dist')), false, 'preview-first must not create dist/');
        assert.equal((await fetch(previewFirst.links.localUrl)).status, 200);

        const cliEdit = await runCliSubprocess(['edit', '--no-open'], dir);
        assert.equal(cliEdit.code, 0, cliEdit.stderr);
        assert.match(cliEdit.stdout, /reused WordPress/);
        const expectedPagesUrl = `${previewFirst.session.playgroundOrigin}/wp-admin/edit.php?post_type=page`;
        assert.ok(cliEdit.stdout.includes(`Local:   ${expectedPagesUrl}`), cliEdit.stdout);
        assert.equal(existsSync(path.join(dir, 'dist')), false);
        assert.equal(existsSync(path.join(dir, '.gutendocs', 'wordpress', 'edit.lock')), true);
        const reusedPagesRes = await fetch(expectedPagesUrl, { redirect: 'manual' });
        assert.equal(reusedPagesRes.status, 200);
        assert.ok((await reusedPagesRes.text()).includes('id="the-list"'));
      } finally {
        await previewFirst.stop();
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
      });

      await t.test('warm static build matches clean checkout parity and corrupt WP marker recovers cleanly', async () => {
      // Warm static build while edit is idle uses project DB directly (ephemeralDb === false), releases db.lock, and excludes unpublished pages
      const warmCfg = loadConfig(dir);
      let idleBuildEphemeral = null;
      await runBuild({
        config: warmCfg,
        startSession: async (opts) => {
          const sess = await startPlaygroundSession(opts);
          idleBuildEphemeral = sess.ephemeralDb;
          return sess;
        },
      });
      assert.equal(idleBuildEphemeral, false, 'idle build must acquire db.lock and use project DB directly');
      assert.equal(existsSync(path.join(dir, '.gutendocs', 'wordpress', 'db.lock')), false, 'idle build must release db.lock on exit');
      const warmDist = path.join(dir, 'dist');
      assert.equal(existsSync(path.join(warmDist, 'index.html')), true);
      for (const excluded of ['draft-note', 'private-note', 'pending-note', 'sched-note', 'trash-me']) {
        assert.equal(existsSync(path.join(warmDist, excluded, 'index.html')), false, `static build must exclude ${excluded}`);
      }
      assert.doesNotMatch(readFileSync(path.join(warmDist, 'index.html'), 'utf8'), /KEEP_RECOVERY|DRAFT_ONLY_BODY|PRIVATE_ONLY_BODY|PENDING_ONLY_BODY|FUTURE_ONLY_BODY/);

      // Clean checkout parity & genuine two-project isolation sharing one WP core cache (distinct title & extra page)
      mkdirSync(path.join(cleanDir, 'docs', 'pages'), { recursive: true });
      writeFileSync(path.join(cleanDir, 'gutendocs.json'), JSON.stringify({ version: 1, siteTitle: 'Isolated Project B' }, null, 2));
      writeFileSync(path.join(cleanDir, 'docs', 'pages', 'index.md'), readFileSync(path.join(dir, 'docs', 'pages', 'index.md'), 'utf8'));
      writeFileSync(path.join(cleanDir, 'docs', 'pages', 'proj-b-only.md'), '---\ntitle: Project B Only\n---\n\nPROJ_B_UNIQUE_BODY.\n');
      const cleanCfg = loadConfig(cleanDir);
      await runBuild({ config: cleanCfg });
      assert.equal(existsSync(path.join(cleanDir, 'dist', 'index.html')), true);
      assert.equal(existsSync(path.join(cleanDir, '.gutendocs', 'wordpress', 'db', 'site.sqlite')), true);
      const cleanHomeHtml = readFileSync(path.join(cleanDir, 'dist', 'index.html'), 'utf8');
      const cleanBPageHtml = readFileSync(path.join(cleanDir, 'dist', 'proj-b-only', 'index.html'), 'utf8');
      assert.match(cleanHomeHtml, /Isolated Project B/);
      assert.match(cleanBPageHtml, /PROJ_B_UNIQUE_BODY/);
      assert.doesNotMatch(cleanHomeHtml, /Pub Post|PUB_POST_BODY|Draft Note|LIVE_DRAFT_SAVE_55/, 'Project B must not inherit Project A pages or DB state');
      const extractArticle = (html) => (html.match(/<article[\s\S]*?<\/article>/i)?.[0] || '').replace(/\s+/g, ' ').trim();
      assert.equal(
        extractArticle(readFileSync(path.join(warmDist, 'index.html'), 'utf8')),
        extractArticle(cleanHomeHtml),
        'warm project build must match clean checkout build output',
      );

      // Corrupt site.sqlite + db-meta.json, AND deleted site.sqlite both rebuild cleanly and re-import Markdown content
      const projDbPath = path.join(dir, '.gutendocs', 'wordpress', 'db', 'site.sqlite');
      const projDbMetaPath = path.join(dir, '.gutendocs', 'wordpress', 'db', 'db-meta.json');
      writeFileSync(projDbPath, 'CORRUPTED_SQLITE_BYTES');
      writeFileSync(projDbMetaPath, '{corrupt');
      const editDbCorrupt = await runEditCommand({ args: ['--no-open'], cwd: dir, stdout: { write() {} }, waitForSignal: false });
      try {
        assert.equal(editDbCorrupt.session.installed, false, 'corrupt project DB must reseed from shared cache without reinstalling WP core');
        const pubRes = await fetch(`${editDbCorrupt.session.playgroundOrigin}/posts/pub-post/`);
        assert.equal(pubRes.status, 200);
        assert.match(await pubRes.text(), /PUB_POST_BODY/, 'rebuilt DB after corruption must re-import project Markdown');
        assert.match(readFileSync(path.join(dir, '.gutendocs', 'recovery', 'keep.md'), 'utf8'), /KEEP_RECOVERY/);
      } finally {
        await editDbCorrupt.stop();
      }

      rmSync(projDbPath, { force: true });
      const editDbDeleted = await runEditCommand({ args: ['--no-open'], cwd: dir, stdout: { write() {} }, waitForSignal: false });
      try {
        assert.equal(editDbDeleted.session.installed, false, 'deleted project DB must reseed without reinstalling WP core');
        const draftRes = await fetch(`${editDbDeleted.session.playgroundOrigin}/draft-note/`);
        assert.equal(draftRes.status, 200);
        assert.match(await draftRes.text(), /LIVE_DRAFT_SAVE_55/, 'rebuilt DB after deletion must re-import project Markdown');
      } finally {
        await editDbDeleted.stop();
      }

      // Row 6: Corrupt marker -> recreates cleanly without touching docs/ or .gutendocs/recovery/
      writeFileSync(path.join(sharedCacheDir, installedWpVer, 'install.json'), '{broken');
      const edit4 = await runEditCommand({ args: ['--no-open'], cwd: dir, stdout: { write() {} }, waitForSignal: false });
      try {
        assert.equal(edit4.session.installed, true, 'corrupt WP state must recreate cleanly');
        assert.match(readFileSync(path.join(dir, '.gutendocs', 'recovery', 'keep.md'), 'utf8'), /KEEP_RECOVERY/);
      } finally {
        await edit4.stop();
      }
      });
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
    const isolatedCacheDir = mkdtempSync(path.join(os.tmpdir(), 'gd50-cut3-wp-cache-'));
    const prevWpCacheDir = process.env.GUTENDOCS_WP_CACHE_DIR;
    process.env.GUTENDOCS_WP_CACHE_DIR = isolatedCacheDir;
    try {
      mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
      writeFileSync(path.join(dir, 'gutendocs.json'), JSON.stringify({ version: 1, siteTitle: 'Shadow Test' }, null, 2));
      writeFileSync(path.join(dir, 'docs', 'pages', 'index.md'), '---\ntitle: Home\n---\n\nTheme shadow check.\n');

      // First boot establishes shared WP core with stock themes in isolatedCacheDir
      const boot1 = await runEditCommand({ args: ['--no-open'], cwd: dir, stdout: { write() {} }, waitForSignal: false });
      const wpVer = boot1.session.wordpressVersion;
      await boot1.stop();

      // Shadow a real stock theme shipped with WP core (e.g. twentytwentyfive) if present, else gutendocs
      const stockThemesDir = path.join(isolatedCacheDir, wpVer, 'core', 'wp-content', 'themes');
      const stockSlugs = existsSync(stockThemesDir)
        ? readdirSync(stockThemesDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
        : [];
      const slug = stockSlugs.includes('twentytwentyfive') ? 'twentytwentyfive' : (stockSlugs[0] || 'gutendocs');
      mkdirSync(path.join(stockThemesDir, slug), { recursive: true });
      writeFileSync(path.join(stockThemesDir, slug, 'stock-sentinel.txt'), 'STOCK_LEAK');

      // Configure project to select that theme slug and mount project-owned themes/<slug>/
      if (slug !== 'gutendocs') {
        writeFileSync(path.join(dir, 'gutendocs.json'), JSON.stringify({ version: 1, siteTitle: 'Shadow Test', theme: slug }, null, 2));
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
      if (prevWpCacheDir === undefined) delete process.env.GUTENDOCS_WP_CACHE_DIR;
      else process.env.GUTENDOCS_WP_CACHE_DIR = prevWpCacheDir;
      rmSync(dir, { recursive: true, force: true });
      rmSync(isolatedCacheDir, { recursive: true, force: true });
    }
  },
);
