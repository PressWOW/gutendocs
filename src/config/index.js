import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';
import {
  computeDocsRelativeAssetPath,
  createDiagnostic,
  DEFAULT_METADATA_REGISTRY,
  getNestedLeaf,
  hasOwn,
  isPlainObject,
  setNestedLeaf,
  sortDiagnostics,
  validateLocalImagePathSyntax,
  validateSeoText,
} from '../content/registry.js';
import { JsonParseError, parseStrictJsonWithLocations } from './json.js';

export { sortDiagnostics };

export const CONFIG_FILENAME = 'gutendocs.json';

export const DEFAULT_PATHS = Object.freeze({
  docs: 'docs',
  plugins: 'plugins',
  themes: 'themes',
  blocks: 'blocks',
  output: 'dist',
});

export const STATIC_DIR_NAME = 'static';

export const RESERVED_STATIC_FILENAMES = new Set([
  'index.html',
  '404.html',
  'sitemap.xml',
  'robots.txt',
  'feed.xml',
  'assets',
  'pagefind',
]);

export const ALLOWED_TOP_LEVEL_KEYS = Object.freeze([
  'version',
  'title',
  'siteUrl',
  'wordpress',
  'theme',
  'paths',
  'staticFiles',
  'postTypes',
  'defaults',
  'contentTypes',
  'sitemap',
  'robots',
  'deploy',
]);

export const ALLOWED_PATH_KEYS = Object.freeze([
  'docs',
  'plugins',
  'themes',
  'blocks',
  'output',
]);

export const RESERVED_FOLDER_SLUGS = new Set(['pages', 'page', 'posts', 'post']);

export const RESERVED_WP_POST_TYPES = new Set([
  'post',
  'posts',
  'page',
  'pages',
  'attachment',
  'revision',
  'nav_menu_item',
  'custom_css',
  'customize_changeset',
  'oembed_cache',
  'user_request',
  'wp_block',
  'wp_template',
  'wp_template_part',
  'wp_global_styles',
  'wp_navigation',
  'wp_font_family',
  'wp_font_face',
]);

const ALLOWED_REDIRECT_MODES = Object.freeze(['auto', 'html', 'htaccess', '_redirects']);
const DEFAULT_ROBOTS_RULES = Object.freeze(['User-agent: *', 'Allow: /']);
const ENTRY_ONLY_FIELDS = new Set(['title', 'order', 'status', 'parent', 'featuredImage', 'aliases']);
const ALLOWED_SEO_LAYER_KEYS = new Set(['title', 'description', 'noindex', 'image']);
const ALLOWED_LAYER_KEYS = new Set(['seo', 'feed']);

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const WP_TYPE_RE = /^[a-z0-9][a-z0-9_-]{0,19}$/;
const EXACT_WP_VERSION_RE = /^\d+\.\d+(?:\.\d+)?$/;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:/;
const UNC_OR_ROOT_RE = /^(?:[\\/]|\\\\)/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SITEMAP_DIRECTIVE_RE = /^\s*sitemap\s*:/i;
const FORBIDDEN_ARTIFACT_FILENAMES = new Set([
  'llms.txt',
  'llms-full.txt',
  '.env',
  'bridge-config.json',
  'blueprint.json',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
]);
const FORBIDDEN_ARTIFACT_EXTS = new Set(['.md', '.php', '.pem', '.key', '.p12', '.pfx']);

/**
 * Check whether a relative POSIX path / basename is a forbidden static output artifact
 * (Markdown sources, llms.txt twins, .gutendocs/.git state, dotfiles, PHP, or secret/key material).
 * Shared by `src/config`, `AssetPipeline`, `writeStaticFiles`, and `validateStagingTree`.
 *
 * @param {string} relPosix
 * @param {string} [basename]
 * @returns {string|null} reason if forbidden, otherwise null
 */
export function findForbiddenArtifactReason(relPosix, basename = path.posix.basename(relPosix)) {
  const lowerBase = basename.toLowerCase();
  const segments = String(relPosix || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean);

  if (segments.some((seg) => seg.toLowerCase() === '.gutendocs' || seg.toLowerCase() === '.git')) {
    return 'runtime state directory (.gutendocs/ or .git/) is forbidden inside static output';
  }

  if (FORBIDDEN_ARTIFACT_FILENAMES.has(lowerBase) || lowerBase.startsWith('.env.')) {
    return `forbidden file "${basename}" must never be published in static output`;
  }

  if (segments.some((seg) => seg.startsWith('.'))) {
    return `hidden dotfile or dot-directory "${relPosix}" is forbidden in static output`;
  }

  const ext = path.posix.extname(lowerBase);
  if (FORBIDDEN_ARTIFACT_EXTS.has(ext)) {
    if (ext === '.md') return 'source Markdown (.md) files are forbidden in static output';
    if (ext === '.php') return 'PHP files are forbidden in static output';
    return `secret/key material (${ext}) is forbidden in static output`;
  }

  return null;
}
const STATIC_FILENAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?$/;
const WINDOWS_RESERVED_DEVICE_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
]);

const configLocationsMap = new WeakMap();

export class ConfigError extends Error {
  constructor(
    message,
    {
      stage = 'config',
      code = 'config-invalid',
      severity = 'error',
      key = null,
      path: filePath = null,
      file = filePath,
      line = 1,
      column = 1,
      target = null,
      hint = null,
      fix = hint,
      diagnostics = null,
    } = {},
  ) {
    super(message);
    this.name = 'ConfigError';
    this.stage = stage;
    this.key = key;
    this.path = filePath ?? file;
    this.hint = hint ?? fix;
    const diagList =
      Array.isArray(diagnostics) && diagnostics.length > 0
        ? sortDiagnostics(diagnostics)
        : [
            createDiagnostic({
              code,
              severity,
              file: file ?? filePath ?? CONFIG_FILENAME,
              line,
              column,
              key,
              target,
              message,
              fix: fix ?? hint,
            }),
          ];
    const first = diagList[0];
    this.diagnostics = diagList;
    this.code = first.code;
    this.severity = first.severity;
    this.file = first.file;
    this.line = first.line;
    this.column = first.column;
    this.target = first.target;
    this.fix = first.fix;
  }
}

function lookupLoc(locations, key) {
  if (!locations || !key) return { line: 1, column: 1 };
  if (locations.has(key)) return locations.get(key);
  let cursor = key;
  while (cursor.includes('.') || cursor.includes('[')) {
    cursor = cursor.replace(/(?:\.[^.[\]]+|\[\d+\])$/, '');
    if (locations.has(cursor)) return locations.get(cursor);
  }
  return { line: 1, column: 1 };
}

function isLoopbackOrUnspecifiedHost(hostname) {
  const bare = hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (
    bare === 'localhost' ||
    bare.endsWith('.localhost') ||
    bare === '0.0.0.0' ||
    bare === '::1' ||
    bare === '::' ||
    bare === '0:0:0:0:0:0:0:1' ||
    bare === '0:0:0:0:0:0:0:0'
  ) {
    return true;
  }
  if (/^127\./.test(bare)) return true;
  if (/^::ffff:(?:127\.|7f[0-9a-f]{2}:)/i.test(bare)) return true;
  if (/^::ffff:0\.0\.0\.0$/i.test(bare) || /^::ffff:0:0$/i.test(bare)) return true;
  return false;
}

function validateRawUrlPath(rawPath) {
  if (rawPath.includes('\\')) {
    return 'Backslashes are not allowed in URL paths.';
  }
  if (/%2f|%5c/i.test(rawPath)) {
    return 'Encoded path separators (%2F / %5C) are not allowed in URL paths.';
  }
  if (/%(?![0-9a-fA-F]{2})/.test(rawPath)) {
    return 'Malformed percent-encoding in URL path.';
  }
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return 'Malformed percent-encoding in URL path.';
  }
  if (decoded.includes('\\')) {
    return 'Encoded backslashes are not allowed in URL paths.';
  }
  for (const seg of rawPath.split('/')) {
    if (seg === '.' || seg === '..') {
      return 'Dot segments ("." or "..") are not allowed in URL paths.';
    }
    let decodedSeg;
    try {
      decodedSeg = decodeURIComponent(seg);
    } catch {
      return 'Malformed percent-encoding in URL path.';
    }
    if (decodedSeg === '.' || decodedSeg === '..') {
      return 'Encoded dot segments ("." or "..") are not allowed in URL paths.';
    }
  }
  return null;
}

