/* Gutendocs Gateway Writer Preview Browser Client (BSL 1.1) */
(function () {
  'use strict';

  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return;
  }

  var PREVIEW_BASE_PATH = '/_gutendocs/preview';
  var POLL_INTERVAL_MS = 1000;
  var MAX_BACKOFF_MS = 15000;
  var RETURN_ACK_TIMEOUT_MS = 400;
  var MESSAGE_CHANNEL = 'gutendocs-preview';

  var COPY = {
    IDLE_ACTION: 'Preview saved page',
    CURRENT_LABEL: 'Previewed locally',
    STALE_LABEL: 'Preview outdated',
    PREVIOUS_OUTDATED: 'Previous preview · outdated',
    OFFLINE_LABEL: 'Cannot verify preview',
    SESSION_EXPIRED: 'Session expired. Reopen the launch link from gutendocs edit.',
    DRAFT_BANNER: 'Draft preview · includes drafts excluded from published builds',
    DEPLOY_SEPARATELY: 'Deploy separately with gutendocs deploy',
    RETURN_LABEL: 'Return to editor',
    REFRESH_LABEL: 'Refresh',
    RETRY_LABEL: 'Retry',
  };

  function locateScriptElement() {
    if (document.currentScript) {
      return document.currentScript;
    }
    if (typeof document.querySelector === 'function') {
      return (
        document.querySelector('script[src="/_gutendocs/preview/client.js"]') ||
        document.querySelector('script[data-gutendocs-preview-mode]')
      );
    }
    return null;
  }

  function readAttr(el, attrName) {
    if (!el) return '';
    if (typeof el.getAttribute === 'function') {
      var val = el.getAttribute(attrName);
      if (typeof val === 'string') return val;
    }
    return '';
  }

  function readInitialConfig() {
    var scriptEl = locateScriptElement();
    var mode = readAttr(scriptEl, 'data-gutendocs-preview-mode') || 'view';
    var key = readAttr(scriptEl, 'data-gutendocs-preview-key');
    var sourceGeneration = readAttr(scriptEl, 'data-gutendocs-preview-generation');
    var scope = readAttr(scriptEl, 'data-gutendocs-preview-scope');
    var revision = readAttr(scriptEl, 'data-gutendocs-preview-revision');
    var initialError = readAttr(scriptEl, 'data-gutendocs-preview-error');

    if ((!key || !sourceGeneration) && window.location && typeof window.location.search === 'string') {
      try {
        var params = new URLSearchParams(window.location.search);
        if (!key && params.get('key')) key = params.get('key');
        if (!sourceGeneration && params.get('sourceGeneration')) {
          sourceGeneration = params.get('sourceGeneration');
        }
      } catch (_) {
        // ignore
      }
    }

    return {
      mode: mode === 'site' ? 'site' : 'view',
      key: String(key || '').trim(),
      sourceGeneration: String(sourceGeneration || '').trim(),
      scope: String(scope || '').trim(),
      revision: String(revision || '').trim(),
      initialError: String(initialError || '').trim(),
    };
  }

  var config = readInitialConfig();

  var state = {
    mode: config.mode,
    key: config.key,
    sourceGeneration: config.sourceGeneration,
    displayedScope: config.mode === 'site' ? config.scope || null : null,
    displayedRevision: config.mode === 'site' ? config.revision || null : null,
    status: {
      state: config.initialError
        ? 'failed'
        : config.mode === 'site'
          ? config.sourceGeneration
            ? 'current'
            : 'unreconciled'
          : 'idle',
      stage: null,
      scope: config.scope || null,
      revision: config.revision || null,
      url: null,
      error: config.initialError ? { message: config.initialError } : null,
    },
    awaitingBuildNavigation: false,
    buildInFlight: false,
    pollInFlight: false,
    pollTimer: null,
    requestSeq: 0,
    offline: false,
    sessionExpired: false,
    retired: false,
    backoffMs: POLL_INTERVAL_MS,
    handshakeTriggered: false,
    returnPendingTimer: null,
    returnPending: false,
    unloading: false,
  };

  var hostEl = null;
  var shadowRoot = null;
  var ui = null;

  function formatPreviewError(error) {
    if (!error) {
      return 'Preview build failed.';
    }
    if (typeof error === 'string') {
      return error.trim() || 'Preview build failed.';
    }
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
    var parts = [];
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

  function getFallbackReturnUrl() {
    if (state.key) {
      var url =
        '/wp-admin/admin-post.php?action=gutendocs_return_to_editor&key=' +
        encodeURIComponent(state.key);
      if (state.sourceGeneration) {
        url += '&sourceGeneration=' + encodeURIComponent(state.sourceGeneration);
      }
      return url;
    }
    return '/wp-admin/edit.php?post_type=page';
  }

  function navigateTo(url, replace) {
    if (!url || !window.location) return;
    if (replace && typeof window.location.replace === 'function') {
      window.location.replace(url);
      return;
    }
    if (typeof window.location.assign === 'function') {
      window.location.assign(url);
      return;
    }
    window.location.href = url;
  }

  function isDocumentVisible() {
    return typeof document.visibilityState !== 'string' || document.visibilityState !== 'hidden';
  }

  function clearPollTimer() {
    if (state.pollTimer !== null) {
      window.clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function scheduleNextPoll(delayMs) {
    clearPollTimer();
    if (state.unloading || state.sessionExpired || state.retired) {
      return;
    }
    if (!state.key || !state.sourceGeneration) {
      return;
    }
    if (!isDocumentVisible()) {
      return;
    }
    var ms = Math.max(250, Number(delayMs) || POLL_INTERVAL_MS);
    state.pollTimer = window.setTimeout(function () {
      state.pollTimer = null;
      pollStatus();
    }, ms);
  }

  function createBarStyleText() {
    return [
      ':host { all: initial; font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #1d2327; }',
      '.gd-bar { position: fixed; left: 0; right: 0; bottom: 0; z-index: 2147483000; background: #ffffff; border-top: 1px solid #c3c4c7; box-shadow: 0 -2px 10px rgba(0,0,0,0.08); font-size: 13px; line-height: 1.4; }',
      '.gd-draft-banner { background: #fcf9e8; border-bottom: 1px solid #dba617; color: #1d2327; padding: 6px 16px; font-weight: 600; font-size: 12px; }',
      '.gd-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 16px; }',
      '.gd-status-group { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; min-width: 0; }',
      '.gd-badge { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 999px; font-weight: 600; font-size: 12px; background: #f0f0f1; color: #1d2327; }',
      '.gd-badge[data-state="current"] { background: #edfaef; color: #005a1f; }',
      '.gd-badge[data-state="building"] { background: #e8f1fb; color: #0a4b78; }',
      '.gd-badge[data-state="stale"], .gd-badge[data-state="unreconciled"] { background: #fcf9e8; color: #7a5200; }',
      '.gd-badge[data-state="failed"], .gd-badge[data-state="expired"] { background: #fcf0f1; color: #8a1414; }',
      '.gd-badge[data-state="offline"] { background: #f0f0f1; color: #50575e; }',
      '.gd-message { color: #1d2327; }',
      '.gd-error { color: #8a1414; font-weight: 500; }',
      '.gd-deploy { color: #50575e; font-size: 12px; }',
      '.gd-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }',
      '.gd-btn { appearance: none; border: 1px solid #2271b1; background: #2271b1; color: #ffffff; border-radius: 4px; padding: 5px 12px; font-size: 12px; font-weight: 600; cursor: pointer; font-family: inherit; }',
      '.gd-btn:hover:not(:disabled) { background: #135e96; border-color: #135e96; }',
      '.gd-btn:focus-visible { outline: 2px solid #2271b1; outline-offset: 2px; }',
      '.gd-btn:disabled { opacity: 0.55; cursor: not-allowed; }',
      '.gd-btn-secondary { background: #ffffff; color: #2271b1; }',
      '.gd-btn-secondary:hover:not(:disabled) { background: #f0f6fc; }',
      '.gd-link { color: #2271b1; text-decoration: underline; font-size: 12px; font-weight: 500; }',
      '.gd-link:focus-visible { outline: 2px solid #2271b1; outline-offset: 2px; }',
      '[hidden] { display: none !important; }',
    ].join('\n');
  }

  function ensureBottomClearance() {
    if (state.mode !== 'site') return;
    try {
      if (document.documentElement && document.documentElement.style) {
        document.documentElement.style.scrollPaddingBottom = '88px';
      }
      if (document.body && document.body.style) {
        var existingPad = document.body.style.paddingBottom;
        if (!existingPad) {
          document.body.style.paddingBottom = '88px';
        }
      }
    } catch (_) {
      // ignore
    }
  }

  function mountBar() {
    if (ui) return;
    if (!document.body || typeof document.createElement !== 'function') return;

    ensureBottomClearance();

    hostEl = document.createElement('div');
    hostEl.id = 'gutendocs-preview-bar-host';
    hostEl.setAttribute('data-gutendocs-preview-bar', '1');
    document.body.appendChild(hostEl);

    var container = hostEl;
    if (typeof hostEl.attachShadow === 'function') {
      shadowRoot = hostEl.attachShadow({ mode: 'open' });
      container = shadowRoot;
    }

    var styleEl = document.createElement('style');
    styleEl.textContent = createBarStyleText();
    container.appendChild(styleEl);

    var aside = document.createElement('aside');
    aside.className = 'gd-bar';
    aside.setAttribute('role', 'region');
    aside.setAttribute('aria-label', 'Gutendocs static preview status');

    var draftBanner = document.createElement('div');
    draftBanner.className = 'gd-draft-banner';
    draftBanner.setAttribute('data-gutendocs-draft-banner', '1');
    draftBanner.textContent = COPY.DRAFT_BANNER;
    draftBanner.hidden = true;
    aside.appendChild(draftBanner);

    var row = document.createElement('div');
    row.className = 'gd-row';

    var statusGroup = document.createElement('div');
    statusGroup.className = 'gd-status-group';

    var badge = document.createElement('span');
    badge.className = 'gd-badge';
    badge.setAttribute('role', 'status');
    badge.setAttribute('aria-live', 'polite');

    var messageEl = document.createElement('span');
    messageEl.className = 'gd-message';

    var errorEl = document.createElement('span');
    errorEl.className = 'gd-error';
    errorEl.setAttribute('role', 'alert');
    errorEl.hidden = true;

    var deployEl = document.createElement('span');
    deployEl.className = 'gd-deploy';
    deployEl.textContent = COPY.DEPLOY_SEPARATELY;

    statusGroup.appendChild(badge);
    statusGroup.appendChild(messageEl);
    statusGroup.appendChild(errorEl);
    statusGroup.appendChild(deployEl);

    var actions = document.createElement('div');
    actions.className = 'gd-actions';

    var actionBtn = document.createElement('button');
    actionBtn.type = 'button';
    actionBtn.className = 'gd-btn';
    actionBtn.setAttribute('data-gutendocs-preview-action', 'primary');
    actionBtn.addEventListener('click', function () {
      triggerBuild();
    });

    var openPriorLink = document.createElement('a');
    openPriorLink.className = 'gd-link';
    openPriorLink.setAttribute('data-gutendocs-preview-action', 'open-prior');
    openPriorLink.textContent = COPY.PREVIOUS_OUTDATED;
    openPriorLink.hidden = true;

    var returnBtn = document.createElement('button');
    returnBtn.type = 'button';
    returnBtn.className = 'gd-btn gd-btn-secondary';
    returnBtn.setAttribute('data-gutendocs-preview-action', 'return');
    returnBtn.textContent = COPY.RETURN_LABEL;
    returnBtn.addEventListener('click', function () {
      returnToEditor();
    });

    actions.appendChild(actionBtn);
    actions.appendChild(openPriorLink);
    actions.appendChild(returnBtn);

    row.appendChild(statusGroup);
    row.appendChild(actions);
    aside.appendChild(row);
    container.appendChild(aside);

    ui = {
      aside: aside,
      draftBanner: draftBanner,
      badge: badge,
      messageEl: messageEl,
      errorEl: errorEl,
      deployEl: deployEl,
      actionBtn: actionBtn,
      openPriorLink: openPriorLink,
      returnBtn: returnBtn,
    };
  }

  function renderViewMain(viewModel) {
    if (state.mode !== 'view') return;
    if (typeof document.getElementById !== 'function') return;
    var mainEl = document.getElementById('gutendocs-preview-view');
    if (!mainEl) return;

    while (mainEl.firstChild) {
      mainEl.removeChild(mainEl.firstChild);
    }

    var heading = document.createElement('h1');
    heading.textContent = viewModel.badgeText;
    mainEl.appendChild(heading);

    if (viewModel.isDraft) {
      var draftNote = document.createElement('p');
      draftNote.setAttribute('data-gutendocs-draft-banner', '1');
      draftNote.textContent = COPY.DRAFT_BANNER;
      mainEl.appendChild(draftNote);
    }

    if (viewModel.detailText) {
      var detailP = document.createElement('p');
      detailP.textContent = viewModel.detailText;
      mainEl.appendChild(detailP);
    }

    if (viewModel.errorText) {
      var errP = document.createElement('p');
      errP.setAttribute('role', 'alert');
      errP.textContent = viewModel.errorText;
      mainEl.appendChild(errP);
    }

    var btnRow = document.createElement('p');
    if (viewModel.showPrimaryButton) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.disabled = viewModel.primaryDisabled;
      btn.textContent = viewModel.primaryLabel;
      btn.addEventListener('click', function () {
        triggerBuild();
      });
      btnRow.appendChild(btn);
      btnRow.appendChild(document.createTextNode(' '));
    }

    if (viewModel.openUrl && viewModel.openLinkLabel) {
      var link = document.createElement('a');
      link.href = viewModel.openUrl;
      link.textContent = viewModel.openLinkLabel;
      btnRow.appendChild(link);
      btnRow.appendChild(document.createTextNode(' '));
    }

    var retBtn = document.createElement('button');
    retBtn.type = 'button';
    retBtn.textContent = COPY.RETURN_LABEL;
    retBtn.addEventListener('click', function () {
      returnToEditor();
    });
    btnRow.appendChild(retBtn);
    mainEl.appendChild(btnRow);

    var deployP = document.createElement('p');
    deployP.textContent = COPY.DEPLOY_SEPARATELY;
    mainEl.appendChild(deployP);
  }

  function computeViewModel() {
    var st = state.status || { state: 'idle' };
    var effectiveScope = state.displayedScope || st.scope || null;
    var isDraft = effectiveScope === 'draft';
    var hasPriorPage = state.mode === 'site' || Boolean(st.url || st.revision);

    // Never display "current" while awaiting navigation after Refresh/Retry on an old DOM.
    var effectiveState = st.state || 'idle';
    if (state.awaitingBuildNavigation && state.mode === 'site' && effectiveState === 'current') {
      effectiveState = 'building';
    }
    if (state.buildInFlight && effectiveState !== 'failed') {
      effectiveState = 'building';
    }

    if (state.sessionExpired) {
      return {
        badgeState: 'expired',
        badgeText: 'Session expired',
        detailText: COPY.SESSION_EXPIRED,
        errorText: '',
        isDraft: isDraft,
        showPrimaryButton: false,
        primaryLabel: '',
        primaryDisabled: true,
        openUrl: '',
        openLinkLabel: '',
      };
    }

    if (state.retired) {
      return {
        badgeState: 'failed',
        badgeText: 'Preview unavailable',
        detailText: '',
        errorText: formatPreviewError(st.error || 'This document was moved or deleted on disk.'),
        isDraft: isDraft,
        showPrimaryButton: false,
        primaryLabel: '',
        primaryDisabled: true,
        openUrl: '',
        openLinkLabel: '',
      };
    }

    if (state.offline) {
      return {
        badgeState: 'offline',
        badgeText: COPY.OFFLINE_LABEL,
        detailText: 'Reconnecting...',
        errorText: '',
        isDraft: isDraft,
        showPrimaryButton: Boolean(state.key && state.sourceGeneration),
        primaryLabel: state.mode === 'site' ? COPY.REFRESH_LABEL : COPY.IDLE_ACTION,
        primaryDisabled: false,
        openUrl: '',
        openLinkLabel: '',
      };
    }

    if (state.mode === 'site' && !state.sourceGeneration) {
      return {
        badgeState: 'unreconciled',
        badgeText: 'Reconcile in editor',
        detailText: 'This page is not linked to the editor yet. Open the editor list to reconcile it.',
        errorText: '',
        isDraft: isDraft,
        showPrimaryButton: false,
        primaryLabel: '',
        primaryDisabled: true,
        openUrl: getFallbackReturnUrl(),
        openLinkLabel: 'Open editor list',
      };
    }

    if (effectiveState === 'building') {
      var stageSuffix = st.stage ? ' · ' + String(st.stage) : '';
      return {
        badgeState: 'building',
        badgeText: 'Building preview' + stageSuffix,
        detailText: state.mode === 'site' ? COPY.PREVIOUS_OUTDATED : 'Preparing static preview...',
        errorText: '',
        isDraft: isDraft,
        showPrimaryButton: true,
        primaryLabel: 'Building' + stageSuffix + '...',
        primaryDisabled: true,
        openUrl: '',
        openLinkLabel: '',
      };
    }

    if (effectiveState === 'failed') {
      return {
        badgeState: 'failed',
        badgeText: hasPriorPage ? COPY.PREVIOUS_OUTDATED : 'Preview failed',
        detailText: '',
        errorText: formatPreviewError(st.error),
        isDraft: isDraft,
        showPrimaryButton: Boolean(state.key && state.sourceGeneration),
        primaryLabel: COPY.RETRY_LABEL,
        primaryDisabled: false,
        openUrl: state.mode === 'view' && st.url ? st.url : '',
        openLinkLabel: state.mode === 'view' && st.url ? COPY.PREVIOUS_OUTDATED : '',
      };
    }

    if (effectiveState === 'stale') {
      return {
        badgeState: 'stale',
        badgeText: COPY.STALE_LABEL,
        detailText: 'Saved files changed on disk.',
        errorText: '',
        isDraft: isDraft,
        showPrimaryButton: Boolean(state.key && state.sourceGeneration),
        primaryLabel: COPY.REFRESH_LABEL,
        primaryDisabled: false,
        openUrl: '',
        openLinkLabel: '',
      };
    }

    if (effectiveState === 'current') {
      return {
        badgeState: 'current',
        badgeText: COPY.CURRENT_LABEL,
        detailText: '',
        errorText: '',
        isDraft: isDraft,
        showPrimaryButton: state.mode === 'view' && Boolean(state.key && state.sourceGeneration),
        primaryLabel: COPY.IDLE_ACTION,
        primaryDisabled: false,
        openUrl: state.mode === 'view' && st.url ? st.url : '',
        openLinkLabel: state.mode === 'view' && st.url ? 'Open static preview' : '',
      };
    }

    // Default `idle`
    return {
      badgeState: 'idle',
      badgeText: COPY.IDLE_ACTION,
      detailText:
        state.mode === 'view'
          ? 'Build a local static preview from your saved Markdown files.'
          : '',
      errorText: '',
      isDraft: isDraft,
      showPrimaryButton: Boolean(state.key && state.sourceGeneration),
      primaryLabel: COPY.IDLE_ACTION,
      primaryDisabled: false,
      openUrl: '',
      openLinkLabel: '',
    };
  }

  function render() {
    mountBar();
    var vm = computeViewModel();

    if (ui) {
      ui.draftBanner.hidden = !vm.isDraft;
      ui.badge.setAttribute('data-state', vm.badgeState);
      ui.badge.textContent = vm.badgeText;

      ui.messageEl.textContent = vm.detailText;
      ui.messageEl.hidden = !vm.detailText;

      ui.errorEl.textContent = vm.errorText;
      ui.errorEl.hidden = !vm.errorText;

      ui.actionBtn.hidden = !vm.showPrimaryButton;
      ui.actionBtn.disabled = vm.primaryDisabled;
      ui.actionBtn.textContent = vm.primaryLabel;

      if (vm.openUrl && vm.openLinkLabel) {
        ui.openPriorLink.href = vm.openUrl;
        ui.openPriorLink.textContent = vm.openLinkLabel;
        ui.openPriorLink.hidden = false;
      } else {
        ui.openPriorLink.hidden = true;
      }
    }

    renderViewMain(vm);
  }

  function applyStatusPayload(data) {
    var nextStatus = {
      state: typeof data.state === 'string' ? data.state : 'idle',
      stage: data.stage || null,
      scope: data.scope || null,
      revision: data.revision || null,
      url: data.url || null,
      error: data.error || null,
    };

    state.offline = false;
    state.backoffMs = POLL_INTERVAL_MS;
    state.status = nextStatus;

    if (state.awaitingBuildNavigation) {
      if (nextStatus.state === 'current' && nextStatus.url) {
        var isDifferentTarget =
          state.mode === 'view' ||
          nextStatus.revision !== state.displayedRevision ||
          nextStatus.scope !== state.displayedScope;
        if (isDifferentTarget) {
          render();
          navigateTo(nextStatus.url, state.mode === 'view');
          return nextStatus;
        }
        state.awaitingBuildNavigation = false;
      } else if (nextStatus.state === 'failed') {
        // Sticky failure: stop waiting to navigate and display the failure without marking old DOM current.
        state.awaitingBuildNavigation = false;
      } else if (!state.buildInFlight && (nextStatus.state === 'stale' || nextStatus.state === 'idle')) {
        // Candidate was superseded or no longer building: stop waiting and show Refresh/build action.
        state.awaitingBuildNavigation = false;
      }
    }

    render();
    return nextStatus;
  }

  async function pollStatus() {
    if (state.unloading || state.sessionExpired || state.retired) {
      return null;
    }
    if (!state.key || !state.sourceGeneration) {
      return null;
    }
    if (state.pollInFlight || state.buildInFlight || typeof window.fetch !== 'function') {
      return null;
    }

    state.pollInFlight = true;
    var mySeq = ++state.requestSeq;

    try {
      var query =
        'key=' +
        encodeURIComponent(state.key) +
        '&sourceGeneration=' +
        encodeURIComponent(state.sourceGeneration);

      // Include displayed scope/revision on `P/site/...` unless we are awaiting a fresh build navigation.
      if (
        state.mode === 'site' &&
        !state.awaitingBuildNavigation &&
        state.displayedScope &&
        state.displayedRevision
      ) {
        query +=
          '&scope=' +
          encodeURIComponent(state.displayedScope) +
          '&revision=' +
          encodeURIComponent(state.displayedRevision);
      }

      var response = await window.fetch(PREVIEW_BASE_PATH + '/status?' + query, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
      });

      if (state.unloading || mySeq !== state.requestSeq) {
        return null;
      }

      if (response.status === 401) {
        state.sessionExpired = true;
        state.offline = false;
        state.awaitingBuildNavigation = false;
        clearPollTimer();
        render();
        return null;
      }

      if (response.status === 409) {
        var retiredBody = await response.json().catch(function () {
          return {};
        });
        if (state.unloading || mySeq !== state.requestSeq) {
          return null;
        }
        state.retired = true;
        state.awaitingBuildNavigation = false;
        state.status = {
          state: 'failed',
          stage: null,
          scope: state.status.scope,
          revision: state.status.revision,
          url: state.status.url,
          error: { message: (retiredBody && retiredBody.error) || 'Document was moved or deleted on disk.' },
        };
        clearPollTimer();
        render();
        return null;
      }

      if (response.status === 410) {
        state.offline = false;
        state.awaitingBuildNavigation = false;
        state.status = {
          state: 'stale',
          stage: null,
          scope: state.displayedScope || state.status.scope,
          revision: null,
          url: null,
          error: null,
        };
        render();
        return state.status;
      }

      if (!response.ok) {
        throw new Error('Status HTTP ' + String(response.status));
      }

      var data = await response.json();
      if (state.unloading || mySeq !== state.requestSeq) {
        return null;
      }
      return applyStatusPayload(data);
    } catch (_) {
      if (state.unloading || mySeq !== state.requestSeq) {
        return null;
      }
      state.offline = true;
      state.backoffMs = Math.min(MAX_BACKOFF_MS, Math.max(POLL_INTERVAL_MS * 2, state.backoffMs * 2));
      render();
      return null;
    } finally {
      state.pollInFlight = false;
      if (!state.unloading && !state.sessionExpired && !state.retired && isDocumentVisible()) {
        scheduleNextPoll(state.offline ? state.backoffMs : POLL_INTERVAL_MS);
      }
    }
  }

  async function triggerBuild() {
    if (
      state.unloading ||
      state.sessionExpired ||
      state.retired ||
      state.buildInFlight ||
      !state.key ||
      !state.sourceGeneration ||
      typeof window.fetch !== 'function'
    ) {
      return null;
    }

    state.buildInFlight = true;
    state.awaitingBuildNavigation = true;
    state.offline = false;
    state.backoffMs = POLL_INTERVAL_MS;
    clearPollTimer();

    // Advance sequence so any stale in-flight GET poll response is discarded.
    var mySeq = ++state.requestSeq;
    state.status = Object.assign({}, state.status, {
      state: 'building',
      stage: state.status.stage || 'queued',
      error: null,
    });
    render();

    try {
      var response = await window.fetch(PREVIEW_BASE_PATH + '/build', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          'X-Gutendocs-Preview': '1',
        },
        body: JSON.stringify({
          key: state.key,
          sourceGeneration: state.sourceGeneration,
        }),
      });

      if (state.unloading || mySeq !== state.requestSeq) {
        return null;
      }

      if (response.status === 401) {
        state.sessionExpired = true;
        state.awaitingBuildNavigation = false;
        render();
        return null;
      }

      if (response.status === 409) {
        var conflictData = await response.json().catch(function () {
          return {};
        });
        state.retired = true;
        state.awaitingBuildNavigation = false;
        state.status = {
          state: 'failed',
          stage: null,
          scope: state.status.scope,
          revision: state.status.revision,
          url: state.status.url,
          error: { message: (conflictData && conflictData.error) || 'Document identity is no longer active.' },
        };
        render();
        return null;
      }

      if (response.status === 410) {
        state.offline = false;
        state.awaitingBuildNavigation = false;
        state.status = {
          state: 'stale',
          stage: null,
          scope: state.displayedScope || state.status.scope,
          revision: null,
          url: null,
          error: null,
        };
        render();
        return state.status;
      }

      if (!response.ok) {
        var errData = await response.json().catch(function () {
          return {};
        });
        state.awaitingBuildNavigation = false;
        state.status = Object.assign({}, state.status, {
          state: 'failed',
          stage: null,
          error: (errData && errData.error) || { message: 'Preview build request failed (HTTP ' + String(response.status) + ').' },
        });
        render();
        return null;
      }

      var data = await response.json();
      if (state.unloading || mySeq !== state.requestSeq) {
        return null;
      }

      state.buildInFlight = false;
      return applyStatusPayload(data);
    } catch (_) {
      if (state.unloading || mySeq !== state.requestSeq) {
        return null;
      }
      state.offline = true;
      state.awaitingBuildNavigation = false;
      state.backoffMs = Math.min(MAX_BACKOFF_MS, Math.max(POLL_INTERVAL_MS * 2, state.backoffMs * 2));
      render();
      return null;
    } finally {
      state.buildInFlight = false;
      if (!state.unloading && !state.sessionExpired && !state.retired && isDocumentVisible()) {
        scheduleNextPoll(state.offline ? state.backoffMs : POLL_INTERVAL_MS);
      }
    }
  }

  function clearReturnPending() {
    if (state.returnPendingTimer !== null) {
      window.clearTimeout(state.returnPendingTimer);
      state.returnPendingTimer = null;
    }
    state.returnPending = false;
  }

  function returnToEditor() {
    var fallbackUrl = getFallbackReturnUrl();
    var hasOpener = false;
    try {
      hasOpener = Boolean(
        window.opener &&
        window.opener !== window &&
        !window.opener.closed &&
        typeof window.opener.postMessage === 'function'
      );
    } catch (_) {
      hasOpener = false;
    }

    if (!hasOpener || !state.key || !state.sourceGeneration) {
      navigateTo(fallbackUrl, false);
      return { mode: 'fallback', url: fallbackUrl };
    }

    clearReturnPending();
    state.returnPending = true;
    state.returnPendingTimer = window.setTimeout(function () {
      if (!state.returnPending) return;
      clearReturnPending();
      navigateTo(fallbackUrl, false);
    }, RETURN_ACK_TIMEOUT_MS);

    try {
      window.opener.postMessage(
        {
          channel: MESSAGE_CHANNEL,
          type: 'preview-return',
          key: state.key,
          sourceGeneration: state.sourceGeneration,
        },
        window.location.origin
      );
    } catch (_) {
      clearReturnPending();
      navigateTo(fallbackUrl, false);
      return { mode: 'fallback', url: fallbackUrl };
    }

    return { mode: 'postMessage', fallbackUrl: fallbackUrl };
  }

  function onWindowMessage(event) {
    if (!event || event.origin !== window.location.origin) {
      return;
    }
    var data = event.data;
    if (!data || typeof data !== 'object' || data.channel !== MESSAGE_CHANNEL) {
      return;
    }

    var matchesOpener = false;
    try {
      matchesOpener = Boolean(window.opener && event.source === window.opener);
    } catch (_) {
      matchesOpener = false;
    }
    if (!matchesOpener) {
      return;
    }

    // Verified one-shot opener gesture on `P/view` -> trigger POST P/build.
    if (
      data.type === 'preview-request' &&
      state.mode === 'view' &&
      !state.handshakeTriggered &&
      state.key &&
      state.sourceGeneration &&
      data.key === state.key &&
      data.sourceGeneration === state.sourceGeneration
    ) {
      state.handshakeTriggered = true;
      triggerBuild();
      return;
    }

    // Return-to-editor handshake responses from original editor opener.
    if (state.returnPending && data.key === state.key && data.sourceGeneration === state.sourceGeneration) {
      if (data.type === 'preview-return-ack') {
        clearReturnPending();
        if (typeof window.close === 'function') {
          window.close();
        }
        return;
      }
      if (data.type === 'preview-return-mismatch') {
        clearReturnPending();
        navigateTo(getFallbackReturnUrl(), false);
      }
    }
  }

  function initiateViewHandshake() {
    if (state.mode !== 'view' || !state.key || !state.sourceGeneration || config.initialError) {
      return;
    }
    var hasOpener = false;
    try {
      hasOpener = Boolean(
        window.opener &&
        window.opener !== window &&
        !window.opener.closed &&
        typeof window.opener.postMessage === 'function'
      );
    } catch (_) {
      hasOpener = false;
    }
    if (!hasOpener) {
      return;
    }
    try {
      window.opener.postMessage(
        {
          channel: MESSAGE_CHANNEL,
          type: 'preview-ready',
          key: state.key,
          sourceGeneration: state.sourceGeneration,
        },
        window.location.origin
      );
    } catch (_) {
      // ignore
    }
  }

  function onVisibilityOrFocus() {
    if (state.unloading || state.sessionExpired || state.retired) {
      return;
    }
    if (!isDocumentVisible()) {
      clearPollTimer();
      return;
    }
    state.backoffMs = POLL_INTERVAL_MS;
    clearPollTimer();
    pollStatus();
  }

  function destroy() {
    state.unloading = true;
    clearPollTimer();
    clearReturnPending();
    window.removeEventListener('message', onWindowMessage);
    window.removeEventListener('focus', onVisibilityOrFocus);
    window.removeEventListener('pageshow', onVisibilityOrFocus);
    window.removeEventListener('online', onVisibilityOrFocus);
    document.removeEventListener('visibilitychange', onVisibilityOrFocus);
    if (hostEl && hostEl.parentNode) {
      hostEl.parentNode.removeChild(hostEl);
    }
    hostEl = null;
    shadowRoot = null;
    ui = null;
  }

  window.addEventListener('message', onWindowMessage);
  window.addEventListener('focus', onVisibilityOrFocus);
  window.addEventListener('pageshow', onVisibilityOrFocus);
  window.addEventListener('online', onVisibilityOrFocus);
  document.addEventListener('visibilitychange', onVisibilityOrFocus);
  window.addEventListener('beforeunload', destroy);

  function boot() {
    render();
    initiateViewHandshake();
    if (state.key && state.sourceGeneration && !config.initialError) {
      pollStatus();
    }
  }

  window.gutendocsPreviewClient = {
    COPY: COPY,
    getState: function () {
      return {
        mode: state.mode,
        key: state.key,
        sourceGeneration: state.sourceGeneration,
        displayedScope: state.displayedScope,
        displayedRevision: state.displayedRevision,
        status: Object.assign({}, state.status),
        awaitingBuildNavigation: state.awaitingBuildNavigation,
        buildInFlight: state.buildInFlight,
        offline: state.offline,
        sessionExpired: state.sessionExpired,
        retired: state.retired,
        handshakeTriggered: state.handshakeTriggered,
      };
    },
    pollNow: pollStatus,
    triggerBuild: triggerBuild,
    returnToEditor: returnToEditor,
    formatError: formatPreviewError,
    getFallbackReturnUrl: getFallbackReturnUrl,
    getShadowRoot: function () {
      return shadowRoot;
    },
    destroy: destroy,
  };

  if (document.readyState === 'loading' && typeof document.addEventListener === 'function') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
