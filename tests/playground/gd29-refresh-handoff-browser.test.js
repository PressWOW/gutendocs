import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { runBuild } from '../../src/build/index.js';
import { loadConfig } from '../../src/config/index.js';
import { isBaselineDisabled } from '../../src/playground/index.js';
import {
  BUILTIN_BLOCK_NAMES,
  EDITOR_REFRESH_WAIT_MS,
  GD29_SKIP_REASON,
  SCENARIO_TIMEOUT_MS,
  SETUP_TIMEOUT_MS,
  TEARDOWN_TIMEOUT_MS,
  TINY_PNG_A,
  TINY_PNG_B,
  buildIsolatedJourneyProject,
  createGd29Context,
  listFilesRecursive,
  queryBuiltPagefind,
  startGd29Harness,
} from './gd29-helpers.js';

describe(
  'GD-29 live WordPress browser refresh, handoff journey, and two-tab conflict sync',
  { concurrency: false, skip: GD29_SKIP_REASON },
  () => {
    let harness = null;

    before(async () => {
      harness = await startGd29Harness('handoff fixture ready');
    }, { timeout: SETUP_TIMEOUT_MS });

    after(async () => {
      if (harness) await harness.stop();
    }, { timeout: TEARDOWN_TIMEOUT_MS });

    it(
      'first open loads fresh Markdown across pages, posts, and guides with zero corrective reload',
      { timeout: SCENARIO_TIMEOUT_MS },
      async () => {
        const { projectDir, session, gateway, browser, privatePlaygroundRe } = harness;
        const indexPath = path.join(projectDir, 'docs', 'pages', 'index.md');
        const postPath = path.join(projectDir, 'docs', 'posts', 'hello-post.md');
        const guidePath = path.join(projectDir, 'docs', 'guides', 'setup.md');
        const postId = session.keyToPostId['posts/hello-post'];
        const guideId = session.keyToPostId['guides/setup'];

        writeFileSync(path.join(projectDir, 'docs', 'pages', 'assets', 'added-inline.png'), TINY_PNG_B);
        const updatedHomeBeforeOpen = [
          '---',
          'title: Fresh First Open Home',
          'order: 5',
          'featuredImage: ./assets/hero.png',
          'seo:',
          '  title: Fresh SEO Title',
          '---',
          '',
          'Loaded directly from disk on first open.',
          '',
          '![Added Inline](./assets/added-inline.png)',
          '',
          ':::tip[Fresh Tip]',
          'Updated before opening editor.',
          ':::',
          '',
          '## Untouched Preserved Section',
          '',
          'This **untouched** paragraph with `inline code` must survive visual saves and external edits byte-for-byte.',
          '',
        ].join('\n');
        writeFileSync(indexPath, updatedHomeBeforeOpen, 'utf8');
        writeFileSync(postPath, '---\ntitle: Fresh First Open Post\n---\n\nLatest post body on first open.\n', 'utf8');
        writeFileSync(guidePath, '---\ntitle: Fresh First Open Guide\n---\n\nLatest guide body on first open.\n', 'utf8');

        const homeMtimeBeforeOpen = statSync(indexPath, { bigint: true }).mtimeNs;
        const localCtx = await createGd29Context(browser.cdp, { blockLoopback: false });
        try {
          const tabA = await localCtx.newPage();
          try {
            const localLaunch = gateway.issueLaunchUrl(gateway.localOrigin);
            await tabA.navigate(localLaunch.url);
            await tabA.waitForEditorReady();

            const expectedFirstOpenHash = createHash('sha256').update(updatedHomeBeforeOpen, 'utf8').digest('hex');
            const statusOrReloadResponsesAtFirstFrame = tabA.responses.filter(
              (r) => r.url.includes('/gutendocs/v1/status/') || r.url.includes('/gutendocs/v1/reload/'),
            );
            assert.deepEqual(
              statusOrReloadResponsesAtFirstFrame,
              [],
              'First frame must not rely on a poll-driven status or reload fetch',
            );
            const pollResponsesAtFirstFrame = tabA.responses.filter((r) => r.url.includes('/_gutendocs/poll'));
            for (const pollRes of pollResponsesAtFirstFrame) {
              assert.equal(
                new URL(pollRes.url).searchParams.get('baseHash'),
                expectedFirstOpenHash,
                'Any idle poll fired before editor ready must already carry the fresh first-open baseHash',
              );
            }

            const firstOpenHome = await tabA.evaluate(`
              const ed = window.wp.data.select('core/editor');
              const be = window.wp.data.select('core/block-editor');
              const notices = window.wp.data.select('core/notices').getNotices();
              const registered = window.wp.blocks.getBlockTypes().map((b) => b.name);
              const content = window.wp.blocks.serialize(be.getBlocks());
              return {
                initialBaseHash: window.gutendocsEditorState?.baseHash ?? null,
                title: ed.getEditedPostAttribute('title'),
                order: ed.getEditedPostAttribute('menu_order'),
                overrides: ed.getEditedPostAttribute('meta')?._gutendocs_overrides,
                dirty: ed.isEditedPostDirty(),
                content,
                conflictNotices: notices.filter((n) => n.id === 'gutendocs-disk-conflict-notice'),
                registered,
              };
            `);
            assert.equal(firstOpenHome.initialBaseHash, expectedFirstOpenHash);
            assert.equal(firstOpenHome.title, 'Fresh First Open Home');
            assert.equal(firstOpenHome.order, 5);
            assert.equal(firstOpenHome.overrides?.seo?.title, 'Fresh SEO Title');
            assert.equal(firstOpenHome.dirty, false);
            assert.match(firstOpenHome.content, /Loaded directly from disk on first open\./);
            assert.match(firstOpenHome.content, /\/wp-content\/gutendocs-media\/pages\/assets\/added-inline\.png\?gd=[a-f0-9]{12}/);
            assert.deepEqual(firstOpenHome.conflictNotices, []);
            assert.equal(readFileSync(indexPath, 'utf8'), updatedHomeBeforeOpen);
            assert.equal(statSync(indexPath, { bigint: true }).mtimeNs, homeMtimeBeforeOpen, 'First open must not touch disk mtime');

            // GD-20: all 8 built-in blocks + project-local block registered cleanly, zero console/page errors, zero private port requests
            for (const name of [...BUILTIN_BLOCK_NAMES, 'demo/local-badge']) {
              assert.ok(firstOpenHome.registered.includes(name), `Expected ${name} registered in local editor`);
            }
            assert.deepEqual(tabA.pageErrors, []);
            assert.deepEqual(tabA.consoleErrors, []);
            assert.deepEqual(tabA.requests.filter((r) => privatePlaygroundRe.test(r.url)), []);
          } finally {
            await tabA.close();
          }

          const postTab = await localCtx.newPage();
          try {
            await postTab.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${postId}&action=edit`);
            await postTab.waitForEditorReady();
            const postFirst = await postTab.evaluate(`
              const ed = window.wp.data.select('core/editor');
              return {
                title: ed.getEditedPostAttribute('title'),
                dirty: ed.isEditedPostDirty(),
                content: ed.getEditedPostContent(),
              };
            `);
            assert.equal(postFirst.title, 'Fresh First Open Post');
            assert.equal(postFirst.dirty, false);
            assert.match(postFirst.content, /Latest post body on first open\./);
          } finally {
            await postTab.close();
          }

          const guideTab = await localCtx.newPage();
          try {
            await guideTab.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${guideId}&action=edit`);
            await guideTab.waitForEditorReady();
            const guideFirst = await guideTab.evaluate(`
              const ed = window.wp.data.select('core/editor');
              return {
                title: ed.getEditedPostAttribute('title'),
                dirty: ed.isEditedPostDirty(),
                content: ed.getEditedPostContent(),
              };
            `);
            assert.equal(guideFirst.title, 'Fresh First Open Guide');
            assert.equal(guideFirst.dirty, false);
            assert.match(guideFirst.content, /Latest guide body on first open\./);
          } finally {
            await guideTab.close();
          }
          console.log('[GD-29 stage] first open complete: pages, posts, guides');
        } finally {
          await localCtx.close();
        }
      },
    );

    it(
      'continuous writer -> agent -> writer -> built HTML handoff preserves untouched Markdown and clean media paths',
      { timeout: SCENARIO_TIMEOUT_MS },
      async () => {
        const { projectDir, session, gateway, sharedLocalCtx } = harness;
        const journeyId = session.keyToPostId['pages/journey'];
        const journeyPath = path.join(projectDir, 'docs', 'pages', 'journey.md');
        const journeyHeroPath = path.join(projectDir, 'docs', 'pages', 'assets', 'journey-hero.png');
        const journeyInlinePath = path.join(projectDir, 'docs', 'pages', 'assets', 'journey-inline.png');
        const atomicTmp = path.join(projectDir, 'docs', 'pages', '.atomic-journey.tmp');
        let buildProjectDir = null;

        const tab = await sharedLocalCtx.newPage();
        try {
          const beforeHits = harness.gateway.getStats().directStaticHits;
          await tab.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${journeyId}&action=edit`);
          await tab.waitForEditorReady();

          if (!isBaselineDisabled()) {
            assert.ok(
              session.baselineMode === 'warm' || session.baselineMode === 'cold-capture',
              `Expected reusable baselineMode ("warm" or "cold-capture"), got ${JSON.stringify(session.baselineMode)}`,
            );
            const afterHits = harness.gateway.getStats().directStaticHits;
            assert.ok(
              afterHits - beforeHits >= 1,
              `Expected direct static asset serving delta >= 1 on real Chromium editor load (before=${beforeHits}, after=${afterHits})`,
            );
          }

          // 2a. Actual writer visual save #1 in Gutenberg (update callout block attribute)
          await tab.evaluate(`
            const beSelect = window.wp.data.select('core/block-editor');
            const beDispatch = window.wp.data.dispatch('core/block-editor');
            const callout = beSelect.getBlocks().find((b) => b.name === 'gutendocs/callout');
            if (!callout) throw new Error('Expected gutendocs/callout block on journey page');
            beDispatch.updateBlockAttributes(callout.clientId, { title: 'Visual Save One Title' });
            await window.wp.data.dispatch('core/editor').savePost();
          `);
          await tab.waitFor(
            'visual save #1 completes cleanly',
            `!window.wp.data.select('core/editor').isSavingPost()
              && !window.wp.data.select('core/editor').isEditedPostDirty()`,
            20_000,
          );
          const afterVisualSave1 = readFileSync(journeyPath, 'utf8');
          assert.match(afterVisualSave1, /:::tip\[Visual Save One Title\]/);
          console.log('[GD-29 stage] journey 2a complete: visual save #1');

          // 2b. External atomic Markdown edit while Gutenberg stays open (clean) + measure 3 samples
          const refreshSamples = [];
          const atomicMd = afterVisualSave1
            .replace('Journey Home', 'Atomically Refreshed Home')
            .replace('Loaded directly from disk for journey.', 'Updated via atomic temp+rename swap.');
          writeFileSync(atomicTmp, atomicMd, 'utf8');
          const externalWriteAt1 = performance.now();
          renameSync(atomicTmp, journeyPath);

          await tab.waitFor(
            'clean editor auto-refreshes after atomic replacement and stays clean',
            `window.wp.data.select('core/editor').getEditedPostAttribute('title') === 'Atomically Refreshed Home'
              && window.wp.data.select('core/editor').getEditedPostContent().includes('Updated via atomic temp+rename swap.')
              && !window.wp.data.select('core/editor').isEditedPostDirty()
              && !window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice')`,
            EDITOR_REFRESH_WAIT_MS,
            50,
          );
          refreshSamples.push(Math.round(performance.now() - externalWriteAt1));

          for (const sampleIdx of [2, 3]) {
            const marker = `Clean sample ${sampleIdx} marker.`;
            const nextMd = `${readFileSync(journeyPath, 'utf8').trimEnd()}\n\n${marker}\n`;
            const t0 = performance.now();
            if (sampleIdx === 2) {
              writeFileSync(journeyPath, nextMd, 'utf8');
            } else {
              writeFileSync(atomicTmp, nextMd, 'utf8');
              renameSync(atomicTmp, journeyPath);
            }
            await tab.waitFor(
              `clean refresh sample #${sampleIdx}`,
              `window.wp.data.select('core/editor').getEditedPostContent().includes(${JSON.stringify(marker)})
                && !window.wp.data.select('core/editor').isEditedPostDirty()`,
              EDITOR_REFRESH_WAIT_MS,
              50,
            );
            refreshSamples.push(Math.round(performance.now() - t0));
          }
          for (const sampleMs of refreshSamples) {
            assert.ok(
              sampleMs < EDITOR_REFRESH_WAIT_MS,
              `Clean auto-refresh sample ${sampleMs}ms exceeded editor wait budget ${EDITOR_REFRESH_WAIT_MS}ms`,
            );
          }
          console.log(
            `[GD-29 live browser metric] cleanAutoRefreshSamplesMs=${JSON.stringify(refreshSamples)} min=${Math.min(...refreshSamples)} max=${Math.max(...refreshSamples)} editorRefreshWaitMs=${EDITOR_REFRESH_WAIT_MS} scenarioTimeoutMs=${SCENARIO_TIMEOUT_MS}`,
          );

          // 2b-race. Typing mid-refresh MUST abort auto-apply, show conflict warning, preserve both edits
          const mdBeforeRace = readFileSync(journeyPath, 'utf8');
          const raceDiskMd = `${mdBeforeRace.trimEnd()}\n\nMid-refresh disk edit marker.\n`;
          writeFileSync(journeyPath, raceDiskMd, 'utf8');
          await tab.evaluate(`
            const pollPromise = window.gutendocsEditorSync.pollNow(true);
            window.wp.data.dispatch('core/editor').editPost({ title: 'Typed Mid-Refresh Title' });
            await pollPromise;
          `);
          await tab.waitFor(
            'mid-refresh typing converts to conflict notice and preserves writer title',
            `window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice' && n.isDismissible === false)
              && window.wp.data.select('core/editor').getEditedPostAttribute('title') === 'Typed Mid-Refresh Title'
              && window.wp.data.select('core/editor').isEditedPostDirty()`,
            15_000,
          );
          assert.equal(readFileSync(journeyPath, 'utf8'), raceDiskMd, 'Mid-refresh typing must never clobber disk edit');
          await tab.evaluate(`
            const notice = window.wp.data.select('core/notices').getNotices().find((n) => n.id === 'gutendocs-disk-conflict-notice');
            const reloadAct = notice.actions.find((a) => a.label === 'Reload from disk');
            await reloadAct.onClick();
          `);
          await tab.waitFor(
            'manual reload after mid-refresh race leaves editor clean',
            `!window.wp.data.select('core/editor').isEditedPostDirty()
              && window.wp.data.select('core/editor').getEditedPostAttribute('title') === 'Atomically Refreshed Home'
              && window.wp.data.select('core/editor').getEditedPostContent().includes('Mid-refresh disk edit marker.')`,
            15_000,
          );
          console.log('[GD-29 stage] journey 2b complete: clean auto-refresh and mid-refresh typing race');

          // 2c. Actual writer visual save #2 in Gutenberg (edit first paragraph block after auto-refresh)
          await tab.evaluate(`
            const beSelect = window.wp.data.select('core/block-editor');
            const beDispatch = window.wp.data.dispatch('core/block-editor');
            const blocks = beSelect.getBlocks();
            const para = blocks.find((b) => b.name === 'core/paragraph' && String(b.attributes?.content || '').includes('Updated via atomic temp+rename swap.'));
            if (!para) throw new Error('Expected refreshed paragraph block');
            beDispatch.updateBlockAttributes(para.clientId, {
              content: 'Updated via atomic temp+rename swap. Plus Visual Save Two edit.',
            });
            await window.wp.data.dispatch('core/editor').savePost();
          `);
          await tab.waitFor(
            'visual save #2 completes cleanly',
            `!window.wp.data.select('core/editor').isSavingPost()
              && !window.wp.data.select('core/editor').isEditedPostDirty()`,
            20_000,
          );
          const afterVisualSave2 = readFileSync(journeyPath, 'utf8');
          assert.match(afterVisualSave2, /:::tip\[Visual Save One Title\]/);
          assert.match(afterVisualSave2, /Updated via atomic temp\+rename swap\. Plus Visual Save Two edit\./);
          assert.ok(
            afterVisualSave2.includes('This **untouched** paragraph with `inline code` must survive visual saves and external edits byte-for-byte.'),
            'Untouched Markdown must survive visual save #1, external edit, and visual save #2 verbatim',
          );
          assert.match(afterVisualSave2, /\.\/assets\/journey-inline\.png/);
          assert.doesNotMatch(
            afterVisualSave2,
            /\/wp-content\/gutendocs-media\/|\?gd=[a-f0-9]{12}/,
            'Visual Save #2 must strip editor media projection URLs back to clean relative paths on disk',
          );

          // Zero feedback loops or self-conflicts across two subsequent poll cycles
          const pollCountBefore = tab.responses.filter(
            (r) => r.url.includes('/_gutendocs/poll') || r.url.includes(`/gutendocs/v1/status/${journeyId}`),
          ).length;
          const reloadCountBefore = tab.responses.filter((r) => r.url.includes(`/gutendocs/v1/reload/${journeyId}`)).length;
          await tab.evaluate(`
            await window.gutendocsEditorSync.pollNow();
            await window.gutendocsEditorSync.pollNow();
          `);
          const reloadCountAfter = tab.responses.filter((r) => r.url.includes(`/gutendocs/v1/reload/${journeyId}`)).length;
          assert.equal(reloadCountAfter, reloadCountBefore, 'Subsequent unchanged polls must not trigger reload loops');
          assert.ok(
            tab.responses.filter(
              (r) => r.url.includes('/_gutendocs/poll') || r.url.includes(`/gutendocs/v1/status/${journeyId}`),
            ).length >= pollCountBefore + 2,
            'Expected two subsequent status polls to complete cleanly',
          );
          const stillCleanAfterPolls = await tab.evaluate(`
            return !window.wp.data.select('core/editor').isEditedPostDirty()
              && !window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice');
          `);
          assert.equal(stillCleanAfterPolls, true, 'Editor must stay clean with zero conflict notices across subsequent polls');

          // Same-name image replacement WITHOUT changing Markdown -> updates ?gd= token and keeps editor clean + Markdown untouched
          const mdBeforeImgSwap = readFileSync(journeyPath, 'utf8');
          const oldInlineToken = await tab.evaluate(`
            const c = window.wp.data.select('core/editor').getEditedPostContent();
            const m = c.match(/journey-inline\\.png\\?gd=([a-f0-9]{12})/);
            return m ? m[1] : null;
          `);
          assert.ok(oldInlineToken, 'Expected initial ?gd= token on inline image');
          writeFileSync(journeyInlinePath, TINY_PNG_A);
          writeFileSync(journeyHeroPath, TINY_PNG_B);
          await tab.waitFor(
            'same-name image swap refreshes inline image token and stays clean',
            `(() => {
              const c = window.wp.data.select('core/editor').getEditedPostContent();
              const m = c.match(/journey-inline\\.png\\?gd=([a-f0-9]{12})/);
              return Boolean(m && m[1] !== ${JSON.stringify(oldInlineToken)}) && !window.wp.data.select('core/editor').isEditedPostDirty();
            })()`,
            15_000,
          );
          assert.equal(readFileSync(journeyPath, 'utf8'), mdBeforeImgSwap, 'Image-only swap must not modify Markdown');
          console.log('[GD-29 stage] journey 2c complete: visual save #2 and media strip');
        } finally {
          await tab.close();
          if (existsSync(atomicTmp)) unlinkSync(atomicTmp);
        }

        // Run `gutendocs build` on an isolated snapshot of the journey document
        try {
          buildProjectDir = buildIsolatedJourneyProject(projectDir, journeyPath);
          const buildStart = performance.now();
          const buildConfig = loadConfig(buildProjectDir);
          await runBuild({ config: buildConfig, stdout: null, stderr: null });
          const buildElapsedMs = Math.round(performance.now() - buildStart);
          console.log(`[GD-29 live build metric] buildElapsedMs=${buildElapsedMs} scenarioTimeoutMs=${SCENARIO_TIMEOUT_MS}`);
          const builtHtml = readFileSync(path.join(buildConfig.paths.output, 'journey', 'index.html'), 'utf8');
          assert.match(builtHtml, /Visual Save One Title/, 'Built HTML must contain Visual Save #1');
          assert.match(builtHtml, /Updated via atomic temp\+rename swap\./, 'Built HTML must contain external Markdown edit');
          assert.match(builtHtml, /Plus Visual Save Two edit\./, 'Built HTML must contain Visual Save #2');
          assert.match(builtHtml, /Untouched Preserved Section/, 'Built HTML must contain untouched Markdown section');
          assert.match(builtHtml, /<strong>untouched<\/strong>/, 'Built HTML must preserve untouched Markdown formatting');
          assert.match(builtHtml, /<code>inline code<\/code>/, 'Built HTML must preserve untouched inline code');
          const distFiles = listFilesRecursive(buildConfig.paths.output);
          assert.equal(
            distFiles.some((rel) => /two-tabs/i.test(rel)),
            false,
            'Isolated journey build must not contain unrelated two-tabs files',
          );
          for (const rel of distFiles) {
            if (!/\.(?:html|xml|json|txt|js|css|svg)$/i.test(rel)) continue;
            const text = readFileSync(path.join(buildConfig.paths.output, ...rel.split('/')), 'utf8');
            assert.equal(text.includes('baseline.invalid'), false, `baseline.invalid leaked into ${rel}`);
            assert.equal(text.includes('Two Tabs'), false, `Unrelated GD-29 document "Two Tabs" leaked into ${rel}`);
          }
          const journeyHits = await queryBuiltPagefind(buildConfig.paths.output, 'Visual Save Two edit');
          assert.equal(journeyHits.length, 1, 'Expected isolated journey build to return exactly 1 Pagefind hit');
          for (const hit of journeyHits) {
            assert.equal(hit.url, '/journey/', `Expected Pagefind hit URL "/journey/", got ${JSON.stringify(hit.url)}`);
            assert.ok(
              String(hit.content || '').includes('Visual Save Two edit'),
              `Expected Pagefind hit content to include "Visual Save Two edit", got ${JSON.stringify(hit.content)}`,
            );
          }
          const unrelatedHits = await queryBuiltPagefind(buildConfig.paths.output, 'disconnect');
          assert.equal(unrelatedHits.length, 0, 'Expected Pagefind index of isolated build to exclude sibling offline-page "disconnect"');
          console.log(`[GD-29 stage] journey build complete: runBuild() verified (${buildElapsedMs}ms)`);
        } finally {
          if (buildProjectDir) rmSync(buildProjectDir, { recursive: true, force: true });
        }
      },
    );

    it(
      'two tabs: clean second tab auto-refreshes, dirty tab blocks stale overwrite with 409, then bound overwrite strips media URLs',
      { timeout: SCENARIO_TIMEOUT_MS },
      async () => {
        const { projectDir, session, gateway, sharedLocalCtx } = harness;
        const twoTabsId = session.keyToPostId['pages/two-tabs'];
        const twoTabsPath = path.join(projectDir, 'docs', 'pages', 'two-tabs.md');
        const tabA = await sharedLocalCtx.newPage();
        const tabB = await sharedLocalCtx.newPage();
        try {
          await tabA.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${twoTabsId}&action=edit`);
          await tabA.waitForEditorReady();
          await tabB.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${twoTabsId}&action=edit`);
          await tabB.waitForEditorReady();

          await tabA.evaluate(`
            window.wp.data.dispatch('core/editor').editPost({ title: 'Saved From Tab A' });
            await window.wp.data.dispatch('core/editor').savePost();
          `);
          await tabA.waitFor(
            'Tab A save completes cleanly',
            `!window.wp.data.select('core/editor').isSavingPost() && !window.wp.data.select('core/editor').isEditedPostDirty()`,
            20_000,
          );

          await tabB.waitFor(
            'clean Tab B auto-refreshes after Tab A saves',
            `window.wp.data.select('core/editor').getEditedPostAttribute('title') === 'Saved From Tab A'
              && !window.wp.data.select('core/editor').isEditedPostDirty()`,
            15_000,
          );

          await tabB.evaluate(`
            window.wp.data.dispatch('core/editor').editPost({ title: 'Tab B Unsaved Title' });
          `);
          const externalIntervening1 = readFileSync(twoTabsPath, 'utf8').replace('Saved From Tab A', 'External Disk Edit 1');
          writeFileSync(twoTabsPath, externalIntervening1, 'utf8');

          await tabB.waitFor(
            'dirty Tab B shows non-dismissible conflict warning with actions',
            `window.wp.data.select('core/notices').getNotices().some((n) =>
              n.id === 'gutendocs-disk-conflict-notice'
              && n.isDismissible === false
              && typeof n.content === 'string'
              && n.content.trim().length > 0
              && Array.isArray(n.actions)
              && n.actions.length >= 2
            )`,
            15_000,
          );

          const externalIntervening2 = externalIntervening1.replace('External Disk Edit 1', 'External Disk Edit 2');
          writeFileSync(twoTabsPath, externalIntervening2, 'utf8');
          const respBeforeIntervening = tabB.responses.length;
          await tabB.evaluate(`
            const notice = window.wp.data.select('core/notices').getNotices().find((n) => n.id === 'gutendocs-disk-conflict-notice');
            const ov = notice.actions.find((a) => a.label === 'Overwrite file on disk');
            await ov.onClick();
          `);
          await tabB.waitFor(
            'intervening overwrite finishes saving',
            `!window.wp.data.select('core/editor').isSavingPost()`,
            15_000,
          );
          const sawIntervening409 = tabB.responses
            .slice(respBeforeIntervening)
            .some((r) => r.status === 409 && r.url.includes(`/wp-json/wp/v2/pages/${twoTabsId}`));
          assert.ok(sawIntervening409, 'Overwrite after intervening external edit must return HTTP 409');
          assert.equal(readFileSync(twoTabsPath, 'utf8'), externalIntervening2, 'Intervening external edit must NOT be overwritten');

          const preservedAfter409 = await tabB.evaluate(`return window.wp.data.select('core/editor').getEditedPostAttribute('title');`);
          assert.equal(preservedAfter409, 'Tab B Unsaved Title', 'Unsaved editor title must remain preserved after HTTP 409');

          await tabB.waitFor(
            'refreshed conflict notice ready after 409',
            `window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice')`,
            10_000,
          );
          await tabB.evaluate(`
            const notice = window.wp.data.select('core/notices').getNotices().find((n) => n.id === 'gutendocs-disk-conflict-notice');
            const ov = notice.actions.find((a) => a.label === 'Overwrite file on disk');
            await ov.onClick();
          `);
          await tabB.waitFor(
            'explicit bound overwrite completes cleanly',
            `!window.wp.data.select('core/editor').isSavingPost()
              && !window.wp.data.select('core/editor').isEditedPostDirty()
              && !window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice')`,
            20_000,
          );
          const afterTabBOverwrite = readFileSync(twoTabsPath, 'utf8');
          assert.match(afterTabBOverwrite, /title:\s*Tab B Unsaved Title/);
          assert.match(afterTabBOverwrite, /\.\/assets\/two-tabs-inline\.png/);
          assert.doesNotMatch(
            afterTabBOverwrite,
            /\/wp-content\/gutendocs-media\/|\?gd=[a-f0-9]{12}/,
            'Explicit bound overwrite must strip editor media projection URLs back to clean relative paths on disk',
          );
          console.log('[GD-29 stage] two tabs complete: conflict 409 and bound overwrite');
        } finally {
          await tabB.close();
          await tabA.close();
        }
      },
    );
  },
);