/**
 * Validate and normalize an absolute HTTP(S) siteUrl with a trailing slash.
 * Rejects credentials, query, fragment, loopback hosts, backslashes, and dot/encoded-separator traversal.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeSiteUrl(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ConfigError('Invalid "siteUrl": expected a nonblank absolute http(s) URL string.', {
      key: 'siteUrl',
      target: value == null ? String(value) : undefined,
      hint: 'Set "siteUrl" to an absolute deployment URL such as "https://example.org/" or "https://example.org/manual/".',
    });
  }
  if (value !== value.trim() || CONTROL_CHAR_RE.test(value)) {
    throw new ConfigError(`Invalid "siteUrl" ("${value}"): must not contain leading/trailing whitespace or control characters.`, {
      key: 'siteUrl',
      target: value,
      hint: 'Use a clean absolute URL such as "https://example.org/".',
    });
  }
  if (value.includes('\\')) {
    throw new ConfigError(`Invalid "siteUrl" ("${value}"): backslashes are not allowed.`, {
      key: 'siteUrl',
      target: value,
      hint: 'Use forward slashes ("/") in "siteUrl".',
    });
  }
  if (value.includes('?') || value.includes('#')) {
    throw new ConfigError(`Invalid "siteUrl" ("${value}"): query strings and fragments are not allowed.`, {
      key: 'siteUrl',
      target: value,
      hint: 'Remove any "?" query string or "#" fragment from "siteUrl".',
    });
  }

  const headMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#\\]*)(.*)$/.exec(value);
  if (!headMatch) {
    throw new ConfigError(`Invalid "siteUrl" ("${value}"): expected an absolute http(s) URL.`, {
      key: 'siteUrl',
      target: value,
      hint: 'Include the scheme and host, e.g. "https://example.org/".',
    });
  }
  const [, rawScheme, rawAuthority, rawPath] = headMatch;
  const scheme = rawScheme.toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') {
    throw new ConfigError(`Invalid "siteUrl" ("${value}"): only http: and https: URLs are allowed.`, {
      key: 'siteUrl',
      target: value,
      hint: 'Use an "https://" or "http://" URL for "siteUrl".',
    });
  }
  if (rawAuthority.includes('@')) {
    throw new ConfigError(`Invalid "siteUrl" ("${value}"): credentials are not allowed in siteUrl.`, {
      key: 'siteUrl',
      target: value,
      hint: 'Remove username and password from "siteUrl".',
    });
  }
  if (rawPath.includes('//')) {
    throw new ConfigError(`Invalid "siteUrl" ("${value}"): path must not contain empty segments ("//").`, {
      key: 'siteUrl',
      target: value,
      hint: 'Remove duplicate slashes from the "siteUrl" path.',
    });
  }
  const pathIssue = validateRawUrlPath(rawPath);
  if (pathIssue) {
    throw new ConfigError(`Invalid "siteUrl" ("${value}"): ${pathIssue}`, {
      key: 'siteUrl',
      target: value,
      hint: 'Use a clean normalized base path in "siteUrl".',
    });
  }

  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new ConfigError(`Invalid "siteUrl" ("${value}"): could not be parsed as a valid URL.`, {
      key: 'siteUrl',
      target: value,
      hint: 'Provide a valid absolute URL such as "https://example.org/".',
    });
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigError(`Invalid "siteUrl" ("${value}"): only http: and https: URLs are allowed.`, {
      key: 'siteUrl',
      target: value,
      hint: 'Use an "https://" or "http://" URL.',
    });
  }
  if (parsed.username || parsed.password) {
    throw new ConfigError(`Invalid "siteUrl" ("${value}"): credentials are not allowed.`, {
      key: 'siteUrl',
      target: value,
      hint: 'Remove credentials from "siteUrl".',
    });
  }
  if (parsed.search || parsed.hash) {
    throw new ConfigError(`Invalid "siteUrl" ("${value}"): query strings and fragments are not allowed.`, {
      key: 'siteUrl',
      target: value,
      hint: 'Remove query strings and fragments from "siteUrl".',
    });
  }
  if (!parsed.hostname || isLoopbackOrUnspecifiedHost(parsed.hostname)) {
    throw new ConfigError(`Invalid "siteUrl" ("${value}"): loopback and unspecified hosts are not allowed.`, {
      key: 'siteUrl',
      target: value,
      hint: 'Set "siteUrl" to your public deployment host (omit "siteUrl" for local-only builds).',
    });
  }

  const normalizedPath = parsed.pathname.endsWith('/') ? parsed.pathname : `${parsed.pathname}/`;
  return `${parsed.origin}${normalizedPath}`;
}

/**
 * Return the siteUrl base pathname ('/' when absent/root, or '/manual/' with leading and trailing slash).
 *
 * @param {{ siteUrl?: string | null } | null | undefined} config
 * @returns {string}
 */
export function getSiteUrlBasePath(config) {
  if (!config || config.siteUrl == null) return '/';
  const normalized = normalizeSiteUrl(config.siteUrl);
  return new URL(normalized).pathname;
}

/**
 * Append an unprefixed site-root route or output file path to normalized siteUrl exactly once,
 * preserving file paths vs trailing slashes. Returns null when siteUrl is absent/null.
 *
 * @param {string | null | undefined} siteUrl
 * @param {string} route
 * @returns {string | null}
 */
export function joinSiteUrl(siteUrl, route) {
  if (siteUrl == null) return null;
  if (typeof route !== 'string') {
    throw new TypeError('joinSiteUrl requires a string route.');
  }
  const base = normalizeSiteUrl(siteUrl);
  if (route === '' || route === '/') return base;
  const rel = route.replace(/^\/+/, '');
  return `${base}${rel}`;
}

/**
 * Strip a matching siteUrl origin and path prefix from an absolute URL.
 * Returns null when siteUrl is absent/null, off-origin, or outside the configured prefix.
 * Throws an Error with code 'url.invalid' when a same-origin URL contains malformed percent-escapes,
 * encoded path separators (%2f / %5c), backslashes, or dot segments ('.' / '..').
 *
 * @param {string | null | undefined} siteUrl
 * @param {string} url
 * @returns {string | null}
 */
export function stripSiteUrlPrefix(siteUrl, url) {
  if (siteUrl == null || typeof url !== 'string' || url.length === 0) return null;
  const base = new URL(normalizeSiteUrl(siteUrl));

  const headMatch = /^(https?):\/\/([^/?#\\]*)(.*)$/i.exec(url);
  if (!headMatch) return null;

  const [, rawScheme, rawAuthority, rawRest] = headMatch;
  if (!rawAuthority || rawAuthority.includes('@')) return null;

  let candidateOrigin;
  try {
    const originUrl = new URL(`${rawScheme}://${rawAuthority}/`);
    if (originUrl.username || originUrl.password) return null;
    candidateOrigin = originUrl.origin;
  } catch {
    return null;
  }

  if (candidateOrigin !== base.origin) return null;

  // Same-origin URL: split raw path, query, and fragment BEFORE URL normalization.
  let rawPath = rawRest;
  let rawHash = '';
  const hashIdx = rawPath.indexOf('#');
  if (hashIdx >= 0) {
    rawHash = rawPath.slice(hashIdx);
    rawPath = rawPath.slice(0, hashIdx);
  }
  let rawSearch = '';
  const queryIdx = rawPath.indexOf('?');
  if (queryIdx >= 0) {
    rawSearch = rawPath.slice(queryIdx);
    rawPath = rawPath.slice(0, queryIdx);
  }

  const pathIssue = validateRawUrlPath(rawPath);
  if (pathIssue) {
    throw Object.assign(new Error(`Invalid URL "${url}": ${pathIssue}`), {
      code: 'url.invalid',
      target: url,
    });
  }

  const normalizedRawPath = rawPath === '' ? '/' : rawPath;
  const basePath = base.pathname; // always starts and ends with '/'

  let stripped;
  if (basePath === '/') {
    stripped = normalizedRawPath;
  } else {
    const prefixNoSlash = basePath.slice(0, -1);
    if (normalizedRawPath === prefixNoSlash) {
      stripped = '/';
    } else if (normalizedRawPath.startsWith(basePath)) {
      stripped = `/${normalizedRawPath.slice(basePath.length)}`;
    } else {
      return null;
    }
  }

  return `${stripped}${rawSearch}${rawHash}`;
}

/**
 * Check whether a string is an exact stable WordPress release number (e.g. "6.8" or "6.8.1").
 *
 * @param {string} value
 * @returns {boolean}
 */
export function isValidExactWordPressVersion(value) {
  return typeof value === 'string' && EXACT_WP_VERSION_RE.test(value);
}

/**
 * Resolve a path that may contain missing leaf segments AND/OR dangling symlinks.
 */
function resolveRealPathInspectingSymlinks(baseDir, relSegments, key, rawValue, configPath, loc) {
  let current = path.resolve(baseDir);
  const queue = [...relSegments];
  let symlinkHops = 0;

  while (queue.length > 0) {
    const seg = queue.shift();
    if (!seg || seg === '.') continue;
    const candidate = path.resolve(current, seg);

    let stat;
    try {
      stat = lstatSync(candidate);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        current = candidate;
        continue;
      }
      throw err;
    }

    if (stat.isSymbolicLink()) {
      symlinkHops += 1;
      if (symlinkHops > 40) {
        throw new ConfigError(
          `Invalid paths.${key} ("${rawValue}"): too many symbolic link levels (possible loop).`,
          {
            code: 'paths-invalid',
            key: `paths.${key}`,
            path: configPath,
            target: rawValue,
            line: loc.line,
            column: loc.column,
            hint: `Point paths.${key} to a real directory inside the project root.`,
          },
        );
      }
      const linkTarget = readlinkSync(candidate);
      const resolvedTarget = path.resolve(path.dirname(candidate), linkTarget);
      const rootPrefix = path.parse(resolvedTarget).root;
      const targetRest = resolvedTarget
        .slice(rootPrefix.length)
        .split(path.sep)
        .filter(Boolean);
      current = rootPrefix;
      queue.unshift(...targetRest);
    } else {
      current = candidate;
    }
  }

  return current;
}

function resolveRealPathWithMissingLeaves(targetAbsPath) {
  const missingSegments = [];
  let cursor = path.resolve(targetAbsPath);
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    missingSegments.unshift(path.basename(cursor));
    cursor = parent;
  }
  const realBase = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return missingSegments.length > 0 ? path.join(realBase, ...missingSegments) : realBase;
}

function isSameOrNestedRel(relA, relB) {
  const a = relA.toLowerCase();
  const b = relB.toLowerCase();
  return a === b || a.startsWith(`${b}/`);
}

function pathsOverlapRel(relA, relB) {
  return isSameOrNestedRel(relA, relB) || isSameOrNestedRel(relB, relA);
}

function pathsOverlapAbs(absA, absB) {
  const normA = path.resolve(absA).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const normB = path.resolve(absB).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return normA === normB || normA.startsWith(`${normB}/`) || normB.startsWith(`${normA}/`);
}

