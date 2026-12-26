import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { findForbiddenArtifactReason, resolveContainedRegularFile } from '../config/index.js';
import { scanCssReferences } from '../content/css.js';
import { parseSrcsetCandidates } from '../content/graph.js';
import { BuildError } from './errors.js';

export { scanCssReferences };
import {
  findElements,
  getAttr,
  getTextContent,
  hasAttr,
  hasClass,
  normalizeRoute,
  relativeFileHref,
  relativePageHref,
  removeAttr,
  removeNode,
  setAttr,
  siteRootRelativePath,
  walkElements,
} from './html-utils.js';

const BACKEND_ENDPOINT_RE = /(?:^|\/)(?:wp-admin(?:\/|$|\?)|wp-json(?:\/|$|\?)|xmlrpc\.php(?:\/|$|\?)|wp-login\.php(?:\/|$|\?)|wp-comments-post\.php(?:\/|$|\?)|admin-ajax\.php(?:\/|$|\?)|_gutendocs\/(?:launch|session)(?:\/|$|\?))/i;
const LIVE_ACTION_ENDPOINT_RE = /(?:^|\/)(?:wp-login\.php|wp-comments-post\.php)(?:\/|$|\?)/i;
const LEAKED_SESSION_RE = /(?:gutendocs_gateway_session|gutendocs_internal_login|gutendocs_health|x-gutendocs-(?:login|proxy)-secret)/i;
const PRIVATE_STATE_SCRIPT_RE = /(?:gutendocsBridge|wpApiSettings|createNonceMiddleware|wp-api-fetch)/;
const LOOPBACK_URL_RE = /^(?:https?:)?\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$|\?|#)/i;
const LOOPBACK_IN_TEXT_RE = /(?:https?:)?\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$|\?|#)/i;
const EXTERNAL_HTTP_RE = /^(?:https?:\/\/|\/\/)/i;
const INTERACTIVITY_DATA_SCRIPT_ID = 'wp-script-module-data-@wordpress/interactivity';
const AUTHOR_TEXT_BLOCK_CLASSES = [
  'wp-block-post-author',
  'wp-block-post-author-name',
  'wp-block-post-author-biography',
];
const LIVE_ACTION_HINT =
  'Static sites have no login or comment backend. Remove the live-only comment or login control, or link to a published contact page.';
const BACKEND_ENDPOINT_HINT =
  'Static builds cannot depend on /wp-admin, /wp-json, ?rest_route=, admin-ajax.php, wp-comments-post.php, xmlrpc.php, or wp-login.php.';
const EXTERNAL_ASSET_HINT =
  'Use an ordinary link or bundle scripts, stylesheets, fonts, and media locally under docs/, theme, or blocks/ instead of hotlinking external origins.';
const SAFE_SCHEMES = new Set(['mailto:', 'tel:', 'sms:']);
const CORE_NOISE_LINK_RELS = new Set(['https://api.w.org/', 'edituri', 'wlwmanifest', 'shortlink', 'pingback']);
const RUNTIME_LINK_RELS = new Set([
  'stylesheet',
  'icon',
  'shortcut',
  'apple-touch-icon',
  'mask-icon',
  'preload',
  'modulepreload',
  'prefetch',
  'manifest',
  'preconnect',
  'dns-prefetch',
]);
const CONTENT_TYPE_EXT = {
  'text/css': '.css',
  'application/javascript': '.js',
  'text/javascript': '.js',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/avif': '.avif',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
  'image/x-icon': '.ico',
  'font/woff2': '.woff2',
  'font/woff': '.woff',
  'font/ttf': '.ttf',
  'application/font-woff2': '.woff2',
  'application/pdf': '.pdf',
};

const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function decodeSafe(str) {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

function buildErr(stage, filePath, target, message, extra = {}) {
  return new BuildError(message, { stage, path: filePath, target, ...extra });
}

export function createBlockedRssError(filePath, feedUrl) {
  const targetUrl = String(feedUrl ?? '').trim() || 'core/rss';
  return buildErr(
    'validate',
    filePath,
    targetUrl,
    `Remote RSS block ("core/rss" with feedURL "${targetUrl}") in "${filePath}" is not supported in static builds.`,
    { hint: 'Replace the RSS block with an ordinary link to the feed URL or a static Markdown list.' },
  );
}

function formatExcludedTargetMessage(rawHref, sourceRelPath, excludedDoc) {
  const status = excludedDoc?.metadata?.status;
  const reason =
    typeof status === 'string' && status && status !== 'publish'
      ? `has status "${status}" and is excluded from this build`
      : 'is unpublished and excluded from this build';
  return `Broken internal link "${rawHref}" in "${sourceRelPath}": target "${excludedDoc.relPath}" ${reason}.`;
}

function sanitizeAssetName(filename) {
  const ext = path.posix.extname(filename).toLowerCase();
  const stem = path.posix
    .basename(filename, ext)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'asset';
  return { stem, ext };
}

function splitUrlParts(rawUrl) {
  const raw = String(rawUrl ?? '').trim();
  const hIdx = raw.indexOf('#');
  const beforeHash = hIdx === -1 ? raw : raw.slice(0, hIdx);
  const hash = hIdx === -1 ? '' : raw.slice(hIdx);
  const qIdx = beforeHash.indexOf('?');
  return {
    raw,
    pathPart: qIdx === -1 ? beforeHash : beforeHash.slice(0, qIdx),
    query: qIdx === -1 ? '' : beforeHash.slice(qIdx),
    hash,
  };
}

function isSameOriginUrl(url, origin) {
  if (!origin) return false;
  return (
    url === origin ||
    url.startsWith(`${origin}/`) ||
    url.startsWith(`${origin}?`) ||
    url.startsWith(`${origin}#`)
  );
}

function isConfiguredSiteUrl(url, siteUrl) {
  if (!siteUrl) return false;
  const norm = siteUrl.endsWith('/') ? siteUrl : `${siteUrl}/`;
  return url === norm.slice(0, -1) || url.startsWith(norm);
}

function findBackendQueryParam(query) {
  if (!query || query === '?' || !/(?:rest_route|replytocom|%)/i.test(query)) return null;
  for (const key of new URLSearchParams(query.startsWith('?') ? query.slice(1) : query).keys()) {
    const lower = key.toLowerCase();
    if (lower === 'rest_route' || lower === 'replytocom') return lower;
  }
  return null;
}

function hasDisallowedBackendEndpoint(urlOrPath) {
  const { pathPart, query } = splitUrlParts(urlOrPath);
  return BACKEND_ENDPOINT_RE.test(pathPart) || findBackendQueryParam(query) !== null;
}

function backendEndpointHint(urlOrPath) {
  const { pathPart, query } = splitUrlParts(urlOrPath);
  if (LIVE_ACTION_ENDPOINT_RE.test(pathPart) || findBackendQueryParam(query) === 'replytocom') {
    return LIVE_ACTION_HINT;
  }
  return BACKEND_ENDPOINT_HINT;
}

function hasDisallowedBackendPath(url) {
  const { raw } = splitUrlParts(url);
  return hasDisallowedBackendEndpoint(raw) || LEAKED_SESSION_RE.test(raw);
}

function isInteractivityDataScript(node) {
  return (
    node.tagName === 'script' &&
    !hasAttr(node, 'src') &&
    (getAttr(node, 'type') ?? '').trim().toLowerCase() === 'application/json' &&
    (getAttr(node, 'id') ?? '').trim().toLowerCase() === INTERACTIVITY_DATA_SCRIPT_ID
  );
}

function parseHttpUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return trimmed;
  } catch {
    return null;
  }
}

function isUsableEmbedHref(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || trimmed.startsWith('#')) return false;
  const scheme = /^([a-z][a-z0-9+.-]*:)/i.exec(trimmed)?.[1]?.toLowerCase();
  if (scheme) {
    if (scheme === 'http:' || scheme === 'https:') return parseHttpUrl(trimmed) !== null;
    return SAFE_SCHEMES.has(scheme);
  }
  return true;
}

function isGravatarUrl(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return false;
  const candidate = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
    return host === 'gravatar.com' || host.endsWith('.gravatar.com');
  } catch {
    return false;
  }
}

function isGravatarImg(node) {
  if (node.tagName !== 'img') return false;
  const src = (getAttr(node, 'src') ?? '').trim();
  if (isGravatarUrl(src)) return true;
  const srcset = (getAttr(node, 'srcset') ?? '').trim();
  return Boolean(srcset && parseSrcsetCandidates(srcset).some(({ url }) => isGravatarUrl(url)));
}

