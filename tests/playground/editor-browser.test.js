import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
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
