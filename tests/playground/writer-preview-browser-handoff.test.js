// SPDX-License-Identifier: BUSL-1.1
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { authenticateBrowserContext } from '../helpers/cdp-browser.js';
import {
  PREVIEW_BASE,
  VISIBLE_SHADOW_TEXT_EXPR,
  WRITER_PREVIEW_SKIP_REASON,
  assertPageHealthy,
  clickShadowAction,
  clickTopBarViewMenuItem,
  createWriterPreviewContext,
  ensurePreviewSidebarPanelOpen,
  runPagefindSearch,
  runTwoSaveHandoffJourney,
  startWriterPreviewHarness,
  waitForBuildingState,
} from './writer-preview-browser-helpers.js';

describe(
  'GD-38 writer preview real-browser handoff, alias redirect, and sticky failure recovery (local)',
  { concurrency: false, skip: WRITER_PREVIEW_SKIP_REASON },
  () => {
    let harness = null;
    let priorPublished = null;

    before(async () => {
      harness = await startWriterPreviewHarness();
    }, { timeout: 120_000 });

    after(async () => {
      if (harness) await harness.stop();
    }, { timeout: 30_000 });

    it(
      'local browser (127.0.0.1): two-save cycle, alias redirect, draft exclusion, live writer-agent handoff, dirty modal, return close/fallback, and timings',
      { timeout: 240_000 },
      async () => {
        priorPublished = await runTwoSaveHandoffJourney(harness, {
          label: 'local',
          origin: harness.gateway.localOrigin,
          blockLoopback: false,
          rev1Token: 'zephyralpha',
          agentToken: 'cobaltbeta',
          rev2Token: 'ambergamma',
        });
      },
    );

    it(
      'failure and recovery (sticky failed keeps prior preview outdated)',
      { timeout: 180_000 },
      async () => {
        const { projectDir, session, writerPreview, gateway, browser, privatePlaygroundRe, validIndexTemplate } = harness;
        const indexMd = path.join(projectDir, 'docs', 'pages', 'index.md');
        const homeId = session.keyToPostId['pages/index'];
        const leasedPrior = priorPublished?.revId
          ? writerPreview.acquire('published', priorPublished.revId)
          : null;
        const reusePrior = Boolean(leasedPrior && priorPublished?.diskContent);
        if (leasedPrior) leasedPrior.release();

        writeFileSync(indexMd, reusePrior ? priorPublished.diskContent : validIndexTemplate, 'utf8');
        const priorDiskContent = readFileSync(indexMd, 'utf8');
        const priorToken = reusePrior ? priorPublished.token : 'Initial home paragraph.';

        const ctx = await createWriterPreviewContext(browser.cdp, { blockLoopback: false });
        const allTabs = [];

        try {
          const editor = await ctx.newPage();
          allTabs.push(['case2:editor', editor]);
          if (reusePrior) {
            await authenticateBrowserContext(editor.raw, gateway.issueLaunchUrl(gateway.localOrigin));
            await editor.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${homeId}&action=edit`);
          } else {
            await editor.navigate(gateway.issueLaunchUrl(gateway.localOrigin).url);
          }
          await editor.waitForEditorReady('case2:init');
          await editor.waitFor(
            'case2 initial disk content synced into Gutenberg',
            `!window.wp.data.select('core/editor').isEditedPostDirty()
              && window.wp.data.select('core/block-editor').getBlocks().some((b) => String(b.attributes?.content || '').includes(${JSON.stringify(priorToken)}))`,
            30_000,
          );

          // 1. Reuse Case 1's published revision (or build R1 when run standalone via --only)
          const previewTabPromise = ctx.waitForNewPage(`${PREVIEW_BASE}/`, 20_000, editor);
          await clickTopBarViewMenuItem(editor);
          const preview = await previewTabPromise;
          allTabs.push(['case2:preview', preview]);
          await preview.waitFor(
            'prior published preview visible',
            `(() => {
              const t = ${VISIBLE_SHADOW_TEXT_EXPR};
              return location.pathname.includes('/_gutendocs/preview/site/published/')
                && document.body.innerText.includes(${JSON.stringify(priorToken)})
                && window.gutendocsPreviewClient?.getState?.()?.status?.state === 'current'
                && /preview|local/i.test(t)
                && !/outdated|failed/i.test(t);
            })()`,
            90_000,
          );
          if (reusePrior) {
            const openedRevId = await preview.evaluate(`return location.pathname.split('/')[5] || '';`);
            assert.equal(openedRevId, priorPublished.revId, 'Expected Case 2 to reuse Case 1 published revision without rebuilding');
          }

          // 2. Break page via Gutenberg save -> Refresh -> sticky failed in BOTH preview and editor while prior preview stays visible
          await editor.bringToFront();
          await editor.evaluate(`
            const be = window.wp.data.dispatch('core/block-editor');
            const blocks = window.wp.data.select('core/block-editor').getBlocks();
            const para = blocks.find((b) => b.name === 'core/paragraph');
            be.updateBlockAttributes(para.clientId, { content: 'Broken <a href="missing-page.md">link</a>.' });
            await window.wp.data.dispatch('core/editor').savePost();
          `);
          await editor.waitFor(
            'broken save completed',
            `!window.wp.data.select('core/editor').isSavingPost() && !window.wp.data.select('core/editor').isEditedPostDirty()`,
            20_000,
          );
          await preview.bringToFront();
          await preview.waitFor(
            'preview marks broken save stale',
            `(() => {
              const t = ${VISIBLE_SHADOW_TEXT_EXPR};
              return window.gutendocsPreviewClient?.getState?.()?.status?.state === 'stale'
                && /outdated|stale/i.test(t)
                && !/previewed locally/i.test(t);
            })()`,
            15_000,
          );
          await clickShadowAction(preview, 'primary', { semanticRe: /refresh/i });
          await preview.waitFor(
            'preview shows sticky failed with actionable error and keeps prior preview visible',
            `(() => {
              const sr = window.gutendocsPreviewClient?.getShadowRoot?.();
              const st = window.gutendocsPreviewClient?.getState?.()?.status?.state;
              const errEl = sr?.querySelector('.gd-error');
              const t = ${VISIBLE_SHADOW_TEXT_EXPR};
              return st === 'failed'
                && /outdated|failed/i.test(t)
                && !/previewed locally/i.test(t)
                && errEl?.hidden === false
                && errEl?.textContent?.includes('missing-page.md')
                && document.body.innerText.includes(${JSON.stringify(priorToken)});
            })()`,
            60_000,
          );
          await editor.bringToFront();
          await ensurePreviewSidebarPanelOpen(editor);
          try {
            await editor.waitFor(
              'editor shows sticky failed in state and rendered sidebar DOM',
              `(() => {
                const st = window.gutendocsWriterPreview.getState();
                const panelText = document.querySelector('.gutendocs-writer-preview-panel')?.innerText || '';
                return st.previewStatus.state === 'failed'
                  && /outdated|failed/i.test(panelText)
                  && !/previewed locally/i.test(panelText)
                  && panelText.includes('missing-page.md');
              })()`,
              30_000,
            );
          } catch (err) {
            const editorDiag = await editor
              .evaluate(`
                return JSON.stringify({
                  visibilityState: document.visibilityState,
                  state: window.gutendocsWriterPreview?.getState?.() ?? null,
                  panelText: document.querySelector('.gutendocs-writer-preview-panel')?.innerText ?? null,
                });
              `)
              .catch((e) => `diag-error:${e.message}`);
            throw new Error(`${err.message}\neditor diagnostics: ${editorDiag}`, { cause: err });
          }

          // Reverting bytes without Retry MUST stay failed even after the 1 s scan TTL + a fresh status poll
          writeFileSync(indexMd, priorDiskContent, 'utf8');
          await new Promise((r) => setTimeout(r, 1100));
          const statusCountBeforePoll = preview.responses.filter((r) => r.url.includes('/_gutendocs/preview/status')).length;
          await preview.bringToFront();
          const pollDeadline = Date.now() + 10_000;
          while (Date.now() < pollDeadline) {
            if (preview.responses.filter((r) => r.url.includes('/_gutendocs/preview/status')).length > statusCountBeforePoll) {
              break;
            }
            await new Promise((r) => setTimeout(r, 100));
          }
          assert.ok(
            preview.responses.filter((r) => r.url.includes('/_gutendocs/preview/status')).length > statusCountBeforePoll,
            'Expected a fresh /_gutendocs/preview/status response after revert + 1 s TTL',
          );
          assert.equal(
            await preview.evaluate(`
              const sr = window.gutendocsPreviewClient?.getShadowRoot?.();
              const st = window.gutendocsPreviewClient?.getState?.()?.status?.state;
              const errEl = sr?.querySelector('.gd-error');
              const t = ${VISIBLE_SHADOW_TEXT_EXPR};
              return st === 'failed'
                && /outdated|failed/i.test(t)
                && !/previewed locally/i.test(t)
                && errEl?.hidden === false
                && Boolean(errEl?.textContent?.includes('missing-page.md'));
            `),
            true,
          );

          // 3. Fix via Gutenberg save -> click Retry -> Recovered Home becomes current with error cleared
          await editor.bringToFront();
          await editor.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${homeId}&action=edit`);
          await editor.waitForEditorReady('case2:reload');
          await editor.waitFor(
            'case2 reverted disk content synced into Gutenberg',
            `!window.wp.data.select('core/editor').isEditedPostDirty()
              && window.wp.data.select('core/block-editor').getBlocks().some((b) => String(b.attributes?.content || '').includes(${JSON.stringify(priorToken)}))`,
            30_000,
          );
          await editor.evaluate(`
            window.wp.data.dispatch('core/editor').editPost({ title: 'Recovered Home' });
            await window.wp.data.dispatch('core/editor').savePost();
          `);
          await editor.waitFor(
            'recovery save completed',
            `!window.wp.data.select('core/editor').isSavingPost() && !window.wp.data.select('core/editor').isEditedPostDirty()`,
            20_000,
          );
          await preview.bringToFront();
          await clickShadowAction(preview, 'primary', { semanticRe: /retry/i });
          await waitForBuildingState(preview, 'case2 Retry', priorToken);
          try {
            await preview.waitFor(
              'recovered preview renders Recovered Home as current and clears error state',
              `(() => {
                const sr = window.gutendocsPreviewClient?.getShadowRoot?.();
                if (!sr) return false;
                const st = window.gutendocsPreviewClient?.getState?.()?.status?.state;
                const t = ${VISIBLE_SHADOW_TEXT_EXPR};
                const errEl = sr.querySelector('.gd-error');
                const priorLink = sr.querySelector('[data-gutendocs-preview-action="open-prior"]');
                const draftBanner = sr.querySelector('[data-gutendocs-draft-banner="1"]');
                return document.body.innerText.includes('Recovered Home')
                  && st === 'current'
                  && /preview|local/i.test(t)
                  && !/outdated|failed/i.test(t)
                  && !t.includes('missing-page.md')
                  && errEl?.hidden === true
                  && errEl?.textContent === ''
                  && priorLink?.hidden === true
                  && draftBanner?.hidden === true;
              })()`,
              90_000,
            );
          } catch (err) {
            const recoveryDiag = await preview
              .evaluate(`
                return JSON.stringify({
                  href: location.href,
                  bodySnippet: (document.body?.innerText || '').slice(0, 400),
                  rawShadowText: window.gutendocsPreviewClient?.getShadowRoot?.()?.textContent ?? null,
                  visibleShadowText: ${VISIBLE_SHADOW_TEXT_EXPR},
                  clientState: window.gutendocsPreviewClient?.getState?.() ?? null,
                });
              `)
              .catch((e) => `diag-error:${e.message}`);
            const recentResponses = preview.responses.filter((r) => r.url.includes('/_gutendocs/preview/')).slice(-10);
            throw new Error(
              `${err.message}\nrecovery diagnostics: ${recoveryDiag}\nindex.md:\n${readFileSync(indexMd, 'utf8')}\nrecentPreviewResponses: ${JSON.stringify(recentResponses)}`,
              { cause: err },
            );
          }
          const hiddenOpenPriorVerified = await preview.evaluate(`
            const priorLink = window.gutendocsPreviewClient?.getShadowRoot?.()?.querySelector('[data-gutendocs-preview-action="open-prior"]');
            return Boolean(priorLink && priorLink.hidden === true);
          `);
          assert.equal(hiddenOpenPriorVerified, true);

          const recoveredUrl = await preview.evaluate(`return location.href;`);
          const recoveredPathname = new URL(recoveredUrl).pathname;
          await runPagefindSearch(preview, 'Recovered Home');
          await preview.waitFor(
            'recovered Pagefind search finds Recovered Home on canonical route',
            `(() => {
              const text = document.querySelector('.gd-search-results')?.innerText || '';
              return text.includes('Recovered Home');
            })()`,
            15_000,
          );
          const matchedHref = await preview.evaluate(`
            const link = [...document.querySelectorAll('.gd-search-results a.gd-search-result-link[href]')]
              .find((a) => (a.textContent || '').includes('Recovered Home'));
            return link ? link.href : null;
          `);
          assert.ok(matchedHref, 'Expected Recovered Home search result link');
          assert.equal(new URL(matchedHref).pathname, recoveredPathname);

          console.log(
            JSON.stringify({
              metric: 'gd38_recovery_sequence',
              reusedPriorRevision: reusePrior,
              promptProgress: {
                buildingBadgeObserved: true,
                duplicateTriggerDisabled: true,
                priorContentKeptReadable: true,
              },
              failedRefresh: {
                state: 'failed',
                actionableErrorObserved: true,
                neverMarkedCurrentAfterRevertTtl: true,
              },
              recoveryAndSearch: {
                recoveredTitleVisible: true,
                state: 'current',
                errorCleared: true,
                hiddenOpenPriorVerified,
                pagefindFoundRecoveredTitle: true,
                canonicalRouteMatched: true,
                recoveredUrl,
              },
              operatorActionsAfterHandoff: 0,
            }),
          );
          await preview.close();

          for (const [tabLabel, tab] of allTabs) {
            assertPageHealthy(tab, tabLabel, privatePlaygroundRe, false);
          }
        } finally {
          writeFileSync(indexMd, validIndexTemplate, 'utf8');
          await ctx.close();
        }
      },
    );
  },
);
