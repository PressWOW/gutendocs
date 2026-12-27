import * as parse5 from 'parse5';

const TOC_HEADING_TAGS = new Set(['h2', 'h3', 'h4']);
const CONTENT_ROOT_CLASSES = ['gd-prose', 'wp-block-post-content', 'entry-content'];
const BUILTIN_RENDERED_BLOCKS = new Set([
  'gutendocs/code', 'gutendocs/tabs', 'gutendocs/tab', 'gutendocs/callout',
  'gutendocs/cards', 'gutendocs/steps', 'gutendocs/card', 'gutendocs/since',
]);
const NON_RENDERING_MARKER_BLOCKS = new Set(['core/more', 'core/nextpage']);

/** Turn heading text into a clean ASCII anchor slug matching `src/build/toc.js`. */
export function slugifyHeading(text) {
  return (
    String(text ?? '')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'section'
  );
}

/** Create a heading ID allocator that reserves existing IDs and appends `-2`, `-3`, ... on collision. */
export function createHeadingIdAllocator(reservedIds = []) {
  const usedIds = new Set();
  for (const id of reservedIds) {
    const clean = String(id ?? '').trim();
    if (clean) usedIds.add(clean);
  }
  return {
    allocate(base) {
      const cleanBase = String(base ?? '').trim() || 'section';
      if (!usedIds.has(cleanBase)) {
        usedIds.add(cleanBase);
        return cleanBase;
      }
      let counter = 2;
      while (usedIds.has(`${cleanBase}-${counter}`)) counter += 1;
      const unique = `${cleanBase}-${counter}`;
      usedIds.add(unique);
      return unique;
    },
  };
}

/** Resolve heading IDs in two passes matching `src/build/toc.js` (explicit IDs first, then slugs). */
export function resolveHeadingIds(headings, reservedIds = []) {
  const allocator = createHeadingIdAllocator(reservedIds);
  const resolved = headings.map((h) => {
    const explicit = String(h?.explicitId ?? h?.id ?? '').trim();
    return explicit ? allocator.allocate(explicit) : null;
  });
  return resolved.map((id, i) => id ?? allocator.allocate(slugifyHeading(headings[i]?.text ?? '')));
}

function walkElements(node, visitor) {
  if (!node) return;
  if (node.tagName) visitor(node);
  if (Array.isArray(node.childNodes)) {
    for (const child of node.childNodes) walkElements(child, visitor);
  }
}

function getAttr(node, name) {
  return node?.attrs?.find((attr) => attr.name.toLowerCase() === name)?.value;
}

function hasAnyClass(node, classes) {
  const raw = getAttr(node, 'class');
  if (!raw) return false;
  const tokens = raw.split(/\s+/);
  return classes.some((cls) => tokens.includes(cls));
}

function getTextContent(node) {
  if (!node) return '';
  if (node.nodeName === '#text') return node.value ?? '';
  const children = node.childNodes;
  if (!Array.isArray(children)) return '';
  let out = '';
  for (let i = 0; i < children.length; i += 1) out += getTextContent(children[i]);
  return out;
}

function isNestedContentArticle(node) {
  if (hasAnyClass(node, ['wp-block-gutendocs-card'])) return true;
  for (let cursor = node?.parentNode; cursor; cursor = cursor.parentNode) {
    if (hasAnyClass(cursor, CONTENT_ROOT_CLASSES)) return true;
  }
  return false;
}

function pushHeading(node, headingRecords, headingNodes) {
  if (!TOC_HEADING_TAGS.has(node.tagName)) return false;
  const text = getTextContent(node).replace(/\s+/g, ' ').trim();
  if (!text) return false;
  headingNodes?.add(node);
  headingRecords.push({
    level: Number(node.tagName.slice(1)),
    text,
    explicitId: (getAttr(node, 'id') ?? '').trim(),
  });
  return true;
}

function addNodeAnchors(node, targetSet) {
  const id = getAttr(node, 'id')?.trim();
  if (id) targetSet.add(id);
  if (node.tagName === 'a') {
    const name = getAttr(node, 'name')?.trim();
    if (name) targetSet.add(name);
  }
}

