import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  cpSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import * as parse5 from 'parse5';
import {
  findForbiddenArtifactReason,
  getContentTypes,
  getReservedOutputPaths,
  loadConfig,
  saveConfigOverrides,
} from '../config/index.js';
import { scanCssReferences } from '../content/css.js';
import { attachResolvedMetadata } from '../content/discovery.js';
import { parseSrcsetCandidates } from '../content/graph.js';
import { parseCommentElement } from '../content/inline.js';
import * as content from '../content/index.js';
import {
  computeCanonicalRoute,
  computePermalinkRoute,
  DEFAULT_METADATA_REGISTRY,
  DocumentStoreError,
  EMPTY_DOC_HASH,
  normalizeAlias,
  scanProjectDocuments,
  selectOverrides,
  sha256Hex,
  stemToSlug,
  validateStem,
} from '../content/index.js';
import {
  computeDocsRelativeAssetPath,
  isPlainObject,
  parseFrontmatterDateToMysqlGmt,
  validateSeoText,
} from '../content/registry.js';
import { inferDirectoryParentStem, planReorder } from './page-ordering.js';

export { DocumentStoreError, scanProjectDocuments, sha256Hex };

const MEDIA_BASE_PATH = '/wp-content/gutendocs-media';
const DOC_REF_PREFIX = 'gutendocs-doc:';
const FORBIDDEN_MEDIA_EXTS = new Set(['.php', '.phtml', '.phar', '.md', '.markdown', '.html', '.htm', '.js', '.mjs', '.cjs', '.htaccess']);
const MAX_UPLOAD_BYTES = 16 * 1024 * 1024;
const VALID_STATUSES = new Set(['publish', 'draft', 'private', 'pending', 'future']);

function statSignature(st) {
  return `${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.ino}`;
}

function isStrictlyInside(rootDir, targetPath) {
  const normRoot = path.resolve(rootDir);
  const normTarget = path.resolve(targetPath);
  return normTarget === normRoot || normTarget.startsWith(normRoot + path.sep);
}

function checkNoSymlinkPath(rootDir, targetAbsPath, preResolvedRoot = null) {
  let realRoot = preResolvedRoot;
  if (!realRoot) {
    try {
      realRoot = realpathSync(rootDir);
    } catch {
      return { ok: false, reason: 'Root directory is inaccessible.' };
    }
  }
  const resolved = path.resolve(targetAbsPath);
  if (!isStrictlyInside(realRoot, resolved)) {
    return { ok: false, reason: 'Path escapes project boundary.' };
  }
  const rel = path.relative(realRoot, resolved);
  if (!rel) return { ok: true, realRoot, realPath: realRoot, stat: lstatSync(realRoot, { bigint: true }) };
  let cursor = realRoot;
  let lst = null;
  for (const seg of rel.split(path.sep)) {
    if (!seg || seg === '.' || seg === '..') return { ok: false, reason: 'Invalid path segment.' };
    cursor = path.join(cursor, seg);
    lst = lstatSync(cursor, { bigint: true, throwIfNoEntry: false });
    if (lst?.isSymbolicLink()) return { ok: false, reason: `Symlink not allowed at "${seg}".` };
    if (!lst) return { ok: true, realRoot, realPath: resolved, stat: null };
  }
  return { ok: true, realRoot, realPath: cursor, stat: lst };
}

function finalizeContainedRegularFile(check) {
  if (!check.ok) return { status: 'invalid', message: check.reason };
  if (!check.stat) return { status: 'missing', message: 'File does not exist.' };
  if (!check.stat.isFile()) return { status: 'invalid', message: 'Path is not a regular file.' };
  const realFile = realpathSync(check.realPath);
  if (!realFile.startsWith(check.realRoot + path.sep)) {
    return { status: 'invalid', message: 'Resolved path escapes root directory.' };
  }
  return { status: 'ok', realPath: realFile, stat: check.stat };
}

function checkContainedRegularFile(rootDir, targetAbsPath, preResolvedRoot = null) {
  return finalizeContainedRegularFile(checkNoSymlinkPath(rootDir, targetAbsPath, preResolvedRoot));
}

/**
 * Cut 6: Single atomic file-write routine for all mutations (in-place updates, creates, moves,
 * media uploads, recovery files, and theme files).
 * - Pre-commit disk space check (`statfsSync`)
 * - Exclusive same-directory temp file (`O_CREAT | O_EXCL | O_WRONLY`), preserving permissions
 * - `fsyncSync` before publish, cleanup in `finally`
 * - `exclusive: true`: no-clobber `linkSync` (`EEXIST` refuses to overwrite a new agent file)
 * - `exclusive: false`: atomic `renameSync` for replacing a known file
 */
