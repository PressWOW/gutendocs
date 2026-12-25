// SPDX-License-Identifier: BUSL-1.1
import assert from 'node:assert/strict';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { startEditGateway } from '../../src/playground/gateway.js';
import { isWriterPreviewPath } from '../../src/playground/writer-preview-http.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLIENT_JS_PATH = path.join(REPO_ROOT, 'src', 'playground', 'writer-preview-client.js');
const CLIENT_JS_SOURCE = readFileSync(CLIENT_JS_PATH, 'utf8');

const VALID_REV = 'a'.repeat(32);
const VALID_REV_2 = 'b'.repeat(32);
const VALID_DRAFT_REV = 'd'.repeat(32);
const VALID_KEY = 'pages/index';
const VALID_GEN = 'g1';
const PREVIEW_BASE = '/_gutendocs/preview';

function rawTcpRequest(port, requestLine, headers = {}, body = '') {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const chunks = [];
    socket.setTimeout(5000);
    socket.on('timeout', () => socket.destroy(new Error(`Timeout for ${requestLine}`)));
    socket.on('error', reject);
    socket.on('connect', () => {
      const lines = [requestLine, `Host: 127.0.0.1:${port}`, 'Connection: close'];
      for (const [k, v] of Object.entries(headers)) {
        lines.push(`${k}: ${v}`);
      }
      if (body && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
        lines.push(`Content-Length: ${Buffer.byteLength(body)}`);
      }
      socket.write(`${lines.join('\r\n')}\r\n\r\n${body}`);
    });
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const sep = raw.indexOf('\r\n\r\n');
      const head = sep === -1 ? raw : raw.slice(0, sep);
      const bodyText = sep === -1 ? '' : raw.slice(sep + 4);
      const [statusLine = '', ...headerLines] = head.split('\r\n');
      const match = /^HTTP\/\d+\.\d+\s+(\d{3})/.exec(statusLine);
      const parsedHeaders = {};
      for (const line of headerLines) {
        const idx = line.indexOf(':');
        if (idx > 0) {
          parsedHeaders[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
        }
      }
      resolve({
        status: match ? Number(match[1]) : 0,
        headers: parsedHeaders,
        body: bodyText,
      });
    });
  });
}

