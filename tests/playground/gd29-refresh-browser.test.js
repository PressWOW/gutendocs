import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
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
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../../src/config/index.js';
import { runBuild } from '../../src/build/index.js';
import { startEditGateway, startPlaygroundSession } from '../../src/playground/index.js';

const EDITOR_REFRESH_WAIT_MS = 10_000;
const SUITE_AND_BUILD_TIMEOUT_MS = 480_000;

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
    path.join(dir, 'docs', 'pages', 'draft-page.md'),
    '---\ntitle: Draft Page\nstatus: draft\n---\n\nInitial draft body.\n',
    'utf8',
  );

  writeFileSync(
    path.join(dir, 'docs', 'pages', 'delete-me.md'),
    '---\ntitle: Delete Target\n---\n\nWill be deleted externally.\n',
    'utf8',
  );

  writeFileSync(
    path.join(dir, 'docs', 'pages', 'dirty-fields.md'),
    [
      '---',
      'title: Dirty Fields Page',
      'order: 2',
      'featuredImage: ./assets/hero.png',
      'seo:',
      '  title: Initial Dirty SEO',
      '---',
      '',
      'Dirty fields baseline body.',
      '',
      ':::note[Dirty Note]',
      'Initial dirty callout.',
      ':::',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    path.join(dir, 'docs', 'pages', 'move-me.md'),
    '---\ntitle: Move Target\n---\n\nWill be moved externally.\n',
    'utf8',
  );

  writeFileSync(
    path.join(dir, 'docs', 'pages', 'net-delete.md'),
    '---\ntitle: Network Delete Target\n---\n\nWill be deleted on network test.\n',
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

  return dir;
}

test(
  'GD-29 live WordPress 7.2 local + network browser E2E: first open, clean auto-refresh, dirty conflict + full overwrite, two tabs, autosaves, malformed recovery, delete/move/rescue/recreate, admin lists, post-new round-trip, and GD-20',
  { timeout: SUITE_AND_BUILD_TIMEOUT_MS },
  async () => {
    const chromiumPath = findChromiumBinary();
    assert.ok(chromiumPath, 'Chromium binary is required for GD-29 browser verification');

    const projectDir = createTestProject();
    let session = null;
    let gateway = null;
    let browser = null;

    try {
      const config = loadConfig(projectDir);
      session = await startPlaygroundSession({ config, mode: 'edit', includeDrafts: true });
      gateway = await startEditGateway({ session, host: '0.0.0.0', port: 0 });
      assert.ok(gateway.networkOrigin, 'Expected reachable networkOrigin');
      browser = await launchChromium(chromiumPath);

      const privatePlaygroundRe = new RegExp(`127\\.0\\.0\\.1:${session.playgroundPort}(?:/|$)`);
      const anyLoopbackRe = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;

      const homeId = session.keyToPostId['pages/index'];
      const draftPageId = session.keyToPostId['pages/draft-page'];
      const deleteTargetId = session.keyToPostId['pages/delete-me'];
      const dirtyFieldsId = session.keyToPostId['pages/dirty-fields'];
      const moveMeId = session.keyToPostId['pages/move-me'];
      const netDeleteId = session.keyToPostId['pages/net-delete'];
      const postId = session.keyToPostId['posts/hello-post'];
      const guideId = session.keyToPostId['guides/setup'];

      const indexPath = path.join(projectDir, 'docs', 'pages', 'index.md');
      const draftPath = path.join(projectDir, 'docs', 'pages', 'draft-page.md');
      const deletePath = path.join(projectDir, 'docs', 'pages', 'delete-me.md');
      const dirtyFieldsPath = path.join(projectDir, 'docs', 'pages', 'dirty-fields.md');
      const movePath = path.join(projectDir, 'docs', 'pages', 'move-me.md');
      const movedElsewherePath = path.join(projectDir, 'docs', 'pages', 'moved-elsewhere.md');
      const netDeletePath = path.join(projectDir, 'docs', 'pages', 'net-delete.md');
      const postPath = path.join(projectDir, 'docs', 'posts', 'hello-post.md');
      const guidePath = path.join(projectDir, 'docs', 'guides', 'setup.md');
      const heroPath = path.join(projectDir, 'docs', 'pages', 'assets', 'hero.png');

      // =========================================================================
      // 1. EXTERNAL EDITS BEFORE FIRST OPEN (Pages, Posts, CPT + new inline asset)
      // =========================================================================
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

      const localCtx = await browser.cdp ? await createBrowserContext(browser.cdp, { blockLoopback: false }) : null;
      try {
        const tabA = await localCtx.newPage();
        const localLaunch = gateway.issueLaunchUrl(gateway.localOrigin);
        await tabA.navigate(localLaunch.url);
        await tabA.waitForEditorReady();

        // First frame must already load fresh Markdown without waiting for a status/reload poll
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

        // First frame shows latest Markdown for Page with zero stale flash, zero conflict banner, zero disk writes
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

        // Verify fresh first open for Post and Custom Post Type (guide) too!
        const postTab = await localCtx.newPage();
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
        await postTab.close();

        const guideTab = await localCtx.newPage();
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
        await guideTab.close();

        // =========================================================================
        // 2. CONTINUOUS ROUND-TRIP PROOF + CLEAN AUTO-REFRESH TIMING:
        //    Visual save #1 -> External atomic Markdown edit -> Measured auto-refresh -> Visual save #2
        // =========================================================================
        // 2a. Actual writer visual save #1 in Gutenberg (update callout block attribute)
        await tabA.evaluate(`
          const beSelect = window.wp.data.select('core/block-editor');
          const beDispatch = window.wp.data.dispatch('core/block-editor');
          const callout = beSelect.getBlocks().find((b) => b.name === 'gutendocs/callout');
          if (!callout) throw new Error('Expected gutendocs/callout block on home page');
          beDispatch.updateBlockAttributes(callout.clientId, { title: 'Visual Save One Title' });
          await window.wp.data.dispatch('core/editor').savePost();
        `);
        await tabA.waitFor(
          'visual save #1 completes cleanly',
          `!window.wp.data.select('core/editor').isSavingPost()
            && !window.wp.data.select('core/editor').isEditedPostDirty()`,
          20_000,
        );
        const afterVisualSave1 = readFileSync(indexPath, 'utf8');
        assert.match(afterVisualSave1, /:::tip\[Visual Save One Title\]/);

        // 2b. External atomic Markdown edit while Gutenberg stays open (clean) + measure multiple samples (typical & slow)
        const refreshSamples = [];
        const atomicTmp = path.join(projectDir, 'docs', 'pages', '.atomic-home.tmp');
        const atomicMd = afterVisualSave1
          .replace('Fresh First Open Home', 'Atomically Refreshed Home')
          .replace('Loaded directly from disk on first open.', 'Updated via atomic temp+rename swap.');
        writeFileSync(atomicTmp, atomicMd, 'utf8');
        const externalWriteAt1 = performance.now();
        renameSync(atomicTmp, indexPath);

        await tabA.waitFor(
          'clean editor auto-refreshes after atomic replacement and stays clean',
          `window.wp.data.select('core/editor').getEditedPostAttribute('title') === 'Atomically Refreshed Home'
            && window.wp.data.select('core/editor').getEditedPostContent().includes('Updated via atomic temp+rename swap.')
            && !window.wp.data.select('core/editor').isEditedPostDirty()
            && !window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice')`,
          EDITOR_REFRESH_WAIT_MS,
          50,
        );
        refreshSamples.push(Math.round(performance.now() - externalWriteAt1));

        // Capture 2 more representative clean external-edit refresh samples (ordinary in-place save + atomic save)
        for (const sampleIdx of [2, 3]) {
          await new Promise((r) => setTimeout(r, 350));
          const marker = `Clean sample ${sampleIdx} marker.`;
          const nextMd = `${readFileSync(indexPath, 'utf8').trimEnd()}\n\n${marker}\n`;
          const t0 = performance.now();
          if (sampleIdx === 2) {
            writeFileSync(indexPath, nextMd, 'utf8');
          } else {
            writeFileSync(atomicTmp, nextMd, 'utf8');
            renameSync(atomicTmp, indexPath);
          }
          await tabA.waitFor(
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
          `[GD-29 live browser metric] cleanAutoRefreshSamplesMs=${JSON.stringify(refreshSamples)} min=${Math.min(...refreshSamples)} max=${Math.max(...refreshSamples)} editorRefreshWaitMs=${EDITOR_REFRESH_WAIT_MS} suiteTimeoutMs=${SUITE_AND_BUILD_TIMEOUT_MS}`,
        );

        // 2b-race. Typing mid-refresh (during the gap / in-flight single poll request) MUST abort auto-apply,
        // convert cleanly to conflict warning, and preserve BOTH the writer's new text AND disk bytes!
        const mdBeforeRace = readFileSync(indexPath, 'utf8');
        const raceDiskMd = `${mdBeforeRace.trimEnd()}\n\nMid-refresh disk edit marker.\n`;
        writeFileSync(indexPath, raceDiskMd, 'utf8');
        // Kick off an in-flight clean refresh (`GET /status?includeRecord=1`) and IMMEDIATELY edit title while it is in flight!
        await tabA.evaluate(`
          const pollPromise = window.gutendocsEditorSync.pollNow(true);
          window.wp.data.dispatch('core/editor').editPost({ title: 'Typed Mid-Refresh Title' });
          await pollPromise;
        `);
        await tabA.waitFor(
          'mid-refresh typing converts to conflict notice and preserves writer title',
          `window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice' && n.isDismissible === false)
            && window.wp.data.select('core/editor').getEditedPostAttribute('title') === 'Typed Mid-Refresh Title'
            && window.wp.data.select('core/editor').isEditedPostDirty()`,
          15_000,
        );
        assert.equal(readFileSync(indexPath, 'utf8'), raceDiskMd, 'Mid-refresh typing must never clobber disk edit');
        // Reload from disk to return tabA to clean state before Visual Save #2 (and verify manual reload leaves editor clean!)
        await tabA.evaluate(`
          const notice = window.wp.data.select('core/notices').getNotices().find((n) => n.id === 'gutendocs-disk-conflict-notice');
          const reloadAct = notice.actions.find((a) => a.label === 'Reload from disk');
          await reloadAct.onClick();
        `);
        await tabA.waitFor(
          'manual reload after mid-refresh race leaves editor clean',
          `!window.wp.data.select('core/editor').isEditedPostDirty()
            && window.wp.data.select('core/editor').getEditedPostAttribute('title') === 'Atomically Refreshed Home'
            && window.wp.data.select('core/editor').getEditedPostContent().includes('Mid-refresh disk edit marker.')`,
          15_000,
        );

        // 2c. Actual writer visual save #2 in Gutenberg (edit first paragraph block after auto-refresh)
        await tabA.evaluate(`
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
        await tabA.waitFor(
          'visual save #2 completes cleanly',
          `!window.wp.data.select('core/editor').isSavingPost()
            && !window.wp.data.select('core/editor').isEditedPostDirty()`,
          20_000,
        );
        const afterVisualSave2 = readFileSync(indexPath, 'utf8');
        assert.match(afterVisualSave2, /:::tip\[Visual Save One Title\]/);
        assert.match(afterVisualSave2, /Updated via atomic temp\+rename swap\. Plus Visual Save Two edit\./);
        assert.ok(
          afterVisualSave2.includes('This **untouched** paragraph with `inline code` must survive visual saves and external edits byte-for-byte.'),
          'Untouched Markdown must survive visual save #1, external edit, and visual save #2 verbatim',
        );

        // Verify zero feedback loops or self-conflicts across two subsequent poll cycles
        const pollCountBefore = tabA.responses.filter(
          (r) => r.url.includes('/_gutendocs/poll') || r.url.includes(`/gutendocs/v1/status/${homeId}`),
        ).length;
        const reloadCountBefore = tabA.responses.filter((r) => r.url.includes(`/gutendocs/v1/reload/${homeId}`)).length;
        await tabA.evaluate(`
          await window.gutendocsEditorSync.pollNow();
          await window.gutendocsEditorSync.pollNow();
        `);
        const reloadCountAfter = tabA.responses.filter((r) => r.url.includes(`/gutendocs/v1/reload/${homeId}`)).length;
        assert.equal(reloadCountAfter, reloadCountBefore, 'Subsequent unchanged polls must not trigger reload loops');
        assert.ok(
          tabA.responses.filter(
            (r) => r.url.includes('/_gutendocs/poll') || r.url.includes(`/gutendocs/v1/status/${homeId}`),
          ).length >= pollCountBefore + 2,
          'Expected two subsequent status polls to complete cleanly',
        );
        const stillCleanAfterPolls = await tabA.evaluate(`
          return !window.wp.data.select('core/editor').isEditedPostDirty()
            && !window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice');
        `);
        assert.equal(stillCleanAfterPolls, true, 'Editor must stay clean with zero conflict notices across subsequent polls');

        // Same-name image replacement WITHOUT changing Markdown -> updates ?gd= token and keeps editor clean + Markdown untouched!
        const mdBeforeImgSwap = readFileSync(indexPath, 'utf8');
        const oldHeroToken = await tabA.evaluate(`
          const c = window.wp.data.select('core/editor').getEditedPostContent();
          const m = c.match(/added-inline\\.png\\?gd=([a-f0-9]{12})/);
          return m ? m[1] : null;
        `);
        assert.ok(oldHeroToken, 'Expected initial ?gd= token on inline image');
        writeFileSync(path.join(projectDir, 'docs', 'pages', 'assets', 'added-inline.png'), TINY_PNG_A);
        writeFileSync(heroPath, TINY_PNG_B);

        await tabA.waitFor(
          'same-name image swap refreshes inline image token and stays clean',
          `(() => {
            const c = window.wp.data.select('core/editor').getEditedPostContent();
            const m = c.match(/added-inline\\.png\\?gd=([a-f0-9]{12})/);
            return Boolean(m && m[1] !== ${JSON.stringify(oldHeroToken)}) && !window.wp.data.select('core/editor').isEditedPostDirty();
          })()`,
          15_000,
        );
        assert.equal(readFileSync(indexPath, 'utf8'), mdBeforeImgSwap, 'Image-only swap must not modify Markdown');

        // =========================================================================
        // 3. TWO BROWSER TABS: Tab A saves -> clean Tab B auto-refreshes; dirty Tab B warns & blocks stale save
        // =========================================================================
        const tabB = await localCtx.newPage();
        await tabB.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${homeId}&action=edit`);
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

        // Clean Tab B auto-refreshes to 'Saved From Tab A' and remains clean!
        await tabB.waitFor(
          'clean Tab B auto-refreshes after Tab A saves',
          `window.wp.data.select('core/editor').getEditedPostAttribute('title') === 'Saved From Tab A'
            && !window.wp.data.select('core/editor').isEditedPostDirty()`,
          15_000,
        );

        // Dirty Tab B -> external edit -> Tab B shows exact conflict warning -> intervening change -> 409 -> overwrite succeeds!
        await tabB.evaluate(`
          window.wp.data.dispatch('core/editor').editPost({ title: 'Tab B Unsaved Title' });
        `);
        const externalIntervening1 = readFileSync(indexPath, 'utf8').replace('Saved From Tab A', 'External Disk Edit 1');
        writeFileSync(indexPath, externalIntervening1, 'utf8');

        await tabB.waitFor(
          'dirty Tab B shows non-dismissible conflict warning with exact copy',
          `window.wp.data.select('core/notices').getNotices().some((n) =>
            n.id === 'gutendocs-disk-conflict-notice'
            && n.isDismissible === false
            && n.content.includes('Reload from disk keeps the file and discards your unsaved editor edits.')
            && n.content.includes('Overwrite file on disk keeps your editor edits and replaces the file.')
          )`,
          15_000,
        );

        // Intervening disk edit BEFORE clicking overwrite -> overwrite must get 409 and NOT clobber External Disk Edit 2!
        const externalIntervening2 = externalIntervening1.replace('External Disk Edit 1', 'External Disk Edit 2');
        writeFileSync(indexPath, externalIntervening2, 'utf8');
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
          .some((r) => r.status === 409 && r.url.includes(`/wp-json/wp/v2/pages/${homeId}`));
        assert.ok(sawIntervening409, 'Overwrite after intervening external edit must return HTTP 409');
        assert.equal(readFileSync(indexPath, 'utf8'), externalIntervening2, 'Intervening external edit must NOT be overwritten');

        // Verify Tab B kept its exact unsaved text after HTTP 409 rejection!
        const preservedAfter409 = await tabB.evaluate(`return window.wp.data.select('core/editor').getEditedPostAttribute('title');`);
        assert.equal(preservedAfter409, 'Tab B Unsaved Title', 'Unsaved editor title must remain preserved after HTTP 409');

        // Now notice refreshed with External Disk Edit 2's hash -> clicking overwrite now succeeds with full snapshot!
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
        assert.match(readFileSync(indexPath, 'utf8'), /title:\s*Tab B Unsaved Title/);

        // =========================================================================
        // 4. WORDPRESS AUTOSAVES (published AND draft): revision-only, zero disk write, dirty preserved
        // =========================================================================
        const draftTab = await localCtx.newPage();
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
        await draftTab.close();

        // Published autosave too
        const pubDiskBeforeAutosave = readFileSync(indexPath, 'utf8');
        const autosavePubRes = await tabA.evaluate(`
          const res = await window.wp.apiFetch({
            path: '/wp/v2/pages/${homeId}/autosaves',
            method: 'POST',
            data: { title: 'Pub Autosave Check', content: '<!-- wp:paragraph --><p>Pub autosave</p><!-- /wp:paragraph -->' },
          });
          return { autosaveId: res.id, parentId: res.parent };
        `);
        assert.notEqual(autosavePubRes.autosaveId, homeId);
        assert.equal(autosavePubRes.parentId, homeId);
        assert.equal(readFileSync(indexPath, 'utf8'), pubDiskBeforeAutosave);

        // =========================================================================
        // 5. MALFORMED EXTERNAL FILE + RECOVERY (even when repaired to prior bytes)
        // =========================================================================
        const validBeforeBreak = readFileSync(indexPath, 'utf8');
        writeFileSync(indexPath, '---\ntitle: ""\nstatus: bogus\n---\n\nMalformed file.\n', 'utf8');

        await tabA.waitFor(
          'malformed file locks saving and shows persistent error notice',
          `window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-invalid-file-notice' && n.status === 'error')
            && window.wp.data.select('core/editor').isPostSavingLocked()`,
          15_000,
        );

        // Repair back to exact prior bytes -> unlocks and clears error notice cleanly
        writeFileSync(indexPath, validBeforeBreak, 'utf8');
        await tabA.waitFor(
          'repaired file unlocks editor and clears invalid notice',
          `!window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-invalid-file-notice')
            && !window.wp.data.select('core/editor').isPostSavingLocked()`,
          15_000,
        );

        // =========================================================================
        // 6. EXTERNAL DELETION + RESCUE + CANNOT RECREATE EVEN AFTER SAME-PATH REAPPEARANCE
        // =========================================================================
        const delTab = await localCtx.newPage();
        await delTab.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${deleteTargetId}&action=edit`);
        await delTab.waitForEditorReady();
        await delTab.evaluate(`
          window.wp.data.dispatch('core/editor').editPost({ title: 'Rescue Me Title' });
        `);

        const originalDeletedBytes = readFileSync(deletePath, 'utf8');
        unlinkSync(deletePath);

        await delTab.waitFor(
          'deleted file locks editor with rescue notice and removes reload/overwrite actions',
          `window.wp.data.select('core/notices').getNotices().some((n) =>
            n.id === 'gutendocs-file-deleted-notice'
            && n.content.includes('File deleted or moved. Copy your edits to rescue them.')
          )
            && !window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice')
            && window.wp.data.select('core/editor').isPostSavingLocked()
            && window.wp.data.select('core/editor').getEditedPostAttribute('title') === 'Rescue Me Title'`,
          15_000,
        );

        // Save attempt while deleted is blocked (409) and never recreates the deleted file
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

        // Recreate exact same bytes at the exact same path -> old tab STILL cannot overwrite/recreate it!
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
        await delTab.close();

        // =========================================================================
        // 6b. FIELD CLEARS ON CLEAN AUTO-REFRESH + ALL 9 DIRTY FIELDS INDEPENDENTLY
        // =========================================================================
        const homeThumbId = await tabA.evaluate(`return window.wp.data.select('core/editor').getEditedPostAttribute('featured_media') || 0;`);
        assert.ok(homeThumbId > 0, 'Expected home featured_media attachment ID for Featured Image dirty check');

        const dirtyTab = await localCtx.newPage();
        await dirtyTab.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${dirtyFieldsId}&action=edit`);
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

        // Clean auto-refresh clears order, featuredImage, and seo.title back to defaults and stays clean
        const clearedDirtyMd = [
          '---',
          'title: Dirty Fields Page',
          '---',
          '',
          'Dirty fields cleared body.',
          '',
          ':::note[Dirty Note]',
          'Initial dirty callout.',
          ':::',
          '',
        ].join('\n');
        writeFileSync(dirtyFieldsPath, clearedDirtyMd, 'utf8');
        await dirtyTab.waitFor(
          'clean auto-refresh clears order, featuredImage, and seo overrides while staying clean',
          `(() => {
            const ed = window.wp.data.select('core/editor');
            const core = window.wp.data.select('core');
            const ov = ed.getEditedPostAttribute('meta')?._gutendocs_overrides || {};
            return ed.getEditedPostContent().includes('Dirty fields cleared body.')
              && ed.getEditedPostAttribute('menu_order') === 0
              && ed.getEditedPostAttribute('featured_media') === 0
              && Object.keys(ov).length === 0
              && !ed.isEditedPostDirty()
              && !core.hasEditsForEntityRecord('postType', 'page', ${dirtyFieldsId});
          })()`,
          EDITOR_REFRESH_WAIT_MS,
          50,
        );

        const dirtyFieldCases = [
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
          {
            name: 'featured_media',
            apply: `window.wp.data.dispatch('core/editor').editPost({ featured_media: ${homeThumbId} });`,
            checkPreserved: `window.wp.data.select('core/editor').getEditedPostAttribute('featured_media') === ${homeThumbId}`,
          },
          {
            name: 'gutendocs_sidebar_overrides',
            apply: `window.wp.data.dispatch('core/editor').editPost({ meta: { _gutendocs_overrides: { seo: { title: 'Dirty Sidebar SEO' } } } });`,
            checkPreserved: `window.wp.data.select('core/editor').getEditedPostAttribute('meta')?._gutendocs_overrides?.seo?.title === 'Dirty Sidebar SEO'`,
          },
          {
            name: 'pendingMoveStem',
            apply: `
              const editorDisp = window.wp.data.dispatch('core/editor');
              const editPostDisp = window.wp.data.dispatch('core/edit-post');
              if (editPostDisp?.openGeneralSidebar) {
                editPostDisp.openGeneralSidebar('edit-post/document');
              } else if (editorDisp?.openGeneralSidebar) {
                editorDisp.openGeneralSidebar('edit-post/document');
              }
              await new Promise((r) => setTimeout(r, 250));
              let toggleBtn = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === 'Document Path');
              if (!toggleBtn) {
                const settingsBtn = document.querySelector('button[aria-label="Settings"]');
                if (settingsBtn && settingsBtn.getAttribute('aria-pressed') === 'false') {
                  settingsBtn.click();
                  await new Promise((r) => setTimeout(r, 250));
                }
                toggleBtn = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === 'Document Path');
              }
              if (toggleBtn && toggleBtn.getAttribute('aria-expanded') === 'false') {
                toggleBtn.click();
                await new Promise((r) => setTimeout(r, 250));
              }
              const labels = [...document.querySelectorAll('label')];
              const pathLabel = labels.find((l) => (l.textContent || '').includes('Path within pages/'));
              const input = pathLabel
                ? document.getElementById(pathLabel.getAttribute('for'))
                : document.querySelector('input[value="dirty-fields"]');
              if (!input) {
                throw new Error('Could not find Document Path input (labels=' + JSON.stringify(labels.map((l) => l.textContent.trim()).slice(0, 20)) + ')');
              }
              const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
              setter.call(input, 'dirty-fields-renamed');
              input.dispatchEvent(new Event('input', { bubbles: true }));
              input.dispatchEvent(new Event('change', { bubbles: true }));
              await new Promise((r) => setTimeout(r, 50));
              if (!window.gutendocsRenameImpactBridge?.hasPendingMove?.()) {
                throw new Error('pendingMoveStem did not become active');
              }
            `,
            checkPreserved: `Boolean(window.gutendocsRenameImpactBridge?.hasPendingMove?.())`,
            checkCleared: `!window.gutendocsRenameImpactBridge?.hasPendingMove?.()`,
          },
        ];

        let latestDirtyMd = clearedDirtyMd;
        for (let i = 0; i < dirtyFieldCases.length; i += 1) {
          const tc = dirtyFieldCases[i];
          await dirtyTab.evaluate(tc.apply);
          const marker = `Dirty field ${i + 1} (${tc.name}) external marker.`;
          latestDirtyMd = `${latestDirtyMd.trimEnd()}\n\n${marker}\n`;
          writeFileSync(dirtyFieldsPath, latestDirtyMd, 'utf8');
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
              && !window.wp.data.select('core').hasEditsForEntityRecord('postType', 'page', ${dirtyFieldsId})
              && (${tc.checkCleared || 'true'})`,
            EDITOR_REFRESH_WAIT_MS,
          );
        }
        await dirtyTab.close();

        // =========================================================================
        // 6c. EXTERNAL MOVE -> LOCKED RESCUE + BLOCKED SAVE (no recreation of old path)
        // =========================================================================
        const moveTab = await localCtx.newPage();
        await moveTab.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${moveMeId}&action=edit`);
        await moveTab.waitForEditorReady();
        await moveTab.evaluate(`
          window.wp.data.dispatch('core/editor').editPost({ title: 'Moved Rescue Title' });
        `);
        renameSync(movePath, movedElsewherePath);
        await moveTab.waitFor(
          'externally moved file locks old tab in rescue state and preserves unsaved title',
          `window.wp.data.select('core/notices').getNotices().some((n) =>
            n.id === 'gutendocs-file-deleted-notice'
            && n.content.includes('File deleted or moved. Copy your edits to rescue them.')
          )
            && window.wp.data.select('core/editor').isPostSavingLocked()
            && window.wp.data.select('core/editor').getEditedPostAttribute('title') === 'Moved Rescue Title'`,
          EDITOR_REFRESH_WAIT_MS,
        );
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
        await moveTab.close();

        // =========================================================================
        // 7. OFFLINE / TRANSIENT DISCONNECT RECOVERY
        // =========================================================================
        await tabB.evaluate(`
          window.wp.data.dispatch('core/editor').editPost({ title: 'Offline Preserved Edit' });
        `);
        await tabB.setOffline(true);
        await tabB.evaluate(`window.gutendocsEditorSync.pollNow();`);
        await tabB.waitFor(
          'offline notice appears while preserving unsaved edit',
          `window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-offline-notice')
            && window.wp.data.select('core/editor').getEditedPostAttribute('title') === 'Offline Preserved Edit'`,
          15_000,
        );
        await tabB.setOffline(false);
        await tabB.evaluate(`window.dispatchEvent(new Event('online'));`);
        await tabB.waitFor(
          'offline notice clears cleanly upon reconnect',
          `!window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-offline-notice')
            && window.wp.data.select('core/editor').getEditedPostAttribute('title') === 'Offline Preserved Edit'`,
          15_000,
        );
        await tabB.close();
        await tabA.close();

        // =========================================================================
        // 8. ADMIN LISTS WITHOUT RESTART (Pages, Posts, Guides + new valid + invalid diagnostics + live list polling)
        // =========================================================================
        writeFileSync(
          path.join(projectDir, 'docs', 'pages', 'brand-new-page.md'),
          '---\ntitle: Brand New Disk Page\n---\n\nAdded without restarting.\n',
          'utf8',
        );
        writeFileSync(
          path.join(projectDir, 'docs', 'pages', 'broken-page.md'),
          '---\ntitle: ""\n---\n\nInvalid blank title.\n',
          'utf8',
        );
        writeFileSync(
          path.join(projectDir, 'docs', 'posts', 'brand-new-post.md'),
          '---\ntitle: Brand New Disk Post\n---\n\nPost added live.\n',
          'utf8',
        );
        writeFileSync(
          path.join(projectDir, 'docs', 'guides', 'brand-new-guide.md'),
          '---\ntitle: Brand New Disk Guide\n---\n\nGuide added live.\n',
          'utf8',
        );

        const listTab = await localCtx.newPage();
        await listTab.navigate(`${gateway.localOrigin}/wp-admin/edit.php?post_type=page`);
        await listTab.waitFor(
          'Pages admin list shows newly created valid file, moved-elsewhere entry, and persistent error notice',
          `document.body.innerText.includes('Brand New Disk Page')
            && document.body.innerText.includes('Move Target')
            && document.body.innerText.includes('broken-page.md')
            && document.querySelector('.gutendocs-list-diagnostics-notice') !== null`,
          20_000,
        );

        // While list is open, add ANOTHER valid page on disk -> list-sync.js shows "New pages available" without auto-navigating!
        writeFileSync(
          path.join(projectDir, 'docs', 'pages', 'polled-live-page.md'),
          '---\ntitle: Polled Live Page\n---\n\nDetected while list was open.\n',
          'utf8',
        );
        await listTab.waitFor(
          'open Pages list shows New pages available notice via list-sync.js',
          `document.getElementById('gutendocs-list-updates-notice')?.innerText.includes('New pages available')`,
          15_000,
        );

        // Fix broken-page.md so error clears and verify Posts + Guides admin lists too
        unlinkSync(path.join(projectDir, 'docs', 'pages', 'broken-page.md'));
        await listTab.navigate(`${gateway.localOrigin}/wp-admin/edit.php?post_type=post`);
        await listTab.waitFor('Posts admin list shows new disk post', `document.body.innerText.includes('Brand New Disk Post')`, 15_000);
        await listTab.navigate(`${gateway.localOrigin}/wp-admin/edit.php?post_type=guide`);
        await listTab.waitFor('Guides admin list shows new disk guide', `document.body.innerText.includes('Brand New Disk Guide')`, 15_000);
        await listTab.close();

        // =========================================================================
        // 9. NEW PAGES AND POSTS CREATED INSIDE WORDPRESS (post-new.php, draft & published)
        // =========================================================================
        const createCases = [
          { url: `${gateway.localOrigin}/wp-admin/post-new.php?post_type=page`, title: 'WP Created Draft Page', status: 'draft', expectedFile: path.join(projectDir, 'docs', 'pages', 'wp-created-draft-page.md') },
          { url: `${gateway.localOrigin}/wp-admin/post-new.php?post_type=page`, title: 'WP Created Pub Page', status: 'publish', expectedFile: path.join(projectDir, 'docs', 'pages', 'wp-created-pub-page.md') },
          { url: `${gateway.localOrigin}/wp-admin/post-new.php`, title: 'WP Created Draft Post', status: 'draft', expectedFile: path.join(projectDir, 'docs', 'posts', 'wp-created-draft-post.md') },
          { url: `${gateway.localOrigin}/wp-admin/post-new.php`, title: 'WP Created Pub Post', status: 'publish', expectedFile: path.join(projectDir, 'docs', 'posts', 'wp-created-pub-post.md') },
        ];
        for (const item of createCases) {
          const p = await localCtx.newPage();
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
          await p.close();
        }
      } finally {
        await localCtx.close();
      }

      // =========================================================================
      // 10. REAL NETWORK BROWSER (ALL loopback blocked) + GD-20 + clean auto-refresh
      // =========================================================================
      const netCtx = await createBrowserContext(browser.cdp, { blockLoopback: true });
      try {
        const netPage = await netCtx.newPage();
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

        // Clean auto-refresh over network origin
        const netMarker = 'Network clean refresh check.';
        writeFileSync(indexPath, `${readFileSync(indexPath, 'utf8').trimEnd()}\n\n${netMarker}\n`, 'utf8');
        await netPage.waitFor(
          'network browser clean auto-refresh stays clean',
          `window.wp.data.select('core/editor').getEditedPostContent().includes(${JSON.stringify(netMarker)})
            && !window.wp.data.select('core/editor').isEditedPostDirty()`,
          15_000,
        );

        // Dirty conflict protection over network browser:
        // (a) stale save returns HTTP 409 and preserves unsaved text
        await netPage.evaluate(`
          window.wp.data.dispatch('core/editor').editPost({ title: 'Network Unsaved Conflict Title' });
        `);
        const netExternalConflict1 = `${readFileSync(indexPath, 'utf8').trimEnd()}\n\nNetwork conflict external edit 1.\n`;
        writeFileSync(indexPath, netExternalConflict1, 'utf8');
        await netPage.waitFor(
          'network browser shows non-dismissible conflict notice and preserves unsaved title',
          `window.wp.data.select('core/notices').getNotices().some((n) =>
            n.id === 'gutendocs-disk-conflict-notice'
            && n.isDismissible === false
            && n.content.includes('Reload from disk keeps the file and discards your unsaved editor edits.')
          ) && window.wp.data.select('core/editor').getEditedPostAttribute('title') === 'Network Unsaved Conflict Title'`,
          EDITOR_REFRESH_WAIT_MS,
        );
        const netRespBeforeStale = netPage.responses.length;
        await netPage.evaluate(`
          try { await window.wp.data.dispatch('core/editor').savePost(); } catch (_) {}
        `);
        await netPage.waitFor('network stale save settles', `!window.wp.data.select('core/editor').isSavingPost()`, 15_000);
        assert.ok(
          netPage.responses.slice(netRespBeforeStale).some((r) => r.status === 409 && r.url.includes(`/wp-json/wp/v2/pages/${homeId}`)),
          'Network stale save must return HTTP 409',
        );
        assert.equal(readFileSync(indexPath, 'utf8'), netExternalConflict1);
        assert.equal(
          await netPage.evaluate(`return window.wp.data.select('core/editor').getEditedPostAttribute('title');`),
          'Network Unsaved Conflict Title',
        );

        // (b) intervening disk edit between reviewing conflict and clicking Overwrite returns a fresh HTTP 409 with new disk hash/generation
        const netExternalConflict2 = `${netExternalConflict1.trimEnd()}\n\nNetwork conflict external edit 2.\n`;
        writeFileSync(indexPath, netExternalConflict2, 'utf8');
        const netRespBeforeIntervening = netPage.responses.length;
        await netPage.evaluate(`
          const notice = window.wp.data.select('core/notices').getNotices().find((n) => n.id === 'gutendocs-disk-conflict-notice');
          await notice.actions.find((a) => a.label === 'Overwrite file on disk').onClick();
        `);
        await netPage.waitFor('network intervening overwrite settles', `!window.wp.data.select('core/editor').isSavingPost()`, 15_000);
        assert.ok(
          netPage.responses.slice(netRespBeforeIntervening).some((r) => r.status === 409 && r.url.includes(`/wp-json/wp/v2/pages/${homeId}`)),
          'Network overwrite after intervening disk edit must return fresh HTTP 409',
        );
        assert.equal(readFileSync(indexPath, 'utf8'), netExternalConflict2);
        assert.equal(
          await netPage.evaluate(`return window.wp.data.select('core/editor').getEditedPostAttribute('title');`),
          'Network Unsaved Conflict Title',
        );

        // (c) removed file on network browser enters locked rescue state, keeps unsaved text intact, blocks save, never recreates file
        const netDelPage = await netCtx.newPage();
        await netDelPage.navigate(`${gateway.networkOrigin}/wp-admin/post.php?post=${netDeleteId}&action=edit`);
        await netDelPage.waitForEditorReady();
        await netDelPage.evaluate(`
          window.wp.data.dispatch('core/editor').editPost({ title: 'Network Rescue Title' });
        `);
        unlinkSync(netDeletePath);
        await netDelPage.waitFor(
          'network removed file locks rescue state and keeps unsaved text',
          `window.wp.data.select('core/notices').getNotices().some((n) =>
            n.id === 'gutendocs-file-deleted-notice'
            && n.content.includes('File deleted or moved. Copy your edits to rescue them.')
          )
            && window.wp.data.select('core/editor').isPostSavingLocked()
            && window.wp.data.select('core/editor').getEditedPostAttribute('title') === 'Network Rescue Title'`,
          EDITOR_REFRESH_WAIT_MS,
        );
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
        await netDelPage.close();

        assert.deepEqual(netPage.blockedLoopbackRequests, []);
        await netPage.close();
      } finally {
        await netCtx.close();
      }

      // =========================================================================
      // 11. RESTART ROUND-TRIP CHECK + `gutendocs build` STATIC HTML VERIFICATION
      // =========================================================================
      await browser.close();
      browser = null;
      await gateway.stop();
      gateway = null;
      await session.stop();
      session = null;

      session = await startPlaygroundSession({ config: loadConfig(projectDir), mode: 'edit', includeDrafts: true });
      const restartChecks = [
        ['pages/wp-created-draft-page', 'WP Created Draft Page', 'draft'],
        ['pages/wp-created-pub-page', 'WP Created Pub Page', 'publish'],
        ['posts/wp-created-draft-post', 'WP Created Draft Post', 'draft'],
        ['posts/wp-created-pub-post', 'WP Created Pub Post', 'publish'],
      ];
      for (const [key, expectedTitle, expectedStatus] of restartChecks) {
        assert.ok(session.keyToPostId[key], `${key} must round-trip across restart`);
        const doc = session.store.byKey.get(key);
        assert.ok(doc, `${key} must be tracked in store after restart`);
        assert.equal(doc.metadata.title, expectedTitle);
        assert.equal(doc.metadata.status, expectedStatus);
        assert.match(doc.postContent, /Created from post-new\.php\./);
      }
      await session.stop();
      session = null;

      // Run `gutendocs build` and time it separately from editor auto-refresh latency
      const buildStart = performance.now();
      const buildConfig = loadConfig(projectDir);
      await runBuild({ config: buildConfig, stdout: null, stderr: null });
      const buildElapsedMs = Math.round(performance.now() - buildStart);
      console.log(`[GD-29 live build metric] buildElapsedMs=${buildElapsedMs} suiteTimeoutMs=${SUITE_AND_BUILD_TIMEOUT_MS}`);
      const builtHtml = readFileSync(path.join(buildConfig.paths.output, 'index.html'), 'utf8');
      assert.match(builtHtml, /Visual Save One Title/, 'Built HTML must contain Visual Save #1');
      assert.match(builtHtml, /Updated via atomic temp\+rename swap\./, 'Built HTML must contain external Markdown edit');
      assert.match(builtHtml, /Plus Visual Save Two edit\./, 'Built HTML must contain Visual Save #2');
      assert.match(builtHtml, /Untouched Preserved Section/, 'Built HTML must contain untouched Markdown section');
      assert.match(builtHtml, /<strong>untouched<\/strong>/, 'Built HTML must preserve untouched Markdown formatting');
      assert.match(builtHtml, /<code>inline code<\/code>/, 'Built HTML must preserve untouched inline code');
    } finally {
      if (browser) await browser.close().catch(() => {});
      if (gateway) await gateway.stop().catch(() => {});
      if (session) await session.stop().catch(() => {});
      rmSync(projectDir, { recursive: true, force: true });
    }
  },
);
