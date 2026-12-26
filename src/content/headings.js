import * as parse5 from 'parse5';
import { buildPostContent } from '../blocks/render.js';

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
  return Array.isArray(node.childNodes) ? node.childNodes.map(getTextContent).join('') : '';
}

function isNestedContentArticle(node) {
  if (hasAnyClass(node, ['wp-block-gutendocs-card'])) return true;
  for (let cursor = node?.parentNode; cursor; cursor = cursor.parentNode) {
    if (hasAnyClass(cursor, CONTENT_ROOT_CLASSES)) return true;
  }
  return false;
}

function findFirstElement(root, predicate) {
  let match = null;
  function visit(node) {
    if (match || !node) return;
    if (node.tagName && predicate(node)) {
      match = node;
      return;
    }
    for (const child of node.childNodes ?? []) {
      visit(child);
      if (match) return;
    }
  }
  visit(root);
  return match;
}

function findArticleContentRoot(root) {
  return (
    findFirstElement(root, (n) => hasAnyClass(n, CONTENT_ROOT_CLASSES)) ??
    findFirstElement(root, (n) => n.tagName === 'article' && hasAnyClass(n, ['gd-article'])) ??
    findFirstElement(root, (n) => n.tagName === 'article' && !isNestedContentArticle(n)) ??
    findFirstElement(root, (n) => n.tagName === 'main') ??
    root
  );
}

/** Extract `h2`/`h3`/`h4` TOC entries and the full set of explicit + heading anchor IDs from HTML. */
export function extractHeadingsFromHtml(html) {
  const raw = String(html ?? '');
  if (!/<h[2-4]\b|\b(?:id|name)\s*=/i.test(raw)) {
    return { entries: [], anchors: new Set() };
  }
  const root = /<!doctype|<html\b|<body\b/i.test(raw) ? parse5.parse(raw) : parse5.parseFragment(raw);
  const contentRoot = findArticleContentRoot(root);
  const headingRecords = [];

  walkElements(contentRoot, (node) => {
    if (!TOC_HEADING_TAGS.has(node.tagName)) return;
    const text = getTextContent(node).replace(/\s+/g, ' ').trim();
    if (!text) return;
    headingRecords.push({
      node,
      level: Number(node.tagName.slice(1)),
      text,
      explicitId: (getAttr(node, 'id') ?? '').trim(),
    });
  });

  const headingSet = new Set(headingRecords.map((r) => r.node));
  const reservedIds = new Set();
  walkElements(root, (node) => {
    if (headingSet.has(node)) return;
    const id = getAttr(node, 'id')?.trim();
    if (id) reservedIds.add(id);
    if (node.tagName === 'a') {
      const name = getAttr(node, 'name')?.trim();
      if (name) reservedIds.add(name);
    }
  });

  const resolvedIds = resolveHeadingIds(headingRecords, reservedIds);
  const entries = headingRecords.map((record, i) => ({
    level: record.level,
    id: resolvedIds[i],
    text: record.text,
  }));
  const anchors = new Set(reservedIds);
  for (const id of resolvedIds) anchors.add(id);
  return { entries, anchors };
}

function collectDynamicBlocks(tree, blocks) {
  const found = new Set();
  function visit(node) {
    if (!node) return;
    if (node.kind === 'block') {
      const hasStaticParts = Array.isArray(node.parts) && node.parts.some((p) => typeof p === 'string' && p.trim());
      if (!hasStaticParts && typeof node.name === 'string' && node.name) {
        const plugin = blocks?.get(node.name) ?? null;
        const isBuiltin = BUILTIN_RENDERED_BLOCKS.has(node.name) || Boolean(plugin?.builtin);
        const isMappedLocal = Boolean(plugin && !plugin.builtin && plugin.mapping && plugin.renderPlan);
        if (!isBuiltin && !isMappedLocal && !NON_RENDERING_MARKER_BLOCKS.has(node.name)) {
          found.add(node.name);
        }
      }
    }
    for (const child of node.children ?? []) visit(child);
  }
  visit(tree);
  return found;
}

/**
 * Extract headings, anchor IDs, and unrendered dynamic block names from a parsed Markdown document,
 * caching `buildPostContent` output on `parsedDocument._cachedPostContent` for the active block registry.
 */
export function extractHeadingsFromMarkdown(parsedDocument, options = {}) {
  const { blocks = null, documentPath = null } = options ?? {};
  const dynamicBlockSet = collectDynamicBlocks(parsedDocument?.tree, blocks);
  let rendered;
  let renderError = null;

  if (parsedDocument?.tree) {
    if (parsedDocument._cachedPostContent?.blocks === blocks) {
      rendered = parsedDocument._cachedPostContent.content;
    } else {
      let hasWarning = false;
      try {
        rendered = buildPostContent(parsedDocument, {
          blocks,
          documentPath: documentPath ?? parsedDocument.path,
          onWarning: () => {
            hasWarning = true;
          },
        });
        parsedDocument._cachedPostContent = { blocks, content: rendered, hasWarning };
      } catch (err) {
        renderError = err;
        const blockMatch = /on block "([^"]+)"/.exec(String(err?.message ?? ''));
        dynamicBlockSet.add(blockMatch ? blockMatch[1] : '<render-error>');
        rendered = String(parsedDocument?.postContent ?? '');
      }
    }
  } else {
    rendered = String(parsedDocument?.postContent ?? '');
  }

  const extracted = extractHeadingsFromHtml(`<main class="gd-prose">${rendered}</main>`);
  const dynamicBlocks = [...dynamicBlockSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { entries: extracted.entries, anchors: extracted.anchors, dynamicBlocks, renderError };
}
