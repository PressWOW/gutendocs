import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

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

  // Mobile sidebar drawer toggle
  var sidebarToggle = document.querySelector('[data-gutendocs-toggle="sidebar"]');
  var sidebarEl = document.getElementById('gd-sidebar');
  if (sidebarToggle && sidebarEl) {
    function setSidebarOpen(open) {
      sidebarEl.setAttribute('data-open', open ? 'true' : 'false');
      sidebarToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
    sidebarToggle.addEventListener('click', function () {
      var isOpen = sidebarEl.getAttribute('data-open') === 'true';
      setSidebarOpen(!isOpen);
    });
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && sidebarEl.getAttribute('data-open') === 'true') {
        setSidebarOpen(false);
        sidebarToggle.focus();
      }
    });
  }

  // On-demand Pagefind search modal
  var trigger = document.querySelector('[data-gutendocs-search-trigger]');
  var dialog = document.querySelector('[data-gutendocs-search-modal]');
  if (!trigger || !dialog) {
    return;
  }

  var input = dialog.querySelector('.gd-search-input');
  var resultsContainer = dialog.querySelector('.gd-search-results');
  var pagefindPromise = null;
  var lastFocused = null;
  var activeQuerySeq = 0;

  // Adapt shortcut label for non-Apple platforms
  var kbd = trigger.querySelector('kbd');
  if (kbd && typeof navigator !== 'undefined' && !/Mac|iPhone|iPad|iPod/i.test(navigator.platform || '')) {
    kbd.textContent = 'Ctrl K';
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

  function restoreFocus() {
    var target = lastFocused && typeof lastFocused.focus === 'function' ? lastFocused : trigger;
    lastFocused = null;
    if (target && typeof target.focus === 'function') {
      target.focus();
    }
  }

  function isDialogOpen() {
    return Boolean(dialog.open || dialog.hasAttribute('open'));
  }

  function openSearch() {
    if (isDialogOpen()) return;
    lastFocused = document.activeElement && typeof document.activeElement.focus === 'function' ? document.activeElement : trigger;
    if (typeof dialog.showModal === 'function') {
      dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
    if (input) {
      input.focus();
      if (typeof input.select === 'function') input.select();
    }
    loadPagefind().catch(function () {
      if (resultsContainer) {
        resultsContainer.textContent = 'Search index is unavailable.';
      }
    });
  }

  function closeSearch() {
    if (!isDialogOpen()) return;
    if (typeof dialog.close === 'function') {
      dialog.close();
    } else {
      dialog.removeAttribute('open');
      restoreFocus();
    }
  }

  trigger.addEventListener('click', openSearch);

  dialog.addEventListener('close', function () {
    restoreFocus();
  });

  dialog.addEventListener('cancel', function (event) {
    event.preventDefault();
    closeSearch();
  });

  dialog.addEventListener('click', function (event) {
    if (event.target === dialog) {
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
    if (event.key === 'Escape' && isDialogOpen()) {
      event.preventDefault();
      closeSearch();
    }
  });

  function renderStatus(message) {
    if (!resultsContainer) return;
    resultsContainer.textContent = '';
    if (!message) return;
    var p = document.createElement('p');
    p.className = 'gd-search-status';
    p.textContent = message;
    resultsContainer.appendChild(p);
  }

  if (input && resultsContainer) {
    input.addEventListener('input', function () {
      var query = input.value.trim();
      var seq = ++activeQuerySeq;
      if (!query) {
        renderStatus('');
        return;
      }

      loadPagefind()
        .then(async function (pf) {
          var searchRes =
            typeof pf.debouncedSearch === 'function'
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

          resultsContainer.textContent = '';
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
    });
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