function rawHttpRequest(port, { method = 'GET', path: reqPath, headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers: { Host: `127.0.0.1:${port}`, Connection: 'close', ...headers },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          resolve({
            status: res.statusCode,
            headers: res.headers,
            buf,
            body: buf.toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (body !== null) {
      req.write(body);
    }
    req.end();
  });
}

function assertPreviewSecurityHeaders(headers, label) {
  assert.equal(headers['cache-control'], 'private, no-store', `${label}: Cache-Control`);
  assert.equal(headers['vary'], 'Cookie', `${label}: Vary`);
  assert.equal(headers['x-content-type-options'], 'nosniff', `${label}: nosniff`);
  assert.equal(headers['referrer-policy'], 'no-referrer', `${label}: Referrer-Policy`);
  assert.equal(headers['x-frame-options'], 'DENY', `${label}: X-Frame-Options`);
  assert.equal(headers['etag'], undefined, `${label}: must not emit ETag`);
  for (const key of Object.keys(headers)) {
    assert.ok(!key.toLowerCase().startsWith('access-control-allow-'), `${label}: unexpected CORS header ${key}`);
  }
}

async function authenticateGateway(gw) {
  const { token } = gw.issueLaunchUrl();
  const res = await fetch(`${gw.localOrigin}/_gutendocs/session`, {
    method: 'POST',
    headers: { Origin: gw.localOrigin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  assert.equal(res.status, 200);
  return (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
}

function matchesSimpleAttrSelector(node, selector) {
  const trimmed = selector.trim();
  const m = /^([a-z0-9_-]+)?\[([a-z0-9_-]+)="([^"]*)"\]$/i.exec(trimmed);
  if (!m) return false;
  if (m[1] && node.tagName !== m[1].toUpperCase()) return false;
  return node.getAttribute(m[2]) === m[3];
}

function queryFirst(root, selector) {
  if (!root) return null;
  for (const child of root.childNodes || []) {
    if (matchesSimpleAttrSelector(child, selector)) return child;
    const nested = queryFirst(child, selector);
    if (nested) return nested;
  }
  return null;
}

function createFakeDomElement(tagName) {
  const attrs = new Map();
  const listeners = new Map();
  let innerHtmlWrites = 0;
  const node = {
    tagName: String(tagName || '').toUpperCase(),
    id: '',
    className: '',
    textContent: '',
    hidden: false,
    disabled: false,
    href: '',
    type: '',
    style: {},
    parentNode: null,
    childNodes: [],
    shadowRoot: null,
    get firstChild() {
      return node.childNodes[0] || null;
    },
    get innerHTML() {
      return '';
    },
    set innerHTML(_val) {
      innerHtmlWrites += 1;
      throw new Error('innerHTML write is forbidden in preview client');
    },
    getInnerHtmlWrites: () => innerHtmlWrites,
    setAttribute(name, value) {
      const str = String(value);
      attrs.set(name, str);
      if (name === 'id') node.id = str;
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    appendChild(child) {
      child.parentNode = node;
      node.childNodes.push(child);
      return child;
    },
    removeChild(child) {
      const idx = node.childNodes.indexOf(child);
      if (idx >= 0) {
        node.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    },
    querySelector(sel) {
      return queryFirst(node, sel);
    },
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(event) {
      const evt = typeof event === 'string' ? { type: event } : event;
      for (const fn of [...(listeners.get(evt.type) ?? [])]) {
        fn(evt);
      }
    },
    click() {
      if (node.disabled) return;
      node.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} });
    },
    attachShadow() {
      const root = createFakeDomElement('#shadow-root');
      node.shadowRoot = root;
      return root;
    },
  };
  return node;
}

function collectDomText(node) {
  if (!node) return '';
  let text = node.textContent || '';
  for (const child of node.childNodes || []) {
    text += ` ${collectDomText(child)}`;
  }
  return text.trim();
}

function createFakeEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(event) {
      const evt = typeof event === 'string' ? { type: event } : event;
      for (const fn of [...(listeners.get(evt.type) ?? [])]) {
        fn(evt);
      }
    },
  };
}

function loadPreviewClientHarness({
  mode = 'view',
  key = VALID_KEY,
  sourceGeneration = VALID_GEN,
  scope = '',
  revision = '',
  initialError = '',
  search = '',
  opener = null,
  fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ state: 'idle', stage: null, scope: null, revision: null, url: null, error: null }),
  }),
} = {}) {
  const origin = 'http://127.0.0.1:4321';
  const navigations = [];
  const fetchCalls = [];
  const timers = new Map();
  let nextTimer = 1;
  let closed = false;

  const viewMain = createFakeDomElement('main');
  viewMain.id = 'gutendocs-preview-view';
  const body = createFakeDomElement('body');
  const scriptEl = createFakeDomElement('script');
  scriptEl.setAttribute('data-gutendocs-preview-mode', mode);
  if (key) scriptEl.setAttribute('data-gutendocs-preview-key', key);
  if (sourceGeneration) scriptEl.setAttribute('data-gutendocs-preview-generation', sourceGeneration);
  if (scope) scriptEl.setAttribute('data-gutendocs-preview-scope', scope);
  if (revision) scriptEl.setAttribute('data-gutendocs-preview-revision', revision);
  if (initialError) scriptEl.setAttribute('data-gutendocs-preview-error', initialError);

  const doc = {
    ...createFakeEventTarget(),
    readyState: 'complete',
    visibilityState: 'visible',
    currentScript: scriptEl,
    documentElement: { style: {} },
    body,
    createElement: (tag) => createFakeDomElement(tag),
    createTextNode: (text) => ({ nodeName: '#text', textContent: String(text), childNodes: [] }),
    getElementById: (id) => (id === 'gutendocs-preview-view' ? viewMain : null),
    querySelector: (sel) => (sel.includes('client.js') || sel.includes('data-gutendocs-preview-mode') ? scriptEl : null),
  };

  const win = {
    ...createFakeEventTarget(),
    location: {
      origin,
      href: `${origin}${PREVIEW_BASE}/${mode}${search}`,
      search,
      replace(url) {
        navigations.push({ kind: 'replace', url });
      },
      assign(url) {
        navigations.push({ kind: 'assign', url });
      },
    },
    opener,
    document: doc,
    fetch: async (url, opts) => {
      fetchCalls.push({ url, opts });
      return fetchImpl(url, opts);
    },
    setTimeout(fn, ms) {
      const id = nextTimer++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    close() {
      closed = true;
    },
  };

  const context = vm.createContext({
    window: win,
    document: doc,
    URL,
    URLSearchParams,
    Promise,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Math,
    Date,
    JSON,
    Error,
    encodeURIComponent,
    decodeURIComponent,
  });

  vm.runInContext(CLIENT_JS_SOURCE, context, { filename: CLIENT_JS_PATH });

  return {
    origin,
    win,
    doc,
    body,
    viewMain,
    navigations,
    fetchCalls,
    timers,
    isClosed: () => closed,
    client: win.gutendocsPreviewClient,
    flushTimer(predicate) {
      for (const [id, entry] of [...timers.entries()]) {
        if (!predicate || predicate(entry)) {
          timers.delete(id);
          entry.fn();
          return true;
        }
      }
      return false;
    },
  };
}

test('isWriterPreviewPath reserves raw and encoded preview namespaces before URL normalization', () => {
  assert.equal(isWriterPreviewPath('/_gutendocs/preview'), true);
  assert.equal(isWriterPreviewPath('/_gutendocs/preview/'), true);
  assert.equal(isWriterPreviewPath('/_gutendocs/preview#x'), true);
  assert.equal(isWriterPreviewPath('/foo/../_gutendocs/preview#x'), true);
  assert.equal(isWriterPreviewPath('/_gutendocs/preview/view?key=pages/index'), true);
  assert.equal(isWriterPreviewPath('/%5fgutendocs/preview/status'), true);
  assert.equal(isWriterPreviewPath('/%255fgutendocs/preview/status'), true);
  assert.equal(isWriterPreviewPath('/_gutendocs/%70review/status'), true);
  assert.equal(isWriterPreviewPath('/_gutendocs/preview%00'), true);
  assert.equal(isWriterPreviewPath('/_gutendocs/launch/../preview/status'), true);
  assert.equal(isWriterPreviewPath('/_gutendocs/preview/../launch'), true);
  assert.equal(isWriterPreviewPath('/_gutendocs%5cpreview/status'), true);
  assert.equal(isWriterPreviewPath('/_gutendocs/preview-other'), false);
  assert.equal(isWriterPreviewPath('/_GUTENDOCS/preview/status'), false);
  assert.equal(isWriterPreviewPath('/_gutendocs/launch'), false);
  assert.equal(isWriterPreviewPath('/_gutendocs/poll'), false);
  assert.equal(isWriterPreviewPath('/wp-admin/post.php'), false);
});

test('gateway preview routes enforce session auth, Host/Origin/CSRF, status validation, schema, size, method, and no-proxy guards', async () => {
  const upstreamHits = [];
  const mockUpstream = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.searchParams.get('gutendocs_internal_login') === '1') {
      res.setHeader('Set-Cookie', 'wordpress_logged_in_test=abc; Path=/; HttpOnly');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, editUrl: '/wp-admin/post.php?post=100001&action=edit' }));
      return;
    }
    upstreamHits.push(`${req.method} ${url.pathname}`);
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('upstream-leak');
  });
  await new Promise((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = mockUpstream.address().port;

  let buildMode = 'building';
  const statusCalls = [];
  const writerPreview = {
    async status(target) {
      statusCalls.push(target);
      if (target.key === 'pages/retired') {
        throw Object.assign(new Error('Document moved or deleted.'), { statusCode: 409 });
      }
      return {
        state: target.revision ? 'current' : 'idle',
        stage: null,
        scope: target.scope ?? 'published',
        revision: target.revision ?? null,
        url: target.revision ? `${PREVIEW_BASE}/site/${target.scope}/${target.revision}/` : null,
        error: null,
      };
    },
    async build(target) {
      if (target.key === 'pages/retired') {
        throw Object.assign(new Error('Document moved or deleted.'), { statusCode: 409 });
      }
      if (buildMode === 'current') {
        return {
          state: 'current',
          stage: null,
          scope: 'published',
          revision: VALID_REV,
          url: `${PREVIEW_BASE}/site/published/${VALID_REV}/`,
          error: null,
        };
      }
      if (buildMode === 'failed') {
        return {
          state: 'failed',
          stage: null,
          scope: 'published',
          revision: null,
          url: null,
          error: {
            stage: 'validate',
            code: 'broken-link',
            file: 'pages/index.md',
            line: 3,
            column: 1,
            target: 'missing.md',
            message: 'Missing link.',
            hint: 'Fix link.',
          },
        };
      }
      return { state: 'building', stage: 'queued', scope: 'published', revision: null, url: null, error: null };
    },
    acquire: () => null,
    checkPublished: async () => {},
  };

  const makeGw = () =>
    startEditGateway({
      session: {
        mode: 'edit',
        loginSecret: 'login-sec-preview',
        proxySecret: 'proxy-sec-preview',
        playgroundPort: upstreamPort,
        playgroundOrigin: `http://127.0.0.1:${upstreamPort}`,
        homePostId: 100001,
      },
      writerPreview,
      host: '127.0.0.1',
      port: 0,
      networkHost: 'dev-1',
    });

  const gw1 = await makeGw();
  const gw2 = await makeGw();
  try {
    const cookie1 = await authenticateGateway(gw1);
    const cookie2 = await authenticateGateway(gw2);

    // 1. Every preview route rejects missing, forged, and cross-session cookies with 401
    const unauthRoutes = [
      ['GET', `${PREVIEW_BASE}/view?key=${VALID_KEY}&sourceGeneration=${VALID_GEN}`],
      ['GET', `${PREVIEW_BASE}/client.js`],
      ['GET', `${PREVIEW_BASE}/status?key=${VALID_KEY}&sourceGeneration=${VALID_GEN}`],
      ['POST', `${PREVIEW_BASE}/build`],
      ['GET', `${PREVIEW_BASE}/site/published/${VALID_REV}/`],
      ['GET', `${PREVIEW_BASE}/site/draft/${VALID_REV}/`],
    ];
    for (const [method, reqPath] of unauthRoutes) {
      for (const badCookie of ['', 'gutendocs_gateway_session=forged-value', cookie2]) {
        const res = await rawHttpRequest(gw1.port, {
          method,
          path: reqPath,
          headers: {
            Accept: 'application/json',
            ...(badCookie ? { Cookie: badCookie } : {}),
            ...(method === 'POST'
              ? { Origin: gw1.localOrigin, 'Content-Type': 'application/json', 'X-Gutendocs-Preview': '1' }
              : {}),
          },
          body: method === 'POST' ? JSON.stringify({ key: VALID_KEY, sourceGeneration: VALID_GEN }) : null,
        });
        assert.equal(res.status, 401, `Expected 401 for ${method} ${reqPath} with cookie="${badCookie}"`);
        assertPreviewSecurityHeaders(res.headers, `401 ${method} ${reqPath}`);
      }
    }

    const plainUnauth = await rawHttpRequest(gw1.port, {
      method: 'GET',
      path: `${PREVIEW_BASE}/view?key=${VALID_KEY}&sourceGeneration=${VALID_GEN}`,
      headers: { Accept: 'text/html' },
    });
    assert.equal(plainUnauth.status, 401);
    assert.match(plainUnauth.headers['content-type'], /^text\/plain/);
    assertPreviewSecurityHeaders(plainUnauth.headers, '401 plain text');

    // 2. Invalid Host header / wrong port -> 403
    const badHost = await rawHttpRequest(gw1.port, {
      method: 'GET',
      path: `${PREVIEW_BASE}/status?key=${VALID_KEY}&sourceGeneration=${VALID_GEN}`,
      headers: { Host: 'evil.example:80', Cookie: cookie1 },
    });
    assert.equal(badHost.status, 403);
    assertPreviewSecurityHeaders(badHost.headers, 'bad host');

    // 3. Disguised/traversal namespace paths and internal query params NEVER reach launch, poll, or upstream proxy
    for (const sneaky of [
      '/%5fgutendocs/preview/status',
      '/_gutendocs/launch/../preview/status',
      '/_gutendocs/preview/../launch',
      '/_gutendocs/preview#x',
      '/foo/../_gutendocs/preview#x',
      `${PREVIEW_BASE}/status?key=${encodeURIComponent(VALID_KEY)}&sourceGeneration=${VALID_GEN}&gutendocs_internal_login=1`,
      `${PREVIEW_BASE}/site/published/${VALID_REV}/docs/index.php/foo`,
    ]) {
      const r = await rawTcpRequest(gw1.port, `GET ${sneaky} HTTP/1.1`, { Cookie: cookie1 });
      assert.equal(r.status, 403, `Expected 403 for disguised preview route ${sneaky}`);
      assertPreviewSecurityHeaders(r.headers, sneaky);
    }

    // 4. GET P/status valid (2-param & 4-param), invalid query params (400), and retired (409)
    const st2 = await rawHttpRequest(gw1.port, {
      method: 'GET',
      path: `${PREVIEW_BASE}/status?key=${encodeURIComponent(VALID_KEY)}&sourceGeneration=${VALID_GEN}`,
      headers: { Cookie: cookie1 },
    });
    assert.equal(st2.status, 200);
    assertPreviewSecurityHeaders(st2.headers, 'GET P/status 2-param');
    assert.equal(JSON.parse(st2.body).state, 'idle');

    const st4 = await rawHttpRequest(gw1.port, {
      method: 'GET',
      path: `${PREVIEW_BASE}/status?key=${encodeURIComponent(VALID_KEY)}&sourceGeneration=${VALID_GEN}&scope=published&revision=${VALID_REV}`,
      headers: { Cookie: cookie1 },
    });
    assert.equal(st4.status, 200);
    assertPreviewSecurityHeaders(st4.headers, 'GET P/status 4-param');
    assert.deepEqual(statusCalls[1], {
      key: VALID_KEY,
      sourceGeneration: VALID_GEN,
      scope: 'published',
      revision: VALID_REV,
    });
    assert.equal(JSON.parse(st4.body).state, 'current');

    for (const badStatusQuery of [
      `sourceGeneration=${VALID_GEN}`,
      `key=${encodeURIComponent(VALID_KEY)}`,
      `key=${encodeURIComponent(VALID_KEY)}&key=pages%2Fdup&sourceGeneration=${VALID_GEN}`,
      `key=${encodeURIComponent(VALID_KEY)}&sourceGeneration=${VALID_GEN}&scope=published`,
      `key=${encodeURIComponent(VALID_KEY)}&sourceGeneration=${VALID_GEN}&scope=other&revision=${VALID_REV}`,
      `key=${encodeURIComponent(VALID_KEY)}&sourceGeneration=${VALID_GEN}&scope=published&revision=abc`,
    ]) {
      const r = await rawHttpRequest(gw1.port, {
        method: 'GET',
        path: `${PREVIEW_BASE}/status?${badStatusQuery}`,
        headers: { Cookie: cookie1 },
      });
      assert.equal(r.status, 400, `Expected 400 for status?${badStatusQuery}`);
      assertPreviewSecurityHeaders(r.headers, `status 400 ${badStatusQuery}`);
    }

    const stRetired = await rawHttpRequest(gw1.port, {
      method: 'GET',
      path: `${PREVIEW_BASE}/status?key=pages%2Fretired&sourceGeneration=${VALID_GEN}`,
      headers: { Cookie: cookie1 },
    });
    assert.equal(stRetired.status, 409);
    assertPreviewSecurityHeaders(stRetired.headers, 'GET P/status 409');

    // 5. POST P/build CSRF / Origin / Header / Type / Size / Schema validation
    const validBody = JSON.stringify({ key: VALID_KEY, sourceGeneration: VALID_GEN });
    const postCases = [
      ['missing Origin even with same-origin Referer', { Referer: `${gw1.localOrigin}/wp-admin/post.php`, 'Content-Type': 'application/json', 'X-Gutendocs-Preview': '1' }, validBody, 403],
      ['cross-origin Origin', { Origin: 'http://evil.example', 'Content-Type': 'application/json', 'X-Gutendocs-Preview': '1' }, validBody, 403],
      ['missing X-Gutendocs-Preview', { Origin: gw1.localOrigin, 'Content-Type': 'application/json' }, validBody, 403],
      ['wrong X-Gutendocs-Preview', { Origin: gw1.localOrigin, 'Content-Type': 'application/json', 'X-Gutendocs-Preview': '0' }, validBody, 403],
      ['wrong Content-Type', { Origin: gw1.localOrigin, 'Content-Type': 'text/plain', 'X-Gutendocs-Preview': '1' }, validBody, 415],
      ['oversized body > 4 KiB', { Origin: gw1.localOrigin, 'Content-Type': 'application/json', 'X-Gutendocs-Preview': '1' }, JSON.stringify({ key: 'pages/' + 'a'.repeat(4200), sourceGeneration: VALID_GEN }), 413],
      ['malformed JSON', { Origin: gw1.localOrigin, 'Content-Type': 'application/json', 'X-Gutendocs-Preview': '1' }, '{bad', 400],
      ['invalid key schema', { Origin: gw1.localOrigin, 'Content-Type': 'application/json', 'X-Gutendocs-Preview': '1' }, JSON.stringify({ key: '../escape', sourceGeneration: VALID_GEN }), 400],
      ['extra property', { Origin: gw1.localOrigin, 'Content-Type': 'application/json', 'X-Gutendocs-Preview': '1' }, JSON.stringify({ key: VALID_KEY, sourceGeneration: VALID_GEN, scope: 'draft' }), 400],
      ['retired identity', { Origin: gw1.localOrigin, 'Content-Type': 'application/json', 'X-Gutendocs-Preview': '1' }, JSON.stringify({ key: 'pages/retired', sourceGeneration: VALID_GEN }), 409],
    ];
    for (const [label, extraHeaders, body, expectedStatus] of postCases) {
      const r = await rawHttpRequest(gw1.port, {
        method: 'POST',
        path: `${PREVIEW_BASE}/build`,
        headers: { Cookie: cookie1, ...extraHeaders },
        body,
      });
      assert.equal(r.status, expectedStatus, `POST P/build (${label}): expected ${expectedStatus}, got ${r.status}`);
      assertPreviewSecurityHeaders(r.headers, `POST ${label}`);
    }

    const streamedOversize = await rawHttpRequest(gw1.port, {
      method: 'POST',
      path: `${PREVIEW_BASE}/build`,
      headers: {
        Cookie: cookie1,
        Origin: gw1.localOrigin,
        'Content-Type': 'application/json',
        'X-Gutendocs-Preview': '1',
        'Transfer-Encoding': 'chunked',
      },
      body: JSON.stringify({ key: `pages/${'z'.repeat(4200)}`, sourceGeneration: VALID_GEN }),
    });
    assert.equal(streamedOversize.status, 413);
    assertPreviewSecurityHeaders(streamedOversize.headers, 'POST chunked oversize');

    const postWithQuery = await rawHttpRequest(gw1.port, {
      method: 'POST',
      path: `${PREVIEW_BASE}/build?force=1`,
      headers: { Cookie: cookie1, Origin: gw1.localOrigin, 'Content-Type': 'application/json', 'X-Gutendocs-Preview': '1' },
      body: validBody,
    });
    assert.equal(postWithQuery.status, 400);
    assertPreviewSecurityHeaders(postWithQuery.headers, 'POST build with query');

    for (const [mode, expectedStatus] of [['building', 202], ['failed', 202], ['current', 200]]) {
      buildMode = mode;
      const r = await rawHttpRequest(gw1.port, {
        method: 'POST',
        path: `${PREVIEW_BASE}/build`,
        headers: { Cookie: cookie1, Origin: gw1.localOrigin, 'Content-Type': 'application/json', 'X-Gutendocs-Preview': '1' },
        body: validBody,
      });
      assert.equal(r.status, expectedStatus, `Expected ${expectedStatus} for build mode=${mode}`);
      assertPreviewSecurityHeaders(r.headers, `POST build ${mode}`);
      assert.equal(JSON.parse(r.body).state, mode);
    }

    // Mixed-case Host header matches lowercased Origin on GET status and POST build
    buildMode = 'current';
    const mixedHostStatus = await rawHttpRequest(gw1.port, {
      method: 'GET',
      path: `${PREVIEW_BASE}/status?key=${encodeURIComponent(VALID_KEY)}&sourceGeneration=${VALID_GEN}`,
      headers: { Host: `Dev-1:${gw1.port}`, Origin: `http://dev-1:${gw1.port}`, Cookie: cookie1 },
    });
    assert.equal(mixedHostStatus.status, 200);
    assertPreviewSecurityHeaders(mixedHostStatus.headers, 'mixed-case Host GET status');

    const mixedHostBuild = await rawHttpRequest(gw1.port, {
      method: 'POST',
      path: `${PREVIEW_BASE}/build`,
      headers: {
        Host: `Dev-1:${gw1.port}`,
        Origin: `http://dev-1:${gw1.port}`,
        Cookie: cookie1,
        'Content-Type': 'application/json',
        'X-Gutendocs-Preview': '1',
      },
      body: validBody,
    });
    assert.equal(mixedHostBuild.status, 200);
    assertPreviewSecurityHeaders(mixedHostBuild.headers, 'mixed-case Host POST build');

    // 6. Wrong HTTP methods, X-HTTP-Method-Override, and OPTIONS preflight -> 405 with Allow and zero CORS
    const methodCases = [
      ['GET', `${PREVIEW_BASE}/build`, 'POST', { 'X-HTTP-Method-Override': 'POST' }],
      ['OPTIONS', `${PREVIEW_BASE}/build`, 'POST', {}],
      ['POST', `${PREVIEW_BASE}/status?key=${VALID_KEY}&sourceGeneration=${VALID_GEN}`, 'GET', {}],
      ['POST', `${PREVIEW_BASE}/view?key=${VALID_KEY}&sourceGeneration=${VALID_GEN}`, 'GET, HEAD', {}],
      ['DELETE', `${PREVIEW_BASE}/site/published/${VALID_REV}/`, 'GET, HEAD', {}],
    ];
    for (const [method, reqPath, expectedAllow, extra] of methodCases) {
      const r = await rawHttpRequest(gw1.port, {
        method,
        path: reqPath,
        headers: { Cookie: cookie1, Origin: gw1.localOrigin, ...extra },
      });
      assert.equal(r.status, 405, `${method} ${reqPath}`);
      assert.equal(r.headers.allow, expectedAllow);
      assertPreviewSecurityHeaders(r.headers, `405 ${method} ${reqPath}`);
    }

    // 7. Mismatched supplied Origin on GET reads -> 403
    for (const reqPath of [
      `${PREVIEW_BASE}/status?key=${VALID_KEY}&sourceGeneration=${VALID_GEN}`,
      `${PREVIEW_BASE}/site/published/${VALID_REV}/`,
    ]) {
      const r = await rawHttpRequest(gw1.port, {
        method: 'GET',
        path: reqPath,
        headers: { Cookie: cookie1, Origin: 'http://evil.example' },
      });
      assert.equal(r.status, 403);
      assertPreviewSecurityHeaders(r.headers, `403 Origin ${reqPath}`);
    }

    // 8. Valid GET/HEAD P/view, XSS/invalid P/view (400), and GET/HEAD P/client.js with If-None-Match
    const viewOk = await rawHttpRequest(gw1.port, {
      method: 'GET',
      path: `${PREVIEW_BASE}/view?key=${encodeURIComponent(VALID_KEY)}&sourceGeneration=${VALID_GEN}`,
      headers: { Cookie: cookie1 },
    });
    assert.equal(viewOk.status, 200);
    assert.match(viewOk.body, /data-gutendocs-preview-mode="view"/);
    assert.match(viewOk.body, /gutendocs_return_to_editor/);
    assertPreviewSecurityHeaders(viewOk.headers, 'GET P/view');

    const viewHead = await rawHttpRequest(gw1.port, {
      method: 'HEAD',
      path: `${PREVIEW_BASE}/view?key=${encodeURIComponent(VALID_KEY)}&sourceGeneration=${VALID_GEN}`,
      headers: { Cookie: cookie1 },
    });
    assert.equal(viewHead.status, 200);
    assert.equal(Number(viewHead.headers['content-length']), viewOk.buf.length);
    assert.equal(viewHead.body, '');
    assertPreviewSecurityHeaders(viewHead.headers, 'HEAD P/view');

    const viewBad = await rawHttpRequest(gw1.port, {
      method: 'GET',
      path: `${PREVIEW_BASE}/view?key=${VALID_KEY}&key=pages/dup&sourceGeneration=${VALID_GEN}`,
      headers: { Cookie: cookie1 },
    });
    assert.equal(viewBad.status, 400);
    assert.match(viewBad.body, /data-gutendocs-preview-error="/);
    assertPreviewSecurityHeaders(viewBad.headers, 'GET P/view 400');

    const viewXss = await rawHttpRequest(gw1.port, {
      method: 'GET',
      path: `${PREVIEW_BASE}/view?key=${encodeURIComponent('pages/index"><script>alert(1)</script>')}&sourceGeneration=${VALID_GEN}`,
      headers: { Cookie: cookie1 },
    });
    assert.equal(viewXss.status, 400);
    assert.ok(!viewXss.body.includes('<script>alert(1)</script>'));
    assertPreviewSecurityHeaders(viewXss.headers, 'GET P/view XSS');

    const clientRes = await rawHttpRequest(gw1.port, {
      method: 'GET',
      path: `${PREVIEW_BASE}/client.js`,
      headers: { Cookie: cookie1, 'If-None-Match': '*' },
    });
    assert.equal(clientRes.status, 200);
    assert.match(clientRes.headers['content-type'], /^application\/javascript/);
    assert.equal(clientRes.body, CLIENT_JS_SOURCE);
    assertPreviewSecurityHeaders(clientRes.headers, 'GET P/client.js');

    const clientHead = await rawHttpRequest(gw1.port, {
      method: 'HEAD',
      path: `${PREVIEW_BASE}/client.js`,
      headers: { Cookie: cookie1 },
    });
    assert.equal(clientHead.status, 200);
    assert.equal(Number(clientHead.headers['content-length']), Buffer.byteLength(CLIENT_JS_SOURCE));
    assert.equal(clientHead.body, '');
    assertPreviewSecurityHeaders(clientHead.headers, 'HEAD P/client.js');

    assert.deepEqual(upstreamHits, [], 'Preview routes must never proxy to Playground');
  } finally {
    await gw1.stop();
    await new Promise((resolve) => mockUpstream.close(resolve));
    await gw2.stop();
  }
});

test('gateway strips spoofed X-Gutendocs-Writer-Preview headers and forwards 1 only when writerPreview is attached', async () => {
  const captured = [];
  const mockUpstream = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.searchParams.get('gutendocs_internal_login') === '1') {
      res.setHeader('Set-Cookie', 'wordpress_logged_in_cap=abc; Path=/; HttpOnly');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, editUrl: '/wp-admin/post.php?post=100001&action=edit' }));
      return;
    }
    captured.push({ path: url.pathname, headers: { ...req.headers }, rawHeaders: [...req.rawHeaders] });
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });
  await new Promise((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = mockUpstream.address().port;

  const baseSession = {
    mode: 'edit',
    loginSecret: 'login-sec-cap',
    proxySecret: 'proxy-sec-cap',
    playgroundPort: upstreamPort,
    playgroundOrigin: `http://127.0.0.1:${upstreamPort}`,
    homePostId: 100001,
  };
  const writerPreviewStub = {
    async status() {
      return { state: 'idle', stage: null, scope: 'published', revision: null, url: null, error: null };
    },
    async build() {
      return { state: 'building', stage: 'queued', scope: 'published', revision: null, url: null, error: null };
    },
    acquire: () => null,
    checkPublished: async () => {},
  };

  const gwEnabled = await startEditGateway({
    session: baseSession,
    writerPreview: writerPreviewStub,
    host: '127.0.0.1',
    port: 0,
  });
  const gwDisabled = await startEditGateway({
    session: baseSession,
    writerPreview: null,
    host: '127.0.0.1',
    port: 0,
  });
  try {
    const enabledCookie = await authenticateGateway(gwEnabled);
    const disabledCookie = await authenticateGateway(gwDisabled);

    for (const spoofValue of ['0', 'bogus']) {
      captured.length = 0;
      const res = await rawTcpRequest(gwEnabled.port, 'GET /wp-admin/post.php?post=100001&action=edit HTTP/1.1', {
        Cookie: enabledCookie,
        'X-Gutendocs-Writer-Preview': spoofValue,
        'X_Gutendocs_Writer_Preview': spoofValue,
        'X-Gutendocs_Writer_Preview': spoofValue,
      });
      assert.equal(res.status, 200);
      assert.equal(captured.length, 1);
      assert.equal(captured[0].headers['x-gutendocs-writer-preview'], '1');
      assert.equal(
        captured[0].rawHeaders.filter((h, i) => i % 2 === 0 && h.toLowerCase().replaceAll('_', '-') === 'x-gutendocs-writer-preview').length,
        1,
        'Expected only the single normalized x-gutendocs-writer-preview header',
      );
    }

    captured.length = 0;
    const disabledRes = await rawTcpRequest(gwDisabled.port, 'GET /wp-admin/post.php?post=100001&action=edit HTTP/1.1', {
      Cookie: disabledCookie,
      'X-Gutendocs-Writer-Preview': '1',
      'X_Gutendocs_Writer_Preview': '1',
      'X-Gutendocs_Writer_Preview': '1',
    });
    assert.equal(disabledRes.status, 200);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].headers['x-gutendocs-writer-preview'], undefined);
    assert.equal(
      captured[0].rawHeaders.some((h, i) => i % 2 === 0 && h.toLowerCase().replaceAll('_', '-') === 'x-gutendocs-writer-preview'),
      false,
      'Disabled gateway must strip all spoofed writer-preview headers',
    );

    captured.length = 0;
    const disabledStatus = await rawHttpRequest(gwDisabled.port, {
      method: 'GET',
      path: `${PREVIEW_BASE}/status?key=${encodeURIComponent(VALID_KEY)}&sourceGeneration=${VALID_GEN}`,
      headers: { Cookie: disabledCookie },
    });
    assert.equal(disabledStatus.status, 404);
    assertPreviewSecurityHeaders(disabledStatus.headers, 'disabled gateway status 404');
    assert.equal(captured.length, 0);
  } finally {
    await gwEnabled.stop();
    await gwDisabled.stop();
    await new Promise((resolve) => mockUpstream.close(resolve));
  }
});