function validateRelativePathString(key, rawValue, configPath, locations) {
  const fullKey = `paths.${key}`;
  const loc = lookupLoc(locations, fullKey);
  if (typeof rawValue !== 'string' || rawValue.trim().length === 0) {
    throw new ConfigError(`Invalid ${fullKey}: expected a nonblank relative directory path.`, {
      code: 'paths-invalid',
      key: fullKey,
      path: configPath,
      line: loc.line,
      column: loc.column,
      hint: `Set "${key}" to a relative path inside the project root, such as "${DEFAULT_PATHS[key]}".`,
    });
  }
  if (rawValue !== rawValue.trim() || rawValue.includes('\0')) {
    throw new ConfigError(
      `Invalid ${fullKey} ("${rawValue}"): path must not contain leading/trailing whitespace or null bytes.`,
      {
        code: 'paths-invalid',
        key: fullKey,
        path: configPath,
        target: rawValue,
        line: loc.line,
        column: loc.column,
        hint: `Use a clean relative path such as "${DEFAULT_PATHS[key]}".`,
      },
    );
  }
  if (WINDOWS_DRIVE_RE.test(rawValue) || UNC_OR_ROOT_RE.test(rawValue) || path.isAbsolute(rawValue)) {
    throw new ConfigError(
      `Invalid ${fullKey} ("${rawValue}"): absolute, drive-qualified, and UNC paths are not allowed.`,
      {
        code: 'paths-invalid',
        key: fullKey,
        path: configPath,
        target: rawValue,
        line: loc.line,
        column: loc.column,
        hint: `Use a relative directory path inside the project root, such as "${DEFAULT_PATHS[key]}".`,
      },
    );
  }
  if (rawValue.includes('\\')) {
    throw new ConfigError(
      `Invalid ${fullKey} ("${rawValue}"): use forward slashes ("/") for portable relative paths.`,
      {
        code: 'paths-invalid',
        key: fullKey,
        path: configPath,
        target: rawValue,
        line: loc.line,
        column: loc.column,
        hint: `Replace backslashes with "/" in ${fullKey}.`,
      },
    );
  }

  const rawSegments = rawValue.split('/');
  const cleanSegments = [];
  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i];
    if (seg === '') {
      if (i === rawSegments.length - 1) {
        continue;
      }
      throw new ConfigError(
        `Invalid ${fullKey} ("${rawValue}"): path must not contain empty segments.`,
        {
          code: 'paths-invalid',
          key: fullKey,
          path: configPath,
          target: rawValue,
          line: loc.line,
          column: loc.column,
          hint: `Remove duplicate slashes from ${fullKey}.`,
        },
      );
    }
    if (seg === '..') {
      throw new ConfigError(
        `Invalid ${fullKey} ("${rawValue}"): path traversal ("..") is not allowed.`,
        {
          code: 'paths-invalid',
          key: fullKey,
          path: configPath,
          target: rawValue,
          line: loc.line,
          column: loc.column,
          hint: `Choose a directory inside the project root without ".." segments.`,
        },
      );
    }
    if (seg === '.') {
      continue;
    }
    cleanSegments.push(seg);
  }

  if (cleanSegments.length === 0) {
    throw new ConfigError(
      `Invalid ${fullKey} ("${rawValue}"): path must not resolve to the project root itself.`,
      {
        code: 'paths-invalid',
        key: fullKey,
        path: configPath,
        target: rawValue,
        line: loc.line,
        column: loc.column,
        hint: `Choose a subdirectory such as "${DEFAULT_PATHS[key]}".`,
      },
    );
  }

  return cleanSegments.join('/');
}

/**
 * Resolve and validate optional `paths` overrides merged with defaults.
 */
export function resolveProjectPaths(
  rawPaths,
  projectRoot,
  configPath = path.join(projectRoot, CONFIG_FILENAME),
  locations = null,
) {
  const absProjectRoot = path.resolve(projectRoot);
  const realProjectRoot = existsSync(absProjectRoot)
    ? realpathSync(absProjectRoot)
    : absProjectRoot;

  if (rawPaths !== undefined && !isPlainObject(rawPaths)) {
    const loc = lookupLoc(locations, 'paths');
    throw new ConfigError('Invalid "paths": expected an object mapping path keys to relative directories.', {
      code: 'paths-invalid',
      key: 'paths',
      path: configPath,
      line: loc.line,
      column: loc.column,
      hint: `Allowed keys in "paths": ${ALLOWED_PATH_KEYS.join(', ')}.`,
    });
  }

  if (rawPaths) {
    for (const key of Object.keys(rawPaths)) {
      if (!ALLOWED_PATH_KEYS.includes(key)) {
        const fullKey = `paths.${key}`;
        const loc = lookupLoc(locations, fullKey);
        throw new ConfigError(`Unknown key "${fullKey}" in ${CONFIG_FILENAME}.`, {
          code: 'paths-invalid',
          key: fullKey,
          path: configPath,
          line: loc.line,
          column: loc.column,
          hint: `Allowed keys in "paths": ${ALLOWED_PATH_KEYS.join(', ')}.`,
        });
      }
    }
  }

  const relative = {};
  const absolute = {};
  const resolvedReal = {};

  for (const key of ALLOWED_PATH_KEYS) {
    const rawValue = rawPaths && hasOwn(rawPaths, key)
      ? rawPaths[key]
      : DEFAULT_PATHS[key];
    const rel = validateRelativePathString(key, rawValue, configPath, locations);
    const loc = lookupLoc(locations, `paths.${key}`);
    const realPath = resolveRealPathInspectingSymlinks(
      realProjectRoot,
      rel.split('/'),
      key,
      rawValue,
      configPath,
      loc,
    );

    const relFromRealRoot = path.relative(realProjectRoot, realPath);
    if (
      relFromRealRoot === '' ||
      relFromRealRoot === '.' ||
      relFromRealRoot.startsWith('..') ||
      path.isAbsolute(relFromRealRoot)
    ) {
      throw new ConfigError(
        `Invalid paths.${key} ("${rawValue}"): resolved path escapes the project root via symlink or parent.`,
        {
          code: 'paths-invalid',
          key: `paths.${key}`,
          path: configPath,
          target: rawValue,
          line: loc.line,
          column: loc.column,
          hint: `Point paths.${key} to a directory whose ancestors stay inside the project root.`,
        },
      );
    }

    for (const reservedDir of ['.git', '.gutendocs']) {
      const reservedReal = resolveRealPathWithMissingLeaves(path.join(realProjectRoot, reservedDir));
      if (pathsOverlapRel(rel, reservedDir) || pathsOverlapAbs(realPath, reservedReal)) {
        throw new ConfigError(
          `Invalid paths.${key} ("${rawValue}"): path must not overlap with reserved directory "${reservedDir}/".`,
          {
            code: 'paths-invalid',
            key: `paths.${key}`,
            path: configPath,
            target: rawValue,
            line: loc.line,
            column: loc.column,
            hint: `Choose a directory outside "${reservedDir}/".`,
          },
        );
      }
    }

    relative[key] = rel;
    absolute[key] = realPath;
    resolvedReal[key] = realPath;
  }

  for (let i = 0; i < ALLOWED_PATH_KEYS.length; i += 1) {
    for (let j = i + 1; j < ALLOWED_PATH_KEYS.length; j += 1) {
      const keyA = ALLOWED_PATH_KEYS[i];
      const keyB = ALLOWED_PATH_KEYS[j];
      const sameRel = relative[keyA].toLowerCase() === relative[keyB].toLowerCase();
      const sameReal =
        resolvedReal[keyA].replace(/\\/g, '/').toLowerCase() ===
        resolvedReal[keyB].replace(/\\/g, '/').toLowerCase();
      if (sameRel || sameReal) {
        const loc = lookupLoc(locations, `paths.${keyB}`);
        throw new ConfigError(
          `Path collision between paths.${keyA} ("${relative[keyA]}") and paths.${keyB} ("${relative[keyB]}").`,
          {
            code: 'paths-invalid',
            key: `paths.${keyB}`,
            path: configPath,
            target: relative[keyB],
            line: loc.line,
            column: loc.column,
            hint: `Assign distinct directories to paths.${keyA} and paths.${keyB}.`,
          },
        );
      }
    }
  }

  const inputDirs = [
    { key: 'paths.docs', rel: relative.docs, real: resolvedReal.docs },
    { key: 'paths.plugins', rel: relative.plugins, real: resolvedReal.plugins },
    { key: 'paths.themes', rel: relative.themes, real: resolvedReal.themes },
    { key: 'paths.blocks', rel: relative.blocks, real: resolvedReal.blocks },
    {
      key: 'deploy-plugins',
      rel: 'deploy-plugins',
      real: resolveRealPathWithMissingLeaves(path.join(realProjectRoot, 'deploy-plugins')),
    },
    {
      key: STATIC_DIR_NAME,
      rel: STATIC_DIR_NAME,
      real: resolveRealPathWithMissingLeaves(path.join(realProjectRoot, STATIC_DIR_NAME)),
    },
  ];

  for (const input of inputDirs) {
    if (
      pathsOverlapRel(relative.output, input.rel) ||
      pathsOverlapAbs(resolvedReal.output, input.real)
    ) {
      const loc = lookupLoc(locations, 'paths.output');
      throw new ConfigError(
        `Invalid paths.output ("${relative.output}"): output directory overlaps with ${input.key} ("${input.rel}").`,
        {
          code: 'paths-invalid',
          key: 'paths.output',
          path: configPath,
          target: relative.output,
          line: loc.line,
          column: loc.column,
          hint: 'Keep paths.output disjoint from all input directories (docs, plugins, themes, blocks, deploy-plugins, static).',
        },
      );
    }
  }

  return {
    relative,
    absolute,
    realProjectRoot,
  };
}

