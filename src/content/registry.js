import { posix } from 'node:path';

export const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const FIELD_SEGMENT_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
export const IMAGE_EXTENSIONS = Object.freeze([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.avif',
  '.gif',
  '.svg',
]);
const IMAGE_EXTENSION_SET = new Set(IMAGE_EXTENSIONS);
export const UNSAFE_PROPERTY_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_FIELD_TYPES = new Set(['string', 'integer', 'boolean', 'string[]']);
const VALID_SCOPES = new Set(['entry', 'defaults', 'contentTypes']);
const VALID_BINDING_KINDS = new Set(['native', 'override']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const HTML_TAG_RE = /<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^>]*)?\/?>|<!--/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:/;

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function hasOwn(obj, key) {
  return obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
}

function compareStrings(a, b) {
  const sa = a ?? '';
  const sb = b ?? '';
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

/**
 * Create a structured v1.1 diagnostic object.
 */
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

/**
 * Deterministically sort diagnostics by file, line, column, key, code (with target/message tie-breakers).
 */
export function sortDiagnostics(diagnostics) {
  return [...diagnostics].sort(
    (a, b) =>
      compareStrings(a.file, b.file) ||
      (a.line ?? 1) - (b.line ?? 1) ||
      (a.column ?? 1) - (b.column ?? 1) ||
      compareStrings(a.key, b.key) ||
      compareStrings(a.code, b.code) ||
      compareStrings(a.target, b.target) ||
      compareStrings(a.message, b.message),
  );
}

/**
 * Deduplicate and deterministically sort diagnostics.
 */
export function dedupeDiagnostics(diagnostics) {
  const seen = new Set();
  const unique = [];
  for (const diag of sortDiagnostics(diagnostics)) {
    const sig = JSON.stringify([
      diag.code,
      diag.severity,
      diag.file,
      diag.line,
      diag.column,
      diag.key,
      diag.target,
      diag.message,
    ]);
    if (seen.has(sig)) continue;
    seen.add(sig);
    unique.push(diag);
  }
  return unique;
}

/**
 * Throw a SyntaxError with file, line, column, and structured diagnostics.
 */
export function fail(
  filePath,
  line,
  reason,
  { column = 1, code = 'metadata-invalid', key = null, target = null, fix = null, diagnostics = null } = {},
) {
  const diagList =
    Array.isArray(diagnostics) && diagnostics.length > 0
      ? sortDiagnostics(diagnostics)
      : [
          createDiagnostic({
            code,
            severity: 'error',
            file: filePath,
            line,
            column,
            key,
            target,
            message: reason,
            fix,
          }),
        ];
  const first = diagList[0];
  throw Object.assign(new SyntaxError(`${first.file}:${first.line}: ${first.message}`), {
    path: first.file,
    line: first.line,
    column: first.column,
    code: first.code,
    diagnostics: diagList,
  });
}

/** Validate a portable source slug without silently changing its identity. */
export function normalizeSlug(value, filePath = '<slug>', line = 1, column = 1) {
  if (typeof value !== 'string' || !SLUG_RE.test(value)) {
    fail(filePath, line, `Invalid slug "${value}". Use lowercase letters, digits and interior hyphens`, {
      column,
      target: typeof value === 'string' ? value : String(value),
      fix: 'Use lowercase ASCII letters, digits, and interior hyphens only.',
    });
  }
  return value;
}

/** Validate an extensionless, type-relative source stem. */
export function normalizeStem(value, filePath = '<stem>', line = 1, column = 1) {
  if (typeof value !== 'string') {
    fail(filePath, line, 'Expected a relative stem', {
      column,
      fix: 'Provide a type-relative document stem without a .md extension.',
    });
  }
  return value
    .split('/')
    .map((part) => normalizeSlug(part, filePath, line, column))
    .join('/');
}

/**
 * Normalize a reserved output path set/array into lowercase POSIX strings without leading/trailing slashes.
 */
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

/**
 * Check whether a normalized route path (without leading/trailing slashes) hits any reserved output path
 * at an exact or segment boundary.
 */
export function matchReservedPath(relRoutePath, reserved = []) {
  const lower = relRoutePath.replace(/^\/+|\/+$/g, '').toLowerCase();
  if (!lower) return null;
  for (const normReserved of normalizeReservedPaths(reserved)) {
    if (lower === normReserved || lower.startsWith(`${normReserved}/`)) {
      return normReserved;
    }
  }
  return null;
}

/**
 * Validate and normalize a site-root-relative literal alias route.
 * Accepts '/' or slash-separated v1 slug segments starting with '/', normalizing a missing trailing slash.
 * Rejects external URLs, backslashes, query strings, fragments, dot segments, wildcards,
 * double slashes, whitespace, encoded separators, and reserved output paths.
 */
export function normalizeAliasRoute(value, reserved = []) {
  if (typeof value !== 'string' || value.length === 0) {
    throw Object.assign(new SyntaxError('Alias route must be a non-empty string starting with "/".'), {
      code: 'metadata-invalid',
      fix: 'Use a site-root-relative route such as "/guides/setup/".',
    });
  }
  if (/\s/.test(value) || CONTROL_CHAR_RE.test(value)) {
    throw Object.assign(
      new SyntaxError(`Invalid alias route "${value}": whitespace and control characters are not allowed.`),
      {
        code: 'metadata-invalid',
        fix: 'Remove spaces or control characters from the alias route.',
      },
    );
  }
  if (URL_SCHEME_RE.test(value) || value.startsWith('//')) {
    throw Object.assign(
      new SyntaxError(`Invalid alias route "${value}": external and protocol-relative URLs are not allowed.`),
      {
        code: 'metadata-invalid',
        fix: 'Use a site-root-relative path starting with a single "/".',
      },
    );
  }
  if (!value.startsWith('/')) {
    throw Object.assign(
      new SyntaxError(`Invalid alias route "${value}": route must start with "/".`),
      {
        code: 'metadata-invalid',
        fix: `Prefix the alias with "/" (for example "/${value.replace(/^\/+/, '')}").`,
      },
    );
  }
  if (value.includes('\\')) {
    throw Object.assign(
      new SyntaxError(`Invalid alias route "${value}": backslashes are not allowed.`),
      {
        code: 'metadata-invalid',
        fix: 'Use forward slashes ("/") in alias routes.',
      },
    );
  }
  if (value.includes('?') || value.includes('#')) {
    throw Object.assign(
      new SyntaxError(`Invalid alias route "${value}": query strings and fragments are not allowed.`),
      {
        code: 'metadata-invalid',
        fix: 'Remove query strings ("?") and fragments ("#") from the alias route.',
      },
    );
  }
  if (value.includes('*')) {
    throw Object.assign(
      new SyntaxError(`Invalid alias route "${value}": wildcards ("*") are not allowed.`),
      {
        code: 'metadata-invalid',
        fix: 'Specify each literal redirect path explicitly without wildcards.',
      },
    );
  }
  if (value.includes('//')) {
    throw Object.assign(
      new SyntaxError(`Invalid alias route "${value}": empty path segments ("//") are not allowed.`),
      {
        code: 'metadata-invalid',
        fix: 'Remove duplicate slashes from the alias route.',
      },
    );
  }
  if (/%2f|%5c/i.test(value)) {
    throw Object.assign(
      new SyntaxError(`Invalid alias route "${value}": encoded path separators are not allowed.`),
      {
        code: 'metadata-invalid',
        fix: 'Use literal lowercase slug segments separated by "/".',
      },
    );
  }

  const trimmed = value === '/' ? '' : value.replace(/^\/|\/$/g, '');
  if (trimmed === '') {
    const reservedRoot = matchReservedPath('', reserved);
    if (reservedRoot) {
      throw Object.assign(
        new SyntaxError(`Invalid alias route "/": collides with reserved path "${reservedRoot}".`),
        {
          code: 'metadata-invalid',
          fix: 'Choose a non-reserved alias route.',
        },
      );
    }
    return '/';
  }

  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      throw Object.assign(
        new SyntaxError(`Invalid alias route "${value}": dot segments ("." or "..") are not allowed.`),
        {
          code: 'metadata-invalid',
          fix: 'Use a clean site-root-relative route without "." or ".." segments.',
        },
      );
    }
  }

  const reservedMatch = matchReservedPath(trimmed, reserved);
  if (reservedMatch) {
    throw Object.assign(
      new SyntaxError(
        `Invalid alias route "${value}": collides with reserved output path "${reservedMatch}".`,
      ),
      {
        code: 'metadata-invalid',
        fix: `Choose an alias route that does not overlap with "${reservedMatch}".`,
      },
    );
  }

  for (const seg of segments) {
    if (!SLUG_RE.test(seg)) {
      throw Object.assign(
        new SyntaxError(
          `Invalid alias route "${value}": segment "${seg}" must use lowercase letters, digits, and interior hyphens.`,
        ),
        {
          code: 'metadata-invalid',
          fix: 'Use lowercase ASCII slug segments such as "/guides/setup/".',
        },
      );
    }
  }

  return `/${segments.join('/')}/`;
}

