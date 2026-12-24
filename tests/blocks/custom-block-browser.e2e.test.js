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
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import * as parse5 from 'parse5';
import { runBuild } from '../../src/build/index.js';
import { findElements, getAttr, hasAttr } from '../../src/build/html-utils.js';
import { loadConfig } from '../../src/config/index.js';
import { startEditGateway, startPlaygroundSession } from '../../src/playground/index.js';

function findChromiumBinary() {
  const explicit = process.env.GUTENDOCS_CHROME_PATH;
  if (explicit && existsSync(explicit)) {
    return explicit;
  }

  const playwrightCache = path.join(os.homedir(), '.cache', 'ms-playwright');
  if (existsSync(playwrightCache)) {
    const candidates = readdirSync(playwrightCache)
      .filter((entry) => /^chromium-\d+$/.test(entry))
      .sort((a, b) => Number(b.slice(9)) - Number(a.slice(9)));
    for (const dir of candidates) {
      for (const subdir of ['chrome-linux64', 'chrome-linux']) {
        const bin = path.join(playwrightCache, dir, subdir, 'chrome');
        if (existsSync(bin) && statSync(bin).isFile()) {
          return bin;
        }
      }
    }
  }

  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const name of ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable']) {
    for (const dir of pathDirs) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return candidate;
      }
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
      try {
        msg = JSON.parse(payload);
      } catch {
        return;
      }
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
        for (const fn of this.listeners.get(key) ?? []) {
          fn(msg.params ?? {});
        }
      }
    });

    ws.addEventListener('close', () => {
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`CDP WebSocket closed while awaiting ${entry.method}`));
      }
      this.pending.clear();
    });
  }

  static async connect(wsUrl, timeoutMs = 15_000) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out connecting to CDP at ${wsUrl}`)), timeoutMs);
      ws.addEventListener(
        'open',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      ws.addEventListener(
        'error',
        (err) => {
          clearTimeout(timer);
          reject(new Error(`CDP WebSocket error: ${err?.message ?? 'connection failed'}`));
        },
        { once: true },
      );
    });
    return new CdpClient(ws);
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = 30_000) {
    if (this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP WebSocket is not open for ${method}`));
    }
    const id = this.nextId++;
    const message = { id, method, params };
    if (sessionId) message.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.ws.send(JSON.stringify(message));
    });
  }

  on(sessionId, method, handler) {
    const key = `${sessionId ?? ''}:${method}`;
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(handler);
    return () => set.delete(handler);
  }

  async close() {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.close();
    }
  }
}

