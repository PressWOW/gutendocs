import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { discoverBlocks } from '../../src/blocks/index.js';
import { loadConfig } from '../../src/config/index.js';
import { runBuild } from '../../src/build/index.js';
import {
  DocumentStore,
  isBaselineDisabled,
  loadContentAdapter,
  startEditGateway,
  startPlaygroundSession,
} from '../../src/playground/index.js';

const EDITOR_REFRESH_WAIT_MS = 10_000;
const SETUP_TIMEOUT_MS = 120_000;
const TEARDOWN_TIMEOUT_MS = 30_000;
const SCENARIO_TIMEOUT_MS = 180_000;

const BUILTIN_BLOCK_NAMES = [
  'gutendocs/callout',
  'gutendocs/tabs',
  'gutendocs/tab',
  'gutendocs/code',
  'gutendocs/steps',
  'gutendocs/cards',
  'gutendocs/card',
  'gutendocs/since',
];

const TINY_PNG_A = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const TINY_PNG_B = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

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
    if (this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP closed for ${method}`));
    }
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

async function launchChromium(binaryPath) {
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd29-chrome-'));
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
    const stderr = [];
    const wsUrl = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Chrome DevTools timeout:\n${stderr.join('')}`)), 20_000);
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
  const pages = new Set();

  async function newPage() {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const unsubs = [];
    const pageErrors = [];
    const consoleErrors = [];
    const requests = [];
    const responses = [];
    const blockedLoopbackRequests = [];

    unsubs.push(cdp.on(sessionId, 'Runtime.exceptionThrown', (p) => {
      pageErrors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'Uncaught exception');
    }));
    unsubs.push(cdp.on(sessionId, 'Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') {
        consoleErrors.push((p.args || []).map((a) => a.value ?? a.description ?? '').join(' '));
      }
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

    async function evaluate(expression) {
      const res = await cdp.send('Runtime.evaluate', {
        expression: `(async () => { ${expression} })()`,
        awaitPromise: true,
        returnByValue: true,
      }, sessionId, 30_000);
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS error');
      }
      return res.result?.value;
    }

    async function navigate(url) {
      await cdp.send('Page.navigate', { url }, sessionId);
    }

    async function waitFor(label, predicate, timeoutMs = 20_000, pollMs = 150) {
      const deadline = Date.now() + timeoutMs;
      let lastErr = null;
      while (Date.now() < deadline) {
        try {
          if (await evaluate(`return Boolean(${predicate});`)) return;
          lastErr = null;
        } catch (err) {
          lastErr = err;
        }
        await new Promise((r) => setTimeout(r, pollMs));
      }
      let diag = '';
      try {
        diag = JSON.stringify(await evaluate(`
          const ed = window.wp?.data?.select('core/editor');
          const core = window.wp?.data?.select('core');
          const notices = window.wp?.data?.select('core/notices')?.getNotices?.() || [];
          const syncState = window.gutendocsEditorSync?.getState?.() || null;
          return {
            title: ed?.getEditedPostAttribute?.('title'),
            dirty: ed?.isEditedPostDirty?.(),
            hasEdits: syncState ? core?.hasEditsForEntityRecord?.('postType', syncState.postType, syncState.postId) : null,
            nonTransient: syncState ? core?.getEntityRecordNonTransientEdits?.('postType', syncState.postType, syncState.postId) : null,
            notices: notices.map((n) => ({ id: n.id, status: n.status, content: n.content })),
            syncState,
          };
        `));
      } catch {}
      throw new Error(`Timed out waiting for ${label}${lastErr ? ` (${lastErr.message})` : ''}${diag ? ` | diag=${diag}` : ''} | recentResponses=${JSON.stringify(responses.slice(-8))}`);
    }

    async function waitForEditorReady(timeoutMs = 60_000) {
      await waitFor(
        'Gutenberg editor ready',
        `typeof window.wp !== 'undefined'
          && typeof window.wp.data !== 'undefined'
          && typeof window.wp.blocks !== 'undefined'
          && window.wp.data.select('core/editor')?.getCurrentPost()?.id > 0
          && window.wp.data.select('core/block-editor')?.getBlocks()?.length >= 0`,
        timeoutMs,
      );
      await waitFor(
        'editor hydration settled',
        `typeof window.gutendocsEditorSync !== 'undefined'`,
        15_000,
      );
    }

    async function setOffline(offline) {
      await cdp.send('Network.emulateNetworkConditions', {
        offline: Boolean(offline),
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      }, sessionId);
    }

    async function close() {
      pages.delete(pageObj);
      for (const off of unsubs.splice(0)) off();
      await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    }

    const pageObj = {
      sessionId,
      pageErrors,
      consoleErrors,
      requests,
      responses,
      blockedLoopbackRequests,
      evaluate,
      navigate,
      waitFor,
      waitForEditorReady,
      setOffline,
      close,
    };
    pages.add(pageObj);
    return pageObj;
  }

  return {
    newPage,
    async close() {
      for (const p of [...pages]) await p.close();
      await cdp.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
    },
  };
}

async function authenticateBrowserContext(ctx, gateway, origin) {
  const authPage = await ctx.newPage();
  try {
    const { token } = gateway.issueLaunchUrl(origin);
    await authPage.navigate(`${origin}/_gutendocs/launch`);
    await authPage.waitFor(
      'launch page ready for session exchange',
      `document.readyState === 'complete' && location.origin === ${JSON.stringify(origin)}`,
      15_000,
    );
    const result = await authPage.evaluate(`
      const res = await fetch('/_gutendocs/session', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: ${JSON.stringify(token)} }),
      });
      const body = await res.json().catch(() => ({}));
      return { ok: res.ok, status: res.status, error: body.error || null };
    `);
    assert.equal(
      result.ok,
      true,
      `Session exchange on ${origin} failed (${result.status}): ${result.error || 'unknown error'}`,
    );
  } finally {
    await authPage.close();
  }
}

