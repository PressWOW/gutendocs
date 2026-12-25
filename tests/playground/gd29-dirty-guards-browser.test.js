import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  assertCleanBrowserSession,
  clickVisibleElement,
  createDirectBrowserEnv,
  EDITOR_REFRESH_WAIT_MS,
  GD29_SKIP_REASON,
  SCENARIO_TIMEOUT_MS,
  typeIntoFirstParagraph,
} from './gd29-helpers.js';

test(
  'Workflow 6 + Cut 2: real dirty edit detects unassisted agent conflict, real user click on Save my copy rescues copy and loads agent version',
  { skip: GD29_SKIP_REASON, timeout: SCENARIO_TIMEOUT_MS },
  async () => {
    const env = await createDirectBrowserEnv({
      seedPages: { 'pages/index.md': '---\ntitle: Conflict Doc\n---\n\nOriginal text.\n' },
    });
    try {
      const page = await env.newPage();
      try {
        const homeId = env.session.keyToPostId['pages/index'];
        await page.navigate(`${env.origin}/wp-admin/post.php?post=${homeId}&action=edit`);
        await page.waitForEditorReady();

        // 1. Make real dirty edit via CDP pointer focus + keyboard input (no wp.data.dispatch shortcut)
        await typeIntoFirstParagraph(page, ' UnsavedHumanWork');
        await page.waitFor('editor dirty after typing', `window.gutendocsEditorSync.getState().isDirty === true`, 10_000);

        // 2. Agent edits same file on disk -> unassisted conflict notice renders real clickable "Save my copy" button (NO pollNow()!)
        const mdPath = path.join(env.projectDir, 'docs', 'pages', 'index.md');
        writeFileSync(mdPath, '---\ntitle: Agent Updated Title\n---\n\nAgentConflictVersion.\n');

        await page.waitFor(
          'unassisted rendered Save my copy button visible in DOM',
          `Array.from(document.querySelectorAll('button')).some((b) => b.getBoundingClientRect().width > 0 && /Save my copy/i.test(b.textContent || ''))`,
          EDITOR_REFRESH_WAIT_MS,
        );

        // Dirty edits must STILL be untouched in Gutenberg
        const stillDirty = await page.evaluate(() =>
          window.wp.data.select('core/editor').getEditedPostContent().includes('UnsavedHumanWork'),
        );
        assert.equal(stillDirty, true, 'dirty buffer must never be overwritten automatically');

        // 3. Real user click on the rendered "Save my copy" button (NO window.gutendocsEditorSync.saveMyCopy()!)
        await clickVisibleElement(page, /Save my copy/i, { label: 'Save my copy notice button' });
        await page.waitFor(
          'agent version loaded after real Save my copy click',
          `window.wp.data.select('core/editor').getEditedPostAttribute('title') === 'Agent Updated Title'
            && window.wp.data.select('core/editor').getEditedPostContent().includes('AgentConflictVersion')`,
          EDITOR_REFRESH_WAIT_MS,
        );

        const recDir = path.join(env.projectDir, '.gutendocs', 'recovery');
        const recFiles = readdirSync(recDir).filter((f) => f.endsWith('.md'));
        assert.equal(recFiles.length, 1, 'exactly one recovery file must be created');
        const recText = readFileSync(path.join(recDir, recFiles[0]), 'utf8');
        assert.match(recText, /UnsavedHumanWork/);
        assert.doesNotMatch(recText, /AgentConflictVersion/);
        assert.match(readFileSync(mdPath, 'utf8'), /AgentConflictVersion/);

        assertCleanBrowserSession(page);
      } finally {
        await page.close();
      }
    } finally {
      await env.stop();
    }
  },
);
