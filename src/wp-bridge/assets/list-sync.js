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
  var refreshSeq = 0;
  var unloading = false;
  var pendingDigest = null;

  var postsForm = document.getElementById('posts-filter');
  if (postsForm) {
    postsForm.addEventListener('submit', function () {
      submitting = true;
    });
  }

  function isUserEditingList() {
    if (submitting) return true;
    if (document.querySelector('#the-list tr.inline-editor')) return true;
    var bulk = document.getElementById('bulk-edit');
    if (bulk && bulk.style.display !== 'none' && bulk.offsetParent !== null) return true;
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
      var anchor = document.querySelector('.wrap .wp-header-end') || document.querySelector('.wrap h1');
      if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(existing, anchor.nextSibling);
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
  async function refreshListInPlace(targetDigest) {
    if (unloading || isUserEditingList()) {
      pendingDigest = targetDigest;
      return false;
    }
    var seq = ++refreshSeq;
    var response = await window.fetch(window.location.href, {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (!response.ok || unloading || seq !== refreshSeq || isUserEditingList()) {
      pendingDigest = targetDigest;
      return false;
    }
    var html = await response.text();
    if (unloading || seq !== refreshSeq || isUserEditingList()) {
      pendingDigest = targetDigest;
      return false;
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
    var activeId = document.activeElement && document.activeElement.id ? document.activeElement.id : null;

    // Preserve the existing #the-list element so WordPress core's delegated handlers (Quick Edit, etc.) stay attached
    var frag = document.createDocumentFragment();
    for (var k = 0; k < nextTbody.childNodes.length; k += 1) {
      frag.appendChild(document.importNode(nextTbody.childNodes[k], true));
    }
    curTbody.replaceChildren(frag);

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

    if (activeId) {
      var restored = document.getElementById(activeId);
      if (restored && typeof restored.focus === 'function') restored.focus({ preventScroll: true });
    }
    window.scrollTo(scrollX, scrollY);

    currentDigest = targetDigest;
    pendingDigest = null;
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
    if (unloading || isHidden()) {
      return;
    }
    var interval = Math.max(1000, ms || baseIntervalMs);
    pollTimer = window.setTimeout(function () {
      pollTimer = null;
      pollList();
    }, interval);
  }

  async function pollList() {
    if (unloading || inFlight || isHidden()) {
      if (isHidden()) clearTimer();
      return;
    }
    inFlight = true;
    try {
      if (pendingDigest && !isUserEditingList()) {
        await refreshListInPlace(pendingDigest);
      }
      var res = await wp.apiFetch({
        path: '/gutendocs/v1/list/' + encodeURIComponent(postType),
        method: 'GET',
      });
      if (res && typeof res === 'object') {
        if (Array.isArray(res.diagnostics)) renderDiagnosticsNotice(res.diagnostics);
        if (res.status === 'ok' && typeof res.digest === 'string' && res.digest && res.digest !== currentDigest) {
          await refreshListInPlace(res.digest);
        }
      }
    } catch (_) {
      // Transient local failure; next visible poll retries automatically
    } finally {
      inFlight = false;
      if (!unloading && !isHidden()) scheduleNext(baseIntervalMs);
    }
  }

  function onVisibilityOrFocus() {
    if (unloading) return;
    if (isHidden()) {
      clearTimer();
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

  window.gutendocsListSync = {
    pollNow: function () {
      return pollList();
    },
    getDigest: function () {
      return currentDigest;
    },
  };

  scheduleNext(baseIntervalMs);
})();