/**
 * Validate a plain-text SEO title or description string.
 */
export function validateSeoText(value, fieldPath, { disallowHtml = false } = {}) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return {
      ok: false,
      message: `Invalid ${fieldPath}: expected a nonblank plain text string.`,
      fix: `Provide a nonblank string for ${fieldPath}.`,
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

/**
 * Validate local image path syntax (pure, no filesystem I/O).
 * Rejects schemes, protocol-relative URLs, leading slashes, Windows drives, backslashes,
 * null bytes, control chars, query/fragment, empty segments, trailing slashes, and non-image extensions.
 */
export function validateLocalImagePathSyntax(rawPath, fieldPath = 'image') {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    return {
      ok: false,
      code: 'metadata-invalid',
      message: `Invalid ${fieldPath}: expected a nonblank local image path.`,
      fix: `Provide a relative path to a local image file (for example "./assets/hero.jpg").`,
    };
  }
  if (rawPath !== rawPath.trim() || rawPath.includes('\0') || CONTROL_CHAR_RE.test(rawPath)) {
    return {
      ok: false,
      code: 'unsafe-asset',
      message: `Invalid ${fieldPath} ("${rawPath}"): path must not contain leading/trailing whitespace or control characters.`,
      fix: `Use a clean relative image path such as "./assets/hero.jpg".`,
    };
  }
  if (rawPath.includes('\\')) {
    return {
      ok: false,
      code: 'unsafe-asset',
      message: `Invalid ${fieldPath} ("${rawPath}"): backslashes are not allowed; use forward slashes ("/").`,
      fix: `Replace backslashes with "/" in ${fieldPath}.`,
    };
  }
  if (
    URL_SCHEME_RE.test(rawPath) ||
    WINDOWS_DRIVE_RE.test(rawPath) ||
    rawPath.startsWith('//') ||
    rawPath.startsWith('/')
  ) {
    return {
      ok: false,
      code: 'unsafe-asset',
      message: `Invalid ${fieldPath} ("${rawPath}"): external URLs, protocol-relative paths, and absolute paths are not allowed.`,
      fix: `Use a relative local image path inside your docs directory (for example "./assets/hero.jpg").`,
    };
  }
  if (rawPath.includes('?') || rawPath.includes('#')) {
    return {
      ok: false,
      code: 'unsafe-asset',
      message: `Invalid ${fieldPath} ("${rawPath}"): query strings and fragments are not allowed in image paths.`,
      fix: `Remove "?" or "#" from ${fieldPath}.`,
    };
  }
  if (rawPath.endsWith('/') || rawPath.includes('//')) {
    return {
      ok: false,
      code: 'unsafe-asset',
      message: `Invalid ${fieldPath} ("${rawPath}"): path must point to a file without empty segments or trailing slash.`,
      fix: `Point ${fieldPath} directly to a local image file.`,
    };
  }
  for (const segment of rawPath.split('/')) {
    if (segment.startsWith('.') && segment !== '.' && segment !== '..') {
      return {
        ok: false,
        code: 'unsafe-asset',
        message: `Invalid ${fieldPath} ("${rawPath}"): hidden dotfile or dot-directory segment "${segment}" is not allowed.`,
        fix: `Move the image out of hidden directories/dotfiles and update ${fieldPath}.`,
      };
    }
  }

  const ext = posix.extname(rawPath).toLowerCase();
  if (!IMAGE_EXTENSION_SET.has(ext)) {
    return {
      ok: false,
      code: 'unsafe-asset',
      message: `Invalid ${fieldPath} ("${rawPath}"): unsupported image extension "${ext || '(none)'}".`,
      fix: `Use a supported local image format: ${IMAGE_EXTENSIONS.join(', ')}.`,
    };
  }

  return { ok: true, value: rawPath };
}