function validateConfigLayer(rawLayer, scope, keyPrefix, configPath, locations) {
  const prefixLoc = lookupLoc(locations, keyPrefix);
  if (!isPlainObject(rawLayer)) {
    throw new ConfigError(`Invalid "${keyPrefix}": expected an object.`, {
      code: 'config-invalid',
      key: keyPrefix,
      path: configPath,
      line: prefixLoc.line,
      column: prefixLoc.column,
      hint: `Set "${keyPrefix}" to an object with optional "seo" and/or "feed" fields.`,
    });
  }

  const normalized = {};

  for (const key of Object.keys(rawLayer)) {
    const fullKey = `${keyPrefix}.${key}`;
    const loc = lookupLoc(locations, fullKey);
    if (!ALLOWED_LAYER_KEYS.has(key)) {
      if (ENTRY_ONLY_FIELDS.has(key)) {
        throw new ConfigError(
          `Field "${fullKey}" is only allowed in document frontmatter, not in "${scope}".`,
          {
            code: 'config-invalid',
            key: fullKey,
            path: configPath,
            line: loc.line,
            column: loc.column,
            hint: `Move "${key}" to individual document frontmatter; "${scope}" supports only "seo" and "feed".`,
          },
        );
      }
      throw new ConfigError(`Unknown key "${fullKey}" in ${CONFIG_FILENAME}.`, {
        code: 'config-invalid',
        key: fullKey,
        path: configPath,
        line: loc.line,
        column: loc.column,
        hint: `Allowed keys in "${keyPrefix}": seo, feed.`,
      });
    }

    const rawVal = rawLayer[key];
    if (rawVal === undefined) continue;

    if (key === 'feed') {
      if (typeof rawVal !== 'boolean') {
        throw new ConfigError(`Invalid "${fullKey}": expected a boolean (true or false).`, {
          code: 'config-invalid',
          key: fullKey,
          path: configPath,
          line: loc.line,
          column: loc.column,
          hint: `Set "${fullKey}" to true or false, or omit it to inherit.`,
        });
      }
      normalized.feed = rawVal;
      continue;
    }

    if (key === 'seo') {
      if (!isPlainObject(rawVal)) {
        throw new ConfigError(`Invalid "${fullKey}": expected an object.`, {
          code: 'config-invalid',
          key: fullKey,
          path: configPath,
          line: loc.line,
          column: loc.column,
          hint: `Set "${fullKey}" to an object with optional title, description, noindex, and image keys.`,
        });
      }

      const seoOut = {};
      for (const seoKey of Object.keys(rawVal)) {
        const seoFullKey = `${fullKey}.${seoKey}`;
        const seoLoc = lookupLoc(locations, seoFullKey);
        if (!ALLOWED_SEO_LAYER_KEYS.has(seoKey)) {
          throw new ConfigError(`Unknown key "${seoFullKey}" in ${CONFIG_FILENAME}.`, {
            code: 'config-invalid',
            key: seoFullKey,
            path: configPath,
            line: seoLoc.line,
            column: seoLoc.column,
            hint: `Allowed keys in "${fullKey}": title, description, noindex, image.`,
          });
        }
        const seoVal = rawVal[seoKey];
        if (seoVal === undefined) continue;

        if (seoKey === 'title') {
          const check = validateSeoText(seoVal, seoFullKey);
          if (!check.ok) {
            throw new ConfigError(check.message, {
              code: 'config-invalid',
              key: seoFullKey,
              path: configPath,
              line: seoLoc.line,
              column: seoLoc.column,
              hint: check.fix,
            });
          }
          seoOut.title = check.value;
        } else if (seoKey === 'description') {
          const check = validateSeoText(seoVal, seoFullKey, { disallowHtml: true });
          if (!check.ok) {
            throw new ConfigError(check.message, {
              code: 'config-invalid',
              key: seoFullKey,
              path: configPath,
              line: seoLoc.line,
              column: seoLoc.column,
              hint: check.fix,
            });
          }
          seoOut.description = check.value;
        } else if (seoKey === 'noindex') {
          if (typeof seoVal !== 'boolean') {
            throw new ConfigError(`Invalid "${seoFullKey}": expected a boolean (true or false).`, {
              code: 'config-invalid',
              key: seoFullKey,
              path: configPath,
              line: seoLoc.line,
              column: seoLoc.column,
              hint: `Set "${seoFullKey}" to true or false, or omit it to inherit.`,
            });
          }
          seoOut.noindex = seoVal;
        } else if (seoKey === 'image') {
          if (typeof seoVal !== 'string' || seoVal.trim().length === 0) {
            throw new ConfigError(`Invalid "${seoFullKey}": expected a nonblank local image path.`, {
              code: 'config-invalid',
              key: seoFullKey,
              path: configPath,
              line: seoLoc.line,
              column: seoLoc.column,
              hint: 'Provide a relative path to a local image file under your docs directory, such as "assets/social.jpg".',
            });
          }
          const check = computeDocsRelativeAssetPath(seoVal, null, seoFullKey);
          if (!check.ok) {
            throw new ConfigError(check.message, {
              code: check.code === 'unsafe-asset' ? 'unsafe-asset' : 'config-invalid',
              key: seoFullKey,
              path: configPath,
              target: seoVal,
              line: seoLoc.line,
              column: seoLoc.column,
              hint: check.fix,
            });
          }
          seoOut.image = seoVal;
        }
      }

      if (Object.keys(seoOut).length > 0) {
        normalized.seo = seoOut;
      }
    }
  }

  return normalized;
}

/**
 * Validate the optional top-level `staticFiles` array of flat portable basenames
 * copied verbatim from project-root `static/` into the build output root.
 *
 * @param {unknown} rawStaticFiles
 * @param {string} [configPath=CONFIG_FILENAME]
 * @param {Map<string, { line: number, column: number }> | null} [locations=null]
 * @returns {string[]}
 */
export function validateStaticFilesList(rawStaticFiles, configPath = CONFIG_FILENAME, locations = null) {
  if (rawStaticFiles === undefined) {
    return [];
  }
  if (!Array.isArray(rawStaticFiles)) {
    const loc = lookupLoc(locations, 'staticFiles');
    throw new ConfigError('Invalid "staticFiles": expected an array of flat file basenames under static/.', {
      code: 'config-invalid',
      key: 'staticFiles',
      path: configPath,
      line: loc.line,
      column: loc.column,
      hint: 'Set "staticFiles" to an array such as ["install.sh", "install.ps1"], or omit it.',
    });
  }

  const seenLower = new Set();
  const normalized = [];

  for (let i = 0; i < rawStaticFiles.length; i += 1) {
    const rawName = rawStaticFiles[i];
    const entryKey = `staticFiles[${i}]`;
    const loc = lookupLoc(locations, entryKey);

    if (
      typeof rawName !== 'string' ||
      rawName.trim().length === 0 ||
      rawName !== rawName.trim() ||
      CONTROL_CHAR_RE.test(rawName)
    ) {
      throw new ConfigError(
        `Invalid "${entryKey}": expected a nonblank portable filename without surrounding whitespace or control characters.`,
        {
          code: 'config-invalid',
          key: entryKey,
          path: configPath,
          target: typeof rawName === 'string' ? rawName : String(rawName),
          line: loc.line,
          column: loc.column,
          hint: 'Use a simple basename inside static/, such as "install.sh".',
        },
      );
    }

    if (
      rawName.includes('/') ||
      rawName.includes('\\') ||
      WINDOWS_DRIVE_RE.test(rawName) ||
      UNC_OR_ROOT_RE.test(rawName)
    ) {
      throw new ConfigError(
        `Invalid "${entryKey}" ("${rawName}"): path separators, drive-qualified names, and UNC/root paths are not allowed.`,
        {
          code: 'config-invalid',
          key: entryKey,
          path: configPath,
          target: rawName,
          line: loc.line,
          column: loc.column,
          hint: 'List only flat file basenames located directly inside project-root static/.',
        },
      );
    }

    if (rawName === '.' || rawName === '..' || rawName.startsWith('.')) {
      throw new ConfigError(
        `Invalid "${entryKey}" ("${rawName}"): dotfiles and dot segments are not allowed in "staticFiles".`,
        {
          code: 'config-invalid',
          key: entryKey,
          path: configPath,
          target: rawName,
          line: loc.line,
          column: loc.column,
          hint: 'Do not list hidden files or traversal segments in "staticFiles".',
        },
      );
    }

    if (!STATIC_FILENAME_RE.test(rawName)) {
      throw new ConfigError(
        `Invalid "${entryKey}" ("${rawName}"): expected a simple portable ASCII basename ([A-Za-z0-9._-], no spaces or trailing dot).`,
        {
          code: 'config-invalid',
          key: entryKey,
          path: configPath,
          target: rawName,
          line: loc.line,
          column: loc.column,
          hint: 'Rename the file to a portable ASCII basename such as "install.sh".',
        },
      );
    }

    const stemUpper = rawName.split('.')[0].toUpperCase();
    if (WINDOWS_RESERVED_DEVICE_NAMES.has(stemUpper)) {
      throw new ConfigError(
        `Invalid "${entryKey}" ("${rawName}"): "${stemUpper}" is a reserved Windows device name.`,
        {
          code: 'config-invalid',
          key: entryKey,
          path: configPath,
          target: rawName,
          line: loc.line,
          column: loc.column,
          hint: 'Choose a non-reserved filename for "staticFiles".',
        },
      );
    }

    const lowerName = rawName.toLowerCase();
    if (RESERVED_STATIC_FILENAMES.has(lowerName)) {
      throw new ConfigError(
        `Invalid "${entryKey}" ("${rawName}"): "${rawName}" is a reserved Gutendocs output name.`,
        {
          code: 'config-invalid',
          key: entryKey,
          path: configPath,
          target: rawName,
          line: loc.line,
          column: loc.column,
          hint: 'Choose a filename that does not collide with reserved Gutendocs outputs.',
        },
      );
    }

    const forbiddenReason = findForbiddenArtifactReason(rawName, rawName);
    if (forbiddenReason) {
      throw new ConfigError(
        `Invalid "${entryKey}" ("${rawName}"): ${forbiddenReason}.`,
        {
          code: 'config-invalid',
          key: entryKey,
          path: configPath,
          target: rawName,
          line: loc.line,
          column: loc.column,
          hint: 'Remove forbidden artifacts from "staticFiles".',
        },
      );
    }

    if (seenLower.has(lowerName)) {
      throw new ConfigError(
        `Duplicate entry "${rawName}" in "staticFiles" (case-insensitive collision).`,
        {
          code: 'config-invalid',
          key: entryKey,
          path: configPath,
          target: rawName,
          line: loc.line,
          column: loc.column,
          hint: 'Remove duplicate or case-conflicting names from "staticFiles".',
        },
      );
    }

    seenLower.add(lowerName);
    normalized.push(rawName);
  }

  return normalized;
}

/**
 * Resolve and validate configured `staticFiles` on disk directly under project-root `static/`.
 * Never walks `static/`; rejects missing directory/files, symlinks, and non-regular files.
 *
 * @param {ReturnType<typeof validateConfig>} config
 * @returns {Array<{ name: string, sourcePath: string, relativeSourcePath: string }>}
 */
