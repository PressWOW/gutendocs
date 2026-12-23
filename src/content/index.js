import { isUtf8 } from 'node:buffer';
import { posix } from 'node:path';
import { equivalent, markup, rewrite } from './blocks.js';
import {
  DEFAULT_METADATA_REGISTRY,
  fail,
  frontmatter,
  patchMetadata,
  validateMetadata,
} from './metadata.js';
import { parseTree } from './mixed.js';
import { patchBody, visitAligned } from './patch.js';
import {
  buildRegistryTrie,
  deleteNestedLeaf,
  getNestedLeaf,
  hasOwn,
  isPlainObject,
  setNestedLeaf,
} from './registry.js';

export {
  createMetadataRegistry,
  DEFAULT_METADATA_REGISTRY,
  exportBootstrapMetadataSchema,
  extractMetadataAssets,
  frontmatter,
  metadataLocation,
  normalizeAliasRoute,
  normalizeSlug,
  normalizeStem,
  patchMetadata,
  selectOverrides,
  validateMetadata,
  validateMetadataDiagnostics,
} from './metadata.js';
export { sortDiagnostics } from './registry.js';
export { documentIdentity, validateTree } from './routes.js';
export {
  allocateDeterministicPostIds,
  compareUtf8Bytes,
  computeBasePostId,
  computeCanonicalRoute,
  computeRenamedStem,
  POST_ID_MAX,
  POST_ID_MIN,
  POST_ID_RANGE,
  stemToSlug,
  validateStem,
} from './ids.js';
export {
  compareDiagnostics,
  createDiagnostic,
  DIAGNOSTIC_CODES,
} from './diagnostics.js';
export {
  createHeadingIdAllocator,
  extractHeadingsFromHtml,
  extractHeadingsFromMarkdown,
  resolveHeadingIds,
  slugifyHeading,
} from './headings.js';
export {
  AliasError,
  normalizeAlias,
  validateAliases,
} from './aliases.js';
export {
  DocumentStoreError,
  scanProjectDocuments,
  sha256Hex,
} from './discovery.js';
export {
  buildContentGraph,
  computeRenameImpact,
  diagnoseRenderedLinks,
  loadContentGraph,
  renameImpact,
  validateContentGraph,
} from './graph.js';

/** Map directive slugs to names or {name, defaults?, validate?(attrs)} descriptors. */
export function createDirectiveRegistry(entries = {}) {
  const registry = new Map();
  for (const [slug, value] of entries instanceof Map || Array.isArray(entries)
    ? entries
    : Object.entries(entries)) {
    const mapping = typeof value === 'string' ? { name: value } : value;
    if (
      registry.has(slug) ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) ||
      !/^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/.test(mapping?.name)
    ) {
      throw new TypeError('Invalid or duplicate directive mapping for ' + slug);
    }
    registry.set(slug, mapping);
  }
  return registry;
}

function context(source, path, directives, fencedCode) {
  return {
    source,
    path,
    directives,
    fencedCode,
    error(offset, reason) {
      fail(path, source.slice(0, offset).split('\n').length, reason);
    },
  };
}

