// SPDX-License-Identifier: CC0-1.0

import { compareUtf8Bytes } from '../content/ids.js';

function compareTitleText(a, b) {
  const left = (a.metadata?.title ?? a.slug ?? '').toLowerCase();
  const right = (b.metadata?.title ?? b.slug ?? '').toLowerCase();
  return compareUtf8Bytes(left, right);
}

function compareTitles(a, b) {
  return compareTitleText(a, b) || (a.postId ?? 0) - (b.postId ?? 0) || compareUtf8Bytes(a.key, b.key);
}

function order(doc) {
  return doc.metadata?.order ?? 0;
}

export function compareSiblings(a, b) {
  return order(a) - order(b) || compareTitles(a, b);
}

export function inferDirectoryParentStem(folder, stem, byKey) {
  const segs = stem.split('/');
  let dirs = segs.at(-1) === 'index' ? segs.slice(0, -2) : segs.slice(0, -1);
  while (dirs.length > 0) {
    const cand = `${dirs.join('/')}/index`;
    if (cand !== stem && byKey.has(`${folder}/${cand}`)) return cand;
    dirs = dirs.slice(0, -1);
  }
  if (stem !== 'index' && byKey.has(`${folder}/index`)) return 'index';
  return null;
}

export function validateParent(byKey, key, parentKey) {
  const seen = new Set([key]);
  while (parentKey != null) {
    if (seen.has(parentKey)) {
      return { code: 'CYCLE', message: 'A page cannot be moved under itself or one of its descendants.' };
    }
    seen.add(parentKey);
    const parent = byKey.get(parentKey);
    if (!parent) return { code: 'INVALID_MOVE', message: 'The selected parent does not exist.' };
    parentKey = parent.parentKey;
  }
  return null;
}

// WordPress may assign different IDs, so only distinct titles can safely share an order.
function gap(left, right) {
  return compareTitleText(left, right) < 0 ? 0 : 1;
}

function shiftRun(siblings, index, step, mover, value) {
  if (!Number.isSafeInteger(value)) return null;
  const changes = new Map([[mover, value]]);
  let previous = mover;
  for (let i = index; siblings[i]; i += step) {
    const next = siblings[i];
    value += step > 0 ? gap(previous, next) : -gap(next, previous);
    if (step > 0 ? order(next) >= value : order(next) <= value) break;
    if (!Number.isSafeInteger(value)) return null;
    changes.set(next, value);
    previous = next;
  }
  return changes;
}

function planOrders(siblings, index, mover) {
  const left = siblings[index - 1];
  const right = siblings[index];
  const min = left ? order(left) + gap(left, mover) : Number.MIN_SAFE_INTEGER;
  const max = right ? order(right) - gap(mover, right) : Number.MAX_SAFE_INTEGER;
  if (min <= max) {
    return new Map([[mover, Math.max(min, Math.min(max, order(mover)))]]);
  }

  // No integer fits. Stop as soon as an existing sibling can keep its order.
  const backward = shiftRun(siblings, index - 1, -1, mover, max);
  const forward = shiftRun(siblings, index, 1, mover, min);
  if (!forward) return backward;
  if (!backward) return forward;
  if (backward.size === forward.size && order(mover) === max) return backward;
  return backward.size < forward.size ? backward : forward;
}

function insertionIndex(position, siblings, target, from) {
  switch (position) {
    case 'before': return siblings.indexOf(target);
    case 'after': return siblings.indexOf(target) + 1;
    case 'inside':
    case 'bottom': return siblings.length;
    case 'top': return 0;
    case 'up': return Math.max(0, from - 1);
    case 'down': return Math.min(siblings.length, from + 1);
    default: return -1;
  }
}

// Input is the complete snapshot of one hierarchical type. No document is mutated.
export function planReorder(documents, { key, position, targetKey }) {
  const byKey = new Map(documents.map((doc) => [doc.key, doc]));
  const mover = byKey.get(key);
  const relative = ['before', 'after', 'inside'].includes(position);
  const target = byKey.get(targetKey);
  if (!mover || (relative ? !target : targetKey !== null)) {
    return { code: 'INVALID_MOVE', message: 'Invalid page or drop target.' };
  }
  const error = validateParent(byKey, key, targetKey ?? mover.parentKey);
  if (error) return error;
  const parentKey = position === 'inside' ? targetKey : (target ?? mover).parentKey ?? null;
  const siblings = documents.filter((doc) => (doc.parentKey ?? null) === parentKey).sort(compareSiblings);
  const from = siblings.indexOf(mover);
  if (from !== -1) siblings.splice(from, 1);
  const index = insertionIndex(position, siblings, target, from);
  if (index < 0) return { code: 'INVALID_MOVE', message: 'Unknown move position.' };
  if (from === index) return { changes: [] };

  const orders = planOrders(siblings, index, mover);
  if (!orders) return { code: 'INVALID_MOVE', message: 'Page order exceeds the supported integer range.' };
  const changes = [];
  for (const [doc, value] of orders) {
    const metadata = {};
    if (value !== order(doc)) metadata.order = value;
    if (doc === mover && from === -1) {
      const nextParent = parentKey === null ? null : byKey.get(parentKey).stem;
      const inferredParent = inferDirectoryParentStem(doc.folder, doc.stem, byKey);
      metadata.parent = nextParent === inferredParent ? undefined : nextParent;
    }
    if (Object.keys(metadata).length) changes.push({ doc, metadata });
  }
  return { changes };
}
