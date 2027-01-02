import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runBuild } from '../../src/build/index.js';
import { runPreviewCommand } from '../../src/cli/commands/edit.js';
import { loadConfig } from '../../src/config/index.js';
import { queryBuiltPagefindMany } from '../build/e2e-helpers.js';
import {
  serveStaticDirectory,
  writeStandardBlockTheme,
} from '../helpers/compat-fixtures.js';
import {
  assertCleanBrowserSession,
  clickVisibleElement,
  createDirectBrowserEnv,
  GD29_SKIP_REASON,
  typeIntoFirstParagraph,
} from './gd29-helpers.js';

const sendKey = async (p, key, code, virtualKeyCode, modifiers = 0, text = undefined) => {
  const down = {
    type: 'keyDown',
    key,
    code,
    windowsVirtualKeyCode: virtualKeyCode,
    nativeVirtualKeyCode: virtualKeyCode,
    modifiers,
  };
  if (text !== undefined) {
    down.text = text;
    down.unmodifiedText = text;
  }
  await p.raw.send('Input.dispatchKeyEvent', down);
  await p.raw.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key,
    code,
    windowsVirtualKeyCode: virtualKeyCode,
    nativeVirtualKeyCode: virtualKeyCode,
    modifiers,
  });
};

const touchTap = async (p, x, y) => {
  await p.raw.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  await p.raw.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const assertAdminBarClean = async (p, expectedSelectors) => {
  const state = await p.evaluate(
    (sels) => ({
      hasAdminBar: Boolean(document.querySelector('#wpadminbar')),
      hasUserMenu: Boolean(document.querySelector('#wp-admin-bar-my-account')),
      missingBar: sels.filter((sel) => {
        const r = document.querySelector(sel)?.getBoundingClientRect();
        return !r || r.width <= 0 || r.height <= 0;
      }),
    }),
    { args: [expectedSelectors] },
  );
  assert.deepEqual(state, { hasAdminBar: true, hasUserMenu: false, missingBar: [] });
};

const assertNoWelcomeGuide = async (p, expectedPostType) => {
  const state = await p.evaluate(async () => {
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return {
      postType: window.wp?.data?.select?.('core/editor')?.getCurrentPost()?.type,
      hasGuideModal: Boolean(document.querySelector('.edit-post-welcome-guide, .components-guide, .components-modal__screen-overlay')),
      prefWelcomeGuide: window.wp?.data?.select?.('core/preferences')?.get?.('core/edit-post', 'welcomeGuide'),
      editPostWelcomeGuide: Boolean(window.wp?.data?.select?.('core/edit-post')?.isFeatureActive?.('welcomeGuide')),
    };
  });
  assert.deepEqual(state, { postType: expectedPostType, hasGuideModal: false, prefWelcomeGuide: false, editPostWelcomeGuide: false });
};

test(
  'Browser journey: empty-folder edit opens direct Pages without login, types and saves via real UI buttons to Markdown, and opens native View',
  { skip: GD29_SKIP_REASON, timeout: 300_000 },
  async (t) => {
    const env = await createDirectBrowserEnv();
    try {
      const page = await env.newPage();
      try {
        let viewTab = null;
        let targetViewPage = page;
        const draftGuidePath = path.join(env.projectDir, 'docs', 'pages', 'draft-guide.md');
        const expectedPageTitles = ['Home', 'Draft Guide', 'Nested Guide', 'Pending Guide', 'Private Guide', 'Future Guide'];
        const topLevelPageTitles = ['Home', 'Draft Guide', 'Pending Guide', 'Private Guide', 'Future Guide'];
        const inspectSidebarTree = async (scopeSel, expectedTitles, currentTitle) =>
          targetViewPage.evaluate(
            ({ scopeSelector, titles, activeTitle }) => {
              const scope = document.querySelector(scopeSelector);
              const sidebar = document.querySelector('#gd-sidebar');
              const dialog = document.querySelector('#gd-sidebar-dialog');
              const clipEl = dialog && dialog.open ? dialog : sidebar;
              const clipRect = clipEl?.getBoundingClientRect();
              const sbRect = sidebar?.getBoundingClientRect();
              const submenu = scope?.querySelector('ul.wp-block-navigation__submenu-container');
              const submenuStyle = submenu ? getComputedStyle(submenu) : null;
              const disclosureBtn = scope?.querySelector('button.gd-nav-toggle');
              const hiddenControls = Array.from(
                scope?.querySelectorAll('.wp-block-navigation__submenu-icon:not(.gd-nav-toggle), .wp-block-navigation-submenu__toggle:not(.gd-nav-toggle)') || [],
              ).map((el) => getComputedStyle(el).display);
              const links = Array.from(scope?.querySelectorAll('a[href]') || []).map((a) => {
                const r = a.getBoundingClientRect();
                const s = getComputedStyle(a);
                const topEl = r.width > 0 && r.height > 0 ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
                const inClip = Boolean(
                  clipRect &&
                    sbRect &&
                    r.width > 0 &&
                    r.height > 0 &&
                    r.left >= Math.max(clipRect.left, sbRect.left) - 0.5 &&
                    r.top >= Math.max(clipRect.top, sbRect.top) - 0.5 &&
                    r.right <= Math.min(clipRect.right, sbRect.right) + 0.5 &&
                    r.bottom <= Math.min(clipRect.bottom, sbRect.bottom) + 0.5,
                );
                return {
                  text: (a.textContent || '').trim(),
                  ariaCurrent: a.getAttribute('aria-current'),
                  width: r.width,
                  height: r.height,
                  visibility: s.visibility,
                  opacity: s.opacity,
                  bg: s.backgroundColor,
                  inClip,
                  hitsSelf: Boolean(topEl && (topEl === a || a.contains(topEl))),
                };
              });
              return {
                hasSubmenu: Boolean(submenu),
                submenuHidden: Boolean(submenu?.hasAttribute('hidden')),
                submenuPosition: submenuStyle?.position ?? null,
                submenuVisibility: submenuStyle?.visibility ?? null,
                submenuOpacity: submenuStyle?.opacity ?? null,
                disclosureExpanded: disclosureBtn?.getAttribute('aria-expanded') ?? null,
                hiddenControls,
                horizontalOverflow: Boolean(sidebar && sidebar.scrollWidth > sidebar.clientWidth + 1),
                missing: titles.filter((title) => !links.some((l) => l.text === title)),
                activeLink: links.find((l) => l.text === activeTitle) ?? null,
                links,
              };
            },
            { args: [{ scopeSelector: scopeSel, titles: expectedTitles, activeTitle: currentTitle }] },
          );

        try {
        await t.test('opens direct Pages, edits and saves starter page in Gutenberg, and opens native View', async () => {
        // 1. Direct Pages URL opens cleanly with native admin menu (zero login screen)
        await page.navigate(env.pagesUrl);
        await page.waitFor(
          'Pages table, admin menu, and Screen Options toggle ready',
          `document.readyState === 'complete'
            && Boolean(document.querySelector('#the-list a.row-title'))
            && Boolean(document.querySelector('#adminmenu'))
            && Boolean(window.screenMeta?.toggles?.length)`,
          30_000,
        );
        const currentUrl = await page.evaluate(() => window.location.href);
        assert.ok(!currentUrl.includes('wp-login.php'), 'must not redirect to wp-login.php');

        // GD-54 & GD-70: Hidden default admin menus (including Plugins) and top-bar user menu absent, authoring menus & admin bar navigation visible
        const menuState = await page.evaluate(() => {
          const menu = document.querySelector('#adminmenu');
          return {
            hidden: ['#menu-users', '#menu-tools', '#menu-comments', '#menu-settings', '#menu-plugins'].filter((sel) => Boolean(menu?.querySelector(sel))),
            missing: ['#menu-dashboard', '#menu-pages', '#menu-posts', '#menu-media', '#menu-appearance'].filter((sel) => {
              const el = menu?.querySelector(sel);
              return !el || el.getBoundingClientRect().height <= 0;
            }),
          };
        });
        assert.deepEqual(menuState, { hidden: [], missing: [] });
        await assertAdminBarClean(page, ['#wp-admin-bar-site-name', '#wp-admin-bar-new-content']);

        // GD-70: Dashboard omits welcome/update banners and clutter widgets while keeping At a Glance, Quick Draft, and admin bar nav
        await clickVisibleElement(page, '#menu-dashboard > a', { label: 'Dashboard menu link' });
        await page.waitFor(
          'Dashboard widgets ready',
          `document.readyState === 'complete' && window.location.pathname.endsWith('/wp-admin/index.php') && Boolean(document.querySelector('#dashboard-widgets'))`,
          30_000,
        );
        const dashboardState = await page.evaluate(() => ({
          unwanted: ['#welcome-panel', '.update-nag', '#dashboard_site_health', '#dashboard_activity', '#dashboard_primary'].filter((sel) =>
            Boolean(document.querySelector(sel)),
          ),
          missing: ['#dashboard_right_now', '#dashboard_quick_press'].filter((sel) => {
            const r = document.querySelector(sel)?.getBoundingClientRect();
            return !r || r.width <= 0 || r.height <= 0;
          }),
        }));
        assert.deepEqual(dashboardState, { unwanted: [], missing: [] });
        await assertAdminBarClean(page, ['#wp-admin-bar-site-name', '#wp-admin-bar-new-content']);

        await clickVisibleElement(page, '#menu-pages > a', { label: 'Pages menu link' });
        await page.waitFor(
          'Pages table restored after Dashboard check',
          `document.readyState === 'complete' && window.location.pathname.endsWith('/wp-admin/edit.php') && Boolean(document.querySelector('#the-list a.row-title')) && Boolean(window.screenMeta?.toggles?.length)`,
          30_000,
        );

        await clickVisibleElement(page, '#show-settings-link', { label: 'Screen Options toggle' });
        await page.waitFor(
          'Screen Options per-page input visible',
          `(() => {
            const toggle = document.querySelector('#show-settings-link');
            const wrap = document.querySelector('#screen-options-wrap');
            const el = document.querySelector('#edit_page_per_page');
            return toggle?.getAttribute('aria-expanded') === 'true'
              && Boolean(wrap && !wrap.classList.contains('hidden'))
              && !window.jQuery?.('#screen-options-wrap').is(':animated')
              && Boolean(el && el.getBoundingClientRect().height > 0);
          })()`,
          10_000,
        );
        assert.equal(await page.evaluate(() => document.querySelector('#edit_page_per_page')?.value), '200');
        await page.evaluate(() => {
          const el = document.querySelector('#edit_page_per_page');
          el.value = '25';
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          window.__gd54BeforeScreenOptionsReload = true;
        });
        await clickVisibleElement(page, '#screen-options-apply', { label: 'Screen Options Apply button' });
        await page.waitFor(
          'Pages list reloaded with saved Screen Options value 25',
          `window.__gd54BeforeScreenOptionsReload !== true
            && document.readyState === 'complete'
            && Boolean(document.querySelector('#the-list a.row-title'))
            && document.querySelector('#edit_page_per_page')?.value === '25'`,
          45_000,
        );

        // 2. Click the real starter page row link on Pages list to open Gutenberg without Welcome Guide
        await clickVisibleElement(page, '#the-list a.row-title', { label: 'starter page row link' });
        await page.waitForEditorReady();
        await assertNoWelcomeGuide(page, 'page');
        const hashBeforeSave = await page.evaluate(() => window.gutendocsEditorSync.getState().baseHash);

        // 3. Real typing into first paragraph block (no wp.data.dispatch shortcut)
        await typeIntoFirstParagraph(page, ' BrowserSavedMarker');
        await page.waitFor('editor dirty after real typing', `window.wp.data.select('core/editor').isEditedPostDirty() === true`, 10_000);

        // 4. Click the real Gutenberg Save button (not wp.data.dispatch('core/editor').savePost())
        await clickVisibleElement(page, /^(Save|Update)$/i, { label: 'Gutenberg Save button' });
        await page.waitFor(
          'save completes cleanly and advances baseHash',
          `window.gutendocsEditorSync.getState().baseHash !== ${JSON.stringify(hashBeforeSave)}
            && !window.wp.data.select('core/editor').isSavingPost()
            && !window.wp.data.select('core/editor').isEditedPostDirty()`,
          30_000,
        );

        // Disk file MUST already be durably flushed when Gutenberg reports saved
        const diskMd = readFileSync(path.join(env.projectDir, 'docs', 'pages', 'index.md'), 'utf8');
        assert.match(diskMd, /BrowserSavedMarker/, 'Gutenberg save must write through to Markdown');

        // 5. Open native View via the real rendered "View Page" link in Gutenberg
        await page.waitFor(
          'rendered View Page link visible',
          `Array.from(document.querySelectorAll('a')).some((a) => a.getBoundingClientRect().width > 0 && /View Page/i.test(a.textContent || '') && a.href)`,
          15_000,
        );
        const viewPopupPromise = env.waitForNewPage(env.origin, 15_000, page).catch(() => null);
        const clickedLink = await clickVisibleElement(page, /View Page/i, { label: 'View Page link' });
        viewTab = await viewPopupPromise;
        targetViewPage = viewTab || page;
          if (!viewTab && clickedLink.href && (await page.evaluate(() => window.location.href)).includes('/wp-admin/')) {
            await page.navigate(clickedLink.href);
          }
          await targetViewPage.waitFor(
            'native View renders saved edit',
            `!window.location.pathname.startsWith('/wp-admin') && document.body.innerText.includes('BrowserSavedMarker')`,
            20_000,
          );

          // 6. Agent edits disk directly -> frontend View reflects change immediately WITHOUT an intervening admin visit
          const updatedHome = readFileSync(path.join(env.projectDir, 'docs', 'pages', 'index.md'), 'utf8')
            .replace('BrowserSavedMarker', 'AgentDirectFrontendMarker');
          writeFileSync(path.join(env.projectDir, 'docs', 'pages', 'index.md'), updatedHome, 'utf8');
          await targetViewPage.navigate(`${env.origin}/`);
          await targetViewPage.waitFor(
            'direct frontend View reflects agent edit without admin refresh',
            `!window.location.pathname.startsWith('/wp-admin') && document.body.innerText.includes('AgentDirectFrontendMarker')`,
            20_000,
          );

        });

        await t.test('renders desktop local View sidebar tree, admin-bar clearance, prev-next, and relative .md#fragment links', async () => {
          // 7. GD-45 local View writer journey (desktop 1440px + phone 375px, reusing booted session)
          const longParagraphs = Array.from(
            { length: 10 },
            (_, idx) => `Scroll filler paragraph ${idx + 1}: Checking sticky header clearance under the WordPress admin bar.`,
          ).join('\n\n');
          writeFileSync(
            path.join(env.projectDir, 'docs', 'pages', 'index.md'),
            [
              '---',
              'title: Home',
              'order: 1',
              '---',
              '',
              'AgentDirectFrontendMarker',
              '',
              '## Overview',
              '',
              'Local View home overview.',
              '',
              '## Key Concepts',
              '',
              'Jump to [Draft Guide](./draft-guide.md#draft-section).',
              '',
              '## Long Scroll',
              '',
              longParagraphs,
              '',
            ].join('\n'),
            'utf8',
          );
          writeFileSync(
            draftGuidePath,
            [
              '---',
              'title: Draft Guide',
              'status: draft',
              'order: 2',
              '---',
              '',
              'Draft guide intro paragraph.',
              '',
              '## Draft Section',
              '',
              'Saved draft content.',
              '',
              '## Links',
              '',
              '- [Private Notes](../posts/private-note.md#private-notes)',
              '- [Key Concepts](./index.md#key-concepts)',
              '',
            ].join('\n'),
            'utf8',
          );
          mkdirSync(path.join(env.projectDir, 'docs', 'pages', 'draft-guide'), { recursive: true });
          writeFileSync(
            path.join(env.projectDir, 'docs', 'pages', 'draft-guide', 'nested-guide.md'),
            '---\ntitle: Nested Guide\nstatus: draft\norder: 1\n---\n\nNested draft child body.\n',
            'utf8',
          );
          writeFileSync(
            path.join(env.projectDir, 'docs', 'pages', 'pending-guide.md'),
            '---\ntitle: Pending Guide\nstatus: pending\norder: 3\n---\n\nPending body.\n',
            'utf8',
          );
          writeFileSync(
            path.join(env.projectDir, 'docs', 'pages', 'private-guide.md'),
            '---\ntitle: Private Guide\nstatus: private\norder: 4\n---\n\nPrivate body.\n',
            'utf8',
          );
          writeFileSync(
            path.join(env.projectDir, 'docs', 'pages', 'future-guide.md'),
            '---\ntitle: Future Guide\nstatus: future\norder: 5\n---\n\nFuture body.\n',
            'utf8',
          );
          mkdirSync(path.join(env.projectDir, 'docs', 'posts'), { recursive: true });
          writeFileSync(
            path.join(env.projectDir, 'docs', 'posts', 'pub-note.md'),
            '---\ntitle: Public Note\n---\n\nPublic post note.\n',
            'utf8',
          );
          writeFileSync(
            path.join(env.projectDir, 'docs', 'posts', 'private-note.md'),
            '---\ntitle: Private Note\nstatus: private\n---\n\n## Private Notes\n\nPrivate post body.\n\n[Draft Section](../pages/draft-guide.md#draft-section)\n',
            'utf8',
          );

          // Reconcile newly written files across managed post types via a native search request
          await targetViewPage.raw.send('Emulation.setDeviceMetricsOverride', {
            width: 1440,
            height: 900,
            deviceScaleFactor: 1,
            mobile: false,
          });
          await targetViewPage.navigate(`${env.origin}/?s=AgentDirectFrontendMarker`);
          await targetViewPage.waitFor(
            'search results heading visible',
            `Boolean(document.querySelector('h1')?.textContent?.includes('Search results for'))`,
            20_000,
          );

          // Desktop home: unpublished top-level pages visible, inactive nested branch collapsed by default (GD-69), ToC, heading anchors, highlight scoping, and 0px admin-bar overlap on scroll
          await targetViewPage.navigate(`${env.origin}/`);
          await targetViewPage.waitFor(
            'local View sidebar and ToC populated',
            `document.querySelectorAll('#gd-sidebar a[href]').length >= 5
              && document.querySelector('#gd-sidebar .gd-sidebar-nav')?.getAttribute('data-gd-disclosure') === 'ready'
              && document.querySelectorAll('[data-gutendocs="toc"] a[href]').length >= 3
              && document.querySelectorAll('.gd-heading-anchor').length >= 3`,
            20_000,
          );
          const desktopHomeTree = await inspectSidebarTree('#gd-sidebar', expectedPageTitles, 'Home');
          assert.equal(desktopHomeTree.hasSubmenu, true, 'expected nested core/page-list submenu on desktop /');
          assert.equal(desktopHomeTree.submenuHidden, true, 'inactive nested submenu must start collapsed on desktop /');
          assert.equal(desktopHomeTree.disclosureExpanded, 'false', 'inactive nested disclosure button must start collapsed');
          assert.ok(desktopHomeTree.hiddenControls.every((d) => d === 'none'), `redundant WP submenu icons must be removed/hidden: ${JSON.stringify(desktopHomeTree.hiddenControls)}`);
          assert.equal(desktopHomeTree.horizontalOverflow, false, 'desktop sidebar must not overflow horizontally');
          assert.deepEqual(desktopHomeTree.missing, [], `desktop sidebar missing pages: ${JSON.stringify(desktopHomeTree.missing)}`);
          for (const title of topLevelPageTitles) {
            const link = desktopHomeTree.links.find((l) => l.text === title);
            assert.ok(link && link.width > 0 && link.height > 0 && link.visibility === 'visible' && link.opacity === '1', `desktop sidebar top-level link ${title} must be immediately visible`);
            assert.equal(link.inClip, true, `desktop sidebar link ${title} must not be clipped`);
            assert.equal(link.hitsSelf, true, `desktop sidebar link ${title} must be hit-testable`);
          }
          assert.equal(desktopHomeTree.activeLink?.ariaCurrent, 'page');
          const desktopHomeDraft = desktopHomeTree.links.find((l) => l.text === 'Draft Guide');
          assert.notEqual(
            desktopHomeTree.activeLink?.bg,
            desktopHomeDraft?.bg,
            'active Home highlight must not bleed onto Draft Guide link',
          );

          const desktopHome = await targetViewPage.evaluate(() => {
            window.scrollTo(0, 400);
            const ab = document.querySelector('#wpadminbar');
            const hdr = document.querySelector('.gd-site-header');
            const abRect = ab ? ab.getBoundingClientRect() : null;
            const hdrRect = hdr ? hdr.getBoundingClientRect() : null;
            const hit = hdrRect ? document.elementFromPoint(window.innerWidth / 2, Math.max(1, hdrRect.top + 8)) : null;
            return {
              hasAdminBar: document.body.classList.contains('admin-bar'),
              overlapPx: abRect && hdrRect ? Math.max(0, abRect.bottom - hdrRect.top) : 0,
              coveredByAdminBar: Boolean(ab && hit && (hit === ab || ab.contains(hit))),
            };
          });
          assert.equal(desktopHome.hasAdminBar, true);
          assert.equal(desktopHome.overlapPx, 0, 'scrolled desktop sticky header must not overlap #wpadminbar');
          assert.equal(desktopHome.coveredByAdminBar, false);
          await assertAdminBarClean(targetViewPage, ['#wp-admin-bar-site-name', '#wp-admin-bar-edit', '#wp-admin-bar-new-content']);

          // Navigate to Draft Guide via a real click in #gd-sidebar (not direct goto)
          await targetViewPage.evaluate(() => window.scrollTo(0, 0));
          await clickVisibleElement(targetViewPage, '#gd-sidebar a[href*="/draft-guide/"]', {
            label: 'desktop sidebar Draft Guide link',
          });
          await targetViewPage.waitFor(
            'draft guide prev-next and heading anchors ready',
            `location.pathname === '/draft-guide/'
              && document.querySelectorAll('[data-gutendocs="prev-next"] a[href]').length === 2
              && Boolean(document.getElementById('draft-section'))`,
            20_000,
          );
          const desktopDraftTree = await inspectSidebarTree('#gd-sidebar', expectedPageTitles, 'Draft Guide');
          assert.deepEqual(desktopDraftTree.missing, []);
          assert.equal(desktopDraftTree.submenuHidden, false, 'active Draft Guide branch must auto-expand its submenu');
          assert.equal(desktopDraftTree.submenuPosition, 'static', 'desktop sidebar submenu must stay in static flow');
          assert.equal(desktopDraftTree.submenuVisibility, 'visible');
          assert.equal(desktopDraftTree.submenuOpacity, '1');
          assert.equal(desktopDraftTree.disclosureExpanded, 'true');
          assert.equal(desktopDraftTree.activeLink?.ariaCurrent, 'page');
          const desktopDraftHome = desktopDraftTree.links.find((l) => l.text === 'Home');
          const desktopDraftNested = desktopDraftTree.links.find((l) => l.text === 'Nested Guide');
          assert.notEqual(
            desktopDraftTree.activeLink?.bg,
            desktopDraftHome?.bg,
            'Draft Guide must have distinct active highlight from Home',
          );
          assert.notEqual(
            desktopDraftTree.activeLink?.bg,
            desktopDraftNested?.bg,
            'active Draft Guide highlight must not bleed onto child Nested Guide link',
          );
          for (const title of expectedPageTitles) {
            const link = desktopDraftTree.links.find((l) => l.text === title);
            assert.equal(link?.inClip, true, `desktop /draft-guide/ sidebar link ${title} must stay unclipped`);
            assert.equal(link?.hitsSelf, true, `desktop /draft-guide/ sidebar link ${title} must stay hit-testable`);
          }
          const prevNextMetrics = await targetViewPage.evaluate(() => {
            const nav = document.querySelector('[data-gutendocs="prev-next"]');
            const prevA = nav.querySelector('a[rel="prev"]');
            const nextA = nav.querySelector('a[rel="next"]');
            return {
              justifyContent: getComputedStyle(nav).justifyContent,
              gapPx: nextA.getBoundingClientRect().left - prevA.getBoundingClientRect().right,
            };
          });
          assert.equal(prevNextMetrics.justifyContent, 'space-between');
          assert.ok(prevNextMetrics.gapPx >= 16, `expected >=16px gap between prev/next links, got ${prevNextMetrics.gapPx}`);

          // Click relative .md#fragment link from draft page -> private post (and check heading clears sticky header)
          await clickVisibleElement(targetViewPage, 'a[href*="/posts/private-note/#private-notes"]', {
            label: 'Private Notes rewritten link',
          });
          await targetViewPage.waitFor(
            'landed on private-note#private-notes with stamped heading',
            `location.pathname === '/posts/private-note/' && location.hash === '#private-notes' && Boolean(document.getElementById('private-notes'))`,
            20_000,
          );
          const privFragCheck = await targetViewPage.evaluate(() => {
            const t = document.getElementById('private-notes').getBoundingClientRect();
            const h = document.querySelector('.gd-site-header').getBoundingClientRect();
            return {
              cleared: t.top >= h.bottom - 2,
              prevNextHrefs: Array.from(document.querySelectorAll('.gd-prev-next a[href]')).map((a) => a.getAttribute('href')),
            };
          });
          assert.equal(privFragCheck.cleared, true, 'fragment target heading must clear sticky header');
          assert.ok(
            privFragCheck.prevNextHrefs.some((h) => h && h.includes('/posts/pub-note/')),
            'private post prev-next must link to adjacent post',
          );

          // Click back to draft page via rewritten relative .md#fragment link
          await clickVisibleElement(targetViewPage, 'a[href*="/draft-guide/#draft-section"]', {
            label: 'Draft Section rewritten link',
          });
          await targetViewPage.waitFor(
            'landed back on draft-guide#draft-section',
            `location.pathname === '/draft-guide/' && location.hash === '#draft-section' && Boolean(document.getElementById('draft-section'))`,
            20_000,
          );

        });

        await t.test('edits and saves draft and private pages and verifies Gutenberg Preview and WordPress View', async () => {
          // Open draft-guide in Gutenberg, save edit preserving raw .md#fragment links, and verify BOTH View and Preview render saved text natively
          const openGutenbergPreviewTab = async (editorPage) => {
            const previewTogglePos = await editorPage.evaluate(() => {
              const btn = document.querySelector('.editor-header button.editor-preview-dropdown__toggle, .edit-post-header button.editor-preview-dropdown__toggle');
              if (!btn) return null;
              const r = btn.getBoundingClientRect();
              return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
            });
            assert.ok(previewTogglePos, 'Gutenberg preview dropdown toggle must be visible');
            await editorPage.raw.mouseClick(previewTogglePos.x, previewTogglePos.y);
            await editorPage.waitFor(
              'Gutenberg preview popover link visible',
              `Array.from(document.querySelectorAll('.editor-preview-dropdown__popup a[href], .components-popover a[href]'))
                .some((el) => !el.closest('#wpadminbar') && el.getBoundingClientRect().width > 0 && /preview/i.test((el.textContent || '') + ' ' + (el.getAttribute('href') || '')))`,
              10_000,
            );
            const previewLinkPos = await editorPage.evaluate(() => {
              const el = Array.from(document.querySelectorAll('.editor-preview-dropdown__popup a[href], .components-popover a[href]'))
                .find((n) => !n.closest('#wpadminbar') && n.getBoundingClientRect().width > 0 && /preview/i.test((n.textContent || '') + ' ' + (n.getAttribute('href') || '')));
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
            });
            assert.ok(previewLinkPos, 'Preview in new tab link must appear in Gutenberg popover');
            const tabPromise = env.waitForNewPage(env.origin, 30_000, editorPage);
            await editorPage.raw.mouseClick(previewLinkPos.x, previewLinkPos.y);
            return tabPromise;
          };

          const VIEW_LINK_SELECTOR =
            '#wp-admin-bar-view a[href], .editor-header a[aria-label*="View"], .components-snackbar a[href]';
          const openViewPageFromEditor = async (editorPage, expectedMarker, label) => {
            await editorPage.waitFor(
              `${label}: View Page control visible`,
              `Array.from(document.querySelectorAll(${JSON.stringify(VIEW_LINK_SELECTOR)})).some((el) => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              })`,
              15_000,
            );
            const popupPromise = env.waitForNewPage(env.origin, 5_000, editorPage).catch(() => null);
            await clickVisibleElement(editorPage, VIEW_LINK_SELECTOR, { label: `${label} View link` });
            const tab = await popupPromise;
            const viewTarget = tab || editorPage;
            try {
              await viewTarget.waitFor(
                `${label}: View renders saved text`,
                `!location.pathname.startsWith('/wp-admin') && document.body.innerText.includes(${JSON.stringify(expectedMarker)})`,
                20_000,
              );
            } finally {
              if (tab) await tab.close();
            }
          };

          await clickVisibleElement(targetViewPage, '#wp-admin-bar-edit a', { label: 'Edit Page admin bar link' });
          await targetViewPage.waitForEditorReady();
          const draftHashBefore = await targetViewPage.evaluate(() => window.gutendocsEditorSync.getState().baseHash);
          await typeIntoFirstParagraph(targetViewPage, ' BrowserLinkSave45');
          await targetViewPage.waitFor('draft editor dirty', `window.wp.data.select('core/editor').isEditedPostDirty() === true`, 10_000);
          await clickVisibleElement(targetViewPage, /^(Save draft|Save|Update)$/i, { label: 'Save draft button' });
          await targetViewPage.waitFor(
            'draft save complete',
            `window.gutendocsEditorSync.getState().baseHash !== ${JSON.stringify(draftHashBefore)}
              && !window.wp.data.select('core/editor').isSavingPost()
              && !window.wp.data.select('core/editor').isEditedPostDirty()`,
            30_000,
          );
          const draftDiskAfterSave = readFileSync(draftGuidePath, 'utf8');
          assert.match(draftDiskAfterSave, /BrowserLinkSave45/);
          assert.ok(draftDiskAfterSave.includes('../posts/private-note.md#private-notes'), 'Gutenberg save must preserve raw post .md#fragment link');
          assert.ok(draftDiskAfterSave.includes('./index.md#key-concepts'), 'Gutenberg save must preserve raw page .md#fragment link');

          // GD-55: Draft page Gutenberg Preview renders freshly saved text natively
          const draftPreviewTab = await openGutenbergPreviewTab(targetViewPage);
          try {
            await draftPreviewTab.waitFor(
              'draft Gutenberg Preview renders saved text',
              `document.readyState === 'complete' && !location.pathname.startsWith('/wp-admin') && document.body.innerText.includes('BrowserLinkSave45')`,
              20_000,
            );
          } finally {
            await draftPreviewTab.close();
          }

          // GD-55: Draft page WordPress View renders freshly saved text natively
          await targetViewPage.navigate(`${env.origin}/wp-admin/edit.php?post_type=page`);
          await targetViewPage.waitFor(
            'Pages table ready with Draft Guide View/Preview action link',
            `location.pathname.endsWith('/wp-admin/edit.php')
              && document.readyState === 'complete'
              && Array.from(document.querySelectorAll('#the-list tr')).some(
                (tr) => /Draft Guide/.test(tr.querySelector('.row-title')?.textContent || '')
                  && Boolean(tr.querySelector('.row-actions .view a[href]')),
              )`,
            20_000,
          );
          const draftViewHref = await targetViewPage.evaluate(() => {
            const rows = Array.from(document.querySelectorAll('#the-list tr'));
            const row = rows.find((tr) => /Draft Guide/.test(tr.querySelector('.row-title')?.textContent || ''));
            return row?.querySelector('.row-actions .view a[href]')?.href ?? null;
          });
          assert.ok(draftViewHref, 'Draft Guide row must expose a WordPress View/Preview action link');
          await targetViewPage.navigate(draftViewHref);
          await targetViewPage.waitFor(
            'draft WordPress View renders saved text',
            `!location.pathname.startsWith('/wp-admin') && document.body.innerText.includes('BrowserLinkSave45')`,
            20_000,
          );

          // GD-55: Private page edit + save in Gutenberg, then open BOTH WordPress View and Gutenberg Preview
          const privateGuidePath = path.join(env.projectDir, 'docs', 'pages', 'private-guide.md');
          await targetViewPage.navigate(`${env.origin}/private-guide/`);
          await targetViewPage.waitFor(
            'Edit Page admin bar link on private-guide',
            `location.pathname === '/private-guide/' && document.readyState === 'complete' && Boolean(document.querySelector('#wp-admin-bar-edit a'))`,
            20_000,
          );
          await clickVisibleElement(targetViewPage, '#wp-admin-bar-edit a', { label: 'Edit Page admin bar link on private-guide' });
          await targetViewPage.waitForEditorReady();
          const privHashBefore = await targetViewPage.evaluate(() => window.gutendocsEditorSync.getState().baseHash);
          await typeIntoFirstParagraph(targetViewPage, ' BrowserPrivateSave55');
          await targetViewPage.waitFor('private editor dirty', `window.wp.data.select('core/editor').isEditedPostDirty() === true`, 10_000);
          await clickVisibleElement(targetViewPage, /^(Save|Update)$/i, { label: 'Save private page button' });
          await targetViewPage.waitFor(
            'private page save complete',
            `window.gutendocsEditorSync.getState().baseHash !== ${JSON.stringify(privHashBefore)}
              && !window.wp.data.select('core/editor').isSavingPost()
              && !window.wp.data.select('core/editor').isEditedPostDirty()`,
            30_000,
          );
          const privateDiskAfterSave = readFileSync(privateGuidePath, 'utf8');
          assert.match(privateDiskAfterSave, /BrowserPrivateSave55/);
          assert.match(privateDiskAfterSave, /^status:\s*private$/m, 'saving private page must preserve status: private');

          const privPreviewTab = await openGutenbergPreviewTab(targetViewPage);
          try {
            await privPreviewTab.waitFor(
              'private Gutenberg Preview renders saved text',
              `document.readyState === 'complete' && !location.pathname.startsWith('/wp-admin') && document.body.innerText.includes('BrowserPrivateSave55')`,
              20_000,
            );
          } finally {
            await privPreviewTab.close();
          }

          await openViewPageFromEditor(targetViewPage, 'BrowserPrivateSave55', 'private-guide');

          // GD-70: Opening a Post in Gutenberg via local View Edit link starts without Welcome Guide modal
          await targetViewPage.navigate(`${env.origin}/posts/pub-note/`);
          await targetViewPage.waitFor(
            'Edit Post admin bar link on pub-note',
            `location.pathname === '/posts/pub-note/' && document.readyState === 'complete' && Boolean(document.querySelector('#wp-admin-bar-edit a'))`,
            20_000,
          );
          await clickVisibleElement(targetViewPage, '#wp-admin-bar-edit a', { label: 'Edit Post admin bar link on pub-note' });
          await targetViewPage.waitForEditorReady();
          await assertNoWelcomeGuide(targetViewPage, 'post');

          // Open published home page in Gutenberg; WP Core Preview autosaves to /autosaves rather than saving directly to the post row
          await targetViewPage.navigate(`${env.origin}/`);
          await targetViewPage.waitFor(
            'Edit Page admin bar link on home',
            `location.pathname === '/' && document.readyState === 'complete' && Boolean(document.querySelector('#wp-admin-bar-edit a'))`,
            20_000,
          );
          await clickVisibleElement(targetViewPage, '#wp-admin-bar-edit a', { label: 'Edit Page admin bar link on home' });
          await targetViewPage.waitForEditorReady();
          await typeIntoFirstParagraph(targetViewPage, ' UNSAVED_PREVIEW_GUARD_45');
          await targetViewPage.waitFor('published editor dirty before preview', `window.wp.data.select('core/editor').isEditedPostDirty() === true`, 10_000);
          const previewTab = await openGutenbergPreviewTab(targetViewPage);
          try {
            await previewTab.waitFor(
              'preview tab loaded on non-admin route',
              `document.readyState === 'complete' && !location.href.startsWith('about:') && !location.pathname.startsWith('/wp-admin')`,
              20_000,
            );
          } finally {
            await previewTab.close();
          }
          const editorAfterPreview = await targetViewPage.evaluate(() => ({
            isDirty: window.wp.data.select('core/editor').isEditedPostDirty(),
            hasUnsaved: window.wp.data.select('core/editor').getEditedPostContent().includes('UNSAVED_PREVIEW_GUARD_45'),
          }));
          assert.equal(editorAfterPreview.isDirty, true, 'unsaved dirty state must survive opening Preview on published page');
          assert.equal(editorAfterPreview.hasUnsaved, true, 'unsaved edit text must survive opening Preview on published page');
          assert.equal(
            readFileSync(path.join(env.projectDir, 'docs', 'pages', 'index.md'), 'utf8').includes('UNSAVED_PREVIEW_GUARD_45'),
            false,
            'opening Preview must not write unsaved published-page edits to disk',
          );

        });

        await t.test('runs native local search, phone sidebar drawer, and keeps dist untouched', async () => {
          const sendKey = async (p, key, code, virtualKeyCode, modifiers = 0, text = undefined) => {
            const down = {
              type: 'keyDown',
              key,
              code,
              windowsVirtualKeyCode: virtualKeyCode,
              nativeVirtualKeyCode: virtualKeyCode,
              modifiers,
            };
            if (text !== undefined) {
              down.text = text;
              down.unmodifiedText = text;
            }
            await p.raw.send('Input.dispatchKeyEvent', down);
            await p.raw.send('Input.dispatchKeyEvent', {
              type: 'keyUp',
              key,
              code,
              windowsVirtualKeyCode: virtualKeyCode,
              nativeVirtualKeyCode: virtualKeyCode,
              modifiers,
            });
          };

          // Fresh unvisited disk edit -> Ctrl+K -> Tab focus loop -> Enter submit -> zero Pagefind requests -> follow result
          writeFileSync(draftGuidePath, `${readFileSync(draftGuidePath, 'utf8').trimEnd()}\n\nBROWSER_FRESH_DISK_TOKEN_45\n`, 'utf8');
          const reqBeforeSearch = targetViewPage.raw.requests.length;
          targetViewPage.raw.setAutoAcceptBeforeUnload(true);
          await targetViewPage.navigate(`${env.origin}/`);
          await targetViewPage.waitFor(
            'search trigger ready',
            `document.readyState === 'complete' && Boolean(document.querySelector('[data-gutendocs-search-trigger]'))`,
            20_000,
          );
          await sendKey(targetViewPage, 'k', 'KeyK', 75, 2);
          await targetViewPage.waitFor(
            'search dialog open and input focused',
            `Boolean(document.querySelector('#gd-search-dialog')?.open) && document.activeElement?.classList.contains('gd-search-input')`,
            10_000,
          );
          const nativePlaceholder = await targetViewPage.evaluate(
            () => document.querySelector('#gd-search-dialog .gd-search-input')?.getAttribute('placeholder') ?? null,
          );
          assert.equal(nativePlaceholder, 'Search docs...', 'native search input must use compact "Search docs..." placeholder');
          const focusLoop = [];
          for (let i = 0; i < 3; i += 1) {
            await sendKey(targetViewPage, 'Tab', 'Tab', 9);
            focusLoop.push(await targetViewPage.evaluate(() => document.activeElement?.className || ''));
          }
          assert.deepEqual(focusLoop, ['gd-search-submit', 'gd-search-close', 'gd-search-input']);
          await targetViewPage.evaluate(() => {
            const inp = document.querySelector('#gd-search-dialog .gd-search-input');
            inp.focus();
            inp.value = 'BROWSER_FRESH_DISK_TOKEN_45';
          });
          await sendKey(targetViewPage, 'Enter', 'Enter', 13, 0, '\r');
          await targetViewPage.waitFor(
            'native search results page loaded',
            `location.search.includes('BROWSER_FRESH_DISK_TOKEN_45') && Boolean(document.querySelector('.gd-archive-item a[href*="/draft-guide/"]'))`,
            20_000,
          );
          await clickVisibleElement(targetViewPage, '.gd-archive-item a[href*="/draft-guide/"]', {
            label: 'matched Draft Guide search result',
          });
          await targetViewPage.waitFor(
            'followed search result to draft-guide',
            `location.pathname === '/draft-guide/' && document.body.innerText.includes('BROWSER_FRESH_DISK_TOKEN_45')`,
            20_000,
          );
          const pagefindReqs = targetViewPage.raw.requests
            .slice(reqBeforeSearch)
            .filter((r) => /\/pagefind\//i.test(r.url));
          assert.equal(pagefindReqs.length, 0, `local search must not request Pagefind assets: ${JSON.stringify(pagefindReqs)}`);

          // Phone 375x812: search trigger + ToC icon button visible; mobile sidebar drawer opens with unpublished pages & closes cleanly
          await targetViewPage.raw.send('Emulation.setDeviceMetricsOverride', {
            width: 375,
            height: 812,
            deviceScaleFactor: 1,
            mobile: true,
          });
          await targetViewPage.navigate(`${env.origin}/`);
          await targetViewPage.waitFor(
            'phone header search trigger and ToC icon button visible',
            `(() => {
              const s = document.querySelector('[data-gutendocs-search-trigger]');
              const j = document.querySelector('button[data-gutendocs-toggle="toc"]');
              return Boolean(s && s.getBoundingClientRect().width > 0 && j && j.getBoundingClientRect().width > 0);
            })()`,
            20_000,
          );
          await clickVisibleElement(targetViewPage, 'button[data-gutendocs-toggle="sidebar"]', {
            label: 'phone sidebar drawer toggle',
          });
          await targetViewPage.waitFor(
            'phone sidebar drawer open',
            `document.querySelector('button[data-gutendocs-toggle="sidebar"]')?.getAttribute('aria-expanded') === 'true'
              && Boolean(document.querySelector('#gd-sidebar-dialog')?.open)`,
            10_000,
          );
          const drawerTree = await inspectSidebarTree('#gd-sidebar-dialog', expectedPageTitles, 'Home');
          assert.equal(drawerTree.hasSubmenu, true, 'expected nested core/page-list submenu in phone drawer');
          assert.equal(drawerTree.submenuHidden, true, 'inactive nested submenu must start collapsed in phone drawer');
          assert.equal(drawerTree.disclosureExpanded, 'false');
          assert.ok(drawerTree.hiddenControls.every((d) => d === 'none'), `redundant WP submenu icons must be removed/hidden: ${JSON.stringify(drawerTree.hiddenControls)}`);
          assert.equal(drawerTree.horizontalOverflow, false, 'phone drawer sidebar must not overflow horizontally');
          assert.deepEqual(drawerTree.missing, [], `phone drawer missing pages: ${JSON.stringify(drawerTree.missing)}`);
          for (const title of topLevelPageTitles) {
            const link = drawerTree.links.find((l) => l.text === title);
            assert.ok(link && link.width > 0 && link.height > 0 && link.visibility === 'visible' && link.opacity === '1', `phone drawer top-level link ${title} must be immediately visible`);
            assert.equal(link.inClip, true, `phone drawer link ${title} must not be clipped`);
            assert.equal(link.hitsSelf, true, `phone drawer link ${title} must be hit-testable`);
          }
          // Expanding the nested branch inside the phone drawer reveals Nested Guide in static flow
          await clickVisibleElement(targetViewPage, '#gd-sidebar-dialog button.gd-nav-toggle', {
            label: 'phone drawer nested branch toggle',
          });
          const drawerExpanded = await inspectSidebarTree('#gd-sidebar-dialog', expectedPageTitles, 'Home');
          assert.equal(drawerExpanded.submenuHidden, false, 'clicking phone drawer toggle must expand nested submenu');
          assert.equal(drawerExpanded.submenuPosition, 'static', 'phone drawer submenu must stay in static flow');
          assert.equal(drawerExpanded.disclosureExpanded, 'true');
          const drawerNested = drawerExpanded.links.find((l) => l.text === 'Nested Guide');
          assert.ok(drawerNested && drawerNested.width > 0 && drawerNested.height > 0 && drawerNested.visibility === 'visible' && drawerNested.opacity === '1', 'expanded phone drawer Nested Guide link must be visible');
          assert.equal(drawerNested.inClip, true, 'expanded phone drawer Nested Guide link must not be clipped');
          assert.equal(drawerNested.hitsSelf, true, 'expanded phone drawer Nested Guide link must be hit-testable');
          await clickVisibleElement(targetViewPage, '#gd-sidebar-dialog .gd-sidebar-close', {
            label: 'phone sidebar drawer close button',
          });
          await targetViewPage.waitFor(
            'phone sidebar drawer closed',
            `document.querySelector('button[data-gutendocs-toggle="sidebar"]')?.getAttribute('aria-expanded') === 'false'
              && !document.querySelector('#gd-sidebar-dialog')?.open`,
            10_000,
          );
          await clickVisibleElement(targetViewPage, 'button[data-gutendocs-toggle="sidebar"]', {
            label: 'phone sidebar drawer toggle reopen',
          });
          await targetViewPage.waitFor(
            'phone sidebar drawer reopened',
            `Boolean(document.querySelector('#gd-sidebar-dialog')?.open)`,
            10_000,
          );
          await clickVisibleElement(targetViewPage, '#gd-sidebar-dialog a[href*="/draft-guide/"]', {
            label: 'phone drawer Draft Guide link',
          });
          await targetViewPage.waitFor(
            'phone drawer navigation landed on draft-guide with drawer closed',
            `location.pathname === '/draft-guide/' && !document.querySelector('#gd-sidebar-dialog')?.open`,
            20_000,
          );
          assert.equal(existsSync(path.join(env.projectDir, 'dist')), false, 'local View browser journey must not write dist/');
          assertCleanBrowserSession(targetViewPage);
          assertCleanBrowserSession(page);
        });
        } finally {
          if (viewTab) await viewTab.close();
        }
      } finally {
        await page.close();
      }
    } finally {
      await env.stop();
    }
  },
);

const XSS_TIP = '<img src=x onerror="window.__gd52Xss=1"> <script>alert(1)</script>';
const EDGE_TIP = 'Long left-edge tooltip text that clamps cleanly inside the mobile viewport';

async function setEditorSelection(page, { matchText, selectMatch = false, insideSelector = null, atEnd = false, atStart = false, endMatchText = null }) {
  await page.waitFor(
    `paragraph containing "${matchText}" mounted in editor canvas`,
    `(() => {
      const blocks = window.wp?.data?.select('core/block-editor')?.getBlocks?.() || [];
      const doc = document.querySelector('iframe[name="editor-canvas"]')?.contentDocument || document;
      const needle = ${JSON.stringify(matchText)};
      const childSel = ${JSON.stringify(insideSelector)};
      return blocks.some((b) => {
        if (b.name !== 'core/paragraph') return false;
        const el = doc.querySelector('[data-block="' + b.clientId + '"]');
        return Boolean(el && (!childSel || el.querySelector(childSel)) && el.textContent.includes(needle));
      });
    })()`,
    20_000,
  );
  const pt = await page.evaluate(({ needle, childSel }) => {
    const iframe = document.querySelector('iframe[name="editor-canvas"]');
    const doc = iframe?.contentDocument || document;
    const off = iframe ? iframe.getBoundingClientRect() : { left: 0, top: 0 };
    const findChild = (el) => !childSel ? el : Array.from(el.querySelectorAll(childSel)).find((n) => n.textContent.includes(needle));
    const block = window.wp.data.select('core/block-editor').getBlocks().find((b) => {
      const el = b.name === 'core/paragraph' && doc.querySelector(`[data-block="${b.clientId}"]`);
      return Boolean(el && findChild(el) && el.textContent.includes(needle));
    });
    if (!block) return null;
    window.wp.data.dispatch('core/block-editor').selectBlock(block.clientId);
    const el = doc.querySelector(`[data-block="${block.clientId}"]`);
    const target = findChild(el);
    target.scrollIntoView({ block: 'center', behavior: 'instant' });
    const r = target.getBoundingClientRect();
    return { clientId: block.clientId, x: off.left + r.left + r.width / 2, y: off.top + r.top + r.height / 2 };
  }, { args: [{ needle: matchText, childSel: insideSelector }] });
  assert.ok(pt, `Expected paragraph containing "${matchText}"`);
  await page.raw.mouseClick(pt.x, pt.y);
  const ok = await page.evaluate(({ clientId, needle, shouldSelect, childSel, collapseEnd, collapseStart, endNeedle }) => {
    const doc = document.querySelector('iframe[name="editor-canvas"]')?.contentDocument || document;
    const el = doc.querySelector(`[data-block="${clientId}"]`);
    const ed = el.matches('[contenteditable="true"]') ? el : el.querySelector('[contenteditable="true"]') || el;
    ed.focus();
    const findTextNode = (root, text) => {
      const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n; (n = walker.nextNode()); ) {
        const i = (n.nodeValue || '').indexOf(text);
        if (i !== -1) return { node: n, index: i };
      }
      return null;
    };
    const root = childSel ? Array.from(el.querySelectorAll(childSel)).find((n) => n.textContent.includes(needle)) : ed;
    const startHit = root ? findTextNode(root, needle) : null;
    if (!startHit) return false;
    const range = doc.createRange();
    if (endNeedle) {
      const endHit = findTextNode(ed, endNeedle);
      if (!endHit) return false;
      range.setStart(startHit.node, startHit.index);
      range.setEnd(endHit.node, endHit.index + Math.min(2, endNeedle.length));
    } else {
      const pos = collapseStart ? startHit.index : collapseEnd ? startHit.index + needle.length : startHit.index + Math.min(1, needle.length);
      range.setStart(startHit.node, shouldSelect ? startHit.index : pos);
      range.setEnd(startHit.node, shouldSelect ? startHit.index + needle.length : pos);
    }
    const sel = doc.defaultView.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    doc.dispatchEvent(new Event('selectionchange'));
    return true;
  }, { args: [{ clientId: pt.clientId, needle: matchText, shouldSelect: selectMatch, childSel: insideSelector, collapseEnd: atEnd, collapseStart: atStart, endNeedle: endMatchText }] });
  assert.equal(ok, true, `Failed to place selection on "${matchText}"`);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

async function useTooltipToolbar(page, { click = false, label = 'Tooltip' } = {}) {
  const barSel = '.block-editor-block-toolbar button, [aria-label="Block tools"] button';
  const menuSel = '[role="menuitem"], .components-dropdown-menu__menu button';
  const want = label.toLowerCase();
  await page.waitFor('block toolbar', `Boolean(document.querySelector('.block-editor-block-toolbar, [aria-label="Block tools"]'))`, 5_000);
  const find = (sel) => page.evaluate(({ s, w }) => {
    const btns = Array.from(document.querySelectorAll(s)).filter((b) => b.getBoundingClientRect().width > 0);
    const hit = btns.find((b) => [b.getAttribute('aria-label'), b.textContent].some((t) => (t || '').trim().toLowerCase() === w));
    const el = hit || btns.find((b) => /^more$/i.test((b.getAttribute('aria-label') || b.textContent || '').trim()));
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { isTip: Boolean(hit), x: r.left + r.width / 2, y: r.top + r.height / 2, disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true') };
  }, { args: [{ s: sel, w: want }] });
  let hit = await find(barSel);
  const openedMenu = Boolean(hit && !hit.isTip);
  const moreHit = openedMenu ? hit : null;
  const hasTipMenuItem = `Array.from(document.querySelectorAll(${JSON.stringify(menuSel)})).some((n) => n.getBoundingClientRect().width > 0 && [n.getAttribute('aria-label'), n.textContent].some((t) => (t || '').trim().toLowerCase() === ${JSON.stringify(want)}))`;
  if (openedMenu) {
    await page.raw.mouseClick(moreHit.x, moreHit.y);
    await page.waitFor('More menu', hasTipMenuItem, 5_000);
    hit = await find(menuSel);
  }
  assert.ok(hit?.isTip, `Expected ${label} toolbar button`);
  if (click) {
    assert.equal(hit.disabled, false, `${label} button must be enabled`);
    await page.raw.mouseClick(hit.x, hit.y);
    await page.waitFor(`${label} popover`, `Boolean(document.querySelector('.gd-tooltip-popover'))`, 10_000);
  } else if (openedMenu) {
    await page.raw.mouseClick(moreHit.x, moreHit.y);
    await page.waitFor('More menu closed', `!${hasTipMenuItem}`, 5_000);
  }
  return { disabled: hit.disabled };
}

const editorRevealExpr = (expected) => `([document, document.querySelector('iframe[name="editor-canvas"]')?.contentDocument].filter(Boolean).some((d) =>
  Array.from(d.querySelectorAll('[role="tooltip"], .gd-tooltip-bubble')).some((el) =>
    !el.hidden && !el.querySelector('script, img, form') && !el.closest('[contenteditable="true"], form')
    && (el.textContent || '').trim() === ${JSON.stringify(expected)} && el.getBoundingClientRect().width > 0),
))`;

async function verifyCommentReveal(page, { note, label }) {
  const t = await page.evaluate((encoded) => {
    const el = Array.from(document.querySelectorAll('span.gd-comment[data-gd-comment]')).find((n) => n.getAttribute('data-gd-comment') === encoded);
    if (!el) return null;
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    const r = el.getClientRects()[0] || el.getBoundingClientRect();
    const id = el.getAttribute('aria-describedby') || '';
    const b = id ? document.getElementById(id) : null;
    return { id, tab: el.getAttribute('tabindex'), initHidden: Boolean(b?.hidden), text: b?.textContent ?? null, kids: b?.childElementCount ?? -1, cls: Boolean(b?.classList.contains('gd-tooltip-bubble')), x: r.left + Math.min(10, r.width / 2), y: r.top + r.height / 2 };
  }, { args: [encodeURIComponent(note)] });
  assert.ok(t?.id, `${label}: expected span.gd-comment[aria-describedby]`);
  assert.deepEqual({ tab: t.tab, initHidden: t.initHidden, text: t.text, kids: t.kids, cls: t.cls }, { tab: '0', initHidden: true, text: note, kids: 0, cls: true }, `${label}: comment DOM/a11y`);
  await page.raw.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: t.x, y: t.y });
  await page.waitFor(`${label}: hover reveal`, `${bubbleVis(t.id)} && document.getElementById(${JSON.stringify(t.id)}).getBoundingClientRect().width > 0`, 5_000);
  await page.raw.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 });
  await page.waitFor(`${label}: hover hide`, `!${bubbleVis(t.id)}`, 5_000);
  const focusEl = (mode) => page.evaluate(({ id, m }) => {
    const el = document.querySelector(`span.gd-comment[aria-describedby="${CSS.escape(id)}"]`);
    if (m !== 'focus') el?.blur();
    if (m !== 'blur') el?.focus();
  }, { args: [{ id: t.id, m: mode }] });
  await focusEl('focus');
  await page.waitFor(`${label}: focus reveal`, bubbleVis(t.id), 5_000);
  await sendKey(page, 'Escape', 'Escape', 27);
  await page.waitFor(`${label}: Escape hide`, `!${bubbleVis(t.id)}`, 5_000);
  await focusEl('refocus');
  await page.waitFor(`${label}: refocus reveal`, bubbleVis(t.id), 5_000);
  await focusEl('blur');
  await page.waitFor(`${label}: blur hide`, `!${bubbleVis(t.id)}`, 5_000);
}