function spans(source, header, tree) {
  const bytes = new Uint32Array(source.length + 1);
  let offset = 0,
    size = 0;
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

/**
 * Parse a UTF-8 Buffer. Syntax errors carry path and line. Spans are half-open bytes.
 * resolveAssetUrl(relativeUrl, ownerPath, resolvedPath) returns a preview URL.
 * Treat the returned snapshot and original buffer as immutable until save.
 */
export function parseDocument(buffer, options = {}) {
  const {
    path = '<document>',
    resolveAssetUrl,
    registry = DEFAULT_METADATA_REGISTRY,
    collectDiagnostics = false,
  } = options;
  if (!Buffer.isBuffer(buffer) || !isUtf8(buffer)) fail(path, 1, 'Expected a UTF-8 Buffer');
  const source = buffer.toString();
  const header = frontmatter(source, path, { registry, collectDiagnostics });
  const ctx = context(source, path, createDirectiveRegistry(options.directives), options.fencedCode);
  const urls = new Map();
  if (resolveAssetUrl)
    ctx.preview = (url, attr) => {
      if (!url || /^(?:[a-z][\w+.-]*:|[/?#])/i.test(url) || (attr === 'href' && !/\.md(?:[?#]|$)/i.test(url)))
        return;
      const resolved = posix.join(posix.dirname(path), url.split(/[?#]/)[0]);
      const preview = resolveAssetUrl(url, path, resolved);
      if (preview && preview !== url) {
        if (urls.has(preview) && urls.get(preview) !== url) urls.set(preview, null);
        else urls.set(preview, url);
      }
      return preview;
    };
  const tree = header.fatal
    ? { name: null, start: header.end, end: source.length, children: [] }
    : parseTree(ctx, header.end);
  const postContent = tree.children.map((child) => markup(child)).join('\n\n');
  return {
    ...ctx,
    buffer,
    header,
    metadata: header.metadata,
    authored: header.authored,
    lines: header.lines,
    locations: header.locations,
    tree,
    urls,
    postContent,
    diagnostics: header.diagnostics,
    spans: spans(source, header, tree),
    eol: source.includes('\r\n') ? '\r\n' : '\n',
  };
}

function urlsIn(html) {
  const urls = [];
  rewrite(html, (url) => {
    urls.push(url);
  });
  return urls;
}

// Distinct relative paths may share one session URL. Preserve their spelling
// by matching the original preview block and URL position within each fragment.
function restoreUrls(doc, tree, submitted, editor, restore) {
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
  if (ambiguous) visitAligned(doc.tree, tree, submitted, restoreNode);
  else visit(submitted, restoreNode);
}

/**
 * Partial nested leaf merge onto current authored metadata:
 * - Omitted leaf: unchanged
 * - Own property with `undefined`: removes leaf (or entire container's registered leaves)
 * - `null`: only valid for nullable fields (`parent`); preserved so validateMetadata enforces it
 * - `false`: explicit override
 * - Arrays: replace wholesale (`[]` is explicit)
 * - Never materializes omitted v1 defaults (`order: 0`, `status: 'publish'`)
 */
function mergeAuthoredPatch(document, patch, registry) {
  const currentAuthored = document.authored ?? document.header?.authored ?? {};
  const nextAuthored = structuredClone(currentAuthored);
  if (patch === undefined) {
    return nextAuthored;
  }
  if (!isPlainObject(patch)) {
    return patch;
  }

  const trie = buildRegistryTrie(registry);

  function applyNode(trieNode, patchObj, prefix) {
    for (const [seg, child] of trieNode.children) {
      if (!hasOwn(patchObj, seg)) continue;
      const fullPath = prefix ? `${prefix}.${seg}` : seg;
      const incoming = patchObj[seg];

      if (child.kind === 'container') {
        if (incoming === undefined) {
          for (const field of registry.values()) {
            if (field.path.startsWith(`${fullPath}.`)) {
              deleteNestedLeaf(nextAuthored, field.path);
            }
          }
        } else if (!isPlainObject(incoming)) {
          // Pass invalid container value through so validateMetadata reports it
          setNestedLeaf(nextAuthored, fullPath, incoming);
        } else {
          applyNode(child, incoming, fullPath);
        }
        continue;
      }

      // Registered leaf
      const field = child.field;
      if (incoming === undefined) {
        deleteNestedLeaf(nextAuthored, fullPath);
        continue;
      }

      const wasAuthored = getNestedLeaf(currentAuthored, fullPath).found;
      if (
        (fullPath === 'order' || fullPath === 'status') &&
        !wasAuthored &&
        incoming === field.defaultValue
      ) {
        // Keep omitted v1 default unmaterialized
        continue;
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
    if (!entry.found || entry.value === undefined) continue;
    setNestedLeaf(out, field.path, Array.isArray(entry.value) ? [...entry.value] : entry.value);
  }
  return out;
}

/**
 * Return the original Buffer for a no-op. Metadata is a partial nested leaf update.
 * restoreAssetUrl(editorUrl, ownerPath) can resolve new uploads or ambiguous URLs.
 * No disk operations take place, including on verification failure.
 */
export function serializeDocument(document, options = {}) {
  const { path, source, header } = document;
  const { postContent = document.postContent, restoreAssetUrl } = options;
  const registry = header.registry ?? DEFAULT_METADATA_REGISTRY;

  const mergedAuthored = mergeAuthoredPatch(document, options.metadata, registry);
  const metadata = validateMetadata(
    mergedAuthored,
    path,
    document.locations ?? document.lines,
    registry,
  );

  // Sync all validated/normalized registered values onto nextAuthored while keeping sparse authored shape
  const nextAuthored = structuredClone(mergedAuthored);
  for (const field of registry.values()) {
    const authoredEntry = getNestedLeaf(nextAuthored, field.path);
    if (!authoredEntry.found || authoredEntry.value === undefined) continue;
    const validatedEntry = getNestedLeaf(metadata, field.path);
    if (validatedEntry.found && validatedEntry.value !== undefined) {
      setNestedLeaf(
        nextAuthored,
        field.path,
        Array.isArray(validatedEntry.value) ? [...validatedEntry.value] : validatedEntry.value,
      );
    }
  }

  const directives = createDirectiveRegistry(options.directives ?? document.directives);
  const editor = context(postContent, path, directives);
  const submitted = parseTree(editor, 0, true);
  visit(submitted, (node) => {
    if (node.name === 'core/block' || (node.name === 'core/navigation' && node.attrs.ref !== undefined)) {
      editor.error(node.start, 'Detach synced patterns and database references before saving');
    }
  });
  const same = equivalent(document.tree.children, submitted.children);
  const front = patchMetadata(document, nextAuthored);
  if (same && front === source.slice(0, header.end)) return document.buffer;
  let body = source.slice(header.end);
  if (!same) {
    const tree = document.preview
      ? parseTree(context(source, path, document.directives, document.fencedCode), header.end)
      : document.tree;
    if (document.preview || restoreAssetUrl) restoreUrls(document, tree, submitted, editor, restoreAssetUrl);
    body = patchBody({ ...document, tree, directives }, submitted);
  }
  const result = Buffer.from(front + body);
  const checked = parseDocument(result, { path, directives, fencedCode: document.fencedCode, registry });
  const expected =
    same && document.preview
      ? parseTree(context(source, path, directives, document.fencedCode), header.end)
      : submitted;
  const expectedAuthored = stableAuthoredSnapshot(nextAuthored, registry);
  const checkedAuthored = stableAuthoredSnapshot(checked.authored, registry);
  if (
    JSON.stringify(checked.metadata) !== JSON.stringify(metadata) ||
    JSON.stringify(checkedAuthored) !== JSON.stringify(expectedAuthored) ||
    !equivalent(checked.tree.children, expected.children)
  ) {
    fail(
      path,
      source.slice(0, header.end).split('\n').length,
      'Save would change content on reparse. Check adjacent blocks or Markdown delimiters',
    );
  }
  return result.equals(document.buffer) ? document.buffer : result;
}
