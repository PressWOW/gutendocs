/**
 * Gutendocs Bridge - Direct Hierarchical Page Ordering Controls
 *
 * License: CC0-1.0
 * SPDX-License-Identifier: CC0-1.0
 */
/* global wp, gutendocsPageOrderingState */
(() => {
  'use strict';

  if (
    typeof wp === 'undefined' ||
    !wp.apiFetch ||
    typeof gutendocsPageOrderingState === 'undefined' ||
    !window.gutendocsListSync
  ) {
    return;
  }

  const config = gutendocsPageOrderingState;
  const strings = config.strings || {};
  const reorderPath = String(config.reorderPath || '/gutendocs/v1/list/page/reorder');
  const genericError = strings.errorGeneric || 'Could not save the new page order.';
  const listSync = window.gutendocsListSync;

  const tbody = document.getElementById('the-list');
  const table = tbody?.closest('.wp-list-table') || null;
  if (!tbody || !table) return;

  table.classList.add('gutendocs-po-table');

  const DRAG_THRESHOLD_PX = 4;
  const INTERACTIVE_SELECTOR = 'a, button, input, select, textarea, label, .row-actions, .inline-editor, .check-column, .toggle-row, .gutendocs-po-controls';
  const ACTIONS = ['top', 'up', 'down', 'bottom'];
  const ACTION_ICONS = {
    top: { dashicon: 'arrow-up-alt2', count: 2, template: strings.moveTop || 'Move %s to top' },
    up: { dashicon: 'arrow-up-alt2', count: 1, template: strings.moveUp || 'Move %s up' },
    down: { dashicon: 'arrow-down-alt2', count: 1, template: strings.moveDown || 'Move %s down' },
    bottom: { dashicon: 'arrow-down-alt2', count: 2, template: strings.moveBottom || 'Move %s to bottom' },
  };
  const FOCUS_FALLBACK = {
    top: ['top', 'down', 'bottom', 'up'],
    up: ['up', 'down', 'bottom', 'top'],
    down: ['down', 'up', 'top', 'bottom'],
    bottom: ['bottom', 'up', 'top', 'down'],
  };
  const DROP_CLASSES = ['gutendocs-po-drop-before', 'gutendocs-po-drop-after', 'gutendocs-po-drop-inside', 'gutendocs-po-drop-invalid'];
  const DRAG_CLASSES = ['gutendocs-po-drag-source', 'gutendocs-po-drag-descendant', 'gutendocs-po-invalid-target'];

  let saving = false;
  let drag = null;

  const formatLabel = (template, title) => String(template || '%s').replace('%s', () => title || 'page');
  const getPostId = (row) => (row?.id?.startsWith('post-') ? Math.max(0, parseInt(row.id.slice(5), 10) || 0) : 0);
  const getInlineText = (row, postId, selector) =>
    String(row.querySelector(`#inline_${postId} ${selector}`)?.textContent || '').trim();
  const getParentId = (row, postId) => Math.max(0, parseInt(getInlineText(row, postId, '.post_parent'), 10) || 0);
  const getTitle = (row, postId) =>
    getInlineText(row, postId, '.post_title') || String(row.querySelector('.row-title')?.textContent || '').trim();

  function buildHierarchy() {
    const entries = [];
    const byId = Object.create(null);
    const siblings = Object.create(null);
    for (const row of tbody.querySelectorAll('tr.iedit[id^="post-"]')) {
      if (row.parentNode !== tbody) continue;
      const id = getPostId(row);
      if (!id) continue;
      const parentId = getParentId(row, id);
      const entry = { id, parentId, title: getTitle(row, id), row };
      entries.push(entry);
      byId[id] = entry;
      (siblings[parentId] ||= []).push(entry);
    }
    return { entries, byId, siblings };
  }

  function isDescendantOf(entry, ancestorId, hierarchy) {
    let cursor = entry ? entry.parentId : 0;
    const visited = Object.create(null);
    while (cursor > 0 && !visited[cursor]) {
      if (cursor === ancestorId) return true;
      visited[cursor] = true;
      cursor = hierarchy.byId[cursor]?.parentId || 0;
    }
    return false;
  }

  function getSubtreeEntries(entry, hierarchy) {
    const start = hierarchy.entries.indexOf(entry);
    if (start === -1) return [entry];
    const list = [entry];
    for (let i = start + 1; i < hierarchy.entries.length; i += 1) {
      if (!isDescendantOf(hierarchy.entries[i], entry.id, hierarchy)) break;
      list.push(hierarchy.entries[i]);
    }
    return list;
  }

  function applicableActionsFor(index, siblingCount) {
    if (siblingCount < 2) return [];
    const actions = [];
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
    const meta = ACTION_ICONS[action];
    const label = formatLabel(meta.template, entry.title);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = `gutendocs-po-btn-${entry.id}-${action}`;
    btn.className = 'gutendocs-po-btn button button-small';
    btn.dataset.gutendocsPoAction = action;
    btn.dataset.postId = String(entry.id);
    btn.setAttribute('aria-label', label);
    btn.title = label;
    for (let i = 0; i < meta.count; i += 1) {
      const icon = document.createElement('span');
      icon.className = `dashicons dashicons-${meta.dashicon}`;
      icon.setAttribute('aria-hidden', 'true');
      btn.appendChild(icon);
    }
    return btn;
  }

  function renderControls() {
    const hierarchy = buildHierarchy();
    for (const entry of hierarchy.entries) {
      const cell = entry.row.querySelector('.column-title') || entry.row.querySelector('.row-title')?.closest('td, th');
      if (!cell) continue;
      cell.classList.add('gutendocs-po-title-cell');

      const existingGroup = cell.querySelector('.gutendocs-po-controls');
      const groupSiblings = hierarchy.siblings[entry.parentId] || [];
      const actions = applicableActionsFor(groupSiblings.indexOf(entry), groupSiblings.length);

      if (actions.length === 0) {
        existingGroup?.parentNode?.removeChild(existingGroup);
        continue;
      }

      let group = existingGroup;
      if (!group) {
        group = document.createElement('span');
        group.className = 'gutendocs-po-controls';
        group.setAttribute('role', 'group');
        cell.appendChild(group);
      }
      group.setAttribute('aria-label', `Reorder ${entry.title || 'page'}`);
      group.textContent = '';
      for (const action of actions) group.appendChild(createMoveButton(action, entry));
    }
  }

  const clearErrorNotice = () => listSync.clearNotice('.gutendocs-po-notice');
  const showErrorNotice = (message) =>
    listSync.showNotice(typeof message === 'string' && message.trim() ? message.trim() : genericError, {
      className: 'gutendocs-po-notice',
      dataAttr: 'data-gutendocs-po-notice',
      dismissLabel: strings.dismiss || 'Dismiss this notice.',
    });

  function setBusyState(active, postId) {
    saving = active;
    tbody.classList.toggle('gutendocs-po-busy', active);
    for (const row of tbody.querySelectorAll('.gutendocs-po-saving-row')) {
      row.classList.remove('gutendocs-po-saving-row');
    }
    if (active && postId) {
      document.getElementById(`post-${postId}`)?.classList.add('gutendocs-po-saving-row');
    }
  }

  function restoreFocus(focusTarget) {
    if (!focusTarget?.postId) return;
    const row = document.getElementById(`post-${focusTarget.postId}`);
    if (!row) return;

    let el = null;
    if (focusTarget.type === 'button' && focusTarget.action) {
      for (const candidate of FOCUS_FALLBACK[focusTarget.action] || ACTIONS) {
        el = row.querySelector(`[data-gutendocs-po-action="${candidate}"]`);
        if (el) break;
      }
    }
    (el || row.querySelector('.row-title'))?.focus?.({ preventScroll: true });
  }

  async function submitReorder(opts) {
    clearErrorNotice();
    setBusyState(true, opts.id);

    const baseDigest = listSync.getDigest();
    let succeeded = false;
    try {
      const res = await wp.apiFetch({
        path: reorderPath,
        method: 'POST',
        data: { id: opts.id, position: opts.position, targetId: opts.targetId, baseDigest },
      });
      if (!res || res.status !== 'ok' || typeof res.digest !== 'string') throw new Error(genericError);
      succeeded = true;
      await listSync.endReorder(res.digest, { skipFocusRestore: true });
    } catch (err) {
      showErrorNotice(err?.message);
      if (!succeeded) {
        try {
          await listSync.endReorder(null, { forceRefresh: true, skipFocusRestore: true });
        } catch {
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
    for (const row of tbody.querySelectorAll(DROP_CLASSES.map((c) => `.${c}`).join(', '))) {
      row.classList.remove(...DROP_CLASSES);
      row.removeAttribute('data-gutendocs-drop-position');
      row.removeAttribute('data-gutendocs-drop-label');
      row.querySelector('.gutendocs-po-title-cell')?.removeAttribute('data-gutendocs-drop-label');
    }
  }

  function computeDropTarget(state, clientX, clientY) {
    const entries = state?.hierarchy?.entries;
    if (!entries?.length) return null;

    const tableRect = table.getBoundingClientRect();
    const tbodyRect = tbody.getBoundingClientRect();
    if (
      clientX < tableRect.left - 80 || clientX > tableRect.right + 80 ||
      clientY < tbodyRect.top - 48 || clientY > tbodyRect.bottom + 48
    ) {
      return null;
    }

    let matched = null;
    let position = null;
    for (const entry of entries) {
      const rect = entry.row.getBoundingClientRect();
      if (clientY >= rect.top && clientY <= rect.bottom) {
        matched = entry;
        const relY = rect.height > 0 ? (clientY - rect.top) / rect.height : 0.5;
        position = relY < 0.28 ? 'before' : relY > 0.72 ? 'after' : 'inside';
        break;
      }
    }

    if (!matched) {
      if (clientY < entries[0].row.getBoundingClientRect().top) {
        matched = entries[0];
        position = 'before';
      } else if (clientY > entries[entries.length - 1].row.getBoundingClientRect().bottom) {
        matched = entries[entries.length - 1];
        position = 'after';
      } else {
        return null;
      }
    }

    const invalid = matched.id === state.postId || Boolean(state.subtreeIds[matched.id]);
    let indicatorRow = matched.row;
    if (!invalid && position === 'after') {
      const sub = getSubtreeEntries(matched, state.hierarchy);
      indicatorRow = sub[sub.length - 1].row;
    }
    return { position, targetId: matched.id, targetTitle: matched.title, indicatorRow, invalid };
  }

  function updateDropVisuals(target) {
    clearDropIndicators();
    if (!target) return;

    if (target.invalid) {
      target.indicatorRow.classList.add('gutendocs-po-drop-invalid');
      target.indicatorRow.setAttribute('data-gutendocs-drop-position', 'invalid');
      return;
    }

    target.indicatorRow.classList.add(`gutendocs-po-drop-${target.position}`);
    target.indicatorRow.setAttribute('data-gutendocs-drop-position', target.position);
    if (target.position === 'inside') {
      const dropLabel = formatLabel(strings.dropInside || 'Move under %s', target.targetTitle);
      target.indicatorRow.setAttribute('data-gutendocs-drop-label', dropLabel);
      target.indicatorRow.querySelector('.gutendocs-po-title-cell')?.setAttribute('data-gutendocs-drop-label', dropLabel);
    }
  }

  function cleanupDragDom() {
    clearDropIndicators();
    tbody.classList.remove('gutendocs-po-dragging');
    for (const row of tbody.querySelectorAll(DRAG_CLASSES.map((c) => `.${c}`).join(', '))) {
      row.classList.remove(...DRAG_CLASSES);
      row.removeAttribute('data-gutendocs-drop-invalid');
    }
  }

  const toggleDragListeners = (bind) => {
    const method = bind ? 'addEventListener' : 'removeEventListener';
    window[method]('pointermove', onPointerMove, true);
    window[method]('pointerup', onPointerUp, true);
    window[method]('pointercancel', onPointerCancel, true);
    window[method]('blur', onPointerCancel);
    window[method]('keydown', onDragKeyDown, true);
  };

  function activateDrag(clientX, clientY) {
    if (!drag || drag.active) return;
    drag.active = true;
    clearErrorNotice();

    const activeEl = document.activeElement;
    if (activeEl && document.getElementById('posts-filter')?.contains(activeEl)) activeEl.blur?.();
    window.getSelection?.()?.removeAllRanges?.();
    window.inlineEditPost?.revert?.();

    listSync.beginReorder();

    const hierarchy = buildHierarchy();
    const sourceEntry = hierarchy.byId[drag.postId];
    const subtree = sourceEntry ? getSubtreeEntries(sourceEntry, hierarchy) : [];
    const subtreeIds = Object.create(null);
    for (const item of subtree) {
      subtreeIds[item.id] = true;
      item.row.classList.add('gutendocs-po-invalid-target', item.id === drag.postId ? 'gutendocs-po-drag-source' : 'gutendocs-po-drag-descendant');
      item.row.setAttribute('data-gutendocs-drop-invalid', '1');
    }

    drag.hierarchy = hierarchy;
    drag.subtreeIds = subtreeIds;
    tbody.classList.add('gutendocs-po-dragging');
    drag.dropTarget = computeDropTarget(drag, clientX, clientY);
    updateDropVisuals(drag.dropTarget);
  }

  function cancelDrag(restoreRowFocus) {
    if (!drag) return;
    const { active: wasActive, row } = drag;
    drag = null;
    toggleDragListeners(false);
    if (wasActive) {
      cleanupDragDom();
      listSync.endReorder(null);
      if (restoreRowFocus) row?.querySelector('.row-title')?.focus?.({ preventScroll: true });
    }
  }

  const matchesPointer = (event) =>
    drag && (drag.pointerId === null || typeof event.pointerId !== 'number' || event.pointerId === drag.pointerId);

  function onPointerMove(event) {
    if (!matchesPointer(event)) return;
    if (!drag.active) {
      if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < DRAG_THRESHOLD_PX) return;
      activateDrag(event.clientX, event.clientY);
      event.preventDefault();
      return;
    }
    event.preventDefault();
    drag.dropTarget = computeDropTarget(drag, event.clientX, event.clientY);
    updateDropVisuals(drag.dropTarget);
  }

  function onPointerUp(event) {
    if (!matchesPointer(event)) return;
    const state = drag;
    drag = null;
    toggleDragListeners(false);
    if (!state.active) return;

    const finalTarget = computeDropTarget(state, event.clientX, event.clientY) || state.dropTarget;
    cleanupDragDom();

    if (!finalTarget) {
      listSync.endReorder(null);
      return;
    }
    if (finalTarget.invalid) {
      showErrorNotice(formatLabel(strings.invalidTarget || 'Cannot move %s under itself or one of its descendants.', state.title));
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
    if (drag && (event.key === 'Escape' || event.key === 'Esc')) {
      event.preventDefault();
      event.stopPropagation();
      cancelDrag(true);
    }
  }

  tbody.addEventListener('pointerdown', (event) => {
    if (saving || drag || event.button !== 0 || tbody.querySelector('tr.inline-editor')) return;
    const target = event.target;
    if (!target?.closest || target.closest(INTERACTIVE_SELECTOR)) return;

    const row = target.closest('tr.iedit[id^="post-"]');
    const postId = getPostId(row);
    if (!row || row.parentNode !== tbody || !postId) return;

    drag = {
      pointerId: typeof event.pointerId === 'number' ? event.pointerId : null,
      row,
      postId,
      title: getTitle(row, postId),
      startX: event.clientX,
      startY: event.clientY,
      active: false,
      hierarchy: null,
      subtreeIds: null,
      dropTarget: null,
    };
    toggleDragListeners(true);
  });

  tbody.addEventListener('click', (event) => {
    const btn = event.target?.closest?.('.gutendocs-po-btn');
    if (!btn || !tbody.contains(btn)) return;

    event.preventDefault();
    event.stopPropagation();
    if (saving || drag) return;

    const postId = parseInt(btn.dataset.postId || '', 10);
    const action = String(btn.dataset.gutendocsPoAction || '');
    if (!postId || !ACTIONS.includes(action)) return;

    listSync.beginReorder();
    submitReorder({
      id: postId,
      position: action,
      targetId: null,
      focusTarget: { type: 'button', postId, action },
    });
  });

  listSync.onRefresh(() => {
    if (!drag && !saving) renderControls();
  });

  renderControls();
})();
