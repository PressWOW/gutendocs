import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  createHeadingIdAllocator,
  resolveHeadingIds,
  slugifyHeading,
} from '../content/headings.js';
import {
  appendHtmlFragment,
  escapeAttr,
  findElements,
  getAttr,
  getTextContent,
  hasAttr,
  hasClass,
  relativeFileHref,
} from './html-utils.js';

const DEFAULT_CODE_VIEW_SCRIPT_PATH = path.resolve(
  import.meta.dirname,
  '../blocks/code/view.js',
);

/**
 * Pure helper (mirrors the browser client logic) resolving a Pagefind result URL
 * cleanly under both root (`/`) and nested subpath (`/docs/`, `/v2/docs/`) hosting.
 * Enforces same-origin `http:`/`https:` navigation constrained under `siteRootUrl.pathname`
 * and rejects `javascript:`, `data:`, cross-origin, and path-traversal escapes.
 *
 * @param {string} resultUrl Raw URL returned by Pagefind (e.g. `/guide/install/`, `/index.html`, `guide/install/`)
 * @param {string} currentPageHref Browser `window.location.href`
 * @param {string} rootRel Relative path from current page to site root (`./`, `../`, `../../`)
 * @returns {string}
 */
export function resolveSearchResultUrl(resultUrl, currentPageHref, rootRel = './') {
  const siteRootUrl = new URL(rootRel || './', currentPageHref);
  const rootPath = siteRootUrl.pathname.endsWith('/')
    ? siteRootUrl.pathname
    : `${siteRootUrl.pathname}/`;
  const raw = String(resultUrl ?? '').trim();

  if (!raw || raw === '/' || raw === '/index.html' || raw === 'index.html') {
    return siteRootUrl.href;
  }

  // Reject explicit URL schemes (javascript:, data:, https://evil.example, etc.) and protocol-relative URLs
  const strippedControl = raw.replace(/[\x00-\x20]/g, '');
  if (/^[a-z][a-z0-9+.-]*:/i.test(strippedControl) || strippedControl.startsWith('//')) {
    return siteRootUrl.href;
  }

  // If Pagefind already applied `baseUrl` matching `siteRootUrl.pathname` (e.g. `/sub/docs/guide/`),
  // strip that prefix once so we never double-prefix `/sub/docs/sub/docs/...`.
  let rel = raw;
  if (rootPath !== '/' && rel.startsWith(rootPath)) {
    rel = rel.slice(rootPath.length);
  }
  const withoutLeadingSlash = rel.replace(/^\/+/, '');
  const cleanRel = withoutLeadingSlash.replace(/(^|\/)index\.html(?=($|[?#]))/, '$1');

  let resolved;
  try {
    resolved = new URL(cleanRel || './', siteRootUrl);
  } catch {
    return siteRootUrl.href;
  }

  if (
    (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') ||
    resolved.origin !== siteRootUrl.origin ||
    !resolved.pathname.startsWith(rootPath)
  ) {
    return siteRootUrl.href;
  }

  return resolved.href;
}

/**
 * Build the self-contained, zero-dependency browser client script for:
 * - Lazy on-demand Pagefind search modal (`Cmd/Ctrl+K`, button trigger, `Escape` close, focus restoration,
 *   safe DOM-only `<mark>` excerpt rendering, and subpath-safe result navigation relative to site root)
 * - Mobile documentation sidebar drawer toggle (`button[data-gutendocs-toggle="sidebar"]`)
 *
 * @returns {string}
 */
export function buildClientScriptSource() {
  return `(function () {
  'use strict';

  var currentScript = document.currentScript;
  var rootRel = (currentScript && currentScript.getAttribute('data-gutendocs-root')) || './';
  var isLocalFrontend = Boolean(
    currentScript &&
    typeof currentScript.getAttribute === 'function' &&
    currentScript.getAttribute('data-gutendocs-local-frontend') !== null
  );

  function getSiteRootUrl() {
    return new URL(rootRel, window.location.href);
  }

  function resolveSearchResultUrl(resultUrl) {
    var siteRootUrl = getSiteRootUrl();
    var rootPath = siteRootUrl.pathname.endsWith('/') ? siteRootUrl.pathname : siteRootUrl.pathname + '/';
    var raw = String(resultUrl || '').trim();
    if (!raw || raw === '/' || raw === '/index.html' || raw === 'index.html') {
      return siteRootUrl.href;
    }
    var strippedControl = raw.replace(/[\\x00-\\x20]/g, '');
    if (/^[a-z][a-z0-9+.-]*:/i.test(strippedControl) || strippedControl.indexOf('//') === 0) {
      return siteRootUrl.href;
    }
    var rel = raw;
    if (rootPath !== '/' && rel.indexOf(rootPath) === 0) {
      rel = rel.slice(rootPath.length);
    }
    var withoutLeadingSlash = rel.replace(/^\\/+/, '');
    var cleanRel = withoutLeadingSlash.replace(/(^|\\/)index\\.html(?=($|[?#]))/, '$1');
    var resolved;
    try {
      resolved = new URL(cleanRel || './', siteRootUrl);
    } catch (_e) {
      return siteRootUrl.href;
    }
    if (
      (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') ||
      resolved.origin !== siteRootUrl.origin ||
      resolved.pathname.indexOf(rootPath) !== 0
    ) {
      return siteRootUrl.href;
    }
    return resolved.href;
  }

  function decodeBasicEntities(text) {
    return String(text || '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&#x27;/gi, "'")
      .replace(/&amp;/g, '&');
  }

  function appendSafeExcerpt(container, rawExcerpt) {
    var text = String(rawExcerpt || '');
    var tokenRe = /<mark>([\\s\\S]*?)<\\/mark>/gi;
    var lastIndex = 0;
    var match;
    while ((match = tokenRe.exec(text)) !== null) {
      if (match.index > lastIndex) {
        var plainBefore = decodeBasicEntities(text.slice(lastIndex, match.index).replace(/<[^>]*>/g, ''));
        if (plainBefore) {
          container.appendChild(document.createTextNode(plainBefore));
        }
      }
      var markEl = document.createElement('mark');
      markEl.textContent = decodeBasicEntities(match[1].replace(/<[^>]*>/g, ''));
      container.appendChild(markEl);
      lastIndex = tokenRe.lastIndex;
    }
    if (lastIndex < text.length) {
      var plainAfter = decodeBasicEntities(text.slice(lastIndex).replace(/<[^>]*>/g, ''));
      if (plainAfter) {
        container.appendChild(document.createTextNode(plainAfter));
      }
    }
  }

  function isNodeInside(container, node) {
    if (!container || !node) return false;
    if (typeof container.contains === 'function') {
      return container.contains(node);
    }
    var cursor = node;
    while (cursor) {
      if (cursor === container) return true;
      cursor = cursor.parentNode;
    }
    return false;
  }

  var triggers =
    typeof document.querySelectorAll === 'function'
      ? Array.prototype.slice.call(document.querySelectorAll('[data-gutendocs-search-trigger]'))
      : [];
  var trigger = triggers[0] || document.querySelector('[data-gutendocs-search-trigger]');
  if (trigger && triggers.indexOf(trigger) === -1) {
    triggers.unshift(trigger);
  }
  var dialog = document.querySelector('[data-gutendocs-search-modal]');

  function isDialogOpen() {
    return Boolean(dialog && (dialog.open || (typeof dialog.hasAttribute === 'function' && dialog.hasAttribute('open'))));
  }

  // Mobile sidebar drawer progressive enhancement (< 60rem native <dialog>)
  var sidebarToggle = document.querySelector('[data-gutendocs-toggle="sidebar"]');
  var sidebarEl = document.getElementById('gd-sidebar');
  var desktopMql =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(min-width: 60rem)')
      : null;
  var sidebarDialog = null;
  var sidebarCloseBtn = null;
  var sidebarOriginalParent = null;
  var sidebarWrapped = false;
  var sidebarOpenedModally = false;
  var sidebarRestoreOnClose = true;

  function isDesktopViewport() {
    return Boolean(desktopMql && desktopMql.matches);
  }

  function isSidebarEmpty() {
    if (!sidebarEl) return true;
    var slotEl =
      typeof sidebarEl.querySelector === 'function'
        ? sidebarEl.querySelector('[data-gutendocs="sidebar"]')
        : null;
    if (!slotEl) return false;
    if (typeof slotEl.hasAttribute === 'function' && slotEl.hasAttribute('hidden')) {
      return true;
    }
    if (slotEl.children && slotEl.children.length > 0) return false;
    return !String(slotEl.textContent || '').trim();
  }

  function isSidebarDialogOpen() {
    return Boolean(
      sidebarDialog &&
        (sidebarDialog.open ||
          (typeof sidebarDialog.hasAttribute === 'function' && sidebarDialog.hasAttribute('open'))),
    );
  }

  function isSidebarDrawerOpen() {
    if (sidebarDialog && sidebarWrapped && isSidebarDialogOpen()) {
      return true;
    }
    return Boolean(sidebarEl && sidebarEl.getAttribute('data-open') === 'true');
  }

  function syncSidebarClosedState() {
    if (sidebarEl) {
      sidebarEl.setAttribute('data-open', 'false');
    }
    if (sidebarToggle) {
      sidebarToggle.setAttribute('aria-expanded', 'false');
    }
  }

  function closeSidebarDrawer(options) {
    var shouldRestore = !options || options.restoreFocus !== false;
    if (!isSidebarDrawerOpen()) {
      syncSidebarClosedState();
      return;
    }
    var wasModal = sidebarOpenedModally;
    sidebarOpenedModally = false;
    syncSidebarClosedState();
    if (sidebarDialog && wasModal && typeof sidebarDialog.close === 'function') {
      sidebarRestoreOnClose = shouldRestore;
      sidebarDialog.close();
    } else {
      if (sidebarDialog && typeof sidebarDialog.removeAttribute === 'function') {
        sidebarDialog.removeAttribute('open');
      }
      if (
        shouldRestore &&
        !isDesktopViewport() &&
        sidebarToggle &&
        sidebarToggle.isConnected !== false &&
        typeof sidebarToggle.focus === 'function'
      ) {
        sidebarToggle.focus();
      }
    }
  }

  if (sidebarToggle && sidebarEl) {
    function wrapSidebar() {
      if (sidebarWrapped || isSidebarEmpty()) return;
      if (!sidebarDialog) {
        sidebarDialog = document.createElement('dialog');
        sidebarDialog.id = 'gd-sidebar-dialog';
        sidebarDialog.setAttribute('id', 'gd-sidebar-dialog');
        sidebarDialog.className = 'gd-sidebar-dialog';
        sidebarDialog.setAttribute('class', 'gd-sidebar-dialog');
        sidebarDialog.setAttribute('aria-label', 'Documentation navigation');

        var headerRow = document.createElement('div');
        headerRow.className = 'gd-sidebar-dialog-header';
        headerRow.setAttribute('class', 'gd-sidebar-dialog-header');

        var titleEl = document.createElement('span');
        titleEl.className = 'gd-sidebar-dialog-title';
        titleEl.setAttribute('class', 'gd-sidebar-dialog-title');
        titleEl.textContent = 'Navigation';
        headerRow.appendChild(titleEl);

        sidebarCloseBtn = document.createElement('button');
        sidebarCloseBtn.type = 'button';
        sidebarCloseBtn.setAttribute('type', 'button');
        sidebarCloseBtn.className = 'gd-sidebar-close';
        sidebarCloseBtn.setAttribute('class', 'gd-sidebar-close');
        sidebarCloseBtn.setAttribute('aria-label', 'Close navigation');
        sidebarCloseBtn.textContent = 'Close';
        headerRow.appendChild(sidebarCloseBtn);

        sidebarDialog.appendChild(headerRow);

        sidebarCloseBtn.addEventListener('click', function () {
          closeSidebarDrawer({ restoreFocus: true });
        });

        sidebarDialog.addEventListener('close', function () {
          if (isSidebarDialogOpen()) return;
          var shouldRestore = sidebarRestoreOnClose;
          sidebarRestoreOnClose = true;
          sidebarOpenedModally = false;
          syncSidebarClosedState();
          if (
            shouldRestore &&
            !isDesktopViewport() &&
            sidebarToggle &&
            sidebarToggle.isConnected !== false &&
            typeof sidebarToggle.focus === 'function'
          ) {
            sidebarToggle.focus();
          }
        });

        sidebarDialog.addEventListener('cancel', function (event) {
          event.preventDefault();
          closeSidebarDrawer({ restoreFocus: true });
        });

        sidebarDialog.addEventListener('click', function (event) {
          if (event.target !== sidebarDialog || typeof sidebarDialog.getBoundingClientRect !== 'function') {
            return;
          }
          var rect = sidebarDialog.getBoundingClientRect();
          var isOutside =
            event.clientX < rect.left ||
            event.clientX >= rect.right ||
            event.clientY < rect.top ||
            event.clientY >= rect.bottom;
          if (isOutside) {
            closeSidebarDrawer({ restoreFocus: true });
          }
        });
      }

      var parent = sidebarEl.parentNode;
      if (parent && parent !== sidebarDialog) {
        sidebarOriginalParent = parent;
        if (typeof parent.insertBefore === 'function') {
          parent.insertBefore(sidebarDialog, sidebarEl);
        } else if (typeof parent.appendChild === 'function') {
          parent.appendChild(sidebarDialog);
        }
      }
      sidebarDialog.appendChild(sidebarEl);
      sidebarWrapped = true;
    }

    function unwrapSidebar() {
      if (!sidebarWrapped || !sidebarDialog) return;
      var parent = sidebarDialog.parentNode;
      if (parent && typeof parent.insertBefore === 'function') {
        parent.insertBefore(sidebarEl, sidebarDialog);
        if (typeof parent.removeChild === 'function') {
          parent.removeChild(sidebarDialog);
        }
      } else if (sidebarOriginalParent && typeof sidebarOriginalParent.appendChild === 'function') {
        sidebarOriginalParent.appendChild(sidebarEl);
      }
      sidebarWrapped = false;
    }

    function openSidebarDrawer() {
      if (isDesktopViewport() || isSidebarEmpty() || isSidebarDrawerOpen()) return;
      if (!sidebarWrapped) {
        wrapSidebar();
      }
      sidebarEl.setAttribute('data-open', 'true');
      sidebarToggle.setAttribute('aria-expanded', 'true');
      sidebarRestoreOnClose = true;
      if (sidebarDialog) {
        if (typeof sidebarDialog.showModal === 'function') {
          sidebarOpenedModally = true;
          sidebarDialog.showModal();
        } else {
          sidebarOpenedModally = false;
          sidebarDialog.setAttribute('open', '');
        }
      }
      if (sidebarCloseBtn && typeof sidebarCloseBtn.focus === 'function') {
        sidebarCloseBtn.focus();
      }
    }

    function syncSidebarViewport() {
      if (isDesktopViewport()) {
        if (isSidebarDrawerOpen()) {
          closeSidebarDrawer({ restoreFocus: false });
        } else {
          syncSidebarClosedState();
        }
        unwrapSidebar();
      } else {
        wrapSidebar();
      }
    }

    sidebarToggle.addEventListener('click', function () {
      if (isSidebarDrawerOpen()) {
        closeSidebarDrawer({ restoreFocus: true });
      } else {
        openSidebarDrawer();
      }
    });

    sidebarEl.addEventListener('click', function (event) {
      if (!isSidebarDrawerOpen()) return;
      var target = event.target;
      var link = null;
      if (target && typeof target.closest === 'function') {
        link = target.closest('a[href]');
      } else {
        var cursor = target;
        while (cursor && cursor !== sidebarEl) {
          if (
            String(cursor.tagName || '').toUpperCase() === 'A' &&
            (cursor.href || (typeof cursor.hasAttribute === 'function' && cursor.hasAttribute('href')))
          ) {
            link = cursor;
            break;
          }
          cursor = cursor.parentNode;
        }
      }
      if (link && isNodeInside(sidebarEl, link)) {
        closeSidebarDrawer({ restoreFocus: false });
      }
    });

    document.addEventListener('keydown', function (event) {
      if (
        event.key === 'Escape' &&
        isSidebarDrawerOpen() &&
        !(dialog && isDialogOpen())
      ) {
        event.preventDefault();
        closeSidebarDrawer({ restoreFocus: true });
      }
    });

    syncSidebarViewport();
    if (desktopMql) {
      if (typeof desktopMql.addEventListener === 'function') {
        desktopMql.addEventListener('change', syncSidebarViewport);
      } else if (typeof desktopMql.addListener === 'function') {
        desktopMql.addListener(syncSidebarViewport);
      }
    }
  }

  // Local edit-mode frontend enhancement (skipped in static builds)
  if (isLocalFrontend) {
    ${slugifyHeading.toString()}
    ${createHeadingIdAllocator.toString()}
    ${resolveHeadingIds.toString()}

    function hasClassName(el, cls) {
      if (!el) return false;
      if (el.classList && typeof el.classList.contains === 'function') {
        return el.classList.contains(cls);
      }
      var raw = (typeof el.getAttribute === 'function' && el.getAttribute('class')) || el.className || '';
      return String(raw).split(/\\s+/).indexOf(cls) !== -1;
    }

    function isNestedCardOrProseArticle(el) {
      if (hasClassName(el, 'wp-block-gutendocs-card')) return true;
      var cursor = el.parentNode;
      while (cursor) {
        if (
          hasClassName(cursor, 'wp-block-post-content') ||
          hasClassName(cursor, 'entry-content') ||
          hasClassName(cursor, 'gd-prose')
        ) {
          return true;
        }
        cursor = cursor.parentNode;
      }
      return false;
    }

    function findLocalContentRoot() {
      var direct = document.querySelector('.gd-prose, .wp-block-post-content, .entry-content');
      if (direct) return direct;
      var gdArticle = document.querySelector('article.gd-article');
      if (gdArticle) return gdArticle;
      if (typeof document.querySelectorAll === 'function') {
        var articles = document.querySelectorAll('article');
        for (var i = 0; i < articles.length; i += 1) {
          if (!isNestedCardOrProseArticle(articles[i])) return articles[i];
        }
      }
      return document.querySelector('main');
    }

    function getHeadingText(node) {
      if (!node) return '';
      if (node.nodeType === 3 || node.nodeName === '#text') {
        return node.nodeValue != null ? String(node.nodeValue) : String(node.textContent || '');
      }
      if (hasClassName(node, 'gd-heading-anchor')) return '';
      var children = node.childNodes || node.children || [];
      var out = '';
      for (var i = 0; i < children.length; i += 1) {
        out += getHeadingText(children[i]);
      }
      return out;
    }

    function isInsideAnchor(node) {
      var cursor = node && node.parentNode;
      while (cursor) {
        if (String(cursor.tagName || '').toUpperCase() === 'A') return true;
        cursor = cursor.parentNode;
      }
      return false;
    }

    function buildTocListEl(nodes) {
      var ol = document.createElement('ol');
      for (var i = 0; i < nodes.length; i += 1) {
        var item = nodes[i];
        var li = document.createElement('li');
        var link = document.createElement('a');
        link.setAttribute('href', '#' + item.id);
        link.textContent = item.text;
        li.appendChild(link);
        if (item.children.length > 0) {
          li.appendChild(buildTocListEl(item.children));
        }
        ol.appendChild(li);
      }
      return ol;
    }

    function hideEmptyTocSlots(slots) {
      for (var e = 0; e < slots.length; e += 1) {
        var emptySlot = slots[e];
        var hasContent =
          (emptySlot.children && emptySlot.children.length > 0) ||
          Boolean(String(emptySlot.textContent || '').trim());
        if (!hasContent) {
          emptySlot.setAttribute('hidden', '');
        }
      }
    }

    function enhanceLocalHeadingsAndToc() {
      var tocSlots =
        typeof document.querySelectorAll === 'function'
          ? Array.prototype.slice.call(document.querySelectorAll('[data-gutendocs="toc"]'))
          : [];

      if (
        tocSlots.length === 0 &&
        ((document.body && (hasClassName(document.body, 'search') || hasClassName(document.body, 'archive'))) ||
          document.querySelector('.gd-layout--archive, .gd-archive-list'))
      ) {
        return;
      }

      var contentRoot = findLocalContentRoot();
      if (!contentRoot || typeof contentRoot.querySelectorAll !== 'function') {
        hideEmptyTocSlots(tocSlots);
        return;
      }

      var rawHeadings = contentRoot.querySelectorAll('h2, h3, h4');
      var headingRecords = [];
      for (var i = 0; i < rawHeadings.length; i += 1) {
        var hNode = rawHeadings[i];
        var text = getHeadingText(hNode).replace(/\\s+/g, ' ').trim();
        if (!text) continue;
        var level = Number(String(hNode.tagName || '').slice(1));
        headingRecords.push({
          node: hNode,
          level: level,
          text: text,
          explicitId: String(hNode.getAttribute('id') || '').trim(),
        });
      }

      if (headingRecords.length === 0) {
        hideEmptyTocSlots(tocSlots);
        return;
      }

      var headingSet = new Set();
      for (var hi = 0; hi < headingRecords.length; hi += 1) {
        headingSet.add(headingRecords[hi].node);
      }

      var usedIds = new Set();
      if (typeof document.querySelectorAll === 'function') {
        var idNodes = document.querySelectorAll('[id], a[name]');
        for (var ui = 0; ui < idNodes.length; ui += 1) {
          var el = idNodes[ui];
          if (headingSet.has(el)) continue;
          var existingId = String(el.getAttribute('id') || '').trim();
          if (existingId) usedIds.add(existingId);
          if (String(el.tagName || '').toUpperCase() === 'A') {
            var existingName = String(el.getAttribute('name') || '').trim();
            if (existingName) usedIds.add(existingName);
          }
        }
      }

      var resolvedIds = resolveHeadingIds(headingRecords, usedIds);
      var shouldAppendAnchors = hasClassName(contentRoot, 'gd-heading-anchors');
      var newlyAssignedById = Object.create(null);
      var entries = [];

      for (var ri = 0; ri < headingRecords.length; ri += 1) {
        var rec = headingRecords[ri];
        var nextId = resolvedIds[ri];
        if (rec.explicitId !== nextId) {
          rec.node.setAttribute('id', nextId);
          newlyAssignedById[nextId] = rec.node;
        }
        entries.push({ level: rec.level, id: nextId, text: rec.text });

        if (shouldAppendAnchors && !isInsideAnchor(rec.node)) {
          var hasAnchor =
            typeof rec.node.querySelector === 'function' &&
            Boolean(rec.node.querySelector('.gd-heading-anchor'));
          if (!hasAnchor) {
            var anchor = document.createElement('a');
            anchor.className = 'gd-heading-anchor';
            anchor.setAttribute('class', 'gd-heading-anchor');
            anchor.setAttribute('href', '#' + nextId);
            anchor.setAttribute('aria-label', 'Link to ' + rec.text);
            anchor.setAttribute('data-pagefind-ignore', '');
            rec.node.appendChild(anchor);
          }
        }
      }

      var rootTree = { level: 1, children: [] };
      var stack = [rootTree];
      for (var ti = 0; ti < entries.length; ti += 1) {
        var treeNode = {
          level: entries[ti].level,
          id: entries[ti].id,
          text: entries[ti].text,
          children: [],
        };
        while (stack.length > 1 && stack[stack.length - 1].level >= treeNode.level) {
          stack.pop();
        }
        stack[stack.length - 1].children.push(treeNode);
        stack.push(treeNode);
      }

      for (var si = 0; si < tocSlots.length; si += 1) {
        var slot = tocSlots[si];
        var slotHasContent =
          (slot.children && slot.children.length > 0) ||
          Boolean(String(slot.textContent || '').trim());
        if (slotHasContent) continue;
        var titleP = document.createElement('p');
        titleP.className = 'gd-toc-title';
        titleP.setAttribute('class', 'gd-toc-title');
        titleP.textContent = 'On this page';
        slot.appendChild(titleP);
        slot.appendChild(buildTocListEl(rootTree.children));
        slot.removeAttribute('hidden');
      }

      var rawHash = (typeof window !== 'undefined' && window.location && window.location.hash) || '';
      if (rawHash.length > 1 && rawHash.charAt(0) === '#') {
        var targetId = rawHash.slice(1);
        try {
          targetId = decodeURIComponent(targetId);
        } catch (_e) {
          // Keep raw fragment if percent decoding fails
        }
        var targetHeading = newlyAssignedById[targetId];
        if (targetHeading && typeof targetHeading.scrollIntoView === 'function') {
          try {
            targetHeading.scrollIntoView({ behavior: 'instant', block: 'start' });
          } catch (_e) {
            targetHeading.scrollIntoView();
          }
        }
      }
    }

    enhanceLocalHeadingsAndToc();
  }

  // On-demand Pagefind search modal
  if (!dialog || (isLocalFrontend && !trigger)) {
    return;
  }

  var input = dialog.querySelector('.gd-search-input');
  var submitBtn = dialog.querySelector('.gd-search-submit, button[type="submit"], input[type="submit"]');
  var closeBtn = dialog.querySelector('.gd-search-close');
  var resultsContainer = dialog.querySelector('.gd-search-results');
  var isNativeSearch = Boolean(
    (input && input.form) ||
    (typeof dialog.querySelector === 'function' && dialog.querySelector('form.gd-search-controls'))
  );
  var pagefindPromise = null;
  var lastFocused = null;
  var lastFallbackFocus = null;
  var openedModally = false;
  var openGeneration = 0;
  var pendingRestoreGen = 0;
  var activeQuerySeq = 0;

  // Adapt shortcut label for non-Apple platforms
  if (typeof navigator !== 'undefined' && !/Mac|iPhone|iPad|iPod/i.test(navigator.platform || '')) {
    for (var ki = 0; ki < triggers.length; ki += 1) {
      var kbd =
        triggers[ki] && typeof triggers[ki].querySelector === 'function'
          ? triggers[ki].querySelector('kbd')
          : null;
      if (kbd) {
        kbd.textContent = 'Ctrl K';
      }
    }
  }

  function loadPagefind() {
    if (!pagefindPromise) {
      var siteRoot = getSiteRootUrl();
      var basePath = new URL('pagefind/', siteRoot).pathname;
      var entryUrl = new URL('pagefind/pagefind.js', siteRoot).href;
      pagefindPromise = import(entryUrl)
        .then(async function (pf) {
          if (typeof pf.options === 'function') {
            await pf.options({ basePath: basePath, baseUrl: siteRoot.pathname });
          }
          if (typeof pf.init === 'function') {
            await pf.init();
          }
          return pf;
        })
        .catch(function (err) {
          pagefindPromise = null;
          throw err;
        });
    }
    return pagefindPromise;
  }

  function isFocusableElement(el) {
    if (!el || el.isConnected === false || typeof el.focus !== 'function') return false;
    if (el.disabled) return false;
    if (typeof el.hasAttribute === 'function' && (el.hasAttribute('hidden') || el.hasAttribute('disabled'))) {
      return false;
    }
    if (typeof el.getAttribute === 'function') {
      if (el.getAttribute('aria-hidden') === 'true') return false;
      if (el.getAttribute('tabindex') === '-1') return false;
    }
    return true;
  }

  function restoreFocus() {
    var primary = lastFocused;
    var fallback = lastFallbackFocus;
    lastFocused = null;
    lastFallbackFocus = null;
    var candidates = [primary, fallback, trigger];
    for (var fi = 0; fi < candidates.length; fi += 1) {
      var candidate = candidates[fi];
      if (!isFocusableElement(candidate)) continue;
      candidate.focus();
      if (document.activeElement === candidate) {
        return;
      }
    }
    if (trigger && trigger.isConnected !== false && typeof trigger.focus === 'function') {
      trigger.focus();
    }
  }

  function clearResults() {
    if (!resultsContainer) return;
    if (input && isNodeInside(resultsContainer, document.activeElement)) {
      input.focus();
    }
    resultsContainer.textContent = '';
  }

  function renderStatus(message) {
    if (!resultsContainer) return;
    clearResults();
    if (!message) return;
    var p = document.createElement('p');
    p.className = 'gd-search-status';
    p.textContent = message;
    resultsContainer.appendChild(p);
  }

  function getResultLinks() {
    if (!resultsContainer) return [];
    return Array.prototype.slice.call(
      resultsContainer.querySelectorAll('a.gd-search-result-link[href]')
    );
  }

  function focusDialogTarget(el, isLink) {
    if (!el || typeof el.focus !== 'function') return;
    el.focus();
    if (isLink && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }

  function openSearch(returnTarget, fallbackTarget, skipPreload) {
    if (isDialogOpen()) return;
    if (isSidebarDrawerOpen()) {
      closeSidebarDrawer({ restoreFocus: false });
    }
    var active = document.activeElement;
    if (returnTarget && typeof returnTarget.focus === 'function') {
      lastFocused = returnTarget;
      lastFallbackFocus =
        fallbackTarget && typeof fallbackTarget.focus === 'function' ? fallbackTarget : trigger;
    } else {
      lastFocused =
        active &&
        active !== document.body &&
        active !== document.documentElement &&
        !(sidebarDialog && isNodeInside(sidebarDialog, active)) &&
        typeof active.focus === 'function'
          ? active
          : trigger;
      lastFallbackFocus = trigger;
    }
    openGeneration += 1;
    pendingRestoreGen = openGeneration;
    if (typeof dialog.showModal === 'function') {
      openedModally = true;
      dialog.showModal();
    } else {
      openedModally = false;
      dialog.setAttribute('open', '');
    }
    if (input) {
      input.focus();
      if (typeof input.select === 'function') input.select();
    }
    if (!isNativeSearch && !skipPreload) {
      loadPagefind().catch(function () {
        renderStatus('Search index is unavailable.');
      });
    }
  }

  function closeSearch() {
    if (!isDialogOpen()) return;
    var wasModal = openedModally;
    openedModally = false;
    if (wasModal && typeof dialog.close === 'function') {
      dialog.close();
    } else {
      pendingRestoreGen = 0;
      dialog.removeAttribute('open');
      restoreFocus();
    }
  }

  for (var tri = 0; tri < triggers.length; tri += 1) {
    if (triggers[tri] && typeof triggers[tri].addEventListener === 'function') {
      triggers[tri].addEventListener('click', function () {
        openSearch();
      });
    }
  }

  if (closeBtn) {
    closeBtn.addEventListener('click', closeSearch);
  }

  dialog.addEventListener('close', function () {
    if (isDialogOpen() || pendingRestoreGen === 0) return;
    pendingRestoreGen = 0;
    openedModally = false;
    restoreFocus();
  });

  dialog.addEventListener('cancel', function (event) {
    event.preventDefault();
    closeSearch();
  });

  dialog.addEventListener('click', function (event) {
    if (event.target !== dialog || typeof dialog.getBoundingClientRect !== 'function') {
      return;
    }
    var rect = dialog.getBoundingClientRect();
    var isOutside =
      event.clientX < rect.left ||
      event.clientX >= rect.right ||
      event.clientY < rect.top ||
      event.clientY >= rect.bottom;
    if (isOutside) {
      closeSearch();
    }
  });

  document.addEventListener('keydown', function (event) {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      if (isDialogOpen()) {
        closeSearch();
      } else {
        openSearch();
      }
      return;
    }
    if (!isDialogOpen()) return;

    if (event.key === 'Escape') {
      event.preventDefault();
      closeSearch();
      return;
    }

    if (event.key === 'Tab' && !event.altKey && !event.ctrlKey && !event.metaKey) {
      var currentLinks = getResultLinks();
      var tabbable = [];
      if (input) tabbable.push(input);
      if (isNativeSearch && submitBtn) tabbable.push(submitBtn);
      if (closeBtn) tabbable.push(closeBtn);
      for (var ti = 0; ti < currentLinks.length; ti += 1) {
        if (currentLinks[ti]) tabbable.push(currentLinks[ti]);
      }
      if (tabbable.length === 0) return;
      event.preventDefault();
      var currentIndex = tabbable.indexOf(document.activeElement);
      var nextIndex;
      if (currentIndex === -1) {
        nextIndex = event.shiftKey ? tabbable.length - 1 : 0;
      } else {
        nextIndex = (currentIndex + (event.shiftKey ? -1 : 1) + tabbable.length) % tabbable.length;
      }
      var nextTarget = tabbable[nextIndex];
      focusDialogTarget(nextTarget, currentLinks.indexOf(nextTarget) !== -1);
      return;
    }

    if (
      (event.key === 'ArrowDown' || event.key === 'ArrowUp') &&
      !event.isComposing &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey
    ) {
      var arrowLinks = getResultLinks();
      if (arrowLinks.length === 0) return;
      var cycle = [];
      if (input) cycle.push(input);
      for (var ai = 0; ai < arrowLinks.length; ai += 1) {
        if (arrowLinks[ai]) cycle.push(arrowLinks[ai]);
      }
      var activeIdx = cycle.indexOf(document.activeElement);
      if (activeIdx === -1) return;
      event.preventDefault();
      var step = event.key === 'ArrowDown' ? 1 : -1;
      var targetIdx = (activeIdx + step + cycle.length) % cycle.length;
      var arrowTarget = cycle[targetIdx];
      focusDialogTarget(arrowTarget, arrowLinks.indexOf(arrowTarget) !== -1);
    }
  });

  if (!isLocalFrontend && !isNativeSearch && input && resultsContainer) {
    function runQuery(immediate) {
      var query = input.value.trim();
      var seq = ++activeQuerySeq;
      if (!query) {
        renderStatus('');
        return;
      }
      if (immediate) {
        clearResults();
      }

      loadPagefind()
        .then(async function (pf) {
          var searchRes =
            !immediate && typeof pf.debouncedSearch === 'function'
              ? await pf.debouncedSearch(query, {}, 120)
              : await pf.search(query);
          if (seq !== activeQuerySeq || !searchRes) return;

          var topResults = searchRes.results.slice(0, 12);
          if (topResults.length === 0) {
            renderStatus('No matching documentation found.');
            return;
          }

          var items = await Promise.all(topResults.map(function (r) { return r.data(); }));
          if (seq !== activeQuerySeq) return;

          clearResults();
          for (var i = 0; i < items.length; i += 1) {
            var item = items[i];
            var link = document.createElement('a');
            link.className = 'gd-search-result-link';
            link.href = resolveSearchResultUrl(item.url);

            var titleEl = document.createElement('div');
            titleEl.className = 'gd-search-result-title';
            titleEl.textContent = (item.meta && item.meta.title) || item.url;
            link.appendChild(titleEl);

            if (item.excerpt) {
              var excerptEl = document.createElement('div');
              excerptEl.className = 'gd-search-result-excerpt';
              appendSafeExcerpt(excerptEl, item.excerpt);
              link.appendChild(excerptEl);
            }

            resultsContainer.appendChild(link);
          }
        })
        .catch(function () {
          if (seq === activeQuerySeq) {
            renderStatus('Search failed to load.');
          }
        });
    }

    input.addEventListener('input', function () {
      runQuery(false);
    });

    var blockSearchForms =
      typeof document.querySelectorAll === 'function'
        ? Array.prototype.slice.call(document.querySelectorAll('form[data-gutendocs-search-form]'))
        : [];
    for (var bi = 0; bi < blockSearchForms.length; bi += 1) {
      (function (form) {
        if (!form || typeof form.addEventListener !== 'function') return;
        form.addEventListener('submit', function (event) {
          if (event && typeof event.preventDefault === 'function') {
            event.preventDefault();
          }
          var formInput =
            typeof form.querySelector === 'function'
              ? form.querySelector('.wp-block-search__input') ||
                form.querySelector('input[type="search"][name="s"]')
              : null;
          var formButton =
            typeof form.querySelector === 'function'
              ? form.querySelector('.wp-block-search__button') ||
                form.querySelector('button[type="submit"], input[type="submit"]')
              : null;
          var typedQuery = formInput && typeof formInput.value === 'string' ? formInput.value : '';
          var active = document.activeElement;
          var submitter = event && event.submitter ? event.submitter : null;
          var returnTarget =
            active && isNodeInside(form, active) && isFocusableElement(active)
              ? active
              : submitter && isFocusableElement(submitter)
                ? submitter
                : formInput || formButton;
          var fallbackTarget = formButton && formButton !== returnTarget ? formButton : trigger;

          input.value = typedQuery;
          if (!isDialogOpen()) {
            openSearch(returnTarget, fallbackTarget, Boolean(typedQuery.trim()));
          } else if (typeof input.focus === 'function') {
            input.focus();
          }
          runQuery(true);
        });
      })(blockSearchForms[bi]);
    }
  }
})();
`;
}

/**
 * Emit the content-addressed static client JS bundle into staging `assets/`.
 *
 * @param {string} stagingDir
 * @returns {{ relPath: string, size: number }}
 */
export function emitClientScript(stagingDir) {
  const source = buildClientScriptSource();
  const buffer = Buffer.from(source, 'utf8');
  const hash = createHash('sha256').update(buffer).digest('hex').slice(0, 12);
  const relPath = `assets/gutendocs-client-${hash}.js`;
  const absPath = path.join(stagingDir, ...relPath.split('/'));
  mkdirSync(path.dirname(absPath), { recursive: true });
  writeFileSync(absPath, buffer);
  return { relPath, size: buffer.length };
}

/**
 * Detect whether a parsed HTML document contains at least one opted-in plain `core/code`
 * block (`.gd-prose pre.wp-block-code` outside `[data-gd-code]`) with a direct non-empty `<code>` child.
 *
 * @param {any} document parse5 Document
 * @returns {boolean}
 */
export function hasOptedInPlainCodeBlock(document) {
  const candidates = findElements(
    document,
    (node) => node.tagName === 'pre' && hasClass(node, 'wp-block-code'),
  );
  for (const pre of candidates) {
    let inProse = false;
    let inEnhancedCode = false;
    let cursor = pre.parentNode;
    while (cursor) {
      if (hasAttr(cursor, 'data-gd-code')) {
        inEnhancedCode = true;
        break;
      }
      if (hasClass(cursor, 'gd-prose')) {
        inProse = true;
      }
      cursor = cursor.parentNode;
    }
    if (!inProse || inEnhancedCode) continue;

    const directCode = (pre.childNodes ?? []).find((child) => child.tagName === 'code');
    if (directCode && getTextContent(directCode).trim().length > 0) {
      return true;
    }
  }
  return false;
}

/**
 * Emit the content-addressed `src/blocks/code/view.js` asset into staging `assets/`
 * using the exact same `assets/view-<sha256[0..12]>.js` path as `AssetPipeline.collectStaticAsset()`.
 *
 * @param {string} stagingDir
 * @param {string} [viewScriptPath]
 * @returns {{ relPath: string, size: number }}
 */
export function emitCodeViewScript(stagingDir, viewScriptPath = DEFAULT_CODE_VIEW_SCRIPT_PATH) {
  const buffer = readFileSync(viewScriptPath);
  const hash = createHash('sha256').update(buffer).digest('hex').slice(0, 12);
  const relPath = `assets/view-${hash}.js`;
  const absPath = path.join(stagingDir, ...relPath.split('/'));
  if (!existsSync(absPath)) {
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, buffer);
  }
  return { relPath, size: buffer.length };
}

/**
 * Attach `src/blocks/code/view.js` once on pages that contain an opted-in plain `core/code`
 * block and do not already load the code block view script.
 *
 * @param {any} document parse5 Document
 * @param {{
 *   outputRelPath: string,
 *   ensureScript: () => string,
 * }} options
 * @returns {boolean} true if a `<script defer>` tag was appended
 */
export function attachPlainCodeCopyScript(document, { outputRelPath, ensureScript }) {
  if (!hasOptedInPlainCodeBlock(document)) {
    return false;
  }

  const existingScripts = findElements(document, (node) => node.tagName === 'script');
  for (const scriptEl of existingScripts) {
    if (getAttr(scriptEl, 'id') === 'gutendocs-code-view-script-js') {
      return false;
    }
  }

  const scriptRel = ensureScript();
  const scriptHref = relativeFileHref(outputRelPath, scriptRel);
  const scriptBase = path.posix.basename(scriptRel);

  for (const scriptEl of existingScripts) {
    const rawSrc = (getAttr(scriptEl, 'src') ?? '').split(/[?#]/)[0].trim();
    if (!rawSrc) continue;
    if (rawSrc === scriptHref || rawSrc === scriptBase || rawSrc.endsWith(`/${scriptBase}`)) {
      return false;
    }
  }

  const htmlEl = document.childNodes?.find((n) => n.tagName === 'html') ?? null;
  const bodyEl = htmlEl?.childNodes?.find((n) => n.tagName === 'body') ?? null;
  const targetContainer = bodyEl ?? htmlEl ?? document;
  appendHtmlFragment(
    targetContainer,
    `\n<script defer src="${escapeAttr(scriptHref)}"></script>\n`,
  );
  return true;
}
