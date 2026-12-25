/* global wp, gutendocsWriterPreviewState, gutendocsEditorState */
(function () {
  'use strict';

  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return;
  }

  var initialConfig =
    typeof gutendocsWriterPreviewState !== 'undefined' && gutendocsWriterPreviewState
      ? gutendocsWriterPreviewState
      : typeof gutendocsEditorState !== 'undefined' && gutendocsEditorState
        ? gutendocsEditorState
        : null;

  if (!initialConfig && (typeof wp === 'undefined' || !wp.data)) {
    return;
  }

  var PREVIEW_BASE_PATH =
    (initialConfig && typeof initialConfig.previewBasePath === 'string' && initialConfig.previewBasePath)
      ? initialConfig.previewBasePath.replace(/\/+$/, '')
      : '/_gutendocs/preview';
  var POLL_INTERVAL_MS = Math.max(250, Number(initialConfig && initialConfig.pollIntervalMs) || 1000);
  var MAX_BACKOFF_MS = 15000;
  var MESSAGE_CHANNEL = 'gutendocs-preview';

  var UNSAVED_FIRST_NOTICE_ID = 'gutendocs-writer-preview-unsaved-notice';
  var POPUP_BLOCKED_NOTICE_ID = 'gutendocs-writer-preview-popup-notice';
  var FAILED_NOTICE_ID = 'gutendocs-writer-preview-failed-notice';
  var EXPIRED_NOTICE_ID = 'gutendocs-writer-preview-expired-notice';

  var COPY = {
    UNSAVED_FIRST: 'Save this page first to preview the static result.',
    DIRTY_WARNING: 'Preview shows the last saved version on disk. Your unsaved edits stay in this tab.',
    SAVED_TO_MARKDOWN: 'Saved to Markdown',
    PREVIEWED_LOCALLY: 'Previewed locally',
    DEPLOY_SEPARATELY: 'Deploy separately with gutendocs deploy',
    IDLE_ACTION: 'Preview saved page',
    STALE_LABEL: 'Preview outdated',
    PREVIOUS_OUTDATED: 'Previous preview · outdated',
    OFFLINE_LABEL: 'Cannot verify preview',
    SESSION_EXPIRED: 'Edit session expired. Reopen the launch link from gutendocs edit.',
    RETIRED_MESSAGE: 'This file was deleted or moved on disk and cannot be previewed.',
    DRAFT_BANNER: 'Draft preview · includes drafts excluded from published builds',
  };

  function parseLocalizedBool(value, defaultValue) {
    if (value === undefined || value === null) {
      return Boolean(defaultValue);
    }
    if (typeof value === 'boolean') {
      return value;
    }
    if (typeof value === 'number') {
      return value !== 0;
    }
    if (typeof value === 'string') {
      var normalized = value.trim().toLowerCase();
      if (normalized === '' || normalized === '0' || normalized === 'false') {
        return false;
      }
      if (normalized === '1' || normalized === 'true') {
        return true;
      }
    }
    return Boolean(value);
  }

  var initialRetired = parseLocalizedBool(initialConfig && initialConfig.retired, false);
  var initialPreviewEnabled = parseLocalizedBool(initialConfig && initialConfig.previewEnabled, true);

  var state = {
    postId: Number(initialConfig && initialConfig.postId) || 0,
    postType: String((initialConfig && initialConfig.postType) || 'page'),
    key: String((initialConfig && initialConfig.key) || ''),
    sourceGeneration: String((initialConfig && initialConfig.sourceGeneration) || ''),
    retired: initialRetired,
    previewEnabled: initialPreviewEnabled,
    previewUnavailable: !initialPreviewEnabled,
    listUrl: String((initialConfig && initialConfig.listUrl) || '/wp-admin/edit.php?post_type=page'),
    hasAcknowledgedSave: Boolean(
      initialConfig &&
      initialConfig.key &&
      initialConfig.sourceGeneration &&
      !initialRetired
    ),
    savedToMarkdown: Boolean(
      initialConfig &&
      initialConfig.key &&
      initialConfig.sourceGeneration &&
      !initialRetired
    ),
    isComposing: false,
    wasSaving: false,
    wasDirty: false,
    previewStatus: {
      state: 'idle',
      stage: null,
      scope: null,
      revision: null,
      url: null,
      error: null,
    },
    offline: false,
    sessionExpired: false,
    backoffMs: POLL_INTERVAL_MS,
    pollTimer: null,
    pollInFlight: false,
    requestSeq: 0,
    dirtyDialogOpen: false,
    dirtyDialogSource: null,
    popupBlockedUrl: null,
    unsavedNoticeMessage: null,
    lastActivation: null,
    unloading: false,
  };

  var uiListeners = new Set();
  var pendingHandshakes = [];
  var openedPreviewWindows = new Set();
  var syncingSnackbar = false;
  var unsubscribeStore = null;

  var lastLoadersFalse = null;
  var lastLoadersFalseLen = -1;
  var lastLoadersTrue = null;
  var lastLoadersTrueLen = -1;
  var lastCmdsFalse = null;
  var lastCmdsFalseLen = -1;
  var lastCmdsTrue = null;
  var lastCmdsTrueLen = -1;
  var lastNoticesRef = null;
  var lastNoticesLen = -1;
  var lastNoticeTail = null;
  var lastNoticesIdentity = '';

  function notifyUi() {
    uiListeners.forEach(function (listener) {
      try {
        listener();
      } catch (_) {
        // ignore listener errors
      }
    });
  }

  function getEditorSelect() {
    return typeof wp !== 'undefined' && wp.data && typeof wp.data.select === 'function'
      ? wp.data.select('core/editor')
      : null;
  }

  function getCoreSelect() {
    return typeof wp !== 'undefined' && wp.data && typeof wp.data.select === 'function'
      ? wp.data.select('core')
      : null;
  }

  function getNoticesSelect() {
    return typeof wp !== 'undefined' && wp.data && typeof wp.data.select === 'function'
      ? wp.data.select('core/notices')
      : null;
  }

  function getNoticesDispatch() {
    return typeof wp !== 'undefined' && wp.data && typeof wp.data.dispatch === 'function'
      ? wp.data.dispatch('core/notices')
      : null;
  }

  function getCommandsSelect() {
    return typeof wp !== 'undefined' && wp.data && typeof wp.data.select === 'function'
      ? wp.data.select('core/commands')
      : null;
  }

  function getCommandsDispatch() {
    return typeof wp !== 'undefined' && wp.data && typeof wp.data.dispatch === 'function'
      ? wp.data.dispatch('core/commands')
      : null;
  }

  function removeNotice(id) {
    var notices = getNoticesDispatch();
    if (notices && typeof notices.removeNotice === 'function') {
      notices.removeNotice(id);
    }
  }

  function syncIdentityFromSources() {
    var changed = false;

    if (
      typeof window.gutendocsEditorSync === 'object' &&
      window.gutendocsEditorSync &&
      typeof window.gutendocsEditorSync.getState === 'function'
    ) {
      try {
        var syncState = window.gutendocsEditorSync.getState();
        if (syncState && typeof syncState === 'object') {
          if (typeof syncState.postId === 'number' && syncState.postId > 0 && syncState.postId !== state.postId) {
            state.postId = syncState.postId;
            changed = true;
          }
          if (typeof syncState.postType === 'string' && syncState.postType && syncState.postType !== state.postType) {
            state.postType = syncState.postType;
            changed = true;
          }
          if (typeof syncState.key === 'string' && syncState.key && syncState.key !== state.key) {
            state.key = syncState.key;
            changed = true;
          }
          if (
            typeof syncState.sourceGeneration === 'string' &&
            syncState.sourceGeneration &&
            syncState.sourceGeneration !== state.sourceGeneration
          ) {
            state.sourceGeneration = syncState.sourceGeneration;
            changed = true;
          }
          if (Boolean(syncState.retired) !== state.retired) {
            state.retired = Boolean(syncState.retired);
            changed = true;
          }
        }
      } catch (_) {
        // ignore
      }
    }

    var ed = getEditorSelect();
    if (ed && typeof ed.getCurrentPost === 'function') {
      try {
        var currentPost = ed.getCurrentPost();
        if (currentPost && typeof currentPost === 'object') {
          if (typeof currentPost.id === 'number' && currentPost.id > 0 && state.postId === 0) {
            state.postId = currentPost.id;
            changed = true;
          }
          if (typeof currentPost.type === 'string' && currentPost.type && !state.postType) {
            state.postType = currentPost.type;
            changed = true;
          }
          var gd = currentPost.gutendocs;
          if (gd && typeof gd === 'object') {
            if (typeof gd.key === 'string' && gd.key && gd.key !== state.key) {
              state.key = gd.key;
              changed = true;
            }
            if (
              typeof gd.sourceGeneration === 'string' &&
              gd.sourceGeneration &&
              gd.sourceGeneration !== state.sourceGeneration
            ) {
              state.sourceGeneration = gd.sourceGeneration;
              changed = true;
            }
            if (Boolean(gd.retired) !== state.retired) {
              state.retired = Boolean(gd.retired);
              changed = true;
            }
          }
        }
      } catch (_) {
        // ignore
      }
    }

    var hasIdentity = Boolean(state.key && state.sourceGeneration && !state.retired);
    if (hasIdentity && !state.hasAcknowledgedSave) {
      state.hasAcknowledgedSave = true;
      state.unsavedNoticeMessage = null;
      removeNotice(UNSAVED_FIRST_NOTICE_ID);
      changed = true;
    }

    return changed;
  }

  function isSavingNow() {
    if (
      typeof window.gutendocsEditorSync === 'object' &&
      window.gutendocsEditorSync &&
      typeof window.gutendocsEditorSync.getState === 'function'
    ) {
      try {
        var syncState = window.gutendocsEditorSync.getState();
        if (syncState && syncState.isSaving) {
          return true;
        }
      } catch (_) {
        // ignore
      }
    }
    var ed = getEditorSelect();
    if (!ed) return false;
    try {
      var saving = Boolean(ed.isSavingPost && ed.isSavingPost());
      var autosaving = Boolean(ed.isAutosavingPost && ed.isAutosavingPost());
      return saving && !autosaving;
    } catch (_) {
      return false;
    }
  }

  function hasPendingRenameMove() {
    return Boolean(
      window.gutendocsRenameImpactBridge &&
      typeof window.gutendocsRenameImpactBridge.hasPendingMove === 'function' &&
      window.gutendocsRenameImpactBridge.hasPendingMove()
    );
  }

  function isDirtyNow() {
    if (
      typeof window.gutendocsEditorSync === 'object' &&
      window.gutendocsEditorSync &&
      typeof window.gutendocsEditorSync.getState === 'function'
    ) {
      try {
        var syncState = window.gutendocsEditorSync.getState();
        if (syncState && syncState.isDirty) {
          return true;
        }
      } catch (_) {
        // ignore
      }
    }

    var ed = getEditorSelect();
    if (ed && typeof ed.isEditedPostDirty === 'function') {
      try {
        if (ed.isEditedPostDirty()) {
          return true;
        }
      } catch (_) {
        // ignore
      }
    }

    var core = getCoreSelect();
    if (core && state.postId > 0 && state.postType) {
      try {
        if (typeof core.getEntityRecordNonTransientEdits === 'function') {
          var edits = core.getEntityRecordNonTransientEdits('postType', state.postType, state.postId);
          if (edits && typeof edits === 'object' && Object.keys(edits).length > 0) {
            return true;
          }
        } else if (
          typeof core.hasEditsForEntityRecord === 'function' &&
          core.hasEditsForEntityRecord('postType', state.postType, state.postId)
        ) {
          return true;
        }
      } catch (_) {
        // ignore
      }
    }

    if (hasPendingRenameMove()) {
      return true;
    }
    if (state.isComposing) {
      return true;
    }
    return false;
  }

  function buildViewUrl(key, sourceGeneration) {
    var k = typeof key === 'string' ? key : state.key;
    var g = typeof sourceGeneration === 'string' ? sourceGeneration : state.sourceGeneration;
    if (!k || !g) {
      return '';
    }
    return (
      PREVIEW_BASE_PATH +
      '/view?key=' +
      encodeURIComponent(k) +
      '&sourceGeneration=' +
      encodeURIComponent(g)
    );
  }

  function formatPreviewError(error) {
    if (!error) {
      return 'Preview build failed.';
    }
    if (typeof error === 'string') {
      return error.trim() || 'Preview build failed.';
    }
    var parts = [];
    var loc = '';
    if (error.file) {
      loc = String(error.file);
      if (error.line) {
        loc += ':' + String(error.line);
        if (error.column) {
          loc += ':' + String(error.column);
        }
      }
    }
    var msg = typeof error.message === 'string' ? error.message.trim() : '';
    if (loc && msg && msg.indexOf(loc) !== 0 && msg.indexOf(String(error.file)) !== 0) {
      parts.push(loc + ': ' + msg);
    } else if (msg) {
      parts.push(msg);
    } else if (loc) {
      parts.push(loc + ': Preview build failed.');
    } else {
      parts.push('Preview build failed.');
    }
    if (error.hint && typeof error.hint === 'string') {
      var hint = error.hint.trim();
      if (hint && parts[0].indexOf(hint) === -1) {
        parts.push(hint);
      }
    }
    return parts.join(' ');
  }

  function computeStatusCopy() {
    if (state.retired) {
      return COPY.RETIRED_MESSAGE;
    }
    if (!state.key || !state.sourceGeneration) {
      return COPY.UNSAVED_FIRST;
    }
    if (state.sessionExpired) {
      return COPY.SESSION_EXPIRED;
    }
    if (state.offline) {
      return COPY.OFFLINE_LABEL;
    }
    var ps = state.previewStatus || { state: 'idle' };
    if (ps.state === 'building') {
      return ps.stage ? 'Building preview (' + String(ps.stage) + ')...' : 'Building preview...';
    }
    if (ps.state === 'current') {
      return COPY.PREVIEWED_LOCALLY;
    }
    if (ps.state === 'stale') {
      return COPY.STALE_LABEL;
    }
    if (ps.state === 'failed') {
      return ps.url || ps.revision ? COPY.PREVIOUS_OUTDATED : 'Preview failed';
    }
    return COPY.IDLE_ACTION;
  }

  function normalizeUrlForComparison(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
      return null;
    }
    try {
      var parsed = new URL(rawUrl, window.location.origin);
      return {
        href: parsed.href,
        origin: parsed.origin,
        pathname: parsed.pathname.replace(/\/+$/, '') || '/',
        search: parsed.search || '',
      };
    } catch (_) {
      return null;
    }
  }

  function urlsMatch(a, b) {
    var pa = normalizeUrlForComparison(a);
    var pb = normalizeUrlForComparison(b);
    if (!pa || !pb) return false;
    return pa.origin === pb.origin && pa.pathname === pb.pathname && pa.search === pb.search;
  }

  function isPreviewGatewayHref(rawHref) {
    var parsed = normalizeUrlForComparison(rawHref);
    if (!parsed) return false;
    if (parsed.origin !== window.location.origin) return false;
    return (
      parsed.pathname === PREVIEW_BASE_PATH + '/view' ||
      parsed.pathname.indexOf(PREVIEW_BASE_PATH + '/site/') === 0
    );
  }

  function isInsideClass(el, className) {
    if (!el) return false;
    if (typeof el.closest === 'function') {
      return Boolean(el.closest('.' + className));
    }
    var node = el;
    while (node) {
      if (node.classList && typeof node.classList.contains === 'function' && node.classList.contains(className)) {
        return true;
      }
      if (typeof node.className === 'string' && (' ' + node.className + ' ').indexOf(' ' + className + ' ') !== -1) {
        return true;
      }
      node = node.parentNode || null;
    }
    return false;
  }

  function isElementInsideCanvasContent(el) {
    return isInsideClass(el, 'block-editor-block-list__layout');
  }

  function isDevicePreviewControl(el) {
    if (!el) return false;
    var role = typeof el.getAttribute === 'function' ? el.getAttribute('role') : '';
    if (role === 'menuitemradio') {
      return true;
    }
    if (el.classList && typeof el.classList.contains === 'function') {
      if (
        el.classList.contains('editor-preview-dropdown__toggle') ||
        el.classList.contains('editor-preview-dropdown__button-resize')
      ) {
        return true;
      }
    }
    return false;
  }

  function findCandidateInteractiveElement(target) {
    if (!target) return null;
    if (typeof target.closest === 'function') {
      return target.closest('a, button, [role="menuitem"], [role="button"]');
    }
    var node = target;
    while (node) {
      var tag = node.tagName ? String(node.tagName).toUpperCase() : '';
      var role = typeof node.getAttribute === 'function' ? node.getAttribute('role') : '';
      if (tag === 'A' || tag === 'BUTTON' || role === 'menuitem' || role === 'button') {
        return node;
      }
      node = node.parentNode || null;
    }
    return null;
  }

  function isInterceptableControl(target) {
    var el = findCandidateInteractiveElement(target);
    if (!el) return null;

    if (typeof el.getAttribute === 'function' && el.getAttribute('data-gutendocs-preview-direct') === '1') {
      return null;
    }
    if (isDevicePreviewControl(el) || isElementInsideCanvasContent(el)) {
      return null;
    }

    syncIdentityFromSources();

    var targetAttr = typeof el.getAttribute === 'function' ? (el.getAttribute('target') || '') : '';
    var expectedPreviewTarget = state.postId > 0 ? 'wp-preview-' + String(state.postId) : '';

    // 1. PostPreviewMenuItem / PostPreviewButton target attribute (`wp-preview-<postId>`)
    if (
      (expectedPreviewTarget && targetAttr === expectedPreviewTarget) ||
      targetAttr.indexOf('wp-preview-') === 0
    ) {
      return { el: el, kind: 'preview-target' };
    }

    // 2. PostPreviewButton class names
    if (
      el.classList &&
      typeof el.classList.contains === 'function' &&
      (el.classList.contains('editor-post-preview') ||
        el.classList.contains('editor-header__post-preview-button'))
    ) {
      return { el: el, kind: 'preview-button' };
    }

    var href = typeof el.getAttribute === 'function' ? (el.getAttribute('href') || '') : (el.href || '');
    if (!href) {
      return null;
    }

    // Do not re-intercept the explicit popup-blocked fallback notice link; let native `<a target="_blank">` open.
    if (state.popupBlockedUrl && urlsMatch(href, state.popupBlockedUrl) && isInsideClass(el, 'components-notice')) {
      return null;
    }

    // 3. Any editor link already rewritten to `/_gutendocs/preview/view` (including snackbar or menu items)
    if (isPreviewGatewayHref(href)) {
      return { el: el, kind: 'preview-href' };
    }

    // 4. Match against WP editor selectors (preview link, current post link, published PostViewLink permalink)
    var ed = getEditorSelect();
    if (ed) {
      try {
        var previewLink =
          typeof ed.getEditedPostPreviewLink === 'function' ? ed.getEditedPostPreviewLink() : '';
        if (previewLink && urlsMatch(href, previewLink)) {
          return { el: el, kind: 'preview-selector-href' };
        }
      } catch (_) {
        // ignore
      }
      try {
        var permalink = typeof ed.getPermalink === 'function' ? ed.getPermalink() : '';
        if (permalink && urlsMatch(href, permalink)) {
          return { el: el, kind: 'view-permalink' };
        }
      } catch (_) {
        // ignore
      }
      try {
        var currentPost = typeof ed.getCurrentPost === 'function' ? ed.getCurrentPost() : null;
        if (currentPost && currentPost.link && urlsMatch(href, currentPost.link)) {
          return { el: el, kind: 'post-link' };
        }
      } catch (_) {
        // ignore
      }
    }

    return null;
  }

  function pruneWindowReferences() {
    var now = Date.now();
    var nextHandshakes = [];
    for (var i = 0; i < pendingHandshakes.length; i += 1) {
      var item = pendingHandshakes[i];
      var isClosed = false;
      try {
        isClosed = Boolean(!item.win || item.win.closed);
      } catch (_) {
        isClosed = false;
      }
      if (!item.consumed && !isClosed && now - item.createdAt < 60000) {
        nextHandshakes.push(item);
      }
    }
    pendingHandshakes = nextHandshakes;

    openedPreviewWindows.forEach(function (win) {
      try {
        if (!win || win.closed) {
          openedPreviewWindows.delete(win);
        }
      } catch (_) {
        // ignore
      }
    });
  }

  function showUnsavedFirstNotice() {
    state.unsavedNoticeMessage = COPY.UNSAVED_FIRST;
    var notices = getNoticesDispatch();
    if (notices && typeof notices.createWarningNotice === 'function') {
      notices.createWarningNotice(COPY.UNSAVED_FIRST, {
        id: UNSAVED_FIRST_NOTICE_ID,
        isDismissible: true,
      });
    }
    notifyUi();
  }

  function showPopupBlockedFallback(targetUrl) {
    state.popupBlockedUrl = targetUrl;
    var notices = getNoticesDispatch();
    if (notices && typeof notices.createWarningNotice === 'function') {
      notices.createWarningNotice(
        'Your browser blocked the preview tab. Use the link to open the static preview in a new tab.',
        {
          id: POPUP_BLOCKED_NOTICE_ID,
          isDismissible: true,
          actions: [
            {
              label: 'Open static preview',
              url: targetUrl,
              openInNewTab: true,
            },
          ],
        }
      );
    }
    notifyUi();
  }

  function openPreviewWindowNow() {
    syncIdentityFromSources();
    if (state.retired || !state.key || !state.sourceGeneration) {
      showUnsavedFirstNotice();
      return { opened: false, reason: 'no-identity' };
    }

    var targetUrl = buildViewUrl(state.key, state.sourceGeneration);
    state.popupBlockedUrl = null;
    removeNotice(POPUP_BLOCKED_NOTICE_ID);

    var previewWin = null;
    try {
      if (typeof window.open === 'function') {
        previewWin = window.open(targetUrl, '_blank');
      }
    } catch (_) {
      previewWin = null;
    }

    var blocked = false;
    try {
      blocked = Boolean(!previewWin || previewWin.closed);
    } catch (_) {
      blocked = !previewWin;
    }

    if (blocked) {
      showPopupBlockedFallback(targetUrl);
      return { opened: false, popupBlocked: true, url: targetUrl };
    }

    pruneWindowReferences();
    openedPreviewWindows.add(previewWin);
    pendingHandshakes.push({
      win: previewWin,
      key: state.key,
      sourceGeneration: state.sourceGeneration,
      consumed: false,
      createdAt: Date.now(),
    });

    try {
      if (typeof previewWin.focus === 'function') {
        previewWin.focus();
      }
    } catch (_) {
      // ignore
    }

    notifyUi();
    return { opened: true, url: targetUrl, win: previewWin };
  }

  function handlePreviewActivation(opts) {
    var source = opts && opts.source ? String(opts.source) : 'unknown';
    syncIdentityFromSources();

    var outcome;
    if (state.retired) {
      var notices = getNoticesDispatch();
      if (notices && typeof notices.createErrorNotice === 'function') {
        notices.createErrorNotice(COPY.RETIRED_MESSAGE, {
          id: UNSAVED_FIRST_NOTICE_ID,
          isDismissible: true,
        });
      }
      notifyUi();
      outcome = { opened: false, reason: 'retired' };
    } else if (isSavingNow()) {
      // Wait for active save acknowledgement before opening preview.
      notifyUi();
      outcome = { opened: false, reason: 'saving' };
    } else if (!state.key || !state.sourceGeneration) {
      // Brand-new unsaved page/post: clear actionable guidance, never dead-click or auto-save.
      showUnsavedFirstNotice();
      outcome = { opened: false, reason: 'unsaved-new' };
    } else if (isDirtyNow()) {
      // Unsaved edits on a saved document: warn clearly without auto-saving or discarding.
      state.dirtyDialogOpen = true;
      state.dirtyDialogSource = source;
      notifyUi();
      outcome = { opened: false, reason: 'dirty-warning' };
    } else {
      outcome = openPreviewWindowNow();
    }

    state.lastActivation = {
      source: source,
      opened: Boolean(outcome && outcome.opened),
      reason: outcome && outcome.reason ? outcome.reason : outcome && outcome.popupBlocked ? 'popup-blocked' : 'ok',
    };
    return outcome;
  }

  function closePreviewDropdownIfOpen(el) {
    if (!el || !isInsideClass(el, 'editor-preview-dropdown__popup')) {
      return;
    }
    try {
      if (typeof KeyboardEvent === 'function' && typeof el.dispatchEvent === 'function') {
        el.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            code: 'Escape',
            keyCode: 27,
            bubbles: true,
            cancelable: true,
          })
        );
      }
    } catch (_) {
      // ignore
    }
  }

  function confirmDirtyPreview() {
    state.dirtyDialogOpen = false;
    state.dirtyDialogSource = null;
    notifyUi();
    return openPreviewWindowNow();
  }

  function cancelDirtyPreview() {
    state.dirtyDialogOpen = false;
    state.dirtyDialogSource = null;
    notifyUi();
  }

  function onDocumentClickCapture(event) {
    if (!event || !state.previewEnabled || state.previewUnavailable) return;
    var match = isInterceptableControl(event.target);
    if (!match) return;

    event.preventDefault();
    event.stopPropagation();
    if (typeof event.stopImmediatePropagation === 'function') {
      event.stopImmediatePropagation();
    }
    closePreviewDropdownIfOpen(match.el);
    handlePreviewActivation({ source: 'dom:' + match.kind, event: event });
  }

  function onDocumentAuxClickCapture(event) {
    if (!event || !state.previewEnabled || state.previewUnavailable) return;
    // Intercept middle-click (button 1) so it does not bypass the safe opener to raw WP frontend.
    if (typeof event.button === 'number' && event.button !== 1) return;
    var match = isInterceptableControl(event.target);
    if (!match) return;

    event.preventDefault();
    event.stopPropagation();
    if (typeof event.stopImmediatePropagation === 'function') {
      event.stopImmediatePropagation();
    }
    closePreviewDropdownIfOpen(match.el);
    handlePreviewActivation({ source: 'auxclick:' + match.kind, event: event });
  }

  function onDocumentKeyDownCapture(event) {
    if (!event || !state.previewEnabled || state.previewUnavailable) return;
    var key = event.key || '';
    if (key !== 'Enter' && key !== ' ' && key !== 'Spacebar') return;
    var match = isInterceptableControl(event.target);
    if (!match) return;

    var tag = match.el && match.el.tagName ? String(match.el.tagName).toUpperCase() : '';
    var role =
      match.el && typeof match.el.getAttribute === 'function'
        ? String(match.el.getAttribute('role') || '')
        : '';
    if (tag === 'A' && role !== 'menuitem' && role !== 'button' && key !== 'Enter') {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    if (typeof event.stopImmediatePropagation === 'function') {
      event.stopImmediatePropagation();
    }
    closePreviewDropdownIfOpen(match.el);
    handlePreviewActivation({ source: 'keydown:' + match.kind, event: event });
  }

  function onWindowMessage(event) {
    if (!event || event.origin !== window.location.origin) {
      return;
    }
    var data = event.data;
    if (!data || typeof data !== 'object' || data.channel !== MESSAGE_CHANNEL) {
      return;
    }
    if (!event.source || typeof event.source.postMessage !== 'function') {
      return;
    }

    syncIdentityFromSources();
    pruneWindowReferences();

    if (data.type === 'preview-ready') {
      for (var i = 0; i < pendingHandshakes.length; i += 1) {
        var entry = pendingHandshakes[i];
        if (
          !entry.consumed &&
          entry.win === event.source &&
          data.key === entry.key &&
          data.sourceGeneration === entry.sourceGeneration
        ) {
          entry.consumed = true;
          event.source.postMessage(
            {
              channel: MESSAGE_CHANNEL,
              type: 'preview-request',
              key: entry.key,
              sourceGeneration: entry.sourceGeneration,
            },
            window.location.origin
          );
          return;
        }
      }
      return;
    }

    if (data.type === 'preview-return') {
      var isKnownSource = openedPreviewWindows.has(event.source);
      if (!isKnownSource) {
        return;
      }

      var exactMatch = Boolean(
        !state.retired &&
        state.key &&
        state.sourceGeneration &&
        data.key === state.key &&
        data.sourceGeneration === state.sourceGeneration
      );

      if (exactMatch) {
        try {
          if (typeof window.focus === 'function') {
            window.focus();
          }
        } catch (_) {
          // ignore
        }
        event.source.postMessage(
          {
            channel: MESSAGE_CHANNEL,
            type: 'preview-return-ack',
            key: data.key,
            sourceGeneration: data.sourceGeneration,
          },
          window.location.origin
        );
      } else {
        // Never navigate an editor tab (especially when dirty); tell preview to use admin-post fallback.
        event.source.postMessage(
          {
            channel: MESSAGE_CHANNEL,
            type: 'preview-return-mismatch',
            key: data.key,
            sourceGeneration: data.sourceGeneration,
          },
          window.location.origin
        );
      }
    }
  }

  function handleCommand(name, ctx) {
    if (ctx && typeof ctx.close === 'function') {
      ctx.close();
    }
    return handlePreviewActivation({ source: 'command:' + String(name || 'preview') });
  }

  function patchPreviewCommands() {
    if (!state.previewEnabled || state.previewUnavailable) return;
    var cmdSelect = getCommandsSelect();
    var cmdDispatch = getCommandsDispatch();
    if (!cmdSelect || !cmdDispatch) return;

    // 1. Wrap dynamic command loaders (WP 7.2 registers `core/preview-link` and `core/view-link` via `core/editor/edit-ui`).
    if (typeof cmdSelect.getCommandLoaders === 'function' && typeof cmdDispatch.registerCommandLoader === 'function') {
      try {
        var loadersFalse = cmdSelect.getCommandLoaders(false) || [];
        var loadersTrue = cmdSelect.getCommandLoaders(true) || [];
        var loadersUnchanged =
          loadersFalse === lastLoadersFalse &&
          loadersFalse.length === lastLoadersFalseLen &&
          loadersTrue === lastLoadersTrue &&
          loadersTrue.length === lastLoadersTrueLen;
        if (!loadersUnchanged) {
          lastLoadersFalse = loadersFalse;
          lastLoadersFalseLen = loadersFalse.length;
          lastLoadersTrue = loadersTrue;
          lastLoadersTrueLen = loadersTrue.length;
          var loaders = [].concat(loadersFalse).concat(loadersTrue);
          for (var i = 0; i < loaders.length; i += 1) {
            var loader = loaders[i];
            if (
              !loader ||
              typeof loader.hook !== 'function' ||
              loader.hook.__gutendocsPreviewWrapped ||
              (loader.name !== 'core/editor/edit-ui' && loader.name !== 'core/editor/contextual-commands')
            ) {
              continue;
            }
            (function (origLoader) {
              var origHook = origLoader.hook;
              var wrappedHook = function (args) {
                var result = origHook(args);
                if (!result || !Array.isArray(result.commands)) {
                  return result;
                }
                var mapped = result.commands.map(function (cmd) {
                  if (!cmd || (cmd.name !== 'core/preview-link' && cmd.name !== 'core/view-link')) {
                    return cmd;
                  }
                  return Object.assign({}, cmd, {
                    callback: function (ctx) {
                      handleCommand(cmd.name, ctx);
                    },
                  });
                });
                return Object.assign({}, result, { commands: mapped });
              };
              wrappedHook.__gutendocsPreviewWrapped = true;
              cmdDispatch.registerCommandLoader(
                Object.assign({}, origLoader, { hook: wrappedHook })
              );
            })(loader);
          }
        }
      } catch (_) {
        // ignore
      }
    }

    // 2. Patch any statically registered `core/preview-link` or `core/view-link` commands.
    if (typeof cmdSelect.getCommands === 'function' && typeof cmdDispatch.registerCommand === 'function') {
      try {
        var cmdsFalse = cmdSelect.getCommands(false) || [];
        var cmdsTrue = cmdSelect.getCommands(true) || [];
        var cmdsUnchanged =
          cmdsFalse === lastCmdsFalse &&
          cmdsFalse.length === lastCmdsFalseLen &&
          cmdsTrue === lastCmdsTrue &&
          cmdsTrue.length === lastCmdsTrueLen;
        if (!cmdsUnchanged) {
          lastCmdsFalse = cmdsFalse;
          lastCmdsFalseLen = cmdsFalse.length;
          lastCmdsTrue = cmdsTrue;
          lastCmdsTrueLen = cmdsTrue.length;
          var staticCommands = [].concat(cmdsFalse).concat(cmdsTrue);
          for (var j = 0; j < staticCommands.length; j += 1) {
            var cmd = staticCommands[j];
            if (
              !cmd ||
              (cmd.name !== 'core/preview-link' && cmd.name !== 'core/view-link') ||
              (cmd.callback && cmd.callback.__gutendocsPreviewWrapped)
            ) {
              continue;
            }
            (function (origCmd) {
              var wrappedCb = function (ctx) {
                handleCommand(origCmd.name, ctx);
              };
              wrappedCb.__gutendocsPreviewWrapped = true;
              cmdDispatch.registerCommand(
                Object.assign({}, origCmd, { callback: wrappedCb })
              );
            })(cmd);
          }
        }
      } catch (_) {
        // ignore
      }
    }
  }

  function syncEditorSaveSnackbar() {
    if (!state.previewEnabled || state.previewUnavailable) return;
    var noticesSelect = getNoticesSelect();
    var noticesDispatch = getNoticesDispatch();
    if (!noticesSelect || !noticesDispatch || typeof noticesSelect.getNotices !== 'function') {
      return;
    }

    var noticesList;
    try {
      noticesList = noticesSelect.getNotices();
    } catch (_) {
      return;
    }
    if (!Array.isArray(noticesList)) return;

    var identityToken = state.key + '|' + state.sourceGeneration;
    var tailNotice = noticesList.length > 0 ? noticesList[noticesList.length - 1] : null;
    if (
      noticesList === lastNoticesRef &&
      noticesList.length === lastNoticesLen &&
      tailNotice === lastNoticeTail &&
      identityToken === lastNoticesIdentity
    ) {
      return;
    }
    lastNoticesRef = noticesList;
    lastNoticesLen = noticesList.length;
    lastNoticeTail = tailNotice;
    lastNoticesIdentity = identityToken;

    for (var i = 0; i < noticesList.length; i += 1) {
      var notice = noticesList[i];
      if (!notice || notice.id !== 'editor-save' || !Array.isArray(notice.actions) || notice.actions.length === 0) {
        continue;
      }

      syncIdentityFromSources();
      var currentIdentityToken = state.key + '|' + state.sourceGeneration;
      var nextUrl = buildViewUrl(state.key, state.sourceGeneration);
      var needsUpdate = false;

      var updatedActions = notice.actions.map(function (action) {
        if (!action || typeof action !== 'object') return action;
        if (!action.url && !action.__gutendocsViewAction) {
          return action;
        }
        if (
          action.__gutendocsViewAction &&
          action.__gutendocsIdentity === currentIdentityToken &&
          (!nextUrl || action.url === nextUrl)
        ) {
          return action;
        }
        needsUpdate = true;
        var wrapped = Object.assign({}, action, {
          label: action.label,
          url: nextUrl || action.url,
          openInNewTab: true,
          onClick: function (ev) {
            if (ev && typeof ev.preventDefault === 'function') {
              ev.preventDefault();
            }
            if (ev && typeof ev.stopPropagation === 'function') {
              ev.stopPropagation();
            }
            handlePreviewActivation({ source: 'snackbar' });
          },
        });
        wrapped.__gutendocsViewAction = true;
        wrapped.__gutendocsIdentity = currentIdentityToken;
        return wrapped;
      });

      if (!needsUpdate || syncingSnackbar) continue;

      var createFn =
        typeof noticesDispatch.createNotice === 'function'
          ? function () {
              noticesDispatch.createNotice(notice.status || 'success', notice.content, {
                id: 'editor-save',
                type: notice.type || 'snackbar',
                isDismissible: notice.isDismissible !== false,
                actions: updatedActions,
              });
            }
          : typeof noticesDispatch.createSuccessNotice === 'function'
            ? function () {
                noticesDispatch.createSuccessNotice(notice.content, {
                  id: 'editor-save',
                  type: notice.type || 'snackbar',
                  isDismissible: notice.isDismissible !== false,
                  actions: updatedActions,
                });
              }
            : null;
      if (createFn) {
        syncingSnackbar = true;
        try {
          createFn();
        } catch (_) {
          // ignore
        } finally {
          syncingSnackbar = false;
        }
      }
    }
  }

  function clearPollTimer() {
    if (state.pollTimer !== null) {
      window.clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function isDocumentVisible() {
    return typeof document.visibilityState !== 'string' || document.visibilityState !== 'hidden';
  }

  function scheduleNextPoll(delayMs) {
    clearPollTimer();
    if (state.unloading || state.sessionExpired || state.retired || !state.previewEnabled || state.previewUnavailable) {
      return;
    }
    if (!isDocumentVisible()) {
      return;
    }
    var ms = Math.max(250, Number(delayMs) || POLL_INTERVAL_MS);
    state.pollTimer = window.setTimeout(function () {
      state.pollTimer = null;
      pollPreviewStatus();
    }, ms);
  }

  function syncFailureNotice() {
    var ps = state.previewStatus;
    if (ps && ps.state === 'failed' && ps.error) {
      var notices = getNoticesDispatch();
      if (notices && typeof notices.createErrorNotice === 'function') {
        var prefix = ps.url || ps.revision ? COPY.PREVIOUS_OUTDATED + ' - ' : '';
        notices.createErrorNotice(prefix + formatPreviewError(ps.error), {
          id: FAILED_NOTICE_ID,
          isDismissible: true,
          actions: [
            {
              label: 'Retry',
              onClick: function () {
                handlePreviewActivation({ source: 'retry-notice' });
              },
            },
          ],
        });
      }
    } else {
      removeNotice(FAILED_NOTICE_ID);
    }
  }

  async function pollPreviewStatus() {
    if (state.unloading || state.sessionExpired || state.retired || !state.previewEnabled || state.previewUnavailable) {
      return null;
    }
    syncIdentityFromSources();
    if (!state.key || !state.sourceGeneration) {
      scheduleNextPoll(POLL_INTERVAL_MS);
      return null;
    }
    if (state.pollInFlight) {
      return null;
    }
    if (typeof window.fetch !== 'function') {
      return null;
    }

    state.pollInFlight = true;
    var mySeq = ++state.requestSeq;
    var keyAtStart = state.key;
    var genAtStart = state.sourceGeneration;

    try {
      var url =
        PREVIEW_BASE_PATH +
        '/status?key=' +
        encodeURIComponent(keyAtStart) +
        '&sourceGeneration=' +
        encodeURIComponent(genAtStart);

      var response = await window.fetch(url, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
      });

      if (state.unloading || mySeq !== state.requestSeq || state.key !== keyAtStart || state.sourceGeneration !== genAtStart) {
        return null;
      }

      if (response.status === 401) {
        state.sessionExpired = true;
        state.offline = false;
        clearPollTimer();
        var notices = getNoticesDispatch();
        if (notices && typeof notices.createErrorNotice === 'function') {
          notices.createErrorNotice(COPY.SESSION_EXPIRED, {
            id: EXPIRED_NOTICE_ID,
            isDismissible: false,
          });
        }
        notifyUi();
        return null;
      }

      if (response.status === 404) {
        state.previewUnavailable = true;
        state.offline = false;
        clearPollTimer();
        notifyUi();
        return null;
      }

      if (response.status === 409) {
        state.retired = true;
        state.offline = false;
        clearPollTimer();
        notifyUi();
        return null;
      }

      if (!response.ok) {
        throw new Error('Status HTTP ' + String(response.status));
      }

      var data = await response.json();
      if (state.unloading || mySeq !== state.requestSeq || state.key !== keyAtStart || state.sourceGeneration !== genAtStart) {
        return null;
      }

      state.offline = false;
      state.backoffMs = POLL_INTERVAL_MS;
      state.previewStatus = {
        state: typeof data.state === 'string' ? data.state : 'idle',
        stage: data.stage || null,
        scope: data.scope || null,
        revision: data.revision || null,
        url: data.url || null,
        error: data.error || null,
      };
      syncFailureNotice();
      notifyUi();
      return state.previewStatus;
    } catch (_) {
      if (state.unloading || mySeq !== state.requestSeq) {
        return null;
      }
      state.offline = true;
      state.backoffMs = Math.min(MAX_BACKOFF_MS, Math.max(POLL_INTERVAL_MS * 2, state.backoffMs * 2));
      notifyUi();
      return null;
    } finally {
      state.pollInFlight = false;
      if (!state.unloading && !state.sessionExpired && !state.retired && state.previewEnabled && !state.previewUnavailable && isDocumentVisible()) {
        scheduleNextPoll(state.offline ? state.backoffMs : POLL_INTERVAL_MS);
      }
    }
  }

  function triggerImmediateCheck() {
    if (state.unloading || state.sessionExpired || state.retired || !state.previewEnabled || state.previewUnavailable) {
      return;
    }
    if (!isDocumentVisible()) {
      clearPollTimer();
      return;
    }
    state.backoffMs = POLL_INTERVAL_MS;
    clearPollTimer();
    pollPreviewStatus();
  }

  function onSnapshotUpdated(event) {
    var detail = event && event.detail && typeof event.detail === 'object' ? event.detail : null;
    if (detail) {
      if (typeof detail.key === 'string' && detail.key) {
        state.key = detail.key;
      }
      if (typeof detail.sourceGeneration === 'string' && detail.sourceGeneration) {
        state.sourceGeneration = detail.sourceGeneration;
      }
      if (typeof detail.retired === 'boolean') {
        state.retired = detail.retired;
      }
    }
    syncIdentityFromSources();
    if (state.key && state.sourceGeneration && !state.retired) {
      state.hasAcknowledgedSave = true;
      state.savedToMarkdown = true;
      state.unsavedNoticeMessage = null;
      removeNotice(UNSAVED_FIRST_NOTICE_ID);
    }
    lastNoticesRef = null;
    syncEditorSaveSnackbar();
    notifyUi();
    triggerImmediateCheck();
  }

  function onCompositionStart() {
    state.isComposing = true;
  }

  function onCompositionEnd() {
    state.isComposing = false;
  }

  // Register capture-phase DOM listeners BEFORE React/WP handlers.
  document.addEventListener('click', onDocumentClickCapture, true);
  document.addEventListener('auxclick', onDocumentAuxClickCapture, true);
  document.addEventListener('keydown', onDocumentKeyDownCapture, true);
  document.addEventListener('compositionstart', onCompositionStart, true);
  document.addEventListener('compositionend', onCompositionEnd, true);

  window.addEventListener('message', onWindowMessage);
  window.addEventListener('gutendocs:snapshot-updated', onSnapshotUpdated);
  window.addEventListener('focus', triggerImmediateCheck);
  window.addEventListener('pageshow', triggerImmediateCheck);
  window.addEventListener('online', triggerImmediateCheck);
  document.addEventListener('visibilitychange', triggerImmediateCheck);

  if (typeof wp !== 'undefined' && wp.data && typeof wp.data.subscribe === 'function') {
    state.wasSaving = isSavingNow();
    state.wasDirty = isDirtyNow();
    unsubscribeStore = wp.data.subscribe(function () {
      var idChanged = syncIdentityFromSources();
      var prevSaving = state.wasSaving;
      var prevDirty = state.wasDirty;
      var savingNow = isSavingNow();
      var dirtyNow = isDirtyNow();
      var saveFinished = prevSaving && !savingNow;
      state.wasSaving = savingNow;
      state.wasDirty = dirtyNow;

      if (saveFinished) {
        var ed = getEditorSelect();
        var saveFailed = Boolean(ed && typeof ed.didPostSaveRequestFail === 'function' && ed.didPostSaveRequestFail());
        if (!saveFailed && state.key && state.sourceGeneration && !state.retired && !dirtyNow) {
          state.hasAcknowledgedSave = true;
          state.savedToMarkdown = true;
        }
        triggerImmediateCheck();
      } else if (idChanged) {
        triggerImmediateCheck();
      }

      patchPreviewCommands();
      syncEditorSaveSnackbar();

      if (idChanged || savingNow !== prevSaving || dirtyNow !== prevDirty) {
        notifyUi();
      }
    });
  }

  patchPreviewCommands();
  syncEditorSaveSnackbar();

  // Register native Gutenberg UI panel + dirty-edit warning modal when WP UI packages are available.
  if (
    typeof wp !== 'undefined' &&
    wp.plugins &&
    typeof wp.plugins.registerPlugin === 'function' &&
    wp.element &&
    typeof wp.element.createElement === 'function' &&
    wp.components
  ) {
    var PluginDocumentSettingPanel =
      (wp.editor && wp.editor.PluginDocumentSettingPanel) ||
      (wp.editPost && wp.editPost.PluginDocumentSettingPanel);
    var el = wp.element.createElement;
    var Fragment = wp.element.Fragment;
    var useEffect = wp.element.useEffect;
    var useState = wp.element.useState;
    var Button = wp.components.Button;
    var Modal = wp.components.Modal;

    function GutendocsWriterPreviewPlugin() {
      var tickState = useState(0);
      var setTick = tickState[1];

      useEffect(function () {
        var onChange = function () {
          setTick(function (v) {
            return v + 1;
          });
        };
        uiListeners.add(onChange);
        return function () {
          uiListeners.delete(onChange);
        };
      }, []);

      var saving = isSavingNow();
      var dirty = isDirtyNow();
      var hasSavedIdentity = Boolean(state.key && state.sourceGeneration && !state.retired);
      var ps = state.previewStatus || { state: 'idle' };
      var isBuilding = ps.state === 'building';
      var isFailed = ps.state === 'failed';
      var isStale = ps.state === 'stale';
      var isCurrent = ps.state === 'current' && !state.offline && !state.sessionExpired;
      var hasPriorPreview = Boolean(ps.url || ps.revision);

      var primaryLabel = COPY.IDLE_ACTION;
      if (isBuilding) {
        primaryLabel = ps.stage ? 'Building (' + String(ps.stage) + ')...' : 'Building preview...';
      } else if (isStale) {
        primaryLabel = 'Refresh';
      } else if (isFailed) {
        primaryLabel = 'Retry';
      } else if (isCurrent) {
        primaryLabel = 'Open preview';
      }

      var saveStatusLine = saving
        ? 'Saving to Markdown...'
        : !hasSavedIdentity
          ? 'Not saved to Markdown yet'
          : dirty
            ? 'Unsaved edits in this tab'
            : COPY.SAVED_TO_MARKDOWN;

      var panelChildren = [
        el(
          'p',
          {
            key: 'save-state',
            'data-gutendocs-save-status': '1',
            style: { margin: '0 0 6px 0', fontSize: '12px', color: '#1e1e1e', fontWeight: '600' },
          },
          saveStatusLine
        ),
        el(
          'p',
          {
            key: 'preview-state',
            'data-gutendocs-preview-status': ps.state,
            style: {
              margin: '0 0 8px 0',
              fontSize: '12px',
              color: isFailed ? '#cc1818' : isCurrent ? '#1e4620' : '#50575e',
            },
          },
          computeStatusCopy()
        ),
      ];

      if (ps.scope === 'draft') {
        panelChildren.push(
          el(
            'p',
            {
              key: 'draft-banner',
              'data-gutendocs-draft-banner': '1',
              style: {
                margin: '0 0 8px 0',
                padding: '6px 8px',
                fontSize: '12px',
                background: '#fcf9e8',
                borderLeft: '3px solid #dba617',
                color: '#1e1e1e',
              },
            },
            COPY.DRAFT_BANNER
          )
        );
      }

      if (isFailed && ps.error) {
        panelChildren.push(
          el(
            'p',
            {
              key: 'error-detail',
              role: 'alert',
              style: {
                margin: '0 0 8px 0',
                padding: '6px 8px',
                fontSize: '12px',
                background: '#fcf0f1',
                borderLeft: '3px solid #cc1818',
                color: '#1e1e1e',
              },
            },
            formatPreviewError(ps.error)
          )
        );
      }

      panelChildren.push(
        el(
          'div',
          { key: 'actions', style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '10px' } },
          el(
            Button,
            {
              variant: 'secondary',
              size: 'compact',
              disabled: saving || isBuilding || state.sessionExpired || state.retired,
              onClick: function () {
                handlePreviewActivation({ source: 'panel-button' });
              },
            },
            primaryLabel
          ),
          state.popupBlockedUrl
            ? el(
                'a',
                {
                  href: state.popupBlockedUrl,
                  target: '_blank',
                  rel: 'noopener noreferrer',
                  'data-gutendocs-preview-direct': '1',
                  className: 'components-button is-link',
                },
                'Open in new tab'
              )
            : null
        )
      );

      if (isFailed && hasPriorPreview && ps.url) {
        panelChildren.push(
          el(
            'p',
            { key: 'prior-link', style: { margin: '0 0 8px 0', fontSize: '12px' } },
            el(
              'a',
              {
                href: ps.url,
                target: '_blank',
                rel: 'noopener noreferrer',
                'data-gutendocs-preview-direct': '1',
              },
              COPY.PREVIOUS_OUTDATED
            )
          )
        );
      }

      panelChildren.push(
        el(
          'p',
          {
            key: 'deploy-note',
            'data-gutendocs-deploy-note': '1',
            style: { margin: 0, fontSize: '11px', color: '#50575e' },
          },
          COPY.DEPLOY_SEPARATELY
        )
      );

      var modalNode =
        state.dirtyDialogOpen && Modal
          ? el(
              Modal,
              {
                title: 'Preview saved version',
                onRequestClose: cancelDirtyPreview,
                className: 'gutendocs-preview-dirty-modal',
              },
              el('p', { style: { marginTop: 0 } }, COPY.DIRTY_WARNING),
              el(
                'div',
                { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '16px' } },
                el(
                  Button,
                  {
                    variant: 'tertiary',
                    onClick: cancelDirtyPreview,
                  },
                  'Cancel'
                ),
                el(
                  Button,
                  {
                    variant: 'primary',
                    onClick: confirmDirtyPreview,
                  },
                  'Preview saved version'
                )
              )
            )
          : null;

      return el(
        Fragment,
        null,
        PluginDocumentSettingPanel
          ? el(
              PluginDocumentSettingPanel,
              {
                name: 'gutendocs-writer-preview-panel',
                title: 'Static Preview',
                className: 'gutendocs-writer-preview-panel',
              },
              panelChildren
            )
          : null,
        modalNode
      );
    }

    wp.plugins.registerPlugin('gutendocs-writer-preview', {
      render: GutendocsWriterPreviewPlugin,
    });
  }

  function destroy() {
    state.unloading = true;
    clearPollTimer();
    document.removeEventListener('click', onDocumentClickCapture, true);
    document.removeEventListener('auxclick', onDocumentAuxClickCapture, true);
    document.removeEventListener('keydown', onDocumentKeyDownCapture, true);
    document.removeEventListener('compositionstart', onCompositionStart, true);
    document.removeEventListener('compositionend', onCompositionEnd, true);
    window.removeEventListener('message', onWindowMessage);
    window.removeEventListener('gutendocs:snapshot-updated', onSnapshotUpdated);
    window.removeEventListener('focus', triggerImmediateCheck);
    window.removeEventListener('pageshow', triggerImmediateCheck);
    window.removeEventListener('online', triggerImmediateCheck);
    document.removeEventListener('visibilitychange', triggerImmediateCheck);
    if (typeof unsubscribeStore === 'function') {
      unsubscribeStore();
      unsubscribeStore = null;
    }
    uiListeners.clear();
  }

  window.addEventListener('beforeunload', destroy);

  // Public hook for deterministic VM and browser testing.
  window.gutendocsWriterPreview = {
    COPY: COPY,
    getState: function () {
      syncIdentityFromSources();
      return {
        postId: state.postId,
        postType: state.postType,
        key: state.key,
        sourceGeneration: state.sourceGeneration,
        retired: state.retired,
        previewEnabled: state.previewEnabled,
        previewUnavailable: state.previewUnavailable,
        hasAcknowledgedSave: state.hasAcknowledgedSave,
        savedToMarkdown: state.savedToMarkdown && !isDirtyNow() && !isSavingNow(),
        isDirty: isDirtyNow(),
        isSaving: isSavingNow(),
        previewStatus: Object.assign({}, state.previewStatus),
        statusCopy: computeStatusCopy(),
        deployCopy: COPY.DEPLOY_SEPARATELY,
        offline: state.offline,
        sessionExpired: state.sessionExpired,
        dirtyDialogOpen: state.dirtyDialogOpen,
        popupBlockedUrl: state.popupBlockedUrl,
        unsavedNoticeMessage: state.unsavedNoticeMessage,
        lastActivation: state.lastActivation,
      };
    },
    openPreview: function (opts) {
      return handlePreviewActivation(opts || { source: 'api' });
    },
    confirmDirtyPreview: confirmDirtyPreview,
    cancelDirtyPreview: cancelDirtyPreview,
    handleCommand: handleCommand,
    isInterceptableControl: isInterceptableControl,
    buildViewUrl: buildViewUrl,
    formatError: formatPreviewError,
    pollNow: pollPreviewStatus,
    destroy: destroy,
  };

  // Start independent 1 s status polling when preview is enabled and an accepted identity exists.
  if (state.previewEnabled && !state.previewUnavailable && isDocumentVisible() && state.key && state.sourceGeneration && !state.retired) {
    scheduleNextPoll(POLL_INTERVAL_MS);
  }
})();