async function launchHeadlessChromium(binaryPath) {
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'gd-custom-block-chrome-'));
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
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  async function terminate() {
    if (proc.exitCode === null && !proc.killed) {
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try {
            if (proc.exitCode === null) proc.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve();
        }, 3000);
        timer.unref?.();
        proc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    rmSync(userDataDir, { recursive: true, force: true });
  }

  let cdp;
  try {
    const stderrChunks = [];
    const wsUrl = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for Chromium DevTools URL.\n${stderrChunks.join('')}`)), 20_000);
      proc.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      proc.stderr.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        stderrChunks.push(text);
        const match = text.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      proc.once('exit', (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`Chromium exited early (code=${code}, signal=${signal}).\n${stderrChunks.join('')}`));
      });
    });
    cdp = await CdpClient.connect(wsUrl);
  } catch (err) {
    await terminate();
    throw err;
  }

  return {
    cdp,
    async close() {
      try {
        await cdp.send('Browser.close').catch(() => {});
      } finally {
        await cdp.close();
        await terminate();
      }
    },
  };
}

async function openBrowserPage(cdp) {
  const { browserContextId } = await cdp.send('Target.createBrowserContext', { disposeOnDetach: true });
  let targetId = null;
  const unsubscribers = [];
  const pageErrors = [];
  const consoleErrors = [];
  const requests = [];
  const responses = [];

  async function cleanupTarget() {
    for (const off of unsubscribers.splice(0)) off();
    if (targetId) {
      await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
      targetId = null;
    }
    await cdp.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
  }

  let sessionId;
  try {
    ({ targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId }));
    ({ sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true }));

    unsubscribers.push(
      cdp.on(sessionId, 'Runtime.exceptionThrown', (params) => {
        const detail = params.exceptionDetails || {};
        pageErrors.push(detail.exception?.description || detail.text || 'Uncaught exception');
      }),
    );
    unsubscribers.push(
      cdp.on(sessionId, 'Runtime.consoleAPICalled', (params) => {
        if (params.type === 'error') {
          consoleErrors.push((params.args || []).map((a) => a.value ?? a.description ?? '').join(' '));
        }
      }),
    );
    unsubscribers.push(
      cdp.on(sessionId, 'Network.requestWillBeSent', (params) => {
        if (params.request?.url) {
          requests.push({
            url: params.request.url,
            method: params.request.method || 'GET',
            frameId: params.frameId || '',
          });
        }
      }),
    );
    unsubscribers.push(
      cdp.on(sessionId, 'Network.responseReceived', (params) => {
        if (params.response?.url) responses.push({ url: params.response.url, status: params.response.status });
      }),
    );

    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Network.enable', {}, sessionId);
  } catch (err) {
    await cleanupTarget();
    throw err;
  }

  async function evaluate(expression) {
    const res = await cdp.send(
      'Runtime.evaluate',
      {
        expression: `(async () => { ${expression} })()`,
        awaitPromise: true,
        returnByValue: true,
      },
      sessionId,
    );
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Evaluation failed');
    }
    return res.result?.value;
  }

  async function waitFor(label, predicateExpr, timeoutMs = 45_000, intervalMs = 200) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        const value = await evaluate(`return (${predicateExpr});`);
        if (value) return value;
      } catch (err) {
        lastError = err;
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}` + (lastError ? ` (${lastError.message})` : ''));
  }

  async function navigate(url) {
    await cdp.send('Page.navigate', { url }, sessionId);
  }

  async function reload() {
    const token = `reload-${Date.now()}-${Math.random()}`;
    await evaluate(`window.__gdReloadToken = ${JSON.stringify(token)};`);
    const loadFired = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error('Timed out waiting for Page.loadEventFired'));
      }, 30_000);
      const off = cdp.on(sessionId, 'Page.loadEventFired', () => {
        clearTimeout(timer);
        off();
        resolve();
      });
    });
    await cdp.send('Page.reload', { ignoreCache: true }, sessionId);
    await loadFired;
    await waitFor('fresh reload context', `window.__gdReloadToken !== ${JSON.stringify(token)}`, 15_000);
  }

  async function waitForEditorReady(expectedPostId = null) {
    const postCheck =
      expectedPostId !== null
        ? `&& Number(window.gutendocsEditorState?.postId) === ${Number(expectedPostId)} && Number(window.wp.data.select('core/editor')?.getCurrentPostId?.()) === ${Number(expectedPostId)}`
        : '';
    await waitFor(
      'Gutenberg editor ready',
      `window.location.pathname.includes('/wp-admin/post.php')
        && typeof window.wp !== 'undefined'
        && Boolean(window.wp.blocks)
        && Boolean(window.wp.data)
        && typeof window.gutendocsEditorState !== 'undefined'
        ${postCheck}
        && Boolean(window.wp.data.select('core/block-editor'))`,
      60_000,
    );
    await evaluate(`
      const s = window.wp.data.select('core/edit-post');
      const d = window.wp.data.dispatch('core/edit-post');
      if (s?.isFeatureActive?.('welcomeGuide') && d?.toggleFeature) d.toggleFeature('welcomeGuide');
    `);
  }

  return {
    pageErrors,
    consoleErrors,
    requests,
    responses,
    evaluate,
    waitFor,
    navigate,
    reload,
    waitForEditorReady,
    close: cleanupTarget,
  };
}