function createTestProject() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd29-e2e-'));
  writeFileSync(
    path.join(dir, 'gutendocs.json'),
    JSON.stringify(
      {
        version: 1,
        title: 'GD-29 Browser Docs',
        wordpress: 'latest',
        postTypes: {
          guides: { type: 'guide', label: 'Guides', hierarchical: true },
        },
      },
      null,
      2,
    ),
    'utf8',
  );

  mkdirSync(path.join(dir, 'docs', 'pages', 'assets'), { recursive: true });
  mkdirSync(path.join(dir, 'docs', 'posts'), { recursive: true });
  mkdirSync(path.join(dir, 'docs', 'guides'), { recursive: true });
  mkdirSync(path.join(dir, 'blocks', 'local-badge'), { recursive: true });

  // Project-local PHP-free lightweight block for GD-20 verification
  writeFileSync(
    path.join(dir, 'blocks', 'local-badge', 'block.json'),
    JSON.stringify(
      {
        apiVersion: 3,
        name: 'demo/local-badge',
        title: 'Local Badge',
        category: 'design',
        editorScript: 'file:./editor.js',
      },
      null,
      2,
    ),
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'blocks', 'local-badge', 'editor.js'),
    `(function(){ wp.blocks.registerBlockType('demo/local-badge', { edit: function(){ return wp.element.createElement('div', null, 'Local Badge'); }, save: function(){ return wp.element.createElement('div', null, 'Local Badge'); } }); })();\n`,
    'utf8',
  );

  writeFileSync(path.join(dir, 'docs', 'pages', 'assets', 'hero.png'), TINY_PNG_A);
  writeFileSync(path.join(dir, 'docs', 'pages', 'assets', 'journey-hero.png'), TINY_PNG_A);
  writeFileSync(path.join(dir, 'docs', 'pages', 'assets', 'journey-inline.png'), TINY_PNG_B);
  writeFileSync(path.join(dir, 'docs', 'pages', 'assets', 'two-tabs-inline.png'), TINY_PNG_B);

  // Scenario 1: first open (pages/index, posts/hello-post, guides/setup)
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'index.md'),
    [
      '---',
      'title: Initial Home',
      'order: 1',
      'featuredImage: ./assets/hero.png',
      '---',
      '',
      'Initial home paragraph.',
      '',
      '![Hero](./assets/hero.png)',
      '',
      ':::note[Initial Note]',
      'Initial callout content.',
      ':::',
      '',
      '## Untouched Preserved Section',
      '',
      'This **untouched** paragraph with `inline code` must survive visual saves and external edits byte-for-byte.',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'docs', 'posts', 'hello-post.md'),
    '---\ntitle: Initial Post\n---\n\nInitial post body.\n',
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'docs', 'guides', 'setup.md'),
    '---\ntitle: Initial Guide\n---\n\nInitial guide body.\n',
    'utf8',
  );

  // Scenario 2: continuous writer -> agent -> writer -> built HTML journey
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'journey.md'),
    [
      '---',
      'title: Journey Home',
      'order: 5',
      'featuredImage: ./assets/journey-hero.png',
      'seo:',
      '  title: Journey SEO Title',
      '---',
      '',
      'Loaded directly from disk for journey.',
      '',
      '![Journey Inline](./assets/journey-inline.png)',
      '',
      ':::tip[Journey Tip]',
      'Initial journey callout content.',
      ':::',
      '',
      '## Untouched Preserved Section',
      '',
      'This **untouched** paragraph with `inline code` must survive visual saves and external edits byte-for-byte.',
      '',
    ].join('\n'),
    'utf8',
  );

  // Scenario 3: two tabs conflict + bound overwrite
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'two-tabs.md'),
    [
      '---',
      'title: Two Tabs Initial',
      '---',
      '',
      'Two tabs baseline body.',
      '',
      '![Two Tabs Inline](./assets/two-tabs-inline.png)',
      '',
    ].join('\n'),
    'utf8',
  );

  // Scenario 4: autosaves (draft + published)
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'autosave-draft.md'),
    '---\ntitle: Autosave Draft Page\nstatus: draft\n---\n\nInitial draft body.\n',
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'autosave-pub.md'),
    '---\ntitle: Autosave Published Page\n---\n\nInitial published autosave body.\n',
    'utf8',
  );

  // Scenario 5: malformed Markdown recovery
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'malformed.md'),
    '---\ntitle: Malformed Target\n---\n\nValid baseline before syntax break.\n',
    'utf8',
  );

  // Scenario 6: external delete + locked rescue + recreate guard
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'delete-me.md'),
    '---\ntitle: Delete Target\n---\n\nWill be deleted externally.\n',
    'utf8',
  );

  // Scenario 7: core dirty fields (title, blocks, status, order, parent, slug)
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'dirty-core.md'),
    [
      '---',
      'title: Dirty Core Page',
      'order: 2',
      'featuredImage: ./assets/hero.png',
      'seo:',
      '  title: Initial Dirty SEO',
      '---',
      '',
      'Dirty core baseline body.',
      '',
      ':::note[Dirty Note]',
      'Initial dirty callout.',
      ':::',
      '',
    ].join('\n'),
    'utf8',
  );

  // Scenario 8: sidebar dirty fields + Document Path move + canvas iframe IME
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'dirty-sidebar.md'),
    [
      '---',
      'title: Dirty Sidebar Page',
      'order: 3',
      'featuredImage: ./assets/hero.png',
      'seo:',
      '  title: Initial Sidebar SEO',
      '---',
      '',
      'Dirty sidebar baseline body.',
      '',
      ':::note[Sidebar Note]',
      'Initial sidebar callout.',
      ':::',
      '',
    ].join('\n'),
    'utf8',
  );

  // Scenario 9: standalone external move + locked rescue
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'move-me.md'),
    '---\ntitle: Move Target\n---\n\nWill be moved externally.\n',
    'utf8',
  );

  // Scenario 10: offline disconnect recovery
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'offline-page.md'),
    '---\ntitle: Offline Target\n---\n\nOffline disconnect baseline body.\n',
    'utf8',
  );

  // Scenario 11: admin lists move source (disjoint from Scenario 9)
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'admin-list-move-src.md'),
    '---\ntitle: Admin Move Target\n---\n\nAdmin list move fixture.\n',
    'utf8',
  );

  // Scenario 13: network browser clean refresh + conflict 409
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'net-sync.md'),
    '---\ntitle: Network Sync Target\n---\n\nNetwork sync baseline body.\n',
    'utf8',
  );

  // Scenario 14: network browser external delete + locked rescue
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'net-delete.md'),
    '---\ntitle: Network Delete Target\n---\n\nWill be deleted on network test.\n',
    'utf8',
  );

  return dir;
}

function buildIsolatedJourneyProject(sourceProjectDir, journeyMdPath) {
  const buildDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd29-build-'));
  cpSync(path.join(sourceProjectDir, 'gutendocs.json'), path.join(buildDir, 'gutendocs.json'));
  cpSync(path.join(sourceProjectDir, 'blocks'), path.join(buildDir, 'blocks'), { recursive: true });
  mkdirSync(path.join(buildDir, 'docs', 'pages'), { recursive: true });
  cpSync(
    path.join(sourceProjectDir, 'docs', 'pages', 'assets'),
    path.join(buildDir, 'docs', 'pages', 'assets'),
    { recursive: true },
  );
  writeFileSync(
    path.join(buildDir, 'docs', 'pages', 'index.md'),
    '---\ntitle: Home\n---\n\nHome.\n',
    'utf8',
  );
  cpSync(journeyMdPath, path.join(buildDir, 'docs', 'pages', 'journey.md'));
  return buildDir;
}

