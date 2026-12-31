import { isDeepStrictEqual } from 'node:util';
import { equivalent, markup, opening, shape } from './blocks.js';
import { projectInlineMarkers, stripInlineMarkers } from './inline.js';
import { directiveOpening, normalizePlainMediaImage, propose, proposeButton } from './inverse.js';
import { parseTree } from './mixed.js';

// Intern structural fingerprints so identical siblings can be matched in linear time.
function fingerprints() {
  const ids = new Map(),
    cache = new WeakMap();
  function id(node) {
    if (!cache.has(node)) {
      const key = shape(node) + ':' + node.children.map(id).join(',');
      if (!ids.has(key)) ids.set(key, ids.size);
      cache.set(node, ids.get(key));
    }
    return cache.get(node);
  }
  return id;
}

function align(before, after, id) {
  // Anchor unchanged positions first. This distinguishes an edit to the first
  // of two equivalent paragraphs from an edit to the second.
  const removed = new Map();
  for (const node of before) removed.set(id(node), (removed.get(id(node)) ?? 0) + 1);
  for (const node of after) removed.set(id(node), (removed.get(id(node)) ?? 0) - 1);
  const matches = after.map((node, i) =>
    before.length === after.length && removed.get(id(node)) > 0 && id(node) === id(before[i])
      ? before[i]
      : undefined,
  );
  const used = new Set(matches.filter(Boolean));
  const positions = new Map(before.map((node, i) => [node, i]));
  const queues = new Map();
  for (let i = before.length - 1; i >= 0; i--) {
    if (used.has(before[i])) continue;
    const key = id(before[i]);
    if (!queues.has(key)) queues.set(key, []);
    queues.get(key).push(before[i]);
  }
  for (const [i, node] of after.entries()) {
    matches[i] ??= queues.get(id(node))?.pop();
    if (matches[i]) used.add(matches[i]);
  }
  // Exact moves can cross anchors. Edits can only consume unmatched nodes
  // inside the gap bounded by their nearest ordered neighbors.
  let left = 0,
    gap = 0;
  for (let i = 0; i <= after.length; i++) {
    if (i < after.length && !matches[i]) continue;
    const right = i === after.length ? before.length : positions.get(matches[i]);
    let cursor = left;
    for (let j = gap; j < i; j++) {
      while (cursor < right && used.has(before[cursor])) cursor++;
      if (cursor < right && before[cursor].name === after[j].name) matches[j] = before[cursor++];
    }
    left = Math.max(left, right + 1);
    gap = i + 1;
  }
  return matches;
}

/** Pair editor blocks with their original preview occurrences before URL reversal. */
export function visitAligned(before, sourceTree, after, callback) {
  const id = fingerprints();
  function walk(old, original, node) {
    const matches = align(old?.children ?? [], node.children, id);
    const originals = new Map(old?.children.map((child, i) => [child, original.children[i]]));
    node.children.forEach((child, i) => {
      const sourceNode = originals.get(matches[i]);
      callback(child, matches[i], sourceNode);
      if (child.children.length) walk(matches[i], sourceNode, child);
    });
  }
  walk(before, sourceTree, after);
}