async function useTooltipPopover(page, { text = null, icon = null, action = null } = {}) {
  if (text !== null) {
    await clickVisibleElement(page, '.gd-tooltip-popover input[type="text"]', { label: 'popover input' });
    await page.evaluate(() => document.querySelector('.gd-tooltip-popover input[type="text"]')?.select());
    await sendKey(page, 'Backspace', 'Backspace', 8);
    if (text) await page.raw.send('Input.insertText', { text });
  }
  if (icon !== null) {
    const ok = await page.evaluate((val) => {
      const sel = document.querySelector('.gd-tooltip-popover select');
      if (!sel) return false;
      sel.focus();
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, val);
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }, { args: [icon] });
    assert.equal(ok, true, `Expected icon select for ${icon}`);
  }
  if (action) {
    const sel = action === 'apply' ? '.gd-tooltip-popover button[type="submit"]' : '.gd-tooltip-popover button.is-destructive';
    await clickVisibleElement(page, sel, { label: action });
    await page.waitFor(`popover closed (${action})`, `!document.querySelector('.gd-tooltip-popover')`, 5_000);
  }
}

async function canvasSpanPoint(page, sel, attr, val) {
  const pt = await page.evaluate(({ s, a, v }) => {
    const iframe = document.querySelector('iframe[name="editor-canvas"]');
    const doc = iframe?.contentDocument || document;
    const off = iframe ? iframe.getBoundingClientRect() : { left: 0, top: 0 };
    const el = Array.from(doc.querySelectorAll(s)).find((n) => n.getAttribute(a) === v);
    if (!el) return null;
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    return { x: off.left + r.left + Math.min(12, r.width / 2), y: off.top + r.top + r.height / 2 };
  }, { args: [{ s: sel, a: attr, v: encodeURIComponent(val) }] });
  assert.ok(pt, `Expected canvas ${sel} "${val}"`);
  return pt;
}

