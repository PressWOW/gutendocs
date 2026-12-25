import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmTableFromMarkdown } from 'mdast-util-gfm-table';
import { gfmTable } from 'micromark-extension-gfm-table';
import * as parse5 from 'parse5';
import { discoverBlocks, parseBlockRegistryError } from '../blocks/index.js';
import {
  extractConfigAssets,
  getContentTypes,
  getReservedOutputPaths,
  joinSiteUrl,
  stripSiteUrlPrefix,
} from '../config/index.js';
import { normalizeAliasRoute, validateAliases } from './aliases.js';
import { createDiagnostic, DIAGNOSTIC_CODES, sortDiagnostics } from './diagnostics.js';
import { scanProjectDocuments, sha256Hex } from './discovery.js';
import { extractHeadingsFromMarkdown } from './headings.js';
import { compareUtf8Bytes, computeCanonicalRoute, validateStem } from './ids.js';
import { extractMetadataAssets, metadataLocation } from './metadata.js';
import { parseDocument, serializeDocument } from './index.js';

const GFM_SYNTAX = {
  extensions: [gfmTable()],
  mdastExtensions: [gfmTableFromMarkdown()],
};

const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const EXTERNAL_SCHEMES = new Set(['http:', 'https:', 'mailto:', 'tel:', 'sms:']);
const SKIP_HTML_TAGS = new Set(['pre', 'code', 'script', 'style', 'textarea']);
const SKIP_CODE_BLOCKS = new Set([
  'core/code',
  'core/preformatted',
  'core/verse',
  'gutendocs/code',
]);

const MEDIA_BLOCK_NAMES = new Set([
  'core/image',
  'core/cover',
  'core/video',
  'core/audio',
  'core/media-text',
  'core/gallery',
]);

const MEDIA_ATTR_KEYS = new Set([
  'src',
  'poster',
  'mediaUrl',
  'imageUrl',
  'backgroundImage',
  'iconUrl',
]);

const LINK_ATTR_KEYS = new Set(['href', 'url']);

const FORBIDDEN_FILENAMES = new Set([
  'llms.txt',
  'llms-full.txt',
  '.env',
  'bridge-config.json',
  'blueprint.json',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
]);

const FORBIDDEN_EXTS = new Set(['.md', '.php', '.pem', '.key', '.p12', '.pfx']);

const ASSET_HINT_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.svg',
  '.ico',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.csv',
  '.json',
  '.xml',
  '.txt',
  '.mp4',
  '.webm',
  '.mov',
  '.mp3',
  '.ogg',
  '.wav',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.css',
  '.js',
  '.mjs',
  '.wasm',
  '.docx',
  '.xlsx',
  '.pptx',
]);

const BAD_PERCENT_RE = /%(?![0-9a-fA-F]{2})/;
const ENCODED_SEP_RE = /%2f|%5c/i;
const SKIP_TAG_OPEN_RE = /<(pre|code|script|style|textarea)\b[^>]*>/gi;
const SKIP_TAG_CLOSE_RE = /<\/(pre|code|script|style|textarea)\s*>/gi;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;

function buildLineStarts(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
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
  return {
    line: lo + 1,
    column: clamped - lineStarts[lo] + 1,
  };
}

function splitUrlParts(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim();
  const hashIdx = trimmed.indexOf('#');
  const beforeHash = hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx);
  const fragmentRaw = hashIdx === -1 ? null : trimmed.slice(hashIdx + 1);
  const queryIdx = beforeHash.indexOf('?');
  const pathPart = queryIdx === -1 ? beforeHash : beforeHash.slice(0, queryIdx);
  const query = queryIdx === -1 ? '' : beforeHash.slice(queryIdx);
  const hash = hashIdx === -1 ? '' : trimmed.slice(hashIdx);
  return { trimmed, pathPart, query, fragmentRaw, hash };
}

function findForbiddenAssetReason(relPosix) {
  const cleaned = String(relPosix ?? '').replace(/\\/g, '/');
  const segments = cleaned.split('/').filter(Boolean);
  const basename = segments.at(-1) ?? '';
  const lowerBase = basename.toLowerCase();

  if (segments.some((seg) => seg.toLowerCase() === '.gutendocs' || seg.toLowerCase() === '.git')) {
    return 'runtime state directory (.gutendocs/ or .git/) is forbidden';
  }
  if (FORBIDDEN_FILENAMES.has(lowerBase) || lowerBase.startsWith('.env.')) {
    return `forbidden file "${basename}" must not be referenced as an asset`;
  }
  if (segments.some((seg) => seg.startsWith('.'))) {
    return `hidden dotfile or dot-directory "${cleaned}" is forbidden`;
  }
  const ext = path.posix.extname(lowerBase);
  if (FORBIDDEN_EXTS.has(ext)) {
    return `file extension "${ext}" is forbidden as a static asset`;
  }
  return null;
}

function resolveRealDocsRoot(docsRoot) {
  if (!docsRoot) return null;
  return existsSync(docsRoot) ? realpathSync(docsRoot) : path.resolve(docsRoot);
}

function resolveDocsAssetPath(rawPath, fromRelDir, docsRoot, preResolvedDocsRoot = null, assetCache = null) {
  const cleaned = String(rawPath ?? '').replace(/\\/g, '/');
  if (!cleaned || cleaned.includes('\0')) {
    return { status: 'unsafe', reason: 'Empty or invalid asset path.', relDocsPath: null };
  }

  let relDocsPath;
  if (cleaned.startsWith('/')) {
    const segs = [];
    for (const seg of cleaned.slice(1).split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (segs.length === 0) {
          return {
            status: 'unsafe',
            reason: `Asset path "${rawPath}" escapes the docs directory.`,
            relDocsPath: null,
          };
        }
        segs.pop();
      } else {
        segs.push(seg);
      }
    }
    relDocsPath = segs.join('/');
  } else {
    const baseParts = fromRelDir && fromRelDir !== '.' ? fromRelDir.split('/').filter(Boolean) : [];
    const segs = [...baseParts];
    for (const seg of cleaned.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (segs.length === 0) {
          return {
            status: 'unsafe',
            reason: `Asset path "${rawPath}" escapes the docs directory.`,
            relDocsPath: null,
          };
        }
        segs.pop();
      } else {
        segs.push(seg);
      }
    }
    relDocsPath = segs.join('/');
  }

  if (!relDocsPath) {
    return { status: 'unsafe', reason: `Asset path "${rawPath}" resolves to the docs root directory.`, relDocsPath: null };
  }

  const forbidden = findForbiddenAssetReason(relDocsPath);
  if (forbidden) {
    return { status: 'unsafe', reason: forbidden, relDocsPath };
  }

  if (!docsRoot) {
    return { status: 'missing', reason: `Asset "${relDocsPath}" could not be located.`, relDocsPath };
  }

  if (assetCache && assetCache.has(relDocsPath)) {
    return assetCache.get(relDocsPath);
  }

  const realDocsRoot = preResolvedDocsRoot ?? resolveRealDocsRoot(docsRoot);
  let cursor = realDocsRoot;
  const parts = relDocsPath.split('/');
  for (let i = 0; i < parts.length; i += 1) {
    cursor = path.join(cursor, parts[i]);
    const stat = lstatSync(cursor, { throwIfNoEntry: false });
    if (!stat) {
      const missingRes = {
        status: 'missing',
        reason: `Missing local asset "${relDocsPath}".`,
        relDocsPath,
      };
      assetCache?.set(relDocsPath, missingRes);
      return missingRes;
    }
    if (stat.isSymbolicLink()) {
      const symRes = {
        status: 'unsafe',
        reason: `Asset "${relDocsPath}" traverses a symbolic link, which is not allowed.`,
        relDocsPath,
      };
      assetCache?.set(relDocsPath, symRes);
      return symRes;
    }
    if (i < parts.length - 1 && !stat.isDirectory()) {
      const notDirRes = {
        status: 'missing',
        reason: `Missing local asset "${relDocsPath}".`,
        relDocsPath,
      };
      assetCache?.set(relDocsPath, notDirRes);
      return notDirRes;
    }
    if (i === parts.length - 1 && !stat.isFile()) {
      const nonFileRes = {
        status: 'unsafe',
        reason: `Asset "${relDocsPath}" is not a regular file.`,
        relDocsPath,
      };
      assetCache?.set(relDocsPath, nonFileRes);
      return nonFileRes;
    }
  }

  const realTarget = realpathSync(cursor);
  const relFromRoot = path.relative(realDocsRoot, realTarget);
  if (!relFromRoot || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
    const escRes = {
      status: 'unsafe',
      reason: `Asset "${relDocsPath}" escapes the docs directory.`,
      relDocsPath,
    };
    assetCache?.set(relDocsPath, escRes);
    return escRes;
  }

  const okRes = { status: 'ok', absPath: realTarget, relDocsPath };
  assetCache?.set(relDocsPath, okRes);
  return okRes;
}

/**
 * Parse an HTML `srcset` attribute into candidate `{ url, offset }` entries.
 *
 * @param {string} value
 * @returns {Array<{ url: string, offset: number }>}
 */
function parseSrcsetCandidates(value) {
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
      while (urlEnd > urlStart && text[urlEnd - 1] === ',') {
        urlEnd -= 1;
      }
      if (urlEnd > urlStart) {
        results.push({ url: text.slice(urlStart, urlEnd), offset: urlStart });
      }
      continue;
    }

    if (urlEnd > urlStart) {
      results.push({ url: text.slice(urlStart, urlEnd), offset: urlStart });
    }

    // Skip optional descriptor up to next comma (respecting parentheses)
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

