import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runEditCommand } from '../../src/cli/commands/edit.js';
import {
  connectSharedOrLaunchChromium,
  createBrowserContext,
  findChromiumBinary,
} from '../helpers/cdp-browser.js';

export const EDITOR_REFRESH_WAIT_MS = 15_000;
export const SCENARIO_TIMEOUT_MS = 180_000;

// Valid 1x1 PNG (naturalWidth = 1)
export const TINY_PNG_A = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
// Valid 2x2 PNG (naturalWidth = 2)
export const TINY_PNG_2X2 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP4z8DAAMIM////ZwAAHu8E/KPItPcAAAAASUVORK5CYII=',
  'base64',
);
export const TINY_PNG_B = TINY_PNG_2X2;

export const CHROME_BINARY = findChromiumBinary();
export const GD29_SKIP_REASON =
  process.env.GUTENDOCS_SKIP_LIVE_PLAYGROUND === '1'
    ? 'GUTENDOCS_SKIP_LIVE_PLAYGROUND=1'
    : process.env.GUTENDOCS_SKIP_BROWSER_TESTS === '1' && !process.env.CI
      ? 'Skipped via GUTENDOCS_SKIP_BROWSER_TESTS=1'
      : !CHROME_BINARY && !process.env.CI
        ? 'No headless Chromium binary found (set GUTENDOCS_CHROME_PATH to enable)'
        : false;

export function assertCleanBrowserSession(page, { allow404Paths = ['/favicon.ico'] } = {}) {
  // WordPress 7.2 Core enables CSS `@view-transition { navigation: auto }` in wp-admin;
  // navigating from wp-admin to a page without `@view-transition` emits a benign browser abort.
  const realPageErrors = (page.pageErrors || []).filter(
    (msg) => !/ViewTransition opt-in disabled|Transition was aborted because of invalid state\. Page already revealed/i.test(String(msg)),
  );
  assert.deepEqual(realPageErrors, [], `unexpected browser pageErrors: ${JSON.stringify(realPageErrors)}`);
  assert.deepEqual(page.consoleErrors, [], `unexpected browser consoleErrors: ${JSON.stringify(page.consoleErrors)}`);
  const badResponses = (page.responses || []).filter((r) => {
    if (typeof r.status !== 'number' || r.status < 400) return false;
    if (r.status === 404) {
      try {
        const p = new URL(r.url).pathname;
        if (allow404Paths.includes(p)) return false;
      } catch {
        // treat unparseable URL as bad
      }
    }
    return true;
  });
  assert.deepEqual(
    badResponses,
    [],
    `unexpected HTTP 4xx/5xx browser responses: ${JSON.stringify(badResponses)}`,
  );
}

