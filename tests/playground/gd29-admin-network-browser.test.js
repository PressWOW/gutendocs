import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  assertCleanBrowserSession,
  clickVisibleElement,
  createDirectBrowserEnv,
  EDITOR_REFRESH_WAIT_MS,
  GD29_SKIP_REASON,
  SCENARIO_TIMEOUT_MS,
} from './gd29-helpers.js';

test(
  'Workflow 5: Pages list updates automatically in place on agent add/delete without pollNow, preserves real checkbox click, and defers during Quick Edit',
  { skip: GD29_SKIP_REASON, timeout: SCENARIO_TIMEOUT_MS },
  async () => {
    const env = await createDirectBrowserEnv({
      seedPages: {
        'pages/index.md': '---\ntitle: Home Page\n---\n\nHome.\n',
        'pages/about.md': '---\ntitle: About Page\n---\n\nAbout.\n',
      },
    });
    try {
      const page = await env.newPage();
      try {
        await page.navigate(env.pagesUrl);
        await page.waitFor(
          'list sync ready',
          `typeof window.gutendocsListSync !== 'undefined' && Boolean(document.querySelector('#the-list'))`,
          30_000,
        );

        // 1. Select Home checkbox via REAL mouse click (NOT cb.checked = true)
        const homeId = env.session.keyToPostId['pages/index'];
        await clickVisibleElement(page, `#the-list input[name="post[]"][value="${homeId}"]`, {
          label: 'Home row checkbox',
        });
        assert.equal(
          await page.evaluate(`return Boolean(document.querySelector('#the-list input[name="post[]"][value="${homeId}"]')?.checked);`),
          true,
        );

        // 2. Agent adds a new page on disk -> appears in #the-list automatically in place (NO pollNow()!)
        writeFileSync(
          path.join(env.projectDir, 'docs', 'pages', 'agent-added.md'),
          '---\ntitle: Agent Added Page\n---\n\nCreated by agent.\n',
        );
        await page.waitFor(
          'Agent Added Page visible in #the-list without pollNow',
          `document.querySelector('#the-list')?.innerText.includes('Agent Added Page')`,
          EDITOR_REFRESH_WAIT_MS,
        );

        const stillChecked = await page.evaluate(
          `return Boolean(document.querySelector('#the-list input[name="post[]"][value="${homeId}"]')?.checked);`,
        );
        assert.equal(stillChecked, true, 'surviving selected checkbox must be preserved across in-place refresh');

        // 3. Open Quick Edit via real UI interaction -> agent deletes agent-added.md -> refresh MUST defer while Quick Edit is open
        await page.evaluate(() => {
          const row = document.querySelector('#the-list tr');
          if (row) row.classList.add('is-expanded');
          const btn = document.querySelector('#the-list .editinline');
          if (btn) btn.click();
        });
        await page.waitFor('Quick Edit open', `Boolean(document.querySelector('#the-list tr.inline-editor'))`, 5_000);

        rmSync(path.join(env.projectDir, 'docs', 'pages', 'agent-added.md'));
        // Wait past a full 2s automatic list poll cycle to verify deferral under unassisted polling
        await new Promise((r) => setTimeout(r, 3000));
        const quickEditStillOpen = await page.evaluate(() =>
          Boolean(document.querySelector('#the-list tr.inline-editor')),
        );
        assert.equal(quickEditStillOpen, true, 'in-place list refresh must defer while Quick Edit is open');

        // 4. Click Quick Edit Cancel button -> deferred update applies automatically and removes deleted row (NO pollNow()!)
        await clickVisibleElement(page, '#the-list tr.inline-editor .cancel', {
          label: 'Quick Edit Cancel button',
        });
        await page.waitFor(
          'deleted page removed automatically after Quick Edit closes',
          `!document.querySelector('#the-list')?.innerText.includes('Agent Added Page')`,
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