function extractHtmlReferences(html, baseOffset, addRef) {
  if (!html || !/(?:href|src|poster|data|srcset)\s*=/i.test(html)) return;
  const fragment = parse5.parseFragment(html, { sourceCodeLocationInfo: true });

  function walk(node) {
    if (!node) return;
    if (node.nodeName === '#comment') return;
    if (node.tagName && SKIP_HTML_TAGS.has(node.tagName.toLowerCase())) return;

    if (node.tagName && Array.isArray(node.attrs)) {
      const tag = node.tagName.toLowerCase();
      for (const attr of node.attrs) {
        const name = attr.name.toLowerCase();
        const attrLoc = node.sourceCodeLocation?.attrs?.[name];
        const valueOffset = baseOffset + getAttrValueOffset(html, attrLoc);

        if (name === 'href') {
          if (tag === 'base') continue;
          const isLinkStylesheetOrIcon =
            tag === 'link' &&
            node.attrs.some(
              (a) =>
                a.name.toLowerCase() === 'rel' &&
                /\b(?:stylesheet|icon|preload|modulepreload|manifest|apple-touch-icon)\b/i.test(a.value),
            );
          addRef({
            rawTarget: attr.value,
            offset: valueOffset,
            isMedia: isLinkStylesheetOrIcon,
            origin: 'html',
          });
        } else if (name === 'src' || name === 'poster') {
          addRef({
            rawTarget: attr.value,
            offset: valueOffset,
            isMedia: true,
            origin: 'html',
          });
        } else if (name === 'data' && tag === 'object') {
          addRef({
            rawTarget: attr.value,
            offset: valueOffset,
            isMedia: true,
            origin: 'html',
          });
        } else if (name === 'srcset') {
          const candidates = parseSrcsetCandidates(attr.value);
          for (const candidate of candidates) {
            addRef({
              rawTarget: candidate.url,
              offset: valueOffset + candidate.offset,
              isMedia: true,
              origin: 'srcset',
            });
          }
        }
      }
    }

    if (Array.isArray(node.childNodes)) {
      for (const child of node.childNodes) {
        walk(child);
      }
    }
  }

  walk(fragment);
}

function findUrlOffsetInSlice(slice, url, fallback = 0) {
  if (!url) return fallback;
  const idx = slice.indexOf(url);
  return idx >= 0 ? idx : fallback;
}

function extractMarkdownRegion(source, regionStart, regionEnd, addRef) {
  const region = source.slice(regionStart, regionEnd);
  if (!region.trim()) return;
  // Fast path: GFM_SYNTAX only enables tables, so any link, image, reference, definition,
  // autolink, or raw HTML tag must contain "[" or "<".
  if (!region.includes('[') && !region.includes('<')) return;

  const root = fromMarkdown(region, GFM_SYNTAX);
  const defs = new Map();
  const allDefs = [];
  const imageRefIds = new Set();
  const linkRefIds = new Set();

  function preScan(node) {
    if (!node) return;
    if (node.type === 'code' || node.type === 'inlineCode') return;
    if (node.type === 'definition') {
      allDefs.push(node);
      if (!defs.has(node.identifier)) {
        defs.set(node.identifier, node);
      }
    } else if (node.type === 'imageReference') {
      imageRefIds.add(node.identifier);
    } else if (node.type === 'linkReference') {
      linkRefIds.add(node.identifier);
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) preScan(child);
    }
  }
  preScan(root);

  // Record every reference definition occurrence
  for (const def of allDefs) {
    const startOff = def.position.start.offset;
    const endOff = def.position.end.offset;
    const slice = region.slice(startOff, endOff);
    const relOff = findUrlOffsetInSlice(slice, def.url, 0);
    const isMedia = imageRefIds.has(def.identifier) && !linkRefIds.has(def.identifier);
    addRef({
      rawTarget: def.url,
      offset: regionStart + startOff + relOff,
      isMedia,
      origin: 'definition',
    });
  }

  function walk(node) {
    if (!node) return;
    if (node.type === 'code' || node.type === 'inlineCode' || node.type === 'definition') return;

    if (node.type === 'link' || node.type === 'image') {
      const startOff = node.position.start.offset;
      const endOff = node.position.end.offset;
      const slice = region.slice(startOff, endOff);
      const parenIdx = slice.indexOf('](');
      const searchFrom = parenIdx >= 0 ? parenIdx + 2 : 0;
      const urlIdx = node.url ? slice.indexOf(node.url, searchFrom) : -1;
      const relOff = urlIdx >= 0 ? urlIdx : searchFrom;
      addRef({
        rawTarget: node.url ?? '',
        offset: regionStart + startOff + relOff,
        isMedia: node.type === 'image',
        origin: node.type,
      });
    } else if (node.type === 'linkReference' || node.type === 'imageReference') {
      const def = defs.get(node.identifier);
      if (def) {
        addRef({
          rawTarget: def.url ?? '',
          offset: regionStart + node.position.start.offset,
          isMedia: node.type === 'imageReference',
          origin: node.type,
        });
      }
    } else if (node.type === 'html') {
      const val = node.value ?? '';
      if (!/^\s*<!--[\s\S]*-->\s*$/.test(val)) {
        extractHtmlReferences(val, regionStart + node.position.start.offset, addRef);
      }
    }

    if (Array.isArray(node.children)) {
      let skipDepth = 0;
      for (const child of node.children) {
        if (child.type === 'html') {
          const val = child.value ?? '';
          if (/^\s*<!--[\s\S]*-->\s*$/.test(val)) continue;
          const stripped = val.replace(HTML_COMMENT_RE, '');
          const openMatches = stripped.match(SKIP_TAG_OPEN_RE) ?? [];
          const closeMatches = stripped.match(SKIP_TAG_CLOSE_RE) ?? [];
          if (skipDepth === 0 && openMatches.length === 0) {
            walk(child);
          } else if (skipDepth === 0 && openMatches.length > 0 && closeMatches.length >= openMatches.length) {
            // Self-contained skipped tag block on one html node (e.g. `<code><a href="...">x</a></code>`)
            // Let extractHtmlReferences skip inside <code>, while scanning anything outside.
            walk(child);
          }
          skipDepth = Math.max(0, skipDepth + openMatches.length - closeMatches.length);
          continue;
        }
        if (skipDepth > 0) continue;
        walk(child);
      }
    }
  }

  walk(root);
}

