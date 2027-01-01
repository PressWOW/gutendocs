import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import * as parse5 from 'parse5';
import { discoverBlocks, parseBlockRegistryError } from '../blocks/index.js';
import {
  ConfigError,
  extractConfigAssets,
  findForbiddenArtifactReason,
  getReservedOutputPaths,
  joinSiteUrl,
  resolveContainedRegularFile,
  stripSiteUrlPrefix,
} from '../config/index.js';
import { validateAliases } from './aliases.js';
import { isValidRelativeMarkdownRef } from './blocks.js';
import { createDiagnostic, DIAGNOSTIC_CODES, sortDiagnostics } from './diagnostics.js';
import { scanProjectDocuments } from './discovery.js';
import { extractHeadingsFromMarkdown } from './headings.js';
import { compareUtf8Bytes } from './ids.js';
import { extractMetadataAssets, metadataLocation } from './metadata.js';
import { parseMarkdown } from './markdown.js';
import { validateLocalImagePathSyntax } from './registry.js';
import { parseDocument, serializeDocument } from './index.js';

const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const EXTERNAL_SCHEMES = new Set(['http:', 'https:', 'mailto:', 'tel:', 'sms:']);
const SKIP_HTML_TAGS = new Set(['pre', 'code', 'script', 'style', 'textarea']);
const SKIP_CODE_BLOCKS = new Set(['core/code', 'core/preformatted', 'core/verse', 'gutendocs/code']);
const MEDIA_BLOCK_NAMES = new Set([
  'core/image', 'core/cover', 'core/video', 'core/audio', 'core/media-text',
  'core/gallery', 'core/file', 'core/playlist', 'core/playlist-track',
]);
const PLAYLIST_BLOCK_NAMES = new Set(['core/playlist', 'core/playlist-track']);
const MEDIA_ATTR_KEYS = new Set(['src', 'poster', 'mediaUrl', 'imageUrl', 'backgroundImage', 'iconUrl']);
const LINK_ATTR_KEYS = new Set(['href', 'url']);
const WP_ARCHIVE_PAGINATION_QUERY_KEYS = new Set([
  'query-page', 'paged', 'page', 'cpage', 'm', 'cat', 'tag', 'author',
]);
const WP_QUERY_BLOCK_PAGE_RE = /^query-\d+-page$/;
const ARCHIVE_PAGINATION_FIX = 'Link to a published page or remove the archive/pagination control.';
const FORBIDDEN_EXTS = new Set(['.md', '.php', '.pem', '.key', '.p12', '.pfx']);
const ASSET_HINT_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.ico', '.pdf',
  '.zip', '.tar', '.gz', '.tgz', '.csv', '.json', '.xml', '.txt', '.mp4',
  '.webm', '.mov', '.mp3', '.ogg', '.wav', '.woff', '.woff2', '.ttf', '.otf',
  '.css', '.js', '.mjs', '.wasm', '.docx', '.xlsx', '.pptx',
]);
const BAD_PERCENT_RE = /%(?![0-9a-fA-F]{2})/;
const ENCODED_SEP_RE = /%2f|%5c/i;
const SKIP_TAG_OPEN_RE = /<(pre|code|script|style|textarea)\b[^>]*>/gi;
const SKIP_TAG_CLOSE_RE = /<\/(pre|code|script|style|textarea)\s*>/gi;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;

function buildLineStarts(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLineCol(lineStarts, offset) {
  const clamped = Math.max(0, offset);
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= clamped) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: clamped - lineStarts[lo] + 1 };
}

function findUnavailableArchiveQueryParam(query) {
  if (!query || query === '?') return null;
  const params = new URLSearchParams(query.startsWith('?') ? query.slice(1) : query);
  for (const key of params.keys()) {
    const lower = key.toLowerCase();
    if (WP_ARCHIVE_PAGINATION_QUERY_KEYS.has(lower) || WP_QUERY_BLOCK_PAGE_RE.test(lower)) {
      return key;
    }
  }
  return null;
}

function isNonMarkdownFileHref(rawUrl) {
  const { pathPart } = splitUrlParts(rawUrl);
  return pathPart.length > 0 && !/\.md$/i.test(pathPart);
}

function splitUrlParts(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim();
  const hashIdx = trimmed.indexOf('#');
  const beforeHash = hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx);
  const fragmentRaw = hashIdx === -1 ? null : trimmed.slice(hashIdx + 1);
  const queryIdx = beforeHash.indexOf('?');
  return {
    trimmed,
    pathPart: queryIdx === -1 ? beforeHash : beforeHash.slice(0, queryIdx),
    query: queryIdx === -1 ? '' : beforeHash.slice(queryIdx),
    fragmentRaw,
    hash: hashIdx === -1 ? '' : trimmed.slice(hashIdx),
  };
}

function resolveRealDocsRoot(docsRoot) {
  if (!docsRoot) return null;
  return existsSync(docsRoot) ? realpathSync(docsRoot) : path.resolve(docsRoot);
}

function normalizeRelativeToDocs(rawPath, fromRelDir) {
  const cleaned = String(rawPath ?? '').replace(/\\/g, '/');
  if (!cleaned || cleaned.includes('\0')) return { ok: false, reason: 'Empty or invalid asset path.' };
  const isRootRel = cleaned.startsWith('/');
  const segs = isRootRel
    ? []
    : fromRelDir && fromRelDir !== '.'
      ? fromRelDir.split('/').filter(Boolean)
      : [];
  for (const seg of (isRootRel ? cleaned.slice(1) : cleaned).split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (segs.length === 0) return { ok: false, reason: `Asset path "${rawPath}" escapes the docs directory.` };
      segs.pop();
    } else {
      segs.push(seg);
    }
  }
  const relDocsPath = segs.join('/');
  if (!relDocsPath) return { ok: false, reason: `Asset path "${rawPath}" resolves to the docs root directory.` };
  return { ok: true, relDocsPath };
}

function resolveDocsAssetPath(rawPath, fromRelDir, docsRoot, preResolvedDocsRoot = null, assetCache = null) {
  const norm = normalizeRelativeToDocs(rawPath, fromRelDir);
  if (!norm.ok) return { status: 'unsafe', reason: norm.reason, relDocsPath: null };
  const { relDocsPath } = norm;

  const forbidden = findForbiddenArtifactReason(relDocsPath);
  if (forbidden) return { status: 'unsafe', reason: forbidden, relDocsPath };
  if (!docsRoot) return { status: 'missing', reason: `Asset "${relDocsPath}" could not be located.`, relDocsPath };
  if (assetCache?.has(relDocsPath)) return assetCache.get(relDocsPath);

  const realDocsRoot = preResolvedDocsRoot ?? resolveRealDocsRoot(docsRoot);
  let res;
  try {
    const { absPath } = resolveContainedRegularFile(realDocsRoot, relDocsPath.split('/'), {
      label: `local asset "${relDocsPath}"`,
      target: relDocsPath,
      checkForbidden: true,
    });
    res = { status: 'ok', absPath, relDocsPath, record: { docsRelativePath: relDocsPath, absPath } };
  } catch (err) {
    const isMissing = err instanceof ConfigError && err.code === 'missing-asset';
    res = {
      status: isMissing ? 'missing' : 'unsafe',
      reason: err?.message ?? `Invalid asset "${relDocsPath}".`,
      relDocsPath,
    };
  }
  assetCache?.set(relDocsPath, res);
  return res;
}

/**
 * Parse an HTML `srcset` attribute into ordered `{ url, offset }` spans in JS string units.
 * Preserves commas inside `data:` or parameter URLs, whitespace/newlines, and `w`/`x` descriptors.
 */
