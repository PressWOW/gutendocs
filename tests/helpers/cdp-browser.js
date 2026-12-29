import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_LAUNCH_TIMEOUT_MS = 20_000;
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const DEFAULT_WAIT_POLL_MS = 150;
const SIGKILL_GRACE_MS = 3_000;

const LOOPBACK_FETCH_PATTERNS = Object.freeze([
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
]);

const activeChildProcs = new Set();
const activeTempDirs = new Set();
const sharedContextTrackers = new WeakMap();
const cdpAutoAttachState = new WeakMap();
let exitCleanupRegistered = false;

function getAutoAttachState(cdp) {
  let state = cdpAutoAttachState.get(cdp);
  if (!state) {
    state = {
      allContexts: new Map(),
      autoAttachContexts: new Set(),
      enablingPromise: null,
      disablingPromise: null,
      enabled: false,
      offAttached: null,
    };
    cdpAutoAttachState.set(cdp, state);
  }
  return state;
}

function registerBrowserContextHandler(cdp, browserContextId, handler) {
  const state = getAutoAttachState(cdp);
  state.allContexts.set(browserContextId, handler);
}

async function enableAutoAttachForContext(cdp, browserContextId) {
  const state = getAutoAttachState(cdp);
  state.autoAttachContexts.add(browserContextId);

  if (!state.offAttached) {
    state.offAttached = cdp.on(undefined, 'Target.attachedToTarget', (params) => {
      const { sessionId, targetInfo, waitingForDebugger } = params ?? {};
      const ctxHandler = state.allContexts.get(targetInfo?.browserContextId);
      if (!ctxHandler || targetInfo?.type !== 'page') {
        const resume =
          waitingForDebugger && sessionId
            ? cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {})
            : Promise.resolve();
        if (sessionId) {
          resume.finally(() => {
            cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
          });
        }
        return;
      }
      ctxHandler({
        sessionId,
        targetInfo,
        waitingForDebugger: Boolean(waitingForDebugger),
      });
    });
  }

  if (state.disablingPromise) {
    await state.disablingPromise.catch(() => {});
  }

  if (!state.enabled) {
    if (!state.enablingPromise) {
      state.enablingPromise = cdp
        .send('Target.setAutoAttach', {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
        })
        .then(() => {
          state.enabled = true;
        })
        .catch((err) => {
          state.enablingPromise = null;
          throw err;
        });
    }
    try {
      await state.enablingPromise;
    } catch (err) {
      state.autoAttachContexts.delete(browserContextId);
      if (state.autoAttachContexts.size === 0 && state.offAttached) {
        state.offAttached();
        state.offAttached = null;
      }
      throw err;
    }
  }
}

async function unregisterBrowserContextHandler(cdp, browserContextId) {
  const state = cdpAutoAttachState.get(cdp);
  if (!state) return;
  state.allContexts.delete(browserContextId);
  state.autoAttachContexts.delete(browserContextId);
  if (state.autoAttachContexts.size === 0) {
    if (state.offAttached) {
      state.offAttached();
      state.offAttached = null;
    }
    if (state.enabled) {
      state.enabled = false;
      state.enablingPromise = null;
      const disabling = cdp
        .send('Target.setAutoAttach', {
          autoAttach: false,
          waitForDebuggerOnStart: false,
          flatten: true,
        })
        .catch(() => {})
        .finally(() => {
          if (state.disablingPromise === disabling) {
            state.disablingPromise = null;
          }
        });
      state.disablingPromise = disabling;
      await disabling;
    }
  }
}

