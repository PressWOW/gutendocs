import { posix } from 'node:path';

export const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const CONTENT_SLUG_RE = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/;
export const FIELD_SEGMENT_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
export const IMAGE_EXTENSIONS = Object.freeze(['.png', '.jpg', '.jpeg', '.webp', '.avif', '.gif', '.svg']);
export const ALLOWED_STATUSES = Object.freeze(['publish', 'draft', 'private', 'pending', 'future']);
export const UNSAFE_PROPERTY_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
export const REMOVED_FRONTMATTER_KEYS = Object.freeze(new Set(['parent']));

const IMAGE_EXTENSION_SET = new Set(IMAGE_EXTENSIONS);
const VALID_FIELD_TYPES = new Set(['string', 'integer', 'boolean', 'string[]']);
const VALID_SCOPES = new Set(['entry', 'defaults']);
const VALID_BINDING_KINDS = new Set(['native', 'override']);
export const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const HTML_TAG_RE = /<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^>]*)?\/?>|<!--/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:/;

export const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const hasOwn = (o, k) => o !== null && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
const cmp = (a, b) => ((a ?? '') < (b ?? '') ? -1 : (a ?? '') > (b ?? '') ? 1 : 0);

export function createDiagnostic({
  code,
  severity = 'error',
  file = '<unknown>',
  line = 1,
  column = 1,
  key = null,
  target = null,
  message,
  fix = null,
}) {
  return {
    code,
    severity: severity === 'warning' ? 'warning' : 'error',
    file: String(file ?? '<unknown>'),
    line: Number.isInteger(line) && line >= 1 ? line : 1,
    column: Number.isInteger(column) && column >= 1 ? column : 1,
    key: key == null ? null : String(key),
    target: target == null ? null : String(target),
    message: String(message ?? ''),
    fix: fix == null ? null : String(fix),
  };
}

export function sortDiagnostics(diagnostics) {
  return [...diagnostics].sort(
    (a, b) =>
      cmp(a.file, b.file) ||
      (a.line ?? 1) - (b.line ?? 1) ||
      (a.column ?? 1) - (b.column ?? 1) ||
      cmp(a.key, b.key) ||
      cmp(a.code, b.code) ||
      cmp(a.target, b.target) ||
      cmp(a.message, b.message),
  );
}

export function dedupeDiagnostics(diagnostics) {
  const seen = new Set();
  const unique = [];
  for (const d of sortDiagnostics(diagnostics)) {
    const sig = JSON.stringify([d.code, d.severity, d.file, d.line, d.column, d.key, d.target, d.message]);
    if (seen.has(sig)) continue;
    seen.add(sig);
    unique.push(d);
  }
  return unique;
}

export function fail(
  filePath,
  line,
  reason,
  { column = 1, code = 'metadata-invalid', key = null, target = null, fix = null, diagnostics = null } = {},
) {
  const diagList = Array.isArray(diagnostics) && diagnostics.length > 0
    ? sortDiagnostics(diagnostics)
    : [createDiagnostic({ code, severity: 'error', file: filePath, line, column, key, target, message: reason, fix })];
  const first = diagList[0];
  throw Object.assign(new SyntaxError(`${first.file}:${first.line}: ${first.message}`), {
    path: first.file,
    line: first.line,
    column: first.column,
    code: first.code,
    diagnostics: diagList,
  });
}

export function normalizeSlug(value, filePath = '<slug>', line = 1, column = 1) {
  if (typeof value !== 'string' || !CONTENT_SLUG_RE.test(value)) {
    fail(filePath, line, `Invalid slug "${value}". Use ASCII letters, digits and interior hyphens`, {
      column,
      target: typeof value === 'string' ? value : String(value),
      fix: 'Use ASCII letters, digits, and interior hyphens only (lowercase recommended).',
    });
  }
  return value.toLowerCase();
}

export function normalizeStem(value, filePath = '<stem>', line = 1, column = 1) {
  if (typeof value !== 'string') {
    fail(filePath, line, 'Expected a relative stem', {
      column,
      fix: 'Provide a type-relative document stem without a .md extension.',
    });
  }
  return value.split('/').map((part) => normalizeSlug(part, filePath, line, column)).join('/');
}

