// SPDX-License-Identifier: BUSL-1.1
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import sharp from 'sharp';
import { runEditCommand } from '../../src/cli/commands/edit.js';

const PREVIEW_BASE = '/_gutendocs/preview';
const VISIBLE_SHADOW_TEXT_EXPR = `((() => {
  const sr = window.gutendocsPreviewClient?.getShadowRoot?.();
  if (!sr) return '';
  return [...sr.querySelectorAll('.gd-draft-banner, .gd-badge, .gd-message, .gd-error, .gd-deploy, .gd-btn, .gd-link')]
    .filter((el) => !el.hidden && getComputedStyle(el).display !== 'none')
    .map((el) => el.textContent.trim())
    .filter(Boolean)
    .join(' | ');
})())`;

function findChromiumBinary() {
  const explicit = process.env.GUTENDOCS_CHROME_PATH;
  if (explicit && existsSync(explicit)) return explicit;
  const playwrightCache = path.join(os.homedir(), '.cache', 'ms-playwright');
  if (existsSync(playwrightCache)) {
    const candidates = readdirSync(playwrightCache)
      .filter((entry) => /^chromium-\d+$/.test(entry))
      .sort((a, b) => Number(b.slice(9)) - Number(a.slice(9)));
    for (const dir of candidates) {
      for (const subdir of ['chrome-linux64', 'chrome-linux']) {
        const bin = path.join(playwrightCache, dir, subdir, 'chrome');
        if (existsSync(bin) && statSync(bin).isFile()) return bin;
      }
    }
  }
  for (const name of ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable']) {
    for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    }
  }
  return null;
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener('message', (event) => {
      const payload = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8');
      let msg;
      try { msg = JSON.parse(payload); } catch { return; }
      if (msg.id !== undefined) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(`CDP ${entry.method} failed: ${msg.error.message}`));
        else entry.resolve(msg.result ?? {});
        return;
      }
      if (msg.method) {
        const key = `${msg.sessionId ?? ''}:${msg.method}`;
        for (const fn of this.listeners.get(key) ?? []) fn(msg.params ?? {});
      }
    });
    ws.addEventListener('close', () => {
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`CDP closed while awaiting ${entry.method}`));
      }
      this.pending.clear();
    });
  }

  static async connect(wsUrl, timeoutMs = 15_000) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`CDP connect timeout: ${wsUrl}`)), timeoutMs);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', (err) => { clearTimeout(timer); reject(new Error(err?.message || 'CDP error')); }, { once: true });
    });
    return new CdpClient(ws);
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = 30_000) {
    const id = this.nextId++;
    const message = { id, method, params };
    if (sessionId) message.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.ws.send(JSON.stringify(message));
    });
  }

  on(sessionId, method, handler) {
    const key = `${sessionId ?? ''}:${method}`;
    let set = this.listeners.get(key);
    if (!set) { set = new Set(); this.listeners.set(key, set); }
    set.add(handler);
    return () => set.delete(handler);
  }

  async close() {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.close();
    }
  }
}