function registerExitCleanup() {
  if (exitCleanupRegistered) return;
  exitCleanupRegistered = true;
  process.on('exit', () => {
    for (const proc of activeChildProcs) {
      if (proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }
    for (const dir of activeTempDirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });
}

function isExistingFile(filePath) {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Locate a Chromium binary in priority order:
 * 1. process.env.GUTENDOCS_CHROME_PATH
 * 2. Newest ~/.cache/ms-playwright/chromium-<rev>/(chrome-linux64|chrome-linux)/chrome
 * 3. System chromium / chromium-browser / google-chrome / google-chrome-stable on PATH
 */
export function findChromiumBinary() {
  const explicit = process.env.GUTENDOCS_CHROME_PATH;
  if (explicit && isExistingFile(explicit)) {
    return explicit;
  }

  const playwrightCache = path.join(os.homedir(), '.cache', 'ms-playwright');
  if (existsSync(playwrightCache)) {
    let entries = [];
    try {
      entries = readdirSync(playwrightCache);
    } catch {
      entries = [];
    }
    const candidates = entries
      .filter((entry) => /^chromium-\d+$/.test(entry))
      .sort((a, b) => Number(b.slice(9)) - Number(a.slice(9)));
    for (const dir of candidates) {
      for (const subdir of ['chrome-linux64', 'chrome-linux']) {
        const bin = path.join(playwrightCache, dir, subdir, 'chrome');
        if (isExistingFile(bin)) {
          return bin;
        }
      }
    }
  }

  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const name of ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable']) {
    for (const dir of pathDirs) {
      const candidate = path.join(dir, name);
      if (isExistingFile(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

/**
 * Return `{ path, size, mtimeMs }` for the discovered Chromium binary, or `null` if unavailable.
 */
export function getChromiumIdentity() {
  const bin = findChromiumBinary();
  if (!bin) return null;
  try {
    const st = statSync(bin);
    if (!st.isFile()) return null;
    return { path: bin, size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

/**
 * Minimal zero-dependency Chrome DevTools Protocol client over Node's built-in WebSocket.
 */
export class CdpClient {
  constructor(ws, { timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS, isShared = false, wsUrl = null } = {}) {
    this.ws = ws;
    this.timeoutMs = timeoutMs;
    this.isShared = Boolean(isShared);
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();

    const rejectAllPending = (reason) => {
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`${reason} while awaiting ${entry.method}`));
      }
      this.pending.clear();
    };

    ws.addEventListener('message', (event) => {
      const payload =
        typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8');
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
          entry.reject(
            new Error(`CDP ${entry.method} failed: ${msg.error.message} (${msg.error.code})`),
          );
        } else {
          entry.resolve(msg.result ?? {});
        }
        return;
      }

      if (msg.method) {
        const key = `${msg.sessionId ?? ''}:${msg.method}`;
        const set = this.listeners.get(key);
        if (!set) return;
        for (const fn of [...set]) {
          fn(msg.params ?? {});
        }
      }
    });

    ws.addEventListener('close', () => {
      rejectAllPending('CDP WebSocket closed');
    });

    ws.addEventListener('error', (err) => {
      const detail = err?.message ? `: ${err.message}` : '';
      rejectAllPending(`CDP WebSocket error${detail}`);
    });
  }

  static async connect(wsUrl, timeoutOrOpts = DEFAULT_CONNECT_TIMEOUT_MS) {
    const opts =
      typeof timeoutOrOpts === 'number'
        ? { timeoutMs: timeoutOrOpts }
        : (timeoutOrOpts ?? {});
    const connectTimeoutMs = opts.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const commandTimeoutMs = opts.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    const isShared = Boolean(opts.isShared);

    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onError);
        ws.removeEventListener('close', onClose);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error(`Timed out connecting to CDP at ${wsUrl}`));
      }, connectTimeoutMs);
      const onOpen = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onError = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`CDP WebSocket error: ${err?.message || 'connection failed'}`));
      };
      const onClose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`CDP WebSocket closed before opening: ${wsUrl}`));
      };
      ws.addEventListener('open', onOpen, { once: true });
      ws.addEventListener('error', onError, { once: true });
      ws.addEventListener('close', onClose, { once: true });
    });

    return new CdpClient(ws, { timeoutMs: commandTimeoutMs, isShared, wsUrl });
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = this.timeoutMs) {
    if (this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(
        new Error(`CDP WebSocket is not open (state=${this.ws.readyState}) for ${method}`),
      );
    }

    const id = this.nextId++;
    const message = sessionId ? { id, method, params, sessionId } : { id, method, params };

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

  on(sessionId, event, handler) {
    const key = `${sessionId ?? ''}:${event}`;
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(handler);
    return () => {
      set.delete(handler);
      if (set.size === 0) {
        this.listeners.delete(key);
      }
    };
  }

  async close() {
    if (this.ws.readyState !== WebSocket.OPEN && this.ws.readyState !== WebSocket.CONNECTING) {
      return;
    }
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1_000);
      timer.unref?.();
      this.ws.addEventListener(
        'close',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      try {
        this.ws.close();
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }
}

/**
 * Launch a fresh headless Chromium process with a temporary user profile and connected CDP client.
 */
export async function launchChromium({
  timeoutMs = DEFAULT_LAUNCH_TIMEOUT_MS,
  extraFlags = [],
  prefix = 'gutendocs-chrome-',
  commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
} = {}) {
  const binaryPath = findChromiumBinary();
  if (!binaryPath) {
    throw new Error(
      'No Chromium binary found (set GUTENDOCS_CHROME_PATH or install Playwright Chromium)',
    );
  }

  registerExitCleanup();
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), prefix));
  activeTempDirs.add(userDataDir);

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
    '--window-size=1440,900',
    `--user-data-dir=${userDataDir}`,
    ...extraFlags,
    'about:blank',
  ];

  const child = spawn(binaryPath, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  activeChildProcs.add(child);

  async function terminateProcAndProfile() {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      await new Promise((resolve) => {
        const force = setTimeout(() => {
          try {
            if (child.exitCode === null) child.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve();
        }, SIGKILL_GRACE_MS);
        force.unref?.();
        child.once('exit', () => {
          clearTimeout(force);
          resolve();
        });
      });
    }
    activeChildProcs.delete(child);
    try {
      rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    activeTempDirs.delete(userDataDir);
  }

  let wsUrl;
  let cdp;
  try {
    const stderrChunks = [];
    wsUrl = await new Promise((resolve, reject) => {
      const detachStderr = () => {
        child.stderr?.off('data', onStderr);
        child.stderr?.resume();
      };
      const timer = setTimeout(() => {
        detachStderr();
        reject(
          new Error(`Timed out waiting for Chromium DevTools URL.\n${stderrChunks.join('')}`),
        );
      }, timeoutMs);
      const onError = (err) => {
        clearTimeout(timer);
        detachStderr();
        reject(new Error(`Failed to spawn Chromium (${binaryPath}): ${err.message}`));
      };
      const onExit = (code, signal) => {
        clearTimeout(timer);
        detachStderr();
        reject(
          new Error(
            `Chromium exited before DevTools ready (code=${code}, signal=${signal}).\n${stderrChunks.join('')}`,
          ),
        );
      };
      const onStderr = (chunk) => {
        const text = chunk.toString('utf8');
        stderrChunks.push(text);
        const match = text.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match) {
          clearTimeout(timer);
          child.off('error', onError);
          child.off('exit', onExit);
          detachStderr();
          resolve(match[1]);
        }
      };
      child.once('error', onError);
      child.stderr.on('data', onStderr);
      child.once('exit', onExit);
    });

    cdp = await CdpClient.connect(wsUrl, {
      timeoutMs: Math.min(timeoutMs, DEFAULT_CONNECT_TIMEOUT_MS),
      commandTimeoutMs,
      isShared: false,
    });
  } catch (err) {
    await terminateProcAndProfile();
    throw err;
  }

  let closePromise = null;
  function close() {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      try {
        await cdp.send('Browser.close').catch(() => {});
      } finally {
        await cdp.close();
        await terminateProcAndProfile();
      }
    })();
    return closePromise;
  }

  return {
    cdp,
    wsUrl,
    child,
    userDataDir,
    isShared: false,
    close,
  };
}