/**
 * Pure POSIX resolution of a local image path relative to an optional docs-relative entryPath
 * (or docs root when entryPath is null). Returns { ok: true, docsRelativePath } or { ok: false, code, message, fix }.
 */
export function computeDocsRelativeAssetPath(rawPath, entryPath = null, fieldPath = 'image') {
  const syntax = validateLocalImagePathSyntax(rawPath, fieldPath);
  if (!syntax.ok) return syntax;

  let baseDir = '';
  if (entryPath !== null && entryPath !== undefined) {
    const cleanEntry = String(entryPath).replace(/\\/g, '/').replace(/^\/+/, '');
    const dir = posix.dirname(cleanEntry);
    baseDir = dir === '.' ? '' : dir;
  }

  const combined = baseDir ? `${baseDir}/${rawPath}` : rawPath;
  const normalized = posix.normalize(combined);

  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.startsWith('/')
  ) {
    return {
      ok: false,
      code: 'unsafe-asset',
      message: `Invalid ${fieldPath} ("${rawPath}"): resolved path escapes the docs directory.`,
      fix: `Move the image inside your docs directory or fix the relative path in ${fieldPath}.`,
    };
  }
  for (const segment of normalized.split('/')) {
    if (segment.startsWith('.')) {
      return {
        ok: false,
        code: 'unsafe-asset',
        message: `Invalid ${fieldPath} ("${rawPath}"): resolved path contains hidden segment "${segment}".`,
        fix: `Move the image out of hidden directories/dotfiles and update ${fieldPath}.`,
      };
    }
  }

  return { ok: true, docsRelativePath: normalized };
}

