import assert from 'node:assert/strict';
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { discoverBlocks } from '../../src/blocks/index.js';
import { loadConfig } from '../../src/config/index.js';
import { DocumentStore, loadContentAdapter } from '../../src/playground/index.js';
import {
  ANY_LOOPBACK_RE,
  BUILTIN_BLOCK_NAMES,
  EDITOR_REFRESH_WAIT_MS,
  GD29_SKIP_REASON,
  SCENARIO_TIMEOUT_MS,
  SETUP_TIMEOUT_MS,
  TEARDOWN_TIMEOUT_MS,
  createGd29Context,
  startGd29Harness,
} from './gd29-helpers.js';

describe(
  'GD-29 live WordPress browser admin lists, post-new round-trips, and remote network sync',
  { concurrency: false, skip: GD29_SKIP_REASON },
  () => {
    let harness = null;

    before(async () => {
      harness = await startGd29Harness('admin-network fixture ready');
    }, { timeout: SETUP_TIMEOUT_MS });

    after(async () => {
      if (harness) await harness.stop();
    }, { timeout: TEARDOWN_TIMEOUT_MS });

    it(
      'admin lists show new, moved, and invalid files without restart and poll for live page additions',
      { timeout: SCENARIO_TIMEOUT_MS },
      async () => {
        const { projectDir, gateway, sharedLocalCtx } = harness;
        const adminMoveSrc = path.join(projectDir, 'docs', 'pages', 'admin-list-move-src.md');
        const adminMoveDst = path.join(projectDir, 'docs', 'pages', 'admin-list-moved.md');
        const brokenPagePath = path.join(projectDir, 'docs', 'pages', 'broken-page.md');
        const newPagePath = path.join(projectDir, 'docs', 'pages', 'brand-new-page.md');
        const polledPagePath = path.join(projectDir, 'docs', 'pages', 'polled-live-page.md');
        const newPostPath = path.join(projectDir, 'docs', 'posts', 'brand-new-post.md');
        const newGuidePath = path.join(projectDir, 'docs', 'guides', 'brand-new-guide.md');
        const origAdminMoveBytes = readFileSync(adminMoveSrc, 'utf8');

        const listTab = await sharedLocalCtx.newPage();
        try {
          renameSync(adminMoveSrc, adminMoveDst);
          writeFileSync(newPagePath, '---\ntitle: Brand New Disk Page\n---\n\nAdded without restarting.\n', 'utf8');
          writeFileSync(brokenPagePath, '---\ntitle: ""\n---\n\nInvalid blank title.\n', 'utf8');
          writeFileSync(newPostPath, '---\ntitle: Brand New Disk Post\n---\n\nPost added live.\n', 'utf8');
          writeFileSync(newGuidePath, '---\ntitle: Brand New Disk Guide\n---\n\nGuide added live.\n', 'utf8');

          await listTab.navigate(`${gateway.localOrigin}/wp-admin/edit.php?post_type=page`);
          await listTab.waitFor(
            'Pages admin list shows newly created valid file, moved entry, and persistent error notice',
            `document.body.innerText.includes('Brand New Disk Page')
              && document.body.innerText.includes('Admin Move Target')
              && document.body.innerText.includes('broken-page.md')
              && document.querySelector('.gutendocs-list-diagnostics-notice') !== null`,
            20_000,
          );

          writeFileSync(polledPagePath, '---\ntitle: Polled Live Page\n---\n\nDetected while list was open.\n', 'utf8');
          await listTab.waitFor(
            'open Pages list shows updates notice via list-sync.js',
            `(() => {
              const el = document.getElementById('gutendocs-list-updates-notice');
              return Boolean(el && !el.hidden && /new|updated|available|reload/i.test(el.innerText));
            })()`,
            15_000,
          );

          unlinkSync(brokenPagePath);
          await listTab.navigate(`${gateway.localOrigin}/wp-admin/edit.php?post_type=post`);
          await listTab.waitFor('Posts admin list shows new disk post', `document.body.innerText.includes('Brand New Disk Post')`, 15_000);
          await listTab.navigate(`${gateway.localOrigin}/wp-admin/edit.php?post_type=guide`);
          await listTab.waitFor('Guides admin list shows new disk guide', `document.body.innerText.includes('Brand New Disk Guide')`, 15_000);
          console.log('[GD-29 stage] admin lists live polling complete');
        } finally {
          for (const createdPath of [newPagePath, polledPagePath, newPostPath, newGuidePath, brokenPagePath]) {
            if (existsSync(createdPath)) unlinkSync(createdPath);
          }
          if (existsSync(adminMoveDst)) unlinkSync(adminMoveDst);
          if (!existsSync(adminMoveSrc)) writeFileSync(adminMoveSrc, origAdminMoveBytes, 'utf8');
          await listTab.close();
        }
      },
    );

    async function runPostNewRoundTripCases(createCases, stageLabel) {
      const { projectDir, sharedLocalCtx } = harness;
      for (const item of createCases) {
        const p = await sharedLocalCtx.newPage();
        try {
          await p.navigate(item.url);
          await p.waitForEditorReady();
          await p.evaluate(`
            const ed = window.wp.data.dispatch('core/editor');
            ed.editPost({
              title: ${JSON.stringify(item.title)},
              status: ${JSON.stringify(item.status)},
              content: '<!-- wp:paragraph --><p>Created from post-new.php.</p><!-- /wp:paragraph -->',
            });
            await ed.savePost();
          `);
          await p.waitFor(
            `save completes for ${item.title}`,
            `!window.wp.data.select('core/editor').isSavingPost() && !window.wp.data.select('core/editor').isEditedPostDirty()`,
            20_000,
          );
          assert.equal(existsSync(item.expectedFile), true, `Expected ${item.expectedFile} to be written on disk`);
          const md = readFileSync(item.expectedFile, 'utf8');
          assert.match(md, new RegExp(`title:\\s*"?${item.title}"?`));
          assert.match(md, /Created from post-new\.php\./);
          if (item.status === 'draft') {
            assert.match(md, /status:\s*draft/);
          }
        } finally {
          await p.close();
        }
      }

      const restartConfig = loadConfig(projectDir);
      const restartBlocks = discoverBlocks({ blocks: restartConfig.paths.blocks });
      const restartStore = new DocumentStore({
        config: restartConfig,
        contentAdapter: await loadContentAdapter(),
        includeDrafts: true,
        readOnly: false,
        parseOptions: {
          directives: restartBlocks.directives,
          fencedCode: restartBlocks.fencedCode,
        },
      });
      restartStore.initialize();
      for (const item of createCases) {
        const doc = restartStore.byKey.get(item.key);
        assert.ok(doc, `${item.key} must be tracked in store after restart`);
        assert.ok(Number.isInteger(doc.postId) && doc.postId > 0, `${item.key} must receive deterministic postId after restart`);
        assert.equal(doc.metadata.title, item.title);
        assert.equal(doc.metadata.status, item.status);
        assert.match(doc.postContent, /Created from post-new\.php\./);
      }
      console.log(`[GD-29 stage] ${stageLabel}`);
    }

    it(
      'post-new.php creates draft and published pages and DocumentStore.initialize() reloads them deterministically',
      { timeout: SCENARIO_TIMEOUT_MS },
      async () => {
        const { projectDir, gateway } = harness;
        await runPostNewRoundTripCases(
          [
            {
              url: `${gateway.localOrigin}/wp-admin/post-new.php?post_type=page`,
              title: 'WP Created Draft Page',
              status: 'draft',
              expectedFile: path.join(projectDir, 'docs', 'pages', 'wp-created-draft-page.md'),
              key: 'pages/wp-created-draft-page',
            },
            {
              url: `${gateway.localOrigin}/wp-admin/post-new.php?post_type=page`,
              title: 'WP Created Pub Page',
              status: 'publish',
              expectedFile: path.join(projectDir, 'docs', 'pages', 'wp-created-pub-page.md'),
              key: 'pages/wp-created-pub-page',
            },
          ],
          'post-new.php pages round-trip and DocumentStore reload complete',
        );
      },
    );

    it(
      'post-new.php creates draft and published posts and DocumentStore.initialize() reloads them deterministically',
      { timeout: SCENARIO_TIMEOUT_MS },
      async () => {
        const { projectDir, gateway } = harness;
        await runPostNewRoundTripCases(
          [
            {
              url: `${gateway.localOrigin}/wp-admin/post-new.php`,
              title: 'WP Created Draft Post',
              status: 'draft',
              expectedFile: path.join(projectDir, 'docs', 'posts', 'wp-created-draft-post.md'),
              key: 'posts/wp-created-draft-post',
            },
            {
              url: `${gateway.localOrigin}/wp-admin/post-new.php`,
              title: 'WP Created Pub Post',
              status: 'publish',
              expectedFile: path.join(projectDir, 'docs', 'posts', 'wp-created-pub-post.md'),
              key: 'posts/wp-created-pub-post',
            },
          ],
          'post-new.php posts round-trip and DocumentStore reload complete',
        );
      },
    );

    it(
      'network browser (loopback blocked): launch auth, GD-20 blocks, clean auto-refresh, stale 409, and intervening overwrite 409',
      { timeout: SCENARIO_TIMEOUT_MS },
      async () => {
        const { projectDir, session, gateway, browser } = harness;
        const netSyncId = session.keyToPostId['pages/net-sync'];
        const netSyncPath = path.join(projectDir, 'docs', 'pages', 'net-sync.md');
        const netCtx = await createGd29Context(browser.cdp, { blockLoopback: true });
        try {
          const netPage = await netCtx.newPage();
          try {
            const netLaunch = gateway.issueLaunchUrl(gateway.networkOrigin);
            await netPage.navigate(netLaunch.url);
            await netPage.waitForEditorReady();
            await netPage.navigate(`${gateway.networkOrigin}/wp-admin/post.php?post=${netSyncId}&action=edit`);
            await netPage.waitForEditorReady();

            assert.deepEqual(
              netPage.blockedLoopbackRequests,
              [],
              `Network browser attempted loopback: ${JSON.stringify(netPage.blockedLoopbackRequests)}`,
            );
            assert.deepEqual(netPage.requests.filter((r) => ANY_LOOPBACK_RE.test(r.url)), []);
            assert.deepEqual(netPage.pageErrors, []);
            assert.deepEqual(netPage.consoleErrors, []);

            const netBlocks = await netPage.evaluate(`return window.wp.blocks.getBlockTypes().map((b) => b.name);`);
            for (const name of [...BUILTIN_BLOCK_NAMES, 'demo/local-badge']) {
              assert.ok(netBlocks.includes(name), `Expected ${name} registered in network browser`);
            }

            const netMarker = 'Network clean refresh check.';
            writeFileSync(netSyncPath, `${readFileSync(netSyncPath, 'utf8').trimEnd()}\n\n${netMarker}\n`, 'utf8');
            await netPage.waitFor(
              'network browser clean auto-refresh stays clean',
              `window.wp.data.select('core/editor').getEditedPostContent().includes(${JSON.stringify(netMarker)})
                && !window.wp.data.select('core/editor').isEditedPostDirty()`,
              15_000,
            );

            await netPage.evaluate(`
              window.wp.data.dispatch('core/editor').editPost({ title: 'Network Unsaved Conflict Title' });
            `);
            const netExternalConflict1 = `${readFileSync(netSyncPath, 'utf8').trimEnd()}\n\nNetwork conflict external edit 1.\n`;
            writeFileSync(netSyncPath, netExternalConflict1, 'utf8');
            await netPage.waitFor(
              'network browser shows non-dismissible conflict notice and preserves unsaved title',
              `window.wp.data.select('core/notices').getNotices().some((n) =>
                n.id === 'gutendocs-disk-conflict-notice'
                && n.isDismissible === false
                && typeof n.content === 'string'
                && n.content.trim().length > 0
                && Array.isArray(n.actions)
                && n.actions.length >= 2
              ) && window.wp.data.select('core/editor').getEditedPostAttribute('title') === 'Network Unsaved Conflict Title'`,
              EDITOR_REFRESH_WAIT_MS,
            );
            const netRespBeforeStale = netPage.responses.length;
            await netPage.evaluate(`
              try { await window.wp.data.dispatch('core/editor').savePost(); } catch (_) {}
            `);
            await netPage.waitFor('network stale save settles', `!window.wp.data.select('core/editor').isSavingPost()`, 15_000);
            assert.ok(
              netPage.responses
                .slice(netRespBeforeStale)
                .some((r) => r.status === 409 && r.url.includes(`/wp-json/wp/v2/pages/${netSyncId}`)),
              'Network stale save must return HTTP 409',
            );
            assert.equal(readFileSync(netSyncPath, 'utf8'), netExternalConflict1);
            assert.equal(
              await netPage.evaluate(`return window.wp.data.select('core/editor').getEditedPostAttribute('title');`),
              'Network Unsaved Conflict Title',
            );

            const netExternalConflict2 = `${netExternalConflict1.trimEnd()}\n\nNetwork conflict external edit 2.\n`;
            writeFileSync(netSyncPath, netExternalConflict2, 'utf8');
            const netRespBeforeIntervening = netPage.responses.length;
            await netPage.evaluate(`
              const notice = window.wp.data.select('core/notices').getNotices().find((n) => n.id === 'gutendocs-disk-conflict-notice');
              await notice.actions.find((a) => a.label === 'Overwrite file on disk').onClick();
            `);
            await netPage.waitFor('network intervening overwrite settles', `!window.wp.data.select('core/editor').isSavingPost()`, 15_000);
            assert.ok(
              netPage.responses
                .slice(netRespBeforeIntervening)
                .some((r) => r.status === 409 && r.url.includes(`/wp-json/wp/v2/pages/${netSyncId}`)),
              'Network overwrite after intervening disk edit must return fresh HTTP 409',
            );
            assert.equal(readFileSync(netSyncPath, 'utf8'), netExternalConflict2);
            assert.equal(
              await netPage.evaluate(`return window.wp.data.select('core/editor').getEditedPostAttribute('title');`),
              'Network Unsaved Conflict Title',
            );
            assert.deepEqual(netPage.blockedLoopbackRequests, []);
            console.log('[GD-29 stage] network browser complete: auth, GD-20, refresh, and conflict 409');
          } finally {
            await netPage.close();
          }
        } finally {
          await netCtx.close();
        }
      },
    );

    it(
      'network browser (loopback blocked): external deletion locks rescue state within wait budget and blocks save with 409',
      { timeout: SCENARIO_TIMEOUT_MS },
      async () => {
        const { projectDir, session, gateway, browser } = harness;
        const netDeleteId = session.keyToPostId['pages/net-delete'];
        const netDeletePath = path.join(projectDir, 'docs', 'pages', 'net-delete.md');
        const originalNetDeleteBytes = readFileSync(netDeletePath, 'utf8');
        const netCtx = await createGd29Context(browser.cdp, { blockLoopback: true });
        try {
          const netDelPage = await netCtx.newPage();
          try {
            const netLaunch = gateway.issueLaunchUrl(gateway.networkOrigin);
            await netDelPage.navigate(netLaunch.url);
            await netDelPage.waitForEditorReady();
            await netDelPage.navigate(`${gateway.networkOrigin}/wp-admin/post.php?post=${netDeleteId}&action=edit`);
            await netDelPage.waitForEditorReady();
            await netDelPage.evaluate(`
              window.wp.data.dispatch('core/editor').editPost({ title: 'Network Rescue Title' });
            `);
            await netDelPage.waitForRestIdle();
            const netDeleteRescueStart = performance.now();
            unlinkSync(netDeletePath);
            await netDelPage.waitFor(
              'network removed file locks rescue state and keeps unsaved text',
              `window.wp.data.select('core/notices').getNotices().some((n) =>
                n.id === 'gutendocs-file-deleted-notice'
                && typeof n.content === 'string'
                && n.content.trim().length > 0
                && !(n.actions && n.actions.length > 0)
              )
                && window.wp.data.select('core/editor').isPostSavingLocked()
                && window.wp.data.select('core/editor').getEditedPostAttribute('title') === 'Network Rescue Title'`,
              EDITOR_REFRESH_WAIT_MS,
            );
            const netDeleteRescueMs = Math.round(performance.now() - netDeleteRescueStart);
            const netDelSaveBlocked = await netDelPage.evaluate(`
              try {
                await window.wp.apiFetch({
                  path: '/wp/v2/pages/${netDeleteId}',
                  method: 'POST',
                  data: { title: 'Should Not Recreate On Network' },
                });
                return { blocked: false };
              } catch (err) {
                return { blocked: true, status: err?.data?.status || err?.status };
              }
            `);
            assert.equal(netDelSaveBlocked.blocked, true);
            assert.equal(netDelSaveBlocked.status, 409);
            assert.equal(existsSync(netDeletePath), false, 'Deleted file must never be recreated from network browser');
            assert.deepEqual(netDelPage.blockedLoopbackRequests, []);
            assert.deepEqual(netDelPage.requests.filter((r) => ANY_LOOPBACK_RE.test(r.url)), []);
            console.log(`[GD-29 stage] network deleted-file rescue complete: warning in ${netDeleteRescueMs}ms`);
          } finally {
            await netDelPage.close();
          }
        } finally {
          if (!existsSync(netDeletePath)) writeFileSync(netDeletePath, originalNetDeleteBytes, 'utf8');
          await netCtx.close();
        }
      },
    );
  },
);
