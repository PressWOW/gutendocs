import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import * as parse5 from 'parse5';
import { findElements, getAttr } from '../../src/build/html-utils.js';
import { runEditCommand } from '../../src/cli/commands/edit.js';
import {
  findTreeNode,
  parsePageListTree,
  snapshotMarkdownFiles,
} from '../build/e2e-helpers.js';

const SKIP_LIVE = process.env.GUTENDOCS_SKIP_LIVE_PLAYGROUND === '1';

async function openAdminSession(origin, relUrl) {
  const res = await fetch(`${origin}${relUrl}`, { redirect: 'manual' });
  assert.equal(res.status, 200, `${relUrl} must load directly with status 200`);
  const html = await res.text();
  const cookies = (res.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).filter(Boolean).join('; ');
  const nonceMatch =
    html.match(/wpApiSettings\s*=\s*\{[^}]*"nonce"\s*:\s*"([^"]+)"/) ||
    html.match(/createNonceMiddleware\(\s*"([^"]+)"\s*\)/);
  assert.ok(nonceMatch, `must extract WP REST nonce from ${relUrl}`);
  return { html, cookie: cookies, nonce: nonceMatch[1] };
}

function parseInlineBaseHash(html, postId) {
  const re = new RegExp(`id="inline_${postId}"[\\s\\S]*?class="gutendocs_base_hash">([a-f0-9]{64})<`, 'i');
  const m = html.match(re);
  return m ? m[1].toLowerCase() : null;
}

function parseInlineEditNonce(html) {
  const m =
    html.match(/name="_inline_edit"\s+value="([^"]+)"/) ||
    html.match(/id="_inline_edit"[^>]*value="([^"]+)"/);
  assert.ok(m, 'must find _inline_edit nonce in edit.php HTML');
  return m[1];
}

function parseOrderAllLink(html) {
  const ast = parse5.parse(html);
  const a = findElements(
    ast,
    (n) => n.tagName === 'a' && getAttr(n, 'data-gutendocs-sort-by-order') === '1',
  )[0];
  if (!a) return null;
  const textOf = (node) => (node.nodeName === '#text' ? node.value : (node.childNodes ?? []).map(textOf).join(''));
  return {
    href: getAttr(a, 'href') ?? '',
    text: textOf(a).trim(),
    ariaCurrent: getAttr(a, 'aria-current') ?? null,
  };
}

function parseScreenOptionNonce(html) {
  const m =
    html.match(/name="screenoptionnonce"\s+value="([^"]+)"/) ||
    html.match(/id="screenoptionnonce"[^>]*value="([^"]+)"/);
  assert.ok(m, 'must find screenoptionnonce in edit.php HTML');
  return m[1];
}

function extractInputVal(html, id) {
  const input = findElements(parse5.parse(html), (n) => n.tagName === 'input' && getAttr(n, 'id') === id)[0];
  assert.ok(input, `Expected <input id="${id}">`);
  return getAttr(input, 'value');
}

function extractPostRowIds(html) {
  const list = findElements(parse5.parse(html), (n) => getAttr(n, 'id') === 'the-list')[0];
  assert.ok(list, 'Expected #the-list table body');
  return findElements(
    list,
    (n) => n.tagName === 'tr' && (getAttr(n, 'class') || '').split(/\s+/).includes('iedit') && /^post-\d+$/.test(getAttr(n, 'id') || ''),
  ).map((n) => getAttr(n, 'id'));
}

async function setPagesPerPage(origin, cookie, nonce, value) {
  const url = `${origin}/wp-admin/edit.php?post_type=page`;
  const res = await fetch(url, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      Cookie: cookie,
      Referer: url,
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    },
    body: new URLSearchParams({
      'wp_screen_options[option]': 'edit_page_per_page',
      'wp_screen_options[value]': String(value),
      screenoptionnonce: nonce,
      'screen-options-apply': 'Apply',
    }).toString(),
  });
  assert.ok(res.status === 302 || res.status === 200, `setPagesPerPage(${value}) expected 302/200, got ${res.status}`);
}

async function postQuickEdit(origin, cookie, fields) {
  const res = await fetch(`${origin}/wp-admin/admin-ajax.php`, {
    method: 'POST',
    headers: {
      Cookie: cookie,
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    },
    body: new URLSearchParams({
      action: 'inline-save',
      post_view: 'list',
      edit_date: 'true',
      ...fields,
    }).toString(),
  });
  return { status: res.status, text: await res.text() };
}