export function parseSrcsetCandidates(value) {
  const results = [];
  const text = String(value ?? '');
  let i = 0;
  const len = text.length;

  while (i < len) {
    while (i < len && (text[i] === ',' || /\s/.test(text[i]))) i += 1;
    if (i >= len) break;

    const urlStart = i;
    while (i < len && !/\s/.test(text[i])) i += 1;
    let urlEnd = i;

    if (text[urlEnd - 1] === ',') {
      while (urlEnd > urlStart && text[urlEnd - 1] === ',') urlEnd -= 1;
      if (urlEnd > urlStart) results.push({ url: text.slice(urlStart, urlEnd), offset: urlStart });
      continue;
    }

    if (urlEnd > urlStart) results.push({ url: text.slice(urlStart, urlEnd), offset: urlStart });

    let parenDepth = 0;
    while (i < len) {
      const ch = text[i];
      if (ch === '(') parenDepth += 1;
      else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
      else if (ch === ',' && parenDepth === 0) {
        i += 1;
        break;
      }
      i += 1;
    }
  }
  return results;
}

function getAttrValueOffset(html, attrLoc) {
  if (!attrLoc) return 0;
  const rawAttr = html.slice(attrLoc.startOffset, attrLoc.endOffset);
  const eqIdx = rawAttr.indexOf('=');
  if (eqIdx === -1) return attrLoc.startOffset;
  let pos = eqIdx + 1;
  while (pos < rawAttr.length && /\s/.test(rawAttr[pos])) pos += 1;
  if (rawAttr[pos] === '"' || rawAttr[pos] === "'") pos += 1;
  return attrLoc.startOffset + pos;
}

function extractHtmlReferences(html, baseOffset, addRef, { treatAnchorAsMedia = false } = {}) {
  if (!html || !/(?:href|src|poster|data|srcset)\s*=/i.test(html)) return;
  const fragment = parse5.parseFragment(html, { sourceCodeLocationInfo: true });

  function walk(node) {
    if (!node || node.nodeName === '#comment') return;
    if (node.tagName && SKIP_HTML_TAGS.has(node.tagName.toLowerCase())) return;
    if (node.tagName && Array.isArray(node.attrs)) {
      const tag = node.tagName.toLowerCase();
      for (const attr of node.attrs) {
        const name = attr.name.toLowerCase();
        const valueOffset = baseOffset + getAttrValueOffset(html, node.sourceCodeLocation?.attrs?.[name]);

        if (name === 'href') {
          if (tag === 'base') continue;
          const isLinkAsset =
            tag === 'link' &&
            node.attrs.some(
              (a) =>
                a.name.toLowerCase() === 'rel' &&
                /\b(?:stylesheet|icon|preload|modulepreload|manifest|apple-touch-icon)\b/i.test(a.value),
            );
          const isFileAnchor = tag === 'a' && treatAnchorAsMedia && isNonMarkdownFileHref(attr.value);
          addRef({ rawTarget: attr.value, offset: valueOffset, isMedia: isLinkAsset || isFileAnchor, origin: 'html' });
        } else if (name === 'src' || name === 'poster' || (name === 'data' && tag === 'object')) {
          addRef({ rawTarget: attr.value, offset: valueOffset, isMedia: true, origin: 'html' });
        } else if (name === 'srcset') {
          for (const c of parseSrcsetCandidates(attr.value)) {
            addRef({ rawTarget: c.url, offset: valueOffset + c.offset, isMedia: true, origin: 'srcset' });
          }
        }
      }
    }
    if (Array.isArray(node.childNodes)) {
      for (const child of node.childNodes) walk(child);
    }
  }

  walk(fragment);
}

function extractMarkdownRegion(source, regionStart, regionEnd, addRef, mdNodes = null) {
  const region = source.slice(regionStart, regionEnd);
  if (!region.trim() || (!region.includes('[') && !region.includes('<'))) return;

  const hasDefs = region.includes(']:');
  let base = regionStart;
  let root = null;
  if (!hasDefs && Array.isArray(mdNodes) && mdNodes.length > 0 && mdNodes[0].ast?.position) {
    const candidateBase = mdNodes[0].start - mdNodes[0].ast.position.start.offset;
    if (mdNodes.every((n) => n.ast?.position && n.start - n.ast.position.start.offset === candidateBase)) {
      base = candidateBase;
      root = { type: 'root', children: mdNodes.map((n) => n.ast) };
    }
  }
  root ??= parseMarkdown(region);

  const defs = new Map();
  if (hasDefs) {
    const allDefs = [];
    const imageRefIds = new Set();
    const linkRefIds = new Set();
    function preScan(node) {
      if (!node || node.type === 'code' || node.type === 'inlineCode') return;
      if (node.type === 'definition') {
        allDefs.push(node);
        if (!defs.has(node.identifier)) defs.set(node.identifier, node);
      } else if (node.type === 'imageReference') imageRefIds.add(node.identifier);
      else if (node.type === 'linkReference') linkRefIds.add(node.identifier);
      if (Array.isArray(node.children)) for (const child of node.children) preScan(child);
    }
    preScan(root);
    for (const def of allDefs) {
      const startOff = def.position.start.offset;
      const slice = source.slice(base + startOff, base + def.position.end.offset);
      const relOff = def.url ? Math.max(0, slice.indexOf(def.url)) : 0;
      addRef({
        rawTarget: def.url,
        offset: base + startOff + relOff,
        isMedia: imageRefIds.has(def.identifier) && !linkRefIds.has(def.identifier),
        origin: 'definition',
      });
    }
  }

  function walk(node) {
    if (!node || node.type === 'code' || node.type === 'inlineCode' || node.type === 'definition') return;

    if (node.type === 'link' || node.type === 'image') {
      const startOff = node.position.start.offset;
      const slice = source.slice(base + startOff, base + node.position.end.offset);
      const closeIdx = slice.indexOf('](');
      const searchFrom = closeIdx >= 0 ? closeIdx + 2 : 0;
      const urlIdx = node.url ? slice.indexOf(node.url, searchFrom) : -1;
      addRef({
        rawTarget: node.url ?? '',
        offset: base + startOff + (urlIdx >= 0 ? urlIdx : searchFrom),
        isMedia: node.type === 'image',
        origin: node.type,
      });
    } else if (node.type === 'linkReference' || node.type === 'imageReference') {
      const def = defs.get(node.identifier);
      if (def) {
        addRef({
          rawTarget: def.url ?? '',
          offset: base + node.position.start.offset,
          isMedia: node.type === 'imageReference',
          origin: node.type,
        });
      }
    } else if (node.type === 'html') {
      const val = node.value ?? '';
      if (!/^\s*<!--[\s\S]*-->\s*$/.test(val)) {
        extractHtmlReferences(val, base + node.position.start.offset, addRef);
      }
    }

    if (Array.isArray(node.children)) {
      let skipDepth = 0;
      for (const child of node.children) {
        if (child.type === 'html') {
          const val = child.value ?? '';
          if (/^\s*<!--[\s\S]*-->\s*$/.test(val)) continue;
          const stripped = val.replace(HTML_COMMENT_RE, '');
          const opens = (stripped.match(SKIP_TAG_OPEN_RE) ?? []).length;
          const closes = (stripped.match(SKIP_TAG_CLOSE_RE) ?? []).length;
          if (skipDepth === 0 && (opens === 0 || closes >= opens)) walk(child);
          skipDepth = Math.max(0, skipDepth + opens - closes);
          continue;
        }
        if (skipDepth === 0) walk(child);
      }
    }
  }

  walk(root);
}

