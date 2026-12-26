/* global wp, gutendocsListSyncState */
(() => {
  'use strict';

  if (typeof wp === 'undefined' || !wp.apiFetch || typeof gutendocsListSyncState === 'undefined') {
    return;
  }

  const postType = String(gutendocsListSyncState.postType || 'page');
  const fsSeqUrl = typeof gutendocsListSyncState.fsSeqUrl === 'string' ? gutendocsListSyncState.fsSeqUrl : '';
  const baseIntervalMs = Math.max(1000, Number(gutendocsListSyncState.pollInterval) || 2000);
  const refreshListeners = [];

  let currentDigest = String(gutendocsListSyncState.initialDigest || '');
  let pollTimer = null;
  let inFlight = false;
  let submitting = false;
  let unloading = false;
  let paused = false;
  let needsRefresh = false;
  let pendingDigest = null;
  let version = 0;
  let isInternalSwap = false;
  let quickEditWasOpen = false;
  let lastFsSeq = null;

  const isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
  const postsForm = document.getElementById('posts-filter');
  postsForm?.addEventListener('submit', () => { submitting = true; });

  async function fetchFsSeq() {
    if (!fsSeqUrl || typeof window.fetch !== 'function') return null;
    try {
      const res = await window.fetch(fsSeqUrl, { credentials: 'same-origin', cache: 'no-store' });
      if (!res.ok) return null;
      const data = await res.json();
      return typeof data?.seq === 'number' ? data.seq : null;
    } catch {
      return null;
    }
  }

  function insertNoticeElement(notice) {
    const anchor = document.querySelector('.wrap .wp-header-end') || document.querySelector('.wrap h1');
    if (anchor?.parentNode) {
      anchor.parentNode.insertBefore(notice, anchor.nextSibling);
      return;
    }
    const table = document.querySelector('.wp-list-table');
    if (table?.parentNode) table.parentNode.insertBefore(notice, table);
  }

  function clearNotice(selector) {
    const existing = document.querySelector(selector);
    existing?.parentNode?.removeChild(existing);
  }

  function showNotice(message, opts = {}) {
    const className = String(opts.className || 'gutendocs-list-notice');
    clearNotice(`.${className}`);

    const notice = document.createElement('div');
    notice.className = `notice notice-error is-dismissible ${className}`;
    notice.setAttribute('role', 'alert');
    notice.setAttribute('aria-live', 'assertive');
    if (opts.dataAttr) notice.setAttribute(opts.dataAttr, '1');

    const p = document.createElement('p');
    p.textContent = String(message || 'An error occurred.');
    notice.appendChild(p);

    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.className = 'notice-dismiss';
    const sr = document.createElement('span');
    sr.className = 'screen-reader-text';
    sr.textContent = String(opts.dismissLabel || 'Dismiss this notice.');
    dismissBtn.appendChild(sr);
    dismissBtn.addEventListener('click', () => notice.parentNode?.removeChild(notice));
    notice.appendChild(dismissBtn);

    insertNoticeElement(notice);
    return notice;
  }

  function notifyRefresh(detail) {
    const payload = { postType, digest: currentDigest, source: detail?.source || 'refresh' };
    for (const fn of refreshListeners) {
      try { fn(payload); } catch { /* keep other listeners running */ }
    }
    try {
      document.dispatchEvent(new CustomEvent('gutendocs:list-refreshed', { detail: payload }));
    } catch {
      // Ignore if CustomEvent is unavailable in a minimal test environment
    }
  }

  function syncQuickEditBaseHash(inlineEditorRow) {
    const match = inlineEditorRow?.id && /^edit-(\d+)$/.exec(inlineEditorRow.id);
    if (!match) return;
    const hashEl = document.querySelector(`#inline_${match[1]} .gutendocs_base_hash`);
    const baseHash = hashEl ? String(hashEl.textContent || '').trim() : '';

    let input = inlineEditorRow.querySelector('input[name="gutendocs_base_hash"]');
    if (!input) {
      input = document.createElement('input');
      input.type = 'hidden';
      input.name = 'gutendocs_base_hash';
      const submitCell = inlineEditorRow.querySelector('.submit') || inlineEditorRow.querySelector('td');
      submitCell?.appendChild(input);
    }
    input.value = baseHash;

    const errNotice = inlineEditorRow.querySelector('.notice-error');
    if (errNotice && !errNotice.getAttribute('role')) errNotice.setAttribute('role', 'alert');
  }

  function wrapInlineEditPost() {
    if (!window.inlineEditPost || typeof window.inlineEditPost.edit !== 'function' || window.inlineEditPost._gutendocsWrapped) {
      return;
    }
    const origEdit = window.inlineEditPost.edit;
    window.inlineEditPost.edit = function wrappedEdit(...args) {
      const res = origEdit.apply(this, args);
      const editorRow = document.querySelector('#the-list tr.inline-editor');
      if (editorRow) syncQuickEditBaseHash(editorRow);
      return res;
    };
    window.inlineEditPost._gutendocsWrapped = true;
  }

  function observeQuickEditLifecycle() {
    const tbody = document.getElementById('the-list');
    if (!tbody || typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(() => {
      if (isInternalSwap) return;
      const editorRow = tbody.querySelector('tr.inline-editor');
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
    if (submitting || document.querySelector('#the-list tr.inline-editor')) return true;
    const bulk = document.getElementById('bulk-edit');
    return Boolean(bulk && bulk.style.display !== 'none' && bulk.offsetParent !== null);
  }

  function isUserEditingList() {
    if (isInlineOrBulkEditActive()) return true;
    const active = document.activeElement;
    if (active && postsForm?.contains(active)) {
      const tag = (active.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
        const type = (active.type || '').toLowerCase();
        if (type !== 'checkbox' && type !== 'button' && type !== 'submit') return true;
      }
    }
    return false;
  }

  function renderDiagnosticsNotice(diagnostics) {
    const list = Array.isArray(diagnostics) ? diagnostics : [];
    let existing = document.querySelector('.gutendocs-list-diagnostics-notice');
    if (list.length === 0) {
      existing?.parentNode?.removeChild(existing);
      return;
    }
    if (!existing) {
      existing = document.createElement('div');
      existing.className = 'notice notice-error gutendocs-list-diagnostics-notice';
      existing.setAttribute('data-gutendocs-diagnostics', '1');
      insertNoticeElement(existing);
    }
    existing.textContent = '';
    const p = document.createElement('p');
    const strong = document.createElement('strong');
    strong.textContent = 'Markdown validation errors on disk (fix these files to publish or edit updates):';
    p.appendChild(strong);
    existing.appendChild(p);
    const ul = document.createElement('ul');
    ul.style.listStyle = 'disc';
    ul.style.marginLeft = '1.5em';
    for (const d of list) {
      if (!d || typeof d !== 'object') continue;
      const li = document.createElement('li');
      const code = document.createElement('code');
      code.textContent = `${d.relativeFile || d.file || ''}:${d.line || 1}:${d.column || 1}`;
      li.appendChild(code);
      li.appendChild(document.createTextNode(` - ${d.message || 'Validation error.'}`));
      ul.appendChild(li);
    }
    existing.appendChild(ul);
  }

  // Workflow 5: Fetch current filtered list URL, parse inert HTML, and swap native table/views/counts/pagination in place.
  async function refreshListInPlace(targetDigest, opts = {}) {
    const allowWhilePaused = Boolean(opts.allowWhilePaused);
    const skipFocusRestore = Boolean(opts.skipFocusRestore);
    const isBlocked = allowWhilePaused ? isInlineOrBulkEditActive : isUserEditingList;

    const deferRefresh = () => {
      needsRefresh = true;
      if (!paused && !allowWhilePaused && typeof targetDigest === 'string' && targetDigest) {
        pendingDigest = targetDigest;
      }
      return false;
    };

    if (unloading || (!allowWhilePaused && paused) || isBlocked()) return deferRefresh();

    const myVersion = ++version;
    let html;
    try {
      const response = await window.fetch(window.location.href, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (!response.ok || unloading || myVersion !== version || (!allowWhilePaused && paused) || isBlocked()) {
        return deferRefresh();
      }
      html = await response.text();
    } catch {
      return deferRefresh();
    }

    if (unloading || myVersion !== version || (!allowWhilePaused && paused) || isBlocked()) {
      return deferRefresh();
    }

    const doc = new DOMParser().parseFromString(html, 'text/html');
    const nextTbody = doc.getElementById('the-list');
    const curTbody = document.getElementById('the-list');
    if (!nextTbody || !curTbody) return false;

    const selectedIds = new Set();
    for (const box of curTbody.querySelectorAll('input[name="post[]"]:checked')) {
      selectedIds.add(String(box.value));
    }
    const { scrollX, scrollY } = window;
    const activeId = !skipFocusRestore && document.activeElement?.id ? document.activeElement.id : null;

    // Preserve #the-list so WordPress core's delegated handlers (Quick Edit, etc.) stay attached
    const frag = document.createDocumentFragment();
    for (const node of nextTbody.childNodes) {
      frag.appendChild(document.importNode(node, true));
    }
    isInternalSwap = true;
    try {
      curTbody.replaceChildren(frag);
    } finally {
      isInternalSwap = false;
    }

    for (const box of curTbody.querySelectorAll('input[name="post[]"]')) {
      if (selectedIds.has(String(box.value))) box.checked = true;
    }

    for (const sel of ['.subsubsub', '.tablenav.top .tablenav-pages', '.tablenav.bottom .tablenav-pages']) {
      const curEl = document.querySelector(sel);
      const nextEl = doc.querySelector(sel);
      if (curEl?.parentNode && nextEl) curEl.parentNode.replaceChild(document.importNode(nextEl, true), curEl);
    }

    if (typeof targetDigest === 'string' && targetDigest) currentDigest = targetDigest;
    needsRefresh = false;
    pendingDigest = null;
    notifyRefresh({ source: 'refresh' });

    if (activeId) document.getElementById(activeId)?.focus?.({ preventScroll: true });
    window.scrollTo(scrollX, scrollY);
    return true;
  }

  function clearTimer() {
    if (pollTimer !== null) {
      window.clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function scheduleNext(ms) {
    clearTimer();
    if (unloading || isHidden() || paused) return;
    pollTimer = window.setTimeout(() => {
      pollTimer = null;
      pollList();
    }, Math.max(250, ms || baseIntervalMs));
  }

  async function pollList(opts = {}) {
    const force = Boolean(opts.force);
    const allowWhilePaused = Boolean(opts.allowWhilePaused);
    const skipFocusRestore = Boolean(opts.skipFocusRestore);

    if (unloading || (!force && isHidden())) {
      if (isHidden()) clearTimer();
      return false;
    }
    if (!allowWhilePaused && paused) {
      needsRefresh = true;
      clearTimer();
      return false;
    }
    if (inFlight && !force) return false;
    if (!force && !allowWhilePaused && needsRefresh && isUserEditingList()) {
      scheduleNext(baseIntervalMs);
      return false;
    }

    inFlight = true;
    try {
      if (!force && !allowWhilePaused && needsRefresh && pendingDigest && !isUserEditingList()) {
        await refreshListInPlace(pendingDigest, { skipFocusRestore });
        if (unloading || paused) {
          if (paused) needsRefresh = true;
          return false;
        }
      }

      const seq = fsSeqUrl ? await fetchFsSeq() : null;
      if (!force && !needsRefresh && seq !== null && lastFsSeq !== null && seq === lastFsSeq) {
        return true;
      }

      const myVersion = version;
      let nextDigest = currentDigest;
      try {
        const res = await wp.apiFetch({
          path: `/gutendocs/v1/list/${encodeURIComponent(postType)}`,
          method: 'GET',
        });
        if (unloading || (!allowWhilePaused && (paused || myVersion !== version))) {
          if (paused) needsRefresh = true;
          return false;
        }
        if (seq !== null) lastFsSeq = seq;
        if (res && typeof res === 'object') {
          if (Array.isArray(res.diagnostics)) renderDiagnosticsNotice(res.diagnostics);
          if (res.status === 'ok' && typeof res.digest === 'string' && res.digest) {
            nextDigest = res.digest;
          }
        }
      } catch {
        if (!force && !(needsRefresh && !isUserEditingList())) return false;
        if (pendingDigest) nextDigest = pendingDigest;
      }

      if (force || needsRefresh || (nextDigest && nextDigest !== currentDigest)) {
        return await refreshListInPlace(nextDigest, { allowWhilePaused, skipFocusRestore });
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

  async function endReorder(digestOrNull, opts = {}) {
    const hasDigest = typeof digestOrNull === 'string' && digestOrNull.length > 0;
    const forceRefresh = Boolean(opts.forceRefresh);
    const skipFocusRestore = Boolean(opts.skipFocusRestore);

    if (hasDigest || forceRefresh) {
      let ok = false;
      try {
        ok = hasDigest
          ? await refreshListInPlace(digestOrNull, { allowWhilePaused: true, skipFocusRestore })
          : await pollList({ force: true, allowWhilePaused: true, skipFocusRestore });
      } finally {
        paused = false;
        version += 1;
        if (!ok) needsRefresh = true;
        if (!unloading && !isHidden()) scheduleNext(needsRefresh ? 300 : baseIntervalMs);
      }
      return ok;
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
  window.addEventListener('beforeunload', () => {
    unloading = true;
    clearTimer();
  });

  wrapInlineEditPost();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wrapInlineEditPost, { once: true });
  }
  observeQuickEditLifecycle();

  window.gutendocsListSync = {
    pollNow: () => pollList(),
    getDigest: () => currentDigest,
    beginReorder,
    endReorder,
    forceRefresh: (opts) => pollList({ force: true, skipFocusRestore: Boolean(opts?.skipFocusRestore) }),
    onRefresh(fn) {
      if (typeof fn !== 'function') return () => {};
      refreshListeners.push(fn);
      return () => {
        const idx = refreshListeners.indexOf(fn);
        if (idx !== -1) refreshListeners.splice(idx, 1);
      };
    },
    showNotice,
    clearNotice,
  };

  scheduleNext(baseIntervalMs);
})();