async function clickCanvasTooltip(page, tipText) {
  const pt = await canvasSpanPoint(page, 'span.gd-tooltip', 'data-gd-tip', tipText);
  await page.raw.mouseClick(pt.x, pt.y);
  await page.waitFor('tooltip popover opened', `Boolean(document.querySelector('.gd-tooltip-popover'))`, 10_000);
}

const getPopoverState = (page) => page.evaluate(() => {
  const pop = document.querySelector('.gd-tooltip-popover');
  const apply = pop?.querySelector('button[type="submit"]');
  return pop && {
    label: pop.querySelector('label')?.textContent?.trim() ?? null,
    text: pop.querySelector('input[type="text"]')?.value ?? '',
    icon: pop.querySelector('select')?.value ?? null,
    hasRemove: Boolean(pop.querySelector('button.is-destructive')),
    applyDisabled: Boolean(apply?.disabled || apply?.getAttribute('aria-disabled') === 'true'),
  };
});

const bubbleVis = (id) => `Boolean(document.getElementById(${JSON.stringify(id)}) && !document.getElementById(${JSON.stringify(id)}).hidden)`;
const EXPECTED_TIPS = 12;

function parseCssRgba(cssColor) {
  const srgb = String(cssColor || '').match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\s*\)/i);
  if (srgb) return { r: Number(srgb[1]), g: Number(srgb[2]), b: Number(srgb[3]), a: srgb[4] === undefined ? 1 : Number(srgb[4]) };
  const rgb = String(cssColor || '').match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
  assert.ok(rgb, `Expected rgb()/rgba()/color(srgb) string, got "${cssColor}"`);
  return { r: Number(rgb[1]) / 255, g: Number(rgb[2]) / 255, b: Number(rgb[3]) / 255, a: rgb[4] === undefined ? 1 : Number(rgb[4]) };
}