export async function typeIntoFirstParagraph(page, text) {
  await page.waitFor(
    'paragraph block mounted in editor canvas',
    `(() => {
      const blocks = window.wp?.data?.select('core/block-editor')?.getBlocks?.() || [];
      const para = blocks.find((b) => b.name === 'core/paragraph');
      if (!para) return false;
      const iframe = document.querySelector('iframe[name="editor-canvas"]');
      const rootDoc = iframe?.contentDocument || document;
      return Boolean(rootDoc.querySelector('[data-block="' + para.clientId + '"]'));
    })()`,
    20_000,
  );

  const target = await page.evaluate(() => {
    const blocks = window.wp.data.select('core/block-editor').getBlocks();
    const para = blocks.find((b) => b.name === 'core/paragraph');
    if (!para) throw new Error('No core/paragraph block found in editor');
    window.wp.data.dispatch('core/block-editor').selectBlock(para.clientId);
    const iframe = document.querySelector('iframe[name="editor-canvas"]');
    const rootDoc = iframe?.contentDocument || document;
    const blockEl = rootDoc.querySelector(`[data-block="${para.clientId}"]`);
    const editable = blockEl.matches('[contenteditable="true"]')
      ? blockEl
      : blockEl.querySelector('[contenteditable="true"]') || blockEl;
    editable.scrollIntoView({ block: 'center' });
    const rect = editable.getBoundingClientRect();
    const frameRect = iframe ? iframe.getBoundingClientRect() : { left: 0, top: 0 };
    return {
      clientId: para.clientId,
      x: frameRect.left + rect.left + Math.max(4, Math.min(rect.width - 4, rect.width / 2)),
      y: frameRect.top + rect.top + Math.max(4, rect.height / 2),
    };
  });

  await page.raw.mouseClick(target.x, target.y);

  // Move caret to end of the focused paragraph editable and insert real text via CDP
  await page.evaluate(`
    const iframe = document.querySelector('iframe[name="editor-canvas"]');
    const rootDoc = iframe?.contentDocument || document;
    const blockEl = rootDoc.querySelector('[data-block=${JSON.stringify(target.clientId)}]');
    const editable = blockEl && (blockEl.matches('[contenteditable="true"]')
      ? blockEl
      : blockEl.querySelector('[contenteditable="true"]') || blockEl);
    if (editable) {
      editable.focus();
      const sel = rootDoc.defaultView?.getSelection?.();
      if (sel) {
        const range = rootDoc.createRange();
        range.selectNodeContents(editable);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }
  `);

  await page.raw.send('Input.insertText', { text });
}

export async function clickVisibleElement(page, selectorOrTextRe, { label = 'element' } = {}) {
  const coords = await page.evaluate(
    (spec) => {
      const isVisible = (el) => {
        if (!el || !el.isConnected) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const style = window.getComputedStyle(el);
        return style.visibility !== 'hidden' && style.display !== 'none';
      };
      let el = null;
      if (spec.kind === 'selector') {
        el = Array.from(document.querySelectorAll(spec.selector)).find(isVisible) || null;
      } else {
        const re = new RegExp(spec.source, spec.flags);
        const candidates = Array.from(document.querySelectorAll(spec.tagSelector || 'button, a'));
        el =
          candidates.find(
            (node) => isVisible(node) && !node.disabled && node.getAttribute('aria-disabled') !== 'true' && re.test((node.textContent || '').trim()),
          ) || null;
      }
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const rect = el.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const hit = document.elementFromPoint(x, y);
      const hitDesc = hit ? `${hit.tagName.toLowerCase()}.${String(hit.className || '').replace(/\s+/g, '.')}` : 'none';
      return {
        x,
        y,
        text: (el.textContent || '').trim(),
        href: el.getAttribute('href') || null,
        covered: Boolean(hit && hit !== el && !el.contains(hit) && !hit.contains(el)),
        hitDesc,
      };
    },
    {
      args: [
        typeof selectorOrTextRe === 'string'
          ? { kind: 'selector', selector: selectorOrTextRe }
          : { kind: 'regex', source: selectorOrTextRe.source, flags: selectorOrTextRe.flags },
      ],
    },
  );
  assert.ok(coords, `Expected visible clickable ${label} in DOM`);
  assert.equal(coords.covered, false, `Expected ${label} at (${coords.x}, ${coords.y}) not to be covered by ${coords.hitDesc}`);
  await page.raw.mouseClick(coords.x, coords.y);
  return coords;
}

