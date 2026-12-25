import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import * as configApi from '../../config/index.js';
import {
  BUILD_MANIFEST_RELATIVE_PATH,
  checkInputInventoryFreshness,
  verifyBuildManifest,
} from '../../deploy/manifest.js';
import { detectReachableHost, openBrowserNonBlocking } from '../browser.js';
import { COMMAND_HELP_TEXT, hasHelpFlag } from '../help.js';
import { readPackageVersion } from '../version.js';
import { runBuildCommand } from './build.js';

const DEFAULT_EXTRA_ROOTS = [
  path.resolve(import.meta.dirname, '../../theme'),
  path.resolve(import.meta.dirname, '../../blocks'),
];
const ENCODED_FORBIDDEN_RE = /%(?:00|2e|2f|5c)/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const BASE_HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

const MIME_GROUPS = [
  ['.html .htm', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js .mjs .cjs', 'text/javascript; charset=utf-8'],
  ['.json .webmanifest .map', 'application/json; charset=utf-8'],
  ['.xml .rss .atom', 'application/xml; charset=utf-8'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.csv', 'text/csv; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg .jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.avif', 'image/avif'],
  ['.gif', 'image/gif'],
  ['.ico', 'image/x-icon'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.ttf', 'font/ttf'],
  ['.otf', 'font/otf'],
  ['.wasm', 'application/wasm'],
  ['.pdf', 'application/pdf'],
  ['.pf_fragment .pf_index .pf_meta .pagefind', 'application/octet-stream'],
];

const MIME_TYPES = Object.freeze(
  Object.fromEntries(MIME_GROUPS.flatMap(([exts, mime]) => exts.split(' ').map((ext) => [ext, mime]))),
);

export class PreviewError extends Error {
  constructor(message, { stage = 'preview', path: filePath = null, hint = null, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'PreviewError';
    this.stage = stage;
    this.path = filePath;
    this.hint = hint;
  }
}

export function getMimeType(filePath) {
  return MIME_TYPES[path.extname(String(filePath || '')).toLowerCase()] || 'application/octet-stream';
}

function formatHostForUrl(host) {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

export function normalizeSitePrefix(siteUrl) {
  try {
    return configApi.getSiteUrlBasePath(siteUrl);
  } catch (cause) {
    throw new PreviewError(cause?.message ?? String(cause), { stage: 'config', cause });
  }
}

export function resolveSiteBasePath(config, configModule = configApi) {
  try {
    const raw = typeof configModule?.getSiteUrlBasePath === 'function'
      ? configModule.getSiteUrlBasePath(config)
      : (config?.siteUrl ?? null);
    return normalizeSitePrefix(raw);
  } catch (err) {
    if (err instanceof PreviewError) throw err;
    throw new PreviewError(err?.message ?? String(err), { stage: 'config', cause: err });
  }
}

export function parsePreviewArgs(args) {
  let host = '0.0.0.0';
  let port = 0;
  let openBrowser = true;
  let includeDrafts = false;
  let quiet = false;

  const usage = 'Usage: gutendocs preview [--host HOST] [--port N] [--no-open] [--include-drafts] [-q|--quiet]';
  const portHint = 'Pass a port number between 1 and 65535 (or omit --port for an available port).';
  const cliError = (message, hint = usage) => Object.assign(new Error(message), { stage: 'cli', hint });

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--no-open') openBrowser = false;
    else if (arg === '--include-drafts') includeDrafts = true;
    else if (arg === '-q' || arg === '--quiet') quiet = true;
    else if (arg === '--host' || arg.startsWith('--host=')) {
      const isSeparate = arg === '--host';
      const value = isSeparate ? args[++i] : arg.slice('--host='.length);
      if (!value || (isSeparate && value.startsWith('-'))) {
        throw cliError(isSeparate ? 'Missing value for --host.' : 'Empty value for --host.');
      }
      host = value;
    } else if (arg === '--port' || arg.startsWith('--port=')) {
      const raw = arg === '--port' ? args[++i] : arg.slice('--port='.length);
      if (!raw || !/^\d+$/.test(raw)) throw cliError(`Invalid --port value "${raw ?? ''}".`, portHint);
      port = Number(raw);
      if (port < 1 || port > 65535) throw cliError(`Port ${port} is out of valid range (1-65535).`, portHint);
    } else {
      throw cliError(`Unknown option for "preview": ${arg}`);
    }
  }
  return { host, port, openBrowser, includeDrafts, quiet };
}

function hasBuiltFiles(dirPath) {
  try {
    return readdirSync(dirPath, { withFileTypes: true }).some((entry) => {
      if (entry.name.startsWith('.')) return false;
      if (entry.isFile()) return true;
      return entry.isDirectory() && hasBuiltFiles(path.join(dirPath, entry.name));
    });
  } catch {
    return false;
  }
}

function resolveValidatedOutputDir(outputDir) {
  if (!outputDir || typeof outputDir !== 'string') {
    throw new PreviewError('Output directory path is required.', {
      hint: 'Run "gutendocs build" first to generate the static site.',
    });
  }

  let stat;
  try {
    stat = statSync(outputDir);
  } catch (cause) {
    const message = cause?.code === 'ENOENT'
      ? `Built output directory "${outputDir}" does not exist.`
      : `Cannot access output directory "${outputDir}": ${cause.message}`;
    throw new PreviewError(message, {
      path: outputDir,
      hint: 'Run "gutendocs build" first to build the static site before running "gutendocs preview".',
      cause,
    });
  }

  if (!stat.isDirectory()) {
    throw new PreviewError(`Output path "${outputDir}" is not a directory.`, {
      path: outputDir,
      hint: 'Fix paths.output in gutendocs.json and run "gutendocs build".',
    });
  }
  const realOut = realpathSync(outputDir);
  if (!hasBuiltFiles(realOut)) {
    throw new PreviewError(`No built static files found in "${outputDir}".`, {
      path: outputDir,
      hint: 'Run "gutendocs build" first to generate the static site.',
    });
  }
  return realOut;
}

export function readBuildManifestSummary(projectRoot, outputDir) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path.join(projectRoot, BUILD_MANIFEST_RELATIVE_PATH), 'utf8'));
  } catch (err) {
    return { exists: err?.code !== 'ENOENT', preview: false, output: null, manifest: null };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { exists: true, preview: false, output: null, manifest: null };
  }

  let matchesOutput = true;
  if (typeof parsed.output === 'string' && parsed.output.trim() && outputDir) {
    try {
      const manifestOut = parsed.output.replace(/\\/g, '/').replace(/\/+$/, '');
      const currentOut = path.relative(realpathSync(projectRoot), realpathSync(outputDir)).split(path.sep).join('/');
      matchesOutput = manifestOut === currentOut;
    } catch {
      // Keep default match state if realpath cannot be resolved.
    }
  }

  const hasPreviewEntry = parsed.preview === true
    || (Array.isArray(parsed.files) && parsed.files.some((entry) => entry?.preview === true));
  return {
    exists: true,
    preview: matchesOutput && hasPreviewEntry,
    output: typeof parsed.output === 'string' ? parsed.output : null,
    manifest: parsed,
  };
}

