import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { BuildError } from './errors.js';
import {
  findElements,
  getAttr,
  getTextContent,
  hasAttr,
  normalizeRoute,
  relativeFileHref,
  relativePageHref,
  removeNode,
  setAttr,
  siteRootRelativePath,
  walkElements,
} from './html-utils.js';
import { findForbiddenArtifactReason } from './staging.js';

const BACKEND_ENDPOINT_RE =
  /(?:^|\/)(?:wp-admin(?:\/|$|\?)|wp-json(?:\/|$|\?)|xmlrpc\.php(?:\/|$|\?)|wp-login\.php(?:\/|$|\?)|wp-comments-post\.php(?:\/|$|\?)|admin-ajax\.php(?:\/|$|\?)|_gutendocs\/(?:launch|session)(?:\/|$|\?))/i;

const REST_ROUTE_QUERY_RE = /(?:^|[?&])rest_route=/i;

const LEAKED_SESSION_TOKEN_RE =
  /(?:gutendocs_gateway_session|gutendocs_internal_login|gutendocs_health|x-gutendocs-(?:login|proxy)-secret)/i;

const LOOPBACK_URL_RE =
  /^(?:https?:)?\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$|\?|#)/i;

const EXTERNAL_HTTP_RE = /^(?:https?:\/\/|\/\/)/i;

const SAFE_NON_HTTP_LINK_SCHEMES = new Set(['mailto:', 'tel:', 'sms:']);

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

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function sanitizeAssetName(filename) {
  const ext = path.posix.extname(filename).toLowerCase();
  const base = path.posix.basename(filename, ext);
  const clean = base
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return { stem: clean || 'asset', ext: ext || '' };
}

function splitUrlParts(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim();
  const hashIdx = trimmed.indexOf('#');
  const beforeHash = hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx);
  const hash = hashIdx === -1 ? '' : trimmed.slice(hashIdx);
  const queryIdx = beforeHash.indexOf('?');
  const pathPart = queryIdx === -1 ? beforeHash : beforeHash.slice(0, queryIdx);
  const query = queryIdx === -1 ? '' : beforeHash.slice(queryIdx);
  return { raw: trimmed, pathPart, query, hash };
}

function isSameOriginUrl(url, playgroundOrigin) {
  if (!playgroundOrigin) return false;
  return (
    url === playgroundOrigin ||
    url.startsWith(`${playgroundOrigin}/`) ||
    url.startsWith(`${playgroundOrigin}?`) ||
    url.startsWith(`${playgroundOrigin}#`)
  );
}

function isConfiguredSiteUrl(url, siteUrl) {
  if (!siteUrl) return false;
  const normalizedSiteUrl = siteUrl.endsWith('/') ? siteUrl : `${siteUrl}/`;
  const withoutTrailingSlash = normalizedSiteUrl.slice(0, -1);
  return url === withoutTrailingSlash || url.startsWith(normalizedSiteUrl);
}

function hasDisallowedBackendEndpoint(urlOrPath) {
  const { pathPart, query } = splitUrlParts(urlOrPath);
  return BACKEND_ENDPOINT_RE.test(pathPart) || REST_ROUTE_QUERY_RE.test(query);
}

