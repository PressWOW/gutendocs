// SPDX-License-Identifier: BUSL-1.1
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { runEditCommand } from '../../src/cli/commands/edit.js';
import {
  connectSharedOrLaunchChromium,
  createBrowserContext,
  dismissWelcomeGuide,
  findChromiumBinary,
} from '../helpers/cdp-browser.js';

export const PREVIEW_BASE = '/_gutendocs/preview';
export const ANY_LOOPBACK_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;
export const VISIBLE_SHADOW_TEXT_EXPR = `((() => {
  const sr = window.gutendocsPreviewClient?.getShadowRoot?.();
  if (!sr) return '';
  return [...sr.querySelectorAll('.gd-draft-banner, .gd-badge, .gd-message, .gd-error, .gd-deploy, .gd-btn, .gd-link')]
    .filter((el) => !el.hidden && getComputedStyle(el).display !== 'none')
    .map((el) => el.textContent.trim())
    .filter(Boolean)
    .join(' | ');
})())`;

export const CHROME_BINARY = findChromiumBinary();
export const WRITER_PREVIEW_SKIP_REASON =
  process.env.GUTENDOCS_SKIP_LIVE_PLAYGROUND === '1'
    ? 'GUTENDOCS_SKIP_LIVE_PLAYGROUND=1'
    : !CHROME_BINARY && !process.env.CI
      ? 'No headless Chromium binary found'
      : false;

export async function createWriterPreviewFixture(dir) {
  mkdirSync(path.join(dir, 'docs', 'pages', 'assets'), { recursive: true });
  writeFileSync(
    path.join(dir, 'gutendocs.json'),
    JSON.stringify({ version: 1, title: 'Browser Preview Docs' }, null, 2),
    'utf8',
  );
  await sharp({
    create: { width: 1200, height: 600, channels: 3, background: { r: 24, g: 100, b: 190 } },
  })
    .png()
    .toFile(path.join(dir, 'docs', 'pages', 'assets', 'hero.png'));
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'index.md'),
    [
      '---',
      'title: Preview Home',
      'order: 1',
      '---',
      '',
      'Initial home paragraph.',
      '',
      ':::note[Callout]',
      'Rendered callout body.',
      ':::',
      '',
      '![Hero](assets/hero.png)',
      '',
      'Read the [Guide](guide.md).',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'guide.md'),
    '---\ntitle: Guide Page\norder: 2\naliases:\n  - /old-guide/\n---\n\n## Steps\n\nGuide body text.\n',
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'secret-draft.md'),
    '---\ntitle: Draft Page\nstatus: draft\norder: 3\n---\n\nPrivate draft token: browser-draft-999.\n\nRead the [Guide](guide.md).\n',
    'utf8',
  );
}

