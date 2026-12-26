import { resolveHeadingIds, slugifyHeading } from '../content/headings.js';
import {
  appendHtmlFragment,
  escapeAttr,
  escapeHtml,
  getAttr,
  hasClass,
  isNestedContentArticle,
  setAttr,
  walkElementsReadOnly,
} from './html-utils.js';

export { slugifyHeading };

const TOC_HEADING_TAGS = new Set(['h2', 'h3', 'h4']);

function inspectHeading(root) {
  let text = '';
  let hasAnchor = false;
  function visit(node) {
    if (!node) return;
    if (node.nodeName === '#text') {
      text += node.value ?? '';
      return;
    }
    if (node !== root && node.tagName && hasClass(node, 'gd-heading-anchor')) {
      hasAnchor = true;
      return;
    }
    const children = node.childNodes;
    if (Array.isArray(children)) {
      for (let i = 0; i < children.length; i += 1) visit(children[i]);
    }
  }
  visit(root);
  return { text: text.replace(/\s+/g, ' ').trim(), hasAnchor };
}

function isInsideLink(node) {
  for (let cursor = node?.parentNode; cursor; cursor = cursor.parentNode) {
    if (cursor.tagName === 'a') return true;
  }
  return false;
}

function scanDocument(document, collectAnchors) {
  let tier1 = null;
  let tier2 = null;
  let tier3 = null;
  let tier4 = null;
  const docAnchors = collectAnchors ? [] : null;

  walkElementsReadOnly(document, (node) => {
    if (!tier1) {
      if (hasClass(node, 'gd-prose') || hasClass(node, 'wp-block-post-content') || hasClass(node, 'entry-content')) {
        tier1 = node;
      } else if (!tier2 && node.tagName === 'article' && hasClass(node, 'gd-article')) {
        tier2 = node;
      } else if (!tier3 && node.tagName === 'article' && !isNestedContentArticle(node)) {
        tier3 = node;
      } else if (!tier4 && node.tagName === 'main') {
        tier4 = node;
      }
    }
    if (docAnchors) {
      const id = getAttr(node, 'id')?.trim();
      if (id) docAnchors.push([node, id]);
      if (node.tagName === 'a') {
        const name = getAttr(node, 'name')?.trim();
        if (name) docAnchors.push([node, name]);
      }
    }
  });

  return { contentRoot: tier1 ?? tier2 ?? tier3 ?? tier4, docAnchors };
}

export function findArticleContentRoot(document) {
  return scanDocument(document, false).contentRoot;
}

/**
 * Extract headings (`h2`–`h4`) from the rendered article, preserve unique explicit heading IDs,
 * generate deduplicated anchors for un-ID'd headings, stamp IDs onto the heading elements,
 * and render nested Table of Contents HTML.
 */
export function extractTocAndStampHeadings(document) {
  const { contentRoot, docAnchors } = scanDocument(document, true);
  if (!contentRoot) return { entries: [], tocHtml: '' };

  const headingRecords = [];
  walkElementsReadOnly(contentRoot, (node) => {
    if (!TOC_HEADING_TAGS.has(node.tagName)) return;
    const { text, hasAnchor } = inspectHeading(node);
    if (!text) return;
    headingRecords.push({
      node,
      level: Number(node.tagName.slice(1)),
      text,
      hasAnchor,
      explicitId: (getAttr(node, 'id') ?? '').trim(),
      resolvedId: null,
    });
  });

  if (headingRecords.length === 0) return { entries: [], tocHtml: '' };

  const headingSet = new Set(headingRecords.map((r) => r.node));
  const usedIds = new Set();
  for (const [node, val] of docAnchors) {
    if (!headingSet.has(node)) usedIds.add(val);
  }

  const resolvedIds = resolveHeadingIds(headingRecords, usedIds);
  const shouldAppendAnchors = hasClass(contentRoot, 'gd-heading-anchors');

  const entries = headingRecords.map((record, i) => {
    const id = resolvedIds[i];
    record.resolvedId = id;
    setAttr(record.node, 'id', id);
    if (shouldAppendAnchors && !record.hasAnchor && !isInsideLink(record.node)) {
      appendHtmlFragment(
        record.node,
        `<a class="gd-heading-anchor" href="#${escapeAttr(id)}" aria-label="Link to ${escapeAttr(record.text)}" data-pagefind-ignore=""></a>`,
      );
    }
    return { level: record.level, id, text: record.text };
  });

  return { entries, tocHtml: renderTocListHtml(entries) };
}

export function renderTocListHtml(entries) {
  if (!entries || entries.length === 0) return '';

  const root = { level: 1, children: [] };
  const stack = [root];
  for (const entry of entries) {
    const node = { ...entry, children: [] };
    while (stack.length > 1 && stack[stack.length - 1].level >= node.level) stack.pop();
    stack[stack.length - 1].children.push(node);
    stack.push(node);
  }

  const renderChildren = (nodes) =>
    nodes.length === 0
      ? ''
      : `<ol>${nodes
          .map((n) => `<li><a href="#${escapeAttr(n.id)}">${escapeHtml(n.text)}</a>${renderChildren(n.children)}</li>`)
          .join('')}</ol>`;

  return `<p class="gd-toc-title">On this page</p>${renderChildren(root.children)}`;
}
