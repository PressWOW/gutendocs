import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  copyFileSync,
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
import { buildPostContent, discoverBlocks } from '../../src/blocks/index.js';
import { attachPlainCodeCopyScript, emitCodeViewScript } from '../../src/build/client.js';
import { parseDocument } from '../../src/content/index.js';
import {
  populateGutendocsSlots,
  renderThemeTemplate,
  SAMPLE_SLOTS,
  THEME_DIR,
  wpToKebabCase,
} from '../theme/fixture.js';

const REPO_ROOT = path.resolve(THEME_DIR, '../..');
const CODE_BLOCK_STYLE_PATH = path.join(REPO_ROOT, 'src/blocks/code/style.css');
const CODE_BLOCK_VIEW_PATH = path.join(REPO_ROOT, 'src/blocks/code/view.js');
const SAMPLE_ENHANCED_CODE = ':::note[Before you begin]\nCreate a project folder.\n:::';

const activeChildProcs = new Set();
const activeTempDirs = new Set();

process.on('exit', () => {
  for (const proc of activeChildProcs) {
    if (proc.exitCode === null && !proc.killed) {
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

const LONG_PLAIN_COMMAND = [
  'kestrel verify --manifest "/var/backups/2026-12-24/prod & staging/daily-snapshot.json" --filter \'status != "ok" && count > 0\' --out <summary>',
  '  --checksum sha256 --strict',
].join('\n');

function compactStyleCss(cssText) {
  return cssText.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ').trim();
}

/**
 * Locate a Chromium binary in priority order:
 * 1. process.env.GUTENDOCS_CHROME_PATH
 * 2. Newest ~/.cache/ms-playwright/chromium-*\/chrome-linux64|chrome-linux/chrome
 * 3. System chromium / chromium-browser / google-chrome / google-chrome-stable on PATH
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

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();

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
      const timer = setTimeout(
        () => reject(new Error(`Timed out connecting to CDP at ${wsUrl}`)),
        timeoutMs,
      );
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

  send(method, params = {}, sessionId = undefined, timeoutMs = 15_000) {
    if (this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(
        new Error(`CDP WebSocket is not open (state=${this.ws.readyState}) for ${method}`),
      );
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

async function launchHeadlessChromium(binaryPath) {
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-code-copy-profile-'));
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
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ];

  const proc = spawn(binaryPath, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  activeChildProcs.add(proc);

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
    activeChildProcs.delete(proc);
    rmSync(userDataDir, { recursive: true, force: true });
    activeTempDirs.delete(userDataDir);
  }

  let cdp;
  try {
    const stderrChunks = [];
    const wsUrl = await new Promise((resolve, reject) => {
      const detachStderr = () => {
        proc.stderr?.off('data', onStderr);
        proc.stderr?.resume();
      };
      const timer = setTimeout(() => {
        detachStderr();
        reject(new Error(`Timed out waiting for Chromium DevTools URL.\n${stderrChunks.join('')}`));
      }, 20_000);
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
          proc.off('error', onError);
          proc.off('exit', onExit);
          detachStderr();
          resolve(match[1]);
        }
      };
      proc.once('error', onError);
      proc.stderr.on('data', onStderr);
      proc.once('exit', onExit);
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

function buildThemeJsonGlobalStylesCss(themeJson) {
  const decls = [];
  for (const entry of themeJson.settings?.color?.palette ?? []) {
    decls.push(`--wp--preset--color--${wpToKebabCase(entry.slug)}: ${entry.color};`);
  }
  for (const entry of themeJson.settings?.typography?.fontFamilies ?? []) {
    decls.push(`--wp--preset--font-family--${wpToKebabCase(entry.slug)}: ${entry.fontFamily};`);
  }
  for (const entry of themeJson.settings?.typography?.fontSizes ?? []) {
    const size = typeof entry.fluid === 'object' && entry.fluid?.max ? entry.fluid.max : entry.size;
    decls.push(`--wp--preset--font-size--${wpToKebabCase(entry.slug)}: ${size};`);
  }
  for (const entry of themeJson.settings?.spacing?.spacingSizes ?? []) {
    decls.push(`--wp--preset--spacing--${wpToKebabCase(entry.slug)}: ${entry.size};`);
  }
  function walkCustom(obj, prefix) {
    for (const [key, value] of Object.entries(obj ?? {})) {
      const next = [...prefix, wpToKebabCase(key)];
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        walkCustom(value, next);
      } else {
        decls.push(`--wp--custom--${next.join('--')}: ${value};`);
      }
    }
  }
  walkCustom(themeJson.settings?.custom, []);

  const bodyTypo = themeJson.styles?.typography ?? {};
  const bodyColor = themeJson.styles?.color ?? {};
  const codeBlock = themeJson.styles?.blocks?.['core/code'] ?? {};

  return [
    `:root { ${decls.join(' ')} }`,
    `body {` +
      (bodyColor.background ? ` background-color: ${bodyColor.background};` : '') +
      (bodyColor.text ? ` color: ${bodyColor.text};` : '') +
      (bodyTypo.fontFamily ? ` font-family: ${bodyTypo.fontFamily};` : '') +
      (bodyTypo.fontSize ? ` font-size: ${bodyTypo.fontSize};` : '') +
      (bodyTypo.lineHeight ? ` line-height: ${bodyTypo.lineHeight};` : '') +
      ` }`,
    // Match WordPress core block styles that load before theme CSS so theme.json styles.css overrides are exercised directly.
    '.wp-block-code code { display: block; font-family: inherit; overflow-wrap: break-word; white-space: pre-wrap; }',
    '.wp-block-code {' +
      (codeBlock.color?.background ? ` background-color: ${codeBlock.color.background};` : '') +
      (codeBlock.color?.text ? ` color: ${codeBlock.color.text};` : '') +
      (codeBlock.border?.color
        ? ` border: ${codeBlock.border.width ?? '1px'} ${codeBlock.border.style ?? 'solid'} ${codeBlock.border.color};`
        : '') +
      (codeBlock.border?.radius ? ` border-radius: ${codeBlock.border.radius};` : '') +
      (codeBlock.typography?.fontFamily ? ` font-family: ${codeBlock.typography.fontFamily};` : '') +
      (codeBlock.typography?.fontSize ? ` font-size: ${codeBlock.typography.fontSize};` : '') +
      (codeBlock.typography?.lineHeight ? ` line-height: ${codeBlock.typography.lineHeight};` : '') +
      ' }',
  ].join('\n');
}

function buildRenderedPage(stagingDir) {
  const registry = discoverBlocks();
  const markdown = [
    '---',
    'title: Plain Code Copy Regression',
    '---',
    '',
    'Run the verification command below:',
    '',
    '```sh',
    LONG_PLAIN_COMMAND,
    '```',
    '',
  ].join('\n');

  const doc = parseDocument(Buffer.from(markdown), registry);
  const contentHtml = buildPostContent(doc).replace(/<!--\s*\/?wp:[\s\S]*?-->/g, '').trim();
  assert.match(contentHtml, /<pre class="wp-block-code"><code>[\s\S]*<\/code><\/pre>/);
  assert.doesNotMatch(contentHtml, /data-gd-code/);

  const rawHtml = renderThemeTemplate('page', {
    siteTitle: 'Gutendocs',
    title: 'Plain Code Copy Regression',
    contentHtml,
  });

  const themeJson = JSON.parse(readFileSync(path.join(THEME_DIR, 'theme.json'), 'utf8'));
  const styleCss = readFileSync(path.join(THEME_DIR, 'style.css'), 'utf8');
  assert.equal(
    themeJson.styles?.css,
    compactStyleCss(styleCss),
    'src/theme/theme.json styles.css must stay synced with src/theme/style.css',
  );

  const wpBaseCss = buildThemeJsonGlobalStylesCss(themeJson);
  const withWpStyles = rawHtml.replace(
    /<style id="gutendocs-theme-css">[\s\S]*?<\/style>/,
    `<style id="global-styles-inline-css">\n${wpBaseCss}\n</style>\n<style id="gutendocs-theme-css">\n${themeJson.styles.css}\n</style>`,
  );
  assert.ok(
    withWpStyles.includes(themeJson.styles.css),
    'expected rendered HTML to include theme.json styles.css',
  );

  const { html: slottedHtml } = populateGutendocsSlots(withWpStyles, SAMPLE_SLOTS, {
    indexable: true,
  });
  const ast = parse5.parse(slottedHtml);

  let emittedRel = null;
  const attached = attachPlainCodeCopyScript(ast, {
    outputRelPath: 'index.html',
    ensureScript: () => {
      if (!emittedRel) {
        emittedRel = emitCodeViewScript(stagingDir).relPath;
      }
      return emittedRel;
    },
  });
  assert.equal(attached, true, 'expected plain core/code copy script to be attached');
  assert.ok(emittedRel, 'expected view.js asset to be emitted into staging dir');

  writeFileSync(path.join(stagingDir, 'index.html'), parse5.serialize(ast), 'utf8');
}

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function renderEnhancedCodeFixturePage({ title, contentHtml }) {
  const themeJson = JSON.parse(readFileSync(path.join(THEME_DIR, 'theme.json'), 'utf8'));
  const styleCss = readFileSync(path.join(THEME_DIR, 'style.css'), 'utf8');
  assert.equal(
    themeJson.styles?.css,
    compactStyleCss(styleCss),
    'src/theme/theme.json styles.css must stay synced with src/theme/style.css',
  );

  const wpBaseCss = buildThemeJsonGlobalStylesCss(themeJson);
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)} - Gutendocs</title>`,
    `<style id="global-styles-inline-css">\n${wpBaseCss}\n</style>`,
    `<style id="gutendocs-theme-css">\n${themeJson.styles.css}\n</style>`,
    '<link rel="stylesheet" href="assets/code-style.css">',
    '</head>',
    '<body>',
    '<main id="gd-main-content" class="wp-site-blocks">',
    `<h1>${escapeHtml(title)}</h1>`,
    `<div class="entry-content wp-block-post-content">\n${contentHtml}\n</div>`,
    '</main>',
    '<script defer src="assets/code-view.js"></script>',
    '</body>',
    '</html>',
  ].join('\n');
}

function buildEnhancedCodeFixturePages(stagingDir) {
  const assetsDir = path.join(stagingDir, 'assets');
  mkdirSync(assetsDir, { recursive: true });
  copyFileSync(CODE_BLOCK_STYLE_PATH, path.join(assetsDir, 'code-style.css'));
  copyFileSync(CODE_BLOCK_VIEW_PATH, path.join(assetsDir, 'code-view.js'));

  const registry = discoverBlocks();
  const sampleMd = [
    '---',
    'title: Enhanced Code Fixture',
    '---',
    '',
    '```md title="sample.md"',
    SAMPLE_ENHANCED_CODE,
    '```',
    '',
  ].join('\n');
  const sampleDoc = parseDocument(Buffer.from(sampleMd), registry);
  const sampleContentHtml = buildPostContent(sampleDoc, { blocks: registry.blocks })
    .replace(/<!--\s*\/?wp:[\s\S]*?-->/g, '')
    .trim();
  assert.match(sampleContentHtml, /<div class="wp-block-gutendocs-code gd-code" data-gd-code/);
  writeFileSync(
    path.join(stagingDir, 'enhanced.html'),
    renderEnhancedCodeFixturePage({
      title: 'Enhanced Code Fixture',
      contentHtml: sampleContentHtml,
    }),
    'utf8',
  );

  const overflowMd = [
    '---',
    'title: Enhanced Code Overflow Fixture',
    '---',
    '',
    '```sh title="overflow.sh"',
    LONG_PLAIN_COMMAND,
    '```',
    '',
  ].join('\n');
  const overflowDoc = parseDocument(Buffer.from(overflowMd), registry);
  const overflowContentHtml = buildPostContent(overflowDoc, { blocks: registry.blocks })
    .replace(/<!--\s*\/?wp:[\s\S]*?-->/g, '')
    .trim();
  assert.match(overflowContentHtml, /<div class="wp-block-gutendocs-code gd-code" data-gd-code/);
  writeFileSync(
    path.join(stagingDir, 'enhanced-overflow.html'),
    renderEnhancedCodeFixturePage({
      title: 'Enhanced Code Overflow Fixture',
      contentHtml: overflowContentHtml,
    }),
    'utf8',
  );
}

function mimeTypeFor(filePath) {
  if (filePath.endsWith('.html')) return 'text/html; charset=utf-8';
  if (filePath.endsWith('.js')) return 'application/javascript; charset=utf-8';
  if (filePath.endsWith('.css')) return 'text/css; charset=utf-8';
  if (filePath.endsWith('.svg')) return 'image/svg+xml';
  return 'application/octet-stream';
}

function startStaticServer(rootDir) {
  const server = http.createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0];
    const rel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
    const full = path.resolve(rootDir, rel);
    if (!full.startsWith(rootDir + path.sep) && full !== rootDir) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    if (!existsSync(full) || !statSync(full).isFile()) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    res.writeHead(200, { 'Content-Type': mimeTypeFor(full) });
    res.end(readFileSync(full));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        origin: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(done);
          }),
      });
    });
  });
}

async function openRenderedPage(cdp, origin, { width = 420, height = 844, routePath = '/' } = {}) {
  const { browserContextId } = await cdp.send('Target.createBrowserContext', {
    disposeOnDetach: true,
  });
  let targetId = null;
  const unsubscribers = [];
  const pageErrors = [];
  const consoleErrors = [];

  async function cleanup() {
    for (const off of unsubscribers.splice(0)) off();
    if (targetId) {
      await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
      targetId = null;
    }
    await cdp.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
  }

  let sessionId;
  try {
    await cdp.send('Browser.grantPermissions', {
      permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
      origin,
      browserContextId,
    });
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
        const d = params.exceptionDetails || {};
        pageErrors.push(d.exception?.description || d.text || 'Uncaught exception');
      }),
    );
    unsubscribers.push(
      cdp.on(sessionId, 'Runtime.consoleAPICalled', (params) => {
        if (params.type === 'error') {
          consoleErrors.push(
            (params.args || []).map((a) => a.value ?? a.description ?? '').join(' '),
          );
        }
      }),
    );

    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send(
      'Emulation.setDeviceMetricsOverride',
      { width, height, deviceScaleFactor: 1, mobile: false },
      sessionId,
    );

    const loadDone = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`Timed out loading ${origin}${routePath}`));
      }, 15_000);
      const off = cdp.on(sessionId, 'Page.loadEventFired', () => {
        clearTimeout(timer);
        off();
        resolve();
      });
    });
    await cdp.send('Page.navigate', { url: `${origin}${routePath}` }, sessionId);
    await loadDone;
  } catch (err) {
    await cleanup();
    throw err;
  }

  async function evaluate(body) {
    const res = await cdp.send(
      'Runtime.evaluate',
      {
        expression: `(async () => { ${body} })()`,
        awaitPromise: true,
        returnByValue: true,
      },
      sessionId,
    );
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Evaluation failed',
      );
    }
    return res.result?.value;
  }

  async function waitFor(label, predicateExpr, timeoutMs = 8_000, intervalMs = 50) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        const val = await evaluate(`return (${predicateExpr});`);
        if (val) return val;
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

  async function clickCopyButton(selector = '.gd-plain-code__copy') {
    const rect = await evaluate(`
      const btn = document.querySelector(${JSON.stringify(selector)});
      if (!btn) throw new Error('Copy button not found: ' + ${JSON.stringify(selector)});
      btn.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    `);
    await cdp.send(
      'Input.dispatchMouseEvent',
      { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 },
      sessionId,
    );
    await cdp.send(
      'Input.dispatchMouseEvent',
      { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 },
      sessionId,
    );
  }

  async function measurePlainCode() {
    return evaluate(`
      const pre = document.querySelector('.gd-plain-code pre.wp-block-code');
      const btn = document.querySelector('.gd-plain-code__copy');
      const status = document.querySelector('.gd-code__status[role="status"]');
      return {
        scrollLeft: pre.scrollLeft,
        clientWidth: pre.clientWidth,
        scrollWidth: pre.scrollWidth,
        buttonWidth: btn.getBoundingClientRect().width,
        buttonText: btn.textContent,
        copiedAttr: btn.getAttribute('data-copied'),
        errorAttr: btn.getAttribute('data-copy-error'),
        statusText: status ? status.textContent : null,
      };
    `);
  }

  async function setScrollLeft(value) {
    return evaluate(`
      const pre = document.querySelector('.gd-plain-code pre.wp-block-code');
      pre.scrollLeft = ${Number(value)};
      return {
        scrollLeft: pre.scrollLeft,
        clientWidth: pre.clientWidth,
        scrollWidth: pre.scrollWidth,
      };
    `);
  }

  async function readClipboard() {
    return evaluate(`return await navigator.clipboard.readText();`);
  }

  async function seedClipboard(sentinel) {
    assert.notEqual(sentinel, LONG_PLAIN_COMMAND, 'sentinel must differ from LONG_PLAIN_COMMAND');
    await evaluate(`await navigator.clipboard.writeText(${JSON.stringify(sentinel)});`);
    const current = await readClipboard();
    assert.equal(current, sentinel, 'expected clipboard sentinel before clicking Copy');
  }

  return {
    pageErrors,
    consoleErrors,
    evaluate,
    waitFor,
    clickCopyButton,
    measurePlainCode,
    setScrollLeft,
    readClipboard,
    seedClipboard,
    close: cleanup,
  };
}

function assertPinnedToEnd(state, label) {
  assert.ok(
    Math.abs(state.scrollLeft + state.clientWidth - state.scrollWidth) <= 1,
    `expected scroll pinned to end (${label}): ${JSON.stringify(state)}`,
  );
}

const CHROME_BINARY = findChromiumBinary();
const SKIP_REASON =
  process.env.GUTENDOCS_SKIP_BROWSER_TESTS === '1' && !process.env.CI
    ? 'Skipped via GUTENDOCS_SKIP_BROWSER_TESTS=1'
    : false;

describe(
  'rendered Chromium regression: plain code block copy and scroll stability',
  { concurrency: false, skip: SKIP_REASON },
  () => {
    let stagingDir = null;
    let server = null;
    let browser = null;

    before(
      async () => {
        assert.ok(
          CHROME_BINARY,
          'Chromium binary is required for tests/blocks/code-copy-browser.test.js (set GUTENDOCS_CHROME_PATH, or GUTENDOCS_SKIP_BROWSER_TESTS=1 outside CI)',
        );
        stagingDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-code-copy-dist-'));
        activeTempDirs.add(stagingDir);
        buildRenderedPage(stagingDir);
        buildEnhancedCodeFixturePages(stagingDir);
        server = await startStaticServer(stagingDir);
        browser = await launchHeadlessChromium(CHROME_BINARY);
      },
      { timeout: 30_000 },
    );

    after(
      async () => {
        if (browser) await browser.close().catch(() => {});
        if (server) await server.close().catch(() => {});
        if (stagingDir) {
          try {
            rmSync(stagingDir, { recursive: true, force: true });
          } catch {
            // ignore
          }
          activeTempDirs.delete(stagingDir);
        }
      },
      { timeout: 15_000 },
    );

    it(
      'end scroll: exact multiline copy and stable scroll/width through Copy, Copied!, and reset',
      { timeout: 25_000 },
      async () => {
        const page = await openRenderedPage(browser.cdp, server.origin, { width: 420, height: 844 });
        try {
          await page.waitFor(
            'plain code progressive enhancement',
            `Boolean(document.querySelector('.gd-plain-code .gd-plain-code__copy') && document.querySelector('.gd-code__status[role="status"]'))`,
          );

          const initial = await page.measurePlainCode();
          assert.equal(initial.buttonText, 'Copy');
          assert.ok(
            initial.scrollWidth > initial.clientWidth + 40,
            `expected overflowing code block, got scrollWidth=${initial.scrollWidth}, clientWidth=${initial.clientWidth}`,
          );

          await page.seedClipboard('sentinel-end-copy');
          await page.setScrollLeft(initial.scrollWidth - initial.clientWidth);
          const before = await page.measurePlainCode();
          assert.ok(
            before.scrollLeft > 20,
            `expected scrolled-right position, got scrollLeft=${before.scrollLeft}`,
          );
          assertPinnedToEnd(before, 'before');

          await page.clickCopyButton();
          await page.waitFor(
            'Copied! state',
            `document.querySelector('.gd-plain-code__copy').textContent === 'Copied!'
              && document.querySelector('.gd-plain-code__copy').getAttribute('data-copied') === 'true'
              && document.querySelector('.gd-code__status[role="status"]').textContent === 'Copied to clipboard.'`,
          );

          const during = await page.measurePlainCode();
          const copied = await page.readClipboard();
          assert.equal(copied, LONG_PLAIN_COMMAND, 'clipboard must contain the exact multiline command');
          assertPinnedToEnd(during, 'during Copied!');
          assert.ok(
            Math.abs(during.scrollLeft - before.scrollLeft) <= 1,
            `expected no scrollLeft jump during Copied!: before=${before.scrollLeft} during=${during.scrollLeft}`,
          );
          assert.ok(
            Math.abs(during.clientWidth - before.clientWidth) <= 1,
            `expected no <pre> clientWidth shrink during Copied!: before=${before.clientWidth} during=${during.clientWidth}`,
          );
          assert.ok(
            Math.abs(during.buttonWidth - before.buttonWidth) <= 1,
            `expected stable copy button width during Copied!: before=${before.buttonWidth} during=${during.buttonWidth}`,
          );

          await page.waitFor(
            'real 2s reset back to Copy',
            `document.querySelector('.gd-plain-code__copy').textContent === 'Copy'
              && document.querySelector('.gd-plain-code__copy').getAttribute('data-copied') === null
              && document.querySelector('.gd-code__status[role="status"]').textContent === ''`,
            5_000,
          );

          const after = await page.measurePlainCode();
          assertPinnedToEnd(after, 'after reset');
          assert.ok(
            Math.abs(after.scrollLeft - before.scrollLeft) <= 1,
            `expected no scrollLeft jump after reset: before=${before.scrollLeft} after=${after.scrollLeft}`,
          );
          assert.ok(
            Math.abs(after.clientWidth - before.clientWidth) <= 1,
            `expected no <pre> clientWidth shift after reset: before=${before.clientWidth} after=${after.clientWidth}`,
          );
          assert.ok(
            Math.abs(after.buttonWidth - before.buttonWidth) <= 1,
            `expected stable copy button width after reset: before=${before.buttonWidth} after=${after.buttonWidth}`,
          );
          assert.deepEqual(page.pageErrors, [], `unexpected page errors: ${page.pageErrors.join('; ')}`);
          assert.deepEqual(
            page.consoleErrors,
            [],
            `unexpected console errors: ${page.consoleErrors.join('; ')}`,
          );
        } finally {
          await page.close();
        }
      },
    );

    it(
      'middle scroll: exact multiline copy and stable scroll/width through Copy, Copied!, and reset',
      { timeout: 25_000 },
      async () => {
        const page = await openRenderedPage(browser.cdp, server.origin, { width: 420, height: 844 });
        try {
          await page.waitFor(
            'plain code progressive enhancement',
            `Boolean(document.querySelector('.gd-plain-code .gd-plain-code__copy') && document.querySelector('.gd-code__status[role="status"]'))`,
          );

          const initial = await page.measurePlainCode();
          const maxScroll = initial.scrollWidth - initial.clientWidth;
          const mid = Math.round(maxScroll / 2);
          assert.ok(
            mid > 15 && mid < maxScroll - 15,
            `expected clear middle scroll range, got mid=${mid}, max=${maxScroll}`,
          );

          await page.seedClipboard('sentinel-middle-copy');
          await page.setScrollLeft(mid);
          const before = await page.measurePlainCode();
          assert.ok(
            Math.abs(before.scrollLeft - mid) <= 1,
            `expected scrollLeft near ${mid}, got ${before.scrollLeft}`,
          );

          await page.clickCopyButton();
          await page.waitFor(
            'Copied! state',
            `document.querySelector('.gd-plain-code__copy').textContent === 'Copied!'
              && document.querySelector('.gd-plain-code__copy').getAttribute('data-copied') === 'true'
              && document.querySelector('.gd-code__status[role="status"]').textContent === 'Copied to clipboard.'`,
          );

          const during = await page.measurePlainCode();
          const copied = await page.readClipboard();
          assert.equal(copied, LONG_PLAIN_COMMAND, 'clipboard must contain the exact multiline command');
          assert.ok(
            Math.abs(during.scrollLeft - before.scrollLeft) <= 1,
            `expected middle scrollLeft unchanged during Copied!: before=${before.scrollLeft} during=${during.scrollLeft}`,
          );
          assert.ok(
            Math.abs(during.clientWidth - before.clientWidth) <= 1,
            `expected <pre> clientWidth unchanged during Copied!: before=${before.clientWidth} during=${during.clientWidth}`,
          );
          assert.ok(
            Math.abs(during.buttonWidth - before.buttonWidth) <= 1,
            `expected stable copy button width during Copied!: before=${before.buttonWidth} during=${during.buttonWidth}`,
          );

          await page.waitFor(
            'real 2s reset back to Copy',
            `document.querySelector('.gd-plain-code__copy').textContent === 'Copy'
              && document.querySelector('.gd-plain-code__copy').getAttribute('data-copied') === null
              && document.querySelector('.gd-code__status[role="status"]').textContent === ''`,
            5_000,
          );

          const after = await page.measurePlainCode();
          assert.ok(
            Math.abs(after.scrollLeft - before.scrollLeft) <= 1,
            `expected middle scrollLeft unchanged after reset: before=${before.scrollLeft} after=${after.scrollLeft}`,
          );
          assert.ok(
            Math.abs(after.clientWidth - before.clientWidth) <= 1,
            `expected <pre> clientWidth unchanged after reset: before=${before.clientWidth} after=${after.clientWidth}`,
          );
          assert.ok(
            Math.abs(after.buttonWidth - before.buttonWidth) <= 1,
            `expected stable copy button width after reset: before=${before.buttonWidth} after=${after.buttonWidth}`,
          );
          assert.deepEqual(page.pageErrors, [], `unexpected page errors: ${page.pageErrors.join('; ')}`);
          assert.deepEqual(
            page.consoleErrors,
            [],
            `unexpected console errors: ${page.consoleErrors.join('; ')}`,
          );
        } finally {
          await page.close();
        }
      },
    );

    it(
      'end scroll with Copy failed: keeps end pinned while button widens and restores width/scroll on reset',
      { timeout: 25_000 },
      async () => {
        const page = await openRenderedPage(browser.cdp, server.origin, { width: 420, height: 844 });
        try {
          await page.waitFor(
            'plain code progressive enhancement',
            `Boolean(document.querySelector('.gd-plain-code .gd-plain-code__copy') && document.querySelector('.gd-code__status[role="status"]'))`,
          );

          await page.seedClipboard('sentinel-end-fail');
          await page.evaluate(`
            Object.defineProperty(navigator.clipboard, 'writeText', {
              configurable: true,
              value: () => Promise.reject(new Error('denied')),
            });
            document.execCommand = () => false;
          `);

          const initial = await page.measurePlainCode();
          await page.setScrollLeft(initial.scrollWidth - initial.clientWidth);
          const before = await page.measurePlainCode();
          assertPinnedToEnd(before, 'before Copy failed');

          await page.clickCopyButton();
          await page.waitFor(
            'Copy failed state (end)',
            `document.querySelector('.gd-plain-code__copy').textContent === 'Copy failed'
              && document.querySelector('.gd-plain-code__copy').getAttribute('data-copy-error') === 'true'
              && document.querySelector('.gd-code__status[role="status"]').textContent === 'Copy failed.'`,
          );

          const during = await page.measurePlainCode();
          assert.equal(during.statusText, 'Copy failed.');
          assert.ok(
            during.clientWidth < before.clientWidth,
            `expected Copy failed button to narrow <pre> clientWidth: before=${before.clientWidth} during=${during.clientWidth}`,
          );
          assertPinnedToEnd(during, 'during Copy failed');
          assert.equal(
            await page.readClipboard(),
            'sentinel-end-fail',
            'failed copy must leave clipboard sentinel intact',
          );

          await page.waitFor(
            'real 2s reset after Copy failed (end)',
            `document.querySelector('.gd-plain-code__copy').textContent === 'Copy'
              && document.querySelector('.gd-plain-code__copy').getAttribute('data-copy-error') === null
              && document.querySelector('.gd-code__status[role="status"]').textContent === ''`,
            5_000,
          );

          const after = await page.measurePlainCode();
          assert.equal(after.statusText, '');
          assert.ok(
            Math.abs(after.clientWidth - before.clientWidth) <= 1,
            `expected <pre> clientWidth restored after reset: before=${before.clientWidth} after=${after.clientWidth}`,
          );
          assert.ok(
            Math.abs(after.scrollLeft - before.scrollLeft) <= 1,
            `expected end scrollLeft restored after reset: before=${before.scrollLeft} after=${after.scrollLeft}`,
          );
          assertPinnedToEnd(after, 'after reset from Copy failed');
          assert.deepEqual(page.pageErrors, [], `unexpected page errors: ${page.pageErrors.join('; ')}`);
          assert.deepEqual(
            page.consoleErrors,
            [],
            `unexpected console errors: ${page.consoleErrors.join('; ')}`,
          );
        } finally {
          await page.close();
        }
      },
    );

    it(
      'middle scroll with Copy failed: keeps scrollLeft stable while button widens and restores width on reset',
      { timeout: 25_000 },
      async () => {
        const page = await openRenderedPage(browser.cdp, server.origin, { width: 420, height: 844 });
        try {
          await page.waitFor(
            'plain code progressive enhancement',
            `Boolean(document.querySelector('.gd-plain-code .gd-plain-code__copy') && document.querySelector('.gd-code__status[role="status"]'))`,
          );

          await page.seedClipboard('sentinel-middle-fail');
          await page.evaluate(`
            Object.defineProperty(navigator.clipboard, 'writeText', {
              configurable: true,
              value: () => Promise.reject(new Error('denied')),
            });
            document.execCommand = () => false;
          `);

          const initial = await page.measurePlainCode();
          const maxScroll = initial.scrollWidth - initial.clientWidth;
          const mid = Math.round(maxScroll / 2);
          assert.ok(
            mid > 15 && mid < maxScroll - 15,
            `expected clear middle scroll range, got mid=${mid}, max=${maxScroll}`,
          );

          await page.setScrollLeft(mid);
          const before = await page.measurePlainCode();
          assert.ok(
            Math.abs(before.scrollLeft - mid) <= 1,
            `expected scrollLeft near ${mid}, got ${before.scrollLeft}`,
          );

          await page.clickCopyButton();
          await page.waitFor(
            'Copy failed state (middle)',
            `document.querySelector('.gd-plain-code__copy').textContent === 'Copy failed'
              && document.querySelector('.gd-plain-code__copy').getAttribute('data-copy-error') === 'true'
              && document.querySelector('.gd-code__status[role="status"]').textContent === 'Copy failed.'`,
          );

          const during = await page.measurePlainCode();
          assert.equal(during.statusText, 'Copy failed.');
          assert.ok(
            during.clientWidth < before.clientWidth,
            `expected Copy failed button to narrow <pre> clientWidth: before=${before.clientWidth} during=${during.clientWidth}`,
          );
          assert.ok(
            Math.abs(during.scrollLeft - before.scrollLeft) <= 1,
            `expected middle scrollLeft unchanged during Copy failed: before=${before.scrollLeft} during=${during.scrollLeft}`,
          );
          assert.equal(
            await page.readClipboard(),
            'sentinel-middle-fail',
            'failed copy must leave clipboard sentinel intact',
          );

          await page.waitFor(
            'real 2s reset after Copy failed (middle)',
            `document.querySelector('.gd-plain-code__copy').textContent === 'Copy'
              && document.querySelector('.gd-plain-code__copy').getAttribute('data-copy-error') === null
              && document.querySelector('.gd-code__status[role="status"]').textContent === ''`,
            5_000,
          );

          const after = await page.measurePlainCode();
          assert.equal(after.statusText, '');
          assert.ok(
            Math.abs(after.clientWidth - before.clientWidth) <= 1,
            `expected <pre> clientWidth restored after reset: before=${before.clientWidth} after=${after.clientWidth}`,
          );
          assert.ok(
            Math.abs(after.scrollLeft - before.scrollLeft) <= 1,
            `expected middle scrollLeft unchanged after reset: before=${before.scrollLeft} after=${after.scrollLeft}`,
          );
          assert.deepEqual(page.pageErrors, [], `unexpected page errors: ${page.pageErrors.join('; ')}`);
          assert.deepEqual(
            page.consoleErrors,
            [],
            `unexpected console errors: ${page.consoleErrors.join('; ')}`,
          );
        } finally {
          await page.close();
        }
      },
    );

    it(
      'end scroll with writeText rejected: falls back to document.execCommand copy with exact text and stable scroll/width',
      { timeout: 25_000 },
      async () => {
        const page = await openRenderedPage(browser.cdp, server.origin, { width: 420, height: 844 });
        try {
          await page.waitFor(
            'plain code progressive enhancement',
            `Boolean(document.querySelector('.gd-plain-code .gd-plain-code__copy') && document.querySelector('.gd-code__status[role="status"]'))`,
          );

          // Seed sentinel BEFORE rejecting writeText so readClipboard proves execCommand actually replaced it.
          await page.seedClipboard('sentinel-execcommand-fallback');
          await page.evaluate(`
            Object.defineProperty(navigator.clipboard, 'writeText', {
              configurable: true,
              value: () => Promise.reject(new Error('clipboard write blocked')),
            });
          `);

          const initial = await page.measurePlainCode();
          await page.setScrollLeft(initial.scrollWidth - initial.clientWidth);
          const before = await page.measurePlainCode();
          assertPinnedToEnd(before, 'before fallback copy');

          await page.clickCopyButton();
          await page.waitFor(
            'Copied! state via execCommand fallback',
            `document.querySelector('.gd-plain-code__copy').textContent === 'Copied!'
              && document.querySelector('.gd-plain-code__copy').getAttribute('data-copied') === 'true'
              && document.querySelector('.gd-code__status[role="status"]').textContent === 'Copied to clipboard.'`,
          );

          const during = await page.measurePlainCode();
          const copied = await page.readClipboard();
          assert.equal(
            copied,
            LONG_PLAIN_COMMAND,
            'execCommand fallback must copy the exact multiline command',
          );
          assert.equal(during.statusText, 'Copied to clipboard.');
          assertPinnedToEnd(during, 'during fallback Copied!');
          assert.ok(
            Math.abs(during.scrollLeft - before.scrollLeft) <= 1,
            `expected no scrollLeft jump during fallback Copied!: before=${before.scrollLeft} during=${during.scrollLeft}`,
          );
          assert.ok(
            Math.abs(during.clientWidth - before.clientWidth) <= 1,
            `expected no <pre> clientWidth shrink during fallback Copied!: before=${before.clientWidth} during=${during.clientWidth}`,
          );
          assert.ok(
            Math.abs(during.buttonWidth - before.buttonWidth) <= 1,
            `expected stable copy button width during fallback Copied!: before=${before.buttonWidth} during=${during.buttonWidth}`,
          );

          await page.waitFor(
            'real 2s reset after fallback copy',
            `document.querySelector('.gd-plain-code__copy').textContent === 'Copy'
              && document.querySelector('.gd-plain-code__copy').getAttribute('data-copied') === null
              && document.querySelector('.gd-code__status[role="status"]').textContent === ''`,
            5_000,
          );

          const after = await page.measurePlainCode();
          assert.equal(after.statusText, '');
          assertPinnedToEnd(after, 'after reset from fallback copy');
          assert.ok(
            Math.abs(after.scrollLeft - before.scrollLeft) <= 1,
            `expected no scrollLeft jump after reset: before=${before.scrollLeft} after=${after.scrollLeft}`,
          );
          assert.ok(
            Math.abs(after.clientWidth - before.clientWidth) <= 1,
            `expected no <pre> clientWidth shift after reset: before=${before.clientWidth} after=${after.clientWidth}`,
          );
          assert.ok(
            Math.abs(after.buttonWidth - before.buttonWidth) <= 1,
            `expected stable copy button width after reset: before=${before.buttonWidth} after=${after.buttonWidth}`,
          );
          assert.deepEqual(page.pageErrors, [], `unexpected page errors: ${page.pageErrors.join('; ')}`);
          assert.deepEqual(
            page.consoleErrors,
            [],
            `unexpected console errors: ${page.consoleErrors.join('; ')}`,
          );
        } finally {
          await page.close();
        }
      },
    );

    it(
      'enhanced code fixture: titled fence styles via theme tokens and copies via shared view.js and style.css',
      { timeout: 25_000 },
      async () => {
        const page = await openRenderedPage(browser.cdp, server.origin, {
          width: 420,
          height: 844,
          routePath: '/enhanced.html',
        });
        try {
          await page.waitFor(
            'enhanced code block rendered',
            `Boolean(document.querySelector('[data-gd-code] [data-gd-copy]') && document.querySelector('[data-gd-code] .gd-code__status[role="status"]'))`,
          );

          const layout = await page.evaluate(`
            const resolveColorToken = (name) => {
              const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
              if (!raw) throw new Error('Missing CSS custom property: ' + name);
              const probe = document.createElement('span');
              probe.style.color = 'var(' + name + ')';
              document.body.appendChild(probe);
              try {
                return getComputedStyle(probe).color;
              } finally {
                probe.remove();
              }
            };
            const blocks = [...document.querySelectorAll('[data-gd-code]')];
            const target = blocks.find((b) => b.querySelector('.gd-code__title')?.textContent?.trim() === 'sample.md');
            if (!target) throw new Error('Expected titled block sample.md');
            const pre = target.querySelector('.gd-code__pre');
            const body = target.querySelector('.gd-code__body');
            const btn = target.querySelector('[data-gd-copy]');
            const status = target.querySelector('.gd-code__status[role="status"]');
            const codeStyle = getComputedStyle(target);
            const preStyle = getComputedStyle(pre);
            const bodyStyle = getComputedStyle(body);
            const btnStyle = getComputedStyle(btn);
            const btnRect = btn.getBoundingClientRect();
            const statusRect = status.getBoundingClientRect();
            return {
              plainWrappers: document.querySelectorAll('.gd-plain-code').length,
              bodyColor: getComputedStyle(document.body).color,
              borderTopColor: codeStyle.borderTopColor,
              expectedBorderStrong: resolveColorToken('--wp--preset--color--border-strong'),
              preBackground: preStyle.backgroundColor,
              expectedSurface: resolveColorToken('--wp--preset--color--surface'),
              preOverflowX: preStyle.overflowX,
              bodyWhiteSpace: bodyStyle.whiteSpace,
              btnWidth: btnRect.width,
              btnHeight: btnRect.height,
              btnBackground: btnStyle.backgroundColor,
              accentToken: resolveColorToken('--wp--preset--color--accent'),
              btnText: btn.textContent,
              statusWidth: statusRect.width,
              statusHeight: statusRect.height,
              docScrollWidth: document.documentElement.scrollWidth,
              innerWidth: window.innerWidth,
            };
          `);

          assert.equal(layout.plainWrappers, 0, 'enhanced [data-gd-code] must not get .gd-plain-code wrapper');
          assert.notEqual(layout.expectedBorderStrong, layout.bodyColor, 'border-strong token must not fall back to body text color');
          assert.equal(layout.borderTopColor, layout.expectedBorderStrong, 'expected border-strong token on .gd-code');
          assert.equal(layout.preBackground, layout.expectedSurface, 'expected surface token on .gd-code__pre');
          assert.equal(layout.preOverflowX, 'auto');
          assert.equal(layout.bodyWhiteSpace, 'pre');
          assert.ok(layout.btnWidth >= 60 && layout.btnHeight >= 36, `copy button too small: ${JSON.stringify(layout)}`);
          assert.notEqual(layout.accentToken, layout.bodyColor, 'accent token must not fall back to body text color');
          assert.notEqual(layout.btnBackground, layout.accentToken, 'copy button must not inherit accent background');
          assert.ok(layout.statusWidth <= 1 && layout.statusHeight <= 1, `status region must stay visually hidden: ${JSON.stringify(layout)}`);
          assert.ok(layout.docScrollWidth <= layout.innerWidth, `page overflowed horizontally: ${JSON.stringify(layout)}`);
          assert.equal(layout.btnText, 'Copy');

          await page.seedClipboard('sentinel-enhanced-copy');
          await page.clickCopyButton('[data-gd-code] [data-gd-copy]');
          await page.waitFor(
            'enhanced Copied! state',
            `(() => {
              const btn = document.querySelector('[data-gd-code] [data-gd-copy]');
              const status = document.querySelector('[data-gd-code] .gd-code__status[role="status"]');
              const raw = getComputedStyle(document.documentElement).getPropertyValue('--wp--preset--color--success').trim();
              if (!raw) throw new Error('Missing CSS custom property: --wp--preset--color--success');
              const probe = document.createElement('span');
              probe.style.color = 'var(--wp--preset--color--success)';
              document.body.appendChild(probe);
              let expectedSuccess = '';
              try {
                expectedSuccess = getComputedStyle(probe).color;
              } finally {
                probe.remove();
              }
              return btn.textContent === 'Copied!'
                && btn.getAttribute('data-copied') === 'true'
                && status.textContent === 'Copied to clipboard.'
                && getComputedStyle(btn).color === expectedSuccess;
            })()`,
          );

          const during = await page.evaluate(`
            const raw = getComputedStyle(document.documentElement).getPropertyValue('--wp--preset--color--success').trim();
            if (!raw) throw new Error('Missing CSS custom property: --wp--preset--color--success');
            const probe = document.createElement('span');
            probe.style.color = 'var(--wp--preset--color--success)';
            document.body.appendChild(probe);
            let expectedSuccess = '';
            try {
              expectedSuccess = getComputedStyle(probe).color;
            } finally {
              probe.remove();
            }
            const btn = document.querySelector('[data-gd-code] [data-gd-copy]');
            const status = document.querySelector('[data-gd-code] .gd-code__status[role="status"]');
            return {
              bodyColor: getComputedStyle(document.body).color,
              color: getComputedStyle(btn).color,
              expectedSuccess,
              statusText: status.textContent,
            };
          `);
          assert.notEqual(during.expectedSuccess, during.bodyColor, 'success token must not fall back to body text color');
          assert.equal(during.color, during.expectedSuccess, 'expected --wp--preset--color--success on Copied!');
          assert.equal(during.statusText, 'Copied to clipboard.');
          assert.equal(await page.readClipboard(), SAMPLE_ENHANCED_CODE);

          await page.waitFor(
            'real 2s reset after enhanced copy',
            `document.querySelector('[data-gd-code] [data-gd-copy]').textContent === 'Copy'
              && document.querySelector('[data-gd-code] [data-gd-copy]').getAttribute('data-copied') === null
              && document.querySelector('[data-gd-code] .gd-code__status[role="status"]').textContent === ''`,
            5_000,
          );
          assert.deepEqual(page.pageErrors, [], `unexpected page errors: ${page.pageErrors.join('; ')}`);
          assert.deepEqual(
            page.consoleErrors,
            [],
            `unexpected console errors: ${page.consoleErrors.join('; ')}`,
          );
        } finally {
          await page.close();
        }
      },
    );

    it(
      'enhanced code fixture: overflowing enhanced code copies exact multiline text with stable end scroll and width',
      { timeout: 25_000 },
      async () => {
        const page = await openRenderedPage(browser.cdp, server.origin, {
          width: 420,
          height: 844,
          routePath: '/enhanced-overflow.html',
        });
        try {
          await page.waitFor(
            'enhanced overflow code block',
            `Boolean(document.querySelector('[data-gd-code] [data-gd-copy]') && document.querySelector('[data-gd-code] .gd-code__pre'))`,
          );

          const initial = await page.evaluate(`
            const pre = document.querySelector('[data-gd-code] .gd-code__pre');
            return {
              scrollLeft: pre.scrollLeft,
              clientWidth: pre.clientWidth,
              scrollWidth: pre.scrollWidth,
              docScrollWidth: document.documentElement.scrollWidth,
              innerWidth: window.innerWidth,
            };
          `);
          assert.ok(
            initial.scrollWidth > initial.clientWidth + 40,
            `expected overflowing enhanced code block: ${JSON.stringify(initial)}`,
          );
          assert.ok(initial.docScrollWidth <= initial.innerWidth, `page overflowed horizontally: ${JSON.stringify(initial)}`);

          const before = await page.evaluate(`
            const pre = document.querySelector('[data-gd-code] .gd-code__pre');
            pre.scrollLeft = pre.scrollWidth - pre.clientWidth;
            return {
              scrollLeft: pre.scrollLeft,
              clientWidth: pre.clientWidth,
              scrollWidth: pre.scrollWidth,
            };
          `);
          assertPinnedToEnd(before, 'enhanced before');

          await page.seedClipboard('sentinel-enhanced-overflow-copy');
          await page.clickCopyButton('[data-gd-code] [data-gd-copy]');
          await page.waitFor(
            'enhanced overflow Copied! state',
            `document.querySelector('[data-gd-code] [data-gd-copy]').textContent === 'Copied!'
              && document.querySelector('[data-gd-code] [data-gd-copy]').getAttribute('data-copied') === 'true'
              && document.querySelector('[data-gd-code] .gd-code__status[role="status"]').textContent === 'Copied to clipboard.'`,
          );

          const during = await page.evaluate(`
            const pre = document.querySelector('[data-gd-code] .gd-code__pre');
            return {
              scrollLeft: pre.scrollLeft,
              clientWidth: pre.clientWidth,
              scrollWidth: pre.scrollWidth,
            };
          `);
          assert.equal(await page.readClipboard(), LONG_PLAIN_COMMAND);
          assertPinnedToEnd(during, 'enhanced during Copied!');
          assert.ok(
            Math.abs(during.scrollLeft - before.scrollLeft) <= 1,
            `expected stable scrollLeft during Copied!: before=${before.scrollLeft} during=${during.scrollLeft}`,
          );
          assert.ok(
            Math.abs(during.clientWidth - before.clientWidth) <= 1,
            `expected stable clientWidth during Copied!: before=${before.clientWidth} during=${during.clientWidth}`,
          );

          await page.waitFor(
            'real 2s reset after enhanced overflow copy',
            `document.querySelector('[data-gd-code] [data-gd-copy]').textContent === 'Copy'
              && document.querySelector('[data-gd-code] [data-gd-copy]').getAttribute('data-copied') === null
              && document.querySelector('[data-gd-code] .gd-code__status[role="status"]').textContent === ''`,
            5_000,
          );

          const after = await page.evaluate(`
            const pre = document.querySelector('[data-gd-code] .gd-code__pre');
            return {
              scrollLeft: pre.scrollLeft,
              clientWidth: pre.clientWidth,
              scrollWidth: pre.scrollWidth,
            };
          `);
          assertPinnedToEnd(after, 'enhanced after reset');
          assert.ok(
            Math.abs(after.scrollLeft - before.scrollLeft) <= 1,
            `expected stable scrollLeft after reset: before=${before.scrollLeft} after=${after.scrollLeft}`,
          );
          assert.ok(
            Math.abs(after.clientWidth - before.clientWidth) <= 1,
            `expected stable clientWidth after reset: before=${before.clientWidth} after=${after.clientWidth}`,
          );
          assert.deepEqual(page.pageErrors, [], `unexpected page errors: ${page.pageErrors.join('; ')}`);
          assert.deepEqual(
            page.consoleErrors,
            [],
            `unexpected console errors: ${page.consoleErrors.join('; ')}`,
          );
        } finally {
          await page.close();
        }
      },
    );

    it(
      'enhanced code fixture: Copy failed shows error token, leaves clipboard sentinel intact, and resets',
      { timeout: 25_000 },
      async () => {
        const page = await openRenderedPage(browser.cdp, server.origin, {
          width: 420,
          height: 844,
          routePath: '/enhanced-overflow.html',
        });
        try {
          await page.waitFor(
            'enhanced code block for Copy failed',
            `Boolean(document.querySelector('[data-gd-code] [data-gd-copy]') && document.querySelector('[data-gd-code] .gd-code__status[role="status"]'))`,
          );

          await page.seedClipboard('sentinel-enhanced-fail');
          await page.evaluate(`
            Object.defineProperty(navigator.clipboard, 'writeText', {
              configurable: true,
              value: () => Promise.reject(new Error('denied')),
            });
            document.execCommand = () => false;
          `);

          await page.clickCopyButton('[data-gd-code] [data-gd-copy]');
          await page.waitFor(
            'enhanced Copy failed state',
            `(() => {
              const btn = document.querySelector('[data-gd-code] [data-gd-copy]');
              const status = document.querySelector('[data-gd-code] .gd-code__status[role="status"]');
              const raw = getComputedStyle(document.documentElement).getPropertyValue('--wp--preset--color--error').trim();
              if (!raw) throw new Error('Missing CSS custom property: --wp--preset--color--error');
              const probe = document.createElement('span');
              probe.style.color = 'var(--wp--preset--color--error)';
              document.body.appendChild(probe);
              let expectedError = '';
              try {
                expectedError = getComputedStyle(probe).color;
              } finally {
                probe.remove();
              }
              return btn.textContent === 'Copy failed'
                && btn.getAttribute('data-copy-error') === 'true'
                && status.textContent === 'Copy failed.'
                && getComputedStyle(btn).color === expectedError;
            })()`,
          );

          const during = await page.evaluate(`
            const raw = getComputedStyle(document.documentElement).getPropertyValue('--wp--preset--color--error').trim();
            if (!raw) throw new Error('Missing CSS custom property: --wp--preset--color--error');
            const probe = document.createElement('span');
            probe.style.color = 'var(--wp--preset--color--error)';
            document.body.appendChild(probe);
            let expectedError = '';
            try {
              expectedError = getComputedStyle(probe).color;
            } finally {
              probe.remove();
            }
            const btn = document.querySelector('[data-gd-code] [data-gd-copy]');
            const status = document.querySelector('[data-gd-code] .gd-code__status[role="status"]');
            return {
              bodyColor: getComputedStyle(document.body).color,
              color: getComputedStyle(btn).color,
              expectedError,
              statusText: status.textContent,
            };
          `);
          assert.notEqual(during.expectedError, during.bodyColor, 'error token must not fall back to body text color');
          assert.equal(during.color, during.expectedError, 'expected --wp--preset--color--error on Copy failed');
          assert.equal(during.statusText, 'Copy failed.');
          assert.equal(
            await page.readClipboard(),
            'sentinel-enhanced-fail',
            'failed enhanced copy must leave clipboard sentinel intact',
          );

          await page.waitFor(
            'real 2s reset after enhanced Copy failed',
            `document.querySelector('[data-gd-code] [data-gd-copy]').textContent === 'Copy'
              && document.querySelector('[data-gd-code] [data-gd-copy]').getAttribute('data-copy-error') === null
              && document.querySelector('[data-gd-code] .gd-code__status[role="status"]').textContent === ''`,
            5_000,
          );
          assert.deepEqual(page.pageErrors, [], `unexpected page errors: ${page.pageErrors.join('; ')}`);
          assert.deepEqual(
            page.consoleErrors,
            [],
            `unexpected console errors: ${page.consoleErrors.join('; ')}`,
          );
        } finally {
          await page.close();
        }
      },
    );
  },
);
