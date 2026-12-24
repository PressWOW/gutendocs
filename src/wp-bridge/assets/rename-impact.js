/* global wp, gutendocsRenameImpactState */
(function () {
  'use strict';

  var SEGMENT_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

  function splitKey(key) {
    if (typeof key !== 'string') {
      return { folder: '', stem: '' };
    }
    var idx = key.indexOf('/');
    if (idx < 0) {
      return { folder: '', stem: key };
    }
    return {
      folder: key.slice(0, idx),
      stem: key.slice(idx + 1),
    };
  }

  function stemToSlug(stem) {
    if (typeof stem !== 'string' || !stem) {
      return '';
    }
    var segments = stem.split('/');
    if (segments.length === 1) {
      return segments[0];
    }
    if (segments[segments.length - 1] === 'index') {
      return segments[segments.length - 2];
    }
    return segments[segments.length - 1];
  }

  function computeCanonicalRoute(folder, stem) {
    if (!stem) {
      return folder === 'pages' || !folder ? '/' : '/' + folder + '/';
    }
    var segments = stem.split('/');
    if (segments[segments.length - 1] === 'index') {
      segments.pop();
    }
    if (folder === 'pages') {
      return segments.length === 0 ? '/' : '/' + segments.join('/') + '/';
    }
    return segments.length === 0
      ? '/' + folder + '/'
      : '/' + folder + '/' + segments.join('/') + '/';
  }

  function computeSiblingKey(currentKey, newSlug) {
    var parts = splitKey(currentKey);
    if (!parts.folder || !parts.stem || !newSlug) {
      return currentKey;
    }
    var segments = parts.stem.split('/');
    var count = segments.length;
    if (count > 0 && segments[count - 1] === 'index') {
      if (count === 1) {
        return parts.folder + '/' + newSlug;
      }
      segments[count - 2] = newSlug;
      return parts.folder + '/' + segments.join('/');
    }
    segments[count - 1] = newSlug;
    return parts.folder + '/' + segments.join('/');
  }

  function validateStemInput(raw) {
    if (typeof raw !== 'string') {
      return { valid: false, reason: 'Path must be a non-empty string.' };
    }
    var trimmed = raw.trim().replace(/^\/+|\/+$/g, '').replace(/\.md$/i, '');
    if (!trimmed) {
      return { valid: false, reason: 'Path cannot be empty.' };
    }
    var segments = trimmed.split('/');
    for (var i = 0; i < segments.length; i += 1) {
      var seg = segments[i];
      if (!SEGMENT_RE.test(seg)) {
        return {
          valid: false,
          reason:
            'Invalid segment "' +
            seg +
            '": use lowercase letters, digits, and interior hyphens.',
        };
      }
      if (seg === 'assets') {
        return {
          valid: false,
          reason: 'Segment "assets" is reserved for media files.',
        };
      }
    }
    return { valid: true, stem: trimmed, slug: stemToSlug(trimmed) };
  }

  function groupReferencesByFile(references) {
    var groups = [];
    var byFile = Object.create(null);
    var list = Array.isArray(references) ? references : [];
    for (var i = 0; i < list.length; i += 1) {
      var ref = list[i];
      if (!ref || typeof ref !== 'object') continue;
      var file = ref.file || ref.sourceKey || 'Unknown file';
      if (!byFile[file]) {
        byFile[file] = { file: file, items: [] };
        groups.push(byFile[file]);
      }
      byFile[file].items.push(ref);
    }
    return groups;
  }

  function partitionIncomingReferences(incoming) {
    var list = Array.isArray(incoming) ? incoming : [];
    var unfixedByAlias = [];
    var helpedByAlias = [];
    for (var i = 0; i < list.length; i += 1) {
      var ref = list[i];
      if (!ref || typeof ref !== 'object') continue;
      if (ref.aliasHelps === false) {
        unfixedByAlias.push(ref);
      } else {
        helpedByAlias.push(ref);
      }
    }
    return {
      unfixedByAlias: unfixedByAlias,
      helpedByAlias: helpedByAlias,
    };
  }

  function getRequestPath(options) {
    if (!options) return '';
    if (typeof options.path === 'string') return options.path;
    if (typeof options.url === 'string') return options.url;
    return '';
  }

  function isManagedPostSaveRequest(options, postId) {
    if (!options || !postId) return false;
    var reqPath = getRequestPath(options);
    if (
      !reqPath ||
      reqPath.indexOf('/gutendocs/v1/') !== -1 ||
      reqPath.indexOf('/autosaves') !== -1
    ) {
      return false;
    }
    var method = (options.method || 'GET').toUpperCase();
    if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH') {
      return false;
    }
    var pattern = new RegExp(
      '(?:^|/)wp/v2/(?!media/|comments/|users/|taxonomies/|types/|statuses/|settings/)[^/?#]+/' +
        String(postId) +
        '(?:[?#]|$)'
    );
    return pattern.test(reqPath);
  }

  function extractRequestData(options) {
    if (!options) return null;
    if (options.data && typeof options.data === 'object') {
      return options.data;
    }
    if (typeof options.body === 'string' && options.body.trim().charAt(0) === '{') {
      try {
        var parsed = JSON.parse(options.body);
        if (parsed && typeof parsed === 'object') {
          return parsed;
        }
      } catch (_) {
        return null;
      }
    }
    return null;
  }

  function withUpdatedRequestData(options, updater) {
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

  function detectProposedKey(options, currentState) {
    if (!currentState.key || !currentState.folder) {
      return null;
    }
    var data = extractRequestData(options);
    if (data && data.gutendocs_move && data.gutendocs_move.proposedKey) {
      return null; // Already confirmed and attached
    }

    // 1. Explicit within-type folder move or stem change from Document Path panel
    if (currentState.pendingMoveStem && currentState.pendingMoveStem !== currentState.stem) {
      return currentState.folder + '/' + currentState.pendingMoveStem;
    }

    // 2. Native WordPress slug edit
    if (data && typeof data.slug === 'string' && data.slug.trim() !== '') {
      var nextSlug = data.slug.trim();
      var currentSlug = stemToSlug(currentState.stem);
      if (nextSlug !== currentSlug) {
        var siblingKey = computeSiblingKey(currentState.key, nextSlug);
        if (siblingKey !== currentState.key) {
          return siblingKey;
        }
      }
    }

    return null;
  }

  function formatLocation(ref) {
    if (ref && typeof ref.line === 'number') {
      return typeof ref.column === 'number'
        ? 'L' + ref.line + ':' + ref.column
        : 'L' + ref.line;
    }
    return '';
  }

  function formatKindBadge(ref) {
    var kind = ref && ref.kind ? String(ref.kind) : '';
    if (kind === 'parent') return 'Parent key';
    if (
      kind === 'markdown' ||
      kind === 'markdown-path' ||
      (ref && ref.aliasHelps === false && /\.md(?:[?#]|$)/i.test(String(ref.rawTarget || '')))
    ) {
      return 'Source .md path';
    }
    if (kind === 'asset') return 'Asset';
    if (ref && ref.viaAlias) return 'Via alias';
    if (ref && ref.aliasHelps === false) return 'Not fixed by alias';
    if (kind === 'url') return 'URL link';
    if (kind) return kind;
    return 'Link';
  }

  var helpers = {
    splitKey: splitKey,
    stemToSlug: stemToSlug,
    computeCanonicalRoute: computeCanonicalRoute,
    computeSiblingKey: computeSiblingKey,
    validateStemInput: validateStemInput,
    groupReferencesByFile: groupReferencesByFile,
    partitionIncomingReferences: partitionIncomingReferences,
    isManagedPostSaveRequest: isManagedPostSaveRequest,
    detectProposedKey: detectProposedKey,
  };

  if (typeof window !== 'undefined') {
    window.gutendocsRenameImpactHelpers = helpers;
  }

  if (
    typeof wp === 'undefined' ||
    !wp.apiFetch ||
    !wp.data ||
    !wp.element ||
    !wp.components ||
    typeof gutendocsRenameImpactState === 'undefined'
  ) {
    return;
  }

  var el = wp.element.createElement;
  var Fragment = wp.element.Fragment;
  var useState = wp.element.useState;
  var useEffect = wp.element.useEffect;

  var initialKey = gutendocsRenameImpactState.key || '';
  var initialParts = splitKey(initialKey);

  var state = {
    postId: Number(gutendocsRenameImpactState.postId) || 0,
    postType: gutendocsRenameImpactState.postType || 'page',
    key: initialKey,
    folder: gutendocsRenameImpactState.folder || initialParts.folder || '',
    stem: gutendocsRenameImpactState.stem || initialParts.stem || '',
    route:
      gutendocsRenameImpactState.route ||
      (initialKey ? computeCanonicalRoute(initialParts.folder, initialParts.stem) : ''),
    baseHash: gutendocsRenameImpactState.baseHash || '',
    aliases: Array.isArray(gutendocsRenameImpactState.aliases)
      ? gutendocsRenameImpactState.aliases.slice()
      : [],
    pendingMoveStem: '',
    modal: null, // { report, staleNotice, busy, resolve }
  };

  var listeners = [];
  function notifyListeners() {
    for (var i = 0; i < listeners.length; i += 1) {
      try {
        listeners[i]();
      } catch (_) {
        // ignore listener errors
      }
    }
  }

  if (typeof window !== 'undefined') {
    window.gutendocsRenameImpactBridge = {
      hasPendingMove: function () {
        return Boolean(state.pendingMoveStem && state.pendingMoveStem !== state.stem);
      },
    };

    if (typeof window.addEventListener === 'function') {
      window.addEventListener('gutendocs:snapshot-updated', function (event) {
        var detail = event && event.detail;
        if (!detail || typeof detail !== 'object' || !detail.acceptedRefresh) {
          return;
        }
        if (typeof detail.key === 'string' && detail.key.length > 0) {
          state.key = detail.key;
          var parts = splitKey(detail.key);
          state.folder = detail.folder || parts.folder;
          state.stem = detail.stem || parts.stem;
          state.route = detail.route || computeCanonicalRoute(state.folder, state.stem);
        }
        if (typeof detail.baseHash === 'string' && detail.baseHash.length > 0) {
          state.baseHash = detail.baseHash;
        }
        if (detail.overrides && Array.isArray(detail.overrides.aliases)) {
          state.aliases = detail.overrides.aliases.slice();
        } else if (Array.isArray(detail.aliases)) {
          state.aliases = detail.aliases.slice();
        }
        // Reset pending rename draft strictly on accepted refresh without emitting any editor edits
        state.pendingMoveStem = '';
        notifyListeners();
      });
    }
  }

  function subscribeState(fn) {
    listeners.push(fn);
    return function () {
      var idx = listeners.indexOf(fn);
      if (idx !== -1) {
        listeners.splice(idx, 1);
      }
    };
  }

  function syncStateFromResponse(result) {
    if (!result || typeof result !== 'object') return;
    if (typeof result.id === 'number' && result.id > 0 && state.postId === 0) {
      state.postId = result.id;
    }
    var gd = result.gutendocs;
    if (gd && typeof gd === 'object') {
      if (typeof gd.key === 'string' && gd.key.length > 0) {
        state.key = gd.key;
        var parts = splitKey(gd.key);
        state.folder = gd.folder || parts.folder;
        state.stem = gd.stem || parts.stem;
        state.route = gd.route || computeCanonicalRoute(state.folder, state.stem);
      }
      if (typeof gd.baseHash === 'string' && gd.baseHash.length > 0) {
        state.baseHash = gd.baseHash;
      }
      if (gd.overrides && Array.isArray(gd.overrides.aliases)) {
        state.aliases = gd.overrides.aliases.slice();
      } else if (Array.isArray(gd.aliases)) {
        state.aliases = gd.aliases.slice();
      }
      if (gd.contentRebased && typeof gd.rebasedPostContent === 'string') {
        try {
          var blockEditorDispatch = wp.data.dispatch('core/block-editor');
          if (blockEditorDispatch && blockEditorDispatch.resetBlocks && wp.blocks && wp.blocks.parse) {
            blockEditorDispatch.resetBlocks(wp.blocks.parse(gd.rebasedPostContent));
          }
        } catch (_) {
          // ignore
        }
      }
      state.pendingMoveStem = '';
      notifyListeners();
    }
  }

  function removeDiskConflictNotice() {
    try {
      var notices = wp.data.dispatch('core/notices');
      if (notices && notices.removeNotice) {
        notices.removeNotice('gutendocs-disk-conflict-notice');
      }
    } catch (_) {
      // ignore
    }
  }

  var activeImpactSeq = 0;

  function openConfirmationModal(report, staleNotice) {
    if (state.modal && typeof state.modal.resolve === 'function') {
      var prevResolve = state.modal.resolve;
      state.modal.resolve = null;
      prevResolve({ action: 'cancel' });
    }
    return new Promise(function (resolve) {
      state.modal = {
        report: report,
        staleNotice: staleNotice || '',
        busy: false,
        resolve: resolve,
      };
      notifyListeners();
    });
  }

  function setModalBusy(busy) {
    if (state.modal) {
      state.modal = Object.assign({}, state.modal, { busy: Boolean(busy) });
      notifyListeners();
    }
  }

  function closeConfirmationModal() {
    if (state.modal) {
      if (typeof state.modal.resolve === 'function') {
        var pendingResolve = state.modal.resolve;
        state.modal.resolve = null;
        pendingResolve({ action: 'cancel' });
      }
      state.modal = null;
      notifyListeners();
    }
  }

  function resolveModalChoice(choice) {
    var active = state.modal;
    if (!active || typeof active.resolve !== 'function') {
      return;
    }
    var fn = active.resolve;
    active.resolve = null;
    if (choice.action === 'cancel') {
      closeConfirmationModal();
    } else {
      setModalBusy(true);
    }
    fn(choice);
  }

  function fetchImpactReport(proposedKey) {
    var headers = {};
    if (state.baseHash) {
      headers['X-Gutendocs-Base-Hash'] = state.baseHash;
    }
    return wp.apiFetch({
      path: '/gutendocs/v1/impact/' + String(state.postId),
      method: 'POST',
      headers: headers,
      data: {
        proposedKey: proposedKey,
        baseHash: state.baseHash || undefined,
      },
    });
  }

  // Register OUTERMOST apiFetch middleware (runs before editor-sync.js and before WordPress REST save).
  wp.apiFetch.use(function (options, next) {
    var reqPath = getRequestPath(options);
    if (
      state.postId > 0 &&
      (reqPath.indexOf('/gutendocs/v1/reload/' + String(state.postId)) !== -1 ||
        reqPath.indexOf('/gutendocs/v1/status/' + String(state.postId)) !== -1)
    ) {
      // Never advance state.baseHash from status polling; accepted reloads update via gutendocs:snapshot-updated.
      return next(options);
    }

    if (!isManagedPostSaveRequest(options, state.postId)) {
      return next(options);
    }

    var proposedKey = detectProposedKey(options, state);
    if (!proposedKey) {
      return next(options).then(function (result) {
        syncStateFromResponse(result);
        return result;
      });
    }

    var proposedParts = splitKey(proposedKey);
    var reqSeq = ++activeImpactSeq;
    state.inFlight = true;
    notifyListeners();

    return fetchImpactReport(proposedKey)
      .then(function (impactResponse) {
        if (reqSeq !== activeImpactSeq) {
          var supersededErr = new Error('Move superseded by a newer request.');
          supersededErr.code = 'gutendocs_move_cancelled';
          return Promise.reject(supersededErr);
        }
        var activeReport = impactResponse && impactResponse.report ? impactResponse.report : null;
        if (!activeReport) {
          return next(options).then(function (result) {
            syncStateFromResponse(result);
            return result;
          });
        }

        function promptAndCommit(report, staleNotice) {
          return openConfirmationModal(report, staleNotice).then(function (choice) {
            if (!choice || choice.action === 'cancel') {
              try {
                var notices = wp.data.dispatch('core/notices');
                if (notices && notices.createInfoNotice) {
                  notices.createInfoNotice(
                    'Move cancelled. Your unsaved edits remain in the editor.',
                    { type: 'snackbar' }
                  );
                }
              } catch (_) {
                // ignore
              }
              var cancelErr = new Error('Move cancelled by user.');
              cancelErr.code = 'gutendocs_move_cancelled';
              return Promise.reject(cancelErr);
            }

            var movePayload = {
              proposedKey: report.proposedKey || proposedKey,
              snapshotDigest: report.snapshotDigest,
              keepOldUrlAsAlias: Boolean(choice.keepOldUrlAsAlias),
            };

            var forwardedOptions = withUpdatedRequestData(options, function (data) {
              data.gutendocs_move = movePayload;
              if (!data.slug && proposedParts.stem) {
                data.slug = stemToSlug(proposedParts.stem);
              }
              return data;
            });

            return next(forwardedOptions).then(
              function (result) {
                closeConfirmationModal();
                var oldRoute = report.oldRoute || state.route;
                syncStateFromResponse(result);
                try {
                  var notices = wp.data.dispatch('core/notices');
                  if (notices && notices.createSuccessNotice) {
                    notices.createSuccessNotice(
                      choice.keepOldUrlAsAlias
                        ? 'Document moved and ' + oldRoute + ' saved as an alias.'
                        : 'Document moved to ' + (state.route || report.proposedRoute) + '.',
                      { type: 'snackbar' }
                    );
                  }
                } catch (_) {
                  // ignore
                }
                return result;
              },
              function (err) {
                var status =
                  err && (err.data && err.data.status ? err.data.status : err.status);
                var gd = err && err.data && err.data.gutendocs ? err.data.gutendocs : null;

                if (status === 409 && gd && gd.code === 'IMPACT_STALE' && gd.report) {
                  removeDiskConflictNotice();
                  return promptAndCommit(
                    gd.report,
                    'Files on disk changed while you were reviewing. Review the updated impact report before continuing.'
                  );
                }

                if (status === 409 && gd && gd.code === 'RENAME_BLOCKED' && gd.report) {
                  removeDiskConflictNotice();
                  return promptAndCommit(
                    gd.report,
                    err.message || 'Move is blocked by repository rules.'
                  );
                }

                closeConfirmationModal();
                return Promise.reject(err);
              }
            );
          });
        }

        return promptAndCommit(activeReport, '');
      })
      .then(
        function (res) {
          if (reqSeq === activeImpactSeq) {
            state.inFlight = false;
            notifyListeners();
          }
          return res;
        },
        function (err) {
          if (reqSeq === activeImpactSeq) {
            state.inFlight = false;
            notifyListeners();
          }
          return Promise.reject(err);
        }
      );
  });

  function renderBadge(text, tone) {
    var bg = '#f0f0f1';
    var fg = '#1e1e1e';
    if (tone === 'warning') {
      bg = '#fcf0f1';
      fg = '#8a2424';
    } else if (tone === 'success') {
      bg = '#edfaef';
      fg = '#115e2a';
    } else if (tone === 'muted') {
      bg = '#f6f7f7';
      fg = '#50575e';
    }
    return el(
      'span',
      {
        style: {
          display: 'inline-block',
          padding: '1px 6px',
          borderRadius: '2px',
          fontSize: '11px',
          fontWeight: 600,
          lineHeight: '1.5',
          backgroundColor: bg,
          color: fg,
          marginRight: '6px',
          verticalAlign: 'middle',
        },
      },
      text
    );
  }

  function renderReferenceGroups(groups, options) {
    var opts = options || {};
    return groups.map(function (group) {
      return el(
        'div',
        {
          key: group.file,
          style: {
            border: '1px solid #dcdcde',
            borderRadius: '2px',
            padding: '10px 12px',
            marginBottom: '10px',
            backgroundColor: opts.highlightBg || '#ffffff',
          },
        },
        el(
          'div',
          {
            style: {
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
              fontSize: '12px',
              fontWeight: 600,
              marginBottom: '6px',
              color: '#1e1e1e',
              wordBreak: 'break-all',
            },
          },
          group.file
        ),
        el(
          'ul',
          {
            style: {
              margin: 0,
              paddingLeft: '18px',
            },
          },
          group.items.map(function (ref, idx) {
            var loc = formatLocation(ref);
            var badges = [];
            badges.push(
              renderBadge(
                formatKindBadge(ref),
                ref.aliasHelps === false ? 'warning' : 'success'
              )
            );
            if (ref.sourceStatus === 'draft' || ref.isDraft) {
              badges.push(renderBadge('Draft', 'muted'));
            }
            if (ref.isSelfLink || ref.sourceKey === state.key) {
              badges.push(renderBadge('Self-link', 'muted'));
            }

            return el(
              'li',
              {
                key: String(idx) + '-' + loc + '-' + String(ref.rawTarget || ''),
                style: {
                  marginBottom: '6px',
                  fontSize: '13px',
                  lineHeight: '1.45',
                },
              },
              el(
                'div',
                null,
                loc
                  ? el(
                      'span',
                      {
                        style: {
                          fontFamily:
                            'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                          fontSize: '12px',
                          color: '#50575e',
                          marginRight: '6px',
                        },
                      },
                      loc
                    )
                  : null,
                badges,
                el(
                  'code',
                  {
                    style: {
                      fontSize: '12px',
                      backgroundColor: '#f0f0f1',
                      padding: '1px 4px',
                      borderRadius: '2px',
                    },
                  },
                  String(ref.rawTarget || ref.target || '')
                ),
                ref.replacement
                  ? el(
                      Fragment,
                      null,
                      el('span', { style: { margin: '0 6px', color: '#50575e' } }, '->'),
                      el(
                        'code',
                        {
                          style: {
                            fontSize: '12px',
                            backgroundColor: '#edfaef',
                            color: '#115e2a',
                            padding: '1px 4px',
                            borderRadius: '2px',
                          },
                        },
                        String(ref.replacement)
                      )
                    )
                  : null
              )
            );
          })
        )
      );
    });
  }

  function RenameImpactModal(props) {
    var modalState = props.modalState;
    if (!modalState || !modalState.report) {
      return null;
    }

    var report = modalState.report;
    var Modal = wp.components.Modal;
    var Button = wp.components.Button;
    var Notice = wp.components.Notice;

    var blockers = Array.isArray(report.blockers) ? report.blockers : [];
    var hasBlockers = blockers.length > 0;
    var incoming = Array.isArray(report.incoming) ? report.incoming : [];
    var outgoing = Array.isArray(report.outgoing) ? report.outgoing : [];
    var partitioned = partitionIncomingReferences(incoming);
    var unfixedGroups = groupReferencesByFile(partitioned.unfixedByAlias);
    var helpedGroups = groupReferencesByFile(partitioned.helpedByAlias);
    var canKeepAlias = Boolean(report.canKeepAlias) && !hasBlockers;
    var busy = Boolean(modalState.busy);

    return el(
      Modal,
      {
        title: hasBlockers
          ? 'Cannot Move Document'
          : 'Review Link Impact Before Moving',
        onRequestClose: function () {
          if (!busy) {
            resolveModalChoice({ action: 'cancel' });
          }
        },
        shouldCloseOnClickOutside: false,
        style: { maxWidth: '680px', width: '100%' },
      },
      modalState.staleNotice
        ? el(
            'div',
            { style: { marginBottom: '14px' } },
            el(
              Notice,
              { status: 'warning', isDismissible: false },
              modalState.staleNotice
            )
          )
        : null,
      el(
        'div',
        {
          style: {
            backgroundColor: '#f6f7f7',
            border: '1px solid #dcdcde',
            borderRadius: '2px',
            padding: '10px 12px',
            marginBottom: '14px',
            fontSize: '13px',
          },
        },
        el(
          'div',
          { style: { marginBottom: '4px' } },
          el('strong', null, 'URL: '),
          el('code', null, report.oldRoute || state.route),
          el('span', { style: { margin: '0 6px' } }, '->'),
          el('code', null, report.proposedRoute || '')
        ),
        el(
          'div',
          { style: { color: '#50575e' } },
          el('strong', null, 'File: '),
          el('code', null, 'docs/' + (report.oldKey || state.key) + '.md'),
          el('span', { style: { margin: '0 6px' } }, '->'),
          el('code', null, 'docs/' + (report.proposedKey || '') + '.md')
        )
      ),
      hasBlockers
        ? el(
            'div',
            { style: { marginBottom: '14px' } },
            el(
              Notice,
              { status: 'error', isDismissible: false },
              el(
                'div',
                null,
                el('strong', null, 'Move blocked:'),
                el(
                  'ul',
                  { style: { margin: '6px 0 0', paddingLeft: '18px' } },
                  blockers.map(function (blocker, idx) {
                    return el(
                      'li',
                      { key: String(idx) },
                      blocker.message || String(blocker)
                    );
                  })
                )
              )
            )
          )
        : null,
      unfixedGroups.length > 0
        ? el(
            'section',
            { style: { marginBottom: '16px' }, 'aria-label': 'References an alias cannot repair' },
            el(
              'h3',
              { style: { margin: '0 0 8px', fontSize: '14px', color: '#8a2424' } },
              'Not fixed by URL alias (' + partitioned.unfixedByAlias.length + ')'
            ),
            el(
              'div',
              { style: { marginBottom: '8px' } },
              el(
                Notice,
                { status: 'warning', isDismissible: false },
                'A URL alias cannot repair relative .md source paths or frontmatter parent keys. Update these files manually — Gutendocs never edits other Markdown files automatically.'
              )
            ),
            renderReferenceGroups(unfixedGroups, { highlightBg: '#fff8f8' })
          )
        : null,
      el(
        'section',
        { style: { marginBottom: '16px' }, 'aria-label': 'Incoming URL references' },
        el(
          'h3',
          { style: { margin: '0 0 8px', fontSize: '14px' } },
          'Incoming URL references (' + partitioned.helpedByAlias.length + ')'
        ),
        helpedGroups.length > 0
          ? renderReferenceGroups(helpedGroups)
          : el(
              'p',
              { style: { margin: 0, color: '#50575e', fontSize: '13px' } },
              incoming.length === 0
                ? 'No other documents link to this page.'
                : 'No URL-based incoming links (see source-path references above).'
            )
      ),
      outgoing.length > 0
        ? el(
            'section',
            { style: { marginBottom: '16px' }, 'aria-label': 'Outgoing relative links and assets' },
            el(
              'h3',
              { style: { margin: '0 0 8px', fontSize: '14px' } },
              'Outgoing relative links & assets on this page (' + outgoing.length + ')'
            ),
            el(
              'p',
              { style: { margin: '0 0 8px', color: '#50575e', fontSize: '12px' } },
              'Local assets inside docs/ are rebased automatically on folder moves; check relative document links below.'
            ),
            renderReferenceGroups(
              groupReferencesByFile(
                outgoing.map(function (ref) {
                  return Object.assign(
                    { file: 'docs/' + (report.oldKey || state.key) + '.md' },
                    ref
                  );
                })
              )
            )
          )
        : null,
      el(
        'div',
        {
          style: {
            display: 'flex',
            justifyContent: 'flex-end',
            alignItems: 'center',
            gap: '8px',
            flexWrap: 'wrap',
            borderTop: '1px solid #dcdcde',
            paddingTop: '12px',
            marginTop: '12px',
          },
        },
        el(
          Button,
          {
            variant: 'tertiary',
            disabled: busy,
            onClick: function () {
              resolveModalChoice({ action: 'cancel' });
            },
          },
          'Cancel'
        ),
        el(
          Button,
          {
            variant: 'secondary',
            disabled: hasBlockers || busy,
            isBusy: busy,
            onClick: function () {
              resolveModalChoice({ action: 'continue', keepOldUrlAsAlias: false });
            },
          },
          'Review and continue'
        ),
        el(
          Button,
          {
            variant: 'primary',
            disabled: !canKeepAlias || busy,
            isBusy: busy,
            onClick: function () {
              resolveModalChoice({ action: 'alias', keepOldUrlAsAlias: true });
            },
          },
          'Keep old URL as alias'
        )
      )
    );
  }

  function triggerMoveSave(normalizedStem) {
    var editorSelect = wp.data.select('core/editor');
    var editorDispatch = wp.data.dispatch('core/editor');
    state.pendingMoveStem = normalizedStem;
    notifyListeners();

    if (editorSelect && editorSelect.isEditedPostDirty && editorSelect.isEditedPostDirty()) {
      if (editorDispatch && editorDispatch.savePost) {
        editorDispatch.savePost();
      }
      return;
    }

    // Editor has no other dirty edits: dispatch a direct REST update through apiFetch
    // so both rename-impact and editor-sync middlewares execute cleanly.
    var coreSelect = wp.data.select('core');
    var entityConfig =
      coreSelect && coreSelect.getEntityConfig
        ? coreSelect.getEntityConfig('postType', state.postType)
        : null;
    var baseUrl =
      entityConfig && entityConfig.baseURL
        ? entityConfig.baseURL
        : '/wp/v2/' + (state.postType === 'page' ? 'pages' : state.postType === 'post' ? 'posts' : state.postType);

    if (state.inFlight || state.modal) {
      return;
    }

    wp.apiFetch({
      path: baseUrl + '/' + String(state.postId),
      method: 'POST',
      data: {
        id: state.postId,
        slug: stemToSlug(normalizedStem),
      },
    })
      .then(function (updatedPost) {
        if (updatedPost) {
          var coreDispatch = wp.data.dispatch('core');
          if (coreDispatch && coreDispatch.receiveEntityRecords && state.postType) {
            coreDispatch.receiveEntityRecords('postType', state.postType, [updatedPost]);
          } else if (editorDispatch && editorDispatch.editPost) {
            var currentSlug =
              editorSelect && editorSelect.getEditedPostAttribute
                ? editorSelect.getEditedPostAttribute('slug')
                : null;
            if (currentSlug !== updatedPost.slug) {
              editorDispatch.editPost({ slug: updatedPost.slug });
            }
          }
        }
      })
      .catch(function (err) {
        if (err && err.code === 'gutendocs_move_cancelled') {
          return;
        }
        var notices = wp.data.dispatch('core/notices');
        if (notices && notices.createErrorNotice) {
          notices.createErrorNotice(
            (err && err.message) || 'Failed to move document.'
          );
        }
      });
  }

  function RenameImpactController() {
    var _tick = useState(0);
    var setTick = _tick[1];
    var _draftStem = useState(state.stem);
    var draftStem = _draftStem[0];
    var setDraftStem = _draftStem[1];

    useEffect(function () {
      var unsub = subscribeState(function () {
        setTick(function (n) {
          return n + 1;
        });
        if (!state.pendingMoveStem) {
          setDraftStem(state.stem);
        }
      });
      return function () {
        unsub();
        closeConfirmationModal();
      };
    }, []);

    var Panel =
      (wp.editor && wp.editor.PluginDocumentSettingPanel) ||
      (wp.editPost && wp.editPost.PluginDocumentSettingPanel);

    var validation = validateStemInput(draftStem);
    var hasPathChange = validation.valid && validation.stem !== state.stem;
    var previewRoute = validation.valid
      ? computeCanonicalRoute(state.folder, validation.stem)
      : '';

    return el(
      Fragment,
      null,
      Panel && state.key
        ? el(
            Panel,
            {
              name: 'gutendocs-document-path',
              title: 'Document Path',
            },
            el(
              'p',
              { style: { marginTop: 0, fontSize: '12px', color: '#50575e' } },
              'Move or rename within ',
              el('code', null, 'docs/' + state.folder + '/'),
              '. Saving checks every internal link before committing.'
            ),
            el(wp.components.TextControl, {
              label: 'Path within ' + state.folder + '/',
              value: draftStem,
              onChange: function (value) {
                setDraftStem(value);
                var check = validateStemInput(value);
                state.pendingMoveStem =
                  check.valid && check.stem !== state.stem ? check.stem : '';
              },
              help: !validation.valid
                ? validation.reason
                : hasPathChange
                ? 'New URL: ' + previewRoute
                : 'Current URL: ' + state.route,
              __nextHasNoMarginBottom: true,
            }),
            hasPathChange
              ? el(
                  'div',
                  {
                    style: {
                      display: 'flex',
                      gap: '8px',
                      marginTop: '10px',
                      flexWrap: 'wrap',
                    },
                  },
                  el(
                    wp.components.Button,
                    {
                      variant: 'secondary',
                      size: 'compact',
                      disabled: Boolean(state.inFlight || state.modal),
                      onClick: function () {
                        triggerMoveSave(validation.stem);
                      },
                    },
                    'Move & review links'
                  ),
                  el(
                    wp.components.Button,
                    {
                      variant: 'tertiary',
                      size: 'compact',
                      onClick: function () {
                        state.pendingMoveStem = '';
                        setDraftStem(state.stem);
                        notifyListeners();
                      },
                    },
                    'Reset'
                  )
                )
              : null
          )
        : null,
      el(RenameImpactModal, { modalState: state.modal })
    );
  }

  if (wp.plugins && wp.plugins.registerPlugin) {
    wp.plugins.registerPlugin('gutendocs-rename-impact', {
      render: RenameImpactController,
    });
  }
})();