/**
 * Connect a dedicated CdpClient WebSocket to `process.env.GUTENDOCS_SHARED_CHROME_WS` when set,
 * falling back cleanly to `launchChromium(opts)` if unset or connection fails.
 * Closing a shared connection disposes tracked browser contexts and closes only its WebSocket;
 * it never sends `Browser.close`.
 */
export async function connectSharedOrLaunchChromium(opts = {}) {
  const sharedWs = process.env.GUTENDOCS_SHARED_CHROME_WS?.trim();
  if (sharedWs) {
    try {
      const cdp = await CdpClient.connect(sharedWs, {
        timeoutMs: opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
        commandTimeoutMs: opts.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
        isShared: true,
      });
      const openContexts = new Set();
      sharedContextTrackers.set(cdp, openContexts);

      let closePromise = null;
      function close() {
        if (closePromise) return closePromise;
        closePromise = (async () => {
          try {
            for (const ctx of [...openContexts]) {
              await ctx.close().catch(() => {});
            }
          } finally {
            openContexts.clear();
            await cdp.close();
          }
        })();
        return closePromise;
      }

      return {
        cdp,
        wsUrl: sharedWs,
        child: null,
        userDataDir: null,
        isShared: true,
        close,
      };
    } catch (err) {
      const detail = err?.message || String(err);
      process.stderr.write(
        `[cdp-browser] Warning: failed to connect to GUTENDOCS_SHARED_CHROME_WS (${sharedWs}): ${detail}; falling back to launching a dedicated Chromium instance.\n`,
      );
    }
  }

  return launchChromium(opts);
}

/**
 * Create an isolated Chromium BrowserContext with optional loopback blocking, viewport override,
 * clipboard permissions, target discovery, and beforeunload auto-acceptance.
 */
