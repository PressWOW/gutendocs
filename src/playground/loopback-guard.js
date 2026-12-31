/**
 * Child-process preload (`node --import`) for `@wp-playground/cli`.
 *
 * Enforces:
 * 1. Explicit bind host (`127.0.0.1` by default, or verified private interface/wildcard in private mode).
 * 2. Connection-level peer filtering BEFORE HTTP parsing (covering static paths and PHP):
 *    allows loopback peers always, and verified Tailscale peers on verified local Tailscale
 *    interfaces only when private mode is explicitly enabled.
 * 3. Host and Origin validation + stripping of spoofed forwarding headers.
 * 4. Contained read-only serving of project media at `/wp-content/gutendocs-media/*`
 *    directly from `GUTENDOCS_MEDIA_DOCS_DIR` (rejecting `.md`, `.php`, dotfiles, and symlinks).
 */
import { createReadStream, lstatSync, realpathSync, watch } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const LISTEN_HOST = process.env.GUTENDOCS_LISTEN_HOST || '127.0.0.1';
const ALLOW_TAILSCALE = process.env.GUTENDOCS_ALLOW_TAILSCALE === '1';
const ALLOWED_HOSTS = new Set(
  (process.env.GUTENDOCS_ALLOWED_HOSTS || '127.0.0.1,localhost,::1')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean),
);
const ALLOWED_LOCAL_IPS = new Set(
  (process.env.GUTENDOCS_ALLOWED_LOCAL_IPS || '')
    .split(',')
    .map((ip) => normalizeIp(ip.trim()))
    .filter(Boolean),
);
const MEDIA_DOCS_DIR = process.env.GUTENDOCS_MEDIA_DOCS_DIR
  ? safeRealpath(process.env.GUTENDOCS_MEDIA_DOCS_DIR)
  : null;
const MEDIA_PREFIX = '/wp-content/gutendocs-media/';
const FS_SEQ_PATH = '/_gutendocs/fs-seq';
let docsChangeSeq = null;
const FORBIDDEN_MEDIA_EXTS = new Set(['.md', '.markdown', '.php', '.phtml', '.phar', '.htaccess']);
const MIME_TYPES = {
  '.avif': 'image/avif',
  '.css': 'text/css; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.flac': 'audio/flac',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.json': 'application/json; charset=utf-8',
  '.m4a': 'audio/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.ogg': 'audio/ogg',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.wav': 'audio/wav',
  '.webm': 'video/webm',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xml': 'application/xml; charset=utf-8',
  '.zip': 'application/zip',
};

function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

export function normalizeIp(ip) {
  if (typeof ip !== 'string') return '';
  const lower = ip.trim().toLowerCase();
  return lower.startsWith('::ffff:') ? lower.slice(7) : lower;
}

export function isLoopbackIp(ip) {
  const norm = normalizeIp(ip);
  return norm === '::1' || norm.startsWith('127.');
}

export function isTailscaleIp(ip) {
  const norm = normalizeIp(ip);
  if (norm.startsWith('fd7a:115c:a1e0:')) return true;
  const parts = norm.split('.');
  if (parts.length !== 4) return false;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  return a === 100 && b >= 64 && b <= 127 && parts.every((p) => /^\d+$/.test(p) && Number(p) <= 255);
}

export function isPeerAllowed(remoteAddress, localAddress, { allowTailscale = ALLOW_TAILSCALE, allowedLocalIps = ALLOWED_LOCAL_IPS } = {}) {
  if (isLoopbackIp(remoteAddress)) return true;
  if (!allowTailscale) return false;
  const normLocal = normalizeIp(localAddress);
  return isTailscaleIp(remoteAddress) && allowedLocalIps.has(normLocal);
}

export function extractHostname(hostHeader) {
  if (typeof hostHeader !== 'string') return null;
  const raw = hostHeader.trim().toLowerCase();
  if (!raw || /[\s/@\\]/.test(raw)) return null;
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end === -1) return null;
    const after = raw.slice(end + 1);
    if (after && !/^:\d+$/.test(after)) return null;
    return raw.slice(1, end);
  }
  const colon = raw.indexOf(':');
  if (colon === -1) return raw;
  const portPart = raw.slice(colon + 1);
  return /^\d+$/.test(portPart) ? raw.slice(0, colon) : null;
}

export function isRequestHostAndOriginAllowed(req, serverPort, allowedHosts = ALLOWED_HOSTS) {
  const host = extractHostname(req.headers.host);
  if (!host || !allowedHosts.has(host)) return false;

  const origin = req.headers.origin;
  if (origin === undefined) return true;
  if (typeof origin !== 'string' || origin === 'null') return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const originHost = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!allowedHosts.has(originHost)) return false;
    const originPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    if (serverPort && originPort !== String(serverPort)) return false;
    return true;
  } catch {
    return false;
  }
}

