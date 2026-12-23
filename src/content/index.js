import { isUtf8 } from 'node:buffer';
import { posix } from 'node:path';
import { equivalent, markup, rewrite } from './blocks.js';
import { fail, frontmatter, patchMetadata, validateMetadata } from './metadata.js';
import { parseTree } from './mixed.js';
import { patchBody, visitAligned } from './patch.js';

export { normalizeSlug, normalizeStem, validateMetadata } from './metadata.js';
export { documentIdentity, validateTree } from './routes.js';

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
  const { path = '<document>', resolveAssetUrl } = options;
  if (!Buffer.isBuffer(buffer) || !isUtf8(buffer)) fail(path, 1, 'Expected a UTF-8 Buffer');
  const source = buffer.toString();
  const header = frontmatter(source, path);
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
  const tree = parseTree(ctx, header.end);
  const postContent = tree.children.map((child) => markup(child)).join('\n\n');
  return {
    ...ctx,
    buffer,
    header,
    metadata: header.metadata,
    lines: header.lines,
    tree,
    urls,
    postContent,
    diagnostics: [],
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
 * Return the original Buffer for a no-op. Metadata is a partial update.
 * restoreAssetUrl(editorUrl, ownerPath) can resolve new uploads or ambiguous URLs.
 * No disk operations take place, including on verification failure.
 */
export function serializeDocument(document, options = {}) {
  const { path, source, header } = document;
  const { postContent = document.postContent, restoreAssetUrl } = options;
  const metadata = validateMetadata({ ...document.metadata, ...options.metadata }, path, document.lines);
  const directives = createDirectiveRegistry(options.directives ?? document.directives);
  const editor = context(postContent, path, directives);
  const submitted = parseTree(editor, 0, true);
  visit(submitted, (node) => {
    if (node.name === 'core/block' || (node.name === 'core/navigation' && node.attrs.ref !== undefined)) {
      editor.error(node.start, 'Detach synced patterns and database references before saving');
    }
  });
  const same = equivalent(document.tree.children, submitted.children);
  const front = patchMetadata(document, metadata);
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
  const checked = parseDocument(result, { path, directives, fencedCode: document.fencedCode });
  const expected =
    same && document.preview
      ? parseTree(context(source, path, directives, document.fencedCode), header.end)
      : submitted;
  if (
    JSON.stringify(checked.metadata) !== JSON.stringify(metadata) ||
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