function isVisuallyEmptyElement(node) {
  if (!node?.tagName) return false;
  for (const child of node.childNodes ?? []) {
    if (child.tagName) return false;
    if (child.nodeName === '#text' && child.value.trim().length > 0) return false;
  }
  return true;
}

function createLinkElement(href, label, parentNode) {
  const link = {
    nodeName: 'a',
    tagName: 'a',
    attrs: [],
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    childNodes: [],
    parentNode,
  };
  setAttr(link, 'href', href);
  link.childNodes.push({
    nodeName: '#text',
    value: label,
    parentNode: link,
  });
  return link;
}

function replaceNode(target, replacement) {
  const parent = target?.parentNode;
  if (!parent || !Array.isArray(parent.childNodes)) return;
  const idx = parent.childNodes.indexOf(target);
  if (idx === -1) return;
  replacement.parentNode = parent;
  parent.childNodes.splice(idx, 1, replacement);
  target.parentNode = null;
}

function relativePageHrefWithQuery(fromOutputRelPath, toRoute, query = '', hash = '') {
  if (!query) return relativePageHref(fromOutputRelPath, toRoute, hash);
  const base = relativePageHref(fromOutputRelPath, toRoute, '');
  return `${base}${query}${hash}`;
}

function isStaticCoreSearchForm(node, playgroundOrigin) {
  if (node?.tagName !== 'form') return false;
  const hasSearchWrapper =
    hasClass(node, 'wp-block-search') ||
    (node.parentNode?.tagName === 'search' && hasClass(node.parentNode, 'wp-block-search'));
  if (!hasSearchWrapper) return false;

  const method = (getAttr(node, 'method') ?? '').trim().toLowerCase();
  if (method && method !== 'get') return false;

  const action = (getAttr(node, 'action') ?? '').trim();
  const isAllowedAction =
    !action ||
    action === '/' ||
    (Boolean(playgroundOrigin) && (action === playgroundOrigin || action === `${playgroundOrigin}/`));
  if (!isAllowedAction) return false;
  if (findElements(node, (el) => hasAttr(el, 'formaction')).length > 0) return false;

  return findElements(
    node,
    (el) =>
      el.tagName === 'input' &&
      (getAttr(el, 'type') ?? '').trim().toLowerCase() === 'search' &&
      (getAttr(el, 'name') ?? '').trim() === 's',
  ).length > 0;
}

function formatImportMapUrl(fromOut, toAsset) {
  const rel = relativeFileHref(fromOut, toAsset);
  return rel.startsWith('./') || rel.startsWith('../') || rel.startsWith('/') ? rel : `./${rel}`;
}