export function normalizeReservedPaths(reserved = []) {
  const result = [];
  if (!reserved) return result;
  for (const item of reserved) {
    if (typeof item !== 'string') continue;
    const norm = item.replace(/^\/+|\/+$/g, '').toLowerCase();
    if (norm) result.push(norm);
  }
  return result;
}

export function matchReservedPath(relRoutePath, reserved = []) {
  const lower = relRoutePath.replace(/^\/+|\/+$/g, '').toLowerCase();
  if (!lower) return null;
  for (const normReserved of normalizeReservedPaths(reserved)) {
    if (lower === normReserved || lower.startsWith(`${normReserved}/`)) return normReserved;
  }
  return null;
}

function aliasFail(message, fix) {
  throw Object.assign(new SyntaxError(message), { code: 'metadata-invalid', fix });
}

export function normalizeAliasRoute(value, reserved = []) {
  if (typeof value !== 'string' || value.length === 0) {
    aliasFail('Alias route must be a non-empty string starting with "/".', 'Use a site-root-relative route such as "/guides/setup/".');
  }
  if (/\s/.test(value) || CONTROL_CHAR_RE.test(value)) {
    aliasFail(`Invalid alias route "${value}": whitespace and control characters are not allowed.`, 'Remove spaces or control characters from the alias route.');
  }
  if (URL_SCHEME_RE.test(value) || value.startsWith('//')) {
    aliasFail(`Invalid alias route "${value}": external and protocol-relative URLs are not allowed.`, 'Use a site-root-relative path starting with a single "/".');
  }
  if (!value.startsWith('/')) {
    aliasFail(`Invalid alias route "${value}": route must start with "/".`, `Prefix the alias with "/" (for example "/${value.replace(/^\/+/, '')}").`);
  }
  if (value.includes('\\')) {
    aliasFail(`Invalid alias route "${value}": backslashes are not allowed.`, 'Use forward slashes ("/") in alias routes.');
  }
  if (value.includes('?') || value.includes('#')) {
    aliasFail(`Invalid alias route "${value}": query strings and fragments are not allowed.`, 'Remove query strings ("?") and fragments ("#") from the alias route.');
  }
  if (value.includes('*')) {
    aliasFail(`Invalid alias route "${value}": wildcards ("*") are not allowed.`, 'Specify each literal redirect path explicitly without wildcards.');
  }
  if (value.includes('//')) {
    aliasFail(`Invalid alias route "${value}": empty path segments ("//") are not allowed.`, 'Remove duplicate slashes from the alias route.');
  }
  if (/%2f|%5c/i.test(value)) {
    aliasFail(`Invalid alias route "${value}": encoded path separators are not allowed.`, 'Use literal slug segments separated by "/".');
  }

  const trimmed = value === '/' ? '' : value.replace(/^\/|\/$/g, '');
  if (trimmed === '') {
    const reservedRoot = matchReservedPath('', reserved);
    if (reservedRoot) {
      aliasFail(`Invalid alias route "/": collides with reserved path "${reservedRoot}".`, 'Choose a non-reserved alias route.');
    }
    return '/';
  }

  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      aliasFail(`Invalid alias route "${value}": dot segments ("." or "..") are not allowed.`, 'Use a clean site-root-relative route without "." or ".." segments.');
    }
  }
  const reservedMatch = matchReservedPath(trimmed, reserved);
  if (reservedMatch) {
    aliasFail(`Invalid alias route "${value}": collides with reserved output path "${reservedMatch}".`, `Choose an alias route that does not overlap with "${reservedMatch}".`);
  }
  for (const seg of segments) {
    if (!CONTENT_SLUG_RE.test(seg)) {
      aliasFail(`Invalid alias route "${value}": segment "${seg}" must use ASCII letters, digits, and interior hyphens.`, 'Use ASCII slug segments such as "/guides/setup/" (lowercase recommended).');
    }
  }
  return `/${segments.map((seg) => seg.toLowerCase()).join('/')}/`;
}