function hasDisallowedBackendPath(urlOrPath) {
  const { raw } = splitUrlParts(urlOrPath);
  return hasDisallowedBackendEndpoint(raw) || LEAKED_SESSION_TOKEN_RE.test(raw);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Format an emitted asset path as an import-map-compatible relative URL.
 * Browsers reject bare relative addresses such as `assets/foo.js` inside `<script type="importmap">`;
 * relative addresses must begin with `./` or `../`.
 *
 * @param {string} fromOutputRelPath
 * @param {string} toAssetRelPath
 * @returns {string}
 */
function formatImportMapRelativeUrl(fromOutputRelPath, toAssetRelPath) {
  const rel = relativeFileHref(fromOutputRelPath, toAssetRelPath);
  if (rel.startsWith('./') || rel.startsWith('../') || rel.startsWith('/')) {
    return rel;
  }
  return `./${rel}`;
}

function extensionFromContentType(contentType) {
  const mime = String(contentType || '').split(';')[0].trim().toLowerCase();
  const map = {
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
  return map[mime] ?? '';
}

/**
 * Strip WordPress Core's inherently dynamic `<head>` / emoji / speculationrules boilerplate
 * emitted by `wp_head()` and `wp_footer()`. Never strips user content or plugin runtime scripts/styles.
 *
 * @param {any} document parse5 Document
 * @param {string} playgroundOrigin
 */
export function stripWordPressCoreNoise(document, playgroundOrigin) {
  const toRemove = [];
  let playgroundHostname = null;
  if (playgroundOrigin) {
    try {
      playgroundHostname = new URL(playgroundOrigin).hostname.toLowerCase();
    } catch {
      playgroundHostname = null;
    }
  }

  walkElements(document, (node) => {
    if (node.tagName === 'link') {
      const rel = (getAttr(node, 'rel') ?? '').toLowerCase().trim();
      const type = (getAttr(node, 'type') ?? '').toLowerCase().trim();
      const href = (getAttr(node, 'href') ?? '').trim();

      if (
        rel === 'https://api.w.org/' ||
        rel === 'edituri' ||
        rel === 'wlwmanifest' ||
        rel === 'shortlink' ||
        rel === 'pingback'
      ) {
        toRemove.push(node);
        return;
      }

      if (rel === 'canonical' && (isSameOriginUrl(href, playgroundOrigin) || LOOPBACK_URL_RE.test(href))) {
        toRemove.push(node);
        return;
      }

      if (rel === 'dns-prefetch') {
        const lowerHref = href.toLowerCase();
        if (
          /\/\/s\.w\.org\/?$/.test(lowerHref) ||
          (playgroundHostname && lowerHref === `//${playgroundHostname}`)
        ) {
          toRemove.push(node);
          return;
        }
      }

      if (rel === 'alternate') {
        if (
          type === 'application/rss+xml' ||
          type === 'application/json+oembed' ||
          type === 'text/xml+oembed' ||
          (type === 'application/json' && /\/wp-json\//i.test(href))
        ) {
          toRemove.push(node);
          return;
        }
      }
    }

    if (node.tagName === 'script') {
      const id = (getAttr(node, 'id') ?? '').toLowerCase();
      const type = (getAttr(node, 'type') ?? '').toLowerCase();

      if (type === 'speculationrules') {
        toRemove.push(node);
        return;
      }
      if (id === 'wp-emoji-settings') {
        toRemove.push(node);
        return;
      }
      if (!hasAttr(node, 'src')) {
        const text = getTextContent(node);
        if (text.includes('wpEmojiSettingsSupports') || text.includes('wp-emoji-loader')) {
          toRemove.push(node);
          return;
        }
      }
    }

    if (node.tagName === 'style') {
      const id = (getAttr(node, 'id') ?? '').toLowerCase();
      if (id === 'wp-emoji-styles-inline-css') {
        toRemove.push(node);
        return;
      }
      // Strip WordPress 6.9+ sourceURL/sourceMappingURL comments from core inline styles
      if (id.endsWith('-inline-css') && Array.isArray(node.childNodes)) {
        for (const child of node.childNodes) {
          if (child.nodeName === '#text' && typeof child.value === 'string') {
            child.value = child.value.replace(
              /\/\*#\s*source(?:Mapping)?URL=[^\n*]*\*\//g,
              '',
            );
          }
        }
      }
    }
  });

  for (const node of toRemove) {
    removeNode(node);
  }
}

/**
 * Find all non-comment CSS `@import` and `url(...)` occurrences with character spans
 * so we can rewrite them cleanly without regex corruption.
 *
 * @param {string} cssText
 * @returns {Array<{ kind: 'url'|'import', start: number, end: number, rawUrl: string, quote: string }>}
 */
export function scanCssReferences(cssText) {
  const refs = [];
  const len = cssText.length;
  let i = 0;

  while (i < len) {
    const ch = cssText[i];

    // Skip CSS block comments
    if (ch === '/' && cssText[i + 1] === '*') {
      const endComment = cssText.indexOf('*/', i + 2);
      i = endComment === -1 ? len : endComment + 2;
      continue;
    }

    // Check @import "..." or @import '...' (supporting minified `@import"foo.css"` with no space)
    if (ch === '@' && cssText.slice(i, i + 7).toLowerCase() === '@import') {
      const nextCh = cssText[i + 7];
      if (nextCh && (/\s/.test(nextCh) || nextCh === '"' || nextCh === "'")) {
        let j = i + 7;
        while (j < len && /\s/.test(cssText[j])) j += 1;
        if (cssText[j] === '"' || cssText[j] === "'") {
          const quote = cssText[j];
          const strStart = j;
          j += 1;
          let value = '';
          while (j < len && cssText[j] !== quote) {
            if (cssText[j] === '\\' && j + 1 < len) {
              value += cssText[j + 1];
              j += 2;
            } else {
              value += cssText[j];
              j += 1;
            }
          }
          if (j < len && cssText[j] === quote) {
            refs.push({
              kind: 'import',
              start: strStart,
              end: j + 1,
              rawUrl: value.trim(),
              quote,
            });
            i = j + 1;
            continue;
          }
        }
      }
    }

    // Skip string literals outside url() / @import
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < len && cssText[i] !== quote) {
        if (cssText[i] === '\\') i += 2;
        else i += 1;
      }
      i += 1;
      continue;
    }

    // Check url(...)
    if (
      (ch === 'u' || ch === 'U') &&
      cssText.slice(i, i + 4).toLowerCase() === 'url(' &&
      (i === 0 || !/[a-z0-9_-]/i.test(cssText[i - 1]))
    ) {
      const callStart = i;
      let j = i + 4;
      while (j < len && /\s/.test(cssText[j])) j += 1;
      let quote = '';
      let value = '';
      if (cssText[j] === '"' || cssText[j] === "'") {
        quote = cssText[j];
        j += 1;
        while (j < len && cssText[j] !== quote) {
          if (cssText[j] === '\\' && j + 1 < len) {
            value += cssText[j + 1];
            j += 2;
          } else {
            value += cssText[j];
            j += 1;
          }
        }
        if (j < len && cssText[j] === quote) j += 1;
        while (j < len && /\s/.test(cssText[j])) j += 1;
      } else {
        while (j < len && cssText[j] !== ')') {
          if (cssText[j] === '\\' && j + 1 < len) {
            value += cssText[j + 1];
            j += 2;
          } else {
            value += cssText[j];
            j += 1;
          }
        }
      }
      if (j < len && cssText[j] === ')') {
        refs.push({
          kind: 'url',
          start: callStart,
          end: j + 1,
          rawUrl: value.trim(),
          quote,
        });
        i = j + 1;
        continue;
      }
    }

    i += 1;
  }

  return refs;
}

/**
 * Parse a `srcset` attribute string into candidate entries.
 *
 * @param {string} srcset
 * @returns {Array<{ url: string, descriptor: string }>}
 */
function parseSrcset(srcset) {
  const candidates = [];
  const text = String(srcset || '');
  let i = 0;
  const len = text.length;

  while (i < len) {
    while (i < len && (text[i] === ',' || /\s/.test(text[i]))) i += 1;
    if (i >= len) break;

    const urlStart = i;
    while (i < len && !/\s/.test(text[i])) i += 1;
    let urlEnd = i;

    if (text[urlEnd - 1] === ',') {
      while (urlEnd > urlStart && text[urlEnd - 1] === ',') {
        urlEnd -= 1;
      }
      if (urlEnd > urlStart) {
        candidates.push({ url: text.slice(urlStart, urlEnd), descriptor: '' });
      }
      continue;
    }

    const url = text.slice(urlStart, urlEnd);
    const descStart = i;
    let parenDepth = 0;
    while (i < len) {
      const ch = text[i];
      if (ch === '(') parenDepth += 1;
      else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
      else if (ch === ',' && parenDepth === 0) break;
      i += 1;
    }
    const descriptor = text.slice(descStart, i).trim();
    if (i < len && text[i] === ',') i += 1;

    if (url) {
      candidates.push({ url, descriptor });
    }
  }
  return candidates;
}

/**
 * Asset collector, CSS/HTML rewriter, and strict static output validator for a build run.
 */
export class AssetPipeline {
  /**
   * @param {{
   *   config: object,
   *   stagingDir: string,
   *   playgroundOrigin: string,
   *   documents: Array<object>,
   *   allDocuments?: Array<object>,
   *   aliasRoutes?: Map<string, any>|Record<string, any>|null,
   *   imageProcessor: import('./images.js').ResponsiveImageProcessor,
   *   fetchImpl?: typeof fetch,
   * }} options
   */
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

    /** @type {Map<string, object>} normalized route -> included doc */
    this.docByRoute = new Map();
    /** @type {Map<string, object>} docs-relative POSIX path (e.g. `pages/guide/install.md`) -> included doc */
    this.docByRelPath = new Map();
    for (const doc of documents) {
      this.docByRoute.set(normalizeRoute(doc.route), doc);
      this.docByRelPath.set(doc.relPath, doc);
    }

    /** @type {Map<string, object>} docs-relative POSIX path -> excluded draft doc */
    this.excludedDraftByRelPath = new Map();
    /** @type {Map<string, object>} normalized route -> excluded draft doc */
    this.excludedDraftByRoute = new Map();
    for (const doc of allDocuments) {
      if (!this.docByRelPath.has(doc.relPath)) {
        this.excludedDraftByRelPath.set(doc.relPath, doc);
        this.excludedDraftByRoute.set(normalizeRoute(doc.route), doc);
      }
    }

    /** @type {Map<string, string>} normalized published alias route -> canonical target route */
    this.aliasRoutes = new Map();
    if (aliasRoutes instanceof Map) {
      for (const [aliasRoute, target] of aliasRoutes.entries()) {
        if (target && typeof target === 'object' && target.ownerStatus && target.ownerStatus !== 'publish') {
          continue;
        }
        const normAlias = normalizeRoute(aliasRoute);
        const targetRoute = typeof target === 'string' ? target : target?.to;
        if (typeof targetRoute === 'string' && targetRoute.length > 0) {
          this.aliasRoutes.set(normAlias, normalizeRoute(targetRoute));
        }
      }
    } else if (aliasRoutes && typeof aliasRoutes === 'object') {
      for (const [aliasRoute, target] of Object.entries(aliasRoutes)) {
        if (target && typeof target === 'object' && target.ownerStatus && target.ownerStatus !== 'publish') {
          continue;
        }
        const normAlias = normalizeRoute(aliasRoute);
        const targetRoute = typeof target === 'string' ? target : target?.to;
        if (typeof targetRoute === 'string' && targetRoute.length > 0) {
          this.aliasRoutes.set(normAlias, normalizeRoute(targetRoute));
        }
      }
    }

    /** @type {Map<string, Promise<object>>} canonical source key -> loaded bytes & metadata */
    this.loadedAssetCache = new Map();
    /** @type {Map<string, Promise<string>>} canonical source key + mode -> emitted staging relPath */
    this.assetCache = new Map();
    /** @type {Set<string>} */
    this.emittedAssets = new Set();
  }

  registerEmittedAsset(relPath) {
    this.emittedAssets.add(relPath);
  }

  get processedAssetCount() {
    return this.emittedAssets.size;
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

  /**
   * Resolve a local file strictly inside `config.paths.docs`, rejecting symlinks,
   * realpath escapes, dot-segments, and forbidden artifact filenames/extensions.
   *
   * @param {string} relPosixFromDocs
   * @param {{ sourceFile?: string, rawUrl?: string, throwOnForbidden?: boolean }} [options]
   * @returns {{ absPath: string, relPosix: string }|null}
   */
  _resolveDocLocalFile(relPosixFromDocs, { sourceFile = '', rawUrl = relPosixFromDocs, throwOnForbidden = true } = {}) {
    const cleaned = path.posix.normalize(relPosixFromDocs).replace(/^\/+|\/+$/g, '');
    if (!cleaned || cleaned === '.' || cleaned.startsWith('..') || cleaned.includes('/../')) {
      return null;
    }

    const forbiddenReason = findForbiddenArtifactReason(cleaned);
    if (forbiddenReason) {
      if (throwOnForbidden) {
        throw new BuildError(
          `Forbidden static asset "${rawUrl}" referenced in "${sourceFile}": ${forbiddenReason}.`,
          {
            stage: 'validate',
            path: sourceFile || cleaned,
            target: rawUrl,
            hint: 'Do not reference dotfiles, secrets, PHP, Markdown, or llms.txt files as static assets.',
          },
        );
      }
      return null;
    }

    const absPath = path.resolve(this.docsDir, ...cleaned.split('/'));
    const relCheck = path.relative(this.docsDir, absPath);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      return null;
    }

    const lstat = lstatSync(absPath, { throwIfNoEntry: false });
    if (!lstat) {
      return null;
    }

    if (lstat.isSymbolicLink()) {
      throw new BuildError(
        `Symbolic link asset "${rawUrl}" referenced in "${sourceFile}" is not allowed.`,
        {
          stage: 'validate',
          path: sourceFile || cleaned,
          target: rawUrl,
          hint: 'Use regular files inside the configured docs directory instead of symbolic links.',
        },
      );
    }

    if (!lstat.isFile()) {
      return null;
    }

    // Verify no ancestor directory is a symlink escaping docsDir
    const realAbs = realpathSync(absPath);
    const realRel = path.relative(this.realDocsDir, realAbs);
    if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
      throw new BuildError(
        `Asset "${rawUrl}" referenced in "${sourceFile}" escapes the configured docs directory via symlink.`,
        {
          stage: 'validate',
          path: sourceFile || cleaned,
          target: rawUrl,
          hint: 'Keep all static assets and parent directories strictly inside paths.docs.',
        },
      );
    }

    return { absPath: realAbs, relPosix: cleaned };
  }

  /**
   * Load bytes for a local static asset (from `docs/` on disk or from Playground loopback HTTP),
   * deduplicating reads/fetches by canonical source key across pages.
   *
   * @param {string} rawUrl
   * @param {{ sourceFile: string, docRelDir: string, basePlaygroundPath?: string|null }} context
   * @returns {Promise<{ buffer: Buffer, filename: string, cacheKey: string, sourceKind: 'doc'|'http', httpPathname: string|null, docRelDir: string|null }>}
   */
  async _loadStaticAsset(rawUrl, { sourceFile, docRelDir, basePlaygroundPath = null }) {
    const { raw, pathPart, query } = splitUrlParts(rawUrl);

    if (!pathPart) {
      throw new BuildError(`Empty static asset URL "${raw}" referenced in "${sourceFile}".`, {
        stage: 'assets',
        path: sourceFile,
        target: raw,
        hint: 'Provide a valid local file path for this asset.',
      });
    }

    // Reject backend-only WordPress endpoints
    if (hasDisallowedBackendPath(raw)) {
      throw new BuildError(
        `Forbidden WordPress backend asset endpoint "${raw}" referenced in "${sourceFile}".`,
        {
          stage: 'validate',
          path: sourceFile,
          target: raw,
          hint: 'Static builds cannot depend on /wp-admin, /wp-json, ?rest_route=, admin-ajax.php, wp-comments-post.php, xmlrpc.php, or wp-login.php.',
        },
      );
    }

    // Reject external runtime dependencies & leaked non-session loopback URLs
    if (EXTERNAL_HTTP_RE.test(raw)) {
      if (!isSameOriginUrl(raw, this.playgroundOrigin)) {
        const isLoopback = LOOPBACK_URL_RE.test(raw);
        throw new BuildError(
          isLoopback
            ? `Leaked local session URL "${raw}" referenced in "${sourceFile}".`
            : `External runtime dependency "${raw}" referenced in "${sourceFile}".`,
          {
            stage: 'validate',
            path: sourceFile,
            target: raw,
            hint: isLoopback
              ? 'Replace hardcoded localhost/127.0.0.1 URLs with relative local paths.'
              : 'Bundle scripts, stylesheets, fonts, and media locally under docs/, theme, or blocks/ instead of hotlinking external origins.',
          },
        );
      }
    }

    // 1. Same-origin Playground URL or root-relative `/...` path
    let normalizedPathname = null;
    if (isSameOriginUrl(raw, this.playgroundOrigin)) {
      const parsed = new URL(raw);
      normalizedPathname = parsed.pathname;
    } else if (pathPart.startsWith('/')) {
      normalizedPathname = path.posix.normalize(pathPart);
    } else if (basePlaygroundPath) {
      // Relative URL inside a CSS file fetched from Playground HTTP (e.g. ../fonts/font.woff2)
      normalizedPathname = path.posix.normalize(
        path.posix.join(path.posix.dirname(basePlaygroundPath), pathPart),
      );
    }

    // Map `/wp-content/gutendocs-media/<rel>` directly to `docs/<rel>`
    if (normalizedPathname && normalizedPathname.startsWith('/wp-content/gutendocs-media/')) {
      const rawMediaRel = normalizedPathname.slice('/wp-content/gutendocs-media/'.length);
      let mediaRel;
      try {
        mediaRel = decodeURIComponent(rawMediaRel);
      } catch {
        mediaRel = rawMediaRel;
      }
      const local = this._resolveDocLocalFile(mediaRel, { sourceFile, rawUrl: raw });
      if (!local) {
        throw new BuildError(
          `Missing local media asset "${raw}" referenced in "${sourceFile}".`,
          {
            stage: 'assets',
            path: sourceFile,
            target: raw,
            hint: `Ensure "${mediaRel}" exists under "${this.config.relativePaths.docs}/".`,
          },
        );
      }
      const cacheKey = `doc:${local.relPosix}`;
      if (!this.loadedAssetCache.has(cacheKey)) {
        const buffer = readFileSync(local.absPath);
        this.loadedAssetCache.set(
          cacheKey,
          Promise.resolve({
            buffer,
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

    // 2. Relative path from a document or doc-local CSS file
    if (!normalizedPathname) {
      let decodedPath;
      try {
        decodedPath = decodeURIComponent(pathPart);
      } catch {
        decodedPath = pathPart;
      }
      const joined = path.posix.normalize(path.posix.join(docRelDir || '', decodedPath));
      const local = this._resolveDocLocalFile(joined, { sourceFile, rawUrl: raw });
      if (!local) {
        throw new BuildError(
          `Unresolved static asset "${raw}" referenced in "${sourceFile}".`,
          {
            stage: 'assets',
            path: sourceFile,
            target: raw,
            hint: `Add the missing file at "${this.config.relativePaths.docs}/${joined}" or fix the asset reference.`,
          },
        );
      }
      const cacheKey = `doc:${local.relPosix}`;
      if (!this.loadedAssetCache.has(cacheKey)) {
        const buffer = readFileSync(local.absPath);
        this.loadedAssetCache.set(
          cacheKey,
          Promise.resolve({
            buffer,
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

    // 3. Fetch static WordPress/theme/plugin/block asset from Playground loopback (memoized per pathname)
    if (hasDisallowedBackendPath(normalizedPathname)) {
      throw new BuildError(
        `Forbidden WordPress backend asset endpoint "${raw}" referenced in "${sourceFile}".`,
        {
          stage: 'validate',
          path: sourceFile,
          target: raw,
          hint: 'Static builds cannot depend on /wp-admin, /wp-json, ?rest_route=, admin-ajax.php, wp-comments-post.php, xmlrpc.php, or wp-login.php.',
        },
      );
    }

    const cacheKey = `http:${normalizedPathname}`;
    if (this.loadedAssetCache.has(cacheKey)) {
      return this.loadedAssetCache.get(cacheKey);
    }

    const loadTask = (async () => {
      const fetchUrl = `${this.playgroundOrigin}${normalizedPathname}${query}`;
      let res;
      try {
        res = await this.fetchImpl(fetchUrl, { redirect: 'manual' });
      } catch (err) {
        throw new BuildError(
          `Failed to fetch static asset "${raw}" referenced in "${sourceFile}": ${err.message}`,
          {
            stage: 'assets',
            path: sourceFile,
            target: raw,
            cause: err,
          },
        );
      }

      if (res.status < 200 || res.status >= 300) {
        throw new BuildError(
          `Missing static asset "${raw}" (HTTP ${res.status}) referenced in "${sourceFile}".`,
          {
            stage: 'assets',
            path: sourceFile,
            target: raw,
            hint: 'Verify the theme, plugin, or block asset exists and is served cleanly by WordPress.',
          },
        );
      }

      const buffer = Buffer.from(await res.arrayBuffer());
      const contentType = res.headers.get('content-type') || '';
      let filename = path.posix.basename(normalizedPathname);
      if (!path.posix.extname(filename)) {
        filename += extensionFromContentType(contentType);
      }

      return {
        buffer,
        filename,
        cacheKey,
        sourceKind: 'http',
        httpPathname: normalizedPathname,
        docRelDir: null,
      };
    })();

    this.loadedAssetCache.set(cacheKey, loadTask);
    try {
      return await loadTask;
    } catch (err) {
      this.loadedAssetCache.delete(cacheKey);
      throw err;
    }
  }

  /**
   * Collect and emit a local static asset referenced by its normalized `paths.docs`-relative
   * POSIX path (e.g. `assets/social.jpg` or `guides/assets/install.jpg`), reusing `collectStaticAsset`.
   *
   * @param {string} docsRelativePath
   * @param {{ sourceFile?: string, fromOutputRelPath?: string }} [options]
   * @returns {Promise<string>} emitted staging relative POSIX path (e.g. `assets/social-abcdef123456.jpg`)
   */
  async collectDocsAsset(docsRelativePath, { sourceFile = docsRelativePath, fromOutputRelPath } = {}) {
    void fromOutputRelPath;
    const normalized = String(docsRelativePath ?? '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '');
    if (!normalized) {
      throw new BuildError(`Empty docs asset path referenced in "${sourceFile}".`, {
        stage: 'assets',
        path: sourceFile,
        target: String(docsRelativePath ?? ''),
        hint: 'Provide a valid local image path inside paths.docs.',
      });
    }
    const encoded = normalized
      .split('/')
      .map((segment) => encodeURIComponent(segment))
      .join('/');
    return this.collectStaticAsset(encoded, {
      sourceFile,
      docRelDir: '',
    });
  }

  /**
   * Collect and emit a static asset (recursively rewriting CSS dependencies if `.css`).
   *
   * @param {string} rawUrl
   * @param {{ sourceFile: string, docRelDir: string, basePlaygroundPath?: string|null, forceCss?: boolean, activeStack?: Set<string> }} context
   * @returns {Promise<string>} emitted staging relative POSIX path (e.g. `assets/style-abcdef123456.css`)
   */
  async collectStaticAsset(rawUrl, context) {
    const loaded = await this._loadStaticAsset(rawUrl, context);
    const { stem, ext } = sanitizeAssetName(loaded.filename);
    const isCss = context.forceCss || ext === '.css';
    const memoKey = `${loaded.cacheKey}:${isCss ? 'css' : 'bin'}`;

    const activeStack = context.activeStack ?? new Set();
    if (activeStack.has(memoKey)) {
      throw new BuildError(
        `Circular CSS dependency detected involving "${rawUrl}" in "${context.sourceFile}".`,
        {
          stage: 'assets',
          path: context.sourceFile,
          target: rawUrl,
        },
      );
    }

    if (this.assetCache.has(memoKey)) {
      return this.assetCache.get(memoKey);
    }

    const task = (async () => {
      if (isCss) {
        const nextStack = new Set(activeStack);
        nextStack.add(memoKey);
        const cssText = loaded.buffer.toString('utf8');
        // Compute a placeholder output path in `assets/` (all CSS files live flat under `assets/`,
        // so relative paths between any two `assets/*` files are always sibling filenames).
        const rewrittenCss = await this.rewriteCssText(cssText, {
          sourceFile: `${context.sourceFile} -> ${rawUrl}`,
          fromOutputRelPath: 'assets/placeholder.css',
          docRelDir: loaded.docRelDir ?? context.docRelDir,
          basePlaygroundPath: loaded.httpPathname,
          activeStack: nextStack,
        });
        const outBuf = Buffer.from(rewrittenCss, 'utf8');
        const hash = sha256Hex(outBuf).slice(0, 12);
        const relPath = `assets/${stem}-${hash}.css`;
        return this._writeStagedAsset(relPath, outBuf);
      }

      const hash = sha256Hex(loaded.buffer).slice(0, 12);
      const relPath = `assets/${stem}-${hash}${ext}`;
      return this._writeStagedAsset(relPath, loaded.buffer);
    })();

    this.assetCache.set(memoKey, task);
    task.catch(() => {
      this.assetCache.delete(memoKey);
    });
    return task;
  }

  /**
   * Parse CSS text, recursively collect all `url(...)` and `@import` static dependencies,
   * and rewrite their URLs relative to `fromOutputRelPath`.
   *
   * @param {string} cssText
   * @param {{
   *   sourceFile: string,
   *   fromOutputRelPath: string,
   *   docRelDir: string,
   *   basePlaygroundPath?: string|null,
   *   activeStack?: Set<string>,
   * }} context
   * @returns {Promise<string>}
   */
  async rewriteCssText(cssText, context) {
    const refs = scanCssReferences(cssText);
    if (refs.length === 0) {
      return cssText;
    }

    let out = '';
    let cursor = 0;

    for (const ref of refs) {
      out += cssText.slice(cursor, ref.start);
      cursor = ref.end;

      const rawUrl = ref.rawUrl;
      if (
        !rawUrl ||
        rawUrl.startsWith('#') ||
        /^data:/i.test(rawUrl)
      ) {
        out += cssText.slice(ref.start, ref.end);
        continue;
      }

      const { hash } = splitUrlParts(rawUrl);
      const emittedRelPath = await this.collectStaticAsset(rawUrl, {
        sourceFile: context.sourceFile,
        docRelDir: context.docRelDir,
        basePlaygroundPath: context.basePlaygroundPath ?? null,
        forceCss: ref.kind === 'import',
        activeStack: context.activeStack,
      });

      const relHref = `${relativeFileHref(context.fromOutputRelPath, emittedRelPath)}${hash}`;
      if (ref.kind === 'import') {
        out += `"${relHref}"`;
      } else {
        out += `url("${relHref}")`;
      }
    }

    out += cssText.slice(cursor);
    return out;
  }

  /**
   * Resolve and rewrite an `<a href>` / `<area href>` hyperlink relative to `fromOutputRelPath`.
   *
   * @param {string} rawHref
   * @param {{ doc: object, fromOutputRelPath: string }} context
   * @returns {Promise<string>}
   */
  async rewriteHyperlink(rawHref, { doc, fromOutputRelPath }) {
    const trimmed = String(rawHref ?? '').trim();
    if (!trimmed || trimmed.startsWith('#')) {
      return trimmed;
    }

    // Preserve safe non-HTTP schemes (mailto:, tel:, sms:)
    const schemeMatch = trimmed.match(/^([a-z][a-z0-9+.-]*:)/i);
    if (schemeMatch) {
      const scheme = schemeMatch[1].toLowerCase();
      if (SAFE_NON_HTTP_LINK_SCHEMES.has(scheme)) {
        return trimmed;
      }
    }

    // External hyperlinks stay intact unless pointing at playgroundOrigin, loopback, or leaking session tokens
    if (EXTERNAL_HTTP_RE.test(trimmed)) {
      if (isSameOriginUrl(trimmed, this.playgroundOrigin)) {
        // Internal Playground URL -> normalize and resolve below
      } else if (LOOPBACK_URL_RE.test(trimmed)) {
        throw new BuildError(
          `Leaked local session URL "${trimmed}" in "${doc.relPath}".`,
          {
            stage: 'validate',
            path: doc.relPath,
            target: trimmed,
            hint: 'Replace localhost/127.0.0.1 URLs with relative document links.',
          },
        );
      } else if (LEAKED_SESSION_TOKEN_RE.test(trimmed)) {
        throw new BuildError(
          `Leaked Gutendocs session token in URL "${trimmed}" in "${doc.relPath}".`,
          {
            stage: 'validate',
            path: doc.relPath,
            target: trimmed,
            hint: 'Remove Gutendocs session tokens from hyperlinks.',
          },
        );
      } else {
        return trimmed;
      }
    }

    if (hasDisallowedBackendPath(trimmed)) {
      throw new BuildError(
        `Forbidden WordPress backend endpoint "${trimmed}" linked from "${doc.relPath}".`,
        {
          stage: 'validate',
          path: doc.relPath,
          target: trimmed,
          hint: 'Remove links to /wp-admin, /wp-json, ?rest_route=, admin-ajax.php, wp-comments-post.php, xmlrpc.php, or wp-login.php.',
        },
      );
    }

    const { pathPart, query, hash } = splitUrlParts(trimmed);
    const docRelDir = path.posix.dirname(doc.relPath);

    // 1. Same-origin Playground URL or root-relative `/...`
    if (isSameOriginUrl(trimmed, this.playgroundOrigin) || pathPart.startsWith('/')) {
      let pathname = isSameOriginUrl(trimmed, this.playgroundOrigin)
        ? new URL(trimmed).pathname
        : pathPart;

      try {
        pathname = decodeURIComponent(pathname);
      } catch {
        // keep original pathname
      }

      // Check staged media links `/wp-content/gutendocs-media/...`
      if (pathname.startsWith('/wp-content/gutendocs-media/')) {
        const assetRel = await this.collectStaticAsset(trimmed, {
          sourceFile: doc.relPath,
          docRelDir,
        });
        return `${relativeFileHref(fromOutputRelPath, assetRel)}${hash}`;
      }

      // Check canonical route map
      const normRoute = normalizeRoute(pathname);
      const targetDoc = this.docByRoute.get(normRoute);
      if (targetDoc) {
        return relativePageHref(fromOutputRelPath, targetDoc.route, hash);
      }

      if (this.aliasRoutes.has(normRoute)) {
        return relativePageHref(fromOutputRelPath, normRoute, hash);
      }

      if (this.excludedDraftByRoute.has(normRoute)) {
        const draftDoc = this.excludedDraftByRoute.get(normRoute);
        throw new BuildError(
          `Broken internal link "${trimmed}" in "${doc.relPath}": target "${draftDoc.relPath}" is a draft excluded from this build.`,
          {
            stage: 'validate',
            path: doc.relPath,
            target: trimmed,
            hint: 'Publish the target document, remove the link, or build with "--include-drafts".',
          },
        );
      }

      const normStaticPath = path.posix.normalize(pathname);
      if (
        !pathname.endsWith('/') &&
        !pathname.split('/').includes('..') &&
        normStaticPath.startsWith('/') &&
        normStaticPath.indexOf('/', 1) === -1 &&
        this.staticFiles.has(normStaticPath.slice(1))
      ) {
        return `${relativeFileHref(fromOutputRelPath, normStaticPath.slice(1))}${query}${hash}`;
      }

      // Check root-relative static file under docs/ or Playground wp-content/
      if (pathname.startsWith('/wp-content/') || pathname.startsWith('/wp-includes/')) {
        const assetRel = await this.collectStaticAsset(trimmed, {
          sourceFile: doc.relPath,
          docRelDir,
        });
        return `${relativeFileHref(fromOutputRelPath, assetRel)}${hash}`;
      }

      throw new BuildError(
        `Unresolved internal link "${trimmed}" in "${doc.relPath}".`,
        {
          stage: 'validate',
          path: doc.relPath,
          target: trimmed,
          hint: 'Link to an existing published document route or relative .md file.',
        },
      );
    }

    // 2. Relative link from the document
    let decodedPath;
    try {
      decodedPath = decodeURIComponent(pathPart);
    } catch {
      decodedPath = pathPart;
    }

    // 2a. Markdown `.md` link (resolved against owning document's directory under docs/)
    if (decodedPath.toLowerCase().endsWith('.md')) {
      const targetRelPath = path.posix.normalize(path.posix.join(docRelDir, decodedPath));
      if (targetRelPath.startsWith('..')) {
        throw new BuildError(
          `Unresolved internal Markdown link "${trimmed}" in "${doc.relPath}" escapes the docs directory.`,
          {
            stage: 'validate',
            path: doc.relPath,
            target: trimmed,
            hint: 'Use a relative path pointing to a Markdown document inside the configured docs directory.',
          },
        );
      }
      const targetDoc = this.docByRelPath.get(targetRelPath);
      if (targetDoc) {
        return relativePageHref(fromOutputRelPath, targetDoc.route, hash);
      }
      if (this.excludedDraftByRelPath.has(targetRelPath)) {
        throw new BuildError(
          `Broken internal link "${trimmed}" in "${doc.relPath}": target "${targetRelPath}" is a draft excluded from this build.`,
          {
            stage: 'validate',
            path: doc.relPath,
            target: trimmed,
            hint: 'Publish the target document, remove the link, or build with "--include-drafts".',
          },
        );
      }
      throw new BuildError(
        `Unresolved internal Markdown link "${trimmed}" in "${doc.relPath}".`,
        {
          stage: 'validate',
          path: doc.relPath,
          target: trimmed,
          hint: `Ensure "${this.config.relativePaths.docs}/${targetRelPath}" exists and is published.`,
        },
      );
    }

    // 2b. Relative local static asset adjacent to the document (e.g. downloadable PDF/SVG/archive; skip trailing-slash directory routes)
    if (!decodedPath.endsWith('/')) {
      const candidateDocFile = path.posix.normalize(path.posix.join(docRelDir, decodedPath));
      const localAsset = this._resolveDocLocalFile(candidateDocFile, {
        sourceFile: doc.relPath,
        rawUrl: trimmed,
        throwOnForbidden: true,
      });
      if (localAsset) {
        const assetRel = await this.collectStaticAsset(pathPart, {
          sourceFile: doc.relPath,
          docRelDir,
        });
        return `${relativeFileHref(fromOutputRelPath, assetRel)}${hash}`;
      }
    }

    // 2c. Relative route link (e.g. `../getting-started/` or `./` or `install/`)
    const routeBaseDir = path.posix.dirname(fromOutputRelPath);
    const relFromRoot = path.posix.normalize(
      path.posix.join(routeBaseDir === '.' ? '' : routeBaseDir, decodedPath),
    );
    if (
      !decodedPath.endsWith('/') &&
      !relFromRoot.startsWith('..') &&
      !relFromRoot.includes('/') &&
      this.staticFiles.has(relFromRoot)
    ) {
      return `${relativeFileHref(fromOutputRelPath, relFromRoot)}${query}${hash}`;
    }
    const resolvedRoutePath = path.posix.normalize(
      path.posix.join('/', routeBaseDir === '.' ? '' : routeBaseDir, decodedPath),
    );
    const normResolvedRoute = normalizeRoute(resolvedRoutePath);
    const routeTargetDoc = this.docByRoute.get(normResolvedRoute);
    if (routeTargetDoc) {
      return relativePageHref(fromOutputRelPath, routeTargetDoc.route, hash);
    }

    if (this.aliasRoutes.has(normResolvedRoute)) {
      return relativePageHref(fromOutputRelPath, normResolvedRoute, hash);
    }

    if (this.excludedDraftByRoute.has(normResolvedRoute)) {
      const draftDoc = this.excludedDraftByRoute.get(normResolvedRoute);
      throw new BuildError(
        `Broken internal link "${trimmed}" in "${doc.relPath}": target "${draftDoc.relPath}" is a draft excluded from this build.`,
        {
          stage: 'validate',
          path: doc.relPath,
          target: trimmed,
          hint: 'Publish the target document, remove the link, or build with "--include-drafts".',
        },
      );
    }

    // Preserve empty path with query? No, unresolved relative path must fail!
    void query;
    throw new BuildError(
      `Unresolved internal link "${trimmed}" in "${doc.relPath}".`,
      {
        stage: 'validate',
        path: doc.relPath,
        target: trimmed,
        hint: 'Fix the broken target path or create the missing document/asset.',
      },
    );
  }

  /**
   * Process and rewrite all HTML links, images, stylesheets, scripts, inline styles, and media in a document AST.
   *
   * @param {any} document parse5 Document
   * @param {{ doc: object, fromOutputRelPath: string }} context
   */
  async rewriteDocument(document, { doc, fromOutputRelPath }) {
    const docRelDir = path.posix.dirname(doc.relPath);
    const elements = [];
    walkElements(document, (node) => elements.push(node));

    for (const node of elements) {
      const tag = node.tagName;

      // 1. Hyperlinks (<a href>, <area href>)
      if (tag === 'a' || tag === 'area') {
        const href = getAttr(node, 'href');
        if (href !== undefined) {
          const rewritten = await this.rewriteHyperlink(href, { doc, fromOutputRelPath });
          setAttr(node, 'href', rewritten);
        }
      }

      // 2. Images (<img src, srcset>) -> responsive Sharp pipeline + untouched originals + SVG/animated passthrough
      if (tag === 'img') {
        const src = (getAttr(node, 'src') ?? '').trim();
        if (src && !/^data:/i.test(src)) {
          const loaded = await this._loadStaticAsset(src, {
            sourceFile: doc.relPath,
            docRelDir,
          });
          const processed = await this.imageProcessor.processImage({
            buffer: loaded.buffer,
            filename: loaded.filename,
          });
          this.imageProcessor.applyToImgElement(node, processed, (assetRel) =>
            relativeFileHref(fromOutputRelPath, assetRel),
          );
        } else {
          // If an <img> somehow has srcset without src, still rewrite/validate srcset candidates
          const srcset = getAttr(node, 'srcset');
          if (srcset) {
            const rewrittenSrcset = await this._rewriteSrcset(srcset, {
              sourceFile: doc.relPath,
              docRelDir,
              fromOutputRelPath,
            });
            setAttr(node, 'srcset', rewrittenSrcset);
          }
        }
      }

      // 3. <source src / srcset>
      if (tag === 'source') {
        const src = (getAttr(node, 'src') ?? '').trim();
        if (src && !/^data:/i.test(src)) {
          const assetRel = await this.collectStaticAsset(src, {
            sourceFile: doc.relPath,
            docRelDir,
          });
          setAttr(node, 'src', relativeFileHref(fromOutputRelPath, assetRel));
        }
        const srcset = getAttr(node, 'srcset');
        if (srcset) {
          const rewrittenSrcset = await this._rewriteSrcset(srcset, {
            sourceFile: doc.relPath,
            docRelDir,
            fromOutputRelPath,
          });
          setAttr(node, 'srcset', rewrittenSrcset);
        }
      }

      // 4. <link href> (stylesheets, icons, preloads, etc.)
      if (tag === 'link') {
        const href = (getAttr(node, 'href') ?? '').trim();
        const relTokens = (getAttr(node, 'rel') ?? '')
          .toLowerCase()
          .split(/\s+/)
          .filter(Boolean);
        if (href && !/^data:/i.test(href)) {
          const isRuntimeLink = relTokens.some((tok) => RUNTIME_LINK_RELS.has(tok));
          if (isRuntimeLink) {
            const isStylesheet = relTokens.includes('stylesheet');
            const assetRel = await this.collectStaticAsset(href, {
              sourceFile: doc.relPath,
              docRelDir,
              forceCss: isStylesheet,
            });
            setAttr(node, 'href', relativeFileHref(fromOutputRelPath, assetRel));
          } else {
            const rewritten = await this.rewriteHyperlink(href, { doc, fromOutputRelPath });
            setAttr(node, 'href', rewritten);
          }
        }
      }

      // 5. <script src> and inline <script type="importmap">
      if (tag === 'script') {
        const src = (getAttr(node, 'src') ?? '').trim();
        const scriptType = (getAttr(node, 'type') ?? '').trim().toLowerCase();
        if (src && !/^data:/i.test(src)) {
          const assetRel = await this.collectStaticAsset(src, {
            sourceFile: doc.relPath,
            docRelDir,
          });
          setAttr(node, 'src', relativeFileHref(fromOutputRelPath, assetRel));
        } else if (!src && scriptType === 'importmap') {
          await this._rewriteImportMapScript(node, { doc, docRelDir, fromOutputRelPath });
        }
      }

      // 6. <video>, <audio>, <embed>, <object>
      if (tag === 'video' || tag === 'audio' || tag === 'embed') {
        const src = (getAttr(node, 'src') ?? '').trim();
        if (src && !/^data:/i.test(src)) {
          const assetRel = await this.collectStaticAsset(src, {
            sourceFile: doc.relPath,
            docRelDir,
          });
          setAttr(node, 'src', relativeFileHref(fromOutputRelPath, assetRel));
        }
        if (tag === 'video') {
          const poster = (getAttr(node, 'poster') ?? '').trim();
          if (poster && !/^data:/i.test(poster)) {
            const assetRel = await this.collectStaticAsset(poster, {
              sourceFile: doc.relPath,
              docRelDir,
            });
            setAttr(node, 'poster', relativeFileHref(fromOutputRelPath, assetRel));
          }
        }
      }

      if (tag === 'object') {
        const data = (getAttr(node, 'data') ?? '').trim();
        if (data && !/^data:/i.test(data)) {
          const assetRel = await this.collectStaticAsset(data, {
            sourceFile: doc.relPath,
            docRelDir,
          });
          setAttr(node, 'data', relativeFileHref(fromOutputRelPath, assetRel));
        }
      }

      // 7. Inline <style>
      if (tag === 'style' && Array.isArray(node.childNodes)) {
        for (const child of node.childNodes) {
          if (child.nodeName === '#text' && typeof child.value === 'string') {
            child.value = await this.rewriteCssText(child.value, {
              sourceFile: doc.relPath,
              fromOutputRelPath,
              docRelDir,
            });
          }
        }
      }

      // 8. Inline style="..." attribute (case-insensitive URL() detection)
      const inlineStyle = getAttr(node, 'style');
      if (inlineStyle && /url\(/i.test(inlineStyle)) {
        const rewrittenStyle = await this.rewriteCssText(inlineStyle, {
          sourceFile: doc.relPath,
          fromOutputRelPath,
          docRelDir,
        });
        setAttr(node, 'style', rewrittenStyle);
      }
    }
  }

  async _rewriteImportMapUrl(rawUrl, { sourceFile, docRelDir, fromOutputRelPath, rewrittenByRawUrl }) {
    if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
      throw new BuildError(
        `Invalid import map URL (${JSON.stringify(rawUrl)}) in "${sourceFile}".`,
        {
          stage: 'assets',
          path: sourceFile,
          target: String(rawUrl ?? ''),
          hint: 'Every import map target must be a non-empty local script URL string.',
        },
      );
    }

    const trimmed = rawUrl.trim();
    if (/^data:/i.test(trimmed)) {
      return trimmed;
    }

    if (rewrittenByRawUrl.has(trimmed)) {
      return rewrittenByRawUrl.get(trimmed);
    }

    if (hasDisallowedBackendPath(trimmed)) {
      throw new BuildError(
        `Forbidden WordPress backend endpoint "${trimmed}" in <script type="importmap"> of "${sourceFile}".`,
        {
          stage: 'validate',
          path: sourceFile,
          target: trimmed,
          hint: 'Static builds cannot map import map entries to WordPress backend endpoints.',
        },
      );
    }

    if (EXTERNAL_HTTP_RE.test(trimmed) && !isSameOriginUrl(trimmed, this.playgroundOrigin)) {
      const isLoopback = LOOPBACK_URL_RE.test(trimmed);
      throw new BuildError(
        isLoopback
          ? `Leaked local session URL "${trimmed}" in <script type="importmap"> of "${sourceFile}".`
          : `External runtime dependency "${trimmed}" in <script type="importmap"> of "${sourceFile}".`,
        {
          stage: 'validate',
          path: sourceFile,
          target: trimmed,
          hint: isLoopback
            ? 'Replace hardcoded localhost/127.0.0.1 import map URLs with local bundled script modules.'
            : 'Bundle all ES script modules locally instead of mapping external origins in import maps.',
        },
      );
    }

    const { pathPart } = splitUrlParts(trimmed);
    if (pathPart.endsWith('/')) {
      throw new BuildError(
        `Unsupported directory-prefix import map target "${trimmed}" in "${sourceFile}".`,
        {
          stage: 'assets',
          path: sourceFile,
          target: trimmed,
          hint: 'Map explicit local module files in <script type="importmap"> so Gutendocs can bundle them.',
        },
      );
    }

    const assetRel = await this.collectStaticAsset(trimmed, {
      sourceFile,
      docRelDir,
    });
    const rewritten = formatImportMapRelativeUrl(fromOutputRelPath, assetRel);
    rewrittenByRawUrl.set(trimmed, rewritten);
    return rewritten;
  }

  async _rewriteImportMapSpecifierKey(specifierKey, { sourceFile, docRelDir, fromOutputRelPath, rewrittenByRawUrl }) {
    if (LEAKED_SESSION_TOKEN_RE.test(specifierKey)) {
      throw new BuildError(
        `Leaked Gutendocs session token in import map specifier "${specifierKey}" of "${sourceFile}".`,
        {
          stage: 'validate',
          path: sourceFile,
          target: specifierKey,
          hint: 'Remove Gutendocs session tokens from <script type="importmap">.',
        },
      );
    }
    if (isSameOriginUrl(specifierKey, this.playgroundOrigin)) {
      return this._rewriteImportMapUrl(specifierKey, {
        sourceFile,
        docRelDir,
        fromOutputRelPath,
        rewrittenByRawUrl,
      });
    }
    if (LOOPBACK_URL_RE.test(specifierKey)) {
      throw new BuildError(
        `Leaked local session URL "${specifierKey}" in <script type="importmap"> of "${sourceFile}".`,
        {
          stage: 'validate',
          path: sourceFile,
          target: specifierKey,
          hint: 'Replace hardcoded localhost/127.0.0.1 URLs in import maps with relative local paths.',
        },
      );
    }
    return specifierKey;
  }

  async _rewriteImportMapScopeKey(rawScopeKey, { doc, docRelDir, fromOutputRelPath, rewrittenByRawUrl }) {
    const sourceFile = doc.relPath;
    const trimmed = String(rawScopeKey ?? '').trim();
    if (!trimmed) {
      throw new BuildError(`Empty scope key in <script type="importmap"> of "${sourceFile}".`, {
        stage: 'assets',
        path: sourceFile,
        target: rawScopeKey,
        hint: 'Provide a valid local route or module URL as an import map scope key.',
      });
    }

    if (hasDisallowedBackendPath(trimmed)) {
      throw new BuildError(
        `Forbidden WordPress backend endpoint "${trimmed}" in <script type="importmap"> scope of "${sourceFile}".`,
        {
          stage: 'validate',
          path: sourceFile,
          target: trimmed,
          hint: 'Remove WordPress backend endpoints from <script type="importmap"> scopes.',
        },
      );
    }

    if (EXTERNAL_HTTP_RE.test(trimmed) && !isSameOriginUrl(trimmed, this.playgroundOrigin)) {
      const isLoopback = LOOPBACK_URL_RE.test(trimmed);
      throw new BuildError(
        isLoopback
          ? `Leaked local session URL "${trimmed}" in <script type="importmap"> scope of "${sourceFile}".`
          : `External runtime dependency "${trimmed}" in <script type="importmap"> scope of "${sourceFile}".`,
        {
          stage: 'validate',
          path: sourceFile,
          target: trimmed,
          hint: 'Import map scopes must reference local bundled assets or published document routes.',
        },
      );
    }

    const { pathPart } = splitUrlParts(trimmed);
    if (!pathPart.endsWith('/')) {
      return this._rewriteImportMapUrl(trimmed, {
        sourceFile,
        docRelDir,
        fromOutputRelPath,
        rewrittenByRawUrl,
      });
    }

    let pathname = null;
    if (isSameOriginUrl(trimmed, this.playgroundOrigin)) {
      pathname = new URL(trimmed).pathname;
    } else if (pathPart.startsWith('/')) {
      pathname = path.posix.normalize(pathPart);
    } else {
      const pageDir = path.posix.dirname(fromOutputRelPath);
      pathname = path.posix.normalize(path.posix.join('/', pageDir === '.' ? '' : pageDir, pathPart));
    }

    if (hasDisallowedBackendPath(pathname)) {
      throw new BuildError(
        `Forbidden WordPress backend endpoint "${trimmed}" in <script type="importmap"> scope of "${sourceFile}".`,
        {
          stage: 'validate',
          path: sourceFile,
          target: trimmed,
          hint: 'Remove WordPress backend endpoints from <script type="importmap"> scopes.',
        },
      );
    }

    const normRoute = normalizeRoute(pathname);
    if (this.docByRoute.has(normRoute) || this.aliasRoutes.has(normRoute)) {
      const pageRel = relativePageHref(fromOutputRelPath, normRoute);
      const withPrefix =
        pageRel.startsWith('./') || pageRel.startsWith('../') ? pageRel : `./${pageRel}`;
      return withPrefix.endsWith('/') ? withPrefix : `${withPrefix}/`;
    }

    if (
      pathname.startsWith('/wp-content/') ||
      pathname.startsWith('/wp-includes/') ||
      pathname === '/assets/' ||
      pathname.startsWith('/assets/')
    ) {
      return `${siteRootRelativePath(fromOutputRelPath)}assets/`;
    }

    throw new BuildError(
      `Unresolved import map scope "${trimmed}" in "${sourceFile}".`,
      {
        stage: 'validate',
        path: sourceFile,
        target: trimmed,
        hint: 'Import map scopes must point to a published document route or local bundled asset path.',
      },
    );
  }

  async _rewriteImportMapScript(node, { doc, docRelDir, fromOutputRelPath }) {
    const sourceFile = doc.relPath;
    const rawJson = getTextContent(node).trim();
    if (!rawJson) {
      throw new BuildError(`Empty <script type="importmap"> in "${sourceFile}".`, {
        stage: 'assets',
        path: sourceFile,
        target: '<script type="importmap">',
        hint: 'Provide valid JSON inside <script type="importmap">.',
      });
    }

    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch (err) {
      throw new BuildError(
        `Malformed JSON in <script type="importmap"> of "${sourceFile}": ${err.message}`,
        {
          stage: 'assets',
          path: sourceFile,
          target: '<script type="importmap">',
          hint: 'Fix the JSON syntax emitted in <script type="importmap">.',
          cause: err,
        },
      );
    }

    if (!isPlainObject(parsed)) {
      throw new BuildError(
        `Invalid <script type="importmap"> root value in "${sourceFile}": expected a JSON object.`,
        {
          stage: 'assets',
          path: sourceFile,
          target: '<script type="importmap">',
          hint: 'Ensure <script type="importmap"> contains a JSON object with "imports", "scopes", or "integrity".',
        },
      );
    }

    const rewritten = {};
    const rewrittenByRawUrl = new Map();

    if (Object.prototype.hasOwnProperty.call(parsed, 'imports')) {
      if (!isPlainObject(parsed.imports)) {
        throw new BuildError(
          `Invalid "imports" field in <script type="importmap"> of "${sourceFile}": expected an object.`,
          {
            stage: 'assets',
            path: sourceFile,
            target: 'importmap.imports',
            hint: 'Ensure "imports" maps module specifiers to local script URLs.',
          },
        );
      }
      const nextImports = Object.create(null);
      for (const [specifier, targetUrl] of Object.entries(parsed.imports)) {
        const nextSpecifier = await this._rewriteImportMapSpecifierKey(specifier, {
          sourceFile,
          docRelDir,
          fromOutputRelPath,
          rewrittenByRawUrl,
        });
        nextImports[nextSpecifier] = await this._rewriteImportMapUrl(targetUrl, {
          sourceFile,
          docRelDir,
          fromOutputRelPath,
          rewrittenByRawUrl,
        });
      }
      rewritten.imports = nextImports;
    }

    if (Object.prototype.hasOwnProperty.call(parsed, 'scopes')) {
      if (!isPlainObject(parsed.scopes)) {
        throw new BuildError(
          `Invalid "scopes" field in <script type="importmap"> of "${sourceFile}": expected an object.`,
          {
            stage: 'assets',
            path: sourceFile,
            target: 'importmap.scopes',
            hint: 'Ensure "scopes" maps scope URLs to specifier-to-URL objects.',
          },
        );
      }
      const nextScopes = Object.create(null);
      for (const [scopeKey, scopeMap] of Object.entries(parsed.scopes)) {
        if (!isPlainObject(scopeMap)) {
          throw new BuildError(
            `Invalid scope entry "${scopeKey}" in <script type="importmap"> of "${sourceFile}": expected an object.`,
            {
              stage: 'assets',
              path: sourceFile,
              target: scopeKey,
              hint: 'Each import map scope must map module specifiers to local script URLs.',
            },
          );
        }
        const nextScopeKey = await this._rewriteImportMapScopeKey(scopeKey, {
          doc,
          docRelDir,
          fromOutputRelPath,
          rewrittenByRawUrl,
        });
        const targetScopeObj = Object.prototype.hasOwnProperty.call(nextScopes, nextScopeKey)
          ? nextScopes[nextScopeKey]
          : Object.create(null);
        for (const [specifier, targetUrl] of Object.entries(scopeMap)) {
          const nextSpecifier = await this._rewriteImportMapSpecifierKey(specifier, {
            sourceFile,
            docRelDir,
            fromOutputRelPath,
            rewrittenByRawUrl,
          });
          const nextUrl = await this._rewriteImportMapUrl(targetUrl, {
            sourceFile,
            docRelDir,
            fromOutputRelPath,
            rewrittenByRawUrl,
          });
          if (
            Object.prototype.hasOwnProperty.call(targetScopeObj, nextSpecifier) &&
            targetScopeObj[nextSpecifier] !== nextUrl
          ) {
            throw new BuildError(
              `Conflicting import map scope entry "${nextSpecifier}" under "${nextScopeKey}" in "${sourceFile}".`,
              {
                stage: 'assets',
                path: sourceFile,
                target: nextSpecifier,
                hint: 'Use distinct file-level scope URLs when mapping the same specifier to different assets.',
              },
            );
          }
          targetScopeObj[nextSpecifier] = nextUrl;
        }
        nextScopes[nextScopeKey] = targetScopeObj;
      }
      rewritten.scopes = nextScopes;
    }

    if (Object.prototype.hasOwnProperty.call(parsed, 'integrity')) {
      if (!isPlainObject(parsed.integrity)) {
        throw new BuildError(
          `Invalid "integrity" field in <script type="importmap"> of "${sourceFile}": expected an object.`,
          {
            stage: 'assets',
            path: sourceFile,
            target: 'importmap.integrity',
            hint: 'Ensure "integrity" maps local module URLs to SRI hash strings.',
          },
        );
      }
      const nextIntegrity = Object.create(null);
      for (const [rawKey, rawHash] of Object.entries(parsed.integrity)) {
        if (typeof rawHash !== 'string' || rawHash.trim().length === 0) {
          throw new BuildError(
            `Invalid integrity hash for "${rawKey}" in <script type="importmap"> of "${sourceFile}".`,
            {
              stage: 'assets',
              path: sourceFile,
              target: rawKey,
              hint: 'Provide a non-empty Subresource Integrity hash string.',
            },
          );
        }
        const nextKey = await this._rewriteImportMapUrl(rawKey, {
          sourceFile,
          docRelDir,
          fromOutputRelPath,
          rewrittenByRawUrl,
        });
        nextIntegrity[nextKey] = rawHash;
      }
      rewritten.integrity = nextIntegrity;
    }

    // Only emit standard import map top-level keys (imports, scopes, integrity).
    const serializedJson = JSON.stringify(rewritten).replace(/</g, '\\u003c');
    node.childNodes = [
      {
        nodeName: '#text',
        value: serializedJson,
        parentNode: node,
      },
    ];
  }

  async _rewriteSrcset(srcset, { sourceFile, docRelDir, fromOutputRelPath }) {
    const candidates = parseSrcset(srcset);
    const out = [];
    for (const candidate of candidates) {
      if (/^data:/i.test(candidate.url)) {
        out.push(candidate.descriptor ? `${candidate.url} ${candidate.descriptor}` : candidate.url);
        continue;
      }
      const assetRel = await this.collectStaticAsset(candidate.url, {
        sourceFile,
        docRelDir,
      });
      const relHref = relativeFileHref(fromOutputRelPath, assetRel);
      out.push(candidate.descriptor ? `${relHref} ${candidate.descriptor}` : relHref);
    }
    return out.join(', ');
  }

  /**
   * Defense-in-depth post-rewrite validation on the final HTML DOM and serialized HTML string.
   * Rejects leaked Playground/session/localhost URLs, wp-admin chrome, backend endpoints,
   * external runtime dependencies, and unresolved `.md` links.
   *
   * @param {any} document parse5 Document
   * @param {string} serializedHtml
   * @param {{ doc: object }} context
   */
  validateFinalPage(document, serializedHtml, { doc }) {
    const sourceFile = doc.relPath;
    const attrNames = ['href', 'src', 'action', 'formaction', 'poster', 'data'];

    // Single pass: reject wp-admin chrome and validate every URL-bearing attribute in the final DOM
    walkElements(document, (node) => {
      if (
        getAttr(node, 'id') === 'wpadminbar' ||
        (node.tagName === 'body' && (getAttr(node, 'class') ?? '').split(/\s+/).includes('admin-bar'))
      ) {
        throw new BuildError(
          `WordPress admin chrome detected in rendered output for "${sourceFile}".`,
          {
            stage: 'validate',
            path: sourceFile,
            target: '#wpadminbar',
            hint: 'Ensure build requests are strictly anonymous with no logged-in WordPress session.',
          },
        );
      }

      const tag = node.tagName;

      for (const attrName of attrNames) {
        const val = getAttr(node, attrName);
        if (!val) continue;
        const trimmed = val.trim();
        if (!trimmed || trimmed.startsWith('#') || /^data:/i.test(trimmed)) continue;

        const isSameOrigin = isSameOriginUrl(trimmed, this.playgroundOrigin);
        const isLoopback = LOOPBACK_URL_RE.test(trimmed);
        const isExternal = EXTERNAL_HTTP_RE.test(trimmed) && !isSameOrigin && !isLoopback;

        if (isSameOrigin || isLoopback) {
          throw new BuildError(
            `Leaked local Playground/session URL "${trimmed}" in "${sourceFile}".`,
            {
              stage: 'validate',
              path: sourceFile,
              target: trimmed,
              hint: 'All internal URLs must be rewritten to portable relative paths.',
            },
          );
        }

        if (LEAKED_SESSION_TOKEN_RE.test(trimmed)) {
          throw new BuildError(
            `Leaked Gutendocs session token in "${trimmed}" in "${sourceFile}".`,
            {
              stage: 'validate',
              path: sourceFile,
              target: trimmed,
              hint: 'Static output must never contain Gutendocs edit session tokens or internal auth endpoints.',
            },
          );
        }

        const relTokens =
          tag === 'link'
            ? (getAttr(node, 'rel') ?? '')
                .toLowerCase()
                .trim()
                .split(/\s+/)
                .filter(Boolean)
            : [];
        const isManagedHeadLink =
          tag === 'link' &&
          attrName === 'href' &&
          (relTokens.includes('canonical') ||
            (relTokens.includes('alternate') &&
              (getAttr(node, 'type') ?? '').toLowerCase().trim() === 'application/rss+xml'));
        const isAllowedSiteUrlLink =
          isManagedHeadLink && isConfiguredSiteUrl(trimmed, this.config?.siteUrl);
        const isAllowedExternalProfileLink =
          tag === 'link' &&
          attrName === 'href' &&
          isExternal &&
          relTokens.length === 1 &&
          relTokens[0] === 'profile';

        // Only reject backend endpoints on non-external URLs (or managed siteUrl links) so external
        // hyperlinks like https://example.com/wp-json/ stay valid.
        if ((!isExternal || isAllowedSiteUrlLink) && hasDisallowedBackendEndpoint(trimmed)) {
          throw new BuildError(
            `Forbidden WordPress backend endpoint "${trimmed}" in "${sourceFile}".`,
            {
              stage: 'validate',
              path: sourceFile,
              target: trimmed,
              hint: 'Remove references to /wp-admin, /wp-json, ?rest_route=, admin-ajax.php, wp-comments-post.php, xmlrpc.php, or wp-login.php.',
            },
          );
        }

        // External runtime dependencies are forbidden on non-hyperlink tags (except managed siteUrl head links
        // and exact external rel="profile" metadata links such as https://gmpg.org/xfn/11).
        const isHyperlink = (tag === 'a' || tag === 'area') && attrName === 'href';
        if (!isHyperlink && !isAllowedSiteUrlLink && !isAllowedExternalProfileLink && isExternal) {
          throw new BuildError(
            `External runtime dependency "${trimmed}" on <${tag}> in "${sourceFile}".`,
            {
              stage: 'validate',
              path: sourceFile,
              target: trimmed,
              hint: 'Bundle all scripts, stylesheets, images, and media locally.',
            },
          );
        }

        // Unresolved .md internal link left in <a href>
        if (isHyperlink && !isExternal) {
          const { pathPart } = splitUrlParts(trimmed);
          if (pathPart.toLowerCase().endsWith('.md')) {
            throw new BuildError(
              `Unresolved Markdown link "${trimmed}" remained in "${sourceFile}".`,
              {
                stage: 'validate',
                path: sourceFile,
                target: trimmed,
                hint: 'Ensure all internal .md links resolve to published documents.',
              },
            );
          }
        }
      }

      // Validate managed URL-bearing <meta> content attributes (og:url, og:image, twitter:image)
      if (tag === 'meta') {
        const metaProp = (getAttr(node, 'property') ?? '').toLowerCase().trim();
        const metaName = (getAttr(node, 'name') ?? '').toLowerCase().trim();
        const contentVal = (getAttr(node, 'content') ?? '').trim();
        const isManagedUrlMeta =
          metaProp === 'og:url' ||
          metaProp === 'og:image' ||
          metaName === 'twitter:image' ||
          metaProp === 'twitter:image';
        if (isManagedUrlMeta && contentVal) {
          if (isSameOriginUrl(contentVal, this.playgroundOrigin) || LOOPBACK_URL_RE.test(contentVal)) {
            throw new BuildError(
              `Leaked local Playground/session URL "${contentVal}" in "${sourceFile}".`,
              {
                stage: 'validate',
                path: sourceFile,
                target: contentVal,
                hint: 'Canonical and social metadata must use the configured siteUrl and never local session origins.',
              },
            );
          }
          if (LEAKED_SESSION_TOKEN_RE.test(contentVal)) {
            throw new BuildError(
              `Leaked Gutendocs session token in "${contentVal}" in "${sourceFile}".`,
              {
                stage: 'validate',
                path: sourceFile,
                target: contentVal,
                hint: 'Static output must never contain Gutendocs edit session tokens or internal auth endpoints.',
              },
            );
          }
          if (hasDisallowedBackendEndpoint(contentVal)) {
            throw new BuildError(
              `Forbidden WordPress backend endpoint "${contentVal}" in "${sourceFile}".`,
              {
                stage: 'validate',
                path: sourceFile,
                target: contentVal,
                hint: 'Remove references to /wp-admin, /wp-json, ?rest_route=, admin-ajax.php, wp-comments-post.php, xmlrpc.php, or wp-login.php.',
              },
            );
          }
          if (EXTERNAL_HTTP_RE.test(contentVal) && !isConfiguredSiteUrl(contentVal, this.config?.siteUrl)) {
            throw new BuildError(
              `Unconfigured external metadata URL "${contentVal}" on <meta> in "${sourceFile}".`,
              {
                stage: 'validate',
                path: sourceFile,
                target: contentVal,
                hint: 'Social metadata URLs must originate from the configured siteUrl.',
              },
            );
          }
        }
      }

      // Validate inline style="..." CSS references (defense in depth against URL() / external / loopback)
      const inlineStyleAttr = getAttr(node, 'style');
      if (inlineStyleAttr && /url\(/i.test(inlineStyleAttr)) {
        for (const ref of scanCssReferences(inlineStyleAttr)) {
          const cssUrl = ref.rawUrl;
          if (!cssUrl || cssUrl.startsWith('#') || /^data:/i.test(cssUrl)) continue;
          if (
            isSameOriginUrl(cssUrl, this.playgroundOrigin) ||
            LOOPBACK_URL_RE.test(cssUrl) ||
            EXTERNAL_HTTP_RE.test(cssUrl) ||
            hasDisallowedBackendPath(cssUrl)
          ) {
            throw new BuildError(
              `Forbidden CSS reference "${cssUrl}" in inline style attribute of "${sourceFile}".`,
              {
                stage: 'validate',
                path: sourceFile,
                target: cssUrl,
                hint: 'All CSS url() references must point to local bundled static assets.',
              },
            );
          }
        }
      }

      // Also check srcset candidates
      const srcset = getAttr(node, 'srcset');
      if (srcset) {
        for (const candidate of parseSrcset(srcset)) {
          if (
            isSameOriginUrl(candidate.url, this.playgroundOrigin) ||
            LOOPBACK_URL_RE.test(candidate.url) ||
            EXTERNAL_HTTP_RE.test(candidate.url) ||
            hasDisallowedBackendPath(candidate.url)
          ) {
            throw new BuildError(
              `Invalid srcset URL "${candidate.url}" in "${sourceFile}".`,
              {
                stage: 'validate',
                path: sourceFile,
                target: candidate.url,
                hint: 'Responsive image candidates must be relative local static assets.',
              },
            );
          }
        }
      }

      // Check inline <script> / <style> text for leaked playgroundOrigin, session secrets, or disallowed CSS URLs
      if ((tag === 'script' || tag === 'style') && !hasAttr(node, 'src')) {
        const text = getTextContent(node);
        if (this.playgroundOrigin && text.includes(this.playgroundOrigin)) {
          throw new BuildError(
            `Leaked Playground session origin "${this.playgroundOrigin}" inside <${tag}> in "${sourceFile}".`,
            {
              stage: 'validate',
              path: sourceFile,
              target: this.playgroundOrigin,
              hint: 'Remove hardcoded Playground session URLs from inline scripts or styles.',
            },
          );
        }
        if (LEAKED_SESSION_TOKEN_RE.test(text)) {
          throw new BuildError(
            `Leaked Gutendocs session token reference inside <${tag}> in "${sourceFile}".`,
            {
              stage: 'validate',
              path: sourceFile,
              target: '<inline>',
              hint: 'Static output must never contain Gutendocs edit session tokens or internal endpoints.',
            },
          );
        }
        if (tag === 'script' && (getAttr(node, 'type') ?? '').trim().toLowerCase() === 'importmap') {
          let parsedMap;
          try {
            parsedMap = JSON.parse(text);
          } catch (err) {
            throw new BuildError(
              `Malformed JSON in <script type="importmap"> of "${sourceFile}": ${err.message}`,
              {
                stage: 'validate',
                path: sourceFile,
                target: '<script type="importmap">',
                hint: 'Fix the JSON syntax inside <script type="importmap">.',
                cause: err,
              },
            );
          }
          if (!isPlainObject(parsedMap)) {
            throw new BuildError(
              `Invalid <script type="importmap"> root value in "${sourceFile}": expected a JSON object.`,
              {
                stage: 'validate',
                path: sourceFile,
                target: '<script type="importmap">',
              },
            );
          }
          const validateImportMapEntryUrl = (rawVal) => {
            if (typeof rawVal !== 'string' || rawVal.trim().length === 0) {
              throw new BuildError(
                `Invalid import map URL "${String(rawVal ?? '')}" in "${sourceFile}".`,
                { stage: 'validate', path: sourceFile, target: String(rawVal ?? '') },
              );
            }
            const trimmedVal = rawVal.trim();
            if (/^data:/i.test(trimmedVal)) return;
            if (isSameOriginUrl(trimmedVal, this.playgroundOrigin) || LOOPBACK_URL_RE.test(trimmedVal)) {
              throw new BuildError(
                `Leaked local Playground/session URL "${trimmedVal}" in <script type="importmap"> of "${sourceFile}".`,
                { stage: 'validate', path: sourceFile, target: trimmedVal },
              );
            }
            if (LEAKED_SESSION_TOKEN_RE.test(trimmedVal)) {
              throw new BuildError(
                `Leaked Gutendocs session token in <script type="importmap"> of "${sourceFile}".`,
                { stage: 'validate', path: sourceFile, target: trimmedVal },
              );
            }
            if (EXTERNAL_HTTP_RE.test(trimmedVal)) {
              throw new BuildError(
                `External runtime dependency "${trimmedVal}" in <script type="importmap"> of "${sourceFile}".`,
                { stage: 'validate', path: sourceFile, target: trimmedVal },
              );
            }
            if (hasDisallowedBackendEndpoint(trimmedVal)) {
              throw new BuildError(
                `Forbidden WordPress backend endpoint "${trimmedVal}" in <script type="importmap"> of "${sourceFile}".`,
                { stage: 'validate', path: sourceFile, target: trimmedVal },
              );
            }
            if (!trimmedVal.startsWith('./') && !trimmedVal.startsWith('../')) {
              throw new BuildError(
                `Invalid relative import map URL "${trimmedVal}" in "${sourceFile}": must start with "./" or "../".`,
                {
                  stage: 'validate',
                  path: sourceFile,
                  target: trimmedVal,
                  hint: 'Browsers require relative import map URLs to begin with "./" or "../".',
                },
              );
            }
          };
          if (Object.prototype.hasOwnProperty.call(parsedMap, 'imports')) {
            if (!isPlainObject(parsedMap.imports)) {
              throw new BuildError(
                `Invalid "imports" field in <script type="importmap"> of "${sourceFile}": expected an object.`,
                { stage: 'validate', path: sourceFile, target: 'importmap.imports' },
              );
            }
            for (const targetUrl of Object.values(parsedMap.imports)) {
              validateImportMapEntryUrl(targetUrl);
            }
          }
          if (Object.prototype.hasOwnProperty.call(parsedMap, 'scopes')) {
            if (!isPlainObject(parsedMap.scopes)) {
              throw new BuildError(
                `Invalid "scopes" field in <script type="importmap"> of "${sourceFile}": expected an object.`,
                { stage: 'validate', path: sourceFile, target: 'importmap.scopes' },
              );
            }
            for (const [scopeKey, scopeMap] of Object.entries(parsedMap.scopes)) {
              validateImportMapEntryUrl(scopeKey);
              if (!isPlainObject(scopeMap)) {
                throw new BuildError(
                  `Invalid scope entry "${scopeKey}" in <script type="importmap"> of "${sourceFile}": expected an object.`,
                  { stage: 'validate', path: sourceFile, target: scopeKey },
                );
              }
              for (const targetUrl of Object.values(scopeMap)) {
                validateImportMapEntryUrl(targetUrl);
              }
            }
          }
          if (Object.prototype.hasOwnProperty.call(parsedMap, 'integrity')) {
            if (!isPlainObject(parsedMap.integrity)) {
              throw new BuildError(
                `Invalid "integrity" field in <script type="importmap"> of "${sourceFile}": expected an object.`,
                { stage: 'validate', path: sourceFile, target: 'importmap.integrity' },
              );
            }
            for (const [integrityKey, integrityHash] of Object.entries(parsedMap.integrity)) {
              validateImportMapEntryUrl(integrityKey);
              if (typeof integrityHash !== 'string' || integrityHash.trim().length === 0) {
                throw new BuildError(
                  `Invalid integrity hash for "${integrityKey}" in <script type="importmap"> of "${sourceFile}".`,
                  { stage: 'validate', path: sourceFile, target: integrityKey },
                );
              }
            }
          }
        }
        if (tag === 'style') {
          for (const ref of scanCssReferences(text)) {
            const cssUrl = ref.rawUrl;
            if (!cssUrl || cssUrl.startsWith('#') || /^data:/i.test(cssUrl)) continue;
            if (
              isSameOriginUrl(cssUrl, this.playgroundOrigin) ||
              LOOPBACK_URL_RE.test(cssUrl) ||
              EXTERNAL_HTTP_RE.test(cssUrl) ||
              hasDisallowedBackendPath(cssUrl)
            ) {
              throw new BuildError(
                `Forbidden CSS reference "${cssUrl}" inside <style> of "${sourceFile}".`,
                {
                  stage: 'validate',
                  path: sourceFile,
                  target: cssUrl,
                  hint: 'All CSS url() and @import references must resolve to local bundled static assets.',
                },
              );
            }
          }
        }
      }
    });

    // 3. Final raw-HTML guard against leaked Playground origin or session markers
    if (this.playgroundOrigin && serializedHtml.includes(this.playgroundOrigin)) {
      throw new BuildError(
        `Leaked Playground origin "${this.playgroundOrigin}" found in rendered HTML of "${sourceFile}".`,
        {
          stage: 'validate',
          path: sourceFile,
          target: this.playgroundOrigin,
          hint: 'Inspect theme/plugin output for hardcoded site URLs.',
        },
      );
    }
    if (LEAKED_SESSION_TOKEN_RE.test(serializedHtml)) {
      throw new BuildError(
        `Leaked Gutendocs session identifier found in rendered HTML of "${sourceFile}".`,
        {
          stage: 'validate',
          path: sourceFile,
          target: 'session-token',
          hint: 'Static output must never reference edit gateway cookies or internal auth endpoints.',
        },
      );
    }
  }
}