export function writeFileAtomic(targetPath, data, { mode = null, exclusive = false, checkDisk = true } = {}) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  const dir = path.dirname(targetPath);
  mkdirSync(dir, { recursive: true });

  if (checkDisk) {
    try {
      const sfs = statfsSync(dir);
      const avail = Number(sfs.bavail) * Number(sfs.bsize);
      if (Number.isFinite(avail) && avail < buf.length + 65536) {
        const err = new Error('Insufficient disk space to commit file safely.');
        err.code = 'ENOSPC';
        throw err;
      }
    } catch (err) {
      if (err?.code === 'ENOSPC') throw err;
    }
  }

  let fileMode = mode;
  if (fileMode == null && !exclusive) {
    try {
      fileMode = statSync(targetPath).mode & 0o777;
    } catch {
      fileMode = 0o644;
    }
  }
  if (fileMode == null) fileMode = 0o644;

  const tmpPath = path.join(dir, `.gutendocs-tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  let fd = null;
  let renamed = false;
  try {
    fd = openSync(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, fileMode);
    for (let offset = 0; offset < buf.length; ) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
    try { fsyncSync(fd); } catch { /* virtual FS may reject fsync */ }
    closeSync(fd);
    fd = null;
    try { chmodSync(tmpPath, fileMode); } catch { /* ignore non-POSIX chmod */ }

    if (exclusive) {
      linkSync(tmpPath, targetPath);
    } else {
      renameSync(tmpPath, targetPath);
      renamed = true;
    }
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    if (!renamed) {
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
    }
  }
}

/**
 * Cut 7: Single srcset URL-span rewriter consuming `content/graph.js#parseSrcsetCandidates`.
 * Replaces ONLY URL spans so whitespace, descriptors (`1x`, `800w`), queries, and commas survive verbatim.
 */
export function rewriteSrcsetUrls(rawSrcset, rewriteUrl) {
  const text = String(rawSrcset ?? '');
  const spans = parseSrcsetCandidates(text);
  if (!spans || spans.length === 0) return text;
  let out = '';
  let cursor = 0;
  let changed = false;
  for (const { url, offset } of spans) {
    const nextUrl = rewriteUrl(url);
    out += text.slice(cursor, offset);
    out += nextUrl;
    if (nextUrl !== url) changed = true;
    cursor = offset + url.length;
  }
  out += text.slice(cursor);
  return changed ? out : text;
}

function splitUrlSuffix(rawUrl) {
  const m = /^([^?#]*)([?#][\s\S]*)?$/.exec(String(rawUrl ?? ''));
  return { base: m ? m[1] : String(rawUrl ?? ''), suffix: m?.[2] ?? '' };
}

function encodePosixPath(relPosix) {
  return relPosix.split('/').map((s) => encodeURIComponent(s)).join('/');
}

function toRelativePosixPath(fromDir, targetAbs) {
  const rel = path.relative(fromDir, targetAbs).split(path.sep).join('/');
  return rel.startsWith('.') || rel.startsWith('/') ? rel : `./${rel}`;
}

const isLocalRelativeUrl = (url) => typeof url === 'string' && url.trim().length > 0 && !/^(?:[a-z][a-z0-9+.-]*:|\/\/|[/?#])/i.test(url.trim());

function resolveLocalDocAsset(rawUrl, docsDir, srcDir, { allowRootRelative = false, markdown = false } = {}) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /^(?:[a-z][a-z0-9+.-]*:|\/\/|[?#])/i.test(trimmed)) return null;
  if (trimmed.startsWith('/') && (markdown || !allowRootRelative || /^\/(?:wp-content|wp-includes)(?:\/|$)/i.test(trimmed))) {
    return null;
  }
  const { base, suffix } = splitUrlSuffix(trimmed);
  let decoded;
  try {
    decoded = decodeURIComponent(base);
  } catch {
    return null;
  }
  const isMd = Boolean(decoded && decoded.toLowerCase().endsWith('.md'));
  if (!decoded || decoded.includes('\0') || decoded.includes('\\') || isMd !== markdown) {
    return null;
  }
  const abs = decoded.startsWith('/') ? path.resolve(docsDir, decoded.slice(1)) : path.resolve(srcDir, decoded);
  if (!isStrictlyInside(docsDir, abs)) return null;
  const relFromDocs = path.relative(docsDir, abs).split(path.sep).join('/');
  if (!relFromDocs || relFromDocs.startsWith('..') || relFromDocs.split('/').some((s) => s.startsWith('.'))) {
    return null;
  }
  return { abs, base, suffix, relFromDocs };
}

function toMediaEditorUrl(rawUrl, { docsDir, srcDir }) {
  const asset = resolveLocalDocAsset(rawUrl, docsDir, srcDir);
  return asset ? `${MEDIA_BASE_PATH}/${encodePosixPath(asset.relFromDocs)}${asset.suffix}` : rawUrl;
}

function stripTransientMediaQuery(suffix) {
  if (!suffix || !suffix.includes('_gd_m=')) {
    return suffix;
  }
  const hashIdx = suffix.indexOf('#');
  const queryPart = hashIdx === -1 ? suffix : suffix.slice(0, hashIdx);
  const hashPart = hashIdx === -1 ? '' : suffix.slice(hashIdx);
  if (!queryPart.startsWith('?')) {
    return suffix;
  }
  const params = new URLSearchParams(queryPart.slice(1));
  params.delete('_gd_m');
  const nextQuery = params.toString();
  return `${nextQuery ? `?${nextQuery}` : ''}${hashPart}`;
}

function fromMediaEditorUrl(rawUrl, { docsDir, dstDir, existingSpellings = null }) {
  if (typeof rawUrl !== 'string') {
    return rawUrl;
  }
  let pathname = rawUrl;
  let suffix = '';
  if (/^https?:\/\//i.test(rawUrl)) {
    try {
      const parsed = new URL(rawUrl);
      if (!parsed.pathname.startsWith(`${MEDIA_BASE_PATH}/`)) return rawUrl;
      pathname = parsed.pathname;
      suffix = stripTransientMediaQuery(`${parsed.search}${parsed.hash}`);
    } catch {
      return rawUrl;
    }
  } else {
    const split = splitUrlSuffix(rawUrl);
    if (!split.base.startsWith(`${MEDIA_BASE_PATH}/`)) return rawUrl;
    pathname = split.base;
    suffix = stripTransientMediaQuery(split.suffix);
  }
  const relEncoded = pathname.slice(MEDIA_BASE_PATH.length + 1);
  let relDecoded;
  try {
    relDecoded = relEncoded.split('/').map((s) => decodeURIComponent(s)).join('/');
  } catch {
    return rawUrl;
  }
  const abs = path.resolve(docsDir, relDecoded);
  if (!isStrictlyInside(docsDir, abs)) {
    return rawUrl;
  }
  if (existingSpellings?.has(abs)) {
    return `${existingSpellings.get(abs)}${suffix}`;
  }
  return `${toRelativePosixPath(dstDir, abs)}${suffix}`;
}

function rebaseRelativeAssetUrl(rawUrl, { docsDir, srcDir, dstDir, markdown = false }) {
  const resolved = resolveLocalDocAsset(rawUrl, docsDir, srcDir, { markdown });
  return resolved ? `${toRelativePosixPath(dstDir, resolved.abs)}${resolved.suffix}` : rawUrl;
}

function toDocRefWireValue(rawUrl, { docsDir, srcDir }) {
  const resolved = resolveLocalDocAsset(rawUrl, docsDir, srcDir, { markdown: true });
  return resolved ? `${DOC_REF_PREFIX}${resolved.relFromDocs}${resolved.suffix}` : rawUrl;
}

function fromDocRefWireValue(rawUrl, { docsDir, dstDir, existingSpellings = null, byKey = null }) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith(DOC_REF_PREFIX)) return rawUrl;
  const { base, suffix } = splitUrlSuffix(rawUrl.slice(DOC_REF_PREFIX.length));
  if (!base || base.includes('\0') || base.includes('\\')) return rawUrl;
  const keyLower = base.toLowerCase().endsWith('.md') ? base.slice(0, -3).toLowerCase() : null;
  if (keyLower && existingSpellings?.has(keyLower)) return `${existingSpellings.get(keyLower)}${suffix}`;
  const abs = (keyLower && byKey?.get(keyLower)?.absPath) || path.resolve(docsDir, base);
  return isStrictlyInside(docsDir, abs) ? `${toRelativePosixPath(dstDir, abs)}${suffix}` : rawUrl;
}

const BLOCK_COMMENT_EXTRA_URL_KEYS = Object.freeze({
  file: ['href'],
  'playlist-track': ['image'],
  'media-text': ['mediaLink', 'mediaUrl'],
});

const MEDIA_MANIFEST_DISALLOWED_EXTS = new Set([
  '.md', '.markdown', '.php', '.phtml', '.phar', '.htaccess', '.html', '.htm',
]);
const MEDIA_SKIP_HTML_TAGS = new Set(['pre', 'code', 'script', 'style', 'textarea']);
const MEDIA_SKIP_CODE_BLOCKS = new Set(['code', 'preformatted', 'verse', 'gutendocs/code']);
const MEDIA_JSON_URL_KEYS = new Set([
  'url', 'src', 'poster', 'href', 'image', 'mediaUrl', 'mediaLink', 'imageUrl', 'backgroundImage', 'iconUrl',
]);

function resolveMediaCandidate(rawUrl, docsDir, baseDir, { allowRootRelative = true } = {}) {
  const asset = resolveLocalDocAsset(rawUrl, docsDir, baseDir, { allowRootRelative });
  if (!asset) return null;
  const ext = path.posix.extname(asset.relFromDocs).toLowerCase();
  if (!ext || MEDIA_MANIFEST_DISALLOWED_EXTS.has(ext) || findForbiddenArtifactReason(asset.relFromDocs)) {
    return null;
  }
  return { relPath: asset.relFromDocs, absPath: asset.abs };
}

function isSameAssetFolder(docDir, relPath) {
  const assetDir = path.posix.dirname(relPath);
  if (assetDir === '.') return false;
  if (docDir === assetDir) return true;
  const parts = assetDir.split('/');
  const idx = parts.lastIndexOf('assets');
  return idx > 0 && docDir === parts.slice(0, idx).join('/');
}

function collectDocMediaCandidates(doc, docsDir) {
  if (!doc || doc.synthetic || !docsDir) return [];
  if (Array.isArray(doc._mediaCandidates)) return doc._mediaCandidates;

  const byRel = new Map();
  const record = (rawUrl, baseDir, { isFeatured = false, allowRootRelative = true } = {}) => {
    const resolved = resolveMediaCandidate(rawUrl, docsDir, baseDir, { allowRootRelative });
    if (!resolved) return;
    const prev = byRel.get(resolved.relPath);
    if (prev) prev.isFeatured ||= isFeatured;
    else byRel.set(resolved.relPath, { ...resolved, isFeatured });
  };

  if (typeof doc.featuredImage === 'string' && doc.featuredImage.trim()) {
    record(doc.featuredImage.replace(/^\/+/, ''), docsDir, { isFeatured: true, allowRootRelative: false });
  }
  const authoredSeoImg = doc.authored?.seo?.image ?? doc.overrides?.seo?.image ?? null;
  if (typeof authoredSeoImg === 'string' && authoredSeoImg.trim()) {
    const computed = computeDocsRelativeAssetPath(authoredSeoImg, doc.relPath, 'seo.image');
    if (computed.ok) record(computed.docsRelativePath, docsDir, { allowRootRelative: false });
  }

  if (doc.postContent && doc.absPath) {
    const srcDir = path.dirname(doc.absPath);
    rewriteHtmlUrls(
      doc.postContent,
      (url) => {
        record(url, srcDir);
        return url;
      },
      { scanOnly: true },
    );
  }

  doc._mediaCandidates = [...byRel.values()];
  return doc._mediaCandidates;
}

function detectAttrQuote(rawAttr) {
  const eqIdx = rawAttr.indexOf('=');
  if (eqIdx === -1) return '"';
  const afterEq = rawAttr.slice(eqIdx + 1).trimStart();
  if (afterEq.startsWith("'")) return "'";
  if (afterEq.startsWith('"')) return '"';
  return '"';
}

function escapeAttrValue(value, quote) {
  const withAmp = String(value).replace(/&/g, '&amp;');
  return quote === "'" ? withAmp.replace(/'/g, '&#39;') : withAmp.replace(/"/g, '&quot;');
}

function rewriteCssStyleUrls(styleText, urlMapper) {
  if (!styleText || !/url\s*\(/i.test(styleText)) return styleText;
  const refs = scanCssReferences(styleText);
  if (refs.length === 0) return styleText;
  let out = styleText;
  let changed = false;
  for (let i = refs.length - 1; i >= 0; i -= 1) {
    const ref = refs[i];
    if (ref.kind !== 'url' || !ref.rawUrl || /^data:/i.test(ref.rawUrl) || ref.rawUrl.startsWith('#')) continue;
    const nextUrl = urlMapper(ref.rawUrl);
    if (nextUrl === ref.rawUrl) continue;
    changed = true;
    const rawToken = styleText.slice(ref.start, ref.end);
    if (ref.quote) {
      const openIdx = rawToken.indexOf(ref.quote);
      const closeIdx = rawToken.lastIndexOf(ref.quote);
      if (openIdx !== -1 && closeIdx > openIdx) {
        const escapedUrl = nextUrl.replace(/\\/g, '\\\\').replaceAll(ref.quote, `\\${ref.quote}`);
        out = out.slice(0, ref.start) + rawToken.slice(0, openIdx + 1) + escapedUrl + rawToken.slice(closeIdx) + out.slice(ref.end);
        continue;
      }
    }
    const openParen = rawToken.indexOf('(');
    const inner = rawToken.slice(openParen + 1, -1);
    const leadWs = inner.slice(0, inner.length - inner.trimStart().length);
    const trailWs = inner.slice(inner.trimEnd().length);
    const needsQuotes = /[\s"'()]/.test(nextUrl);
    const formatted = needsQuotes ? `"${nextUrl.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : nextUrl;
    out = out.slice(0, ref.start) + `${rawToken.slice(0, openParen + 1)}${leadWs}${formatted}${trailWs})` + out.slice(ref.end);
  }
  return changed ? out : styleText;
}

function hasElementClass(node, className) {
  const cls = node.attrs?.find((a) => a.name.toLowerCase() === 'class')?.value;
  return Boolean(cls && cls.split(/\s+/).includes(className));
}

const isCommentNode = (node) =>
  Boolean(node?.tagName && (hasElementClass(node, 'gd-comment') || node.attrs?.some((a) => a.name.toLowerCase() === 'data-gd-comment')));

const hasLiveCommentElement = (node) => isCommentNode(node) || Boolean(node?.childNodes?.some(hasLiveCommentElement));

function hasLiveCommentInBlockAttrs(value, blockName, key = '') {
  if (key.toLowerCase() === 'data-gd-comment') return true;
  if (typeof value === 'string') {
    if ((blockName === 'gutendocs/code' && key === 'content') || !value.includes('gd-comment')) return false;
    return (key === 'className' && value.split(/\s+/).includes('gd-comment')) || hasLiveCommentElement(parse5.parseFragment(value));
  }
  if (Array.isArray(value)) return value.some((item) => hasLiveCommentInBlockAttrs(item, blockName, key));
  return Boolean(value && typeof value === 'object' && Object.entries(value).some(([k, v]) => hasLiveCommentInBlockAttrs(v, blockName, k)));
}

function failUnresolvedComment(docPath) {
  throw new DocumentStoreError(
    `Unresolved inline comment markup survived build stripping${docPath ? ` in "${docPath}"` : ''}.`,
    { stage: 'build', path: docPath },
  );
}

function rewriteHtmlUrls(html, urlMapper, { stripComments = false, docPath = null, docRefMapper = null, rewriteAllAnchors = false, scanOnly = false, collectOnly = false } = {}) {
  if (!html || typeof html !== 'string') return html;
  const checkComments = stripComments && (html.includes('gd-comment') || html.includes('\\u') || html.includes('&#'));
  const readOnly = scanOnly || collectOnly;
  const allLinks = rewriteAllAnchors || scanOnly;
  const hasBlockJsonTarget =
    html.includes('<!--') &&
    /(?:"(?:url|src|poster|href|image|mediaLink|mediaUrl|imageUrl|backgroundImage|iconUrl|ref)"\s*:|\\u)/i.test(html);
  if (
    !checkComments &&
    !hasBlockJsonTarget &&
    !/(?:\b(?:src|poster|srcset|style)\s*=|wp-block-file|wp:(?:core\/)?file\b)/i.test(html) &&
    !(allLinks && /\b(?:href|data)\s*=/i.test(html))
  ) {
    return html;
  }
  const fragment = parse5.parseFragment(html, readOnly ? undefined : { sourceCodeLocationInfo: true });
  const edits = [];
  const visitMediaJson = (val) => {
    if (Array.isArray(val)) {
      for (const item of val) visitMediaJson(item);
    } else if (val && typeof val === 'object') {
      for (const [k, v] of Object.entries(val)) {
        if (typeof v === 'string' && MEDIA_JSON_URL_KEYS.has(k)) urlMapper(v);
        else if (v && typeof v === 'object') visitMediaJson(v);
      }
    }
  };

  function walk(node, ancestorInFile = false, inComment = false) {
    const tag = (node.tagName || '').toLowerCase();
    if (scanOnly && tag && MEDIA_SKIP_HTML_TAGS.has(tag)) return;
    let nextInComment = inComment;
    if (checkComments && isCommentNode(node)) {
      const loc = node.sourceCodeLocation;
      if (inComment || !loc?.startTag || !loc?.endTag || !parseCommentElement(node)) {
        failUnresolvedComment(docPath);
      }
      edits.push(
        { start: loc.startTag.startOffset, end: loc.startTag.endOffset, text: '' },
        { start: loc.endTag.startOffset, end: loc.endTag.endOffset, text: '' },
      );
      nextInComment = true;
    }
    const inFile = !scanOnly && (ancestorInFile || (Boolean(node.tagName) && hasElementClass(node, 'wp-block-file')));
    if (node.attrs && (readOnly || node.sourceCodeLocation?.attrs)) {
      for (const attr of node.attrs) {
        const name = attr.name.toLowerCase();
        const isDirectUrl =
          name === 'src' ||
          name === 'poster' ||
          (name === 'href' && ((tag === 'a' && (inFile || allLinks)) || (scanOnly && tag === 'link'))) ||
          (tag === 'object' && name === 'data' && (inFile || scanOnly));
        if (!isDirectUrl && name !== 'srcset' && name !== 'style') continue;
        if (readOnly) {
          if (name === 'srcset') {
            for (const c of parseSrcsetCandidates(attr.value)) urlMapper(c.url);
          } else if (name === 'style') {
            if (/url\s*\(/i.test(attr.value)) {
              for (const ref of scanCssReferences(attr.value)) {
                if (ref.kind === 'url' && ref.rawUrl) urlMapper(ref.rawUrl);
              }
            }
          } else {
            urlMapper(attr.value);
          }
          continue;
        }
        const loc = node.sourceCodeLocation.attrs[name];
        if (!loc) continue;
        const nextVal =
          name === 'srcset'
            ? rewriteSrcsetUrls(attr.value, urlMapper)
            : name === 'style'
              ? rewriteCssStyleUrls(attr.value, urlMapper)
              : urlMapper(attr.value);
        if (nextVal !== attr.value) {
          const rawAttr = html.slice(loc.startOffset, loc.endOffset);
          const quote = detectAttrQuote(rawAttr);
          const escaped = escapeAttrValue(nextVal, quote);
          edits.push({ start: loc.startOffset, end: loc.endOffset, text: `${attr.name}=${quote}${escaped}${quote}` });
        }
      }
    }
    if (node.nodeName === '#comment' && (readOnly || node.sourceCodeLocation) && /^\s*wp:[a-z0-9/-]+\s+\{/.test(node.data || '')) {
      const m = /^(\s*wp:([a-z0-9/-]+)\s+)(\{[\s\S]*?\})(\s*\/?\s*)$/.exec(node.data);
      if (m) {
        try {
          const blockName = m[2].replace(/^core\//, '');
          if (scanOnly && MEDIA_SKIP_CODE_BLOCKS.has(blockName)) return;
          const obj = JSON.parse(m[3]);
          if (scanOnly) {
            visitMediaJson(obj);
          } else {
            if (checkComments && (m[3].includes('gd-comment') || m[3].includes('\\u')) && hasLiveCommentInBlockAttrs(obj, blockName)) {
              failUnresolvedComment(docPath);
            }
            let touched = false;
            const updateKey = (target, key, mapper) => {
              if (typeof target[key] !== 'string') return false;
              const next = mapper(target[key]);
              if (next === target[key]) return false;
              target[key] = next;
              touched = true;
              return true;
            };
            if (blockName === 'block') {
              if (docRefMapper) updateKey(obj, 'ref', docRefMapper);
              if (isPlainObject(obj.content)) {
                for (const slotVal of Object.values(obj.content)) {
                  if (isPlainObject(slotVal)) updateKey(slotVal, 'url', urlMapper);
                }
              }
            }
            const isNavLink = blockName === 'navigation-link' || blockName === 'navigation-submenu';
            for (const key of ['url', 'src', 'poster', ...(BLOCK_COMMENT_EXTRA_URL_KEYS[blockName] ?? [])]) {
              if (typeof obj[key] !== 'string') continue;
              if (!(isNavLink && key === 'url' && docRefMapper && updateKey(obj, key, docRefMapper))) {
                updateKey(obj, key, urlMapper);
              }
            }
            if (!readOnly && touched) {
              const json = JSON.stringify(obj)
                .replace(/--/g, '\\u002d\\u002d')
                .replace(/</g, '\\u003c')
                .replace(/>/g, '\\u003e')
                .replace(/&/g, '\\u0026');
              edits.push({ start: node.sourceCodeLocation.startOffset, end: node.sourceCodeLocation.endOffset, text: `<!--${m[1]}${json}${m[4]}-->` });
            }
          }
        } catch (err) {
          if (err instanceof DocumentStoreError) throw err;
          // Non-JSON block comment
        }
      }
    }
    let fileCommentDepth = 0;
    for (const child of node.childNodes ?? []) {
      if (!readOnly && child.nodeName === '#comment') {
        const data = child.data || '';
        if (/^\s*wp:(?:core\/)?file(?:\s|\s*$)/.test(data) && !/\/\s*$/.test(data)) {
          fileCommentDepth += 1;
        } else if (/^\s*\/wp:(?:core\/)?file\s*$/.test(data)) {
          fileCommentDepth = Math.max(0, fileCommentDepth - 1);
        }
      }
      walk(child, inFile || fileCommentDepth > 0, nextInComment);
    }
  }

  walk(fragment, false, false);
  if (readOnly || edits.length === 0) return html;
  edits.sort((a, b) => b.start - a.start);
  let out = html;
  for (const e of edits) {
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }
  return out;
}

export function projectPostContentMediaUrls(postContent, { docsDir, docAbsPath, stripComments = false, docPath = null, wpType = null } = {}) {
  const html = postContent || '';
  if (!html || (!stripComments && (!docsDir || !docAbsPath))) return html;
  const srcDir = docsDir && docAbsPath ? path.dirname(docAbsPath) : null;
  if (!srcDir && !html.includes('gd-comment') && !html.includes('\\u')) return html;
  return rewriteHtmlUrls(
    html,
    srcDir ? (url) => toMediaEditorUrl(url, { docsDir, srcDir }) : (url) => url,
    {
      stripComments,
      docPath,
      docRefMapper: srcDir ? (raw) => toDocRefWireValue(raw, { docsDir, srcDir }) : null,
      rewriteAllAnchors: wpType === 'wp_block',
    },
  );
}

function formatMtimeGmt(mtimeMs) {
  const ms = Number(mtimeMs);
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 19).replace('T', ' ') : null;
}

function statModifiedGmt(absPath) {
  if (!absPath) return null;
  try {
    return formatMtimeGmt(statSync(absPath).mtimeMs);
  } catch {
    return null;
  }
}

export function projectDocumentForBridge(doc, { docsDir, rawPostContent = doc.postContent, docAbsPath = doc.absPath, stripComments = false }) {
  const modifiedGmt = doc.modifiedGmt !== undefined ? doc.modifiedGmt : statModifiedGmt(docAbsPath);
  const patternTitle = typeof doc.inherited?.seo?.title === 'string'
    ? doc.inherited.seo.title
    : (typeof doc.documentTitle === 'string' ? doc.documentTitle : '');
  return {
    key: doc.key,
    folder: doc.folder,
    wpType: doc.wpType,
    public: doc.public !== false,
    hierarchical: doc.hierarchical,
    synthetic: Boolean(doc.synthetic),
    stem: doc.stem,
    slug: doc.slug,
    route: doc.public === false ? null : doc.route,
    postId: doc.postId,
    parentKey: doc.parentKey ?? null,
    baseHash: doc.baseHash,
    metadata: doc.metadata,
    patternTitle,
    dateGmt: parseFrontmatterDateToMysqlGmt(doc.metadata?.date),
    modifiedGmt: modifiedGmt ?? null,
    customMeta: doc.customMeta ?? doc.parsedDocument?.customMeta ?? {},
    overrides: doc.overrides ?? {},
    featuredImage: doc.featuredImage ?? null,
    postContent: projectPostContentMediaUrls(rawPostContent || '', {
      docsDir,
      docAbsPath,
      stripComments,
      docPath: doc.relPath ?? doc.key ?? docAbsPath ?? null,
      wpType: doc.wpType,
    }),
  };
}

function collectOriginalSpellings(html, { docsDir, srcDir }) {
  const assets = new Map();
  const docRefs = new Map();
  if (!html) return { assets, docRefs };
  rewriteHtmlUrls(
    html,
    (url) => {
      const asset = resolveLocalDocAsset(url, docsDir, srcDir);
      if (asset && !assets.has(asset.abs)) assets.set(asset.abs, asset.base);
      return url;
    },
    {
      docRefMapper: (raw) => {
        const ref = resolveLocalDocAsset(raw, docsDir, srcDir, { markdown: true });
        if (ref) {
          const keyLower = ref.relFromDocs.slice(0, -3).toLowerCase();
          if (!docRefs.has(keyLower)) docRefs.set(keyLower, ref.base);
        }
        return raw;
      },
      rewriteAllAnchors: true,
      collectOnly: true,
    },
  );
  return { assets, docRefs };
}

function readFileSettledSync(filePath) {
  const st1 = statSync(filePath, { bigint: true });
  const buf = readFileSync(filePath);
  const st2 = statSync(filePath, { bigint: true });
  const sig = statSignature(st2);
  return statSignature(st1) !== sig
    ? { settling: true, buffer: null }
    : { settling: false, buffer: buf, statSig: sig, mtimeMs: Number(st2.mtimeMs) };
}

function formatIsoStamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-');
}

function reorderFailure(status, code, message, currentHash = null) {
  return { status, code, message, currentHash };
}

function verifyReorderFile(root, doc, expectedHash) {
  const file = checkContainedRegularFile(root, doc.absPath);
  if (file.status === 'missing') {
    return reorderFailure('missing', 'DOCUMENT_MISSING', `File "${doc.relPath}" no longer exists.`);
  }
  if (file.status !== 'ok') return reorderFailure('invalid', 'INVALID_DOCUMENT', file.message);
  if (sha256Hex(readFileSync(file.realPath)) !== expectedHash) {
    return reorderFailure('conflict', 'STALE_LIST', `File "${doc.relPath}" changed during the move.`);
  }
  return null;
}

export function commitReorder(root, writes, write = writeFileAtomic) {
  const committed = [];
  let failure;
  try {
    for (const entry of writes) {
      const { doc, buffer } = entry;
      failure = verifyReorderFile(root, doc, doc.baseHash);
      if (failure) break;
      write(doc.absPath, buffer);
      committed.push(entry);
    }
  } catch (err) {
    failure = reorderFailure('error', 'WRITE_FAILED', err.message);
  }
  if (!failure) return null;

  // A concurrent editor may already have replaced one of our writes.
  for (const { doc, buffer } of committed.reverse()) {
    try {
      if (!verifyReorderFile(root, doc, sha256Hex(buffer))) {
        writeFileAtomic(doc.absPath, doc.buffer, { checkDisk: false });
      }
    } catch (err) {
      failure = reorderFailure('error', 'WRITE_FAILED', `Could not restore "${doc.relPath}": ${err.message}`);
    }
  }
  return failure;
}

function validateCopyableThemeDir(dirPath, slug) {
  if (checkContainedRegularFile(dirPath, path.join(dirPath, 'style.css')).status !== 'ok') {
    return { ok: false, reason: `Theme "${slug}" is missing a valid style.css.` };
  }
  const stack = [dirPath];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return { ok: false, reason: 'Theme directory is unreadable.' };
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        return { ok: false, reason: `Symlink not allowed in theme directory ("${entry.name}").` };
      }
      if (entry.isDirectory()) stack.push(path.join(dir, entry.name));
    }
  }
  return { ok: true };
}

function applyNormalizedFootnotesPatch(target, incomingFn, existingFn) {
  if (typeof incomingFn === 'string' && (incomingFn === '' || /^\s*\[\s*\]\s*$/.test(incomingFn))) {
    if (existingFn !== null && !/^\s*\[\s*\]\s*$/.test(existingFn)) {
      target.footnotes = undefined;
    } else {
      delete target.footnotes;
    }
  } else {
    target.footnotes = incomingFn;
  }
}

export class DocumentStore {
  constructor({ config, initialDocuments = null, parseOptions = {}, bundledThemeDir = null, coreThemesDir = null }) {
    this.config = config;
    this.parseOptions = parseOptions;
    this.bundledThemeDir = bundledThemeDir;
    this.coreThemesDir = coreThemesDir ?? null;
    this.documents = [];
    this.byKey = new Map();
    const contentTypes = getContentTypes(config);
    this.typeByFolder = new Map(contentTypes.map((ct) => [ct.folder, ct]));
    this.typeByWpType = new Map(contentTypes.map((ct) => [ct.type, ct]));
    this._initialDocuments = Array.isArray(initialDocuments) ? initialDocuments : null;
    this._lastDiagnostics = [];
    this._folderStats = new Map();
    this._configStatSig = this._fileStatSig(config.configPath);
    this._queue = Promise.resolve();
  }

  enqueue(fn) {
    const next = this._queue.then(fn, fn);
    this._queue = next.then(() => undefined, () => undefined);
    return next;
  }

  async drain() {
    await this._queue;
  }

  initialize() {
    if (this._initialDocuments) {
      this.documents = this._initialDocuments;
      this.byKey = new Map(this.documents.map((d) => [d.key, d]));
      this._initialDocuments = null;
      this._lastDiagnostics = [];
      this._recordFolderStats([...this.typeByFolder.keys()]);
    } else {
      this.rescan();
    }
  }

  _fileStatSig(absPath) {
    const st = lstatSync(absPath, { bigint: true, throwIfNoEntry: false });
    return st && !st.isSymbolicLink() && st.isFile() ? statSignature(st) : null;
  }

  _updateFolderStatEntry(folder, absPath) {
    const snap = this._folderStats.get(folder);
    if (!snap) return;
    const sig = this._fileStatSig(absPath);
    if (sig) snap.set(absPath, sig);
    else this._folderStats.delete(folder);
  }

  _snapshotFolderStats(folder) {
    const rootDir = path.join(this.config.paths.docs, folder);
    const rootStat = lstatSync(rootDir, { throwIfNoEntry: false });
    if (!rootStat) return new Map();
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;

    const entries = new Map();
    const stack = [rootDir];
    while (stack.length > 0) {
      let dirents;
      try {
        dirents = readdirSync(stack.pop(), { withFileTypes: true });
      } catch {
        return null;
      }
      for (const entry of dirents) {
        if (entry.name.startsWith('.')) continue;
        if (entry.isSymbolicLink()) return null;
        const fullPath = path.join(entry.parentPath, entry.name);
        if (entry.isDirectory()) {
          stack.push(fullPath);
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
          const sig = this._fileStatSig(fullPath);
          if (!sig) return null;
          entries.set(fullPath, sig);
        }
      }
    }
    return entries;
  }

  _recordFolderStats(folders) {
    for (const folder of folders) {
      const snap = this._snapshotFolderStats(folder);
      if (snap) this._folderStats.set(folder, snap);
      else this._folderStats.delete(folder);
    }
  }

  _folderStatsMatch(folders) {
    if (this._lastDiagnostics.length > 0) return false;
    for (const folder of folders) {
      const prev = this._folderStats.get(folder);
      if (!prev) return false;
      const next = this._snapshotFolderStats(folder);
      if (!next || next.size !== prev.size) return false;
      for (const [absPath, sig] of next) {
        if (prev.get(absPath) !== sig) return false;
      }
    }
    return true;
  }

  rescan({ collectErrors = false } = {}) {
    const result = scanProjectDocuments(this.config, content, {
      includeDrafts: true,
      parseOptions: this.parseOptions,
      collectErrors,
    });
    this.documents = result.documents;
    this.byKey = result.byKey;
    this._lastDiagnostics = Array.isArray(result.diagnostics) ? result.diagnostics : [];
    if (this._lastDiagnostics.length === 0) {
      this._recordFolderStats([...this.typeByFolder.keys()]);
    } else {
      this._folderStats.clear();
    }
    return result;
  }

  _routeFor(resolved, date = null) {
    const ct = this.typeByFolder.get(resolved.folder);
    if (ct?.public === false) return null;
    const routeRes = computePermalinkRoute({
      folder: resolved.folder,
      wpType: resolved.wpType,
      stem: resolved.stem,
      permalink: ct?.permalink ?? null,
      date,
    });
    return routeRes.ok ? routeRes.route : computeCanonicalRoute(resolved.folder, resolved.stem);
  }

  _findCaseInsensitivePath(folder, stem) {
    const segments = stem.split('/');
    let cursor = path.join(this.config.paths.docs, folder);
    const actualParts = [];
    let dirExists = true;
    let found = false;

    for (let i = 0; i < segments.length; i += 1) {
      const targetLower = segments[i];
      const isLeaf = i === segments.length - 1;
      let chosen = isLeaf ? `${targetLower}.md` : targetLower;

      if (dirExists) {
        const stat = lstatSync(cursor, { throwIfNoEntry: false });
        if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
          dirExists = false;
        } else {
          const matches = readdirSync(cursor, { withFileTypes: true }).filter((entry) =>
            isLeaf
              ? (entry.isFile() || entry.isSymbolicLink()) &&
                /\.md$/i.test(entry.name) &&
                entry.name.slice(0, -3).toLowerCase() === targetLower
              : (entry.isDirectory() || entry.isSymbolicLink()) &&
                entry.name.toLowerCase() === targetLower,
          );
          if (matches.length > 1) {
            const names = matches.map((m) => `"${m.name}"`).sort().join(', ');
            throw new DocumentStoreError(`Case-only ${isLeaf ? 'file' : 'folder'} collision inside "${folder}": ${names}.`);
          }
          if (matches.length === 1) {
            chosen = matches[0].name;
            if (isLeaf) found = true;
          } else {
            dirExists = false;
          }
        }
      }
      actualParts.push(chosen);
      if (!isLeaf) cursor = path.join(cursor, chosen);
    }

    return {
      relPath: [folder, ...actualParts].join('/'),
      absPath: path.join(this.config.paths.docs, folder, ...actualParts),
      found,
    };
  }

  resolveKey(key, { date = null } = {}) {
    if (typeof key !== 'string' || !key.includes('/')) {
      throw new DocumentStoreError(`Invalid document key "${key}".`);
    }
    const slash = key.indexOf('/');
    const folder = key.slice(0, slash);
    const rawStem = key.slice(slash + 1);
    const ct = this.typeByFolder.get(folder);
    if (!ct) throw new DocumentStoreError(`Unknown content type folder "${folder}".`);
    const stemCheck = validateStem(rawStem);
    if (!stemCheck?.valid) throw new DocumentStoreError(stemCheck?.reason || `Invalid document stem "${rawStem}".`);

    const stem = rawStem.toLowerCase();
    const canonicalKey = `${folder}/${stem}`;
    const cached = this.byKey.get(canonicalKey);
    const useCached = cached && !cached.synthetic && lstatSync(cached.absPath, { throwIfNoEntry: false });
    const disk = useCached ? null : this._findCaseInsensitivePath(folder, stem);
    const { relPath, absPath } = useCached || (!disk.found && cached) ? cached : disk;

    if (!isStrictlyInside(this.config.paths.docs, absPath)) {
      throw new DocumentStoreError(`Document key "${key}" escapes docs directory.`);
    }
    const resolved = {
      key: canonicalKey,
      folder,
      stem,
      slug: stemToSlug(stem),
      wpType: ct.type,
      public: ct.public !== false,
      hierarchical: ct.hierarchical,
      relPath,
      absPath,
    };
    return { ...resolved, route: this._routeFor(resolved, date) };
  }

  _projectDocForEdit(doc) {
    return projectDocumentForBridge(doc, { docsDir: this.config.paths.docs });
  }

  projectBootstrapDocumentsForEdit() {
    return this.documents.map((doc) => this._projectDocForEdit(doc));
  }

  _collectAncestors(doc) {
    const ancestors = [];
    const seen = new Set([doc.key]);
    let parentKey = doc.parentKey;
    while (parentKey && !seen.has(parentKey)) {
      seen.add(parentKey);
      const p = this.byKey.get(parentKey);
      if (!p) break;
      ancestors.unshift(this._projectDocForEdit(p));
      parentKey = p.parentKey;
    }
    return ancestors;
  }

  _collectReferencedPatterns(doc) {
    if (!doc?.postContent?.includes('wp:block')) return [];
    const docsDir = this.config.paths.docs;
    const byKey = this._freshByKey('patterns');
    const ordered = [];
    const seen = new Set([doc.key]);
    const blockRefRe = /<!--\s*wp:(?:core\/)?block\s+(\{[\s\S]*?\})\s*\/?-->/g;

    const visit = (current) => {
      if (!current?.absPath || !current.postContent?.includes('wp:block')) return;
      const srcDir = path.dirname(current.absPath);
      for (const m of current.postContent.matchAll(blockRefRe)) {
        let ref;
        try { ref = JSON.parse(m[1]).ref; } catch { continue; }
        const resolved = resolveLocalDocAsset(ref, docsDir, srcDir, { markdown: true });
        if (!resolved || !resolved.relFromDocs.toLowerCase().startsWith('patterns/')) continue;
        const refKey = resolved.relFromDocs.slice(0, -3).toLowerCase();
        if (seen.has(refKey)) continue;
        const target = byKey.get(refKey);
        if (!target || target.wpType !== 'wp_block') continue;
        seen.add(refKey);
        visit(target);
        ordered.push(this._projectDocForEdit(target));
      }
    };

    visit(doc);
    return ordered;
  }

  _unprojectPostContent(postContent, dstDir, existingSpellings = null) {
    const docsDir = this.config.paths.docs;
    return rewriteHtmlUrls(
      postContent,
      (url) => fromMediaEditorUrl(url, { docsDir, dstDir, existingSpellings: existingSpellings?.assets ?? null }),
      {
        docRefMapper: (raw) => fromDocRefWireValue(raw, { docsDir, dstDir, existingSpellings: existingSpellings?.docRefs ?? null, byKey: this.byKey }),
        rewriteAllAnchors: true,
      },
    );
  }

  _computeMediaStamp(doc) {
    if (!doc) return '';
    const candidates = collectDocMediaCandidates(doc, this.config.paths.docs);
    if (candidates.length === 0) return '';
    const assetPaths = candidates.map((c) => c.absPath).sort();
    const entries = assetPaths.map((absPath) => {
      try {
        const st = statSync(absPath, { bigint: true });
        return st.isFile() ? `${absPath}:${statSignature(st)}` : '';
      } catch {
        return `${absPath}:missing`;
      }
    }).filter(Boolean);
    return entries.length > 0 ? sha256Hex(Buffer.from(entries.join('\n'), 'utf8')).slice(0, 16) : '';
  }

  _refreshConfigIfChanged() {
    const configPath = this.config?.configPath;
    if (!configPath) return;
    const nextSig = this._fileStatSig(configPath);
    if (nextSig === this._configStatSig) return;
    this._configStatSig = nextSig;
    try {
      this.config = loadConfig(this.config.projectRoot);
    } catch {
      // Keep last valid config while gutendocs.json is temporarily invalid on disk
    }
  }

  _configMediaCandidates(docsDir) {
    const raw = [];
    if (typeof this.config.logo === 'string' && this.config.logo.trim()) {
      raw.push(this.config.logo.replace(/^\/+/, ''));
    }
    if (typeof this.config.defaults?.seo?.image === 'string' && this.config.defaults.seo.image.trim()) {
      const computed = computeDocsRelativeAssetPath(this.config.defaults.seo.image, null, 'defaults.seo.image');
      if (computed.ok) raw.push(computed.docsRelativePath);
    }
    return raw.map((r) => resolveMediaCandidate(r, docsDir, docsDir, { allowRootRelative: false })).filter(Boolean);
  }

  collectMediaManifest() {
    this._refreshConfigIfChanged();
    const docsDir = this.config?.paths?.docs;
    let realDocsRoot = null;
    if (docsDir) {
      try { realDocsRoot = realpathSync(docsDir); } catch { realDocsRoot = null; }
    }
    if (!realDocsRoot) {
      return { manifestHash: sha256Hex(Buffer.from('[]', 'utf8')).slice(0, 24), items: [] };
    }

    const byRel = new Map();
    const invalidRels = new Set();
    const touchEntry = (relPath, absPath) => {
      if (invalidRels.has(relPath)) return null;
      let entry = byRel.get(relPath);
      if (entry) return entry;
      const checked = checkContainedRegularFile(docsDir, absPath, realDocsRoot);
      if (checked.status !== 'ok') {
        invalidRels.add(relPath);
        return null;
      }
      entry = { relPath, filesize: Number(checked.stat.size), parentKey: null, bestScore: -1 };
      byRel.set(relPath, entry);
      return entry;
    };

    for (const doc of this.documents) {
      if (!doc || doc.synthetic) continue;
      const docDir = path.posix.dirname(doc.relPath);
      for (const cand of collectDocMediaCandidates(doc, docsDir)) {
        const entry = touchEntry(cand.relPath, cand.absPath);
        if (!entry) continue;
        const score = (cand.isFeatured ? 2 : 0) + (isSameAssetFolder(docDir, cand.relPath) ? 1 : 0);
        if (score > entry.bestScore) {
          entry.bestScore = score;
          entry.parentKey = doc.key;
        }
      }
    }

    for (const cand of this._configMediaCandidates(docsDir)) {
      touchEntry(cand.relPath, cand.absPath);
    }

    const items = [...byRel.keys()].sort().map((relPath) => {
      const { parentKey, filesize } = byRel.get(relPath);
      return { relPath, parentKey, filesize };
    });
    return { manifestHash: sha256Hex(Buffer.from(JSON.stringify(items), 'utf8')).slice(0, 24), items };
  }

  async syncMedia({ knownHash = null, sessionUploads = [], checkRelPath = null } = {}) {
    return this.enqueue(() => {
      if (!this._folderStatsMatch([...this.typeByFolder.keys()])) {
        this.rescan({ collectErrors: true });
      }

      if (typeof checkRelPath === 'string' && checkRelPath.trim()) {
        this._refreshConfigIfChanged();
        const docsDir = this.config?.paths?.docs;
        const norm = checkRelPath.replace(/\\/g, '/').replace(/^\/+/, '');
        const isListed =
          Boolean(docsDir) &&
          (this._configMediaCandidates(docsDir).some((c) => c.relPath === norm) ||
            this.documents.some((doc) => collectDocMediaCandidates(doc, docsDir).some((c) => c.relPath === norm)));
        const referenced = isListed && checkContainedRegularFile(docsDir, path.resolve(docsDir, norm)).status === 'ok';
        return { status: 'ok', referenced };
      }

      const manifest = this.collectMediaManifest();
      const docsDir = this.config?.paths?.docs;
      const inManifest = new Set(manifest.items.map((i) => i.relPath));
      const missingSessionUploads = [];
      for (const raw of Array.isArray(sessionUploads) ? sessionUploads : []) {
        if (!docsDir || typeof raw !== 'string') continue;
        const rel = raw.replace(/\\/g, '/').replace(/^\/+/, '');
        if (!rel || inManifest.has(rel)) continue;
        if (checkContainedRegularFile(docsDir, path.resolve(docsDir, rel)).status !== 'ok' || findForbiddenArtifactReason(rel)) {
          missingSessionUploads.push(rel);
        }
      }

      const unchanged = Boolean(knownHash && knownHash === manifest.manifestHash && missingSessionUploads.length === 0);
      return {
        status: 'ok',
        unchanged,
        manifestHash: manifest.manifestHash,
        ...(unchanged ? null : { items: manifest.items }),
        missingSessionUploads,
      };
    });
  }

  _freshByKey(folder) {
    return this._folderStatsMatch([folder]) ? this.byKey : this.rescan({ collectErrors: true }).byKey;
  }

  _inferParentKey(resolved, byKey = this.byKey) {
    if (!resolved.hierarchical) return { parentStem: null, parentKey: null };
    const inferred = inferDirectoryParentStem(resolved.folder, resolved.stem, byKey);
    return { parentStem: inferred, parentKey: inferred ? `${resolved.folder}/${inferred}` : null };
  }

  _parseSingleDocument(resolved, buffer, currentHash, { keepFolderStats = false, mtimeMs = null } = {}) {
    const ct = this.typeByFolder.get(resolved.folder);
    let parsed;
    try {
      parsed = content.parseDocument(buffer, {
        path: resolved.absPath,
        isPublic: ct?.public !== false,
        collectDiagnostics: true,
        ...this.parseOptions,
      });
    } catch (err) {
      return {
        error: err?.message || 'Markdown file has syntax errors on disk.',
        diagnostics: [{
          severity: 'error',
          file: resolved.relPath,
          relativeFile: resolved.relPath,
          line: Number.isInteger(err?.line) ? err.line : 1,
          column: Number.isInteger(err?.column) ? err.column : 1,
          message: err?.message || 'Markdown parse error.',
        }],
      };
    }

    const diags = (parsed.diagnostics || []).map((d) => ({ ...d, file: resolved.relPath, relativeFile: resolved.relPath }));
    if (diags.some((d) => (d.severity ?? 'error') === 'error') || parsed.header?.fatal) {
      return { error: diags[0]?.message || 'Markdown file has validation errors on disk.', diagnostics: diags };
    }

    let route = null;
    if (ct?.public !== false) {
      const routeRes = computePermalinkRoute({
        folder: resolved.folder,
        wpType: resolved.wpType,
        stem: resolved.stem,
        permalink: ct?.permalink ?? null,
        date: parsed.metadata?.date ?? null,
      });
      if (!routeRes.ok) {
        return {
          error: routeRes.message,
          diagnostics: [{
            severity: 'error',
            file: resolved.relPath,
            relativeFile: resolved.relPath,
            line: 1,
            column: 1,
            message: routeRes.message,
          }],
        };
      }
      route = routeRes.route;
    }

    const prev = this.byKey.get(resolved.key);
    const { parentStem, parentKey } = this._inferParentKey(resolved);
    const modifiedGmt = mtimeMs != null ? formatMtimeGmt(mtimeMs) : statModifiedGmt(resolved.absPath);
    const doc = {
      ...resolved,
      public: ct?.public !== false,
      route,
      synthetic: false,
      parentStem,
      parentKey,
      postId: prev?.postId ?? null,
      baseHash: currentHash,
      modifiedGmt,
      customMeta: parsed.customMeta ?? {},
      buffer,
      parsedDocument: parsed,
      postContent: parsed.postContent,
      metadata: parsed.metadata,
      source: parsed.source,
    };
    attachResolvedMetadata(doc, this.config, { ct, byKey: this.byKey, collectAssets: false });
    this.byKey.set(resolved.key, doc);
    const idx = this.documents.findIndex((d) => d.key === resolved.key);
    if (idx >= 0) this.documents[idx] = doc;
    else this.documents.push(doc);
    if (keepFolderStats) this._updateFolderStatEntry(resolved.folder, resolved.absPath);
    else this._folderStats.delete(resolved.folder);
    return { doc };
  }

  async check({ key, baseHash = null, includeDocument = false, includeDocumentOnChange = false, includeAncestors = false }) {
    let resolved;
    try {
      resolved = this.resolveKey(key);
    } catch (err) {
      return { status: 'invalid', currentHash: null, message: err.message, diagnostics: [] };
    }

    const contained = checkContainedRegularFile(this.config.paths.docs, resolved.absPath);
    if (contained.status === 'missing') {
      if (resolved.hierarchical && resolved.stem.endsWith('/index')) {
        const synth = this._freshByKey(resolved.folder).get(resolved.key);
        if (synth?.synthetic) {
          const changed = Boolean(baseHash && synth.baseHash !== baseHash);
          if (!changed && !includeDocument) {
            return { status: 'ok', exists: true, currentHash: synth.baseHash, mediaStamp: '' };
          }
          return {
            status: changed ? 'conflict' : 'ok',
            exists: true,
            currentHash: synth.baseHash,
            mediaStamp: '',
            document: this._projectDocForEdit(synth),
            ancestors: includeAncestors ? this._collectAncestors(synth) : [],
          };
        }
      }
      this.byKey.delete(resolved.key);
      this.documents = this.documents.filter((d) => d.key !== resolved.key);
      this._folderStats.delete(resolved.folder);
      return { status: 'missing', retired: true, exists: false, currentHash: null, message: 'File deleted or moved on disk.' };
    }
    if (contained.status !== 'ok') {
      return { status: 'invalid', exists: true, currentHash: null, message: contained.message, diagnostics: [] };
    }

    const cached = this.byKey.get(resolved.key);
    const sig = statSignature(contained.stat);
    let currentHash;
    let settledBuffer = null;
    let settledSig = sig;
    let settledMtimeMs = Number(contained.stat.mtimeMs);
    if (cached?._statSig === sig) {
      currentHash = cached.baseHash;
    } else {
      const settled = readFileSettledSync(contained.realPath);
      if (settled.settling) {
        return { status: 'settling', exists: true, currentHash: null, message: 'File is currently being updated on disk.' };
      }
      settledBuffer = settled.buffer;
      settledSig = settled.statSig;
      settledMtimeMs = settled.mtimeMs;
      currentHash = sha256Hex(settledBuffer);
      if (cached && cached.baseHash === currentHash) cached._statSig = settledSig;
    }

    const changed = Boolean(baseHash && currentHash !== baseHash);
    if (!changed && !includeDocument) {
      return { status: 'ok', exists: true, currentHash, mediaStamp: this._computeMediaStamp(cached) };
    }
    if (changed && !includeDocument && !includeDocumentOnChange) {
      return {
        status: 'conflict',
        exists: true,
        currentHash,
        mediaStamp: this._computeMediaStamp(cached),
        message: 'This document changed on disk since you opened it.',
      };
    }

    // Parse only this single open document (no project-wide scan for a single open page)
    let liveDoc = cached && cached.baseHash === currentHash ? cached : null;
    if (!liveDoc) {
      const parsedSingle = this._parseSingleDocument(resolved, settledBuffer, currentHash, { mtimeMs: settledMtimeMs });
      if (parsedSingle.error) {
        return {
          status: 'invalid',
          exists: true,
          currentHash,
          diagnostics: parsedSingle.diagnostics || [],
          message: parsedSingle.error,
        };
      }
      liveDoc = parsedSingle.doc;
      liveDoc._statSig = settledSig;
    }

    return {
      status: changed ? 'conflict' : 'ok',
      exists: true,
      currentHash,
      mediaStamp: this._computeMediaStamp(liveDoc),
      document: this._projectDocForEdit(liveDoc),
      ancestors: includeAncestors ? this._collectAncestors(liveDoc) : [],
      referencedDocuments: includeAncestors ? this._collectReferencedPatterns(liveDoc) : [],
    };
  }

  async reconcile({ type = null, folder = null, known = {} }) {
    const targetFolder = folder || (type ? this.typeByWpType.get(type)?.folder : null);
    const checkFolders = targetFolder ? [targetFolder] : [...this.typeByFolder.keys()];
    let docs = this.documents;
    let rawDiagnostics = this._lastDiagnostics;

    if (!this._folderStatsMatch(checkFolders)) {
      const scan = this.rescan({ collectErrors: true });
      docs = scan.documents;
      rawDiagnostics = scan.diagnostics || [];
    }

    const presentKeys = [];
    const changedDocuments = [];

    for (const doc of docs) {
      if (targetFolder && doc.folder !== targetFolder) continue;
      presentKeys.push(doc.key);
      if (known[doc.key] !== doc.baseHash) {
        changedDocuments.push(this._projectDocForEdit(doc));
      }
    }

    const diagnostics = rawDiagnostics.filter((d) => {
      if (!targetFolder) return true;
      const f = String(d.relativeFile || d.file || '').replace(/\\/g, '/');
      return f.startsWith(`${targetFolder}/`) || f.includes(`/${targetFolder}/`);
    });

    return {
      status: 'ok',
      complete: true,
      presentKeys,
      changedDocuments,
      diagnostics,
    };
  }

  _validateIncomingOverrides(overrides, dst) {
    if (!isPlainObject(overrides)) return 'Overrides must be a plain object.';
    const allowedTop = new Set();
    const allowedSeo = new Set();
    for (const field of DEFAULT_METADATA_REGISTRY.values()) {
      if (field.binding?.kind !== 'override') continue;
      if (field.path.startsWith('seo.')) allowedSeo.add(field.path.slice(4));
      else allowedTop.add(field.path);
    }
    for (const [k, v] of Object.entries(overrides)) {
      if (v === undefined) continue;
      if (!allowedTop.has(k) && k !== 'seo') return `Unknown override field "${k}".`;
      if (v === null) return `Override field "${k}" cannot be null.`;
      if (k === 'navTitle') {
        if (dst.public === false) return 'Non-public documents do not support "navTitle".';
        const check = validateSeoText(v, 'navTitle', { disallowHtml: true, allowEmpty: false });
        if (!check.ok) return check.message;
      }
      if (k === 'seo') {
        if (!isPlainObject(v)) return 'Override "seo" must be an object.';
        for (const [sk, sv] of Object.entries(v)) {
          if (sv === undefined) continue;
          if (!allowedSeo.has(sk)) return `Unknown override field "seo.${sk}".`;
          if (sv === null) return `Override field "seo.${sk}" cannot be null.`;
          if (sk === 'title' && (typeof sv !== 'string' || !sv.trim())) {
            return 'Override "seo.title" must be a nonblank string (omit it to use titlePattern).';
          }
          if (sk === 'image') {
            if (typeof sv !== 'string' || !sv.trim()) return 'Override "seo.image" must be a non-empty local path.';
            const imgAbs = path.resolve(path.dirname(dst.absPath), sv.trim());
            if (checkContainedRegularFile(this.config.paths.docs, imgAbs).status !== 'ok') {
              return `SEO image "${sv}" does not exist inside docs directory.`;
            }
          }
        }
      }
      if (k === 'aliases') {
        if (!Array.isArray(v)) return 'Override "aliases" must be an array of routes.';
        const reserved = getReservedOutputPaths(this.config);
        const seen = new Set();
        for (const raw of v) {
          let norm;
          try {
            norm = normalizeAlias(raw);
          } catch (err) {
            return err?.message || `Invalid alias "${raw}".`;
          }
          if (norm === dst.route) return `Alias "${norm}" cannot match the document's own route.`;
          if (seen.has(norm)) return `Duplicate alias "${norm}".`;
          seen.add(norm);
          const stripped = norm.replace(/^\/+|\/+$/g, '').toLowerCase();
          const collidesReserved =
            stripped &&
            [...reserved].some((item) => {
              const normReserved = String(item).replace(/^\/+|\/+$/g, '').toLowerCase();
              return stripped === normReserved || stripped.startsWith(`${normReserved}/`);
            });
          if (collidesReserved) {
            return `Alias "${norm}" collides with a reserved output path.`;
          }
        }
      }
    }
    return null;
  }

  _buildWriteMetadataPatch({ diskDoc, incomingMetadata, hasOverrides, overrides, hasFeaturedImage, featuredImage, dst, srcDir = null }) {
    const patch = {};
    const authored = diskDoc?.authored ?? {};
    const currentMeta = diskDoc?.metadata ?? {};

    if (typeof incomingMetadata.title === 'string' && incomingMetadata.title !== currentMeta.title) {
      patch.title = incomingMetadata.title;
    }

    const nextStatus = VALID_STATUSES.has(incomingMetadata.status) ? incomingMetadata.status : 'publish';
    if (nextStatus !== (currentMeta.status ?? 'publish') || (authored.status !== undefined && nextStatus !== authored.status)) {
      patch.status = nextStatus;
    }

    const nextOrder = Number.isInteger(incomingMetadata.order) ? incomingMetadata.order : 0;
    if (nextOrder !== (currentMeta.order ?? 0) || (authored.order !== undefined && nextOrder !== authored.order)) {
      patch.order = nextOrder;
    }

    if (Object.prototype.hasOwnProperty.call(incomingMetadata, 'footnotes')) {
      const existingFn = typeof authored.footnotes === 'string' ? authored.footnotes : null;
      applyNormalizedFootnotesPatch(patch, incomingMetadata.footnotes, existingFn);
    }

    if (Object.prototype.hasOwnProperty.call(incomingMetadata, 'date')) {
      if (typeof incomingMetadata.date === 'string' && incomingMetadata.date.length > 0) {
        if (incomingMetadata.date !== authored.date) patch.date = incomingMetadata.date;
      } else if (incomingMetadata.date === null) {
        if (authored.date !== undefined) patch.date = undefined;
      } else if (incomingMetadata.date !== undefined && incomingMetadata.date !== '') {
        patch.date = incomingMetadata.date;
      }
    }

    if (hasOverrides && isPlainObject(overrides)) {
      const prevOverrides = selectOverrides(authored);
      const mergeKeys = new Set([...Object.keys(prevOverrides), ...Object.keys(overrides)]);
      for (const k of mergeKeys) {
        if (k === 'seo' && (isPlainObject(overrides.seo) || isPlainObject(prevOverrides.seo))) {
          const prevSeo = isPlainObject(prevOverrides.seo) ? prevOverrides.seo : {};
          const nextSeo = isPlainObject(overrides.seo) ? overrides.seo : {};
          const seoPatch = {};
          for (const sk of new Set([...Object.keys(prevSeo), ...Object.keys(nextSeo)])) {
            if (nextSeo[sk] !== prevSeo[sk]) seoPatch[sk] = nextSeo[sk];
          }
          if (Object.keys(seoPatch).length > 0) patch.seo = seoPatch;
        } else if (JSON.stringify(overrides[k]) !== JSON.stringify(prevOverrides[k])) {
          patch[k] = overrides[k];
        }
      }
    }

    // Rebase authored entry-relative metadata images (featuredImage, seo.image) when moving across folder depths
    const dstDir = path.dirname(dst.absPath);
    if (srcDir && srcDir !== dstDir) {
      if (!hasFeaturedImage && typeof authored.featuredImage === 'string' && isLocalRelativeUrl(authored.featuredImage)) {
        const rebased = rebaseRelativeAssetUrl(authored.featuredImage, { docsDir: this.config.paths.docs, srcDir, dstDir });
        if (rebased !== authored.featuredImage) patch.featuredImage = rebased;
      }
      if (!(hasOverrides && isPlainObject(overrides?.seo) && Object.prototype.hasOwnProperty.call(overrides.seo, 'image')) && typeof authored.seo?.image === 'string' && isLocalRelativeUrl(authored.seo.image)) {
        const rebased = rebaseRelativeAssetUrl(authored.seo.image, { docsDir: this.config.paths.docs, srcDir, dstDir });
        if (rebased !== authored.seo.image) patch.seo = { ...(patch.seo || {}), image: rebased };
      }
    }

    if (hasFeaturedImage) {
      if (featuredImage === null) {
        patch.featuredImage = undefined;
      } else if (typeof featuredImage === 'string' && featuredImage.trim()) {
        const abs = path.resolve(this.config.paths.docs, featuredImage.replace(/^\/+/, ''));
        patch.featuredImage = toRelativePosixPath(dstDir, abs);
      }
    }
    return patch;
  }

  async reorder({ key, baseHash, type, position, targetKey, known }) {
    return this.enqueue(() => {
      const ct = this.typeByWpType.get(type);
      const inType = (value) => typeof value === 'string' && value.startsWith(ct.folder + '/');
      if (!ct?.hierarchical || !isPlainObject(known) || !inType(key) || (targetKey !== null && !inType(targetKey))) {
        return reorderFailure('invalid', 'INVALID_MOVE', 'Choose pages from the same hierarchical content type.');
      }

      try {
        const { documents, diagnostics } = this._folderStatsMatch([ct.folder])
          ? { documents: this.documents, diagnostics: this._lastDiagnostics }
          : this.rescan({ collectErrors: true });
        const diagnostic = diagnostics.find((d) =>
          (d.severity ?? 'error') === 'error' && (d.relativeFile || d.file || '').startsWith(ct.folder + '/'),
        );
        if (diagnostic) return reorderFailure('invalid', 'INVALID_DOCUMENT', diagnostic.message);

        const active = documents.filter((doc) => doc.wpType === type);
        const currentHash = this.byKey.get(key)?.baseHash ?? null;
        if (!currentHash || (targetKey !== null && !this.byKey.has(targetKey))) {
          return reorderFailure('missing', 'DOCUMENT_MISSING', 'The selected page no longer exists.');
        }
        if (Object.keys(known).length !== active.length || active.some((doc) => known[doc.key] !== doc.baseHash)) {
          return reorderFailure('conflict', 'STALE_LIST', 'The pages changed on disk. Review the refreshed list.', currentHash);
        }
        if (baseHash !== currentHash) {
          return reorderFailure('conflict', 'STALE_LIST', 'The selected page changed on disk.', currentHash);
        }

        const plan = planReorder(active, { key, position, targetKey });
        if (plan.code) return reorderFailure('invalid', plan.code, plan.message, currentHash);
        if (!plan.changes.length) return { status: 'ok', currentHash, changedKeys: [], changedDocuments: [] };

        const writes = plan.changes.map(({ doc, metadata }) => ({
          doc,
          buffer: content.serializeDocument(doc.parsedDocument, { metadata }),
        }));
        const root = this.config.paths.docs;
        if (this._folderStats.has(ct.folder) && !this._folderStatsMatch([ct.folder])) {
          return reorderFailure('conflict', 'STALE_LIST', 'The pages changed during the move.', currentHash);
        }
        for (const doc of active) {
          const failure = verifyReorderFile(root, doc, doc.baseHash);
          if (failure) return failure;
        }
        const failure = commitReorder(root, writes);
        if (failure) {
          try {
            this.rescan({ collectErrors: true });
          } catch {
            this._folderStats.clear();
          }
          return failure;
        }
        let needsRescan = false;
        for (const { doc, buffer } of writes) {
          const parsed = this._parseSingleDocument(doc, buffer, sha256Hex(buffer), { keepFolderStats: true });
          if (parsed.error) {
            needsRescan = true;
            break;
          }
        }
        if (needsRescan) {
          try {
            this.rescan({ collectErrors: true });
          } catch (err) {
            this._folderStats.clear();
            return reorderFailure('error', 'WRITE_FAILED', `Could not verify the saved pages: ${err.message}`);
          }
        }
        const saved = this.byKey.get(key);
        if (!saved) return reorderFailure('missing', 'DOCUMENT_MISSING', 'The moved page disappeared from disk.');
        return {
          status: 'ok',
          currentHash: saved.baseHash,
          changedKeys: writes.map(({ doc }) => doc.key),
          changedDocuments: writes.map(({ doc }) => this._projectDocForEdit(this.byKey.get(doc.key) ?? doc)),
        };
      } catch (err) {
        return reorderFailure('invalid', 'INVALID_DOCUMENT', err.message);
      }
    });
  }

  async save({
    key,
    newKey = null,
    baseHash = null,
    metadata = {},
    postContent = '',
    hasOverrides = false,
    overrides = undefined,
    hasFeaturedImage = false,
    featuredImage = undefined,
    hasCustomMeta = false,
    customMeta = null,
  }) {
    return this.enqueue(async () => {
      let src;
      try {
        src = this.resolveKey(key);
      } catch (err) {
        return { status: 'invalid', currentHash: null, message: err.message };
      }

      const isMove = Boolean(newKey && String(newKey).toLowerCase() !== src.key);
      let dst = src;
      if (isMove) {
        try {
          dst = this.resolveKey(newKey);
        } catch (err) {
          return { status: 'invalid', currentHash: null, message: err.message };
        }
        if (src.folder !== dst.folder) {
          return { status: 'invalid', currentHash: null, message: 'Cannot move document across content types.' };
        }
      }

      const buildDiskConflict = (bytes, hash, message) => {
        const existingCached = this.byKey.get(src.key);
        let liveDoc = existingCached?.baseHash === hash ? existingCached : null;
        if (!liveDoc && bytes) {
          const parsedDisk = this._parseSingleDocument(src, bytes, hash);
          if (!parsedDisk.error) liveDoc = parsedDisk.doc;
        }
        return {
          status: 'conflict',
          exists: true,
          currentHash: hash,
          message,
          ...(liveDoc
            ? { document: this._projectDocForEdit(liveDoc), ancestors: this._collectAncestors(liveDoc) }
            : {}),
        };
      };

      const srcPathCheck = checkNoSymlinkPath(this.config.paths.docs, src.absPath);
      const cachedBeforeSave = this.byKey.get(src.key);
      const isMaterializingSynthetic = Boolean(
        !isMove &&
        cachedBeforeSave?.synthetic &&
        baseHash === EMPTY_DOC_HASH &&
        srcPathCheck.ok &&
        !srcPathCheck.stat,
      );
      const isCreate = baseHash === null || isMaterializingSynthetic;
      if (isCreate) {
        if (!srcPathCheck.ok) return { status: 'invalid', currentHash: null, message: srcPathCheck.reason };
        if (srcPathCheck.stat) {
          return { status: 'conflict', exists: true, currentHash: null, message: `File "${src.relPath}" already exists on disk.` };
        }
        const effectiveDate = typeof metadata.date === 'string' && metadata.date.length > 0 ? metadata.date : null;
        const createDst = effectiveDate ? { ...src, route: this._routeFor(src, effectiveDate) } : src;
        if (hasOverrides) {
          const ovErr = this._validateIncomingOverrides(overrides, createDst);
          if (ovErr) return { status: 'invalid', currentHash: null, message: ovErr };
        }

        const cleanContent = this._unprojectPostContent(postContent, path.dirname(src.absPath));
        const derivedTitle = content.deriveFilenameTitle(src.absPath);
        const title = (typeof metadata.title === 'string' && metadata.title.trim()) ? metadata.title : derivedTitle;
        const hasLeadingH1 = /^\s*(?:<!--\s*wp:(?:core\/)?heading\s+\{[^}]*"level"\s*:\s*1\b|<h1\b)/i.test(cleanContent);
        const seedBuf = hasLeadingH1
          ? Buffer.from(`---\ntitle: ${JSON.stringify(title)}\n---\n`, 'utf8')
          : Buffer.from('', 'utf8');
        const seedParsed = content.parseDocument(seedBuf, { path: src.absPath, ...this.parseOptions });
        const patch = this._buildWriteMetadataPatch({
          diskDoc: seedParsed,
          incomingMetadata: { ...metadata, title },
          hasOverrides,
          overrides,
          hasFeaturedImage,
          featuredImage,
          dst: createDst,
        });
        let nextBuffer;
        try {
          const serializeOpts = { postContent: cleanContent, metadata: patch };
          if (hasCustomMeta && isPlainObject(customMeta)) serializeOpts.customMeta = customMeta;
          nextBuffer = content.serializeDocument(seedParsed, serializeOpts);
        } catch (err) {
          return { status: 'invalid', currentHash: null, message: err?.message || 'Failed to serialize Markdown.' };
        }
        try {
          writeFileAtomic(src.absPath, nextBuffer, { exclusive: true });
        } catch (err) {
          if (err?.code === 'EEXIST') {
            return { status: 'conflict', exists: true, currentHash: null, message: `File "${src.relPath}" was created externally on disk.` };
          }
          return { status: 'error', currentHash: null, message: err?.message || 'Failed to create file.' };
        }

        this.rescan({ collectErrors: true });
        const createdDoc = this.byKey.get(src.key);
        const nextHash = sha256Hex(nextBuffer);
        return {
          status: 'ok',
          key: src.key,
          slug: src.slug,
          route: createdDoc?.route ?? createDst.route,
          currentHash: nextHash,
          metadata: createdDoc?.metadata ?? metadata,
          document: createdDoc ? this._projectDocForEdit(createdDoc) : null,
        };
      }

      // Existing file update or move
      const srcCheck = finalizeContainedRegularFile(srcPathCheck);
      if (srcCheck.status === 'missing') {
        return { status: 'conflict', code: 'DOCUMENT_MISSING', retired: true, exists: false, currentHash: null, message: 'File was deleted or moved on disk.' };
      }
      if (srcCheck.status !== 'ok') {
        return { status: 'invalid', currentHash: null, message: srcCheck.message };
      }

      const diskBytes = readFileSync(srcCheck.realPath);
      const diskHash = sha256Hex(diskBytes);
      if (diskHash !== baseHash) {
        return buildDiskConflict(diskBytes, diskHash, 'This document changed on disk since you opened it.');
      }

      const cached = this.byKey.get(src.key);
      let diskParsed = cached?.baseHash === diskHash ? cached.parsedDocument : null;
      if (!diskParsed) {
        try {
          diskParsed = content.parseDocument(diskBytes, { path: src.absPath, isPublic: src.public !== false, ...this.parseOptions });
        } catch (err) {
          return { status: 'invalid', currentHash: diskHash, message: err?.message || 'Markdown file on disk has syntax errors.' };
        }
      }

      const srcDir = path.dirname(src.absPath);
      const dstDir = path.dirname(dst.absPath);
      const projectedOriginal = !isMove
        ? projectPostContentMediaUrls(diskParsed.postContent, {
            docsDir: this.config.paths.docs,
            docAbsPath: src.absPath,
            wpType: src.wpType,
          })
        : null;

      let cleanContent;
      if (!isMove && postContent === projectedOriginal) {
        cleanContent = diskParsed.postContent;
      } else {
        const originalSpellings = collectOriginalSpellings(diskParsed.postContent, {
          docsDir: this.config.paths.docs,
          srcDir,
        });
        cleanContent = this._unprojectPostContent(postContent, isMove ? srcDir : dstDir, originalSpellings);
      }

      if (isMove) {
        const destCheck = checkNoSymlinkPath(this.config.paths.docs, dst.absPath);
        if (!destCheck.ok) {
          return { status: 'invalid', currentHash: diskHash, message: destCheck.reason };
        }
        if (destCheck.stat) {
          return buildDiskConflict(diskBytes, diskHash, `Destination "${dst.relPath}" already exists on disk.`);
        }
        if (srcDir !== dstDir) {
          cleanContent = rewriteHtmlUrls(
            cleanContent,
            (url) => rebaseRelativeAssetUrl(url, { docsDir: this.config.paths.docs, srcDir, dstDir }),
            {
              docRefMapper: (raw) => rebaseRelativeAssetUrl(raw, { docsDir: this.config.paths.docs, srcDir, dstDir, markdown: true }),
              rewriteAllAnchors: true,
            },
          );
        }
      }

      const nextDate = Object.prototype.hasOwnProperty.call(metadata, 'date')
        ? (typeof metadata.date === 'string' && metadata.date.length > 0 ? metadata.date : null)
        : (diskParsed.metadata?.date ?? null);
      if (nextDate) dst = { ...dst, route: this._routeFor(dst, nextDate) };

      if (hasOverrides) {
        const ovErr = this._validateIncomingOverrides(overrides, dst);
        if (ovErr) return { status: 'invalid', currentHash: diskHash, message: ovErr };
      }

      const patch = this._buildWriteMetadataPatch({
        diskDoc: diskParsed,
        incomingMetadata: metadata,
        hasOverrides,
        overrides,
        hasFeaturedImage,
        featuredImage,
        dst,
        srcDir,
      });

      let nextBuffer;
      try {
        const serializeOpts = { postContent: cleanContent, metadata: patch };
        if (hasCustomMeta && isPlainObject(customMeta)) serializeOpts.customMeta = customMeta;
        nextBuffer = content.serializeDocument(diskParsed, serializeOpts);
      } catch (err) {
        return { status: 'invalid', currentHash: diskHash, message: err?.message || 'Failed to serialize Markdown.' };
      }
      const nextHash = sha256Hex(nextBuffer);

      // Final commit-boundary race check immediately before writing
      const finalCheck = checkContainedRegularFile(this.config.paths.docs, src.absPath);
      const finalBytes = finalCheck.status === 'ok' ? readFileSync(finalCheck.realPath) : null;
      const finalHash = finalBytes ? sha256Hex(finalBytes) : null;
      if (finalHash !== baseHash) {
        if (finalCheck.status === 'ok') {
          return buildDiskConflict(finalBytes, finalHash, 'File changed on disk right before commit.');
        }
        return { status: 'conflict', code: 'DOCUMENT_MISSING', retired: true, exists: false, currentHash: null, message: 'File was deleted or moved on disk.' };
      }

      try {
        if (!isMove) {
          writeFileAtomic(src.absPath, nextBuffer, { exclusive: false });
        } else {
          try {
            writeFileAtomic(dst.absPath, nextBuffer, { exclusive: true });
          } catch (err) {
            if (err?.code === 'EEXIST') {
              return buildDiskConflict(diskBytes, diskHash, `Destination "${dst.relPath}" already exists on disk.`);
            }
            throw err;
          }
          // Recheck old file bytes BEFORE unlinking so a concurrent external edit is never lost.
          const srcAfterMoveBytes = readFileSync(src.absPath);
          const srcAfterMoveHash = sha256Hex(srcAfterMoveBytes);
          if (srcAfterMoveHash !== baseHash) {
            return buildDiskConflict(srcAfterMoveBytes, srcAfterMoveHash, 'Source file changed during move; both files were preserved.');
          }
          unlinkSync(src.absPath);
        }
      } catch (err) {
        return { status: 'error', currentHash: diskHash, message: err?.message || 'Failed to commit file to disk.' };
      }

      const affectsChildTitles = Boolean(
        dst.hierarchical &&
        patch.title !== undefined &&
        this.typeByFolder.get(dst.folder)?.titlePattern?.includes('%parent%') &&
        this.documents.some((d) => d.parentKey === dst.key),
      );
      if (isMove || affectsChildTitles || this._parseSingleDocument(dst, nextBuffer, nextHash, { keepFolderStats: true }).error) {
        this.rescan({ collectErrors: true });
      }
      const updatedDoc = this.byKey.get(dst.key);
      const projected = updatedDoc ? this._projectDocForEdit(updatedDoc) : null;
      return {
        status: 'ok',
        key: dst.key,
        slug: dst.slug,
        route: updatedDoc?.route ?? dst.route,
        currentHash: nextHash,
        postContent: projected?.postContent ?? postContent,
        metadata: updatedDoc?.metadata ?? metadata,
        document: projected,
      };
    });
  }

  async delete({ key, baseHash = null }) {
    return this.enqueue(async () => {
      let src;
      try {
        src = this.resolveKey(key);
      } catch (err) {
        return { status: 'invalid', currentHash: null, message: err.message };
      }
      const check = checkContainedRegularFile(this.config.paths.docs, src.absPath);
      if (check.status === 'missing') {
        if (this.byKey.get(src.key)?.synthetic) {
          return {
            status: 'invalid',
            currentHash: null,
            message: 'Cannot delete a synthesized folder placeholder while child pages exist in its folder.',
          };
        }
        this.byKey.delete(src.key);
        return { status: 'conflict', retired: true, exists: false, currentHash: null, message: 'File was already deleted on disk.' };
      }
      const diskHash = sha256Hex(readFileSync(check.realPath));
      if (baseHash && diskHash !== baseHash) {
        return { status: 'conflict', exists: true, currentHash: diskHash, message: 'File changed on disk since you opened it.' };
      }
      unlinkSync(check.realPath);
      this.byKey.delete(src.key);
      this.documents = this.documents.filter((d) => d.key !== src.key);
      this._folderStats.delete(src.folder);
      return { status: 'ok', currentHash: null };
    });
  }

  /**
   * Architecture 6: Direct single-copy project upload into owning document's adjacent `assets/` directory.
   */
  async stageMedia({ ownerKey = null, filename = '', base64Data = '' }) {
    return this.enqueue(async () => {
      const cleanName = path.basename(String(filename || '')).replace(/[^a-zA-Z0-9._-]/g, '-');
      const ext = path.extname(cleanName).toLowerCase();
      if (!cleanName || cleanName.startsWith('.') || !ext || FORBIDDEN_MEDIA_EXTS.has(ext)) {
        return { status: 'invalid', message: `Unsupported or unsafe media filename "${filename}".` };
      }
      const buf = Buffer.from(String(base64Data || ''), 'base64');
      if (buf.length === 0 || buf.length > MAX_UPLOAD_BYTES) {
        return { status: 'invalid', message: 'Uploaded media file is empty or exceeds size limit.' };
      }

      let baseDir = path.join(this.config.paths.docs, 'pages', 'assets');
      if (ownerKey) {
        try {
          const owner = this.resolveKey(ownerKey);
          baseDir = path.join(path.dirname(owner.absPath), 'assets');
        } catch {
          // Fall back to pages/assets
        }
      }
      const dirCheck = checkNoSymlinkPath(this.config.paths.docs, baseDir);
      if (!dirCheck.ok) return { status: 'invalid', message: dirCheck.reason };
      mkdirSync(baseDir, { recursive: true });

      const stem = cleanName.slice(0, -ext.length) || 'upload';
      let targetPath = null;
      for (let i = 0; i < 1000; i += 1) {
        const candidateName = i === 0 ? `${stem}${ext}` : `${stem}-${i + 1}${ext}`;
        const candidate = path.join(baseDir, candidateName);
        try {
          writeFileAtomic(candidate, buf, { exclusive: true });
          targetPath = candidate;
          break;
        } catch (err) {
          if (err?.code === 'EEXIST') continue;
          return { status: 'error', message: err?.message || 'Failed to write media file.' };
        }
      }
      if (!targetPath) return { status: 'error', message: 'Could not allocate unique media filename.' };

      const docsRelativePath = path.relative(this.config.paths.docs, targetPath).split(path.sep).join('/');
      return { status: 'ok', docsRelativePath };
    });
  }

  /**
   * Workflow 6: Save user's unsaved dirty buffer into an exclusive private draft under `.gutendocs/recovery/`.
   * Serializes from reviewed base + dirty buffer (NEVER reads agent's newly modified disk body).
   */
  async saveRecoveryCopy({ key = null, baseHash = null, metadata = {}, postContent = '' }) {
    return this.enqueue(async () => {
      const rootCheck = checkNoSymlinkPath(this.config.projectRoot, path.join(this.config.projectRoot, '.gutendocs', 'recovery'));
      if (!rootCheck.ok) {
        return { status: 'error', message: `Unsafe recovery directory: ${rootCheck.reason}` };
      }
      const recoveryDir = rootCheck.realPath;
      if (isStrictlyInside(this.config.paths.docs, recoveryDir) || isStrictlyInside(this.config.paths.output, recoveryDir)) {
        return { status: 'error', message: 'Recovery directory must stay outside docs and output paths.' };
      }
      mkdirSync(recoveryDir, { recursive: true, mode: 0o700 });

      const cached = key ? this.byKey.get(key) : null;
      const baseDoc = cached && (!baseHash || cached.baseHash === baseHash) ? cached : null;
      const srcDir = baseDoc ? path.dirname(baseDoc.absPath) : path.join(this.config.paths.docs, 'pages');
      const cleanContent = this._unprojectPostContent(postContent, srcDir);

      const title = String(metadata.title || baseDoc?.metadata?.title || 'Recovered draft').trim();
      const recoveryMeta = { ...metadata, title, status: 'draft' };
      if (Object.prototype.hasOwnProperty.call(recoveryMeta, 'footnotes')) {
        const baseFn = typeof baseDoc?.authored?.footnotes === 'string' ? baseDoc.authored.footnotes : null;
        applyNormalizedFootnotesPatch(recoveryMeta, recoveryMeta.footnotes, baseFn);
      }
      const minimalMeta = { title, status: 'draft' };
      const trySerialize = (parsedDoc) => {
        for (const metaPatch of [recoveryMeta, minimalMeta]) {
          try {
            return content.serializeDocument(parsedDoc, { postContent: cleanContent, metadata: metaPatch });
          } catch {
            // Try fallback
          }
        }
        return null;
      };

      const seedFrontmatter = `---\ntitle: ${JSON.stringify(title)}\nstatus: draft\n---\n`;
      const outBuf =
        (baseDoc?.parsedDocument && trySerialize(baseDoc.parsedDocument)) ||
        trySerialize(
          content.parseDocument(Buffer.from(`${seedFrontmatter}\nRecovery.\n`, 'utf8'), {
            path: path.join(recoveryDir, 'recovery.md'),
            ...this.parseOptions,
          }),
        ) ||
        Buffer.from(`${seedFrontmatter}\n${cleanContent}\n`, 'utf8');

      const safeSlug = String(key || title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'draft';
      const fileName = `${safeSlug}-${formatIsoStamp()}-${randomBytes(4).toString('hex')}.md`;
      const targetPath = path.join(recoveryDir, fileName);
      try {
        writeFileAtomic(targetPath, outBuf, { mode: 0o600, exclusive: true });
      } catch (err) {
        return { status: 'error', message: err?.message || 'Failed to write recovery file.' };
      }
      return {
        status: 'ok',
        recoveryPath: targetPath,
        relativePath: path.relative(this.config.projectRoot, targetPath).split(path.sep).join('/'),
      };
    });
  }

  _resolveCopyableThemeSource(slug) {
    if (slug === 'gutendocs' && this.bundledThemeDir && existsSync(this.bundledThemeDir)) {
      if (validateCopyableThemeDir(this.bundledThemeDir, slug).ok) {
        return { ok: true, dir: this.bundledThemeDir };
      }
    }
    if (this.coreThemesDir) {
      if (isStrictlyInside(this.config.projectRoot, this.coreThemesDir)) {
        const ancestor = checkNoSymlinkPath(this.config.projectRoot, this.coreThemesDir);
        if (!ancestor.ok) return ancestor;
      }
      const coreRootStat = lstatSync(this.coreThemesDir, { throwIfNoEntry: false });
      if (coreRootStat?.isSymbolicLink()) {
        return { ok: false, reason: 'Core themes directory must not be a symbolic link.' };
      }
      if (coreRootStat?.isDirectory()) {
        const coreCheck = checkNoSymlinkPath(this.coreThemesDir, path.join(this.coreThemesDir, slug));
        if (!coreCheck.ok) return coreCheck;
        if (coreCheck.stat?.isDirectory()) {
          const copyCheck = validateCopyableThemeDir(coreCheck.realPath, slug);
          return copyCheck.ok ? { ok: true, dir: coreCheck.realPath } : copyCheck;
        }
      }
    }
    return { ok: false, reason: `Theme "${slug}" is not a project-owned or installed theme directory.` };
  }

  /**
   * Architecture 10: Persist Site Editor template/part/theme.json customizations into project-owned theme files.
   * Copies bundled `gutendocs` or stock WordPress block theme into `config.paths.themes/<slug>/` on first
   * customization without mutating installed/core files or clobbering an existing project theme.
   */
  async saveThemeFiles({ files = [], themeSlug = null, settings = null }) {
    return this.enqueue(async () => {
      const hasFiles = Array.isArray(files) && files.length > 0;
      if (settings !== null && settings !== undefined && !isPlainObject(settings)) {
        return { status: 'invalid', message: 'Site settings payload must be a plain object.' };
      }
      const hasSettings = isPlainObject(settings) && Object.keys(settings).length > 0;
      if (hasFiles && hasSettings) {
        return { status: 'invalid', message: 'Cannot mix theme files and site settings in a single save request.' };
      }
      if (hasSettings) {
        const allowedKeys = new Set(['siteTagline', 'logo']);
        const patch = {};
        for (const [k, v] of Object.entries(settings)) {
          if (!allowedKeys.has(k)) {
            return { status: 'invalid', message: `Unknown site setting "${k}".` };
          }
          if (v !== null && typeof v !== 'string') {
            return {
              status: 'invalid',
              message:
                k === 'siteTagline'
                  ? 'Invalid "siteTagline": expected a string or null.'
                  : 'Invalid "logo": expected a local image path under docs or null.',
            };
          }
          patch[k] = v;
        }
        try {
          const updatedConfig = saveConfigOverrides(this.config.projectRoot, patch);
          this.config = updatedConfig;
          this._configStatSig = this._fileStatSig(updatedConfig.configPath);
          return {
            status: 'ok',
            ok: true,
            settingsSaved: true,
            settings: { siteTagline: updatedConfig.siteTagline, logo: updatedConfig.logo },
          };
        } catch (err) {
          const isInvalid =
            err?.name === 'ConfigError' &&
            (err.code === 'config-invalid' || err.code === 'unsafe-asset' || err.code === 'missing-asset');
          return { status: isInvalid ? 'invalid' : 'error', message: err?.message || 'Failed to save site settings.' };
        }
      }

      const slug = String(themeSlug || this.config.theme || 'gutendocs').trim();
      if (!/^[a-z0-9][a-z0-9_-]*$/i.test(slug)) {
        return { status: 'invalid', message: `Invalid theme slug "${slug}".` };
      }
      if (!hasFiles) {
        return { status: 'ok', written: [] };
      }

      const normalizedFiles = [];
      for (const file of files) {
        const rel = String(file?.path || '').replace(/\\/g, '/').replace(/^\/+/, '');
        if (rel !== 'theme.json' && !/^(?:templates|parts)\/[a-z0-9][a-z0-9_-]*\.html$/.test(rel)) {
          return { status: 'invalid', message: `Disallowed theme file path "${rel}".` };
        }
        normalizedFiles.push({ rel, content: String(file?.content ?? '') });
      }

      const projectThemesDir = this.config.paths.themes;
      const themeDir = path.join(projectThemesDir, slug);
      const dirCheck = checkNoSymlinkPath(this.config.projectRoot, themeDir);
      if (!dirCheck.ok) return { status: 'invalid', message: dirCheck.reason };

      const existingThemeStat = dirCheck.stat;
      if (existingThemeStat && !existingThemeStat.isDirectory()) {
        return { status: 'invalid', message: `Theme path "${slug}" is not a directory.` };
      }

      if (!existingThemeStat) {
        const source = this._resolveCopyableThemeSource(slug);
        if (!source.ok) return { status: 'invalid', message: source.reason };
        mkdirSync(projectThemesDir, { recursive: true });
        const tmpCopy = path.join(projectThemesDir, `.gutendocs-theme-${randomBytes(4).toString('hex')}`);
        try {
          cpSync(source.dir, tmpCopy, { recursive: true, dereference: false });
          const raceStat = lstatSync(themeDir, { throwIfNoEntry: false });
          if (raceStat) {
            rmSync(tmpCopy, { recursive: true, force: true });
            if (!raceStat.isDirectory() || raceStat.isSymbolicLink()) {
              return { status: 'invalid', message: `Theme path "${slug}" is not a directory.` };
            }
          } else {
            renameSync(tmpCopy, themeDir);
          }
        } catch (err) {
          rmSync(tmpCopy, { recursive: true, force: true });
          return { status: 'error', message: err?.message || 'Failed to copy theme into project.' };
        }
      }

      const targets = [];
      for (const { rel, content: fileContent } of normalizedFiles) {
        const targetAbs = path.join(themeDir, ...rel.split('/'));
        const fCheck = checkNoSymlinkPath(themeDir, targetAbs);
        if (!fCheck.ok) return { status: 'invalid', message: fCheck.reason };
        targets.push({ rel, targetAbs, content: fileContent });
      }

      const written = [];
      try {
        for (const { rel, targetAbs, content: fileContent } of targets) {
          writeFileAtomic(targetAbs, Buffer.from(fileContent, 'utf8'), { exclusive: false });
          written.push(rel);
        }
      } catch (err) {
        return { status: 'error', message: err?.message || 'Failed to write theme file.' };
      }
      return { status: 'ok', themeDir, written };
    });
  }
}