function extractBlockAttributes(node, source, addRef) {
  if (!node.attrs || SKIP_CODE_BLOCKS.has(node.name)) return;
  const openSlice = source.slice(node.start, node.openEnd);

  if (node.name === 'core/block' || (node.name === 'core/navigation' && node.attrs.ref !== undefined)) {
    const rawRef = node.attrs.ref;
    const encoded = rawRef !== undefined ? JSON.stringify(rawRef) : '';
    let relOff = encoded ? openSlice.indexOf(encoded) : -1;
    relOff = relOff >= 0 ? relOff + (typeof rawRef === 'string' ? 1 : 0) : Math.max(0, openSlice.indexOf('"ref"'));
    addRef({
      rawTarget: rawRef === undefined ? '' : String(rawRef),
      rawRefValue: rawRef,
      offset: node.start + relOff,
      isMedia: false,
      origin: node.name === 'core/block' ? 'pattern-ref' : 'navigation-ref',
    });
  }

  const isMediaBlock = MEDIA_BLOCK_NAMES.has(node.name);
  const isPlaylistBlock = PLAYLIST_BLOCK_NAMES.has(node.name);
  const isFileBlock = node.name === 'core/file';

  function visitAttrs(obj) {
    if (!obj || typeof obj !== 'object') return;
    if (Array.isArray(obj)) {
      for (const item of obj) visitAttrs(item);
      return;
    }
    for (const [key, val] of Object.entries(obj)) {
      if (typeof val === 'string') {
        const isPlaylistImage = isPlaylistBlock && key === 'image';
        const isMediaKey = MEDIA_ATTR_KEYS.has(key) || isPlaylistImage;
        if ((!isMediaKey && !LINK_ATTR_KEYS.has(key)) || val.trim().length === 0) continue;
        const isFileHrefMedia = isFileBlock && key === 'href' && isNonMarkdownFileHref(val);
        const encoded = JSON.stringify(val);
        let relOff = openSlice.indexOf(encoded);
        relOff = relOff >= 0 ? relOff + 1 : Math.max(0, openSlice.indexOf(`"${key}"`));
        addRef({
          rawTarget: val,
          offset: node.start + relOff,
          isMedia: isMediaKey || isFileHrefMedia || (key === 'url' && isMediaBlock),
          origin: 'block-attr',
        });
      } else if (val && typeof val === 'object') {
        visitAttrs(val);
      }
    }
  }

  visitAttrs(node.attrs);
}

function collectRawDocumentReferences(doc) {
  const source = doc.source ?? doc.parsedDocument?.source ?? '';
  const tree = doc.parsedDocument?.tree;
  const lineStarts = buildLineStarts(source);
  const rawRefs = [];
  const seenPos = new Set();

  function addRef({ rawTarget, rawRefValue = undefined, offset, line, column, isMedia = false, origin = 'markdown', metaField = null }) {
    const loc = Number.isInteger(line) && Number.isInteger(column)
      ? { line, column }
      : offsetToLineCol(lineStarts, offset ?? 0);
    const dedupeKey = `${loc.line}:${loc.column}:${origin}:${rawTarget}`;
    if (seenPos.has(dedupeKey)) return;
    seenPos.add(dedupeKey);
    rawRefs.push({ rawTarget: String(rawTarget ?? ''), rawRefValue, line: loc.line, column: loc.column, isMedia, origin, metaField });
  }

  const seenMetaFields = new Set();
  for (const asset of extractMetadataAssets(doc.parsedDocument ?? doc)) {
    seenMetaFields.add(asset.field);
    addRef({
      rawTarget: asset.rawPath,
      line: asset.line,
      column: asset.column,
      isMedia: true,
      origin: 'metadata',
      metaField: asset.field,
    });
  }

  for (const [field, val] of [['featuredImage', doc.metadata?.featuredImage], ['seo.image', doc.metadata?.seo?.image]]) {
    if (!seenMetaFields.has(field) && typeof val === 'string') {
      const loc = metadataLocation(doc, field);
      addRef({ rawTarget: val, line: loc.line, column: loc.column, isMedia: true, origin: 'metadata', metaField: field });
    }
  }

  if (tree) {
    function walkTree(node) {
      if (node.kind === 'block' || node.kind === 'directive') {
        extractBlockAttributes(node, source, addRef);
        if (SKIP_CODE_BLOCKS.has(node.name)) return;
      }
      if (node.single) {
        if (node.kind === 'directive') extractMarkdownRegion(source, node.start, node.end, addRef);
        return;
      }

      const children = node.children ?? [];
      let cursor = node.openEnd;

      if (node.kind !== 'block') {
        let mdRun = [];
        for (const child of children) {
          if (child.kind === 'markdown') {
            mdRun.push(child);
            continue;
          }
          if (child.start > cursor) extractMarkdownRegion(source, cursor, child.start, addRef, mdRun);
          mdRun = [];
          walkTree(child);
          cursor = child.end;
        }
        if (node.closeStart > cursor) extractMarkdownRegion(source, cursor, node.closeStart, addRef, mdRun);
        return;
      }

      const htmlRefOpts = { treatAnchorAsMedia: node.name === 'core/file' };
      for (let i = 0; i < children.length; i += 1) {
        const child = children[i];
        if (child.start > cursor) extractHtmlReferences(source.slice(cursor, child.start), cursor, addRef, htmlRefOpts);
        if (child.kind === 'markdown') {
          const slotStart = child.start;
          let slotEnd = child.end;
          const mdRun = [child];
          while (i + 1 < children.length && children[i + 1].kind === 'markdown') {
            i += 1;
            mdRun.push(children[i]);
            slotEnd = children[i].end;
          }
          extractMarkdownRegion(source, slotStart, slotEnd, addRef, mdRun);
          cursor = slotEnd;
        } else {
          walkTree(child);
          cursor = child.end;
        }
      }
      if (node.closeStart > cursor) extractHtmlReferences(source.slice(cursor, node.closeStart), cursor, addRef, htmlRefOpts);
    }

    walkTree(tree);
  }

  return rawRefs;
}

function resolveRoutePath(rawPath, currentRoute) {
  const isRootRel = rawPath.startsWith('/');
  const stack = isRootRel
    ? []
    : String(currentRoute ?? '/').replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);

  for (const seg of (isRootRel ? rawPath.slice(1) : rawPath).split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length === 0) return { escaped: true, route: null, rawNormalizedPath: null };
      stack.pop();
    } else {
      stack.push(seg);
    }
  }

  const rawNormalizedPath = stack.length === 0 ? '/' : `/${stack.join('/')}`;
  const routeStack = stack.at(-1)?.toLowerCase() === 'index.html' ? stack.slice(0, -1) : stack;
  return {
    escaped: false,
    route: routeStack.length === 0 ? '/' : `/${routeStack.join('/')}/`,
    rawNormalizedPath,
  };
}

function isDynamicGeneratedRoute(rawNormalizedPath, reservedPaths) {
  if (!rawNormalizedPath) return false;
  const lower = rawNormalizedPath.toLowerCase();
  if (
    lower.startsWith('/wp-content/') ||
    lower.startsWith('/wp-includes/') ||
    lower === '/pagefind' ||
    lower.startsWith('/pagefind/')
  ) {
    return true;
  }
  const stripped = lower.replace(/^\/+|\/+$/g, '');
  return reservedPaths.has(stripped) && stripped.includes('.');
}

const buildStaticFileSet = (config) =>
  new Set((Array.isArray(config?.staticFiles) ? config.staticFiles : []).filter((e) => typeof e === 'string' && e.length > 0));

function matchConfiguredStaticFile(decodedPath, rawNormalizedPath, staticFiles) {
  if (
    !staticFiles?.size ||
    !decodedPath ||
    decodedPath.endsWith('/') ||
    !rawNormalizedPath?.startsWith('/') ||
    rawNormalizedPath.indexOf('/', 1) !== -1
  ) {
    return null;
  }
  const name = rawNormalizedPath.slice(1);
  return staticFiles.has(name) ? name : null;
}

