/* global wp, gutendocsEditorState */
(function () {
  if (typeof wp === 'undefined' || !wp.apiFetch || !wp.data || typeof gutendocsEditorState === 'undefined') {
    return;
  }

  const state = {
    postId: Number(gutendocsEditorState.postId) || 0,
    key: gutendocsEditorState.key || '',
    baseHash: gutendocsEditorState.baseHash || '',
    pendingConflictHash: null,
    noticeId: 'gutendocs-disk-conflict-notice',
    pollTimer: null,
    saving: false,
    pollGeneration: 0,
  };

  function getRequestPath(options) {
    if (!options) return '';
    if (typeof options.path === 'string') return options.path;
    if (typeof options.url === 'string') return options.url;
    return '';
  }

  function isTargetPostMutation(options) {
    const reqPath = getRequestPath(options);
    if (!reqPath || reqPath.includes('/gutendocs/v1/') || reqPath.includes('/autosaves')) {
      return false;
    }
    const method = (options.method || 'GET').toUpperCase();
    if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH' && method !== 'DELETE') {
      return false;
    }
    if (state.postId > 0 && reqPath.includes('/' + String(state.postId))) {
      return true;
    }
    // Newly created post saved via collection endpoint (e.g. POST /wp/v2/pages)
    if (method === 'POST' && !state.key && /\/wp\/v2\/[a-z0-9_-]+(?:\?.*)?$/i.test(reqPath)) {
      return true;
    }
    return false;
  }

  function updateStateFromPostResponse(result) {
    if (!result || typeof result !== 'object') return;
    if (typeof result.id === 'number' && result.id > 0 && state.postId === 0) {
      state.postId = result.id;
    }
    if (result.gutendocs && typeof result.gutendocs === 'object') {
      if (typeof result.gutendocs.key === 'string' && result.gutendocs.key.length > 0) {
        state.key = result.gutendocs.key;
      }
      if (typeof result.gutendocs.baseHash === 'string' && result.gutendocs.baseHash.length > 0) {
        state.baseHash = result.gutendocs.baseHash;
      }
      if (result.gutendocs.inherited || result.gutendocs.effective || result.gutendocs.provenance) {
        window.dispatchEvent(new CustomEvent('gutendocs:snapshot-updated', { detail: result.gutendocs }));
      }
      clearConflictNotice();
    }
  }

  function showConflictNotice(currentHash, message) {
    state.pendingConflictHash = currentHash || null;
    const notices = wp.data.dispatch('core/notices');
    if (!notices) return;

    const actions = [
      {
        label: 'Reload from disk',
        onClick: reloadFromDisk,
      },
    ];
    if (currentHash) {
      actions.push({
        label: 'Overwrite disk with my edits',
        onClick: function () {
          overwriteDisk(currentHash);
        },
      });
    }

    notices.createWarningNotice(
      message || 'This Markdown file changed on disk since you opened it. Your unsaved edits are preserved.',
      {
        id: state.noticeId,
        isDismissible: false,
        actions: actions,
      },
    );
  }

  function clearConflictNotice() {
    state.pendingConflictHash = null;
    const notices = wp.data.dispatch('core/notices');
    if (notices && notices.removeNotice) {
      notices.removeNotice(state.noticeId);
    }
  }

  async function reloadFromDisk() {
    try {
      const data = await wp.apiFetch({
        path: '/gutendocs/v1/reload/' + String(state.postId),
        method: 'POST',
      });
      state.pollGeneration += 1;
      if (data && data.key) {
        state.key = data.key;
      }
      if (data && data.baseHash) {
        state.baseHash = data.baseHash;
      }
      clearConflictNotice();
      const editorDispatch = wp.data.dispatch('core/editor');
      const blockEditorDispatch = wp.data.dispatch('core/block-editor');
      if (editorDispatch && editorDispatch.editPost) {
        const patch = {
          title: data.title,
          status: data.status,
        };
        if (typeof data.featured_media === 'number') {
          patch.featured_media = data.featured_media;
        }
        if (data.overrides && typeof data.overrides === 'object' && !Array.isArray(data.overrides)) {
          const editorSelect = wp.data.select('core/editor');
          const currentMeta =
            editorSelect && editorSelect.getEditedPostAttribute
              ? editorSelect.getEditedPostAttribute('meta')
              : null;
          patch.meta = Object.assign(
            {},
            currentMeta && typeof currentMeta === 'object' && !Array.isArray(currentMeta) ? currentMeta : {},
            { _gutendocs_overrides: data.overrides },
          );
        }
        editorDispatch.editPost(patch);
      }
      if (data && (data.inherited || data.effective || data.provenance)) {
        window.dispatchEvent(new CustomEvent('gutendocs:snapshot-updated', { detail: data }));
      }
      if (blockEditorDispatch && blockEditorDispatch.resetBlocks && wp.blocks && wp.blocks.parse) {
        blockEditorDispatch.resetBlocks(wp.blocks.parse(data.content || ''));
      }
      const notices = wp.data.dispatch('core/notices');
      if (notices) {
        notices.createSuccessNotice('Reloaded latest changes from disk.', {
          type: 'snackbar',
        });
      }
    } catch (err) {
      const notices = wp.data.dispatch('core/notices');
      if (notices) {
        notices.createErrorNotice('Failed to reload from disk: ' + (err && err.message ? err.message : String(err)));
      }
    }
  }

  async function overwriteDisk(reviewedHash) {
    // Bind the explicit overwrite strictly to the newly reviewed disk hash.
    // If disk changes again before save completes, the server will return a fresh 409 conflict.
    state.baseHash = reviewedHash;
    state.pollGeneration += 1;
    clearConflictNotice();
    const editorDispatch = wp.data.dispatch('core/editor');
    if (editorDispatch && editorDispatch.savePost) {
      editorDispatch.savePost();
    }
  }

  // Middleware: attach this tab's loaded baseHash on save & delete requests, synchronously update state from save responses, and surface 409 conflicts.
  wp.apiFetch.use(async function (options, next) {
    const isMutation = isTargetPostMutation(options);
    const nextOptions = Object.assign({}, options);
    if (isMutation && state.baseHash) {
      nextOptions.headers = Object.assign({}, nextOptions.headers || {}, {
        'X-Gutendocs-Base-Hash': state.baseHash,
      });
    }

    if (isMutation) {
      state.saving = true;
      state.pollGeneration += 1;
    }

    try {
      const result = await next(nextOptions);
      if (isMutation) {
        state.pollGeneration += 1;
        const method = (nextOptions.method || 'GET').toUpperCase();
        if (method === 'DELETE') {
          state.baseHash = '';
          clearConflictNotice();
        } else {
          updateStateFromPostResponse(result);
        }
      }
      return result;
    } catch (err) {
      const status = err && (err.data && err.data.status ? err.data.status : err.status);
      const gd = err && err.data && err.data.gutendocs ? err.data.gutendocs : null;
      if (status === 409 && gd) {
        showConflictNotice(gd.currentHash, err.message);
      }
      throw err;
    } finally {
      if (isMutation) {
        state.saving = false;
      }
    }
  });

  async function pollStatus() {
    if (state.saving || !state.postId || !state.key) return;
    const generationAtStart = state.pollGeneration;
    try {
      const res = await wp.apiFetch({
        path: '/gutendocs/v1/status/' + String(state.postId),
        method: 'GET',
        headers: state.baseHash ? { 'X-Gutendocs-Base-Hash': state.baseHash } : {},
      });
      // Ignore any stale poll response that raced with a save or reload
      if (!res || state.saving || generationAtStart !== state.pollGeneration) {
        return;
      }
      if (res.status === 'conflict') {
        if (res.currentHash !== state.pendingConflictHash) {
          showConflictNotice(res.currentHash, res.message);
        }
      } else if (res.status === 'ok') {
        if (res.currentHash) {
          state.baseHash = res.currentHash;
        }
        if (state.pendingConflictHash) {
          clearConflictNotice();
        }
      }
    } catch (_) {
      // Transient polling errors are ignored until next interval
    }
  }

  const intervalMs = Math.max(1000, Number(gutendocsEditorState.pollInterval) || 3000);
  state.pollTimer = window.setInterval(function () {
    pollStatus();
  }, intervalMs);

  window.addEventListener('beforeunload', function () {
    if (state.pollTimer) {
      window.clearInterval(state.pollTimer);
    }
  });
})();
