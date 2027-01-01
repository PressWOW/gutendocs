import path from 'node:path';
import * as parse5 from 'parse5';

export function walkElements(node, visitor) {
  if (!node) return;
  if (node.tagName) visitor(node);
  if (Array.isArray(node.childNodes)) {
    for (const child of [...node.childNodes]) walkElements(child, visitor);
  }
}

export function walkElementsReadOnly(node, visitor) {
  if (!node) return;
  if (node.tagName) visitor(node);
  const children = node.childNodes;
  if (Array.isArray(children)) {
    for (let i = 0; i < children.length; i += 1) walkElementsReadOnly(children[i], visitor);
  }
}

export function findElements(root, predicate) {
  const matches = [];
  walkElementsReadOnly(root, (node) => {
    if (predicate(node)) matches.push(node);
  });
  return matches;
}

export function getAttr(node, name) {
  if (!node?.attrs) return undefined;
  const lower = name.toLowerCase();
  return node.attrs.find((a) => a.name.toLowerCase() === lower)?.value;
}

export function hasAttr(node, name) {
  if (!node?.attrs) return false;
  const lower = name.toLowerCase();
  return node.attrs.some((a) => a.name.toLowerCase() === lower);
}

export function setAttr(node, name, value) {
  if (!node.attrs) node.attrs = [];
  const lower = name.toLowerCase();
  const existing = node.attrs.find((a) => a.name.toLowerCase() === lower);
  if (existing) existing.value = String(value);
  else node.attrs.push({ name: lower, value: String(value) });
}

export function removeAttr(node, name) {
  if (!node?.attrs) return;
  const lower = name.toLowerCase();
  node.attrs = node.attrs.filter((a) => a.name.toLowerCase() !== lower);
}

export function hasClass(node, className) {
  const raw = getAttr(node, 'class');
  return Boolean(raw && raw.split(/\s+/).includes(className));
}

export function getTextContent(node) {
  if (!node) return '';
  if (node.nodeName === '#text') return node.value ?? '';
  const children = node.childNodes;
  if (!Array.isArray(children)) return '';
  let out = '';
  for (let i = 0; i < children.length; i += 1) out += getTextContent(children[i]);
  return out;
}

export function replaceElementChildren(element, html) {
  const fragment = parse5.parseFragment(element, html);
  element.childNodes = fragment.childNodes.map((child) => {
    child.parentNode = element;
    return child;
  });
}

export function appendHtmlFragment(element, html) {
  const fragment = parse5.parseFragment(element, html);
  if (!element.childNodes) element.childNodes = [];
  for (const child of fragment.childNodes) {
    child.parentNode = element;
    element.childNodes.push(child);
  }
}