async function resolveContainedEntry(realOut, segments) {
  try {
    const realPath = await fs.realpath(path.join(realOut, ...segments));
    const rel = path.relative(realOut, realPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    if (rel.split(path.sep).some((part) => part.startsWith('.'))) return null;
    return { realPath, stat: await fs.stat(realPath) };
  } catch {
    return null;
  }
}

function parseRequestUrl(rawUrl) {
  const bad = { ok: false, status: 400, message: 'Bad Request\n' };
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/') || CONTROL_CHAR_RE.test(rawUrl)) return bad;

  const queryIndex = rawUrl.indexOf('?');
  const rawPath = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
  const rawSearch = queryIndex === -1 ? '' : rawUrl.slice(queryIndex);

  if (rawPath.includes('#') || rawPath.includes('\\') || ENCODED_FORBIDDEN_RE.test(rawPath)) return bad;
  if (rawPath === '/') return { ok: true, segments: [], hasTrailingSlash: true, rawSearch };

  const hasTrailingSlash = rawPath.endsWith('/');
  const inner = hasTrailingSlash ? rawPath.slice(1, -1) : rawPath.slice(1);
  if (!inner) return bad;

  const segments = [];
  for (const rawSeg of inner.split('/')) {
    if (!rawSeg) return bad;
    let decoded;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      return bad;
    }
    if (
      CONTROL_CHAR_RE.test(decoded) || decoded.includes('/') || decoded.includes('\\')
      || decoded === '.' || decoded === '..'
    ) {
      return bad;
    }
    if (decoded.startsWith('.')) return { ok: false, status: 404, message: '404 Not Found\n' };
    segments.push(decoded);
  }
  return { ok: true, segments, hasTrailingSlash, rawSearch };
}

function sendPlain(res, status, body, isHead, extraHeaders = {}) {
  const buffer = Buffer.from(body, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': String(buffer.length),
    ...BASE_HEADERS,
    ...extraHeaders,
  });
  res.end(isHead ? undefined : buffer);
}