export function resolveStaticFiles(config) {
  if (!config || typeof config.projectRoot !== 'string' || config.projectRoot.length === 0) {
    throw new ConfigError('resolveStaticFiles requires a config with a projectRoot string.');
  }

  const configPath = config.configPath ?? CONFIG_FILENAME;
  const locations = configLocationsMap.get(config) ?? null;
  const names = validateStaticFilesList(config.staticFiles, configPath, locations);
  if (names.length === 0) {
    return [];
  }

  const absRoot = path.resolve(config.projectRoot);
  const realRoot = existsSync(absRoot) ? realpathSync(absRoot) : absRoot;
  const staticDir = path.join(realRoot, STATIC_DIR_NAME);
  const rootLoc = lookupLoc(locations, 'staticFiles');

  const dirStat = lstatSync(staticDir, { throwIfNoEntry: false });
  if (!dirStat) {
    throw new ConfigError(
      `Missing "${STATIC_DIR_NAME}/" directory required by "staticFiles" in ${CONFIG_FILENAME}.`,
      {
        code: 'missing-static-file',
        key: 'staticFiles',
        path: configPath,
        target: STATIC_DIR_NAME,
        line: rootLoc.line,
        column: rootLoc.column,
        hint: `Create "${STATIC_DIR_NAME}/" at the project root containing the listed static files.`,
      },
    );
  }
  if (dirStat.isSymbolicLink()) {
    throw new ConfigError(
      `Unsafe "${STATIC_DIR_NAME}/" directory: symbolic links are not allowed for "staticFiles".`,
      {
        code: 'unsafe-static-file',
        key: 'staticFiles',
        path: configPath,
        target: STATIC_DIR_NAME,
        line: rootLoc.line,
        column: rootLoc.column,
        hint: `Replace "${STATIC_DIR_NAME}" with a real directory at the project root.`,
      },
    );
  }
  if (!dirStat.isDirectory()) {
    throw new ConfigError(
      `Unsafe "${STATIC_DIR_NAME}" path: expected a real directory for "staticFiles".`,
      {
        code: 'unsafe-static-file',
        key: 'staticFiles',
        path: configPath,
        target: STATIC_DIR_NAME,
        line: rootLoc.line,
        column: rootLoc.column,
        hint: `Ensure "${STATIC_DIR_NAME}" at the project root is a directory.`,
      },
    );
  }

  const realStaticDir = realpathSync(staticDir);
  if (realStaticDir !== staticDir) {
    throw new ConfigError(
      `Unsafe "${STATIC_DIR_NAME}/" directory: resolved path escapes expected project-root directory.`,
      {
        code: 'unsafe-static-file',
        key: 'staticFiles',
        path: configPath,
        target: STATIC_DIR_NAME,
        line: rootLoc.line,
        column: rootLoc.column,
        hint: `Keep "${STATIC_DIR_NAME}/" as a real directory inside the project root.`,
      },
    );
  }

  const resolved = [];
  for (let i = 0; i < names.length; i += 1) {
    const name = names[i];
    const entryKey = `staticFiles[${i}]`;
    const loc = lookupLoc(locations, entryKey);
    const candidate = path.join(realStaticDir, name);
    const stat = lstatSync(candidate, { throwIfNoEntry: false });

    if (!stat) {
      throw new ConfigError(
        `Missing static file "${STATIC_DIR_NAME}/${name}" listed in ${entryKey}.`,
        {
          code: 'missing-static-file',
          key: entryKey,
          path: configPath,
          target: name,
          line: loc.line,
          column: loc.column,
          hint: `Create "${STATIC_DIR_NAME}/${name}" or remove "${name}" from "staticFiles".`,
        },
      );
    }
    if (stat.isSymbolicLink()) {
      throw new ConfigError(
        `Unsafe static file "${STATIC_DIR_NAME}/${name}": symbolic links are not allowed.`,
        {
          code: 'unsafe-static-file',
          key: entryKey,
          path: configPath,
          target: name,
          line: loc.line,
          column: loc.column,
          hint: `Replace "${STATIC_DIR_NAME}/${name}" with a regular file.`,
        },
      );
    }
    if (!stat.isFile()) {
      throw new ConfigError(
        `Unsafe static file "${STATIC_DIR_NAME}/${name}": expected a regular file.`,
        {
          code: 'unsafe-static-file',
          key: entryKey,
          path: configPath,
          target: name,
          line: loc.line,
          column: loc.column,
          hint: `Replace "${STATIC_DIR_NAME}/${name}" with a regular file.`,
        },
      );
    }
    const realCandidate = realpathSync(candidate);
    if (realCandidate !== candidate) {
      throw new ConfigError(
        `Unsafe static file "${STATIC_DIR_NAME}/${name}": resolved path escapes "${STATIC_DIR_NAME}/".`,
        {
          code: 'unsafe-static-file',
          key: entryKey,
          path: configPath,
          target: name,
          line: loc.line,
          column: loc.column,
          hint: `Ensure "${STATIC_DIR_NAME}/${name}" stays directly inside "${STATIC_DIR_NAME}/".`,
        },
      );
    }

    resolved.push({
      name,
      sourcePath: realCandidate,
      relativeSourcePath: `${STATIC_DIR_NAME}/${name}`,
    });
  }

  return resolved;
}

/**
 * Validate a parsed gutendocs.json object and resolve all defaults and project paths.
 *
 * @param {unknown} rawConfig
 * @param {{ projectRoot: string, configPath?: string, locations?: Map<string, { line: number, column: number }> }} options
 */
