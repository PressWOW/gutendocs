import {
  closeSync,
  constants as fsConstants,
  createReadStream,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { openBrowserNonBlocking } from '../browser.js';
import { COMMAND_HELP_TEXT, hasHelpFlag } from '../help.js';

export const DEFAULT_SERVE_PORT = 8000;

const SERVE_USAGE = 'Usage: gutendocs serve [--output <folder>] [--host HOST] [--port N] [--no-open]';
const PORT_HINT = 'Pass a port number between 1 and 65535 (or omit --port for 8000 or another free port).';
const CONFIG_FILENAME = 'gutendocs.json';
const DEFAULT_OUTPUT_DIR = 'dist';
const NO_FOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const SMALL_FILE_BYTES = 64 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const TAILSCALE_V4_RE = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;

const MIME_TYPES = new Map(
  [
    ['text/html; charset=utf-8', '.html .htm'],
    ['text/css; charset=utf-8', '.css'],
    ['text/javascript; charset=utf-8', '.js .mjs .cjs'],
    ['application/json; charset=utf-8', '.json .map'],
    ['application/manifest+json; charset=utf-8', '.webmanifest'],
    ['application/xml; charset=utf-8', '.xml .xsl'],
    ['application/rss+xml; charset=utf-8', '.rss'],
    ['application/atom+xml; charset=utf-8', '.atom'],
    ['text/plain; charset=utf-8', '.txt .sh .ps1 .toml'],
    ['text/yaml; charset=utf-8', '.yaml .yml'],
    ['text/csv; charset=utf-8', '.csv'],
    ['text/calendar; charset=utf-8', '.ics'],
    ['text/vtt; charset=utf-8', '.vtt'],
    ['image/png', '.png'],
    ['image/jpeg', '.jpg .jpeg'],
    ['image/gif', '.gif'],
    ['image/webp', '.webp'],
    ['image/avif', '.avif'],
    ['image/svg+xml', '.svg'],
    ['image/x-icon', '.ico'],
    ['image/bmp', '.bmp'],
    ['image/tiff', '.tif .tiff'],
    ['font/woff2', '.woff2'],
    ['font/woff', '.woff'],
    ['font/ttf', '.ttf'],
    ['font/otf', '.otf'],
    ['application/vnd.ms-fontobject', '.eot'],
    ['audio/mpeg', '.mp3'],
    ['audio/wav', '.wav'],
    ['audio/flac', '.flac'],
    ['audio/mp4', '.m4a'],
    ['audio/ogg', '.ogg .oga'],
    ['audio/opus', '.opus'],
    ['video/mp4', '.mp4 .m4v'],
    ['video/webm', '.webm'],
    ['video/ogg', '.ogv'],
    ['video/quicktime', '.mov'],
    ['application/pdf', '.pdf'],
    ['application/wasm', '.wasm'],
    ['application/zip', '.zip'],
    ['application/gzip', '.gz .tgz'],
    ['application/x-tar', '.tar'],
    ['application/x-7z-compressed', '.7z'],
    ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.docx'],
    ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.xlsx'],
    ['application/vnd.openxmlformats-officedocument.presentationml.presentation', '.pptx'],
  ].flatMap(([type, exts]) => exts.split(' ').map((ext) => [ext, type])),
);

const taggedError = (stage, message, extra = {}) => Object.assign(new Error(message), { stage, ...extra });
const formatUrlHost = (host) => (typeof host === 'string' && host.includes(':') && !host.startsWith('[') ? `[${host}]` : host);
const stripV4Mapped = (addr) => String(addr || '').trim().toLowerCase().replace(/^::ffff:/, '');
const isLoopbackAddress = (addr) => addr === '::1' || addr === 'localhost' || addr.startsWith('127.');
const isWildcardAddress = (addr) => addr === '0.0.0.0' || addr === '::' || addr === '0:0:0:0:0:0:0:0';

function normalizeHostValue(raw) {
  const value = raw.trim().replace(/^\[(.+)\]$/, '$1');
  if (!value || CONTROL_CHAR_RE.test(value) || /\s/.test(value)) return null;
  return net.isIP(value) || !/[/:\\?#@[\]]/.test(value) ? value : null;
}

export function getContentType(filePath) {
  return MIME_TYPES.get(path.extname(filePath).toLowerCase()) || 'application/octet-stream';
}

function readOptionValue(args, index, flag) {
  const isSeparate = args[index] === flag;
  const value = isSeparate ? args[index + 1] : args[index].slice(flag.length + 1);
  if (value === undefined || (isSeparate && value.startsWith('-'))) {
    throw taggedError('cli', `Missing value for ${flag}.`, { hint: SERVE_USAGE });
  }
  if (!value.trim()) {
    throw taggedError('cli', `Empty value for ${flag}.`, { hint: SERVE_USAGE });
  }
  return { value, nextIndex: isSeparate ? index + 1 : index };
}

export function parseServeArgs(args = []) {
  let output = undefined;
  let host = '127.0.0.1';
  let port = DEFAULT_SERVE_PORT;
  let openBrowser = true;
  let hasExplicitHost = false;
  let hasExplicitPort = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--no-open') {
      openBrowser = false;
    } else if (arg === '--output' || arg.startsWith('--output=')) {
      if (output !== undefined) {
        throw taggedError('cli', 'Repeated --output option for "serve".', { hint: 'Pass --output only once.' });
      }
      const { value, nextIndex } = readOptionValue(args, i, '--output');
      if (CONTROL_CHAR_RE.test(value)) {
        throw taggedError('cli', `Invalid --output value "${value}".`, { hint: SERVE_USAGE });
      }
      output = value;
      i = nextIndex;
    } else if (arg === '--host' || arg.startsWith('--host=')) {
      const { value, nextIndex } = readOptionValue(args, i, '--host');
      const normalized = normalizeHostValue(value);
      if (!normalized) {
        throw taggedError('cli', `Invalid --host value "${value}".`, {
          hint: 'Pass a host IP address or hostname without scheme or port (e.g. 127.0.0.1, 0.0.0.0, ::1).',
        });
      }
      host = normalized;
      hasExplicitHost = true;
      i = nextIndex;
    } else if (arg === '--port' || arg.startsWith('--port=')) {
      const rawPort = arg === '--port' ? args[++i] : arg.slice('--port='.length);
      if (!rawPort || !/^\d+$/.test(rawPort)) {
        throw taggedError('cli', `Invalid --port value "${rawPort ?? ''}".`, { hint: PORT_HINT });
      }
      port = Number(rawPort);
      if (port < 1 || port > 65535) {
        throw taggedError('cli', `Port ${port} is out of valid range (1-65535).`, { hint: PORT_HINT });
      }
      hasExplicitPort = true;
    } else {
      throw taggedError('cli', `Unknown option for "serve": ${arg}`, { hint: SERVE_USAGE });
    }
  }

  return { output, host, port, openBrowser, hasExplicitHost, hasExplicitPort };
}