function wrapPage(page) {
  async function waitFor(label, predicate, timeoutMs = 20_000, pollMs = 150) {
    return page.waitFor(predicate, {
      label,
      timeoutMs,
      pollMs,
      onTimeout: async () => {
        try {
          return JSON.stringify(
            await page.evaluate(() => ({
              url: window.location.href,
              sync: window.gutendocsEditorSync?.getState?.() || null,
              listDigest: window.gutendocsListSync?.getDigest?.() || null,
              notices: (window.wp?.data?.select('core/notices')?.getNotices?.() || []).map((n) => ({
                id: n.id,
                content: n.content,
              })),
              buttons: Array.from(document.querySelectorAll('button'))
                .filter((b) => b.getBoundingClientRect().width > 0)
                .map((b) => (b.textContent || '').trim())
                .filter(Boolean)
                .slice(0, 20),
            })),
          );
        } catch {
          return '{}';
        }
      },
    });
  }

  async function waitForEditorReady(timeoutMs = 60_000) {
    await waitFor(
      'Gutenberg editor ready',
      `typeof window.wp !== 'undefined'
        && typeof window.wp.data !== 'undefined'
        && window.wp.data.select('core/editor')?.getCurrentPost()?.id > 0
        && typeof window.gutendocsEditorSync !== 'undefined'`,
      timeoutMs,
    );
    // Dismiss Gutenberg's first-run Welcome Guide modal if open on a fresh browser profile
    await new Promise((r) => setTimeout(r, 400));
    const hasModal = await page.evaluate(() => Boolean(document.querySelector('.components-modal__screen-overlay')));
    if (hasModal) {
      const closeCoords = await page.evaluate(() => {
        const btn = document.querySelector(
          '.components-modal__frame .components-modal__header button, .components-modal__frame button[aria-label*="Close"], .components-guide button[aria-label*="Close"]',
        );
        if (!btn) return null;
        const rect = btn.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return null;
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      });
      if (closeCoords) {
        await page.mouseClick(closeCoords.x, closeCoords.y);
      } else {
        await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      }
      await waitFor('Welcome Guide modal closed', `!document.querySelector('.components-modal__screen-overlay')`, 8_000);
    }
  }

  return {
    raw: page,
    pageErrors: page.pageErrors,
    consoleErrors: page.consoleErrors,
    responses: page.responses,
    evaluate: (expr, opts) => page.evaluate(expr, opts),
    navigate: (url) => page.goto(url),
    waitFor,
    waitForEditorReady,
    setOffline: (offline) =>
      page.send('Network.emulateNetworkConditions', {
        offline: Boolean(offline),
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      }),
    close: () => page.close(),
  };
}

export async function createDirectBrowserEnv({ seedPages = null } = {}) {
  const projectDir = mkdtempSync(path.join(os.tmpdir(), 'gd50-browser-'));
  if (seedPages) {
    mkdirSync(path.join(projectDir, 'docs', 'pages', 'assets'), { recursive: true });
    writeFileSync(path.join(projectDir, 'docs', 'pages', 'assets', 'hero.png'), TINY_PNG_A);
    for (const [rel, body] of Object.entries(seedPages)) {
      const full = path.join(projectDir, 'docs', ...rel.split('/'));
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, body, 'utf8');
    }
  }

  let edit = null;
  let browser = null;
  let ctx = null;
  try {
    edit = await runEditCommand({ args: ['--no-open'], cwd: projectDir, stdout: { write() {} }, waitForSignal: false });
    browser = await connectSharedOrLaunchChromium({ prefix: 'gutendocs-gd50-chrome-' });
    ctx = await createBrowserContext(browser.cdp, { blockLoopback: false, discoverTargets: true });
    return {
      projectDir,
      edit,
      session: edit.session,
      origin: edit.session.playgroundOrigin,
      pagesUrl: edit.links.localUrl,
      async newPage() {
        const p = await ctx.newPage();
        await p.send('Emulation.setDeviceMetricsOverride', {
          width: 1280,
          height: 900,
          deviceScaleFactor: 1,
          mobile: false,
        });
        return wrapPage(p);
      },
      async waitForNewPage(urlSubstring, timeoutMs = 20_000, editorPage = null) {
        return wrapPage(await ctx.waitForNewPage(urlSubstring, timeoutMs, editorPage?.raw ?? null));
      },
      async stop() {
        if (ctx) await ctx.close().catch(() => {});
        if (browser) await browser.close().catch(() => {});
        if (edit) await edit.stop().catch(() => {});
        rmSync(projectDir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    if (ctx) await ctx.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    if (edit) await edit.stop().catch(() => {});
    rmSync(projectDir, { recursive: true, force: true });
    throw err;
  }
}