export function validateConfig(rawConfig, { projectRoot, configPath, locations = null } = {}) {
  if (!projectRoot || typeof projectRoot !== 'string') {
    throw new ConfigError('validateConfig requires a projectRoot string.');
  }
  const resolvedConfigPath = configPath ?? path.join(path.resolve(projectRoot), CONFIG_FILENAME);

  if (!isPlainObject(rawConfig)) {
    throw new ConfigError(`${CONFIG_FILENAME} must contain a JSON object at the top level.`, {
      code: 'config-invalid',
      path: resolvedConfigPath,
      hint: 'Wrap configuration fields in a JSON object: { "version": 1, "title": "My Docs" }.',
    });
  }

  for (const key of Object.keys(rawConfig)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.includes(key)) {
      const loc = lookupLoc(locations, key);
      throw new ConfigError(`Unknown configuration key "${key}" in ${CONFIG_FILENAME}.`, {
        code: 'config-invalid',
        key,
        path: resolvedConfigPath,
        line: loc.line,
        column: loc.column,
        hint: `Allowed top-level keys: ${ALLOWED_TOP_LEVEL_KEYS.join(', ')}.`,
      });
    }
  }

  if (rawConfig.version !== 1) {
    const loc = lookupLoc(locations, 'version');
    throw new ConfigError(
      `Unsupported or missing "version" (${JSON.stringify(rawConfig.version)}) in ${CONFIG_FILENAME}.`,
      {
        code: 'config-invalid',
        key: 'version',
        path: resolvedConfigPath,
        line: loc.line,
        column: loc.column,
        hint: 'Set "version": 1.',
      },
    );
  }

  if (typeof rawConfig.title !== 'string' || rawConfig.title.trim().length === 0) {
    const loc = lookupLoc(locations, 'title');
    throw new ConfigError(`Invalid or missing "title" in ${CONFIG_FILENAME}: expected a nonblank string.`, {
      code: 'config-invalid',
      key: 'title',
      path: resolvedConfigPath,
      line: loc.line,
      column: loc.column,
      hint: 'Set "title" to a nonblank string, e.g. "Docs".',
    });
  }
  const title = rawConfig.title.trim();

  // siteUrl
  let siteUrl = null;
  if (rawConfig.siteUrl !== undefined) {
    const loc = lookupLoc(locations, 'siteUrl');
    try {
      siteUrl = normalizeSiteUrl(rawConfig.siteUrl);
    } catch (err) {
      throw new ConfigError(err.message, {
        code: 'config-invalid',
        key: 'siteUrl',
        path: resolvedConfigPath,
        target: typeof rawConfig.siteUrl === 'string' ? rawConfig.siteUrl : String(rawConfig.siteUrl),
        line: loc.line,
        column: loc.column,
        hint: err.hint ?? 'Set "siteUrl" to an absolute deployment URL such as "https://example.org/".',
      });
    }
  }

  // wordpress
  let wordpress = 'latest';
  if (rawConfig.wordpress !== undefined) {
    const loc = lookupLoc(locations, 'wordpress');
    if (typeof rawConfig.wordpress !== 'string') {
      throw new ConfigError('Invalid "wordpress": expected "latest" or an exact stable version string.', {
        code: 'config-invalid',
        key: 'wordpress',
        path: resolvedConfigPath,
        line: loc.line,
        column: loc.column,
        hint: 'Use "latest" or an exact release like "6.8.1".',
      });
    }
    if (rawConfig.wordpress !== 'latest' && !isValidExactWordPressVersion(rawConfig.wordpress)) {
      throw new ConfigError(
        `Invalid "wordpress" version "${rawConfig.wordpress}": expected "latest" or an exact stable release number.`,
        {
          code: 'config-invalid',
          key: 'wordpress',
          path: resolvedConfigPath,
          target: rawConfig.wordpress,
          line: loc.line,
          column: loc.column,
          hint: 'Use "latest" or an exact stable WordPress version like "6.8.1".',
        },
      );
    }
    wordpress = rawConfig.wordpress;
  }

  // theme
  let theme = 'gutendocs';
  if (rawConfig.theme !== undefined) {
    const loc = lookupLoc(locations, 'theme');
    if (typeof rawConfig.theme !== 'string' || !SLUG_RE.test(rawConfig.theme)) {
      throw new ConfigError(
        `Invalid "theme" (${JSON.stringify(rawConfig.theme)}): expected a lowercase slug.`,
        {
          code: 'config-invalid',
          key: 'theme',
          path: resolvedConfigPath,
          line: loc.line,
          column: loc.column,
          hint: 'Use "gutendocs", a lowercase theme folder slug inside your configured themes directory, or a stock WordPress theme slug (such as "twentytwentyfive").',
        },
      );
    }
    theme = rawConfig.theme;
  }

  // postTypes
  const postTypes = {};
  if (rawConfig.postTypes !== undefined) {
    const postTypesLoc = lookupLoc(locations, 'postTypes');
    if (!isPlainObject(rawConfig.postTypes)) {
      throw new ConfigError('Invalid "postTypes": expected an object mapping folder slugs to definitions.', {
        code: 'config-invalid',
        key: 'postTypes',
        path: resolvedConfigPath,
        line: postTypesLoc.line,
        column: postTypesLoc.column,
        hint: 'Define custom post types as { "guides": { "type": "guide", "label": "Guides" } }.',
      });
    }
    const usedWpTypes = new Set();
    for (const [folderSlug, def] of Object.entries(rawConfig.postTypes)) {
      const entryKey = `postTypes.${folderSlug}`;
      const entryLoc = lookupLoc(locations, entryKey);
      if (!SLUG_RE.test(folderSlug)) {
        throw new ConfigError(
          `Invalid post type folder key "${folderSlug}": use lowercase ASCII letters, digits, and interior hyphens.`,
          {
            code: 'config-invalid',
            key: entryKey,
            path: resolvedConfigPath,
            line: entryLoc.line,
            column: entryLoc.column,
            hint: 'Rename the folder key to a lowercase slug such as "guides" or "api-reference".',
          },
        );
      }
      if (RESERVED_FOLDER_SLUGS.has(folderSlug)) {
        throw new ConfigError(
          `Reserved post type folder name "${folderSlug}" cannot be redefined in "postTypes".`,
          {
            code: 'config-invalid',
            key: entryKey,
            path: resolvedConfigPath,
            line: entryLoc.line,
            column: entryLoc.column,
            hint: '"pages" and "posts" are built-in content folders; choose a different folder name.',
          },
        );
      }
      if (!isPlainObject(def)) {
        throw new ConfigError(`Invalid ${entryKey}: expected an object with "type" and "label".`, {
          code: 'config-invalid',
          key: entryKey,
          path: resolvedConfigPath,
          line: entryLoc.line,
          column: entryLoc.column,
          hint: 'Provide { "type": "...", "label": "...", "hierarchical": false }.',
        });
      }
      for (const prop of Object.keys(def)) {
        if (prop !== 'type' && prop !== 'label' && prop !== 'hierarchical') {
          const propLoc = lookupLoc(locations, `${entryKey}.${prop}`);
          throw new ConfigError(`Unknown key "${entryKey}.${prop}" in ${CONFIG_FILENAME}.`, {
            code: 'config-invalid',
            key: `${entryKey}.${prop}`,
            path: resolvedConfigPath,
            line: propLoc.line,
            column: propLoc.column,
            hint: 'Allowed fields for a postType entry: type, label, hierarchical.',
          });
        }
      }
      if (typeof def.type !== 'string' || !WP_TYPE_RE.test(def.type)) {
        const typeLoc = lookupLoc(locations, `${entryKey}.type`);
        throw new ConfigError(
          `Invalid ${entryKey}.type (${JSON.stringify(def.type)}): must be 1-20 lowercase ASCII letters, digits, underscores, or hyphens.`,
          {
            code: 'config-invalid',
            key: `${entryKey}.type`,
            path: resolvedConfigPath,
            line: typeLoc.line,
            column: typeLoc.column,
            hint: 'Use a WordPress-compatible post type slug such as "guide".',
          },
        );
      }
      if (RESERVED_WP_POST_TYPES.has(def.type)) {
        const typeLoc = lookupLoc(locations, `${entryKey}.type`);
        throw new ConfigError(
          `Reserved WordPress post type "${def.type}" cannot be used in ${entryKey}.type.`,
          {
            code: 'config-invalid',
            key: `${entryKey}.type`,
            path: resolvedConfigPath,
            line: typeLoc.line,
            column: typeLoc.column,
            hint: 'Choose a custom WordPress post type key that does not collide with core types.',
          },
        );
      }
      if (usedWpTypes.has(def.type)) {
        const typeLoc = lookupLoc(locations, `${entryKey}.type`);
        throw new ConfigError(
          `Duplicate WordPress post type "${def.type}" in ${entryKey}.type.`,
          {
            code: 'config-invalid',
            key: `${entryKey}.type`,
            path: resolvedConfigPath,
            line: typeLoc.line,
            column: typeLoc.column,
            hint: 'Assign a unique WordPress "type" to each custom postTypes entry.',
          },
        );
      }
      usedWpTypes.add(def.type);

      if (typeof def.label !== 'string' || def.label.trim().length === 0) {
        const labelLoc = lookupLoc(locations, `${entryKey}.label`);
        throw new ConfigError(`Invalid ${entryKey}.label: expected a nonblank string.`, {
          code: 'config-invalid',
          key: `${entryKey}.label`,
          path: resolvedConfigPath,
          line: labelLoc.line,
          column: labelLoc.column,
          hint: 'Set "label" to a human-readable plural label such as "Guides".',
        });
      }
      if (def.hierarchical !== undefined && typeof def.hierarchical !== 'boolean') {
        const hierLoc = lookupLoc(locations, `${entryKey}.hierarchical`);
        throw new ConfigError(`Invalid ${entryKey}.hierarchical: expected a boolean.`, {
          code: 'config-invalid',
          key: `${entryKey}.hierarchical`,
          path: resolvedConfigPath,
          line: hierLoc.line,
          column: hierLoc.column,
          hint: 'Set "hierarchical" to true or false (or omit it to default to false).',
        });
      }

      postTypes[folderSlug] = {
        folder: folderSlug,
        type: def.type,
        label: def.label.trim(),
        hierarchical: def.hierarchical === true,
      };
    }
  }

  // defaults
  const defaults =
    rawConfig.defaults !== undefined
      ? validateConfigLayer(rawConfig.defaults, 'defaults', 'defaults', resolvedConfigPath, locations)
      : {};

  // contentTypes
  const contentTypes = {};
  if (rawConfig.contentTypes !== undefined) {
    const ctLoc = lookupLoc(locations, 'contentTypes');
    if (!isPlainObject(rawConfig.contentTypes)) {
      throw new ConfigError('Invalid "contentTypes": expected an object mapping content folders to overrides.', {
        code: 'config-invalid',
        key: 'contentTypes',
        path: resolvedConfigPath,
        line: ctLoc.line,
        column: ctLoc.column,
        hint: 'Configure overrides keyed by content folder (e.g. "pages", "posts", or configured postTypes folders).',
      });
    }
    const validFolders = new Set(getContentTypes({ postTypes }).map((ct) => ct.folder));
    for (const [folder, rawLayer] of Object.entries(rawConfig.contentTypes)) {
      const folderKey = `contentTypes.${folder}`;
      const folderLoc = lookupLoc(locations, folderKey);
      if (!validFolders.has(folder)) {
        throw new ConfigError(
          `Unknown content type folder "${folder}" in "contentTypes".`,
          {
            code: 'config-invalid',
            key: folderKey,
            path: resolvedConfigPath,
            target: folder,
            line: folderLoc.line,
            column: folderLoc.column,
            hint: `Allowed contentTypes folders: ${[...validFolders].join(', ')}. Register custom folders in "postTypes" first.`,
          },
        );
      }
      contentTypes[folder] = validateConfigLayer(
        rawLayer,
        'contentTypes',
        folderKey,
        resolvedConfigPath,
        locations,
      );
    }
  }

  // sitemap
  let sitemap = true;
  if (rawConfig.sitemap !== undefined) {
    const loc = lookupLoc(locations, 'sitemap');
    if (typeof rawConfig.sitemap !== 'boolean') {
      throw new ConfigError('Invalid "sitemap": expected a boolean (true or false).', {
        code: 'config-invalid',
        key: 'sitemap',
        path: resolvedConfigPath,
        line: loc.line,
        column: loc.column,
        hint: 'Set "sitemap" to true or false.',
      });
    }
    sitemap = rawConfig.sitemap;
  }

  // robots
  let robots = { rules: [...DEFAULT_ROBOTS_RULES] };
  if (rawConfig.robots !== undefined) {
    const loc = lookupLoc(locations, 'robots');
    if (rawConfig.robots === false) {
      robots = false;
    } else if (!isPlainObject(rawConfig.robots)) {
      throw new ConfigError('Invalid "robots": expected false or an object { "rules": [...] }.', {
        code: 'config-invalid',
        key: 'robots',
        path: resolvedConfigPath,
        line: loc.line,
        column: loc.column,
        hint: 'Set "robots" to false to disable robots.txt or { "rules": ["User-agent: *", "Allow: /"] }.',
      });
    } else {
      for (const prop of Object.keys(rawConfig.robots)) {
        if (prop !== 'rules') {
          const propLoc = lookupLoc(locations, `robots.${prop}`);
          throw new ConfigError(`Unknown key "robots.${prop}" in ${CONFIG_FILENAME}.`, {
            code: 'config-invalid',
            key: `robots.${prop}`,
            path: resolvedConfigPath,
            line: propLoc.line,
            column: propLoc.column,
            hint: 'Allowed key in "robots": rules.',
          });
        }
      }
      const rawRules = rawConfig.robots.rules;
      const rulesLoc = lookupLoc(locations, 'robots.rules');
      if (!Array.isArray(rawRules) || rawRules.length === 0) {
        throw new ConfigError('Invalid "robots.rules": expected a non-empty array of single-line directive strings.', {
          code: 'config-invalid',
          key: 'robots.rules',
          path: resolvedConfigPath,
          line: rulesLoc.line,
          column: rulesLoc.column,
          hint: 'Provide at least one directive line such as ["User-agent: *", "Allow: /"].',
        });
      }
      const normalizedRules = [];
      for (let i = 0; i < rawRules.length; i += 1) {
        const rule = rawRules[i];
        const ruleKey = `robots.rules[${i}]`;
        const ruleLoc = lookupLoc(locations, ruleKey);
        if (
          typeof rule !== 'string' ||
          rule.trim().length === 0 ||
          /[\r\n\0]/.test(rule)
        ) {
          throw new ConfigError(
            `Invalid "${ruleKey}": expected a nonblank single-line string without embedded newlines.`,
            {
              code: 'config-invalid',
              key: ruleKey,
              path: resolvedConfigPath,
              line: ruleLoc.line,
              column: ruleLoc.column,
              hint: 'Each entry in "robots.rules" must be a single nonblank line.',
            },
          );
        }
        if (SITEMAP_DIRECTIVE_RE.test(rule)) {
          throw new ConfigError(
            `Invalid "${ruleKey}": manual "Sitemap:" directives are not allowed in "robots.rules".`,
            {
              code: 'config-invalid',
              key: ruleKey,
              path: resolvedConfigPath,
              target: rule,
              line: ruleLoc.line,
              column: ruleLoc.column,
              hint: 'Remove the "Sitemap:" line; Gutendocs appends it automatically when siteUrl and sitemap are enabled.',
            },
          );
        }
        normalizedRules.push(rule);
      }
      robots = { rules: normalizedRules };
    }
  }

  // deploy
  const deploy = {};
  if (rawConfig.deploy !== undefined) {
    const deployLoc = lookupLoc(locations, 'deploy');
    if (!isPlainObject(rawConfig.deploy)) {
      throw new ConfigError('Invalid "deploy": expected an object mapping target names to adapter configs.', {
        code: 'config-invalid',
        key: 'deploy',
        path: resolvedConfigPath,
        line: deployLoc.line,
        column: deployLoc.column,
        hint: 'Define deploy targets as { "default": { "plugin": "folder", "options": { "path": "../site" } } }.',
      });
    }
    for (const [targetName, targetDef] of Object.entries(rawConfig.deploy)) {
      const targetKey = `deploy.${targetName}`;
      const targetLoc = lookupLoc(locations, targetKey);
      if (!SLUG_RE.test(targetName)) {
        throw new ConfigError(
          `Invalid deploy target name "${targetName}": use lowercase ASCII letters, digits, and interior hyphens.`,
          {
            code: 'config-invalid',
            key: targetKey,
            path: resolvedConfigPath,
            line: targetLoc.line,
            column: targetLoc.column,
            hint: 'Rename the target to a lowercase slug such as "default" or "live".',
          },
        );
      }
      if (!isPlainObject(targetDef)) {
        throw new ConfigError(`Invalid ${targetKey}: expected an object with "plugin" and "options".`, {
          code: 'config-invalid',
          key: targetKey,
          path: resolvedConfigPath,
          line: targetLoc.line,
          column: targetLoc.column,
          hint: 'Provide { "plugin": "folder", "options": {} }.',
        });
      }
      for (const prop of Object.keys(targetDef)) {
        if (prop !== 'plugin' && prop !== 'options' && prop !== 'redirects') {
          const propLoc = lookupLoc(locations, `${targetKey}.${prop}`);
          throw new ConfigError(`Unknown key "${targetKey}.${prop}" in ${CONFIG_FILENAME}.`, {
            code: 'config-invalid',
            key: `${targetKey}.${prop}`,
            path: resolvedConfigPath,
            line: propLoc.line,
            column: propLoc.column,
            hint: 'Allowed fields for a deploy target: plugin, options, redirects.',
          });
        }
      }
      if (typeof targetDef.plugin !== 'string' || !SLUG_RE.test(targetDef.plugin)) {
        const pluginLoc = lookupLoc(locations, `${targetKey}.plugin`);
        throw new ConfigError(
          `Invalid ${targetKey}.plugin (${JSON.stringify(targetDef.plugin)}): expected a lowercase adapter slug.`,
          {
            code: 'config-invalid',
            key: `${targetKey}.plugin`,
            path: resolvedConfigPath,
            line: pluginLoc.line,
            column: pluginLoc.column,
            hint: 'Use a built-in adapter ("folder", "rsync", "sftp") or a slug under deploy-plugins/.',
          },
        );
      }
      if (!isPlainObject(targetDef.options)) {
        const optionsLoc = lookupLoc(locations, `${targetKey}.options`);
        throw new ConfigError(`Invalid ${targetKey}.options: expected an object.`, {
          code: 'config-invalid',
          key: `${targetKey}.options`,
          path: resolvedConfigPath,
          line: optionsLoc.line,
          column: optionsLoc.column,
          hint: 'Provide an options object matching the selected deploy adapter.',
        });
      }
      let redirects = 'auto';
      if (targetDef.redirects !== undefined) {
        const redirLoc = lookupLoc(locations, `${targetKey}.redirects`);
        if (typeof targetDef.redirects !== 'string' || !ALLOWED_REDIRECT_MODES.includes(targetDef.redirects)) {
          throw new ConfigError(
            `Invalid ${targetKey}.redirects (${JSON.stringify(targetDef.redirects)}): expected one of ${ALLOWED_REDIRECT_MODES.join(', ')}.`,
            {
              code: 'config-invalid',
              key: `${targetKey}.redirects`,
              path: resolvedConfigPath,
              line: redirLoc.line,
              column: redirLoc.column,
              hint: `Use one of: ${ALLOWED_REDIRECT_MODES.join(', ')}.`,
            },
          );
        }
        redirects = targetDef.redirects;
      }
      deploy[targetName] = {
        plugin: targetDef.plugin,
        options: structuredClone(targetDef.options),
        redirects,
      };
    }
  }

  // staticFiles
  const staticFiles = validateStaticFilesList(rawConfig.staticFiles, resolvedConfigPath, locations);

  // paths
  const resolvedPaths = resolveProjectPaths(rawConfig.paths, projectRoot, resolvedConfigPath, locations);

  const config = {
    version: 1,
    title,
    siteUrl,
    wordpress,
    theme,
    staticFiles,
    postTypes,
    defaults,
    contentTypes,
    sitemap,
    robots,
    deploy,
    projectRoot: resolvedPaths.realProjectRoot,
    configPath: resolvedConfigPath,
    paths: resolvedPaths.absolute,
    relativePaths: resolvedPaths.relative,
  };

  if (locations) {
    configLocationsMap.set(config, locations);
  }
  return config;
}

