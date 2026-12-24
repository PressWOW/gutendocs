import {
  findElements,
  getAttr,
  hasAttr,
  hasClass,
  removeAttr,
  replaceElementChildren,
  setAttr,
  walkElements,
} from './html-utils.js';

/**
 * Build the accessible Pagefind search trigger and native `<dialog>` markup
 * aligned with `src/theme/style.css` and `tests/theme/fixture.js`.
 *
 * @returns {string}
 */
export function renderSearchSlotHtml() {
  return [
    '<button type="button" class="gd-search-trigger" aria-haspopup="dialog" aria-controls="gd-search-dialog" data-gutendocs-search-trigger>',
    '<span>Search docs</span>',
    '<kbd>⌘K</kbd>',
    '</button>',
    '<dialog id="gd-search-dialog" class="gd-search-dialog" aria-label="Search documentation" data-gutendocs-search-modal>',
    '<div class="gd-search-controls">',
    '<input type="search" class="gd-search-input" placeholder="Search documentation..." aria-label="Search documentation" autocomplete="off" autofocus>',
    '<button type="button" class="gd-search-close" aria-label="Close search">Close</button>',
    '</div>',
    '<div class="gd-search-results" role="region" aria-label="Search results" aria-live="polite"></div>',
    '</dialog>',
  ].join('');
}

function isDescendantOf(node, ancestor) {
  if (!ancestor) return false;
  let cursor = node?.parentNode;
  while (cursor) {
    if (cursor === ancestor) return true;
    cursor = cursor.parentNode;
  }
  return false;
}

/**
 * Check whether an `<article>` element is an embedded content block (such as `gutendocs/card`)
 * rather than the page's primary article wrapper.
 *
 * @param {any} node
 * @returns {boolean}
 */
export function isNestedContentArticle(node) {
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

/**
 * Stamp Pagefind indexing boundaries onto the parsed HTML document:
 * - Marks semantic article content (`article.gd-article`, fallback outer `<article>` not nested
 *   inside post content / card blocks, or `<main>`) with `data-pagefind-body=""` when `indexable` is true.
 * - Marks surrounding chrome (`#wp-skip-link`, `[data-gutendocs]` slots, and `<header>`, `<footer>`,
 *   `<nav>`, `<aside>` landmarks outside `bodyTarget` — preserving in-article callouts/headers/footers)
 *   with `data-pagefind-ignore=""`.
 *
 * @param {any} document parse5 Document
 * @param {{ indexable?: boolean }} [options]
 */
export function applyPagefindMarkers(document, { indexable = true } = {}) {
  let bodyTarget = null;
  if (indexable) {
    const existingBody = findElements(document, (n) => hasAttr(n, 'data-pagefind-body'));
    if (existingBody.length > 0) {
      bodyTarget = existingBody[0];
    } else {
      bodyTarget =
        findElements(document, (n) => n.tagName === 'article' && hasClass(n, 'gd-article'))[0] ??
        findElements(
          document,
          (n) => n.tagName === 'article' && !isNestedContentArticle(n),
        )[0] ??
        findElements(document, (n) => n.tagName === 'main')[0] ??
        null;
      if (bodyTarget) {
        setAttr(bodyTarget, 'data-pagefind-body', '');
      }
    }
  }

  walkElements(document, (node) => {
    const id = getAttr(node, 'id');
    const isAlwaysChrome =
      id === 'wp-skip-link' ||
      hasAttr(node, 'data-gutendocs') ||
      hasClass(node, 'gd-code__actions') ||
      hasClass(node, 'gd-code__copy') ||
      hasAttr(node, 'data-gd-copy') ||
      hasClass(node, 'gd-code__status');
    const isOuterLandmarkChrome =
      (node.tagName === 'header' ||
        node.tagName === 'footer' ||
        node.tagName === 'nav' ||
        node.tagName === 'aside') &&
      !isDescendantOf(node, bodyTarget);

    if (isAlwaysChrome || isOuterLandmarkChrome) {
      setAttr(node, 'data-pagefind-ignore', '');
    }
  });
}

/**
 * Populate any present `data-gutendocs` slots in the parsed HTML document, hide empty controls,
 * gracefully skip slots omitted by custom themes, and apply Pagefind markers.
 *
 * @param {any} document parse5 Document
 * @param {{
 *   slots?: Record<string, string|null|undefined>,
 *   indexable?: boolean,
 * }} [options]
 * @returns {{ populated: string[], omitted: string[], hasSearchSlot: boolean, hasSidebarToggle: boolean }}
 */
export function applySlotsAndPagefind(document, { slots = {}, indexable = true } = {}) {
  const populated = [];
  const omitted = [];

  walkElements(document, (node) => {
    const slotName = getAttr(node, 'data-gutendocs');
    if (!slotName) return;

    const value = slots[slotName];
    if (typeof value === 'string' && value.trim().length > 0) {
      replaceElementChildren(node, value);
      removeAttr(node, 'hidden');
      populated.push(slotName);
    } else {
      node.childNodes = [];
      setAttr(node, 'hidden', '');
      omitted.push(slotName);
    }
  });

  applyPagefindMarkers(document, { indexable });

  const hasSearchSlot = populated.includes('search');
  const hasSidebarToggle =
    populated.includes('sidebar') &&
    findElements(document, (n) => getAttr(n, 'data-gutendocs-toggle') === 'sidebar').length > 0;

  return {
    populated,
    omitted,
    hasSearchSlot,
    hasSidebarToggle,
  };
}
