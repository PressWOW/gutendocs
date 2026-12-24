import {
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import * as configApi from '../../config/index.js';
import { detectReachableHost } from '../../playground/gateway.js';
import { openBrowserNonBlocking } from '../browser.js';
import { COMMAND_HELP_TEXT, hasHelpFlag } from '../help.js';

const BUILD_MANIFEST_RELATIVE_PATH = '.gutendocs/build-manifest.json';

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.rss': 'application/xml; charset=utf-8',
  '.atom': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
  '.pf_fragment': 'application/octet-stream',
  '.pf_index': 'application/octet-stream',
  '.pf_meta': 'application/octet-stream',
  '.pagefind': 'application/octet-stream',
});

const ENCODED_FORBIDDEN_RE = /%(?:00|2e|2f|5c)/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export class PreviewError extends Error {
  constructor(message, { stage = 'preview', path: filePath = null, hint = null, cause = undefined } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'PreviewError';
    this.stage = stage;
    this.path = filePath;
    this.hint = hint;
  }
}

/**
 * Look up the HTTP Content-Type header value for a static file path.
 *
 * @param {string} filePath
 * @returns {string}
 */
export function getMimeType(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

/**
 * Normalize an optional `siteUrl` (full HTTP(S) URL or subpath) to a canonical
 * leading-and-trailing-slash path prefix (e.g. `/` or `/manual/`).
 *
 * @param {string|null|undefined} siteUrl
 * @returns {string}
 */
export function normalizeSitePrefix(siteUrl) {
  if (siteUrl === undefined || siteUrl === null) {
    return '/';
  }
  if (typeof siteUrl !== 'string') {
    throw new PreviewError(`Invalid siteUrl "${String(siteUrl)}": expected a string URL or path prefix.`, {
      stage: 'config',
    });
  }
  const trimmed = siteUrl.trim();
  if (!trimmed || trimmed === '/') {
    return '/';
  }

  let pathname;
  if (trimmed.startsWith('/')) {
    pathname = trimmed;
  } else {
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch (err) {
      throw new PreviewError(`Invalid siteUrl "${siteUrl}": expected an absolute HTTP(S) URL or "/" path prefix.`, {
        stage: 'config',
        cause: err,
      });
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new PreviewError(`Invalid siteUrl "${siteUrl}": protocol must be http: or https:.`, {
        stage: 'config',
      });
    }
    pathname = parsed.pathname;
  }

  if (pathname.includes('\\') || CONTROL_CHAR_RE.test(pathname) || ENCODED_FORBIDDEN_RE.test(pathname)) {
    throw new PreviewError(`Invalid siteUrl path prefix "${pathname}".`, {
      stage: 'config',
    });
  }

  const rawSegments = pathname.split('/').filter((seg) => seg.length > 0);
  const decodedSegments = [];
  for (const rawSeg of rawSegments) {
    let seg;
    try {
      seg = decodeURIComponent(rawSeg);
    } catch (err) {
      throw new PreviewError(`Invalid percent-encoding in siteUrl path prefix "${pathname}".`, {
        stage: 'config',
        cause: err,
      });
    }
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || seg.startsWith('.')) {
      throw new PreviewError(`Unsafe path segment "${seg}" in siteUrl path prefix "${pathname}".`, {
        stage: 'config',
      });
    }
    decodedSegments.push(seg);
  }

  if (decodedSegments.length === 0) {
    return '/';
  }
  return `/${decodedSegments.map((seg) => encodeURIComponent(seg)).join('/')}/`;
}

/**
 * Resolve the normalized site subpath prefix for a loaded config, delegating to
 * GD-14's `getSiteUrlBasePath(config)` when exported by `src/config/index.js`
 * and falling back cleanly to `config?.siteUrl` -> `'/'`.
 *
 * @param {object|null|undefined} config
 * @param {{ getSiteUrlBasePath?: (cfg: any) => string }|null} [configModule=configApi]
 * @returns {string}
 */
export function resolveSiteBasePath(config, configModule = configApi) {
  if (typeof configModule?.getSiteUrlBasePath === 'function') {
    return normalizeSitePrefix(configModule.getSiteUrlBasePath(config));
  }
  return normalizeSitePrefix(config?.siteUrl ?? null);
}