function listFilesRecursive(dir, prefix = '', acc = []) {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    const lst = lstatSync(full);
    if (lst.isDirectory()) listFilesRecursive(full, rel, acc);
    else if (lst.isFile()) acc.push(rel);
  }
  return acc;
}

async function queryBuiltPagefind(distDir, query, mountPrefix = '/') {
  const server = http.createServer((req, res) => {
    const cleanPath = (req.url || '/').split('?')[0].replace(new RegExp(`^${mountPrefix}`), '');
    const full = path.join(distDir, ...cleanPath.split('/'));
    if (existsSync(full) && statSync(full).isFile()) {
      res.writeHead(200);
      res.end(readFileSync(full));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}${mountPrefix}`;
  const savedHas = {
    location: Object.prototype.hasOwnProperty.call(globalThis, 'location'),
    window: Object.prototype.hasOwnProperty.call(globalThis, 'window'),
    document: Object.prototype.hasOwnProperty.call(globalThis, 'document'),
    fetch: Object.prototype.hasOwnProperty.call(globalThis, 'fetch'),
  };
  const savedVals = {
    location: globalThis.location,
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
  };
  try {
    globalThis.location = { origin: `http://127.0.0.1:${server.address().port}`, href: base };
    globalThis.window = { location: globalThis.location };
    globalThis.document = { currentScript: null, querySelector: () => ({ getAttribute: () => 'en' }) };
    globalThis.fetch = (u, opts) => savedVals.fetch(new URL(u, base).href, opts);
    const pf = await import(`${pathToFileURL(path.join(distDir, 'pagefind', 'pagefind.js')).href}?q=${Date.now()}-${Math.random()}`);
    await pf.options({ basePath: `${mountPrefix}pagefind/`, baseUrl: mountPrefix });
    await pf.init();
    const res = await pf.search(query);
    const items = await Promise.all(res.results.map((r) => r.data()));
    await pf.destroy?.();
    return items;
  } finally {
    for (const k of ['location', 'window', 'document', 'fetch']) {
      if (savedHas[k]) globalThis[k] = savedVals[k];
      else delete globalThis[k];
    }
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('GD-29 live WordPress browser refresh and conflict sync', { concurrency: false }, () => {
  let projectDir = null;
  let session = null;
  let gateway = null;
  let browser = null;
  let sharedLocalCtx = null;
  let privatePlaygroundRe = null;
  const anyLoopbackRe = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;

  before(
    async () => {
      const chromiumPath = findChromiumBinary();
      assert.ok(chromiumPath, 'Chromium binary is required for GD-29 browser verification');

      projectDir = createTestProject();
      const config = loadConfig(projectDir);
      session = await startPlaygroundSession({ config, mode: 'edit', includeDrafts: true });
      gateway = await startEditGateway({ session, host: '0.0.0.0', port: 0 });
      assert.ok(gateway.networkOrigin, 'Expected reachable networkOrigin');
      browser = await launchChromium(chromiumPath);
      sharedLocalCtx = await createBrowserContext(browser.cdp, { blockLoopback: false });
      await authenticateBrowserContext(sharedLocalCtx, gateway, gateway.localOrigin);
      privatePlaygroundRe = new RegExp(`127\\.0\\.0\\.1:${session.playgroundPort}(?:/|$)`);
      console.log('[GD-29 stage] shared fixture ready: edit session, gateway, and Chromium');
    },
    { timeout: SETUP_TIMEOUT_MS },
  );

  after(
    async () => {
      if (sharedLocalCtx) await sharedLocalCtx.close().catch(() => {});
      if (browser) await browser.close().catch(() => {});
      if (gateway) await gateway.stop().catch(() => {});
      if (session) await session.stop().catch(() => {});
      if (projectDir) rmSync(projectDir, { recursive: true, force: true });
    },
    { timeout: TEARDOWN_TIMEOUT_MS },
  );

  it(
    'first open loads fresh Markdown across pages, posts, and guides with zero corrective reload',
    { timeout: SCENARIO_TIMEOUT_MS },
    async () => {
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
      const localCtx = await createBrowserContext(browser.cdp, { blockLoopback: false });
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
      const journeyId = session.keyToPostId['pages/journey'];
      const journeyPath = path.join(projectDir, 'docs', 'pages', 'journey.md');
      const journeyHeroPath = path.join(projectDir, 'docs', 'pages', 'assets', 'journey-hero.png');
      const journeyInlinePath = path.join(projectDir, 'docs', 'pages', 'assets', 'journey-inline.png');
      const atomicTmp = path.join(projectDir, 'docs', 'pages', '.atomic-journey.tmp');
      let buildProjectDir = null;

      const tab = await sharedLocalCtx.newPage();
      try {
        await tab.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${journeyId}&action=edit`);
        await tab.waitForEditorReady();

        if (!isBaselineDisabled()) {
          assert.ok(
            session.baselineMode === 'warm' || session.baselineMode === 'cold-capture',
            `Expected reusable baselineMode ("warm" or "cold-capture"), got ${JSON.stringify(session.baselineMode)}`,
          );
          assert.ok(
            gateway.getStats().directStaticHits >= 1,
            `Expected direct static asset serving on real Chromium editor load (got ${gateway.getStats().directStaticHits})`,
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

  it(
    'WordPress autosaves for draft and published pages are revision-only with zero disk writes',
    { timeout: SCENARIO_TIMEOUT_MS },
    async () => {
      const draftPageId = session.keyToPostId['pages/autosave-draft'];
      const pubPageId = session.keyToPostId['pages/autosave-pub'];
      const draftPath = path.join(projectDir, 'docs', 'pages', 'autosave-draft.md');
      const pubPath = path.join(projectDir, 'docs', 'pages', 'autosave-pub.md');

      const draftTab = await sharedLocalCtx.newPage();
      try {
        await draftTab.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${draftPageId}&action=edit`);
        await draftTab.waitForEditorReady();

        const draftDiskBeforeAutosave = readFileSync(draftPath, 'utf8');
        const autosaveDraftRes = await draftTab.evaluate(`
          window.wp.data.dispatch('core/editor').editPost({ title: 'Draft Unsaved Autosave Check' });
          const res = await window.wp.apiFetch({
            path: '/wp/v2/pages/${draftPageId}/autosaves',
            method: 'POST',
            data: { title: 'Draft Unsaved Autosave Check', content: '<!-- wp:paragraph --><p>Autosave body</p><!-- /wp:paragraph -->' },
          });
          return {
            autosaveId: res.id,
            parentId: res.parent,
            stillDirty: window.wp.data.select('core/editor').isEditedPostDirty(),
          };
        `);
        assert.notEqual(autosaveDraftRes.autosaveId, draftPageId, 'Draft autosave must return a child revision ID, never overwrite parent');
        assert.equal(autosaveDraftRes.parentId, draftPageId);
        assert.equal(autosaveDraftRes.stillDirty, true, 'Autosave must not clear local dirty state');
        assert.equal(readFileSync(draftPath, 'utf8'), draftDiskBeforeAutosave, 'Autosave must never write to disk');
      } finally {
        await draftTab.close();
      }

      const pubTab = await sharedLocalCtx.newPage();
      try {
        await pubTab.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${pubPageId}&action=edit`);
        await pubTab.waitForEditorReady();

        const pubDiskBeforeAutosave = readFileSync(pubPath, 'utf8');
        const autosavePubRes = await pubTab.evaluate(`
          const res = await window.wp.apiFetch({
            path: '/wp/v2/pages/${pubPageId}/autosaves',
            method: 'POST',
            data: { title: 'Pub Autosave Check', content: '<!-- wp:paragraph --><p>Pub autosave</p><!-- /wp:paragraph -->' },
          });
          return { autosaveId: res.id, parentId: res.parent };
        `);
        assert.notEqual(autosavePubRes.autosaveId, pubPageId);
        assert.equal(autosavePubRes.parentId, pubPageId);
        assert.equal(readFileSync(pubPath, 'utf8'), pubDiskBeforeAutosave);
        console.log('[GD-29 stage] autosaves complete: draft and published revision-only');
      } finally {
        await pubTab.close();
      }
    },
  );

  it(
    'malformed Markdown locks saving with error notice and recovers when repaired to prior bytes',
    { timeout: SCENARIO_TIMEOUT_MS },
    async () => {
      const malformedId = session.keyToPostId['pages/malformed'];
      const malformedPath = path.join(projectDir, 'docs', 'pages', 'malformed.md');
      const validBeforeBreak = readFileSync(malformedPath, 'utf8');

      const tab = await sharedLocalCtx.newPage();
      try {
        await tab.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${malformedId}&action=edit`);
        await tab.waitForEditorReady();

        writeFileSync(malformedPath, '---\ntitle: ""\nstatus: bogus\n---\n\nMalformed file.\n', 'utf8');
        await tab.waitFor(
          'malformed file locks saving and shows persistent error notice',
          `window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-invalid-file-notice' && n.status === 'error')
            && window.wp.data.select('core/editor').isPostSavingLocked()`,
          15_000,
        );

        writeFileSync(malformedPath, validBeforeBreak, 'utf8');
        await tab.waitFor(
          'repaired file unlocks editor and clears invalid notice',
          `!window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-invalid-file-notice')
            && !window.wp.data.select('core/editor').isPostSavingLocked()`,
          15_000,
        );
        console.log('[GD-29 stage] malformed file recovery complete');
      } finally {
        writeFileSync(malformedPath, validBeforeBreak, 'utf8');
        await tab.close();
      }
    },
  );

  it(
    'external deletion locks rescue state, blocks save with 409, and prevents old tab from clobbering recreated file',
    { timeout: SCENARIO_TIMEOUT_MS },
    async () => {
      const deleteTargetId = session.keyToPostId['pages/delete-me'];
      const deletePath = path.join(projectDir, 'docs', 'pages', 'delete-me.md');
      const originalDeletedBytes = readFileSync(deletePath, 'utf8');

      const delTab = await sharedLocalCtx.newPage();
      try {
        await delTab.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${deleteTargetId}&action=edit`);
        await delTab.waitForEditorReady();
        await delTab.evaluate(`
          window.wp.data.dispatch('core/editor').editPost({ title: 'Rescue Me Title' });
        `);

        unlinkSync(deletePath);
        await delTab.waitFor(
          'deleted file locks editor with rescue notice and removes reload/overwrite actions',
          `window.wp.data.select('core/notices').getNotices().some((n) =>
            n.id === 'gutendocs-file-deleted-notice'
            && typeof n.content === 'string'
            && n.content.trim().length > 0
            && !(n.actions && n.actions.length > 0)
          )
            && !window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice')
            && window.wp.data.select('core/editor').isPostSavingLocked()
            && window.wp.data.select('core/editor').getEditedPostAttribute('title') === 'Rescue Me Title'`,
          15_000,
        );

        const delSaveBlocked = await delTab.evaluate(`
          try {
            await window.wp.apiFetch({
              path: '/wp/v2/pages/${deleteTargetId}',
              method: 'POST',
              data: { title: 'Should Not Recreate' },
            });
            return { blocked: false };
          } catch (err) {
            return { blocked: true, status: err?.data?.status || err?.status };
          }
        `);
        assert.equal(delSaveBlocked.blocked, true);
        assert.equal(delSaveBlocked.status, 409);
        assert.equal(existsSync(deletePath), false, 'Deleted file must never be recreated by blocked save');

        writeFileSync(deletePath, originalDeletedBytes, 'utf8');
        const oldTabReloadBlocked = await delTab.evaluate(`
          try {
            await window.wp.apiFetch({ path: '/gutendocs/v1/reload/${deleteTargetId}', method: 'POST' });
            return { blocked: false };
          } catch (err) {
            return { blocked: true, status: err?.data?.status || err?.status };
          }
        `);
        assert.equal(oldTabReloadBlocked.blocked, true);
        assert.equal(oldTabReloadBlocked.status, 409);
        assert.equal(readFileSync(deletePath, 'utf8'), originalDeletedBytes);
        console.log('[GD-29 stage] external delete and recreate guard complete');
      } finally {
        if (!existsSync(deletePath)) {
          writeFileSync(deletePath, originalDeletedBytes, 'utf8');
        }
        await delTab.close();
      }
    },
  );

  it(
    'dirty guards protect core Gutenberg fields and clean refresh clears removed frontmatter',
    { timeout: SCENARIO_TIMEOUT_MS },
    async () => {
      const homeId = session.keyToPostId['pages/index'];
      const dirtyCoreId = session.keyToPostId['pages/dirty-core'];
      const dirtyCorePath = path.join(projectDir, 'docs', 'pages', 'dirty-core.md');

      const dirtyTab = await sharedLocalCtx.newPage();
      try {
        await dirtyTab.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${dirtyCoreId}&action=edit`);
        await dirtyTab.waitForEditorReady();

        const dirtyInit = await dirtyTab.evaluate(`
          const ed = window.wp.data.select('core/editor');
          return {
            parent: ed.getEditedPostAttribute('parent'),
            order: ed.getEditedPostAttribute('menu_order'),
            featuredMedia: ed.getEditedPostAttribute('featured_media'),
            seoTitle: ed.getEditedPostAttribute('meta')?._gutendocs_overrides?.seo?.title,
          };
        `);
        assert.equal(dirtyInit.parent, homeId);
        assert.equal(dirtyInit.order, 2);
        assert.ok(dirtyInit.featuredMedia > 0);
        assert.equal(dirtyInit.seoTitle, 'Initial Dirty SEO');

        const clearedDirtyMd = [
          '---',
          'title: Dirty Core Page',
          '---',
          '',
          'Dirty core cleared body.',
          '',
          ':::note[Dirty Note]',
          'Initial dirty callout.',
          ':::',
          '',
        ].join('\n');
        writeFileSync(dirtyCorePath, clearedDirtyMd, 'utf8');
        await dirtyTab.waitFor(
          'clean auto-refresh clears order, featuredImage, and seo overrides while staying clean',
          `(() => {
            const ed = window.wp.data.select('core/editor');
            const core = window.wp.data.select('core');
            const ov = ed.getEditedPostAttribute('meta')?._gutendocs_overrides || {};
            return ed.getEditedPostContent().includes('Dirty core cleared body.')
              && ed.getEditedPostAttribute('menu_order') === 0
              && ed.getEditedPostAttribute('featured_media') === 0
              && Object.keys(ov).length === 0
              && !ed.isEditedPostDirty()
              && !core.hasEditsForEntityRecord('postType', 'page', ${dirtyCoreId});
          })()`,
          EDITOR_REFRESH_WAIT_MS,
          50,
        );

        const coreDirtyFieldCases = [
          {
            name: 'title',
            apply: `window.wp.data.dispatch('core/editor').editPost({ title: 'Local Dirty Title' });`,
            checkPreserved: `window.wp.data.select('core/editor').getEditedPostAttribute('title') === 'Local Dirty Title'`,
          },
          {
            name: 'blocks',
            apply: `
              const beSel = window.wp.data.select('core/block-editor');
              const beDisp = window.wp.data.dispatch('core/block-editor');
              const para = beSel.getBlocks().find((b) => b.name === 'core/paragraph');
              beDisp.updateBlockAttributes(para.clientId, { content: 'Local Dirty Block Text' });
            `,
            checkPreserved: `window.wp.data.select('core/editor').getEditedPostContent().includes('Local Dirty Block Text')`,
          },
          {
            name: 'status',
            apply: `window.wp.data.dispatch('core/editor').editPost({ status: 'draft' });`,
            checkPreserved: `window.wp.data.select('core/editor').getEditedPostAttribute('status') === 'draft'`,
          },
          {
            name: 'order',
            apply: `window.wp.data.dispatch('core/editor').editPost({ menu_order: 77 });`,
            checkPreserved: `window.wp.data.select('core/editor').getEditedPostAttribute('menu_order') === 77`,
          },
          {
            name: 'parent',
            apply: `window.wp.data.dispatch('core/editor').editPost({ parent: 0 });`,
            checkPreserved: `window.wp.data.select('core/editor').getEditedPostAttribute('parent') === 0`,
          },
          {
            name: 'slug',
            apply: `window.wp.data.dispatch('core/editor').editPost({ slug: 'dirty-slug-local' });`,
            checkPreserved: `window.wp.data.select('core/editor').getEditedPostAttribute('slug') === 'dirty-slug-local'`,
          },
        ];

        let latestDirtyMd = clearedDirtyMd;
        for (let i = 0; i < coreDirtyFieldCases.length; i += 1) {
          const tc = coreDirtyFieldCases[i];
          await dirtyTab.evaluate(tc.apply);
          const marker = `Core dirty field ${i + 1} (${tc.name}) external marker.`;
          latestDirtyMd = `${latestDirtyMd.trimEnd()}\n\n${marker}\n`;
          writeFileSync(dirtyCorePath, latestDirtyMd, 'utf8');
          await dirtyTab.evaluate(`await window.gutendocsEditorSync.pollNow();`);
          await dirtyTab.waitFor(
            `dirty guard protects ${tc.name} and shows non-dismissible conflict notice`,
            `window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice' && n.isDismissible === false)
              && (${tc.checkPreserved})
              && !window.wp.data.select('core/editor').getEditedPostContent().includes(${JSON.stringify(marker)})`,
            EDITOR_REFRESH_WAIT_MS,
          );
          await dirtyTab.evaluate(`
            const notice = window.wp.data.select('core/notices').getNotices().find((n) => n.id === 'gutendocs-disk-conflict-notice');
            await notice.actions.find((a) => a.label === 'Reload from disk').onClick();
          `);
          await dirtyTab.waitFor(
            `manual reload after dirty ${tc.name} stays clean`,
            `!window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice')
              && window.wp.data.select('core/editor').getEditedPostContent().includes(${JSON.stringify(marker)})
              && !window.wp.data.select('core/editor').isEditedPostDirty()
              && !window.wp.data.select('core').hasEditsForEntityRecord('postType', 'page', ${dirtyCoreId})`,
            EDITOR_REFRESH_WAIT_MS,
          );
          console.log(`[GD-29 stage] core dirty field complete: ${i + 1}/${coreDirtyFieldCases.length} (${tc.name})`);
        }
      } finally {
        await dirtyTab.close();
      }
    },
  );

  it(
    'dirty guards protect sidebar fields, Document Path move, and editor-canvas iframe IME composition',
    { timeout: SCENARIO_TIMEOUT_MS },
    async () => {
      const dirtySidebarId = session.keyToPostId['pages/dirty-sidebar'];
      const dirtySidebarPath = path.join(projectDir, 'docs', 'pages', 'dirty-sidebar.md');

      const dirtyTab = await sharedLocalCtx.newPage();
      try {
        await dirtyTab.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${dirtySidebarId}&action=edit`);
        await dirtyTab.waitForEditorReady();

        const initialThumbId = await dirtyTab.evaluate(`return window.wp.data.select('core/editor').getEditedPostAttribute('featured_media') || 0;`);
        assert.ok(initialThumbId > 0, 'Expected featured_media attachment ID for Featured Image dirty check');

        const clearedDirtyMd = [
          '---',
          'title: Dirty Sidebar Page',
          '---',
          '',
          'Dirty sidebar cleared body.',
          '',
          ':::note[Sidebar Note]',
          'Initial sidebar callout.',
          ':::',
          '',
        ].join('\n');
        writeFileSync(dirtySidebarPath, clearedDirtyMd, 'utf8');
        await dirtyTab.waitFor(
          'clean auto-refresh clears sidebar fields before dirty tests',
          `(() => {
            const ed = window.wp.data.select('core/editor');
            const core = window.wp.data.select('core');
            const ov = ed.getEditedPostAttribute('meta')?._gutendocs_overrides || {};
            return ed.getEditedPostContent().includes('Dirty sidebar cleared body.')
              && ed.getEditedPostAttribute('menu_order') === 0
              && ed.getEditedPostAttribute('featured_media') === 0
              && Object.keys(ov).length === 0
              && !ed.isEditedPostDirty()
              && !core.hasEditsForEntityRecord('postType', 'page', ${dirtySidebarId});
          })()`,
          EDITOR_REFRESH_WAIT_MS,
          50,
        );

        const sidebarDirtyFieldCases = [
          {
            name: 'featured_media',
            apply: `window.wp.data.dispatch('core/editor').editPost({ featured_media: ${initialThumbId} });`,
            checkPreserved: `window.wp.data.select('core/editor').getEditedPostAttribute('featured_media') === ${initialThumbId}`,
          },
          {
            name: 'gutendocs_sidebar_overrides',
            apply: `window.wp.data.dispatch('core/editor').editPost({ meta: { _gutendocs_overrides: { seo: { title: 'Dirty Sidebar SEO' } } } });`,
            checkPreserved: `window.wp.data.select('core/editor').getEditedPostAttribute('meta')?._gutendocs_overrides?.seo?.title === 'Dirty Sidebar SEO'`,
          },
          {
            name: 'pendingMoveStem',
            apply: `
              async function waitForDom(fn, label, timeoutMs = 10000) {
                const deadline = Date.now() + timeoutMs;
                while (Date.now() < deadline) {
                  const result = fn();
                  if (result) return result;
                  await new Promise((r) => setTimeout(r, 25));
                }
                const detail = typeof label === 'function' ? label() : label;
                throw new Error('Timed out waiting for DOM condition: ' + detail);
              }
              const findDocPathToggle = () =>
                [...document.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === 'Document Path') || null;
              const findDocPathInput = () => {
                const labels = [...document.querySelectorAll('label')];
                const pathLabel = labels.find((l) => (l.textContent || '').includes('Path within pages/'));
                return pathLabel
                  ? document.getElementById(pathLabel.getAttribute('for'))
                  : document.querySelector('input[value="dirty-sidebar"]');
              };

              const editorDisp = window.wp.data.dispatch('core/editor');
              const editPostDisp = window.wp.data.dispatch('core/edit-post');
              if (editPostDisp?.openGeneralSidebar) {
                editPostDisp.openGeneralSidebar('edit-post/document');
              } else if (editorDisp?.openGeneralSidebar) {
                editorDisp.openGeneralSidebar('edit-post/document');
              }
              const openStartedAt = Date.now();
              let lastToggleClickAt = 0;
              let lastSettingsClickAt = 0;
              const input = await waitForDom(
                () => {
                  const existingInput = findDocPathInput();
                  if (existingInput) return existingInput;
                  const now = Date.now();
                  const toggle = findDocPathToggle();
                  if (toggle) {
                    if (toggle.getAttribute('aria-expanded') === 'false' && now - lastToggleClickAt >= 350) {
                      lastToggleClickAt = now;
                      toggle.click();
                    }
                    return null;
                  }
                  if (now - openStartedAt >= 1000 && now - lastSettingsClickAt >= 500) {
                    const settingsBtn = document.querySelector('button[aria-label="Settings"]');
                    if (settingsBtn && settingsBtn.getAttribute('aria-pressed') === 'false') {
                      lastSettingsClickAt = now;
                      settingsBtn.click();
                    }
                  }
                  return null;
                },
                () => {
                  const toggle = findDocPathToggle();
                  const settingsBtn = document.querySelector('button[aria-label="Settings"]');
                  const activeArea =
                    window.wp?.data?.select?.('core/interface')?.getActiveComplementaryArea?.('core') ??
                    window.wp?.data?.select?.('core/edit-post')?.getActiveGeneralSidebarName?.() ??
                    null;
                  const labels = [...document.querySelectorAll('label')]
                    .map((l) => (l.textContent || '').trim())
                    .filter(Boolean)
                    .slice(0, 20);
                  return (
                    'Document Path input ' +
                    JSON.stringify({
                      activeArea,
                      settingsPressed: settingsBtn ? settingsBtn.getAttribute('aria-pressed') : null,
                      toggleExpanded: toggle ? toggle.getAttribute('aria-expanded') : null,
                      labels,
                    })
                  );
                },
                10000,
              );
              const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
              setter.call(input, 'dirty-sidebar-renamed');
              input.dispatchEvent(new Event('input', { bubbles: true }));
              input.dispatchEvent(new Event('change', { bubbles: true }));
              await waitForDom(
                () => Boolean(window.gutendocsRenameImpactBridge?.hasPendingMove?.()),
                'pendingMoveStem did not become active',
              );
            `,
            checkPreserved: `Boolean(window.gutendocsRenameImpactBridge?.hasPendingMove?.())`,
            checkCleared: `!window.gutendocsRenameImpactBridge?.hasPendingMove?.()`,
          },
        ];

        let latestDirtyMd = clearedDirtyMd;
        for (let i = 0; i < sidebarDirtyFieldCases.length; i += 1) {
          const tc = sidebarDirtyFieldCases[i];
          await dirtyTab.evaluate(tc.apply);
          const marker = `Sidebar dirty field ${i + 1} (${tc.name}) external marker.`;
          latestDirtyMd = `${latestDirtyMd.trimEnd()}\n\n${marker}\n`;
          writeFileSync(dirtySidebarPath, latestDirtyMd, 'utf8');
          await dirtyTab.evaluate(`await window.gutendocsEditorSync.pollNow();`);
          await dirtyTab.waitFor(
            `dirty guard protects ${tc.name} and shows non-dismissible conflict notice`,
            `window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice' && n.isDismissible === false)
              && (${tc.checkPreserved})
              && !window.wp.data.select('core/editor').getEditedPostContent().includes(${JSON.stringify(marker)})`,
            EDITOR_REFRESH_WAIT_MS,
          );
          await dirtyTab.evaluate(`
            const notice = window.wp.data.select('core/notices').getNotices().find((n) => n.id === 'gutendocs-disk-conflict-notice');
            await notice.actions.find((a) => a.label === 'Reload from disk').onClick();
          `);
          await dirtyTab.waitFor(
            `manual reload after dirty ${tc.name} stays clean`,
            `!window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice')
              && window.wp.data.select('core/editor').getEditedPostContent().includes(${JSON.stringify(marker)})
              && !window.wp.data.select('core/editor').isEditedPostDirty()
              && !window.wp.data.select('core').hasEditsForEntityRecord('postType', 'page', ${dirtySidebarId})
              && (${tc.checkCleared || 'true'})`,
            EDITOR_REFRESH_WAIT_MS,
          );
          console.log(`[GD-29 stage] sidebar dirty field complete: ${i + 1}/${sidebarDirtyFieldCases.length} (${tc.name})`);
        }

        // IME composition guard check on the real editor canvas iframe (Branch 4 of isEditorDirty)
        await dirtyTab.waitFor(
          'editor-canvas iframe mounted and bound for IME composition listeners',
          `Boolean(document.querySelector('iframe[name="editor-canvas"]')?.contentDocument?.__gutendocsCompositionBound)`,
          EDITOR_REFRESH_WAIT_MS,
        );
        const imeTarget = await dirtyTab.evaluate(`
          const iframe = document.querySelector('iframe[name="editor-canvas"]');
          const targetDoc = iframe?.contentDocument;
          if (!targetDoc) {
            return { usedCanvasIframe: false, isDirtyDuringComposition: false };
          }
          const Ctor = targetDoc.defaultView?.CompositionEvent || window.CompositionEvent || window.Event;
          targetDoc.dispatchEvent(new Ctor('compositionstart', { bubbles: true }));
          return {
            usedCanvasIframe: true,
            isDirtyDuringComposition: Boolean(window.gutendocsEditorSync?.getState?.()?.isDirty),
          };
        `);
        assert.equal(imeTarget.usedCanvasIframe, true, 'Gutenberg block-theme editor must target editor-canvas iframe');
        assert.equal(imeTarget.isDirtyDuringComposition, true, 'compositionstart on editor-canvas iframe must mark editor dirty');

        const imeMarker = 'IME composition external marker.';
        latestDirtyMd = `${latestDirtyMd.trimEnd()}\n\n${imeMarker}\n`;
        writeFileSync(dirtySidebarPath, latestDirtyMd, 'utf8');
        await dirtyTab.evaluate(`await window.gutendocsEditorSync.pollNow();`);
        await dirtyTab.waitFor(
          'IME composition blocks auto-apply and shows non-dismissible conflict notice',
          `window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice' && n.isDismissible === false)
            && Boolean(window.gutendocsEditorSync?.getState?.()?.isDirty)
            && !window.wp.data.select('core/editor').getEditedPostContent().includes(${JSON.stringify(imeMarker)})`,
          EDITOR_REFRESH_WAIT_MS,
        );

        const imeAfterEnd = await dirtyTab.evaluate(`
          const iframe = document.querySelector('iframe[name="editor-canvas"]');
          const targetDoc = iframe?.contentDocument;
          if (!targetDoc) return null;
          const Ctor = targetDoc.defaultView?.CompositionEvent || window.CompositionEvent || window.Event;
          targetDoc.dispatchEvent(new Ctor('compositionend', { bubbles: true }));
          return Boolean(window.gutendocsEditorSync?.getState?.()?.isDirty);
        `);
        assert.equal(imeAfterEnd, false, 'compositionend must clear IME dirty state when no edits were committed');

        await dirtyTab.evaluate(`await window.gutendocsEditorSync.pollNow();`);
        await dirtyTab.waitFor(
          'clean auto-refresh after IME composition clears conflict notice and loads external marker',
          `!window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice')
            && window.wp.data.select('core/editor').getEditedPostContent().includes(${JSON.stringify(imeMarker)})
            && !window.wp.data.select('core/editor').isEditedPostDirty()
            && !window.wp.data.select('core').hasEditsForEntityRecord('postType', 'page', ${dirtySidebarId})`,
          EDITOR_REFRESH_WAIT_MS,
        );
        console.log('[GD-29 stage] sidebar dirty fields complete: IME composition guard on editor-canvas iframe');
      } finally {
        await dirtyTab.close();
      }
    },
  );

  it(
    'external move locks editor in rescue state within wait budget, preserves unsaved edits, and blocks save with 409',
    { timeout: SCENARIO_TIMEOUT_MS },
    async () => {
      const moveMeId = session.keyToPostId['pages/move-me'];
      const movePath = path.join(projectDir, 'docs', 'pages', 'move-me.md');
      const movedElsewherePath = path.join(projectDir, 'docs', 'pages', 'moved-elsewhere.md');
      const originalMoveBytes = readFileSync(movePath, 'utf8');

      const moveTab = await sharedLocalCtx.newPage();
      try {
        await moveTab.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${moveMeId}&action=edit`);
        await moveTab.waitForEditorReady();
        await moveTab.evaluate(`
          window.wp.data.dispatch('core/editor').editPost({ title: 'Moved Rescue Title' });
        `);
        const moveRescueStart = performance.now();
        renameSync(movePath, movedElsewherePath);
        await moveTab.waitFor(
          'externally moved file locks old tab in rescue state and preserves unsaved title',
          `window.wp.data.select('core/notices').getNotices().some((n) =>
            n.id === 'gutendocs-file-deleted-notice'
            && typeof n.content === 'string'
            && n.content.trim().length > 0
            && !(n.actions && n.actions.length > 0)
          )
            && window.wp.data.select('core/editor').isPostSavingLocked()
            && window.wp.data.select('core/editor').getEditedPostAttribute('title') === 'Moved Rescue Title'`,
          EDITOR_REFRESH_WAIT_MS,
        );
        const moveRescueMs = Math.round(performance.now() - moveRescueStart);
        const moveSaveBlocked = await moveTab.evaluate(`
          try {
            await window.wp.apiFetch({
              path: '/wp/v2/pages/${moveMeId}',
              method: 'POST',
              data: { title: 'Must Not Recreate Old Move Path' },
            });
            return { blocked: false };
          } catch (err) {
            return { blocked: true, status: err?.data?.status || err?.status };
          }
        `);
        assert.equal(moveSaveBlocked.blocked, true);
        assert.equal(moveSaveBlocked.status, 409);
        assert.equal(existsSync(movePath), false, 'Old path must never be recreated after external move');
        console.log(`[GD-29 stage] moved-file rescue complete: warning in ${moveRescueMs}ms`);
      } finally {
        if (existsSync(movedElsewherePath)) unlinkSync(movedElsewherePath);
        if (!existsSync(movePath)) writeFileSync(movePath, originalMoveBytes, 'utf8');
        await moveTab.close();
      }
    },
  );

  it(
    'offline disconnect shows warning while preserving unsaved edits and clears cleanly on reconnect',
    { timeout: SCENARIO_TIMEOUT_MS },
    async () => {
      const offlineId = session.keyToPostId['pages/offline-page'];
      const tab = await sharedLocalCtx.newPage();
      try {
        await tab.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${offlineId}&action=edit`);
        await tab.waitForEditorReady();
        await tab.evaluate(`
          window.wp.data.dispatch('core/editor').editPost({ title: 'Offline Preserved Edit' });
        `);
        await tab.setOffline(true);
        await tab.evaluate(`window.gutendocsEditorSync.pollNow();`);
        await tab.waitFor(
          'offline notice appears while preserving unsaved edit',
          `window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-offline-notice')
            && window.wp.data.select('core/editor').getEditedPostAttribute('title') === 'Offline Preserved Edit'`,
          15_000,
        );
        await tab.setOffline(false);
        await tab.evaluate(`window.dispatchEvent(new Event('online'));`);
        await tab.waitFor(
          'offline notice clears cleanly upon reconnect',
          `!window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-offline-notice')
            && window.wp.data.select('core/editor').getEditedPostAttribute('title') === 'Offline Preserved Edit'`,
          15_000,
        );
        console.log('[GD-29 stage] offline disconnect recovery complete');
      } finally {
        await tab.setOffline(false).catch(() => {});
        await tab.close();
      }
    },
  );

  it(
    'admin lists show new, moved, and invalid files without restart and poll for live page additions',
    { timeout: SCENARIO_TIMEOUT_MS },
    async () => {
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
        if (existsSync(brokenPagePath)) unlinkSync(brokenPagePath);
        if (existsSync(adminMoveDst)) unlinkSync(adminMoveDst);
        if (!existsSync(adminMoveSrc)) writeFileSync(adminMoveSrc, origAdminMoveBytes, 'utf8');
        await listTab.close();
      }
    },
  );

  async function runPostNewRoundTripCases(createCases, stageLabel) {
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
      await runPostNewRoundTripCases(
        [
          { url: `${gateway.localOrigin}/wp-admin/post-new.php?post_type=page`, title: 'WP Created Draft Page', status: 'draft', expectedFile: path.join(projectDir, 'docs', 'pages', 'wp-created-draft-page.md'), key: 'pages/wp-created-draft-page' },
          { url: `${gateway.localOrigin}/wp-admin/post-new.php?post_type=page`, title: 'WP Created Pub Page', status: 'publish', expectedFile: path.join(projectDir, 'docs', 'pages', 'wp-created-pub-page.md'), key: 'pages/wp-created-pub-page' },
        ],
        'post-new.php pages round-trip and DocumentStore reload complete',
      );
    },
  );

  it(
    'post-new.php creates draft and published posts and DocumentStore.initialize() reloads them deterministically',
    { timeout: SCENARIO_TIMEOUT_MS },
    async () => {
      await runPostNewRoundTripCases(
        [
          { url: `${gateway.localOrigin}/wp-admin/post-new.php`, title: 'WP Created Draft Post', status: 'draft', expectedFile: path.join(projectDir, 'docs', 'posts', 'wp-created-draft-post.md'), key: 'posts/wp-created-draft-post' },
          { url: `${gateway.localOrigin}/wp-admin/post-new.php`, title: 'WP Created Pub Post', status: 'publish', expectedFile: path.join(projectDir, 'docs', 'posts', 'wp-created-pub-post.md'), key: 'posts/wp-created-pub-post' },
        ],
        'post-new.php posts round-trip and DocumentStore reload complete',
      );
    },
  );

  it(
    'network browser (loopback blocked): launch auth, GD-20 blocks, clean auto-refresh, stale 409, and intervening overwrite 409',
    { timeout: SCENARIO_TIMEOUT_MS },
    async () => {
      const netSyncId = session.keyToPostId['pages/net-sync'];
      const netSyncPath = path.join(projectDir, 'docs', 'pages', 'net-sync.md');
      const netCtx = await createBrowserContext(browser.cdp, { blockLoopback: true });
      try {
        const netPage = await netCtx.newPage();
        try {
          const netLaunch = gateway.issueLaunchUrl(gateway.networkOrigin);
          await netPage.navigate(netLaunch.url);
          await netPage.waitForEditorReady();

          assert.deepEqual(netPage.blockedLoopbackRequests, [], `Network browser attempted loopback: ${JSON.stringify(netPage.blockedLoopbackRequests)}`);
          assert.deepEqual(netPage.requests.filter((r) => anyLoopbackRe.test(r.url)), []);
          assert.deepEqual(netPage.pageErrors, []);
          assert.deepEqual(netPage.consoleErrors, []);

          const netBlocks = await netPage.evaluate(`return window.wp.blocks.getBlockTypes().map((b) => b.name);`);
          for (const name of [...BUILTIN_BLOCK_NAMES, 'demo/local-badge']) {
            assert.ok(netBlocks.includes(name), `Expected ${name} registered in network browser`);
          }

          await netPage.navigate(`${gateway.networkOrigin}/wp-admin/post.php?post=${netSyncId}&action=edit`);
          await netPage.waitForEditorReady();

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
            netPage.responses.slice(netRespBeforeStale).some((r) => r.status === 409 && r.url.includes(`/wp-json/wp/v2/pages/${netSyncId}`)),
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
            netPage.responses.slice(netRespBeforeIntervening).some((r) => r.status === 409 && r.url.includes(`/wp-json/wp/v2/pages/${netSyncId}`)),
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
      const netDeleteId = session.keyToPostId['pages/net-delete'];
      const netDeletePath = path.join(projectDir, 'docs', 'pages', 'net-delete.md');
      const originalNetDeleteBytes = readFileSync(netDeletePath, 'utf8');
      const netCtx = await createBrowserContext(browser.cdp, { blockLoopback: true });
      try {
        await authenticateBrowserContext(netCtx, gateway, gateway.networkOrigin);
        const netDelPage = await netCtx.newPage();
        try {
          await netDelPage.navigate(`${gateway.networkOrigin}/wp-admin/post.php?post=${netDeleteId}&action=edit`);
          await netDelPage.waitForEditorReady();
          await netDelPage.evaluate(`
            window.wp.data.dispatch('core/editor').editPost({ title: 'Network Rescue Title' });
          `);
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
});