export async function createBrowserContext(
  cdp,
  {
    blockLoopback = false,
    viewport = null,
    discoverTargets = false,
    autoAcceptBeforeUnload = false,
    grantClipboardOrigin = null,
  } = {},
) {
  const { browserContextId } = await cdp.send('Target.createBrowserContext', {
    disposeOnDetach: true,
  });
  const pages = new Map();
  const inflightAttachments = new Map();
  const claimedTargetIds = new Set();
  const knownUrls = new Map();
  const popupWaiters = new Set();
  let inflightNewPages = 0;
  let discoveryEnabled = false;
  let autoAttachEnabled = false;
  let closed = false;
  let closePromise = null;

  const tracker = sharedContextTrackers.get(cdp) ?? null;

  function notifyPopupWaiters(targetId, url) {
    if (targetId && url !== undefined) {
      knownUrls.set(targetId, String(url || ''));
    }
    for (const notify of [...popupWaiters]) {
      notify(targetId, targetId ? knownUrls.get(targetId) || '' : '');
    }
  }

  function resumeAndDetach(sessionId, waitingForDebugger) {
    if (!sessionId) return;
    const resume = waitingForDebugger
      ? cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {})
      : Promise.resolve();
    resume.finally(() => {
      cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    });
  }

  function handleAutoAttached({ sessionId, targetInfo, waitingForDebugger }) {
    const targetId = targetInfo?.targetId;
    if (!targetId || !sessionId || closed) {
      resumeAndDetach(sessionId, waitingForDebugger);
      return;
    }
    const existing = pages.get(targetId);
    if (existing || inflightAttachments.has(targetId)) {
      if (!existing || existing.sessionId !== sessionId) {
        resumeAndDetach(sessionId, waitingForDebugger);
      } else if (waitingForDebugger) {
        cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
      }
      return;
    }
    if (targetInfo.url !== undefined) {
      knownUrls.set(targetId, String(targetInfo.url || ''));
    }
    const attachPromise = attachTarget(targetId, { sessionId, waitingForDebugger }).catch((err) => {
      if (!closed) {
        process.stderr.write(
          `[cdp-browser] Warning: failed to auto-attach target ${targetId}: ${err?.message || err}\n`,
        );
      }
      return null;
    });
    inflightAttachments.set(targetId, attachPromise);
    attachPromise.finally(() => {
      inflightAttachments.delete(targetId);
      if (pages.has(targetId)) {
        notifyPopupWaiters(targetId, knownUrls.get(targetId));
      }
    });
  }

  registerBrowserContextHandler(cdp, browserContextId, handleAutoAttached);

  async function ensureAutoAttach() {
    if (autoAttachEnabled) return;
    await enableAutoAttachForContext(cdp, browserContextId);
    autoAttachEnabled = true;
  }

  async function ensureTargetDiscovery() {
    if (discoveryEnabled) return;
    await cdp.send('Target.setDiscoverTargets', { discover: true });
    discoveryEnabled = true;
  }

  try {
    if (grantClipboardOrigin) {
      await cdp.send('Browser.grantPermissions', {
        permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
        origin: grantClipboardOrigin,
        browserContextId,
      });
    }
    if (discoverTargets) {
      await ensureTargetDiscovery();
      await ensureAutoAttach();
    }
  } catch (err) {
    await unregisterBrowserContextHandler(cdp, browserContextId).catch(() => {});
    await cdp.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
    throw err;
  }

  async function attachTarget(
    targetId,
    { sessionId: preattachedSessionId = null, waitingForDebugger = false } = {},
  ) {
    const { sessionId } = preattachedSessionId
      ? { sessionId: preattachedSessionId }
      : await cdp.send('Target.attachToTarget', {
          targetId,
          flatten: true,
        });
    const unsubs = [];
    const pageErrors = [];
    const consoleErrors = [];
    const requests = [];
    const responses = [];
    const blockedLoopbackRequests = [];
    let acceptBeforeUnload = Boolean(autoAcceptBeforeUnload);
    let pageClosed = false;
    let debuggerResumed = !waitingForDebugger;

    const detachListeners = () => {
      for (const off of unsubs.splice(0)) {
        off();
      }
    };

    try {
      unsubs.push(
        cdp.on(undefined, 'Target.targetDestroyed', (params) => {
          if (params.targetId === targetId) {
            pageClosed = true;
            pages.delete(targetId);
            knownUrls.delete(targetId);
            detachListeners();
          }
        }),
      );
      unsubs.push(
        cdp.on(sessionId, 'Page.javascriptDialogOpening', (params) => {
          if (params.type === 'beforeunload' && acceptBeforeUnload) {
            cdp
              .send('Page.handleJavaScriptDialog', { accept: true }, sessionId)
              .catch(() => {});
          }
        }),
      );
      unsubs.push(
        cdp.on(sessionId, 'Page.frameNavigated', (params) => {
          if (params.frame && !params.frame.parentId && params.frame.url) {
            notifyPopupWaiters(targetId, params.frame.url);
          }
        }),
      );
      unsubs.push(
        cdp.on(sessionId, 'Runtime.exceptionThrown', (params) => {
          const detail = params.exceptionDetails || {};
          pageErrors.push(detail.exception?.description || detail.text || 'Uncaught exception');
        }),
      );
      unsubs.push(
        cdp.on(sessionId, 'Runtime.consoleAPICalled', (params) => {
          if (params.type === 'error') {
            consoleErrors.push(
              (params.args || []).map((a) => a.value ?? a.description ?? '').join(' '),
            );
          }
        }),
      );
      unsubs.push(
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
      unsubs.push(
        cdp.on(sessionId, 'Network.responseReceived', (params) => {
          if (params.response?.url) {
            responses.push({
              url: params.response.url,
              status: params.response.status,
            });
          }
        }),
      );

      if (blockLoopback) {
        unsubs.push(
          cdp.on(sessionId, 'Fetch.requestPaused', (params) => {
            blockedLoopbackRequests.push(params.request?.url || '');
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
      }

      if (blockLoopback) {
        await cdp.send('Fetch.enable', { patterns: LOOPBACK_FETCH_PATTERNS }, sessionId);
      }

      if (waitingForDebugger) {
        // Resume paused targets (e.g. target="_blank" popups) BEFORE Page/Runtime/Network.enable
        // so Chromium does not deadlock waiting for the opener; Fetch.enable is already active above.
        await cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId);
        debuggerResumed = true;
      }

      await cdp.send('Page.enable', {}, sessionId);
      await cdp.send('Runtime.enable', {}, sessionId);
      await cdp.send('Network.enable', {}, sessionId);

      if (viewport) {
        await cdp.send(
          'Emulation.setDeviceMetricsOverride',
          {
            width: viewport.width,
            height: viewport.height,
            deviceScaleFactor: viewport.deviceScaleFactor ?? 1,
            mobile: Boolean(viewport.mobile),
          },
          sessionId,
        );
      }
    } catch (err) {
      if (!debuggerResumed) {
        await cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
      }
      detachListeners();
      await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
      throw err;
    }

    function send(method, params = {}, timeoutMs = cdp.timeoutMs) {
      return cdp.send(method, params, sessionId, timeoutMs);
    }

    function createLoadWaiter(timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS) {
      let timer = null;
      let off = null;
      const promise = new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          off?.();
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for Page.loadEventFired`));
        }, timeoutMs);
        off = cdp.on(sessionId, 'Page.loadEventFired', () => {
          clearTimeout(timer);
          off?.();
          resolve();
        });
      });
      const cancel = () => {
        clearTimeout(timer);
        off?.();
      };
      return { promise, cancel };
    }

    function waitForLoad(timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS) {
      return createLoadWaiter(timeoutMs).promise;
    }

    function setAutoAcceptBeforeUnload(enabled) {
      acceptBeforeUnload = Boolean(enabled);
    }

    async function goto(
      url,
      { waitUntilLoad = false, timeoutMs = 30_000, acceptBeforeUnload: tempAccept } = {},
    ) {
      const hasOverride = tempAccept !== undefined;
      const prevAccept = acceptBeforeUnload;
      if (hasOverride) {
        acceptBeforeUnload = Boolean(tempAccept);
      }
      const loadWaiter = waitUntilLoad ? createLoadWaiter(timeoutMs) : null;
      try {
        const navResult = await cdp.send('Page.navigate', { url }, sessionId, timeoutMs);
        if (loadWaiter) {
          if (navResult?.errorText) {
            loadWaiter.cancel();
            throw new Error(`Navigation to ${url} failed: ${navResult.errorText}`);
          }
          await loadWaiter.promise;
        }
        return navResult;
      } catch (err) {
        loadWaiter?.cancel();
        throw err;
      } finally {
        if (hasOverride) {
          acceptBeforeUnload = prevAccept;
        }
      }
    }

    async function evaluate(fnOrExpr, opts = {}) {
      const { userGesture = false, timeoutMs = cdp.timeoutMs, args = [] } = opts;
      const expression =
        typeof fnOrExpr === 'function'
          ? `(${fnOrExpr.toString()})(...${JSON.stringify(args)})`
          : `(async () => { ${fnOrExpr} })()`;
      const res = await cdp.send(
        'Runtime.evaluate',
        {
          expression,
          awaitPromise: true,
          returnByValue: true,
          userGesture: Boolean(userGesture),
        },
        sessionId,
        timeoutMs,
      );
      if (res.exceptionDetails) {
        const desc =
          res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          'Evaluation failed';
        throw new Error(desc);
      }
      return res.result?.value;
    }

    async function waitFor(fnOrExpr, opts = {}) {
      const {
        label = 'condition',
        timeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
        pollMs = DEFAULT_WAIT_POLL_MS,
        args = [],
        onTimeout = null,
      } = opts;
      const deadline = Date.now() + timeoutMs;
      let lastError = null;
      while (Date.now() < deadline) {
        const remainingBefore = deadline - Date.now();
        if (remainingBefore <= 0) break;
        const probeTimeoutMs = Math.min(Math.max(100, remainingBefore), 5_000);
        try {
          const value =
            typeof fnOrExpr === 'function'
              ? await evaluate(fnOrExpr, { args, timeoutMs: probeTimeoutMs })
              : await evaluate(`return (${fnOrExpr});`, { timeoutMs: probeTimeoutMs });
          if (value) return value;
          lastError = null;
        } catch (err) {
          lastError = err;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, remaining)));
      }
      let diagSuffix = '';
      if (typeof onTimeout === 'function') {
        try {
          const diag = await onTimeout();
          if (diag !== undefined && diag !== null && diag !== '') {
            diagSuffix = ` | diag=${typeof diag === 'string' ? diag : JSON.stringify(diag)}`;
          }
        } catch {
          // ignore diagnostic collection failure
        }
      }
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for ${label}` +
          (lastError ? ` (last error: ${lastError.message})` : '') +
          diagSuffix,
      );
    }

    async function mouseClick(x, y) {
      const px = Math.round(x);
      const py = Math.round(y);
      await cdp.send(
        'Input.dispatchMouseEvent',
        { type: 'mouseMoved', x: px, y: py, button: 'none' },
        sessionId,
      );
      await cdp.send(
        'Input.dispatchMouseEvent',
        { type: 'mousePressed', x: px, y: py, button: 'left', clickCount: 1 },
        sessionId,
      );
      await cdp.send(
        'Input.dispatchMouseEvent',
        { type: 'mouseReleased', x: px, y: py, button: 'left', clickCount: 1 },
        sessionId,
      );
    }

    async function bringToFront() {
      await cdp.send('Page.bringToFront', {}, sessionId);
    }

    async function close() {
      if (pageClosed) return;
      pageClosed = true;
      pages.delete(targetId);
      detachListeners();
      await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    }

    const page = {
      cdp,
      send,
      targetId,
      sessionId,
      pageErrors,
      consoleErrors,
      requests,
      responses,
      blockedLoopbackRequests,
      setAutoAcceptBeforeUnload,
      goto,
      evaluate,
      waitFor,
      waitForLoad,
      mouseClick,
      pressKey: (keyOrSpec, code, keyCode, opts) => pressKey(page, keyOrSpec, code, keyCode, opts),
      bringToFront,
      close,
    };
    if (!pageClosed && !closed) {
      pages.set(targetId, page);
    } else {
      detachListeners();
      if (!pageClosed) {
        await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
      }
    }
    return page;
  }

  async function newPage() {
    inflightNewPages += 1;
    try {
      const { targetId } = await cdp.send('Target.createTarget', {
        url: 'about:blank',
        browserContextId,
      });
      claimedTargetIds.add(targetId);
      const existing = pages.get(targetId);
      if (existing) return existing;
      const inflight = inflightAttachments.get(targetId);
      if (inflight) {
        const attached = await inflight;
        if (attached) return attached;
      }
      const attachPromise = attachTarget(targetId);
      inflightAttachments.set(targetId, attachPromise);
      try {
        return await attachPromise;
      } finally {
        inflightAttachments.delete(targetId);
      }
    } finally {
      inflightNewPages -= 1;
      notifyPopupWaiters(null);
    }
  }

  async function waitForNewPage(urlSubstring, timeoutMs = 20_000, editorPage = null) {
    await ensureTargetDiscovery();
    await ensureAutoAttach();
    const seen = [];
    let offCreated;
    let offChanged;
    let notifyWaiter;
    const targetId = await new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        offCreated?.();
        offChanged?.();
        if (notifyWaiter) popupWaiters.delete(notifyWaiter);
      };
      const tryClaimTarget = (candidateId, candidateUrl) => {
        if (settled || !candidateId || claimedTargetIds.has(candidateId)) {
          return false;
        }
        if (!urlSubstring && inflightNewPages > 0) {
          return false;
        }
        const url = String(candidateUrl || knownUrls.get(candidateId) || '');
        const entry = `${candidateId}:${url}`;
        if (!seen.includes(entry)) seen.push(entry);
        if (urlSubstring && !url.includes(urlSubstring)) {
          return false;
        }
        // Wait until Target.attachedToTarget has started instrumenting (Fetch.enable before resume).
        if (!pages.has(candidateId) && !inflightAttachments.has(candidateId)) {
          return false;
        }
        claimedTargetIds.add(candidateId);
        settled = true;
        cleanup();
        resolve(candidateId);
        return true;
      };
      const checkInfo = (info) => {
        if (!info || info.type !== 'page' || info.browserContextId !== browserContextId) {
          return false;
        }
        if (info.url !== undefined) {
          knownUrls.set(info.targetId, String(info.url || ''));
        }
        return tryClaimTarget(info.targetId, info.url);
      };
      const scanAll = () => {
        for (const id of new Set([...pages.keys(), ...inflightAttachments.keys()])) {
          if (tryClaimTarget(id, knownUrls.get(id))) return true;
        }
        return false;
      };
      notifyWaiter = (candidateId, candidateUrl) => {
        if (candidateId) {
          tryClaimTarget(candidateId, candidateUrl);
        } else {
          scanAll();
        }
      };
      popupWaiters.add(notifyWaiter);
      const timer = setTimeout(async () => {
        if (settled) return;
        const liveTargets = await cdp.send('Target.getTargets').catch(() => ({ targetInfos: [] }));
        for (const info of liveTargets.targetInfos || []) {
          if (checkInfo(info)) return;
        }
        if (scanAll()) return;
        settled = true;
        cleanup();
        const editorState =
          editorPage && typeof editorPage.evaluate === 'function'
            ? await editorPage
                .evaluate('return window.gutendocsWriterPreview?.getState?.() ?? null;')
                .catch((err) => ({ evalError: err.message }))
            : null;
        reject(
          new Error(
            `Timed out waiting for popup tab matching ${urlSubstring} (seen: ${seen.join(', ') || 'none'}; editorState: ${JSON.stringify(editorState)})`,
          ),
        );
      }, timeoutMs);
      offCreated = cdp.on(undefined, 'Target.targetCreated', (params) => checkInfo(params.targetInfo));
      offChanged = cdp.on(undefined, 'Target.targetInfoChanged', (params) =>
        checkInfo(params.targetInfo),
      );
      if (!scanAll()) {
        cdp
          .send('Target.getTargets')
          .then((res) => {
            for (const info of res.targetInfos || []) {
              if (checkInfo(info)) break;
            }
          })
          .catch(() => {});
      }
    });
    const inflight = inflightAttachments.get(targetId);
    if (inflight) {
      const attached = await inflight;
      if (attached) return attached;
    }
    const existing = pages.get(targetId);
    if (existing) return existing;
    throw new Error(`Popup target ${targetId} closed before attachment completed`);
  }

  async function waitForTargetClosed(targetId, timeoutMs = 15_000) {
    if (!pages.has(targetId) || cdp.ws.readyState !== WebSocket.OPEN) {
      pages.delete(targetId);
      return;
    }
    try {
      await ensureTargetDiscovery();
    } catch (err) {
      if (cdp.ws.readyState !== WebSocket.OPEN) {
        pages.delete(targetId);
        return;
      }
      throw err;
    }
    if (!pages.has(targetId) || cdp.ws.readyState !== WebSocket.OPEN) {
      pages.delete(targetId);
      return;
    }
    await new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        off();
        cdp.ws.removeEventListener('close', onWsClose);
      };
      const finish = () => {
        if (settled) return;
        settled = true;
        cleanup();
        pages.delete(targetId);
        resolve();
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`Timed out waiting for target ${targetId} to close`));
      }, timeoutMs);
      const off = cdp.on(undefined, 'Target.targetDestroyed', (params) => {
        if (params.targetId === targetId) {
          finish();
        }
      });
      const onWsClose = () => {
        finish();
      };
      cdp.ws.addEventListener('close', onWsClose, { once: true });
      if (!pages.has(targetId) || cdp.ws.readyState !== WebSocket.OPEN) {
        finish();
      }
    });
  }

  function close() {
    if (closePromise) return closePromise;
    closed = true;
    tracker?.delete(ctx);
    closePromise = (async () => {
      try {
        for (const page of [...pages.values()]) {
          await page.close().catch(() => {});
        }
      } finally {
        autoAttachEnabled = false;
        await unregisterBrowserContextHandler(cdp, browserContextId).catch(() => {});
        await cdp.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
      }
    })();
    return closePromise;
  }

  const ctx = {
    browserContextId,
    newPage,
    waitForNewPage,
    waitForTargetClosed,
    close,
    get isClosed() {
      return closed;
    },
  };
  tracker?.add(ctx);
  return ctx;
}

