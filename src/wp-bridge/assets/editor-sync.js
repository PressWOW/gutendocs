/* global wp, gutendocsEditorState */
(function () {
  'use strict';

  if (typeof wp === 'undefined' || !wp.apiFetch || !wp.data || typeof gutendocsEditorState === 'undefined') {
    return;
  }

  var CONFLICT_NOTICE_ID = 'gutendocs-disk-conflict-notice';
  var INVALID_NOTICE_ID = 'gutendocs-invalid-file-notice';
  var DELETED_NOTICE_ID = 'gutendocs-file-deleted-notice';
  var OFFLINE_NOTICE_ID = 'gutendocs-offline-notice';
  var RECOVERY_NOTICE_ID = 'gutendocs-refresh-recovery-notice';

  var INVALID_LOCK_NAME = 'gutendocs-invalid-file';
  var DELETED_LOCK_NAME = 'gutendocs-file-deleted';

  var CONFLICT_WARNING_COPY =
    'Reload from disk keeps the file and discards your unsaved editor edits. Overwrite file on disk keeps your editor edits and replaces the file.';
  var DELETED_RESCUE_COPY =
    'File deleted or moved. Copy your edits to rescue them.';

  var baseIntervalMs = Math.max(250, Math.min(400, Number(gutendocsEditorState.pollInterval) || 350));
  var hiddenIntervalMs = 2500;

  var state = {
    postId: Number(gutendocsEditorState.postId) || 0,
    postType: String(gutendocsEditorState.postType || 'page'),
    restBase: String(gutendocsEditorState.restBase || ''),
    hierarchical: Boolean(gutendocsEditorState.hierarchical),
    key: String(gutendocsEditorState.key || ''),
    baseHash: String(gutendocsEditorState.baseHash || ''),
    sourceGeneration: String(gutendocsEditorState.sourceGeneration || ''),
    projectionHash: String(gutendocsEditorState.projectionHash || ''),
    revision: Number(gutendocsEditorState.revision) || 0,
    retired: Boolean(gutendocsEditorState.retired),
    invalidDiagnostics: Array.isArray(gutendocsEditorState.initialDiagnostics)
      ? gutendocsEditorState.initialDiagnostics.slice()
      : [],
    invalidActive: gutendocsEditorState.initialStatus === 'invalid',
    pendingConflict: null, // { currentHash, sourceGeneration, projectionHash, reason, message }
    pendingOverwrite: null, // { hash, generation }
    localInputRev: 0,
    baselineContent: null,
    hydrated: false,
    userTouchedDom: false,
    isComposing: false,
    saving: false,
    reloading: false,
    pollTimer: null,
    pollInFlight: false,
    pollGeneration: 0,
    offlineBackoffMs: baseIntervalMs,
    offlineNoticeActive: false,
    unloading: false,
    lastPollResult: null,
    lastReloadError: null,
  };

  function getEditorSelect() {
    return wp.data.select('core/editor');
  }

  function getEditorDispatch() {
    return wp.data.dispatch('core/editor');
  }

  function getCoreSelect() {
    return wp.data.select('core');
  }

  function getCoreDispatch() {
    return wp.data.dispatch('core');
  }

  function getNoticesDispatch() {
    return wp.data.dispatch('core/notices');
  }

  function isEditorSavingOrAutosaving() {
    var ed = getEditorSelect();
    if (!ed) return false;
    return Boolean(
      (ed.isSavingPost && ed.isSavingPost()) ||
      (ed.isAutosavingPost && ed.isAutosavingPost())
    );
  }

  function hasPendingRenameMove() {
    return Boolean(
      typeof window !== 'undefined' &&
      window.gutendocsRenameImpactBridge &&
      typeof window.gutendocsRenameImpactBridge.hasPendingMove === 'function' &&
      window.gutendocsRenameImpactBridge.hasPendingMove()
    );
  }

  function safeGetEditedPostContent() {
    var ed = getEditorSelect();
    if (!ed || typeof ed.getEditedPostContent !== 'function') {
      return null;
    }
    try {
      var val = ed.getEditedPostContent();
      return typeof val === 'string' ? val : null;
    } catch (_) {
      return null;
    }
  }

  function isEditorDirty() {
    var ed = getEditorSelect();
    var core = getCoreSelect();
    if (ed && typeof ed.isEditedPostDirty === 'function' && ed.isEditedPostDirty()) {
      return true;
    }
    if (
      core &&
      typeof core.getEntityRecordNonTransientEdits === 'function' &&
      state.postId > 0 &&
      state.postType
    ) {
      var nonTransient = core.getEntityRecordNonTransientEdits('postType', state.postType, state.postId);
      if (nonTransient && Object.keys(nonTransient).length > 0) {
        return true;
      }
    } else if (
      core &&
      typeof core.hasEditsForEntityRecord === 'function' &&
      state.postId > 0 &&
      state.postType &&
      core.hasEditsForEntityRecord('postType', state.postType, state.postId)
    ) {
      return true;
    }
    if (hasPendingRenameMove()) {
      return true;
    }
    if (state.isComposing) {
      return true;
    }
    if (state.baselineContent !== null && state.userTouchedDom) {
      var liveContent = safeGetEditedPostContent();
      if (liveContent !== null && liveContent !== state.baselineContent) {
        return true;
      }
    }
    return false;
  }

  function resolveRestBase() {
    if (state.restBase) {
      return state.restBase.replace(/\/+$/, '');
    }
    var core = getCoreSelect();
    var cfg = core && core.getEntityConfig ? core.getEntityConfig('postType', state.postType) : null;
    if (cfg && typeof cfg.baseURL === 'string' && cfg.baseURL) {
      state.restBase = cfg.baseURL.replace(/\/+$/, '');
      return state.restBase;
    }
    var fallback = state.postType === 'page' ? 'pages' : state.postType === 'post' ? 'posts' : state.postType;
    return '/wp/v2/' + fallback;
  }

  function extractLogicalRestPath(options) {
    if (!options) return '';
    var raw = typeof options.path === 'string' ? options.path : typeof options.url === 'string' ? options.url : '';
    if (!raw) return '';
    try {
      var parsed = new URL(raw, window.location.origin);
      var restRoute = parsed.searchParams.get('rest_route');
      if (restRoute) {
        return restRoute.split('?')[0].replace(/\/+$/, '');
      }
      var pathname = parsed.pathname || '';
      var wpJsonIdx = pathname.indexOf('/wp-json');
      if (wpJsonIdx >= 0) {
        pathname = pathname.slice(wpJsonIdx + '/wp-json'.length);
      }
      return pathname.replace(/\/+$/, '');
    } catch (_) {
      var qIdx = raw.indexOf('?');
      if (qIdx >= 0) {
        var qs = raw.slice(qIdx + 1);
        var match = qs.match(/(?:^|&)rest_route=([^&]+)/);
        if (match) {
          try {
            return decodeURIComponent(match[1]).split('?')[0].replace(/\/+$/, '');
          } catch (__) {
            // ignore
          }
        }
        return raw.slice(0, qIdx).replace(/\/+$/, '');
      }
      return raw.replace(/\/+$/, '');
    }
  }

  function isExcludedRestPath(logicalPath) {
    if (!logicalPath) return true;
    if (
      logicalPath.indexOf('/gutendocs/v1/') === 0 ||
      logicalPath.indexOf('/autosaves') !== -1 ||
      logicalPath.indexOf('/revisions') !== -1 ||
      logicalPath.indexOf('/wp/v2/media') === 0
    ) {
      return true;
    }
    return false;
  }

  function isTargetPostItemPath(logicalPath) {
    if (!logicalPath || isExcludedRestPath(logicalPath) || state.postId <= 0) {
      return false;
    }
    var base = resolveRestBase();
    return logicalPath === base + '/' + String(state.postId);
  }

  function isTargetPostCreatePath(logicalPath) {
    if (!logicalPath || isExcludedRestPath(logicalPath) || state.key) {
      return false;
    }
    var base = resolveRestBase();
    return logicalPath === base;
  }

  function isTargetPostMutation(options) {
    var method = (options && options.method ? options.method : 'GET').toUpperCase();
    if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH' && method !== 'DELETE') {
      return false;
    }
    var logicalPath = extractLogicalRestPath(options);
    if (isTargetPostItemPath(logicalPath)) {
      return true;
    }
    if (method === 'POST' && isTargetPostCreatePath(logicalPath)) {
      return true;
    }
    return false;
  }

  function isPlainObject(val) {
    return val !== null && typeof val === 'object' && !Array.isArray(val);
  }

  function buildCompleteTabSnapshotPayload(existingData) {
    var ed = getEditorSelect();
    var payload = isPlainObject(existingData) ? Object.assign({}, existingData) : {};
    if (!ed || typeof ed.getEditedPostAttribute !== 'function') {
      return payload;
    }

    var title = ed.getEditedPostAttribute('title');
    if (typeof title === 'string') {
      payload.title = title;
    }
    var content = safeGetEditedPostContent();
    if (content !== null) {
      payload.content = content;
    }
    var status = ed.getEditedPostAttribute('status');
    if (typeof status === 'string' && status) {
      payload.status = status;
    }
    var slug = ed.getEditedPostAttribute('slug');
    if (typeof slug === 'string') {
      payload.slug = slug;
    }
    var menuOrder = ed.getEditedPostAttribute('menu_order');
    if (typeof menuOrder === 'number' && !isNaN(menuOrder)) {
      payload.menu_order = menuOrder;
    }
    if (state.hierarchical) {
      var parentVal = ed.getEditedPostAttribute('parent');
      payload.parent = typeof parentVal === 'number' && parentVal > 0 ? parentVal : 0;
    }
    var featMedia = ed.getEditedPostAttribute('featured_media');
    payload.featured_media = typeof featMedia === 'number' && featMedia > 0 ? featMedia : 0;

    var rawMeta = ed.getEditedPostAttribute('meta');
    var metaObj = isPlainObject(rawMeta) ? Object.assign({}, rawMeta) : {};
    var overridesVal = isPlainObject(metaObj._gutendocs_overrides) ? metaObj._gutendocs_overrides : {};
    payload.meta = Object.assign(
      isPlainObject(payload.meta) ? payload.meta : {},
      metaObj,
      { _gutendocs_overrides: overridesVal }
    );

    if (state.postId > 0) {
      payload.id = state.postId;
    }
    return payload;
  }

  function withUpdatedRequestPayload(options, updater) {
    var nextOptions = Object.assign({}, options);
    if (options.data && typeof options.data === 'object') {
      nextOptions.data = updater(Object.assign({}, options.data));
      return nextOptions;
    }
    if (typeof options.body === 'string' && options.body.trim().charAt(0) === '{') {
      try {
        var parsed = JSON.parse(options.body);
        if (parsed && typeof parsed === 'object') {
          nextOptions.body = JSON.stringify(updater(parsed));
          return nextOptions;
        }
      } catch (_) {
        // fall through
      }
    }
    nextOptions.data = updater({});
    return nextOptions;
  }

  function lockEditor(lockName) {
    var ed = getEditorDispatch();
    if (!ed) return;
    try {
      if (typeof ed.lockPostSaving === 'function') ed.lockPostSaving(lockName);
      if (typeof ed.lockPostAutosaving === 'function') ed.lockPostAutosaving(lockName);
    } catch (_) {
      // ignore
    }
  }

  function unlockEditor(lockName) {
    var ed = getEditorDispatch();
    if (!ed) return;
    try {
      if (typeof ed.unlockPostSaving === 'function') ed.unlockPostSaving(lockName);
      if (typeof ed.unlockPostAutosaving === 'function') ed.unlockPostAutosaving(lockName);
    } catch (_) {
      // ignore
    }
  }

  function removeNotice(id) {
    var notices = getNoticesDispatch();
    if (notices && typeof notices.removeNotice === 'function') {
      notices.removeNotice(id);
    }
  }

  function clearConflictNotice() {
    state.pendingConflict = null;
    removeNotice(CONFLICT_NOTICE_ID);
  }

  function clearInvalidNotice() {
    state.invalidActive = false;
    state.invalidDiagnostics = [];
    unlockEditor(INVALID_LOCK_NAME);
    removeNotice(INVALID_NOTICE_ID);
  }

  function clearOfflineNotice() {
    if (state.offlineNoticeActive) {
      state.offlineNoticeActive = false;
      removeNotice(OFFLINE_NOTICE_ID);
    }
  }

  function showOfflineNotice() {
    if (state.offlineNoticeActive || state.retired) return;
    state.offlineNoticeActive = true;
    var notices = getNoticesDispatch();
    if (notices && notices.createWarningNotice) {
      notices.createWarningNotice(
        'Connection to Gutendocs was interrupted. Your unsaved edits are preserved; polling will resume automatically when connection returns.',
        {
          id: OFFLINE_NOTICE_ID,
          isDismissible: false,
        }
      );
    }
  }

  function formatDiagnosticsMessage(diagnostics, fallbackMessage) {
    var list = Array.isArray(diagnostics) ? diagnostics : [];
    if (list.length === 0) {
      return (
        'Showing last valid version because the Markdown file on disk is invalid: ' +
        (fallbackMessage || 'Fix the syntax or frontmatter error on disk to resume saving.')
      );
    }
    var parts = [];
    for (var i = 0; i < Math.min(list.length, 4); i += 1) {
      var d = list[i];
      if (!d || typeof d !== 'object') continue;
      var loc = (d.relativeFile || d.file || state.key || '') + ':' + (d.line || 1) + ':' + (d.column || 1);
      parts.push(loc + ' - ' + (d.message || 'Validation error'));
    }
    var extra = list.length > 4 ? ' (+' + String(list.length - 4) + ' more)' : '';
    return (
      'Showing last valid version. Fix the Markdown file on disk to resume saving: ' +
      parts.join('; ') +
      extra
    );
  }

  function enterInvalidState(diagnostics, fallbackMessage) {
    state.invalidActive = true;
    state.invalidDiagnostics = Array.isArray(diagnostics) ? diagnostics.slice() : [];
    clearConflictNotice();
    lockEditor(INVALID_LOCK_NAME);
    var notices = getNoticesDispatch();
    if (notices && notices.createErrorNotice) {
      notices.createErrorNotice(formatDiagnosticsMessage(state.invalidDiagnostics, fallbackMessage), {
        id: INVALID_NOTICE_ID,
        isDismissible: false,
      });
    }
  }

  function enterDeletedState() {
    state.retired = true;
    state.pendingOverwrite = null;
    clearPollTimer();
    clearConflictNotice();
    clearInvalidNotice();
    clearOfflineNotice();
    lockEditor(DELETED_LOCK_NAME);
    var notices = getNoticesDispatch();
    if (notices && notices.createErrorNotice) {
      notices.createErrorNotice(DELETED_RESCUE_COPY, {
        id: DELETED_NOTICE_ID,
        isDismissible: false,
      });
    }
  }

  function showConflictNotice(conflict) {
    if (state.retired) {
      return;
    }
    var reviewedHash = conflict && conflict.currentHash ? String(conflict.currentHash) : '';
    var reviewedGeneration =
      conflict && conflict.sourceGeneration ? String(conflict.sourceGeneration) : state.sourceGeneration;

    state.pendingConflict = {
      currentHash: reviewedHash || null,
      sourceGeneration: reviewedGeneration || null,
      projectionHash: conflict && conflict.projectionHash ? String(conflict.projectionHash) : null,
      reason: conflict && conflict.reason ? String(conflict.reason) : 'changed',
      message: conflict && conflict.message ? String(conflict.message) : '',
    };

    var notices = getNoticesDispatch();
    if (!notices || !notices.createWarningNotice) return;

    var actions = [
      {
        label: 'Reload from disk',
        onClick: function () {
          return applyReloadFromDisk({ isManual: true });
        },
      },
    ];

    if (reviewedHash) {
      actions.push({
        label: 'Overwrite file on disk',
        onClick: function () {
          return triggerBoundOverwrite(reviewedHash, reviewedGeneration);
        },
      });
    }

    notices.createWarningNotice(CONFLICT_WARNING_COPY, {
      id: CONFLICT_NOTICE_ID,
      isDismissible: false,
      actions: actions,
    });
  }

  function triggerBoundOverwrite(reviewedHash, reviewedGeneration) {
    if (state.retired || state.invalidActive || state.saving || state.reloading) {
      return;
    }
    // Reject stale action closures if a newer disk version has already arrived
    if (
      !state.pendingConflict ||
      state.pendingConflict.currentHash !== reviewedHash ||
      (reviewedGeneration &&
        state.pendingConflict.sourceGeneration &&
        state.pendingConflict.sourceGeneration !== reviewedGeneration)
    ) {
      return;
    }

    // Never advance state.baseHash here — bind one-shot overwrite headers strictly to the reviewed disk V.
    state.pendingOverwrite = {
      hash: reviewedHash,
      generation: reviewedGeneration || state.sourceGeneration || null,
    };
    state.pollGeneration += 1;

    var ed = getEditorDispatch();
    if (ed && typeof ed.savePost === 'function') {
      var savePromise = ed.savePost();
      if (savePromise && typeof savePromise.catch === 'function') {
        savePromise.catch(function () {
          state.pendingOverwrite = null;
        });
      }
      return savePromise;
    }
    state.pendingOverwrite = null;
  }

  function captureEditorScrollPosition() {
    var userScrolled = false;
    var targets = [];

    function trackTarget(el, getTop, setTop, eventTarget) {
      if (!el || !eventTarget) return;
      var initialTop = getTop();
      var onScroll = function () {
        if (Math.abs(getTop() - initialTop) > 2) {
          userScrolled = true;
        }
      };
      try {
        eventTarget.addEventListener('scroll', onScroll, { passive: true });
      } catch (_) {
        // ignore
      }
      targets.push({
        top: initialTop,
        setTop: setTop,
        cleanup: function () {
          try {
            eventTarget.removeEventListener('scroll', onScroll);
          } catch (_) {
            // ignore
          }
        },
      });
    }

    var contentScroller = document.querySelector('.interface-interface-skeleton__content');
    if (contentScroller) {
      trackTarget(
        contentScroller,
        function () {
          return contentScroller.scrollTop;
        },
        function (y) {
          contentScroller.scrollTop = y;
        },
        contentScroller
      );
    }

    var iframe = document.querySelector('iframe[name="editor-canvas"]');
    if (iframe && iframe.contentWindow && iframe.contentDocument) {
      var win = iframe.contentWindow;
      var docEl = iframe.contentDocument.documentElement;
      trackTarget(
        docEl,
        function () {
          return win.scrollY || (docEl ? docEl.scrollTop : 0);
        },
        function (y) {
          try {
            win.scrollTo(win.scrollX || 0, y);
          } catch (_) {
            if (docEl) docEl.scrollTop = y;
          }
        },
        win
      );
    }

    return {
      restoreIfUnmoved: function () {
        var didUserScroll = userScrolled;
        for (var i = 0; i < targets.length; i += 1) {
          targets[i].cleanup();
        }
        if (didUserScroll) {
          return;
        }
        window.requestAnimationFrame(function () {
          if (userScrolled) return;
          for (var j = 0; j < targets.length; j += 1) {
            try {
              targets[j].setTop(targets[j].top);
            } catch (_) {
              // ignore
            }
          }
        });
      },
      cleanup: function () {
        for (var i = 0; i < targets.length; i += 1) {
          targets[i].cleanup();
        }
      },
    };
  }

  function applyReceivedReloadData(data, opts) {
    var isManual = Boolean(opts && opts.isManual);
    var revAtStart = opts ? opts.revAtStart : state.localInputRev;
    var scrollCapture = opts ? opts.scrollCapture : null;
    var nextBaseHash = (data && (data.currentHash || data.baseHash)) ? String(data.currentHash || data.baseHash) : '';

    if (state.localInputRev !== revAtStart || state.isComposing) {
      // User typed during reload/poll -> abort auto-apply and preserve their new edits!
      if (scrollCapture) scrollCapture.cleanup();
      if (nextBaseHash && nextBaseHash !== state.baseHash) {
        showConflictNotice({
          currentHash: nextBaseHash,
          sourceGeneration: data.sourceGeneration || state.sourceGeneration,
          projectionHash: data.projectionHash || null,
          reason: data.reason || 'changed',
        });
      }
      return false;
    }

    if (!isManual && isEditorDirty()) {
      if (scrollCapture) scrollCapture.cleanup();
      if (nextBaseHash && nextBaseHash !== state.baseHash) {
        showConflictNotice({
          currentHash: nextBaseHash,
          sourceGeneration: data.sourceGeneration || state.sourceGeneration,
          projectionHash: data.projectionHash || null,
          reason: data.reason || 'changed',
        });
      }
      return false;
    }

    if (!data || !data.record || typeof data.record !== 'object') {
      if (scrollCapture) scrollCapture.cleanup();
      return false;
    }

    var ownScrollCapture = scrollCapture || captureEditorScrollPosition();

    // Apply complete entity record atomically using the 6th clearedEdits argument
    // (no editPost(), no resetBlocks(), no context query -> leaves isEditedPostDirty() === false)
    var coreSelect = getCoreSelect();
    var coreDispatch = getCoreDispatch();
    var capturedEdits =
      coreSelect && typeof coreSelect.getEntityRecordEdits === 'function'
        ? coreSelect.getEntityRecordEdits('postType', state.postType, state.postId)
        : undefined;

    var applyRecords = function () {
      if (data.mediaRecord && typeof data.mediaRecord === 'object' && data.mediaRecord.id) {
        coreDispatch.receiveEntityRecords('root', 'media', data.mediaRecord);
      }
      coreDispatch.receiveEntityRecords(
        'postType',
        state.postType,
        data.record,
        undefined,
        false,
        capturedEdits
      );
    };

    var prevReloading = state.reloading;
    state.reloading = true;
    try {
      if (typeof wp.data.batch === 'function') {
        wp.data.batch(applyRecords);
      } else {
        applyRecords();
      }
    } finally {
      state.reloading = prevReloading;
    }

    state.pollGeneration += 1;
    if (typeof data.key === 'string' && data.key) {
      state.key = data.key;
    }
    if (nextBaseHash) {
      state.baseHash = nextBaseHash;
    }
    if (typeof data.sourceGeneration === 'string' && data.sourceGeneration) {
      state.sourceGeneration = data.sourceGeneration;
    }
    if (typeof data.projectionHash === 'string' && data.projectionHash) {
      state.projectionHash = data.projectionHash;
    }
    if (typeof data.revision === 'number') {
      state.revision = data.revision;
    }

    state.baselineContent = safeGetEditedPostContent();
    state.userTouchedDom = false;
    clearConflictNotice();
    clearInvalidNotice();
    clearOfflineNotice();
    removeNotice(RECOVERY_NOTICE_ID);

    window.dispatchEvent(
      new CustomEvent('gutendocs:snapshot-updated', {
        detail: Object.assign({}, data, {
          baseHash: state.baseHash,
          acceptedRefresh: true,
        }),
      })
    );

    ownScrollCapture.restoreIfUnmoved();

    // Verify clean invariant after render without ever force-clearing edits if it fails
    var revAfterApply = state.localInputRev;
    window.requestAnimationFrame(function () {
      if (state.unloading || state.localInputRev !== revAfterApply) {
        return;
      }
      state.baselineContent = safeGetEditedPostContent();
      if (isEditorDirty()) {
        var notices = getNoticesDispatch();
        if (notices && notices.createWarningNotice) {
          notices.createWarningNotice(
            'Reloaded from disk, but the editor still reports unsaved changes. Refresh the page if you did not make edits.',
            {
              id: RECOVERY_NOTICE_ID,
              isDismissible: true,
            }
          );
        }
      }
    });

    if (isManual) {
      var notices = getNoticesDispatch();
      if (notices && notices.createSuccessNotice) {
        notices.createSuccessNotice('Reloaded latest changes from disk.', {
          type: 'snackbar',
        });
      }
    }
    return true;
  }

  async function applyReloadFromDisk(opts) {
    var isManual = Boolean(opts && opts.isManual);
    if (state.reloading || state.saving || state.retired || !state.postId || !state.key) {
      return false;
    }
    if (isEditorSavingOrAutosaving()) {
      return false;
    }
    if (!isManual && isEditorDirty()) {
      return false;
    }

    var idAtStart = state.postId;
    var typeAtStart = state.postType;
    var keyAtStart = state.key;
    var revAtStart = state.localInputRev;
    var genAtStart = state.pollGeneration;
    var scrollCapture = captureEditorScrollPosition();

    state.reloading = true;
    try {
      var headers = {};
      if (state.sourceGeneration) {
        headers['X-Gutendocs-Source-Generation'] = state.sourceGeneration;
      }
      var data = await wp.apiFetch({
        path: '/gutendocs/v1/reload/' + String(idAtStart),
        method: 'POST',
        headers: headers,
      });

      // Re-verify identity, generation, in-flight save, and local edits after async I/O
      if (
        state.unloading ||
        state.retired ||
        state.saving ||
        isEditorSavingOrAutosaving() ||
        state.postId !== idAtStart ||
        state.postType !== typeAtStart ||
        state.key !== keyAtStart ||
        state.pollGeneration !== genAtStart
      ) {
        scrollCapture.cleanup();
        return false;
      }

      return applyReceivedReloadData(data, {
        isManual: isManual,
        revAtStart: revAtStart,
        scrollCapture: scrollCapture,
      });
    } catch (err) {
      state.lastReloadError = err && err.message ? String(err.message) : String(err);
      scrollCapture.cleanup();
      var status = err && (err.data && err.data.status ? err.data.status : err.status);
      var gd = err && err.data && err.data.gutendocs ? err.data.gutendocs : null;
      if (status === 409 && gd && (gd.retired || gd.exists === false)) {
        enterDeletedState();
        return false;
      }
      if (status === 422 && gd) {
        enterInvalidState(gd.diagnostics, err.message);
        return false;
      }
      if (isManual) {
        var noticesErr = getNoticesDispatch();
        if (noticesErr && noticesErr.createErrorNotice) {
          noticesErr.createErrorNotice(
            'Failed to reload from disk: ' + (err && err.message ? err.message : String(err))
          );
        }
      }
      return false;
    } finally {
      state.reloading = false;
    }
  }

  function updateStateFromSaveResponse(result) {
    if (!result || typeof result !== 'object') return;
    if (typeof result.id === 'number' && result.id > 0) {
      if (state.postId === 0) {
        state.postId = result.id;
      } else if (result.id !== state.postId) {
        return;
      }
    }
    var gd = result.gutendocs;
    if (!gd || typeof gd !== 'object') return;

    if (typeof gd.key === 'string' && gd.key.length > 0) {
      state.key = gd.key;
    }
    if (typeof gd.baseHash === 'string' && gd.baseHash.length > 0) {
      state.baseHash = gd.baseHash;
    }
    if (typeof gd.sourceGeneration === 'string' && gd.sourceGeneration.length > 0) {
      state.sourceGeneration = gd.sourceGeneration;
    }
    if (typeof gd.projectionHash === 'string' && gd.projectionHash.length > 0) {
      state.projectionHash = gd.projectionHash;
    }
    if (typeof gd.revision === 'number' && gd.revision > 0) {
      state.revision = gd.revision;
    }
    state.baselineContent = safeGetEditedPostContent();
    state.userTouchedDom = false;
    clearConflictNotice();
    clearInvalidNotice();
    clearOfflineNotice();
    removeNotice(RECOVERY_NOTICE_ID);

    window.dispatchEvent(
      new CustomEvent('gutendocs:snapshot-updated', {
        detail: Object.assign({}, gd, { acceptedRefresh: true }),
      })
    );
  }

  // API Fetch middleware:
  // 1. Protect dirty tabs from unrelated background GET refetches replacing baseline.
  // 2. Attach version tuple V = (key, sourceGeneration, baseHash) on every tracked mutation.
  // 3. Attach one-shot overwrite headers + complete tab snapshot on explicit overwrite.
  // 4. Advance V ONLY on matching successful mutation responses; handle 409/422 cleanly.
  wp.apiFetch.use(async function (options, next) {
    var method = (options && options.method ? options.method : 'GET').toUpperCase();
    var logicalPath = extractLogicalRestPath(options);

    // Filter unrelated background GET refetches while dirty with an active external change/error
    if (
      method === 'GET' &&
      state.hydrated &&
      isTargetPostItemPath(logicalPath) &&
      isEditorDirty() &&
      (state.pendingConflict || state.retired || state.invalidActive)
    ) {
      var coreSel = getCoreSelect();
      var cachedRecord =
        coreSel && typeof coreSel.getEntityRecord === 'function'
          ? coreSel.getEntityRecord('postType', state.postType, state.postId)
          : null;
      if (cachedRecord) {
        return cachedRecord;
      }
    }

    var isMutation = isTargetPostMutation(options);
    if (!isMutation) {
      return next(options);
    }

    if (state.retired) {
      var retiredErr = new Error(DELETED_RESCUE_COPY);
      retiredErr.code = 'gutendocs_document_retired';
      retiredErr.data = { status: 409, gutendocs: { retired: true, exists: false, key: state.key } };
      throw retiredErr;
    }

    var nextOptions = Object.assign({}, options);
    var headers = Object.assign({}, nextOptions.headers || {});
    if (state.key) {
      headers['X-Gutendocs-Key'] = state.key;
    }
    if (state.baseHash) {
      headers['X-Gutendocs-Base-Hash'] = state.baseHash;
    }
    if (state.sourceGeneration) {
      headers['X-Gutendocs-Source-Generation'] = state.sourceGeneration;
    }

    // Consume one-shot overwrite intent strictly once on non-DELETE saves and send COMPLETE tab snapshot
    var overwriteIntent = method !== 'DELETE' ? state.pendingOverwrite : null;
    if (overwriteIntent && overwriteIntent.hash) {
      state.pendingOverwrite = null;
      headers['X-Gutendocs-Overwrite-Hash'] = overwriteIntent.hash;
      if (overwriteIntent.generation) {
        headers['X-Gutendocs-Overwrite-Generation'] = overwriteIntent.generation;
      }
      nextOptions = withUpdatedRequestPayload(nextOptions, function (existingData) {
        return buildCompleteTabSnapshotPayload(existingData);
      });
    }
    nextOptions.headers = headers;

    state.saving = true;
    state.pollGeneration += 1;

    try {
      var result = await next(nextOptions);
      state.pollGeneration += 1;
      if (method === 'DELETE') {
        enterDeletedState();
      } else {
        updateStateFromSaveResponse(result);
      }
      return result;
    } catch (err) {
      state.pendingOverwrite = null;
      var status = err && (err.data && err.data.status ? err.data.status : err.status);
      var gd = err && err.data && err.data.gutendocs ? err.data.gutendocs : null;

      if (status === 409 && gd) {
        if (gd.retired || gd.exists === false) {
          enterDeletedState();
        } else if (gd.code !== 'IMPACT_STALE' && gd.code !== 'RENAME_BLOCKED') {
          showConflictNotice({
            currentHash: gd.currentHash,
            sourceGeneration: gd.sourceGeneration,
            projectionHash: gd.projectionHash,
            reason: 'changed',
            message: err.message,
          });
        }
      } else if (status === 422 && gd && Array.isArray(gd.diagnostics)) {
        enterInvalidState(gd.diagnostics, err.message);
      }
      throw err;
    } finally {
      state.saving = false;
      scheduleNextPoll(baseIntervalMs);
    }
  });

  function clearPollTimer() {
    if (state.pollTimer !== null) {
      window.clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function activePollIntervalMs() {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      return hiddenIntervalMs;
    }
    return baseIntervalMs;
  }

  function scheduleNextPoll(delayMs) {
    clearPollTimer();
    if (state.unloading || state.retired) {
      return;
    }
    var ms = Math.max(300, Number(delayMs) || activePollIntervalMs());
    state.pollTimer = window.setTimeout(function () {
      state.pollTimer = null;
      pollStatus();
    }, ms);
  }

  async function checkGatewayChangeHint(key, baseHash, sourceGeneration, projectionHash) {
    if (typeof window.fetch !== 'function') {
      return null;
    }
    var params = new URLSearchParams();
    params.set('key', key);
    if (baseHash) params.set('baseHash', baseHash);
    if (sourceGeneration) params.set('sourceGeneration', sourceGeneration);
    if (projectionHash) params.set('projectionHash', projectionHash);

    var response = await window.fetch('/_gutendocs/poll?' + params.toString(), {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (!response.ok) {
      if (response.status === 404 || response.status === 405) {
        return null; // Fallback to full WP REST status endpoint
      }
      throw new Error('Gateway poll failed with HTTP ' + String(response.status));
    }
    return response.json();
  }

  async function pollStatus(forceFull) {
    if (state.unloading || state.retired) {
      return;
    }
    if (state.pollInFlight || state.saving || state.reloading || isEditorSavingOrAutosaving()) {
      scheduleNextPoll(activePollIntervalMs());
      return;
    }
    if (!state.postId || !state.key) {
      scheduleNextPoll(activePollIntervalMs());
      return;
    }

    state.pollInFlight = true;
    var genAtStart = state.pollGeneration;
    var idAtStart = state.postId;
    var keyAtStart = state.key;
    var revAtStart = state.localInputRev;
    var cleanAtStart = !isEditorDirty() && !state.isComposing;

    try {
      // Lightweight <2ms gateway check while idle so single-threaded PHP-WASM stays free
      // until an actual disk change/error occurs (all document reads still go through WP REST).
      if (!forceFull && !state.invalidActive && !state.pendingConflict) {
        var hint = await checkGatewayChangeHint(
          keyAtStart,
          state.baseHash,
          state.sourceGeneration,
          state.projectionHash
        );
        if (hint && typeof hint === 'object') {
          state.offlineBackoffMs = baseIntervalMs;
          clearOfflineNotice();
          if (hint.status === 'settling') {
            scheduleNextPoll(150);
            return;
          }
          if (!hint.changed) {
            state.lastPollResult = {
              status: 'ok',
              reason: 'unchanged',
              currentHash: state.baseHash,
              projectionHash: state.projectionHash,
              refreshed: false,
            };
            return;
          }
        }
      }

      // Re-check clean state right before firing the single WP REST status/refresh call
      cleanAtStart = !isEditorDirty() && !state.isComposing && state.localInputRev === revAtStart;

      var headers = {};
      if (state.baseHash) {
        headers['X-Gutendocs-Base-Hash'] = state.baseHash;
      }
      if (state.sourceGeneration) {
        headers['X-Gutendocs-Source-Generation'] = state.sourceGeneration;
      }
      if (state.projectionHash) {
        headers['X-Gutendocs-Projection-Hash'] = state.projectionHash;
      }

      // Clean tabs request inline record on change so clean auto-refresh completes in ONE PHP/WASM round-trip
      var statusPath =
        '/gutendocs/v1/status/' + String(idAtStart) + (cleanAtStart ? '?includeRecord=1' : '');

      var res = await wp.apiFetch({
        path: statusPath,
        method: 'GET',
        headers: headers,
      });

      state.lastPollResult = res
        ? {
            status: res.status,
            reason: res.reason,
            currentHash: res.currentHash,
            projectionHash: res.projectionHash,
            refreshed: Boolean(res.refreshed),
          }
        : null;

      // Connection is healthy
      state.offlineBackoffMs = baseIntervalMs;
      clearOfflineNotice();

      // Drop stale poll response if identity changed or a save/reload ran concurrently
      if (
        !res ||
        state.unloading ||
        state.saving ||
        state.reloading ||
        isEditorSavingOrAutosaving() ||
        state.postId !== idAtStart ||
        state.key !== keyAtStart ||
        genAtStart !== state.pollGeneration
      ) {
        return;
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
        // File is actively mid-save on disk: retry quickly without flashing an error
        scheduleNextPoll(Math.min(400, baseIntervalMs));
        return;
      }

      if (res.status === 'ok') {
        // Recover cleanly from prior invalid state even when repaired bytes match prior baseHash
        if (state.invalidActive) {
          clearInvalidNotice();
        }
        if (state.pendingConflict) {
          clearConflictNotice();
        }
        // Never advance baseHash from status; ok only confirms our accepted baseline matches disk.
        return;
      }

      if (res.status === 'conflict') {
        if (state.invalidActive) {
          clearInvalidNotice();
        }

        var stillClean = !isEditorDirty() && !state.isComposing && state.localInputRev === revAtStart;

        // Fast single-request clean auto-refresh when still clean and inline record was returned!
        if (stillClean && res.refreshed && res.record && typeof res.record === 'object') {
          applyReceivedReloadData(res, {
            isManual: false,
            revAtStart: revAtStart,
            scrollCapture: null,
          });
          return;
        }

        // Fallback to explicit POST /reload if clean but inline record was not requested/returned
        if (stillClean) {
          await applyReloadFromDisk({ isManual: false });
          return;
        }

        // Media/projection-only change (Markdown byte hash unchanged) while editor is dirty:
        // do NOT raise a false Markdown conflict or authorize overwriting Markdown.
        if (res.reason === 'projection-changed' && res.currentHash === state.baseHash) {
          return;
        }

        // Dirty editor (including typing mid-request!) with changed Markdown bytes:
        // preserve EVERY unsaved edit and show non-dismissible conflict warning.
        if (
          !state.pendingConflict ||
          state.pendingConflict.currentHash !== res.currentHash ||
          state.pendingConflict.sourceGeneration !== res.sourceGeneration
        ) {
          showConflictNotice({
            currentHash: res.currentHash,
            sourceGeneration: res.sourceGeneration,
            projectionHash: res.projectionHash,
            reason: res.reason || 'changed',
            message: res.message,
          });
        }
      }
    } catch (_) {
      // Offline / transient disconnect: preserve unsaved work, back off, never retry saves
      showOfflineNotice();
      state.offlineBackoffMs = Math.min(15000, Math.max(baseIntervalMs * 2, state.offlineBackoffMs * 2));
    } finally {
      state.pollInFlight = false;
      if (!state.unloading && !state.retired && state.pollTimer === null) {
        scheduleNextPoll(state.offlineNoticeActive ? state.offlineBackoffMs : activePollIntervalMs());
      }
    }
  }

  // Subscribe to tracked edit state changes (by value/reference diff, not every store dispatch)
  var lastTrackedEditsRef = null;
  var lastTrackedDirty = false;
  var lastTrackedContent = null;
  var lastTrackedPendingMove = false;

  var unsubscribeStore = wp.data.subscribe(function () {
    var ed = getEditorSelect();
    var core = getCoreSelect();
    if (!ed || !core) return;

    if (!state.hydrated) {
      var currentPost = ed.getCurrentPost ? ed.getCurrentPost() : null;
      if (currentPost && currentPost.id) {
        state.hydrated = true;
        if (state.postId === 0) {
          state.postId = Number(currentPost.id) || 0;
        }
        state.baselineContent = safeGetEditedPostContent();
        lastTrackedContent = state.baselineContent;
        lastTrackedDirty = isEditorDirty();
        lastTrackedEditsRef =
          core.getEntityRecordEdits && state.postId > 0
            ? core.getEntityRecordEdits('postType', state.postType, state.postId)
            : null;
        lastTrackedPendingMove = hasPendingRenameMove();

        // Apply initial retired or invalid state pinned on first load
        if (state.retired) {
          enterDeletedState();
        } else if (state.invalidActive) {
          enterInvalidState(state.invalidDiagnostics, gutendocsEditorState.initialMessage);
        }
      }
      return;
    }

    var currentEditsRef =
      core.getEntityRecordEdits && state.postId > 0
        ? core.getEntityRecordEdits('postType', state.postType, state.postId)
        : null;
    var currentDirty = isEditorDirty();
    var currentContent = safeGetEditedPostContent();
    var currentPendingMove = hasPendingRenameMove();

    // While clean and before user DOM interaction, keep baselineContent synced as Gutenberg finishes hydrating blocks
    if (!currentDirty && !state.userTouchedDom && currentContent !== null) {
      state.baselineContent = currentContent;
    }

    var changed =
      currentEditsRef !== lastTrackedEditsRef ||
      currentDirty !== lastTrackedDirty ||
      (state.userTouchedDom && currentContent !== lastTrackedContent) ||
      currentPendingMove !== lastTrackedPendingMove;

    if (!changed) {
      return;
    }

    var wasDirty = lastTrackedDirty;
    lastTrackedEditsRef = currentEditsRef;
    lastTrackedDirty = currentDirty;
    lastTrackedContent = currentContent;
    lastTrackedPendingMove = currentPendingMove;

    if (!state.reloading && (currentDirty || state.userTouchedDom)) {
      state.localInputRev += 1;
    }

    // If user undid all edits back to clean while a disk change was pending, re-evaluate immediately!
    if (wasDirty && !currentDirty && state.pendingConflict && !state.saving && !state.reloading && !state.retired) {
      applyReloadFromDisk({ isManual: false });
    }
  });

  // Track IME composition and live DOM input on both main document and editor canvas iframe
  function attachCompositionListeners(doc) {
    if (!doc || doc.__gutendocsCompositionBound) return;
    doc.__gutendocsCompositionBound = true;
    doc.addEventListener('compositionstart', function () {
      state.isComposing = true;
      state.userTouchedDom = true;
      state.localInputRev += 1;
    });
    doc.addEventListener('compositionend', function () {
      state.isComposing = false;
      state.localInputRev += 1;
    });
    doc.addEventListener(
      'input',
      function () {
        if (!state.reloading) {
          state.userTouchedDom = true;
          state.localInputRev += 1;
        }
      },
      true
    );
  }

  attachCompositionListeners(document);

  var trackedCanvasIframe = null;
  function bindCanvasIframeIfReady() {
    if (
      trackedCanvasIframe &&
      trackedCanvasIframe.isConnected &&
      trackedCanvasIframe.contentDocument &&
      trackedCanvasIframe.contentDocument.__gutendocsCompositionBound
    ) {
      return;
    }
    var iframe = document.querySelector('iframe[name="editor-canvas"]');
    if (!iframe) {
      trackedCanvasIframe = null;
      return;
    }
    if (trackedCanvasIframe !== iframe) {
      trackedCanvasIframe = iframe;
      iframe.addEventListener('load', function () {
        if (iframe.contentDocument) {
          attachCompositionListeners(iframe.contentDocument);
        }
      });
    }
    if (iframe.contentDocument) {
      attachCompositionListeners(iframe.contentDocument);
    }
  }

  bindCanvasIframeIfReady();

  var iframeObserver = null;
  if (typeof MutationObserver !== 'undefined') {
    iframeObserver = new MutationObserver(bindCanvasIframeIfReady);
    iframeObserver.observe(document.body || document.documentElement, {
      childList: true,
      subtree: true,
    });
  }

  function handleReconnectOrFocus() {
    if (state.unloading || state.retired) return;
    if (typeof document.visibilityState === 'string' && document.visibilityState === 'hidden') {
      return;
    }
    state.offlineBackoffMs = baseIntervalMs;
    clearPollTimer();
    pollStatus();
  }

  window.addEventListener('online', handleReconnectOrFocus);
  window.addEventListener('focus', handleReconnectOrFocus);
  document.addEventListener('visibilitychange', handleReconnectOrFocus);

  window.addEventListener('beforeunload', function () {
    state.unloading = true;
    clearPollTimer();
    window.removeEventListener('online', handleReconnectOrFocus);
    window.removeEventListener('focus', handleReconnectOrFocus);
    document.removeEventListener('visibilitychange', handleReconnectOrFocus);
    if (typeof unsubscribeStore === 'function') {
      unsubscribeStore();
    }
    if (iframeObserver) {
      iframeObserver.disconnect();
    }
  });

  // Expose read-only diagnostics/testing hook (no secrets, strictly tab sync metadata)
  window.gutendocsEditorSync = {
    getState: function () {
      return {
        postId: state.postId,
        postType: state.postType,
        key: state.key,
        baseHash: state.baseHash,
        sourceGeneration: state.sourceGeneration,
        projectionHash: state.projectionHash,
        retired: state.retired,
        invalidActive: state.invalidActive,
        isDirty: isEditorDirty(),
        pendingConflict: state.pendingConflict,
        offline: state.offlineNoticeActive,
        lastPollResult: state.lastPollResult,
        lastReloadError: state.lastReloadError,
      };
    },
    pollNow: function (forceFull) {
      return pollStatus(Boolean(forceFull));
    },
  };

  scheduleNextPoll(baseIntervalMs);
})();
