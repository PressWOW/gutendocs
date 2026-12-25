// SPDX-License-Identifier: BUSL-1.1
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

const prefix = '/_gutendocs/preview';
const scriptUrl = prefix + '/client.js';
let clientScript;
const validScope = (scope) => scope === 'published' || scope === 'draft';
const validRevision = (id) => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id);
const reserved = (name) => name === prefix || name.startsWith(prefix + '/');

// Keep the gateway importable by the standalone CLI without loading the renderer.
function escapeAttr(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll("'", '&#39;');
}

// Classify before the gateway's public launch endpoints or URL normalization.
// A disguised spelling is reserved too, but will fail literal validation below.
export function isWriterPreviewPath(raw) {
  let name = raw.split(/[?#]/)[0];
  for (let i = 0; i < 5; i++) {
    const clean = name.split('\0', 1)[0].replaceAll('\\', '/');
    if (reserved(clean) || reserved(path.posix.normalize(clean))) return true;
    if (!name.includes('%')) break;
    name = name.replace(/%([a-f\d]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  }
  return false;
}

export function setPreviewHeaders(res) {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Vary', 'Cookie');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
}

function fail(statusCode, message) {
  throw Object.assign(new Error(message), { statusCode });
}

function segments(rawPath) {
  if (!reserved(rawPath) || /[\\#]|\/\/|%(?:00|25|2e|2f|5c)/i.test(rawPath)) fail(403, 'Forbidden path.');
  return rawPath.replace(/\/$/, '').slice(1).split('/').map((part) => {
    let value;
    try { value = decodeURIComponent(part); } catch { fail(403, 'Invalid path encoding.'); }
    if (!value || value.startsWith('.') || /[\x00-\x1f\x7f]|\.php|\.(?:phtml|phar|map|md|sqlite\d*|db|env|pem|key)$|^build-manifest\.json$/i.test(value)) {
      fail(403, 'Forbidden path.');
    }
    return value;
  });
}

function validTarget(target, displayed = false) {
  if (!target || typeof target !== 'object' || Array.isArray(target)) return false;
  const { key, sourceGeneration, scope, revision } = target;
  if (typeof key !== 'string' || key.length > 512 ||
      !/^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)+$/.test(key) ||
      typeof sourceGeneration !== 'string' || !/^g[1-9]\d{0,15}$/.test(sourceGeneration)) return false;
  if (Object.keys(target).length === 2) return true;
  return displayed && Object.keys(target).length === 4 && validScope(scope) && validRevision(revision);
}

async function readTarget(req) {
  if (req.headers['x-gutendocs-preview'] !== '1') fail(403, 'Missing preview header.');
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    fail(415, 'Expected application/json.');
  }
  if (Number(req.headers['content-length']) > 4096) fail(413, 'Request too large.');
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 4096) {
      req.resume();
      fail(413, 'Request too large.');
    }
    chunks.push(chunk);
  }
  let target;
  try { target = JSON.parse(Buffer.concat(chunks).toString()); } catch { fail(400, 'Invalid JSON.'); }
  if (!validTarget(target)) fail(400, 'Invalid preview target.');
  return target;
}

function tag(mode, { key, sourceGeneration, scope, revision, error }) {
  const fields = { mode, key: key ?? '', generation: sourceGeneration ?? '', scope, revision, error };
  const attributes = Object.entries(fields).filter(([, value]) => value !== undefined)
    .map(([name, value]) => `data-gutendocs-preview-${name}="${escapeAttr(value)}"`).join(' ');
  return `<script defer src="${scriptUrl}" ${attributes}></script>`;
}

function view(target) {
  const link = target.error ? '/wp-admin/edit.php' :
    '/wp-admin/admin-post.php?action=gutendocs_return_to_editor&' + new URLSearchParams(target);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Saved page preview</title></head><body><main id="gutendocs-preview-view"></main><noscript>Enable JavaScript to preview saved files. <a href="${escapeAttr(link)}">Return to editor</a></noscript>${tag('view', target)}</body></html>`;
}

async function openFile(root, name) {
  const file = path.join(root, name);
  if (!file.startsWith(root + path.sep) || await fs.realpath(root) !== root) fail(403, 'Unsafe root.');
  let dir = root;
  for (const part of name.split('/').slice(0, -1)) {
    dir = path.join(dir, part);
    if (!(await fs.lstat(dir)).isDirectory()) fail(403, 'Unsafe directory.');
  }
  const leaf = await fs.lstat(file);
  if (!leaf.isFile() || leaf.nlink !== 1) fail(403, 'Unsafe file.');
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || leaf.dev !== stat.dev || leaf.ino !== stat.ino || await fs.realpath(file) !== file) {
      fail(403, 'Unsafe file.');
    }
    return { handle, size: stat.size };
  } catch (err) {
    await handle.close();
    throw err;
  }
}

async function serveSite(req, res, preview, parts, rawPath, send) {
  const [, , , scope, revision, ...rest] = parts;
  if (!validScope(scope) || !validRevision(revision)) fail(404, 'Unknown preview.');
  if (scope === 'published') await preview.checkPublished?.();
  const lease = preview.acquire(scope, revision);
  if (!lease) {
    const ext = path.posix.extname(rest.at(-1) ?? '').toLowerCase();
    const destination = req.headers['sec-fetch-dest'];
    if ((!destination || destination === 'document') && req.headers.accept?.includes('text/html') &&
        (!ext || ext === '.html' || ext === '.htm')) {
      return send(410, 'text/html; charset=utf-8', `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Preview expired</title></head><body><main><h1>Preview expired</h1>
<p>Open the saved page in the editor and choose View to refresh its preview.</p>
<a href="/wp-admin/edit.php?post_type=page">Return to editor</a></main></body></html>`);
    }
    fail(410, 'Preview expired. Refresh the saved page.');
  }
  let handle;
  try {
    const base = lease.prefix.split('/').filter(Boolean).map(decodeURIComponent);
    if (!base.every((part, i) => rest[i] === part)) fail(404, 'Unknown site prefix.');
    const relative = rest.slice(base.length);
    const name = relative.join('/');
    const index = name ? name + '/index.html' : 'index.html';
    const slash = rawPath.endsWith('/');
    if (!slash && lease.files.has(index)) {
      const location = '/' + parts.map(encodeURIComponent).join('/') + '/' + req.url.slice(rawPath.length);
      res.writeHead(301, { Location: location, 'Content-Length': 0 });
      res.end();
      return;
    }
    let file = slash ? index : name;
    let status = 200;
    if (!lease.files.has(file)) {
      if (!lease.files.has('404.html')) fail(404, 'File not found.');
      file = '404.html';
      status = 404;
    }
    const verified = await openFile(lease.root, file);
    handle = verified.handle;
    const { getMimeType } = await import('../cli/commands/preview.js');
    const mime = getMimeType(file);
    if (mime.startsWith('image/svg+xml')) res.setHeader('Content-Security-Policy', 'sandbox');
    const page = lease.pages.get(file);
    if (page) {
      const bytes = await handle.readFile();
      // Latin-1 preserves byte offsets, even across UTF-8 text before the tag.
      const offset = bytes.toString('latin1').toLowerCase().lastIndexOf('</body>');
      if (offset < 0) fail(500, 'Missing preview page body.');
      const sourceGeneration = page.sourceGeneration ?? lease.resolveGeneration?.(page);
      const script = Buffer.from(tag('site', { ...page, sourceGeneration, scope, revision }));
      return send(status, mime, Buffer.concat([bytes.subarray(0, offset), script, bytes.subarray(offset)]));
    }
    res.writeHead(status, { 'Content-Type': mime, 'Content-Length': verified.size });
    if (req.method === 'HEAD') res.end();
    else await pipeline(handle.createReadStream({ autoClose: false }), res);
  } finally {
    try {
      await handle?.close();
    } finally {
      lease.release();
    }
  }
}

export async function handleWriterPreview(req, res, { writerPreview, origin }) {
  setPreviewHeaders(res);
  function send(status, mime, body) {
    res.writeHead(status, { 'Content-Type': mime, 'Content-Length': Buffer.byteLength(body) });
    res.end(req.method === 'HEAD' ? undefined : body);
  }
  function json(status, data) {
    send(status, 'application/json; charset=utf-8', JSON.stringify(data));
  }
  try {
    const rawPath = req.url.split('?')[0];
    const parts = segments(rawPath);
    const requestOrigin = req.headers.origin?.toLowerCase();
    if (requestOrigin !== undefined && requestOrigin !== origin.toLowerCase()) fail(403, 'Invalid Origin.');
    const endpoint = parts[2];
    const methods = endpoint === 'build' ? ['POST'] : endpoint === 'status' ? ['GET'] : ['GET', 'HEAD'];
    if (!methods.includes(req.method)) {
      res.setHeader('Allow', methods.join(', '));
      fail(405, 'Method not allowed.');
    }
    if (!writerPreview) fail(404, 'Preview unavailable.');
    if (endpoint === 'site') return await serveSite(req, res, writerPreview, parts, rawPath, send);
    if (rawPath !== prefix + '/' + endpoint) fail(404, 'Unknown preview route.');
    const query = new URLSearchParams(req.url.slice(rawPath.length));
    const target = Object.fromEntries(query);
    const unique = Object.keys(target).length === query.size;
    if (endpoint === 'view') {
      const valid = unique && validTarget(target);
      return send(valid ? 200 : 400, 'text/html; charset=utf-8',
        view(valid ? target : { error: 'Invalid preview target. Reopen the saved page.' }));
    }
    if (endpoint === 'client.js') {
      clientScript ??= fs.readFile(new URL('./writer-preview-client.js', import.meta.url)).catch((err) => {
        clientScript = null;
        throw err;
      });
      return send(200, 'application/javascript; charset=utf-8', await clientScript);
    }
    if (endpoint === 'status') {
      if (!unique || !validTarget(target, true)) fail(400, 'Invalid preview target.');
      return json(200, await writerPreview.status(target));
    }
    if (endpoint === 'build') {
      if (!requestOrigin) fail(403, 'Origin required.');
      if (query.size) fail(400, 'Unexpected build parameters.');
      const status = await writerPreview.build(await readTarget(req));
      return json(status.state === 'current' ? 200 : 202, status);
    }
    fail(404, 'Unknown preview route.');
  } catch (err) {
    if (res.headersSent) return res.destroy();
    const code = err.statusCode ?? (err.code === 'ENOENT' ? 404 : err.code === 'ELOOP' ? 403 : 500);
    json(code, { error: err.statusCode ? err.message : 'Unable to serve preview.' });
  }
}
