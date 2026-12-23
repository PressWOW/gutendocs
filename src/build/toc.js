import { resolveHeadingIds, slugifyHeading } from '../content/headings.js';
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

export { slugifyHeading };

const TOC_HEADING_TAGS = new Set(['h2', 'h3', 'h4']);

/**
 * Locate the primary article prose container for heading extraction.
 *
 * @param {any} document
 * @returns {any|null}
 */
export function findArticleContentRoot(document) {
  let tier2 = null;
  let tier3 = null;
  let tier4 = null;

  function visit(node) {
    if (!node || typeof node !== 'object') return null;
    if (typeof node.tagName === 'string') {
      if (hasClass(node, 'gd-prose') || hasClass(node, 'wp-block-post-content') || hasClass(node, 'entry-content')) {
        return node;
      }
      if (!tier2 && node.tagName === 'article' && hasClass(node, 'gd-article')) {
        tier2 = node;
      } else if (!tier3 && node.tagName === 'article' && !isNestedContentArticle(node)) {
        tier3 = node;
      } else if (!tier4 && node.tagName === 'main') {
        tier4 = node;
      }
    }
    if (Array.isArray(node.childNodes)) {
      for (const child of node.childNodes) {
        const hit = visit(child);
        if (hit) return hit;
      }
    }
    return null;
  }

  return visit(document) ?? tier2 ?? tier3 ?? tier4 ?? null;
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

  // Reserve all existing non-heading IDs and <a name> anchors across the document
  // so stamped heading IDs stay aligned with src/content/headings.js and collectRenderedAnchors.
  const usedIds = new Set();
  walkElements(document, (node) => {
    if (headingSet.has(node)) return;
    const id = getAttr(node, 'id');
    if (id && id.trim().length > 0) {
      usedIds.add(id.trim());
    }
    if (node.tagName === 'a') {
      const name = getAttr(node, 'name');
      if (name && name.trim().length > 0) {
        usedIds.add(name.trim());
      }
    }
  });

  const resolvedIds = resolveHeadingIds(headingRecords, usedIds);

  for (let i = 0; i < headingRecords.length; i += 1) {
    headingRecords[i].resolvedId = resolvedIds[i];
    setAttr(headingRecords[i].node, 'id', resolvedIds[i]);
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
