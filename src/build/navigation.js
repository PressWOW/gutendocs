import { compareUtf8Bytes } from '../playground/ids.js';
import { escapeAttr, escapeHtml, relativePageHref, routeToOutputRelPath } from './html-utils.js';

/**
 * Compare two sibling documents by signed integer `order` (default 0) then UTF-8 byte order of `stem`.
 *
 * @param {object} a
 * @param {object} b
 * @returns {number}
 */
export function compareNavigationSiblings(a, b) {
  const orderA = Number.isInteger(a.metadata?.order) ? a.metadata.order : 0;
  const orderB = Number.isInteger(b.metadata?.order) ? b.metadata.order : 0;
  if (orderA !== orderB) {
    return orderA - orderB;
  }
  return compareUtf8Bytes(a.stem, b.stem);
}

/**
 * Build the filtered parent tree, depth-first reading order, and previous/next map.
 *
 * When `includeDrafts` is false, any document whose `metadata.status === 'draft'` is excluded
 * and its published descendants are promoted up to the nearest published ancestor (or root).
 *
 * @param {Array<{
 *   key: string,
 *   folder: string,
 *   stem: string,
 *   route: string,
 *   parentKey: string|null,
 *   metadata: { title?: string, order?: number, status?: string },
 * }>} allDocuments
 * @param {{
 *   contentTypes: Array<{ folder: string, label: string }>,
 *   includeDrafts?: boolean,
 * }} options
 */
export function buildNavigation(allDocuments, { contentTypes, includeDrafts = false }) {
  const byKeyAll = new Map(allDocuments.map((doc) => [doc.key, doc]));
  const isIncluded = (doc) => includeDrafts || (doc.metadata?.status ?? 'publish') !== 'draft';

  const includedDocs = allDocuments.filter(isIncluded);
  const includedByKey = new Map(includedDocs.map((doc) => [doc.key, doc]));

  // Resolve effective parent for each included document, promoting children past hidden draft parents
  const effectiveParentByKey = new Map();
  for (const doc of includedDocs) {
    let cursor = doc.parentKey ?? null;
    const visited = new Set([doc.key]);
    let resolvedParent = null;

    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      if (includedByKey.has(cursor)) {
        resolvedParent = cursor;
        break;
      }
      const hiddenParent = byKeyAll.get(cursor);
      cursor = hiddenParent?.parentKey ?? null;
    }

    effectiveParentByKey.set(doc.key, resolvedParent);
  }

  // Group included docs per content type folder
  const docsByFolder = new Map();
  for (const doc of includedDocs) {
    if (!docsByFolder.has(doc.folder)) {
      docsByFolder.set(doc.folder, []);
    }
    docsByFolder.get(doc.folder).push(doc);
  }

  const sections = [];
  const flatOrder = [];

  for (const ct of contentTypes) {
    const folderDocs = docsByFolder.get(ct.folder);
    if (!folderDocs || folderDocs.length === 0) {
      continue;
    }

    const childrenByParent = new Map();
    const roots = [];

    for (const doc of folderDocs) {
      const parentKey = effectiveParentByKey.get(doc.key) ?? null;
      if (parentKey && includedByKey.get(parentKey)?.folder === ct.folder) {
        if (!childrenByParent.has(parentKey)) {
          childrenByParent.set(parentKey, []);
        }
        childrenByParent.get(parentKey).push(doc);
      } else {
        roots.push(doc);
      }
    }

    function buildNode(doc) {
      const childDocs = [...(childrenByParent.get(doc.key) ?? [])].sort(compareNavigationSiblings);
      const node = {
        key: doc.key,
        folder: doc.folder,
        stem: doc.stem,
        route: doc.route,
        title: doc.metadata?.title || doc.stem,
        order: Number.isInteger(doc.metadata?.order) ? doc.metadata.order : 0,
        children: [],
      };
      flatOrder.push(node);
      node.children = childDocs.map((child) => buildNode(child));
      return node;
    }

    roots.sort(compareNavigationSiblings);
    const treeRoots = roots.map((rootDoc) => buildNode(rootDoc));

    sections.push({
      folder: ct.folder,
      label: ct.label,
      roots: treeRoots,
    });
  }

  // Compute previous/next links in depth-first reading order
  const prevNextByKey = new Map();
  for (let i = 0; i < flatOrder.length; i += 1) {
    const current = flatOrder[i];
    prevNextByKey.set(current.key, {
      prev: i > 0 ? flatOrder[i - 1] : null,
      next: i < flatOrder.length - 1 ? flatOrder[i + 1] : null,
    });
  }

  return {
    sections,
    flatOrder,
    prevNextByKey,
    effectiveParentByKey,
  };
}

/**
 * Render sidebar navigation HTML with links relative to `currentOutputRelPath`.
 * Returns an empty string when there are no navigable documents.
 *
 * @param {ReturnType<typeof buildNavigation>} navigation
 * @param {{ currentRoute: string, currentOutputRelPath?: string }} context
 * @returns {string}
 */
export function renderSidebarHtml(navigation, { currentRoute, currentOutputRelPath }) {
  if (!navigation.sections || navigation.sections.length === 0) {
    return '';
  }

  const fromOutput = currentOutputRelPath ?? routeToOutputRelPath(currentRoute);
  const multipleSections = navigation.sections.length > 1;

  function renderNodes(nodes) {
    if (!nodes || nodes.length === 0) return '';
    const items = nodes.map((node) => {
      const href = relativePageHref(fromOutput, node.route);
      const isCurrent = node.route === currentRoute;
      const currentAttr = isCurrent ? ' aria-current="page"' : '';
      const childList = node.children.length > 0 ? renderNodes(node.children) : '';
      return `<li><a href="${escapeAttr(href)}"${currentAttr}>${escapeHtml(node.title)}</a>${childList}</li>`;
    });
    return `<ul>${items.join('')}</ul>`;
  }

  return navigation.sections
    .map((section) => {
      const titleText =
        !multipleSections && section.folder === 'pages' ? 'Documentation' : section.label;
      return `<div class="gd-nav-section"><p class="gd-nav-section-title">${escapeHtml(titleText)}</p>${renderNodes(section.roots)}</div>`;
    })
    .join('');
}

/**
 * Render previous/next navigation links relative to `currentOutputRelPath`.
 * Returns an empty string when the current document has neither previous nor next neighbor.
 *
 * @param {ReturnType<typeof buildNavigation>} navigation
 * @param {{ currentKey: string, currentOutputRelPath: string }} context
 * @returns {string}
 */
export function renderPrevNextHtml(navigation, { currentKey, currentOutputRelPath }) {
  const pair = navigation.prevNextByKey.get(currentKey);
  if (!pair || (!pair.prev && !pair.next)) {
    return '';
  }

  const parts = [];
  if (pair.prev) {
    const href = relativePageHref(currentOutputRelPath, pair.prev.route);
    parts.push(
      `<a class="gd-prev-next-link gd-prev-next-prev" rel="prev" href="${escapeAttr(href)}">` +
        `<span class="gd-prev-next-label">Previous</span>` +
        `<span class="gd-prev-next-title">${escapeHtml(pair.prev.title)}</span>` +
        `</a>`,
    );
  }
  if (pair.next) {
    const href = relativePageHref(currentOutputRelPath, pair.next.route);
    parts.push(
      `<a class="gd-prev-next-link gd-prev-next-next" rel="next" href="${escapeAttr(href)}">` +
        `<span class="gd-prev-next-label">Next</span>` +
        `<span class="gd-prev-next-title">${escapeHtml(pair.next.title)}</span>` +
        `</a>`,
    );
  }
  return parts.join('');
}