function formatDisplayDir(absCwd, targetDir) {
  const rel = path.relative(absCwd, targetDir);
  if (!rel) return './';
  return !rel.startsWith('..') && !path.isAbsolute(rel) ? `${rel.split(path.sep).join('/')}/` : targetDir;
}

export async function resolveServeOutputDir({ cwd = process.cwd(), output = undefined } = {}) {
  const absCwd = path.resolve(cwd);
  let targetDir;
  if (output !== undefined) {
    targetDir = path.resolve(absCwd, output);
  } else if (lstatSync(path.join(absCwd, CONFIG_FILENAME), { throwIfNoEntry: false })) {
    const { loadConfig } = await import('../../config/index.js');
    targetDir = loadConfig(absCwd).paths.output;
  } else {
    targetDir = path.resolve(absCwd, DEFAULT_OUTPUT_DIR);
  }

  const displayDir = formatDisplayDir(absCwd, targetDir);
  let st;
  try {
    st = statSync(targetDir);
  } catch (err) {
    const missing = err?.code === 'ENOENT' || err?.code === 'ENOTDIR';
    throw taggedError(
      'serve',
      missing ? `Output directory "${displayDir}" does not exist.` : `Cannot access output directory "${displayDir}": ${err.message}`,
      {
        path: targetDir,
        hint: missing
          ? 'Run "gutendocs build" first to generate the static site, or pass --output <folder> to serve an existing build.'
          : 'Check directory permissions or pass --output <folder> pointing to a readable build folder.',
      },
    );
  }
  if (!st.isDirectory()) {
    throw taggedError('serve', `Output path "${displayDir}" is not a directory.`, {
      path: targetDir,
      hint: 'Run "gutendocs build" first or pass --output <folder> pointing to a built static site directory.',
    });
  }

  const outputDir = realpathSync(targetDir);
  let entries;
  try {
    entries = readdirSync(outputDir);
  } catch (err) {
    throw taggedError('serve', `Cannot read output directory "${displayDir}": ${err.message}`, {
      path: outputDir,
      hint: 'Check directory permissions and retry.',
    });
  }
  if (entries.length === 0) {
    throw taggedError('serve', `Output directory "${displayDir}" is empty.`, {
      path: outputDir,
      hint: 'Run "gutendocs build" first to generate the static site before running "gutendocs serve".',
    });
  }

  return { outputDir, displayDir };
}