export function validateSeoText(value, fieldPath, { disallowHtml = false, allowEmpty = false } = {}) {
  if (typeof value !== 'string') {
    return {
      ok: false,
      message: `Invalid ${fieldPath}: expected a ${allowEmpty ? 'plain text string' : 'nonblank plain text string'}.`,
      fix: `Provide a ${allowEmpty ? 'plain text string' : 'nonblank string'} for ${fieldPath}.`,
    };
  }
  if (value.length === 0) {
    if (allowEmpty) {
      return { ok: true, value: '' };
    }
    return {
      ok: false,
      message: `Invalid ${fieldPath}: expected a nonblank plain text string.`,
      fix: `Provide a nonblank string for ${fieldPath}.`,
    };
  }
  if (value.trim().length === 0) {
    return {
      ok: false,
      message: `Invalid ${fieldPath}: expected a nonblank plain text string.`,
      fix: allowEmpty
        ? `Use "" to clear ${fieldPath} or provide nonblank text.`
        : `Provide a nonblank string for ${fieldPath}.`,
    };
  }
  if (CONTROL_CHAR_RE.test(value)) {
    return {
      ok: false,
      message: `Invalid ${fieldPath}: must be single-line plain text without control characters.`,
      fix: `Remove newlines and control characters from ${fieldPath}.`,
    };
  }
  if (disallowHtml && HTML_TAG_RE.test(value)) {
    return {
      ok: false,
      message: `Invalid ${fieldPath}: HTML markup is not allowed in plain text metadata.`,
      fix: `Remove HTML tags from ${fieldPath}.`,
    };
  }
  return { ok: true, value };
}

export function validateLocalImagePathSyntax(rawPath, fieldPath = 'image') {
  const failPath = (code, message, fix) => ({ ok: false, code, message, fix });

  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    return failPath(
      'metadata-invalid',
      `Invalid ${fieldPath}: expected a nonblank local image path.`,
      'Provide a relative path to a local image file (for example "./assets/hero.jpg").',
    );
  }
  if (rawPath !== rawPath.trim() || rawPath.includes('\0') || CONTROL_CHAR_RE.test(rawPath)) {
    return failPath(
      'unsafe-asset',
      `Invalid ${fieldPath} ("${rawPath}"): path must not contain leading/trailing whitespace or control characters.`,
      'Use a clean relative image path such as "./assets/hero.jpg".',
    );
  }
  if (rawPath.includes('\\')) {
    return failPath(
      'unsafe-asset',
      `Invalid ${fieldPath} ("${rawPath}"): backslashes are not allowed; use forward slashes ("/").`,
      `Replace backslashes with "/" in ${fieldPath}.`,
    );
  }
  if (URL_SCHEME_RE.test(rawPath) || WINDOWS_DRIVE_RE.test(rawPath) || rawPath.startsWith('//') || rawPath.startsWith('/')) {
    return failPath(
      'unsafe-asset',
      `Invalid ${fieldPath} ("${rawPath}"): external URLs, protocol-relative paths, and absolute paths are not allowed.`,
      'Use a relative local image path inside your docs directory (for example "./assets/hero.jpg").',
    );
  }
  if (rawPath.includes('?') || rawPath.includes('#')) {
    return failPath(
      'unsafe-asset',
      `Invalid ${fieldPath} ("${rawPath}"): query strings and fragments are not allowed in image paths.`,
      `Remove "?" or "#" from ${fieldPath}.`,
    );
  }
  if (rawPath.endsWith('/') || rawPath.includes('//')) {
    return failPath(
      'unsafe-asset',
      `Invalid ${fieldPath} ("${rawPath}"): path must point to a file without empty segments or trailing slash.`,
      `Point ${fieldPath} directly to a local image file.`,
    );
  }
  for (const seg of rawPath.split('/')) {
    if (seg.startsWith('.') && seg !== '.' && seg !== '..') {
      return failPath(
        'unsafe-asset',
        `Invalid ${fieldPath} ("${rawPath}"): hidden dotfile or dot-directory segment "${seg}" is not allowed.`,
        `Move the image out of hidden directories/dotfiles and update ${fieldPath}.`,
      );
    }
  }
  const ext = posix.extname(rawPath).toLowerCase();
  if (!IMAGE_EXTENSION_SET.has(ext)) {
    return failPath(
      'unsafe-asset',
      `Invalid ${fieldPath} ("${rawPath}"): unsupported image extension "${ext || '(none)'}".`,
      `Use a supported local image format: ${IMAGE_EXTENSIONS.join(', ')}.`,
    );
  }
  return { ok: true, value: rawPath };
}

