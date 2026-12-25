import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  assertCleanBrowserSession,
  createDirectBrowserEnv,
  EDITOR_REFRESH_WAIT_MS,
  GD29_SKIP_REASON,
  SCENARIO_TIMEOUT_MS,
  TINY_PNG_2X2,
} from './gd29-helpers.js';

test(
  'Unassisted focused-tab real-time sync updates clean text AND live canvas image (1x1 -> 2x2), pauses when hidden, and refreshes immediately on return',
  { skip: GD29_SKIP_REASON, timeout: SCENARIO_TIMEOUT_MS },
  async () => {
    const env = await createDirectBrowserEnv({
      seedPages: {
        'pages/index.md': '---\ntitle: Clean Refresh\n---\n\nInitial text.\n\n![Hero](./assets/hero.png)\n',
      },
    });
    try {
      const page = await env.newPage();
      try {
        const homeId = env.session.keyToPostId['pages/index'];
        await page.navigate(`${env.origin}/wp-admin/post.php?post=${homeId}&action=edit`);
        await page.waitForEditorReady();
        assert.equal(await page.evaluate(() => window.gutendocsEditorSync.getState().isDirty), false);

        // Wait for the initial 1x1 hero.png image to render inside the editor canvas
        await page.waitFor(
          'initial 1x1 image rendered in canvas',
          `(() => {
            const iframe = document.querySelector('iframe[name="editor-canvas"]');
            const rootDoc = iframe?.contentDocument || document;
            const img = rootDoc.querySelector('img[src*="/wp-content/gutendocs-media/pages/assets/hero.png"]');
            return Boolean(img && img.complete && img.naturalWidth === 1);
          })()`,
          20_000,
        );

        // 1. Unassisted focused-tab Markdown auto-refresh (NO pollNow(), NO focus/blur!)
        const mdPath = path.join(env.projectDir, 'docs', 'pages', 'index.md');
        writeFileSync(
          mdPath,
          '---\ntitle: Clean Refresh Updated\n---\n\nAgentLiveUpdate.\n\n![Hero](./assets/hero.png)\n',
        );
        await page.waitFor(
          'unassisted clean editor update to agent text',
          `window.wp.data.select('core/editor').getEditedPostContent().includes('AgentLiveUpdate')`,
          EDITOR_REFRESH_WAIT_MS,
        );
        assert.equal(await page.evaluate(() => window.gutendocsEditorSync.getState().isDirty), false);

        // 2. Unassisted focused-tab live canvas <img> refresh: replace 1x1 hero.png with 2x2 PNG (NO pollNow(), NO focus/blur!)
        writeFileSync(path.join(env.projectDir, 'docs', 'pages', 'assets', 'hero.png'), TINY_PNG_2X2);
        await page.waitFor(
          'canvas img naturalWidth updates live from 1 to 2 without restart or pollNow',
          `(() => {
            const iframe = document.querySelector('iframe[name="editor-canvas"]');
            const rootDoc = iframe?.contentDocument || document;
            const img = rootDoc.querySelector('img[src*="/wp-content/gutendocs-media/pages/assets/hero.png"]');
            return Boolean(img && img.complete && img.naturalWidth === 2);
          })()`,
          EDITOR_REFRESH_WAIT_MS,
        );
        assert.equal(
          await page.evaluate(() => window.gutendocsEditorSync.getState().isDirty),
          false,
          'live media refresh must NOT mark post dirty',
        );

        // 3. Hidden-tab pause & immediate refresh on return
        await page.evaluate(() => {
          Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            get: () => window.__gdTestVisibility || 'visible',
          });
          window.__gdTestVisibility = 'hidden';
          document.dispatchEvent(new Event('visibilitychange'));
        });

        writeFileSync(
          mdPath,
          '---\ntitle: Clean Refresh Hidden\n---\n\nHiddenPauseUpdate.\n\n![Hero](./assets/hero.png)\n',
        );
        await new Promise((r) => setTimeout(r, 2200));
        const sawWhileHidden = await page.evaluate(() =>
          window.wp.data.select('core/editor').getEditedPostContent().includes('HiddenPauseUpdate'),
        );
        assert.equal(sawWhileHidden, false, 'polling must pause while tab is hidden');

        // Returning to visible triggers immediate refresh
        await page.evaluate(() => {
          window.__gdTestVisibility = 'visible';
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await page.waitFor(
          'immediate refresh on return from hidden tab',
          `window.wp.data.select('core/editor').getEditedPostContent().includes('HiddenPauseUpdate')`,
          EDITOR_REFRESH_WAIT_MS,
        );

        assertCleanBrowserSession(page);
      } finally {
        await page.close();
      }
    } finally {
      await env.stop();
    }
  },
);
