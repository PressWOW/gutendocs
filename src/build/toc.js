import {
  escapeAttr,
  escapeHtml,
  findElements,
  getAttr,
  getTextContent,
  hasClass,
  setAttr,
  walkElements,
} from './html-utils.js';
import { isNestedContentArticle } from './slots.js';

const TOC_HEADING_TAGS = new Set(['h2', 'h3', 'h4']);

/**
 * Turn heading text into a clean ASCII anchor slug.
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
 * Locate the primary article prose container for heading extraction.
 *
 * @param {any} document
 * @returns {any|null}
 */
export function findArticleContentRoot(document) {
  return (
    findElements(
      document,
      (n) => hasClass(n, 'gd-prose') || hasClass(n, 'wp-block-post-content') || hasClass(n, 'entry-content'),
    )[0] ??
    findElements(document, (n) => n.tagName === 'article' && hasClass(n, 'gd-article'))[0] ??
    findElements(document, (n) => n.tagName === 'article' && !isNestedContentArticle(n))[0] ??
    findElements(document, (n) => n.tagName === 'main')[0] ??
    null
  );
}

/**
 * Extract headings (`h2`–`h4`) from the rendered article, preserve unique explicit heading IDs
 * in pass 1, generate and deduplicate anchors for un-ID'd headings in pass 2, stamp final IDs
 * onto the heading elements, and render nested Table of Contents HTML.
 *
 * @param {any} document parse5 Document
 * @returns {{ entries: Array<{ level: number, id: string, text: string }>, tocHtml: string }}
 */
export function extractTocAndStampHeadings(document) {
  const contentRoot = findArticleContentRoot(document);
  if (!contentRoot) {
    return { entries: [], tocHtml: '' };
  }

  // Collect all heading nodes with non-empty text inside contentRoot first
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
      resolvedId: null,
    });
  });

  if (headingRecords.length === 0) {
    return { entries: [], tocHtml: '' };
  }

  const headingSet = new Set(headingRecords.map((r) => r.node));

  // Reserve all existing non-heading IDs across the whole document so headings never collide
  const usedIds = new Set();
  walkElements(document, (node) => {
    if (headingSet.has(node)) return;
    const id = getAttr(node, 'id');
    if (id && id.trim().length > 0) {
      usedIds.add(id.trim());
    }
  });

  function allocateUniqueId(base) {
    const cleanBase = base.trim() || 'section';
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
  }

  // Pass 1: preserve unique explicit heading IDs before generating any slugs
  for (const record of headingRecords) {
    if (record.explicitId) {
      record.resolvedId = allocateUniqueId(record.explicitId);
    }
  }

  // Pass 2: generate deduplicated anchor slugs for headings without explicit IDs
  for (const record of headingRecords) {
    if (!record.resolvedId) {
      record.resolvedId = allocateUniqueId(slugifyHeading(record.text));
    }
    setAttr(record.node, 'id', record.resolvedId);
  }

  const entries = headingRecords.map((record) => ({
    level: record.level,
    id: record.resolvedId,
    text: record.text,
  }));

  const tocHtml = renderTocListHtml(entries);
  return { entries, tocHtml };
}

/**
 * Render a nested `<ol>` Table of Contents matching `src/theme/style.css` `.gd-toc-nav`.
 *
 * @param {Array<{ level: number, id: string, text: string }>} entries
 * @returns {string}
 */
export function renderTocListHtml(entries) {
  if (!entries || entries.length === 0) {
    return '';
  }

  // Build hierarchical tree respecting heading levels (h2 > h3 > h4)
  const root = { level: 1, children: [] };
  const stack = [root];

  for (const entry of entries) {
    const node = { ...entry, children: [] };
    while (stack.length > 1 && stack[stack.length - 1].level >= node.level) {
      stack.pop();
    }
    stack[stack.length - 1].children.push(node);
    stack.push(node);
  }

  function renderChildren(nodes) {
    if (nodes.length === 0) return '';
    const items = nodes.map((node) => {
      const sub = node.children.length > 0 ? renderChildren(node.children) : '';
      return `<li><a href="#${escapeAttr(node.id)}">${escapeHtml(node.text)}</a>${sub}</li>`;
    });
    return `<ol>${items.join('')}</ol>`;
  }

  return `<p class="gd-toc-title">On this page</p>${renderChildren(root.children)}`;
}