function extractBlockAttributes(node, source, addRef) {
  if (!node.attrs || SKIP_CODE_BLOCKS.has(node.name)) return;
  const openSlice = source.slice(node.start, node.openEnd);
  const isMediaBlock = MEDIA_BLOCK_NAMES.has(node.name);

  function visitAttrs(obj) {
    if (!obj || typeof obj !== 'object') return;
    if (Array.isArray(obj)) {
      for (const item of obj) visitAttrs(item);
      return;
    }
    for (const [key, val] of Object.entries(obj)) {
      if (typeof val === 'string') {
        const isMediaKey = MEDIA_ATTR_KEYS.has(key);
        const isLinkKey = LINK_ATTR_KEYS.has(key);
        if (!isMediaKey && !isLinkKey) continue;
        if (val.trim().length === 0) continue;

        const isMedia = isMediaKey || (key === 'url' && isMediaBlock);
        const encoded = JSON.stringify(val);
        let relOff = openSlice.indexOf(encoded);
        if (relOff >= 0) {
          relOff += 1; // step past opening quote
        } else {
          const keyToken = `"${key}"`;
          const keyIdx = openSlice.indexOf(keyToken);
          relOff = keyIdx >= 0 ? keyIdx : 0;
        }
        addRef({
          rawTarget: val,
          offset: node.start + relOff,
          isMedia,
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

  function addRef({ rawTarget, offset, line, column, isMedia = false, origin = 'markdown', metaField = null }) {
    const loc =
      Number.isInteger(line) && Number.isInteger(column)
        ? { line, column }
        : offsetToLineCol(lineStarts, offset ?? 0);
    const dedupeKey = `${loc.line}:${loc.column}:${origin}:${rawTarget}`;
    if (seenPos.has(dedupeKey)) return;
    seenPos.add(dedupeKey);
    rawRefs.push({
      rawTarget: String(rawTarget ?? ''),
      line: loc.line,
      column: loc.column,
      isMedia,
      origin,
      metaField,
    });
  }

  // 1. Metadata assets (`featuredImage`, `seo.image`) via GD-14 shared metadata extractor
  const extractedAssets = extractMetadataAssets(doc.parsedDocument ?? doc);
  const seenMetaFields = new Set();
  for (const asset of extractedAssets) {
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
  if (!seenMetaFields.has('featuredImage') && typeof doc.metadata?.featuredImage === 'string') {
    const loc = metadataLocation(doc, 'featuredImage');
    addRef({
      rawTarget: doc.metadata.featuredImage,
      line: loc.line,
      column: loc.column,
      isMedia: true,
      origin: 'metadata',
      metaField: 'featuredImage',
    });
  }
  if (!seenMetaFields.has('seo.image') && typeof doc.metadata?.seo?.image === 'string') {
    const loc = metadataLocation(doc, 'seo.image');
    addRef({
      rawTarget: doc.metadata.seo.image,
      line: loc.line,
      column: loc.column,
      isMedia: true,
      origin: 'metadata',
      metaField: 'seo.image',
    });
  }

  // 2. Tree traversal (Markdown gaps + definitions/usages + directive/block attrs + raw block HTML)
  if (tree) {
    function walkTree(node) {
      if (node.kind === 'block' || node.kind === 'directive') {
        extractBlockAttributes(node, source, addRef);
        if (SKIP_CODE_BLOCKS.has(node.name)) return;
      }
      if (node.single) return;

      if (node.kind !== 'block') {
        // Root or directive: scan contiguous Markdown gaps between block/directive children
        let cursor = node.openEnd;
        for (const child of node.children ?? []) {
          if (child.kind === 'markdown') continue;
          if (child.start > cursor) {
            extractMarkdownRegion(source, cursor, child.start, addRef);
          }
          walkTree(child);
          cursor = child.end;
        }
        if (node.closeStart > cursor) {
          extractMarkdownRegion(source, cursor, node.closeStart, addRef);
        }
        return;
      }

      // Gutenberg block node
      const isCodeBlock = SKIP_CODE_BLOCKS.has(node.name);
      const children = node.children ?? [];
      let cursor = node.openEnd;

      for (let i = 0; i < children.length; i += 1) {
        const child = children[i];
        if (child.start > cursor && !isCodeBlock) {
          extractHtmlReferences(source.slice(cursor, child.start), cursor, addRef);
        }
        if (child.kind === 'markdown') {
          // Group contiguous markdown children inside a block slot into one region so definitions work
          const slotStart = child.start;
          let slotEnd = child.end;
          while (i + 1 < children.length && children[i + 1].kind === 'markdown') {
            i += 1;
            slotEnd = children[i].end;
          }
          extractMarkdownRegion(source, slotStart, slotEnd, addRef);
          cursor = slotEnd;
        } else {
          walkTree(child);
          cursor = child.end;
        }
      }

      if (node.closeStart > cursor && !isCodeBlock) {
        extractHtmlReferences(source.slice(cursor, node.closeStart), cursor, addRef);
      }
    }

    walkTree(tree);
  }

  return rawRefs;
}

function resolveRoutePath(rawPath, currentRoute) {
  const isRootRel = rawPath.startsWith('/');
  const baseSegments = isRootRel
    ? []
    : String(currentRoute ?? '/')
        .replace(/^\/+|\/+$/g, '')
        .split('/')
        .filter(Boolean);

  const rawSegments = (isRootRel ? rawPath.slice(1) : rawPath).split('/');
  const stack = [...baseSegments];

  for (const seg of rawSegments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length === 0) {
        return { escaped: true, route: null, rawNormalizedPath: null };
      }
      stack.pop();
    } else {
      stack.push(seg);
    }
  }

  const rawNormalizedPath = stack.length === 0 ? '/' : `/${stack.join('/')}`;
  const routeStack = [...stack];
  if (routeStack.at(-1)?.toLowerCase() === 'index.html') {
    routeStack.pop();
  }
  const route = routeStack.length === 0 ? '/' : `/${routeStack.join('/')}/`;
  return { escaped: false, route, rawNormalizedPath };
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
  if (reservedPaths.has(stripped) && stripped.includes('.')) {
    return true;
  }
  return false;
}

function buildStaticFileSet(config) {
  const set = new Set();
  if (Array.isArray(config?.staticFiles)) {
    for (const entry of config.staticFiles) {
      if (typeof entry === 'string' && entry.length > 0) {
        set.add(entry);
      }
    }
  }
  return set;
}

function matchConfiguredStaticFile(decodedPath, rawNormalizedPath, staticFiles) {
  if (!staticFiles || staticFiles.size === 0) return null;
  if (!decodedPath || decodedPath.endsWith('/')) return null;
  if (!rawNormalizedPath || !rawNormalizedPath.startsWith('/')) return null;
  if (rawNormalizedPath.indexOf('/', 1) !== -1) return null;
  const name = rawNormalizedPath.slice(1);
  return staticFiles.has(name) ? name : null;
}

function classifyAndResolveReference({
  doc,
  raw,
  config,
  byPath,
  byRoute,
  aliasMap,
  reservedPaths,
  staticFiles = null,
  realDocsRoot = null,
  assetCache = null,
}) {
  const { rawTarget, line, column, isMedia, metaField } = raw;
  const siteUrl = config?.siteUrl ?? null;
  const docsRoot = config?.paths?.docs ?? null;
  const trimmed = rawTarget.trim();

  if (trimmed.length === 0) {
    return {
      ref: {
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
        _issue: {
          severity: 'error',
          code: DIAGNOSTIC_CODES.INVALID_TARGET,
          message: 'Empty link or asset target.',
          fix: 'Provide a valid internal route, relative path, or external URL.',
        },
      },
    };
  }

  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return {
      ref: {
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
        _issue: {
          severity: 'error',
          code: DIAGNOSTIC_CODES.INVALID_TARGET,
          message: `Invalid control character in target "${rawTarget}".`,
          fix: 'Remove control characters from the target.',
        },
      },
    };
  }

  // Strip same-site absolute `siteUrl` prefix once before checking external schemes
  let workingTarget = trimmed;
  let matchedSiteUrl = false;
  if (/^https?:\/\//i.test(trimmed)) {
    let stripped = null;
    try {
      stripped = stripSiteUrlPrefix(siteUrl, trimmed);
    } catch (err) {
      return {
        ref: {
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
          _issue: {
            severity: 'error',
            code: DIAGNOSTIC_CODES.INVALID_TARGET,
            message: err?.message ?? `Invalid same-site URL "${rawTarget}".`,
            fix: 'Use a clean normalized same-site URL without dot segments, backslashes, or encoded separators.',
          },
        },
      };
    }
    if (stripped !== null) {
      workingTarget = stripped;
      matchedSiteUrl = true;
    } else {
      // External http(s) URL -> keep out of network checks
      return null;
    }
  } else if (trimmed.startsWith('//')) {
    // Protocol-relative external URL
    return null;
  } else if (SCHEME_RE.test(trimmed)) {
    const scheme = SCHEME_RE.exec(trimmed)[0].toLowerCase();
    if (EXTERNAL_SCHEMES.has(scheme)) {
      return null;
    }
    if (scheme === 'data:' && isMedia) {
      return null;
    }
    return {
      ref: {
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
        _issue: {
          severity: 'error',
          code: DIAGNOSTIC_CODES.INVALID_TARGET,
          message: `Unsupported URL scheme "${scheme}" in "${rawTarget}".`,
          fix: 'Use an internal path or an allowed external scheme (http, https, mailto, tel, sms).',
        },
      },
    };
  }

  const { pathPart, query, fragmentRaw } = splitUrlParts(workingTarget);

  // Reject malformed percent-encoding, encoded separators, or backslashes
  if (
    BAD_PERCENT_RE.test(pathPart) ||
    (fragmentRaw !== null && BAD_PERCENT_RE.test(fragmentRaw)) ||
    ENCODED_SEP_RE.test(pathPart) ||
    pathPart.includes('\\')
  ) {
    return {
      ref: {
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
        _issue: {
          severity: 'error',
          code: DIAGNOSTIC_CODES.INVALID_TARGET,
          message: `Invalid encoding or path separator in target "${rawTarget}".`,
          fix: 'Use valid UTF-8 URL encoding and forward slashes without encoded separators (%2f/%5c).',
        },
      },
    };
  }

  let decodedPath;
  let decodedFragment = null;
  try {
    decodedPath = decodeURIComponent(pathPart);
    if (fragmentRaw !== null) {
      decodedFragment = decodeURIComponent(fragmentRaw);
    }
  } catch {
    return {
      ref: {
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
        _issue: {
          severity: 'error',
          code: DIAGNOSTIC_CODES.INVALID_TARGET,
          message: `Malformed percent-encoding in target "${rawTarget}".`,
          fix: 'Fix invalid "%" escape sequences in the target.',
        },
      },
    };
  }

  // 1. Fragment-only link (`#section`)
  if (decodedPath === '' && fragmentRaw !== null) {
    if (isMedia) {
      return {
        ref: {
          sourceKey: doc.key,
          file: doc.relPath,
          line,
          column,
          rawTarget,
          kind: 'asset',
          resolvedTarget: null,
          fragment: decodedFragment,
          viaAlias: null,
          _metaField: metaField,
          _issue: {
            severity: 'error',
            code: DIAGNOSTIC_CODES.INVALID_TARGET,
            message: `Media target "${rawTarget}" cannot be a fragment-only reference.`,
            fix: 'Point media attributes to a local asset file.',
          },
        },
      };
    }
    return {
      ref: {
        sourceKey: doc.key,
        file: doc.relPath,
        line,
        column,
        rawTarget,
        kind: 'url',
        resolvedTarget: doc.key,
        fragment: decodedFragment,
        viaAlias: null,
        _fragmentOnly: true,
        _query: query,
        _matchedSiteUrl: matchedSiteUrl,
      },
    };
  }

  // 2. Explicit media / asset target (`<img>`, `<video>`, `srcset`, `featuredImage`, `seo.image`, ...)
  if (isMedia) {
    if (decodedPath.startsWith('/') && isDynamicGeneratedRoute(decodedPath, reservedPaths)) {
      return {
        ref: {
          sourceKey: doc.key,
          file: doc.relPath,
          line,
          column,
          rawTarget,
          kind: 'asset',
          resolvedTarget: null,
          fragment: decodedFragment,
          viaAlias: null,
          _metaField: metaField,
          _issue: {
            severity: 'warning',
            code: DIAGNOSTIC_CODES.UNVERIFIED_DYNAMIC_TARGET,
            message: `Dynamic runtime target "${rawTarget}" cannot be verified statically without rendering.`,
            fix: 'Run "gutendocs build" to verify runtime assets, or store media inside your docs directory.',
          },
        },
      };
    }

    const fromRelDir = path.posix.dirname(doc.relPath);
    const assetResult = resolveDocsAssetPath(decodedPath, fromRelDir, docsRoot, realDocsRoot, assetCache);
    if (assetResult.status === 'ok') {
      return {
        ref: {
          sourceKey: doc.key,
          file: doc.relPath,
          line,
          column,
          rawTarget,
          kind: 'asset',
          resolvedTarget: assetResult.relDocsPath,
          fragment: decodedFragment,
          viaAlias: null,
          _metaField: metaField,
          _query: query,
        },
      };
    }
    return {
      ref: {
        sourceKey: doc.key,
        file: doc.relPath,
        line,
        column,
        rawTarget,
        kind: 'asset',
        resolvedTarget: assetResult.relDocsPath,
        fragment: decodedFragment,
        viaAlias: null,
        _metaField: metaField,
        _query: query,
        _issue: {
          severity: 'error',
          code:
            assetResult.status === 'unsafe'
              ? DIAGNOSTIC_CODES.UNSAFE_ASSET
              : DIAGNOSTIC_CODES.MISSING_ASSET,
          message: assetResult.reason,
          fix:
            assetResult.status === 'unsafe'
              ? 'Reference a regular non-symlink asset file strictly inside your configured docs directory.'
              : `Create "${assetResult.relDocsPath ?? rawTarget}" or fix the asset path.`,
        },
      },
    };
  }

  // 3. Relative Markdown source link (`./other.md`, `../guide/install.md`)
  if (!decodedPath.startsWith('/') && /\.md$/i.test(decodedPath)) {
    const baseDir = path.posix.dirname(doc.relPath);
    const baseParts = baseDir === '.' ? [] : baseDir.split('/').filter(Boolean);
    const segs = [...baseParts];
    let escaped = false;
    for (const seg of decodedPath.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (segs.length === 0) {
          escaped = true;
          break;
        }
        segs.pop();
      } else {
        segs.push(seg);
      }
    }
    if (escaped || segs.length === 0) {
      return {
        ref: {
          sourceKey: doc.key,
          file: doc.relPath,
          line,
          column,
          rawTarget,
          kind: 'markdown',
          resolvedTarget: null,
          fragment: decodedFragment,
          viaAlias: null,
          _query: query,
          _issue: {
            severity: 'error',
            code: DIAGNOSTIC_CODES.INVALID_TARGET,
            message: `Markdown link "${rawTarget}" escapes the docs directory.`,
            fix: 'Link to a Markdown document inside your configured docs directory.',
          },
        },
      };
    }
    const targetRelPath = segs.join('/');
    const targetDoc = byPath.get(targetRelPath) ?? null;
    return {
      ref: {
        sourceKey: doc.key,
        file: doc.relPath,
        line,
        column,
        rawTarget,
        kind: 'markdown',
        resolvedTarget: targetDoc ? targetDoc.key : null,
        fragment: decodedFragment,
        viaAlias: null,
        _query: query,
        _expectedRelPath: targetRelPath,
      },
    };
  }

  // 4. URL route OR non-`.md` local download asset (e.g. `./assets/spec.pdf`)
  const routeCheck = resolveRoutePath(decodedPath, doc.route);
  if (routeCheck.escaped) {
    return {
      ref: {
        sourceKey: doc.key,
        file: doc.relPath,
        line,
        column,
        rawTarget,
        kind: 'url',
        resolvedTarget: null,
        fragment: decodedFragment,
        viaAlias: null,
        _query: query,
        _matchedSiteUrl: matchedSiteUrl,
        _issue: {
          severity: 'error',
          code: DIAGNOSTIC_CODES.INVALID_TARGET,
          message: `Link target "${rawTarget}" traverses above the site root.`,
          fix: 'Use a valid site-root-relative route or relative path within the site.',
        },
      },
    };
  }

  const candidateRoute = routeCheck.route;
  const routeDoc = byRoute.get(candidateRoute.toLowerCase()) ?? null;
  const aliasInfo = !routeDoc ? (aliasMap.get(candidateRoute) ?? null) : null;
  const hasRouteMatch = Boolean(routeDoc || aliasInfo);

  const ext = path.posix.extname(decodedPath).toLowerCase();
  const isHtmlExt = ext === '.html' || ext === '.htm';
  const isForbiddenFileExt = FORBIDDEN_EXTS.has(ext);
  const looksLikeAsset =
    !isHtmlExt &&
    (ASSET_HINT_EXTS.has(ext) ||
      isForbiddenFileExt ||
      /(?:^|\/)assets\//i.test(decodedPath));

  // Check if relative link also resolves to a local asset file (to detect ambiguity or valid download asset)
  let localAssetCheck = null;
  if (!matchedSiteUrl && (!decodedPath.startsWith('/') || looksLikeAsset)) {
    const fromRelDir = path.posix.dirname(doc.relPath);
    localAssetCheck = resolveDocsAssetPath(decodedPath, fromRelDir, docsRoot, realDocsRoot, assetCache);
  }

  // Ambiguous target: matches BOTH a live route/alias AND an existing local asset file
  if (hasRouteMatch && localAssetCheck && localAssetCheck.status === 'ok') {
    return {
      ref: {
        sourceKey: doc.key,
        file: doc.relPath,
        line,
        column,
        rawTarget,
        kind: 'url',
        resolvedTarget: null,
        fragment: decodedFragment,
        viaAlias: null,
        _query: query,
        _matchedSiteUrl: matchedSiteUrl,
        _issue: {
          severity: 'error',
          code: DIAGNOSTIC_CODES.INVALID_TARGET,
          message: `Ambiguous target "${rawTarget}" matches both route "${candidateRoute}" and local asset "${localAssetCheck.relDocsPath}".`,
          fix: `Use an explicit route "${candidateRoute}" or move the asset under "assets/".`,
        },
      },
    };
  }

  // Exact route or alias match
  if (hasRouteMatch) {
    const targetKey = routeDoc ? routeDoc.key : aliasInfo.ownerKey;
    return {
      ref: {
        sourceKey: doc.key,
        file: doc.relPath,
        line,
        column,
        rawTarget,
        kind: 'url',
        resolvedTarget: targetKey,
        fragment: decodedFragment,
        viaAlias: aliasInfo ? aliasInfo.from : null,
        _query: query,
        _matchedSiteUrl: matchedSiteUrl,
        _resolvedRoute: candidateRoute,
      },
    };
  }

  // Configured root static files (e.g. `/install.sh`, `https://gutendocs.com/install.sh`)
  const effectiveStaticFiles = staticFiles ?? buildStaticFileSet(config);
  const matchedStaticFile = matchConfiguredStaticFile(
    decodedPath,
    routeCheck.rawNormalizedPath,
    effectiveStaticFiles,
  );
  if (matchedStaticFile) {
    return {
      ref: {
        sourceKey: doc.key,
        file: doc.relPath,
        line,
        column,
        rawTarget,
        kind: 'static',
        resolvedTarget: `/${matchedStaticFile}`,
        fragment: decodedFragment,
        viaAlias: null,
        _query: query,
        _matchedSiteUrl: matchedSiteUrl,
      },
    };
  }

  // Dynamic / build-generated route (e.g. `/sitemap.xml`, `/robots.txt`, `/feed.xml`, `/wp-content/...`, `/pagefind/`)
  if (isDynamicGeneratedRoute(routeCheck.rawNormalizedPath, reservedPaths)) {
    return {
      ref: {
        sourceKey: doc.key,
        file: doc.relPath,
        line,
        column,
        rawTarget,
        kind: 'url',
        resolvedTarget: null,
        fragment: decodedFragment,
        viaAlias: null,
        _query: query,
        _matchedSiteUrl: matchedSiteUrl,
        _issue: {
          severity: 'warning',
          code: DIAGNOSTIC_CODES.UNVERIFIED_DYNAMIC_TARGET,
          message: `Dynamic or build-generated target "${rawTarget}" cannot be verified statically.`,
          fix: 'Run "gutendocs build" to verify generated outputs.',
        },
      },
    };
  }

  // Local asset download link (e.g. `./assets/manual.pdf`, or forbidden `.php`/`.md` download link)
  if (localAssetCheck && (localAssetCheck.status === 'ok' || looksLikeAsset)) {
    if (localAssetCheck.status === 'ok') {
      return {
        ref: {
          sourceKey: doc.key,
          file: doc.relPath,
          line,
          column,
          rawTarget,
          kind: 'asset',
          resolvedTarget: localAssetCheck.relDocsPath,
          fragment: decodedFragment,
          viaAlias: null,
          _query: query,
        },
      };
    }
    return {
      ref: {
        sourceKey: doc.key,
        file: doc.relPath,
        line,
        column,
        rawTarget,
        kind: 'asset',
        resolvedTarget: localAssetCheck.relDocsPath,
        fragment: decodedFragment,
        viaAlias: null,
        _query: query,
        _issue: {
          severity: 'error',
          code:
            localAssetCheck.status === 'unsafe'
              ? DIAGNOSTIC_CODES.UNSAFE_ASSET
              : DIAGNOSTIC_CODES.MISSING_ASSET,
          message: localAssetCheck.reason,
          fix:
            localAssetCheck.status === 'unsafe'
              ? 'Reference a regular non-symlink asset file strictly inside your configured docs directory.'
              : `Create "${localAssetCheck.relDocsPath ?? rawTarget}" or fix the link path.`,
        },
      },
    };
  }

  // Unresolved route -> will emit `broken-link` during validation
  return {
    ref: {
      sourceKey: doc.key,
      file: doc.relPath,
      line,
      column,
      rawTarget,
      kind: 'url',
      resolvedTarget: null,
      fragment: decodedFragment,
      viaAlias: null,
      _query: query,
      _matchedSiteUrl: matchedSiteUrl,
      _resolvedRoute: candidateRoute,
    },
  };
}

function compareReferences(a, b) {
  const byFile = compareUtf8Bytes(String(a.file ?? ''), String(b.file ?? ''));
  if (byFile !== 0) return byFile;
  if (a.line !== b.line) return a.line - b.line;
  if (a.column !== b.column) return a.column - b.column;
  const byKind = compareUtf8Bytes(String(a.kind ?? ''), String(b.kind ?? ''));
  if (byKind !== 0) return byKind;
  return compareUtf8Bytes(String(a.rawTarget ?? ''), String(b.rawTarget ?? ''));
}

function toPublicReference(internalRef) {
  return {
    sourceKey: internalRef.sourceKey,
    file: internalRef.file,
    line: internalRef.line,
    column: internalRef.column,
    rawTarget: internalRef.rawTarget,
    kind: internalRef.kind,
    resolvedTarget: internalRef.resolvedTarget,
    fragment: internalRef.fragment,
    viaAlias: internalRef.viaAlias,
  };
}

/**
 * Synchronously build the complete read-only content graph for a Gutendocs project:
 * document discovery, heading/anchor extraction, alias validation, forward/reverse reference index,
 * and parent edge tracking.
 *
 * @param {object} config Validated Gutendocs config
 * @param {{
 *   contentAdapter?: { parseDocument: Function, serializeDocument?: Function },
 *   includeDrafts?: boolean,
 *   parseOptions?: object,
 *   blocks?: Map<string, object>|null,
 *   collectErrors?: boolean,
 * }} [options]
 */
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
      if (!collectErrors) {
        throw err;
      }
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
          fix: parsedErr.fix ?? 'Fix the invalid block.json or gutendocs.json under your blocks directory.',
        }),
      );
      discovered = discoverBlocks({});
    }
    if (!effectiveBlocks) {
      effectiveBlocks = discovered.blocks;
    }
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

  const documents = scanned.documents;
  const byKey = new Map();
  const byPath = new Map();
  const byRoute = new Map();
  const byRouteExact = new Map();
  const anchors = new Map();
  const headings = new Map();
  const dynamicBlocks = new Map();

  for (const doc of documents) {
    byKey.set(doc.key, doc);
    byPath.set(doc.relPath, doc);
    byRoute.set(doc.route.toLowerCase(), doc);
    byRouteExact.set(doc.route, doc);
    const extracted = extractHeadingsFromMarkdown(doc.parsedDocument, {
      blocks: effectiveBlocks,
      documentPath: doc.relPath,
    });
    anchors.set(doc.key, extracted.anchors);
    headings.set(doc.key, extracted.entries);
    dynamicBlocks.set(doc.key, extracted.dynamicBlocks);
    if (extracted.renderError) {
      const errMsg = extracted.renderError?.message ?? String(extracted.renderError);
      const lineMatch =
        doc.relPath && errMsg.startsWith(`${doc.relPath}:`)
          ? /^(\d+):/.exec(errMsg.slice(doc.relPath.length + 1))
          : null;
      extraDiagnostics.push(
        createDiagnostic({
          severity: 'error',
          code: DIAGNOSTIC_CODES.PARSE_INVALID,
          file: doc.relPath,
          line: lineMatch ? Number(lineMatch[1]) : 1,
          column: 1,
          target: extracted.dynamicBlocks[0] ?? null,
          message: errMsg,
          fix: extracted.renderError?.hint ?? 'Fix the block attributes to match its block.json schema.',
        }),
      );
    }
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
  const parentEdges = [];

  function pushReverse(targetKey, ref) {
    if (!targetKey) return;
    let list = reverseReferences.get(targetKey);
    if (!list) {
      list = [];
      reverseReferences.set(targetKey, list);
    }
    list.push(ref);
  }

  const sortedDocs = [...documents].sort((a, b) => compareUtf8Bytes(a.relPath, b.relPath));
  const staticFiles = buildStaticFileSet(config);
  const realDocsRoot = resolveRealDocsRoot(config?.paths?.docs ?? null);
  const assetCache = new Map();

  for (const doc of sortedDocs) {
    // Record parent edge (both explicit and inferred)
    const hasExplicitParent = Object.prototype.hasOwnProperty.call(doc.metadata, 'parent');
    if (doc.parentKey) {
      const loc = hasExplicitParent ? metadataLocation(doc, 'parent') : { line: 1, column: 1 };
      parentEdges.push({
        sourceKey: doc.key,
        targetKey: doc.parentKey,
        explicit: hasExplicitParent && doc.metadata.parent !== null,
        file: doc.relPath,
        line: loc.line,
        column: loc.column,
      });

      if (hasExplicitParent && doc.metadata.parent !== null) {
        const parentRef = {
          sourceKey: doc.key,
          file: doc.relPath,
          line: loc.line,
          column: loc.column,
          rawTarget: String(doc.metadata.parent),
          kind: 'parent',
          resolvedTarget: doc.parentKey,
          fragment: null,
          viaAlias: null,
        };
        internalReferences.push(parentRef);
        const pubRef = toPublicReference(parentRef);
        references.push(pubRef);
        pushReverse(doc.parentKey, pubRef);
      }
    }

    const rawRefs = collectRawDocumentReferences(doc);
    for (const raw of rawRefs) {
      const classified = classifyAndResolveReference({
        doc,
        raw,
        config,
        byPath,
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
  for (const list of reverseReferences.values()) {
    list.sort(compareReferences);
  }

  const diagnostics = sortDiagnostics([
    ...extraDiagnostics,
    ...(scanned.diagnostics ?? []),
    ...aliasDiagnostics,
  ]);

  return {
    config,
    documents,
    byKey,
    byPath,
    byRoute: byRouteExact,
    _byRouteLower: byRoute,
    anchors,
    headings,
    dynamicBlocks,
    aliasMap,
    redirects,
    references,
    reverseReferences,
    incoming: reverseReferences,
    parentEdges,
    diagnostics,
    _internalReferences: internalReferences,
  };
}

/**
 * Async convenience wrapper around `buildContentGraph`.
 */
export async function loadContentGraph(config, options = {}) {
  return buildContentGraph(config, options);
}

function validateConfigSeoAssets(cfg, diagnostics) {
  if (!cfg || !cfg.paths?.docs) return;
  const extracted = extractConfigAssets(cfg);
  const checks =
    extracted.length > 0
      ? extracted.map((a) => ({
          key: a.field,
          value: a.rawPath,
          line: a.line ?? 1,
          column: a.column ?? 1,
        }))
      : [];

  if (checks.length === 0) {
    if (cfg.defaults?.seo?.image !== undefined && cfg.defaults.seo.image !== null) {
      checks.push({
        key: 'defaults.seo.image',
        value: cfg.defaults.seo.image,
        line: 1,
        column: 1,
      });
    }

    if (cfg.contentTypes && typeof cfg.contentTypes === 'object') {
      const folders = Object.keys(cfg.contentTypes).sort(compareUtf8Bytes);
      for (const folder of folders) {
        const img = cfg.contentTypes[folder]?.seo?.image;
        if (img !== undefined && img !== null) {
          checks.push({
            key: `contentTypes.${folder}.seo.image`,
            value: img,
            line: 1,
            column: 1,
          });
        }
      }
    }
  }

  for (const { key, value, line = 1, column = 1 } of checks) {
    const raw = String(value);
    const trimmed = raw.trim();
    if (!trimmed || SCHEME_RE.test(trimmed) || trimmed.startsWith('//')) {
      diagnostics.push(
        createDiagnostic({
          severity: 'error',
          code: DIAGNOSTIC_CODES.UNSAFE_ASSET,
          file: 'gutendocs.json',
          line,
          column,
          target: raw,
          message: `Invalid ${key} ("${raw}"): expected a local regular image file inside "${cfg.relativePaths?.docs ?? 'docs'}/".`,
          fix: `Point ${key} to a local asset inside your configured docs directory.`,
        }),
      );
      continue;
    }

    const res = resolveDocsAssetPath(trimmed, '', cfg.paths.docs);
    if (res.status !== 'ok') {
      diagnostics.push(
        createDiagnostic({
          severity: 'error',
          code:
            res.status === 'unsafe'
              ? DIAGNOSTIC_CODES.UNSAFE_ASSET
              : DIAGNOSTIC_CODES.MISSING_ASSET,
          file: 'gutendocs.json',
          line,
          column,
          target: raw,
          message: `Invalid ${key}: ${res.reason}`,
          fix:
            res.status === 'unsafe'
              ? `Point ${key} to a regular non-symlink file strictly inside "${cfg.relativePaths?.docs ?? 'docs'}/".`
              : `Create "${res.relDocsPath ?? raw}" inside "${cfg.relativePaths?.docs ?? 'docs'}/" or update ${key}.`,
        }),
      );
    }
  }
}

function dedupeDiagnostics(list) {
  const seen = new Set();
  const result = [];
  for (const diag of sortDiagnostics(list)) {
    const key = `${diag.severity}|${diag.code}|${diag.file}|${diag.line}|${diag.column}|${diag.target ?? ''}|${diag.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(diag);
  }
  return result;
}

/**
 * Validate every reference, anchor, asset, alias, and config-level SEO asset in the content graph.
 * Combines discovery, alias, and graph validation diagnostics into one deterministically sorted list.
 *
 * @param {ReturnType<typeof buildContentGraph>} graph
 * @param {{ config?: object }} [options]
 * @returns {{
 *   ok: boolean,
 *   errors: Array<ReturnType<typeof createDiagnostic>>,
 *   warnings: Array<ReturnType<typeof createDiagnostic>>,
 *   diagnostics: Array<ReturnType<typeof createDiagnostic>>,
 * }}
 */
export function validateContentGraph(graph, { config } = {}) {
  const cfg = config ?? graph.config;
  const allDiagnostics = [...(graph.diagnostics ?? [])];

  // Validate config-level SEO image assets even when graph.documents is empty
  validateConfigSeoAssets(cfg, allDiagnostics);

  const internalRefs = graph._internalReferences ?? graph.references ?? [];
  for (const ref of internalRefs) {
    if (ref.kind === 'parent') continue;

    if (ref._issue) {
      allDiagnostics.push(
        createDiagnostic({
          severity: ref._issue.severity,
          code: ref._issue.code,
          file: ref.file,
          line: ref.line,
          column: ref.column,
          target: ref.rawTarget,
          message: ref._issue.message,
          fix: ref._issue.fix ?? null,
        }),
      );
      continue;
    }

    if (ref.kind === 'asset' || ref.kind === 'static') {
      continue;
    }

    // Broken link (unresolved markdown or url destination)
    if (!ref.resolvedTarget) {
      allDiagnostics.push(
        createDiagnostic({
          severity: 'error',
          code: DIAGNOSTIC_CODES.BROKEN_LINK,
          file: ref.file,
          line: ref.line,
          column: ref.column,
          target: ref.rawTarget,
          message: `Broken internal link "${ref.rawTarget}": destination document does not exist.`,
          fix: 'Update the link to an existing document route or relative Markdown file.',
        }),
      );
      continue;
    }

    const sourceDoc = graph.byKey.get(ref.sourceKey);
    const targetDoc = graph.byKey.get(ref.resolvedTarget);
    if (!targetDoc) {
      allDiagnostics.push(
        createDiagnostic({
          severity: 'error',
          code: DIAGNOSTIC_CODES.BROKEN_LINK,
          file: ref.file,
          line: ref.line,
          column: ref.column,
          target: ref.rawTarget,
          message: `Broken internal link "${ref.rawTarget}": target "${ref.resolvedTarget}" not found.`,
          fix: 'Update the link to an existing published document.',
        }),
      );
      continue;
    }

    const sourceStatus = sourceDoc?.metadata?.status ?? 'publish';
    const targetStatus = targetDoc?.metadata?.status ?? 'publish';

    // Published document linking to a draft (directly or through a draft's alias)
    if (sourceStatus === 'publish' && targetStatus === 'draft') {
      allDiagnostics.push(
        createDiagnostic({
          severity: 'error',
          code: DIAGNOSTIC_CODES.DRAFT_LINK,
          file: ref.file,
          line: ref.line,
          column: ref.column,
          target: ref.rawTarget,
          message: `Published document "${ref.file}" links to draft "${targetDoc.relPath}".`,
          fix: `Publish "${targetDoc.relPath}" or remove the link from "${ref.file}".`,
        }),
      );
      continue;
    }

    // Valid link pointing through an alias -> warning with direct canonical replacement
    if (ref.viaAlias) {
      const query = ref._query ?? '';
      const hash = ref.fragment !== null ? `#${encodeURIComponent(ref.fragment)}` : '';
      const rawHash = splitUrlParts(ref.rawTarget).hash;
      const canonicalReplacement = ref._matchedSiteUrl && cfg?.siteUrl
        ? `${joinSiteUrl(cfg.siteUrl, targetDoc.route)}${query}${rawHash || hash}`
        : `${targetDoc.route}${query}${rawHash || hash}`;
      allDiagnostics.push(
        createDiagnostic({
          severity: 'warning',
          code: DIAGNOSTIC_CODES.ALIAS_LINK,
          file: ref.file,
          line: ref.line,
          column: ref.column,
          target: ref.rawTarget,
          message: `Link "${ref.rawTarget}" resolves through alias "${ref.viaAlias}" to "${targetDoc.route}".`,
          fix: `Replace "${ref.rawTarget}" with canonical route "${canonicalReplacement}".`,
        }),
      );
    }

    // Verify non-empty decoded fragment against final target's anchor set
    if (ref.fragment !== null && ref.fragment.length > 0) {
      const targetAnchors = graph.anchors.get(targetDoc.key);
      if (!targetAnchors || !targetAnchors.has(ref.fragment)) {
        const targetDynamicBlocks = graph.dynamicBlocks?.get(targetDoc.key) ?? [];
        if (targetDynamicBlocks.length > 0) {
          const blockList = targetDynamicBlocks.join(', ');
          allDiagnostics.push(
            createDiagnostic({
              severity: 'warning',
              code: DIAGNOSTIC_CODES.UNVERIFIED_DYNAMIC_TARGET,
              file: ref.file,
              line: ref.line,
              column: ref.column,
              target: ref.rawTarget,
              message: `Anchor "#${ref.fragment}" on target "${targetDoc.route}" (${targetDoc.relPath}) cannot be verified statically because the target contains dynamic block(s): ${blockList}.`,
              fix: `Run "gutendocs build" to verify runtime anchors on "${targetDoc.relPath}".`,
            }),
          );
        } else {
          allDiagnostics.push(
            createDiagnostic({
              severity: 'error',
              code: DIAGNOSTIC_CODES.BROKEN_ANCHOR,
              file: ref.file,
              line: ref.line,
              column: ref.column,
              target: ref.rawTarget,
              message: `Broken anchor "#${ref.fragment}" on target "${targetDoc.route}" (${targetDoc.relPath}).`,
              fix: `Check heading IDs in "${targetDoc.relPath}" or remove "#${ref.fragment}".`,
            }),
          );
        }
      }
    }
  }

  const diagnostics = dedupeDiagnostics(allDiagnostics);
  const errors = diagnostics.filter((d) => d.severity === 'error');
  const warnings = diagnostics.filter((d) => d.severity === 'warning');

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    diagnostics,
  };
}

/**
 * Validate final rendered HTML links and fragments after WordPress rendering and asset rewriting,
 * checking plugin-generated links and anchors against `allRenderedAnchors`.
 *
 * @param {ReturnType<typeof buildContentGraph>} graph
 * @param {{
 *   key: string,
 *   html: string,
 *   allRenderedAnchors?: Map<string, Set<string>>,
 * }} options
 * @returns {Array<ReturnType<typeof createDiagnostic>>}
 */
export function diagnoseRenderedLinks(graph, { key, html, allRenderedAnchors } = {}) {
  const doc = graph?.byKey?.get(key);
  if (!doc || typeof html !== 'string') return [];

  const cfg = graph.config;
  const siteUrl = cfg?.siteUrl ?? null;
  const reservedPaths = getReservedOutputPaths(cfg);
  const staticFiles = buildStaticFileSet(cfg);
  const byRouteLower =
    graph._byRouteLower ??
    new Map([...graph.byRoute.entries()].map(([route, d]) => [route.toLowerCase(), d]));

  const ast = /<!doctype|<html\b|<body\b/i.test(html)
    ? parse5.parse(html, { sourceCodeLocationInfo: true })
    : parse5.parseFragment(html, { sourceCodeLocationInfo: true });

  const diagnostics = [];

  function walk(node, inPreviewNavSlot = false) {
    if (!node) return;
    if (node.nodeName === '#comment') return;
    if (node.tagName && SKIP_HTML_TAGS.has(node.tagName.toLowerCase())) return;

    const slotAttr =
      node.tagName && Array.isArray(node.attrs)
        ? node.attrs.find((a) => a.name.toLowerCase() === 'data-gutendocs')?.value
        : null;
    const isNavSlot =
      inPreviewNavSlot || slotAttr === 'sidebar' || slotAttr === 'prev-next';

    if (node.tagName && (node.tagName === 'a' || node.tagName === 'area') && Array.isArray(node.attrs)) {
      const hrefAttr = node.attrs.find((a) => a.name.toLowerCase() === 'href');
      if (hrefAttr) {
        const rawHref = hrefAttr.value;
        const trimmed = rawHref.trim();
        const attrLoc = node.sourceCodeLocation?.attrs?.href;
        const line = attrLoc?.startLine ?? 1;
        const column = attrLoc?.startCol ?? 1;

        if (!trimmed) {
          diagnostics.push(
            createDiagnostic({
              severity: 'error',
              code: DIAGNOSTIC_CODES.INVALID_TARGET,
              file: doc.relPath,
              line,
              column,
              target: rawHref,
              message: 'Empty href attribute in rendered HTML.',
              fix: 'Provide a valid link destination.',
            }),
          );
        } else {
          let working = trimmed;
          let matchedSiteUrl = false;
          let isExternal = false;

          if (/^https?:\/\//i.test(trimmed)) {
            let stripped = null;
            try {
              stripped = stripSiteUrlPrefix(siteUrl, trimmed);
            } catch (err) {
              diagnostics.push(
                createDiagnostic({
                  severity: 'error',
                  code: DIAGNOSTIC_CODES.INVALID_TARGET,
                  file: doc.relPath,
                  line,
                  column,
                  target: rawHref,
                  message: err?.message ?? `Invalid same-site rendered link "${rawHref}".`,
                  fix: 'Use a clean normalized same-site URL without dot segments, backslashes, or encoded separators.',
                }),
              );
              isExternal = true;
            }
            if (!isExternal) {
              if (stripped !== null) {
                working = stripped;
                matchedSiteUrl = true;
              } else {
                isExternal = true;
              }
            }
          } else if (trimmed.startsWith('//')) {
            isExternal = true;
          } else if (SCHEME_RE.test(trimmed)) {
            const scheme = SCHEME_RE.exec(trimmed)[0].toLowerCase();
            if (EXTERNAL_SCHEMES.has(scheme)) {
              isExternal = true;
            } else {
              diagnostics.push(
                createDiagnostic({
                  severity: 'error',
                  code: DIAGNOSTIC_CODES.INVALID_TARGET,
                  file: doc.relPath,
                  line,
                  column,
                  target: rawHref,
                  message: `Unsupported URL scheme "${scheme}" in rendered link "${rawHref}".`,
                  fix: 'Use a valid internal route or external URL.',
                }),
              );
              isExternal = true;
            }
          }

          if (!isExternal) {
            const { pathPart, query, fragmentRaw, hash } = splitUrlParts(working);

            if (
              BAD_PERCENT_RE.test(pathPart) ||
              (fragmentRaw !== null && BAD_PERCENT_RE.test(fragmentRaw)) ||
              ENCODED_SEP_RE.test(pathPart) ||
              pathPart.includes('\\')
            ) {
              diagnostics.push(
                createDiagnostic({
                  severity: 'error',
                  code: DIAGNOSTIC_CODES.INVALID_TARGET,
                  file: doc.relPath,
                  line,
                  column,
                  target: rawHref,
                  message: `Invalid encoding or path separator in rendered link "${rawHref}".`,
                  fix: 'Use valid UTF-8 URL encoding without encoded path separators.',
                }),
              );
            } else {
              let decodedPath = '';
              let decodedFragment = null;
              let decodeFailed = false;
              try {
                decodedPath = decodeURIComponent(pathPart);
                if (fragmentRaw !== null) decodedFragment = decodeURIComponent(fragmentRaw);
              } catch {
                decodeFailed = true;
              }

              if (decodeFailed) {
                diagnostics.push(
                  createDiagnostic({
                    severity: 'error',
                    code: DIAGNOSTIC_CODES.INVALID_TARGET,
                    file: doc.relPath,
                    line,
                    column,
                    target: rawHref,
                    message: `Malformed percent-encoding in rendered link "${rawHref}".`,
                    fix: 'Fix invalid "%" escape sequences.',
                  }),
                );
              } else if (decodedPath === '' && fragmentRaw !== null) {
                // Fragment-only link on current page
                if (decodedFragment.length > 0) {
                  const ownAnchors = allRenderedAnchors?.get(doc.key) ?? graph.anchors.get(doc.key);
                  if (!ownAnchors || !ownAnchors.has(decodedFragment)) {
                    diagnostics.push(
                      createDiagnostic({
                        severity: 'error',
                        code: DIAGNOSTIC_CODES.BROKEN_ANCHOR,
                        file: doc.relPath,
                        line,
                        column,
                        target: rawHref,
                        message: `Broken anchor "#${decodedFragment}" in rendered page "${doc.route}".`,
                        fix: `Ensure element id="${decodedFragment}" exists on "${doc.route}".`,
                      }),
                    );
                  }
                }
              } else {
                const routeCheck = resolveRoutePath(decodedPath, doc.route);
                if (routeCheck.escaped) {
                  diagnostics.push(
                    createDiagnostic({
                      severity: 'error',
                      code: DIAGNOSTIC_CODES.INVALID_TARGET,
                      file: doc.relPath,
                      line,
                      column,
                      target: rawHref,
                      message: `Rendered link "${rawHref}" traverses above the site root.`,
                      fix: 'Use a valid internal path.',
                    }),
                  );
                } else {
                  const normPath = routeCheck.rawNormalizedPath;
                  const lowerNorm = normPath.toLowerCase();
                  // Skip already-exported static assets, configured staticFiles, & build-generated reserved files
                  const isStaticExportAsset =
                    lowerNorm.startsWith('/assets/') ||
                    lowerNorm.startsWith('/pagefind/') ||
                    isDynamicGeneratedRoute(normPath, reservedPaths) ||
                    matchConfiguredStaticFile(decodedPath, normPath, staticFiles) !== null;

                  if (!isStaticExportAsset) {
                    const candidateRoute = routeCheck.route;
                    const routeDoc = byRouteLower.get(candidateRoute.toLowerCase()) ?? null;
                    const aliasInfo = !routeDoc ? (graph.aliasMap?.get(candidateRoute) ?? null) : null;
                    const targetDoc = routeDoc ?? (aliasInfo ? graph.byKey.get(aliasInfo.ownerKey) : null);

                    if (!targetDoc) {
                      diagnostics.push(
                        createDiagnostic({
                          severity: 'error',
                          code: DIAGNOSTIC_CODES.BROKEN_LINK,
                          file: doc.relPath,
                          line,
                          column,
                          target: rawHref,
                          message: `Broken link "${rawHref}" (resolved to "${candidateRoute}") in rendered page "${doc.route}".`,
                          fix: 'Update the link to an existing route.',
                        }),
                      );
                    } else {
                      const sourceStatus = doc.metadata?.status ?? 'publish';
                      const targetStatus = targetDoc.metadata?.status ?? 'publish';
                      if (sourceStatus === 'publish' && targetStatus === 'draft' && !isNavSlot) {
                        diagnostics.push(
                          createDiagnostic({
                            severity: 'error',
                            code: DIAGNOSTIC_CODES.DRAFT_LINK,
                            file: doc.relPath,
                            line,
                            column,
                            target: rawHref,
                            message: `Published rendered page "${doc.route}" links to draft "${targetDoc.relPath}".`,
                            fix: `Publish "${targetDoc.relPath}" or remove the link.`,
                          }),
                        );
                      } else {
                        if (aliasInfo) {
                          const canonical = matchedSiteUrl && siteUrl
                            ? `${joinSiteUrl(siteUrl, targetDoc.route)}${query}${hash}`
                            : `${targetDoc.route}${query}${hash}`;
                          diagnostics.push(
                            createDiagnostic({
                              severity: 'warning',
                              code: DIAGNOSTIC_CODES.ALIAS_LINK,
                              file: doc.relPath,
                              line,
                              column,
                              target: rawHref,
                              message: `Rendered link "${rawHref}" resolves through alias "${aliasInfo.from}" to "${targetDoc.route}".`,
                              fix: `Replace "${rawHref}" with "${canonical}".`,
                            }),
                          );
                        }
                        if (decodedFragment !== null && decodedFragment.length > 0) {
                          const targetAnchors =
                            allRenderedAnchors?.get(targetDoc.key) ?? graph.anchors.get(targetDoc.key);
                          if (!targetAnchors || !targetAnchors.has(decodedFragment)) {
                            diagnostics.push(
                              createDiagnostic({
                                severity: 'error',
                                code: DIAGNOSTIC_CODES.BROKEN_ANCHOR,
                                file: doc.relPath,
                                line,
                                column,
                                target: rawHref,
                                message: `Broken anchor "#${decodedFragment}" on rendered target "${targetDoc.route}".`,
                                fix: `Verify heading or element id="${decodedFragment}" on "${targetDoc.route}".`,
                              }),
                            );
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }

    if (Array.isArray(node.childNodes)) {
      for (const child of node.childNodes) {
        walk(child, isNavSlot);
      }
    }
  }

  walk(ast, false);
  return dedupeDiagnostics(diagnostics);
}

function rebaseRelativeFile(fromRelFile, toRelFile, originalRaw) {
  const { query, hash } = splitUrlParts(originalRaw);
  const fromDir = path.posix.dirname(fromRelFile);
  let rel = path.posix.relative(fromDir, toRelFile);
  if (!rel) rel = path.posix.basename(toRelFile);
  if (!rel.startsWith('../') && !rel.startsWith('./') && originalRaw.trim().startsWith('./')) {
    rel = `./${rel}`;
  }
  return `${rel}${query}${hash}`;
}

function rebaseRelativeRoute(fromRoute, toRoute, originalRaw) {
  const { query, hash } = splitUrlParts(originalRaw);
  const fromDir = fromRoute === '/' ? '' : fromRoute.replace(/^\/+|\/+$/g, '');
  const toDir = toRoute === '/' ? '' : toRoute.replace(/^\/+|\/+$/g, '');
  if (fromDir === toDir) {
    return `./${query}${hash}`;
  }
  const rel = path.posix.relative(fromDir || '.', toDir || '.');
  if (!rel || rel === '.') {
    return `./${query}${hash}`;
  }
  const normalized = `${rel.replace(/\/+$/, '')}/`;
  return `${normalized}${query}${hash}`;
}

function computeAssetHashOrNull(docsRoot, docsRelPath, realDocsRoot = null) {
  if (!docsRoot || !docsRelPath) return null;
  const check = resolveDocsAssetPath(docsRelPath, '', docsRoot, realDocsRoot);
  if (check.status !== 'ok') return null;
  try {
    return sha256Hex(readFileSync(check.absPath));
  } catch {
    return null;
  }
}

/**
 * Compute a read-only rename/move impact report for moving `oldKey` to `proposedKey`.
 *
 * @param {ReturnType<typeof buildContentGraph>} graph
 * @param {{
 *   oldKey: string,
 *   proposedKey: string,
 *   baseHash?: string|null,
 *   config?: object,
 * }} options
 */
export function computeRenameImpact(graph, { oldKey, proposedKey, baseHash = null, config } = {}) {
  const cfg = config ?? graph.config;
  const contentTypes = getContentTypes(cfg);
  const typeByFolder = new Map(contentTypes.map((ct) => [ct.folder, ct]));
  const reservedPaths = getReservedOutputPaths(cfg);
  const byRouteLower =
    graph._byRouteLower ??
    new Map([...graph.byRoute.entries()].map(([route, d]) => [route.toLowerCase(), d]));

  const oldDoc = graph.byKey.get(oldKey) ?? null;
  const oldRoute = oldDoc?.route ?? null;
  const blockers = [];

  if (!oldDoc) {
    blockers.push(
      createDiagnostic({
        severity: 'error',
        code: DIAGNOSTIC_CODES.BROKEN_LINK,
        file: String(oldKey ?? ''),
        line: 1,
        column: 1,
        target: oldKey,
        message: `Source document "${oldKey}" does not exist in the content graph.`,
        fix: 'Refresh the document list and retry.',
      }),
    );
  }

  let proposedFolder = null;
  let proposedStem = null;
  let proposedRoute = null;
  let proposedRelPath = null;
  let proposedValid = true;

  if (
    typeof proposedKey !== 'string' ||
    proposedKey.length === 0 ||
    proposedKey.includes('\\') ||
    proposedKey.includes('\0') ||
    proposedKey.startsWith('/') ||
    proposedKey.endsWith('/') ||
    proposedKey.includes('..') ||
    proposedKey.endsWith('.md')
  ) {
    proposedValid = false;
    blockers.push(
      createDiagnostic({
        severity: 'error',
        code: DIAGNOSTIC_CODES.INVALID_TARGET,
        file: oldDoc?.relPath ?? String(oldKey ?? ''),
        line: 1,
        column: 1,
        target: String(proposedKey ?? ''),
        message: `Invalid proposed document key "${proposedKey}".`,
        fix: 'Use a valid "<folder>/<stem>" path without traversal, backslashes, or ".md" suffix.',
      }),
    );
  } else {
    const slashIdx = proposedKey.indexOf('/');
    if (slashIdx <= 0 || slashIdx === proposedKey.length - 1) {
      proposedValid = false;
      blockers.push(
        createDiagnostic({
          severity: 'error',
          code: DIAGNOSTIC_CODES.INVALID_TARGET,
          file: oldDoc?.relPath ?? String(oldKey ?? ''),
          line: 1,
          column: 1,
          target: proposedKey,
          message: `Invalid proposed document key "${proposedKey}": expected "<folder>/<stem>".`,
          fix: 'Specify both the content type folder and document stem.',
        }),
      );
    } else {
      proposedFolder = proposedKey.slice(0, slashIdx);
      proposedStem = proposedKey.slice(slashIdx + 1);
      proposedRelPath = `${proposedKey}.md`;

      if (!typeByFolder.has(proposedFolder)) {
        proposedValid = false;
        blockers.push(
          createDiagnostic({
            severity: 'error',
            code: DIAGNOSTIC_CODES.INVALID_TARGET,
            file: oldDoc?.relPath ?? String(oldKey ?? ''),
            line: 1,
            column: 1,
            target: proposedKey,
            message: `Unknown content type folder "${proposedFolder}" in "${proposedKey}".`,
            fix: 'Keep the document inside a configured content type folder.',
          }),
        );
      } else if (oldDoc && proposedFolder !== oldDoc.folder) {
        proposedValid = false;
        blockers.push(
          createDiagnostic({
            severity: 'error',
            code: DIAGNOSTIC_CODES.INVALID_TARGET,
            file: oldDoc.relPath,
            line: 1,
            column: 1,
            target: proposedKey,
            message: `Cannot move "${oldDoc.relPath}" across content types ("${oldDoc.folder}" -> "${proposedFolder}").`,
            fix: `Keep the destination inside "${oldDoc.folder}/".`,
          }),
        );
      }

      const stemCheck = validateStem(proposedStem);
      if (!stemCheck.valid) {
        proposedValid = false;
        blockers.push(
          createDiagnostic({
            severity: 'error',
            code: DIAGNOSTIC_CODES.INVALID_TARGET,
            file: oldDoc?.relPath ?? String(oldKey ?? ''),
            line: 1,
            column: 1,
            target: proposedKey,
            message: `Invalid destination stem "${proposedStem}": ${stemCheck.reason}`,
            fix: 'Use lowercase ASCII letters, digits, and interior hyphens.',
          }),
        );
      }

      if (proposedValid) {
        proposedRoute = computeCanonicalRoute(proposedFolder, proposedStem);

        // Check reserved output paths
        const strippedProposed = proposedRoute.replace(/^\/+|\/+$/g, '').toLowerCase();
        for (const res of reservedPaths) {
          const normRes = String(res).replace(/^\/+|\/+$/g, '').toLowerCase();
          if (strippedProposed === normRes || strippedProposed.startsWith(`${normRes}/`)) {
            blockers.push(
              createDiagnostic({
                severity: 'error',
                code: DIAGNOSTIC_CODES.ROUTE_CONFLICT,
                file: oldDoc?.relPath ?? String(oldKey ?? ''),
                line: 1,
                column: 1,
                target: proposedRoute,
                message: `Destination route "${proposedRoute}" collides with reserved output path "/${normRes}".`,
                fix: `Choose a destination outside "/${normRes}".`,
              }),
            );
            break;
          }
        }

        // Check occupied path in graph or on disk
        if (proposedKey !== oldKey) {
          if (graph.byKey.has(proposedKey)) {
            blockers.push(
              createDiagnostic({
                severity: 'error',
                code: DIAGNOSTIC_CODES.ROUTE_CONFLICT,
                file: oldDoc?.relPath ?? String(oldKey ?? ''),
                line: 1,
                column: 1,
                target: proposedKey,
                message: `Destination "${proposedRelPath}" is already occupied.`,
                fix: 'Choose an unused destination file path.',
              }),
            );
          } else if (cfg?.paths?.docs) {
            const destAbs = path.join(cfg.paths.docs, ...proposedRelPath.split('/'));
            if (existsSync(destAbs)) {
              blockers.push(
                createDiagnostic({
                  severity: 'error',
                  code: DIAGNOSTIC_CODES.ROUTE_CONFLICT,
                  file: oldDoc?.relPath ?? String(oldKey ?? ''),
                  line: 1,
                  column: 1,
                  target: proposedKey,
                  message: `Destination file "${proposedRelPath}" already exists on disk.`,
                  fix: 'Choose an unused destination file path.',
                }),
              );
            }
          }
        }

        // Check route collision with another live document
        const routeOwner = byRouteLower.get(proposedRoute.toLowerCase());
        if (routeOwner && routeOwner.key !== oldKey) {
          blockers.push(
            createDiagnostic({
              severity: 'error',
              code: DIAGNOSTIC_CODES.ROUTE_CONFLICT,
              file: oldDoc?.relPath ?? String(oldKey ?? ''),
              line: 1,
              column: 1,
              target: proposedRoute,
              message: `Destination route "${proposedRoute}" is already owned by "${routeOwner.relPath}".`,
              fix: 'Choose a destination with a unique public route.',
            }),
          );
        }

        // Check route collision with another document's alias
        const existingAlias = graph.aliasMap?.get(proposedRoute);
        if (existingAlias && existingAlias.ownerKey !== oldKey) {
          blockers.push(
            createDiagnostic({
              severity: 'error',
              code: DIAGNOSTIC_CODES.ALIAS_COLLISION,
              file: oldDoc?.relPath ?? String(oldKey ?? ''),
              line: 1,
              column: 1,
              target: proposedRoute,
              message: `Destination route "${proposedRoute}" is already claimed as an alias by "${existingAlias.file}".`,
              fix: `Remove alias "${proposedRoute}" from "${existingAlias.file}" or choose another route.`,
            }),
          );
        }
      }
    }
  }

  // Hard stop: explicit children referencing oldKey as parent
  if (oldDoc && proposedKey !== oldKey) {
    for (const edge of graph.parentEdges ?? []) {
      if (edge.explicit && edge.targetKey === oldKey && edge.sourceKey !== oldKey) {
        blockers.push(
          createDiagnostic({
            severity: 'error',
            code: DIAGNOSTIC_CODES.PARENT_INVALID,
            file: edge.file,
            line: edge.line,
            column: edge.column,
            target: oldDoc.stem,
            message: `Child document "${edge.file}" explicitly sets parent "${oldDoc.stem}".`,
            fix: `Update or clear "parent" in "${edge.file}" before moving "${oldDoc.relPath}".`,
          }),
        );
      }
    }
  }

  // Check whether keeping oldRoute as an alias on the moved document is valid
  let oldRouteAliasBlocked = false;
  if (oldDoc && oldRoute && proposedRoute && oldRoute !== proposedRoute) {
    try {
      normalizeAliasRoute(oldRoute, reservedPaths);
    } catch {
      oldRouteAliasBlocked = true;
    }
    const existingOldAlias = graph.aliasMap?.get(oldRoute);
    if (existingOldAlias && existingOldAlias.ownerKey !== oldKey) {
      oldRouteAliasBlocked = true;
      blockers.push(
        createDiagnostic({
          severity: 'error',
          code: DIAGNOSTIC_CODES.ALIAS_COLLISION,
          file: existingOldAlias.file,
          line: existingOldAlias.line,
          column: existingOldAlias.column,
          target: oldRoute,
          message: `Old route "${oldRoute}" is already claimed as an alias by "${existingOldAlias.file}".`,
          fix: `Remove the conflicting alias "${oldRoute}" from "${existingOldAlias.file}".`,
        }),
      );
    }
    const liveOldOwner = byRouteLower.get(oldRoute.toLowerCase());
    if (liveOldOwner && liveOldOwner.key !== oldKey) {
      oldRouteAliasBlocked = true;
    }
  }

  const sortedBlockers = dedupeDiagnostics(blockers);
  const canKeepAlias = Boolean(
    oldDoc &&
      oldRoute &&
      proposedRoute &&
      oldRoute !== proposedRoute &&
      !oldRouteAliasBlocked &&
      sortedBlockers.length === 0,
  );

  // Single pass over internalRefs: collect incoming, outgoing, and referenced asset paths together
  const incoming = [];
  const outgoing = [];
  const assetPathSet = new Set();
  const internalRefs = graph._internalReferences ?? graph.references ?? [];
  const routeChanged = Boolean(oldRoute && proposedRoute && oldRoute !== proposedRoute);
  const realDocsRoot = resolveRealDocsRoot(cfg?.paths?.docs ?? null);
  const computeOutgoing = Boolean(oldDoc && proposedRelPath && proposedRoute && proposedKey !== oldKey);
  const oldDir = oldDoc ? path.posix.dirname(oldDoc.relPath) : '';
  const newDir = proposedRelPath ? path.posix.dirname(proposedRelPath) : '';

  for (const ref of internalRefs) {
    if (ref.kind === 'asset' && typeof ref.resolvedTarget === 'string' && ref.resolvedTarget.length > 0) {
      assetPathSet.add(ref.resolvedTarget);
    }

    // 1. Incoming references to oldKey
    if (
      oldDoc &&
      ref.resolvedTarget === oldKey &&
      ref.kind !== 'asset' &&
      ref.kind !== 'static' &&
      !(ref.sourceKey === oldKey && ref._fragmentOnly) &&
      (routeChanged || ref.kind !== 'url')
    ) {
      const sourceDoc = graph.byKey.get(ref.sourceKey);
      let replacement = null;
      let aliasHelps = false;

      if (ref.kind === 'parent') {
        aliasHelps = false;
        if (proposedStem && sourceDoc && proposedFolder === sourceDoc.folder) {
          replacement = proposedStem;
        }
      } else if (ref.kind === 'markdown') {
        aliasHelps = false;
        if (proposedRelPath && sourceDoc) {
          const fromFile = ref.sourceKey === oldKey ? proposedRelPath : sourceDoc.relPath;
          replacement = rebaseRelativeFile(fromFile, proposedRelPath, ref.rawTarget);
        }
      } else if (ref.kind === 'url') {
        aliasHelps = ref.viaAlias ? true : canKeepAlias;
        if (proposedRoute) {
          const { query, hash } = splitUrlParts(ref.rawTarget);
          if (ref._matchedSiteUrl && cfg?.siteUrl) {
            replacement = `${joinSiteUrl(cfg.siteUrl, proposedRoute)}${query}${hash}`;
          } else if (ref.rawTarget.trim().startsWith('/')) {
            replacement = `${proposedRoute}${query}${hash}`;
          } else if (sourceDoc) {
            const fromRoute = ref.sourceKey === oldKey ? proposedRoute : sourceDoc.route;
            replacement = rebaseRelativeRoute(fromRoute, proposedRoute, ref.rawTarget);
          }
        }
      }

      incoming.push({
        ...toPublicReference(ref),
        replacement,
        aliasHelps,
      });
    }

    // 2. Outgoing references on oldDoc whose resolution changes at proposedKey
    if (computeOutgoing && ref.sourceKey === oldKey && ref.kind !== 'parent' && !ref._fragmentOnly) {
      const trimmed = ref.rawTarget.trim();
      const { pathPart } = splitUrlParts(trimmed);
      let decodedPathPart = pathPart;
      try {
        decodedPathPart = decodeURIComponent(pathPart);
      } catch {
        // Keep raw pathPart when percent-encoding is malformed
      }

      if (ref.kind === 'markdown') {
        if (oldDir !== newDir || ref.resolvedTarget === oldKey) {
          const targetDoc = ref.resolvedTarget ? graph.byKey.get(ref.resolvedTarget) : null;
          const destRel =
            ref.resolvedTarget === oldKey
              ? proposedRelPath
              : targetDoc?.relPath ?? ref._expectedRelPath ?? null;
          const replacement = destRel ? rebaseRelativeFile(proposedRelPath, destRel, ref.rawTarget) : null;
          outgoing.push({
            ...toPublicReference(ref),
            replacement,
            aliasHelps: false,
          });
        }
      } else if (ref.kind === 'url') {
        // Only relative URLs (not root-relative `/` and not `siteUrl` absolute) shift when the page route moves
        if (!trimmed.startsWith('/') && !ref._matchedSiteUrl && oldRoute !== proposedRoute) {
          const oldCheck = resolveRoutePath(decodedPathPart, oldRoute);
          const newCheck = resolveRoutePath(decodedPathPart, proposedRoute);
          if (oldCheck.route !== newCheck.route || ref.resolvedTarget === oldKey) {
            const targetDoc = ref.resolvedTarget ? graph.byKey.get(ref.resolvedTarget) : null;
            const targetRoute =
              ref.resolvedTarget === oldKey
                ? proposedRoute
                : targetDoc?.route ?? oldCheck.route;
            const replacement = targetRoute
              ? rebaseRelativeRoute(proposedRoute, targetRoute, ref.rawTarget)
              : null;
            outgoing.push({
              ...toPublicReference(ref),
              replacement,
              aliasHelps: false,
            });
          }
        }
      } else if (ref.kind === 'asset') {
        if (!trimmed.startsWith('/')) {
          // Track prospective asset path for snapshotDigest
          const prospective = resolveDocsAssetPath(decodedPathPart, newDir, cfg?.paths?.docs, realDocsRoot);
          if (prospective.relDocsPath) {
            assetPathSet.add(prospective.relDocsPath);
          }

          if (oldDir !== newDir) {
            const replacement = ref.resolvedTarget
              ? rebaseRelativeFile(proposedRelPath, ref.resolvedTarget, ref.rawTarget)
              : null;
            outgoing.push({
              ...toPublicReference(ref),
              replacement,
              aliasHelps: false,
            });
          }
        }
      }
    }
  }
  incoming.sort(compareReferences);
  outgoing.sort(compareReferences);

  // Build deterministic snapshotDigest covering all documents + all referenced local assets at old & prospective locations
  const docRows = graph.documents
    .map((d) => [d.key, d.baseHash])
    .sort((a, b) => compareUtf8Bytes(a[0], b[0]));

  const assetRows = [...assetPathSet]
    .sort(compareUtf8Bytes)
    .map((docsRelPath) => [docsRelPath, computeAssetHashOrNull(cfg?.paths?.docs, docsRelPath, realDocsRoot)]);

  const snapshotPayload = JSON.stringify([
    1,
    oldKey,
    proposedKey,
    baseHash ?? null,
    docRows,
    assetRows,
  ]);
  const snapshotDigest = sha256Hex(snapshotPayload);

  return {
    oldKey,
    proposedKey,
    baseHash: baseHash ?? null,
    oldRoute,
    proposedRoute,
    snapshotDigest,
    incoming,
    outgoing,
    blockers: sortedBlockers,
    canKeepAlias,
  };
}

export const renameImpact = computeRenameImpact;