/**
 * Parse CLI arguments for `gutendocs preview [--host HOST] [--port N] [--no-open]`.
 *
 * @param {string[]} args
 * @returns {{ host: string, port: number, openBrowser: boolean }}
 */
export function parsePreviewArgs(args) {
  let host = '0.0.0.0';
  let port = 0;
  let openBrowser = true;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--no-open') {
      openBrowser = false;
    } else if (arg === '--host') {
      const next = args[i + 1];
      if (!next || next.startsWith('-')) {
        const err = new Error('Missing value for --host.');
        err.stage = 'cli';
        err.hint = 'Usage: gutendocs preview [--host HOST] [--port N] [--no-open]';
        throw err;
      }
      host = next;
      i += 1;
    } else if (arg.startsWith('--host=')) {
      host = arg.slice('--host='.length);
      if (!host) {
        const err = new Error('Empty value for --host.');
        err.stage = 'cli';
        err.hint = 'Usage: gutendocs preview [--host HOST] [--port N] [--no-open]';
        throw err;
      }
    } else if (arg === '--port' || arg.startsWith('--port=')) {
      const rawPort = arg === '--port' ? args[++i] : arg.slice('--port='.length);
      if (!rawPort || !/^\d+$/.test(rawPort)) {
        const err = new Error(`Invalid --port value "${rawPort ?? ''}".`);
        err.stage = 'cli';
        err.hint = 'Pass a port number between 1 and 65535 (or omit --port for an available port).';
        throw err;
      }
      port = Number(rawPort);
      if (port < 1 || port > 65535) {
        const err = new Error(`Port ${port} is out of valid range (1-65535).`);
        err.stage = 'cli';
        err.hint = 'Pass a port number between 1 and 65535 (or omit --port for an available port).';
        throw err;
      }
    } else {
      const err = new Error(`Unknown option for "preview": ${arg}`);
      err.stage = 'cli';
      err.hint = 'Usage: gutendocs preview [--host HOST] [--port N] [--no-open]';
      throw err;
    }
  }

  return { host, port, openBrowser };
}

/**
 * Recursively check whether a directory contains at least one non-hidden regular file.
 *
 * @param {string} dirPath
 * @returns {boolean}
 */
