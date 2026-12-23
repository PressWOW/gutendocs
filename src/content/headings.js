import * as parse5 from 'parse5';
import { buildPostContent } from '../blocks/render.js';

const TOC_HEADING_TAGS = new Set(['h2', 'h3', 'h4']);
const BUILTIN_RENDERED_BLOCKS = new Set([
  'gutendocs/code',
  'gutendocs/tabs',
  'gutendocs/tab',
  'gutendocs/callout',
  'gutendocs/cards',
  'gutendocs/steps',
  'gutendocs/card',
  'gutendocs/since',
]);
const NON_RENDERING_MARKER_BLOCKS = new Set(['core/more', 'core/nextpage']);

/**
 * Turn heading text into a clean ASCII anchor slug.
 * Matches `src/build/toc.js` exactly.
 *
 * @param {string} text
 * @returns {string}
 */
export function slugifyHeading(text) {
  const normalized = String(text ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return normalized || 'section';
}

/**
 * Create a heading ID allocator that reserves existing IDs and appends `-2`, `-3`, ... on collision.
 *
 * @param {Iterable<string>} [reservedIds=[]]
 * @returns {{ allocate(base: string): string }}
 */
export function createHeadingIdAllocator(reservedIds = []) {
  const usedIds = new Set();
  for (const id of reservedIds) {
    const clean = String(id ?? '').trim();
    if (clean.length > 0) {
      usedIds.add(clean);
    }
  }

  return {
    allocate(base) {
      const cleanBase = String(base ?? '').trim() || 'section';
      if (!usedIds.has(cleanBase)) {
        usedIds.add(cleanBase);
        return cleanBase;
      }
      let counter = 2;
      while (usedIds.has(`${cleanBase}-${counter}`)) {
        counter += 1;
      }
      const unique = `${cleanBase}-${counter}`;
      usedIds.add(unique);
      return unique;
    },
  };
}

/**
 * Resolve heading IDs in two passes matching `src/build/toc.js`:
 * - Pass 1: allocate explicit heading IDs first
 * - Pass 2: allocate generated slugs from heading text
 *
 * @param {Array<{ text: string, explicitId?: string, id?: string }>} headings
 * @param {Iterable<string>} [reservedIds=[]]
 * @returns {string[]}
 */
export function resolveHeadingIds(headings, reservedIds = []) {
  const allocator = createHeadingIdAllocator(reservedIds);
  const resolved = new Array(headings.length).fill(null);

  for (let i = 0; i < headings.length; i += 1) {
    const explicit = String(headings[i]?.explicitId ?? headings[i]?.id ?? '').trim();
    if (explicit) {
      resolved[i] = allocator.allocate(explicit);
    }
  }

  for (let i = 0; i < headings.length; i += 1) {
    if (!resolved[i]) {
      resolved[i] = allocator.allocate(slugifyHeading(headings[i]?.text ?? ''));
    }
  }

  return resolved;
}

function walkElements(node, visitor) {
  if (!node) return;
  if (node.tagName) {
    visitor(node);
  }
  if (Array.isArray(node.childNodes)) {
    for (const child of node.childNodes) {
      walkElements(child, visitor);
    }
  }
}

function getAttr(node, name) {
  if (!node?.attrs) return undefined;
  const lower = name.toLowerCase();
  const found = node.attrs.find((attr) => attr.name.toLowerCase() === lower);
  return found ? found.value : undefined;
}

function hasClass(node, className) {
  const raw = getAttr(node, 'class');
  if (!raw) return false;
  return raw.split(/\s+/).includes(className);
}

function getTextContent(node) {
  if (!node) return '';
  if (node.nodeName === '#text') return node.value ?? '';
  if (!Array.isArray(node.childNodes)) return '';
  return node.childNodes.map((child) => getTextContent(child)).join('');
}

function isNestedContentArticle(node) {
  if (hasClass(node, 'wp-block-gutendocs-card')) {
    return true;
  }
  let cursor = node?.parentNode;
  while (cursor) {
    if (
      hasClass(cursor, 'wp-block-post-content') ||
      hasClass(cursor, 'entry-content') ||
      hasClass(cursor, 'gd-prose')
    ) {
      return true;
    }
    cursor = cursor.parentNode;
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
    if (Array.isArray(node.childNodes)) {
      for (const child of node.childNodes) {
        visit(child);
        if (match) return;
      }
    }
  }
  visit(root);
  return match;
}

function findArticleContentRoot(root) {
  return (
    findFirstElement(
      root,
      (n) => hasClass(n, 'gd-prose') || hasClass(n, 'wp-block-post-content') || hasClass(n, 'entry-content'),
    ) ??
    findFirstElement(root, (n) => n.tagName === 'article' && hasClass(n, 'gd-article')) ??
    findFirstElement(root, (n) => n.tagName === 'article' && !isNestedContentArticle(n)) ??
    findFirstElement(root, (n) => n.tagName === 'main') ??
    root
  );
}

/**
 * Parse HTML with parse5, collect all non-heading explicit IDs across the document,
 * extract non-empty `h2`/`h3`/`h4` headings inside the article content root, resolve
 * heading IDs via `resolveHeadingIds`, and return both `entries` and the full `anchors` set.
 *
 * @param {string} html
 * @returns {{ entries: Array<{ level: number, id: string, text: string }>, anchors: Set<string> }}
 */
export function extractHeadingsFromHtml(html) {
  const raw = String(html ?? '');
  const root = /<!doctype|<html\b|<body\b/i.test(raw)
    ? parse5.parse(raw)
    : parse5.parseFragment(raw);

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
    const id = getAttr(node, 'id');
    if (id && id.trim().length > 0) {
      reservedIds.add(id.trim());
    }
    if (node.tagName === 'a') {
      const name = getAttr(node, 'name');
      if (name && name.trim().length > 0) {
        reservedIds.add(name.trim());
      }
    }
  });

  const resolvedIds = resolveHeadingIds(headingRecords, reservedIds);
  const entries = headingRecords.map((record, i) => ({
    level: record.level,
    id: resolvedIds[i],
    text: record.text,
  }));

  const anchors = new Set(reservedIds);
  for (const id of resolvedIds) {
    anchors.add(id);
  }

  return { entries, anchors };
}

