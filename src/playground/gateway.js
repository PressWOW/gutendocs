import { execFileSync } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import os from 'node:os';

const GATEWAY_COOKIE_NAME = 'gutendocs_gateway_session';
const DEFAULT_TOKEN_TTL_MS = 5 * 60 * 1000; // 5 minutes
const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export class GatewayError extends Error {
  constructor(message, { stage = 'gateway', hint = null, cause = undefined } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'GatewayError';
    this.stage = stage;
    this.hint = hint;
  }
}

/**
 * Redact launch tokens and gateway/WordPress session cookies from any string before printing.
 *
 * @param {string} text
 * @returns {string}
 */
export function redactSecrets(text) {
  return String(text)
    .replace(/(#_?[A-Za-z0-9_-]{16,})/g, '#[REDACTED]')
    .replace(/(gutendocs_gateway_session=)[^;\s]+/gi, '$1[REDACTED]')
    .replace(/(wordpress_logged_in_[a-f0-9]+=)[^;\s]+/gi, '$1[REDACTED]')
    .replace(/(wordpress_[a-f0-9]+=)[^;\s]+/gi, '$1[REDACTED]')
    .replace(/(x-gutendocs-(?:internal|login|proxy)-secret:\s*)[^\r\n]+/gi, '$1[REDACTED]');
}

/**
 * Rewrite an upstream Location redirect header pointing at the private Playground loopback
 * origin (`127.0.0.1:<playgroundPort>` or `localhost:<playgroundPort>`) to the active
 * gateway origin, leaving relative URLs and unrelated origins intact.
 *
 * @param {string} locationValue
 * @param {number|string} playgroundPort
 * @param {string} forwardedOrigin
 * @returns {string}
 */
export function rewritePlaygroundLocationHeader(locationValue, playgroundPort, forwardedOrigin) {
  if (typeof locationValue !== 'string' || locationValue.length === 0) {
    return locationValue;
  }
  const targetPort = String(playgroundPort);
  const normalizedOrigin = String(forwardedOrigin).replace(/\/+$/, '');
  try {
    const parsed = new URL(locationValue);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return locationValue;
    }
    const hostname = parsed.hostname.toLowerCase();
    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    if ((hostname === '127.0.0.1' || hostname === 'localhost') && port === targetPort) {
      return `${normalizedOrigin}${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
  } catch {
    // Relative Location header (e.g. "/wp-admin/") — preserve unchanged.
  }
  return locationValue;
}

let cachedTailscaleStatus;
function getTailscaleStatus() {
  if (cachedTailscaleStatus !== undefined) {
    return cachedTailscaleStatus;
  }
  try {
    const raw = execFileSync('tailscale', ['status', '--json'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
      encoding: 'utf8',
    });
    cachedTailscaleStatus = JSON.parse(raw);
  } catch {
    cachedTailscaleStatus = null;
  }
  return cachedTailscaleStatus;
}

/**
 * Discover a reachable network hostname for printing alongside localhost URLs.
 * Prefers Tailscale hostname when available (for Tailscale previews), then local IPv4/hostname.
 */
export function detectReachableHost() {
  const parsed = getTailscaleStatus();
  const tsHost = parsed?.Self?.HostName;
  if (typeof tsHost === 'string' && tsHost.trim().length > 0) {
    return tsHost.trim().toLowerCase();
  }

  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const info of entries ?? []) {
      if (info.family === 'IPv4' && !info.internal && info.address) {
        return info.address;
      }
    }
  }
  return os.hostname().toLowerCase();
}

function collectAllowedHostnames(bindHost, networkHost) {
  const allowed = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
  const osHost = os.hostname().toLowerCase();
  if (osHost) allowed.add(osHost);
  if (networkHost) allowed.add(networkHost.toLowerCase());
  if (bindHost && bindHost !== '0.0.0.0' && bindHost !== '::') {
    allowed.add(bindHost.toLowerCase());
  }

  // Also include Tailscale DNSName / IPs and local interface IPs
  const parsed = getTailscaleStatus();
  if (parsed?.Self?.HostName) allowed.add(String(parsed.Self.HostName).toLowerCase());
  if (parsed?.Self?.DNSName) {
    allowed.add(String(parsed.Self.DNSName).replace(/\.$/, '').toLowerCase());
  }
  for (const ip of parsed?.Self?.TailscaleIPs ?? []) {
    allowed.add(String(ip).toLowerCase());
  }

  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const info of entries ?? []) {
      if (info.address) {
        const lower = info.address.toLowerCase();
        allowed.add(lower);
        if (info.family === 'IPv6') {
          allowed.add(`[${lower}]`);
        }
      }
    }
  }

  return allowed;
}

function parseHostHeader(hostHeader) {
  if (typeof hostHeader !== 'string' || hostHeader.trim() === '') {
    return null;
  }
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx === -1) return null;
    const hostname = trimmed.slice(0, closeIdx + 1);
    const rest = trimmed.slice(closeIdx + 1);
    const port = rest.startsWith(':') ? rest.slice(1) : '';
    return { hostname, port, raw: trimmed };
  }
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx === -1) {
    return { hostname: trimmed, port: '', raw: trimmed };
  }
  return {
    hostname: trimmed.slice(0, colonIdx),
    port: trimmed.slice(colonIdx + 1),
    raw: trimmed,
  };
}

function parseCookies(cookieHeader) {
  const cookies = Object.create(null);
  if (typeof cookieHeader !== 'string') return cookies;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) cookies[k] = v;
  }
  return cookies;
}

function readRequestBody(req, maxBytes = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function buildLaunchHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<title>Opening Gutendocs Editor</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; margin: 3rem auto; max-width: 32rem; padding: 0 1rem; color: #1e1e1e; }
  .error { color: #b32d2e; }
</style>
</head>
<body>
<p id="status">Signing in to Gutendocs editor...</p>
<script>
(async function () {
  const statusEl = document.getElementById('status');
  const rawHash = window.location.hash ? window.location.hash.slice(1) : '';
  try {
    window.history.replaceState(null, '', '/_gutendocs/launch');
  } catch (_) {}
  if (!rawHash) {
    statusEl.className = 'error';
    statusEl.textContent = 'Missing launch token. Open the full launch URL printed by gutendocs edit.';
    return;
  }
  try {
    const res = await fetch('/_gutendocs/session', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: rawHash })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.redirect) {
      statusEl.className = 'error';
      statusEl.textContent = data.error || 'Launch token rejected or already used. Restart gutendocs edit for a fresh link.';
      return;
    }
    window.location.replace(data.redirect);
  } catch (err) {
    statusEl.className = 'error';
    statusEl.textContent = 'Could not complete editor login: ' + (err && err.message ? err.message : String(err));
  }
})();
</script>
</body>
</html>`;
}

/**
 * Create and start the Node.js edit gateway fronting a private localhost Playground instance.
 *
 * @param {{
 *   session: Awaited<ReturnType<import('./runner.js').startPlaygroundSession>>,
 *   host?: string,
 *   port?: number,
 *   tokenTtlMs?: number,
 *   networkHost?: string,
 * }} options
 */
export async function startEditGateway({
  session,
  host = '0.0.0.0',
  port = 0,
  tokenTtlMs = DEFAULT_TOKEN_TTL_MS,
  networkHost = detectReachableHost(),
}) {
  if (!session || session.mode !== 'edit' || !session.loginSecret) {
    throw new GatewayError('Edit gateway requires an active Playground edit session with a login secret.');
  }

  const tokens = new Map(); // token -> { expiresAt, used }
  const sessions = new Map(); // sessionToken -> { expiresAt }
  const allowedHostnames = collectAllowedHostnames(host, networkHost);
  let boundPort = 0;

  function isValidHost(hostHeader) {
    const parsed = parseHostHeader(hostHeader);
    if (!parsed) return false;
    if (!allowedHostnames.has(parsed.hostname)) return false;
    if (boundPort === 80) {
      return parsed.port === '' || parsed.port === '80';
    }
    // On any non-default port, Host MUST explicitly carry :<boundPort>.
    return parsed.port === String(boundPort);
  }

  function hasBlockedInternalQueryParam(urlObj) {
    const blocked = new Set(['gutendocs_internal_login', 'gutendocs_health']);
    const isBlockedKey = (key) => {
      const trimmed = String(key).replace(/^ +/, '');
      const mangled = trimmed.replace(/[. \[]/g, '_').toLowerCase();
      const strippedBrackets = trimmed.replace(/[. \[\]]/g, '_').replace(/_+$/g, '').toLowerCase();
      const baseBeforeBracket = trimmed.split('[')[0].replace(/[. ]/g, '_').toLowerCase();
      return (
        blocked.has(mangled) ||
        blocked.has(strippedBrackets) ||
        blocked.has(baseBeforeBracket)
      );
    };

    for (const key of urlObj.searchParams.keys()) {
      if (isBlockedKey(key)) {
        return true;
      }
    }
    const rawSearch = urlObj.search ? urlObj.search.slice(1) : '';
    if (rawSearch) {
      for (const pair of rawSearch.split('&')) {
        if (!pair) continue;
        const eqIdx = pair.indexOf('=');
        const rawKey = eqIdx === -1 ? pair : pair.slice(0, eqIdx);
        let decodedKey = rawKey;
        try {
          decodedKey = decodeURIComponent(rawKey.replace(/\+/g, ' '));
        } catch {
          // keep rawKey if malformed percent-encoding
        }
        if (isBlockedKey(rawKey) || isBlockedKey(decodedKey)) {
          return true;
        }
      }
    }
    return false;
  }

  function isValidOrigin(req) {
    const hostHeader = req.headers.host;
    if (!hostHeader) return false;
    const expectedOrigin = `http://${hostHeader.toLowerCase()}`;
    const origin = req.headers.origin;
    if (typeof origin === 'string') {
      return origin.toLowerCase() === expectedOrigin;
    }
    const referer = req.headers.referer;
    if (typeof referer === 'string') {
      try {
        const refUrl = new URL(referer);
        return refUrl.origin.toLowerCase() === expectedOrigin;
      } catch {
        return false;
      }
    }
    return false;
  }

  function hasValidGatewaySession(req) {
    const cookies = parseCookies(req.headers.cookie);
    const cookieVal = cookies[GATEWAY_COOKIE_NAME];
    if (!cookieVal) return false;
    const entry = sessions.get(cookieVal);
    if (!entry) return false;
    if (Date.now() > entry.expiresAt) {
      sessions.delete(cookieVal);
      return false;
    }
    return true;
  }

  function issueLaunchToken() {
    const token = randomBytes(32).toString('base64url');
    tokens.set(token, {
      expiresAt: Date.now() + tokenTtlMs,
      used: false,
    });
    return token;
  }

  function consumeLaunchToken(candidate) {
    if (typeof candidate !== 'string' || candidate.length < 16) {
      return { ok: false, reason: 'Missing or invalid launch token.' };
    }
    const candidateBuf = Buffer.from(candidate, 'utf8');
    let matchedKey = null;
    for (const storedKey of tokens.keys()) {
      const storedBuf = Buffer.from(storedKey, 'utf8');
      if (storedBuf.length === candidateBuf.length && timingSafeEqual(storedBuf, candidateBuf)) {
        matchedKey = storedKey;
        break;
      }
    }
    if (!matchedKey) {
      return { ok: false, reason: 'Launch token is invalid.' };
    }
    const record = tokens.get(matchedKey);
    if (record.used) {
      return { ok: false, reason: 'Launch token has already been used.' };
    }
    if (Date.now() > record.expiresAt) {
      tokens.delete(matchedKey);
      return { ok: false, reason: 'Launch token has expired.' };
    }
    // Single-use: mark consumed immediately before any async work
    record.used = true;
    return { ok: true };
  }

  function formatLaunchUrl(baseOrigin, token) {
    return `${baseOrigin}/_gutendocs/launch#${token}`;
  }

  async function proxyToPlayground(req, res, { forwardedOrigin }) {
    const upstreamUrl = new URL(req.url || '/', session.playgroundOrigin);
    const forwardHeaders = {};

    for (const [name, value] of Object.entries(req.headers)) {
      const lower = name.toLowerCase();
      // Strip all client-supplied internal bridge headers (only allow strictly validated version/sync headers)
      if (lower.startsWith('x-gutendocs-')) {
        if (
          (lower === 'x-gutendocs-base-hash' ||
            lower === 'x-gutendocs-overwrite-hash' ||
            lower === 'x-gutendocs-projection-hash') &&
          typeof value === 'string' &&
          /^[a-f0-9]{64}$/i.test(value.trim())
        ) {
          forwardHeaders[lower] = value.trim().toLowerCase();
        } else if (
          (lower === 'x-gutendocs-source-generation' || lower === 'x-gutendocs-overwrite-generation') &&
          typeof value === 'string' &&
          /^g[1-9][0-9]{0,15}$/.test(value.trim())
        ) {
          forwardHeaders[lower] = value.trim();
        } else if (
          lower === 'x-gutendocs-key' &&
          typeof value === 'string' &&
          value.trim().length > 0 &&
          value.trim().length <= 512 &&
          /^[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9/_-]*$/.test(value.trim()) &&
          !value.includes('..')
        ) {
          forwardHeaders[lower] = value.trim();
        }
        continue;
      }
      if (lower === 'host' || lower === 'connection' || lower === 'keep-alive' || lower === 'transfer-encoding') {
        continue;
      }
      if (value !== undefined) {
        forwardHeaders[lower] = value;
      }
    }

    forwardHeaders.host = `127.0.0.1:${session.playgroundPort}`;
    // Scope loginSecret strictly to the one-time login handshake; normal proxied traffic uses proxySecret only.
    if (session.proxySecret) {
      forwardHeaders['x-gutendocs-proxy-secret'] = session.proxySecret;
    }
    forwardHeaders['x-gutendocs-forwarded-origin'] = forwardedOrigin;

    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const body = hasBody ? await readRequestBody(req) : undefined;
    if (body !== undefined) {
      forwardHeaders['content-length'] = String(body.length);
    }

    const upstreamRes = await fetch(upstreamUrl, {
      method: req.method,
      headers: forwardHeaders,
      body,
      redirect: 'manual',
    });

    const responseHeaders = {};
    const setCookies = upstreamRes.headers.getSetCookie?.() ?? [];
    for (const [k, v] of upstreamRes.headers.entries()) {
      const lower = k.toLowerCase();
      // Node fetch() transparently decompresses response bodies; strip content-encoding and stale content-length.
      if (
        lower === 'set-cookie' ||
        lower === 'transfer-encoding' ||
        lower === 'connection' ||
        lower === 'content-encoding' ||
        lower === 'content-length'
      ) {
        continue;
      }
      if (lower === 'location') {
        // Rewrite any internal 127.0.0.1/localhost:<playgroundPort> redirects to the gateway's active origin
        responseHeaders[k] = rewritePlaygroundLocationHeader(v, session.playgroundPort, forwardedOrigin);
      } else {
        responseHeaders[k] = v;
      }
    }

    // Ensure caching is disabled on admin/API responses
    if (!responseHeaders['cache-control']) {
      responseHeaders['cache-control'] = 'no-store';
    }

    const responseBody = Buffer.from(await upstreamRes.arrayBuffer());
    responseHeaders['content-length'] = String(responseBody.length);

    if (setCookies.length > 0) {
      res.setHeader('Set-Cookie', setCookies);
    }
    for (const [k, v] of Object.entries(responseHeaders)) {
      res.setHeader(k, v);
    }
    res.statusCode = upstreamRes.status;
    res.end(responseBody);
  }

  const server = http.createServer(async (req, res) => {
    try {
      // 1. Validate Host header on every request
      if (!isValidHost(req.headers.host)) {
        res.writeHead(403, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ error: 'Invalid Host header.' }));
        return;
      }

      const forwardedOrigin = `http://${req.headers.host}`;
      const urlObj = new URL(req.url || '/', forwardedOrigin);
      const pathname = urlObj.pathname;

      // 2. Validate Origin on state-changing requests
      if (STATE_CHANGING_METHODS.has(req.method || 'GET') && !isValidOrigin(req)) {
        res.writeHead(403, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ error: 'Cross-origin request rejected.' }));
        return;
      }

      // 3. Launch page (serves fragment-reading HTML, no auth cookie yet)
      if (req.method === 'GET' && pathname === '/_gutendocs/launch') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          'X-Frame-Options': 'DENY',
        });
        res.end(buildLaunchHtml());
        return;
      }

      // 4. Token exchange endpoint (same-origin POST -> gateway cookie + WP admin cookie)
      if (req.method === 'POST' && pathname === '/_gutendocs/session') {
        const rawBody = await readRequestBody(req, 16 * 1024);
        let parsed;
        try {
          parsed = JSON.parse(rawBody.toString('utf8'));
        } catch {
          res.writeHead(400, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(JSON.stringify({ error: 'Invalid JSON request body.' }));
          return;
        }

        const tokenResult = consumeLaunchToken(parsed?.token);
        if (!tokenResult.ok) {
          res.writeHead(401, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(JSON.stringify({ error: tokenResult.reason }));
          return;
        }

        // Request one-time internal login from the WordPress bridge using the scoped loginSecret
        const loginRes = await fetch(`${session.playgroundOrigin}/?gutendocs_internal_login=1`, {
          method: 'POST',
          redirect: 'manual',
          headers: {
            Host: `127.0.0.1:${session.playgroundPort}`,
            'X-Gutendocs-Login-Secret': session.loginSecret,
            'X-Gutendocs-Forwarded-Origin': forwardedOrigin,
          },
        });

        if (!loginRes.ok) {
          res.writeHead(502, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(JSON.stringify({ error: 'WordPress bridge internal login failed.' }));
          return;
        }

        const loginPayload = await loginRes.json();
        const wpCookies = loginRes.headers.getSetCookie?.() ?? [];

        const gatewaySessionToken = randomBytes(32).toString('base64url');
        sessions.set(gatewaySessionToken, {
          expiresAt: Date.now() + SESSION_TTL_MS,
        });

        const gatewayCookie = `${GATEWAY_COOKIE_NAME}=${gatewaySessionToken}; Path=/; HttpOnly; SameSite=Lax`;
        res.setHeader('Set-Cookie', [gatewayCookie, ...wpCookies]);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });

        const redirectTarget =
          loginPayload?.editUrl ||
          (session.homePostId
            ? `/wp-admin/post.php?post=${session.homePostId}&action=edit`
            : '/wp-admin/edit.php?post_type=page');

        res.end(JSON.stringify({ ok: true, redirect: redirectTarget }));
        return;
      }

      // 5. Require gateway session cookie for EVERY WordPress request
      if (!hasValidGatewaySession(req)) {
        const acceptsJson = String(req.headers.accept || '').includes('application/json');
        res.writeHead(401, {
          'Content-Type': acceptsJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(
          acceptsJson
            ? JSON.stringify({ error: 'Authentication required. Open a valid Gutendocs launch URL.' })
            : 'Authentication required. Open the launch URL printed by gutendocs edit.\n',
        );
        return;
      }

      // 6. Block any direct attempt to hit internal login/health query params (including PHP parse_str variants)
      if (hasBlockedInternalQueryParam(urlObj)) {
        res.writeHead(403, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ error: 'Internal bridge route is not publicly accessible.' }));
        return;
      }

      // 6b. Lightweight authenticated change-detection hint so idle browser polling never blocks
      //     single-threaded PHP-WASM. Returns only { changed, status } (no document content or secrets);
      //     every actual read/refresh/mutation still goes through WordPress with REST nonce & capability checks.
      if (req.method === 'GET' && pathname === '/_gutendocs/poll') {
        const key = (urlObj.searchParams.get('key') || '').trim();
        const baseHash = (urlObj.searchParams.get('baseHash') || '').trim().toLowerCase();
        const sourceGeneration = (urlObj.searchParams.get('sourceGeneration') || '').trim();
        const projectionHash = (urlObj.searchParams.get('projectionHash') || '').trim().toLowerCase();

        if (
          !key ||
          key.length > 512 ||
          !/^[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9/_-]*$/.test(key) ||
          key.includes('..')
        ) {
          res.writeHead(400, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(JSON.stringify({ error: 'Invalid document key.' }));
          return;
        }

        const checkRes = await session.store.check({
          key,
          baseHash: /^[a-f0-9]{64}$/.test(baseHash) ? baseHash : null,
          sourceGeneration: /^g[1-9][0-9]{0,15}$/.test(sourceGeneration) ? sourceGeneration : null,
          projectionHash: /^[a-f0-9]{64}$/.test(projectionHash) ? projectionHash : null,
          includeDocument: false,
        });

        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(
          JSON.stringify({
            changed: checkRes.status !== 'ok',
            status: checkRes.status,
          }),
        );
        return;
      }

      // 7. Proxy authenticated request to private Playground instance
      await proxyToPlayground(req, res, { forwardedOrigin });
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ error: `Gateway proxy error: ${err.message}` }));
      } else {
        res.end();
      }
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        reject(
          new GatewayError(`Port ${port} is already in use on ${host}.`, {
            stage: 'gateway',
            hint: `Choose a different port with --port or omit --port to pick an available port automatically.`,
            cause: err,
          }),
        );
      } else {
        reject(
          new GatewayError(`Failed to bind edit gateway on ${host}:${port}: ${err.message}`, {
            stage: 'gateway',
            cause: err,
          }),
        );
      }
    });
    server.listen(port, host, () => {
      const addr = server.address();
      boundPort = typeof addr === 'object' && addr ? addr.port : port;
      resolve();
    });
  });

  const localOrigin = `http://127.0.0.1:${boundPort}`;
  const isLoopbackOnly = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  const networkOrigin = isLoopbackOnly
    ? null
    : host === '0.0.0.0' || host === '::'
      ? `http://${networkHost}:${boundPort}`
      : `http://${host}:${boundPort}`;

  return {
    host,
    port: boundPort,
    localOrigin,
    networkOrigin,
    server,
    issueLaunchUrl(origin = localOrigin) {
      const token = issueLaunchToken();
      return {
        token,
        url: formatLaunchUrl(origin, token),
      };
    },
    issueLaunchLinks() {
      const terminalToken = issueLaunchToken();
      const browserToken = issueLaunchToken();
      return {
        localUrl: formatLaunchUrl(localOrigin, terminalToken),
        networkUrl: networkOrigin ? formatLaunchUrl(networkOrigin, issueLaunchToken()) : null,
        browserUrl: formatLaunchUrl(localOrigin, browserToken),
      };
    },
    async stop() {
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
