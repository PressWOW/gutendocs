/* global gutendocsListSyncState */
(() => {
  'use strict';

  if (typeof gutendocsListSyncState === 'undefined' || !window.gutendocsAdmin) {
    return;
  }

  const { isHidden, fetchFsSeq, createPoller } = window.gutendocsAdmin;
  const postType = String(gutendocsListSyncState.postType || 'page');
  const fsSeqUrl = typeof gutendocsListSyncState.fsSeqUrl === 'string' ? gutendocsListSyncState.fsSeqUrl : '';
  const baseIntervalMs = Math.max(1000, Number(gutendocsListSyncState.pollInterval) || 2000);
  const refreshListeners = [];

  let currentDigest = String(gutendocsListSyncState.initialDigest || '');
  let inFlight = 0;
  let submitting = false;
  let unloading = false;
  let paused = false;
  let needsRefresh = false;
  let pendingDigest = null;
  let version = 0;
  let isInternalSwap = false;
  let quickEditWasOpen = false;
  let lastFsSeq = null;

  const poller = createPoller({
    baseMs: baseIntervalMs,
    minMs: 250,
    canSchedule: () => !unloading && !paused,
    onPoll: () => pollList(),
  });

  const postsForm = document.getElementById('posts-filter');
  postsForm?.addEventListener('submit', () => { submitting = true; });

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
      (inlineEditorRow.querySelector('.submit') || inlineEditorRow.querySelector('td'))?.appendChild(input);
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
            poller.noteActivity();
            poller.clear();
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

  function readListDigest(doc) {
    return String(doc.querySelector('[data-gutendocs-list-digest]')?.getAttribute('data-gutendocs-list-digest') || '');
  }

  function syncDiagnosticsNotice(doc) {
    const existing = document.querySelector('.gutendocs-list-diagnostics-notice');
    const next = doc.querySelector('.gutendocs-list-diagnostics-notice');
    if (!next) {
      existing?.parentNode?.removeChild(existing);
      return;
    }
    const imported = document.importNode(next, true);
    if (existing?.parentNode) existing.parentNode.replaceChild(imported, existing);
    else insertNoticeElement(imported);
  }

  async function fetchListDocument({ skipReconcile = false } = {}) {
    const headers = skipReconcile ? { 'X-Gutendocs-Skip-Reconcile': '1' } : {};
    const response = await window.fetch(window.location.href, {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      headers,
    });
    if (!response.ok) return null;
    const html = await response.text();
    return new DOMParser().parseFromString(html, 'text/html');
  }

  // Workflow 5: Swap native table/views/counts/pagination/notices in place from parsed edit.php HTML.
  function applyParsedListDocument(doc, targetDigest, { skipFocusRestore = false } = {}) {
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

    for (const selector of ['.subsubsub', '.tablenav.top .tablenav-pages', '.tablenav.bottom .tablenav-pages']) {
      const curEl = document.querySelector(selector);
      const nextEl = doc.querySelector(selector);
      if (curEl?.parentNode && nextEl) curEl.parentNode.replaceChild(document.importNode(nextEl, true), curEl);
    }

    const nextDigest = (typeof targetDigest === 'string' && targetDigest) || readListDigest(doc);
    if (nextDigest) {
      currentDigest = nextDigest;
      document.querySelector('[data-gutendocs-list-digest]')?.setAttribute('data-gutendocs-list-digest', currentDigest);
    }
    needsRefresh = false;
    pendingDigest = null;
    notifyRefresh({ source: 'refresh' });

    if (activeId) document.getElementById(activeId)?.focus?.({ preventScroll: true });
    window.scrollTo(scrollX, scrollY);
    return true;
  }

  async function pollList(opts = {}) {
    const force = Boolean(opts.force);
    const allowWhilePaused = Boolean(opts.allowWhilePaused);
    const skipFocusRestore = Boolean(opts.skipFocusRestore);
    const skipReconcile = Boolean(opts.skipReconcile);
    const targetDigest = typeof opts.targetDigest === 'string' && opts.targetDigest ? opts.targetDigest : '';
    const isBlocked = allowWhilePaused ? isInlineOrBulkEditActive : isUserEditingList;

    if (unloading || (!force && isHidden())) {
      if (isHidden()) poller.clear();
      return false;
    }
    if (!allowWhilePaused && paused) {
      needsRefresh = true;
      poller.clear();
      return false;
    }
    if (inFlight > 0 && !force) return false;
    if (skipReconcile && isBlocked()) {
      needsRefresh = true;
      return false;
    }
    if (!force && !allowWhilePaused && needsRefresh && isUserEditingList()) {
      poller.schedule(baseIntervalMs);
      return false;
    }

    inFlight += 1;
    if (force) poller.noteActivity();
    try {
      const seq = !skipReconcile && fsSeqUrl ? await fetchFsSeq(fsSeqUrl) : null;
      if (!force && !needsRefresh && seq !== null && lastFsSeq !== null && seq === lastFsSeq) {
        poller.noteIdle();
        return true;
      }

      const myVersion = force ? ++version : version;
      let doc;
      try {
        doc = await fetchListDocument({ skipReconcile });
      } catch {
        if (skipReconcile) needsRefresh = true;
        return false;
      }
      if (!doc || unloading || myVersion !== version || (!allowWhilePaused && paused)) {
        if (paused || skipReconcile) needsRefresh = true;
        return false;
      }
      if (seq !== null) lastFsSeq = seq;

      if (!skipReconcile) syncDiagnosticsNotice(doc);
      const nextDigest = targetDigest || readListDigest(doc) || pendingDigest || currentDigest;
      if (force || needsRefresh || (nextDigest && nextDigest !== currentDigest)) {
        poller.noteActivity();
        if (isBlocked()) {
          needsRefresh = true;
          if (!paused && !allowWhilePaused && nextDigest) pendingDigest = nextDigest;
          return false;
        }
        return applyParsedListDocument(doc, nextDigest, { skipFocusRestore });
      }
      poller.noteIdle();
      return true;
    } finally {
      inFlight = Math.max(0, inFlight - 1);
      if (!unloading && !isHidden() && !paused) {
        if (needsRefresh) poller.schedule(isUserEditingList() ? baseIntervalMs : 300);
        else poller.schedule();
      }
    }
  }

  function beginReorder() {
    paused = true;
    version += 1;
    pendingDigest = null;
    poller.clear();
  }

  async function endReorder(digestOrNull, opts = {}) {
    const hasDigest = typeof digestOrNull === 'string' && digestOrNull.length > 0;
    const forceRefresh = Boolean(opts.forceRefresh);
    const skipFocusRestore = Boolean(opts.skipFocusRestore);
    poller.noteActivity();

    if (hasDigest || forceRefresh) {
      let ok = false;
      try {
        ok = await pollList({
          force: true,
          allowWhilePaused: true,
          skipFocusRestore,
          skipReconcile: hasDigest,
          targetDigest: hasDigest ? digestOrNull : '',
        });
      } finally {
        paused = false;
        version += 1;
        if (!ok) needsRefresh = true;
        if (!unloading && !isHidden()) poller.schedule(needsRefresh ? 300 : baseIntervalMs);
      }
      return ok;
    }

    // Drag cancel: release lock and flush any external refresh deferred while paused.
    paused = false;
    version += 1;
    if (needsRefresh && !unloading && !isHidden()) {
      await pollList();
    } else if (!unloading && !isHidden()) {
      poller.schedule(baseIntervalMs);
    }
    return true;
  }

  function onVisibilityOrFocus() {
    if (unloading) return;
    if (isHidden()) {
      poller.clear();
      return;
    }
    if (paused) {
      needsRefresh = true;
      return;
    }
    poller.noteActivity();
    poller.clear();
    pollList();
  }

  window.addEventListener('focus', onVisibilityOrFocus);
  document.addEventListener('visibilitychange', onVisibilityOrFocus);
  window.addEventListener('beforeunload', () => {
    unloading = true;
    poller.clear();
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

  poller.schedule(baseIntervalMs);
})();