function extractHeadings(raw, extraReservedIds, isContentFragment) {
  if (!/<h[2-4]\b|\b(?:id|name)\s*=/i.test(raw)) {
    return { entries: [], anchors: new Set(extraReservedIds) };
  }
  const reservedIds = new Set(extraReservedIds);
  const headingRecords = [];

  if (isContentFragment) {
    walkElements(parse5.parseFragment(raw), (node) => {
      if (!pushHeading(node, headingRecords, null)) addNodeAnchors(node, reservedIds);
    });
  } else {
    const root = /<!doctype|<html\b|<body\b/i.test(raw) ? parse5.parse(raw) : parse5.parseFragment(raw);
    let tier1 = null;
    let tier2 = null;
    let tier3 = null;
    let tier4 = null;
    const deferredHeadingIds = [];

    walkElements(root, (node) => {
      if (!tier1) {
        if (hasAnyClass(node, CONTENT_ROOT_CLASSES)) tier1 = node;
        else if (!tier2 && node.tagName === 'article' && hasAnyClass(node, ['gd-article'])) tier2 = node;
        else if (!tier3 && node.tagName === 'article' && !isNestedContentArticle(node)) tier3 = node;
        else if (!tier4 && node.tagName === 'main') tier4 = node;
      }
      if (TOC_HEADING_TAGS.has(node.tagName)) {
        const id = getAttr(node, 'id')?.trim();
        if (id) deferredHeadingIds.push([node, id]);
      } else {
        addNodeAnchors(node, reservedIds);
      }
    });

    const headingNodes = new Set();
    walkElements(tier1 ?? tier2 ?? tier3 ?? tier4 ?? root, (node) => {
      pushHeading(node, headingRecords, headingNodes);
    });
    for (const [node, id] of deferredHeadingIds) {
      if (!headingNodes.has(node)) reservedIds.add(id);
    }
  }

  if (headingRecords.length === 0) return { entries: [], anchors: reservedIds };
  const resolvedIds = resolveHeadingIds(headingRecords, reservedIds);
  const entries = headingRecords.map((record, i) => {
    const id = resolvedIds[i];
    reservedIds.add(id);
    return { level: record.level, id, text: record.text };
  });
  return { entries, anchors: reservedIds };
}

/** Extract `h2`/`h3`/`h4` TOC entries and the full set of explicit + heading anchor IDs from HTML. */
export function extractHeadingsFromHtml(html, extraReservedIds = []) {
  return extractHeadings(String(html ?? ''), extraReservedIds, false);
}

const hasStaticParts = (node) =>
  Array.isArray(node?.parts) && node.parts.some((p) => typeof p === 'string' && p.trim());

function collectBlockTreeMetadata(tree, blocks) {
  const dynamicBlocks = new Set();
  const reservedTabIds = [];
  let tabGroup = 0;

  function visit(node) {
    if (!node) return;
    if ((node.kind === 'block' || node.kind === 'directive') && typeof node.name === 'string' && node.name) {
      const staticParts = hasStaticParts(node);
      if (node.name === 'gutendocs/tabs' && !staticParts) {
        const group = tabGroup++;
        let tabIndex = 0;
        for (const child of node.children ?? []) {
          if (child?.name === 'gutendocs/tab' && !hasStaticParts(child)) {
            const id = `${group}-${tabIndex++}`;
            reservedTabIds.push(`gd-tab-${id}`, `gd-panel-${id}`);
          }
        }
      }

      const plugin = blocks?.get(node.name) ?? null;
      const isBuiltin = BUILTIN_RENDERED_BLOCKS.has(node.name) || Boolean(plugin?.builtin);
      const hasRenderTemplate = Boolean(plugin?.files?.render || plugin?.metadata?.render);
      if (!isBuiltin && !NON_RENDERING_MARKER_BLOCKS.has(node.name) && (hasRenderTemplate || !staticParts)) {
        dynamicBlocks.add(node.name);
      }
    }
    for (const child of node.children ?? []) visit(child);
  }

  visit(tree);
  return { dynamicBlocks, reservedTabIds };
}

/** Extract headings, anchor IDs, and unrendered dynamic block names from parsed Markdown markup. */
export function extractHeadingsFromMarkdown(parsedDocument, options = {}) {
  const { blocks = null } = options ?? {};
  const { dynamicBlocks: dynamicBlockSet, reservedTabIds } = collectBlockTreeMetadata(parsedDocument?.tree, blocks);
  const extracted = extractHeadings(String(parsedDocument?.postContent ?? ''), reservedTabIds, true);
  const dynamicBlocks = [...dynamicBlockSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { entries: extracted.entries, anchors: extracted.anchors, dynamicBlocks };
}