function parseTargetUrl(rawTarget, { siteUrl, isMedia = false }) {
  const invalid = (message, fix) => ({ kind: 'invalid', code: DIAGNOSTIC_CODES.INVALID_TARGET, message, fix });
  const trimmed = String(rawTarget ?? '').trim();
  if (!trimmed) return invalid('Empty link or asset target.', 'Provide a valid internal route, relative path, or external URL.');
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return invalid(`Invalid control character in target "${rawTarget}".`, 'Remove control characters from the target.');
  }

  let working = trimmed;
  let matchedSiteUrl = false;
  if (/^https?:\/\//i.test(trimmed)) {
    let stripped = null;
    try {
      stripped = stripSiteUrlPrefix(siteUrl, trimmed);
    } catch (err) {
      return invalid(
        err?.message ?? `Invalid same-site URL "${rawTarget}".`,
        'Use a clean normalized same-site URL without dot segments, backslashes, or encoded separators.',
      );
    }
    if (stripped === null) return { kind: 'external' };
    working = stripped;
    matchedSiteUrl = true;
  } else if (trimmed.startsWith('//')) {
    return { kind: 'external' };
  } else if (SCHEME_RE.test(trimmed)) {
    const scheme = SCHEME_RE.exec(trimmed)[0].toLowerCase();
    if (EXTERNAL_SCHEMES.has(scheme) || (scheme === 'data:' && isMedia)) return { kind: 'external' };
    return invalid(
      `Unsupported URL scheme "${scheme}" in "${rawTarget}".`,
      'Use an internal path or an allowed external scheme (http, https, mailto, tel, sms).',
    );
  }

  const { pathPart, query, fragmentRaw, hash } = splitUrlParts(working);
  const badEncoding =
    BAD_PERCENT_RE.test(pathPart) ||
    (fragmentRaw !== null && BAD_PERCENT_RE.test(fragmentRaw)) ||
    ENCODED_SEP_RE.test(pathPart) ||
    pathPart.includes('\\');
  if (badEncoding) {
    return invalid(
      `Invalid encoding or path separator in target "${rawTarget}".`,
      'Use valid UTF-8 URL encoding and forward slashes without encoded separators (%2f/%5c).',
    );
  }

  let decodedPath;
  let decodedFragment = null;
  try {
    decodedPath = decodeURIComponent(pathPart);
    if (fragmentRaw !== null) decodedFragment = decodeURIComponent(fragmentRaw);
  } catch {
    return invalid(`Malformed percent-encoding in target "${rawTarget}".`, 'Fix invalid "%" escape sequences in the target.');
  }
  return { kind: 'internal', decodedPath, decodedFragment, fragmentRaw, query, hash, matchedSiteUrl };
}