export function computeDocsRelativeAssetPath(rawPath, entryPath = null, fieldPath = 'image') {
  const syntax = validateLocalImagePathSyntax(rawPath, fieldPath);
  if (!syntax.ok) return syntax;

  let baseDir = '';
  if (entryPath !== null && entryPath !== undefined) {
    const dir = posix.dirname(String(entryPath).replace(/\\/g, '/').replace(/^\/+/, ''));
    baseDir = dir === '.' ? '' : dir;
  }
  const normalized = posix.normalize(baseDir ? `${baseDir}/${rawPath}` : rawPath);
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    return {
      ok: false,
      code: 'unsafe-asset',
      message: `Invalid ${fieldPath} ("${rawPath}"): resolved path escapes the docs directory.`,
      fix: `Move the image inside your docs directory or fix the relative path in ${fieldPath}.`,
    };
  }
  for (const seg of normalized.split('/')) {
    if (seg.startsWith('.')) {
      return {
        ok: false,
        code: 'unsafe-asset',
        message: `Invalid ${fieldPath} ("${rawPath}"): resolved path contains hidden segment "${seg}".`,
        fix: `Move the image out of hidden directories/dotfiles and update ${fieldPath}.`,
      };
    }
  }
  return { ok: true, docsRelativePath: normalized };
}

export function getNestedLeaf(obj, dottedPath) {
  if (!isPlainObject(obj)) return { found: false, value: undefined };
  let current = obj;
  for (const seg of dottedPath.split('.')) {
    if (!isPlainObject(current) || !hasOwn(current, seg)) return { found: false, value: undefined };
    current = current[seg];
  }
  return { found: true, value: current };
}

export function setNestedLeaf(obj, dottedPath, value) {
  const segments = dottedPath.split('.');
  let current = obj;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    if (!hasOwn(current, seg) || !isPlainObject(current[seg])) {
      Object.defineProperty(current, seg, { value: {}, enumerable: true, writable: true, configurable: true });
    }
    current = current[seg];
  }
  Object.defineProperty(current, segments[segments.length - 1], { value, enumerable: true, writable: true, configurable: true });
}

export function deleteNestedLeaf(obj, dottedPath) {
  if (!isPlainObject(obj)) return;
  const segments = dottedPath.split('.');
  const trail = [];
  let current = obj;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    if (!hasOwn(current, seg) || !isPlainObject(current[seg])) return;
    trail.push([current, seg]);
    current = current[seg];
  }
  const leafKey = segments[segments.length - 1];
  if (!hasOwn(current, leafKey)) return;
  delete current[leafKey];
  for (let i = trail.length - 1; i >= 0; i -= 1) {
    const [parent, seg] = trail[i];
    if (Object.keys(parent[seg]).length === 0) delete parent[seg];
  }
}

const ISO_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:([T ])(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|z|[+-]\d{2}:\d{2})?)?$/;