/**
 * Dismiss the Gutenberg Welcome Guide modal either via WP data stores (`mode: 'store'`, default)
 * or by clicking the real close button (`mode: 'click'`).
 */
export async function dismissWelcomeGuide(
  page,
  {
    mode = 'store',
    closeSelector = '.edit-post-welcome-guide button[aria-label="Close"], .components-modal__frame button[aria-label="Close"]',
    timeoutMs = 5_000,
  } = {},
) {
  if (mode === 'store') {
    await page.evaluate(`
      const prefSelect = window.wp?.data?.select?.('core/preferences');
      const prefDispatch = window.wp?.data?.dispatch?.('core/preferences');
      if (prefSelect?.get?.('core/edit-post', 'welcomeGuide') && prefDispatch?.set) {
        prefDispatch.set('core/edit-post', 'welcomeGuide', false);
      }
      const editPostSelect = window.wp?.data?.select?.('core/edit-post');
      const editPostDispatch = window.wp?.data?.dispatch?.('core/edit-post');
      if (editPostSelect?.isFeatureActive?.('welcomeGuide') && editPostDispatch?.toggleFeature) {
        editPostDispatch.toggleFeature('welcomeGuide');
      }
    `);
    return { mode: 'store', dismissed: true };
  }

  if (mode === 'click') {
    const welcomeFeatureActive = Boolean(
      await page.evaluate(
        `return Boolean(
          window.wp?.data?.select?.('core/edit-post')?.isFeatureActive?.('welcomeGuide')
          || window.wp?.data?.select?.('core/preferences')?.get?.('core/edit-post', 'welcomeGuide')
        );`,
      ),
    );
    const visibleExpr = `(() => {
      const btn = document.querySelector(${JSON.stringify(closeSelector)});
      if (!btn) return false;
      const r = btn.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    })()`;
    let appeared = false;
    if (welcomeFeatureActive) {
      try {
        await page.waitFor(visibleExpr, {
          label: 'Welcome Guide close button',
          timeoutMs,
          pollMs: 100,
        });
        appeared = true;
      } catch {
        appeared = false;
      }
    } else {
      appeared = Boolean(await page.evaluate(`return ${visibleExpr};`));
    }
    if (appeared) {
      const rect = await page.evaluate(
        `const btn = document.querySelector(${JSON.stringify(closeSelector)});
         if (!btn) return null;
         btn.scrollIntoView({ block: 'center', inline: 'center' });
         const r = btn.getBoundingClientRect();
         return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };`,
        { userGesture: true },
      );
      if (rect && rect.width > 0 && rect.height > 0) {
        await page.mouseClick(rect.x, rect.y);
        await page.waitFor(`!document.querySelector('.edit-post-welcome-guide')`, {
          label: 'Welcome Guide dismissed',
          timeoutMs: 10_000,
          pollMs: 100,
        });
      } else {
        appeared = false;
      }
    }
    return { mode: 'click', welcomeFeatureActive, appeared, dismissed: appeared };
  }

  throw new Error(`Unsupported dismissWelcomeGuide mode: ${JSON.stringify(mode)}`);
}

