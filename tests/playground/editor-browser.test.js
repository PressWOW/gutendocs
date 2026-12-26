import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  assertCleanBrowserSession,
  clickVisibleElement,
  createDirectBrowserEnv,
  GD29_SKIP_REASON,
  SCENARIO_TIMEOUT_MS,
  typeIntoFirstParagraph,
} from './gd29-helpers.js';

test(
  'Browser journey: empty-folder edit opens direct Pages without login, types and saves via real UI buttons to Markdown, and opens native View',
  { skip: GD29_SKIP_REASON, timeout: SCENARIO_TIMEOUT_MS },
  async () => {
    const env = await createDirectBrowserEnv();
    try {
      const page = await env.newPage();
      try {
        // 1. Direct Pages URL opens cleanly with native admin menu (zero login screen)
        await page.navigate(env.pagesUrl);
        await page.waitFor(
          'Pages table and admin menu visible',
          `Boolean(document.querySelector('#the-list a.row-title')) && Boolean(document.querySelector('#adminmenu'))`,
          30_000,
        );
        const currentUrl = await page.evaluate(() => window.location.href);
        assert.ok(!currentUrl.includes('wp-login.php'), 'must not redirect to wp-login.php');

        // 2. Click the real starter page row link on Pages list to open Gutenberg
        await clickVisibleElement(page, '#the-list a.row-title', { label: 'starter page row link' });
        await page.waitForEditorReady();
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
        const viewTab = await viewPopupPromise;
        const targetViewPage = viewTab || page;
        try {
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
          const draftGuidePath = path.join(env.projectDir, 'docs', 'pages', 'draft-guide.md');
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

          // Desktop home: unpublished pages in sidebar (immediately expanded tree), ToC, heading anchors, highlight scoping, and 0px admin-bar overlap on scroll
          await targetViewPage.navigate(`${env.origin}/`);
          await targetViewPage.waitFor(
            'local View sidebar and ToC populated',
            `document.querySelectorAll('#gd-sidebar a[href]').length >= 5
              && document.querySelectorAll('[data-gutendocs="toc"] a[href]').length >= 3
              && document.querySelectorAll('.gd-heading-anchor').length >= 3`,
            20_000,
          );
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
                const hiddenControls = Array.from(
                  scope?.querySelectorAll('.wp-block-navigation-submenu__toggle, .wp-block-navigation__submenu-icon') || [],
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
                  submenuPosition: submenuStyle?.position ?? null,
                  submenuVisibility: submenuStyle?.visibility ?? null,
                  submenuOpacity: submenuStyle?.opacity ?? null,
                  hiddenControls,
                  horizontalOverflow: Boolean(sidebar && sidebar.scrollWidth > sidebar.clientWidth + 1),
                  missing: titles.filter((t) => !links.some((l) => l.text === t)),
                  activeLink: links.find((l) => l.text === activeTitle) ?? null,
                  links,
                };
              },
              { args: [{ scopeSelector: scopeSel, titles: expectedTitles, activeTitle: currentTitle }] },
            );

          const expectedPageTitles = ['Home', 'Draft Guide', 'Pending Guide', 'Private Guide', 'Future Guide'];
          const desktopHomeTree = await inspectSidebarTree('#gd-sidebar', expectedPageTitles, 'Home');
          assert.equal(desktopHomeTree.hasSubmenu, true, 'expected nested core/page-list submenu on desktop /');
          assert.equal(desktopHomeTree.submenuPosition, 'static', 'desktop sidebar submenu must stay in static flow');
          assert.equal(desktopHomeTree.submenuVisibility, 'visible');
          assert.equal(desktopHomeTree.submenuOpacity, '1');
          assert.ok(desktopHomeTree.hiddenControls.every((d) => d === 'none'), `redundant submenu toggles/chevrons must be hidden: ${JSON.stringify(desktopHomeTree.hiddenControls)}`);
          assert.equal(desktopHomeTree.horizontalOverflow, false, 'desktop sidebar must not overflow horizontally');
          assert.deepEqual(desktopHomeTree.missing, [], `desktop sidebar missing pages: ${JSON.stringify(desktopHomeTree.missing)}`);
          for (const title of expectedPageTitles) {
            const link = desktopHomeTree.links.find((l) => l.text === title);
            assert.ok(link && link.width > 0 && link.height > 0 && link.visibility === 'visible' && link.opacity === '1', `desktop sidebar link ${title} must be immediately visible`);
            assert.equal(link.inClip, true, `desktop sidebar link ${title} must not be clipped`);
            assert.equal(link.hitsSelf, true, `desktop sidebar link ${title} must be hit-testable`);
          }
          assert.equal(desktopHomeTree.activeLink?.ariaCurrent, 'page');
          const desktopHomeDraft = desktopHomeTree.links.find((l) => l.text === 'Draft Guide');
          assert.notEqual(
            desktopHomeTree.activeLink?.bg,
            desktopHomeDraft?.bg,
            'active Home highlight must not bleed onto child Draft Guide link',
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
          assert.equal(desktopDraftTree.activeLink?.ariaCurrent, 'page');
          const desktopDraftHome = desktopDraftTree.links.find((l) => l.text === 'Home');
          assert.notEqual(
            desktopDraftTree.activeLink?.bg,
            desktopDraftHome?.bg,
            'Draft Guide must have distinct active highlight from Home',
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

          // Open draft-guide in Gutenberg, save edit preserving raw .md#fragment links, then check Preview preserves unsaved dirty edit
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

          // Open published home page in Gutenberg; WP Core Preview autosaves to /autosaves rather than saving directly to the post row
          await targetViewPage.navigate(`${env.origin}/`);
          await targetViewPage.waitFor('Edit Page admin bar link on home', `Boolean(document.querySelector('#wp-admin-bar-edit a'))`, 20_000);
          await clickVisibleElement(targetViewPage, '#wp-admin-bar-edit a', { label: 'Edit Page admin bar link on home' });
          await targetViewPage.waitForEditorReady();
          await typeIntoFirstParagraph(targetViewPage, ' UNSAVED_PREVIEW_GUARD_45');
          await targetViewPage.waitFor('published editor dirty before preview', `window.wp.data.select('core/editor').isEditedPostDirty() === true`, 10_000);
          const previewTogglePos = await targetViewPage.evaluate(() => {
            const btn = document.querySelector('.editor-header button.editor-preview-dropdown__toggle, .edit-post-header button.editor-preview-dropdown__toggle');
            if (!btn) return null;
            const r = btn.getBoundingClientRect();
            return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
          });
          assert.ok(previewTogglePos, 'Gutenberg preview dropdown toggle must be visible');
          await targetViewPage.raw.mouseClick(previewTogglePos.x, previewTogglePos.y);
          await targetViewPage.waitFor(
            'Gutenberg preview popover link visible',
            `Array.from(document.querySelectorAll('.editor-preview-dropdown__popup a[href], .components-popover a[href]'))
              .some((el) => !el.closest('#wpadminbar') && el.getBoundingClientRect().width > 0 && /preview/i.test((el.textContent || '') + ' ' + (el.getAttribute('href') || '')))`,
            10_000,
          );
          const previewLinkPos = await targetViewPage.evaluate(() => {
            const el = Array.from(document.querySelectorAll('.editor-preview-dropdown__popup a[href], .components-popover a[href]'))
              .find((n) => !n.closest('#wpadminbar') && n.getBoundingClientRect().width > 0 && /preview/i.test((n.textContent || '') + ' ' + (n.getAttribute('href') || '')));
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
          });
          assert.ok(previewLinkPos, 'Preview in new tab link must appear in Gutenberg popover');
          const previewTabPromise = env.waitForNewPage(env.origin, 15_000, targetViewPage);
          await targetViewPage.raw.mouseClick(previewLinkPos.x, previewLinkPos.y);
          const previewTab = await previewTabPromise;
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

          // Phone 375x812: search trigger + ToC jump visible; mobile sidebar drawer opens with unpublished pages & closes cleanly
          await targetViewPage.raw.send('Emulation.setDeviceMetricsOverride', {
            width: 375,
            height: 812,
            deviceScaleFactor: 1,
            mobile: true,
          });
          await targetViewPage.navigate(`${env.origin}/`);
          await targetViewPage.waitFor(
            'phone header search trigger and ToC jump visible',
            `(() => {
              const s = document.querySelector('[data-gutendocs-search-trigger]');
              const j = document.querySelector('.gd-toc-jump');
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
          assert.equal(drawerTree.submenuPosition, 'static', 'phone drawer submenu must stay in static flow');
          assert.ok(drawerTree.hiddenControls.every((d) => d === 'none'), `phone drawer toggles/chevrons must be hidden: ${JSON.stringify(drawerTree.hiddenControls)}`);
          assert.equal(drawerTree.horizontalOverflow, false, 'phone drawer sidebar must not overflow horizontally');
          assert.deepEqual(drawerTree.missing, [], `phone drawer missing pages: ${JSON.stringify(drawerTree.missing)}`);
          for (const title of expectedPageTitles) {
            const link = drawerTree.links.find((l) => l.text === title);
            assert.ok(link && link.width > 0 && link.height > 0 && link.visibility === 'visible' && link.opacity === '1', `phone drawer link ${title} must be immediately visible`);
            assert.equal(link.inClip, true, `phone drawer link ${title} must not be clipped`);
            assert.equal(link.hitsSelf, true, `phone drawer link ${title} must be hit-testable`);
          }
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
        } finally {
          if (viewTab) await viewTab.close();
        }

        assertCleanBrowserSession(page);
      } finally {
        await page.close();
      }
    } finally {
      await env.stop();
    }
  },
);
