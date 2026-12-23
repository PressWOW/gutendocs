import { isAlias, isMap, isScalar, LineCounter, parseDocument, visit } from 'yaml';

export function fail(path, line, reason) {
  throw Object.assign(new SyntaxError(`${path}:${line}: ${reason}`), { path, line });
}

/** Validate a portable source slug without silently changing its identity. */
export function normalizeSlug(value, path = '<slug>', line = 1) {
  if (typeof value !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)) {
    fail(path, line, `Invalid slug "${value}". Use lowercase letters, digits and interior hyphens`);
  }
  return value;
}

/** Validate an extensionless, type-relative source stem. */
export function normalizeStem(value, path = '<stem>', line = 1) {
  if (typeof value !== 'string') fail(path, line, 'Expected a relative stem');
  return value
    .split('/')
    .map((part) => normalizeSlug(part, path, line))
    .join('/');
}

/** Select only the four supported post fields. Omitted parent means infer. */
export function validateMetadata(input, path = '<document>', lines = {}) {
  const { title, order = 0, status = 'publish', parent } = input;
  if (typeof title !== 'string' || !title.trim())
    fail(path, lines.title ?? 2, 'Provide a nonblank string title');
  if (!Number.isSafeInteger(order)) fail(path, lines.order ?? 2, 'Use a signed safe integer for order');
  if (!['publish', 'draft'].includes(status))
    fail(path, lines.status ?? 2, 'Use publish or draft for status');
  const result = { title, order, status };
  if (parent !== undefined)
    result.parent = parent === null ? null : normalizeStem(parent, path, lines.parent ?? 2);
  return result;
}

/** Read a YAML mapping and keep scalar source offsets for surgical updates. */
export function frontmatter(source, path) {
  const opening = /^\uFEFF?---\r?\n/.exec(source);
  if (!opening) fail(path, 1, 'Start YAML frontmatter with ---');
  const start = opening[0].length;
  const close = /^---(?:\r?\n|$)/gm;
  close.lastIndex = start;
  const match = close.exec(source);
  if (!match) fail(path, 1, 'Close YAML frontmatter with ---');
  const counter = new LineCounter();
  const yaml = parseDocument(source.slice(start, match.index), { lineCounter: counter, intAsBigInt: true });
  const line = (offset) => counter.linePos(offset).line + 1;
  const error = yaml.errors[0] ?? yaml.warnings[0];
  if (error) fail(path, line(error.pos[0]), error.message.split('\n')[0]);
  if (!isMap(yaml.contents)) fail(path, 2, 'Expected a YAML mapping with a title');
  visit(yaml, (_, node) => {
    if (isAlias(node) || node?.tag || node?.anchor)
      fail(path, line(node.range[0]), 'Remove YAML tags, anchors and aliases');
  });
  const lines = {},
    fields = {},
    input = {};
  for (const { key, value } of yaml.contents.items) {
    if (!isScalar(key) || typeof key.value !== 'string')
      fail(path, line(key.range[0]), 'Use string metadata keys');
    const field = key.value;
    if (!['title', 'order', 'parent', 'status'].includes(field)) continue;
    lines[field] = line(key.range[0]);
    if (!isScalar(value)) fail(path, lines[field], `Expected a scalar for ${field}`);
    input[field] = field === 'order' && typeof value.value === 'bigint' ? Number(value.value) : value.value;
    const [from, to] = value.range;
    fields[field] = { key: start + key.range[0], start: start + from, end: start + to, type: value.type };
  }
  return {
    metadata: validateMetadata(input, path, lines),
    lines,
    fields,
    end: close.lastIndex,
    insert: yaml.contents.flow ? start + yaml.contents.range[1] - 1 : match.index,
    flow: yaml.contents.flow,
  };
}

function scalar(value, type) {
  if (typeof value !== 'string') return String(value);
  if (type === 'QUOTE_SINGLE' && !/[\r\n]/.test(value)) return "'" + value.replaceAll("'", "''") + "'";
  if (
    type !== 'QUOTE_DOUBLE' &&
    /^[\p{L}_][\p{L}\p{N}_ /.-]*$/u.test(value) &&
    !/^(null|true|false)$/i.test(value) &&
    value.trim() === value
  )
    return value;
  return JSON.stringify(value);
}

export function patchMetadata(doc, metadata) {
  const { source, header, eol } = doc;
  const patches = [];
  if (header.fields.parent && !Object.hasOwn(metadata, 'parent')) {
    const { key, end } = header.fields.parent;
    if (header.flow) {
      const following = source.slice(end).match(/^\s*,\s*/);
      if (following) {
        patches.push({ start: key, end: end + following[0].length, text: '' });
      } else {
        // YAML allows a trailing comma, including a comment before the last key.
        const comma = source.slice(0, key).match(/,\s*$/);
        patches.push({ start: key - (comma?.[0].length ?? 0), end, text: '' });
      }
    } else {
      // Retain a trailing YAML comment as a standalone comment.
      const start = source.lastIndexOf('\n', key) + 1;
      const stop = source[end - 1] === '\n' ? end : source.indexOf('\n', end) + 1;
      const comment = source.slice(end, stop).match(/#[^\n]*\n/);
      patches.push({ start, end: stop, text: comment ? source.slice(start, key) + comment[0] : '' });
    }
  }
  for (const [key, value] of Object.entries(metadata)) {
    if (doc.metadata[key] === value) continue;
    const field = header.fields[key];
    const text = scalar(value, field?.type);
    if (!field) {
      const addition = header.flow ? ', ' + key + ': ' + text : key + ': ' + text + eol;
      patches.push({ start: header.insert, end: header.insert, text: addition });
    } else {
      const old = source.slice(field.start, field.end);
      const prefix = old === '' && source[field.start - 1] === ':' ? ' ' : '';
      const comment = old.match(/^[|>][+0-9-]*([ \t]+#[^\r\n]*)/)?.[1] ?? '';
      const space = !old && source[field.end] === '#' ? ' ' : '';
      patches.push({ ...field, text: prefix + text + space + comment + (old.endsWith('\n') ? eol : '') });
    }
  }
  let result = source.slice(0, header.end);
  for (const { start, end, text } of patches.sort((a, b) => b.start - a.start)) {
    result = result.slice(0, start) + text + result.slice(end);
  }
  return result;
}
