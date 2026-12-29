import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runBuild } from '../../src/build/index.js';
import { validateConfig } from '../../src/config/index.js';
import { startPlaygroundSession } from '../../src/playground/runner.js';
import { queryBuiltPagefindMany } from '../build/e2e-helpers.js';
import {
  assertCleanBrowserSession,
  clickVisibleElement,
  createDirectBrowserEnv,
  EDITOR_REFRESH_WAIT_MS,
  GD29_SKIP_REASON,
  SCENARIO_TIMEOUT_MS,
  typeIntoFirstParagraph,
} from './gd29-helpers.js';

const HIDDEN_SLUGS = ['draft-hidden', 'private-hidden', 'pending-hidden', 'future-hidden'];
const HIDDEN_SEARCH_QUERIES = [
  'UnsavedHumanWork',
  'PRIVATE_NOTE_GD56',
  'DRAFT_HIDDEN_GD56',
  'PRIVATE_HIDDEN_GD56',
  'PENDING_HIDDEN_GD56',
  'FUTURE_HIDDEN_GD56',
];
const FORBIDDEN_PUBLIC_TOKENS = [...HIDDEN_SEARCH_QUERIES, ...HIDDEN_SLUGS];

function readPublicSnapshot(distDir) {
  return {
    homeHtml: readFileSync(path.join(distDir, 'index.html'), 'utf8'),
    guideHtml: readFileSync(path.join(distDir, 'guide', 'index.html'), 'utf8'),
    sitemapXml: readFileSync(path.join(distDir, 'sitemap.xml'), 'utf8'),
    feedXml: readFileSync(path.join(distDir, 'feed.xml'), 'utf8'),
  };
}

async function assertPublicOutputClean(distDir) {
  const snap = readPublicSnapshot(distDir);
  assert.match(snap.homeHtml, /Original text\./);
  assert.match(snap.guideHtml, /AGENT_DISK_EDIT_GD56/);
  for (const hiddenSlug of HIDDEN_SLUGS) {
    assert.equal(existsSync(path.join(distDir, hiddenSlug, 'index.html')), false, `dist/ must exclude ${hiddenSlug}`);
  }
  for (const token of FORBIDDEN_PUBLIC_TOKENS) {
    for (const [label, body] of Object.entries(snap)) {
      assert.equal(body.includes(token), false, `${label} leaked ${token}`);
    }
  }
  const pf = (
    await queryBuiltPagefindMany(distDir, ['AGENT_DISK_EDIT_GD56', ...HIDDEN_SEARCH_QUERIES], { mountPrefix: '/' })
  ).resultsByQuery;
  assert.equal(pf.get('AGENT_DISK_EDIT_GD56').length, 1, 'Pagefind must index saved agent edit');
  for (const hiddenQuery of HIDDEN_SEARCH_QUERIES) {
    assert.equal(pf.get(hiddenQuery).length, 0, `Pagefind leaked ${hiddenQuery}`);
  }
  return snap;
}