/**
 * Read a dotted leaf value from a nested plain object safely (ignoring inherited prototypes).
 */
export function getNestedLeaf(obj, dottedPath) {
  if (!isPlainObject(obj)) return { found: false, value: undefined };
  const segments = dottedPath.split('.');
  let current = obj;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (!isPlainObject(current) || !hasOwn(current, seg)) {
      return { found: false, value: undefined };
    }
    current = current[seg];
  }
  return { found: true, value: current };
}

/**
 * Write a dotted leaf value into a nested plain object safely using own properties.
 */
export function setNestedLeaf(obj, dottedPath, value) {
  const segments = dottedPath.split('.');
  let current = obj;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    if (!hasOwn(current, seg) || !isPlainObject(current[seg])) {
      Object.defineProperty(current, seg, {
        value: {},
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    current = current[seg];
  }
  const leafKey = segments[segments.length - 1];
  Object.defineProperty(current, leafKey, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/**
 * Delete a dotted leaf from a nested plain object and prune empty ancestor objects.
 */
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
    if (Object.keys(parent[seg]).length === 0) {
      delete parent[seg];
    }
  }
}

const BUILTIN_METADATA_FIELDS = Object.freeze([
  {
    path: 'title',
    type: 'string',
    scopes: ['entry'],
    required: true,
    binding: { kind: 'native', key: 'title' },
  },
  {
    path: 'order',
    type: 'integer',
    scopes: ['entry'],
    defaultValue: 0,
    binding: { kind: 'native', key: 'menu_order' },
  },
  {
    path: 'status',
    type: 'string',
    scopes: ['entry'],
    defaultValue: 'publish',
    enum: ['publish', 'draft'],
    binding: { kind: 'native', key: 'status' },
  },
  {
    path: 'parent',
    type: 'string',
    scopes: ['entry'],
    nullable: true,
    binding: { kind: 'native', key: 'parent' },
  },
  {
    path: 'featuredImage',
    type: 'string',
    scopes: ['entry'],
    binding: { kind: 'native', key: 'featured_media' },
  },
  {
    path: 'seo.title',
    type: 'string',
    scopes: ['entry', 'defaults', 'contentTypes'],
    fallback: 'title',
    binding: { kind: 'override', key: 'seo.title' },
    panel: { group: 'seo', control: 'text', label: 'SEO title' },
  },
  {
    path: 'seo.description',
    type: 'string',
    scopes: ['entry', 'defaults', 'contentTypes'],
    binding: { kind: 'override', key: 'seo.description' },
    panel: { group: 'seo', control: 'textarea', label: 'Meta description' },
  },
  {
    path: 'seo.noindex',
    type: 'boolean',
    scopes: ['entry', 'defaults', 'contentTypes'],
    defaultValue: false,
    binding: { kind: 'override', key: 'seo.noindex' },
    panel: { group: 'seo', control: 'tristate', label: 'Hide from search engines (noindex)' },
  },
  {
    path: 'seo.image',
    type: 'string',
    scopes: ['entry', 'defaults', 'contentTypes'],
    binding: { kind: 'override', key: 'seo.image' },
    panel: { group: 'seo', control: 'image', label: 'Social image' },
  },
  {
    path: 'feed',
    type: 'boolean',
    scopes: ['entry', 'defaults', 'contentTypes'],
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
  const segments = rawPath.split('.');
  for (const seg of segments) {
    if (!seg || UNSAFE_PROPERTY_NAMES.has(seg) || !FIELD_SEGMENT_RE.test(seg)) {
      throw new TypeError(
        `Invalid ${label} "${rawPath}": segment "${seg}" is unsafe or not a valid identifier.`,
      );
    }
  }
  return segments;
}

function freezeFieldDescriptor(raw) {
  if (!isPlainObject(raw)) {
    throw new TypeError('Metadata field descriptor must be a plain object.');
  }
  validateDottedPath(raw.path, 'metadata field path');

  if (!VALID_FIELD_TYPES.has(raw.type)) {
    throw new TypeError(
      `Invalid metadata field type "${raw.type}" for "${raw.path}". Expected one of: ${[...VALID_FIELD_TYPES].join(', ')}.`,
    );
  }
  if (!Array.isArray(raw.scopes) || raw.scopes.length === 0) {
    throw new TypeError(`Invalid metadata field scopes for "${raw.path}": expected a non-empty array.`);
  }
  for (const scope of raw.scopes) {
    if (!VALID_SCOPES.has(scope)) {
      throw new TypeError(`Invalid metadata field scope "${scope}" for "${raw.path}".`);
    }
  }
  if (!isPlainObject(raw.binding) || !VALID_BINDING_KINDS.has(raw.binding.kind)) {
    throw new TypeError(`Invalid metadata field binding for "${raw.path}".`);
  }
  validateDottedPath(raw.binding.key, `binding.key for "${raw.path}"`);

  if (raw.validate !== undefined && typeof raw.validate !== 'function') {
    throw new TypeError(`Invalid metadata field validate hook for "${raw.path}": expected a function.`);
  }

  const descriptor = {
    path: raw.path,
    type: raw.type,
    scopes: Object.freeze([...new Set(raw.scopes)]),
    binding: Object.freeze({ kind: raw.binding.kind, key: raw.binding.key }),
  };

  if (raw.items !== undefined) {
    if (!isPlainObject(raw.items)) {
      throw new TypeError(`Invalid metadata field items schema for "${raw.path}".`);
    }
    descriptor.items = Object.freeze({ ...raw.items });
  }
  if (raw.required !== undefined) descriptor.required = Boolean(raw.required);
  if (raw.nullable !== undefined) descriptor.nullable = Boolean(raw.nullable);
  if (raw.defaultValue !== undefined) {
    descriptor.defaultValue = Array.isArray(raw.defaultValue)
      ? Object.freeze([...raw.defaultValue])
      : raw.defaultValue;
  }
  if (raw.enum !== undefined) {
    if (!Array.isArray(raw.enum) || raw.enum.length === 0) {
      throw new TypeError(`Invalid metadata field enum for "${raw.path}".`);
    }
    descriptor.enum = Object.freeze([...raw.enum]);
  }
  if (raw.fallback !== undefined) descriptor.fallback = raw.fallback;
  if (raw.panel !== undefined) {
    if (!isPlainObject(raw.panel)) {
      throw new TypeError(`Invalid metadata field panel for "${raw.path}".`);
    }
    descriptor.panel = Object.freeze({ ...raw.panel });
  }
  if (raw.validate !== undefined) descriptor.validate = raw.validate;

  return Object.freeze(descriptor);
}

/**
 * Create a read-only typed metadata registry containing all built-in Gutendocs fields
 * plus any validated extra fields. Rejects duplicate paths, conflicting path prefixes,
 * unsafe property names, and duplicate bindings.
 *
 * @param {Iterable<object>} [extraFields=[]]
 * @returns {ReadonlyMap<string, object>}
 */
export function createMetadataRegistry(extraFields = []) {
  if (extraFields == null || typeof extraFields[Symbol.iterator] !== 'function') {
    throw new TypeError('extraFields must be an iterable of field descriptors.');
  }

  const map = new Map();
  const bindings = new Set();

  for (const raw of [...BUILTIN_METADATA_FIELDS, ...extraFields]) {
    const field = freezeFieldDescriptor(raw);
    if (map.has(field.path)) {
      throw new TypeError(`Duplicate metadata field path "${field.path}".`);
    }
    for (const existingPath of map.keys()) {
      if (
        field.path.startsWith(`${existingPath}.`) ||
        existingPath.startsWith(`${field.path}.`)
      ) {
        throw new TypeError(
          `Conflicting metadata field path prefix between "${existingPath}" and "${field.path}".`,
        );
      }
    }
    const bindingKey = `${field.binding.kind}:${field.binding.key}`;
    if (bindings.has(bindingKey)) {
      throw new TypeError(
        `Duplicate metadata binding "${bindingKey}" on field "${field.path}".`,
      );
    }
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

/**
 * Export ordered JSON-only descriptors for the WordPress bootstrap (strips functions like validate).
 */
export function exportBootstrapMetadataSchema(registry = DEFAULT_METADATA_REGISTRY) {
  const result = [];
  for (const field of registry.values()) {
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
      entry.defaultValue = Array.isArray(field.defaultValue)
        ? [...field.defaultValue]
        : field.defaultValue;
    }
    if (field.enum !== undefined) entry.enum = [...field.enum];
    if (field.fallback !== undefined) entry.fallback = field.fallback;
    if (field.panel !== undefined) entry.panel = { ...field.panel };
    result.push(entry);
  }
  return result;
}

/**
 * Return a nested plain object containing ONLY explicitly present override-bound leaves,
 * omitting empty parent maps and never inventing defaults.
 */
export function selectOverrides(metadata, registry = DEFAULT_METADATA_REGISTRY) {
  const out = {};
  if (!isPlainObject(metadata)) return out;
  for (const field of registry.values()) {
    if (field.binding.kind !== 'override') continue;
    const { found, value } = getNestedLeaf(metadata, field.path);
    if (!found || value === undefined) continue;
    setNestedLeaf(out, field.path, Array.isArray(value) ? [...value] : value);
  }
  return out;
}

/**
 * Build a prefix trie of registered paths so parsers and patchers know which keys are
 * container maps (e.g. "seo") vs registered leaf fields (e.g. "seo.title", "title", "aliases").
 */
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
        if (!node.children.has(seg)) {
          node.children.set(seg, { kind: 'container', path: fullPath, children: new Map() });
        }
        node = node.children.get(seg);
      }
    }
  }
  return root;
}