const HTML_GUARD_RE = /<\/?[a-z]|&(?:#\d+|[a-z]+);/i;

function diffSlice(before, after) {
  let left = 0,
    right = 0;
  while (left < before.length && before[left] === after[left]) left++;
  while (
    right < Math.min(before.length, after.length) - left &&
    before.at(-1 - right) === after.at(-1 - right)
  )
    right++;
  return { left, right, removed: before.slice(left, before.length - right), inserted: after.slice(left, after.length - right) };
}

// Keep Markdown spelling (escapes, emphasis, fences, etc.) for a local text edit.
function spliceText(source, rawBefore, rawAfter, markdown, inTable = false) {
  // Match the source spelling of text entities. Leave literal entity syntax
  // alone when it was present in the Markdown, including inside code.
  const unescape =
    markdown && !/&(?:lt|gt|amp);/.test(source)
      ? (value) => value.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
      : (value) => value;
  const before = markdown ? projectInlineMarkers(rawBefore, inTable, unescape) : rawBefore;
  const after = markdown ? projectInlineMarkers(rawAfter, inTable, unescape) : rawAfter;
  const { left, right, removed, inserted } = diffSlice(before, after);
  // New formatting should use Markdown instead of embedding editor HTML.
  if (markdown && HTML_GUARD_RE.test(inserted)) {
    const plain = diffSlice(unescape(stripInlineMarkers(rawBefore)), unescape(stripInlineMarkers(rawAfter)));
    if (HTML_GUARD_RE.test(plain.inserted)) return;
  }
  // At either edge of a formatted span only one side of the HTML text
  // exists verbatim in Markdown. Expand the context independently.
  for (let size = 0; size <= Math.min(64, Math.max(left, right)); size++) {
    const l = Math.min(size, left),
      r = Math.min(size, right);
    const contexts = size
      ? [
          [l, r],
          [l, 0],
          [0, r],
        ]
      : [[0, 0]];
    for (const [prefix, suffix] of contexts) {
      const old = before.slice(left - prefix, before.length - right + suffix);
      if (!old) continue;
      let index = source.indexOf(old);
      if (index < 0) continue;
      if (index !== source.lastIndexOf(old)) {
        const open = /^<(?:p|h[1-6]|li)\b[^>]*>/.exec(before)?.[0];
        if (!open || left - prefix !== open.length) continue;
        const atx = open.startsWith('<h') ? (/^[ \t]{0,3}#{1,6}[ \t]+/.exec(source)?.[0].length ?? 0) : 0;
        if (!source.startsWith(old, atx)) continue;
        index = atx;
      }
      const start = index + prefix;
      if (markdown && inserted.startsWith('>') && !source.slice(0, start).trim()) return;
      return source.slice(0, start) + inserted + source.slice(start + removed.length);
    }
  }
}

const markerPattern = /^(?:[-+*]|\d+[.)])[ \t]+/;

// Marker and continuation indentation belong to the list, not the moved text.
function itemBody(item) {
  const marker = item.match(markerPattern)?.[0];
  if (!marker) return item;
  return item.slice(marker.length).replaceAll('\n' + ' '.repeat(marker.length), '\n');
}

function rankMappings(candidates, node, old, sameAttrs) {
  if (!candidates?.length) return [];
  if (candidates.length === 1) return candidates;
  return candidates
    .map(({ slug, mapping }) => {
      const defaults = Object.entries(mapping.defaults ?? {});
      const exact = defaults.every(([key, value]) => isDeepStrictEqual(value, node.attrs[key]));
      const unchanged = slug === old?.slug && sameAttrs;
      return { slug, mapping, rank: unchanged ? Infinity : exact ? defaults.length : -1 };
    })
    .sort((a, b) => b.rank - a.rank);
}

// Pad each Markdown slot once, including wrapperless inner blocks.
function mixedMarkup(node, children) {
  const parts = node.parts.map((part, i) => {
    if (!part.trim()) return i === 0 || i === children.length ? '' : '\n\n';
    if (i) part = '\n\n' + part.trimStart();
    if (i < children.length) part = part.trimEnd() + '\n\n';
    return part;
  });
  return markup({ ...node, parts }, children);
}

/** Reuse source slices, then try Markdown, mixed syntax, and serialized markup. */
export function patchBody(doc, submitted) {
  const { source, eol, directives } = doc;
  const directivesByName = new Map();
  for (const [slug, mapping] of directives) {
    let list = directivesByName.get(mapping.name);
    if (!list) directivesByName.set(mapping.name, (list = []));
    list.push({ slug, mapping });
  }
  const id = fingerprints();
  const raw = (node) => source.slice(node.start, node.end);
  const newline = (value) => value.replace(/\r?\n/g, eol);
  const verifyCtx = { ...doc, source: '', preview: undefined, mdCache: new Map() };
  function verifies(candidate, node, parent) {
    if (candidate === undefined) return false;
    verifyCtx.source = candidate;
    try {
      return equivalent(parseTree(verifyCtx, 0, false, parent?.name ?? null).children, [node]);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return false;
    }
  }
  function render(node, old, parent = null) {
    const item = old?.ast?.type === 'listItem';
    if (old && id(node) === id(old) && (!old.slug || directives.has(old.slug))) {
      return item ? itemBody(raw(old)) : raw(old);
    }
    const matches = align(old?.children ?? [], node.children, id);
    const children = node.children.map((child, i) => render(child, matches[i], node));
    const sameAttrs = old ? isDeepStrictEqual(old.attrs, node.attrs) : false;
    const mappings = rankMappings(directivesByName.get(node.name), node, old, sameAttrs);
    const preferred = mappings[0];
    const list = old?.ast?.type === 'list';
    if (
      old &&
      !list &&
      (!old.slug || ((sameAttrs || (!old.single && !old.mapping?.noAttrs)) && old.slug === preferred?.slug))
    ) {
      let cursor = old.start;
      let candidate = '';
      if (!sameAttrs && old.kind !== 'markdown') {
        candidate =
          old.kind === 'directive'
            ? directiveOpening(old.slug, preferred.mapping, node.attrs, old.marks)
            : opening(node, node.single);
        cursor = old.openEnd;
      }
      if (old.children.length === children.length) {
        for (const [i, child] of old.children.entries()) {
          candidate += source.slice(cursor, child.start) + children[i];
          cursor = child.end;
        }
        candidate += source.slice(cursor, old.end);
        if (item) candidate = itemBody(candidate);
        if (sameAttrs && shape(old) !== shape(node)) {
          candidate = spliceText(
            candidate,
            old.parts.join(''),
            node.parts.join(''),
            old.kind === 'markdown' || old.single,
            old.name === 'core/table',
          );
        }
        if (item && candidate !== undefined) return candidate;
        if (verifies(candidate, node, parent)) return candidate;
      } else if (old.children.length && children.length && old.kind !== 'markdown') {
        // Retain delimiters and edge whitespace when only slot length changes.
        candidate += source.slice(cursor, old.children[0].start);
        candidate += joinChildren(
          old.children,
          matches,
          children,
          old.mapping?.childName === 'core/button' ? eol : eol + eol,
        );
        candidate += source.slice(old.children.at(-1).end, old.end);
        if (verifies(candidate, node, parent)) return candidate;
      }
    }
    if (old?.kind !== 'block') {
      if (
        node.name === 'core/buttons' &&
        children.length === 1 &&
        (!old || old.single) &&
        directives.get('button')?.leaf &&
        verifies(children[0], node, parent)
      ) {
        return children[0];
      }
      for (const { slug, mapping } of mappings) {
        if (mapping.leaf) {
          const leafCandidate = proposeButton(node);
          if (leafCandidate !== undefined && verifies(leafCandidate, node, parent)) return newline(leafCandidate);
          continue;
        }
        if (mapping.noAttrs && !isDeepStrictEqual(node.attrs, mapping.defaults ?? {})) continue;
        const body = children.join(mapping.childName === 'core/button' ? eol : eol + eol);
        let marks = old?.marks?.length >= 3 ? old.marks : ':::';
        for (const run of body.matchAll(/^:{3,}/gm)) if (run[0].length >= marks.length) marks = run[0] + ':';
        const openLine = mapping.noAttrs ? marks + slug : directiveOpening(slug, mapping, node.attrs, marks);
        const candidate = openLine + eol + (body ? body + eol : '') + marks;
        if (verifies(candidate, node, parent)) return candidate;
      }
    }
    if (list) {
      const markers = old.children.map((child) => raw(child).match(markerPattern)?.[0] ?? '');
      const start = node.attrs.start ?? 1;
      const items = children.map((child, i) => {
        let marker = markers[i] ?? markers.at(-1);
        if (!marker || !!old.attrs.ordered !== !!node.attrs.ordered)
          marker = node.attrs.ordered ? '1. ' : '- ';
        if (
          node.attrs.ordered &&
          (old.attrs.start !== node.attrs.start || !old.attrs.ordered || !markers[i])
        ) {
          marker = marker.replace(/^\d+/, start + i);
        }
        return marker + child.replaceAll('\n', '\n' + ' '.repeat(marker.length));
      });
      const candidate = joinChildren(old.children, matches, items, eol);
      if (verifies(candidate, node, parent)) return candidate;
    }
    const clean = propose(node, children, old, doc.fencedCode);
    if (node.name === 'core/list-item' && clean !== undefined) return clean;
    if (clean !== undefined && verifies(clean, node, parent)) return newline(clean);
    if (clean !== undefined && old?.kind !== 'block' && parent?.name !== 'core/gallery') {
      const plainImage = normalizePlainMediaImage(node);
      if (plainImage && verifies(clean, plainImage, parent)) {
        node.attrs = plainImage.attrs;
        node.parts = plainImage.parts;
        return newline(clean);
      }
    }
    if (children.length) {
      const mixed = mixedMarkup(node, children);
      if (verifies(mixed, node, parent)) return newline(mixed);
    }
    return newline(markup(node));
  }

  function joinChildren(before, matches, children, fallback = eol + eol) {
    const positions = new Map(before.map((node, i) => [node, i]));
    const sameSlots = before.length === children.length && matches.every(Boolean);
    return children
      .map((child, i) => {
        if (!i) return child;
        const slot = sameSlots ? i : positions.get(matches[i]);
        if (!slot) return fallback + child;
        const separator = source.slice(before[slot - 1].end, before[slot].start);
        return separator + child;
      })
      .join('');
  }

  const before = doc.tree.children;
  const after = submitted.children;
  const matches = align(before, after, id);
  const prefix = source.slice(doc.header.end, before[0]?.start ?? source.length);
  const suffix = before.length ? source.slice(before.at(-1).end) : '';
  let body = prefix;
  if (after.length && !before.length && source.length > 0 && !source.endsWith('\n')) body += eol;
  body += joinChildren(
    before,
    matches,
    after.map((node, i) => render(node, matches[i])),
  );
  if (!before.length && after.length && (source.length === 0 || source.endsWith('\n'))) return body + eol;
  return body + suffix;
}