function parseRequestPath(rawUrl) {
  const urlStr = typeof rawUrl === 'string' ? rawUrl : '/';
  const noHash = urlStr.split('#', 1)[0];
  const qIdx = noHash.indexOf('?');
  const pathname = qIdx === -1 ? noHash : noHash.slice(0, qIdx);
  const search = qIdx === -1 ? '' : noHash.slice(qIdx);

  if (!pathname.startsWith('/') || pathname.includes('\0')) return { status: 400 };

  const segments = [];
  for (const rawSeg of pathname.split('/')) {
    if (!rawSeg) continue;
    let decoded;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      return { status: 400 };
    }
    if (decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) return { status: 400 };
    if (decoded === '.' || decoded === '..') return { status: 403 };
    segments.push(decoded);
  }

  return { status: 200, segments, hasTrailingSlash: pathname.endsWith('/'), search };
}

function isInsideRoot(realRoot, rootPrefix, targetPath) {
  return targetPath === realRoot || targetPath.startsWith(rootPrefix);
}

function resolveRealPath(realRoot, rootPrefix, candidatePath) {
  try {
    const realPath = realpathSync(candidatePath);
    return isInsideRoot(realRoot, rootPrefix, realPath) ? { status: 200, realPath } : { status: 403 };
  } catch (err) {
    return { status: err?.code === 'ENOENT' || err?.code === 'ENOTDIR' ? 404 : 403 };
  }
}

function hasEscapingAncestor(realRoot, rootPrefix, candidatePath) {
  let dir = path.dirname(candidatePath);
  while (dir.length > realRoot.length && dir.startsWith(rootPrefix)) {
    try {
      return !isInsideRoot(realRoot, rootPrefix, realpathSync(dir));
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') return true;
    }
    dir = path.dirname(dir);
  }
  return false;
}

function sendText(req, res, statusCode, body, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body)),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function sendFile(req, res, filePath, statusCode = 200) {
  if (!lstatSync(filePath, { throwIfNoEntry: false })?.isFile()) return false;
  let fd = -1;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | NO_FOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      closeSync(fd);
      return false;
    }

    const headers = {
      'Content-Type': getContentType(filePath),
      'Content-Length': String(stat.size),
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    };

    if (req.method === 'HEAD' || stat.size === 0) {
      closeSync(fd);
      res.writeHead(statusCode, headers);
      res.end();
      return true;
    }

    if (stat.size <= SMALL_FILE_BYTES) {
      const body = readFileSync(fd);
      closeSync(fd);
      headers['Content-Length'] = String(body.length);
      res.writeHead(statusCode, headers);
      res.end(body);
      return true;
    }

    res.writeHead(statusCode, headers);
    const stream = createReadStream(filePath, { fd, autoClose: true });
    fd = -1;
    const onClose = () => stream.destroy();
    res.once('close', onClose);
    stream.once('end', () => res.off('close', onClose));
    stream.on('error', () => {
      res.off('close', onClose);
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      if (!res.writableEnded) res.end();
    });
    stream.pipe(res);
    return true;
  } catch {
    if (fd !== -1) try { closeSync(fd); } catch {}
    return false;
  }
}

