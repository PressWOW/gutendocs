// SPDX-License-Identifier: BUSL-1.1
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { authenticateBrowserContext } from '../helpers/cdp-browser.js';
import {
  PREVIEW_BASE,
  WRITER_PREVIEW_SKIP_REASON,
  assertPageHealthy,
  clickShadowAction,
  clickTopBarViewMenuItem,
  createWriterPreviewContext,
  runTwoSaveHandoffJourney,
  startWriterPreviewHarness,
} from './writer-preview-browser-helpers.js';

describe(
  'GD-38 writer preview real-browser network handoff, draft isolation, and auth/CSRF',
  { concurrency: false, skip: WRITER_PREVIEW_SKIP_REASON },
  () => {
    let harness = null;

    before(async () => {
      harness = await startWriterPreviewHarness();
    }, { timeout: 120_000 });

    after(async () => {
      if (harness) await harness.stop();
    }, { timeout: 30_000 });

    it(
      'network browser (loopback blocked): full two-save handoff, alias redirect, draft exclusion, dirty modal, PostViewLink, return close/fallback, and zero loopback leakage',
      { timeout: 240_000 },
      async () => {
        await runTwoSaveHandoffJourney(harness, {
          label: 'network',
          origin: harness.gateway.networkOrigin,
          blockLoopback: true,
          rev1Token: 'crimsonelta',
          agentToken: 'indigoepsilon',
          rev2Token: 'topazzeta',
        });
      },
    );

    it(
      'draft preview isolation, admin list/redirect, and auth/authenticated CSRF',
      { timeout: 180_000 },
      async () => {
        const { projectDir, session, gateway, browser, privatePlaygroundRe } = harness;
        const homeId = session.keyToPostId['pages/index'];
        const draftId = session.keyToPostId['pages/secret-draft'];
        const ctx = await createWriterPreviewContext(browser.cdp, { blockLoopback: false });
        const allTabs = [];

        try {
          const editor = await ctx.newPage();
          allTabs.push(['case2:editor', editor]);
          await authenticateBrowserContext(editor.raw, gateway.issueLaunchUrl(gateway.localOrigin));

          // 1. Draft preview isolation: following published link inside draft preview stays in draft scope + keeps banner
          await editor.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${draftId}&action=edit`);
          await editor.waitForEditorReady('case2:draft');
          const draftTabPromise = ctx.waitForNewPage(`${PREVIEW_BASE}/`, 20_000, editor);
          await clickTopBarViewMenuItem(editor);
          const draftPreview = await draftTabPromise;
          allTabs.push(['case2:draftPreview', draftPreview]);
          try {
            await draftPreview.waitFor(
              'draft preview banner and body visible',
              `(() => {
                const sr = window.gutendocsPreviewClient?.getShadowRoot?.();
                const banner = sr?.querySelector('[data-gutendocs-draft-banner="1"]');
                const st = window.gutendocsPreviewClient?.getState?.();
                return location.pathname.includes('/_gutendocs/preview/site/draft/')
                  && Boolean(banner && banner.hidden === false && /draft/i.test(banner.textContent || ''))
                  && st?.displayedScope === 'draft'
                  && document.body.innerText.includes('browser-draft-999');
              })()`,
              90_000,
            );
          } catch (err) {
            const draftDiag = await draftPreview
              .evaluate(`
                return JSON.stringify({
                  href: location.href,
                  clientState: window.gutendocsPreviewClient?.getState?.() ?? null,
                  shadowText: window.gutendocsPreviewClient?.getShadowRoot?.()?.textContent ?? null,
                  bodySnippet: (document.body?.innerText || '').slice(0, 500),
                });
              `)
              .catch((e) => `diag-error:${e.message}`);
            const errorResponses = draftPreview.responses.filter((r) => r.status >= 400);
            throw new Error(
              `${err.message}\ndraftPreview diagnostics: ${draftDiag}\npageErrors: ${JSON.stringify(draftPreview.pageErrors)}\nconsoleErrors: ${JSON.stringify(draftPreview.consoleErrors)}\nerrorResponses: ${JSON.stringify(errorResponses)}`,
              { cause: err },
            );
          }
          const liveDraftUrl = await draftPreview.evaluate(`return location.href;`);
          assert.match(liveDraftUrl, /\/_gutendocs\/preview\/site\/draft\/[a-f0-9]{32}\//);
          await draftPreview.evaluate(`document.querySelector('a[href$="guide/"]').click();`, { userGesture: true });
          await draftPreview.waitFor(
            'published link inside draft stays in draft scope with banner',
            `(() => {
              const sr = window.gutendocsPreviewClient?.getShadowRoot?.();
              const banner = sr?.querySelector('[data-gutendocs-draft-banner="1"]');
              const st = window.gutendocsPreviewClient?.getState?.();
              return location.pathname.includes('/_gutendocs/preview/site/draft/')
                && location.pathname.endsWith('/guide/')
                && Boolean(banner && banner.hidden === false && /draft/i.test(banner.textContent || ''))
                && st?.displayedScope === 'draft';
            })()`,
            15_000,
          );
          assert.equal(existsSync(path.join(projectDir, 'dist')), false);
          // Exact-match return closes draftPreview on ack and restores focus to live editor natively
          await draftPreview.evaluate(`history.back();`);
          await draftPreview.waitFor(
            'draftPreview returned to secret-draft page',
            `location.pathname.includes('/_gutendocs/preview/site/draft/')
              && document.body.innerText.includes('browser-draft-999')
              && window.gutendocsPreviewClient?.getState?.()?.key === 'pages/secret-draft'`,
            15_000,
          );
          const closeDraftPromise = ctx.waitForTargetClosed(draftPreview.targetId, 15_000);
          await clickShadowAction(draftPreview, 'return', { semanticRe: /return/i });
          await closeDraftPromise;
          await editor.waitFor(
            'case2 editor became visible natively after Return closed draftPreview',
            `document.visibilityState === 'visible'`,
            10_000,
          );

          // 2. Pages list row action opens P/view in a new tab without auto-building; direct frontend template_redirect is read-only
          await editor.navigate(`${gateway.localOrigin}/wp-admin/edit.php?post_type=page`);
          await editor.waitFor(
            'Pages list View row action routed to P/view',
            `Boolean(document.querySelector('.row-actions .view a[href*="/_gutendocs/preview/view?key=pages%2Findex"][target="_blank"]'))`,
            30_000,
          );
          const listPreviewTabPromise = ctx.waitForNewPage(`${PREVIEW_BASE}/view`, 20_000, editor);
          await editor.evaluate(
            `const link = document.querySelector('.row-actions .view a[href*="/_gutendocs/preview/view?key=pages%2Findex"][target="_blank"]');
             if (!link) throw new Error('Missing Pages list View row action');
             link.click();`,
            { userGesture: true },
          );
          const listPreviewTab = await listPreviewTabPromise;
          allTabs.push(['case2:listPreview', listPreviewTab]);
          await listPreviewTab.waitFor(
            'listPreviewTab rendered read-only P/view',
            `(() => {
              const btn = window.gutendocsPreviewClient?.getShadowRoot?.()?.querySelector('[data-gutendocs-preview-action="primary"]');
              return location.pathname === '/_gutendocs/preview/view'
                && location.search.includes('key=pages%2Findex')
                && Boolean(btn && !btn.disabled && /preview|refresh/i.test(btn.textContent.trim()));
            })()`,
            15_000,
          );
          await new Promise((r) => setTimeout(r, 500));
          assert.equal(
            listPreviewTab.requests.some((r) => r.method === 'POST' && r.url.includes('/_gutendocs/preview/build')),
            false,
            'Pages list View row action must not auto-POST /_gutendocs/preview/build',
          );
          await listPreviewTab.close();

          const directBuildPostsBefore = editor.requests.filter(
            (r) => r.method === 'POST' && r.url.includes('/_gutendocs/preview/build'),
          ).length;
          await editor.navigate(`${gateway.localOrigin}/?page_id=${homeId}`);
          await editor.waitFor(
            'direct frontend URL redirects to read-only P/view with explicit primary action button',
            `(() => {
              const btn = window.gutendocsPreviewClient?.getShadowRoot?.()?.querySelector('[data-gutendocs-preview-action="primary"]');
              return location.pathname === '/_gutendocs/preview/view'
                && location.search.includes('key=pages%2Findex')
                && Boolean(btn && !btn.disabled && /preview|refresh/i.test(btn.textContent.trim()));
            })()`,
            30_000,
          );
          await new Promise((r) => setTimeout(r, 500));
          assert.equal(
            editor.requests.filter((r) => r.method === 'POST' && r.url.includes('/_gutendocs/preview/build')).length,
            directBuildPostsBefore,
            'Direct frontend redirect to P/view must remain read-only without automatic build POST',
          );

          // 3. Unauthenticated 401 (including the real live built draft URL) and authenticated CSRF 403 rejection
          for (const [method, reqPath] of [
            ['GET', `${PREVIEW_BASE}/view?key=pages%2Findex&sourceGeneration=g1`],
            ['GET', `${PREVIEW_BASE}/client.js`],
            ['GET', `${PREVIEW_BASE}/status?key=pages%2Findex&sourceGeneration=g1`],
            ['GET', `${PREVIEW_BASE}/site/draft/${'a'.repeat(32)}/`],
            ['GET', new URL(liveDraftUrl).pathname],
            ['POST', `${PREVIEW_BASE}/build`],
          ]) {
            const res = await fetch(`${gateway.localOrigin}${reqPath}`, {
              method,
              ...(method === 'POST'
                ? {
                    headers: { Origin: gateway.localOrigin, 'Content-Type': 'application/json', 'X-Gutendocs-Preview': '1' },
                    body: JSON.stringify({ key: 'pages/index', sourceGeneration: 'g1' }),
                  }
                : {}),
            });
            assert.equal(res.status, 401, `${method} ${reqPath}`);
          }

          const { token } = gateway.issueLaunchUrl(gateway.localOrigin);
          const sessRes = await fetch(`${gateway.localOrigin}/_gutendocs/session`, {
            method: 'POST',
            headers: { Origin: gateway.localOrigin, 'Content-Type': 'application/json' },
            body: JSON.stringify({ token }),
          });
          assert.equal(sessRes.status, 200);
          const cookie = (sessRes.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');

          const crossOrigin = await fetch(`${gateway.localOrigin}${PREVIEW_BASE}/build`, {
            method: 'POST',
            headers: {
              Cookie: cookie,
              Origin: 'http://evil.example',
              'Content-Type': 'application/json',
              'X-Gutendocs-Preview': '1',
            },
            body: JSON.stringify({ key: 'pages/index', sourceGeneration: 'g1' }),
          });
          assert.equal(crossOrigin.status, 403);

          const missingHeader = await fetch(`${gateway.localOrigin}${PREVIEW_BASE}/build`, {
            method: 'POST',
            headers: {
              Cookie: cookie,
              Origin: gateway.localOrigin,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ key: 'pages/index', sourceGeneration: 'g1' }),
          });
          assert.equal(missingHeader.status, 403);

          for (const [tabLabel, tab] of allTabs) {
            assertPageHealthy(tab, tabLabel, privatePlaygroundRe, false);
          }
        } finally {
          await ctx.close();
        }
      },
    );
  },
);