export function stripWordPressCoreNoise(document, playgroundOrigin) {
  const toRemove = [];
  let pgHost = null;
  if (playgroundOrigin) {
    try {
      pgHost = new URL(playgroundOrigin).hostname.toLowerCase();
    } catch {
      pgHost = null;
    }
  }

  walkElements(document, (node) => {
    if (node.tagName === 'link') {
      const rel = (getAttr(node, 'rel') ?? '').toLowerCase().trim();
      const type = (getAttr(node, 'type') ?? '').toLowerCase().trim();
      const href = (getAttr(node, 'href') ?? '').trim();

      const isNoiseCanonical =
        rel === 'canonical' && (isSameOriginUrl(href, playgroundOrigin) || LOOPBACK_URL_RE.test(href));
      const isNoisePrefetch =
        rel === 'dns-prefetch' &&
        (/\/\/s\.w\.org\/?$/i.test(href) || Boolean(pgHost && href.toLowerCase() === `//${pgHost}`));
      const isNoiseAlternate =
        rel === 'alternate' &&
        (type === 'application/rss+xml' ||
          type === 'application/json+oembed' ||
          type === 'text/xml+oembed' ||
          (type === 'application/json' && /\/wp-json\//i.test(href)));

      if (CORE_NOISE_LINK_RELS.has(rel) || isNoiseCanonical || isNoisePrefetch || isNoiseAlternate) {
        toRemove.push(node);
      }
      return;
    }

    if (node.tagName === 'script') {
      const id = (getAttr(node, 'id') ?? '').toLowerCase();
      const type = (getAttr(node, 'type') ?? '').toLowerCase();
      if (type === 'speculationrules' || id === 'wp-emoji-settings') {
        toRemove.push(node);
        return;
      }
      if (!hasAttr(node, 'src')) {
        const text = getTextContent(node);
        const isEmoji = text.includes('wpEmojiSettingsSupports') || text.includes('wp-emoji-loader');
        const isPrivate =
          type !== 'importmap' && !isInteractivityDataScript(node) && PRIVATE_STATE_SCRIPT_RE.test(text);
        if (isEmoji || isPrivate) toRemove.push(node);
      }
      return;
    }

    if (node.tagName === 'style') {
      const id = (getAttr(node, 'id') ?? '').toLowerCase();
      if (id === 'wp-emoji-styles-inline-css') {
        toRemove.push(node);
        return;
      }
      if (id.endsWith('-inline-css') && Array.isArray(node.childNodes)) {
        for (const child of node.childNodes) {
          if (child.nodeName === '#text' && typeof child.value === 'string') {
            child.value = child.value.replace(/\/\*#\s*source(?:Mapping)?URL=[^\n*]*\*\//g, '');
          }
        }
      }
    }
  });

  for (const node of toRemove) removeNode(node);
}

export class AssetPipeline {
  constructor({
    config,
    stagingDir,
    playgroundOrigin,
    documents,
    allDocuments = documents,
    aliasRoutes = null,
    imageProcessor,
    fetchImpl = globalThis.fetch,
  }) {
    this.config = config;
    this.docsDir = config.paths.docs;
    this.realDocsDir = existsSync(this.docsDir)
      ? realpathSync(this.docsDir)
      : path.resolve(this.docsDir);
    this.stagingDir = stagingDir;
    this.playgroundOrigin = playgroundOrigin.replace(/\/+$/, '');
    this.imageProcessor = imageProcessor;
    this.fetchImpl = fetchImpl;
    this.staticFiles = new Set(Array.isArray(config?.staticFiles) ? config.staticFiles : []);

    this.docByRoute = new Map();
    this.docByRelPath = new Map();
    this.resolvedDocAssets = new Map();
    for (const doc of documents) {
      this.docByRoute.set(normalizeRoute(doc.route), doc);
      this.docByRelPath.set(doc.relPath, doc);
      if (doc.assets instanceof Map) {
        for (const [key, rec] of doc.assets.entries()) {
          if (rec?.absPath) this.resolvedDocAssets.set(key, rec.absPath);
        }
      }
    }

    this.excludedByRelPath = new Map();
    this.excludedByRoute = new Map();
    for (const doc of allDocuments) {
      if (!this.docByRelPath.has(doc.relPath)) {
        this.excludedByRelPath.set(doc.relPath, doc);
        this.excludedByRoute.set(normalizeRoute(doc.route), doc);
        if (Array.isArray(doc.metadata?.aliases)) {
          for (const alias of doc.metadata.aliases) {
            if (typeof alias === 'string' && alias.trim().startsWith('/')) {
              this.excludedByRoute.set(normalizeRoute(alias), doc);
            }
          }
        }
      }
    }

    this.aliasRoutes = new Map();
    const aliasEntries = aliasRoutes instanceof Map
      ? aliasRoutes.entries()
      : aliasRoutes && typeof aliasRoutes === 'object'
        ? Object.entries(aliasRoutes)
        : [];
    for (const [aliasRoute, target] of aliasEntries) {
      if (target && typeof target === 'object' && target.ownerStatus && target.ownerStatus !== 'publish') {
        continue;
      }
      const to = typeof target === 'string' ? target : target?.to;
      if (typeof to === 'string' && to.length > 0) {
        this.aliasRoutes.set(normalizeRoute(aliasRoute), normalizeRoute(to));
      }
    }

    this.loadedAssetCache = new Map();
    this.assetCache = new Map();
    this.emittedAssets = new Set();
  }

  registerEmittedAsset(relPath) {
    this.emittedAssets.add(relPath);
  }

  get processedAssetCount() {
    return this.emittedAssets.size;
  }

  clearLoadedCache() {
    this.loadedAssetCache.clear();
  }

  _writeStagedAsset(relPath, buffer) {
    if (!this.emittedAssets.has(relPath)) {
      const absPath = path.join(this.stagingDir, ...relPath.split('/'));
      mkdirSync(path.dirname(absPath), { recursive: true });
      writeFileSync(absPath, buffer);
      this.emittedAssets.add(relPath);
    }
    return relPath;
  }

  _resolveDocLocalFile(
    relPosixFromDocs,
    { sourceFile = '', rawUrl = relPosixFromDocs, throwOnForbidden = true } = {},
  ) {
    const cleaned = path.posix.normalize(relPosixFromDocs).replace(/^\/+|\/+$/g, '');
    if (!cleaned || cleaned === '.' || cleaned.startsWith('..') || cleaned.includes('/../')) return null;

    const forbidden = findForbiddenArtifactReason(cleaned);
    if (forbidden) {
      if (!throwOnForbidden) return null;
      throw buildErr(
        'validate',
        sourceFile || cleaned,
        rawUrl,
        `Forbidden static asset "${rawUrl}" referenced in "${sourceFile}": ${forbidden}.`,
        { hint: 'Do not reference dotfiles, secrets, PHP, Markdown, or llms.txt files as static assets.' },
      );
    }

    if (this.resolvedDocAssets.has(cleaned)) {
      return { absPath: this.resolvedDocAssets.get(cleaned), relPosix: cleaned };
    }

    try {
      return resolveContainedRegularFile(this.docsDir, cleaned.split('/'), {
        label: 'static asset',
        file: sourceFile || cleaned,
        target: rawUrl,
        checkForbidden: true,
      });
    } catch (err) {
      if (err?.code === 'missing-asset') return null;
      if (err?.code !== 'unsafe-asset') throw err;

      const msg = String(err.message || '');
      if (/symbolic link/i.test(msg)) {
        throw buildErr(
          'validate',
          sourceFile || cleaned,
          rawUrl,
          `Symbolic link asset "${rawUrl}" referenced in "${sourceFile}" is not allowed.`,
          { hint: 'Use regular files inside the configured docs directory instead of symbolic links.', cause: err },
        );
      }
      if (/escapes/i.test(msg)) {
        throw buildErr(
          'validate',
          sourceFile || cleaned,
          rawUrl,
          `Asset "${rawUrl}" referenced in "${sourceFile}" escapes the configured docs directory via symlink.`,
          { hint: 'Keep all static assets and parent directories strictly inside paths.docs.', cause: err },
        );
      }
      if (/regular file/i.test(msg) || !throwOnForbidden) return null;
      throw buildErr(
        'validate',
        sourceFile || cleaned,
        rawUrl,
        `Forbidden static asset "${rawUrl}" referenced in "${sourceFile}": ${msg}`,
        { cause: err },
      );
    }
  }

  _loadDocFile(local) {
    const cacheKey = `doc:${local.relPosix}`;
    if (!this.loadedAssetCache.has(cacheKey)) {
      this.loadedAssetCache.set(
        cacheKey,
        Promise.resolve({
          buffer: readFileSync(local.absPath),
          filename: path.posix.basename(local.relPosix),
          cacheKey,
          sourceKind: 'doc',
          httpPathname: null,
          docRelDir: path.posix.dirname(local.relPosix),
        }),
      );
    }
    return this.loadedAssetCache.get(cacheKey);
  }

  async _loadStaticAsset(rawUrl, { sourceFile, docRelDir, basePlaygroundPath = null }) {
    const { raw, pathPart, query } = splitUrlParts(rawUrl);
    if (!pathPart) throw buildErr('assets', sourceFile, raw, `Empty static asset URL "${raw}" referenced in "${sourceFile}".`);
    if (hasDisallowedBackendPath(raw)) {
      throw buildErr(
        'validate',
        sourceFile,
        raw,
        `Forbidden WordPress backend asset endpoint "${raw}" referenced in "${sourceFile}".`,
        { hint: BACKEND_ENDPOINT_HINT },
      );
    }
    if (EXTERNAL_HTTP_RE.test(raw) && !isSameOriginUrl(raw, this.playgroundOrigin)) {
      const isLoopback = LOOPBACK_URL_RE.test(raw);
      throw buildErr(
        'validate',
        sourceFile,
        raw,
        isLoopback
          ? `Leaked local session URL "${raw}" referenced in "${sourceFile}".`
          : `External runtime dependency "${raw}" referenced in "${sourceFile}".`,
        {
          hint: isLoopback
            ? 'Replace hardcoded localhost/127.0.0.1 URLs with relative local paths.'
            : EXTERNAL_ASSET_HINT,
        },
      );
    }

    let normPath = null;
    if (isSameOriginUrl(raw, this.playgroundOrigin)) normPath = new URL(raw).pathname;
    else if (pathPart.startsWith('/')) normPath = path.posix.normalize(pathPart);
    else if (basePlaygroundPath) normPath = path.posix.normalize(path.posix.join(path.posix.dirname(basePlaygroundPath), pathPart));

    if (normPath?.startsWith('/wp-content/gutendocs-media/')) {
      const mediaRel = decodeSafe(normPath.slice('/wp-content/gutendocs-media/'.length));
      const local = this._resolveDocLocalFile(mediaRel, { sourceFile, rawUrl: raw });
      if (!local) {
        throw buildErr('assets', sourceFile, raw, `Missing local media asset "${raw}" referenced in "${sourceFile}".`, {
          hint: `Ensure "${mediaRel}" exists under "${this.config.relativePaths.docs}/".`,
        });
      }
      return this._loadDocFile(local);
    }

    if (!normPath) {
      const joined = path.posix.normalize(path.posix.join(docRelDir || '', decodeSafe(pathPart)));
      const local = this._resolveDocLocalFile(joined, { sourceFile, rawUrl: raw });
      if (!local) {
        throw buildErr('assets', sourceFile, raw, `Unresolved static asset "${raw}" referenced in "${sourceFile}".`, {
          hint: `Add the missing file at "${this.config.relativePaths.docs}/${joined}" or fix the asset reference.`,
        });
      }
      return this._loadDocFile(local);
    }

    if (hasDisallowedBackendPath(normPath)) {
      throw buildErr('validate', sourceFile, raw, `Forbidden WordPress backend asset endpoint "${raw}" referenced in "${sourceFile}".`);
    }

    const cacheKey = `http:${normPath}`;
    if (this.loadedAssetCache.has(cacheKey)) return this.loadedAssetCache.get(cacheKey);

    const task = (async () => {
      let res;
      try {
        res = await this.fetchImpl(`${this.playgroundOrigin}${normPath}${query}`, { redirect: 'manual' });
      } catch (cause) {
        throw buildErr(
          'assets',
          sourceFile,
          raw,
          `Failed to fetch static asset "${raw}" referenced in "${sourceFile}": ${cause.message}`,
          { cause },
        );
      }
      if (res.status < 200 || res.status >= 300) {
        throw buildErr('assets', sourceFile, raw, `Missing static asset "${raw}" (HTTP ${res.status}) referenced in "${sourceFile}".`);
      }

      const buffer = Buffer.from(await res.arrayBuffer());
      let filename = path.posix.basename(normPath);
      if (!path.posix.extname(filename)) {
        const mime = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        filename += CONTENT_TYPE_EXT[mime] ?? '';
      }
      return {
        buffer,
        filename,
        cacheKey,
        sourceKind: 'http',
        httpPathname: normPath,
        docRelDir: null,
      };
    })();

    this.loadedAssetCache.set(cacheKey, task);
    try {
      return await task;
    } catch (err) {
      this.loadedAssetCache.delete(cacheKey);
      throw err;
    }
  }

  async collectDocsAsset(docsRelativePath, { sourceFile = docsRelativePath } = {}) {
    const norm = String(docsRelativePath ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!norm) {
      throw buildErr('assets', sourceFile, String(docsRelativePath ?? ''), `Empty docs asset path referenced in "${sourceFile}".`);
    }
    const encoded = norm.split('/').map((seg) => encodeURIComponent(seg)).join('/');
    return this.collectStaticAsset(encoded, { sourceFile, docRelDir: '' });
  }

  async collectStaticAsset(rawUrl, context) {
    const loaded = await this._loadStaticAsset(rawUrl, context);
    const { stem, ext } = sanitizeAssetName(loaded.filename);
    const isCss = context.forceCss || ext === '.css';
    const memoKey = `${loaded.cacheKey}:${isCss ? 'css' : 'bin'}`;
    const activeStack = context.activeStack ?? new Set();

    if (activeStack.has(memoKey)) {
      throw buildErr('assets', context.sourceFile, rawUrl, `Circular CSS dependency detected involving "${rawUrl}" in "${context.sourceFile}".`);
    }
    if (this.assetCache.has(memoKey)) return this.assetCache.get(memoKey);

    const task = (async () => {
      if (isCss) {
        const nextStack = new Set(activeStack);
        nextStack.add(memoKey);
        const rewritten = await this.rewriteCssText(loaded.buffer.toString('utf8'), {
          sourceFile: `${context.sourceFile} -> ${rawUrl}`,
          fromOutputRelPath: 'assets/placeholder.css',
          docRelDir: loaded.docRelDir ?? context.docRelDir,
          basePlaygroundPath: loaded.httpPathname,
          activeStack: nextStack,
        });
        const outBuf = Buffer.from(rewritten, 'utf8');
        return this._writeStagedAsset(`assets/${stem}-${sha256Hex(outBuf).slice(0, 12)}.css`, outBuf);
      }
      return this._writeStagedAsset(`assets/${stem}-${sha256Hex(loaded.buffer).slice(0, 12)}${ext}`, loaded.buffer);
    })();

    this.assetCache.set(memoKey, task);
    task.catch(() => this.assetCache.delete(memoKey));
    return task;
  }

  async rewriteCssText(cssText, context) {
    const refs = scanCssReferences(cssText);
    if (refs.length === 0) return cssText;

    let out = '';
    let cursor = 0;
    for (const ref of refs) {
      out += cssText.slice(cursor, ref.start);
      cursor = ref.end;
      const url = ref.rawUrl;
      if (!url || url.startsWith('#') || /^data:/i.test(url)) {
        out += cssText.slice(ref.start, ref.end);
        continue;
      }
      const emitted = await this.collectStaticAsset(url, {
        sourceFile: context.sourceFile,
        docRelDir: context.docRelDir,
        basePlaygroundPath: context.basePlaygroundPath ?? null,
        forceCss: ref.kind === 'import',
        activeStack: context.activeStack,
      });
      const href = `${relativeFileHref(context.fromOutputRelPath, emitted)}${splitUrlParts(url).hash}`;
      out += ref.kind === 'import' ? `"${href}"` : `url("${href}")`;
    }

    return out + cssText.slice(cursor);
  }

  async rewriteHyperlink(rawHref, { doc, fromOutputRelPath }) {
    const trimmed = String(rawHref ?? '').trim();
    if (!trimmed || trimmed.startsWith('#')) return trimmed;

    const scheme = /^([a-z][a-z0-9+.-]*:)/i.exec(trimmed)?.[1]?.toLowerCase();
    if (scheme && SAFE_SCHEMES.has(scheme)) return trimmed;

    if (EXTERNAL_HTTP_RE.test(trimmed) && !isSameOriginUrl(trimmed, this.playgroundOrigin)) {
      if (LOOPBACK_URL_RE.test(trimmed)) {
        throw buildErr('validate', doc.relPath, trimmed, `Leaked local session URL "${trimmed}" in "${doc.relPath}".`);
      }
      if (LEAKED_SESSION_RE.test(trimmed)) {
        throw buildErr('validate', doc.relPath, trimmed, `Leaked Gutendocs session token in URL "${trimmed}" in "${doc.relPath}".`);
      }
      return trimmed;
    }

    if (hasDisallowedBackendPath(trimmed)) {
      throw buildErr('validate', doc.relPath, trimmed, `Forbidden WordPress backend endpoint "${trimmed}" linked from "${doc.relPath}".`, {
        hint: backendEndpointHint(trimmed),
      });
    }

    const { pathPart, query, hash } = splitUrlParts(trimmed);
    if (!pathPart && query) return trimmed;

    const docRelDir = path.posix.dirname(doc.relPath);
    const excludedHint = { hint: 'Publish the target document, remove the link, or build with "--include-drafts".' };

    const checkRouteTarget = (normRoute) => {
      if (this.docByRoute.has(normRoute)) {
        return relativePageHrefWithQuery(fromOutputRelPath, this.docByRoute.get(normRoute).route, query, hash);
      }
      if (this.aliasRoutes.has(normRoute)) {
        return relativePageHrefWithQuery(fromOutputRelPath, normRoute, query, hash);
      }
      if (this.excludedByRoute.has(normRoute)) {
        const excludedDoc = this.excludedByRoute.get(normRoute);
        throw buildErr(
          'validate',
          doc.relPath,
          trimmed,
          formatExcludedTargetMessage(trimmed, doc.relPath, excludedDoc),
          excludedHint,
        );
      }
      return null;
    };

    if (isSameOriginUrl(trimmed, this.playgroundOrigin) || pathPart.startsWith('/')) {
      const rawPathname = isSameOriginUrl(trimmed, this.playgroundOrigin) ? new URL(trimmed).pathname : pathPart;
      const pathname = decodeSafe(rawPathname);
      const isWpAssetPath =
        pathname.startsWith('/wp-content/gutendocs-media/') ||
        pathname.startsWith('/wp-content/') ||
        pathname.startsWith('/wp-includes/');
      if (isWpAssetPath) {
        const assetRel = await this.collectStaticAsset(trimmed, { sourceFile: doc.relPath, docRelDir });
        return `${relativeFileHref(fromOutputRelPath, assetRel)}${hash}`;
      }

      const routeHref = checkRouteTarget(normalizeRoute(pathname));
      if (routeHref) return routeHref;

      const normStatic = path.posix.normalize(pathname);
      const isRootStatic =
        !pathname.endsWith('/') &&
        !pathname.split('/').includes('..') &&
        normStatic.startsWith('/') &&
        normStatic.indexOf('/', 1) === -1 &&
        this.staticFiles.has(normStatic.slice(1));
      if (isRootStatic) return `${relativeFileHref(fromOutputRelPath, normStatic.slice(1))}${query}${hash}`;

      throw buildErr('validate', doc.relPath, trimmed, `Unresolved internal link "${trimmed}" in "${doc.relPath}".`, {
        hint: 'Link to an existing published document route or relative .md file, or remove unavailable archive/pagination controls.',
      });
    }

    const decoded = decodeSafe(pathPart);
    if (decoded.toLowerCase().endsWith('.md')) {
      const targetRel = path.posix.normalize(path.posix.join(docRelDir, decoded));
      if (targetRel.startsWith('..')) {
        throw buildErr('validate', doc.relPath, trimmed, `Unresolved internal Markdown link "${trimmed}" in "${doc.relPath}" escapes the docs directory.`);
      }
      if (this.docByRelPath.has(targetRel)) {
        return relativePageHrefWithQuery(fromOutputRelPath, this.docByRelPath.get(targetRel).route, query, hash);
      }
      if (this.excludedByRelPath.has(targetRel)) {
        const excludedDoc = this.excludedByRelPath.get(targetRel);
        throw buildErr(
          'validate',
          doc.relPath,
          trimmed,
          formatExcludedTargetMessage(trimmed, doc.relPath, excludedDoc),
          excludedHint,
        );
      }
      throw buildErr('validate', doc.relPath, trimmed, `Unresolved internal Markdown link "${trimmed}" in "${doc.relPath}".`);
    }

    if (!decoded.endsWith('/')) {
      const localPath = path.posix.normalize(path.posix.join(docRelDir, decoded));
      const localAsset = this._resolveDocLocalFile(localPath, {
        sourceFile: doc.relPath,
        rawUrl: trimmed,
        throwOnForbidden: true,
      });
      if (localAsset) {
        const assetRel = await this.collectStaticAsset(pathPart, { sourceFile: doc.relPath, docRelDir });
        return `${relativeFileHref(fromOutputRelPath, assetRel)}${hash}`;
      }
    }

    const baseDir = path.posix.dirname(fromOutputRelPath);
    const relFromRoot = path.posix.normalize(path.posix.join(baseDir === '.' ? '' : baseDir, decoded));
    if (!decoded.endsWith('/') && !relFromRoot.startsWith('..') && !relFromRoot.includes('/') && this.staticFiles.has(relFromRoot)) {
      return `${relativeFileHref(fromOutputRelPath, relFromRoot)}${query}${hash}`;
    }

    const joinedRoute = path.posix.normalize(path.posix.join('/', baseDir === '.' ? '' : baseDir, decoded));
    const routeHref = checkRouteTarget(normalizeRoute(joinedRoute));
    if (routeHref) return routeHref;

    throw buildErr('validate', doc.relPath, trimmed, `Unresolved internal link "${trimmed}" in "${doc.relPath}".`, {
      hint: 'Link to an existing published document route or relative .md file, or remove unavailable archive/pagination controls.',
    });
  }

  _assertSafeEmbedUrl(url, doc) {
    if (isSameOriginUrl(url, this.playgroundOrigin) || LOOPBACK_URL_RE.test(url)) {
      throw buildErr('validate', doc.relPath, url, `Leaked local session URL "${url}" in embed of "${doc.relPath}".`, {
        hint: 'Replace the embed with an ordinary link or a local asset under docs/.',
      });
    }
    if (LEAKED_SESSION_RE.test(url)) {
      throw buildErr('validate', doc.relPath, url, `Leaked Gutendocs session token in embed URL "${url}" of "${doc.relPath}".`, {
        hint: 'Replace the embed with an ordinary link or a local asset under docs/.',
      });
    }
  }

  _normalizeStaticDocument(document, { doc }) {
    const embedWrappers = [];
    const authorContainers = [];
    walkElements(document, (node) => {
      if (hasClass(node, 'wp-block-embed__wrapper')) embedWrappers.push(node);
      if (AUTHOR_TEXT_BLOCK_CLASSES.some((cls) => hasClass(node, cls))) authorContainers.push(node);
    });

    for (const wrapper of embedWrappers) {
      if (!wrapper.parentNode) continue;
      const usableAnchors = [];
      const iframes = [];
      const scripts = [];
      const childElements = (wrapper.childNodes ?? []).filter((child) => Boolean(child.tagName));
      walkElements(wrapper, (node) => {
        if (node === wrapper) return;
        if (node.tagName === 'a' && isUsableEmbedHref(getAttr(node, 'href'))) usableAnchors.push(node);
        else if (node.tagName === 'iframe') iframes.push(node);
        else if (node.tagName === 'script') scripts.push(node);
      });

      if (usableAnchors.length > 0) {
        for (const el of [...iframes, ...scripts]) removeNode(el);
        continue;
      }

      const plainUrlContainer =
        childElements.length === 0
          ? wrapper
          : childElements.length === 1 &&
              childElements[0].tagName === 'p' &&
              !(childElements[0].childNodes ?? []).some((child) => Boolean(child.tagName))
            ? childElements[0]
            : null;
      if (plainUrlContainer) {
        const textUrl = parseHttpUrl(getTextContent(plainUrlContainer));
        if (textUrl) {
          this._assertSafeEmbedUrl(textUrl, doc);
          plainUrlContainer.childNodes = [createLinkElement(textUrl, textUrl, plainUrlContainer)];
        }
        continue;
      }

      if (iframes.length > 0) {
        const iframeUrls = iframes.map((el) => parseHttpUrl(getAttr(el, 'src')));
        const uniqueUrls = new Set(iframeUrls.filter(Boolean));
        if (iframeUrls.every(Boolean) && uniqueUrls.size === 1) {
          const url = [...uniqueUrls][0];
          this._assertSafeEmbedUrl(url, doc);
          const label = (getAttr(iframes[0], 'title') ?? '').trim() || url;
          replaceNode(iframes[0], createLinkElement(url, label, iframes[0].parentNode));
          for (const el of [...iframes.slice(1), ...scripts]) removeNode(el);
          continue;
        }
        throw buildErr(
          'validate',
          doc.relPath,
          (getAttr(iframes[0], 'src') ?? '').trim() || '<iframe in core/embed>',
          `Unsupported embed in "${doc.relPath}": iframe does not provide a usable http(s) URL.`,
          { hint: 'Replace the embed with an ordinary link or a local asset under docs/.' },
        );
      }

      if (scripts.length > 0) {
        const hasExternalScript = scripts.some((s) => EXTERNAL_HTTP_RE.test((getAttr(s, 'src') ?? '').trim()));
        if (!hasExternalScript) {
          throw buildErr(
            'validate',
            doc.relPath,
            '<script in core/embed>',
            `Unsupported embed script without a usable link in "${doc.relPath}".`,
            { hint: 'Replace the embed with an ordinary link or a local asset under docs/.' },
          );
        }
      }
    }

    const gravatarRemovals = [];
    const seenImgs = new Set();
    for (const container of authorContainers) {
      walkElements(container, (node) => {
        if (node === container || seenImgs.has(node) || !isGravatarImg(node)) return;
        seenImgs.add(node);
        gravatarRemovals.push({ img: node, container });
      });
    }

    for (const { img, container } of gravatarRemovals) {
      let parent = img.parentNode;
      removeNode(img);
      while (parent && parent !== container) {
        const isPrunable = parent.tagName === 'a' || hasClass(parent, 'wp-block-post-author__avatar');
        if (!isPrunable || !isVisuallyEmptyElement(parent)) break;
        const nextParent = parent.parentNode;
        removeNode(parent);
        parent = nextParent;
      }
    }
  }

  async rewriteDocument(document, { doc, fromOutputRelPath }) {
    this._normalizeStaticDocument(document, { doc });
    const docRelDir = path.posix.dirname(doc.relPath);
    const elements = [];
    walkElements(document, (node) => elements.push(node));
    let hasBlockSearch = false;

    const rewriteAssetAttr = async (node, attr, forceCss = false) => {
      const val = (getAttr(node, attr) ?? '').trim();
      if (!val || /^data:/i.test(val)) return;
      const rel = await this.collectStaticAsset(val, { sourceFile: doc.relPath, docRelDir, forceCss });
      setAttr(node, attr, relativeFileHref(fromOutputRelPath, rel));
    };

    for (const node of elements) {
      const tag = node.tagName;
      if (tag === 'form') {
        if (isStaticCoreSearchForm(node, this.playgroundOrigin)) {
          removeAttr(node, 'action');
          setAttr(node, 'data-pagefind-ignore', '');
          setAttr(node, 'data-gutendocs-search-form', '');
          hasBlockSearch = true;
        }
      } else if (tag === 'a' || tag === 'area') {
        const href = getAttr(node, 'href');
        if (href !== undefined) setAttr(node, 'href', await this.rewriteHyperlink(href, { doc, fromOutputRelPath }));
      } else if (tag === 'img') {
        const src = (getAttr(node, 'src') ?? '').trim();
        if (src && !/^data:/i.test(src)) {
          const loaded = await this._loadStaticAsset(src, { sourceFile: doc.relPath, docRelDir });
          const processed = await this.imageProcessor.processImage({ buffer: loaded.buffer, filename: loaded.filename });
          this.imageProcessor.applyToImgElement(node, processed, (rel) => relativeFileHref(fromOutputRelPath, rel));
        } else if (getAttr(node, 'srcset')) {
          const rewritten = await this._rewriteSrcset(getAttr(node, 'srcset'), { sourceFile: doc.relPath, docRelDir, fromOutputRelPath });
          setAttr(node, 'srcset', rewritten);
        }
      } else if (tag === 'source') {
        await rewriteAssetAttr(node, 'src');
        if (getAttr(node, 'srcset')) {
          const rewritten = await this._rewriteSrcset(getAttr(node, 'srcset'), { sourceFile: doc.relPath, docRelDir, fromOutputRelPath });
          setAttr(node, 'srcset', rewritten);
        }
      } else if (tag === 'link') {
        const href = (getAttr(node, 'href') ?? '').trim();
        const rels = (getAttr(node, 'rel') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
        if (href && !/^data:/i.test(href)) {
          if (rels.some((token) => RUNTIME_LINK_RELS.has(token))) {
            await rewriteAssetAttr(node, 'href', rels.includes('stylesheet'));
          } else {
            setAttr(node, 'href', await this.rewriteHyperlink(href, { doc, fromOutputRelPath }));
          }
        }
      } else if (tag === 'script') {
        const src = (getAttr(node, 'src') ?? '').trim();
        if (src && !/^data:/i.test(src)) await rewriteAssetAttr(node, 'src');
        else if (!src && (getAttr(node, 'type') ?? '').trim().toLowerCase() === 'importmap') {
          await this._rewriteImportMapScript(node, { doc, docRelDir, fromOutputRelPath });
        } else if (isInteractivityDataScript(node)) {
          await this._rewriteInteractivityScript(node, { doc, docRelDir, fromOutputRelPath });
        }
      } else if (tag === 'video' || tag === 'audio' || tag === 'embed') {
        await rewriteAssetAttr(node, 'src');
        if (tag === 'video') await rewriteAssetAttr(node, 'poster');
      } else if (tag === 'object') {
        await rewriteAssetAttr(node, 'data');
      } else if (tag === 'style' && Array.isArray(node.childNodes)) {
        for (const child of node.childNodes) {
          if (child.nodeName === '#text' && typeof child.value === 'string') {
            child.value = await this.rewriteCssText(child.value, { sourceFile: doc.relPath, fromOutputRelPath, docRelDir });
          }
        }
      }

      const inlineStyle = getAttr(node, 'style');
      if (inlineStyle && /url\(/i.test(inlineStyle)) {
        const rewritten = await this.rewriteCssText(inlineStyle, { sourceFile: doc.relPath, fromOutputRelPath, docRelDir });
        setAttr(node, 'style', rewritten);
      }
    }
    return { hasBlockSearch };
  }

  _assertImportMapOrigin(trimmed, ctx, label) {
    if (hasDisallowedBackendPath(trimmed)) {
      throw buildErr('validate', ctx.sourceFile, trimmed, `Forbidden WordPress backend endpoint "${trimmed}" in ${label} of "${ctx.sourceFile}".`);
    }
    if (EXTERNAL_HTTP_RE.test(trimmed) && !isSameOriginUrl(trimmed, this.playgroundOrigin)) {
      const kind = LOOPBACK_URL_RE.test(trimmed) ? 'Leaked local session URL' : 'External runtime dependency';
      throw buildErr('validate', ctx.sourceFile, trimmed, `${kind} "${trimmed}" in ${label} of "${ctx.sourceFile}".`);
    }
  }

  async _rewriteImportMapUrl(rawUrl, ctx) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
      throw buildErr('assets', ctx.sourceFile, String(rawUrl ?? ''), `Invalid import map URL (${JSON.stringify(rawUrl)}) in "${ctx.sourceFile}".`);
    }
    const trimmed = rawUrl.trim();
    if (/^data:/i.test(trimmed)) return trimmed;
    if (ctx.cache.has(trimmed)) return ctx.cache.get(trimmed);
    this._assertImportMapOrigin(trimmed, ctx, '<script type="importmap">');
    if (splitUrlParts(trimmed).pathPart.endsWith('/')) {
      throw buildErr('assets', ctx.sourceFile, trimmed, `Unsupported directory-prefix import map target "${trimmed}" in "${ctx.sourceFile}".`);
    }

    const assetRel = await this.collectStaticAsset(trimmed, { sourceFile: ctx.sourceFile, docRelDir: ctx.docRelDir });
    const out = formatImportMapUrl(ctx.fromOutputRelPath, assetRel);
    ctx.cache.set(trimmed, out);
    return out;
  }

  async _rewriteImportMapSpecifier(key, ctx) {
    if (LEAKED_SESSION_RE.test(key)) {
      throw buildErr('validate', ctx.sourceFile, key, `Leaked Gutendocs session token in import map specifier "${key}" of "${ctx.sourceFile}".`);
    }
    if (isSameOriginUrl(key, this.playgroundOrigin)) return this._rewriteImportMapUrl(key, ctx);
    if (LOOPBACK_URL_RE.test(key)) {
      throw buildErr('validate', ctx.sourceFile, key, `Leaked local session URL "${key}" in <script type="importmap"> of "${ctx.sourceFile}".`);
    }
    return key;
  }

  async _rewriteImportMapScope(rawKey, ctx) {
    const trimmed = String(rawKey ?? '').trim();
    if (!trimmed) {
      throw buildErr('assets', ctx.sourceFile, rawKey, `Empty scope key in <script type="importmap"> of "${ctx.sourceFile}".`);
    }
    this._assertImportMapOrigin(trimmed, ctx, '<script type="importmap"> scope');

    const { pathPart } = splitUrlParts(trimmed);
    if (!pathPart.endsWith('/')) return this._rewriteImportMapUrl(trimmed, ctx);

    const pageDir = path.posix.dirname(ctx.fromOutputRelPath);
    let pathname;
    if (isSameOriginUrl(trimmed, this.playgroundOrigin)) pathname = new URL(trimmed).pathname;
    else if (pathPart.startsWith('/')) pathname = path.posix.normalize(pathPart);
    else pathname = path.posix.normalize(path.posix.join('/', pageDir === '.' ? '' : pageDir, pathPart));

    if (hasDisallowedBackendPath(pathname)) {
      throw buildErr('validate', ctx.sourceFile, trimmed, `Forbidden WordPress backend endpoint "${trimmed}" in <script type="importmap"> scope of "${ctx.sourceFile}".`);
    }

    const normRoute = normalizeRoute(pathname);
    if (this.docByRoute.has(normRoute) || this.aliasRoutes.has(normRoute)) {
      const rel = relativePageHref(ctx.fromOutputRelPath, normRoute);
      const prefixed = rel.startsWith('./') || rel.startsWith('../') ? rel : `./${rel}`;
      return prefixed.endsWith('/') ? prefixed : `${prefixed}/`;
    }

    const isAssetScope =
      pathname.startsWith('/wp-content/') ||
      pathname.startsWith('/wp-includes/') ||
      pathname === '/assets/' ||
      pathname.startsWith('/assets/');
    if (isAssetScope) return `${siteRootRelativePath(ctx.fromOutputRelPath)}assets/`;

    throw buildErr('validate', ctx.sourceFile, trimmed, `Unresolved import map scope "${trimmed}" in "${ctx.sourceFile}".`);
  }

  async _rewriteImportMapScript(node, { doc, docRelDir, fromOutputRelPath }) {
    const sourceFile = doc.relPath;
    const raw = getTextContent(node).trim();
    if (!raw) throw buildErr('assets', sourceFile, '<script type="importmap">', `Empty <script type="importmap"> in "${sourceFile}".`);

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (cause) {
      throw buildErr('assets', sourceFile, '<script type="importmap">', `Malformed JSON in <script type="importmap"> of "${sourceFile}": ${cause.message}`, { cause });
    }
    if (!isPlainObject(parsed)) {
      throw buildErr('assets', sourceFile, '<script type="importmap">', `Invalid <script type="importmap"> root value in "${sourceFile}": expected a JSON object.`);
    }

    const ctx = { sourceFile, docRelDir, fromOutputRelPath, cache: new Map() };
    const rewritten = {};

    if (Object.hasOwn(parsed, 'imports')) {
      if (!isPlainObject(parsed.imports)) {
        throw buildErr('assets', sourceFile, 'importmap.imports', `Invalid "imports" field in <script type="importmap"> of "${sourceFile}": expected an object.`);
      }
      const next = Object.create(null);
      for (const [key, val] of Object.entries(parsed.imports)) {
        next[await this._rewriteImportMapSpecifier(key, ctx)] = await this._rewriteImportMapUrl(val, ctx);
      }
      rewritten.imports = next;
    }

    if (Object.hasOwn(parsed, 'scopes')) {
      if (!isPlainObject(parsed.scopes)) {
        throw buildErr('assets', sourceFile, 'importmap.scopes', `Invalid "scopes" field in <script type="importmap"> of "${sourceFile}": expected an object.`);
      }
      const nextScopes = Object.create(null);
      for (const [scopeKey, scopeMap] of Object.entries(parsed.scopes)) {
        if (!isPlainObject(scopeMap)) {
          throw buildErr('assets', sourceFile, scopeKey, `Invalid scope entry "${scopeKey}" in <script type="importmap"> of "${sourceFile}": expected an object.`);
        }
        const nextKey = await this._rewriteImportMapScope(scopeKey, ctx);
        const target = Object.hasOwn(nextScopes, nextKey) ? nextScopes[nextKey] : Object.create(null);
        for (const [spec, url] of Object.entries(scopeMap)) {
          const nextSpec = await this._rewriteImportMapSpecifier(spec, ctx);
          const nextUrl = await this._rewriteImportMapUrl(url, ctx);
          if (Object.hasOwn(target, nextSpec) && target[nextSpec] !== nextUrl) {
            throw buildErr('assets', sourceFile, nextSpec, `Conflicting import map scope entry "${nextSpec}" under "${nextKey}" in "${sourceFile}".`);
          }
          target[nextSpec] = nextUrl;
        }
        nextScopes[nextKey] = target;
      }
      rewritten.scopes = nextScopes;
    }

    if (Object.hasOwn(parsed, 'integrity')) {
      if (!isPlainObject(parsed.integrity)) {
        throw buildErr('assets', sourceFile, 'importmap.integrity', `Invalid "integrity" field in <script type="importmap"> of "${sourceFile}": expected an object.`);
      }
      const nextIntegrity = Object.create(null);
      for (const [key, hash] of Object.entries(parsed.integrity)) {
        if (typeof hash !== 'string' || !hash.trim()) {
          throw buildErr('assets', sourceFile, key, `Invalid integrity hash for "${key}" in <script type="importmap"> of "${sourceFile}".`);
        }
        nextIntegrity[await this._rewriteImportMapUrl(key, ctx)] = hash;
      }
      rewritten.integrity = nextIntegrity;
    }

    node.childNodes = [
      {
        nodeName: '#text',
        value: JSON.stringify(rewritten).replace(/</g, '\\u003c'),
        parentNode: node,
      },
    ];
  }

  async _rewriteInteractivityScript(node, { doc, docRelDir, fromOutputRelPath }) {
    const sourceFile = doc.relPath;
    const scriptTarget = `<script id="${INTERACTIVITY_DATA_SCRIPT_ID}">`;
    const raw = getTextContent(node).trim();
    if (!raw) {
      throw buildErr('assets', sourceFile, scriptTarget, `Empty ${scriptTarget} in "${sourceFile}".`);
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (cause) {
      throw buildErr(
        'assets',
        sourceFile,
        scriptTarget,
        `Malformed JSON in ${scriptTarget} of "${sourceFile}": ${cause.message}`,
        { cause },
      );
    }
    if (!isPlainObject(parsed)) {
      throw buildErr(
        'assets',
        sourceFile,
        scriptTarget,
        `Invalid ${scriptTarget} root value in "${sourceFile}": expected a JSON object.`,
      );
    }

    const rewriteMediaUrl = async (val) => {
      if (typeof val !== 'string') return val;
      const trimmed = val.trim();
      if (!trimmed || /^data:/i.test(trimmed)) return val;
      const assetRel = await this.collectStaticAsset(trimmed, { sourceFile, docRelDir });
      return relativeFileHref(fromOutputRelPath, assetRel);
    };

    const rewriteSubtree = async (value, namespace) => {
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i += 1) {
          await rewriteSubtree(value[i], namespace);
        }
        return;
      }
      if (!isPlainObject(value)) return;
      for (const [key, entry] of Object.entries(value)) {
        if (namespace === 'core/image' && key === 'uploadedSrc' && typeof entry === 'string') {
          value[key] = await rewriteMediaUrl(entry);
        } else if (namespace === 'core/image' && key === 'lightboxSrcset' && typeof entry === 'string' && entry.trim()) {
          value[key] = await this._rewriteSrcset(entry, { sourceFile, docRelDir, fromOutputRelPath });
        } else if (namespace === 'core/playlist' && (key === 'url' || key === 'image') && typeof entry === 'string') {
          value[key] = await rewriteMediaUrl(entry);
        } else if (Array.isArray(entry) || isPlainObject(entry)) {
          await rewriteSubtree(entry, namespace);
        }
      }
    };

    for (const sectionName of ['state', 'config']) {
      const section = parsed[sectionName];
      if (!isPlainObject(section)) continue;
      for (const namespace of ['core/image', 'core/playlist']) {
        if (Object.hasOwn(section, namespace)) {
          await rewriteSubtree(section[namespace], namespace);
        }
      }
    }

    node.childNodes = [
      {
        nodeName: '#text',
        value: JSON.stringify(parsed).replace(/</g, '\\u003c'),
        parentNode: node,
      },
    ];
  }

  async _rewriteSrcset(srcset, { sourceFile, docRelDir, fromOutputRelPath }) {
    const spans = parseSrcsetCandidates(srcset);
    if (spans.length === 0) return srcset;

    const replacements = [];
    for (const { url, offset } of spans) {
      if (/^data:/i.test(url)) continue;
      const assetRel = await this.collectStaticAsset(url, { sourceFile, docRelDir });
      replacements.push({
        start: offset,
        end: offset + url.length,
        value: relativeFileHref(fromOutputRelPath, assetRel),
      });
    }

    let out = srcset;
    for (let i = replacements.length - 1; i >= 0; i -= 1) {
      const rep = replacements[i];
      out = out.slice(0, rep.start) + rep.value + out.slice(rep.end);
    }
    return out;
  }

  validateFinalPage(document, serializedHtml, { doc }) {
    const sourceFile = doc.relPath;
    const fail = (msg, target, extra) => {
      throw buildErr('validate', sourceFile, target, msg, extra);
    };

    const checkCss = (css, label) => {
      for (const ref of scanCssReferences(css)) {
        const url = ref.rawUrl;
        if (!url || url.startsWith('#') || /^data:/i.test(url)) continue;
        const invalid =
          isSameOriginUrl(url, this.playgroundOrigin) ||
          LOOPBACK_URL_RE.test(url) ||
          EXTERNAL_HTTP_RE.test(url) ||
          hasDisallowedBackendPath(url);
        if (invalid) fail(`Forbidden CSS reference "${url}" in ${label} of "${sourceFile}".`, url);
      }
    };

    const checkImportVal = (rawVal) => {
      if (typeof rawVal !== 'string' || !rawVal.trim()) {
        fail(`Invalid import map URL "${String(rawVal ?? '')}" in "${sourceFile}".`, String(rawVal ?? ''));
      }
      const val = rawVal.trim();
      if (/^data:/i.test(val)) return;
      if (isSameOriginUrl(val, this.playgroundOrigin) || LOOPBACK_URL_RE.test(val)) {
        fail(`Leaked local Playground/session URL "${val}" in <script type="importmap"> of "${sourceFile}".`, val);
      }
      if (LEAKED_SESSION_RE.test(val)) fail(`Leaked Gutendocs session token in <script type="importmap"> of "${sourceFile}".`, val);
      if (EXTERNAL_HTTP_RE.test(val)) fail(`External runtime dependency "${val}" in <script type="importmap"> of "${sourceFile}".`, val);
      if (hasDisallowedBackendEndpoint(val)) fail(`Forbidden WordPress backend endpoint "${val}" in <script type="importmap"> of "${sourceFile}".`, val);
      if (!val.startsWith('./') && !val.startsWith('../')) {
        fail(`Invalid relative import map URL "${val}" in "${sourceFile}": must start with "./" or "../".`, val);
      }
    };

    const validateImportMap = (text) => {
      let map;
      try {
        map = JSON.parse(text);
      } catch (cause) {
        fail(`Malformed JSON in <script type="importmap"> of "${sourceFile}": ${cause.message}`, '<script type="importmap">', { cause });
      }
      if (!isPlainObject(map)) {
        fail(`Invalid <script type="importmap"> root value in "${sourceFile}": expected a JSON object.`, '<script type="importmap">');
      }
      if (Object.hasOwn(map, 'imports')) {
        if (!isPlainObject(map.imports)) {
          fail(`Invalid "imports" field in <script type="importmap"> of "${sourceFile}": expected an object.`, 'importmap.imports');
        }
        for (const val of Object.values(map.imports)) checkImportVal(val);
      }
      if (Object.hasOwn(map, 'scopes')) {
        if (!isPlainObject(map.scopes)) {
          fail(`Invalid "scopes" field in <script type="importmap"> of "${sourceFile}": expected an object.`, 'importmap.scopes');
        }
        for (const [scopeKey, scopeMap] of Object.entries(map.scopes)) {
          checkImportVal(scopeKey);
          if (!isPlainObject(scopeMap)) {
            fail(`Invalid scope entry "${scopeKey}" in <script type="importmap"> of "${sourceFile}": expected an object.`, scopeKey);
          }
          for (const val of Object.values(scopeMap)) checkImportVal(val);
        }
      }
      if (Object.hasOwn(map, 'integrity')) {
        if (!isPlainObject(map.integrity)) {
          fail(`Invalid "integrity" field in <script type="importmap"> of "${sourceFile}": expected an object.`, 'importmap.integrity');
        }
        for (const [key, hash] of Object.entries(map.integrity)) {
          checkImportVal(key);
          if (typeof hash !== 'string' || !hash.trim()) {
            fail(`Invalid integrity hash for "${key}" in <script type="importmap"> of "${sourceFile}".`, key);
          }
        }
      }
    };

    const playgroundOriginLower = this.playgroundOrigin ? this.playgroundOrigin.toLowerCase() : '';
    const escapedPlaygroundOrigin = this.playgroundOrigin ? this.playgroundOrigin.replaceAll('/', '\\/') : '';

    const validateInteractivityData = (text) => {
      const scriptTarget = `<script id="${INTERACTIVITY_DATA_SCRIPT_ID}">`;
      let data;
      try {
        data = JSON.parse(text);
      } catch (cause) {
        fail(`Malformed JSON in ${scriptTarget} of "${sourceFile}": ${cause.message}`, scriptTarget, { cause });
      }
      if (!isPlainObject(data)) {
        fail(`Invalid ${scriptTarget} root value in "${sourceFile}": expected a JSON object.`, scriptTarget);
      }
      const checkString = (str) => {
        if (playgroundOriginLower && str.toLowerCase().includes(playgroundOriginLower)) {
          fail(`Leaked local Playground/session URL "${str}" in ${scriptTarget} of "${sourceFile}".`, str);
        }
        if (LOOPBACK_IN_TEXT_RE.test(str)) {
          fail(`Leaked local Playground/session URL "${str}" in ${scriptTarget} of "${sourceFile}".`, str);
        }
        if (LEAKED_SESSION_RE.test(str)) {
          fail(`Leaked Gutendocs session token in ${scriptTarget} of "${sourceFile}".`, str);
        }
      };
      const walkJson = (val) => {
        if (typeof val === 'string') {
          checkString(val);
        } else if (Array.isArray(val)) {
          for (const item of val) walkJson(item);
        } else if (isPlainObject(val)) {
          for (const [k, v] of Object.entries(val)) {
            checkString(k);
            walkJson(v);
          }
        }
      };
      walkJson(data);
    };

    walkElements(document, (node) => {
      const blockedRssUrl = getAttr(node, 'data-gutendocs-blocked-rss');
      if (blockedRssUrl !== undefined) {
        throw createBlockedRssError(sourceFile, blockedRssUrl);
      }

      const isAdminBar =
        getAttr(node, 'id') === 'wpadminbar' ||
        (node.tagName === 'body' && (getAttr(node, 'class') ?? '').split(/\s+/).includes('admin-bar'));
      if (isAdminBar) fail(`WordPress admin chrome detected in rendered output for "${sourceFile}".`, '#wpadminbar');

      const tag = node.tagName;
      const nodeId = (getAttr(node, 'id') ?? '').trim().toLowerCase();
      const nodeClasses = (getAttr(node, 'class') ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
      if (tag === 'form') {
        const formName = (getAttr(node, 'name') ?? '').trim().toLowerCase();
        const formAction = (getAttr(node, 'action') ?? '').trim();
        const actionDetail = formAction ? ` (action "${formAction}")` : '';
        if (nodeId === 'commentform' || nodeClasses.includes('comment-form')) {
          fail(`Live-only WordPress comment form${actionDetail} detected in "${sourceFile}".`, nodeId ? `#${nodeId}` : '.comment-form', {
            hint: LIVE_ACTION_HINT,
          });
        }
        if (nodeId === 'loginform' || formName === 'loginform') {
          fail(`Live-only WordPress login form${actionDetail} detected in "${sourceFile}".`, '#loginform', {
            hint: LIVE_ACTION_HINT,
          });
        }
      }
      if (nodeClasses.includes('comment-reply-link')) {
        fail(`Live-only WordPress comment reply control detected in "${sourceFile}".`, '.comment-reply-link', {
          hint: LIVE_ACTION_HINT,
        });
      }
      if (nodeClasses.includes('comment-edit-link')) {
        fail(`Live-only WordPress comment edit control detected in "${sourceFile}".`, '.comment-edit-link', {
          hint: LIVE_ACTION_HINT,
        });
      }
      if ((tag === 'a' || tag === 'button') && hasAttr(node, 'data-commentid')) {
        fail(`Live-only WordPress comment reply control detected in "${sourceFile}".`, `${tag}[data-commentid]`, {
          hint: LIVE_ACTION_HINT,
        });
      }

      for (const attr of ['href', 'src', 'action', 'formaction', 'poster', 'data']) {
        const val = (getAttr(node, attr) ?? '').trim();
        if (!val || val.startsWith('#') || /^data:/i.test(val)) continue;
        const isSame = isSameOriginUrl(val, this.playgroundOrigin);
        const isLoop = LOOPBACK_URL_RE.test(val);
        const isExt = EXTERNAL_HTTP_RE.test(val) && !isSame && !isLoop;
        if (isSame || isLoop) {
          fail(
            `Leaked local Playground/session URL "${val}" in "${sourceFile}".`,
            val,
            hasDisallowedBackendEndpoint(val) ? { hint: backendEndpointHint(val) } : undefined,
          );
        }
        if (LEAKED_SESSION_RE.test(val)) fail(`Leaked Gutendocs session token in "${val}" in "${sourceFile}".`, val);

        const rels = tag === 'link'
          ? (getAttr(node, 'rel') ?? '').toLowerCase().trim().split(/\s+/).filter(Boolean)
          : [];
        const isRssAlternate =
          rels.includes('alternate') &&
          (getAttr(node, 'type') ?? '').toLowerCase().trim() === 'application/rss+xml';
        const isManagedLink = tag === 'link' && attr === 'href' && (rels.includes('canonical') || isRssAlternate);
        const isSiteLink = isManagedLink && isConfiguredSiteUrl(val, this.config?.siteUrl);
        const isProfile = tag === 'link' && attr === 'href' && isExt && rels.length === 1 && rels[0] === 'profile';

        if ((!isExt || isSiteLink) && hasDisallowedBackendEndpoint(val)) {
          fail(`Forbidden WordPress backend endpoint "${val}" in "${sourceFile}".`, val, { hint: backendEndpointHint(val) });
        }
        const isHyperlink = (tag === 'a' || tag === 'area') && attr === 'href';
        if (!isHyperlink && !isSiteLink && !isProfile && isExt) {
          fail(`External runtime dependency "${val}" on <${tag}> in "${sourceFile}".`, val, { hint: EXTERNAL_ASSET_HINT });
        }
        if (isHyperlink && !isExt && splitUrlParts(val).pathPart.toLowerCase().endsWith('.md')) {
          fail(`Unresolved Markdown link "${val}" remained in "${sourceFile}".`, val);
        }
      }

      if (tag === 'meta') {
        const prop = (getAttr(node, 'property') ?? '').toLowerCase().trim();
        const name = (getAttr(node, 'name') ?? '').toLowerCase().trim();
        const content = (getAttr(node, 'content') ?? '').trim();
        const isUrlMeta = prop === 'og:url' || prop === 'og:image' || name === 'twitter:image' || prop === 'twitter:image';
        if (content && isUrlMeta) {
          if (isSameOriginUrl(content, this.playgroundOrigin) || LOOPBACK_URL_RE.test(content)) {
            fail(`Leaked local Playground/session URL "${content}" in "${sourceFile}".`, content);
          }
          if (LEAKED_SESSION_RE.test(content)) fail(`Leaked Gutendocs session token in "${content}" in "${sourceFile}".`, content);
          if (hasDisallowedBackendEndpoint(content)) fail(`Forbidden WordPress backend endpoint "${content}" in "${sourceFile}".`, content);
          if (EXTERNAL_HTTP_RE.test(content) && !isConfiguredSiteUrl(content, this.config?.siteUrl)) {
            fail(`Unconfigured external metadata URL "${content}" on <meta> in "${sourceFile}".`, content);
          }
        }
      }

      const inlineStyle = getAttr(node, 'style');
      if (inlineStyle && /url\(/i.test(inlineStyle)) checkCss(inlineStyle, 'inline style attribute');

      const srcset = getAttr(node, 'srcset');
      if (srcset) {
        for (const { url } of parseSrcsetCandidates(srcset)) {
          const invalidSrcset =
            isSameOriginUrl(url, this.playgroundOrigin) ||
            LOOPBACK_URL_RE.test(url) ||
            EXTERNAL_HTTP_RE.test(url) ||
            hasDisallowedBackendPath(url);
          if (invalidSrcset) fail(`Invalid srcset URL "${url}" in "${sourceFile}".`, url);
        }
      }

      if ((tag === 'script' || tag === 'style') && !hasAttr(node, 'src')) {
        const text = getTextContent(node);
        const isImportMap = tag === 'script' && (getAttr(node, 'type') ?? '').trim().toLowerCase() === 'importmap';
        const isInteractivity = isInteractivityDataScript(node);
        if (this.playgroundOrigin && text.includes(this.playgroundOrigin)) {
          fail(`Leaked Playground session origin "${this.playgroundOrigin}" inside <${tag}> in "${sourceFile}".`, this.playgroundOrigin);
        }
        if (LEAKED_SESSION_RE.test(text)) {
          fail(`Leaked Gutendocs session token reference inside <${tag}> in "${sourceFile}".`, '<inline>');
        }
        if (isImportMap) {
          validateImportMap(text);
        } else if (isInteractivity) {
          validateInteractivityData(text);
        } else if (escapedPlaygroundOrigin && text.includes(escapedPlaygroundOrigin)) {
          fail(`Leaked Playground session origin "${this.playgroundOrigin}" inside <${tag}> in "${sourceFile}".`, this.playgroundOrigin);
        } else if (tag === 'style') {
          checkCss(text, '<style>');
        }
      }
    });

    if (
      this.playgroundOrigin &&
      (serializedHtml.includes(this.playgroundOrigin) ||
        (escapedPlaygroundOrigin && serializedHtml.includes(escapedPlaygroundOrigin)))
    ) {
      fail(`Leaked Playground origin "${this.playgroundOrigin}" found in rendered HTML of "${sourceFile}".`, this.playgroundOrigin);
    }
    if (LEAKED_SESSION_RE.test(serializedHtml)) {
      fail(`Leaked Gutendocs session identifier found in rendered HTML of "${sourceFile}".`, 'session-token');
    }
  }
}