function sendNotFound(req, res, realRoot, rootPrefix) {
  const custom404 = resolveRealPath(realRoot, rootPrefix, path.join(realRoot, '404.html'));
  if (custom404.status === 200 && sendFile(req, res, custom404.realPath, 404)) return;
  sendText(req, res, 404, 'Not Found\n');
}

export function createStaticServer({ outputDir }) {
  const realRoot = realpathSync(outputDir);
  const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;

  return http.createServer((req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendText(req, res, 405, 'Method Not Allowed\n', { Allow: 'GET, HEAD' });
        return;
      }

      const parsed = parseRequestPath(req.url);
      if (parsed.status !== 200) {
        sendText(req, res, parsed.status, parsed.status === 403 ? 'Forbidden\n' : 'Bad Request\n');
        return;
      }

      const { segments, hasTrailingSlash, search } = parsed;
      const candidate = hasTrailingSlash
        ? path.join(realRoot, ...segments, 'index.html')
        : path.join(realRoot, ...segments);
      const entry = resolveRealPath(realRoot, rootPrefix, candidate);

      if (entry.status === 403 || (entry.status === 404 && hasEscapingAncestor(realRoot, rootPrefix, candidate))) {
        sendText(req, res, 403, 'Forbidden\n');
        return;
      }
      if (entry.status !== 200) {
        sendNotFound(req, res, realRoot, rootPrefix);
        return;
      }

      const st = lstatSync(entry.realPath, { throwIfNoEntry: false });
      if (!st) {
        sendNotFound(req, res, realRoot, rootPrefix);
        return;
      }
      if (st.isDirectory()) {
        if (!hasTrailingSlash) {
          const location = `/${segments.map(encodeURIComponent).join('/')}/${search}`;
          sendText(req, res, 301, `Moved Permanently: ${location}\n`, { Location: location });
          return;
        }
        sendNotFound(req, res, realRoot, rootPrefix);
        return;
      }

      if (!st.isFile() || !sendFile(req, res, entry.realPath, 200)) {
        if (!res.headersSent) sendNotFound(req, res, realRoot, rootPrefix);
      }
    } catch {
      if (!res.headersSent) sendText(req, res, 500, 'Internal Server Error\n');
      else if (!res.writableEnded) res.end();
    }
  });
}

function pickNetworkAddress(interfaces, ipv4Only) {
  const v4 = [];
  const v6 = [];
  for (const entries of Object.values(interfaces ?? {})) {
    for (const info of entries ?? []) {
      if (!info || info.internal || !info.address) continue;
      const isV4 = info.family === 4 || info.family === 'IPv4';
      const isV6 = info.family === 6 || info.family === 'IPv6';
      if (isV4 && !info.address.startsWith('169.254.')) v4.push(info.address);
      else if (isV6 && !info.address.toLowerCase().startsWith('fe80:')) v6.push(info.address);
    }
  }
  const preferredV4 = v4.find((ip) => TAILSCALE_V4_RE.test(ip)) ?? v4[0] ?? null;
  return ipv4Only ? preferredV4 : (preferredV4 ?? v6[0] ?? null);
}