function startStaticServer(rootDir) {
  const mimeByExt = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.json': 'application/json; charset=utf-8',
  };
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      let target = path.join(rootDir, urlPath.replace(/^\/+/, ''));
      if (urlPath.endsWith('/') || !path.extname(target)) {
        target = path.join(target, 'index.html');
      }
      if (urlPath === '/favicon.ico' && !existsSync(target)) {
        res.writeHead(204);
        res.end();
        return;
      }
      if (!target.startsWith(rootDir) || !existsSync(target)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(target).toLowerCase();
      res.writeHead(200, { 'Content-Type': mimeByExt[ext] || 'application/octet-stream' });
      res.end(readFileSync(target));
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        origin: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function textOf(node) {
  if (node.nodeName === '#text') return node.value;
  return (node.childNodes ?? []).map(textOf).join('');
}

function collectPageCss(distDir, pageRel, htmlAst) {
  const pageDir = path.dirname(path.join(distDir, ...pageRel.split('/')));
  const inlineStyles = findElements(htmlAst, (n) => n.tagName === 'style').map(textOf).join('\n');
  const linkedCss = findElements(
    htmlAst,
    (n) => n.tagName === 'link' && getAttr(n, 'rel') === 'stylesheet' && hasAttr(n, 'href'),
  )
    .map((n) => getAttr(n, 'href'))
    .filter((href) => href && !/^https?:/i.test(href))
    .map((href) => {
      const target = path.resolve(pageDir, href);
      return existsSync(target) ? readFileSync(target, 'utf8') : '';
    })
    .join('\n');
  return inlineStyles + '\n' + linkedCss;
}

function countCssOccurrences(distDir, pageRel, htmlAst, needle) {
  const combinedCss = collectPageCss(distDir, pageRel, htmlAst);
  let count = 0;
  let firstIndex = -1;
  let fromIndex = 0;
  while (true) {
    const idx = combinedCss.indexOf(needle, fromIndex);
    if (idx === -1) break;
    if (firstIndex === -1) firstIndex = idx;
    count += 1;
    fromIndex = idx + needle.length;
  }
  return { count, firstIndex, combinedCss };
}

function assertUniqueStyleLoad(requests, relPath) {
  const matches = requests.filter((r) => r.url.includes(`/gutendocs-blocks/${relPath}`));
  assert.ok(matches.length >= 1, `expected ${relPath} loaded in editor`);
  const uniqueFrames = new Set(matches.map((r) => r.frameId));
  assert.equal(
    matches.length,
    uniqueFrames.size,
    `expected ${relPath} loaded at most once per editor frame, got ${JSON.stringify(matches)}`,
  );
}

function writeFile(root, rel, content) {
  const abs = path.join(root, ...rel.split('/'));
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

function createProjectFixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd35-browser-'));
  writeFile(dir, 'gutendocs.json', JSON.stringify({ version: 1, title: 'GD-35 Custom Blocks' }, null, 2));

  // 1. Minimal one-file mapped block (zero $schema, zero asset fields, zero gutendocs.json, zero PHP)
  writeFile(
    dir,
    'blocks/hint/block.json',
    JSON.stringify(
      {
        apiVersion: 3,
        name: 'demo/hint',
        title: 'Hint',
        category: 'design',
        attributes: {
          title: { type: 'string', default: '' },
          tone: { type: 'string' },
        },
        gutendocs: {
          version: 1,
          directive: 'hint',
          render: {
            tag: 'aside',
            className: 'demo-hint',
            text: { tag: 'strong', attribute: 'title' },
            data: { level: 'tone' },
          },
        },
      },
      null,
      2,
    ),
  );
  writeFile(
    dir,
    'blocks/hint/editor.js',
    `(() => {
  const { createElement: h } = wp.element;
  const { InnerBlocks, useBlockProps } = wp.blockEditor;
  wp.blocks.registerBlockType('demo/hint', {
    edit: (props) => h(
      'aside',
      useBlockProps({ className: 'demo-hint' }),
      h('strong', null, props.attributes.title || ''),
      h(InnerBlocks)
    ),
    save: () => h(InnerBlocks.Content),
  });
})();\n`,
  );
  writeFile(
    dir,
    'blocks/hint/style.css',
    '.demo-hint { border-left: 4px solid rgb(18, 92, 160); padding: 12px; }\n.demo-hint[data-open="true"] { border-left-color: rgb(200, 60, 20); }\n',
  );
  writeFile(
    dir,
    'blocks/hint/view.js',
    `document.querySelectorAll('.demo-hint').forEach((node) => {
  node.dataset.gdHintLoaded = String((Number(node.dataset.gdHintLoaded || '0')) + 1);
  node.addEventListener('click', () => {
    const next = node.dataset.open !== 'true';
    node.dataset.open = String(next);
    node.dataset.clicks = String(Number(node.dataset.clicks || '0') + 1);
  });
});\n`,
  );

  // 2. Block with nested multi-asset arrays and explicit viewScript: [] opt-out (sentinel view.js on disk)
  writeFile(
    dir,
    'blocks/multi/block.json',
    JSON.stringify(
      {
        apiVersion: 3,
        name: 'demo/multi',
        title: 'Multi',
        category: 'design',
        editorScript: ['file:./js/helpers.js', 'file:./js/edit.js'],
        style: ['file:./css/base.css', 'file:./css/theme.css'],
        viewScript: [],
        gutendocs: {
          version: 1,
          directive: 'multi',
          render: { tag: 'section', className: 'demo-multi' },
        },
      },
      null,
      2,
    ),
  );
  writeFile(
    dir,
    'blocks/multi/js/helpers.js',
    `window.__gdMultiOrder = (window.__gdMultiOrder || []).concat('helpers');\n`,
  );
  writeFile(
    dir,
    'blocks/multi/js/edit.js',
    `window.__gdMultiOrder = (window.__gdMultiOrder || []).concat('edit');
wp.blocks.registerBlockType('demo/multi', {
  edit: () => wp.element.createElement('section', wp.blockEditor.useBlockProps({ className: 'demo-multi' }), wp.element.createElement(wp.blockEditor.InnerBlocks)),
  save: () => wp.element.createElement(wp.blockEditor.InnerBlocks.Content),
});\n`,
  );
  writeFile(dir, 'blocks/multi/css/base.css', '.demo-multi { padding-top: 9px; }\n');
  writeFile(dir, 'blocks/multi/css/theme.css', '.demo-multi { padding-bottom: 13px; }\n');
  writeFile(dir, 'blocks/multi/view.js', 'window.__GD_MULTI_OPTOUT_SENTINEL__ = true;\n');

  // 3. Block with auto-discovered editor.js + view.js and explicit style: [] opt-out (sentinel style.css on disk)
  writeFile(
    dir,
    'blocks/nostyle/block.json',
    JSON.stringify(
      {
        apiVersion: 3,
        name: 'demo/nostyle',
        title: 'No Style',
        category: 'design',
        style: [],
        gutendocs: {
          version: 1,
          directive: 'nostyle',
          render: { tag: 'div', className: 'demo-nostyle' },
        },
      },
      null,
      2,
    ),
  );
  writeFile(
    dir,
    'blocks/nostyle/editor.js',
    `wp.blocks.registerBlockType('demo/nostyle', {
  edit: () => wp.element.createElement('div', wp.blockEditor.useBlockProps({ className: 'demo-nostyle' }), wp.element.createElement(wp.blockEditor.InnerBlocks)),
  save: () => wp.element.createElement(wp.blockEditor.InnerBlocks.Content),
});\n`,
  );
  writeFile(dir, 'blocks/nostyle/style.css', '.demo-nostyle-sentinel { color: rgb(250, 0, 250); }\n');
  writeFile(dir, 'blocks/nostyle/view.js', 'document.documentElement.dataset.gdNoStyleView = "1";\n');

  // 4. Markup-only one-file block (zero gutendocs key, zero gutendocs.json, auto-discovered editor.js + style.css)
  writeFile(
    dir,
    'blocks/markup-card/block.json',
    JSON.stringify(
      {
        apiVersion: 3,
        name: 'demo/markup-card',
        title: 'Markup Card',
        category: 'design',
        attributes: { label: { type: 'string', default: 'Card' } },
      },
      null,
      2,
    ),
  );
  writeFile(
    dir,
    'blocks/markup-card/editor.js',
    `(() => {
  const { createElement: h } = wp.element;
  const { useBlockProps } = wp.blockEditor;
  wp.blocks.registerBlockType('demo/markup-card', {
    edit: (props) => h('div', useBlockProps({ className: 'demo-markup-card' }), props.attributes.label),
    save: (props) => h('div', useBlockProps.save({ className: 'demo-markup-card' }), props.attributes.label),
  });
})();\n`,
  );
  writeFile(dir, 'blocks/markup-card/style.css', '.demo-markup-card { padding-left: 17px; }\n');
  writeFile(
    dir,
    'blocks/markup-card/view.js',
    `document.querySelectorAll('.demo-markup-card').forEach((node) => {
  node.dataset.gdMarkupLoaded = String(Number(node.dataset.gdMarkupLoaded || '0') + 1);
  node.addEventListener('click', () => {
    node.dataset.clicked = 'true';
    node.dataset.clicks = String(Number(node.dataset.clicks || '0') + 1);
  });
});\n`,
  );

  // 5. Markup-only one-file block with explicit relative assets (zero gutendocs key, zero gutendocs.json)
  writeFile(
    dir,
    'blocks/markup-explicit/block.json',
    JSON.stringify(
      {
        apiVersion: 3,
        name: 'demo/markup-explicit',
        title: 'Markup Explicit',
        category: 'design',
        attributes: { badge: { type: 'string', default: 'Explicit' } },
        editorScript: 'file:./js/edit.js',
        style: 'file:./css/card.css',
        viewScript: 'file:./js/front.js',
      },
      null,
      2,
    ),
  );
  writeFile(
    dir,
    'blocks/markup-explicit/js/edit.js',
    `(() => {
  const { createElement: h } = wp.element;
  const { useBlockProps } = wp.blockEditor;
  wp.blocks.registerBlockType('demo/markup-explicit', {
    edit: (props) => h('div', useBlockProps({ className: 'demo-markup-explicit' }), props.attributes.badge),
    save: (props) => h('div', useBlockProps.save({ className: 'demo-markup-explicit' }), props.attributes.badge),
  });
})();\n`,
  );
  writeFile(dir, 'blocks/markup-explicit/css/card.css', '.demo-markup-explicit { padding-right: 19px; }\n');
  writeFile(
    dir,
    'blocks/markup-explicit/js/front.js',
    `document.querySelectorAll('.demo-markup-explicit').forEach((node) => {
  node.dataset.gdMarkupExplicitLoaded = String(Number(node.dataset.gdMarkupExplicitLoaded || '0') + 1);
  node.addEventListener('click', () => {
    node.dataset.clicked = 'true';
    node.dataset.clicks = String(Number(node.dataset.clicks || '0') + 1);
  });
});\n`,
  );

  // Separate docs per test case so shared edit session stays clean and fast.
  writeFile(
    dir,
    'docs/pages/index.md',
    [
      '---',
      'title: One-File Hint',
      '---',
      '',
      '## Untouched Reference',
      '',
      '| Key | Value |',
      '| :--- | :--- |',
      '| Keep | Byte-for-byte |',
      '',
      '```json',
      '{ "untouched": true }',
      '```',
      '',
    ].join('\n'),
  );
  writeFile(
    dir,
    'docs/pages/overrides.md',
    [
      '---',
      'title: Overrides and Opt-Outs',
      '---',
      '',
      ':::multi',
      'Multi asset block body.',
      ':::',
      '',
      ':::nostyle',
      'Opted out style block body.',
      ':::',
      '',
    ].join('\n'),
  );
  writeFile(
    dir,
    'docs/pages/markup-only.md',
    ['---', 'title: Markup Only', '---', '', 'Initial markup-only page.', ''].join('\n'),
  );
  return dir;
}

const CHROME_BINARY = findChromiumBinary();
const SKIP_REASON =
  process.env.GUTENDOCS_SKIP_LIVE_PLAYGROUND === '1'
    ? 'GUTENDOCS_SKIP_LIVE_PLAYGROUND=1'
    : !CHROME_BINARY && !process.env.CI
      ? 'No headless Chromium binary found (set GUTENDOCS_CHROME_PATH to enable)'
      : false;

describe(
  'GD-35 Chromium E2E: one-file mapped block, auto-discovered assets, overrides, opt-outs, and markup-only regression',
  { concurrency: false, skip: SKIP_REASON },
  () => {
    let projectDir = null;
    let session = null;
    let gateway = null;
    let browser = null;

    before(
      async () => {
        assert.ok(CHROME_BINARY, 'Chromium binary is required in CI');
        projectDir = createProjectFixture();
        const config = loadConfig(projectDir);
        session = await startPlaygroundSession({ config, mode: 'edit', includeDrafts: true });
        gateway = await startEditGateway({ session, host: '0.0.0.0', port: 0 });
        browser = await launchHeadlessChromium(CHROME_BINARY);
      },
      { timeout: 120_000 },
    );

    after(
      async () => {
        if (browser) await browser.close().catch(() => {});
        if (gateway) await gateway.stop().catch(() => {});
        if (session) await session.stop().catch(() => {});
        if (projectDir) rmSync(projectDir, { recursive: true, force: true });
      },
      { timeout: 30_000 },
    );

    it(
      'one-file mapped block in editor: insert visually, save clean directive preserving untouched Markdown byte-for-byte, edit externally, and reopen without recovery',
      { timeout: 120_000 },
      async () => {
        const indexMdPath = path.join(projectDir, 'docs', 'pages', 'index.md');
        const originalBuf = readFileSync(indexMdPath);
        const postId = session.keyToPostId['pages/index'];
        const page = await openBrowserPage(browser.cdp);

        try {
          const launch = gateway.issueLaunchUrl(gateway.localOrigin);
          await page.navigate(launch.url);
          await page.waitForEditorReady(postId);
          // Measure strictly the authenticated editor load without counting Chromium's pre-auth /favicon.ico probe.
          page.requests.length = 0;
          page.responses.length = 0;
          await page.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${postId}&action=edit`);
          await page.waitForEditorReady(postId);

          assert.deepEqual(page.pageErrors, []);
          assert.deepEqual(page.consoleErrors, []);
          assert.deepEqual(
            page.responses.filter((r) => r.status >= 400),
            [],
          );

          // Each active block asset loads once in the editor (and view.js must not load in the editor).
          const hintEdLoads = page.requests.filter((r) => r.url.includes('/gutendocs-blocks/hint/editor.js'));
          assert.equal(hintEdLoads.length, 1, `expected editor.js loaded once, got ${hintEdLoads.length}`);
          assert.equal(
            page.requests.filter((r) => r.url.includes('/gutendocs-blocks/hint/view.js')).length,
            0,
            'expected hint/view.js not loaded in the editor',
          );
          assertUniqueStyleLoad(page.requests, 'hint/style.css');

          // Visually insert demo/hint with attributes and a nested paragraph InnerBlock, then save.
          await page.evaluate(`
            const registered = window.wp.blocks.getBlockTypes().map((b) => b.name);
            if (!registered.includes('demo/hint')) throw new Error('demo/hint not registered');
            const block = window.wp.blocks.createBlock(
              'demo/hint',
              { title: 'Initial Hint', tone: 'info' },
              [window.wp.blocks.createBlock('core/paragraph', { content: 'Nested editor paragraph.' })]
            );
            window.wp.data.dispatch('core/block-editor').insertBlocks(block);
            window.wp.data.dispatch('core/editor').savePost();
          `);
          await page.waitFor(
            'hint block saved',
            `!window.wp.data.select('core/editor').isSavingPost() && !window.wp.data.select('core/editor').isEditedPostDirty()`,
            30_000,
          );

          const savedBuf = readFileSync(indexMdPath);
          const savedMd = savedBuf.toString('utf8');
          assert.match(savedMd, /:::hint \{"title":"Initial Hint","tone":"info"\}/);
          assert.match(savedMd, /Nested editor paragraph\./);
          assert.doesNotMatch(savedMd, /<aside|wp-block-demo-hint/);
          assert.equal(
            Buffer.compare(savedBuf.subarray(0, originalBuf.length), originalBuf),
            0,
            'untouched Markdown prefix must remain byte-for-byte identical',
          );

          // Externally edit the Markdown directive and reload without block recovery.
          const editedMd = savedMd
            .replace('"title":"Initial Hint","tone":"info"', '"title":"Edited Hint","tone":"tip"')
            .replace('Nested editor paragraph.', 'Nested edited paragraph.');
          writeFileSync(indexMdPath, editedMd, 'utf8');

          page.responses.length = 0;
          await page.reload();
          await page.waitForEditorReady(postId);
          assert.deepEqual(page.pageErrors, []);
          assert.deepEqual(page.consoleErrors, []);
          assert.deepEqual(
            page.responses.filter((r) => r.status >= 400),
            [],
          );

          const reopened = await page.evaluate(`
            const list = [];
            function walk(blocks) {
              for (const b of blocks) {
                list.push({ name: b.name, isValid: b.isValid, attributes: b.attributes });
                if (b.innerBlocks?.length) walk(b.innerBlocks);
              }
            }
            walk(window.wp.data.select('core/block-editor').getBlocks());
            const paraBlock = list.find(
              (b) => b.name === 'core/paragraph' && String(b.attributes?.content ?? '').includes('Nested edited'),
            );
            return {
              missingCount: list.filter((b) => b.name === 'core/missing').length,
              invalidCount: list.filter((b) => b.isValid === false).length,
              hint: list.find((b) => b.name === 'demo/hint')?.attributes ?? null,
              para: paraBlock ? String(paraBlock.attributes?.content ?? '') : null,
            };
          `);
          assert.equal(reopened.missingCount, 0);
          assert.equal(reopened.invalidCount, 0);
          assert.deepEqual(reopened.hint, { title: 'Edited Hint', tone: 'tip' });
          assert.equal(reopened.para, 'Nested edited paragraph.');
        } finally {
          await page.close();
        }
      },
    );

    it(
      'custom nested multi-asset arrays load once in declaration order and [] opt-outs load zero sentinel assets in editor',
      { timeout: 120_000 },
      async () => {
        const postId = session.keyToPostId['pages/overrides'];
        const page = await openBrowserPage(browser.cdp);
        try {
          const launch = gateway.issueLaunchUrl(gateway.localOrigin);
          await page.navigate(launch.url);
          await page.waitForEditorReady();
          // Measure strictly the single navigation to pages/overrides without counting the login landing page.
          page.requests.length = 0;
          page.responses.length = 0;
          await page.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${postId}&action=edit`);
          await page.waitForEditorReady(postId);

          assert.deepEqual(page.pageErrors, []);
          assert.deepEqual(page.consoleErrors, []);
          assert.deepEqual(
            page.responses.filter((r) => r.status >= 400),
            [],
          );

          const order = await page.evaluate(`return window.__gdMultiOrder;`);
          assert.deepEqual(order, ['helpers', 'edit']);

          for (const rel of ['multi/js/helpers.js', 'multi/js/edit.js', 'nostyle/editor.js']) {
            const matches = page.requests.filter((r) => r.url.includes(`/gutendocs-blocks/${rel}`));
            assert.equal(matches.length, 1, `expected ${rel} loaded once in editor, got ${matches.length}`);
          }
          for (const rel of ['multi/css/base.css', 'multi/css/theme.css']) {
            assertUniqueStyleLoad(page.requests, rel);
          }
          assert.equal(page.requests.filter((r) => r.url.includes('/gutendocs-blocks/multi/view.js')).length, 0);
          assert.equal(page.requests.filter((r) => r.url.includes('/gutendocs-blocks/nostyle/style.css')).length, 0);
        } finally {
          await page.close();
        }
      },
    );

    it(
      'markup-only one-file blocks (auto-discovered and explicit assets) insert, save, and reopen without recovery in editor',
      { timeout: 120_000 },
      async () => {
        const postId = session.keyToPostId['pages/markup-only'];
        const page = await openBrowserPage(browser.cdp);
        try {
          const launch = gateway.issueLaunchUrl(gateway.localOrigin);
          await page.navigate(launch.url);
          await page.waitForEditorReady();
          page.responses.length = 0;
          await page.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${postId}&action=edit`);
          await page.waitForEditorReady(postId);
          assert.deepEqual(
            page.responses.filter((r) => r.status >= 400),
            [],
          );

          await page.evaluate(`
            const autoCard = window.wp.blocks.createBlock('demo/markup-card', { label: 'Pure Markup' });
            const explicitCard = window.wp.blocks.createBlock('demo/markup-explicit', { badge: 'Explicit Markup' });
            window.wp.data.dispatch('core/block-editor').insertBlocks([autoCard, explicitCard]);
            window.wp.data.dispatch('core/editor').savePost();
          `);
          await page.waitFor(
            'markup-only blocks saved',
            `!window.wp.data.select('core/editor').isSavingPost() && !window.wp.data.select('core/editor').isEditedPostDirty()`,
            30_000,
          );
          page.responses.length = 0;
          await page.reload();
          await page.waitForEditorReady(postId);

          const status = await page.evaluate(`
            const all = window.wp.data.select('core/block-editor').getBlocks();
            return {
              missing: all.filter((b) => b.name === 'core/missing').length,
              invalid: all.filter((b) => b.isValid === false).length,
              card: all.find((b) => b.name === 'demo/markup-card')?.attributes ?? null,
              explicit: all.find((b) => b.name === 'demo/markup-explicit')?.attributes ?? null,
            };
          `);
          assert.equal(status.missing, 0);
          assert.equal(status.invalid, 0);
          assert.deepEqual(status.card, { label: 'Pure Markup' });
          assert.deepEqual(status.explicit, { badge: 'Explicit Markup' });
          assert.deepEqual(page.pageErrors, []);
          assert.deepEqual(page.consoleErrors, []);
          assert.deepEqual(
            page.responses.filter((r) => r.status >= 400),
            [],
          );
        } finally {
          await page.close();
        }
      },
    );

    it(
      'static build and Chromium verification of one-file mapped block, multi-asset overrides, [] opt-outs, and markup-only blocks',
      { timeout: 120_000 },
      async () => {
        // Standalone --only retry safety: seed pages only if the preceding editor cases did not run.
        const indexMdPath = path.join(projectDir, 'docs', 'pages', 'index.md');
        const indexMd = readFileSync(indexMdPath, 'utf8');
        if (!indexMd.includes(':::hint')) {
          writeFileSync(
            indexMdPath,
            `${indexMd}\n:::hint {"title":"Edited Hint","tone":"tip"}\nNested edited paragraph.\n:::\n`,
            'utf8',
          );
        }
        const markupMdPath = path.join(projectDir, 'docs', 'pages', 'markup-only.md');
        const markupMd = readFileSync(markupMdPath, 'utf8');
        if (!markupMd.includes('wp:demo/markup-card')) {
          writeFileSync(
            markupMdPath,
            `${markupMd}\n<!-- wp:demo/markup-card {"label":"Pure Markup"} -->\n<div class="wp-block-demo-markup-card demo-markup-card">Pure Markup</div>\n<!-- /wp:demo/markup-card -->\n\n<!-- wp:demo/markup-explicit {"badge":"Explicit Markup"} -->\n<div class="wp-block-demo-markup-explicit demo-markup-explicit">Explicit Markup</div>\n<!-- /wp:demo/markup-explicit -->\n`,
            'utf8',
          );
        }

        const config = loadConfig(projectDir);
        const summary = await runBuild({ config, stdout: null, stderr: null });
        assert.deepEqual(summary.warnings, []);

        // 1. Verify dist/index.html (demo/hint)
        const distHtml = readFileSync(path.join(config.paths.output, 'index.html'), 'utf8');
        const ast = parse5.parse(distHtml);
        const asides = findElements(ast, (n) => n.tagName === 'aside' && getAttr(n, 'class') === 'wp-block-demo-hint demo-hint');
        assert.equal(asides.length, 1);
        assert.equal(getAttr(asides[0], 'data-level'), 'tip');
        const strongs = findElements(asides[0], (n) => n.tagName === 'strong');
        assert.equal(strongs.length, 1, `expected single <strong> inside aside: ${parse5.serialize(asides[0])}`);
        assert.equal(textOf(strongs[0]), 'Edited Hint');
        const paragraphs = findElements(asides[0], (n) => n.tagName === 'p');
        assert.equal(paragraphs.length, 1, `expected single <p> inside aside: ${parse5.serialize(asides[0])}`);
        assert.equal(textOf(paragraphs[0]), 'Nested edited paragraph.');

        const hintStyleMatch = countCssOccurrences(
          config.paths.output,
          'index.html',
          ast,
          'border-left: 4px solid rgb(18, 92, 160)',
        );
        assert.equal(hintStyleMatch.count, 1, `expected hint/style.css emitted once, got ${hintStyleMatch.count}`);

        const scriptSrcs = findElements(ast, (n) => n.tagName === 'script' && hasAttr(n, 'src'))
          .map((n) => getAttr(n, 'src'))
          .filter((src) => src && existsSync(path.resolve(config.paths.output, src)) && readFileSync(path.resolve(config.paths.output, src), 'utf8').includes('gdHintLoaded'));
        assert.equal(scriptSrcs.length, 1, `expected view.js emitted once, got ${JSON.stringify(scriptSrcs)}`);

        // 2. Verify dist/overrides/index.html (demo/multi + demo/nostyle)
        const overridesHtmlPath = path.join(config.paths.output, 'overrides', 'index.html');
        const pageHtml = readFileSync(overridesHtmlPath, 'utf8');
        const pageAst = parse5.parse(pageHtml);
        const baseCss = countCssOccurrences(config.paths.output, 'overrides/index.html', pageAst, 'padding-top: 9px');
        const themeCss = countCssOccurrences(config.paths.output, 'overrides/index.html', pageAst, 'padding-bottom: 13px');
        assert.equal(baseCss.count, 1, `expected multi/css/base.css emitted once, got ${baseCss.count}`);
        assert.equal(themeCss.count, 1, `expected multi/css/theme.css emitted once, got ${themeCss.count}`);
        assert.ok(
          baseCss.firstIndex < themeCss.firstIndex,
          `expected base.css before theme.css in overrides/index.html (${baseCss.firstIndex} vs ${themeCss.firstIndex})`,
        );
        assert.doesNotMatch(pageHtml, /__GD_MULTI_OPTOUT_SENTINEL__/);
        assert.doesNotMatch(pageHtml, /demo-nostyle-sentinel/);

        const overridesPageDir = path.dirname(overridesHtmlPath);
        const overrideScripts = findElements(pageAst, (n) => n.tagName === 'script' && hasAttr(n, 'src'))
          .map((n) => getAttr(n, 'src'))
          .filter((src) => src && !/^https?:/i.test(src))
          .map((src) => path.resolve(overridesPageDir, src))
          .filter((full) => existsSync(full));
        const noStyleViewRefs = overrideScripts.filter((full) =>
          readFileSync(full, 'utf8').includes('gdNoStyleView'),
        );
        const multiOptOutRefs = overrideScripts.filter((full) =>
          readFileSync(full, 'utf8').includes('__GD_MULTI_OPTOUT_SENTINEL__'),
        );
        assert.equal(
          noStyleViewRefs.length,
          1,
          `expected overrides/index.html to reference nostyle/view.js once, got ${JSON.stringify(noStyleViewRefs)}`,
        );
        assert.deepEqual(multiOptOutRefs, [], 'overrides/index.html must not reference opted-out multi/view.js');

        const assetsDir = path.join(config.paths.output, 'assets');
        let sawNoStyleView = false;
        if (existsSync(assetsDir)) {
          for (const name of readdirSync(assetsDir)) {
            const full = path.join(assetsDir, name);
            if (!statSync(full).isFile()) continue;
            const body = readFileSync(full, 'utf8');
            if (body.includes('gdNoStyleView')) sawNoStyleView = true;
            assert.doesNotMatch(body, /__GD_MULTI_OPTOUT_SENTINEL__/, `${name} leaked opted-out view.js`);
            assert.doesNotMatch(body, /demo-nostyle-sentinel/, `${name} leaked opted-out style.css`);
          }
        }
        assert.equal(sawNoStyleView, true, 'expected auto-discovered nostyle/view.js in built assets');

        // 3. Verify dist/markup-only/index.html (demo/markup-card + demo/markup-explicit)
        const html = readFileSync(path.join(config.paths.output, 'markup-only', 'index.html'), 'utf8');
        const markupAst = parse5.parse(html);
        assert.match(html, /class="wp-block-demo-markup-card demo-markup-card">Pure Markup<\/div>/);
        assert.match(html, /class="wp-block-demo-markup-explicit demo-markup-explicit">Explicit Markup<\/div>/);
        assert.equal(
          countCssOccurrences(config.paths.output, 'markup-only/index.html', markupAst, 'padding-left: 17px').count,
          1,
        );
        assert.equal(
          countCssOccurrences(config.paths.output, 'markup-only/index.html', markupAst, 'padding-right: 19px').count,
          1,
        );

        // 4. Single static server + Chromium verification of hint and markup-only pages.
        const staticServer = await startStaticServer(config.paths.output);
        try {
          const hintPage = await openBrowserPage(browser.cdp);
          try {
            await hintPage.navigate(`${staticServer.origin}/`);
            await hintPage.waitFor('hint hydrated', `Boolean(document.querySelector('.demo-hint')?.dataset?.gdHintLoaded)`, 15_000);
            const hintResult = await hintPage.evaluate(`
              const el = document.querySelector('.demo-hint');
              const beforeBorder = getComputedStyle(el).borderLeftColor;
              el.click();
              const afterBorder = getComputedStyle(el).borderLeftColor;
              return {
                loadedCount: el.dataset.gdHintLoaded,
                open: el.dataset.open,
                clicks: el.dataset.clicks,
                beforeBorder,
                afterBorder,
              };
            `);
            assert.equal(hintResult.loadedCount, '1');
            assert.equal(hintResult.open, 'true');
            assert.equal(hintResult.clicks, '1');
            assert.equal(hintResult.beforeBorder, 'rgb(18, 92, 160)');
            assert.equal(hintResult.afterBorder, 'rgb(200, 60, 20)');
            assert.deepEqual(hintPage.pageErrors, []);
            assert.deepEqual(hintPage.consoleErrors, []);
            assert.deepEqual(
              hintPage.responses.filter((r) => r.status >= 400),
              [],
            );
          } finally {
            await hintPage.close();
          }

          const markupPage = await openBrowserPage(browser.cdp);
          try {
            await markupPage.navigate(`${staticServer.origin}/markup-only/`);
            await markupPage.waitFor(
              'markup-only blocks hydrated',
              `Boolean(document.querySelector('.demo-markup-card')?.dataset?.gdMarkupLoaded)
                && Boolean(document.querySelector('.demo-markup-explicit')?.dataset?.gdMarkupExplicitLoaded)`,
              15_000,
            );
            const markupResult = await markupPage.evaluate(`
              const autoEl = document.querySelector('.demo-markup-card');
              const explicitEl = document.querySelector('.demo-markup-explicit');
              const autoPaddingLeft = getComputedStyle(autoEl).paddingLeft;
              const explicitPaddingRight = getComputedStyle(explicitEl).paddingRight;
              autoEl.click();
              explicitEl.click();
              return {
                autoLoaded: autoEl.dataset.gdMarkupLoaded,
                autoClicked: autoEl.dataset.clicked,
                autoClicks: autoEl.dataset.clicks,
                autoPaddingLeft,
                explicitLoaded: explicitEl.dataset.gdMarkupExplicitLoaded,
                explicitClicked: explicitEl.dataset.clicked,
                explicitClicks: explicitEl.dataset.clicks,
                explicitPaddingRight,
              };
            `);
            assert.equal(markupResult.autoLoaded, '1');
            assert.equal(markupResult.autoClicked, 'true');
            assert.equal(markupResult.autoClicks, '1');
            assert.equal(markupResult.autoPaddingLeft, '17px');
            assert.equal(markupResult.explicitLoaded, '1');
            assert.equal(markupResult.explicitClicked, 'true');
            assert.equal(markupResult.explicitClicks, '1');
            assert.equal(markupResult.explicitPaddingRight, '19px');
            assert.deepEqual(markupPage.pageErrors, []);
            assert.deepEqual(markupPage.consoleErrors, []);
            assert.deepEqual(
              markupPage.responses.filter((r) => r.status >= 400),
              [],
            );
          } finally {
            await markupPage.close();
          }
        } finally {
          await staticServer.close();
        }
      },
    );
  },
);
