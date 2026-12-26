/* global wp, gutendocsListSyncState */
(function () {
  'use strict';

  if (typeof wp === 'undefined' || !wp.apiFetch || typeof gutendocsListSyncState === 'undefined') {
    return;
  }

  var postType = String(gutendocsListSyncState.postType || 'page');
  var currentDigest = String(gutendocsListSyncState.initialDigest || '');
  var baseIntervalMs = Math.max(1000, Number(gutendocsListSyncState.pollInterval) || 2000);
  var pollTimer = null;
  var inFlight = false;
  var submitting = false;
  var unloading = false;
  var paused = false;
  var needsRefresh = false;
  var pendingDigest = null;
  var version = 0;
  var isInternalSwap = false;
  var quickEditWasOpen = false;
  var refreshListeners = [];

  var postsForm = document.getElementById('posts-filter');
  if (postsForm) {
    postsForm.addEventListener('submit', function () {
      submitting = true;
    });
  }

  function insertNoticeElement(notice) {
    var anchor = document.querySelector('.wrap .wp-header-end') || document.querySelector('.wrap h1');
    if (anchor && anchor.parentNode) {
      anchor.parentNode.insertBefore(notice, anchor.nextSibling);
      return;
    }
    var table = document.querySelector('.wp-list-table');
    if (table && table.parentNode) {
      table.parentNode.insertBefore(notice, table);
    }
  }

  function clearNotice(selector) {
    var existing = document.querySelector(selector);
    if (existing && existing.parentNode) {
      existing.parentNode.removeChild(existing);
    }
  }

  function showNotice(message, opts) {
    var options = opts || {};
    var className = String(options.className || 'gutendocs-list-notice');
    clearNotice('.' + className);

    var notice = document.createElement('div');
    notice.className = 'notice notice-error is-dismissible ' + className;
    notice.setAttribute('role', 'alert');
    notice.setAttribute('aria-live', 'assertive');
    if (options.dataAttr) {
      notice.setAttribute(options.dataAttr, '1');
    }

    var p = document.createElement('p');
    p.textContent = String(message || 'An error occurred.');
    notice.appendChild(p);

    var dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.className = 'notice-dismiss';
    var sr = document.createElement('span');
    sr.className = 'screen-reader-text';
    sr.textContent = String(options.dismissLabel || 'Dismiss this notice.');
    dismissBtn.appendChild(sr);
    dismissBtn.addEventListener('click', function () {
      if (notice.parentNode) notice.parentNode.removeChild(notice);
    });
    notice.appendChild(dismissBtn);

    insertNoticeElement(notice);
    return notice;
  }

  function notifyRefresh(detail) {
    var payload = {
      postType: postType,
      digest: currentDigest,
      source: detail && detail.source ? detail.source : 'refresh',
    };
    for (var i = 0; i < refreshListeners.length; i += 1) {
      try {
        refreshListeners[i](payload);
      } catch (_) {
        // Keep other listeners running
      }
    }
    try {
      document.dispatchEvent(new CustomEvent('gutendocs:list-refreshed', { detail: payload }));
    } catch (_) {
      // Ignore if CustomEvent is unavailable in a minimal test environment
    }
  }

  function syncQuickEditBaseHash(inlineEditorRow) {
    if (!inlineEditorRow || !inlineEditorRow.id) return;
    var match = /^edit-(\d+)$/.exec(inlineEditorRow.id);
    if (!match) return;
    var hashEl = document.querySelector('#inline_' + match[1] + ' .gutendocs_base_hash');
    var baseHash = hashEl ? String(hashEl.textContent || '').trim() : '';

    var input = inlineEditorRow.querySelector('input[name="gutendocs_base_hash"]');
    if (!input) {
      input = document.createElement('input');
      input.type = 'hidden';
      input.name = 'gutendocs_base_hash';
      var submitCell = inlineEditorRow.querySelector('.submit') || inlineEditorRow.querySelector('td');
      if (submitCell) submitCell.appendChild(input);
    }
    if (input) input.value = baseHash;

    var errNotice = inlineEditorRow.querySelector('.notice-error');
    if (errNotice && !errNotice.getAttribute('role')) {
      errNotice.setAttribute('role', 'alert');
    }
  }

  function wrapInlineEditPost() {
    if (!window.inlineEditPost || typeof window.inlineEditPost.edit !== 'function' || window.inlineEditPost._gutendocsWrapped) {
      return;
    }
    var origEdit = window.inlineEditPost.edit;
    window.inlineEditPost.edit = function () {
      var res = origEdit.apply(this, arguments);
      var editorRow = document.querySelector('#the-list tr.inline-editor');
      if (editorRow) syncQuickEditBaseHash(editorRow);
      return res;
    };
    window.inlineEditPost._gutendocsWrapped = true;
  }

  function observeQuickEditLifecycle() {
    var tbody = document.getElementById('the-list');
    if (!tbody || typeof MutationObserver === 'undefined') return;
    var observer = new MutationObserver(function () {
      if (isInternalSwap) return;
      var editorRow = tbody.querySelector('tr.inline-editor');
      if (editorRow) {
        quickEditWasOpen = true;
        syncQuickEditBaseHash(editorRow);
        return;
      }
      if (quickEditWasOpen) {
        quickEditWasOpen = false;
        notifyRefresh({ source: 'inline-edit' });
        if (!paused && !unloading && !isHidden()) {
          if (inFlight) {
            needsRefresh = true;
          } else {
            clearTimer();
            pollList();
          }
        }
      }
    });
    observer.observe(tbody, { childList: true });
  }

  function isInlineOrBulkEditActive() {
    if (submitting) return true;
    if (document.querySelector('#the-list tr.inline-editor')) return true;
    var bulk = document.getElementById('bulk-edit');
    return Boolean(bulk && bulk.style.display !== 'none' && bulk.offsetParent !== null);
  }

  function isUserEditingList() {
    if (isInlineOrBulkEditActive()) return true;
    var active = document.activeElement;
    if (active && postsForm && postsForm.contains(active)) {
      var tag = (active.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
        var type = (active.type || '').toLowerCase();
        if (type !== 'checkbox' && type !== 'button' && type !== 'submit') return true;
      }
    }
    return false;
  }

  function renderDiagnosticsNotice(diagnostics) {
    var list = Array.isArray(diagnostics) ? diagnostics : [];
    var existing = document.querySelector('.gutendocs-list-diagnostics-notice');
    if (list.length === 0) {
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
      return;
    }
    if (!existing) {
      existing = document.createElement('div');
      existing.className = 'notice notice-error gutendocs-list-diagnostics-notice';
      existing.setAttribute('data-gutendocs-diagnostics', '1');
      insertNoticeElement(existing);
    }
    existing.textContent = '';
    var p = document.createElement('p');
    var strong = document.createElement('strong');
    strong.textContent = 'Markdown validation errors on disk (fix these files to publish or edit updates):';
    p.appendChild(strong);
    existing.appendChild(p);
    var ul = document.createElement('ul');
    ul.style.listStyle = 'disc';
    ul.style.marginLeft = '1.5em';
    for (var i = 0; i < list.length; i += 1) {
      var d = list[i];
      if (!d || typeof d !== 'object') continue;
      var li = document.createElement('li');
      var code = document.createElement('code');
      code.textContent = String(d.relativeFile || d.file || '') + ':' + String(d.line || 1) + ':' + String(d.column || 1);
      li.appendChild(code);
      li.appendChild(document.createTextNode(' - ' + String(d.message || 'Validation error.')));
      ul.appendChild(li);
    }
    existing.appendChild(ul);
  }

  // Workflow 5: Fetch current filtered list URL, parse inert HTML, and swap native table/views/counts/pagination in place.
  async function refreshListInPlace(targetDigest, opts) {
    var allowWhilePaused = Boolean(opts && opts.allowWhilePaused);
    var skipFocusRestore = Boolean(opts && opts.skipFocusRestore);
    var isBlocked = allowWhilePaused ? isInlineOrBulkEditActive : isUserEditingList;

    function deferRefresh() {
      needsRefresh = true;
      if (!paused && !allowWhilePaused && typeof targetDigest === 'string' && targetDigest) {
        pendingDigest = targetDigest;
      }
      return false;
    }

    if (unloading || (!allowWhilePaused && paused) || isBlocked()) {
      return deferRefresh();
    }

    var myVersion = ++version;
    var response;
    try {
      response = await window.fetch(window.location.href, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
      });
    } catch (_) {
      return deferRefresh();
    }

    if (!response.ok || unloading || myVersion !== version || (!allowWhilePaused && paused) || isBlocked()) {
      return deferRefresh();
    }

    var html;
    try {
      html = await response.text();
    } catch (_) {
      return deferRefresh();
    }

    if (unloading || myVersion !== version || (!allowWhilePaused && paused) || isBlocked()) {
      return deferRefresh();
    }

    var doc = new DOMParser().parseFromString(html, 'text/html');
    var nextTbody = doc.getElementById('the-list');
    var curTbody = document.getElementById('the-list');
    if (!nextTbody || !curTbody) return false;

    // Preserve selected surviving checkbox IDs, focus, and scroll position
    var selectedIds = {};
    var checked = curTbody.querySelectorAll('input[name="post[]"]:checked');
    for (var i = 0; i < checked.length; i += 1) {
      selectedIds[String(checked[i].value)] = true;
    }
    var scrollX = window.scrollX;
    var scrollY = window.scrollY;
    var activeId = !skipFocusRestore && document.activeElement && document.activeElement.id ? document.activeElement.id : null;

    // Preserve the existing #the-list element so WordPress core's delegated handlers (Quick Edit, etc.) stay attached
    var frag = document.createDocumentFragment();
    for (var k = 0; k < nextTbody.childNodes.length; k += 1) {
      frag.appendChild(document.importNode(nextTbody.childNodes[k], true));
    }
    isInternalSwap = true;
    try {
      curTbody.replaceChildren(frag);
    } finally {
      isInternalSwap = false;
    }

    var nextBoxes = curTbody.querySelectorAll('input[name="post[]"]');
    for (var j = 0; j < nextBoxes.length; j += 1) {
      if (selectedIds[String(nextBoxes[j].value)]) {
        nextBoxes[j].checked = true;
      }
    }

    var selectors = ['.subsubsub', '.tablenav.top .tablenav-pages', '.tablenav.bottom .tablenav-pages'];
    for (var s = 0; s < selectors.length; s += 1) {
      var curEl = document.querySelector(selectors[s]);
      var nextEl = doc.querySelector(selectors[s]);
      if (curEl && nextEl && curEl.parentNode) {
        curEl.parentNode.replaceChild(document.importNode(nextEl, true), curEl);
      }
    }

    if (typeof targetDigest === 'string' && targetDigest) {
      currentDigest = targetDigest;
    }
    needsRefresh = false;
    pendingDigest = null;

    notifyRefresh({ source: 'refresh' });

    if (activeId) {
      var restored = document.getElementById(activeId);
      if (restored && typeof restored.focus === 'function') restored.focus({ preventScroll: true });
    }
    window.scrollTo(scrollX, scrollY);

    return true;
  }

  function isHidden() {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden';
  }

  function clearTimer() {
    if (pollTimer !== null) {
      window.clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function scheduleNext(ms) {
    clearTimer();
    if (unloading || isHidden() || paused) {
      return;
    }
    var interval = Math.max(250, ms || baseIntervalMs);
    pollTimer = window.setTimeout(function () {
      pollTimer = null;
      pollList();
    }, interval);
  }

  async function pollList(opts) {
    var force = Boolean(opts && opts.force);
    var allowWhilePaused = Boolean(opts && opts.allowWhilePaused);
    var skipFocusRestore = Boolean(opts && opts.skipFocusRestore);

    if (unloading || (!force && isHidden())) {
      if (isHidden()) clearTimer();
      return false;
    }
    if (!allowWhilePaused && paused) {
      needsRefresh = true;
      clearTimer();
      return false;
    }
    if (inFlight && !force) {
      return false;
    }
    if (!force && !allowWhilePaused && needsRefresh && isUserEditingList()) {
      scheduleNext(baseIntervalMs);
      return false;
    }

    inFlight = true;
    try {
      if (!force && !allowWhilePaused && needsRefresh && pendingDigest && !isUserEditingList()) {
        await refreshListInPlace(pendingDigest, { skipFocusRestore: skipFocusRestore });
        if (unloading || paused) {
          if (paused) needsRefresh = true;
          return false;
        }
      }

      var myVersion = version;
      var nextDigest = currentDigest;
      try {
        var res = await wp.apiFetch({
          path: '/gutendocs/v1/list/' + encodeURIComponent(postType),
          method: 'GET',
        });
        if (unloading || (!allowWhilePaused && (paused || myVersion !== version))) {
          if (paused) needsRefresh = true;
          return false;
        }
        if (res && typeof res === 'object') {
          if (Array.isArray(res.diagnostics)) renderDiagnosticsNotice(res.diagnostics);
          if (res.status === 'ok' && typeof res.digest === 'string' && res.digest) {
            nextDigest = res.digest;
          }
        }
      } catch (_) {
        if (!force && !(needsRefresh && !isUserEditingList())) return false;
        if (pendingDigest) nextDigest = pendingDigest;
      }

      if (force || needsRefresh || (nextDigest && nextDigest !== currentDigest)) {
        return await refreshListInPlace(nextDigest, {
          allowWhilePaused: allowWhilePaused,
          skipFocusRestore: skipFocusRestore,
        });
      }
      return true;
    } finally {
      inFlight = false;
      if (!unloading && !isHidden() && !paused) {
        scheduleNext(needsRefresh && !isUserEditingList() ? 300 : baseIntervalMs);
      }
    }
  }

  function beginReorder() {
    paused = true;
    version += 1;
    pendingDigest = null;
    clearTimer();
  }

  async function endReorder(digestOrNull, opts) {
    var forceRefresh = Boolean(opts && opts.forceRefresh);
    var skipFocusRestore = Boolean(opts && opts.skipFocusRestore);

    if (typeof digestOrNull === 'string' && digestOrNull.length > 0) {
      var ok = false;
      try {
        ok = await refreshListInPlace(digestOrNull, {
          allowWhilePaused: true,
          skipFocusRestore: skipFocusRestore,
        });
      } finally {
        paused = false;
        version += 1;
        if (!ok) needsRefresh = true;
        if (!unloading && !isHidden()) {
          scheduleNext(needsRefresh ? 300 : baseIntervalMs);
        }
      }
      return ok;
    }

    if (forceRefresh) {
      var refreshed = false;
      try {
        refreshed = await pollList({
          force: true,
          allowWhilePaused: true,
          skipFocusRestore: skipFocusRestore,
        });
      } finally {
        paused = false;
        version += 1;
        if (!refreshed) needsRefresh = true;
        if (!unloading && !isHidden()) {
          scheduleNext(needsRefresh ? 300 : baseIntervalMs);
        }
      }
      return refreshed;
    }

    // Drag cancel: release lock and flush any external refresh deferred while paused.
    paused = false;
    version += 1;
    if (needsRefresh && !unloading && !isHidden()) {
      await pollList();
    } else if (!unloading && !isHidden()) {
      scheduleNext(baseIntervalMs);
    }
    return true;
  }

  function onVisibilityOrFocus() {
    if (unloading) return;
    if (isHidden()) {
      clearTimer();
      return;
    }
    if (paused) {
      needsRefresh = true;
      return;
    }
    clearTimer();
    pollList();
  }

  window.addEventListener('focus', onVisibilityOrFocus);
  document.addEventListener('visibilitychange', onVisibilityOrFocus);
  window.addEventListener('beforeunload', function () {
    unloading = true;
    clearTimer();
  });

  wrapInlineEditPost();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wrapInlineEditPost, { once: true });
  }
  observeQuickEditLifecycle();

  window.gutendocsListSync = {
    pollNow: function () {
      return pollList();
    },
    getDigest: function () {
      return currentDigest;
    },
    beginReorder: beginReorder,
    endReorder: endReorder,
    forceRefresh: function (opts) {
      return pollList({
        force: true,
        skipFocusRestore: Boolean(opts && opts.skipFocusRestore),
      });
    },
    onRefresh: function (fn) {
      if (typeof fn !== 'function') {
        return function () {};
      }
      refreshListeners.push(fn);
      return function () {
        var idx = refreshListeners.indexOf(fn);
        if (idx !== -1) refreshListeners.splice(idx, 1);
      };
    },
    showNotice: showNotice,
    clearNotice: clearNotice,
  };

  scheduleNext(baseIntervalMs);
})();