export function parseFrontmatterDateToMysqlGmt(value) {
  if (typeof value !== 'string') return null;
  const m = ISO_DATE_RE.exec(value);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return null;

  const cal = new Date(Date.UTC(year, month - 1, day));
  cal.setUTCFullYear(year);
  if (cal.getUTCFullYear() !== year || cal.getUTCMonth() !== month - 1 || cal.getUTCDate() !== day) {
    return null;
  }

  if (!m[4]) return `${m[1]}-${m[2]}-${m[3]} 00:00:00`;

  const hour = Number(m[5]);
  const minute = Number(m[6]);
  const second = Number(m[7]);
  if (hour > 23 || minute > 59 || second > 59) return null;

  let offsetMinutes = 0;
  const tz = m[8];
  if (tz && tz !== 'Z' && tz !== 'z') {
    const tzHours = Number(tz.slice(1, 3));
    const tzMins = Number(tz.slice(4, 6));
    if (tzHours > 23 || tzMins > 59) return null;
    offsetMinutes = (tz[0] === '+' ? 1 : -1) * (tzHours * 60 + tzMins);
  }

  const dt = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  dt.setUTCFullYear(year);
  const utc = new Date(dt.getTime() - offsetMinutes * 60_000);
  const utcYear = utc.getUTCFullYear();
  if (!Number.isFinite(utc.getTime()) || utcYear < 0 || utcYear > 9999) return null;
  const pad2 = (n) => String(n).padStart(2, '0');
  const pad4 = (n) => String(n).padStart(4, '0');
  return `${pad4(utcYear)}-${pad2(utc.getUTCMonth() + 1)}-${pad2(utc.getUTCDate())} ${pad2(utc.getUTCHours())}:${pad2(utc.getUTCMinutes())}:${pad2(utc.getUTCSeconds())}`;
}

export function validateFrontmatterDate(value) {
  if (typeof value !== 'string' || parseFrontmatterDateToMysqlGmt(value) === null) {
    throw new SyntaxError(
      `Invalid date "${value}": expected a valid ISO-8601 date or datetime (for example "2026-05-01" or "2026-05-01T12:00:00Z").`,
    );
  }
  return value;
}

export function validateFootnotes(value) {
  if (typeof value !== 'string') {
    throw new SyntaxError('Invalid footnotes: expected a JSON array string.');
  }
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch (err) {
    throw new SyntaxError(`Invalid footnotes: malformed JSON (${err.message}).`);
  }
  if (!Array.isArray(parsed)) {
    throw new SyntaxError('Invalid footnotes: expected a JSON array of footnote objects.');
  }
  const seenIds = new Set();
  for (let i = 0; i < parsed.length; i += 1) {
    const item = parsed[i];
    if (!isPlainObject(item)) {
      throw new SyntaxError(`Invalid footnotes[${i}]: expected a JSON object.`);
    }
    if (typeof item.id !== 'string' || item.id.trim().length === 0) {
      throw new SyntaxError(`Invalid footnotes[${i}].id: expected a non-blank string.`);
    }
    if (seenIds.has(item.id)) {
      throw new SyntaxError(`Invalid footnotes[${i}].id: duplicate footnote id "${item.id}".`);
    }
    seenIds.add(item.id);
    if (typeof item.content !== 'string') {
      throw new SyntaxError(`Invalid footnotes[${i}].content: expected a string.`);
    }
  }
  return value;
}