export function removeNode(node) {
  const parent = node?.parentNode;
  if (!parent || !Array.isArray(parent.childNodes)) return;
  const idx = parent.childNodes.indexOf(node);
  if (idx !== -1) parent.childNodes.splice(idx, 1);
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

export function normalizeRoute(route) {
  const cleaned = String(route || '/').replace(/\\/g, '/').trim().replace(/^\/+|\/+$/g, '').toLowerCase();
  return cleaned ? `/${cleaned}/` : '/';
}

export function routeToOutputRelPath(route) {
  const norm = normalizeRoute(route);
  return norm === '/' ? 'index.html' : `${norm.slice(1)}index.html`;
}

export function siteRootRelativePath(fromOutputRelPath) {
  const fromDir = path.posix.dirname(fromOutputRelPath);
  if (!fromDir || fromDir === '.') return './';
  return '../'.repeat(fromDir.split('/').filter(Boolean).length);
}

export function relativePageHref(fromOutputRelPath, toRoute, hash = '') {
  const fromDir = path.posix.dirname(fromOutputRelPath);
  const toDir = path.posix.dirname(routeToOutputRelPath(toRoute));
  const normHash = hash && !hash.startsWith('#') ? `#${hash}` : hash;
  if (fromDir === toDir) return normHash || './';
  const rel = path.posix.relative(fromDir, toDir);
  return !rel || rel === '.' ? normHash || './' : `${rel.replace(/\/+$/, '')}/${normHash}`;
}

export function relativeFileHref(fromOutputRelPath, toAssetRelPath) {
  return path.posix.relative(path.posix.dirname(fromOutputRelPath), toAssetRelPath) || path.posix.basename(toAssetRelPath);
}

function renderSearchTriggerHtml() {
  return '<button type="button" class="gd-search-trigger" aria-haspopup="dialog" aria-controls="gd-search-dialog" data-gutendocs-search-trigger><span>Search docs</span><kbd>⌘K</kbd></button>';
}

export function renderSearchDialogHtml({ native = false } = {}) {
  const body = native
    ? [
        '<form class="gd-search-controls" method="get" action="/">',
        '<input type="search" name="s" class="gd-search-input" placeholder="Search docs..." aria-label="Search documentation" autocomplete="off" autofocus>',
        '<button type="submit" class="gd-search-submit">Search</button>',
        '<button type="button" class="gd-search-close" aria-label="Close search">Close</button>',
        '</form>',
      ]
    : [
        '<div class="gd-search-controls">',
        '<input type="search" class="gd-search-input" placeholder="Search documentation..." aria-label="Search documentation" autocomplete="off" autofocus>',
        '<button type="button" class="gd-search-close" aria-label="Close search">Close</button>',
        '</div>',
        '<div class="gd-search-results" role="region" aria-label="Search results" aria-live="polite"></div>',
      ];
  return `<dialog id="gd-search-dialog" class="gd-search-dialog" aria-label="Search documentation" data-gutendocs-search-modal data-pagefind-ignore>${body.join('')}</dialog>`;
}

export function renderSearchSlotHtml({ native = false } = {}) {
  return `${renderSearchTriggerHtml()}${renderSearchDialogHtml({ native })}`;
}

function isDescendantOf(node, ancestor) {
  if (!ancestor) return false;
  for (let current = node?.parentNode; current; current = current.parentNode) {
    if (current === ancestor) return true;
  }
  return false;
}

export function isNestedContentArticle(node) {
  if (hasClass(node, 'wp-block-gutendocs-card')) return true;
  for (let current = node?.parentNode; current; current = current.parentNode) {
    if (
      hasClass(current, 'wp-block-post-content') ||
      hasClass(current, 'entry-content') ||
      hasClass(current, 'gd-prose')
    ) {
      return true;
    }
  }
  return false;
}

const OUTER_LANDMARK_TAGS = new Set(['header', 'footer', 'nav', 'aside']);

function createPagefindTracker(indexable) {
  let explicitBody = null;
  let gdArticle = null;
  let topArticle = null;
  let mainEl = null;
  const landmarks = [];

  return {
    visit(node) {
      if (indexable && !explicitBody) {
        if (hasAttr(node, 'data-pagefind-body')) explicitBody = node;
        else if (!gdArticle && node.tagName === 'article' && hasClass(node, 'gd-article')) gdArticle = node;
        else if (!topArticle && node.tagName === 'article' && !isNestedContentArticle(node)) topArticle = node;
        else if (!mainEl && node.tagName === 'main') mainEl = node;
      }
      const isChrome =
        getAttr(node, 'id') === 'wp-skip-link' ||
        hasAttr(node, 'data-gutendocs') ||
        hasClass(node, 'gd-code__actions') ||
        hasClass(node, 'gd-code__copy') ||
        hasAttr(node, 'data-gd-copy') ||
        hasClass(node, 'gd-code__status');
      if (isChrome) setAttr(node, 'data-pagefind-ignore', '');
      if (OUTER_LANDMARK_TAGS.has(node.tagName)) landmarks.push(node);
    },
    apply() {
      const bodyTarget = indexable ? (explicitBody ?? gdArticle ?? topArticle ?? mainEl) : null;
      if (indexable && !explicitBody && bodyTarget) setAttr(bodyTarget, 'data-pagefind-body', '');
      for (const node of landmarks) {
        if (!isDescendantOf(node, bodyTarget)) setAttr(node, 'data-pagefind-ignore', '');
      }
    },
  };
}

export function applyPagefindMarkers(document, { indexable = true } = {}) {
  const tracker = createPagefindTracker(indexable);
  walkElementsReadOnly(document, (node) => tracker.visit(node));
  tracker.apply();
}

export function applySlotsAndPagefind(document, { slots = {}, indexable = true } = {}) {
  const tracker = createPagefindTracker(indexable);
  const slotEntries = [];
  let hasSearchDialog = false;
  let hasSidebarEl = false;
  let hasSidebarToggleAttr = false;
  let hasThemeSwitcher = false;

  const inspectElement = (node) => {
    const id = getAttr(node, 'id');
    if (id === 'gd-search-dialog') hasSearchDialog = true;
    else if (id === 'gd-sidebar') hasSidebarEl = true;
    if (getAttr(node, 'data-gutendocs-toggle') === 'sidebar') hasSidebarToggleAttr = true;
    if (hasAttr(node, 'data-gd-theme-switcher')) hasThemeSwitcher = true;
    tracker.visit(node);
  };

  function scan(node) {
    if (!node) return;
    if (node.tagName) {
      inspectElement(node);
      const slotName = getAttr(node, 'data-gutendocs');
      if (slotName) {
        slotEntries.push({ node, slotName });
        return;
      }
    }
    const children = node.childNodes;
    if (Array.isArray(children)) {
      for (let i = 0; i < children.length; i += 1) scan(children[i]);
    }
  }

  scan(document);

  const populated = [];
  const omitted = [];
  for (const { node, slotName } of slotEntries) {
    let value = slots[slotName];
    if (typeof value === 'string' && value.trim().length > 0) {
      if (slotName === 'search') {
        if (hasSearchDialog) value = renderSearchTriggerHtml();
        else if (value.includes('id="gd-search-dialog"')) hasSearchDialog = true;
      }
      replaceElementChildren(node, value);
      removeAttr(node, 'hidden');
      populated.push(slotName);
      for (const child of node.childNodes) walkElementsReadOnly(child, inspectElement);
    } else {
      node.childNodes = [];
      setAttr(node, 'hidden', '');
      omitted.push(slotName);
    }
  }

  tracker.apply();
  return {
    populated,
    omitted,
    hasSearchSlot: populated.includes('search'),
    hasSidebarToggle: hasSidebarEl && hasSidebarToggleAttr,
    hasThemeSwitcher,
    hasSearchDialog,
  };
}