/**
 * Load and validate gutendocs.json from the given project root directory.
 *
 * @param {string} [projectRoot=process.cwd()]
 */
export function loadConfig(projectRoot = process.cwd()) {
  const absRoot = path.resolve(projectRoot);
  const configPath = path.join(absRoot, CONFIG_FILENAME);

  if (!existsSync(configPath)) {
    throw new ConfigError(`Missing ${CONFIG_FILENAME} in ${absRoot}.`, {
      code: 'config-invalid',
      path: configPath,
      hint: 'Run "gutendocs init" in your project root or cd into an existing Gutendocs project.',
    });
  }

  let rawText;
  try {
    rawText = readFileSync(configPath, 'utf8');
  } catch (err) {
    throw new ConfigError(`Failed to read ${configPath}: ${err.message}`, {
      code: 'config-invalid',
      path: configPath,
      hint: 'Check file permissions on gutendocs.json.',
    });
  }

  let parsed;
  let locations;
  try {
    ({ value: parsed, locations } = parseStrictJsonWithLocations(rawText));
  } catch (err) {
    if (err instanceof JsonParseError) {
      throw new ConfigError(`Invalid JSON in ${CONFIG_FILENAME}: ${err.message}`, {
        code: 'config-invalid',
        key: err.key,
        path: configPath,
        line: err.line,
        column: err.column,
        hint: err.key
          ? `Remove the duplicate key "${err.key}" in ${CONFIG_FILENAME}.`
          : `Fix JSON syntax in ${CONFIG_FILENAME}.`,
      });
    }
    throw new ConfigError(`Invalid JSON in ${CONFIG_FILENAME}: ${err.message}`, {
      code: 'config-invalid',
      path: configPath,
      hint: `Fix JSON syntax in ${CONFIG_FILENAME}.`,
    });
  }

  return validateConfig(parsed, { projectRoot: absRoot, configPath, locations });
}

/**
 * Return the full ordered list of content types (built-in pages, posts, plus configured postTypes).
 *
 * @param {ReturnType<typeof validateConfig>} config
 */
export function getContentTypes(config) {
  const types = [
    { folder: 'pages', type: 'page', label: 'Pages', hierarchical: true, builtin: true },
    { folder: 'posts', type: 'post', label: 'Posts', hierarchical: false, builtin: true },
  ];
  const postTypes = config?.postTypes ?? {};
  for (const folder of Object.keys(postTypes).sort()) {
    types.push({ ...postTypes[folder], builtin: false });
  }
  return types;
}

/**
 * Return the set of reserved POSIX relative output paths (always reserved even when sitemap/feed disabled).
 *
 * @param {ReturnType<typeof validateConfig>} [config]
 * @returns {Set<string>}
 */
export function getReservedOutputPaths(config) {
  const reserved = new Set(['assets', 'pagefind', 'sitemap.xml', 'robots.txt', 'feed.xml']);
  for (const ct of getContentTypes(config)) {
    reserved.add(`${ct.folder}/feed.xml`);
  }
  return reserved;
}

/**
 * Extract local image asset references declared in gutendocs.json defaults and contentTypes layers.
 *
 * @param {ReturnType<typeof validateConfig>} config
 * @returns {Array<{ field: string, rawPath: string, line: number, column: number }>}
 */
export function extractConfigAssets(config) {
  const assets = [];
  if (!config) return assets;
  const locations = configLocationsMap.get(config) ?? null;

  if (typeof config.defaults?.seo?.image === 'string') {
    const field = 'defaults.seo.image';
    const loc = lookupLoc(locations, field);
    assets.push({
      field,
      rawPath: config.defaults.seo.image,
      line: loc.line,
      column: loc.column,
    });
  }

  const contentTypes = config.contentTypes ?? {};
  for (const folder of Object.keys(contentTypes).sort()) {
    const rawPath = contentTypes[folder]?.seo?.image;
    if (typeof rawPath === 'string') {
      const field = `contentTypes.${folder}.seo.image`;
      const loc = lookupLoc(locations, field);
      assets.push({
        field,
        rawPath,
        line: loc.line,
        column: loc.column,
      });
    }
  }

  return assets;
}

/**
 * Validate and resolve a local metadata image path on disk against config.paths.docs.
 * Verifies containment, absence of symlinks, existence, and regular-file type.
 * Returns the normalized POSIX docs-relative path (no leading slash).
 *
 * @param {ReturnType<typeof validateConfig>} config
 * @param {unknown} rawPath
 * @param {{ entryPath?: string | null, field?: string | null, file?: string | null, line?: number, column?: number }} [options]
 * @returns {string}
 */