test('preview file serving enforces containment, hardlink/symlink/ext rejection, root+subpath routing, draft scope, final </body> injection, stream-abort lease release, and 410 expiry', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gd38-http-site-'));
  const siteDir = realpathSync(path.join(mkdirSync(path.join(dir, 'site'), { recursive: true }) || path.join(dir, 'site')));
  const rootSiteDir = realpathSync(path.join(mkdirSync(path.join(dir, 'root-site'), { recursive: true }) || path.join(dir, 'root-site')));
  const outsideDir = path.join(dir, 'outside');
  mkdirSync(path.join(siteDir, 'guide'), { recursive: true });
  mkdirSync(path.join(siteDir, 'code'), { recursive: true });
  mkdirSync(path.join(siteDir, 'assets'), { recursive: true });
  mkdirSync(path.join(siteDir, 'pagefind'), { recursive: true });
  mkdirSync(path.join(siteDir, 'old-guide'), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  const guideHtml = '<!doctype html><html lang="en"><body><h1>Guide - café 🚀</h1></body></html>';
  const codeBodyHtml = '<!doctype html><html lang="en"><body><pre><code></body></code></pre><p>After</p></body></html>';
  const redirectStub = '<!doctype html><html lang="en"><head><meta http-equiv="refresh" content="0;url=../guide/"></head><body>Moved</body></html>';
  const custom404 = '<!doctype html><html><body><h1>Not Found</h1></body></html>';
  const svgBody = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
  const jsBody = 'export const ok = true;\n';
  const bigBin = Buffer.alloc(1024 * 1024, 0x41);
  const pfMeta = Buffer.from([0x01, 0x02, 0x03, 0x04]);
  const wasmBody = Buffer.from([0x00, 0x61, 0x73, 0x6d]);

  writeFileSync(path.join(siteDir, 'index.html'), '<!doctype html><html><body><h1>Home</h1></body></html>', 'utf8');
  writeFileSync(path.join(siteDir, 'guide', 'index.html'), guideHtml, 'utf8');
  writeFileSync(path.join(siteDir, 'code', 'index.html'), codeBodyHtml, 'utf8');
  writeFileSync(path.join(siteDir, 'old-guide', 'index.html'), redirectStub, 'utf8');
  writeFileSync(path.join(siteDir, '404.html'), custom404, 'utf8');
  writeFileSync(path.join(siteDir, 'assets', 'app.js'), jsBody, 'utf8');
  writeFileSync(path.join(siteDir, 'assets', 'style.css'), 'body{color:#111}', 'utf8');
  writeFileSync(path.join(siteDir, 'assets', 'data.json'), '{"ok":true}', 'utf8');
  writeFileSync(path.join(siteDir, 'assets', 'diagram.svg'), svgBody, 'utf8');
  writeFileSync(path.join(siteDir, 'assets', 'search.wasm'), wasmBody);
  writeFileSync(path.join(siteDir, 'assets', 'big.bin'), bigBin);
  writeFileSync(path.join(siteDir, 'pagefind', 'meta.pf_meta'), pfMeta);
  writeFileSync(path.join(siteDir, 'pagefind', 'idx.pf_index'), Buffer.from([5, 6]));
  writeFileSync(path.join(siteDir, 'pagefind', 'frag.pf_fragment'), Buffer.from([7, 8]));
  writeFileSync(path.join(siteDir, 'pagefind', 'main.pagefind'), Buffer.from([9, 10]));

  // Root-prefix site without optional 404.html (also used for draft scope verification)
  writeFileSync(path.join(rootSiteDir, 'index.html'), '<!doctype html><html><body><h1>Draft Root</h1></body></html>', 'utf8');

  // Unsafe entries placed in siteDir AND included in files allowlist to verify fail-closed 403
  writeFileSync(path.join(outsideDir, 'secret.txt'), 'OUTSIDE');
  symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(siteDir, 'assets', 'sym.txt'));
  symlinkSync(outsideDir, path.join(siteDir, 'sym-dir'));
  linkSync(path.join(outsideDir, 'secret.txt'), path.join(siteDir, 'assets', 'hardlink.txt'));
  writeFileSync(path.join(siteDir, 'assets', 'app.js.map'), '{}');
  writeFileSync(path.join(siteDir, 'assets', 'secret.md'), '# raw');
  writeFileSync(path.join(siteDir, 'assets', 'probe.php'), '<?php');
  writeFileSync(path.join(siteDir, 'assets', 'db.sqlite'), 'db');
  writeFileSync(path.join(siteDir, 'build-manifest.json'), '{}');
  writeFileSync(path.join(siteDir, 'assets', '.hidden'), 'secret');

  const files = new Set([
    'index.html',
    'guide/index.html',
    'code/index.html',
    'old-guide/index.html',
    '404.html',
    'assets/app.js',
    'assets/style.css',
    'assets/data.json',
    'assets/diagram.svg',
    'assets/search.wasm',
    'assets/big.bin',
    'assets/sym.txt',
    'sym-dir/secret.txt',
    'assets/hardlink.txt',
    'assets/app.js.map',
    'assets/secret.md',
    'assets/probe.php',
    'assets/db.sqlite',
    'build-manifest.json',
    'assets/.hidden',
    'pagefind/meta.pf_meta',
    'pagefind/idx.pf_index',
    'pagefind/frag.pf_fragment',
    'pagefind/main.pagefind',
  ]);
  const pages = new Map([
    ['index.html', { key: 'pages/index', route: '/', sourceGeneration: 'g1' }],
    ['guide/index.html', { key: 'pages/guide', route: '/guide/', sourceGeneration: 'g2' }],
    ['code/index.html', { key: 'pages/code', route: '/code/', sourceGeneration: 'g3' }],
  ]);

  let checkPublishedCalls = 0;
  let revoked = false;
  let activeLeases = 0;
  let totalReleased = 0;
  const mockUpstream = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.searchParams.get('gutendocs_internal_login') === '1') {
      res.setHeader('Set-Cookie', 'wordpress_logged_in_test=abc; Path=/; HttpOnly');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, editUrl: '/wp-admin/post.php?post=100001&action=edit' }));
      return;
    }
    res.writeHead(500);
    res.end('should-never-proxy');
  });
  await new Promise((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));

  const gw = await startEditGateway({
    session: {
      mode: 'edit',
      loginSecret: 'login-sec-site',
      proxySecret: 'proxy-sec-site',
      playgroundPort: mockUpstream.address().port,
      playgroundOrigin: `http://127.0.0.1:${mockUpstream.address().port}`,
      homePostId: 100001,
    },
    writerPreview: {
      async checkPublished() {
        checkPublishedCalls += 1;
      },
      acquire(scope, revision) {
        if (revoked) return null;
        if (scope === 'published' && revision === VALID_REV) {
          activeLeases += 1;
          return {
            root: siteDir,
            prefix: '/docs/',
            files,
            pages,
            timings: {},
            release() {
              activeLeases -= 1;
              totalReleased += 1;
            },
          };
        }
        if (scope === 'draft' && revision === VALID_DRAFT_REV) {
          activeLeases += 1;
          return {
            root: rootSiteDir,
            prefix: '/',
            files: new Set(['index.html']),
            pages: new Map([['index.html', { key: 'pages/draft', route: '/', sourceGeneration: 'g9' }]]),
            timings: {},
            release() {
              activeLeases -= 1;
              totalReleased += 1;
            },
          };
        }
        return null;
      },
    },
    host: '127.0.0.1',
    port: 0,
  });

  try {
    const cookie = await authenticateGateway(gw);
    const siteBase = `${PREVIEW_BASE}/site/published/${VALID_REV}`;
    const draftBase = `${PREVIEW_BASE}/site/draft/${VALID_DRAFT_REV}`;

    // 1. Canonical HTML gets response-only script tag before FINAL </body>, matching HEAD Content-Length,
    //    multibyte UTF-8 offsets preserved, and on-disk file left untouched
    const guideRes = await rawHttpRequest(gw.port, {
      method: 'GET',
      path: `${siteBase}/docs/guide/`,
      headers: { Cookie: cookie, Range: 'bytes=0-10', 'If-None-Match': '*' },
    });
    assert.equal(guideRes.status, 200);
    assert.equal(checkPublishedCalls, 1);
    assertPreviewSecurityHeaders(guideRes.headers, 'GET guide');
    const tagRe = /<script defer src="\/_gutendocs\/preview\/client\.js" data-gutendocs-preview-mode="site" data-gutendocs-preview-key="pages\/guide" data-gutendocs-preview-generation="g2" data-gutendocs-preview-scope="published" data-gutendocs-preview-revision="a{32}"><\/script>/g;
    assert.equal((guideRes.body.match(tagRe) || []).length, 1);
    assert.equal(guideRes.body.replace(tagRe, ''), guideHtml);
    assert.equal(readFileSync(path.join(siteDir, 'guide', 'index.html'), 'utf8'), guideHtml);

    const guideHead = await rawHttpRequest(gw.port, {
      method: 'HEAD',
      path: `${siteBase}/docs/guide/`,
      headers: { Cookie: cookie },
    });
    assert.equal(guideHead.status, 200);
    assert.equal(Number(guideHead.headers['content-length']), guideRes.buf.length);
    assert.equal(guideHead.body, '');
    assertPreviewSecurityHeaders(guideHead.headers, 'HEAD guide');

    // Literal </body> inside <pre><code> must stay untouched; tag goes before FINAL </body>
    const codeRes = await rawHttpRequest(gw.port, {
      method: 'GET',
      path: `${siteBase}/docs/code/`,
      headers: { Cookie: cookie },
    });
    assert.equal(codeRes.status, 200);
    assert.ok(codeRes.body.includes('<pre><code></body></code></pre><p>After</p><script defer src="/_gutendocs/preview/client.js"'));
    assertPreviewSecurityHeaders(codeRes.headers, 'GET code');
    const codeHead = await rawHttpRequest(gw.port, {
      method: 'HEAD',
      path: `${siteBase}/docs/code/`,
      headers: { Cookie: cookie },
    });
    assert.equal(Number(codeHead.headers['content-length']), codeRes.buf.length);

    // 2. Root-prefix draft scope serving + cross-scope 410 + missing optional 404.html -> 404 JSON
    const draftRes = await rawHttpRequest(gw.port, {
      method: 'GET',
      path: `${draftBase}/`,
      headers: { Cookie: cookie },
    });
    assert.equal(draftRes.status, 200);
    assert.match(draftRes.body, /data-gutendocs-preview-scope="draft"/);
    assert.match(draftRes.body, /data-gutendocs-preview-key="pages\/draft"/);
    assertPreviewSecurityHeaders(draftRes.headers, 'GET draft root');

    const crossScope = await rawHttpRequest(gw.port, {
      method: 'GET',
      path: `${PREVIEW_BASE}/site/published/${VALID_DRAFT_REV}/`,
      headers: { Cookie: cookie },
    });
    assert.equal(crossScope.status, 410);
    assertPreviewSecurityHeaders(crossScope.headers, 'cross-scope 410');

    const draftMissing = await rawHttpRequest(gw.port, {
      method: 'GET',
      path: `${draftBase}/no-such-page/`,
      headers: { Cookie: cookie },
    });
    assert.equal(draftMissing.status, 404);
    assert.match(draftMissing.headers['content-type'], /^application\/json/);
    assertPreviewSecurityHeaders(draftMissing.headers, 'draft missing 404');

    // 3. Non-canonical HTML (alias redirect stub) served verbatim without script tag
    const stubRes = await rawHttpRequest(gw.port, {
      method: 'GET',
      path: `${siteBase}/docs/old-guide/`,
      headers: { Cookie: cookie },
    });
    assert.equal(stubRes.status, 200);
    assert.equal(stubRes.body, redirectStub);
    assertPreviewSecurityHeaders(stubRes.headers, 'GET redirect stub');

    // 4. Subpath redirects preserve query string + security headers; dir listing denied; out-of-prefix 404
    const barePrefix = await rawHttpRequest(gw.port, {
      method: 'GET',
      path: `${siteBase}/docs?tab=1`,
      headers: { Cookie: cookie },
    });
    assert.equal(barePrefix.status, 301);
    assert.equal(barePrefix.headers.location, `${siteBase}/docs/?tab=1`);
    assertPreviewSecurityHeaders(barePrefix.headers, '301 bare prefix');

    const bareGuide = await rawHttpRequest(gw.port, {
      method: 'GET',
      path: `${siteBase}/docs/guide?ref=2`,
      headers: { Cookie: cookie },
    });
    assert.equal(bareGuide.status, 301);
    assert.equal(bareGuide.headers.location, `${siteBase}/docs/guide/?ref=2`);
    assertPreviewSecurityHeaders(bareGuide.headers, '301 bare guide');

    for (const missingPath of [
      `${siteBase}/docs-other/`,
      `${siteBase}/guide/`,
      `${siteBase}/docs/missing/`,
      `${siteBase}/docs/assets/`,
    ]) {
      const r = await rawHttpRequest(gw.port, {
        method: 'GET',
        path: missingPath,
        headers: { Cookie: cookie },
      });
      assert.equal(r.status, 404, missingPath);
      assertPreviewSecurityHeaders(r.headers, `404 ${missingPath}`);
      if (missingPath === `${siteBase}/docs/missing/` || missingPath === `${siteBase}/docs/assets/`) {
        assert.equal(r.body, custom404);
      }
    }

    // 5. Query params attempting to select file/scope are ignored (serves index.html for pages/index)
    const queryTamper = await rawHttpRequest(gw.port, {
      method: 'GET',
      path: `${siteBase}/docs/?file=assets/secret.md&scope=draft`,
      headers: { Cookie: cookie },
    });
    assert.equal(queryTamper.status, 200);
    assert.match(queryTamper.body, /<h1>Home<\/h1>/);
    assert.match(queryTamper.body, /data-gutendocs-preview-scope="published"/);

    // 6. MIME types, SVG sandbox, security headers, and full Range ignore
    const mimeChecks = [
      ['assets/app.js', 'text/javascript; charset=utf-8', jsBody],
      ['assets/style.css', 'text/css; charset=utf-8', 'body{color:#111}'],
      ['assets/data.json', 'application/json; charset=utf-8', '{"ok":true}'],
      ['assets/diagram.svg', 'image/svg+xml', svgBody],
      ['assets/search.wasm', 'application/wasm', wasmBody],
      ['pagefind/meta.pf_meta', 'application/octet-stream', pfMeta],
      ['pagefind/idx.pf_index', 'application/octet-stream', Buffer.from([5, 6])],
      ['pagefind/frag.pf_fragment', 'application/octet-stream', Buffer.from([7, 8])],
      ['pagefind/main.pagefind', 'application/octet-stream', Buffer.from([9, 10])],
    ];
    for (const [rel, expectedMime, expectedBody] of mimeChecks) {
      const r = await rawHttpRequest(gw.port, {
        method: 'GET',
        path: `${siteBase}/docs/${rel}`,
        headers: { Cookie: cookie, Range: 'bytes=0-1', 'If-None-Match': '*' },
      });
      assert.equal(r.status, 200, rel);
      assert.equal(r.headers['content-type'], expectedMime, rel);
      assertPreviewSecurityHeaders(r.headers, `asset ${rel}`);
      assert.deepEqual(r.buf, Buffer.isBuffer(expectedBody) ? expectedBody : Buffer.from(expectedBody));
      if (rel.endsWith('.svg')) {
        assert.equal(r.headers['content-security-policy'], 'sandbox');
      }
    }

    // 7. Strict 403 on raw/encoded traversal, malformed escapes, control chars, backslash, dotfiles, PHP, maps, md, sqlite, manifest, symlinks, and hardlinks
    const forbidden = [
      `${siteBase}/docs/assets/../guide/index.html`,
      `${siteBase}/docs/assets/..%2fguide/index.html`,
      `${siteBase}/docs/assets/%2e%2e/guide/index.html`,
      `${siteBase}/docs/assets/%ZZ.js`,
      `${siteBase}/docs/assets/a%0a.js`,
      `${siteBase}/docs/assets/a\\b.js`,
      `${siteBase}/docs/assets/a%00.js`,
      `${siteBase}/docs/assets/a%252e.js`,
      `${siteBase}/docs/assets/a%5cb.js`,
      `${siteBase}/docs/assets//app.js`,
      `${siteBase}/docs/assets/.hidden`,
      `${siteBase}/docs/assets/app.js.map`,
      `${siteBase}/docs/assets/secret.md`,
      `${siteBase}/docs/assets/probe.php`,
      `${siteBase}/docs/assets/db.sqlite`,
      `${siteBase}/docs/build-manifest.json`,
      `${siteBase}/docs/assets/sym.txt`,
      `${siteBase}/docs/sym-dir/secret.txt`,
      `${siteBase}/docs/assets/hardlink.txt`,
    ];
    for (const reqPath of forbidden) {
      const r = await rawTcpRequest(gw.port, `GET ${reqPath} HTTP/1.1`, { Cookie: cookie });
      assert.equal(r.status, 403, `Expected 403 for ${reqPath}, got ${r.status}`);
      assertPreviewSecurityHeaders(r.headers, `403 ${reqPath}`);
    }

    // 8. Aborted stream still releases its read lease
    const releasedBeforeAbort = totalReleased;
    await new Promise((resolve) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: gw.port,
          method: 'GET',
          path: `${siteBase}/docs/assets/big.bin`,
          headers: { Host: `127.0.0.1:${gw.port}`, Cookie: cookie },
        },
        (res) => {
          res.once('data', () => {
            req.destroy();
            resolve();
          });
        },
      );
      req.on('error', () => resolve());
      req.end();
    });
    const abortDeadline = Date.now() + 2000;
    while (activeLeases > 0 && Date.now() < abortDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(totalReleased > releasedBeforeAbort, 'Aborted stream must increment released lease count');
    assert.equal(activeLeases, 0, 'Aborted stream must release its read lease');

    // 9. Expired/revoked revision returns 410 HTML for page navigations and 410 JSON for assets/JS/Pagefind/non-document requests
    revoked = true;
    for (const extraHeaders of [{ Accept: 'text/html' }, { Accept: 'text/html', 'Sec-Fetch-Dest': 'document' }]) {
      const r = await rawHttpRequest(gw.port, {
        method: 'GET',
        path: `${siteBase}/docs/guide/`,
        headers: { Cookie: cookie, ...extraHeaders },
      });
      assert.equal(r.status, 410);
      assert.match(r.headers['content-type'], /^text\/html/);
      assert.match(r.body, /expired/i);
      assert.match(r.body, /<a\b[^>]*href="[^"]*\/wp-admin\/edit\.php\?post_type=page"/);
      assertPreviewSecurityHeaders(r.headers, `410 HTML ${JSON.stringify(extraHeaders)}`);
    }
    for (const [gonePath, extraHeaders] of [
      [`${siteBase}/docs/assets/app.js`, { Accept: 'text/html' }],
      [`${siteBase}/docs/pagefind/meta.pf_meta`, { Accept: 'text/html' }],
      [`${siteBase}/docs/guide/`, { Accept: 'application/json' }],
      [`${siteBase}/docs/guide/`, { Accept: 'text/html', 'Sec-Fetch-Dest': 'script' }],
      [`${PREVIEW_BASE}/site/published/${VALID_REV_2}/docs/`, { Accept: 'application/json' }],
    ]) {
      const r = await rawHttpRequest(gw.port, {
        method: 'GET',
        path: gonePath,
        headers: { Cookie: cookie, ...extraHeaders },
      });
      assert.equal(r.status, 410, `Expected 410 for ${gonePath}`);
      assert.match(r.headers['content-type'], /^application\/json/);
      assert.ok(JSON.parse(r.body).error, `Expected JSON error body for ${gonePath}`);
      assertPreviewSecurityHeaders(r.headers, `410 JSON ${gonePath}`);
    }

    assert.equal(activeLeases, 0, 'Every stream/response must release its read lease');
  } finally {
    await gw.stop();
    await new Promise((resolve) => mockUpstream.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('writer-preview-client.js VM: DOM button clicks, handshake, 200 reuse, scope switch, sticky failed, XSS safety, backoff, 401/409/410, visibility, and return fallbacks', async () => {
  // 1. Direct visit on P/view stays idle; POST 200 current reuse navigates immediately
  const direct = loadPreviewClientHarness({
    mode: 'view',
    fetchImpl: async (url, opts) => {
      if (opts?.method === 'POST') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            state: 'current',
            stage: null,
            scope: 'published',
            revision: VALID_REV,
            url: `${PREVIEW_BASE}/site/published/${VALID_REV}/`,
            error: null,
          }),
        };
      }
      assert.ok(url.includes('/status?'), `Direct visit must not POST /build: ${url}`);
      return {
        ok: true,
        status: 200,
        json: async () => ({ state: 'idle', stage: null, scope: 'published', revision: null, url: null, error: null }),
      };
    },
  });
  await new Promise((r) => setImmediate(r));
  assert.match(collectDomText(direct.viewMain), /preview/i);
  assert.equal(direct.fetchCalls.some((c) => c.opts?.method === 'POST'), false);
  const directBtn = direct.client.getShadowRoot().querySelector('button[data-gutendocs-preview-action="primary"]');
  assert.ok(directBtn);
  directBtn.click();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(direct.navigations, [{ kind: 'replace', url: `${PREVIEW_BASE}/site/published/${VALID_REV}/` }]);
  direct.client.destroy();

  // 2. Opener handshake sends preview-ready, rejects wrong origin/source, runs one POST P/build, navigates on current
  const postedToOpener = [];
  const opener = {
    closed: false,
    postMessage(msg, targetOrigin) {
      postedToOpener.push({ msg, targetOrigin });
    },
  };
  let viewStatus = { state: 'building', stage: 'index', scope: 'published', revision: null, url: null, error: null };
  const handshake = loadPreviewClientHarness({
    mode: 'view',
    opener,
    fetchImpl: async (_url, opts) => {
      if (opts?.method === 'POST') {
        assert.equal(opts.headers['X-Gutendocs-Preview'], '1');
        assert.equal(opts.headers['Content-Type'], 'application/json');
        return { ok: true, status: 202, json: async () => viewStatus };
      }
      return { ok: true, status: 200, json: async () => viewStatus };
    },
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(postedToOpener[0]?.msg?.type, 'preview-ready');
  assert.equal(postedToOpener[0]?.targetOrigin, handshake.origin);

  handshake.win.dispatchEvent({
    type: 'message',
    origin: 'http://evil.example',
    source: opener,
    data: { channel: 'gutendocs-preview', type: 'preview-request', key: VALID_KEY, sourceGeneration: VALID_GEN },
  });
  handshake.win.dispatchEvent({
    type: 'message',
    origin: handshake.origin,
    source: { other: true },
    data: { channel: 'gutendocs-preview', type: 'preview-request', key: VALID_KEY, sourceGeneration: VALID_GEN },
  });
  assert.equal(handshake.fetchCalls.filter((c) => c.opts?.method === 'POST').length, 0);

  handshake.win.dispatchEvent({
    type: 'message',
    origin: handshake.origin,
    source: opener,
    data: { channel: 'gutendocs-preview', type: 'preview-request', key: VALID_KEY, sourceGeneration: VALID_GEN },
  });
  handshake.win.dispatchEvent({
    type: 'message',
    origin: handshake.origin,
    source: opener,
    data: { channel: 'gutendocs-preview', type: 'preview-request', key: VALID_KEY, sourceGeneration: VALID_GEN },
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(handshake.fetchCalls.filter((c) => c.opts?.method === 'POST').length, 1);

  viewStatus = {
    state: 'current',
    stage: null,
    scope: 'published',
    revision: VALID_REV,
    url: `${PREVIEW_BASE}/site/published/${VALID_REV}/`,
    error: null,
  };
  await handshake.client.pollNow();
  assert.deepEqual(handshake.navigations, [{ kind: 'replace', url: `${PREVIEW_BASE}/site/published/${VALID_REV}/` }]);
  handshake.client.destroy();

  // 3. Site mode: DOM Refresh/Return clicks, disabled while building, XSS-safe error textContent, scope switch nav, cross-origin ack ignored
  let nextSiteRes = {
    state: 'current',
    stage: null,
    scope: 'published',
    revision: VALID_REV,
    url: `${PREVIEW_BASE}/site/published/${VALID_REV}/`,
    error: null,
  };
  let resolveBuildPost = null;
  const site = loadPreviewClientHarness({
    mode: 'site',
    scope: 'published',
    revision: VALID_REV,
    opener,
    fetchImpl: async (_url, opts) => {
      if (opts?.method === 'POST') {
        return new Promise((resolve) => {
          resolveBuildPost = () => resolve({
            ok: true,
            status: 202,
            json: async () => ({
              state: 'building',
              stage: 'queued',
              scope: 'published',
              revision: VALID_REV,
              url: `${PREVIEW_BASE}/site/published/${VALID_REV}/`,
              error: null,
            }),
          });
        });
      }
      return { ok: true, status: 200, json: async () => nextSiteRes };
    },
  });
  await new Promise((r) => setImmediate(r));
  const shadowText = () => collectDomText(site.client.getShadowRoot());
  const primaryBtn = () => site.client.getShadowRoot().querySelector('button[data-gutendocs-preview-action="primary"]');
  const returnBtn = () => site.client.getShadowRoot().querySelector('button[data-gutendocs-preview-action="return"]');

  const currentText = shadowText();
  assert.equal(site.client.getState().status.state, 'current');
  assert.ok(currentText.trim().length > 0);
  assert.match(currentText, /gutendocs deploy/);
  assert.ok(site.fetchCalls[0].url.includes(`scope=published&revision=${VALID_REV}`));

  nextSiteRes = {
    state: 'stale',
    stage: null,
    scope: 'published',
    revision: VALID_REV,
    url: `${PREVIEW_BASE}/site/published/${VALID_REV}/`,
    error: null,
  };
  await site.client.pollNow();
  assert.equal(site.client.getState().status.state, 'stale');
  const staleText = shadowText();
  assert.match(staleText, /outdated|stale/i);
  assert.doesNotMatch(staleText, /previewed locally/i);
  assert.match(primaryBtn().textContent, /refresh/i);

  // Click real DOM Refresh button -> disabled while building
  primaryBtn().click();
  assert.equal(primaryBtn().disabled, true);
  assert.equal(site.client.getState().awaitingBuildNavigation, true);
  resolveBuildPost();
  await new Promise((r) => setImmediate(r));

  // Sticky failed with XSS payload renders safely as textContent and keeps outdated copy
  nextSiteRes = {
    state: 'failed',
    stage: null,
    scope: 'published',
    revision: VALID_REV,
    url: `${PREVIEW_BASE}/site/published/${VALID_REV}/`,
    error: {
      file: 'pages/index.md',
      line: 12,
      column: 3,
      message: '<img src=x onerror=alert(1)> Broken link.',
      hint: 'Fix the link.',
    },
  };
  await site.client.pollNow();
  assert.equal(site.fetchCalls[site.fetchCalls.length - 1].url.includes('revision='), false);
  const failText = shadowText();
  assert.equal(site.client.getState().status.state, 'failed');
  assert.match(failText, /outdated|failed/i);
  assert.doesNotMatch(failText, /previewed locally/i);
  assert.match(failText, /<img src=x onerror=alert\(1\)>/);
  const errEl = site.client.getShadowRoot().querySelector('span[role="alert"]');
  assert.ok(errEl);
  assert.equal(errEl.childNodes.length, 0, 'XSS error payload must remain pure textContent');
  assert.match(primaryBtn().textContent, /retry/i);
  assert.equal(primaryBtn().disabled, false);

  // Scope change (published -> draft) on same revision ID still navigates
  primaryBtn().click();
  resolveBuildPost();
  await new Promise((r) => setImmediate(r));
  nextSiteRes = {
    state: 'current',
    stage: null,
    scope: 'draft',
    revision: VALID_REV,
    url: `${PREVIEW_BASE}/site/draft/${VALID_REV}/`,
    error: null,
  };
  await site.client.pollNow();
  assert.deepEqual(site.navigations[site.navigations.length - 1], {
    kind: 'assign',
    url: `${PREVIEW_BASE}/site/draft/${VALID_REV}/`,
  });

  // Return button ignores cross-origin ack, falls back on mismatch, closes on valid ack
  returnBtn().click();
  site.win.dispatchEvent({
    type: 'message',
    origin: 'http://evil.example',
    source: opener,
    data: { channel: 'gutendocs-preview', type: 'preview-return-ack', key: VALID_KEY, sourceGeneration: VALID_GEN },
  });
  assert.equal(site.isClosed(), false);
  site.win.dispatchEvent({
    type: 'message',
    origin: site.origin,
    source: opener,
    data: { channel: 'gutendocs-preview', type: 'preview-return-mismatch', key: VALID_KEY, sourceGeneration: VALID_GEN },
  });
  assert.equal(
    site.navigations[site.navigations.length - 1]?.url,
    `/wp-admin/admin-post.php?action=gutendocs_return_to_editor&key=${encodeURIComponent(VALID_KEY)}&sourceGeneration=${VALID_GEN}`,
  );
  returnBtn().click();
  site.win.dispatchEvent({
    type: 'message',
    origin: site.origin,
    source: opener,
    data: { channel: 'gutendocs-preview', type: 'preview-return-ack', key: VALID_KEY, sourceGeneration: VALID_GEN },
  });
  assert.equal(site.isClosed(), true);
  site.client.destroy();

  // 4. Null opener, closed opener, and 400ms ack timeout fallbacks
  for (const badOpener of [null, { closed: true, postMessage() {} }]) {
    const fb = loadPreviewClientHarness({ mode: 'site', scope: 'published', revision: VALID_REV, opener: badOpener });
    await new Promise((r) => setImmediate(r));
    fb.client.returnToEditor();
    assert.equal(
      fb.navigations[0]?.url,
      `/wp-admin/admin-post.php?action=gutendocs_return_to_editor&key=${encodeURIComponent(VALID_KEY)}&sourceGeneration=${VALID_GEN}`,
    );
    fb.client.destroy();
  }
  const timeoutFb = loadPreviewClientHarness({
    mode: 'site',
    scope: 'published',
    revision: VALID_REV,
    opener: { closed: false, postMessage() {} },
  });
  await new Promise((r) => setImmediate(r));
  timeoutFb.client.returnToEditor();
  assert.equal(timeoutFb.flushTimer((entry) => entry.ms === 400), true);
  assert.equal(
    timeoutFb.navigations[0]?.url,
    `/wp-admin/admin-post.php?action=gutendocs_return_to_editor&key=${encodeURIComponent(VALID_KEY)}&sourceGeneration=${VALID_GEN}`,
  );
  timeoutFb.client.destroy();

  // 5. Seq guard, visibility pause/resume, single-outstanding-poll, offline backoff growth, 410 -> stale, 409/401 stop polling
  let pendingLateResolve;
  let seqCount = 0;
  const edge = loadPreviewClientHarness({
    mode: 'site',
    scope: 'published',
    revision: VALID_REV,
    fetchImpl: async () => {
      seqCount += 1;
      if (seqCount === 1) {
        return new Promise((resolve) => {
          pendingLateResolve = resolve;
        });
      }
      if (seqCount === 2) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ state: 'stale', stage: null, scope: 'published', revision: VALID_REV, url: null, error: null }),
        };
      }
      if (seqCount === 3 || seqCount === 4) {
        throw new Error('network down');
      }
      if (seqCount === 5) {
        return { ok: false, status: 410, json: async () => ({ error: 'expired' }) };
      }
      return { ok: false, status: 401, json: async () => ({ error: 'unauth' }) };
    },
  });
  // Single-outstanding-poll guard while seqCount === 1 is in flight
  const countBeforeDup = edge.fetchCalls.length;
  await edge.client.pollNow();
  assert.equal(edge.fetchCalls.length, countBeforeDup);

  await edge.client.triggerBuild();
  pendingLateResolve({
    ok: true,
    status: 200,
    json: async () => ({ state: 'current', stage: null, scope: 'published', revision: VALID_REV, url: null, error: null }),
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(edge.client.getState().status.state, 'stale', 'Out-of-order stale response must be ignored');

  // Offline backoff grows strictly (2000 -> 4000)
  await edge.client.pollNow();
  const delay1 = [...edge.timers.values()][0]?.ms;
  await edge.client.pollNow();
  const delay2 = [...edge.timers.values()][0]?.ms;
  assert.equal(delay1, 2000);
  assert.equal(delay2, 4000);
  assert.equal(edge.client.getState().offline, true);
  const offlineText = collectDomText(edge.client.getShadowRoot());
  assert.notEqual(offlineText, currentText);
  assert.match(offlineText, /cannot verify|offline|reach/i);

  // 410 -> stale
  await edge.client.pollNow();
  assert.equal(edge.client.getState().status.state, 'stale');

  // Hidden pauses polling; focus resumes immediately
  edge.doc.visibilityState = 'hidden';
  edge.doc.dispatchEvent('visibilitychange');
  assert.equal(edge.timers.size, 0);
  edge.doc.visibilityState = 'visible';
  edge.win.dispatchEvent('focus');
  await new Promise((r) => setImmediate(r));
  assert.equal(edge.client.getState().sessionExpired, true);
  assert.equal(edge.timers.size, 0, '401 must stop all polling timers');
  const expiredText = collectDomText(edge.client.getShadowRoot());
  assert.notEqual(expiredText, currentText);
  assert.match(expiredText, /expired/i);
  edge.client.destroy();

  // 409 retired stops polling timers and marks preview unavailable
  const retired = loadPreviewClientHarness({
    mode: 'site',
    scope: 'published',
    revision: VALID_REV,
    fetchImpl: async () => ({ ok: false, status: 409, json: async () => ({ error: 'Document moved.' }) }),
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(retired.client.getState().retired, true);
  assert.equal(retired.timers.size, 0, '409 must stop all polling timers');
  const retiredText = collectDomText(retired.client.getShadowRoot());
  assert.notEqual(retiredText, currentText);
  assert.match(retiredText, /unavailable|moved|deleted|retired/i);
  retired.client.destroy();

  // 6. Unreconciled site page with empty sourceGeneration prompts reconciliation and never claims current local preview
  const unreconciled = loadPreviewClientHarness({
    mode: 'site',
    key: VALID_KEY,
    sourceGeneration: '',
    scope: 'published',
    revision: VALID_REV,
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(unreconciled.client.getState().status.state, 'unreconciled');
  assert.equal(unreconciled.fetchCalls.length, 0);
  const unrecText = collectDomText(unreconciled.client.getShadowRoot());
  assert.match(unrecText, /reconcile/i);
  assert.doesNotMatch(unrecText, /previewed locally/i);
  assert.equal(unreconciled.client.getShadowRoot().querySelector('button[data-gutendocs-preview-action="primary"]').hidden, true);
  const openListLink = unreconciled.client.getShadowRoot().querySelector('a[data-gutendocs-preview-action="open-prior"]');
  assert.equal(openListLink.hidden, false);
  assert.equal(
    openListLink.href,
    `/wp-admin/admin-post.php?action=gutendocs_return_to_editor&key=${encodeURIComponent(VALID_KEY)}`,
  );
  unreconciled.client.destroy();
});