test(
  'Workflow 6 + GD-56: build equivalence across open dirty editor, closed reused DB, and failed rebuild, plus Save my copy recovery',
  { skip: GD29_SKIP_REASON, timeout: SCENARIO_TIMEOUT_MS },
  async () => {
    const initialIndexMd = '---\ntitle: Conflict Doc\n---\n\nOriginal text.\n';
    const validGuideMd = '---\ntitle: Guide\n---\n\nAGENT_DISK_EDIT_GD56 :comment[PRIVATE_NOTE_GD56]visible text:comment[].\n';
    const env = await createDirectBrowserEnv({
      seedPages: {
        'pages/index.md': initialIndexMd,
        'pages/guide.md': '---\ntitle: Guide\n---\n\nInitial guide body :comment[PRIVATE_NOTE_GD56]annotated note:comment[].\n',
        'pages/draft-hidden.md': '---\ntitle: Draft Hidden\nstatus: draft\n---\n\nDRAFT_HIDDEN_GD56.\n',
        'pages/private-hidden.md': '---\ntitle: Private Hidden\nstatus: private\n---\n\nPRIVATE_HIDDEN_GD56.\n',
        'pages/pending-hidden.md': '---\ntitle: Pending Hidden\nstatus: pending\n---\n\nPENDING_HIDDEN_GD56.\n',
        'pages/future-hidden.md': '---\ntitle: Future Hidden\nstatus: future\n---\n\nFUTURE_HIDDEN_GD56.\n',
      },
    });
    const buildCfg = validateConfig(
      {
        version: 1,
        siteTitle: 'Concurrent Build Dirty Test',
        siteUrl: 'https://docs.example.test/',
        defaults: { feed: true },
      },
      { projectRoot: env.projectDir },
    );
    const distDir = buildCfg.paths.output;
    const mdPath = path.join(env.projectDir, 'docs', 'pages', 'index.md');
    const guidePath = path.join(env.projectDir, 'docs', 'pages', 'guide.md');
    const runTrackedBuild = async () => {
      let ephemeralDb = null;
      await runBuild({
        config: buildCfg,
        stdout: { write() {} },
        startSession: async (opts) => {
          const sess = await startPlaygroundSession(opts);
          ephemeralDb = sess.ephemeralDb;
          return sess;
        },
      });
      return { ephemeralDb };
    };

    try {
      let openBuildSnap;
      const page = await env.newPage();
      try {
        const homeId = env.session.keyToPostId['pages/index'];
        await page.navigate(`${env.origin}/wp-admin/post.php?post=${homeId}&action=edit`);
        await page.waitForEditorReady();

        // 1. Make real dirty edit via CDP pointer focus + keyboard input (no wp.data.dispatch shortcut)
        await typeIntoFirstParagraph(page, ' UnsavedHumanWork');
        await page.waitFor('editor dirty after typing', `window.gutendocsEditorSync.getState().isDirty === true`, 10_000);

        // 2. GD-56 AC #3: Agent edits published guide on disk and runs `gutendocs build` concurrently while dirty Gutenberg tab stays open
        writeFileSync(guidePath, validGuideMd);
        const openBuild = await runTrackedBuild();
        assert.equal(openBuild.ephemeralDb, true, 'build while edit is open must use ephemeral DB');

        // Writer's unsaved edits must survive intact in Gutenberg after concurrent build
        const editorStateAfterBuild = await page.evaluate(() => ({
          isDirty: window.gutendocsEditorSync.getState().isDirty,
          hasUnsaved: window.wp.data.select('core/editor').getEditedPostContent().includes('UnsavedHumanWork'),
        }));
        assert.deepEqual(editorStateAfterBuild, { isDirty: true, hasUnsaved: true });

        openBuildSnap = await assertPublicOutputClean(distDir);

        // 3. Agent edits same open file on disk -> unassisted conflict notice renders real clickable "Save my copy" button (NO pollNow()!)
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

        // 4. Real user click on the rendered "Save my copy" button (NO window.gutendocsEditorSync.saveMyCopy()!)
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

      // 5. Confirm private/draft pages and :comment[...] notes are active in the private editor DB, then stop edit
      //    and run an idle build reusing that exact site.sqlite -> equivalent public output with ZERO leaks.
      assert.match(await (await fetch(`${env.origin}/private-hidden/`)).text(), /PRIVATE_HIDDEN_GD56/);
      assert.match(await (await fetch(`${env.origin}/guide/`)).text(), /PRIVATE_NOTE_GD56/);
      await env.edit.stop();
      assert.equal(existsSync(path.join(env.projectDir, '.gutendocs', 'wordpress', 'db.lock')), false);
      assert.equal(existsSync(path.join(env.projectDir, '.gutendocs', 'wordpress', 'db', 'site.sqlite')), true);

      writeFileSync(mdPath, initialIndexMd);
      const closedBuild = await runTrackedBuild();
      assert.equal(closedBuild.ephemeralDb, false, 'idle build after stopping edit must reuse project site.sqlite directly');
      assert.equal(existsSync(path.join(env.projectDir, '.gutendocs', 'wordpress', 'db.lock')), false);
      const closedBuildSnap = await assertPublicOutputClean(distDir);
      assert.deepEqual(closedBuildSnap, openBuildSnap, 'closed-editor reused-DB build must match open-editor ephemeral build');

      // 6. Failed build preserves last good dist/ intact, and fixing the error rebuilds equivalent clean public output.
      writeFileSync(guidePath, `${validGuideMd}\nSee [Missing](./does-not-exist.md).\n`);
      await assert.rejects(() => runBuild({ config: buildCfg, stdout: { write() {} } }), /does-not-exist\.md/);
      assert.deepEqual(readPublicSnapshot(distDir), closedBuildSnap, 'failed build must preserve the previous good dist/ output intact');

      writeFileSync(guidePath, validGuideMd);
      const recoveredBuild = await runTrackedBuild();
      assert.equal(recoveredBuild.ephemeralDb, false);
      const recoveredBuildSnap = await assertPublicOutputClean(distDir);
      assert.deepEqual(recoveredBuildSnap, openBuildSnap, 'rebuild after failed build must produce clean equivalent public output');
    } finally {
      await env.stop();
    }
  },
);
