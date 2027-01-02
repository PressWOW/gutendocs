import { isUtf8 } from 'node:buffer';
import { statSync } from 'node:fs';
import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { equivalent, escape, findInvalidBlockRef, markup, rewrite } from './blocks.js';
import { scanProjectDocuments as rawScanProjectDocuments } from './discovery.js';
import { DEFAULT_METADATA_REGISTRY, fail, frontmatter, patchMetadata, sanitizeCustomMeta, validateMetadata } from './metadata.js';
import { parseTree } from './mixed.js';
import { patchBody, visitAligned } from './patch.js';
import { buildRegistryTrie, deleteNestedLeaf, getNestedLeaf, hasOwn, isPlainObject, setNestedLeaf } from './registry.js';

export {
  createMetadataRegistry, DEFAULT_METADATA_REGISTRY, exportBootstrapMetadataSchema,
  extractMetadataAssets, frontmatter, metadataLocation, normalizeAliasRoute,
  normalizeSlug, normalizeStem, parseFrontmatterDateToMysqlGmt, patchMetadata,
  RESERVED_FRONTMATTER_KEYS, selectOverrides, validateFrontmatterDate,
  validateMetadata, validateMetadataDiagnostics,
} from './metadata.js';
export { sortDiagnostics } from './registry.js';
export { documentIdentity, validateTree } from './routes.js';
export {
  allocateDeterministicPostIds, compareUtf8Bytes, computeBasePostId, computeCanonicalRoute,
  computeRenamedStem, POST_ID_MAX, POST_ID_MIN, POST_ID_RANGE, stemToSlug, validateStem,
} from './ids.js';
export { compareDiagnostics, createDiagnostic, DIAGNOSTIC_CODES } from './diagnostics.js';
export {
  createHeadingIdAllocator, extractHeadingsFromHtml, extractHeadingsFromMarkdown,
  resolveHeadingIds, slugifyHeading,
} from './headings.js';
export { AliasError, normalizeAlias, validateAliases } from './aliases.js';
export { CORE_DIRECTIVES, findInvalidBlockRef, isValidRelativeMarkdownRef } from './blocks.js';
export {
  computePermalinkRoute,
  DEFAULT_TITLE_PATTERN,
  formatTitlePattern,
  validatePermalinkPattern,
  validateTitlePattern,
} from './patterns.js';
export {
  attachResolvedMetadata,
  collectParentTitles,
  DocumentStoreError,
  EMPTY_DOC_HASH,
  pruneUnneededSyntheticDocs,
  resolveDocumentMetadata,
  sha256Hex,
} from './discovery.js';

function statModifiedGmt(absPath) {
  if (!absPath) return null;
  try {
    const ms = Number(statSync(absPath).mtimeMs);
    return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 19).replace('T', ' ') : null;
  } catch {
    return null;
  }
}

export function scanProjectDocuments(config, contentAdapter, options) {
  const result = rawScanProjectDocuments(config, contentAdapter, options);
  for (const doc of result.documents) {
    if (doc.modifiedGmt === undefined) doc.modifiedGmt = statModifiedGmt(doc.absPath);
    if (doc.customMeta === undefined) doc.customMeta = doc.parsedDocument?.customMeta ?? {};
  }
  return result;
}
export {
  buildContentGraph, diagnoseRenderedLinks,
  loadContentGraph, parseSrcsetCandidates, validateContentGraph,
} from './graph.js';

const DIRECTIVE_REGISTRIES = new WeakSet();

export function createDirectiveRegistry(entries = {}) {
  if (entries instanceof Map && DIRECTIVE_REGISTRIES.has(entries)) return entries;
  const registry = new Map();
  for (const [slug, value] of entries instanceof Map || Array.isArray(entries) ? entries : Object.entries(entries)) {
    const mapping = typeof value === 'string' ? { name: value } : value;
    if (registry.has(slug) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || !/^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/.test(mapping?.name)) {
      throw new TypeError('Invalid or duplicate directive mapping for ' + slug);
    }
    registry.set(slug, mapping);
  }
  DIRECTIVE_REGISTRIES.add(registry);
  return registry;
}

