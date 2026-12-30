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
 * Resolve a Pagefind result URL under both root (`/`) and nested subpath (`/docs/`, `/v2/docs/`)
 * hosting, enforcing same-origin `http:`/`https:` navigation under `siteRootUrl.pathname`.
 *
 * @param {string} resultUrl Raw URL returned by Pagefind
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

  const strippedControl = raw.replace(/[\x00-\x20]/g, '');
  if (/^[a-z][a-z0-9+.-]*:/i.test(strippedControl) || strippedControl.startsWith('//')) {
    return siteRootUrl.href;
  }

  let rel = rootPath !== '/' && raw.startsWith(rootPath) ? raw.slice(rootPath.length) : raw;
  rel = rel.replace(/^\/+/, '').replace(/(^|\/)index\.html(?=($|[?#]))/, '$1');

  let resolved;
  try {
    resolved = new URL(rel || './', siteRootUrl);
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

function buildLocalFrontendEnhancerSource() {
  return `
  if (isLocalFrontend) {
    ${slugifyHeading.toString()}
    ${createHeadingIdAllocator.toString()}
    ${resolveHeadingIds.toString()}

    function hasClassName(node, cls) {
      if (!node) return false;
      if (node.classList?.contains) return node.classList.contains(cls);
      const raw = node.getAttribute?.('class') || node.className || '';
      return String(raw).split(/\\s+/).includes(cls);
    }

    function isNestedArticle(node) {
      if (hasClassName(node, 'wp-block-gutendocs-card')) return true;
      for (let p = node.parentNode; p; p = p.parentNode) {
        if (
          hasClassName(p, 'wp-block-post-content') ||
          hasClassName(p, 'entry-content') ||
          hasClassName(p, 'gd-prose')
        ) {
          return true;
        }
      }
      return false;
    }

    function findLocalContentRoot() {
      const direct = document.querySelector('.gd-prose, .wp-block-post-content, .entry-content')
        || document.querySelector('article.gd-article');
      if (direct) return direct;
      for (const article of document.querySelectorAll?.('article') ?? []) {
        if (!isNestedArticle(article)) return article;
      }
      return document.querySelector('main');
    }

    function getHeadingText(node) {
      if (!node) return '';
      if (node.nodeType === 3 || node.nodeName === '#text') {
        return String(node.nodeValue ?? node.textContent ?? '');
      }
      if (hasClassName(node, 'gd-heading-anchor')) return '';
      let out = '';
      for (const child of node.childNodes || node.children || []) {
        out += getHeadingText(child);
      }
      return out;
    }

    function isInsideAnchor(node) {
      for (let p = node?.parentNode; p; p = p.parentNode) {
        if (String(p.tagName || '').toUpperCase() === 'A') return true;
      }
      return false;
    }

    function buildTocListEl(nodes) {
      const ol = makeEl('ol');
      for (const item of nodes) {
        const li = makeEl('li');
        li.appendChild(makeEl('a', { href: '#' + item.id }, item.text));
        if (item.children.length > 0) li.appendChild(buildTocListEl(item.children));
        ol.appendChild(li);
      }
      return ol;
    }

    function isSlotFilled(slot) {
      return Boolean(slot.children?.length || String(slot.textContent || '').trim());
    }

    function hideEmptyTocSlots(slots) {
      for (const slot of slots) {
        if (!isSlotFilled(slot)) slot.setAttribute('hidden', '');
      }
    }

    function enhanceLocalHeadingsAndToc() {
      const tocSlots = Array.from(document.querySelectorAll?.('[data-gutendocs="toc"]') ?? []);
      if (
        tocSlots.length === 0 &&
        (hasClassName(document.body, 'search') ||
          hasClassName(document.body, 'archive') ||
          document.querySelector('.gd-layout--archive, .gd-archive-list'))
      ) {
        return;
      }

      const contentRoot = findLocalContentRoot();
      if (!contentRoot?.querySelectorAll) {
        hideEmptyTocSlots(tocSlots);
        return;
      }

      const headingRecords = [];
      for (const hNode of contentRoot.querySelectorAll('h2, h3, h4')) {
        const text = getHeadingText(hNode).replace(/\\s+/g, ' ').trim();
        if (!text) continue;
        headingRecords.push({
          node: hNode,
          level: Number(String(hNode.tagName || '').slice(1)),
          text,
          explicitId: String(hNode.getAttribute('id') || '').trim(),
        });
      }

      if (headingRecords.length === 0) {
        hideEmptyTocSlots(tocSlots);
        return;
      }

      const headingSet = new Set(headingRecords.map((r) => r.node));
      const usedIds = new Set();
      for (const node of document.querySelectorAll?.('[id], a[name]') ?? []) {
        if (headingSet.has(node)) continue;
        const existingId = String(node.getAttribute('id') || '').trim();
        if (existingId) usedIds.add(existingId);
        if (String(node.tagName || '').toUpperCase() === 'A') {
          const existingName = String(node.getAttribute('name') || '').trim();
          if (existingName) usedIds.add(existingName);
        }
      }

      const resolvedIds = resolveHeadingIds(headingRecords, usedIds);
      const shouldAppendAnchors = hasClassName(contentRoot, 'gd-heading-anchors');
      const newlyAssignedById = Object.create(null);
      const rootTree = { level: 1, children: [] };
      const stack = [rootTree];

      for (let i = 0; i < headingRecords.length; i += 1) {
        const rec = headingRecords[i];
        const nextId = resolvedIds[i];
        if (rec.explicitId !== nextId) {
          rec.node.setAttribute('id', nextId);
          newlyAssignedById[nextId] = rec.node;
        }
        if (shouldAppendAnchors && !isInsideAnchor(rec.node) && !rec.node.querySelector?.('.gd-heading-anchor')) {
          rec.node.appendChild(makeEl('a', {
            class: 'gd-heading-anchor',
            href: '#' + nextId,
            'aria-label': 'Link to ' + rec.text,
            'data-pagefind-ignore': '',
          }));
        }
        const treeNode = { level: rec.level, id: nextId, text: rec.text, children: [] };
        while (stack.length > 1 && stack[stack.length - 1].level >= treeNode.level) stack.pop();
        stack[stack.length - 1].children.push(treeNode);
        stack.push(treeNode);
      }

      for (const slot of tocSlots) {
        if (isSlotFilled(slot)) continue;
        slot.appendChild(makeEl('p', { class: 'gd-toc-title' }, 'On this page'));
        slot.appendChild(buildTocListEl(rootTree.children));
        slot.removeAttribute('hidden');
      }

      const rawHash = (typeof window !== 'undefined' && window.location?.hash) || '';
      if (rawHash.length > 1 && rawHash[0] === '#') {
        let targetId = rawHash.slice(1);
        try {
          targetId = decodeURIComponent(targetId);
        } catch {
          // Keep raw fragment if percent decoding fails
        }
        const targetHeading = newlyAssignedById[targetId];
        if (targetHeading?.scrollIntoView) {
          try {
            targetHeading.scrollIntoView({ behavior: 'instant', block: 'start' });
          } catch {
            targetHeading.scrollIntoView();
          }
        }
      }
    }

    enhanceLocalHeadingsAndToc();
  }
`;
}

/**
 * Build the self-contained, zero-dependency browser client script for:
 * - Lazy on-demand Pagefind search modal (`Cmd/Ctrl+K`, button trigger, `Escape` close, focus restoration,
 *   safe DOM-only `<mark>` excerpt rendering, and subpath-safe result navigation relative to site root)
 * - Mobile documentation sidebar drawer toggle (`button[data-gutendocs-toggle="sidebar"]`)
 * - Optional edit-mode local-frontend heading IDs, anchors, and ToC hydration (omitted from static builds)
 *
 * @param {{ includeLocalFrontend?: boolean }} [options]
 * @returns {string}
 */
export function buildClientScriptSource({ includeLocalFrontend = true } = {}) {
  const localFlagDecl = includeLocalFrontend
    ? `  const isLocalFrontend = currentScript?.getAttribute?.('data-gutendocs-local-frontend') != null;`
    : '';
  const localEnhancer = includeLocalFrontend ? buildLocalFrontendEnhancerSource() : '';
  const dialogGuard = includeLocalFrontend
    ? '  if (!dialog || (isLocalFrontend && !trigger)) return;'
    : '  if (!dialog) return;';
  const nativeDecl = includeLocalFrontend
    ? `  const submitBtn = dialog.querySelector('.gd-search-submit, button[type="submit"], input[type="submit"]');
  const isNativeSearch = Boolean(input?.form || dialog.querySelector?.('form.gd-search-controls'));`
    : '  const isNativeSearch = false;';
  const tabSubmitLine = includeLocalFrontend
    ? '      if (isNativeSearch && submitBtn) tabbable.push(submitBtn);'
    : '';
  const pagefindGuard = includeLocalFrontend
    ? '  if (!isLocalFrontend && !isNativeSearch && input && resultsContainer) {'
    : '  if (input && resultsContainer) {';

  return `(function () {
  'use strict';

  const currentScript = document.currentScript;
  const rootRel = currentScript?.getAttribute?.('data-gutendocs-root') || './';
${localFlagDecl}

  function getSiteRootUrl() {
    return new URL(rootRel, window.location.href);
  }

  function resolveSearchResultUrl(resultUrl) {
    const siteRootUrl = getSiteRootUrl();
    const rootPath = siteRootUrl.pathname.endsWith('/') ? siteRootUrl.pathname : siteRootUrl.pathname + '/';
    const raw = String(resultUrl || '').trim();
    if (!raw || raw === '/' || raw === '/index.html' || raw === 'index.html') return siteRootUrl.href;
    const stripped = raw.replace(/[\\x00-\\x20]/g, '');
    if (/^[a-z][a-z0-9+.-]*:/i.test(stripped) || stripped.startsWith('//')) return siteRootUrl.href;
    let rel = rootPath !== '/' && raw.startsWith(rootPath) ? raw.slice(rootPath.length) : raw;
    rel = rel.replace(/^\\/+/, '').replace(/(^|\\/)index\\.html(?=($|[?#]))/, '$1');
    let resolved;
    try {
      resolved = new URL(rel || './', siteRootUrl);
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

  function makeEl(tag, attrs, text, ns) {
    const node = ns && typeof document.createElementNS === 'function'
      ? document.createElementNS(ns, tag)
      : document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (!ns && (k === 'class' || k === 'id' || k === 'type')) {
          node[k === 'class' ? 'className' : k] = v;
        }
        node.setAttribute?.(k, v);
      }
    }
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function isOpen(d) {
    return Boolean(d && (d.open || d.hasAttribute?.('open')));
  }

  function isOutsideClick(d, event) {
    if (event.target !== d || typeof d.getBoundingClientRect !== 'function') return false;
    const rect = d.getBoundingClientRect();
    return (
      event.clientX < rect.left ||
      event.clientX >= rect.right ||
      event.clientY < rect.top ||
      event.clientY >= rect.bottom
    );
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
    const text = String(rawExcerpt || '');
    const tokenRe = /<mark>([\\s\\S]*?)<\\/mark>/gi;
    let lastIndex = 0;
    let match;
    while ((match = tokenRe.exec(text)) !== null) {
      if (match.index > lastIndex) {
        const plain = decodeBasicEntities(text.slice(lastIndex, match.index).replace(/<[^>]*>/g, ''));
        if (plain) container.appendChild(document.createTextNode(plain));
      }
      container.appendChild(makeEl('mark', null, decodeBasicEntities(match[1].replace(/<[^>]*>/g, ''))));
      lastIndex = tokenRe.lastIndex;
    }
    if (lastIndex < text.length) {
      const tail = decodeBasicEntities(text.slice(lastIndex).replace(/<[^>]*>/g, ''));
      if (tail) container.appendChild(document.createTextNode(tail));
    }
  }

  function isNodeInside(container, node) {
    if (!container || !node) return false;
    if (typeof container.contains === 'function') return container.contains(node);
    for (let cursor = node; cursor; cursor = cursor.parentNode) {
      if (cursor === container) return true;
    }
    return false;
  }

  function createNavChevronSvg() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = makeEl('svg', { class: 'gd-nav-chevron', width: '16', height: '16', viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' }, undefined, ns);
    svg.appendChild(makeEl('path', { d: 'M6 3.5L10.5 8L6 12.5', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, undefined, ns));
    return svg;
  }

  // Theme switcher (scoped to pages rendering this theme's switcher)
  function initThemeSwitcher() {
    const switcher = document.querySelector?.('[data-gd-theme-switcher]') ?? null;
    const select = switcher?.querySelector?.('[data-gd-theme-select]') ?? null;
    if (!switcher || !select || select.getAttribute?.('data-gd-theme-bound') === 'true') return;

    const THEME_KEY = 'gutendocs.theme';
    const root = document.documentElement;
    if (root?.getAttribute?.('data-gd-js') !== '1') root?.setAttribute?.('data-gd-js', '1');

    const normalize = (val) => (val === 'light' || val === 'dark' ? val : 'system');

    function applyTheme(rawValue, persist) {
      const mode = normalize(rawValue);
      const nextAttr = mode === 'system' ? null : mode;
      if (root && root.getAttribute?.('data-gd-theme') !== nextAttr) {
        if (nextAttr) root.setAttribute('data-gd-theme', nextAttr);
        else root.removeAttribute('data-gd-theme');
      }
      if (select.value !== mode) select.value = mode;
      if (persist) {
        try {
          if (nextAttr) window.localStorage?.setItem(THEME_KEY, nextAttr);
          else window.localStorage?.removeItem(THEME_KEY);
        } catch {
          // Blocked storage still allows changes on the current page
        }
      }
    }

    let initialTheme = root?.getAttribute?.('data-gd-theme');
    if (initialTheme !== 'light' && initialTheme !== 'dark') {
      try {
        initialTheme = window.localStorage?.getItem?.(THEME_KEY) ?? null;
      } catch {
        initialTheme = null;
      }
    }
    applyTheme(initialTheme, false);
    select.setAttribute?.('data-gd-theme-bound', 'true');
    switcher.setAttribute?.('data-gd-ready', 'true');

    select.addEventListener('change', () => applyTheme(select.value, true));
  }

  initThemeSwitcher();

  // WAI disclosure collapsible nested sidebar sections (enhance once before mobile drawer moves #gd-sidebar)
  function enhanceSidebarNavigation(sidebarRoot) {
    if (!sidebarRoot) return;
    const nav = sidebarRoot.querySelector?.('.gd-sidebar-nav')
      ?? (String(sidebarRoot.tagName || '').toUpperCase() === 'NAV' ? sidebarRoot : null);
    if (!nav || nav.getAttribute?.('data-gd-disclosure') === 'ready') return;

    const assignedSubmenuIds = new Set();
    let submenuSeq = 0;
    function allocateSubmenuId(submenu) {
      const existing = String(submenu.getAttribute?.('id') || submenu.id || '').trim();
      if (existing && !assignedSubmenuIds.has(existing)) {
        assignedSubmenuIds.add(existing);
        return existing;
      }
      let candidate = '';
      do {
        submenuSeq += 1;
        candidate = 'gd-nav-submenu-' + submenuSeq;
      } while (assignedSubmenuIds.has(candidate) || document.getElementById?.(candidate));
      assignedSubmenuIds.add(candidate);
      submenu.id = candidate;
      submenu.setAttribute?.('id', candidate);
      return candidate;
    }

    function setGroupExpanded(btn, submenu, expanded) {
      btn.setAttribute('aria-expanded', String(expanded));
      submenu.hidden = !expanded;
    }

    const groups = [];
    for (const li of nav.querySelectorAll?.('li') ?? []) {
      const children = Array.from(li.children || []);
      const submenu = children.find((c) => c.tagName === 'UL') ?? null;
      if (!submenu) continue;

      const link = children.find((c) => c.tagName === 'A' && (c.href || c.hasAttribute?.('href'))) ?? null;
      const nativeBtn = children.find((c) => c.tagName === 'BUTTON') ?? null;

      for (const child of children) {
        if (child.tagName === 'SPAN' && child.classList?.contains?.('wp-block-navigation__submenu-icon')) {
          child.remove?.();
        }
      }

      li.classList?.remove('open-on-hover-click', 'open-on-click');
      for (const attr of Array.from(li.attributes || [])) {
        if (attr.name?.startsWith('data-wp-')) li.removeAttribute?.(attr.name);
      }
      li.classList?.add('gd-nav-has-children');
      submenu.classList?.add('gd-nav-submenu');

      const btn = makeEl('button', {
        type: 'button',
        class: link ? 'gd-nav-toggle' : 'gd-nav-toggle gd-nav-toggle--full',
        'aria-controls': allocateSubmenuId(submenu),
      });

      if (link) {
        link.classList?.add('gd-nav-link');
        const pageTitle = String(link.textContent || '').replace(/\\s+/g, ' ').trim();
        btn.setAttribute('aria-label', pageTitle ? 'Subpages of ' + pageTitle : 'Subpages');
      } else {
        const childNodes = nativeBtn ? [] : Array.from(li.childNodes || li.children || []);
        const subIdx = childNodes.indexOf(submenu);
        const leadingNodes = subIdx > 0 ? childNodes.slice(0, subIdx) : [];
        const labelSource = nativeBtn
          ? nativeBtn.textContent
          : leadingNodes.map((n) => String(n.textContent ?? n.nodeValue ?? '')).join(' ');
        const labelText = String(labelSource || '').replace(/\\s+/g, ' ').trim() || 'Section';
        btn.appendChild(makeEl('span', { class: 'gd-nav-label' }, labelText));
        for (const node of leadingNodes) node.parentNode?.removeChild?.(node);
      }

      btn.appendChild(createNavChevronSvg());
      li.insertBefore(btn, submenu);
      nativeBtn?.remove?.();
      groups.push({ li, btn, submenu });
    }

    if (groups.length === 0) {
      nav.setAttribute?.('data-gd-disclosure', 'ready');
      return;
    }

    const currentLink = nav.querySelector?.('a[aria-current="page"]') ?? null;
    const expandedLis = new Set();
    for (let cursor = currentLink?.parentNode; cursor && cursor !== nav; cursor = cursor.parentNode) {
      if (cursor.tagName === 'LI') expandedLis.add(cursor);
    }

    for (const { li, btn, submenu } of groups) {
      setGroupExpanded(btn, submenu, expandedLis.has(li));
      btn.addEventListener('click', (event) => {
        event?.stopPropagation?.();
        setGroupExpanded(btn, submenu, btn.getAttribute('aria-expanded') !== 'true');
      });
    }

    nav.setAttribute?.('data-gd-disclosure', 'ready');
  }

  const scrollableRegions = Array.from(document.querySelectorAll?.('.gd-prose .wp-block-table, .gd-prose pre') ?? []);
  if (scrollableRegions.length > 0) {
    function syncScrollableRegions() {
      const updates = [];
      for (const el of scrollableRegions) {
        const isManaged = el.getAttribute?.('data-gd-scrollable') === 'true';
        if (!isManaged && el.hasAttribute?.('tabindex')) continue;
        const { scrollWidth, clientWidth } = el;
        const overflows = typeof scrollWidth === 'number' && typeof clientWidth === 'number'
          && scrollWidth > clientWidth + 1;
        if (overflows !== isManaged) updates.push([el, overflows]);
      }
      for (const [el, overflows] of updates) {
        if (overflows) {
          el.setAttribute?.('tabindex', '0');
          el.setAttribute?.('data-gd-scrollable', 'true');
        } else {
          el.removeAttribute?.('tabindex');
          el.removeAttribute?.('data-gd-scrollable');
        }
      }
    }

    syncScrollableRegions();
    if (typeof window !== 'undefined') {
      let resizeRaf = 0;
      window.addEventListener?.('resize', () => {
        if (resizeRaf) return;
        const schedule = typeof window.requestAnimationFrame === 'function'
          ? window.requestAnimationFrame
          : (cb) => { cb(); return 0; };
        resizeRaf = schedule(() => {
          resizeRaf = 0;
          syncScrollableRegions();
        });
      });
    }
  }

  const triggers = Array.from(document.querySelectorAll?.('[data-gutendocs-search-trigger]') ?? []);
  const trigger = triggers[0] || document.querySelector('[data-gutendocs-search-trigger]');
  if (trigger && !triggers.includes(trigger)) triggers.unshift(trigger);
  const dialog = document.querySelector('[data-gutendocs-search-modal]');
  let closeSearchModal = null;

  // Mobile sidebar drawer progressive enhancement (< 60rem native <dialog>)
  const sidebarToggle = document.querySelector('[data-gutendocs-toggle="sidebar"]');
  const sidebarEl = document.getElementById('gd-sidebar');
  enhanceSidebarNavigation(sidebarEl);
  const desktopMql = typeof window !== 'undefined' ? window.matchMedia?.('(min-width: 60rem)') ?? null : null;
  let sidebarDialog = null;
  let sidebarCloseBtn = null;
  let sidebarOriginalParent = null;
  let sidebarWrapped = false;
  let sidebarOpenedModally = false;
  let sidebarRestoreOnClose = true;

  function isSlotEmpty(container, slotName) {
    if (!container) return true;
    const slotEl = container.querySelector?.('[data-gutendocs="' + slotName + '"]') ?? null;
    if (!slotEl) return false;
    return Boolean(slotEl.hasAttribute?.('hidden')) || !(slotEl.children?.length > 0 || String(slotEl.textContent || '').trim());
  }

  function findLinkInside(container, target) {
    let link = target?.closest?.('a[href]') ?? null;
    if (!link) {
      for (let cursor = target; cursor && cursor !== container; cursor = cursor.parentNode) {
        if (String(cursor.tagName || '').toUpperCase() === 'A' && (cursor.href || cursor.hasAttribute?.('href'))) {
          link = cursor;
          break;
        }
      }
    }
    return link && isNodeInside(container, link) ? link : null;
  }

  function insertNode(parent, node, ref) {
    if (!parent) return;
    if (typeof parent.insertBefore === 'function') parent.insertBefore(node, ref ?? null);
    else parent.appendChild?.(node);
  }

  function onMediaChange(mql, handler) {
    if (!mql) return;
    if (typeof mql.addEventListener === 'function') mql.addEventListener('change', handler);
    else mql.addListener?.(handler);
  }

  const isDesktopViewport = () => Boolean(desktopMql?.matches);
  const isSidebarDrawerOpen = () =>
    Boolean((sidebarDialog && sidebarWrapped && isOpen(sidebarDialog)) || sidebarEl?.getAttribute('data-open') === 'true');
  const isSidebarEmpty = () => isSlotEmpty(sidebarEl, 'sidebar');

  function syncSidebarClosedState() {
    sidebarEl?.setAttribute('data-open', 'false');
    sidebarToggle?.setAttribute('aria-expanded', 'false');
  }

  function focusSidebarToggleIfNeeded(shouldRestore) {
    if (shouldRestore && !isDesktopViewport() && sidebarToggle?.isConnected !== false) {
      sidebarToggle?.focus?.();
    }
  }

  function closeSidebarDrawer(options) {
    const shouldRestore = !options || options.restoreFocus !== false;
    if (!isSidebarDrawerOpen()) {
      syncSidebarClosedState();
      return;
    }
    const wasModal = sidebarOpenedModally;
    sidebarOpenedModally = false;
    syncSidebarClosedState();
    if (sidebarDialog && wasModal && typeof sidebarDialog.close === 'function') {
      sidebarRestoreOnClose = shouldRestore;
      sidebarDialog.close();
    } else {
      sidebarDialog?.removeAttribute?.('open');
      focusSidebarToggleIfNeeded(shouldRestore);
    }
  }

  if (sidebarToggle && sidebarEl) {
    function wrapSidebar() {
      if (sidebarWrapped || isSidebarEmpty()) return;
      if (!sidebarDialog) {
        sidebarDialog = makeEl('dialog', {
          id: 'gd-sidebar-dialog',
          class: 'gd-sidebar-dialog',
          'aria-label': 'Documentation navigation',
        });
        const headerRow = makeEl('div', { class: 'gd-sidebar-dialog-header' });
        headerRow.appendChild(makeEl('span', { class: 'gd-sidebar-dialog-title' }, 'Navigation'));
        sidebarCloseBtn = makeEl('button', {
          type: 'button',
          class: 'gd-sidebar-close',
          'aria-label': 'Close navigation',
        }, 'Close');
        headerRow.appendChild(sidebarCloseBtn);
        sidebarDialog.appendChild(headerRow);

        sidebarCloseBtn.addEventListener('click', () => closeSidebarDrawer({ restoreFocus: true }));
        sidebarDialog.addEventListener('close', () => {
          if (isOpen(sidebarDialog)) return;
          const shouldRestore = sidebarRestoreOnClose;
          sidebarRestoreOnClose = true;
          sidebarOpenedModally = false;
          syncSidebarClosedState();
          focusSidebarToggleIfNeeded(shouldRestore);
        });
        sidebarDialog.addEventListener('cancel', (event) => {
          event.preventDefault();
          closeSidebarDrawer({ restoreFocus: true });
        });
        sidebarDialog.addEventListener('click', (event) => {
          if (isOutsideClick(sidebarDialog, event)) closeSidebarDrawer({ restoreFocus: true });
        });
      }

      const parent = sidebarEl.parentNode;
      if (parent && parent !== sidebarDialog) {
        sidebarOriginalParent = parent;
        insertNode(parent, sidebarDialog, sidebarEl);
      }
      sidebarDialog.appendChild(sidebarEl);
      sidebarWrapped = true;
    }

    function unwrapSidebar() {
      if (!sidebarWrapped || !sidebarDialog) return;
      const parent = sidebarDialog.parentNode;
      if (typeof parent?.insertBefore === 'function') {
        parent.insertBefore(sidebarEl, sidebarDialog);
        parent.removeChild?.(sidebarDialog);
      } else {
        sidebarOriginalParent?.appendChild?.(sidebarEl);
      }
      sidebarWrapped = false;
    }

    function openSidebarDrawer() {
      if (isDesktopViewport() || isSidebarEmpty() || isSidebarDrawerOpen()) return;
      if (isOpen(dialog)) closeSearchModal?.({ restoreFocus: false });
      if (!sidebarWrapped) wrapSidebar();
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
      sidebarCloseBtn?.focus?.();
      sidebarEl.querySelector?.('a[aria-current="page"]')?.scrollIntoView?.({ block: 'nearest' });
    }

    function syncSidebarViewport() {
      if (isDesktopViewport()) {
        if (isSidebarDrawerOpen()) closeSidebarDrawer({ restoreFocus: false });
        else syncSidebarClosedState();
        unwrapSidebar();
      } else {
        wrapSidebar();
      }
    }

    sidebarToggle.addEventListener('click', () => {
      if (isSidebarDrawerOpen()) closeSidebarDrawer({ restoreFocus: true });
      else openSidebarDrawer();
    });

    sidebarEl.addEventListener('click', (event) => {
      if (isSidebarDrawerOpen() && findLinkInside(sidebarEl, event.target)) {
        closeSidebarDrawer({ restoreFocus: false });
      }
    });

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && isSidebarDrawerOpen() && !isOpen(dialog)) {
        event.preventDefault();
        closeSidebarDrawer({ restoreFocus: true });
      }
    });

    syncSidebarViewport();
    onMediaChange(desktopMql, syncSidebarViewport);
  }
${localEnhancer}
  // Mobile/tablet inline ToC disclosure (< 72rem directly after article headline)
  const tocToggle = document.querySelector?.('[data-gutendocs-toggle="toc"]') ?? null;
  const tocEl = document.getElementById?.('gd-toc') ?? null;
  if (tocToggle && tocEl) {
    const tocDesktopMql = typeof window !== 'undefined' ? window.matchMedia?.('(min-width: 72rem)') ?? null : null;
    const tocOriginalParent = tocEl.parentNode;
    const tocOriginalNext = tocEl.nextSibling;
    const tocAnchor = tocToggle.closest?.('.gd-article-header') || tocToggle.parentNode;
    let tocRelocated = false;

    const isTocDesktop = () => Boolean(tocDesktopMql?.matches);
    const isTocOpen = () => tocEl.getAttribute?.('data-open') === 'true';
    const setTocOpen = (open) => {
      const next = Boolean(open) && !isTocDesktop() && !isSlotEmpty(tocEl, 'toc');
      tocEl.setAttribute('data-open', String(next));
      tocToggle.setAttribute('aria-expanded', String(next));
    };

    function moveToc(inline) {
      if (inline === tocRelocated) return;
      if (inline) {
        if (!tocAnchor?.parentNode) return;
        insertNode(tocAnchor.parentNode, tocEl, tocAnchor.nextSibling || null);
      } else {
        if (!tocOriginalParent) return;
        insertNode(tocOriginalParent, tocEl, tocOriginalNext?.parentNode === tocOriginalParent ? tocOriginalNext : null);
      }
      tocRelocated = inline;
    }

    function syncTocViewport() {
      setTocOpen(false);
      moveToc(!isTocDesktop());
    }

    tocToggle.addEventListener('click', () => {
      if (isTocDesktop() || isSlotEmpty(tocEl, 'toc')) return;
      moveToc(true);
      setTocOpen(!isTocOpen());
    });
    tocEl.addEventListener('click', (event) => {
      if (!isTocDesktop() && isTocOpen() && findLinkInside(tocEl, event.target)) setTocOpen(false);
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && isTocOpen() && !isOpen(dialog) && !isSidebarDrawerOpen()) {
        event.preventDefault();
        const focusInsideToc = isNodeInside(tocEl, document.activeElement);
        setTocOpen(false);
        if (focusInsideToc) tocToggle.focus?.();
      }
    });

    syncTocViewport();
    onMediaChange(tocDesktopMql, syncTocViewport);
  }

  // On-demand Pagefind search modal
${dialogGuard}

  const input = dialog.querySelector('.gd-search-input');
  const closeBtn = dialog.querySelector('.gd-search-close');
  const resultsContainer = dialog.querySelector('.gd-search-results');
${nativeDecl}
  let pagefindPromise = null;
  let lastFocused = null;
  let lastFallbackFocus = null;
  let openedModally = false;
  let openGeneration = 0;
  let pendingRestoreGen = 0;
  let activeQuerySeq = 0;

  if (typeof navigator !== 'undefined' && !/Mac|iPhone|iPad|iPod/i.test(navigator.platform || '')) {
    for (const trig of triggers) {
      const kbd = trig?.querySelector?.('kbd');
      if (kbd) kbd.textContent = 'Ctrl K';
    }
  }

  function loadPagefind() {
    if (!pagefindPromise) {
      const siteRoot = getSiteRootUrl();
      const basePath = new URL('pagefind/', siteRoot).pathname;
      const entryUrl = new URL('pagefind/pagefind.js', siteRoot).href;
      pagefindPromise = import(entryUrl)
        .then(async (pf) => {
          if (typeof pf.options === 'function') await pf.options({ basePath, baseUrl: siteRoot.pathname });
          if (typeof pf.init === 'function') await pf.init();
          return pf;
        })
        .catch((err) => {
          pagefindPromise = null;
          throw err;
        });
    }
    return pagefindPromise;
  }

  function isFocusableElement(node) {
    if (!node || node.isConnected === false || typeof node.focus !== 'function' || node.disabled) return false;
    if (node.hasAttribute?.('hidden') || node.hasAttribute?.('disabled')) return false;
    if (node.getAttribute?.('aria-hidden') === 'true' || node.getAttribute?.('tabindex') === '-1') return false;
    return true;
  }

  function restoreFocus() {
    const candidates = [lastFocused, lastFallbackFocus, trigger];
    lastFocused = null;
    lastFallbackFocus = null;
    for (const candidate of candidates) {
      if (!isFocusableElement(candidate)) continue;
      candidate.focus();
      if (document.activeElement === candidate) return;
    }
    if (trigger?.isConnected !== false) trigger?.focus?.();
  }

  function clearResults() {
    if (!resultsContainer) return;
    if (input && isNodeInside(resultsContainer, document.activeElement)) input.focus();
    resultsContainer.textContent = '';
  }

  function renderStatus(message) {
    if (!resultsContainer) return;
    clearResults();
    if (message) resultsContainer.appendChild(makeEl('p', { class: 'gd-search-status' }, message));
  }

  function getResultLinks() {
    return resultsContainer ? Array.from(resultsContainer.querySelectorAll('a.gd-search-result-link[href]')) : [];
  }

  function focusDialogTarget(target, isLink) {
    if (typeof target?.focus !== 'function') return;
    target.focus();
    if (isLink) target.scrollIntoView?.({ block: 'nearest' });
  }

  function openSearch(returnTarget, fallbackTarget, skipPreload) {
    if (isOpen(dialog)) return;
    if (isSidebarDrawerOpen()) closeSidebarDrawer({ restoreFocus: false });
    const active = document.activeElement;
    if (typeof returnTarget?.focus === 'function') {
      lastFocused = returnTarget;
      lastFallbackFocus = typeof fallbackTarget?.focus === 'function' ? fallbackTarget : trigger;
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
      input.select?.();
    }
    if (!isNativeSearch && !skipPreload) {
      loadPagefind().catch(() => renderStatus('Search index is unavailable.'));
    }
  }

  function closeSearch(options) {
    if (!isOpen(dialog)) return;
    const shouldRestore = !options || options.restoreFocus !== false;
    const wasModal = openedModally;
    openedModally = false;
    if (!shouldRestore) pendingRestoreGen = 0;
    if (wasModal && typeof dialog.close === 'function') {
      dialog.close();
    } else {
      pendingRestoreGen = 0;
      dialog.removeAttribute('open');
      if (shouldRestore) restoreFocus();
    }
  }
  closeSearchModal = closeSearch;

  for (const trig of triggers) trig?.addEventListener?.('click', () => openSearch());
  closeBtn?.addEventListener('click', () => closeSearch());

  dialog.addEventListener('close', () => {
    if (isOpen(dialog) || pendingRestoreGen === 0) return;
    pendingRestoreGen = 0;
    openedModally = false;
    restoreFocus();
  });
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    closeSearch();
  });
  dialog.addEventListener('click', (event) => {
    if (isOutsideClick(dialog, event)) closeSearch();
  });

  document.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      if (isOpen(dialog)) closeSearch();
      else openSearch();
      return;
    }
    if (!isOpen(dialog)) return;

    if (event.key === 'Escape') {
      event.preventDefault();
      closeSearch();
      return;
    }

    if (event.key === 'Tab' && !event.altKey && !event.ctrlKey && !event.metaKey) {
      const currentLinks = getResultLinks();
      const tabbable = [];
      if (input) tabbable.push(input);
${tabSubmitLine}
      if (closeBtn) tabbable.push(closeBtn);
      for (const link of currentLinks) if (link) tabbable.push(link);
      if (tabbable.length === 0) return;
      event.preventDefault();
      const idx = tabbable.indexOf(document.activeElement);
      const nextIdx = idx === -1
        ? (event.shiftKey ? tabbable.length - 1 : 0)
        : (idx + (event.shiftKey ? -1 : 1) + tabbable.length) % tabbable.length;
      const target = tabbable[nextIdx];
      focusDialogTarget(target, currentLinks.includes(target));
      return;
    }

    if (
      (event.key === 'ArrowDown' || event.key === 'ArrowUp') &&
      !event.isComposing && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
    ) {
      const arrowLinks = getResultLinks();
      if (arrowLinks.length === 0) return;
      const cycle = input ? [input, ...arrowLinks] : arrowLinks;
      const activeIdx = cycle.indexOf(document.activeElement);
      if (activeIdx === -1) return;
      event.preventDefault();
      const target = cycle[(activeIdx + (event.key === 'ArrowDown' ? 1 : -1) + cycle.length) % cycle.length];
      focusDialogTarget(target, arrowLinks.includes(target));
    }
  });

${pagefindGuard}
    function runQuery(immediate) {
      const query = input.value.trim();
      const seq = ++activeQuerySeq;
      if (!query) {
        renderStatus('');
        return;
      }
      if (immediate) clearResults();

      loadPagefind()
        .then(async (pf) => {
          const searchRes = !immediate && typeof pf.debouncedSearch === 'function'
            ? await pf.debouncedSearch(query, {}, 120)
            : await pf.search(query);
          if (seq !== activeQuerySeq || !searchRes) return;

          const topResults = searchRes.results.slice(0, 12);
          if (topResults.length === 0) {
            renderStatus('No matching documentation found.');
            return;
          }

          const items = await Promise.all(topResults.map((r) => r.data()));
          if (seq !== activeQuerySeq) return;

          clearResults();
          for (const item of items) {
            const link = makeEl('a', { class: 'gd-search-result-link' });
            link.href = resolveSearchResultUrl(item.url);
            link.appendChild(makeEl('div', { class: 'gd-search-result-title' }, item.meta?.title || item.url));
            if (item.excerpt) {
              const excerptEl = makeEl('div', { class: 'gd-search-result-excerpt' });
              appendSafeExcerpt(excerptEl, item.excerpt);
              link.appendChild(excerptEl);
            }
            resultsContainer.appendChild(link);
          }
        })
        .catch(() => {
          if (seq === activeQuerySeq) renderStatus('Search failed to load.');
        });
    }

    input.addEventListener('input', () => runQuery(false));

    for (const form of document.querySelectorAll?.('form[data-gutendocs-search-form]') ?? []) {
      form?.addEventListener?.('submit', (event) => {
        event?.preventDefault?.();
        const formInput = form.querySelector?.('.wp-block-search__input')
          || form.querySelector?.('input[type="search"][name="s"]');
        const formButton = form.querySelector?.('.wp-block-search__button')
          || form.querySelector?.('button[type="submit"], input[type="submit"]');
        const typedQuery = typeof formInput?.value === 'string' ? formInput.value : '';
        const active = document.activeElement;
        const submitter = event?.submitter ?? null;
        const returnTarget =
          active && isNodeInside(form, active) && isFocusableElement(active)
            ? active
            : submitter && isFocusableElement(submitter)
              ? submitter
              : formInput || formButton;
        const fallbackTarget = formButton && formButton !== returnTarget ? formButton : trigger;

        input.value = typedQuery;
        if (!isOpen(dialog)) openSearch(returnTarget, fallbackTarget, Boolean(typedQuery.trim()));
        else input.focus?.();
        runQuery(true);
      });
    }
  }
})();
`;
}

/**
 * Emit the content-addressed client JS bundle into staging `assets/`.
 * Static production builds omit edit-only local-frontend ToC/heading code by default;
 * pass `{ localFrontend: true }` in edit mode.
 *
 * @param {string} stagingDir
 * @param {{ localFrontend?: boolean }} [options]
 * @returns {{ relPath: string, size: number }}
 */
export function emitClientScript(stagingDir, { localFrontend = false } = {}) {
  const source = buildClientScriptSource({ includeLocalFrontend: Boolean(localFrontend) });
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
    for (let cursor = pre.parentNode; cursor; cursor = cursor.parentNode) {
      if (hasAttr(cursor, 'data-gd-code')) {
        inEnhancedCode = true;
        break;
      }
      if (hasClass(cursor, 'gd-prose')) inProse = true;
    }
    if (!inProse || inEnhancedCode) continue;

    const directCode = (pre.childNodes ?? []).find((child) => child.tagName === 'code');
    if (directCode && getTextContent(directCode).trim().length > 0) return true;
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
 * @param {{ outputRelPath: string, ensureScript: () => string }} options
 * @returns {boolean} true if a `<script defer>` tag was appended
 */
export function attachPlainCodeCopyScript(document, { outputRelPath, ensureScript }) {
  if (!hasOptedInPlainCodeBlock(document)) return false;

  const existingScripts = findElements(document, (node) => node.tagName === 'script');
  if (existingScripts.some((el) => getAttr(el, 'id') === 'gutendocs-code-view-script-js')) {
    return false;
  }

  const scriptRel = ensureScript();
  const scriptHref = relativeFileHref(outputRelPath, scriptRel);
  const scriptBase = path.posix.basename(scriptRel);

  for (const scriptEl of existingScripts) {
    const rawSrc = (getAttr(scriptEl, 'src') ?? '').split(/[?#]/)[0].trim();
    if (rawSrc && (rawSrc === scriptHref || rawSrc === scriptBase || rawSrc.endsWith(`/${scriptBase}`))) {
      return false;
    }
  }

  const htmlEl = document.childNodes?.find((n) => n.tagName === 'html') ?? null;
  const bodyEl = htmlEl?.childNodes?.find((n) => n.tagName === 'body') ?? null;
  appendHtmlFragment(
    bodyEl ?? htmlEl ?? document,
    `\n<script defer src="${escapeAttr(scriptHref)}"></script>\n`,
  );
  return true;
}