function hasBuiltFiles(dirPath) {
  let entries;
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) {
      continue;
    }
    if (entry.isFile()) {
      return true;
    }
    if (entry.isDirectory()) {
      if (hasBuiltFiles(path.join(dirPath, entry.name))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Validate that the configured static output directory exists, is a directory,
 * and contains built files. Returns its canonical realpath.
 *
 * @param {string} outputDir
 * @returns {string}
 */
function resolveValidatedOutputDir(outputDir) {
  if (!outputDir || typeof outputDir !== 'string') {
    throw new PreviewError('Output directory path is required.', {
      stage: 'preview',
      hint: 'Run "gutendocs build" first to generate the static site.',
    });
  }

  let stat;
  try {
    stat = statSync(outputDir);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new PreviewError(`Built output directory "${outputDir}" does not exist.`, {
        stage: 'preview',
        path: outputDir,
        hint: 'Run "gutendocs build" first to build the static site before running "gutendocs preview".',
        cause: err,
      });
    }
    throw new PreviewError(`Cannot access output directory "${outputDir}": ${err.message}`, {
      stage: 'preview',
      path: outputDir,
      hint: 'Check directory permissions or run "gutendocs build".',
      cause: err,
    });
  }

  if (!stat.isDirectory()) {
    throw new PreviewError(`Output path "${outputDir}" is not a directory.`, {
      stage: 'preview',
      path: outputDir,
      hint: 'Fix paths.output in gutendocs.json and run "gutendocs build".',
    });
  }

  const realOutputDir = realpathSync(outputDir);
  if (!hasBuiltFiles(realOutputDir)) {
    throw new PreviewError(`No built static files found in "${outputDir}".`, {
      stage: 'preview',
      path: outputDir,
      hint: 'Run "gutendocs build" first to generate the static site.',
    });
  }

  return realOutputDir;
}

/**
 * Read `.gutendocs/build-manifest.json` gracefully to detect `--include-drafts` builds.
 * Never throws if the manifest is missing, partial, or invalid JSON.
 *
 * @param {string} projectRoot
 * @param {string} outputDir
 * @returns {{ exists: boolean, preview: boolean, output: string|null, manifest: object|null }}
 */
export function readBuildManifestSummary(projectRoot, outputDir) {
  const manifestPath = path.join(projectRoot, BUILD_MANIFEST_RELATIVE_PATH);
  let raw;
  try {
    raw = readFileSync(manifestPath, 'utf8');
  } catch {
    return { exists: false, preview: false, output: null, manifest: null };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { exists: true, preview: false, output: null, manifest: null };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { exists: true, preview: false, output: null, manifest: null };
  }

  // If manifest specifies a relative output path, check whether it matches the outputDir being served.
  let matchesOutput = true;
  if (typeof parsed.output === 'string' && parsed.output.trim().length > 0 && outputDir) {
    try {
      const realRoot = realpathSync(projectRoot);
      const realOut = realpathSync(outputDir);
      const expectedRel = path.relative(realRoot, realOut).split(path.sep).join('/');
      const manifestRel = parsed.output.replace(/\\/g, '/').replace(/\/+$/, '');
      if (manifestRel !== expectedRel) {
        matchesOutput = false;
      }
    } catch {
      // If realpath fails, treat manifest output as matching best-effort
    }
  }

  const hasPreviewFlag =
    matchesOutput &&
    (parsed.preview === true ||
      (Array.isArray(parsed.files) && parsed.files.some((entry) => entry && entry.preview === true)));

  return {
    exists: true,
    preview: hasPreviewFlag,
    output: typeof parsed.output === 'string' ? parsed.output : null,
    manifest: parsed,
  };
}

function formatHostForUrl(host) {
  if (host.includes(':') && !host.startsWith('[')) {
    return `[${host}]`;
  }
  return host;
}

function isInsideDir(realTarget, realBase) {
  const rel = path.relative(realBase, realTarget);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function hasHiddenSegment(relPath) {
  return relPath
    .split(path.sep)
    .filter(Boolean)
    .some((seg) => seg.startsWith('.'));
}

/**
 * Resolve a candidate file or directory inside `realOutputDir` with strict `realpath`
 * containment and dotfile rejection.
 *
 * @param {string} realOutputDir
 * @param {string[]} relSegments
 * @returns {Promise<{ realPath: string, stat: import('node:fs').Stats } | null>}
 */
async function resolveContainedEntry(realOutputDir, relSegments) {
  const candidatePath = path.join(realOutputDir, ...relSegments);
  let realPath;
  try {
    realPath = await fs.realpath(candidatePath);
  } catch {
    return null;
  }

  if (!isInsideDir(realPath, realOutputDir)) {
    return null;
  }

  const relFromBase = path.relative(realOutputDir, realPath);
  if (hasHiddenSegment(relFromBase)) {
    return null;
  }

  let stat;
  try {
    stat = await fs.stat(realPath);
  } catch {
    return null;
  }

  return { realPath, stat };
}

/**
 * Parse and strictly validate the raw HTTP request URL before any path normalization.
 * Rejects path traversal, backslashes, encoded separators/dots, null bytes, control chars,
 * double slashes, malformed percent-encoding, and dotfiles/dot-directories.
 *
 * @param {string} rawUrl
 * @returns {
 *   | { ok: true, segments: string[], hasTrailingSlash: boolean, rawSearch: string }
 *   | { ok: false, status: 400|404, message: string }
 * }
 */
function parseAndValidateRequestUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/')) {
    return { ok: false, status: 400, message: 'Bad Request\n' };
  }

  if (CONTROL_CHAR_RE.test(rawUrl)) {
    return { ok: false, status: 400, message: 'Bad Request\n' };
  }

  const qIndex = rawUrl.indexOf('?');
  const rawPathname = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex);
  const rawSearch = qIndex === -1 ? '' : rawUrl.slice(qIndex);

  if (
    rawPathname.includes('#') ||
    rawPathname.includes('\\') ||
    ENCODED_FORBIDDEN_RE.test(rawPathname)
  ) {
    return { ok: false, status: 400, message: 'Bad Request\n' };
  }

  const hasTrailingSlash = rawPathname.endsWith('/');
  if (rawPathname === '/') {
    return { ok: true, segments: [], hasTrailingSlash: true, rawSearch };
  }

  // Strip leading "/" and optional single trailing "/"
  const inner = hasTrailingSlash ? rawPathname.slice(1, -1) : rawPathname.slice(1);
  if (inner === '') {
    // Handles "//" (empty segment -> prevent open redirect / protocol-relative paths)
    return { ok: false, status: 400, message: 'Bad Request\n' };
  }

  const rawSegments = inner.split('/');
  const segments = [];
  for (const rawSeg of rawSegments) {
    if (rawSeg === '') {
      // Double slash inside path
      return { ok: false, status: 400, message: 'Bad Request\n' };
    }
    let decoded;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      return { ok: false, status: 400, message: 'Bad Request\n' };
    }
    if (
      CONTROL_CHAR_RE.test(decoded) ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded === '.' ||
      decoded === '..'
    ) {
      return { ok: false, status: 400, message: 'Bad Request\n' };
    }
    if (decoded.startsWith('.')) {
      return { ok: false, status: 404, message: '404 Not Found\n' };
    }
    segments.push(decoded);
  }

  return { ok: true, segments, hasTrailingSlash, rawSearch };
}