function context(source, path, directives, fencedCode) {
  return {
    source, path, directives, fencedCode,
    error(offset, reason) {
      fail(path, source.slice(0, offset).split('\n').length, reason);
    },
  };
}

function spans(source, header, tree) {
  const bytes = new Uint32Array(source.length + 1);
  let offset = 0;
  let size = 0;
  for (const char of source) {
    offset += char.length;
    size += Buffer.byteLength(char);
    bytes[offset] = size;
  }
  const range = ({ start, end }) => ({ start: bytes[start], end: bytes[end] });
  function span(node) {
    const children = node.children.map(span);
    const fragments = [...node.children, { start: node.end }].map((next, i) =>
      range({ start: i ? node.children[i - 1].end : node.start, end: next.start }),
    );
    return { ...range(node), name: node.name, children, fragments };
  }
  return {
    metadata: Object.fromEntries(Object.entries(header.fields).map(([k, v]) => [k, range(v)])),
    body: span(tree),
  };
}

function visit(node, callback) {
  for (const child of node.children) {
    callback(child);
    visit(child, callback);
  }
}

function titleCaseSegment(seg, fallback) {
  const cleaned = String(seg ?? '').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.split(' ').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

export function deriveFilenameTitle(filePath) {
  if (!filePath || filePath === '<document>') return 'Untitled';
  const norm = String(filePath).replace(/\\/g, '/').replace(/\.md$/i, '');
  const base = posix.basename(norm);
  if (base.toLowerCase() === 'index') {
    const dir = posix.basename(posix.dirname(norm));
    if (!dir || dir === '.' || dir === '/' || dir.toLowerCase() === 'pages') return 'Home';
    return titleCaseSegment(dir, 'Home');
  }
  return titleCaseSegment(base, 'Untitled');
}

function extractHeadingPlainText(node) {
  if (node.kind === 'markdown' && node.ast) {
    const walk = (nodes) =>
      (nodes ?? []).map((n) => {
        if (n.type === 'text' || n.type === 'inlineCode') return n.value ?? '';
        if (n.type === 'break') return ' ';
        if (n.type === 'image' || n.type === 'imageReference') return n.alt ?? '';
        if (n.type === 'html' || n.type === 'gdTooltip' || n.type === 'gdCommentOpen' || n.type === 'gdCommentClose') return '';
        return walk(n.children);
      }).join('');
    return walk(node.ast.children).replace(/\s+/g, ' ').trim();
  }
  return (node.parts ?? [])
    .join('')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(?:39|x27);/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function patchH1HeadingSource(source, node, newTitle, eol) {
  const cleanTitle = String(newTitle).replace(/\r?\n/g, ' ').trim();
  const raw = source.slice(node.start, node.end);
  if (node.kind === 'markdown') {
    const setext = /^([ \t]*)([\s\S]*?\r?\n)([ \t]*=+[ \t]*)$/.exec(raw);
    if (setext) return `${setext[1]}${cleanTitle}${eol}${setext[3]}`;
    const atx = /^([ \t]{0,3}#[ \t]+)(.*?)([ \t]+#+[ \t]*)?$/.exec(raw);
    if (atx) return `${atx[1]}${cleanTitle}${atx[3] ?? ''}`;
    return `# ${cleanTitle}`;
  }
  return raw.replace(/(<h1\b[^>]*>)([\s\S]*?)(<\/h1>)/i, (_, open, _inner, close) => `${open}${escape(cleanTitle)}${close}`);
}

export function parseDocument(buffer, options = {}) {
  const { path = '<document>', resolveAssetUrl, registry = DEFAULT_METADATA_REGISTRY, collectDiagnostics = false, isPublic = true } = options;
  if (!Buffer.isBuffer(buffer) || !isUtf8(buffer)) fail(path, 1, 'Expected a UTF-8 Buffer');
  const source = buffer.toString();
  const header = frontmatter(source, path, { registry, collectDiagnostics, isPublic });
  const ctx = context(source, path, createDirectiveRegistry(options.directives), options.fencedCode);
  const urls = new Map();
  if (resolveAssetUrl) {
    ctx.preview = (url, attr) => {
      if (!url || /^(?:[a-z][\w+.-]*:|[/?#])/i.test(url) || (attr === 'href' && !/\.md(?:[?#]|$)/i.test(url))) return;
      const resolved = posix.join(posix.dirname(path), url.split(/[?#]/)[0]);
      const preview = resolveAssetUrl(url, path, resolved);
      if (preview && preview !== url) {
        if (urls.has(preview) && urls.get(preview) !== url) urls.set(preview, null);
        else urls.set(preview, url);
      }
      return preview;
    };
  }
  const tree = header.fatal ? { name: null, start: header.end, end: source.length, children: [] } : parseTree(ctx, header.end);

  let titleOrigin = 'filename';
  let titleRange = null;
  let effectiveTitle;
  if (typeof header.authored?.title === 'string' && header.authored.title.trim().length > 0) {
    titleOrigin = 'frontmatter';
    effectiveTitle = header.authored.title;
  } else if (
    !header.fatal &&
    tree.children.length > 0 &&
    tree.children[0].name === 'core/heading' &&
    tree.children[0].attrs?.level === 1
  ) {
    const h1Text = extractHeadingPlainText(tree.children[0]);
    if (h1Text) {
      titleOrigin = 'h1';
      titleRange = { start: tree.children[0].start, end: tree.children[0].end };
      effectiveTitle = h1Text;
    } else {
      effectiveTitle = deriveFilenameTitle(path);
    }
  } else {
    effectiveTitle = deriveFilenameTitle(path);
  }

  const metadata = { ...header.metadata, ...(effectiveTitle !== undefined ? { title: effectiveTitle } : {}) };
  const editableChildren = titleOrigin === 'h1' ? tree.children.slice(1) : tree.children;
  const postContent = editableChildren.map((child) => markup(child)).join('\n\n');

  let cachedSpans;
  return Object.defineProperty(
    {
      ...ctx, buffer, header, metadata, authored: header.authored, customMeta: header.customMeta ?? {},
      titleOrigin, titleRange,
      lines: header.lines, locations: header.locations, tree, urls, postContent,
      diagnostics: header.diagnostics, eol: source.includes('\r\n') ? '\r\n' : '\n',
    },
    'spans',
    { configurable: true, get: () => (cachedSpans ??= spans(source, header, tree)) },
  );
}

function urlsIn(html) {
  const urls = [];
  rewrite(html, (url) => {
    urls.push(url);
  });
  return urls;
}

function restoreUrls(doc, previewTree, sourceTree, submitted, editor, restore) {
  const ambiguous = [...doc.urls.values()].includes(null);
  function restoreNode(node, preview, original) {
    node.parts = node.parts.map((part, i) => {
      const prior = original && urlsIn(preview.parts[i] ?? '');
      const relative = original && urlsIn(original.parts[i] ?? '');
      let index = 0;
      return rewrite(part, (url) => {
        const position = index++;
        const restored = restore?.(url, doc.path) ?? doc.urls.get(url);
        if (restored !== null) return restored;
        if (prior?.[position] === url && relative[position]) return relative[position];
        editor.error(node.start, 'Ambiguous preview URL ' + url);
      });
    });
  }
  if (ambiguous) visitAligned(previewTree, sourceTree, submitted, restoreNode);
  else visit(submitted, restoreNode);
}

function tryParseJson(raw) {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false, value: undefined };
  }
}

function mergeAuthoredPatch(document, patch, registry) {
  const currentAuthored = document.authored ?? document.header?.authored ?? {};
  const nextAuthored = structuredClone(currentAuthored);
  if (patch === undefined) return nextAuthored;
  if (!isPlainObject(patch)) return patch;

  const trie = buildRegistryTrie(registry);
  function applyNode(trieNode, patchObj, prefix) {
    for (const [seg, child] of trieNode.children) {
      if (!hasOwn(patchObj, seg)) continue;
      const fullPath = prefix ? `${prefix}.${seg}` : seg;
      const incoming = patchObj[seg];
      if (child.kind === 'container') {
        if (incoming === undefined) {
          for (const field of registry.values()) if (field.path.startsWith(`${fullPath}.`)) deleteNestedLeaf(nextAuthored, field.path);
        } else if (!isPlainObject(incoming)) {
          setNestedLeaf(nextAuthored, fullPath, incoming);
        } else {
          applyNode(child, incoming, fullPath);
        }
        continue;
      }
      if (incoming === undefined) {
        deleteNestedLeaf(nextAuthored, fullPath);
        continue;
      }
      const prevLeaf = getNestedLeaf(currentAuthored, fullPath);
      const wasAuthored = prevLeaf.found;
      if ((fullPath === 'order' || fullPath === 'status') && incoming === child.field.defaultValue) {
        if (!wasAuthored) continue;
        if (prevLeaf.value !== incoming) {
          deleteNestedLeaf(nextAuthored, fullPath);
          continue;
        }
      }
      if (fullPath === 'footnotes' && typeof incoming === 'string') {
        const parsedIncoming = tryParseJson(incoming);
        if (parsedIncoming.ok) {
          if (!wasAuthored) {
            if (Array.isArray(parsedIncoming.value) && parsedIncoming.value.length === 0) continue;
          } else {
            const existingVal = getNestedLeaf(currentAuthored, fullPath).value;
            const parsedExisting = typeof existingVal === 'string' ? tryParseJson(existingVal) : { ok: false };
            if (parsedExisting.ok && isDeepStrictEqual(parsedExisting.value, parsedIncoming.value)) continue;
          }
        }
      }
      setNestedLeaf(nextAuthored, fullPath, Array.isArray(incoming) ? [...incoming] : incoming);
    }
  }
  applyNode(trie, patch, '');
  return nextAuthored;
}

function stableAuthoredSnapshot(authored, registry) {
  const out = {};
  for (const field of registry.values()) {
    const entry = getNestedLeaf(authored, field.path);
    if (entry.found && entry.value !== undefined) {
      setNestedLeaf(out, field.path, Array.isArray(entry.value) ? [...entry.value] : entry.value);
    }
  }
  return out;
}

export function serializeDocument(document, options = {}) {
  const { path, source, header, eol } = document;
  const { postContent = document.postContent, restoreAssetUrl, customMeta } = options;
  const registry = header.registry ?? DEFAULT_METADATA_REGISTRY;
  const hasCustomMetaPatch = isPlainObject(customMeta);

  let h1TitleNext = null;
  let incomingMeta = options.metadata;
  if (isPlainObject(incomingMeta) && hasOwn(incomingMeta, 'title')) {
    if (document.titleOrigin === 'h1') {
      if (incomingMeta.title !== undefined) {
        if (typeof incomingMeta.title !== 'string' || !incomingMeta.title.trim()) {
          fail(path, 1, 'Provide a nonblank string title', { key: 'title' });
        }
        if (incomingMeta.title !== document.metadata.title) h1TitleNext = incomingMeta.title;
      }
      const { title: _ignored, ...rest } = incomingMeta;
      incomingMeta = rest;
    } else if (document.titleOrigin === 'filename' && incomingMeta.title === document.metadata.title) {
      const { title: _ignored, ...rest } = incomingMeta;
      incomingMeta = rest;
    }
  }

  const nextAuthored = mergeAuthoredPatch(document, incomingMeta, registry);
  const metadata = validateMetadata(nextAuthored, path, document.locations ?? document.lines, registry);
  for (const field of registry.values()) {
    const a = getNestedLeaf(nextAuthored, field.path);
    const v = getNestedLeaf(metadata, field.path);
    if (a.found && a.value !== undefined && v.found && v.value !== undefined) {
      setNestedLeaf(nextAuthored, field.path, Array.isArray(v.value) ? [...v.value] : v.value);
    }
  }

  const directives = createDirectiveRegistry(options.directives ?? document.directives);
  const editor = context(postContent, path, directives);
  const submitted = parseTree(editor, 0, true);
  visit(submitted, (node) => {
    const invalidRef = findInvalidBlockRef(node);
    if (invalidRef) editor.error(node.start, invalidRef.message);
  });

  const isH1Origin = document.titleOrigin === 'h1';
  const bodyBaseTree = isH1Origin ? { ...document.tree, children: document.tree.children.slice(1) } : document.tree;
  const sameBody = equivalent(bodyBaseTree.children, submitted.children);
  const front = patchMetadata(document, nextAuthored, hasCustomMetaPatch ? customMeta : undefined);
  if (sameBody && h1TitleNext === null && front === source.slice(0, header.end)) {
    options.onChecked?.(document);
    return document.buffer;
  }

  let body;
  if (isH1Origin) {
    const h1Node = document.tree.children[0];
    const beforeH1 = source.slice(header.end, h1Node.start);
    const h1Text =
      h1TitleNext !== null
        ? patchH1HeadingSource(source, h1Node, h1TitleNext, eol)
        : source.slice(h1Node.start, h1Node.end);
    let afterH1;
    if (sameBody) {
      afterH1 = source.slice(h1Node.end);
    } else if (submitted.children.length === 0) {
      afterH1 = source.endsWith('\n') ? eol : '';
    } else {
      const fullTree = document.preview
        ? parseTree(context(source, path, document.directives, document.fencedCode), header.end)
        : document.tree;
      const bodySourceTree = { ...fullTree, children: fullTree.children.slice(1) };
      if (document.preview || restoreAssetUrl) {
        restoreUrls(document, bodyBaseTree, bodySourceTree, submitted, editor, restoreAssetUrl);
      }
      if (bodyBaseTree.children.length === 0) {
        const emptyBaseDoc = {
          ...document,
          header: { ...header, end: source.length },
          tree: { ...bodySourceTree, children: [] },
          directives,
        };
        const rendered = patchBody(emptyBaseDoc, submitted).replace(/^(?:\r?\n)+/, '');
        const trailingEol = source.endsWith('\n') && !rendered.endsWith('\n') ? eol : '';
        afterH1 = eol + eol + rendered + trailingEol;
      } else {
        afterH1 = patchBody(
          { ...document, header: { ...header, end: h1Node.end }, tree: bodySourceTree, directives },
          submitted,
        );
      }
    }
    body = beforeH1 + h1Text + afterH1;
  } else {
    body = source.slice(header.end);
    if (!sameBody) {
      const tree = document.preview ? parseTree(context(source, path, document.directives, document.fencedCode), header.end) : document.tree;
      if (document.preview || restoreAssetUrl) restoreUrls(document, document.tree, tree, submitted, editor, restoreAssetUrl);
      body = patchBody({ ...document, tree, directives }, submitted);
    }
  }

  const combined = header.hasFrontmatter === false && front && body.startsWith('\uFEFF')
    ? '\uFEFF' + front + body.slice(1)
    : front + body;
  const result = Buffer.from(combined);
  const checked = parseDocument(result, { path, directives, fencedCode: document.fencedCode, registry });
  const expectedTitle = h1TitleNext ?? (hasOwn(nextAuthored, 'title') ? metadata.title : document.metadata.title);
  const expectedMeta = { ...metadata, title: expectedTitle };
  const expectedChildren =
    sameBody && document.preview
      ? (() => {
          const reparsed = parseTree(context(source, path, directives, document.fencedCode), header.end);
          return isH1Origin ? reparsed.children.slice(1) : reparsed.children;
        })()
      : submitted.children;
  const checkedEditable = checked.titleOrigin === 'h1' ? checked.tree.children.slice(1) : checked.tree.children;
  const expectedAuthored = stableAuthoredSnapshot(nextAuthored, registry);
  const checkedAuthored = stableAuthoredSnapshot(checked.authored, registry);
  const expectedCustomMeta = hasCustomMetaPatch
    ? sanitizeCustomMeta(customMeta, registry)
    : document.customMeta ?? {};

  if (
    !isDeepStrictEqual(checked.metadata, expectedMeta) ||
    !isDeepStrictEqual(checkedAuthored, expectedAuthored) ||
    !isDeepStrictEqual(checked.customMeta ?? {}, expectedCustomMeta) ||
    !equivalent(checkedEditable, expectedChildren)
  ) {
    fail(
      path,
      source.slice(0, header.end).split('\n').length,
      'Save would change content on reparse. Check adjacent blocks or Markdown delimiters',
    );
  }
  options.onChecked?.(checked);
  return result.equals(document.buffer) ? document.buffer : result;
}
