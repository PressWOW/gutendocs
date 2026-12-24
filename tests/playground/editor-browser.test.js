import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  cpSync,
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
import { fileURLToPath } from 'node:url';
import { runBuild } from '../../src/build/index.js';
import { loadConfig } from '../../src/config/index.js';
import { startEditGateway, startPlaygroundSession } from '../../src/playground/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FIXTURE_DIR = path.join(REPO_ROOT, 'tests', 'fixtures', 'builtin-blocks');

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

/**
 * Locate a Chromium binary in priority order:
 * 1. process.env.GUTENDOCS_CHROME_PATH
 * 2. Newest ~/.cache/ms-playwright/chromium-*\/chrome-linux64/chrome
 * 3. System chromium / chromium-browser / google-chrome on PATH
 */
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

/**
 * Minimal zero-dependency Chrome DevTools Protocol client over Node's built-in WebSocket.
 */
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
        if (msg.error) {
          entry.reject(new Error(`CDP ${entry.method} failed: ${msg.error.message} (${msg.error.code})`));
        } else {
          entry.resolve(msg.result ?? {});
        }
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
      return Promise.reject(new Error(`CDP WebSocket is not open (state=${this.ws.readyState}) for ${method}`));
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
      try {
        this.ws.send(JSON.stringify(message));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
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

/**
 * Launch a fresh headless Chromium process with a temporary user profile and return a connected CDP client.
 */
async function launchHeadlessChromium(binaryPath) {
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-chrome-profile-'));
  const args = [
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
  ];

  const proc = spawn(binaryPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  async function terminateProcAndProfile() {
    if (proc.exitCode === null && !proc.killed) {
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      await new Promise((resolve) => {
        const force = setTimeout(() => {
          try {
            if (proc.exitCode === null) proc.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve();
        }, 3000);
        force.unref?.();
        proc.once('exit', () => {
          clearTimeout(force);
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
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for Chromium DevTools URL.\n${stderrChunks.join('')}`));
      }, 20_000);

      proc.once('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`Failed to spawn Chromium (${binaryPath}): ${err.message}`));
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
        reject(new Error(`Chromium exited before DevTools ready (code=${code}, signal=${signal}).\n${stderrChunks.join('')}`));
      });
    });

    cdp = await CdpClient.connect(wsUrl);
  } catch (err) {
    await terminateProcAndProfile();
    throw err;
  }

  return {
    cdp,
    async close() {
      try {
        await cdp.send('Browser.close').catch(() => {});
      } finally {
        await cdp.close();
        await terminateProcAndProfile();
      }
    },
  };
}

/**
 * Create an isolated browser context + page session with error, console, network, and optional loopback-blocking hooks.
 */
async function openBrowserPage(cdp, { blockLoopback = false } = {}) {
  const { browserContextId } = await cdp.send('Target.createBrowserContext', {
    disposeOnDetach: true,
  });
  let targetId = null;
  const unsubscribers = [];

  async function cleanupTarget() {
    for (const off of unsubscribers.splice(0)) {
      off();
    }
    if (targetId) {
      await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
      targetId = null;
    }
    await cdp.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
  }

  let sessionId;
  const pageErrors = [];
  const consoleErrors = [];
  const requests = [];
  const responses = [];
  const blockedLoopbackRequests = [];

  try {
    ({ targetId } = await cdp.send('Target.createTarget', {
      url: 'about:blank',
      browserContextId,
    }));
    ({ sessionId } = await cdp.send('Target.attachToTarget', {
      targetId,
      flatten: true,
    }));

    unsubscribers.push(
      cdp.on(sessionId, 'Runtime.exceptionThrown', (params) => {
        const detail = params.exceptionDetails || {};
        const msg = detail.exception?.description || detail.text || 'Uncaught exception';
        pageErrors.push(msg);
      }),
    );

    unsubscribers.push(
      cdp.on(sessionId, 'Runtime.consoleAPICalled', (params) => {
        if (params.type === 'error') {
          const text = (params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
          consoleErrors.push(text);
        }
      }),
    );

    unsubscribers.push(
      cdp.on(sessionId, 'Network.requestWillBeSent', (params) => {
        if (params.request?.url) {
          requests.push({
            url: params.request.url,
            method: params.request.method || 'GET',
          });
        }
      }),
    );

    unsubscribers.push(
      cdp.on(sessionId, 'Network.responseReceived', (params) => {
        if (params.response?.url) {
          responses.push({
            url: params.response.url,
            status: params.response.status,
          });
        }
      }),
    );

    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Network.enable', {}, sessionId);

    if (blockLoopback) {
      unsubscribers.push(
        cdp.on(sessionId, 'Fetch.requestPaused', (params) => {
          const url = params.request?.url || '';
          blockedLoopbackRequests.push(url);
          cdp
            .send(
              'Fetch.failRequest',
              {
                requestId: params.requestId,
                errorReason: 'ConnectionRefused',
              },
              sessionId,
            )
            .catch(() => {});
        }),
      );

      await cdp.send(
        'Fetch.enable',
        {
          patterns: [
            { urlPattern: 'http://127.0.0.1/*' },
            { urlPattern: 'http://127.0.0.1:*/*' },
            { urlPattern: 'http://localhost/*' },
            { urlPattern: 'http://localhost:*/*' },
            { urlPattern: 'http://[::1]/*' },
            { urlPattern: 'http://[::1]:*/*' },
            { urlPattern: 'https://127.0.0.1/*' },
            { urlPattern: 'https://127.0.0.1:*/*' },
            { urlPattern: 'https://localhost/*' },
            { urlPattern: 'https://localhost:*/*' },
            { urlPattern: 'https://[::1]/*' },
            { urlPattern: 'https://[::1]:*/*' },
          ],
        },
        sessionId,
      );
    }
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
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Evaluation failed';
      throw new Error(desc);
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
    throw new Error(
      `Timed out after ${timeoutMs}ms waiting for ${label}` +
        (lastError ? ` (last error: ${lastError.message})` : ''),
    );
  }

  async function navigate(url) {
    await cdp.send('Page.navigate', { url }, sessionId);
  }

  async function reload() {
    const reloadToken = `reload-${Date.now()}-${Math.random()}`;
    await evaluate(`window.__gutendocsReloadToken = ${JSON.stringify(reloadToken)};`);
    const loadFired = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error('Timed out waiting for Page.loadEventFired after reload'));
      }, 30_000);
      const off = cdp.on(sessionId, 'Page.loadEventFired', () => {
        clearTimeout(timer);
        off();
        resolve();
      });
    });
    await cdp.send('Page.reload', { ignoreCache: true }, sessionId);
    await loadFired;
    await waitFor(
      'fresh document context after reload',
      `window.__gutendocsReloadToken !== ${JSON.stringify(reloadToken)}`,
      15_000,
    );
  }

  async function waitForEditorReady(expectedPostId = null) {
    const postIdCheck =
      expectedPostId !== null
        ? `\n        && Number(window.gutendocsEditorState?.postId) === ${Number(expectedPostId)}\n        && Number(window.wp.data.select('core/editor')?.getCurrentPostId?.()) === ${Number(expectedPostId)}`
        : '';
    await waitFor(
      expectedPostId !== null
        ? `Gutenberg editor readiness (post ${expectedPostId})`
        : 'Gutenberg editor readiness',
      `window.location.pathname.includes('/wp-admin/post.php')
        && typeof window.wp !== 'undefined'
        && Boolean(window.wp.blocks)
        && Boolean(window.wp.data)
        && typeof window.gutendocsEditorState !== 'undefined'${postIdCheck}
        && Boolean(window.wp.data.select('core/block-editor'))
        && window.wp.data.select('core/block-editor').getBlocks().length > 0`,
      60_000,
    );
    // Dismiss welcome guide modal if active so editor canvas stays unobstructed
    await evaluate(`
      const editPostSelect = window.wp.data.select('core/edit-post');
      const editPostDispatch = window.wp.data.dispatch('core/edit-post');
      if (editPostSelect?.isFeatureActive?.('welcomeGuide') && editPostDispatch?.toggleFeature) {
        editPostDispatch.toggleFeature('welcomeGuide');
      }
    `);
  }

  async function close() {
    await cleanupTarget();
  }

  return {
    sessionId,
    pageErrors,
    consoleErrors,
    requests,
    responses,
    blockedLoopbackRequests,
    evaluate,
    waitFor,
    navigate,
    reload,
    waitForEditorReady,
    close,
  };
}

function createTempFixtureCopy() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-browser-fixture-'));
  cpSync(FIXTURE_DIR, dir, { recursive: true });
  const indexMd = readFileSync(path.join(dir, 'docs', 'pages', 'index.md'), 'utf8');
  const remoteMd = indexMd
    .replace('title: Built-in Blocks Fixture', 'title: Remote Sync Blocks Fixture')
    .replace('order: 1', 'order: 2')
    .replace(':::note[Important note]', ':::warning[Initial remote callout]');
  writeFileSync(path.join(dir, 'docs', 'pages', 'remote-sync.md'), remoteMd, 'utf8');
  return dir;
}

function buildIsolatedIndexSnapshot(sourceProjectDir) {
  const buildDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-browser-build-'));
  cpSync(path.join(sourceProjectDir, 'gutendocs.json'), path.join(buildDir, 'gutendocs.json'));
  mkdirSync(path.join(buildDir, 'docs', 'pages'), { recursive: true });
  cpSync(
    path.join(sourceProjectDir, 'docs', 'pages', 'index.md'),
    path.join(buildDir, 'docs', 'pages', 'index.md'),
  );
  return buildDir;
}

const CHROME_BINARY = findChromiumBinary();
const SKIP_REASON =
  process.env.GUTENDOCS_SKIP_LIVE_PLAYGROUND === '1'
    ? 'GUTENDOCS_SKIP_LIVE_PLAYGROUND=1'
    : !CHROME_BINARY && !process.env.CI
      ? 'No headless Chromium binary found (set GUTENDOCS_CHROME_PATH to enable)'
      : false;

describe(
  'Chromium regression: built-in blocks, visual edit/save/build, and remote network conflict sync',
  { concurrency: false, skip: SKIP_REASON },
  () => {
    let projectDir = null;
    let indexMdPath = null;
    let originalIndexMd = null;
    let session = null;
    let gateway = null;
    let browser = null;
    let privatePlaygroundRe = null;
    const anyLoopbackRe = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;

    before(
      async () => {
        assert.ok(CHROME_BINARY, 'Chromium binary is required when running browser regression tests in CI');

        projectDir = createTempFixtureCopy();
        indexMdPath = path.join(projectDir, 'docs', 'pages', 'index.md');
        originalIndexMd = readFileSync(indexMdPath, 'utf8');

        const config = loadConfig(projectDir);
        session = await startPlaygroundSession({
          config,
          mode: 'edit',
          includeDrafts: true,
        });

        gateway = await startEditGateway({
          session,
          host: '0.0.0.0',
          port: 0,
        });
        assert.ok(gateway.networkOrigin, 'expected non-null networkOrigin when gateway binds to 0.0.0.0');

        privatePlaygroundRe = new RegExp(
          `^https?://(?:127\\.0\\.0\\.1|localhost):${session.playgroundPort}(?:/|$)`,
          'i',
        );

        browser = await launchHeadlessChromium(CHROME_BINARY);
        console.log('[editor-browser stage] edit session, gateway, and Chromium ready');
      },
      { timeout: 120_000 },
    );

    after(
      async () => {
        if (browser) await browser.close().catch(() => {});
        if (gateway) await gateway.stop().catch(() => {});
        if (session) await session.stop().catch(() => {});
        if (projectDir) {
          try {
            rmSync(projectDir, { recursive: true, force: true });
          } catch {
            // ignore
          }
        }
      },
      { timeout: 30_000 },
    );

    it(
      'local browser: 8 built-in blocks, visual edit/save/reopen, byte preservation, clean auto-refresh, and static build output',
      { timeout: 180_000 },
      async () => {
        let buildProjectDir = null;
        const localPage = await openBrowserPage(browser.cdp, { blockLoopback: false });
        try {
          const localLaunch = gateway.issueLaunchUrl(gateway.localOrigin);
          await localPage.navigate(localLaunch.url);
          await localPage.waitForEditorReady();

          // 1. Zero uncaught exceptions or console errors (no "wp is not defined")
          assert.deepEqual(localPage.pageErrors, [], `Unexpected page errors in local editor: ${localPage.pageErrors.join('; ')}`);
          assert.deepEqual(
            localPage.consoleErrors,
            [],
            `Unexpected console errors in local editor: ${localPage.consoleErrors.join('; ')}`,
          );

          // 2. Zero requests to private Playground loopback port; editor-sync.js loaded from local gateway origin
          const privateLeaksLocal = localPage.requests.filter((r) => privatePlaygroundRe.test(r.url));
          assert.deepEqual(
            privateLeaksLocal,
            [],
            `Local editor leaked requests to private Playground port: ${JSON.stringify(privateLeaksLocal)}`,
          );
          assert.ok(
            localPage.responses.some(
              (r) =>
                r.status === 200 &&
                r.url.startsWith(`${gateway.localOrigin}/wp-content/mu-plugins/gutendocs-bridge/assets/editor-sync.js`),
            ),
            'Expected editor-sync.js to load with HTTP 200 from local gateway origin',
          );

          // 3. All 8 built-in blocks registered, zero core/missing, zero invalid blocks, and valid insertion rules
          // Wait for container blocks (tabs, cards) to mount InnerBlocks in the editor canvas iframe
          // so Gutenberg populates per-block blockListSettings before querying canInsertBlockType().
          await localPage.waitFor(
            'container block InnerBlocks mount (blockListSettings)',
            `(() => {
              const be = window.wp.data.select('core/block-editor');
              const blocks = be.getBlocks();
              const tabs = blocks.find((b) => b.name === 'gutendocs/tabs');
              const cards = blocks.find((b) => b.name === 'gutendocs/cards');
              if (!tabs || !cards) return false;
              return Boolean(be.getBlockListSettings(tabs.clientId)) && Boolean(be.getBlockListSettings(cards.clientId));
            })()`,
            20_000,
          );

          const blockInspection = await localPage.evaluate(`
            const registeredNames = window.wp.blocks.getBlockTypes().map((b) => b.name);
            const be = window.wp.data.select('core/block-editor');
            const allBlocks = [];
            function walk(list) {
              for (const block of list) {
                allBlocks.push({
                  clientId: block.clientId,
                  name: block.name,
                  isValid: block.isValid,
                  attributes: block.attributes,
                });
                if (block.innerBlocks?.length) walk(block.innerBlocks);
              }
            }
            walk(be.getBlocks());

            const tabsBlock = allBlocks.find((b) => b.name === 'gutendocs/tabs');
            const cardsBlock = allBlocks.find((b) => b.name === 'gutendocs/cards');
            const iframe = document.querySelector('iframe[name="editor-canvas"]');
            const canvasDoc = iframe?.contentDocument || document;
            const renderedTypes = [...canvasDoc.querySelectorAll('[data-type^="gutendocs/"]')].map((el) =>
              el.getAttribute('data-type'),
            );

            return {
              registeredNames,
              parsedNames: allBlocks.map((b) => b.name),
              renderedTypes,
              missingBlocks: allBlocks.filter((b) => b.name === 'core/missing'),
              invalidBlocks: allBlocks.filter((b) => b.isValid === false),
              tabsSettings: tabsBlock ? be.getBlockListSettings(tabsBlock.clientId) : null,
              cardsSettings: cardsBlock ? be.getBlockListSettings(cardsBlock.clientId) : null,
              tabDef: {
                parent: window.wp.blocks.getBlockType('gutendocs/tab')?.parent ?? null,
                allowedBlocks: window.wp.blocks.getBlockType('gutendocs/tabs')?.allowedBlocks ?? null,
              },
              insertion: {
                rootCallout: be.canInsertBlockType('gutendocs/callout'),
                rootTabs: be.canInsertBlockType('gutendocs/tabs'),
                rootCode: be.canInsertBlockType('gutendocs/code'),
                rootSteps: be.canInsertBlockType('gutendocs/steps'),
                rootCards: be.canInsertBlockType('gutendocs/cards'),
                rootSince: be.canInsertBlockType('gutendocs/since'),
                rootTab: be.canInsertBlockType('gutendocs/tab'),
                rootCard: be.canInsertBlockType('gutendocs/card'),
                tabInTabs: tabsBlock ? be.canInsertBlockType('gutendocs/tab', tabsBlock.clientId) : false,
                cardInTabs: tabsBlock ? be.canInsertBlockType('gutendocs/card', tabsBlock.clientId) : true,
                cardInCards: cardsBlock ? be.canInsertBlockType('gutendocs/card', cardsBlock.clientId) : false,
                tabInCards: cardsBlock ? be.canInsertBlockType('gutendocs/tab', cardsBlock.clientId) : true,
              },
            };
          `);

          for (const name of BUILTIN_BLOCK_NAMES) {
            assert.ok(
              blockInspection.registeredNames.includes(name),
              `Expected ${name} to be registered in wp.blocks.getBlockTypes()`,
            );
            assert.ok(
              blockInspection.parsedNames.includes(name),
              `Expected ${name} to be parsed in fixture document`,
            );
            assert.ok(
              blockInspection.renderedTypes.includes(name),
              `Expected ${name} to render visually in Gutenberg canvas (rendered: ${JSON.stringify(blockInspection.renderedTypes)})`,
            );
          }
          assert.deepEqual(blockInspection.missingBlocks, [], 'Expected zero core/missing blocks');
          assert.deepEqual(blockInspection.invalidBlocks, [], 'Expected zero invalid/recovery blocks');

          // Insertion rules
          assert.equal(blockInspection.insertion.rootCallout, true);
          assert.equal(blockInspection.insertion.rootTabs, true);
          assert.equal(blockInspection.insertion.rootCode, true);
          assert.equal(blockInspection.insertion.rootSteps, true);
          assert.equal(blockInspection.insertion.rootCards, true);
          assert.equal(blockInspection.insertion.rootSince, true);
          assert.equal(blockInspection.insertion.rootTab, false, 'gutendocs/tab must not be insertable at root');
          assert.equal(blockInspection.insertion.rootCard, false, 'gutendocs/card must not be insertable at root');
          assert.equal(
            blockInspection.insertion.tabInTabs,
            true,
            `gutendocs/tab must be insertable inside gutendocs/tabs (tabsSettings=${JSON.stringify(blockInspection.tabsSettings)}, tabDef=${JSON.stringify(blockInspection.tabDef)})`,
          );
          assert.equal(blockInspection.insertion.cardInTabs, false, 'gutendocs/card must not be insertable inside gutendocs/tabs');
          assert.equal(
            blockInspection.insertion.cardInCards,
            true,
            `gutendocs/card must be insertable inside gutendocs/cards (cardsSettings=${JSON.stringify(blockInspection.cardsSettings)})`,
          );
          assert.equal(blockInspection.insertion.tabInCards, false, 'gutendocs/tab must not be insertable inside gutendocs/cards');
          console.log('[editor-browser stage] local canvas open and 8 built-in blocks verified');

          // 4. Visually edit all 6 block families (covering all 8 blocks) and save
          await localPage.evaluate(`
            const beSelect = window.wp.data.select('core/block-editor');
            const beDispatch = window.wp.data.dispatch('core/block-editor');

            function findFirst(list, name) {
              for (const block of list) {
                if (block.name === name) return block;
                if (block.innerBlocks?.length) {
                  const nested = findFirst(block.innerBlocks, name);
                  if (nested) return nested;
                }
              }
              return null;
            }

            const rootBlocks = beSelect.getBlocks();
            const callout = findFirst(rootBlocks, 'gutendocs/callout');
            const tabs = findFirst(rootBlocks, 'gutendocs/tabs');
            const firstTab = tabs ? findFirst(tabs.innerBlocks, 'gutendocs/tab') : null;
            const code = findFirst(rootBlocks, 'gutendocs/code');
            const steps = findFirst(rootBlocks, 'gutendocs/steps');
            const firstStepItem = steps ? findFirst(steps.innerBlocks, 'core/list-item') : null;
            const cards = findFirst(rootBlocks, 'gutendocs/cards');
            const firstCard = cards ? findFirst(cards.innerBlocks, 'gutendocs/card') : null;
            const firstCardParagraph = firstCard ? findFirst(firstCard.innerBlocks, 'core/paragraph') : null;
            const since = findFirst(rootBlocks, 'gutendocs/since');

            if (!callout || !firstTab || !code || !firstStepItem || !firstCard || !firstCardParagraph || !since) {
              throw new Error('Could not locate all built-in blocks for editing');
            }

            beDispatch.updateBlockAttributes(callout.clientId, {
              tone: 'warning',
              title: 'Updated warning title',
            });
            beDispatch.updateBlockAttributes(firstTab.clientId, {
              label: 'NPM CLI',
            });
            beDispatch.updateBlockAttributes(code.clientId, {
              title: 'src/updated-config.ts',
              content: "export const config = { mode: 'edited' };",
            });
            beDispatch.updateBlockAttributes(firstStepItem.clientId, {
              content: 'Prepare the updated workspace.',
            });
            beDispatch.updateBlockAttributes(firstCard.clientId, {
              title: 'Updated Guide Card',
            });
            beDispatch.updateBlockAttributes(firstCardParagraph.clientId, {
              content: 'Explore the updated documentation guide.',
            });
            beDispatch.updateBlockAttributes(since.clientId, {
              version: 'v2.5',
            });

            window.wp.data.dispatch('core/editor').savePost();
          `);

          await localPage.waitFor(
            'post save completion',
            `!window.wp.data.select('core/editor').isSavingPost()
              && !window.wp.data.select('core/editor').isEditedPostDirty()`,
            30_000,
          );

          // 5. Verify saved Markdown reflects every visual edit AND preserves untouched Markdown byte-for-byte
          const savedMd = readFileSync(indexMdPath, 'utf8');
          assert.match(savedMd, /:::warning\[Updated warning title\]/);
          assert.match(savedMd, /"label":"NPM CLI"/);
          assert.match(savedMd, /```ts title="src\/updated-config\.ts"\nexport const config = \{ mode: 'edited' \};\n```/);
          assert.match(savedMd, /1\. Prepare the updated workspace\./);
          assert.match(savedMd, /"title":"Updated Guide Card"/);
          assert.match(savedMd, /Explore the updated documentation guide\./);
          assert.match(savedMd, /:::since \{"version":"v2\.5"\}/);

          // Byte-for-byte preservation checks on untouched sections
          const untouchedOverview =
            '## Overview\n\nThis **untouched** overview keeps *exact* `Markdown` formatting and an [Example Reference](https://example.com/reference).\n\n- Preserved bullet alpha\n- Preserved bullet beta';
          const untouchedReference =
            '## Untouched Reference\n\n| Component | Syntax | Notes |\n| :--- | :---: | ---: |\n| Table | GFM | Kept byte-for-byte |\n| Code | Plain fence | Stays `core/code` |\n\n```json\n{\n  "preserved": true\n}\n```';
          assert.ok(originalIndexMd.includes(untouchedOverview));
          assert.ok(originalIndexMd.includes(untouchedReference));
          assert.ok(savedMd.includes(untouchedOverview), 'Untouched overview section must be preserved byte-for-byte');
          assert.ok(savedMd.includes(untouchedReference), 'Untouched reference section must be preserved byte-for-byte');

          // Snapshot isolated index document for static build verification
          buildProjectDir = buildIsolatedIndexSnapshot(projectDir);
          console.log('[editor-browser stage] visual edit, save, and byte preservation complete');

          // 6. Reload editor and verify zero core/missing, zero invalid blocks, and all edits persisted
          await localPage.reload();
          await localPage.waitForEditorReady();

          assert.deepEqual(localPage.pageErrors, [], `Unexpected page errors after reload: ${localPage.pageErrors.join('; ')}`);
          assert.deepEqual(localPage.consoleErrors, [], `Unexpected console errors after reload: ${localPage.consoleErrors.join('; ')}`);

          const afterReload = await localPage.evaluate(`
            const be = window.wp.data.select('core/block-editor');
            const allBlocks = [];
            function walk(list) {
              for (const block of list) {
                allBlocks.push({ name: block.name, isValid: block.isValid, attributes: block.attributes });
                if (block.innerBlocks?.length) walk(block.innerBlocks);
              }
            }
            walk(be.getBlocks());
            return {
              missingCount: allBlocks.filter((b) => b.name === 'core/missing').length,
              invalidCount: allBlocks.filter((b) => b.isValid === false).length,
              callout: allBlocks.find((b) => b.name === 'gutendocs/callout')?.attributes,
              firstTab: allBlocks.find((b) => b.name === 'gutendocs/tab')?.attributes,
              code: allBlocks.find((b) => b.name === 'gutendocs/code')?.attributes,
              firstCard: allBlocks.find((b) => b.name === 'gutendocs/card')?.attributes,
              since: allBlocks.find((b) => b.name === 'gutendocs/since')?.attributes,
            };
          `);
          assert.equal(afterReload.missingCount, 0);
          assert.equal(afterReload.invalidCount, 0);
          assert.equal(afterReload.callout?.tone, 'warning');
          assert.equal(afterReload.callout?.title, 'Updated warning title');
          assert.equal(afterReload.firstTab?.label, 'NPM CLI');
          assert.equal(afterReload.code?.title, 'src/updated-config.ts');
          assert.equal(afterReload.firstCard?.title, 'Updated Guide Card');
          assert.equal(afterReload.since?.version, 'v2.5');

          // 7. Local clean auto-refresh sanity check: external disk edit -> auto-refreshes cleanly with zero conflict banner
          const localExternalMarker = 'Local external edit marker.';
          writeFileSync(indexMdPath, `${savedMd.trimEnd()}\n\n${localExternalMarker}\n`, 'utf8');

          await localPage.waitFor(
            'local clean editor auto-refreshes from disk and stays clean',
            `window.wp.blocks.serialize(window.wp.data.select('core/block-editor').getBlocks()).includes(${JSON.stringify(localExternalMarker)})
              && !window.wp.data.select('core/editor').isEditedPostDirty()
              && !window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice')`,
            15_000,
          );
        } finally {
          await localPage.close();
        }
        console.log('[editor-browser stage] reload persistence and local clean auto-refresh complete');

        // STATIC BUILD VERIFICATION on the saved visual edits snapshot
        try {
          const buildConfig = loadConfig(buildProjectDir);
          await runBuild({ config: buildConfig, stdout: null, stderr: null });

          const builtIndexHtml = readFileSync(path.join(buildConfig.paths.output, 'index.html'), 'utf8');
          assert.match(builtIndexHtml, /data-tone="warning"/);
          assert.match(builtIndexHtml, /Updated warning title/);
          assert.match(builtIndexHtml, /NPM CLI/);
          assert.match(builtIndexHtml, /src\/updated-config\.ts/);
          assert.match(builtIndexHtml, /Prepare the updated workspace\./);
          assert.match(builtIndexHtml, /Updated Guide Card/);
          assert.match(builtIndexHtml, /Explore the updated documentation guide\./);
          assert.match(builtIndexHtml, /<span>v2\.5<\/span>/);
          assert.match(builtIndexHtml, /Kept byte-for-byte/);
          console.log('[editor-browser stage] static runBuild() verification complete');
        } finally {
          if (buildProjectDir) {
            try {
              rmSync(buildProjectDir, { recursive: true, force: true });
            } catch {
              // ignore
            }
          }
        }
      },
    );

    it(
      'remote network browser (loopback blocked): 8 built-in blocks, clean auto-refresh, conflict 409, reload, and explicit overwrite',
      { timeout: 180_000 },
      async () => {
        const remoteDocId = session.keyToPostId['pages/remote-sync'];
        const remoteMdPath = path.join(projectDir, 'docs', 'pages', 'remote-sync.md');
        const remotePage = await openBrowserPage(browser.cdp, { blockLoopback: true });
        try {
          const remoteLaunch = gateway.issueLaunchUrl(gateway.networkOrigin);
          await remotePage.navigate(remoteLaunch.url);
          await remotePage.waitForEditorReady();
          await remotePage.navigate(`${gateway.networkOrigin}/wp-admin/post.php?post=${remoteDocId}&action=edit`);
          await remotePage.waitForEditorReady(remoteDocId);

          // 1. Zero blocked loopback requests & zero loopback URLs in network log
          assert.deepEqual(
            remotePage.blockedLoopbackRequests,
            [],
            `Remote network client attempted loopback requests: ${JSON.stringify(remotePage.blockedLoopbackRequests)}`,
          );
          const loopbackLeaks = remotePage.requests.filter((r) => anyLoopbackRe.test(r.url));
          assert.deepEqual(
            loopbackLeaks,
            [],
            `Remote network client requested loopback URLs: ${JSON.stringify(loopbackLeaks)}`,
          );

          // 2. editor-sync.js loaded cleanly from networkOrigin
          assert.ok(
            remotePage.responses.some(
              (r) =>
                r.status === 200 &&
                r.url.startsWith(`${gateway.networkOrigin}/wp-content/mu-plugins/gutendocs-bridge/assets/editor-sync.js`),
            ),
            `Expected editor-sync.js to load with HTTP 200 from ${gateway.networkOrigin}`,
          );

          // 3. Zero console/page errors and all 8 blocks registered & valid over network URL
          assert.deepEqual(remotePage.pageErrors, [], `Unexpected page errors in remote editor: ${remotePage.pageErrors.join('; ')}`);
          assert.deepEqual(
            remotePage.consoleErrors,
            [],
            `Unexpected console errors in remote editor: ${remotePage.consoleErrors.join('; ')}`,
          );

          const remoteBlocks = await remotePage.evaluate(`
            const registeredNames = window.wp.blocks.getBlockTypes().map((b) => b.name);
            const allBlocks = [];
            function walk(list) {
              for (const block of list) {
                allBlocks.push({ name: block.name, isValid: block.isValid });
                if (block.innerBlocks?.length) walk(block.innerBlocks);
              }
            }
            walk(window.wp.data.select('core/block-editor').getBlocks());
            return {
              registeredNames,
              missingBlocks: allBlocks.filter((b) => b.name === 'core/missing'),
              invalidBlocks: allBlocks.filter((b) => b.isValid === false),
            };
          `);
          for (const name of BUILTIN_BLOCK_NAMES) {
            assert.ok(
              remoteBlocks.registeredNames.includes(name),
              `Expected ${name} to be registered in remote network editor`,
            );
          }
          assert.deepEqual(remoteBlocks.missingBlocks, [], 'Expected zero core/missing blocks in remote editor');
          assert.deepEqual(remoteBlocks.invalidBlocks, [], 'Expected zero invalid blocks in remote editor');

          // 4. Clean remote auto-refresh -> picks up external disk edit automatically and stays clean
          const diskBeforeAuto = readFileSync(remoteMdPath, 'utf8');
          const remoteAutoMarker = 'Remote clean auto-refresh marker.';
          const diskAfterAuto = `${diskBeforeAuto.trimEnd()}\n\n${remoteAutoMarker}\n`;
          writeFileSync(remoteMdPath, diskAfterAuto, 'utf8');

          await remotePage.waitFor(
            'remote clean editor auto-refreshes and remains clean',
            `window.wp.blocks.serialize(window.wp.data.select('core/block-editor').getBlocks()).includes(${JSON.stringify(remoteAutoMarker)})
              && !window.wp.data.select('core/editor').isEditedPostDirty()
              && !window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice')`,
            15_000,
          );

          // 5. Dirty remote editor + external edit on disk -> triggers conflict warning notice (never silently replaces edits)
          await remotePage.evaluate(`
            const beSelect = window.wp.data.select('core/block-editor');
            const beDispatch = window.wp.data.dispatch('core/block-editor');
            const callout = beSelect.getBlocks().find((b) => b.name === 'gutendocs/callout');
            beDispatch.updateBlockAttributes(callout.clientId, { title: 'Stale Save Attempt' });
          `);

          const remoteExternalA = 'Remote external edit marker A.';
          const diskWithConflictA = `${diskAfterAuto.trimEnd()}\n\n${remoteExternalA}\n`;
          writeFileSync(remoteMdPath, diskWithConflictA, 'utf8');

          await remotePage.waitFor(
            'remote conflict warning notice after external edit A while dirty',
            `window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice' && n.status === 'warning')`,
            15_000,
          );

          // 5b. Stale save returns HTTP 409 without overwriting disk
          const responseCountBeforeStaleSave = remotePage.responses.length;
          await remotePage.evaluate(`
            try {
              await window.wp.data.dispatch('core/editor').savePost();
            } catch (_) {
              // Expected HTTP 409 conflict rejection
            }
          `);

          const staleDeadline = Date.now() + 15_000;
          let sawConflict409 = false;
          while (Date.now() < staleDeadline) {
            const staleResponses = remotePage.responses.slice(responseCountBeforeStaleSave);
            if (staleResponses.some((r) => r.status === 409 && r.url.includes('/wp-json/wp/v2/pages/'))) {
              sawConflict409 = true;
              break;
            }
            await new Promise((r) => setTimeout(r, 100));
          }

          await remotePage.waitFor(
            'stale save completion',
            `!window.wp.data.select('core/editor').isSavingPost()`,
            15_000,
          );

          const staleResponses = remotePage.responses.slice(responseCountBeforeStaleSave);
          assert.ok(
            sawConflict409,
            `Expected HTTP 409 on stale save, got: ${JSON.stringify(staleResponses)}`,
          );
          assert.equal(
            readFileSync(remoteMdPath, 'utf8'),
            diskWithConflictA,
            'Stale save must NOT overwrite external disk edit',
          );

          // 6. Trigger "Reload from disk" -> refreshes editor content, clears conflict notice, AND leaves editor clean
          await remotePage.evaluate(`
            const notice = window.wp.data.select('core/notices').getNotices().find((n) => n.id === 'gutendocs-disk-conflict-notice');
            const reloadAction = notice?.actions?.find((a) => a.label === 'Reload from disk');
            if (!reloadAction || typeof reloadAction.onClick !== 'function') {
              throw new Error('Reload from disk action missing on remote conflict notice');
            }
            await reloadAction.onClick();
          `);

          await remotePage.waitFor(
            'remote reload refreshes blocks from disk and leaves editor clean',
            `!window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice')
              && !window.wp.data.select('core/editor').isEditedPostDirty()
              && window.wp.blocks.serialize(window.wp.data.select('core/block-editor').getBlocks()).includes(${JSON.stringify(remoteExternalA)})`,
            15_000,
          );

          // 7. Dirty remote editor -> second external edit -> notice reappears -> explicit "Overwrite file on disk" succeeds
          await remotePage.evaluate(`
            const beSelect = window.wp.data.select('core/block-editor');
            const beDispatch = window.wp.data.dispatch('core/block-editor');
            const callout = beSelect.getBlocks().find((b) => b.name === 'gutendocs/callout');
            beDispatch.updateBlockAttributes(callout.clientId, { title: 'Network Overwrite Title' });
          `);

          const remoteExternalB = 'Remote external edit marker B.';
          writeFileSync(remoteMdPath, `${diskWithConflictA.trimEnd()}\n\n${remoteExternalB}\n`, 'utf8');

          await remotePage.waitFor(
            'remote conflict warning notice after external edit B while dirty',
            `window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice')`,
            15_000,
          );

          await remotePage.evaluate(`
            const notice = window.wp.data.select('core/notices').getNotices().find((n) => n.id === 'gutendocs-disk-conflict-notice');
            const overwriteAction = notice?.actions?.find((a) => a.label === 'Overwrite file on disk');
            if (!overwriteAction || typeof overwriteAction.onClick !== 'function') {
              throw new Error('Overwrite file on disk action missing on remote conflict notice');
            }
            await overwriteAction.onClick();
          `);

          await remotePage.waitFor(
            'explicit overwrite save completion',
            `!window.wp.data.select('core/editor').isSavingPost()
              && !window.wp.data.select('core/editor').isEditedPostDirty()
              && !window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice')`,
            20_000,
          );

          const diskAfterOverwrite = readFileSync(remoteMdPath, 'utf8');
          assert.match(diskAfterOverwrite, /:::warning\[Network Overwrite Title\]/);

          // Final zero-loopback assertion across the entire remote session
          assert.deepEqual(
            remotePage.blockedLoopbackRequests,
            [],
            `Remote network session attempted loopback requests: ${JSON.stringify(remotePage.blockedLoopbackRequests)}`,
          );
        } finally {
          await remotePage.close();
        }
        console.log('[editor-browser stage] remote network context and conflict/overwrite complete');
      },
    );
  },
);
