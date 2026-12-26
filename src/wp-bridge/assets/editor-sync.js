/* global wp, gutendocsEditorState */
(() => {
  'use strict';

  if (typeof wp === 'undefined' || !wp.apiFetch || !wp.data || typeof gutendocsEditorState === 'undefined') {
    return;
  }

  const CONFLICT_ID = 'gutendocs-disk-conflict-notice';
  const INVALID_ID = 'gutendocs-invalid-file-notice';
  const DELETED_ID = 'gutendocs-file-deleted-notice';
  const RECOVERY_ID = 'gutendocs-recovery-saved-notice';
  const baseIntervalMs = Math.max(400, Number(gutendocsEditorState.pollInterval) || 1000);
  const fsSeqUrl = typeof gutendocsEditorState.fsSeqUrl === 'string' ? gutendocsEditorState.fsSeqUrl : '';

  const state = {
    postId: Number(gutendocsEditorState.postId) || 0,
    postType: String(gutendocsEditorState.postType || 'page'),
    restBase: String(gutendocsEditorState.restBase || ''),
    key: String(gutendocsEditorState.key || ''),
    slug: String(gutendocsEditorState.slug || ''),
    baseHash: String(gutendocsEditorState.baseHash || ''),
    mediaStamp: typeof gutendocsEditorState.initialMediaStamp === 'string'
      ? gutendocsEditorState.initialMediaStamp
      : null,
    retired: Boolean(gutendocsEditorState.retired),
    invalidActive: gutendocsEditorState.initialStatus === 'invalid',
    invalidDiagnostics: Array.isArray(gutendocsEditorState.initialDiagnostics)
      ? gutendocsEditorState.initialDiagnostics.slice()
      : [],
    pendingConflictHash: null,
    localInputRev: 0,
    baselineContent: null,
    hydrated: false,
    userTouchedDom: false,
    isComposing: false,
    saving: false,
    reloading: false,
    recovering: false,
    pollTimer: null,
    pollInFlight: false,
    unloading: false,
    lastFsSeq: null,
    lastPollResult: null,
  };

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

  const sel = (store) => wp.data.select(store);
  const disp = (store) => wp.data.dispatch(store);
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

  const isEditorSaving = () => {
    const ed = sel('core/editor');
    return Boolean(ed?.isSavingPost?.() || ed?.isAutosavingPost?.());
  };

  const safeGetContent = () => {
    try {
      const val = sel('core/editor')?.getEditedPostContent?.();
      return typeof val === 'string' ? val : null;
    } catch {
      return null;
    }
  };

  function isEditorDirty() {
    if (sel('core/editor')?.isEditedPostDirty?.() || state.isComposing) return true;
    const core = sel('core');
    if (core && state.postId > 0) {
      if (core.getEntityRecordNonTransientEdits) {
        const edits = core.getEntityRecordNonTransientEdits('postType', state.postType, state.postId);
        if (edits && Object.keys(edits).length > 0) return true;
      } else if (core.hasEditsForEntityRecord?.('postType', state.postType, state.postId)) {
        return true;
      }
    }
    if (state.baselineContent !== null && state.userTouchedDom) {
      const live = safeGetContent();
      if (live !== null && live !== state.baselineContent) return true;
    }
    return false;
  }

  function isTargetPostMutation(options) {
    const method = (options?.method || 'GET').toUpperCase();
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return false;
    const raw = typeof options?.path === 'string' ? options.path : typeof options?.url === 'string' ? options.url : '';
    if (!raw) return false;
    let route = raw.split('?')[0];
    try {
      const parsed = new URL(raw, window.location.origin);
      const restRoute = parsed.searchParams.get('rest_route');
      const idx = parsed.pathname.indexOf('/wp-json');
      route = restRoute ? restRoute.split('?')[0] : idx >= 0 ? parsed.pathname.slice(idx + 8) : parsed.pathname;
    } catch {
      // keep raw path
    }
    route = route.replace(/\/+$/, '');
    if (!route || route.startsWith('/gutendocs/v1/') || route.includes('/autosaves') || route.includes('/revisions') || route.startsWith('/wp/v2/media')) {
      return false;
    }
    const base = (
      state.restBase ||
      sel('core')?.getEntityConfig?.('postType', state.postType)?.baseURL ||
      `/wp/v2/${state.postType === 'page' ? 'pages' : state.postType === 'post' ? 'posts' : state.postType}`
    ).replace(/\/+$/, '');
    return (state.postId > 0 && route === `${base}/${state.postId}`) || (method === 'POST' && !state.key && route === base);
  }

  const setLock = (name, locked) => {
    const ed = disp('core/editor');
    const prefix = locked ? 'lockPost' : 'unlockPost';
    ed?.[`${prefix}Saving`]?.(name);
    ed?.[`${prefix}Autosaving`]?.(name);
  };
  const notify = (kind, message, opts) => disp('core/notices')?.[`create${kind}Notice`]?.(message, opts);
  const removeNotice = (id) => disp('core/notices')?.removeNotice?.(id);

  function clearNoticeState() {
    state.pendingConflictHash = null;
    state.invalidActive = false;
    state.invalidDiagnostics = [];
    setLock('gutendocs-invalid', false);
    removeNotice(CONFLICT_ID);
    removeNotice(INVALID_ID);
  }

  function clearPollTimer() {
    if (state.pollTimer !== null) {
      window.clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function scheduleNextPoll(delayMs) {
    clearPollTimer();
    if (state.unloading || state.retired || isHidden()) return;
    state.pollTimer = window.setTimeout(() => {
      state.pollTimer = null;
      pollStatus();
    }, Math.max(400, Number(delayMs) || baseIntervalMs));
  }

  async function saveMyCopyAndReload() {
    if (state.recovering || !state.postId) {
      return false;
    }
    const revAtStart = state.localInputRev;
    const ed = sel('core/editor');
    const rawMeta = ed?.getEditedPostAttribute?.('meta') || {};
    const snapshot = {
      title: String(ed?.getEditedPostAttribute?.('title') || ''),
      content: safeGetContent() || '',
      status: 'draft',
      menu_order: Number(ed?.getEditedPostAttribute?.('menu_order') || 0),
      overrides: isObj(rawMeta._gutendocs_overrides) ? rawMeta._gutendocs_overrides : {},
    };

    state.recovering = true;
    clearPollTimer();
    try {
      const res = await wp.apiFetch({
        path: `/gutendocs/v1/recover/${state.postId}`,
        method: 'POST',
        headers: state.baseHash ? { 'X-Gutendocs-Base-Hash': state.baseHash } : {},
        data: snapshot,
      });
      const rel = res?.relativePath || res?.recoveryPath || '.gutendocs/recovery/';
      notify('Success', `Saved your copy to ${rel}.`, { id: RECOVERY_ID, isDismissible: true });
      if (state.localInputRev === revAtStart && !state.retired && !state.invalidActive) {
        await applyReloadFromDisk({ isManual: true });
      }
      return true;
    } catch (err) {
      notify('Error', `Could not save recovery copy (unsaved edits preserved): ${err?.message || String(err)}`);
      return false;
    } finally {
      state.recovering = false;
      scheduleNextPoll(baseIntervalMs);
    }
  }

  function showConflictNotice(currentHash) {
    if (state.retired) {
      return;
    }
    const hash = currentHash ? String(currentHash) : 'changed';
    if (state.pendingConflictHash === hash) {
      return;
    }
    state.pendingConflictHash = hash;
    notify(
      'Warning',
      'This file changed on disk while you have unsaved edits. Save your copy to keep both versions, or reload from disk.',
      {
        id: CONFLICT_ID,
        isDismissible: false,
        actions: [
          {
            label: 'Save my copy',
            variant: 'primary',
            className: 'gutendocs-save-copy-action',
            onClick: saveMyCopyAndReload,
          },
          {
            label: 'Reload from disk',
            className: 'gutendocs-reload-disk-action',
            onClick: () => applyReloadFromDisk({ isManual: true }),
          },
        ],
      },
    );
  }

  function enterInvalidState(diagnostics, fallback) {
    state.invalidActive = true;
    state.invalidDiagnostics = Array.isArray(diagnostics) ? diagnostics.slice() : [];
    state.pendingConflictHash = null;
    removeNotice(CONFLICT_ID);
    setLock('gutendocs-invalid', true);

    const summary =
      state.invalidDiagnostics.length > 0
        ? state.invalidDiagnostics
            .slice(0, 3)
            .map((d) => `${d.relativeFile || d.file || ''}:${d.line || 1} - ${d.message || ''}`)
            .join('; ')
        : fallback || 'Fix the Markdown file on disk to resume saving.';
    notify('Error', `Markdown file on disk is invalid: ${summary}`, {
      id: INVALID_ID,
      isDismissible: false,
      actions: isEditorDirty() ? [{ label: 'Save my copy', onClick: saveMyCopyAndReload }] : [],
    });
  }

  function enterDeletedState() {
    state.retired = true;
    clearPollTimer();
    clearNoticeState();
    setLock('gutendocs-deleted', true);
    notify('Error', 'File deleted or moved on disk. Save your copy to rescue your unsaved edits.', {
      id: DELETED_ID,
      isDismissible: false,
      actions: isEditorDirty() ? [{ label: 'Save my copy', onClick: saveMyCopyAndReload }] : [],
    });
  }

  function applyReceivedReloadData(data, { isManual = false, revAtStart = state.localInputRev } = {}) {
    const nextHash = data && (data.currentHash || data.baseHash) ? String(data.currentHash || data.baseHash) : '';
    if (state.localInputRev !== revAtStart || state.isComposing || (!isManual && isEditorDirty())) {
      if (nextHash && nextHash !== state.baseHash) {
        showConflictNotice(nextHash);
      }
      return false;
    }
    if (!data || !isObj(data.record)) {
      return false;
    }

    const coreDisp = disp('core');
    const edits = sel('core')?.getEntityRecordEdits?.('postType', state.postType, state.postId);
    const prevReloading = state.reloading;
    state.reloading = true;
    try {
      const apply = () => {
        if (data.mediaRecord?.id) {
          coreDisp.receiveEntityRecords('root', 'media', data.mediaRecord);
        }
        coreDisp.receiveEntityRecords('postType', state.postType, data.record, undefined, false, edits);
      };
      if (typeof wp.data.batch === 'function') {
        wp.data.batch(apply);
      } else {
        apply();
      }
    } finally {
      state.reloading = prevReloading;
    }

    if (data.key) state.key = String(data.key);
    if (nextHash) state.baseHash = nextHash;
    if (data.slug) state.slug = String(data.slug);
    state.baselineContent = safeGetContent();
    state.userTouchedDom = false;
    clearNoticeState();
    window.dispatchEvent(
      new CustomEvent('gutendocs:snapshot-updated', { detail: { ...data, baseHash: state.baseHash } }),
    );
    return true;
  }

  async function applyReloadFromDisk({ isManual = false } = {}) {
    if (
      state.reloading ||
      state.saving ||
      state.retired ||
      !state.postId ||
      !state.key ||
      isEditorSaving() ||
      (!isManual && isEditorDirty())
    ) {
      return false;
    }
    const revAtStart = state.localInputRev;
    state.reloading = true;
    try {
      const data = await wp.apiFetch({ path: `/gutendocs/v1/reload/${state.postId}`, method: 'POST' });
      if (state.unloading || state.retired || state.saving) {
        return false;
      }
      return applyReceivedReloadData(data, { isManual, revAtStart });
    } catch (err) {
      const status = err?.data ? err.data.status : err?.status;
      const gd = err?.data?.gutendocs;
      if (status === 409 && gd && (gd.retired || gd.exists === false)) {
        enterDeletedState();
      } else if (status === 422 && gd) {
        enterInvalidState(gd.diagnostics, err.message);
      }
      return false;
    } finally {
      state.reloading = false;
    }
  }

  function withTransientMediaStamp(rawSrc, stamp) {
    if (!rawSrc || !stamp) {
      return rawSrc;
    }
    try {
      const parsed = new URL(rawSrc, window.location.origin);
      if (!parsed.pathname.includes('/wp-content/gutendocs-media/')) {
        return rawSrc;
      }
      parsed.searchParams.set('_gd_m', stamp);
      return /^https?:\/\//i.test(rawSrc)
        ? parsed.href
        : `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
      return rawSrc;
    }
  }

  function refreshVisibleMediaImages(stamp) {
    if (!stamp) {
      return;
    }
    const docs = [document];
    const frame = document.querySelector?.('iframe[name="editor-canvas"]');
    if (frame?.contentDocument) {
      docs.push(frame.contentDocument);
    }
    for (const doc of docs) {
      const imgs = doc.querySelectorAll?.('img[src*="/wp-content/gutendocs-media/"]') || [];
      for (const img of imgs) {
        const rawSrc = img.getAttribute('src');
        if (rawSrc) {
          const nextSrc = withTransientMediaStamp(rawSrc, stamp);
          if (nextSrc !== rawSrc) {
            img.setAttribute('src', nextSrc);
          }
        }
        const rawSrcset = img.getAttribute('srcset');
        if (rawSrcset && rawSrcset.includes('/wp-content/gutendocs-media/')) {
          const nextSrcset = rawSrcset.replace(
            /(https?:\/\/[^\s,]+|\/wp-content\/gutendocs-media\/[^\s,]+)/g,
            (match) => withTransientMediaStamp(match, stamp),
          );
          if (nextSrcset !== rawSrcset) {
            img.setAttribute('srcset', nextSrcset);
          }
        }
      }
    }
  }

  wp.apiFetch.use(async (options, next) => {
    if (!isTargetPostMutation(options)) {
      return next(options);
    }
    if (state.retired) {
      const err = new Error('File deleted or moved on disk.');
      err.code = 'gutendocs_document_retired';
      err.data = { status: 409, gutendocs: { retired: true, exists: false } };
      throw err;
    }

    const method = (options?.method || 'GET').toUpperCase();
    const headers = { ...(options?.headers || {}) };
    if (state.key) headers['X-Gutendocs-Key'] = state.key;
    if (state.baseHash) headers['X-Gutendocs-Base-Hash'] = state.baseHash;

    state.saving = true;
    try {
      const result = await next({ ...options, headers });
      if (method === 'DELETE') {
        enterDeletedState();
      } else if (isObj(result)) {
        if (result.id > 0 && state.postId === 0) state.postId = result.id;
        if (typeof result.slug === 'string' && result.slug) state.slug = result.slug;
        if (result.gutendocs) {
          if (result.gutendocs.key) state.key = result.gutendocs.key;
          if (result.gutendocs.baseHash) state.baseHash = result.gutendocs.baseHash;
          window.dispatchEvent(new CustomEvent('gutendocs:snapshot-updated', { detail: result.gutendocs }));
        }
        state.baselineContent = safeGetContent();
        state.userTouchedDom = false;
        clearNoticeState();
      }
      return result;
    } catch (err) {
      const status = err?.data ? err.data.status : err?.status;
      const gd = err?.data?.gutendocs;
      if (status === 409 && gd) {
        if (gd.retired || gd.exists === false) {
          enterDeletedState();
        } else {
          showConflictNotice(gd.currentHash);
        }
      } else if (status === 422 && Array.isArray(gd?.diagnostics)) {
        enterInvalidState(gd.diagnostics, err.message);
      }
      throw err;
    } finally {
      state.saving = false;
      scheduleNextPoll(baseIntervalMs);
    }
  });

  async function pollStatus({ force = false } = {}) {
    if (state.unloading || state.retired || state.recovering || isHidden()) {
      clearPollTimer();
      return;
    }
    if (state.pollInFlight || state.saving || state.reloading || isEditorSaving() || !state.postId || !state.key) {
      scheduleNextPoll(baseIntervalMs);
      return;
    }

    state.pollInFlight = true;
    const revAtStart = state.localInputRev;
    const cleanAtStart = !isEditorDirty() && !state.isComposing;

    try {
      const seq = fsSeqUrl ? await fetchFsSeq() : null;
      if (!force && seq !== null && state.lastFsSeq !== null && seq === state.lastFsSeq) {
        return;
      }

      const query = cleanAtStart ? '?includeRecord=1' : '';
      const res = await wp.apiFetch({
        path: `/gutendocs/v1/status/${state.postId}${query}`,
        method: 'GET',
        headers: state.baseHash ? { 'X-Gutendocs-Base-Hash': state.baseHash } : {},
      });
      state.lastPollResult = res;
      if (!res || state.unloading || state.saving || state.reloading || state.recovering) {
        return;
      }
      if (res.status !== 'settling' && seq !== null) {
        state.lastFsSeq = seq;
      }
      if (typeof res.mediaStamp === 'string') {
        if (state.mediaStamp !== null && res.mediaStamp !== state.mediaStamp) {
          refreshVisibleMediaImages(res.mediaStamp);
        }
        state.mediaStamp = res.mediaStamp;
      }
      if (res.status === 'missing' || res.retired || res.exists === false) {
        enterDeletedState();
        return;
      }
      if (res.status === 'invalid') {
        enterInvalidState(res.diagnostics, res.message);
        return;
      }
      if (res.status === 'settling') {
        scheduleNextPoll(400);
        return;
      }
      if (res.status === 'ok') {
        if (state.invalidActive || state.pendingConflictHash) clearNoticeState();
        return;
      }
      if (res.status === 'conflict') {
        if (state.invalidActive) {
          state.invalidActive = false;
          setLock('gutendocs-invalid', false);
          removeNotice(INVALID_ID);
        }
        const stillClean = !isEditorDirty() && !state.isComposing && state.localInputRev === revAtStart;
        if (stillClean && res.refreshed && res.record) {
          applyReceivedReloadData(res, { isManual: false, revAtStart });
        } else if (stillClean) {
          await applyReloadFromDisk({ isManual: false });
        } else {
          showConflictNotice(res.currentHash);
        }
      }
    } catch {
      // Transient local failure; next visible poll retries automatically
    } finally {
      state.pollInFlight = false;
      if (!state.unloading && !state.retired && !state.recovering && !isHidden() && state.pollTimer === null) {
        scheduleNextPoll(baseIntervalMs);
      }
    }
  }

  let lastDirty = false;
  const unsubscribe = wp.data.subscribe(() => {
    const ed = sel('core/editor');
    if (!ed) {
      return;
    }
    if (!state.hydrated) {
      const post = ed.getCurrentPost?.();
      if (post?.id) {
        state.hydrated = true;
        if (!state.postId) state.postId = Number(post.id) || 0;
        if (post.slug && !state.slug) state.slug = String(post.slug);
        state.baselineContent = safeGetContent();
        lastDirty = isEditorDirty();
        if (state.retired) {
          enterDeletedState();
        } else if (state.invalidActive) {
          enterInvalidState(state.invalidDiagnostics, gutendocsEditorState.initialMessage);
        } else {
          scheduleNextPoll(baseIntervalMs);
        }
      }
      return;
    }
    const curDirty = isEditorDirty();
    if (!curDirty && !state.userTouchedDom) {
      const live = safeGetContent();
      if (live !== null) state.baselineContent = live;
    }
    if (curDirty !== lastDirty) {
      const wasDirty = lastDirty;
      lastDirty = curDirty;
      if (!state.reloading && curDirty) state.localInputRev += 1;
      if (wasDirty && !curDirty && state.pendingConflictHash && !state.saving && !state.reloading && !state.retired) {
        applyReloadFromDisk({ isManual: false });
      }
    }
  });

  function bindInputListeners(doc) {
    if (!doc || doc.__gutendocsBound) {
      return;
    }
    doc.__gutendocsBound = true;
    doc.addEventListener('compositionstart', () => {
      state.isComposing = true;
      state.userTouchedDom = true;
      state.localInputRev += 1;
    });
    doc.addEventListener('compositionend', () => {
      state.isComposing = false;
      state.localInputRev += 1;
    });
    doc.addEventListener(
      'input',
      () => {
        if (!state.reloading) {
          state.userTouchedDom = true;
          state.localInputRev += 1;
        }
      },
      true,
    );
  }

  bindInputListeners(document);
  let boundCanvasFrame = null;
  const bindCanvasIframe = () => {
    if (boundCanvasFrame?.isConnected && boundCanvasFrame.contentDocument?.__gutendocsBound) {
      return;
    }
    boundCanvasFrame = document.querySelector?.('iframe[name="editor-canvas"]') || null;
    if (boundCanvasFrame?.contentDocument) {
      bindInputListeners(boundCanvasFrame.contentDocument);
    }
  };
  bindCanvasIframe();
  let canvasObserver = null;
  if (typeof MutationObserver !== 'undefined' && (document.body || document.documentElement)) {
    canvasObserver = new MutationObserver(bindCanvasIframe);
    canvasObserver.observe(document.body || document.documentElement, {
      childList: true,
      subtree: true,
    });
  }

  function onVisibilityOrFocus(event) {
    if (state.unloading || state.retired || state.recovering) {
      return;
    }
    if (event?.type === 'focus' && state.pendingConflictHash) {
      return;
    }
    clearPollTimer();
    if (!isHidden()) {
      pollStatus();
    }
  }

  window.addEventListener('focus', onVisibilityOrFocus);
  document.addEventListener('visibilitychange', onVisibilityOrFocus);
  window.addEventListener('beforeunload', () => {
    state.unloading = true;
    clearPollTimer();
    canvasObserver?.disconnect?.();
    unsubscribe?.();
  });

  window.gutendocsEditorSync = {
    getState: () => ({
      postId: state.postId,
      postType: state.postType,
      key: state.key,
      baseHash: state.baseHash,
      retired: state.retired,
      invalidActive: state.invalidActive,
      isDirty: isEditorDirty(),
      pendingConflict: state.pendingConflictHash ? { currentHash: state.pendingConflictHash } : null,
      lastPollResult: state.lastPollResult,
    }),
    pollNow: () => pollStatus({ force: true }),
    saveMyCopy: saveMyCopyAndReload,
  };
})();