const BUILTIN_METADATA_FIELDS = Object.freeze([
  { path: 'title', type: 'string', scopes: ['entry'], binding: { kind: 'native', key: 'title' } },
  {
    path: 'navTitle',
    type: 'string',
    scopes: ['entry'],
    binding: { kind: 'override', key: 'navTitle' },
    panel: { group: 'navigation', control: 'text', label: 'Navigation title' },
  },
  { path: 'order', type: 'integer', scopes: ['entry'], defaultValue: 0, binding: { kind: 'native', key: 'menu_order' } },
  {
    path: 'status',
    type: 'string',
    scopes: ['entry'],
    defaultValue: 'publish',
    enum: [...ALLOWED_STATUSES],
    binding: { kind: 'native', key: 'status' },
  },
  { path: 'featuredImage', type: 'string', scopes: ['entry'], binding: { kind: 'native', key: 'featured_media' } },
  {
    path: 'footnotes',
    type: 'string',
    scopes: ['entry'],
    binding: { kind: 'native', key: 'footnotes' },
    validate: validateFootnotes,
  },
  {
    path: 'date',
    type: 'string',
    scopes: ['entry'],
    binding: { kind: 'native', key: 'date' },
    validate: validateFrontmatterDate,
  },
  {
    path: 'seo.title',
    type: 'string',
    scopes: ['entry'],
    binding: { kind: 'override', key: 'seo.title' },
    panel: { group: 'seo', control: 'text', label: 'SEO title' },
  },
  {
    path: 'seo.description',
    type: 'string',
    scopes: ['entry', 'defaults'],
    binding: { kind: 'override', key: 'seo.description' },
    panel: { group: 'seo', control: 'textarea', label: 'Meta description' },
  },
  {
    path: 'seo.noindex',
    type: 'boolean',
    scopes: ['entry', 'defaults'],
    defaultValue: false,
    binding: { kind: 'override', key: 'seo.noindex' },
    panel: { group: 'seo', control: 'tristate', label: 'Hide from search engines (noindex)' },
  },
  {
    path: 'seo.image',
    type: 'string',
    scopes: ['entry', 'defaults'],
    binding: { kind: 'override', key: 'seo.image' },
    panel: { group: 'seo', control: 'image', label: 'Social image' },
  },
  {
    path: 'feed',
    type: 'boolean',
    scopes: ['entry', 'defaults'],
    fallback: 'posts',
    binding: { kind: 'override', key: 'feed' },
    panel: { group: 'publishing', control: 'tristate', label: 'Include in RSS feed' },
  },
  {
    path: 'aliases',
    type: 'string[]',
    items: { type: 'route' },
    scopes: ['entry'],
    defaultValue: [],
    binding: { kind: 'override', key: 'aliases' },
    panel: { group: 'redirects', control: 'route-list', label: 'Aliases' },
  },
]);

function validateDottedPath(rawPath, label) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new TypeError(`Invalid ${label}: expected a non-empty dotted path string.`);
  }
  for (const seg of rawPath.split('.')) {
    if (!seg || UNSAFE_PROPERTY_NAMES.has(seg) || !FIELD_SEGMENT_RE.test(seg)) {
      throw new TypeError(`Invalid ${label} "${rawPath}": segment "${seg}" is unsafe or not a valid identifier.`);
    }
  }
}

function freezeFieldDescriptor(raw) {
  if (!isPlainObject(raw)) throw new TypeError('Metadata field descriptor must be a plain object.');
  validateDottedPath(raw.path, 'metadata field path');
  if (!VALID_FIELD_TYPES.has(raw.type)) throw new TypeError(`Invalid metadata field type "${raw.type}" for "${raw.path}".`);
  if (!Array.isArray(raw.scopes) || raw.scopes.length === 0 || raw.scopes.some((s) => !VALID_SCOPES.has(s))) {
    throw new TypeError(`Invalid metadata field scopes for "${raw.path}".`);
  }
  if (!isPlainObject(raw.binding) || !VALID_BINDING_KINDS.has(raw.binding.kind)) {
    throw new TypeError(`Invalid metadata field binding for "${raw.path}".`);
  }
  validateDottedPath(raw.binding.key, `binding.key for "${raw.path}"`);
  if (raw.validate !== undefined && typeof raw.validate !== 'function') {
    throw new TypeError(`Invalid metadata field validate hook for "${raw.path}".`);
  }

  const descriptor = {
    path: raw.path,
    type: raw.type,
    scopes: Object.freeze([...new Set(raw.scopes)]),
    binding: Object.freeze({ kind: raw.binding.kind, key: raw.binding.key }),
  };
  if (raw.items !== undefined) {
    if (!isPlainObject(raw.items)) throw new TypeError(`Invalid metadata field items schema for "${raw.path}".`);
    descriptor.items = Object.freeze({ ...raw.items });
  }
  if (raw.required !== undefined) descriptor.required = Boolean(raw.required);
  if (raw.nullable !== undefined) descriptor.nullable = Boolean(raw.nullable);
  if (raw.defaultValue !== undefined) {
    descriptor.defaultValue = Array.isArray(raw.defaultValue) ? Object.freeze([...raw.defaultValue]) : raw.defaultValue;
  }
  if (raw.enum !== undefined) {
    if (!Array.isArray(raw.enum) || raw.enum.length === 0) throw new TypeError(`Invalid metadata field enum for "${raw.path}".`);
    descriptor.enum = Object.freeze([...raw.enum]);
  }
  if (raw.fallback !== undefined) descriptor.fallback = raw.fallback;
  if (raw.panel !== undefined) {
    if (!isPlainObject(raw.panel)) throw new TypeError(`Invalid metadata field panel for "${raw.path}".`);
    descriptor.panel = Object.freeze({ ...raw.panel });
  }
  if (raw.validate !== undefined) descriptor.validate = raw.validate;
  return Object.freeze(descriptor);
}