async function sendFile(res, realFilePath, status, isHead, contentType = getMimeType(realFilePath)) {
  let fileHandle;
  let stat;
  try {
    fileHandle = await fs.open(realFilePath, 'r');
    stat = await fileHandle.stat();
  } catch {
    await fileHandle?.close().catch(() => {});
    return false;
  }

  if (!stat.isFile() || res.destroyed || res.writableEnded) {
    await fileHandle.close().catch(() => {});
    return res.destroyed || res.writableEnded;
  }

  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': String(stat.size),
    ...BASE_HEADERS,
  });

  if (isHead) {
    await fileHandle.close().catch(() => {});
    res.end();
    return true;
  }

  await new Promise((resolve) => {
    const stream = fileHandle.createReadStream({ autoClose: true });
    let done = false;

    function finish() {
      if (done) return;
      done = true;
      res.off('close', onClose);
      resolve();
    }

    function onClose() {
      if (!res.writableFinished && !stream.destroyed) stream.destroy();
      finish();
    }

    stream.on('error', () => {
      if (!res.writableEnded) res.destroy();
      finish();
    });
    stream.on('close', finish);
    stream.on('end', finish);
    res.once('close', onClose);
    stream.pipe(res);
  });
  return true;
}

async function sendNotFound(res, realOut, isHead) {
  const custom = await resolveContainedEntry(realOut, ['404.html']);
  if (custom?.stat.isFile() && await sendFile(res, custom.realPath, 404, isHead, 'text/html; charset=utf-8')) {
    return;
  }
  sendPlain(res, 404, '404 Not Found\n', isHead);
}

export function createPreviewServer({ outputDir, siteUrl = null }) {
  const realOut = resolveValidatedOutputDir(outputDir);
  const sitePrefix = normalizeSitePrefix(siteUrl);
  const prefixSegs = sitePrefix === '/' ? [] : sitePrefix.slice(1, -1).split('/').map(decodeURIComponent);

  function redirect(res, location) {
    res.writeHead(301, { Location: location, 'Content-Length': '0', ...BASE_HEADERS });
    res.end();
  }

  async function requestHandler(req, res) {
    const method = req.method || 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      sendPlain(res, 405, 'Method Not Allowed\n', false, { Allow: 'GET, HEAD' });
      return;
    }

    const isHead = method === 'HEAD';
    const parsed = parseRequestUrl(req.url || '/');
    if (!parsed.ok) {
      if (parsed.status === 404) await sendNotFound(res, realOut, isHead);
      else sendPlain(res, parsed.status, parsed.message, isHead);
      return;
    }

    let relSegs = parsed.segments;
    if (prefixSegs.length > 0) {
      if (relSegs.length < prefixSegs.length || prefixSegs.some((seg, i) => relSegs[i] !== seg)) {
        await sendNotFound(res, realOut, isHead);
        return;
      }
      if (relSegs.length === prefixSegs.length && !parsed.hasTrailingSlash) {
        redirect(res, `${sitePrefix}${parsed.rawSearch}`);
        return;
      }
      relSegs = relSegs.slice(prefixSegs.length);
    }

    async function serveIndex(segments) {
      const idx = await resolveContainedEntry(realOut, [...segments, 'index.html']);
      return Boolean(idx?.stat.isFile() && await sendFile(res, idx.realPath, 200, isHead));
    }

    if (relSegs.length === 0) {
      if (!(await serveIndex([]))) await sendNotFound(res, realOut, isHead);
      return;
    }
    if (parsed.hasTrailingSlash) {
      const dirEntry = await resolveContainedEntry(realOut, relSegs);
      if (!dirEntry?.stat.isDirectory() || !(await serveIndex(relSegs))) {
        await sendNotFound(res, realOut, isHead);
      }
      return;
    }

    const entry = await resolveContainedEntry(realOut, relSegs);
    if (entry?.stat.isFile() && await sendFile(res, entry.realPath, 200, isHead)) return;
    if (entry?.stat.isDirectory()) {
      const dirIndex = await resolveContainedEntry(realOut, [...relSegs, 'index.html']);
      if (dirIndex?.stat.isFile()) {
        redirect(res, `${sitePrefix}${relSegs.map(encodeURIComponent).join('/')}/${parsed.rawSearch}`);
        return;
      }
    }
    await sendNotFound(res, realOut, isHead);
  }

  const server = http.createServer((req, res) => {
    Promise.resolve(requestHandler(req, res)).catch(() => {
      if (!res.headersSent) sendPlain(res, 500, 'Internal Server Error\n', req.method === 'HEAD');
      else if (!res.writableEnded) res.end();
    });
  });

  return { server, outputDir: realOut, sitePrefix, requestHandler };
}