export async function startWriterPreviewHarness() {
  assert.ok(CHROME_BINARY, 'Chromium binary is required in CI');
  const projectDir = mkdtempSync(path.join(os.tmpdir(), 'gd38-browser-'));
  let editHandle = null;
  let browser = null;
  try {
    await createWriterPreviewFixture(projectDir);
    const validIndexTemplate = readFileSync(path.join(projectDir, 'docs', 'pages', 'index.md'), 'utf8');
    editHandle = await runEditCommand({
      args: ['--host', '0.0.0.0', '--no-open'],
      cwd: projectDir,
      stdout: { write() {} },
      waitForSignal: false,
    });
    const { session, writerPreview, gateway } = editHandle;
    assert.ok(writerPreview, 'runEditCommand must initialize writerPreview');
    assert.ok(gateway.networkOrigin, 'Expected non-null networkOrigin for host 0.0.0.0');
    const privatePlaygroundRe = new RegExp(
      `^https?://(?:127\\.0\\.0\\.1|localhost):${session.playgroundPort}(?:/|$)`,
      'i',
    );
    browser = await connectSharedOrLaunchChromium({ prefix: 'gd38-chrome-' });

    return {
      projectDir,
      editHandle,
      session,
      writerPreview,
      gateway,
      browser,
      privatePlaygroundRe,
      validIndexTemplate,
      async stop() {
        if (browser) await browser.close().catch(() => {});
        if (editHandle) await editHandle.stop().catch(() => {});
        rmSync(projectDir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    if (browser) await browser.close().catch(() => {});
    if (editHandle) await editHandle.stop().catch(() => {});
    rmSync(projectDir, { recursive: true, force: true });
    throw err;
  }
}

export function wrapWriterPreviewPage(page) {
  async function waitFor(label, predicate, timeoutMs = 45_000, pollMs = 150) {
    return page.waitFor(predicate, { label, timeoutMs, pollMs });
  }

  async function mouseClick(selector) {
    const rect = await page.evaluate(
      `const el = document.querySelector(${JSON.stringify(selector)});
       if (!el) throw new Error('Missing element for mouseClick: ' + ${JSON.stringify(selector)});
       el.scrollIntoView({ block: 'center', inline: 'center' });
       const r = el.getBoundingClientRect();
       return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };`,
      { userGesture: true },
    );
    if (!rect || !(rect.width > 0 && rect.height > 0)) {
      throw new Error(`Element not visible for mouseClick: ${selector}`);
    }
    await page.mouseClick(rect.x, rect.y);
  }

  async function waitForUrl(label, predicateFn, timeoutMs = 20_000, pollMs = 150) {
    const deadline = Date.now() + timeoutMs;
    let lastUrl = '';
    let lastErr = null;
    while (Date.now() < deadline) {
      const probeTimeoutMs = Math.max(1_500, Math.min(5_000, deadline - Date.now()));
      try {
        const info = await page.cdp.send(
          'Target.getTargetInfo',
          { targetId: page.targetId },
          undefined,
          probeTimeoutMs,
        );
        lastUrl = String(info?.targetInfo?.url || '');
        if (lastUrl) {
          const parsed = new URL(lastUrl);
          if (predicateFn(parsed, page.responses)) return lastUrl;
        }
        lastErr = null;
      } catch (err) {
        lastErr = err;
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
    const tail = JSON.stringify(page.responses.slice(-5));
    throw new Error(
      `Timed out waiting for ${label} (lastUrl=${JSON.stringify(lastUrl)}${lastErr ? `, err=${lastErr.message}` : ''}, recentResponses=${tail})`,
    );
  }

  async function waitForEditorReady(label = 'editor') {
    await waitFor(
      'Gutenberg editor ready',
      `typeof window.wp !== 'undefined'
        && window.wp.data?.select('core/editor')?.getCurrentPost()?.id > 0
        && typeof window.gutendocsWriterPreview !== 'undefined'`,
      60_000,
    );
    const guide = await dismissWelcomeGuide(page, {
      mode: 'click',
      closeSelector:
        '.edit-post-welcome-guide button[aria-label="Close"], .components-modal__frame button[aria-label="Close"]',
      timeoutMs: 5_000,
    });
    console.log(
      JSON.stringify({
        metric: 'gd38_welcome_guide_observed',
        label,
        welcomeFeatureActive: guide.welcomeFeatureActive,
        appeared: guide.appeared,
      }),
    );
  }

  return {
    raw: page,
    targetId: page.targetId,
    sessionId: page.sessionId,
    pageErrors: page.pageErrors,
    consoleErrors: page.consoleErrors,
    requests: page.requests,
    responses: page.responses,
    blockedLoopbackRequests: page.blockedLoopbackRequests,
    evaluate: (expr, opts) => page.evaluate(expr, opts),
    waitFor,
    waitForUrl,
    mouseClick,
    bringToFront: () => page.bringToFront(),
    navigate: (url, opts) => page.goto(url, opts),
    waitForEditorReady,
    close: () => page.close(),
  };
}

export async function createWriterPreviewContext(cdp, { blockLoopback = false } = {}) {
  const ctx = await createBrowserContext(cdp, {
    blockLoopback,
    viewport: { width: 1440, height: 900 },
    discoverTargets: true,
  });
  return {
    raw: ctx,
    async newPage() {
      return wrapWriterPreviewPage(await ctx.newPage());
    },
    async waitForNewPage(urlSubstring, timeoutMs = 20_000, editorPage = null) {
      const target = await ctx.waitForNewPage(urlSubstring, timeoutMs, editorPage?.raw ?? editorPage);
      return wrapWriterPreviewPage(target);
    },
    waitForTargetClosed: (targetId, timeoutMs = 15_000) => ctx.waitForTargetClosed(targetId, timeoutMs),
    close: () => ctx.close(),
  };
}

export function assertPageHealthy(page, label, privatePlaygroundRe, blockLoopback) {
  assert.deepEqual(page.pageErrors, [], `${label}: pageErrors`);
  assert.deepEqual(page.consoleErrors, [], `${label}: consoleErrors`);
  const unexpectedHttp = page.responses.filter(
    (r) => r.status >= 400 && !String(r.url).endsWith('/favicon.ico'),
  );
  assert.deepEqual(unexpectedHttp, [], `${label}: unexpected 4xx/5xx responses`);
  assert.deepEqual(
    page.requests.filter((r) => privatePlaygroundRe.test(r.url)),
    [],
    `${label}: private Playground origin leaked`,
  );
  if (blockLoopback) {
    assert.deepEqual(page.blockedLoopbackRequests, [], `${label}: blocked loopback requests`);
    assert.deepEqual(
      page.requests.filter((r) => ANY_LOOPBACK_RE.test(r.url)),
      [],
      `${label}: loopback request leaked`,
    );
  }
}

export async function clickSnackbarViewLink(editor) {
  await editor.waitFor(
    'editor-save snackbar View link',
    `Boolean(document.querySelector('.components-snackbar a[href*="/_gutendocs/preview/view"]'))`,
    20_000,
  );
  await editor.evaluate(
    `const link = document.querySelector('.components-snackbar a[href*="/_gutendocs/preview/view"]');
     if (!link) throw new Error('Missing rendered editor-save snackbar View link');
     link.click();`,
    { userGesture: true },
  );
}

async function dumpTopBarDiagnostics(editor) {
  return editor
    .evaluate(`
      const header = document.querySelector('.editor-header, .edit-post-header, [class*="editor-header"]');
      const popup = document.querySelector('.editor-preview-dropdown__popup');
      const previewNodes = [...document.querySelectorAll('.editor-preview-dropdown__toggle, .editor-header__post-preview-button, .editor-post-preview, a[target^="wp-preview-"], a[href*="/_gutendocs/preview/view"]')];
      return JSON.stringify({
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        headerHtml: header ? header.outerHTML.slice(0, 1200) : null,
        popupHtml: popup ? popup.outerHTML.slice(0, 1200) : null,
        previewNodes: previewNodes.map((n) => n.outerHTML.slice(0, 240)),
      });
    `)
    .catch((err) => `diag-error:${err.message}`);
}

export async function clickTopBarViewMenuItem(editor) {
  try {
    await editor.waitFor(
      'WP 7.2 View dropdown toggle',
      `(() => {
         const t = document.querySelector('.editor-preview-dropdown__toggle');
         if (!t) return false;
         const r = t.getBoundingClientRect();
         return r.width > 0 && r.height > 0;
       })()`,
      20_000,
    );
    await editor.mouseClick('.editor-preview-dropdown__toggle');
    await editor.waitFor(
      'WP 7.2 Preview menu item inside dropdown popup',
      `(() => {
         const item = document.querySelector('.editor-preview-dropdown__popup a[target^="wp-preview-"]');
         if (!item) return false;
         const r = item.getBoundingClientRect();
         return r.width > 0 && r.height > 0;
       })()`,
      15_000,
    );
    await editor.mouseClick('.editor-preview-dropdown__popup a[target^="wp-preview-"]');
  } catch (err) {
    const diag = await dumpTopBarDiagnostics(editor);
    throw new Error(`${err.message}\nWP 7.2 top-bar diagnostics: ${diag}`, { cause: err });
  }
}

export async function clickShadowAction(preview, action, { semanticRe } = {}) {
  await preview.waitFor(
    `shadow bar ${action} button`,
    `Boolean(window.gutendocsPreviewClient?.getShadowRoot()?.querySelector('[data-gutendocs-preview-action="${action}"]'))`,
    15_000,
  );
  await preview.evaluate(
    `const btn = window.gutendocsPreviewClient.getShadowRoot().querySelector('[data-gutendocs-preview-action="${action}"]');
     if (!btn || btn.disabled) throw new Error('Preview action button unavailable: ${action}');
     const semanticSource = ${JSON.stringify(semanticRe?.source ?? null)};
     const semanticFlags = ${JSON.stringify(semanticRe?.flags ?? 'i')};
     if (semanticSource && !new RegExp(semanticSource, semanticFlags).test(btn.textContent.trim())) {
       throw new Error('Unexpected shadow button label for ${action}: ' + JSON.stringify(btn.textContent.trim()));
     }
     btn.click();`,
    { userGesture: true },
  );
}

export async function waitForBuildingState(preview, label, priorTextSnippet) {
  await preview.waitFor(
    `${label} building UI state with prior content kept readable`,
    `(() => {
      const sr = window.gutendocsPreviewClient?.getShadowRoot?.();
      if (!sr) return false;
      const btn = sr.querySelector('[data-gutendocs-preview-action="primary"]');
      const badge = sr.querySelector('[data-state="building"]');
      return Boolean(badge) && Boolean(btn?.disabled) && document.body.innerText.includes(${JSON.stringify(priorTextSnippet)});
    })()`,
    8_000,
    50,
  );
}

export async function ensurePreviewSidebarPanelOpen(editor) {
  await editor.evaluate(
    `const settingsBtn = document.querySelector('button[aria-label="Settings"][aria-pressed="false"]');
     if (settingsBtn) settingsBtn.click();`,
    { userGesture: true },
  );
  await editor.waitFor(
    'Static Preview sidebar panel mounted',
    `Boolean(document.querySelector('.gutendocs-writer-preview-panel'))`,
    15_000,
  );
  await editor.evaluate(
    `const toggle = document.querySelector('.gutendocs-writer-preview-panel .components-panel__body-toggle[aria-expanded="false"]');
     if (toggle) toggle.click();`,
    { userGesture: true },
  );
  await editor.waitFor(
    'Static Preview sidebar panel expanded',
    `Boolean(document.querySelector('.gutendocs-writer-preview-panel [data-gutendocs-save-status="1"]'))`,
    15_000,
  );
}

export async function runPagefindSearch(preview, query) {
  await preview.evaluate(
    `const dialog = document.querySelector('[data-gutendocs-search-modal]');
     const trigger = document.querySelector('[data-gutendocs-search-trigger]');
     if (trigger && !dialog?.open) trigger.click();
     const input = document.querySelector('.gd-search-input');
     if (!input) throw new Error('Missing .gd-search-input');
     input.value = ${JSON.stringify(query)};
     input.dispatchEvent(new Event('input', { bubbles: true }));`,
    { userGesture: true },
  );
}

export async function runTwoSaveHandoffJourney(
  harness,
  { label, origin, blockLoopback, rev1Token, agentToken, rev2Token },
) {
  const { projectDir, session, writerPreview, gateway, browser, privatePlaygroundRe, validIndexTemplate } = harness;
  const ctx = await createWriterPreviewContext(browser.cdp, { blockLoopback });
  const indexMd = path.join(projectDir, 'docs', 'pages', 'index.md');
  writeFileSync(indexMd, validIndexTemplate, 'utf8');
  const homeId = session.keyToPostId['pages/index'];
  const guideId = session.keyToPostId['pages/guide'];
  const allTabs = [];

  try {
    const editor = await ctx.newPage();
    allTabs.push([`${label}:editor`, editor]);
    const launch = gateway.issueLaunchUrl(origin);
    await editor.navigate(launch.url);
    await editor.waitForEditorReady(`${label}:init`);
    await editor.waitFor(
      `${label} initial disk content synced into Gutenberg`,
      `!window.wp.data.select('core/editor').isEditedPostDirty()
        && window.wp.data.select('core/block-editor').getBlocks().some((b) => String(b.attributes?.content || '').includes('Initial home paragraph.'))`,
      30_000,
    );

    // Cycle 1: edit paragraph -> Save -> click real DOM editor-save snackbar View link
    await editor.evaluate(`
      const be = window.wp.data.dispatch('core/block-editor');
      const blocks = window.wp.data.select('core/block-editor').getBlocks();
      const para = blocks.find((b) => b.name === 'core/paragraph');
      be.updateBlockAttributes(para.clientId, { content: 'Cycle 1 text: ${rev1Token}.' });
      await window.wp.data.dispatch('core/editor').savePost();
    `);
    await editor.waitFor(
      `${label} Cycle 1 saved`,
      `!window.wp.data.select('core/editor').isSavingPost() && !window.wp.data.select('core/editor').isEditedPostDirty()`,
      20_000,
    );
    assert.equal(await editor.evaluate(`return window.gutendocsWriterPreview.getState().savedToMarkdown;`), true);
    const diskAfterCycle1 = readFileSync(indexMd, 'utf8');
    await ensurePreviewSidebarPanelOpen(editor);
    await editor.waitFor(
      `${label} sidebar panel renders saved status and deploy note`,
      `(() => {
        const text = document.querySelector('.gutendocs-writer-preview-panel')?.innerText || '';
        const statusText = document.querySelector('.gutendocs-writer-preview-panel [data-gutendocs-save-status="1"]')?.innerText || '';
        return window.gutendocsWriterPreview.getState().savedToMarkdown === true
          && /saved/i.test(statusText)
          && text.includes('gutendocs deploy');
      })()`,
      15_000,
    );

    const t1Start = performance.now();
    const previewATabPromise = ctx.waitForNewPage(`${PREVIEW_BASE}/`, 20_000, editor);
    await clickSnackbarViewLink(editor);
    const previewA = await previewATabPromise;
    allTabs.push([`${label}:previewA`, previewA]);

    await previewA.waitFor(
      `${label} preview A visible after paint`,
      `location.pathname.includes('/_gutendocs/preview/site/published/')
        && document.body.innerText.includes(${JSON.stringify(rev1Token)})`,
      90_000,
    );
    await previewA.evaluate(`await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));`);
    const t1VisibleMs = Math.round(performance.now() - t1Start);
    const rev1Id = await previewA.evaluate(`return location.pathname.split('/')[5] || '';`);
    assert.match(rev1Id, /^[a-f0-9]{32}$/);

    await runPagefindSearch(previewA, rev1Token);
    await previewA.waitFor(
      `${label} Pagefind finds Cycle 1 token`,
      `(() => {
        const text = document.querySelector('.gd-search-results')?.innerText || '';
        return text.includes('Preview Home') && text.includes(${JSON.stringify(rev1Token)});
      })()`,
      15_000,
    );
    const t1SearchMs = Math.round(performance.now() - t1Start);
    await logPreviewTiming(writerPreview, session, label, previewA, 'first_preview', t1VisibleMs, t1SearchMs);

    const previewChecks = await previewA.evaluate(`
      const sr = window.gutendocsPreviewClient?.getShadowRoot?.();
      const barText = ${VISIBLE_SHADOW_TEXT_EXPR};
      const imgs = [...document.querySelectorAll('img')];
      return {
        hasAdminBar: Boolean(document.getElementById('wpadminbar')),
        hasSidebar: Boolean(document.querySelector('[data-gutendocs="sidebar"] a')),
        hasPrevNext: Boolean(document.querySelector('[data-gutendocs="prev-next"] a')),
        imgCount: imgs.length,
        allImgsLoaded: imgs.length > 0 && imgs.every((img) => img.complete && img.naturalWidth > 0),
        hasCalloutWrapper: Boolean(document.querySelector('.wp-block-gutendocs-callout')),
        hasCallout: document.body.innerText.includes('Rendered callout body.'),
        hasGuideLink: Boolean(document.querySelector('a[href="guide/"]')),
        clientState: window.gutendocsPreviewClient?.getState?.()?.status?.state ?? null,
        draftBannerHidden: sr?.querySelector('[data-gutendocs-draft-banner="1"]')?.hidden ?? null,
        barText,
      };
    `);
    assert.equal(previewChecks.hasAdminBar, false);
    assert.equal(previewChecks.hasSidebar, true);
    assert.equal(previewChecks.hasPrevNext, true);
    assert.ok(previewChecks.imgCount > 0);
    assert.equal(previewChecks.allImgsLoaded, true);
    assert.equal(previewChecks.hasCalloutWrapper, true);
    assert.equal(previewChecks.hasCallout, true);
    assert.equal(previewChecks.hasGuideLink, true);
    assert.equal(previewChecks.clientState, 'current');
    assert.equal(previewChecks.draftBannerHidden, true);
    assert.match(previewChecks.barText, /preview|local/i);
    assert.doesNotMatch(previewChecks.barText, /outdated|failed/i);
    assert.match(previewChecks.barText, /gutendocs deploy/);

    // Published Pagefind must exclude drafts; alias redirect old-guide/ works (reuses previewA, 0 extra builds)
    await runPagefindSearch(previewA, 'browser-draft-999');
    await previewA.waitFor(
      `${label} published Pagefind excludes draft token`,
      `(() => {
        const status = document.querySelector('.gd-search-status')?.innerText || '';
        return document.querySelectorAll('.gd-search-results a.gd-search-result-link').length === 0
          && /no\\b|0\\s+result/i.test(status)
          && !/error|failed|unavailable/i.test(status);
      })()`,
      15_000,
    );
    const revHomeUrl = await previewA.evaluate(`return location.href;`);
    await previewA.navigate(`${revHomeUrl}old-guide/`);
    await previewA.waitFor(`${label} alias redirect reaches guide/`, `location.pathname.endsWith('/guide/')`, 15_000);
    await previewA.navigate(revHomeUrl);
    await previewA.waitFor(
      `${label} returned to R1 home preview`,
      `document.body.innerText.includes(${JSON.stringify(rev1Token)})
        && window.gutendocsPreviewClient?.getState?.()?.status?.state === 'current'`,
      15_000,
    );

    // Unsaved local edit -> verify rendered sidebar panel status, dirty modal Cancel, and unchanged disk bytes
    await editor.bringToFront();
    await ensurePreviewSidebarPanelOpen(editor);
    await editor.waitFor(
      `${label} sidebar panel reflects current preview state`,
      `(() => {
        const st = window.gutendocsWriterPreview.getState();
        const text = document.querySelector('.gutendocs-writer-preview-panel')?.innerText || '';
        const statusText = document.querySelector('.gutendocs-writer-preview-panel [data-gutendocs-save-status="1"]')?.innerText || '';
        return st.savedToMarkdown === true
          && st.previewStatus?.state === 'current'
          && /saved/i.test(statusText)
          && /preview|local/i.test(text)
          && text.includes('gutendocs deploy');
      })()`,
      15_000,
    );
    const mountToken = await editor.evaluate(`
      window.__gd38MountToken = 'mount-' + Math.random().toString(36).slice(2);
      return window.__gd38MountToken;
    `);
    const reqCountBeforeDirty = editor.requests.length;
    await editor.evaluate(`
      window.wp.data.dispatch('core/editor').editPost({ title: 'Unsaved Local Title ${label}' });
    `);
    await clickTopBarViewMenuItem(editor);
    await editor.waitFor(
      `${label} dirty modal visible`,
      `/saved|unsaved/i.test(document.querySelector('.gutendocs-preview-dirty-modal')?.innerText || '')`,
      15_000,
    );
    assert.equal(
      editor.requests.slice(reqCountBeforeDirty).some((r) => r.method === 'POST' && r.url.includes('/wp-json/wp/v2/')),
      false,
    );
    // Click Cancel -> modal closes, unsaved edit stays intact, disk unchanged
    await editor.evaluate(
      `const cancelBtn = [...document.querySelectorAll('.gutendocs-preview-dirty-modal button')].find((b) => b.textContent.trim() === 'Cancel');
       if (!cancelBtn) throw new Error('Missing Cancel button');
       cancelBtn.click();`,
      { userGesture: true },
    );
    await editor.waitFor(`${label} dirty modal closed`, `!document.querySelector('.gutendocs-preview-dirty-modal')`, 10_000);
    assert.equal(readFileSync(indexMd, 'utf8'), diskAfterCycle1);

    // Re-open via top-bar View dropdown and click "Preview saved version" (cache-hit opens saved rev1 without saving)
    await clickTopBarViewMenuItem(editor);
    const cacheHitTabPromise = ctx.waitForNewPage(`${PREVIEW_BASE}/`, 20_000, editor);
    await editor.waitFor(
      `${label} confirm button visible`,
      `[...document.querySelectorAll('.gutendocs-preview-dirty-modal button')].some((b) => b.textContent.trim() === 'Preview saved version')`,
      10_000,
    );
    await editor.evaluate(
      `const confirmBtn = [...document.querySelectorAll('.gutendocs-preview-dirty-modal button')].find((b) => b.textContent.trim() === 'Preview saved version');
       confirmBtn.click();`,
      { userGesture: true },
    );
    const cacheHitTab = await cacheHitTabPromise;
    allTabs.push([`${label}:cacheHit`, cacheHitTab]);
    await cacheHitTab.waitFor(
      `${label} cache-hit saved version rendered`,
      `location.pathname.includes('/_gutendocs/preview/site/published/')
        && document.body.innerText.includes(${JSON.stringify(rev1Token)})`,
      30_000,
    );
    assert.equal(
      await cacheHitTab.evaluate(`return document.body.innerText.includes(${JSON.stringify(`Unsaved Local Title ${label}`)});`),
      false,
    );
    assert.equal(
      editor.requests.slice(reqCountBeforeDirty).some((r) => r.method === 'POST' && r.url.includes('/wp-json/wp/v2/')),
      false,
    );
    assert.equal(readFileSync(indexMd, 'utf8'), diskAfterCycle1);

    // Exact-match Return to a DIRTY live opener: closes preview tab on ack, never navigates/remounts dirty editor
    const closeCacheHitPromise = ctx.waitForTargetClosed(cacheHitTab.targetId, 15_000);
    await clickShadowAction(cacheHitTab, 'return', { semanticRe: /return/i });
    await closeCacheHitPromise;
    await editor.waitFor(
      `${label} dirty editor became visible natively after Return closed cacheHitTab`,
      `document.visibilityState === 'visible'`,
      10_000,
    );
    assert.equal(await editor.evaluate(`return window.__gd38MountToken;`), mountToken);
    assert.equal(
      await editor.evaluate(`return window.wp.data.select('core/editor').getEditedPostAttribute('title');`),
      `Unsaved Local Title ${label}`,
    );

    // WP 7.2 published PostViewLink with unsaved edited slug opens saved key (never unsaved-fake-slug)
    await editor.evaluate(`
      window.wp.data.dispatch('core/editor').editPost({ slug: 'unsaved-fake-slug' });
    `);
    await editor.waitFor(
      `${label} WP 7.2 PostViewLink visible`,
      `(() => {
        const a = document.querySelector('a[target="_blank"][aria-label="View Page"]');
        if (!a) return false;
        const r = a.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      })()`,
      15_000,
    );
    await editor.mouseClick('a[target="_blank"][aria-label="View Page"]');
    await editor.waitFor(
      `${label} PostViewLink dirty modal visible`,
      `/saved|unsaved/i.test(document.querySelector('.gutendocs-preview-dirty-modal')?.innerText || '')`,
      15_000,
    );
    const postViewTabPromise = ctx.waitForNewPage(`${PREVIEW_BASE}/`, 20_000, editor);
    await editor.waitFor(
      `${label} PostViewLink confirm button visible`,
      `[...document.querySelectorAll('.gutendocs-preview-dirty-modal button')].some((b) => b.textContent.trim() === 'Preview saved version')`,
      10_000,
    );
    await editor.evaluate(
      `const confirmBtn = [...document.querySelectorAll('.gutendocs-preview-dirty-modal button')].find((b) => b.textContent.trim() === 'Preview saved version');
       confirmBtn.click();`,
      { userGesture: true },
    );
    const postViewTab = await postViewTabPromise;
    allTabs.push([`${label}:postView`, postViewTab]);
    await postViewTab.waitFor(
      `${label} PostViewLink preview opened saved pages/index`,
      `location.pathname.includes('/_gutendocs/preview/site/published/')
        && document.body.innerText.includes(${JSON.stringify(rev1Token)})
        && window.gutendocsPreviewClient?.getState?.()?.key === 'pages/index'`,
      30_000,
    );
    assert.equal(await postViewTab.evaluate(`return window.gutendocsPreviewClient?.getState?.()?.key;`), 'pages/index');
    assert.equal(await postViewTab.evaluate(`return location.href.includes('unsaved-fake-slug');`), false);
    assert.equal(
      editor.requests.slice(reqCountBeforeDirty).some((r) => r.method === 'POST' && r.url.includes('/wp-json/wp/v2/')),
      false,
    );
    assert.equal(readFileSync(indexMd, 'utf8'), diskAfterCycle1);

    // Navigate inside postViewTab to guide/ -> ToC #steps + prev-next -> Return opens guide.md without touching dirty editor tab
    await postViewTab.evaluate(`document.querySelector('a[href="guide/"]').click();`, { userGesture: true });
    await postViewTab.waitFor(
      `${label} navigated to guide with ToC heading and prev-next`,
      `location.pathname.endsWith('/guide/')
        && Boolean(document.getElementById('steps'))
        && Boolean(document.querySelector('[data-gutendocs="toc"] a'))
        && Boolean(document.querySelector('[data-gutendocs="prev-next"] a'))`,
      15_000,
    );
    await clickShadowAction(postViewTab, 'return', { semanticRe: /return/i });
    await postViewTab.waitForUrl(
      `${label} guide return fallback opened guide editor`,
      (u, resList) =>
        u.origin === origin &&
        u.pathname === '/wp-admin/post.php' &&
        u.searchParams.get('post') === String(guideId) &&
        resList.some((r) => {
          if (r.status !== 200) return false;
          try {
            const ru = new URL(r.url);
            return (
              ru.origin === origin &&
              ru.pathname === '/wp-admin/post.php' &&
              ru.searchParams.get('post') === String(guideId)
            );
          } catch {
            return false;
          }
        }),
      20_000,
    );
    await postViewTab.waitForEditorReady(`${label}:guideReturn`);
    await postViewTab.waitFor(
      `${label} guide editor loaded expected document with editable surface`,
      `(() => {
        const ed = window.wp?.data?.select('core/editor');
        const be = window.wp?.data?.select('core/block-editor');
        const blocks = be?.getBlocks?.() || [];
        const hasContent = blocks.some((b) => String(b.attributes?.content || '').includes('Guide body text.'));
        const canvasDoc = document.querySelector('iframe[name="editor-canvas"]')?.contentDocument || null;
        const editable = Boolean(
          canvasDoc?.querySelector('[contenteditable="true"], .editor-post-title__input, [role="textbox"]')
          || document.querySelector('[contenteditable="true"], .editor-post-title__input, [role="textbox"]'),
        );
        return Number(ed?.getCurrentPostId?.() || 0) === ${guideId}
          && String(ed?.getEditedPostAttribute?.('title') || '') === 'Guide Page'
          && blocks.length > 0
          && hasContent
          && editable;
      })()`,
      20_000,
    );
    assert.equal(await editor.evaluate(`return window.__gd38MountToken;`), mountToken);
    assert.equal(
      await editor.evaluate(`return window.wp.data.select('core/editor').getEditedPostAttribute('title');`),
      `Unsaved Local Title ${label}`,
    );
    await postViewTab.close();

    // External writer-agent Markdown edit while preview A is ALREADY foregrounded -> 1 s polling detects stale state
    await previewA.bringToFront();
    await previewA.waitFor(
      `${label} preview A confirms current state before external agent edit`,
      `(() => {
        const t = ${VISIBLE_SHADOW_TEXT_EXPR};
        return window.gutendocsPreviewClient?.getState?.()?.status?.state === 'current'
          && /preview|local/i.test(t)
          && !/outdated|failed/i.test(t);
      })()`,
      15_000,
    );
    const diskBeforeAgent = readFileSync(indexMd, 'utf8');
    writeFileSync(indexMd, diskBeforeAgent.replace(rev1Token, agentToken), 'utf8');
    await previewA.waitFor(
      `${label} foregrounded preview A detects external agent edit via 1 s polling`,
      `(() => {
        const t = ${VISIBLE_SHADOW_TEXT_EXPR};
        return window.gutendocsPreviewClient?.getState?.()?.status?.state === 'stale'
          && /outdated|stale/i.test(t)
          && !/previewed locally/i.test(t);
      })()`,
      15_000,
    );

    // Cycle 2 (Build #2): reload index.md editor, save edit keeping agentToken + adding rev2Token,
    // then Refresh previewA and verify Pagefind finds both new tokens & drops rev1Token
    await editor.bringToFront();
    await editor.navigate(`${origin}/wp-admin/post.php?post=${homeId}&action=edit`, { acceptBeforeUnload: true });
    await editor.waitForEditorReady(`${label}:cycle2`);
    await editor.waitFor(
      `${label} Cycle 2 disk content synced into Gutenberg`,
      `!window.wp.data.select('core/editor').isEditedPostDirty()
        && window.wp.data.select('core/block-editor').getBlocks().some((b) => String(b.attributes?.content || '').includes(${JSON.stringify(agentToken)}))`,
      30_000,
    );
    await editor.evaluate(`
      const be = window.wp.data.dispatch('core/block-editor');
      const blocks = window.wp.data.select('core/block-editor').getBlocks();
      const para = blocks.find((b) => b.name === 'core/paragraph');
      be.updateBlockAttributes(para.clientId, { content: 'Cycle 2 text: ${agentToken} ${rev2Token}.' });
      await window.wp.data.dispatch('core/editor').savePost();
    `);
    await editor.waitFor(
      `${label} Cycle 2 saved`,
      `!window.wp.data.select('core/editor').isSavingPost() && !window.wp.data.select('core/editor').isEditedPostDirty()`,
      20_000,
    );
    const diskContent = readFileSync(indexMd, 'utf8');

    await previewA.bringToFront();
    const t2Start = performance.now();
    await clickShadowAction(previewA, 'primary', { semanticRe: /refresh/i });
    await waitForBuildingState(previewA, `${label} Cycle 2`, rev1Token);
    await previewA.waitFor(
      `${label} preview A refreshed with agent + rev2 tokens`,
      `document.body.innerText.includes(${JSON.stringify(agentToken)})
        && document.body.innerText.includes(${JSON.stringify(rev2Token)})
        && !document.body.innerText.includes(${JSON.stringify(rev1Token)})`,
      90_000,
    );
    await previewA.evaluate(`await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));`);
    const t2VisibleMs = Math.round(performance.now() - t2Start);
    const rev2Id = await previewA.evaluate(`return location.pathname.split('/')[5] || '';`);
    assert.match(rev2Id, /^[a-f0-9]{32}$/);
    assert.notEqual(rev2Id, rev1Id, `${label}: expected Cycle 2 refresh to navigate to a new revision ID`);
    const rev2Check = await previewA.evaluate(
      `return { state: window.gutendocsPreviewClient?.getState?.()?.status?.state ?? null, text: ${VISIBLE_SHADOW_TEXT_EXPR} };`,
    );
    assert.equal(rev2Check.state, 'current');
    assert.match(rev2Check.text, /preview|local/i);
    assert.doesNotMatch(rev2Check.text, /outdated|failed/i);

    await runPagefindSearch(previewA, agentToken);
    await previewA.waitFor(
      `${label} Pagefind finds updated agent token`,
      `(() => {
        const text = document.querySelector('.gd-search-results')?.innerText || '';
        return text.includes('Preview Home') && text.includes(${JSON.stringify(agentToken)});
      })()`,
      15_000,
    );
    const t2SearchMs = Math.round(performance.now() - t2Start);
    await logPreviewTiming(writerPreview, session, label, previewA, 'second_refresh', t2VisibleMs, t2SearchMs);

    await runPagefindSearch(previewA, rev2Token);
    await previewA.waitFor(
      `${label} Pagefind finds Cycle 2 token`,
      `(() => {
        const text = document.querySelector('.gd-search-results')?.innerText || '';
        return text.includes('Preview Home') && text.includes(${JSON.stringify(rev2Token)});
      })()`,
      15_000,
    );
    await runPagefindSearch(previewA, rev1Token);
    try {
      await previewA.waitFor(
        `${label} Pagefind excludes replaced rev1 token`,
        `(() => {
          const status = document.querySelector('.gd-search-status')?.innerText || '';
          return document.querySelectorAll('.gd-search-results a.gd-search-result-link').length === 0
            && /no\\b|0\\s+result/i.test(status)
            && !/error|failed|unavailable/i.test(status);
        })()`,
        15_000,
      );
    } catch (err) {
      const searchDiag = await previewA
        .evaluate(`
          return JSON.stringify({
            href: location.href,
            inputValue: document.querySelector('.gd-search-input')?.value ?? null,
            resultsHtml: document.querySelector('.gd-search-results')?.innerHTML ?? null,
            statusText: document.querySelector('.gd-search-status')?.innerText ?? null,
          });
        `)
        .catch((e) => `diag-error:${e.message}`);
      throw new Error(
        `${err.message}\nPagefind diagnostics: ${searchDiag}\nindex.md:\n${readFileSync(indexMd, 'utf8')}`,
        { cause: err },
      );
    }

    // Post-reload return falls back cleanly via admin-post.php to the home editor
    await clickShadowAction(previewA, 'return', { semanticRe: /return/i });
    await previewA.waitForUrl(
      `${label} post-reload return fallback opened home editor`,
      (u, resList) =>
        u.origin === origin &&
        u.pathname === '/wp-admin/post.php' &&
        u.searchParams.get('post') === String(homeId) &&
        resList.some((r) => {
          if (r.status !== 200) return false;
          try {
            const ru = new URL(r.url);
            return (
              ru.origin === origin &&
              ru.pathname === '/wp-admin/post.php' &&
              ru.searchParams.get('post') === String(homeId)
            );
          } catch {
            return false;
          }
        }),
      20_000,
    );
    await previewA.waitForEditorReady(`${label}:homeReturn`);
    await previewA.waitFor(
      `${label} home editor loaded Cycle 2 document with editable surface`,
      `(() => {
        const ed = window.wp?.data?.select('core/editor');
        const be = window.wp?.data?.select('core/block-editor');
        const blocks = be?.getBlocks?.() || [];
        const hasContent = blocks.some((b) => {
          const c = String(b.attributes?.content || '');
          return c.includes(${JSON.stringify(agentToken)}) && c.includes(${JSON.stringify(rev2Token)});
        });
        const canvasDoc = document.querySelector('iframe[name="editor-canvas"]')?.contentDocument || null;
        const editable = Boolean(
          canvasDoc?.querySelector('[contenteditable="true"], .editor-post-title__input, [role="textbox"]')
          || document.querySelector('[contenteditable="true"], .editor-post-title__input, [role="textbox"]'),
        );
        return Number(ed?.getCurrentPostId?.() || 0) === ${homeId}
          && blocks.length > 0
          && hasContent
          && editable;
      })()`,
      20_000,
    );
    await previewA.close();

    for (const [tabLabel, tab] of allTabs) {
      assertPageHealthy(tab, tabLabel, privatePlaygroundRe, blockLoopback);
    }

    return { revId: rev2Id, token: rev2Token, diskContent };
  } finally {
    writeFileSync(indexMd, validIndexTemplate, 'utf8');
    await ctx.close();
  }
}

export async function logPreviewTiming(writerPreview, session, label, preview, phase, visibleMs, searchReadyMs) {
  const rev = await preview.evaluate(`return location.pathname.split('/')[5] || '';`);
  let timings = {};
  if (/^[a-f0-9]{32}$/.test(rev)) {
    const lease = writerPreview.acquire('published', rev);
    if (lease) {
      try {
        timings = lease.timings || {};
      } finally {
        lease.release();
      }
    }
  }
  assert.ok(
    typeof timings.wpBootMs === 'number' && timings.wpBootMs > 0,
    `Expected positive timings.wpBootMs for ${label} ${phase}, got ${JSON.stringify(timings)}`,
  );
  console.log(
    JSON.stringify({
      metric: 'gd38_preview_timing',
      label,
      phase,
      wordpressVersion: session.wordpressVersion,
      baselineMode: timings.baselineMode ?? session.baselineMode ?? null,
      fixtureDocs: 3,
      fixtureImages: 1,
      operatorActionsAfterHandoff: 0,
      visibleMs,
      searchReadyMs,
      stageTimings: timings,
    }),
  );
}