function classifyAndResolveReference({
  doc,
  raw,
  config,
  byPathLower,
  byRoute,
  aliasMap,
  reservedPaths,
  staticFiles,
  realDocsRoot,
  assetCache,
}) {
  const { rawTarget, rawRefValue, line, column, isMedia, origin, metaField } = raw;
  const docsRoot = config?.paths?.docs ?? null;
  const baseRef = {
    sourceKey: doc.key,
    file: doc.relPath,
    line,
    column,
    rawTarget,
    kind: isMedia ? 'asset' : 'url',
    resolvedTarget: null,
    fragment: null,
    viaAlias: null,
    _metaField: metaField,
  };
  const issueRef = (extra, code, message, fix, severity = 'error') => ({
    ref: { ...baseRef, ...extra, _issue: { severity, code, message, fix } },
  });

  if (origin === 'navigation-ref') {
    return issueRef(
      { kind: 'navigation-ref' },
      DIAGNOSTIC_CODES.INVALID_TARGET,
      `Database navigation reference ("ref": ${JSON.stringify(rawRefValue ?? rawTarget)}) is not allowed in Markdown files.`,
      'Inline the navigation block items instead of using a database "ref" attribute.',
    );
  }

  if (origin === 'pattern-ref') {
    if (typeof rawRefValue === 'number' || !isValidRelativeMarkdownRef(rawRefValue)) {
      const msg = typeof rawRefValue === 'number'
        ? `Synced pattern "ref" must be a relative .md file path, not numeric database ID ${rawRefValue}.`
        : `Invalid synced pattern "ref" (${JSON.stringify(rawRefValue ?? '')}): expected a relative .md file path.`;
      return issueRef(
        { kind: 'pattern' },
        DIAGNOSTIC_CODES.INVALID_TARGET,
        msg,
        'Point "ref" to a relative Markdown file under docs/patterns/, such as "../patterns/cta.md".',
      );
    }
    const parsedRef = parseTargetUrl(rawRefValue, { siteUrl: null, isMedia: false });
    if (parsedRef.kind !== 'internal') {
      return issueRef({ kind: 'pattern' }, parsedRef.code ?? DIAGNOSTIC_CODES.INVALID_TARGET, parsedRef.message, parsedRef.fix);
    }
    const norm = normalizeRelativeToDocs(parsedRef.decodedPath, path.posix.dirname(doc.relPath));
    if (!norm.ok) {
      return issueRef(
        { kind: 'pattern' },
        DIAGNOSTIC_CODES.INVALID_TARGET,
        `Synced pattern "ref" ("${rawRefValue}") escapes the docs directory.`,
        'Point "ref" to a Markdown file inside docs/patterns/.',
      );
    }
    const targetDoc = byPathLower.get(norm.relDocsPath.toLowerCase()) ?? null;
    return {
      ref: { ...baseRef, kind: 'pattern', resolvedTarget: targetDoc?.key ?? null, _expectedRelPath: norm.relDocsPath },
    };
  }

  const parsed = parseTargetUrl(rawTarget, { siteUrl: config?.siteUrl ?? null, isMedia });
  if (parsed.kind === 'external') return null;
  if (parsed.kind === 'invalid') return issueRef({}, parsed.code, parsed.message, parsed.fix);

  const { decodedPath, decodedFragment, fragmentRaw, query, matchedSiteUrl } = parsed;
  const assetErrorRef = (assetResult, missingFix) =>
    issueRef(
      { kind: 'asset', resolvedTarget: assetResult.relDocsPath, fragment: decodedFragment, _query: query },
      assetResult.status === 'unsafe' ? DIAGNOSTIC_CODES.UNSAFE_ASSET : DIAGNOSTIC_CODES.MISSING_ASSET,
      assetResult.reason,
      assetResult.status === 'unsafe'
        ? 'Reference a regular non-symlink asset file strictly inside your configured docs directory.'
        : missingFix,
    );

  const archiveQueryParam = !isMedia ? findUnavailableArchiveQueryParam(query) : null;
  const archiveQueryIssueRef = (extra) =>
    issueRef(
      extra,
      DIAGNOSTIC_CODES.BROKEN_LINK,
      `Unavailable archive or pagination query "${archiveQueryParam}" in link "${rawTarget}".`,
      ARCHIVE_PAGINATION_FIX,
    );
  if (decodedPath === '') {
    if (archiveQueryParam) {
      return archiveQueryIssueRef({ kind: 'url', fragment: decodedFragment, _query: query, _matchedSiteUrl: matchedSiteUrl });
    }
    if (fragmentRaw !== null) {
      if (isMedia) {
        return issueRef(
          { kind: 'asset', fragment: decodedFragment },
          DIAGNOSTIC_CODES.INVALID_TARGET,
          `Media target "${rawTarget}" cannot be a fragment-only reference.`,
          'Point media attributes to a local asset file.',
        );
      }
      return {
        ref: {
          ...baseRef,
          kind: 'url',
          resolvedTarget: doc.key,
          fragment: decodedFragment,
          _fragmentOnly: true,
          _query: query,
          _matchedSiteUrl: matchedSiteUrl,
        },
      };
    }
  }

  if (isMedia) {
    if (metaField === 'featuredImage' || metaField === 'seo.image') {
      const imgSyntax = validateLocalImagePathSyntax(rawTarget, metaField);
      if (!imgSyntax.ok) {
        return issueRef(
          { kind: 'asset', fragment: decodedFragment, _query: query },
          DIAGNOSTIC_CODES.UNSAFE_ASSET,
          imgSyntax.message,
          imgSyntax.fix,
        );
      }
    }
    if (decodedPath.startsWith('/') && isDynamicGeneratedRoute(decodedPath, reservedPaths)) {
      return issueRef(
        { kind: 'asset', fragment: decodedFragment },
        DIAGNOSTIC_CODES.UNVERIFIED_DYNAMIC_TARGET,
        `Dynamic runtime target "${rawTarget}" cannot be verified statically without rendering.`,
        'Run "gutendocs build" to verify runtime assets, or store media inside your docs directory.',
        'warning',
      );
    }
    const assetResult = resolveDocsAssetPath(decodedPath, path.posix.dirname(doc.relPath), docsRoot, realDocsRoot, assetCache);
    if (assetResult.status === 'ok') {
      if (doc.assets instanceof Map && assetResult.record) doc.assets.set(assetResult.relDocsPath, assetResult.record);
      return {
        ref: { ...baseRef, kind: 'asset', resolvedTarget: assetResult.relDocsPath, fragment: decodedFragment, _query: query },
      };
    }
    return assetErrorRef(assetResult, `Create "${assetResult.relDocsPath ?? rawTarget}" or fix the asset path.`);
  }

  if (!decodedPath.startsWith('/') && /\.md$/i.test(decodedPath)) {
    const norm = normalizeRelativeToDocs(decodedPath, path.posix.dirname(doc.relPath));
    if (!norm.ok) {
      return issueRef(
        { kind: 'markdown', fragment: decodedFragment, _query: query },
        DIAGNOSTIC_CODES.INVALID_TARGET,
        `Markdown link "${rawTarget}" escapes the docs directory.`,
        'Link to a Markdown document inside your configured docs directory.',
      );
    }
    const targetDoc = byPathLower.get(norm.relDocsPath.toLowerCase()) ?? null;
    if (archiveQueryParam) {
      return archiveQueryIssueRef({
        kind: 'markdown',
        resolvedTarget: targetDoc?.key ?? null,
        fragment: decodedFragment,
        _query: query,
        _expectedRelPath: norm.relDocsPath,
      });
    }
    return {
      ref: {
        ...baseRef,
        kind: 'markdown',
        resolvedTarget: targetDoc?.key ?? null,
        fragment: decodedFragment,
        _query: query,
        _expectedRelPath: norm.relDocsPath,
      },
    };
  }

  if (doc.public === false && !decodedPath.startsWith('/')) {
    const localAssetCheck = !matchedSiteUrl
      ? resolveDocsAssetPath(decodedPath, path.posix.dirname(doc.relPath), docsRoot, realDocsRoot, assetCache)
      : null;
    if (localAssetCheck?.status === 'ok') {
      if (doc.assets instanceof Map && localAssetCheck.record) doc.assets.set(localAssetCheck.relDocsPath, localAssetCheck.record);
      return {
        ref: { ...baseRef, kind: 'asset', resolvedTarget: localAssetCheck.relDocsPath, fragment: decodedFragment, _query: query },
      };
    }
    if (localAssetCheck?.status === 'unsafe') {
      return assetErrorRef(localAssetCheck, `Move "${rawTarget}" inside the docs directory or fix the path.`);
    }
    return issueRef(
      { fragment: decodedFragment, _query: query },
      DIAGNOSTIC_CODES.BROKEN_LINK,
      `Relative link "${rawTarget}" in non-public pattern "${doc.relPath}" must target a relative .md file, local asset, or site-root "/" route.`,
      'Use a relative .md path (such as "../pages/install.md"), a site-root route (such as "/install/"), or a valid local asset path.',
    );
  }

  const routeCheck = resolveRoutePath(decodedPath, doc.route);
  if (routeCheck.escaped) {
    return issueRef(
      { fragment: decodedFragment, _query: query, _matchedSiteUrl: matchedSiteUrl },
      DIAGNOSTIC_CODES.INVALID_TARGET,
      `Link target "${rawTarget}" traverses above the site root.`,
      'Use a valid site-root-relative route or relative path within the site.',
    );
  }

  const candidateRoute = routeCheck.route;
  const candidateRouteLower = candidateRoute.toLowerCase();
  const routeDoc = byRoute.get(candidateRouteLower) ?? null;
  const aliasInfo = !routeDoc ? (aliasMap.get(candidateRouteLower) ?? null) : null;
  const hasRouteMatch = Boolean(routeDoc || aliasInfo);
  const ext = path.posix.extname(decodedPath).toLowerCase();
  const looksLikeAsset =
    ext !== '.html' &&
    ext !== '.htm' &&
    (ASSET_HINT_EXTS.has(ext) || FORBIDDEN_EXTS.has(ext) || /(?:^|\/)assets\//i.test(decodedPath));

  const localAssetCheck = !matchedSiteUrl && (!decodedPath.startsWith('/') || looksLikeAsset)
    ? resolveDocsAssetPath(decodedPath, path.posix.dirname(doc.relPath), docsRoot, realDocsRoot, assetCache)
    : null;

  if (hasRouteMatch && localAssetCheck?.status === 'ok') {
    return issueRef(
      { fragment: decodedFragment, _query: query, _matchedSiteUrl: matchedSiteUrl },
      DIAGNOSTIC_CODES.INVALID_TARGET,
      `Ambiguous target "${rawTarget}" matches both route "${candidateRoute}" and local asset "${localAssetCheck.relDocsPath}".`,
      `Use an explicit route "${candidateRoute}" or move the asset under "assets/".`,
    );
  }
  if (hasRouteMatch) {
    if (archiveQueryParam) {
      return archiveQueryIssueRef({
        kind: 'url',
        resolvedTarget: routeDoc ? routeDoc.key : aliasInfo.ownerKey,
        fragment: decodedFragment,
        viaAlias: aliasInfo ? aliasInfo.from : null,
        _query: query,
        _matchedSiteUrl: matchedSiteUrl,
        _resolvedRoute: candidateRoute,
      });
    }
    return {
      ref: {
        ...baseRef,
        kind: 'url',
        resolvedTarget: routeDoc ? routeDoc.key : aliasInfo.ownerKey,
        fragment: decodedFragment,
        viaAlias: aliasInfo ? aliasInfo.from : null,
        _query: query,
        _matchedSiteUrl: matchedSiteUrl,
        _resolvedRoute: candidateRoute,
      },
    };
  }

  const matchedStatic = matchConfiguredStaticFile(decodedPath, routeCheck.rawNormalizedPath, staticFiles ?? buildStaticFileSet(config));
  if (matchedStatic) {
    return {
      ref: {
        ...baseRef,
        kind: 'static',
        resolvedTarget: `/${matchedStatic}`,
        fragment: decodedFragment,
        _query: query,
        _matchedSiteUrl: matchedSiteUrl,
      },
    };
  }

  if (isDynamicGeneratedRoute(routeCheck.rawNormalizedPath, reservedPaths)) {
    return issueRef(
      { fragment: decodedFragment, _query: query, _matchedSiteUrl: matchedSiteUrl },
      DIAGNOSTIC_CODES.UNVERIFIED_DYNAMIC_TARGET,
      `Dynamic or build-generated target "${rawTarget}" cannot be verified statically.`,
      'Run "gutendocs build" to verify generated outputs.',
      'warning',
    );
  }

  if (localAssetCheck && (localAssetCheck.status === 'ok' || looksLikeAsset)) {
    if (localAssetCheck.status === 'ok') {
      if (doc.assets instanceof Map && localAssetCheck.record) doc.assets.set(localAssetCheck.relDocsPath, localAssetCheck.record);
      return {
        ref: { ...baseRef, kind: 'asset', resolvedTarget: localAssetCheck.relDocsPath, fragment: decodedFragment, _query: query },
      };
    }
    return assetErrorRef(localAssetCheck, `Create "${localAssetCheck.relDocsPath ?? rawTarget}" or fix the link path.`);
  }

  return {
    ref: {
      ...baseRef,
      kind: 'url',
      resolvedTarget: null,
      fragment: decodedFragment,
      _query: query,
      _matchedSiteUrl: matchedSiteUrl,
      _resolvedRoute: candidateRoute,
    },
  };
}

function compareReferences(a, b) {
  return (
    compareUtf8Bytes(String(a.file ?? ''), String(b.file ?? '')) ||
    a.line - b.line ||
    a.column - b.column ||
    compareUtf8Bytes(String(a.kind ?? ''), String(b.kind ?? '')) ||
    compareUtf8Bytes(String(a.rawTarget ?? ''), String(b.rawTarget ?? ''))
  );
}

const toPublicReference = ({ sourceKey, file, line, column, rawTarget, kind, resolvedTarget, fragment, viaAlias }) => ({
  sourceKey,
  file,
  line,
  column,
  rawTarget,
  kind,
  resolvedTarget,
  fragment,
  viaAlias,
});

export function buildContentGraph(
  config,
  { contentAdapter, includeDrafts = true, parseOptions = {}, blocks = null, collectErrors = false } = {},
) {
  const adapter = contentAdapter ?? { parseDocument, serializeDocument };
  const extraDiagnostics = [];

  let effectiveBlocks = blocks ?? parseOptions?.blocks ?? null;
  let effectiveParseOptions = parseOptions;
  if (parseOptions.directives === undefined || !effectiveBlocks) {
    let discovered;
    try {
      discovered = discoverBlocks({ blocks: config?.paths?.blocks });
    } catch (err) {
      if (!collectErrors) throw err;
      const parsedErr = parseBlockRegistryError(err, {
        rootDir: config?.projectRoot ?? null,
        fallbackFile: config?.relativePaths?.blocks ?? 'blocks',
      });
      extraDiagnostics.push(
        createDiagnostic({
          severity: 'error',
          code: DIAGNOSTIC_CODES.PARSE_INVALID,
          file: parsedErr.file,
          line: 1,
          column: 1,
          target: parsedErr.target,
          message: `Failed to load local blocks: ${parsedErr.message}`,
          fix: parsedErr.fix ?? 'Fix the invalid block.json under your blocks directory.',
        }),
      );
      discovered = discoverBlocks({});
    }
    if (!effectiveBlocks) effectiveBlocks = discovered.blocks;
    if (parseOptions.directives === undefined) {
      effectiveParseOptions = {
        directives: discovered.directives,
        fencedCode: parseOptions.fencedCode ?? discovered.fencedCode,
        ...parseOptions,
      };
    }
  }

  const scanned = scanProjectDocuments(config, adapter, {
    includeDrafts,
    parseOptions: effectiveParseOptions,
    collectErrors,
  });
  const { documents, byKey } = scanned;
  const byPath = new Map();
  const byPathLower = new Map();
  const byRoute = new Map();
  const anchors = new Map();
  const headings = new Map();
  const dynamicBlocks = new Map();

  for (const doc of documents) {
    byPath.set(doc.relPath, doc);
    byPathLower.set(doc.relPath.toLowerCase(), doc);
    if (doc.public !== false && typeof doc.route === 'string') {
      byRoute.set(doc.route.toLowerCase(), doc);
    }
    const extracted = extractHeadingsFromMarkdown(doc.parsedDocument, {
      blocks: effectiveBlocks,
    });
    anchors.set(doc.key, extracted.anchors);
    headings.set(doc.key, extracted.entries);
    dynamicBlocks.set(doc.key, extracted.dynamicBlocks);
  }

  const reservedPaths = getReservedOutputPaths(config);
  const { redirects, aliasMap, diagnostics: aliasDiagnostics } = validateAliases(documents, {
    reservedPaths,
    siteUrl: config?.siteUrl ?? null,
    config,
  });

  const internalReferences = [];
  const references = [];
  const reverseReferences = new Map();
  const pushReverse = (targetKey, ref) => {
    if (!targetKey) return;
    let list = reverseReferences.get(targetKey);
    if (!list) {
      list = [];
      reverseReferences.set(targetKey, list);
    }
    list.push(ref);
  };

  const staticFiles = buildStaticFileSet(config);
  const realDocsRoot = resolveRealDocsRoot(config?.paths?.docs ?? null);
  const assetCache = new Map();

  for (const doc of [...documents].sort((a, b) => compareUtf8Bytes(a.relPath, b.relPath))) {
    for (const raw of collectRawDocumentReferences(doc)) {
      const classified = classifyAndResolveReference({
        doc,
        raw,
        config,
        byPathLower,
        byRoute,
        aliasMap,
        reservedPaths,
        staticFiles,
        realDocsRoot,
        assetCache,
      });
      if (!classified) continue;
      const internalRef = classified.ref;
      internalReferences.push(internalRef);
      const pubRef = toPublicReference(internalRef);
      references.push(pubRef);
      if (internalRef.kind !== 'asset' && internalRef.kind !== 'static' && internalRef.resolvedTarget) {
        pushReverse(internalRef.resolvedTarget, pubRef);
      }
    }
  }

  references.sort(compareReferences);
  for (const list of reverseReferences.values()) list.sort(compareReferences);

  return {
    config,
    documents,
    byKey,
    byPath,
    byRoute,
    _byRouteLower: byRoute,
    anchors,
    headings,
    dynamicBlocks,
    aliasMap,
    redirects,
    references,
    reverseReferences,
    incoming: reverseReferences,
    diagnostics: sortDiagnostics([...extraDiagnostics, ...(scanned.diagnostics ?? []), ...aliasDiagnostics]),
    _internalReferences: internalReferences,
    _assetCache: assetCache,
  };
}

export async function loadContentGraph(config, options = {}) {
  return buildContentGraph(config, options);
}

function validateConfigSeoAssets(cfg, diagnostics, assetCache) {
  if (!cfg?.paths?.docs) return;
  const extracted = extractConfigAssets(cfg);
  const checks = extracted.length > 0
    ? extracted.map((a) => ({ key: a.field, value: a.rawPath, line: a.line ?? 1, column: a.column ?? 1 }))
    : cfg.defaults?.seo?.image != null
      ? [{ key: 'defaults.seo.image', value: cfg.defaults.seo.image, line: 1, column: 1 }]
      : [];

  for (const { key, value, line, column } of checks) {
    const raw = String(value);
    const syntax = validateLocalImagePathSyntax(raw, key);
    if (!syntax.ok) {
      diagnostics.push(
        createDiagnostic({
          severity: 'error',
          code: DIAGNOSTIC_CODES.UNSAFE_ASSET,
          file: 'gutendocs.json',
          line,
          column,
          target: raw,
          message: `Invalid ${key}: ${syntax.message}`,
          fix: syntax.fix,
        }),
      );
      continue;
    }
    const res = resolveDocsAssetPath(raw.trim(), '', cfg.paths.docs, null, assetCache);
    if (res.status !== 'ok') {
      const docsLabel = cfg.relativePaths?.docs ?? 'docs';
      diagnostics.push(
        createDiagnostic({
          severity: 'error',
          code: res.status === 'unsafe' ? DIAGNOSTIC_CODES.UNSAFE_ASSET : DIAGNOSTIC_CODES.MISSING_ASSET,
          file: 'gutendocs.json',
          line,
          column,
          target: raw,
          message: `Invalid ${key}: ${res.reason}`,
          fix: res.status === 'unsafe'
            ? `Point ${key} to a regular non-symlink file strictly inside "${docsLabel}/".`
            : `Create "${res.relDocsPath ?? raw}" inside "${docsLabel}/" or update ${key}.`,
        }),
      );
    }
  }
}

function validateSourceStaticCollisions(cfg, graph, diagnostics) {
  if (!Array.isArray(cfg?.staticFiles) || cfg.staticFiles.length === 0) return;
  const staticByLower = new Map(cfg.staticFiles.map((name) => [String(name).toLowerCase(), name]));
  const firstSegmentOfRoute = (route) => {
    const clean = String(route ?? '/').replace(/^\/+|\/+$/g, '');
    return clean ? clean.split('/')[0].toLowerCase() : 'index.html';
  };

  for (const doc of graph.documents ?? []) {
    if (doc.public === false || !doc.route) continue;
    const hit = staticByLower.get(firstSegmentOfRoute(doc.route));
    if (!hit) continue;
    diagnostics.push(
      createDiagnostic({
        severity: 'error',
        code: DIAGNOSTIC_CODES.ROUTE_CONFLICT,
        file: doc.relPath,
        line: 1,
        column: 1,
        target: hit,
        message: `Document route "${doc.route}" (${doc.relPath}) collides with static file "${hit}".`,
        fix: `Rename the document route or remove "${hit}" from "staticFiles".`,
      }),
    );
  }

  for (const alias of graph.aliasMap?.values() ?? []) {
    const hit = staticByLower.get(firstSegmentOfRoute(alias.from));
    if (!hit) continue;
    diagnostics.push(
      createDiagnostic({
        severity: 'error',
        code: DIAGNOSTIC_CODES.ALIAS_COLLISION,
        file: alias.file,
        line: alias.line,
        column: alias.column,
        target: hit,
        message: `Alias "${alias.from}" collides with static file "${hit}".`,
        fix: `Remove alias "${alias.from}" or remove "${hit}" from "staticFiles".`,
      }),
    );
  }
}

function dedupeDiagnostics(list) {
  const seen = new Set();
  const result = [];
  for (const d of sortDiagnostics(list)) {
    const key = `${d.severity}|${d.code}|${d.file}|${d.line}|${d.column}|${d.target ?? ''}|${d.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(d);
    }
  }
  return result;
}

export function validateContentGraph(graph, { config } = {}) {
  const cfg = config ?? graph.config;
  const allDiagnostics = [...(graph.diagnostics ?? [])];
  validateConfigSeoAssets(cfg, allDiagnostics, graph._assetCache ?? null);
  validateSourceStaticCollisions(cfg, graph, allDiagnostics);

  const pushRefDiag = (ref, code, message, fix, severity = 'error') => {
    allDiagnostics.push(
      createDiagnostic({
        severity,
        code,
        file: ref.file,
        line: ref.line,
        column: ref.column,
        target: ref.rawTarget,
        message,
        fix,
      }),
    );
  };

  const patternEdges = new Map();

  for (const ref of graph._internalReferences ?? graph.references ?? []) {
    if (ref.kind === 'parent') continue;
    if (ref._issue) {
      pushRefDiag(ref, ref._issue.code, ref._issue.message, ref._issue.fix ?? null, ref._issue.severity);
      continue;
    }
    if (ref.kind === 'asset' || ref.kind === 'static') continue;

    const targetDoc = ref.resolvedTarget ? graph.byKey.get(ref.resolvedTarget) : null;
    if (!targetDoc) {
      pushRefDiag(
        ref,
        DIAGNOSTIC_CODES.BROKEN_LINK,
        ref.kind === 'pattern'
          ? `Broken synced pattern reference "${ref.rawTarget}": pattern file "${ref._expectedRelPath ?? ref.rawTarget}" does not exist.`
          : `Broken internal link "${ref.rawTarget}": destination document does not exist.`,
        ref.kind === 'pattern'
          ? 'Create the referenced pattern file under docs/patterns/ or fix the "ref" path.'
          : 'Update the link to an existing document route or relative Markdown file.',
      );
      continue;
    }

    if (ref.kind === 'pattern' && targetDoc.wpType !== 'wp_block') {
      pushRefDiag(
        ref,
        DIAGNOSTIC_CODES.INVALID_TARGET,
        `Synced pattern reference "${ref.rawTarget}" in "${ref.file}" must target a pattern under patterns/, not "${targetDoc.relPath}".`,
        'Point "ref" to a pattern Markdown file under docs/patterns/.',
      );
      continue;
    }

    if (ref.kind !== 'pattern' && targetDoc.public === false) {
      pushRefDiag(
        ref,
        DIAGNOSTIC_CODES.INVALID_TARGET,
        `Cannot link to non-public pattern "${targetDoc.relPath}" from "${ref.file}".`,
        `Embed the pattern with a synced pattern block (<!-- wp:block {"ref":"${ref.rawTarget}"} /-->) or link to a public document instead.`,
      );
      continue;
    }

    const sourceStatus = graph.byKey.get(ref.sourceKey)?.metadata?.status ?? 'publish';
    const targetStatus = targetDoc.metadata?.status ?? 'publish';
    if (sourceStatus === 'publish' && targetStatus !== 'publish') {
      pushRefDiag(
        ref,
        DIAGNOSTIC_CODES.DRAFT_LINK,
        ref.kind === 'pattern'
          ? `Published document "${ref.file}" references ${targetStatus} pattern "${targetDoc.relPath}".`
          : `Published document "${ref.file}" links to ${targetStatus} "${targetDoc.relPath}".`,
        ref.kind === 'pattern'
          ? `Publish "${targetDoc.relPath}" or remove the pattern block from "${ref.file}".`
          : `Publish "${targetDoc.relPath}" or remove the link from "${ref.file}".`,
      );
      if (ref.kind !== 'pattern') continue;
    }

    if (ref.kind === 'pattern') {
      const list = patternEdges.get(ref.sourceKey) ?? [];
      list.push({ targetKey: targetDoc.key, ref });
      patternEdges.set(ref.sourceKey, list);
      continue;
    }

    if (ref.viaAlias) {
      const query = ref._query ?? '';
      const rawHash = splitUrlParts(ref.rawTarget).hash ||
        (ref.fragment !== null ? `#${encodeURIComponent(ref.fragment)}` : '');
      const canonical = ref._matchedSiteUrl && cfg?.siteUrl
        ? `${joinSiteUrl(cfg.siteUrl, targetDoc.route)}${query}${rawHash}`
        : `${targetDoc.route}${query}${rawHash}`;
      pushRefDiag(
        ref,
        DIAGNOSTIC_CODES.ALIAS_LINK,
        `Link "${ref.rawTarget}" resolves through alias "${ref.viaAlias}" to "${targetDoc.route}".`,
        `Replace "${ref.rawTarget}" with canonical route "${canonical}".`,
        'warning',
      );
    }

    if (ref.fragment !== null && ref.fragment.length > 0) {
      const targetAnchors = graph.anchors.get(targetDoc.key);
      if (!targetAnchors || !targetAnchors.has(ref.fragment)) {
        const dyn = graph.dynamicBlocks?.get(targetDoc.key) ?? [];
        if (dyn.length > 0) {
          pushRefDiag(
            ref,
            DIAGNOSTIC_CODES.UNVERIFIED_DYNAMIC_TARGET,
            `Anchor "#${ref.fragment}" on target "${targetDoc.route}" (${targetDoc.relPath}) cannot be verified statically because the target contains dynamic block(s): ${dyn.join(', ')}.`,
            `Run "gutendocs build" to verify runtime anchors on "${targetDoc.relPath}".`,
            'warning',
          );
        } else {
          pushRefDiag(
            ref,
            DIAGNOSTIC_CODES.BROKEN_ANCHOR,
            `Broken anchor "#${ref.fragment}" on target "${targetDoc.route}" (${targetDoc.relPath}).`,
            `Check heading IDs in "${targetDoc.relPath}" or remove "#${ref.fragment}".`,
          );
        }
      }
    }
  }

  if (patternEdges.size > 0) {
    const color = new Map();
    const stack = [];
    const visitPattern = (nodeKey) => {
      color.set(nodeKey, 1);
      stack.push(nodeKey);
      for (const { targetKey, ref } of patternEdges.get(nodeKey) ?? []) {
        const state = color.get(targetKey) ?? 0;
        if (state === 1) {
          const cycle = [...stack.slice(stack.indexOf(targetKey)), targetKey].map((k) => graph.byKey.get(k)?.relPath ?? k);
          pushRefDiag(
            ref,
            DIAGNOSTIC_CODES.INVALID_TARGET,
            `Circular synced pattern reference detected: ${cycle.join(' -> ')}.`,
            'Remove the circular pattern reference so synced patterns form an acyclic graph.',
          );
        } else if (state === 0) {
          visitPattern(targetKey);
        }
      }
      stack.pop();
      color.set(nodeKey, 2);
    };
    for (const key of [...patternEdges.keys()].sort(compareUtf8Bytes)) {
      if ((color.get(key) ?? 0) === 0) visitPattern(key);
    }
  }

  const diagnostics = dedupeDiagnostics(allDiagnostics);
  const errors = diagnostics.filter((d) => d.severity === 'error');
  const warnings = diagnostics.filter((d) => d.severity === 'warning');
  return { ok: errors.length === 0, errors, warnings, diagnostics };
}