export async function startPreviewServer({ outputDir, host = '0.0.0.0', port = 0, siteUrl = null, networkHost }) {
  const { server, outputDir: realOut, sitePrefix } = createPreviewServer({ outputDir, siteUrl });

  const boundPort = await new Promise((resolve, reject) => {
    function onError(cause) {
      const inUse = cause.code === 'EADDRINUSE';
      const message = inUse
        ? `Port ${port} is already in use on ${host}.`
        : `Failed to bind preview server on ${host}:${port}: ${cause.message}`;
      const hint = inUse
        ? 'Choose a different port with --port or omit --port to pick an available port automatically.'
        : 'Check the --host and --port values and ensure the address is available on this machine.';
      reject(new PreviewError(message, { hint, cause }));
    }

    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve(server.address()?.port ?? port);
    });
  });

  const isWildcard = host === '0.0.0.0' || host === '::';
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  const resolvedNetHost = isWildcard && networkHost === undefined ? detectReachableHost() : networkHost;

  const localOrigin = `http://${isWildcard ? '127.0.0.1' : formatHostForUrl(host)}:${boundPort}`;
  let networkOrigin = null;
  if (!isLoopback) {
    if (isWildcard) {
      networkOrigin = resolvedNetHost ? `http://${formatHostForUrl(resolvedNetHost)}:${boundPort}` : null;
    } else {
      networkOrigin = `http://${formatHostForUrl(host)}:${boundPort}`;
    }
  }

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
    outputDir: realOut,
    sitePrefix,
    localOrigin,
    networkOrigin,
    localUrl: `${localOrigin}${sitePrefix}`,
    networkUrl: networkOrigin ? `${networkOrigin}${sitePrefix}` : null,
    server,
    stop,
  };
}

async function isOutputFresh(config, { includeDrafts, toolVersion, extraRoots }) {
  const { manifest } = readBuildManifestSummary(config.projectRoot, config.paths.output);
  if (!manifest) return false;
  const freshness = checkInputInventoryFreshness(config.projectRoot, manifest, {
    config,
    mode: includeDrafts ? 'drafts' : 'public',
    toolVersion,
    extraRoots,
  });
  if (!freshness.fresh) return false;
  try {
    await verifyBuildManifest({
      projectRoot: config.projectRoot,
      outputDir: config.paths.output,
      allowPreview: includeDrafts,
    });
    return true;
  } catch {
    return false;
  }
}

export async function runPreviewCommand({
  args = [],
  cwd = process.cwd(),
  stdout = process.stdout,
  stderr = process.stderr,
  progress = null,
  signal = undefined,
  loadProjectConfig = configApi.loadConfig,
  startServer = startPreviewServer,
  openUrl = openBrowserNonBlocking,
  buildHandler = null,
  skipFreshnessCheck = false,
  extraRoots = DEFAULT_EXTRA_ROOTS,
  toolVersion = readPackageVersion(),
  onReady = null,
  waitForSignal = true,
  signalSource = process,
}) {
  if (hasHelpFlag(args)) {
    stdout.write(COMMAND_HELP_TEXT.preview);
    return null;
  }

  const { host, port, openBrowser, includeDrafts } = parsePreviewArgs(args);
  const config = loadProjectConfig(cwd);
  const outputDir = config.paths.output;
  const relOutput = config.relativePaths?.output || path.relative(config.projectRoot, outputDir) || 'dist';

  let rebuilt = false;
  const fresh = skipFreshnessCheck || await isOutputFresh(config, { includeDrafts, toolVersion, extraRoots });
  if (!fresh) {
    await runBuildCommand({
      args: includeDrafts ? ['--include-drafts'] : [],
      cwd: config.projectRoot,
      config,
      stdout,
      stderr,
      progress,
      signal,
      buildHandler,
      emitHeading: false,
      retryCommand: includeDrafts ? 'gutendocs preview --include-drafts' : 'gutendocs preview',
    });
    rebuilt = true;
  }

  const preview = await startServer({ outputDir, host, port, siteUrl: resolveSiteBasePath(config) });
  const isDraftPreview = includeDrafts || readBuildManifestSummary(config.projectRoot, outputDir).preview;
  const links = { localUrl: preview.localUrl, networkUrl: preview.networkUrl };

  if (isDraftPreview && stderr) {
    stderr.write('Warning: Previewing a draft build (--include-drafts). Draft pages are included and must not be deployed.\n');
  }
  stdout.write(`Gutendocs preview ready (serving ${relOutput}/${isDraftPreview ? ', includes drafts' : ''})\n`);
  stdout.write(`Local:   ${links.localUrl}\n`);
  if (links.networkUrl && links.networkUrl !== links.localUrl) stdout.write(`Network: ${links.networkUrl}\n`);
  if (openBrowser) openUrl(links.localUrl);

  const stop = () => preview.stop();
  onReady?.();
  if (waitForSignal) {
    await new Promise((resolve) => {
      let stopping = false;
      async function onSignal() {
        if (stopping) return;
        stopping = true;
        signalSource.off('SIGINT', onSignal);
        signalSource.off('SIGTERM', onSignal);
        await stop();
        resolve();
      }
      signalSource.on('SIGINT', onSignal);
      signalSource.on('SIGTERM', onSignal);
    });
  }

  return { config, preview, links, isDraftPreview, rebuilt, stop };
}