function sendPlainResponse(res, statusCode, body, isHead, extraHeaders = {}) {
  const buf = Buffer.from(body, 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': String(buf.length),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  if (isHead) {
    res.end();
  } else {
    res.end(buf);
  }
}

async function sendRegularFile(res, realFilePath, statusCode, isHead, contentType = getMimeType(realFilePath)) {
  let fh;
  try {
    fh = await fs.open(realFilePath, 'r');
  } catch {
    return false;
  }

  let stat;
  try {
    stat = await fh.stat();
  } catch {
    await fh.close().catch(() => {});
    return false;
  }

  if (!stat.isFile()) {
    await fh.close().catch(() => {});
    return false;
  }

  if (res.destroyed || res.writableEnded) {
    await fh.close().catch(() => {});
    return true;
  }

  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Content-Length': String(stat.size),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });

  if (isHead) {
    await fh.close().catch(() => {});
    res.end();
    return true;
  }

  await new Promise((resolve) => {
    const stream = fh.createReadStream({ autoClose: true });
    let finished = false;
    const onResClose = () => {
      if (!res.writableFinished && !stream.destroyed) {
        stream.destroy();
      }
      done();
    };
    const done = () => {
      if (finished) return;
      finished = true;
      res.off('close', onResClose);
      resolve();
    };
    stream.on('error', () => {
      if (!res.writableEnded) {
        res.destroy();
      }
      done();
    });
    stream.on('close', done);
    stream.on('end', done);
    res.once('close', onResClose);
    stream.pipe(res);
  });

  return true;
}

async function sendNotFound(res, realOutputDir, isHead) {
  const custom404 = await resolveContainedEntry(realOutputDir, ['404.html']);
  if (custom404 && custom404.stat.isFile()) {
    const served = await sendRegularFile(res, custom404.realPath, 404, isHead, 'text/html; charset=utf-8');
    if (served) {
      return;
    }
  }
  sendPlainResponse(res, 404, '404 Not Found\n', isHead);
}

/**
 * Create a zero-WordPress static preview HTTP server for an existing built output directory.
 * Does not start listening until `server.listen(...)` or `startPreviewServer(...)` is called.
 *
 * @param {{
 *   outputDir: string,
 *   siteUrl?: string|null,
 * }} options
 */