function collectDynamicBlocks(tree, blocks) {
  const found = new Set();
  if (!tree) return found;

  function visit(node) {
    if (!node) return;
    if (node.kind === 'block') {
      const hasStaticParts =
        Array.isArray(node.parts) && node.parts.some((part) => typeof part === 'string' && part.trim().length > 0);
      if (!hasStaticParts && typeof node.name === 'string' && node.name.length > 0) {
        const plugin = blocks?.get(node.name) ?? null;
        const isBuiltin = BUILTIN_RENDERED_BLOCKS.has(node.name) || Boolean(plugin?.builtin);
        const isMappedLocal = Boolean(plugin && !plugin.builtin && plugin.mapping && plugin.renderPlan);
        const isNonRenderingMarker = NON_RENDERING_MARKER_BLOCKS.has(node.name);
        if (!isBuiltin && !isMappedLocal && !isNonRenderingMarker) {
          found.add(node.name);
        }
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        visit(child);
      }
    }
  }

  visit(tree);
  return found;
}

/**
 * Extract headings, anchor IDs, and unrendered dynamic block names from a parsed Markdown document
 * so `check` and `build` produce identical anchor sets (including built-in and local declarative blocks).
 *
 * @param {{ tree?: object, postContent?: string, path?: string }} parsedDocument
 * @param {{ blocks?: Map<string, object>|null, documentPath?: string|null }} [options]
 * @returns {{
 *   entries: Array<{ level: number, id: string, text: string }>,
 *   anchors: Set<string>,
 *   dynamicBlocks: string[],
 *   renderError: Error|null,
 * }}
 */
export function extractHeadingsFromMarkdown(parsedDocument, options = {}) {
  const { blocks = null, documentPath = null } = options ?? {};
  const dynamicBlockSet = collectDynamicBlocks(parsedDocument?.tree, blocks);
  let rendered;
  let renderError = null;

  if (parsedDocument?.tree) {
    try {
      rendered = buildPostContent(parsedDocument, {
        blocks,
        documentPath: documentPath ?? parsedDocument.path,
      });
    } catch (err) {
      renderError = err;
      const blockMatch = /on block "([^"]+)"/.exec(String(err?.message ?? ''));
      dynamicBlockSet.add(blockMatch ? blockMatch[1] : '<render-error>');
      rendered = String(parsedDocument?.postContent ?? '');
    }
  } else {
    rendered = String(parsedDocument?.postContent ?? '');
  }

  const extracted = extractHeadingsFromHtml(`<main class="gd-prose">${rendered}</main>`);
  const dynamicBlocks = [...dynamicBlockSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  return {
    entries: extracted.entries,
    anchors: extracted.anchors,
    dynamicBlocks,
    renderError,
  };
}