export function createMetadataRegistry(extraFields = []) {
  if (extraFields == null || typeof extraFields[Symbol.iterator] !== 'function') {
    throw new TypeError('extraFields must be an iterable of field descriptors.');
  }
  const map = new Map();
  const bindings = new Set();
  for (const raw of [...BUILTIN_METADATA_FIELDS, ...extraFields]) {
    const field = freezeFieldDescriptor(raw);
    if (map.has(field.path)) throw new TypeError(`Duplicate metadata field path "${field.path}".`);
    for (const existingPath of map.keys()) {
      if (field.path.startsWith(`${existingPath}.`) || existingPath.startsWith(`${field.path}.`)) {
        throw new TypeError(`Conflicting metadata field path prefix between "${existingPath}" and "${field.path}".`);
      }
    }
    const bindingKey = `${field.binding.kind}:${field.binding.key}`;
    if (bindings.has(bindingKey)) throw new TypeError(`Duplicate metadata binding "${bindingKey}" on field "${field.path}".`);
    bindings.add(bindingKey);
    map.set(field.path, field);
  }

  const readonlyError = () => {
    throw new TypeError('Metadata registry is read-only.');
  };
  Object.defineProperties(map, {
    set: { value: readonlyError, enumerable: false, configurable: false },
    delete: { value: readonlyError, enumerable: false, configurable: false },
    clear: { value: readonlyError, enumerable: false, configurable: false },
  });
  return Object.freeze(map);
}

export const DEFAULT_METADATA_REGISTRY = createMetadataRegistry();

export function exportBootstrapMetadataSchema(registry = DEFAULT_METADATA_REGISTRY) {
  return [...registry.values()].map((field) => {
    const entry = {
      path: field.path,
      type: field.type,
      scopes: [...field.scopes],
      binding: { kind: field.binding.kind, key: field.binding.key },
    };
    if (field.items !== undefined) entry.items = { ...field.items };
    if (field.required !== undefined) entry.required = field.required;
    if (field.nullable !== undefined) entry.nullable = field.nullable;
    if (field.defaultValue !== undefined) {
      entry.defaultValue = Array.isArray(field.defaultValue) ? [...field.defaultValue] : field.defaultValue;
    }
    if (field.enum !== undefined) entry.enum = [...field.enum];
    if (field.fallback !== undefined) entry.fallback = field.fallback;
    if (field.panel !== undefined) entry.panel = { ...field.panel };
    return entry;
  });
}

export function selectOverrides(metadata, registry = DEFAULT_METADATA_REGISTRY) {
  const out = {};
  if (!isPlainObject(metadata)) return out;
  for (const field of registry.values()) {
    if (field.binding.kind !== 'override') continue;
    const { found, value } = getNestedLeaf(metadata, field.path);
    if (found && value !== undefined) setNestedLeaf(out, field.path, Array.isArray(value) ? [...value] : value);
  }
  return out;
}

export function buildRegistryTrie(registry = DEFAULT_METADATA_REGISTRY) {
  const root = { kind: 'container', path: '', children: new Map() };
  for (const field of registry.values()) {
    const segments = field.path.split('.');
    let node = root;
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      const fullPath = segments.slice(0, i + 1).join('.');
      if (i === segments.length - 1) {
        node.children.set(seg, { kind: 'leaf', path: fullPath, field });
      } else {
        if (!node.children.has(seg)) node.children.set(seg, { kind: 'container', path: fullPath, children: new Map() });
        node = node.children.get(seg);
      }
    }
  }
  return root;
}