function buildServeLinks({ requestedHost, boundAddress, port, interfaces }) {
  const bound = stripV4Mapped(boundAddress || requestedHost);
  let localHost;
  let networkHost = null;

  if (bound === '0.0.0.0') {
    localHost = '127.0.0.1';
    networkHost = pickNetworkAddress(interfaces, true);
  } else if (isWildcardAddress(bound)) {
    localHost = '::1';
    networkHost = pickNetworkAddress(interfaces, false);
  } else if (isLoopbackAddress(bound)) {
    localHost = requestedHost.toLowerCase() === 'localhost' ? 'localhost' : bound;
  } else {
    localHost = net.isIP(requestedHost) ? bound : requestedHost;
  }

  const localUrl = `http://${formatUrlHost(localHost)}:${port}/`;
  const candidateNetwork = networkHost ? `http://${formatUrlHost(networkHost)}:${port}/` : null;
  return { localUrl, networkUrl: candidateNetwork && candidateNetwork !== localUrl ? candidateNetwork : null };
}

function listenOnce(server, { host, port }) {
  return new Promise((resolve, reject) => {
    const onError = (err) => { server.off('listening', onListening); reject(err); };
    const onListening = () => { server.off('error', onError); resolve(server.address()); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen({ host, port });
  });
}

function formatListenError(err, { host, port }) {
  const code = err?.code;
  if (code === 'EADDRINUSE') {
    return taggedError('serve', `Port ${port} on ${host} is already in use.`, {
      hint: 'Choose another port with --port <N>, or omit --port to pick an available port automatically.',
    });
  }
  if (code === 'EACCES') {
    return taggedError('serve', `Permission denied binding to ${host}:${port}.`, {
      hint: 'Choose an unprivileged port (>= 1024) or omit --port.',
    });
  }
  if (code === 'EADDRNOTAVAIL' || code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EINVAL') {
    return taggedError('serve', `Cannot bind to host "${host}" (${code}).`, {
      hint: 'Use 127.0.0.1 for local-only access, 0.0.0.0 for all interfaces, or a valid local IP address or hostname.',
    });
  }
  return taggedError('serve', `Failed to start static server on ${host}:${port}: ${err?.message || String(err)}`, {
    hint: 'Check the --host and --port values and retry.',
  });
}

export async function runServeCommand({
  args = [],
  cwd = process.cwd(),
  stdout = process.stdout,
  openUrl = openBrowserNonBlocking,
  interfaces = os.networkInterfaces(),
  signalTarget = process,
  waitForSignal = true,
} = {}) {
  if (hasHelpFlag(args)) {
    stdout.write(COMMAND_HELP_TEXT.serve);
    return null;
  }

  const { output, host, port, openBrowser, hasExplicitPort } = parseServeArgs(args);
  const { outputDir, displayDir } = await resolveServeOutputDir({ cwd, output });

  const server = createStaticServer({ outputDir });
  let address;
  try {
    try {
      address = await listenOnce(server, { host, port });
    } catch (err) {
      if (!hasExplicitPort && err?.code === 'EADDRINUSE') address = await listenOnce(server, { host, port: 0 });
      else throw err;
    }
  } catch (err) {
    server.close();
    throw formatListenError(err, { host, port });
  }

  const actualPort = typeof address === 'object' && address ? address.port : port;
  const boundAddress = typeof address === 'object' && address ? address.address : host;
  const links = buildServeLinks({ requestedHost: host, boundAddress, port: actualPort, interfaces });

  let stopPromise = null;
  const stop = () => (stopPromise ??= new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
    server.closeAllConnections?.();
  }));

  stdout.write(`Serving ${displayDir}\nLocal:   ${links.localUrl}\n`);
  if (links.networkUrl) stdout.write(`Network: ${links.networkUrl}\n`);
  if (openBrowser) openUrl(links.localUrl);

  const result = { outputDir, displayDir, host: boundAddress, port: actualPort, links, server, stop };
  if (!waitForSignal) return result;

  await new Promise((resolve) => {
    const cleanup = () => {
      signalTarget?.off?.('SIGINT', onSignal);
      signalTarget?.off?.('SIGTERM', onSignal);
    };
    const onSignal = () => {
      cleanup();
      stop().then(resolve);
    };
    signalTarget?.on?.('SIGINT', onSignal);
    signalTarget?.on?.('SIGTERM', onSignal);
    server.once('close', () => {
      cleanup();
      resolve();
    });
  });

  return result;
}