test(
  'Live Playground page ordering E2E: admin view gating, REST reorder, Quick Edit guards, conflict reconciliation, and restart persistence',
  { skip: SKIP_LIVE, timeout: 300_000 },
  async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'gd23-live-order-'));
    const installPath = path.join(dir, 'docs', 'pages', 'installation.md');
    const faqPath = path.join(dir, 'docs', 'pages', 'faq.md');
    const inferredPath = path.join(dir, 'docs', 'pages', 'section', 'inferred.md');
    const orderOnlyPath = path.join(dir, 'docs', 'pages', 'section', 'order-only.md');
    const faqOriginal = '---\ntitle: FAQ\norder: 30\n---\n\nFrequently asked questions.\n';

    let edit = null;
    let origin = '';
    let ids = null;
    let headers = null;
    let getDigest = null;

    try {
      await t.test('boots edit session and gates Order all link and assets by post type with mixed statuses', async () => {
        mkdirSync(path.join(dir, 'docs', 'pages', 'section'), { recursive: true });
        mkdirSync(path.join(dir, 'docs', 'guides'), { recursive: true });
        mkdirSync(path.join(dir, 'docs', 'posts'), { recursive: true });

        writeFileSync(
          path.join(dir, 'gutendocs.json'),
          JSON.stringify(
            {
              version: 1,
              siteTitle: 'GD-23 Live Order',
              postTypes: {
                guides: { type: 'guide', label: 'Guides', hierarchical: true },
              },
            },
            null,
            2,
          ),
          'utf8',
        );

        writeFileSync(path.join(dir, 'docs', 'pages', 'index.md'), '---\ntitle: Home\norder: 0\n---\n\nHome.\n', 'utf8');
        writeFileSync(path.join(dir, 'docs', 'pages', 'getting-started.md'), '---\ntitle: Getting Started\norder: 10\n---\n\nStart here.\n', 'utf8');
        writeFileSync(
          installPath,
          '---\nowner: docs-team # keep install comment\ntitle: Installation\norder: 20\n---\n\nInstall body.\n',
          'utf8',
        );
        writeFileSync(path.join(dir, 'docs', 'pages', 'draft-notes.md'), '---\ntitle: Draft Notes\nstatus: draft\norder: 25\n---\n\nDraft body.\n', 'utf8');
        writeFileSync(faqPath, faqOriginal, 'utf8');
        writeFileSync(path.join(dir, 'docs', 'pages', 'pending-review.md'), '---\ntitle: Pending Review\nstatus: pending\norder: 35\n---\n\nPending body.\n', 'utf8');
        writeFileSync(path.join(dir, 'docs', 'pages', 'section', 'index.md'), '---\ntitle: Section\norder: 40\n---\n\nSection root.\n', 'utf8');
        writeFileSync(inferredPath, '---\ntitle: Inferred Child\norder: 1\n---\n\nInferred body.\n', 'utf8');
        writeFileSync(orderOnlyPath, '---\ntitle: Order Only Child\norder: 2\n---\n\nOrder only body.\n', 'utf8');
        writeFileSync(path.join(dir, 'docs', 'guides', 'intro.md'), '---\ntitle: Guide Intro\norder: 2\n---\n\nIntro.\n', 'utf8');
        writeFileSync(path.join(dir, 'docs', 'guides', 'deep.md'), '---\ntitle: Guide Deep\norder: 1\n---\n\nDeep.\n', 'utf8');
        writeFileSync(path.join(dir, 'docs', 'posts', 'news.md'), '---\ntitle: News\n---\n\nNews item.\n', 'utf8');

        edit = await runEditCommand({ args: ['--no-open'], cwd: dir, stdout: { write() {} }, waitForSignal: false });
        origin = edit.session.playgroundOrigin;
        ids = edit.session.keyToPostId;

        // 1. Small unfiltered hierarchical lists expose "Order all <plural>" + page-ordering.js + mixed statuses
        const pageList = await openAdminSession(origin, '/wp-admin/edit.php?post_type=page');
        assert.match(pageList.html, /page-ordering\.js/);
        const pageOrderLink = parseOrderAllLink(pageList.html);
        assert.ok(pageOrderLink);
        assert.equal(pageOrderLink.text, 'Order all pages');
        assert.equal(pageOrderLink.ariaCurrent, 'page');
        const pageOrderUrl = new URL(pageOrderLink.href, origin);
        assert.equal(pageOrderUrl.pathname, '/wp-admin/edit.php');
        assert.equal(pageOrderUrl.searchParams.get('post_type'), 'page');
        assert.equal(pageOrderUrl.searchParams.get('gutendocs_order'), null);
        assert.ok(parseInlineBaseHash(pageList.html, ids['pages/section/inferred']));
        assert.ok(parseInlineEditNonce(pageList.html));
        for (const [key, label] of [
          ['pages/getting-started', 'Getting Started'],
          ['pages/draft-notes', 'Draft Notes'],
          ['pages/pending-review', 'Pending Review'],
        ]) {
          assert.match(pageList.html, new RegExp(`id="post-${ids[key]}"`));
          assert.match(pageList.html, new RegExp(label));
        }

        const guideList = await openAdminSession(origin, '/wp-admin/edit.php?post_type=guide');
        assert.match(guideList.html, /page-ordering\.js/);
        const guideOrderLink = parseOrderAllLink(guideList.html);
        assert.ok(guideOrderLink);
        assert.equal(guideOrderLink.text, 'Order all guides');
        assert.equal(guideOrderLink.ariaCurrent, 'page');
        const guideOrderUrl = new URL(guideOrderLink.href, origin);
        assert.equal(guideOrderUrl.pathname, '/wp-admin/edit.php');
        assert.equal(guideOrderUrl.searchParams.get('post_type'), 'guide');
        assert.equal(guideOrderUrl.searchParams.get('gutendocs_order'), null);

        const postList = await openAdminSession(origin, '/wp-admin/edit.php?post_type=post');
        assert.doesNotMatch(postList.html, /page-ordering\.js/);
        assert.equal(parseOrderAllLink(postList.html), null);
        assert.equal(extractInputVal(pageList.html, 'edit_page_per_page'), '200');
        assert.equal(extractInputVal(guideList.html, 'edit_guide_per_page'), '200');
        assert.equal(extractInputVal(postList.html, 'edit_post_per_page'), '200');
        const uploadHtml = await (await fetch(`${origin}/wp-admin/upload.php?mode=list`, { headers: { Cookie: pageList.cookie } })).text();
        assert.equal(extractInputVal(uploadHtml, 'upload_per_page'), '200');

        headers = {
          Cookie: pageList.cookie,
          'X-WP-Nonce': pageList.nonce,
          'Content-Type': 'application/json',
        };

        getDigest = async (type) => {
          const listView = await openAdminSession(origin, `/wp-admin/edit.php?post_type=${type}`);
          const match = listView.html.match(/data-gutendocs-list-digest="([^"]+)"/);
          assert.ok(match, `Expected embedded [data-gutendocs-list-digest] on edit.php?post_type=${type}`);
          return match[1];
        };

        // Removed GET /gutendocs/v1/list/<type> route must return 404
        const removedListRes = await fetch(`${origin}/wp-json/gutendocs/v1/list/page`, { headers });
        assert.equal(removedListRes.status, 404);
      });

      await t.test('gates filtered and paginated views and transitions via Order all link with zero disk writes', async () => {
        const docsDir = path.join(dir, 'docs');
        const docsBefore = snapshotMarkdownFiles(docsDir);
        const filteredUrls = [
          '/wp-admin/edit.php?post_type=page&post_status=draft',
          '/wp-admin/edit.php?post_type=page&s=Install',
          '/wp-admin/edit.php?post_type=page&m=202612',
          '/wp-admin/edit.php?post_type=page&author=1',
          '/wp-admin/edit.php?post_type=page&orderby=title&order=asc',
        ];

        let lastOrderLink = null;
        for (const relUrl of filteredUrls) {
          const view = await openAdminSession(origin, relUrl);
          assert.doesNotMatch(view.html, /page-ordering\.js/, `${relUrl} must hide page-ordering.js`);
          const link = parseOrderAllLink(view.html);
          assert.ok(link, `${relUrl} must render Order all pages link`);
          assert.equal(link.text, 'Order all pages', relUrl);
          assert.equal(link.ariaCurrent, null, relUrl);
          const parsed = new URL(link.href, origin);
          assert.equal(parsed.pathname, '/wp-admin/edit.php', relUrl);
          assert.equal(parsed.searchParams.get('post_type'), 'page', relUrl);
          for (const stripped of ['post_status', 's', 'm', 'author', 'orderby', 'order', 'paged', 'gutendocs_order']) {
            assert.equal(parsed.searchParams.get(stripped), null, `${relUrl} must strip ${stripped}`);
          }
          lastOrderLink = link;
        }

        // Transitioning via "Order all pages" restores full mixed-status orderable list
        const lastOrderUrl = new URL(lastOrderLink.href, origin);
        const restoredPages = await openAdminSession(origin, `${lastOrderUrl.pathname}${lastOrderUrl.search}`);
        assert.match(restoredPages.html, /page-ordering\.js/);
        assert.equal(parseOrderAllLink(restoredPages.html)?.ariaCurrent, 'page');
        for (const key of ['pages/getting-started', 'pages/draft-notes', 'pages/pending-review']) {
          assert.match(restoredPages.html, new RegExp(`id="post-${ids[key]}"`));
        }

        // Filtered CPT guide view shows "Order all guides" and returns cleanly
        const filteredGuide = await openAdminSession(origin, '/wp-admin/edit.php?post_type=guide&orderby=title&order=asc');
        assert.doesNotMatch(filteredGuide.html, /page-ordering\.js/);
        const guideLink = parseOrderAllLink(filteredGuide.html);
        assert.ok(guideLink);
        assert.equal(guideLink.text, 'Order all guides');
        assert.equal(guideLink.ariaCurrent, null);
        const guideOrderUrl = new URL(guideLink.href, origin);
        assert.equal(guideOrderUrl.pathname, '/wp-admin/edit.php');
        assert.equal(guideOrderUrl.searchParams.get('post_type'), 'guide');
        assert.equal(guideOrderUrl.searchParams.get('orderby'), null);
        const restoredGuides = await openAdminSession(origin, `${guideOrderUrl.pathname}${guideOrderUrl.search}`);
        assert.match(restoredGuides.html, /page-ordering\.js/);
        assert.equal(parseOrderAllLink(restoredGuides.html)?.ariaCurrent, 'page');

        // Paginated view via Screen Options edit_page_per_page=3 requires &gutendocs_order=1
        const restoreNonce = parseScreenOptionNonce(restoredPages.html);
        let paginated = null;
        try {
          await setPagesPerPage(origin, restoredPages.cookie, restoreNonce, 3);
          paginated = await openAdminSession(origin, '/wp-admin/edit.php?post_type=page');
          assert.doesNotMatch(paginated.html, /page-ordering\.js/);
          const pagLink = parseOrderAllLink(paginated.html);
          assert.ok(pagLink);
          assert.equal(pagLink.text, 'Order all pages');
          assert.equal(pagLink.ariaCurrent, null);
          const pagOrderUrl = new URL(pagLink.href, origin);
          assert.equal(pagOrderUrl.searchParams.get('gutendocs_order'), '1');

          const page2 = await openAdminSession(origin, '/wp-admin/edit.php?post_type=page&paged=2');
          assert.doesNotMatch(page2.html, /page-ordering\.js/);
          const page2Link = parseOrderAllLink(page2.html);
          assert.ok(page2Link);
          assert.equal(page2Link.text, 'Order all pages');
          assert.equal(page2Link.ariaCurrent, null);
          const page2OrderUrl = new URL(page2Link.href, origin);
          assert.equal(page2OrderUrl.searchParams.get('paged'), null);
          assert.equal(page2OrderUrl.searchParams.get('gutendocs_order'), '1');

          const orderAllView = await openAdminSession(origin, `${pagOrderUrl.pathname}${pagOrderUrl.search}`);
          assert.match(orderAllView.html, /page-ordering\.js/);
          const activeOrderAllLink = parseOrderAllLink(orderAllView.html);
          assert.equal(activeOrderAllLink?.ariaCurrent, 'page');
          assert.equal(new URL(activeOrderAllLink.href, origin).searchParams.get('gutendocs_order'), '1');
          const allPageIds = Object.entries(ids).filter(([k]) => k.startsWith('pages/'));
          assert.equal(allPageIds.length, 9);
          for (const [key, postId] of allPageIds) {
            assert.match(orderAllView.html, new RegExp(`id="post-${postId}"`), `Order all view must render ${key}`);
          }
        } finally {
          await setPagesPerPage(
            origin,
            paginated ? paginated.cookie : restoredPages.cookie,
            paginated ? parseScreenOptionNonce(paginated.html) : restoreNonce,
            20,
          );
        }

        assert.deepEqual(snapshotMarkdownFiles(docsDir), docsBefore);
      });

      await t.test('reorders same-parent siblings and hierarchical CPTs via REST while rejecting inside, cross-parent, and flat post types', async () => {
        // 2a. Inside and cross-parent drops are rejected with 422 INVALID_MOVE without mutating disk files
        const installBefore = readFileSync(installPath, 'utf8');
        const inferredBefore = readFileSync(inferredPath, 'utf8');
        const pageDigest1 = await getDigest('page');

        const moveInside = await fetch(`${origin}/wp-json/gutendocs/v1/list/page/reorder`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            id: ids['pages/installation'],
            position: 'inside',
            targetId: ids['pages/getting-started'],
            baseDigest: pageDigest1,
          }),
        });
        assert.equal(moveInside.status, 422);
        const moveInsideErr = await moveInside.json();
        assert.equal(moveInsideErr.data?.gutendocs?.code, 'INVALID_MOVE');
        assert.match(moveInsideErr.message, /folder structure/i);
        assert.equal(readFileSync(installPath, 'utf8'), installBefore);

        const moveCrossParent = await fetch(`${origin}/wp-json/gutendocs/v1/list/page/reorder`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            id: ids['pages/section/inferred'],
            position: 'after',
            targetId: ids['pages/getting-started'],
            baseDigest: pageDigest1,
          }),
        });
        assert.equal(moveCrossParent.status, 422);
        const moveCrossParentErr = await moveCrossParent.json();
        assert.equal(moveCrossParentErr.data?.gutendocs?.code, 'INVALID_MOVE');
        assert.match(moveCrossParentErr.message, /folder structure/i);
        assert.equal(readFileSync(inferredPath, 'utf8'), inferredBefore);

        // 2b. Same-parent sibling reorder (Installation before Getting Started) succeeds with byte-preserving diff
        const moveBefore = await fetch(`${origin}/wp-json/gutendocs/v1/list/page/reorder`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            id: ids['pages/installation'],
            position: 'before',
            targetId: ids['pages/getting-started'],
            baseDigest: await getDigest('page'),
          }),
        });
        assert.equal(moveBefore.status, 200);
        const moveBeforeJson = await moveBefore.json();
        assert.equal(moveBeforeJson.status, 'ok');
        assert.deepEqual(moveBeforeJson.changedKeys, ['pages/installation']);

        const installMd = readFileSync(installPath, 'utf8');
        assert.match(installMd, /owner: docs-team # keep install comment/);
        assert.doesNotMatch(installMd, /^parent:/m);
        assert.match(installMd, /Install body\./);
        assert.equal(readFileSync(faqPath, 'utf8'), faqOriginal);

        const homeHtml1 = await (await fetch(`${origin}/`)).text();
        const homeSidebar1 = parsePageListTree(homeHtml1);
        const rootLabels1 = homeSidebar1.map((n) => n.label);
        assert.ok(
          rootLabels1.indexOf('Installation') >= 0 && rootLabels1.indexOf('Installation') < rootLabels1.indexOf('Getting Started'),
          `Expected Installation before Getting Started in sidebar: ${JSON.stringify(rootLabels1)}`,
        );

        // 3. Hierarchical CPT guide reorder succeeds; flat post reorder returns 403
        const guideDigest = await getDigest('guide');
        const guideMove = await fetch(`${origin}/wp-json/gutendocs/v1/list/guide/reorder`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            id: ids['guides/intro'],
            position: 'top',
            targetId: null,
            baseDigest: guideDigest,
          }),
        });
        assert.equal(guideMove.status, 200);

        const postMove = await fetch(`${origin}/wp-json/gutendocs/v1/list/post/reorder`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            id: ids['posts/news'],
            position: 'top',
            targetId: null,
            baseDigest: await getDigest('post'),
          }),
        });
        assert.equal(postMove.status, 403);
      });

      await t.test('enforces Quick Edit folder-only parent rejection, implicit order-only, cycle, and stale-hash guards', async () => {
        // 4. Quick Edit inline-save checks
        const refreshedList = await openAdminSession(origin, '/wp-admin/edit.php?post_type=page');
        const refreshedInlineNonce = parseInlineEditNonce(refreshedList.html);
        const inferredHash = parseInlineBaseHash(refreshedList.html, ids['pages/section/inferred']);
        const orderOnlyHash = parseInlineBaseHash(refreshedList.html, ids['pages/section/order-only']);
        const sectionHash = parseInlineBaseHash(refreshedList.html, ids['pages/section/index']);
        const faqHash = parseInlineBaseHash(refreshedList.html, ids['pages/faq']);
        assert.ok(inferredHash && orderOnlyHash && sectionHash && faqHash);

        // 4a. Attempting to clear folder-derived parent in Quick Edit is rejected without modifying disk
        const inferredBeforeQe = readFileSync(inferredPath, 'utf8');
        const qeClear = await postQuickEdit(origin, refreshedList.cookie, {
          post_type: 'page',
          screen: 'edit-page',
          post_ID: String(ids['pages/section/inferred']),
          _inline_edit: refreshedInlineNonce,
          post_title: 'Inferred Child',
          post_name: 'inferred',
          _status: 'publish',
          menu_order: '1',
          post_parent: '0',
          gutendocs_base_hash: inferredHash,
        });
        assert.match(qeClear.text, /folder structure/i);
        assert.equal(readFileSync(inferredPath, 'utf8'), inferredBeforeQe);

        // 4b. Order-only Quick Edit keeps folder-derived parent intact (no explicit parent:)
        const qeOrderOnly = await postQuickEdit(origin, refreshedList.cookie, {
          post_type: 'page',
          screen: 'edit-page',
          post_ID: String(ids['pages/section/order-only']),
          _inline_edit: refreshedInlineNonce,
          post_title: 'Order Only Child',
          post_name: 'order-only',
          _status: 'publish',
          menu_order: '9',
          post_parent: String(ids['pages/section/index']),
          gutendocs_base_hash: orderOnlyHash,
        });
        assert.equal(qeOrderOnly.status, 200, `qeOrderOnly failed (${qeOrderOnly.status}): ${qeOrderOnly.text}`);
        const orderOnlyMd = readFileSync(orderOnlyPath, 'utf8');
        assert.doesNotMatch(orderOnlyMd, /^parent:/m);
        assert.match(orderOnlyMd, /^order:\s*9$/m);

        // 4c. Circular Quick Edit rejected
        const qeCycle = await postQuickEdit(origin, refreshedList.cookie, {
          post_type: 'page',
          screen: 'edit-page',
          post_ID: String(ids['pages/section/index']),
          _inline_edit: refreshedInlineNonce,
          post_title: 'Section',
          post_name: 'section',
          _status: 'publish',
          menu_order: '40',
          post_parent: String(ids['pages/section/order-only']),
          gutendocs_base_hash: sectionHash,
        });
        assert.match(qeCycle.text, /cannot be its own parent|descendants/i);

        // 4d. Stale-hash Quick Edit rejected without overwriting external faq.md edit
        const faqExternal = '---\ntitle: FAQ External Agent\norder: 30\n---\n\nAgent edited FAQ.\n';
        writeFileSync(faqPath, faqExternal, 'utf8');
        const qeStale = await postQuickEdit(origin, refreshedList.cookie, {
          post_type: 'page',
          screen: 'edit-page',
          post_ID: String(ids['pages/faq']),
          _inline_edit: refreshedInlineNonce,
          post_title: 'FAQ Stale Human',
          post_name: 'faq',
          _status: 'publish',
          menu_order: '30',
          post_parent: '0',
          gutendocs_base_hash: faqHash,
        });
        assert.match(qeStale.text, /changed on disk|conflict|reload/i);
        assert.equal(readFileSync(faqPath, 'utf8'), faqExternal);
      });

      await t.test('enforces Block Editor REST and reorder endpoint cycle, parent-change, stale digest, and external conflict guards', async () => {
        // 5. Block Editor REST cycle rejected (422), non-cycle parent change rejected (422), valid menu_order accepted (200)
        const restSection = await (await fetch(`${origin}/wp-json/wp/v2/pages/${ids['pages/section/index']}?context=edit`, { headers })).json();
        const restCycle = await fetch(`${origin}/wp-json/wp/v2/pages/${ids['pages/section/index']}`, {
          method: 'POST',
          headers: { ...headers, 'X-Gutendocs-Base-Hash': restSection.gutendocs.baseHash },
          body: JSON.stringify({ parent: ids['pages/section/order-only'] }),
        });
        assert.equal(restCycle.status, 422);

        const inferredBeforeRest = readFileSync(inferredPath, 'utf8');
        const restInferred = await (await fetch(`${origin}/wp-json/wp/v2/pages/${ids['pages/section/inferred']}?context=edit`, { headers })).json();
        const restParentChange = await fetch(`${origin}/wp-json/wp/v2/pages/${ids['pages/section/inferred']}`, {
          method: 'POST',
          headers: { ...headers, 'X-Gutendocs-Base-Hash': restInferred.gutendocs.baseHash },
          body: JSON.stringify({ parent: 0 }),
        });
        assert.equal(restParentChange.status, 422);
        assert.match((await restParentChange.json()).message, /folder structure/i);
        assert.equal(readFileSync(inferredPath, 'utf8'), inferredBeforeRest);

        const restFaq = await (await fetch(`${origin}/wp-json/wp/v2/pages/${ids['pages/faq']}?context=edit`, { headers })).json();
        const restOrderOk = await fetch(`${origin}/wp-json/wp/v2/pages/${ids['pages/faq']}`, {
          method: 'POST',
          headers: { ...headers, 'X-Gutendocs-Base-Hash': restFaq.gutendocs.baseHash },
          body: JSON.stringify({ menu_order: 31 }),
        });
        assert.equal(restOrderOk.status, 200);
        assert.match(readFileSync(faqPath, 'utf8'), /^order:\s*31$/m);

        // 6. Reorder endpoint cycle -> 422, stale baseDigest -> 409, external edit -> 409 preserving disk & reconciling SQLite
        const latestDigest = await getDigest('page');
        const reorderCycle = await fetch(`${origin}/wp-json/gutendocs/v1/list/page/reorder`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            id: ids['pages/section/index'],
            position: 'inside',
            targetId: ids['pages/section/order-only'],
            baseDigest: latestDigest,
          }),
        });
        assert.equal(reorderCycle.status, 422);

        const staleDigestRes = await fetch(`${origin}/wp-json/gutendocs/v1/list/page/reorder`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            id: ids['pages/faq'],
            position: 'top',
            targetId: null,
            baseDigest: '0'.repeat(64),
          }),
        });
        assert.equal(staleDigestRes.status, 409);

        const installExternal = readFileSync(installPath, 'utf8')
          .replace('title: Installation', 'title: Installation External')
          .replace('Install body.', 'External body.');
        writeFileSync(installPath, installExternal, 'utf8');
        const externalConflict = await fetch(`${origin}/wp-json/gutendocs/v1/list/page/reorder`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            id: ids['pages/installation'],
            position: 'top',
            targetId: null,
            baseDigest: latestDigest,
          }),
        });
        assert.equal(externalConflict.status, 409);
        assert.equal(readFileSync(installPath, 'utf8'), installExternal);

        const afterConflictList = await openAdminSession(origin, '/wp-admin/edit.php?post_type=page');
        assert.match(afterConflictList.html, /Installation External/);
      });

      await t.test('restarts edit session reusing install and preserving folder hierarchy and sibling order', async () => {
        // 7. Restart edit session and confirm installed === false and persisted folder hierarchy + sibling order
        await edit.stop();
        edit = null;

        edit = await runEditCommand({ args: ['--no-open'], cwd: dir, stdout: { write() {} }, waitForSignal: false });
        assert.equal(edit.session.installed, false, 'restart must reuse project-local WordPress install');
        const restartedOrigin = edit.session.playgroundOrigin;
        const restartedSidebar = parsePageListTree(await (await fetch(`${restartedOrigin}/`)).text());
        const rootLabels = restartedSidebar.map((n) => n.label);
        assert.ok(
          rootLabels.indexOf('Installation External') >= 0 && rootLabels.indexOf('Installation External') < rootLabels.indexOf('Getting Started'),
          `Expected reordered Installation External before Getting Started after restart: ${JSON.stringify(rootLabels)}`,
        );
        const sectionAfter = findTreeNode(restartedSidebar, 'Section');
        assert.ok(sectionAfter, `Section not found in restarted sidebar: ${JSON.stringify(restartedSidebar)}`);
        assert.deepEqual(
          sectionAfter.children.map((c) => c.label),
          ['Inferred Child', 'Order Only Child'],
        );
        const restartedList = await openAdminSession(restartedOrigin, '/wp-admin/edit.php?post_type=page');
        assert.equal(extractInputVal(restartedList.html, 'edit_page_per_page'), '20');
      });

      await t.test('initializes missing reused-DB per-page to 200 and paginates 201 pages consistently with Order all pages', async () => {
        await edit.stop();
        edit = null;

        // Simulate a reused database without edit_page_per_page saved yet (single project DB path)
        const db = new DatabaseSync(path.join(dir, '.gutendocs', 'wordpress', 'db', 'site.sqlite'));
        let deleted = 0;
        try {
          deleted = db.prepare("DELETE FROM wp_usermeta WHERE meta_key IN ('edit_page_per_page', 'wp_edit_page_per_page')").run().changes;
        } finally {
          db.close();
        }
        assert.ok(deleted >= 1, `Expected to delete edit_page_per_page from wp_usermeta, got ${deleted}`);

        const pagesDir = path.join(dir, 'docs', 'pages');
        const extraCount = 201 - Object.keys(ids).filter((k) => k.startsWith('pages/')).length;
        for (let i = 1; i <= extraCount; i += 1) {
          const num = String(i).padStart(3, '0');
          writeFileSync(path.join(pagesDir, `p-${num}.md`), `---\ntitle: Page ${num}\norder: ${100 + i}\n---\n\nBody ${num}.\n`);
        }

        edit = await runEditCommand({ args: ['--no-open'], cwd: dir, stdout: { write() {} }, waitForSignal: false });
        assert.equal(edit.session.installed, false);
        const origin2 = edit.session.playgroundOrigin;

        const page1 = await openAdminSession(origin2, '/wp-admin/edit.php?post_type=page');
        const page1Ids = extractPostRowIds(page1.html);
        assert.equal(page1Ids.length, 200);
        assert.equal(new Set(page1Ids).size, 200);
        assert.equal(extractInputVal(page1.html, 'edit_page_per_page'), '200');
        const order201 = new URL(parseOrderAllLink(page1.html).href, origin2);
        assert.equal(order201.searchParams.get('gutendocs_order'), '1');
        assert.equal(extractPostRowIds((await openAdminSession(origin2, `${order201.pathname}${order201.search}`)).html).length, 201);

        const page2Ids = extractPostRowIds((await openAdminSession(origin2, '/wp-admin/edit.php?post_type=page&paged=2')).html);
        assert.equal(page2Ids.length, 1);
        assert.equal(new Set(page1Ids).has(page2Ids[0]), false);

        await setPagesPerPage(origin2, page1.cookie, parseScreenOptionNonce(page1.html), 20);
        const at20 = await openAdminSession(origin2, '/wp-admin/edit.php?post_type=page');
        assert.equal(extractPostRowIds(at20.html).length, 20);
        assert.equal(extractInputVal(at20.html, 'edit_page_per_page'), '20');

        await setPagesPerPage(origin2, at20.cookie, parseScreenOptionNonce(at20.html), 200);
        rmSync(path.join(pagesDir, `p-${String(extraCount).padStart(3, '0')}.md`));
        const at200 = await openAdminSession(origin2, '/wp-admin/edit.php?post_type=page');
        assert.equal(extractPostRowIds(at200.html).length, 200);
        assert.equal(extractInputVal(at200.html, 'edit_page_per_page'), '200');
        assert.equal(new URL(parseOrderAllLink(at200.html).href, origin2).searchParams.get('gutendocs_order'), null);
      });
    } finally {
      if (edit) await edit.stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