export function resolveContainedMediaFile(docsRoot, rawUrlPath) {
  if (!docsRoot || !rawUrlPath.startsWith(MEDIA_PREFIX)) return null;
  const relEncoded = rawUrlPath.slice(MEDIA_PREFIX.length);
  if (!relEncoded) return { status: 404 };
  const rawSegments = relEncoded.split('/');
  const segments = [];
  for (const seg of rawSegments) {
    let decoded;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return { status: 400 };
    }
    if (!decoded || decoded === '.' || decoded === '..' || decoded.startsWith('.') || /[/\\\0]/.test(decoded)) {
      return { status: 403 };
    }
    segments.push(decoded);
  }

  const ext = path.extname(segments[segments.length - 1]).toLowerCase();
  if (FORBIDDEN_MEDIA_EXTS.has(ext)) return { status: 403 };

  let cursor = docsRoot;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    let lst;
    try {
      lst = lstatSync(cursor);
    } catch (err) {
      return { status: err?.code === 'ENOENT' ? 404 : 403 };
    }
    if (lst.isSymbolicLink()) return { status: 403 };
  }

  let finalStat;
  let realFile;
  try {
    finalStat = lstatSync(cursor);
    realFile = realpathSync(cursor);
  } catch {
    return { status: 404 };
  }
  if (!finalStat.isFile() || !realFile.startsWith(docsRoot + path.sep)) {
    return { status: 403 };
  }
  return {
    status: 200,
    filePath: realFile,
    size: finalStat.size,
    etag: `"${finalStat.size}-${Math.trunc(finalStat.mtimeMs)}"`,
    contentType: MIME_TYPES[ext] || 'application/octet-stream',
  };
}

function serveDirectRequest(req, res) {
  const rawUrl = typeof req.url === 'string' ? req.url : '';
  const qIdx = rawUrl.indexOf('?');
  const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
  const isSeq = pathname === FS_SEQ_PATH;
  if (!isSeq && (!MEDIA_DOCS_DIR || !pathname.startsWith(MEDIA_PREFIX))) return false;

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' });
    res.end('Method Not Allowed');
    return true;
  }

  if (isSeq) {
    const body = JSON.stringify({ seq: docsChangeSeq });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(body.length),
      'Cache-Control': 'no-store',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
    return true;
  }

  const resolved = resolveContainedMediaFile(MEDIA_DOCS_DIR, pathname);
  if (!resolved || resolved.status !== 200) {
    res.writeHead(resolved?.status || 404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(resolved?.status === 403 ? 'Forbidden' : 'Not Found');
    return true;
  }

  const headers = {
    'Content-Type': resolved.contentType,
    'Content-Length': String(resolved.size),
    'Cache-Control': 'no-cache',
    ETag: resolved.etag,
    'X-Content-Type-Options': 'nosniff',
  };
  if (req.headers['if-none-match'] === resolved.etag) {
    res.writeHead(304, headers);
    res.end();
    return true;
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return true;
  }
  const stream = createReadStream(resolved.filePath);
  stream.on('error', () => {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
  stream.pipe(res);
  return true;
}

if (process.env.GUTENDOCS_GUARD_ACTIVE === '1') {
  if (process.env.GUTENDOCS_WATCH_DOCS === '1' && MEDIA_DOCS_DIR) {
    try {
      docsChangeSeq = 1;
      const watcher = watch(MEDIA_DOCS_DIR, { recursive: true }, () => {
        if (docsChangeSeq !== null) docsChangeSeq += 1;
      });
      watcher.on('error', () => {
        docsChangeSeq = null;
        try { watcher.close(); } catch { /* ignore */ }
      });
      watcher.unref?.();
    } catch {
      docsChangeSeq = null;
    }
  }
  const originalListen = net.Server.prototype.listen;
  const originalNetEmit = net.Server.prototype.emit;
  const originalHttpEmit = http.Server.prototype.emit;

  function resolveListenHost(requested) {
    if (ALLOW_TAILSCALE) return LISTEN_HOST;
    if (LOOPBACK_HOSTS.has(LISTEN_HOST.toLowerCase())) return LISTEN_HOST;
    return typeof requested === 'string' && LOOPBACK_HOSTS.has(requested.toLowerCase())
      ? requested
      : '127.0.0.1';
  }

  net.Server.prototype.listen = function guardedListen(...args) {
    if (args.length === 0) {
      return originalListen.call(this, { port: 0, host: resolveListenHost(LISTEN_HOST) });
    }
    const first = args[0];
    if (first !== null && typeof first === 'object' && !first.path && first.fd === undefined && !first.handle) {
      return originalListen.call(this, { ...first, host: resolveListenHost(first.host) }, ...args.slice(1));
    }
    if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
      const port = Number(first);
      const rest = args.slice(1);
      const callback = typeof rest[rest.length - 1] === 'function' ? rest.pop() : undefined;
      const requestedHost = typeof rest[0] === 'string' ? rest[0] : LISTEN_HOST;
      const backlog = typeof rest[0] === 'number' ? rest[0] : typeof rest[1] === 'number' ? rest[1] : undefined;
      const opts = backlog !== undefined
        ? { port, host: resolveListenHost(requestedHost), backlog }
        : { port, host: resolveListenHost(requestedHost) };
      return callback ? originalListen.call(this, opts, callback) : originalListen.call(this, opts);
    }
    return originalListen.apply(this, args);
  };

  net.Server.prototype.emit = function guardedNetEmit(event, ...args) {
    if (event === 'connection' && args[0]) {
      const socket = args[0];
      if (!isPeerAllowed(socket.remoteAddress, socket.localAddress)) {
        socket.destroy();
        return false;
      }
    }
    return originalNetEmit.call(this, event, ...args);
  };

  http.Server.prototype.emit = function guardedHttpEmit(event, ...args) {
    if (event === 'request' && args[0] && args[1]) {
      const [req, res] = args;
      for (const h of ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'forwarded', 'x-real-ip']) {
        delete req.headers[h];
      }
      const addr = this.address?.();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      if (!isRequestHostAndOriginAllowed(req, port)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' });
        res.end('Forbidden');
        return true;
      }
      if (serveDirectRequest(req, res)) {
        return true;
      }
    }
    return originalHttpEmit.call(this, event, ...args);
  };
}
