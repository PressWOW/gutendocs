import path from 'node:path';
import * as parse5 from 'parse5';

/**
 * Walk every element node in a parse5 AST depth-first.
 *
 * @param {any} node
 * @param {(node: any) => void} visitor
 */
export function walkElements(node, visitor) {
  if (!node) return;
  if (node.tagName) {
    visitor(node);
  }
  if (Array.isArray(node.childNodes)) {
    // Snapshot childNodes so visitors may safely remove or replace siblings
    for (const child of [...node.childNodes]) {
      walkElements(child, visitor);
    }
  }
}

/**
 * Find all element nodes matching a predicate.
 *
 * @param {any} root
 * @param {(node: any) => boolean} predicate
 * @returns {any[]}
 */
export function findElements(root, predicate) {
  const matches = [];
  walkElements(root, (node) => {
    if (predicate(node)) {
      matches.push(node);
    }
  });
  return matches;
}

export function getAttr(node, name) {
  if (!node?.attrs) return undefined;
  const lower = name.toLowerCase();
  const found = node.attrs.find((attr) => attr.name.toLowerCase() === lower);
  return found ? found.value : undefined;
}

export function hasAttr(node, name) {
  if (!node?.attrs) return false;
  const lower = name.toLowerCase();
  return node.attrs.some((attr) => attr.name.toLowerCase() === lower);
}

export function setAttr(node, name, value) {
  if (!node.attrs) node.attrs = [];
  const lower = name.toLowerCase();
  const existing = node.attrs.find((attr) => attr.name.toLowerCase() === lower);
  if (existing) {
    existing.value = String(value);
  } else {
    node.attrs.push({ name: lower, value: String(value) });
  }
}

export function removeAttr(node, name) {
  if (!node?.attrs) return;
  const lower = name.toLowerCase();
  node.attrs = node.attrs.filter((attr) => attr.name.toLowerCase() !== lower);
}

export function hasClass(node, className) {
  const raw = getAttr(node, 'class');
  if (!raw) return false;
  return raw.split(/\s+/).includes(className);
}

/**
 * Extract normalized plain text from a parse5 node subtree.
 *
 * @param {any} node
 * @returns {string}
 */
export function getTextContent(node) {
  if (!node) return '';
  if (node.nodeName === '#text') {
    return node.value ?? '';
  }
  if (!Array.isArray(node.childNodes)) {
    return '';
  }
  return node.childNodes.map((child) => getTextContent(child)).join('');
}

/**
 * Replace an element's children with parsed HTML fragment nodes.
 *
 * @param {any} element
 * @param {string} html
 */
export function replaceElementChildren(element, html) {
  const fragment = parse5.parseFragment(element, html);
  element.childNodes = fragment.childNodes.map((child) => {
    child.parentNode = element;
    return child;
  });
}

/**
 * Append a parsed HTML fragment to the end of an element's children.
 *
 * @param {any} element
 * @param {string} html
 */
export function appendHtmlFragment(element, html) {
  const fragment = parse5.parseFragment(element, html);
  if (!element.childNodes) element.childNodes = [];
  for (const child of fragment.childNodes) {
    child.parentNode = element;
    element.childNodes.push(child);
  }
}

/**
 * Remove a node from its parent in a parse5 AST.
 *
 * @param {any} node
 */
export function removeNode(node) {
  const parent = node?.parentNode;
  if (!parent || !Array.isArray(parent.childNodes)) return;
  const idx = parent.childNodes.indexOf(node);
  if (idx !== -1) {
    parent.childNodes.splice(idx, 1);
  }
  node.parentNode = null;
}

export function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function escapeAttr(text) {
  return escapeHtml(text).replaceAll("'", '&#39;');
}

/**
 * Normalize a canonical site route to always start and end with `/`.
 *
 * @param {string} route
 * @returns {string}
 */
export function normalizeRoute(route) {
  const cleaned = String(route || '/').replace(/\\/g, '/').trim();
  const withoutEdgeSlashes = cleaned.replace(/^\/+|\/+$/g, '');
  return withoutEdgeSlashes ? `/${withoutEdgeSlashes}/` : '/';
}

/**
 * Map a canonical route to its relative POSIX output file path inside the static output directory.
 * `/` -> `index.html`, `/guide/install/` -> `guide/install/index.html`.
 *
 * @param {string} route
 * @returns {string}
 */
export function routeToOutputRelPath(route) {
  const norm = normalizeRoute(route);
  if (norm === '/') {
    return 'index.html';
  }
  return `${norm.slice(1)}index.html`;
}

/**
 * Compute the relative path from an emitted HTML file back to the site root directory.
 * `index.html` -> `./`, `guide/index.html` -> `../`, `guide/install/index.html` -> `../../`.
 *
 * @param {string} fromOutputRelPath
 * @returns {string}
 */
export function siteRootRelativePath(fromOutputRelPath) {
  const fromDir = path.posix.dirname(fromOutputRelPath);
  if (!fromDir || fromDir === '.') {
    return './';
  }
  const depth = fromDir.split('/').filter(Boolean).length;
  return '../'.repeat(depth);
}

/**
 * Compute a portable relative href from an emitted HTML file to another canonical route.
 * Always resolves cleanly under both domain root (`/`) and any nested subpath (`/docs/`).
 *
 * @param {string} fromOutputRelPath
 * @param {string} toRoute
 * @param {string} [hash='']
 * @returns {string}
 */
export function relativePageHref(fromOutputRelPath, toRoute, hash = '') {
  const fromDir = path.posix.dirname(fromOutputRelPath);
  const toOutput = routeToOutputRelPath(toRoute);
  const toDir = path.posix.dirname(toOutput);
  const normalizedHash = hash && !hash.startsWith('#') ? `#${hash}` : hash;

  if (fromDir === toDir) {
    return normalizedHash || './';
  }

  const rel = path.posix.relative(fromDir, toDir);
  if (!rel || rel === '.') {
    return normalizedHash || './';
  }
  return `${rel.replace(/\/+$/, '')}/${normalizedHash}`;
}

/**
 * Compute a portable relative path from an emitted file (HTML or CSS) to an emitted static asset file.
 *
 * @param {string} fromOutputRelPath
 * @param {string} toAssetRelPath
 * @returns {string}
 */
export function relativeFileHref(fromOutputRelPath, toAssetRelPath) {
  const fromDir = path.posix.dirname(fromOutputRelPath);
  const rel = path.posix.relative(fromDir, toAssetRelPath);
  return rel || path.posix.basename(toAssetRelPath);
}