async function launchChromium(binaryPath) {
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'gd38-chrome-'));
  const proc = spawn(
    binaryPath,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-background-networking',
      '--disable-default-apps',
      '--disable-extensions',
      '--disable-sync',
      '--metrics-recording-only',
      '--no-first-run',
      '--window-size=1440,900',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  async function terminate() {
    if (proc.exitCode === null && !proc.killed) {
      try { proc.kill('SIGTERM'); } catch {}
      await new Promise((r) => {
        const t = setTimeout(() => { try { if (proc.exitCode === null) proc.kill('SIGKILL'); } catch {} r(); }, 3000);
        t.unref?.();
        proc.once('exit', () => { clearTimeout(t); r(); });
      });
    }
    rmSync(userDataDir, { recursive: true, force: true });
  }
  let cdp;
  try {
    const wsUrl = await new Promise((resolve, reject) => {
      const stderr = [];
      const timer = setTimeout(() => reject(new Error(`DevTools timeout:\n${stderr.join('')}`)), 20_000);
      proc.once('error', (err) => { clearTimeout(timer); reject(err); });
      proc.stderr.on('data', (chunk) => {
        const s = chunk.toString('utf8');
        stderr.push(s);
        const m = s.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) { clearTimeout(timer); resolve(m[1]); }
      });
      proc.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Chrome exited ${code}`)); });
    });
    cdp = await CdpClient.connect(wsUrl);
  } catch (err) {
    await terminate();
    throw err;
  }
  return {
    cdp,
    async close() {
      try { await cdp.send('Browser.close').catch(() => {}); } finally { await cdp.close(); await terminate(); }
    },
  };
}

async function createBrowserContext(cdp, { blockLoopback = false } = {}) {
  const { browserContextId } = await cdp.send('Target.createBrowserContext', { disposeOnDetach: true });
  const pages = new Map();
  await cdp.send('Target.setDiscoverTargets', { discover: true });

  async function attachTarget(targetId) {
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const unsubs = [];
    const pageErrors = [];
    const consoleErrors = [];
    const requests = [];
    const responses = [];
    const blockedLoopbackRequests = [];
    let autoAcceptBeforeUnload = false;

    unsubs.push(cdp.on(sessionId, 'Page.javascriptDialogOpening', (p) => {
      if (p.type === 'beforeunload' && autoAcceptBeforeUnload) {
        cdp.send('Page.handleJavaScriptDialog', { accept: true }, sessionId).catch(() => {});
      }
    }));
    unsubs.push(cdp.on(sessionId, 'Runtime.exceptionThrown', (p) => {
      pageErrors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'Uncaught exception');
    }));
    unsubs.push(cdp.on(sessionId, 'Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') consoleErrors.push((p.args || []).map((a) => a.value ?? a.description ?? '').join(' '));
    }));
    unsubs.push(cdp.on(sessionId, 'Network.requestWillBeSent', (p) => {
      if (p.request?.url) requests.push({ url: p.request.url, method: p.request.method || 'GET' });
    }));
    unsubs.push(cdp.on(sessionId, 'Network.responseReceived', (p) => {
      if (p.response?.url) responses.push({ url: p.response.url, status: p.response.status });
    }));

    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Network.enable', {}, sessionId);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    }, sessionId);

    if (blockLoopback) {
      unsubs.push(cdp.on(sessionId, 'Fetch.requestPaused', (p) => {
        blockedLoopbackRequests.push(p.request?.url || '');
        cdp.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'ConnectionRefused' }, sessionId).catch(() => {});
      }));
      await cdp.send('Fetch.enable', {
        patterns: [
          { urlPattern: 'http://127.0.0.1/*' },
          { urlPattern: 'http://127.0.0.1:*/*' },
          { urlPattern: 'http://localhost/*' },
          { urlPattern: 'http://localhost:*/*' },
          { urlPattern: 'http://[::1]/*' },
          { urlPattern: 'http://[::1]:*/*' },
        ],
      }, sessionId);
    }

    async function evaluate(expr, { userGesture = false, timeoutMs = 30_000 } = {}) {
      const res = await cdp.send('Runtime.evaluate', {
        expression: `(async () => { ${expr} })()`,
        awaitPromise: true,
        returnByValue: true,
        userGesture,
      }, sessionId, timeoutMs);
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS error');
      }
      return res.result?.value;
    }

    async function waitFor(label, predicate, timeoutMs = 45_000, pollMs = 150) {
      const deadline = Date.now() + timeoutMs;
      let lastErr = null;
      while (Date.now() < deadline) {
        const probeTimeoutMs = Math.max(1_500, Math.min(5_000, deadline - Date.now()));
        try {
          if (await evaluate(`return Boolean(${predicate});`, { timeoutMs: probeTimeoutMs })) return;
          lastErr = null;
        } catch (err) {
          lastErr = err;
        }
        await new Promise((r) => setTimeout(r, pollMs));
      }
      throw new Error(`Timed out waiting for ${label}${lastErr ? ` (${lastErr.message})` : ''}`);
    }

    async function mouseClick(selector) {
      const rect = await evaluate(`
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) throw new Error('Missing element for mouseClick: ' + ${JSON.stringify(selector)});
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };
      `, { userGesture: true });
      if (!rect || !(rect.width > 0 && rect.height > 0)) {
        throw new Error(`Element not visible for mouseClick: ${selector}`);
      }
      const x = Math.round(rect.x);
      const y = Math.round(rect.y);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' }, sessionId);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, sessionId);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, sessionId);
    }

    const page = {
      targetId,
      sessionId,
      pageErrors,
      consoleErrors,
      requests,
      responses,
      blockedLoopbackRequests,
      evaluate,
      waitFor,
      async waitForUrl(label, predicateFn, timeoutMs = 20_000, pollMs = 150) {
        const deadline = Date.now() + timeoutMs;
        let lastUrl = '';
        let lastErr = null;
        while (Date.now() < deadline) {
          const probeTimeoutMs = Math.max(1_500, Math.min(5_000, deadline - Date.now()));
          try {
            const info = await cdp.send('Target.getTargetInfo', { targetId }, undefined, probeTimeoutMs);
            lastUrl = String(info?.targetInfo?.url || '');
            if (lastUrl) {
              const parsed = new URL(lastUrl);
              if (predicateFn(parsed, responses)) return lastUrl;
            }
            lastErr = null;
          } catch (err) {
            lastErr = err;
          }
          await new Promise((r) => setTimeout(r, pollMs));
        }
        const tail = JSON.stringify(responses.slice(-5));
        throw new Error(
          `Timed out waiting for ${label} (lastUrl=${JSON.stringify(lastUrl)}${lastErr ? `, err=${lastErr.message}` : ''}, recentResponses=${tail})`,
        );
      },
      mouseClick,
      async bringToFront() {
        await cdp.send('Page.bringToFront', {}, sessionId);
      },
      async navigate(url, { acceptBeforeUnload = false } = {}) {
        const prev = autoAcceptBeforeUnload;
        autoAcceptBeforeUnload = acceptBeforeUnload;
        try {
          await cdp.send('Page.navigate', { url }, sessionId);
        } finally {
          autoAcceptBeforeUnload = prev;
        }
      },
      async waitForEditorReady(label = 'editor') {
        await waitFor(
          'Gutenberg editor ready',
          `typeof window.wp !== 'undefined'
            && window.wp.data?.select('core/editor')?.getCurrentPost()?.id > 0
            && typeof window.gutendocsWriterPreview !== 'undefined'`,
          60_000,
        );
        const closeSelector = '.edit-post-welcome-guide button[aria-label="Close"], .components-modal__frame button[aria-label="Close"]';
        const welcomeFeatureActive = await evaluate(
          `return Boolean(window.wp?.data?.select('core/edit-post')?.isFeatureActive?.('welcomeGuide'));`,
        );
        let appeared = false;
        if (welcomeFeatureActive) {
          try {
            await waitFor(
              `${label} Welcome Guide close button`,
              `(() => {
                const btn = document.querySelector(${JSON.stringify(closeSelector)});
                if (!btn) return false;
                const r = btn.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              })()`,
              5_000,
              100,
            );
            appeared = true;
          } catch {
            appeared = false;
          }
        } else {
          appeared = Boolean(await evaluate(`
            const btn = document.querySelector(${JSON.stringify(closeSelector)});
            if (!btn) return false;
            const r = btn.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          `));
        }
        console.log(JSON.stringify({
          metric: 'gd38_welcome_guide_observed',
          label,
          welcomeFeatureActive,
          appeared,
        }));
        if (appeared) {
          await mouseClick(closeSelector);
          await waitFor(
            `${label} Welcome Guide dismissed`,
            `!document.querySelector('.edit-post-welcome-guide')`,
            10_000,
          );
        }
      },
      async close() {
        pages.delete(targetId);
        for (const off of unsubs.splice(0)) off();
        await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
      },
    };
    pages.set(targetId, page);
    return page;
  }

  return {
    async newPage() {
      const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId });
      return attachTarget(targetId);
    },
    async waitForNewPage(urlSubstring, timeoutMs = 20_000, editorPage = null) {
      const seen = [];
      let offCreated;
      let offChanged;
      const targetId = await new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
          clearTimeout(timer);
          offCreated?.();
          offChanged?.();
        };
        const matchInfo = (info) => {
          if (settled || !info || info.type !== 'page' || info.browserContextId !== browserContextId || pages.has(info.targetId)) {
            return false;
          }
          const url = String(info.url || '');
          seen.push(`${info.targetId}:${url}`);
          if (!urlSubstring || url.includes(urlSubstring)) {
            settled = true;
            cleanup();
            resolve(info.targetId);
            return true;
          }
          return false;
        };
        const check = (params) => { matchInfo(params.targetInfo); };
        const timer = setTimeout(async () => {
          if (settled) return;
          const liveTargets = await cdp.send('Target.getTargets').catch(() => ({ targetInfos: [] }));
          for (const info of liveTargets.targetInfos || []) {
            if (matchInfo(info)) return;
          }
          settled = true;
          cleanup();
          const editorState = editorPage
            ? await editorPage.evaluate(`return window.gutendocsWriterPreview?.getState?.() ?? null;`).catch((e) => ({ evalError: e.message }))
            : null;
          reject(new Error(
            `Timed out waiting for popup tab matching ${urlSubstring} (seen: ${seen.join(', ') || 'none'}; editorState: ${JSON.stringify(editorState)})`,
          ));
        }, timeoutMs);
        offCreated = cdp.on(undefined, 'Target.targetCreated', check);
        offChanged = cdp.on(undefined, 'Target.targetInfoChanged', check);
        cdp.send('Target.getTargets')
          .then((res) => { for (const info of res.targetInfos || []) { if (matchInfo(info)) break; } })
          .catch(() => {});
      });
      return attachTarget(targetId);
    },
    waitForTargetClosed(targetId, timeoutMs = 15_000) {
      return new Promise((resolve, reject) => {
        if (!pages.has(targetId)) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          off();
          reject(new Error(`Timed out waiting for target ${targetId} to close`));
        }, timeoutMs);
        const off = cdp.on(undefined, 'Target.targetDestroyed', (params) => {
          if (params.targetId === targetId) {
            clearTimeout(timer);
            off();
            pages.delete(targetId);
            resolve();
          }
        });
      });
    },
    async close() {
      for (const p of [...pages.values()]) await p.close();
      await cdp.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
    },
  };
}

function assertPageHealthy(page, label, privatePlaygroundRe, anyLoopbackRe, blockLoopback) {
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
      page.requests.filter((r) => anyLoopbackRe.test(r.url)),
      [],
      `${label}: loopback request leaked`,
    );
  }
}

async function clickSnackbarViewLink(editor) {
  await editor.waitFor(
    'editor-save snackbar View link',
    `Boolean(document.querySelector('.components-snackbar a[href*="/_gutendocs/preview/view"]'))`,
    20_000,
  );
  await editor.evaluate(`
    const link = document.querySelector('.components-snackbar a[href*="/_gutendocs/preview/view"]');
    if (!link) throw new Error('Missing rendered editor-save snackbar View link');
    link.click();
  `, { userGesture: true });
}

async function dumpTopBarDiagnostics(editor) {
  return editor.evaluate(`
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
  `).catch((err) => `diag-error:${err.message}`);
}

async function clickTopBarViewMenuItem(editor) {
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

async function clickShadowAction(preview, action, { semanticRe } = {}) {
  await preview.waitFor(
    `shadow bar ${action} button`,
    `Boolean(window.gutendocsPreviewClient?.getShadowRoot()?.querySelector('[data-gutendocs-preview-action="${action}"]'))`,
    15_000,
  );
  await preview.evaluate(`
    const btn = window.gutendocsPreviewClient.getShadowRoot().querySelector('[data-gutendocs-preview-action="${action}"]');
    if (!btn || btn.disabled) throw new Error('Preview action button unavailable: ${action}');
    const semanticSource = ${JSON.stringify(semanticRe?.source ?? null)};
    const semanticFlags = ${JSON.stringify(semanticRe?.flags ?? 'i')};
    if (semanticSource && !new RegExp(semanticSource, semanticFlags).test(btn.textContent.trim())) {
      throw new Error('Unexpected shadow button label for ${action}: ' + JSON.stringify(btn.textContent.trim()));
    }
    btn.click();
  `, { userGesture: true });
}

async function waitForBuildingState(preview, label, priorTextSnippet) {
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

async function ensurePreviewSidebarPanelOpen(editor) {
  await editor.evaluate(`
    const settingsBtn = document.querySelector('button[aria-label="Settings"][aria-pressed="false"]');
    if (settingsBtn) settingsBtn.click();
  `, { userGesture: true });
  await editor.waitFor(
    'Static Preview sidebar panel mounted',
    `Boolean(document.querySelector('.gutendocs-writer-preview-panel'))`,
    15_000,
  );
  await editor.evaluate(`
    const toggle = document.querySelector('.gutendocs-writer-preview-panel .components-panel__body-toggle[aria-expanded="false"]');
    if (toggle) toggle.click();
  `, { userGesture: true });
  await editor.waitFor(
    'Static Preview sidebar panel expanded',
    `Boolean(document.querySelector('.gutendocs-writer-preview-panel [data-gutendocs-save-status="1"]'))`,
    15_000,
  );
}

async function runPagefindSearch(preview, query) {
  await preview.evaluate(`
    const dialog = document.querySelector('[data-gutendocs-search-modal]');
    const trigger = document.querySelector('[data-gutendocs-search-trigger]');
    if (trigger && !dialog?.open) trigger.click();
    const input = document.querySelector('.gd-search-input');
    if (!input) throw new Error('Missing .gd-search-input');
    input.value = ${JSON.stringify(query)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
  `, { userGesture: true });
}

async function createBrowserFixture(dir) {
  mkdirSync(path.join(dir, 'docs', 'pages', 'assets'), { recursive: true });
  writeFileSync(path.join(dir, 'gutendocs.json'), JSON.stringify({ version: 1, title: 'Browser Preview Docs' }, null, 2), 'utf8');
  await sharp({ create: { width: 1200, height: 600, channels: 3, background: { r: 24, g: 100, b: 190 } } })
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

const CHROME_BINARY = findChromiumBinary();
const SKIP_REASON = process.env.GUTENDOCS_SKIP_LIVE_PLAYGROUND === '1'
  ? 'GUTENDOCS_SKIP_LIVE_PLAYGROUND=1'
  : !CHROME_BINARY && !process.env.CI
    ? 'No headless Chromium binary found'
    : false;

describe('GD-38 writer preview real-browser verification via gutendocs edit (local + network)', { concurrency: false, skip: SKIP_REASON }, () => {
  let projectDir = null;
  let editHandle = null;
  let session = null;
  let writerPreview = null;
  let gateway = null;
  let browser = null;
  let privatePlaygroundRe = null;
  let validIndexTemplate = '';
  const anyLoopbackRe = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;

  before(async () => {
    assert.ok(CHROME_BINARY, 'Chromium binary is required in CI');
    projectDir = mkdtempSync(path.join(os.tmpdir(), 'gd38-browser-'));
    await createBrowserFixture(projectDir);
    validIndexTemplate = readFileSync(path.join(projectDir, 'docs', 'pages', 'index.md'), 'utf8');
    editHandle = await runEditCommand({
      args: ['--host', '0.0.0.0', '--no-open'],
      cwd: projectDir,
      stdout: { write() {} },
      waitForSignal: false,
    });
    session = editHandle.session;
    writerPreview = editHandle.writerPreview;
    gateway = editHandle.gateway;
    assert.ok(writerPreview, 'runEditCommand must initialize writerPreview');
    assert.ok(gateway.networkOrigin, 'Expected non-null networkOrigin for host 0.0.0.0');
    privatePlaygroundRe = new RegExp(`^https?://(?:127\\.0\\.0\\.1|localhost):${session.playgroundPort}(?:/|$)`, 'i');
    browser = await launchChromium(CHROME_BINARY);
  }, { timeout: 120_000 });

  after(async () => {
    if (browser) await browser.close().catch(() => {});
    if (editHandle) await editHandle.stop().catch(() => {});
    if (projectDir) rmSync(projectDir, { recursive: true, force: true });
  }, { timeout: 30_000 });

  async function logPreviewTiming(label, preview, phase, visibleMs, searchReadyMs) {
    const rev = await preview.evaluate(`return location.pathname.split('/')[5] || '';`);
    let timings = {};
    if (/^[a-f0-9]{32}$/.test(rev)) {
      const lease = writerPreview.acquire('published', rev);
      if (lease) {
        try { timings = lease.timings || {}; } finally { lease.release(); }
      }
    }
    assert.ok(
      typeof timings.wpBootMs === 'number' && timings.wpBootMs > 0,
      `Expected positive timings.wpBootMs for ${label} ${phase}, got ${JSON.stringify(timings)}`,
    );
    console.log(JSON.stringify({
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
    }));
  }

  async function runTwoSaveHandoffJourney({ origin, blockLoopback, label, rev1Token, agentToken, rev2Token }) {
    const ctx = await createBrowserContext(browser.cdp, { blockLoopback });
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
      await editor.waitFor('Cycle 1 saved', `!window.wp.data.select('core/editor').isSavingPost() && !window.wp.data.select('core/editor').isEditedPostDirty()`, 20_000);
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
      await logPreviewTiming(label, previewA, 'first_preview', t1VisibleMs, t1SearchMs);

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

      // Unsaved local edit -> verify rendered sidebar panel status, dirty modal Cancel, and unchanged disk bytes
      await editor.bringToFront(); // Human switches back to open editor tab while preview A stays open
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
      await editor.evaluate(`
        const cancelBtn = [...document.querySelectorAll('.gutendocs-preview-dirty-modal button')].find((b) => b.textContent.trim() === 'Cancel');
        if (!cancelBtn) throw new Error('Missing Cancel button');
        cancelBtn.click();
      `, { userGesture: true });
      await editor.waitFor('dirty modal closed', `!document.querySelector('.gutendocs-preview-dirty-modal')`, 10_000);
      assert.equal(readFileSync(indexMd, 'utf8'), diskAfterCycle1);

      // Re-open via top-bar View dropdown and click "Preview saved version" (cache-hit opens saved rev1 without saving)
      await clickTopBarViewMenuItem(editor);
      const cacheHitTabPromise = ctx.waitForNewPage(`${PREVIEW_BASE}/`, 20_000, editor);
      await editor.waitFor('confirm button visible', `[...document.querySelectorAll('.gutendocs-preview-dirty-modal button')].some((b) => b.textContent.trim() === 'Preview saved version')`, 10_000);
      await editor.evaluate(`
        const confirmBtn = [...document.querySelectorAll('.gutendocs-preview-dirty-modal button')].find((b) => b.textContent.trim() === 'Preview saved version');
        confirmBtn.click();
      `, { userGesture: true });
      const cacheHitTab = await cacheHitTabPromise;
      allTabs.push([`${label}:cacheHit`, cacheHitTab]);
      await cacheHitTab.waitFor(
        'cache-hit saved version rendered',
        `location.pathname.includes('/_gutendocs/preview/site/published/')
          && document.body.innerText.includes(${JSON.stringify(rev1Token)})`,
        30_000,
      );
      assert.equal(await cacheHitTab.evaluate(`return document.body.innerText.includes(${JSON.stringify(`Unsaved Local Title ${label}`)});`), false);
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
      await editor.waitFor('PostViewLink confirm button visible', `[...document.querySelectorAll('.gutendocs-preview-dirty-modal button')].some((b) => b.textContent.trim() === 'Preview saved version')`, 10_000);
      await editor.evaluate(`
        const confirmBtn = [...document.querySelectorAll('.gutendocs-preview-dirty-modal button')].find((b) => b.textContent.trim() === 'Preview saved version');
        confirmBtn.click();
      `, { userGesture: true });
      const postViewTab = await postViewTabPromise;
      allTabs.push([`${label}:postView`, postViewTab]);
      await postViewTab.waitFor(
        `${label} PostViewLink preview opened saved pages/index`,
        `location.pathname.includes('/_gutendocs/preview/site/published/')
          && document.body.innerText.includes(${JSON.stringify(rev1Token)})`,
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
          u.pathname === '/wp-admin/post.php'
          && u.searchParams.get('post') === String(guideId)
          && resList.some((r) => {
            if (r.status !== 200) return false;
            try {
              const ru = new URL(r.url);
              return ru.pathname === '/wp-admin/post.php' && ru.searchParams.get('post') === String(guideId);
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
      await previewA.bringToFront(); // Human switches back to open preview A tab BEFORE external agent writes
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
      await editor.bringToFront(); // Human switches back to editor tab to discard test unsaved title and load external agent edit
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
      await editor.waitFor('Cycle 2 saved', `!window.wp.data.select('core/editor').isSavingPost() && !window.wp.data.select('core/editor').isEditedPostDirty()`, 20_000);

      await previewA.bringToFront(); // Human returns to open preview A tab and clicks Refresh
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
      const rev2Check = await previewA.evaluate(`return { state: window.gutendocsPreviewClient?.getState?.()?.status?.state ?? null, text: ${VISIBLE_SHADOW_TEXT_EXPR} };`);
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
      await logPreviewTiming(label, previewA, 'second_refresh', t2VisibleMs, t2SearchMs);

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
        const searchDiag = await previewA.evaluate(`
          return JSON.stringify({
            href: location.href,
            inputValue: document.querySelector('.gd-search-input')?.value ?? null,
            resultsHtml: document.querySelector('.gd-search-results')?.innerHTML ?? null,
            statusText: document.querySelector('.gd-search-status')?.innerText ?? null,
          });
        `).catch((e) => `diag-error:${e.message}`);
        const diskContent = readFileSync(indexMd, 'utf8');
        throw new Error(
          `${err.message}\nPagefind diagnostics: ${searchDiag}\nindex.md:\n${diskContent}`,
          { cause: err },
        );
      }

      // Post-reload return falls back cleanly via admin-post.php to the home editor
      await clickShadowAction(previewA, 'return', { semanticRe: /return/i });
      await previewA.waitForUrl(
        `${label} post-reload return fallback opened home editor`,
        (u, resList) =>
          u.pathname === '/wp-admin/post.php'
          && u.searchParams.get('post') === String(homeId)
          && resList.some((r) => {
            if (r.status !== 200) return false;
            try {
              const ru = new URL(r.url);
              return ru.pathname === '/wp-admin/post.php' && ru.searchParams.get('post') === String(homeId);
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
        assertPageHealthy(tab, tabLabel, privatePlaygroundRe, anyLoopbackRe, blockLoopback);
      }
    } finally {
      await ctx.close();
    }
  }

  it('local browser (127.0.0.1): two-save cycle, live writer-agent handoff, dirty modal, return close/fallback, and timings', { timeout: 240_000 }, async () => {
    await runTwoSaveHandoffJourney({
      origin: gateway.localOrigin,
      blockLoopback: false,
      label: 'local',
      rev1Token: 'zephyralpha',
      agentToken: 'cobaltbeta',
      rev2Token: 'ambergamma',
    });
  });

  it('network browser (loopback blocked): two-save cycle, live writer-agent handoff, and zero loopback leakage', { timeout: 240_000 }, async () => {
    await runTwoSaveHandoffJourney({
      origin: gateway.networkOrigin,
      blockLoopback: true,
      label: 'network',
      rev1Token: 'quartsdelta',
      agentToken: 'indigoepsilon',
      rev2Token: 'topazzeta',
    });
  });

  it('self-contained failure and recovery (sticky failed keeps prior preview outdated)', { timeout: 180_000 }, async () => {
    const indexMd = path.join(projectDir, 'docs', 'pages', 'index.md');
    writeFileSync(indexMd, validIndexTemplate, 'utf8');
    const homeId = session.keyToPostId['pages/index'];
    const ctx = await createBrowserContext(browser.cdp, { blockLoopback: false });
    const allTabs = [];

    try {
      const editor = await ctx.newPage();
      allTabs.push(['case3a:editor', editor]);
      await editor.navigate(gateway.issueLaunchUrl(gateway.localOrigin).url);
      await editor.waitForEditorReady('case3a:init');
      await editor.waitFor(
        'case3a initial disk content synced into Gutenberg',
        `!window.wp.data.select('core/editor').isEditedPostDirty()
          && window.wp.data.select('core/block-editor').getBlocks().some((b) => String(b.attributes?.content || '').includes('Initial home paragraph.'))`,
        30_000,
      );

      // 1. Self-contained R1 via real top-bar View menu
      const previewTabPromise = ctx.waitForNewPage(`${PREVIEW_BASE}/`, 20_000, editor);
      await clickTopBarViewMenuItem(editor);
      const preview = await previewTabPromise;
      allTabs.push(['case3a:preview', preview]);
      await preview.waitFor(
        'self-contained R1 visible',
        `(() => {
          const t = ${VISIBLE_SHADOW_TEXT_EXPR};
          return location.pathname.includes('/_gutendocs/preview/site/published/')
            && document.body.innerText.includes('Initial home paragraph.')
            && window.gutendocsPreviewClient?.getState?.()?.status?.state === 'current'
            && /preview|local/i.test(t)
            && !/outdated|failed/i.test(t);
        })()`,
        90_000,
      );

      // Published Pagefind must exclude drafts; alias redirect old-guide/ works
      await runPagefindSearch(preview, 'browser-draft-999');
      await preview.waitFor(
        'published Pagefind excludes draft token',
        `(() => {
          const status = document.querySelector('.gd-search-status')?.innerText || '';
          return document.querySelectorAll('.gd-search-results a.gd-search-result-link').length === 0
            && /no\\b|0\\s+result/i.test(status)
            && !/error|failed|unavailable/i.test(status);
        })()`,
        15_000,
      );
      const revHomeUrl = await preview.evaluate(`return location.href;`);
      await preview.navigate(`${revHomeUrl}old-guide/`);
      await preview.waitFor('alias redirect reaches guide/', `location.pathname.endsWith('/guide/')`, 15_000);
      await preview.navigate(revHomeUrl);
      await preview.waitFor('returned to R1 home preview', `document.body.innerText.includes('Initial home paragraph.')`, 15_000);

      // 2. Break page via Gutenberg save -> Refresh -> sticky failed in BOTH preview and editor while R1 stays visible
      await editor.bringToFront(); // Human switches back to editor tab to save broken link
      await editor.evaluate(`
        const be = window.wp.data.dispatch('core/block-editor');
        const blocks = window.wp.data.select('core/block-editor').getBlocks();
        const para = blocks.find((b) => b.name === 'core/paragraph');
        be.updateBlockAttributes(para.clientId, { content: 'Broken <a href="missing-page.md">link</a>.' });
        await window.wp.data.dispatch('core/editor').savePost();
      `);
      await editor.waitFor('broken save completed', `!window.wp.data.select('core/editor').isSavingPost() && !window.wp.data.select('core/editor').isEditedPostDirty()`, 20_000);
      await preview.bringToFront(); // Human switches to preview tab to inspect stale bar and click Refresh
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
        'preview shows sticky failed with actionable error and keeps R1 visible',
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
            && document.body.innerText.includes('Initial home paragraph.');
        })()`,
        60_000,
      );
      await editor.bringToFront(); // Human switches back to editor tab, triggering visibility/focus status poll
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
        const editorDiag = await editor.evaluate(`
          return JSON.stringify({
            visibilityState: document.visibilityState,
            state: window.gutendocsWriterPreview?.getState?.() ?? null,
            panelText: document.querySelector('.gutendocs-writer-preview-panel')?.innerText ?? null,
          });
        `).catch((e) => `diag-error:${e.message}`);
        throw new Error(`${err.message}\neditor diagnostics: ${editorDiag}`, { cause: err });
      }

      // Reverting bytes without Retry MUST stay failed even after the 1 s scan TTL + a fresh status poll
      writeFileSync(indexMd, validIndexTemplate, 'utf8');
      await new Promise((r) => setTimeout(r, 1100));
      const statusCountBeforePoll = preview.responses.filter((r) => r.url.includes('/_gutendocs/preview/status')).length;
      await preview.bringToFront(); // Human checks preview tab after external revert without clicking Retry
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
      await editor.bringToFront(); // Human switches back to editor tab to save fixed page
      await editor.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${homeId}&action=edit`);
      await editor.waitForEditorReady('case3a:reload');
      await editor.waitFor(
        'case3a reverted disk content synced into Gutenberg',
        `!window.wp.data.select('core/editor').isEditedPostDirty()
          && window.wp.data.select('core/block-editor').getBlocks().some((b) => String(b.attributes?.content || '').includes('Initial home paragraph.'))`,
        30_000,
      );
      await editor.evaluate(`
        window.wp.data.dispatch('core/editor').editPost({ title: 'Recovered Home' });
        await window.wp.data.dispatch('core/editor').savePost();
      `);
      await editor.waitFor('recovery save completed', `!window.wp.data.select('core/editor').isSavingPost() && !window.wp.data.select('core/editor').isEditedPostDirty()`, 20_000);
      await preview.bringToFront(); // Human switches back to preview tab to click Retry
      await clickShadowAction(preview, 'primary', { semanticRe: /retry/i });
      await waitForBuildingState(preview, 'case3a Retry', 'Initial home paragraph.');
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
        const recoveryDiag = await preview.evaluate(`
          return JSON.stringify({
            href: location.href,
            bodySnippet: (document.body?.innerText || '').slice(0, 400),
            rawShadowText: window.gutendocsPreviewClient?.getShadowRoot?.()?.textContent ?? null,
            visibleShadowText: ${VISIBLE_SHADOW_TEXT_EXPR},
            clientState: window.gutendocsPreviewClient?.getState?.() ?? null,
          });
        `).catch((e) => `diag-error:${e.message}`);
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

      console.log(JSON.stringify({
        metric: 'gd38_recovery_sequence',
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
      }));
      await preview.close();

      for (const [tabLabel, tab] of allTabs) {
        assertPageHealthy(tab, tabLabel, privatePlaygroundRe, anyLoopbackRe, false);
      }
    } finally {
      writeFileSync(indexMd, validIndexTemplate, 'utf8');
      await ctx.close();
    }
  });

  it('draft preview isolation, admin list/redirect, and auth/authenticated CSRF', { timeout: 180_000 }, async () => {
    const homeId = session.keyToPostId['pages/index'];
    const draftId = session.keyToPostId['pages/secret-draft'];
    const ctx = await createBrowserContext(browser.cdp, { blockLoopback: false });
    const allTabs = [];

    try {
      const editor = await ctx.newPage();
      allTabs.push(['case3b:editor', editor]);
      await editor.navigate(gateway.issueLaunchUrl(gateway.localOrigin).url);
      await editor.waitForEditorReady('case3b:init');

      // 1. Draft preview isolation: following published link inside draft preview stays in draft scope + keeps banner
      await editor.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${draftId}&action=edit`);
      await editor.waitForEditorReady('case3b:draft');
      const draftTabPromise = ctx.waitForNewPage(`${PREVIEW_BASE}/`, 20_000, editor);
      await clickTopBarViewMenuItem(editor);
      const draftPreview = await draftTabPromise;
      allTabs.push(['case3b:draftPreview', draftPreview]);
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
        const draftDiag = await draftPreview.evaluate(`
          return JSON.stringify({
            href: location.href,
            clientState: window.gutendocsPreviewClient?.getState?.() ?? null,
            shadowText: window.gutendocsPreviewClient?.getShadowRoot?.()?.textContent ?? null,
            bodySnippet: (document.body?.innerText || '').slice(0, 500),
          });
        `).catch((e) => `diag-error:${e.message}`);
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
        'case3b editor became visible natively after Return closed draftPreview',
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
      await editor.evaluate(`
        const link = document.querySelector('.row-actions .view a[href*="/_gutendocs/preview/view?key=pages%2Findex"][target="_blank"]');
        if (!link) throw new Error('Missing Pages list View row action');
        link.click();
      `, { userGesture: true });
      const listPreviewTab = await listPreviewTabPromise;
      allTabs.push(['case3b:listPreview', listPreviewTab]);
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

      const directBuildPostsBefore = editor.requests.filter((r) => r.method === 'POST' && r.url.includes('/_gutendocs/preview/build')).length;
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
        assertPageHealthy(tab, tabLabel, privatePlaygroundRe, anyLoopbackRe, false);
      }
    } finally {
      await ctx.close();
    }
  });
});