function compositeOver(fg, bg) {
  const a = fg.a;
  return { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a), a: 1 };
}

function linearLuminance({ r, g, b }) {
  const lin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastRatio(c1, c2) {
  const l1 = linearLuminance(c1);
  const l2 = linearLuminance(c2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

async function setPageThemeMode(page, mode) {
  await page.evaluate((val) => {
    const sel = document.querySelector('[data-gd-theme-select]');
    if (!sel) throw new Error('Missing theme switcher select');
    sel.value = val;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  }, { args: [mode] });
}

async function verifyTooltipContrast(page, { label, dark }) {
  // Measure all 4 icons in their unfocused resting state first (including ::before glyph rendering)
  const resting = await page.evaluate(() => {
    document.activeElement?.blur?.();
    const htmlBg = getComputedStyle(document.documentElement).backgroundColor;
    const bodyBg = getComputedStyle(document.body).backgroundColor;
    const icons = ['info', 'help', 'warning', 'tip'].map((name) => {
      const btn = document.querySelector(`button.gd-tooltip[data-gd-icon="${name}"]`);
      const r = btn?.getBoundingClientRect();
      const s = btn ? getComputedStyle(btn) : null;
      const b = btn ? getComputedStyle(btn, '::before') : null;
      const mask = b ? (b.maskImage !== 'none' || b.webkitMaskImage !== 'none') : false;
      return {
        name,
        w: r?.width ?? 0,
        h: r?.height ?? 0,
        opacity: Number(s?.opacity ?? 0),
        bg: s?.backgroundColor ?? '',
        glyphBg: b?.backgroundColor ?? '',
        glyphOpacity: Number(b?.opacity ?? 0),
        glyphW: Number.parseFloat(b?.width || '0'),
        glyphH: Number.parseFloat(b?.height || '0'),
        hasMask: mask,
      };
    });
    return { htmlBg, bodyBg, icons };
  });

  const white = { r: 1, g: 1, b: 1, a: 1 };
  const pageBg = compositeOver(parseCssRgba(resting.bodyBg), compositeOver(parseCssRgba(resting.htmlBg), white));
  const pageLum = linearLuminance(pageBg);
  assert.ok(dark ? pageLum < 0.1 : pageLum > 0.7, `${label}: expected ${dark ? 'dark' : 'light'} page bg, got lum=${pageLum.toFixed(3)} (${resting.bodyBg})`);

  for (const ic of resting.icons) {
    assert.ok(ic.w > 0 && ic.h > 0 && ic.opacity > 0, `${label}: icon ${ic.name} button must be visible`);
    assert.ok(ic.hasMask && ic.glyphW > 0 && ic.glyphH > 0 && ic.glyphOpacity > 0, `${label}: icon ${ic.name} ::before glyph must render`);
    const rawBg = parseCssRgba(ic.bg);
    const badgeBg = compositeOver({ ...rawBg, a: rawBg.a * ic.opacity }, pageBg);
    const rawFg = parseCssRgba(ic.glyphBg);
    const effectiveFgAlpha = rawFg.a * ic.opacity * ic.glyphOpacity;
    const vsBadge = contrastRatio(compositeOver({ ...rawFg, a: effectiveFgAlpha }, badgeBg), badgeBg);
    const vsPage = contrastRatio(compositeOver({ ...rawFg, a: effectiveFgAlpha }, pageBg), pageBg);
    assert.ok(vsBadge >= 3.0, `${label}: ${ic.name} icon contrast vs badge must be >= 3:1, got ${vsBadge.toFixed(2)}`);
    assert.ok(vsPage >= 3.0, `${label}: ${ic.name} icon contrast vs page must be >= 3:1, got ${vsPage.toFixed(2)}`);
  }

  const warnId = await page.evaluate(() => {
    const btn = document.querySelector('button.gd-tooltip[data-gd-icon="warning"]');
    btn?.scrollIntoView({ block: 'center', behavior: 'instant' });
    btn?.focus();
    return btn?.getAttribute('aria-describedby') ?? null;
  });
  assert.ok(warnId, `${label}: expected warning tooltip trigger`);
  await page.waitFor(`${label}: bubble open`, bubbleVis(warnId), 5_000);
  try {
    const bubble = await page.evaluate((id) => {
      const el = document.getElementById(id);
      const bs = el ? getComputedStyle(el) : null;
      return {
        opacity: Number(bs?.opacity ?? 0),
        color: bs?.color ?? '',
        bg: bs?.backgroundColor ?? '',
        borderColor: bs?.borderTopColor ?? '',
        borderWidth: Number.parseFloat(bs?.borderTopWidth || '0'),
      };
    }, { args: [warnId] });

    assert.ok(bubble.opacity > 0, `${label}: open bubble must be visible`);
    const rawBubbleBg = parseCssRgba(bubble.bg);
    const bubbleBg = compositeOver({ ...rawBubbleBg, a: rawBubbleBg.a * bubble.opacity }, pageBg);
    const rawBubbleFg = parseCssRgba(bubble.color);
    const bubbleFg = compositeOver({ ...rawBubbleFg, a: rawBubbleFg.a * bubble.opacity }, bubbleBg);
    const textContrast = contrastRatio(bubbleFg, bubbleBg);
    const surfaceContrast = contrastRatio(bubbleBg, pageBg);
    const rawBorder = parseCssRgba(bubble.borderColor);
    const borderContrast = bubble.borderWidth >= 1
      ? contrastRatio(compositeOver({ ...rawBorder, a: rawBorder.a * bubble.opacity }, pageBg), pageBg)
      : 1;
    assert.ok(textContrast >= 4.5, `${label}: bubble text contrast must be >= 4.5:1, got ${textContrast.toFixed(2)}`);
    assert.ok(
      Math.max(surfaceContrast, borderContrast) >= 3.0,
      `${label}: bubble separation (surface=${surfaceContrast.toFixed(2)}, border=${borderContrast.toFixed(2)}) must be >= 3:1`,
    );
  } finally {
    await sendKey(page, 'Escape', 'Escape', 27);
    await page.waitFor(`${label}: bubble closed`, `!${bubbleVis(warnId)}`, 5_000);
  }
}

async function verifySurfaceSmoke(page, { origin, label, expectToc, checkToggle = false, checkPlain = true }) {
  const assets = () => page.evaluate(() => {
    const js = Array.from(document.querySelectorAll('script[src]')).find((el) => /(?:^|\/)tooltip-view(?:-[a-f0-9]+)?\.js/i.test(el.getAttribute('src') || ''));
    return {
      markers: document.querySelectorAll('.gd-tooltip').length,
      css: Array.from(document.querySelectorAll('link[rel="stylesheet"]')).some((el) => /(?:^|\/)inline(?:-[a-f0-9]+)?\.css/i.test(el.getAttribute('href') || '')),
      js: Boolean(js),
      deferred: Boolean(js?.defer || js?.hasAttribute('defer')),
      commentLeak: /gd-comment|data-gd-comment|comment-view/i.test(document.documentElement.innerHTML),
    };
  });
  if (checkPlain) {
    await page.navigate(`${origin}/plain/`);
    await page.waitFor(`${label}: plain`, `document.readyState === 'complete' && document.body.innerText.includes('no tooltips')`, 20_000);
    assert.deepEqual(await assets(), { markers: 0, css: false, js: false, deferred: false, commentLeak: false }, `${label}: plain page assets`);
  }

  await page.navigate(`${origin}/`);
  await page.waitFor(`${label}: triggers`, `document.querySelectorAll('button.gd-tooltip[aria-describedby]').length >= ${EXPECTED_TIPS}`, 20_000);
  const { commentLeak: _ignored, ...homeAssets } = await assets();
  assert.deepEqual(homeAssets, { markers: EXPECTED_TIPS, css: true, js: true, deferred: true }, `${label}: tooltip assets`);
  const audit = await page.evaluate(({ xss, checkToc }) => {
    const ids = new Set();
    const iconsSeen = new Set();
    let bad = 0;
    let xssMatch = false;
    const byText = new Map();
    for (const btn of document.querySelectorAll('button[type="button"].gd-tooltip')) {
      const id = btn.getAttribute('aria-describedby') || '';
      const tip = id && document.getElementById(id);
      const invalid = !id || ids.has(id) || !tip || tip.getAttribute('role') !== 'tooltip' || !tip.hidden
        || !btn.hasAttribute('data-pagefind-ignore') || !tip.hasAttribute('data-pagefind-ignore')
        || btn.textContent !== '' || !(btn.getAttribute('aria-label') || '').trim() || tip.closest('h1,h2,h3,h4,h5,h6');
      if (invalid) bad += 1;
      ids.add(id);
      iconsSeen.add(btn.getAttribute('data-gd-icon'));
      if (tip) byText.set(tip.textContent, btn);
      if (tip?.textContent === xss && !tip.querySelector('*')) xssMatch = true;
    }
    const linkBtn = byText.get('Link tip');
    const codeBtn = byText.get('Code tip');
    const linkPrev = linkBtn?.previousSibling;
    const codePrev = codeBtn?.previousSibling;
    const linkPath = linkPrev?.nodeType === 1 && linkPrev.tagName === 'A'
      ? new URL(linkPrev.getAttribute('href') || '', location.href).pathname
      : '';
    const h2 = document.getElementById('overview');
    const tocA = document.querySelector('[data-gutendocs="toc"] a[href="#overview"]');
    const bodyText = document.body.innerText;
    return {
      bad,
      xssMatch,
      xssRan: window.__gd52Xss !== undefined,
      allIconsOk: ['info', 'help', 'warning', 'tip'].every((name) => iconsSeen.has(name)),
      headingOk: Boolean(h2 && !h2.textContent.includes('HiddenHeadingTip')),
      tocOk: !checkToc || Boolean(tocA && !tocA.textContent.includes('HiddenHeadingTip')),
      escapesOk: Boolean(
        byText.has('Esc ] \\ | ok')
        && byText.has('Pipe | cell')
        && bodyText.includes('Escapes :tooltip[LitTip]')
        && !bodyText.includes('\\:tooltip[LitTip]'),
      ),
      adjacentOk: Boolean(
        linkBtn && !linkBtn.closest('a, code') && linkPrev?.nodeType === 1 && linkPrev.tagName === 'A' && linkPath.endsWith('/plain/')
        && codeBtn && !codeBtn.closest('a, code') && codePrev?.nodeType === 1 && codePrev.tagName === 'CODE'
        && codeBtn.getAttribute('data-gd-icon') === 'warning',
      ),
    };
  }, { args: [{ xss: XSS_TIP, checkToc: expectToc }] });
  assert.deepEqual(
    audit,
    { bad: 0, xssMatch: true, xssRan: false, allIconsOk: true, headingOk: true, tocOk: true, escapesOk: true, adjacentOk: true },
    `${label}: DOM/XSS/icons/heading/escape/adjacent audit`,
  );
  if (checkToggle) {
    // Click the tooltip directly after the link to confirm it opens without triggering link navigation
    const linkTip = await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button.gd-tooltip[aria-describedby]')).find(
        (b) => document.getElementById(b.getAttribute('aria-describedby'))?.textContent === 'Link tip',
      );
      if (!btn) return null;
      btn.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = btn.getBoundingClientRect();
      return { id: btn.getAttribute('aria-describedby'), x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    assert.ok(linkTip, `${label}: expected Link tip trigger`);
    await page.raw.mouseClick(linkTip.x, linkTip.y);
    await page.waitFor(`${label}: link-adjacent toggle open`, bubbleVis(linkTip.id), 5_000);
    assert.equal(await page.evaluate(() => location.pathname), '/', `${label}: clicking Link tip must not navigate link`);
    await sendKey(page, 'Escape', 'Escape', 27);
    await page.waitFor(`${label}: link-adjacent toggle close`, `!${bubbleVis(linkTip.id)}`, 5_000);
  }
}

test('Browser journey: inline tooltips & comments in Gutenberg, View, preview, bundled dist/, and bare custom theme', { skip: GD29_SKIP_REASON, timeout: 240_000 }, async (t) => {
  const COMMENT_ADDED = 'AddedNote <script>x</script>';
  const COMMENT_EDITED = 'GD53_NOTE_EDITED';
  const seedPages = {
    'pages/plain.md': '---\ntitle: Plain Page\norder: 2\n---\n\nPlain page with no tooltips.\n',
    'pages/comment-only.md': '---\ntitle: Comment Only\norder: 3\n---\n\nOnly :comment[GD53_NOTE_SOLO]MarkedOnly:comment[] here.\n',
    'posts/comment-post.md': '# :comment[GD53_NOTE_TITLE]Promoted Post Title:comment[]\n\nPost body about PromotedPostBody.\n',
    'pages/index.md': [
      '---', 'title: Tooltip Demo', 'order: 1', 'feed: true', '---', '',
      '## Overview :tooltip[HiddenHeadingTip]{icon=help}', '',
      'CursorHere end. SelectedTerm here.', '',
      '## :comment[GD53_NOTE_SECTION]Guide Section:comment[]', '',
      'CommentTarget :comment[GD53_NOTE_INITIAL]**StrongMark** [LinkMark](https://example.com/mark) :tooltip[NestedTip]:comment[] and :comment[RemoveMe]DropWrap:comment[].', '',
      'Literal `:comment[LitCode]` and \\:comment[LitEsc]Text\\:comment[].', '',
      '```md\n:comment[LitFence]Keep:comment[]\n```', '',
      'First :tooltip[Alpha tip] and second :tooltip[Beta tip]{icon=warning} done.', '',
      `Edge :tooltip[${EDGE_TIP}] and XSS :tooltip[${XSS_TIP}]{icon=warning}.`, '',
      'Escapes \\:tooltip[LitTip] and :tooltip[Esc \\] \\\\ | ok].', '',
      '| Col |\n| :--- |\n| :tooltip[Pipe \\| cell]{icon=tip} |', '',
      'Visit [Plain Page](./plain.md) or run `codeSpan` before build, or see [Docs Link](https://example.com)', '', '__KeepBold__', '', '+  KeepItem', '',
    ].join('\n'),
  };
  const env = await createDirectBrowserEnv({ seedPages });
  const distDir = path.join(env.projectDir, 'dist');
  let editStopped = false;
  const stopEditOnce = async () => {
    if (!editStopped) {
      editStopped = true;
      await env.edit.stop();
    }
  };
  try {
    const page = await env.newPage();
    try {
      await t.test('Gutenberg editor insert, edit, remove, guards, save, and reload', async () => {
        await page.navigate(env.pagesUrl);
        await page.waitFor('Pages list', `Boolean(document.querySelector('#the-list a.row-title'))`, 30_000);
        await clickVisibleElement(page, /^Tooltip Demo$/i, { label: 'Tooltip Demo link' });
        await page.waitForEditorReady();
        const reg = await page.evaluate(() => ({
          f: Boolean(window.wp.data.select('core/rich-text')?.getFormatType?.('gutendocs/tooltip')),
          cf: Boolean(window.wp.data.select('core/rich-text')?.getFormatType?.('gutendocs/comment')),
          b: Boolean(window.wp.blocks?.getBlockType?.('gutendocs/tooltip') || window.wp.blocks?.getBlockType?.('gutendocs/comment')),
        }));
        assert.deepEqual(reg, { f: true, cf: true, b: false });

        await setEditorSelection(page, { matchText: 'CursorHere', atEnd: true });
        await useTooltipToolbar(page, { click: true });
        assert.deepEqual(await getPopoverState(page), { label: 'Tooltip text', text: '', icon: 'info', hasRemove: false, applyDisabled: true });
        await useTooltipPopover(page, { text: '   ' });
        assert.equal((await getPopoverState(page)).applyDisabled, true);
        await useTooltipPopover(page, { text: 'Cancelled' });
        await sendKey(page, 'Escape', 'Escape', 27);
        await page.waitFor('Escape closes popover', `!document.querySelector('.gd-tooltip-popover')`, 5_000);
        const afterEsc = await page.evaluate(() => {
          const iframe = document.querySelector('iframe[name="editor-canvas"]');
          const active = (iframe?.contentDocument || document).activeElement;
          return {
            inCanvas: Boolean((iframe && document.activeElement === iframe) || active?.closest?.('[contenteditable="true"]')),
            mutated: window.wp.data.select('core/editor').getEditedPostContent().includes('Cancelled'),
          };
        });
        assert.deepEqual(afterEsc, { inCanvas: true, mutated: false });

        await setEditorSelection(page, { matchText: 'CursorHere', atEnd: true });
        await useTooltipToolbar(page, { click: true });
        await useTooltipPopover(page, { text: 'Cursor tip', action: 'apply' });
        await setEditorSelection(page, { matchText: 'SelectedTerm', selectMatch: true });
        await useTooltipToolbar(page, { click: true });
        await useTooltipPopover(page, { text: 'Term explanation', icon: 'help', action: 'apply' });
        const content = await page.evaluate(() => window.wp.data.select('core/editor').getEditedPostContent());
        assert.ok(content.includes('SelectedTerm<span data-gd-tip="Term%20explanation" data-gd-icon="help" class="gd-tooltip"></span>'));

        await clickCanvasTooltip(page, 'Beta tip');
        assert.deepEqual(await getPopoverState(page), { label: 'Tooltip text', text: 'Beta tip', icon: 'warning', hasRemove: true, applyDisabled: false });
        await useTooltipPopover(page, { action: 'remove' });
        await clickCanvasTooltip(page, 'Alpha tip');
        await useTooltipPopover(page, { text: 'Edited tip', icon: 'tip', action: 'apply' });

        await setEditorSelection(page, { matchText: 'codeSpan', insideSelector: 'code' });
        assert.equal((await useTooltipToolbar(page)).disabled, true);
        await setEditorSelection(page, { matchText: 'Span', selectMatch: true, insideSelector: 'code' });
        assert.equal((await useTooltipToolbar(page)).disabled, true);
        await setEditorSelection(page, { matchText: 'Plain Page', insideSelector: 'a' });
        assert.equal((await useTooltipToolbar(page)).disabled, true);
        await setEditorSelection(page, { matchText: 'Plain', selectMatch: true, insideSelector: 'a' });
        assert.equal((await useTooltipToolbar(page)).disabled, true);
        await setEditorSelection(page, { matchText: 'Page', selectMatch: true, insideSelector: 'a' });
        assert.equal((await useTooltipToolbar(page)).disabled, true);
        await setEditorSelection(page, { matchText: 'Visit ', endMatchText: 'Plain' });
        assert.equal((await useTooltipToolbar(page)).disabled, true);
        await setEditorSelection(page, { matchText: 'Page', insideSelector: 'a', endMatchText: ' or' });
        assert.equal((await useTooltipToolbar(page)).disabled, true);

        // GD-72: cursor immediately after link or mid-paragraph/end-of-paragraph code/link enables Tooltip and inserts outside <a>/<code>
        await setEditorSelection(page, { matchText: ' before build', atStart: true });
        assert.equal((await useTooltipToolbar(page)).disabled, false);
        await setEditorSelection(page, { matchText: 'Plain Page', insideSelector: 'a', atEnd: true });
        await useTooltipToolbar(page, { click: true });
        await useTooltipPopover(page, { text: 'Link tip', action: 'apply' });
        await setEditorSelection(page, { matchText: 'codeSpan', insideSelector: 'code', atEnd: true });
        await useTooltipToolbar(page, { click: true });
        await useTooltipPopover(page, { text: 'Code tip', icon: 'warning', action: 'apply' });
        await setEditorSelection(page, { matchText: 'Docs Link', insideSelector: 'a', atEnd: true });
        await useTooltipToolbar(page, { click: true });
        await useTooltipPopover(page, { text: 'End link tip', action: 'apply' });
        const afterBoundaryContent = await page.evaluate(() => window.wp.data.select('core/editor').getEditedPostContent());
        assert.ok(
          afterBoundaryContent.includes('>Plain Page</a><span data-gd-tip="Link%20tip" data-gd-icon="info" class="gd-tooltip"></span>'),
          afterBoundaryContent,
        );
        assert.ok(
          afterBoundaryContent.includes('<code>codeSpan</code><span data-gd-tip="Code%20tip" data-gd-icon="warning" class="gd-tooltip"></span> before build'),
          afterBoundaryContent,
        );
        assert.ok(
          afterBoundaryContent.includes('>Docs Link</a><span data-gd-tip="End%20link%20tip" data-gd-icon="info" class="gd-tooltip"></span>'),
          afterBoundaryContent,
        );

        // GD-53: collapsed disabled, select-to-add, caret edit/remove, and hover + caret reveal in Gutenberg
        await setEditorSelection(page, { matchText: 'CommentTarget', atEnd: true });
        assert.equal((await useTooltipToolbar(page, { label: 'Comment' })).disabled, true);
        await setEditorSelection(page, { matchText: 'CommentTarget', selectMatch: true });
        await useTooltipToolbar(page, { label: 'Comment', click: true });
        assert.deepEqual(await getPopoverState(page), { label: 'Comment text', text: '', icon: null, hasRemove: false, applyDisabled: true });
        await useTooltipPopover(page, { text: COMMENT_ADDED, action: 'apply' });

        await setEditorSelection(page, { matchText: 'StrongMark', insideSelector: 'span.gd-comment' });
        await useTooltipToolbar(page, { label: 'Comment', click: true });
        assert.deepEqual(await getPopoverState(page), { label: 'Comment text', text: 'GD53_NOTE_INITIAL', icon: null, hasRemove: true, applyDisabled: false });
        await useTooltipPopover(page, { text: COMMENT_EDITED, action: 'apply' });

        await setEditorSelection(page, { matchText: 'DropWrap', insideSelector: 'span.gd-comment' });
        await useTooltipToolbar(page, { label: 'Comment', click: true });
        await useTooltipPopover(page, { action: 'remove' });

        await page.waitFor('caret reveal hidden before entry', `!${editorRevealExpr(COMMENT_ADDED)}`, 5_000);
        await setEditorSelection(page, { matchText: 'CommentTarget', insideSelector: 'span.gd-comment' });
        await page.waitFor('Gutenberg caret comment reveal', editorRevealExpr(COMMENT_ADDED), 5_000);
        assert.equal(await page.evaluate(() => {
          const iframe = document.querySelector('iframe[name="editor-canvas"]');
          const d = iframe?.contentDocument || document;
          const n = d.defaultView.getSelection()?.anchorNode;
          const focused = iframe ? document.activeElement === iframe : Boolean(d.activeElement?.closest?.('[contenteditable="true"]'));
          return focused && Boolean((n?.nodeType === 3 ? n.parentElement : n)?.closest?.('span.gd-comment'));
        }), true, 'caret reveal must keep focus and selection in editable canvas');
        await sendKey(page, 'Escape', 'Escape', 27);
        await page.waitFor('caret reveal hidden on Escape', `!${editorRevealExpr(COMMENT_ADDED)}`, 5_000);

        await setEditorSelection(page, { matchText: 'DropWrap', atEnd: true });
        const hovComment = await canvasSpanPoint(page, 'span.gd-comment', 'data-gd-comment', COMMENT_EDITED);
        await page.raw.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hovComment.x, y: hovComment.y });
        await page.waitFor('Gutenberg hover comment reveal', editorRevealExpr(COMMENT_EDITED), 5_000);
        await page.raw.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 });
        await page.waitFor('hover reveal hidden after leave', `!${editorRevealExpr(COMMENT_EDITED)}`, 5_000);

        const baseHash = await page.evaluate(() => window.gutendocsEditorSync.getState().baseHash);
        await typeIntoFirstParagraph(page, ' SavedMarker');
        await clickVisibleElement(page, /^(Save|Update)$/i, { label: 'Save' });
        await page.waitFor('saved', `window.gutendocsEditorSync.getState().baseHash !== ${JSON.stringify(baseHash)} && !window.wp.data.select('core/editor').isSavingPost() && !window.wp.data.select('core/editor').isEditedPostDirty()`, 30_000);
        const disk = readFileSync(path.join(env.projectDir, 'docs', 'pages', 'index.md'), 'utf8');
        assert.ok(disk.includes('CursorHere:tooltip[Cursor tip] end. SelectedTerm:tooltip[Term explanation]{icon=help} here. SavedMarker'), disk);
        assert.ok(disk.includes('Visit [Plain Page](./plain.md):tooltip[Link tip] or run `codeSpan`:tooltip[Code tip]{icon=warning} before build, or see [Docs Link](https://example.com):tooltip[End link tip]'), disk);
        assert.ok(disk.includes(`:comment[${COMMENT_ADDED}]CommentTarget:comment[] :comment[${COMMENT_EDITED}]**StrongMark** [LinkMark](https://example.com/mark) :tooltip[NestedTip]:comment[] and DropWrap.`), disk);
        assert.ok(disk.includes('__KeepBold__') && disk.includes('+  KeepItem') && !disk.includes('<!-- wp:paragraph -->'), disk);
        assert.match(disk, /First :tooltip\[Edited tip\]\{icon=tip\} and second\s+done\./);
        assert.equal(disk.includes('Beta tip') || disk.includes('RemoveMe'), false);

        const reloaded = page.raw.waitForLoad(30_000);
        reloaded.catch(() => {});
        await page.raw.send('Page.reload', { ignoreCache: true });
        await reloaded;
        await page.waitForEditorReady();
        await page.waitFor(
          'reloaded tooltips and comments mounted',
          `(() => {
            const d = document.querySelector('iframe[name="editor-canvas"]')?.contentDocument || document;
            return d.querySelectorAll('span.gd-tooltip').length >= ${EXPECTED_TIPS} && d.querySelectorAll('span.gd-comment').length >= 3;
          })()`,
          20_000,
        );
        const reloadedMarkers = await page.evaluate(() => {
          const doc = document.querySelector('iframe[name="editor-canvas"]')?.contentDocument || document;
          const tipEls = Array.from(doc.querySelectorAll('span.gd-tooltip'));
          return {
            tips: tipEls.map((el) => [el.getAttribute('data-gd-tip'), el.getAttribute('data-gd-icon')]),
            nestedInBlocked: tipEls.filter((el) => Boolean(el.closest('a, code'))).length,
            comments: Array.from(doc.querySelectorAll('span.gd-comment')).map((el) => el.getAttribute('data-gd-comment')),
          };
        });
        assert.equal(reloadedMarkers.nestedInBlocked, 0, 'reloaded tooltip markers must not nest inside <a> or <code>');
        for (const [expected, icon] of [
          ['HiddenHeadingTip', 'help'], ['Cursor tip', 'info'], ['Term explanation', 'help'], ['Edited tip', 'tip'],
          ['NestedTip', 'info'], ['Link tip', 'info'], ['Code tip', 'warning'], ['End link tip', 'info'],
          ['Esc ] \\ | ok', 'info'], ['Pipe | cell', 'tip'], [EDGE_TIP, 'info'], [XSS_TIP, 'warning'],
        ]) {
          assert.ok(
            reloadedMarkers.tips.some(([t, ic]) => t === encodeURIComponent(expected) && ic === icon),
            `Expected reloaded tooltip "${expected}" with icon="${icon}"`,
          );
        }
        for (const expected of [COMMENT_ADDED, COMMENT_EDITED, 'GD53_NOTE_SECTION']) {
          assert.ok(reloadedMarkers.comments.includes(encodeURIComponent(expected)), expected);
        }

        // GD-76: Gutenberg Document Settings panel shows resolved default pattern title and provenance
        await page.evaluate(() => {
          window.wp.data.dispatch('core/edit-post')?.openGeneralSidebar?.('edit-post/document');
          window.wp.data.dispatch('core/interface')?.enableComplementaryArea?.('core', 'edit-post/document');
        });
        await page.waitFor(
          'Gutendocs SEO title control rendered',
          `(() => {
            const panel = document.querySelector('.gutendocs-document-panel');
            if (!panel) return false;
            if (!panel.classList.contains('is-opened') && !panel.dataset.gdOpening) {
              panel.dataset.gdOpening = '1';
              panel.querySelector('.components-panel__body-toggle')?.click();
            }
            return Array.from(panel.querySelectorAll('label')).some((l) => l.textContent.trim() === 'SEO title');
          })()`,
          10_000,
        );
        const seoPanelState = await page.evaluate(() => {
          const panel = document.querySelector('.gutendocs-document-panel');
          const label = Array.from(panel.querySelectorAll('label')).find((l) => l.textContent.trim() === 'SEO title');
          const input = label?.htmlFor
            ? document.getElementById(label.htmlFor)
            : label?.closest('.components-base-control')?.querySelector('input');
          const fieldWrap = input?.closest('.components-base-control')?.parentElement;
          return {
            value: input?.value ?? null,
            placeholder: input?.placeholder ?? null,
            hasReset: Boolean(fieldWrap?.querySelector('button[aria-label*="SEO title"]')),
            provenance: window.gutendocsDocumentPanelState?.provenance?.['seo.title'] ?? null,
          };
        });
        assert.deepEqual(seoPanelState, {
          value: '',
          placeholder: `Tooltip Demo | ${env.edit.config.siteTitle}`,
          hasReset: false,
          provenance: 'builtin',
        });

        // GD-79: Gutendocs panel shows Navigation > Navigation title, saves navTitle to frontmatter, keeps admin Pages list on title, and resets cleanly
        const readNavTitleControl = () =>
          page.evaluate(() => {
            const panel = document.querySelector('.gutendocs-document-panel');
            const headings = Array.from(panel?.querySelectorAll('h3, h4, strong, .gutendocs-document-panel__group-title') || [])
              .map((el) => el.textContent.trim())
              .filter(Boolean);
            const label = Array.from(panel?.querySelectorAll('label') || []).find((l) => l.textContent.trim() === 'Navigation title');
            const input = label?.htmlFor
              ? document.getElementById(label.htmlFor)
              : label?.closest('.components-base-control')?.querySelector('input');
            const fieldWrap = input?.closest('.components-base-control')?.parentElement;
            return {
              hasNavigationHeading: headings.includes('Navigation') || Boolean(panel?.textContent?.includes('Navigation')),
              value: input?.value ?? null,
              placeholder: input?.placeholder ?? null,
              hasReset: Boolean(fieldWrap?.querySelector('button[aria-label*="Navigation title"]')),
              provenance: window.gutendocsDocumentPanelState?.provenance?.navTitle ?? null,
            };
          });
        assert.deepEqual(await readNavTitleControl(), {
          hasNavigationHeading: true,
          value: '',
          placeholder: 'Tooltip Demo',
          hasReset: false,
          provenance: 'builtin',
        });

        const hashBeforeNavSet = await page.evaluate(() => window.gutendocsEditorSync.getState().baseHash);
        await page.evaluate(() => {
          const panel = document.querySelector('.gutendocs-document-panel');
          const label = Array.from(panel.querySelectorAll('label')).find((l) => l.textContent.trim() === 'Navigation title');
          const input = label?.htmlFor
            ? document.getElementById(label.htmlFor)
            : label?.closest('.components-base-control')?.querySelector('input');
          input.focus();
        });
        await page.raw.send('Input.insertText', { text: 'Short Home' });
        await page.waitFor(
          'Navigation title value & Reset button visible',
          `(() => {
            const panel = document.querySelector('.gutendocs-document-panel');
            const label = Array.from(panel?.querySelectorAll('label') || []).find((l) => l.textContent.trim() === 'Navigation title');
            const input = label?.htmlFor ? document.getElementById(label.htmlFor) : label?.closest('.components-base-control')?.querySelector('input');
            const wrap = input?.closest('.components-base-control')?.parentElement;
            return input?.value === 'Short Home' && Boolean(wrap?.querySelector('button[aria-label*="Navigation title"]'));
          })()`,
          5_000,
        );
        await clickVisibleElement(page, /^(Save|Update)$/i, { label: 'Save navTitle' });
        await page.waitFor(
          'navTitle saved',
          `window.gutendocsEditorSync.getState().baseHash !== ${JSON.stringify(hashBeforeNavSet)} && !window.wp.data.select('core/editor').isSavingPost() && !window.wp.data.select('core/editor').isEditedPostDirty()`,
          30_000,
        );
        const indexMdPath = path.join(env.projectDir, 'docs', 'pages', 'index.md');
        const diskWithNav = readFileSync(indexMdPath, 'utf8');
        assert.match(diskWithNav, /^navTitle: Short Home$/m, diskWithNav);

        // Admin Pages list still displays page title (not navTitle)
        const pagesTab = await env.newPage();
        try {
          await pagesTab.navigate(env.pagesUrl);
          await pagesTab.waitFor('Pages list ready', `Boolean(document.querySelector('#the-list a.row-title'))`, 20_000);
          const rowTitles = await pagesTab.evaluate(() =>
            Array.from(document.querySelectorAll('#the-list a.row-title')).map((a) => a.textContent.trim()),
          );
          assert.ok(rowTitles.includes('Tooltip Demo'), `admin Pages list must keep title "Tooltip Demo", got ${JSON.stringify(rowTitles)}`);
          assert.equal(rowTitles.includes('Short Home'), false, 'admin Pages list must not display navTitle');
        } finally {
          await pagesTab.close();
        }

        // Clicking Reset removes navTitle from Markdown frontmatter on save
        const hashBeforeNavReset = await page.evaluate(() => window.gutendocsEditorSync.getState().baseHash);
        await page.evaluate(() => {
          const panel = document.querySelector('.gutendocs-document-panel');
          const label = Array.from(panel.querySelectorAll('label')).find((l) => l.textContent.trim() === 'Navigation title');
          const input = label?.htmlFor
            ? document.getElementById(label.htmlFor)
            : label?.closest('.components-base-control')?.querySelector('input');
          input?.closest('.components-base-control')?.parentElement?.querySelector('button[aria-label*="Navigation title"]')?.click();
        });
        await page.waitFor(
          'Navigation title cleared after Reset',
          `(() => {
            const panel = document.querySelector('.gutendocs-document-panel');
            const label = Array.from(panel?.querySelectorAll('label') || []).find((l) => l.textContent.trim() === 'Navigation title');
            const input = label?.htmlFor ? document.getElementById(label.htmlFor) : label?.closest('.components-base-control')?.querySelector('input');
            const wrap = input?.closest('.components-base-control')?.parentElement;
            return input?.value === '' && !wrap?.querySelector('button[aria-label*="Navigation title"]');
          })()`,
          5_000,
        );
        await clickVisibleElement(page, /^(Save|Update)$/i, { label: 'Save after navTitle Reset' });
        await page.waitFor(
          'navTitle reset saved',
          `window.gutendocsEditorSync.getState().baseHash !== ${JSON.stringify(hashBeforeNavReset)} && !window.wp.data.select('core/editor').isSavingPost() && !window.wp.data.select('core/editor').isEditedPostDirty()`,
          30_000,
        );
        assert.doesNotMatch(readFileSync(indexMdPath, 'utf8'), /^navTitle:/m);
      });

      await t.test('WordPress View & gutendocs preview: conditional assets, tooltips, comments, and inner tooltip priority', async () => {
        page.raw.setAutoAcceptBeforeUnload(true);
        await verifySurfaceSmoke(page, { origin: env.origin, label: 'View', expectToc: true, checkToggle: true });
        await setPageThemeMode(page, 'light');
        await verifyTooltipContrast(page, { label: 'View light', dark: false });
        await setPageThemeMode(page, 'dark');
        await verifyTooltipContrast(page, { label: 'View dark', dark: true });
        await setPageThemeMode(page, 'light');
        await verifyCommentReveal(page, { note: COMMENT_ADDED, label: 'View' });
        const nested = await page.evaluate((encoded) => {
          const outer = Array.from(document.querySelectorAll('span.gd-comment[data-gd-comment]')).find((n) => n.getAttribute('data-gd-comment') === encoded);
          const inner = outer?.querySelector('button.gd-tooltip[aria-describedby]');
          if (!outer || !inner) return null;
          inner.scrollIntoView({ block: 'center', behavior: 'instant' });
          const r = inner.getBoundingClientRect();
          return { outerId: outer.getAttribute('aria-describedby'), innerId: inner.getAttribute('aria-describedby'), x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }, { args: [encodeURIComponent(COMMENT_EDITED)] });
        assert.ok(nested, 'Expected inner tooltip inside outer comment');
        await page.raw.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: nested.x, y: nested.y });
        await page.waitFor('inner tooltip hover priority', `${bubbleVis(nested.innerId)} && !${bubbleVis(nested.outerId)}`, 5_000);
        await page.raw.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 });
        await page.evaluate((id) => document.querySelector(`button.gd-tooltip[aria-describedby="${CSS.escape(id)}"]`)?.focus(), { args: [nested.innerId] });
        await page.waitFor('inner tooltip focus priority', `${bubbleVis(nested.innerId)} && !${bubbleVis(nested.outerId)}`, 5_000);
        await sendKey(page, 'Escape', 'Escape', 27);

        const preview = await runPreviewCommand({ args: ['--no-open'], cwd: env.projectDir, stdout: { write() {} }, waitForSignal: true });
        assert.equal(preview.reused, true);
        await verifySurfaceSmoke(page, { origin: preview.links.localUrl.replace(/\/$/, ''), label: 'Preview', expectToc: true, checkToggle: true, checkPlain: false });
        await page.waitFor('preview comment ready', `document.querySelectorAll('span.gd-comment[aria-describedby]').length >= 2`, 20_000);
        await assertAdminBarClean(page, ['#wp-admin-bar-site-name', '#wp-admin-bar-edit', '#wp-admin-bar-new-content']);
        await verifyCommentReveal(page, { note: COMMENT_EDITED, label: 'Preview' });

        await page.navigate(`${preview.links.localUrl}comment-only/`);
        await page.waitFor('comment-only page ready', `Boolean(document.querySelector('span.gd-comment[aria-describedby]'))`, 20_000);
        assert.equal(await page.evaluate(() => {
          const el = document.querySelector('span.gd-comment');
          const s = el && getComputedStyle(el);
          return document.querySelectorAll('button.gd-tooltip').length === 0
            && Boolean(s && (s.backgroundColor !== 'rgba(0, 0, 0, 0)' || s.borderBottomStyle !== 'none' || s.textDecorationLine !== 'none'));
        }), true, 'comment-only page must visually highlight comments without tooltips');
        await verifyCommentReveal(page, { note: 'GD53_NOTE_SOLO', label: 'Comment-only' });
      });

      await t.test('Bundled static dist/ hover, keyboard, touch, clamping, feed, comment stripping, and Pagefind', async () => {
        await stopEditOnce();
        writeFileSync(path.join(env.projectDir, 'gutendocs.json'), JSON.stringify({ version: 1, siteTitle: 'Tooltip Demo', siteUrl: 'https://docs.example.com/' }, null, 2));
        await runBuild({ config: loadConfig(env.projectDir), stdout: { write() {} } });
        const srv = await serveStaticDirectory(distDir);
        try {
          await verifySurfaceSmoke(page, { origin: srv.origin, label: 'Bundled dist', expectToc: true, checkToggle: true });

          // GD-72: light mode, explicit dark mode, and prefers-color-scheme: dark WCAG contrast for all 4 icons + open bubble
          await setPageThemeMode(page, 'light');
          await verifyTooltipContrast(page, { label: 'Bundled dist light', dark: false });
          await setPageThemeMode(page, 'dark');
          await verifyTooltipContrast(page, { label: 'Bundled dist dark', dark: true });
          await setPageThemeMode(page, 'system');
          await page.raw.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
          try {
            await verifyTooltipContrast(page, { label: 'Bundled dist system dark', dark: true });
          } finally {
            await page.raw.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
            await setPageThemeMode(page, 'light');
          }
          const hov = await page.evaluate(() => {
            const btn = document.querySelector('button.gd-tooltip[data-gd-icon="help"]');
            btn.scrollIntoView({ block: 'center', behavior: 'instant' });
            const r = btn.getBoundingClientRect();
            return { id: btn.getAttribute('aria-describedby'), x: r.left + r.width / 2, y: r.top + r.height / 2 };
          });
          await page.raw.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hov.x, y: hov.y });
          await page.waitFor('hover open', bubbleVis(hov.id), 5_000);
          const pts = await page.evaluate((id) => {
            const br = document.querySelector(`button.gd-tooltip[aria-describedby="${CSS.escape(id)}"]`).getBoundingClientRect();
            const tr = document.getElementById(id).getBoundingClientRect();
            const [eB, eT] = br.bottom <= tr.top ? [br.bottom, tr.top] : [tr.bottom, br.top];
            return [{ x: br.left + br.width / 2, y: (eB + eT) / 2 }, { x: tr.left + tr.width / 2, y: tr.top + tr.height / 2 }];
          }, { args: [hov.id] });
          for (const pt of pts) {
            await page.raw.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
            await sleep(120);
            assert.equal(
              await page.evaluate((id) => Boolean(document.getElementById(id) && !document.getElementById(id).hidden), { args: [hov.id] }),
              true,
              'hover dropped',
            );
          }
          await page.raw.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 });
          await page.waitFor('hover close', `!${bubbleVis(hov.id)}`, 5_000);

          await page.evaluate(() => {
            document.activeElement?.blur?.();
            window.scrollTo(0, 0);
          });
          let tabId = null;
          for (let i = 0; i < 60 && !tabId; i += 1) {
            await sendKey(page, 'Tab', 'Tab', 9);
            tabId = await page.evaluate(() => document.activeElement?.matches('button.gd-tooltip[type="button"]') ? document.activeElement.getAttribute('aria-describedby') : null);
          }
          assert.ok(tabId, 'Tab reaches trigger');
          await page.waitFor('Tab open', bubbleVis(tabId), 5_000);
          await sendKey(page, 'Escape', 'Escape', 27);
          await page.waitFor('Escape close', `!${bubbleVis(tabId)}`, 5_000);
          assert.equal(await page.evaluate((id) => document.activeElement?.getAttribute('aria-describedby') === id, { args: [tabId] }), true);
          await sendKey(page, 'Tab', 'Tab', 9);
          await sendKey(page, 'Tab', 'Tab', 9, 8);
          await page.waitFor('Shift+Tab reopen', bubbleVis(tabId), 5_000);
          await sendKey(page, 'Tab', 'Tab', 9);
          await page.waitFor('blur close', `!${bubbleVis(tabId)}`, 5_000);
          await sendKey(page, 'Escape', 'Escape', 27);

          await page.raw.send('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: true });
          await page.raw.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
          try {
            const tap = await page.evaluate(() => {
              const h2 = document.getElementById('overview');
              const btn = h2.querySelector('button.gd-tooltip');
              h2.scrollIntoView({ block: 'center', behavior: 'instant' });
              const r = btn.getBoundingClientRect();
              const hr = h2.getBoundingClientRect();
              return { id: btn.getAttribute('aria-describedby'), x: r.left + r.width / 2, y: r.top + r.height / 2, ox: hr.left + 8, oy: hr.top + hr.height / 2 };
            });
            await touchTap(page, tap.x, tap.y);
            await page.waitFor('tap open', bubbleVis(tap.id), 5_000);
            await sleep(150);
            assert.equal(
              await page.evaluate((id) => Boolean(document.getElementById(id) && !document.getElementById(id).hidden), { args: [tap.id] }),
              true,
              'tap must not double-toggle',
            );
            await touchTap(page, tap.x, tap.y);
            await page.waitFor('tap close', `!${bubbleVis(tap.id)}`, 5_000);
            await touchTap(page, tap.x, tap.y);
            await page.waitFor('tap reopen', bubbleVis(tap.id), 5_000);
            await touchTap(page, tap.ox, tap.oy);
            await page.waitFor('outside tap close', `!${bubbleVis(tap.id)}`, 5_000);
            const edgeId = await page.evaluate((t) => {
              const btn = Array.from(document.querySelectorAll('button.gd-tooltip[aria-describedby]')).find((b) => document.getElementById(b.getAttribute('aria-describedby'))?.textContent === t);
              btn.scrollIntoView({ block: 'center', behavior: 'instant' });
              btn.focus();
              return btn.getAttribute('aria-describedby');
            }, { args: [EDGE_TIP] });
            await page.waitFor('edge open', bubbleVis(edgeId), 5_000);
            const b = await page.evaluate((id) => {
              const r = document.getElementById(id).getBoundingClientRect();
              return { l: r.left, r: r.right, t: r.top, b: r.bottom, w: r.width, vw: innerWidth, vh: innerHeight };
            }, { args: [edgeId] });
            assert.ok(b.w > 0 && b.l >= 0 && b.r <= b.vw && b.t >= 0 && b.b <= b.vh, `clamped ${JSON.stringify(b)}`);
            await sendKey(page, 'Escape', 'Escape', 27);
          } finally {
            await page.raw.send('Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => {});
            await page.raw.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
          }
          const hiddenQueries = ['HiddenHeadingTip', 'AddedNote', COMMENT_EDITED, 'GD53_NOTE_SOLO', 'GD53_NOTE_SECTION', 'GD53_NOTE_TITLE'];
          const pf = (await queryBuiltPagefindMany(distDir, [...hiddenQueries, 'StrongMark', 'MarkedOnly', 'SavedMarker'], { mountPrefix: '/' })).resultsByQuery;
          for (const q of hiddenQueries) assert.equal(pf.get(q).length, 0, `Pagefind leaked ${q}`);
          for (const q of ['StrongMark', 'MarkedOnly']) assert.equal(pf.get(q).length, 1, `Pagefind missed ${q}`);
          const hit = pf.get('SavedMarker')[0];
          assert.ok(hit && !/HiddenHeadingTip|Edited tip|Cursor tip|GD53_NOTE_|AddedNote/i.test(hit.excerpt || ''));

          const forbidden = [
            'AddedNote', COMMENT_ADDED, encodeURIComponent(COMMENT_ADDED), COMMENT_EDITED, 'GD53_NOTE_INITIAL',
            'GD53_NOTE_SECTION', 'GD53_NOTE_SOLO', 'GD53_NOTE_TITLE', 'data-gd-comment', 'gd-comment', 'comment-view',
          ];
          const distFiles = readdirSync(distDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
          assert.ok(distFiles.some((e) => e.name === 'feed.xml'), 'Expected feed.xml in dist/');
          for (const entry of distFiles) {
            const full = path.join(entry.parentPath, entry.name);
            const raw = readFileSync(full).toString('latin1');
            for (const needle of forbidden) {
              assert.equal(raw.includes(needle), false, `Forbidden "${needle}" leaked into ${path.relative(distDir, full)}`);
            }
          }
          const builtIndex = readFileSync(path.join(distDir, 'index.html'), 'utf8');
          for (const keep of ['<strong>StrongMark</strong>', 'href="https://example.com/mark"', 'id="guide-section"', 'Guide Section', 'NestedTip', ':comment[LitCode]', ':comment[LitEsc]Text:comment[]', ':comment[LitFence]Keep:comment[]']) {
            assert.ok(builtIndex.includes(keep), `Expected preserved content "${keep}" in dist/index.html`);
          }
          const builtPost = readFileSync(path.join(distDir, 'posts', 'comment-post', 'index.html'), 'utf8');
          assert.match(builtPost, /<title>Promoted Post Title \| Tooltip Demo<\/title>/);
          assert.match(builtPost, /property="og:title"[^>]*content="Promoted Post Title \| Tooltip Demo"/);
          assert.match(readFileSync(path.join(distDir, 'feed.xml'), 'utf8'), /<title>Promoted Post Title<\/title>/);
          const builtOnly = readFileSync(path.join(distDir, 'comment-only', 'index.html'), 'utf8');
          assert.ok(builtOnly.includes('MarkedOnly') && !/inline(?:-[a-f0-9]+)?\.css|tooltip-view/i.test(builtOnly));
        } finally {
          await srv.close();
        }
      });

      await t.test('Custom bare theme dist/ without search/sidebar', async () => {
        await stopEditOnce();
        writeStandardBlockTheme(env.projectDir, 'custom-bare', { withSlots: false, withFunctions: false });
        writeFileSync(path.join(env.projectDir, 'gutendocs.json'), JSON.stringify({ version: 1, siteTitle: 'Bare Docs', theme: 'custom-bare' }, null, 2));
        await runBuild({ config: loadConfig(env.projectDir), stdout: { write() {} } });
        assert.doesNotMatch(readFileSync(path.join(distDir, 'index.html'), 'utf8'), /client(?:-[a-f0-9]+)?\.js/i);
        const srv = await serveStaticDirectory(distDir);
        try {
          await verifySurfaceSmoke(page, { origin: srv.origin, label: 'Bare dist', expectToc: false, checkToggle: true });
          assertCleanBrowserSession(page);
        } finally {
          await srv.close();
        }
      });
    } finally {
      await page.close();
    }
  } finally {
    if (editStopped) env.edit.stop = async () => {};
    await env.stop();
  }
});