export function diagnoseRenderedLinks(graph, { key, html, ast, allRenderedAnchors, includeDrafts = false } = {}) {
  const doc = graph?.byKey?.get(key);
  if (!doc || doc.public === false || (!ast && typeof html !== 'string')) return [];

  const cfg = graph.config;
  const siteUrl = cfg?.siteUrl ?? null;
  const reservedPaths = getReservedOutputPaths(cfg);
  const staticFiles = buildStaticFileSet(cfg);
  const byRouteLower =
    graph._byRouteLower ??
    new Map([...graph.byRoute.entries()].map(([route, d]) => [route.toLowerCase(), d]));
  const rootAst =
    ast ??
    (/<!doctype|<html\b|<body\b/i.test(html)
      ? parse5.parse(html, { sourceCodeLocationInfo: true })
      : parse5.parseFragment(html, { sourceCodeLocationInfo: true }));
  const diagnostics = [];

  function checkRenderedHref(rawHref, line, column, isNavSlot) {
    const pushDiag = (code, message, fix, severity = 'error') => {
      diagnostics.push(
        createDiagnostic({ severity, code, file: doc.relPath, line, column, target: rawHref, message, fix }),
      );
    };

    const parsed = parseTargetUrl(rawHref, { siteUrl, isMedia: false });
    if (parsed.kind === 'invalid') {
      pushDiag(parsed.code, parsed.message, parsed.fix);
      return;
    }
    if (parsed.kind !== 'internal') return;

    const { decodedPath, decodedFragment, fragmentRaw, query, hash, matchedSiteUrl } = parsed;
    const archiveQueryParam = findUnavailableArchiveQueryParam(query);
    if (decodedPath === '') {
      if (archiveQueryParam) {
        pushDiag(
          DIAGNOSTIC_CODES.BROKEN_LINK,
          `Unavailable archive or pagination query "${archiveQueryParam}" in link "${rawHref}" on rendered page "${doc.route}".`,
          ARCHIVE_PAGINATION_FIX,
        );
        return;
      }
      if (fragmentRaw !== null) {
        if (decodedFragment.length > 0) {
          const ownAnchors = allRenderedAnchors?.get(doc.key) ?? graph.anchors.get(doc.key);
          if (!ownAnchors?.has(decodedFragment)) {
            pushDiag(
              DIAGNOSTIC_CODES.BROKEN_ANCHOR,
              `Broken anchor "#${decodedFragment}" in rendered page "${doc.route}".`,
              `Ensure element id="${decodedFragment}" exists on "${doc.route}".`,
            );
          }
        }
        return;
      }
    }

    const routeCheck = resolveRoutePath(decodedPath, doc.route);
    if (routeCheck.escaped) {
      pushDiag(DIAGNOSTIC_CODES.INVALID_TARGET, `Rendered link "${rawHref}" traverses above the site root.`, 'Use a valid internal path.');
      return;
    }

    const normPath = routeCheck.rawNormalizedPath;
    const lowerNorm = normPath.toLowerCase();
    const skipStatic =
      lowerNorm.startsWith('/assets/') ||
      lowerNorm.startsWith('/pagefind/') ||
      isDynamicGeneratedRoute(normPath, reservedPaths) ||
      matchConfiguredStaticFile(decodedPath, normPath, staticFiles) !== null;
    if (skipStatic) return;

    if (archiveQueryParam) {
      pushDiag(
        DIAGNOSTIC_CODES.BROKEN_LINK,
        `Unavailable archive or pagination query "${archiveQueryParam}" in link "${rawHref}" on rendered page "${doc.route}".`,
        ARCHIVE_PAGINATION_FIX,
      );
      return;
    }

    const candidateRoute = routeCheck.route;
    const candidateRouteLower = candidateRoute.toLowerCase();
    const routeDoc = byRouteLower.get(candidateRouteLower) ?? null;
    const aliasInfo = !routeDoc ? (graph.aliasMap?.get(candidateRouteLower) ?? null) : null;
    const targetDoc = routeDoc ?? (aliasInfo ? graph.byKey.get(aliasInfo.ownerKey) : null);
    if (!targetDoc) {
      pushDiag(
        DIAGNOSTIC_CODES.BROKEN_LINK,
        `Broken link "${rawHref}" (resolved to "${candidateRoute}") in rendered page "${doc.route}".`,
        ARCHIVE_PAGINATION_FIX,
      );
      return;
    }

    const sourceStatus = doc.metadata?.status ?? 'publish';
    const targetStatus = targetDoc.metadata?.status ?? 'publish';
    if (sourceStatus === 'publish' && targetStatus !== 'publish' && !isNavSlot) {
      pushDiag(
        DIAGNOSTIC_CODES.DRAFT_LINK,
        `Published rendered page "${doc.route}" links to ${targetStatus} "${targetDoc.relPath}".`,
        `Publish "${targetDoc.relPath}" or remove the link.`,
      );
      return;
    }

    if (aliasInfo) {
      const canonical = matchedSiteUrl && siteUrl
        ? `${joinSiteUrl(siteUrl, targetDoc.route)}${query}${hash}`
        : `${targetDoc.route}${query}${hash}`;
      pushDiag(
        DIAGNOSTIC_CODES.ALIAS_LINK,
        `Rendered link "${rawHref}" resolves through alias "${aliasInfo.from}" to "${targetDoc.route}".`,
        `Replace "${rawHref}" with "${canonical}".`,
        'warning',
      );
    }

    if (decodedFragment !== null && decodedFragment.length > 0) {
      const targetAnchors = allRenderedAnchors?.get(targetDoc.key) ?? graph.anchors.get(targetDoc.key);
      if (!targetAnchors?.has(decodedFragment)) {
        pushDiag(
          DIAGNOSTIC_CODES.BROKEN_ANCHOR,
          `Broken anchor "#${decodedFragment}" on rendered target "${targetDoc.route}".`,
          `Verify heading or element id="${decodedFragment}" on "${targetDoc.route}".`,
        );
      }
    }
  }

  function walk(node, inNavSlot = false) {
    if (!node || node.nodeName === '#comment') return;
    if (node.tagName && SKIP_HTML_TAGS.has(node.tagName.toLowerCase())) return;

    const attrs = node.tagName && Array.isArray(node.attrs) ? node.attrs : null;
    const slotAttr = attrs ? attrs.find((a) => a.name.toLowerCase() === 'data-gutendocs')?.value : null;
    const classAttr = includeDrafts && attrs ? (attrs.find((a) => a.name.toLowerCase() === 'class')?.value ?? '') : '';
    const isNavSlot =
      inNavSlot ||
      slotAttr === 'sidebar' ||
      slotAttr === 'prev-next' ||
      (includeDrafts && (node.tagName === 'nav' || /\bwp-block-(?:navigation|page-list|post-navigation-link)\b/.test(classAttr)));

    if ((node.tagName === 'a' || node.tagName === 'area') && attrs) {
      const hrefAttr = attrs.find((a) => a.name.toLowerCase() === 'href');
      if (hrefAttr) {
        const line = node.sourceCodeLocation?.attrs?.href?.startLine ?? 1;
        const column = node.sourceCodeLocation?.attrs?.href?.startCol ?? 1;
        checkRenderedHref(hrefAttr.value, line, column, isNavSlot);
      }
    }
    if (Array.isArray(node.childNodes)) {
      for (const child of node.childNodes) walk(child, isNavSlot);
    }
  }

  walk(rootAst, false);
  return dedupeDiagnostics(diagnostics);
}