export function createPreviewServer({ outputDir, siteUrl = null }) {
  const realOutputDir = resolveValidatedOutputDir(outputDir);
  const sitePrefix = normalizeSitePrefix(siteUrl);
  const prefixSegments =
    sitePrefix === '/'
      ? []
      : sitePrefix
          .slice(1, -1)
          .split('/')
          .map((seg) => decodeURIComponent(seg));

  const requestHandler = async (req, res) => {
    const method = req.method || 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      sendPlainResponse(res, 405, 'Method Not Allowed\n', false, {
        Allow: 'GET, HEAD',
      });
      return;
    }

    const isHead = method === 'HEAD';
    const parsed = parseAndValidateRequestUrl(req.url || '/');
    if (!parsed.ok) {
      if (parsed.status === 404) {
        await sendNotFound(res, realOutputDir, isHead);
      } else {
        sendPlainResponse(res, parsed.status, parsed.message, isHead);
      }
      return;
    }

    const { segments, hasTrailingSlash, rawSearch } = parsed;

    // Enforce configured siteUrl subpath prefix when non-root
    let relSegments = segments;
    if (prefixSegments.length > 0) {
      if (segments.length < prefixSegments.length) {
        await sendNotFound(res, realOutputDir, isHead);
        return;
      }
      for (let i = 0; i < prefixSegments.length; i += 1) {
        if (segments[i] !== prefixSegments[i]) {
          await sendNotFound(res, realOutputDir, isHead);
          return;
        }
      }
      // Redirect bare subpath prefix without trailing slash (e.g. /manual -> /manual/)
      if (segments.length === prefixSegments.length && !hasTrailingSlash) {
        res.writeHead(301, {
          Location: `${sitePrefix}${rawSearch}`,
          'Content-Length': '0',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end();
        return;
      }
      relSegments = segments.slice(prefixSegments.length);
    }

    // Site root ("/" or "/<prefix>/") -> serve index.html
    if (relSegments.length === 0) {
      const rootIndex = await resolveContainedEntry(realOutputDir, ['index.html']);
      if (rootIndex && rootIndex.stat.isFile()) {
        const served = await sendRegularFile(res, rootIndex.realPath, 200, isHead);
        if (served) return;
      }
      await sendNotFound(res, realOutputDir, isHead);
      return;
    }

    // Trailing slash ("/guide/") -> directory index.html only (never directory listing)
    if (hasTrailingSlash) {
      const dirEntry = await resolveContainedEntry(realOutputDir, relSegments);
      if (dirEntry && dirEntry.stat.isDirectory()) {
        const indexEntry = await resolveContainedEntry(realOutputDir, [...relSegments, 'index.html']);
        if (indexEntry && indexEntry.stat.isFile()) {
          const served = await sendRegularFile(res, indexEntry.realPath, 200, isHead);
          if (served) return;
        }
      }
      await sendNotFound(res, realOutputDir, isHead);
      return;
    }

    // Non-trailing-slash path ("/assets/app.css" or "/guide")
    const entry = await resolveContainedEntry(realOutputDir, relSegments);
    if (!entry) {
      await sendNotFound(res, realOutputDir, isHead);
      return;
    }

    if (entry.stat.isFile()) {
      const served = await sendRegularFile(res, entry.realPath, 200, isHead);
      if (served) return;
      await sendNotFound(res, realOutputDir, isHead);
      return;
    }

    if (entry.stat.isDirectory()) {
      const indexEntry = await resolveContainedEntry(realOutputDir, [...relSegments, 'index.html']);
      if (indexEntry && indexEntry.stat.isFile()) {
        const encodedSubpath = relSegments.map((seg) => encodeURIComponent(seg)).join('/');
        const location = `${sitePrefix}${encodedSubpath}/${rawSearch}`;
        res.writeHead(301, {
          Location: location,
          'Content-Length': '0',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end();
        return;
      }
      // Directory without index.html -> real 404 (never list directory)
      await sendNotFound(res, realOutputDir, isHead);
      return;
    }

    await sendNotFound(res, realOutputDir, isHead);
  };

  const server = http.createServer((req, res) => {
    Promise.resolve(requestHandler(req, res)).catch(() => {
      if (!res.headersSent) {
        sendPlainResponse(res, 500, 'Internal Server Error\n', req.method === 'HEAD');
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  return {
    server,
    outputDir: realOutputDir,
    sitePrefix,
    requestHandler,
  };
}

/**
 * Start the local static preview HTTP server bound to `host:port`.
 *
 * @param {{
 *   outputDir: string,
 *   host?: string,
 *   port?: number,
 *   siteUrl?: string|null,
 *   networkHost?: string|null,
 * }} options
 */
export async function startPreviewServer({
  outputDir,
  host = '0.0.0.0',
  port = 0,
  siteUrl = null,
  networkHost,
}) {
  const { server, outputDir: realOutputDir, sitePrefix } = createPreviewServer({
    outputDir,
    siteUrl,
  });

  let boundPort = 0;
  await new Promise((resolve, reject) => {
    const onError = (err) => {
      if (err.code === 'EADDRINUSE') {
        reject(
          new PreviewError(`Port ${port} is already in use on ${host}.`, {
            stage: 'preview',
            hint: 'Choose a different port with --port or omit --port to pick an available port automatically.',
            cause: err,
          }),
        );
      } else {
        reject(
          new PreviewError(`Failed to bind preview server on ${host}:${port}: ${err.message}`, {
            stage: 'preview',
            hint: 'Check the --host and --port values and ensure the address is available on this machine.',
            cause: err,
          }),
        );
      }
    };
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      const addr = server.address();
      boundPort = typeof addr === 'object' && addr ? addr.port : port;
      resolve();
    });
  });

  const isWildcard = host === '0.0.0.0' || host === '::';
  const isLoopbackOnly = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  const resolvedNetworkHost =
    isWildcard && networkHost === undefined ? detectReachableHost() : networkHost;

  const localOrigin = isWildcard
    ? `http://127.0.0.1:${boundPort}`
    : `http://${formatHostForUrl(host)}:${boundPort}`;

  const networkOrigin = isLoopbackOnly
    ? null
    : isWildcard
      ? resolvedNetworkHost
        ? `http://${formatHostForUrl(resolvedNetworkHost)}:${boundPort}`
        : null
      : `http://${formatHostForUrl(host)}:${boundPort}`;

  const localUrl = `${localOrigin}${sitePrefix}`;
  const networkUrl = networkOrigin ? `${networkOrigin}${sitePrefix}` : null;

  let stopPromise = null;
  function stop() {
    if (!stopPromise) {
      stopPromise = new Promise((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
    return stopPromise;
  }

  return {
    host,
    port: boundPort,
    outputDir: realOutputDir,
    sitePrefix,
    localOrigin,
    networkOrigin,
    localUrl,
    networkUrl,
    server,
    stop,
  };
}

/**
 * Execute `gutendocs preview [--host HOST] [--port N] [--no-open]`.
 */
export async function runPreviewCommand({
  args = [],
  cwd = process.cwd(),
  stdout = process.stdout,
  stderr = process.stderr,
  loadProjectConfig = configApi.loadConfig,
  startServer = startPreviewServer,
  openUrl = openBrowserNonBlocking,
  waitForSignal = true,
  signalSource = process,
}) {
  if (hasHelpFlag(args)) {
    stdout.write(COMMAND_HELP_TEXT.preview);
    return null;
  }
  const { host, port, openBrowser } = parsePreviewArgs(args);
  const config = loadProjectConfig(cwd);
  const outputDir = config.paths.output;
  const relOutput = config.relativePaths?.output || path.relative(config.projectRoot, outputDir) || 'dist';

  const preview = await startServer({
    outputDir,
    host,
    port,
    siteUrl: resolveSiteBasePath(config),
  });

  const manifestSummary = readBuildManifestSummary(config.projectRoot, outputDir);
  const isDraftPreview = manifestSummary.preview;

  const links = {
    localUrl: preview.localUrl,
    networkUrl: preview.networkUrl,
  };

  if (isDraftPreview && stderr) {
    stderr.write(
      'Warning: Previewing a draft build (--include-drafts). Draft pages are included and must not be deployed.\n',
    );
  }

  const draftNote = isDraftPreview ? ', includes drafts' : '';
  stdout.write(`Gutendocs preview ready (serving ${relOutput}/${draftNote})\n`);
  stdout.write(`Local:   ${links.localUrl}\n`);
  if (links.networkUrl && links.networkUrl !== links.localUrl) {
    stdout.write(`Network: ${links.networkUrl}\n`);
  }

  if (openBrowser) {
    openUrl(links.localUrl);
  }

  async function stop() {
    await preview.stop();
  }

  if (!waitForSignal) {
    return { config, preview, links, isDraftPreview, stop };
  }

  await new Promise((resolve) => {
    let stopping = false;
    const onSignal = async () => {
      if (stopping) return;
      stopping = true;
      signalSource.off('SIGINT', onSignal);
      signalSource.off('SIGTERM', onSignal);
      await stop();
      resolve();
    };
    signalSource.on('SIGINT', onSignal);
    signalSource.on('SIGTERM', onSignal);
  });

  return { config, preview, links, isDraftPreview, stop };
}