const STATIC_MIME_BY_EXT = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.woff2': 'font/woff2',
});

/**
 * Start a lightweight local HTTP server serving static files from `rootDir`.
 * Handles clean directory routes (`/` -> `index.html`), traversal rejection, and 204 `/favicon.ico`.
 */
export function startStaticServer(rootDir) {
  const resolvedRoot = path.resolve(rootDir);
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      let reqPath;
      try {
        reqPath = decodeURIComponent((req.url || '/').split('?')[0]);
      } catch {
        res.writeHead(400);
        res.end('Bad Request');
        return;
      }
      let target = path.resolve(resolvedRoot, reqPath.replace(/^\/+/, ''));
      if (reqPath.endsWith('/') || !path.extname(target)) {
        target = path.join(target, 'index.html');
      }
      if (!target.startsWith(resolvedRoot + path.sep) && target !== resolvedRoot) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      if (reqPath === '/favicon.ico' && !existsSync(target)) {
        res.writeHead(204);
        res.end();
        return;
      }
      if (!existsSync(target) || !statSync(target).isFile()) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const ext = path.extname(target).toLowerCase();
      res.writeHead(200, { 'Content-Type': STATIC_MIME_BY_EXT[ext] || 'application/octet-stream' });
      res.end(readFileSync(target));
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        origin: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

/**
 * Dispatch a keyboard press (keyDown/rawKeyDown + keyUp) via CDP on a raw or wrapped page.
 * Accepts either an options object `{ key, code, keyCode, text, modifiers, bringToFront, rawKeyDown }`
 * or positional `(page, key, code, keyCode, modifiersOrTextOrOpts)`.
 */
export async function pressKey(page, keyOrSpec, code, keyCode, opts) {
  const target = page?.raw && typeof page.raw.send === 'function' ? page.raw : page;
  let spec;
  if (typeof keyOrSpec === 'string') {
    const extra =
      typeof opts === 'number'
        ? { modifiers: opts }
        : typeof opts === 'string'
          ? { text: opts }
          : (opts ?? {});
    spec = { key: keyOrSpec, code: code ?? keyOrSpec, keyCode: keyCode ?? 0, ...extra };
  } else {
    spec = keyOrSpec;
  }
  const {
    key,
    code: keyCodeName = key,
    keyCode: vKey = 0,
    text = '',
    modifiers = 0,
    bringToFront = false,
    rawKeyDown = false,
  } = spec;
  if (bringToFront) {
    await target.send('Page.bringToFront');
  }
  const down = {
    type: text ? 'keyDown' : (rawKeyDown ? 'rawKeyDown' : 'keyDown'),
    key,
    code: keyCodeName,
    windowsVirtualKeyCode: vKey,
    nativeVirtualKeyCode: vKey,
  };
  if (modifiers) down.modifiers = modifiers;
  if (text) {
    down.text = text;
    down.unmodifiedText = text;
  }
  await target.send('Input.dispatchKeyEvent', down);
  const up = {
    type: 'keyUp',
    key,
    code: keyCodeName,
    windowsVirtualKeyCode: vKey,
    nativeVirtualKeyCode: vKey,
  };
  if (modifiers) up.modifiers = modifiers;
  await target.send('Input.dispatchKeyEvent', up);
}
