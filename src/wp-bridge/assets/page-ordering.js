/**
 * Gutendocs Bridge - Direct Hierarchical Page Ordering Controls
 *
 * License: CC0-1.0
 * SPDX-License-Identifier: CC0-1.0
 */
/* global wp, gutendocsPageOrderingState */
(function () {
  'use strict';

  if (
    typeof wp === 'undefined' ||
    !wp.apiFetch ||
    typeof gutendocsPageOrderingState === 'undefined' ||
    !window.gutendocsListSync
  ) {
    return;
  }

  var config = gutendocsPageOrderingState;
  var strings = config.strings || {};
  var reorderPath = String(config.reorderPath || '/gutendocs/v1/list/page/reorder');
  var listSync = window.gutendocsListSync;

  var tbody = document.getElementById('the-list');
  var table = tbody ? tbody.closest('.wp-list-table') : null;
  if (!tbody || !table) {
    return;
  }

  table.classList.add('gutendocs-po-table');

  var DRAG_THRESHOLD_PX = 4;
  var INTERACTIVE_SELECTOR = 'a, button, input, select, textarea, label, .row-actions, .inline-editor, .check-column, .toggle-row, .gutendocs-po-controls';
  var ACTIONS = ['top', 'up', 'down', 'bottom'];
  var ACTION_ICONS = {
    top: { dashicon: 'arrow-up-alt2', count: 2, template: strings.moveTop || 'Move %s to top' },
    up: { dashicon: 'arrow-up-alt2', count: 1, template: strings.moveUp || 'Move %s up' },
    down: { dashicon: 'arrow-down-alt2', count: 1, template: strings.moveDown || 'Move %s down' },
    bottom: { dashicon: 'arrow-down-alt2', count: 2, template: strings.moveBottom || 'Move %s to bottom' },
  };
  var FOCUS_FALLBACK = {
    top: ['top', 'down', 'bottom', 'up'],
    up: ['up', 'down', 'bottom', 'top'],
    down: ['down', 'up', 'top', 'bottom'],
    bottom: ['bottom', 'up', 'top', 'down'],
  };

  var saving = false;
  var drag = null;

  function formatLabel(template, title) {
    var safeTitle = title || 'page';
    return String(template || '%s').replace('%s', function () {
      return safeTitle;
    });
  }

  function getPostId(row) {
    if (!row || !row.id || row.id.indexOf('post-') !== 0) return 0;
    var parsed = parseInt(row.id.slice(5), 10);
    return parsed > 0 ? parsed : 0;
  }

  function getInlineText(row, postId, selector) {
    var el = row.querySelector('#inline_' + postId + ' ' + selector);
    return el ? String(el.textContent || '').trim() : '';
  }

  function getParentId(row, postId) {
    var raw = getInlineText(row, postId, '.post_parent');
    var parsed = parseInt(raw, 10);
    return parsed > 0 ? parsed : 0;
  }

  function getTitle(row, postId) {
    var inlineTitle = getInlineText(row, postId, '.post_title');
    if (inlineTitle) return inlineTitle;
    var link = row.querySelector('.row-title');
    return link ? String(link.textContent || '').trim() : '';
  }

  function buildHierarchy() {
    var entries = [];
    var byId = Object.create(null);
    var siblings = Object.create(null);
    var rows = tbody.querySelectorAll('tr.iedit[id^="post-"]');

    for (var i = 0; i < rows.length; i += 1) {
      var row = rows[i];
      if (row.parentNode !== tbody) continue;
      var id = getPostId(row);
      if (!id) continue;
      var parentId = getParentId(row, id);
      var entry = {
        id: id,
        parentId: parentId,
        title: getTitle(row, id),
        row: row,
      };
      entries.push(entry);
      byId[id] = entry;
      if (!siblings[parentId]) siblings[parentId] = [];
      siblings[parentId].push(entry);
    }

    return { entries: entries, byId: byId, siblings: siblings };
  }

  function isDescendantOf(entry, ancestorId, hierarchy) {
    var cursor = entry ? entry.parentId : 0;
    var visited = Object.create(null);
    while (cursor > 0 && !visited[cursor]) {
      if (cursor === ancestorId) return true;
      visited[cursor] = true;
      cursor = hierarchy.byId[cursor] ? hierarchy.byId[cursor].parentId : 0;
    }
    return false;
  }

  function getSubtreeEntries(entry, hierarchy) {
    var start = hierarchy.entries.indexOf(entry);
    if (start === -1) return [entry];
    var list = [entry];
    for (var i = start + 1; i < hierarchy.entries.length; i += 1) {
      if (!isDescendantOf(hierarchy.entries[i], entry.id, hierarchy)) {
        break;
      }
      list.push(hierarchy.entries[i]);
    }
    return list;
  }

  function applicableActionsFor(index, siblingCount) {
    if (siblingCount < 2) return [];
    var actions = [];
    if (index > 0) {
      if (index > 1) actions.push('top');
      actions.push('up');
    }
    if (index < siblingCount - 1) {
      actions.push('down');
      if (index < siblingCount - 2) actions.push('bottom');
    }
    return actions;
  }

  function createMoveButton(action, entry) {
    var meta = ACTION_ICONS[action];
    var label = formatLabel(meta.template, entry.title);
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'gutendocs-po-btn-' + entry.id + '-' + action;
    btn.className = 'gutendocs-po-btn button button-small';
    btn.dataset.gutendocsPoAction = action;
    btn.dataset.postId = String(entry.id);
    btn.setAttribute('aria-label', label);
    btn.title = label;
    for (var i = 0; i < meta.count; i += 1) {
      var icon = document.createElement('span');
      icon.className = 'dashicons dashicons-' + meta.dashicon;
      icon.setAttribute('aria-hidden', 'true');
      btn.appendChild(icon);
    }
    return btn;
  }

  function renderControls() {
    var hierarchy = buildHierarchy();
    for (var i = 0; i < hierarchy.entries.length; i += 1) {
      var entry = hierarchy.entries[i];
      var cell = entry.row.querySelector('.column-title');
      if (!cell) {
        var rowTitle = entry.row.querySelector('.row-title');
        cell = rowTitle ? rowTitle.closest('td, th') : null;
      }
      if (!cell) continue;
      cell.classList.add('gutendocs-po-title-cell');

      var existingGroup = cell.querySelector('.gutendocs-po-controls');
      var groupSiblings = hierarchy.siblings[entry.parentId] || [];
      var actions = applicableActionsFor(groupSiblings.indexOf(entry), groupSiblings.length);

      if (actions.length === 0) {
        if (existingGroup && existingGroup.parentNode) {
          existingGroup.parentNode.removeChild(existingGroup);
        }
        continue;
      }

      var group = existingGroup;
      if (!group) {
        group = document.createElement('span');
        group.className = 'gutendocs-po-controls';
        group.setAttribute('role', 'group');
        cell.appendChild(group);
      }
      group.setAttribute('aria-label', 'Reorder ' + (entry.title || 'page'));
      group.textContent = '';

      for (var a = 0; a < actions.length; a += 1) {
        group.appendChild(createMoveButton(actions[a], entry));
      }
    }
  }

  function clearErrorNotice() {
    listSync.clearNotice('.gutendocs-po-notice');
  }

  function showErrorNotice(message) {
    var text = typeof message === 'string' && message.trim()
      ? message.trim()
      : (strings.errorGeneric || 'Could not save the new page order.');
    listSync.showNotice(text, {
      className: 'gutendocs-po-notice',
      dataAttr: 'data-gutendocs-po-notice',
      dismissLabel: strings.dismiss || 'Dismiss this notice.',
    });
  }

  function setBusyState(active, postId) {
    saving = active;
    tbody.classList.toggle('gutendocs-po-busy', active);
    var prevRows = tbody.querySelectorAll('.gutendocs-po-saving-row');
    for (var i = 0; i < prevRows.length; i += 1) {
      prevRows[i].classList.remove('gutendocs-po-saving-row');
    }
    if (active && postId) {
      var row = document.getElementById('post-' + postId);
      if (row) row.classList.add('gutendocs-po-saving-row');
    }
  }

  function restoreFocus(focusTarget) {
    if (!focusTarget || !focusTarget.postId) return;
    var row = document.getElementById('post-' + focusTarget.postId);
    if (!row) return;

    var el = null;
    if (focusTarget.type === 'button' && focusTarget.action) {
      var order = FOCUS_FALLBACK[focusTarget.action] || ACTIONS;
      for (var i = 0; i < order.length; i += 1) {
        var cand = row.querySelector('[data-gutendocs-po-action="' + order[i] + '"]');
        if (cand) {
          el = cand;
          break;
        }
      }
    }
    if (!el) {
      el = row.querySelector('.row-title');
    }
    if (el && typeof el.focus === 'function') {
      el.focus({ preventScroll: true });
    }
  }

  async function submitReorder(opts) {
    clearErrorNotice();
    setBusyState(true, opts.id);

    var baseDigest = listSync.getDigest();
    var succeeded = false;
    try {
      var res = await wp.apiFetch({
        path: reorderPath,
        method: 'POST',
        data: {
          id: opts.id,
          position: opts.position,
          targetId: opts.targetId,
          baseDigest: baseDigest,
        },
      });

      if (!res || res.status !== 'ok' || typeof res.digest !== 'string') {
        throw new Error(strings.errorGeneric || 'Could not save the new page order.');
      }

      succeeded = true;
      await listSync.endReorder(res.digest, { skipFocusRestore: true });
    } catch (err) {
      var msg = err && typeof err.message === 'string' && err.message.trim()
        ? err.message.trim()
        : (strings.errorGeneric || 'Could not save the new page order.');
      showErrorNotice(msg);
      if (!succeeded) {
        try {
          await listSync.endReorder(null, { forceRefresh: true, skipFocusRestore: true });
        } catch (_) {
          // Ensure finally still releases busy state and repaints controls
        }
      }
    } finally {
      setBusyState(false, 0);
      renderControls();
      restoreFocus(opts.focusTarget);
    }
  }

  // --- Native row drag-and-drop (Pointer Events, never detaches <tr> rows) ---

  function clearDropIndicators() {
    var marked = tbody.querySelectorAll(
      '.gutendocs-po-drop-before, .gutendocs-po-drop-after, .gutendocs-po-drop-inside, .gutendocs-po-drop-invalid'
    );
    for (var i = 0; i < marked.length; i += 1) {
      marked[i].classList.remove(
        'gutendocs-po-drop-before',
        'gutendocs-po-drop-after',
        'gutendocs-po-drop-inside',
        'gutendocs-po-drop-invalid'
      );
      marked[i].removeAttribute('data-gutendocs-drop-position');
      marked[i].removeAttribute('data-gutendocs-drop-label');
      var titleCell = marked[i].querySelector('.gutendocs-po-title-cell');
      if (titleCell) titleCell.removeAttribute('data-gutendocs-drop-label');
    }
  }

  function computeDropTarget(state, clientX, clientY) {
    if (!state || !state.hierarchy) return null;
    var entries = state.hierarchy.entries;
    if (!entries.length) return null;

    var tableRect = table.getBoundingClientRect();
    var tbodyRect = tbody.getBoundingClientRect();
    if (
      clientX < tableRect.left - 80 ||
      clientX > tableRect.right + 80 ||
      clientY < tbodyRect.top - 48 ||
      clientY > tbodyRect.bottom + 48
    ) {
      return null;
    }

    var matched = null;
    var position = null;
    for (var i = 0; i < entries.length; i += 1) {
      var rect = entries[i].row.getBoundingClientRect();
      if (clientY >= rect.top && clientY <= rect.bottom) {
        matched = entries[i];
        var relY = rect.height > 0 ? (clientY - rect.top) / rect.height : 0.5;
        if (relY < 0.28) {
          position = 'before';
        } else if (relY > 0.72) {
          position = 'after';
        } else {
          position = 'inside';
        }
        break;
      }
    }

    if (!matched) {
      var firstRect = entries[0].row.getBoundingClientRect();
      var lastRect = entries[entries.length - 1].row.getBoundingClientRect();
      if (clientY < firstRect.top) {
        matched = entries[0];
        position = 'before';
      } else if (clientY > lastRect.bottom) {
        matched = entries[entries.length - 1];
        position = 'after';
      } else {
        return null;
      }
    }

    var invalid = matched.id === state.postId || Boolean(state.subtreeIds[matched.id]);
    var indicatorRow = matched.row;
    if (!invalid && position === 'after') {
      var sub = getSubtreeEntries(matched, state.hierarchy);
      indicatorRow = sub[sub.length - 1].row;
    }

    return {
      position: position,
      targetId: matched.id,
      targetTitle: matched.title,
      indicatorRow: indicatorRow,
      invalid: invalid,
    };
  }

  function updateDropVisuals(target) {
    clearDropIndicators();
    if (!target) return;

    if (target.invalid) {
      target.indicatorRow.classList.add('gutendocs-po-drop-invalid');
      target.indicatorRow.setAttribute('data-gutendocs-drop-position', 'invalid');
      return;
    }

    target.indicatorRow.classList.add('gutendocs-po-drop-' + target.position);
    target.indicatorRow.setAttribute('data-gutendocs-drop-position', target.position);
    if (target.position === 'inside') {
      var dropLabel = formatLabel(strings.dropInside || 'Move under %s', target.targetTitle);
      target.indicatorRow.setAttribute('data-gutendocs-drop-label', dropLabel);
      var titleCell = target.indicatorRow.querySelector('.gutendocs-po-title-cell');
      if (titleCell) titleCell.setAttribute('data-gutendocs-drop-label', dropLabel);
    }
  }

  function cleanupDragDom() {
    clearDropIndicators();
    tbody.classList.remove('gutendocs-po-dragging');
    var flagged = tbody.querySelectorAll(
      '.gutendocs-po-drag-source, .gutendocs-po-drag-descendant, .gutendocs-po-invalid-target'
    );
    for (var i = 0; i < flagged.length; i += 1) {
      flagged[i].classList.remove(
        'gutendocs-po-drag-source',
        'gutendocs-po-drag-descendant',
        'gutendocs-po-invalid-target'
      );
      flagged[i].removeAttribute('data-gutendocs-drop-invalid');
    }
  }

  function detachDragListeners() {
    window.removeEventListener('pointermove', onPointerMove, true);
    window.removeEventListener('pointerup', onPointerUp, true);
    window.removeEventListener('pointercancel', onPointerCancel, true);
    window.removeEventListener('blur', onPointerCancel);
    window.removeEventListener('keydown', onDragKeyDown, true);
  }

  function activateDrag(clientX, clientY) {
    if (!drag || drag.active) return;
    drag.active = true;
    clearErrorNotice();

    var activeEl = document.activeElement;
    var postsForm = document.getElementById('posts-filter');
    if (activeEl && postsForm && postsForm.contains(activeEl) && typeof activeEl.blur === 'function') {
      activeEl.blur();
    }
    if (window.getSelection) {
      var sel = window.getSelection();
      if (sel && typeof sel.removeAllRanges === 'function') sel.removeAllRanges();
    }

    if (window.inlineEditPost && typeof window.inlineEditPost.revert === 'function') {
      window.inlineEditPost.revert();
    }

    listSync.beginReorder();

    var hierarchy = buildHierarchy();
    var sourceEntry = hierarchy.byId[drag.postId];
    var subtree = sourceEntry ? getSubtreeEntries(sourceEntry, hierarchy) : [];
    var subtreeIds = Object.create(null);
    for (var i = 0; i < subtree.length; i += 1) {
      subtreeIds[subtree[i].id] = true;
      subtree[i].row.classList.add('gutendocs-po-invalid-target');
      subtree[i].row.setAttribute('data-gutendocs-drop-invalid', '1');
      if (subtree[i].id === drag.postId) {
        subtree[i].row.classList.add('gutendocs-po-drag-source');
      } else {
        subtree[i].row.classList.add('gutendocs-po-drag-descendant');
      }
    }

    drag.hierarchy = hierarchy;
    drag.subtreeIds = subtreeIds;
    tbody.classList.add('gutendocs-po-dragging');

    drag.dropTarget = computeDropTarget(drag, clientX, clientY);
    updateDropVisuals(drag.dropTarget);
  }

  function cancelDrag(restoreRowFocus) {
    if (!drag) return;
    var wasActive = drag.active;
    var row = drag.row;
    drag = null;
    detachDragListeners();
    if (wasActive) {
      cleanupDragDom();
      listSync.endReorder(null);
      if (restoreRowFocus && row) {
        var titleLink = row.querySelector('.row-title');
        if (titleLink && typeof titleLink.focus === 'function') {
          titleLink.focus({ preventScroll: true });
        }
      }
    }
  }

  function onPointerMove(event) {
    if (!drag) return;
    if (drag.pointerId !== null && typeof event.pointerId === 'number' && event.pointerId !== drag.pointerId) {
      return;
    }
    if (!drag.active) {
      var dx = event.clientX - drag.startX;
      var dy = event.clientY - drag.startY;
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) {
        return;
      }
      activateDrag(event.clientX, event.clientY);
      event.preventDefault();
      return;
    }

    event.preventDefault();
    drag.dropTarget = computeDropTarget(drag, event.clientX, event.clientY);
    updateDropVisuals(drag.dropTarget);
  }

  function onPointerUp(event) {
    if (!drag) return;
    if (drag.pointerId !== null && typeof event.pointerId === 'number' && event.pointerId !== drag.pointerId) {
      return;
    }

    var state = drag;
    drag = null;
    detachDragListeners();

    if (!state.active) {
      return;
    }

    var finalTarget = computeDropTarget(state, event.clientX, event.clientY) || state.dropTarget;
    cleanupDragDom();

    if (!finalTarget) {
      listSync.endReorder(null);
      return;
    }

    if (finalTarget.invalid) {
      showErrorNotice(
        formatLabel(
          strings.invalidTarget || 'Cannot move %s under itself or one of its descendants.',
          state.title
        )
      );
      listSync.endReorder(null);
      return;
    }

    submitReorder({
      id: state.postId,
      position: finalTarget.position,
      targetId: finalTarget.targetId,
      focusTarget: { type: 'row', postId: state.postId },
    });
  }

  function onPointerCancel() {
    cancelDrag(true);
  }

  function onDragKeyDown(event) {
    if (!drag) return;
    if (event.key === 'Escape' || event.key === 'Esc') {
      event.preventDefault();
      event.stopPropagation();
      cancelDrag(true);
    }
  }

  tbody.addEventListener('pointerdown', function (event) {
    if (saving || drag || event.button !== 0) return;
    if (tbody.querySelector('tr.inline-editor')) return;

    var target = event.target;
    if (!target || !target.closest) return;
    if (target.closest(INTERACTIVE_SELECTOR)) return;

    var row = target.closest('tr.iedit[id^="post-"]');
    var postId = getPostId(row);
    if (!row || row.parentNode !== tbody || !postId) return;

    drag = {
      pointerId: typeof event.pointerId === 'number' ? event.pointerId : null,
      row: row,
      postId: postId,
      title: getTitle(row, postId),
      startX: event.clientX,
      startY: event.clientY,
      active: false,
      hierarchy: null,
      subtreeIds: null,
      dropTarget: null,
    };

    window.addEventListener('pointermove', onPointerMove, true);
    window.addEventListener('pointerup', onPointerUp, true);
    window.addEventListener('pointercancel', onPointerCancel, true);
    window.addEventListener('blur', onPointerCancel);
    window.addEventListener('keydown', onDragKeyDown, true);
  });

  tbody.addEventListener('click', function (event) {
    var btn = event.target && event.target.closest ? event.target.closest('.gutendocs-po-btn') : null;
    if (!btn || !tbody.contains(btn)) return;

    event.preventDefault();
    event.stopPropagation();

    if (saving || drag) return;

    var postId = parseInt(btn.dataset.postId || '', 10);
    var action = String(btn.dataset.gutendocsPoAction || '');
    if (!postId || ACTIONS.indexOf(action) === -1) return;

    listSync.beginReorder();
    submitReorder({
      id: postId,
      position: action,
      targetId: null,
      focusTarget: { type: 'button', postId: postId, action: action },
    });
  });

  listSync.onRefresh(function () {
    if (!drag && !saving) {
      renderControls();
    }
  });

  renderControls();
})();