export function resolveMetadataAsset(
  config,
  rawPath,
  { entryPath = null, field = null, file = null, line = 1, column = 1 } = {},
) {
  const diagFile = file ?? config?.configPath ?? CONFIG_FILENAME;
  const targetStr = typeof rawPath === 'string' ? rawPath : String(rawPath);
  const fieldLabel = field ?? 'image';

  const syntax = validateLocalImagePathSyntax(rawPath, fieldLabel);
  if (!syntax.ok) {
    throw new ConfigError(syntax.message, {
      code: 'unsafe-asset',
      key: field,
      path: diagFile,
      file: diagFile,
      line,
      column,
      target: targetStr,
      hint: syntax.fix,
    });
  }

  const normalizedCheck = computeDocsRelativeAssetPath(rawPath, entryPath, fieldLabel);
  if (!normalizedCheck.ok) {
    throw new ConfigError(normalizedCheck.message, {
      code: 'unsafe-asset',
      key: field,
      path: diagFile,
      file: diagFile,
      line,
      column,
      target: rawPath,
      hint: normalizedCheck.fix,
    });
  }

  const configuredDocsDir = config?.paths?.docs;
  if (!configuredDocsDir || typeof configuredDocsDir !== 'string') {
    throw new ConfigError('Invalid configuration: missing resolved paths.docs.', {
      code: 'config-invalid',
      key: 'paths.docs',
      path: diagFile,
      file: diagFile,
      line,
      column,
      target: rawPath,
    });
  }

  if (!existsSync(configuredDocsDir)) {
    throw new ConfigError(
      `Missing asset "${rawPath}" for ${fieldLabel}: docs directory does not exist.`,
      {
        code: 'missing-asset',
        key: field,
        path: diagFile,
        file: diagFile,
        line,
        column,
        target: rawPath,
        hint: `Create the image file at "${normalizedCheck.docsRelativePath}" inside your docs directory.`,
      },
    );
  }

  const docsRoot = realpathSync(configuredDocsDir);

  // Walk entry directory segments (if provided) and rawPath segments via lstatSync to reject any symlink
  // or escape along the traversal path.
  const currentSegments = [];
  if (entryPath !== null && entryPath !== undefined) {
    const cleanEntry = String(entryPath).replace(/\\/g, '/').replace(/^\/+/, '');
    const entryDir = path.posix.dirname(cleanEntry);
    if (entryDir && entryDir !== '.') {
      for (const seg of entryDir.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') {
          throw new ConfigError(
            `Invalid entryPath "${entryPath}" while resolving ${fieldLabel}.`,
            {
              code: 'unsafe-asset',
              key: field,
              path: diagFile,
              file: diagFile,
              line,
              column,
              target: rawPath,
            },
          );
        }
        currentSegments.push(seg);
        const candidate = path.join(docsRoot, ...currentSegments);
        let stat;
        try {
          stat = lstatSync(candidate);
        } catch (err) {
          if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
            throw new ConfigError(
              `Missing asset "${rawPath}" for ${fieldLabel}: resolved file "${normalizedCheck.docsRelativePath}" was not found.`,
              {
                code: 'missing-asset',
                key: field,
                path: diagFile,
                file: diagFile,
                line,
                column,
                target: rawPath,
                hint: `Ensure "${normalizedCheck.docsRelativePath}" exists inside your docs directory.`,
              },
            );
          }
          throw err;
        }
        if (stat.isSymbolicLink()) {
          throw new ConfigError(
            `Unsafe asset "${rawPath}" for ${fieldLabel}: symbolic links are not allowed inside the docs asset path.`,
            {
              code: 'unsafe-asset',
              key: field,
              path: diagFile,
              file: diagFile,
              line,
              column,
              target: rawPath,
              hint: 'Replace symbolic links with real directories and regular image files inside your docs directory.',
            },
          );
        }
        if (!stat.isDirectory()) {
          throw new ConfigError(
            `Missing asset "${rawPath}" for ${fieldLabel}: parent path "${currentSegments.join('/')}" is not a directory.`,
            {
              code: 'missing-asset',
              key: field,
              path: diagFile,
              file: diagFile,
              line,
              column,
              target: rawPath,
              hint: `Check the path in ${fieldLabel}.`,
            },
          );
        }
      }
    }
  }

  const rawSegments = rawPath.split('/');
  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i];
    const isLast = i === rawSegments.length - 1;
    if (seg === '.') continue;
    if (seg === '..') {
      if (currentSegments.length === 0) {
        throw new ConfigError(
          `Unsafe asset "${rawPath}" for ${fieldLabel}: path escapes the docs directory.`,
          {
            code: 'unsafe-asset',
            key: field,
            path: diagFile,
            file: diagFile,
            line,
            column,
            target: rawPath,
            hint: `Keep local assets inside your docs directory.`,
          },
        );
      }
      currentSegments.pop();
      continue;
    }

    currentSegments.push(seg);
    const candidate = path.join(docsRoot, ...currentSegments);
    let stat;
    try {
      stat = lstatSync(candidate);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        throw new ConfigError(
          `Missing asset "${rawPath}" for ${fieldLabel}: "${normalizedCheck.docsRelativePath}" does not exist.`,
          {
            code: 'missing-asset',
            key: field,
            path: diagFile,
            file: diagFile,
            line,
            column,
            target: rawPath,
            hint: `Create the image file at "${normalizedCheck.docsRelativePath}" or update ${fieldLabel}.`,
          },
        );
      }
      throw err;
    }

    if (stat.isSymbolicLink()) {
      throw new ConfigError(
        `Unsafe asset "${rawPath}" for ${fieldLabel}: symbolic links are not allowed.`,
        {
          code: 'unsafe-asset',
          key: field,
          path: diagFile,
          file: diagFile,
          line,
          column,
          target: rawPath,
          hint: 'Replace the symbolic link with a regular image file inside your docs directory.',
        },
      );
    }

    if (isLast) {
      if (!stat.isFile()) {
        throw new ConfigError(
          `Unsafe asset "${rawPath}" for ${fieldLabel}: target must be a regular image file.`,
          {
            code: 'unsafe-asset',
            key: field,
            path: diagFile,
            file: diagFile,
            line,
            column,
            target: rawPath,
            hint: `Point ${fieldLabel} to a regular image file rather than a directory or special file.`,
          },
        );
      }
    } else if (!stat.isDirectory()) {
      throw new ConfigError(
        `Missing asset "${rawPath}" for ${fieldLabel}: "${currentSegments.join('/')}" is not a directory.`,
        {
          code: 'missing-asset',
          key: field,
          path: diagFile,
          file: diagFile,
          line,
          column,
          target: rawPath,
          hint: `Check the path in ${fieldLabel}.`,
        },
      );
    }
  }

  const finalAbsPath = path.join(docsRoot, ...currentSegments);
  const realFinal = realpathSync(finalAbsPath);
  const relFromDocs = path.relative(docsRoot, realFinal);
  if (
    !relFromDocs ||
    relFromDocs === '.' ||
    relFromDocs.startsWith('..') ||
    path.isAbsolute(relFromDocs)
  ) {
    throw new ConfigError(
      `Unsafe asset "${rawPath}" for ${fieldLabel}: resolved file escapes the docs directory.`,
      {
        code: 'unsafe-asset',
        key: field,
        path: diagFile,
        file: diagFile,
        line,
        column,
        target: rawPath,
        hint: 'Keep local assets inside your docs directory.',
      },
    );
  }

  return relFromDocs.split(path.sep).join('/');
}

function safeDocsRelativePath(rawPath, entryPath) {
  const res = computeDocsRelativeAssetPath(rawPath, entryPath);
  return res.ok ? res.docsRelativePath : null;
}

/**
 * Pure, synchronous metadata inheritance resolver.
 * Never performs filesystem I/O and never injects inherited values into `authored`.
 *
 * @param {ReturnType<typeof validateConfig>} config
 * @param {string} folder
 * @param {Record<string, unknown>} authoredMetadata
 * @param {{ entryPath?: string | null, registry?: ReadonlyMap<string, object> }} [options]
 */
export function resolveEntryMetadata(
  config,
  folder,
  authoredMetadata,
  { entryPath = null, registry = DEFAULT_METADATA_REGISTRY } = {},
) {
  const defaultsLayer = config?.defaults ?? {};
  const typeLayer = config?.contentTypes?.[folder] ?? {};

  // Build clean sparse authored object containing ONLY explicitly authored registered leaves.
  const authored = {};
  for (const field of registry.values()) {
    const { found, value } = getNestedLeaf(authoredMetadata, field.path);
    if (!found || value === undefined) continue;
    setNestedLeaf(authored, field.path, Array.isArray(value) ? [...value] : value);
  }

  const entryTitle = authored.title;
  const inherited = {};
  const inheritedProvenance = {};
  const effective = {
    title: entryTitle,
    order: hasOwn(authored, 'order') ? authored.order : 0,
    status: hasOwn(authored, 'status') ? authored.status : 'publish',
  };
  if (hasOwn(authored, 'parent')) {
    effective.parent = authored.parent;
  }
  const provenance = {};

  for (const field of registry.values()) {
    // Native identity/editorial fields handled above (except featuredImage which also records provenance)
    if (field.path === 'title' || field.path === 'order' || field.path === 'status' || field.path === 'parent') {
      continue;
    }

    // 1. Compute inherited value (before entry overrides) for non-native/inheritable fields
    let hasInherited = false;
    let inheritedValue;
    let inheritedSource;

    if (field.scopes.includes('contentTypes')) {
      const fromType = getNestedLeaf(typeLayer, field.path);
      if (fromType.found && fromType.value !== undefined) {
        hasInherited = true;
        inheritedValue = Array.isArray(fromType.value) ? [...fromType.value] : fromType.value;
        inheritedSource = 'contentTypes';
      }
    }
    if (!hasInherited && field.scopes.includes('defaults')) {
      const fromDefaults = getNestedLeaf(defaultsLayer, field.path);
      if (fromDefaults.found && fromDefaults.value !== undefined) {
        hasInherited = true;
        inheritedValue = Array.isArray(fromDefaults.value) ? [...fromDefaults.value] : fromDefaults.value;
        inheritedSource = 'defaults';
      }
    }
    if (!hasInherited) {
      if (field.fallback === 'title' && entryTitle !== undefined) {
        hasInherited = true;
        inheritedValue = entryTitle;
        inheritedSource = 'builtin';
      } else if (field.fallback === 'posts') {
        hasInherited = true;
        inheritedValue = folder === 'posts';
        inheritedSource = 'builtin';
      } else if (field.defaultValue !== undefined) {
        hasInherited = true;
        inheritedValue = Array.isArray(field.defaultValue) ? [...field.defaultValue] : field.defaultValue;
        inheritedSource = 'builtin';
      }
    }

    if (hasInherited) {
      setNestedLeaf(
        inherited,
        field.path,
        Array.isArray(inheritedValue) ? [...inheritedValue] : inheritedValue,
      );
      inheritedProvenance[field.path] = inheritedSource;
    }

    // 2. Apply explicit entry override onto effective
    const fromEntry = getNestedLeaf(authored, field.path);
    if (fromEntry.found && fromEntry.value !== undefined) {
      setNestedLeaf(
        effective,
        field.path,
        Array.isArray(fromEntry.value) ? [...fromEntry.value] : fromEntry.value,
      );
      provenance[field.path] = 'entry';
    } else if (hasInherited) {
      setNestedLeaf(
        effective,
        field.path,
        Array.isArray(inheritedValue) ? [...inheritedValue] : inheritedValue,
      );
      provenance[field.path] = inheritedSource;
    }
  }

  // 3. Resolve socialImage precedence:
  //    entry seo.image -> entry featuredImage -> contentTypes[folder].seo.image -> defaults.seo.image
  let socialImage = null;
  const entrySeoImage = getNestedLeaf(authored, 'seo.image');
  const entryFeaturedImage = getNestedLeaf(authored, 'featuredImage');
  const typeSeoImage = getNestedLeaf(typeLayer, 'seo.image');
  const defaultsSeoImage = getNestedLeaf(defaultsLayer, 'seo.image');

  if (entrySeoImage.found && typeof entrySeoImage.value === 'string') {
    socialImage = {
      field: 'seo.image',
      source: 'entry',
      rawPath: entrySeoImage.value,
      docsRelativePath: entryPath ? safeDocsRelativePath(entrySeoImage.value, entryPath) : null,
    };
  } else if (entryFeaturedImage.found && typeof entryFeaturedImage.value === 'string') {
    socialImage = {
      field: 'featuredImage',
      source: 'entry',
      rawPath: entryFeaturedImage.value,
      docsRelativePath: entryPath ? safeDocsRelativePath(entryFeaturedImage.value, entryPath) : null,
    };
  } else if (typeSeoImage.found && typeof typeSeoImage.value === 'string') {
    socialImage = {
      field: 'seo.image',
      source: 'contentTypes',
      rawPath: typeSeoImage.value,
      docsRelativePath: safeDocsRelativePath(typeSeoImage.value, null),
    };
  } else if (defaultsSeoImage.found && typeof defaultsSeoImage.value === 'string') {
    socialImage = {
      field: 'seo.image',
      source: 'defaults',
      rawPath: defaultsSeoImage.value,
      docsRelativePath: safeDocsRelativePath(defaultsSeoImage.value, null),
    };
  }

  return {
    authored,
    effective,
    inherited,
    provenance,
    socialImage,
  };
}
