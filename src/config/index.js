import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync, linkSync, lstatSync, readFileSync, readlinkSync,
  realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  DEFAULT_TITLE_PATTERN,
  formatTitlePattern,
  validatePermalinkPattern,
  validateTitlePattern,
} from '../content/patterns.js';
import {
  computeDocsRelativeAssetPath, CONTROL_CHAR_RE, createDiagnostic, DEFAULT_METADATA_REGISTRY,
  getNestedLeaf, hasOwn, isPlainObject, setNestedLeaf, SLUG_RE, sortDiagnostics,
  validateLocalImagePathSyntax, validateSeoText,
} from '../content/registry.js';
import { JsonParseError, parseStrictJsonWithLocations } from './json.js';

export { sortDiagnostics };

export const CONFIG_FILENAME = 'gutendocs.json';
export const STATIC_DIR_NAME = 'static';
export const DEFAULT_PATHS = Object.freeze({
  docs: 'docs', plugins: 'plugins', themes: 'themes', blocks: 'blocks', output: 'dist',
});
export const RESERVED_STATIC_FILENAMES = new Set([
  'index.html', '404.html', 'sitemap.xml', 'robots.txt', 'feed.xml', 'assets', 'pagefind',
]);
export const ALLOWED_TOP_LEVEL_KEYS = Object.freeze([
  'version', 'siteTitle', 'siteTagline', 'logo', 'siteUrl', 'wordpress', 'theme', 'paths', 'staticFiles',
  'postTypes', 'defaults', 'sitemap', 'robots',
]);
export const ALLOWED_PATH_KEYS = Object.freeze(['docs', 'plugins', 'themes', 'blocks', 'output']);
export const INPUT_PATH_KEYS = Object.freeze(['docs', 'plugins', 'themes', 'blocks']);
export const BUILTIN_POST_TYPES = Object.freeze({
  pages: Object.freeze({ folder: 'pages', type: 'page', label: 'Pages', hierarchical: true, builtin: true, public: true }),
  posts: Object.freeze({ folder: 'posts', type: 'post', label: 'Posts', hierarchical: false, builtin: true, public: true }),
  patterns: Object.freeze({ folder: 'patterns', type: 'wp_block', label: 'Patterns', hierarchical: false, builtin: true, public: false }),
});
export const RESERVED_FOLDER_SLUGS = new Set(['page', 'post', 'pattern']);
export const RESERVED_WP_POST_TYPES = new Set([
  'post', 'posts', 'page', 'pages', 'attachment', 'revision', 'nav_menu_item',
  'custom_css', 'customize_changeset', 'oembed_cache', 'user_request', 'wp_block',
  'wp_template', 'wp_template_part', 'wp_global_styles', 'wp_navigation',
  'wp_font_family', 'wp_font_face',
]);

const DEFAULT_ROBOTS_RULES = Object.freeze(['User-agent: *', 'Allow: /']);
const ENTRY_ONLY_FIELDS = new Set(['title', 'navTitle', 'order', 'status', 'featuredImage', 'aliases']);
const ALLOWED_SEO_LAYER_KEYS = new Set(['description', 'noindex', 'image']);
const ALLOWED_LAYER_KEYS = new Set(['seo', 'feed']);

const WP_TYPE_RE = /^[a-z0-9][a-z0-9_-]{0,19}$/;
const EXACT_WP_VERSION_RE = /^\d+\.\d+(?:\.\d+)?$/;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:/;
const UNC_OR_ROOT_RE = /^(?:[\\/]|\\\\)/;
const SITEMAP_DIRECTIVE_RE = /^\s*sitemap\s*:/i;
const STATIC_FILENAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?$/;

const FORBIDDEN_ARTIFACT_FILENAMES = new Set([
  'llms.txt', 'llms-full.txt', '.env', 'bridge-config.json', 'blueprint.json', 'id_rsa', 'id_ed25519', 'id_ecdsa',
]);
const FORBIDDEN_ARTIFACT_EXTS = new Set(['.md', '.php', '.pem', '.key', '.p12', '.pfx']);
const WINDOWS_RESERVED_DEVICE_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);
const LOOPBACK_HOSTS = new Set([
  'localhost', '0.0.0.0', '::1', '::', '0:0:0:0:0:0:0:1', '0:0:0:0:0:0:0:0', '::ffff:0.0.0.0', '::ffff:0:0',
]);

const configLocationsMap = new WeakMap();
const cloneLeaf = (value) => (Array.isArray(value) ? [...value] : value);

export function deriveTitle(targetDir) {
  const base = path.basename(path.resolve(targetDir));
  if (!base || base === '.' || base === '/') return 'Docs';
  const cleaned = base.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'Docs';
  return cleaned.split(' ').map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
}

export function findForbiddenArtifactReason(relPosix, basename = path.posix.basename(relPosix)) {
  const lowerBase = basename.toLowerCase();
  const segments = String(relPosix || '').replace(/\\/g, '/').split('/').filter(Boolean);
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

export class ConfigError extends Error {
  constructor(
    message,
    {
      stage = 'config', code = 'config-invalid', severity = 'error',
      key = null, path: filePath = null, file = filePath, line = 1, column = 1,
      target = null, hint = null, fix = hint, diagnostics = null,
    } = {},
  ) {
    super(message);
    this.name = 'ConfigError';
    this.stage = stage;
    this.key = key;
    this.path = filePath ?? file;
    this.hint = hint ?? fix;
    const diagList = Array.isArray(diagnostics) && diagnostics.length > 0
      ? sortDiagnostics(diagnostics)
      : [createDiagnostic({
          code, severity, file: file ?? filePath ?? CONFIG_FILENAME,
          line, column, key, target, message, fix: fix ?? hint,
        })];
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
  let cursor = key;
  while (cursor) {
    if (locations.has(cursor)) return locations.get(cursor);
    const next = cursor.replace(/(?:\.[^.[\]]+|\[\d+\])$/, '');
    if (next === cursor) break;
    cursor = next;
  }
  return { line: 1, column: 1 };
}

function failAt(locations, key, configPath, message, opts = {}) {
  const loc = lookupLoc(locations, key);
  throw new ConfigError(message, {
    code: 'config-invalid', key, path: configPath, line: loc.line, column: loc.column, ...opts,
  });
}

function assertAllowedKeys(obj, allowed, prefix, configPath, locations, hint, code = 'config-invalid') {
  for (const prop of Object.keys(obj)) {
    if (!allowed.includes(prop)) {
      const fullKey = prefix ? `${prefix}.${prop}` : prop;
      const message = prefix
        ? `Unknown key "${fullKey}" in ${CONFIG_FILENAME}.`
        : `Unknown configuration key "${prop}" in ${CONFIG_FILENAME}.`;
      failAt(locations, fullKey, configPath, message, { code, hint });
    }
  }
}

function isLoopbackOrUnspecifiedHost(hostname) {
  const bare = hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  return LOOPBACK_HOSTS.has(bare)
    || bare.endsWith('.localhost')
    || /^127\./.test(bare)
    || /^::ffff:(?:127\.|7f[0-9a-f]{2}:)/i.test(bare);
}

function validateRawUrlPath(rawPath, { rejectDotfiles = false } = {}) {
  if (rawPath.includes('\\')) return 'Backslashes are not allowed in URL paths.';
  if (/%00|%2f|%5c/i.test(rawPath)) {
    return 'Encoded path separators or null bytes (%00 / %2F / %5C) are not allowed in URL paths.';
  }
  if (/%(?![0-9a-fA-F]{2})/.test(rawPath)) return 'Malformed percent-encoding in URL path.';
  for (const seg of rawPath.split('/')) {
    if (seg === '.' || seg === '..') return 'Dot segments ("." or "..") are not allowed in URL paths.';
    let decoded;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return 'Malformed percent-encoding in URL path.';
    }
    if (decoded.includes('\\') || decoded.includes('\0')) {
      return 'Encoded backslashes or null bytes are not allowed in URL paths.';
    }
    if (decoded === '.' || decoded === '..') {
      return 'Encoded dot segments ("." or "..") are not allowed in URL paths.';
    }
    if (rejectDotfiles && (seg.startsWith('.') || decoded.startsWith('.'))) {
      return 'Hidden dotfile segments are not allowed in URL paths.';
    }
  }
  return null;
}

export function normalizeSiteUrl(value) {
  const failUrl = (message, hint) => {
    throw new ConfigError(message, {
      key: 'siteUrl', target: typeof value === 'string' ? value : String(value), hint,
    });
  };

  if (typeof value !== 'string' || value.trim().length === 0) {
    failUrl(
      'Invalid "siteUrl": expected a nonblank absolute http(s) URL string.',
      'Set "siteUrl" to an absolute deployment URL such as "https://example.org/" or "https://example.org/manual/".',
    );
  }
  if (value !== value.trim() || CONTROL_CHAR_RE.test(value)) {
    failUrl(
      `Invalid "siteUrl" ("${value}"): must not contain leading/trailing whitespace or control characters.`,
      'Use a clean absolute URL such as "https://example.org/".',
    );
  }
  if (value.includes('\\')) {
    failUrl(`Invalid "siteUrl" ("${value}"): backslashes are not allowed.`, 'Use forward slashes ("/") in "siteUrl".');
  }
  if (value.includes('?') || value.includes('#')) {
    failUrl(
      `Invalid "siteUrl" ("${value}"): query strings and fragments are not allowed.`,
      'Remove any "?" query string or "#" fragment from "siteUrl".',
    );
  }

  const head = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#\\]*)(.*)$/.exec(value);
  if (!head) {
    failUrl(
      `Invalid "siteUrl" ("${value}"): expected an absolute http(s) URL.`,
      'Include the scheme and host, e.g. "https://example.org/".',
    );
  }
  const [, rawScheme, rawAuthority, rawPath] = head;
  if (rawScheme.toLowerCase() !== 'http' && rawScheme.toLowerCase() !== 'https') {
    failUrl(
      `Invalid "siteUrl" ("${value}"): only http: and https: URLs are allowed.`,
      'Use an "https://" or "http://" URL for "siteUrl".',
    );
  }
  if (rawAuthority.includes('@')) {
    failUrl(`Invalid "siteUrl" ("${value}"): credentials are not allowed in siteUrl.`, 'Remove username and password from "siteUrl".');
  }
  if (rawPath.includes('//')) {
    failUrl(
      `Invalid "siteUrl" ("${value}"): path must not contain empty segments ("//").`,
      'Remove duplicate slashes from the "siteUrl" path.',
    );
  }
  const pathIssue = validateRawUrlPath(rawPath);
  if (pathIssue) failUrl(`Invalid "siteUrl" ("${value}"): ${pathIssue}`, 'Use a clean normalized base path in "siteUrl".');

  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    failUrl(
      `Invalid "siteUrl" ("${value}"): could not be parsed as a valid URL.`,
      'Provide a valid absolute URL such as "https://example.org/".',
    );
  }
  if (parsed.username || parsed.password) {
    failUrl(`Invalid "siteUrl" ("${value}"): credentials are not allowed.`, 'Remove credentials from "siteUrl".');
  }
  if (!parsed.hostname || isLoopbackOrUnspecifiedHost(parsed.hostname)) {
    failUrl(
      `Invalid "siteUrl" ("${value}"): loopback and unspecified hosts are not allowed.`,
      'Set "siteUrl" to your public deployment host (omit "siteUrl" for local-only builds).',
    );
  }
  return `${parsed.origin}${parsed.pathname.endsWith('/') ? parsed.pathname : `${parsed.pathname}/`}`;
}

export function getSiteUrlBasePath(configOrUrl) {
  if (configOrUrl == null) return '/';
  if (typeof configOrUrl === 'object') {
    return configOrUrl.siteUrl == null ? '/' : getSiteUrlBasePath(configOrUrl.siteUrl);
  }
  if (typeof configOrUrl !== 'string') {
    throw new ConfigError(`Invalid "siteUrl" ("${String(configOrUrl)}"): expected a URL or "/" path prefix.`, {
      key: 'siteUrl', target: String(configOrUrl),
    });
  }
  if (configOrUrl === '' || configOrUrl === '/') return '/';
  if (configOrUrl.startsWith('/')) {
    const hasInvalidChars = configOrUrl !== configOrUrl.trim()
      || CONTROL_CHAR_RE.test(configOrUrl)
      || configOrUrl.includes('?')
      || configOrUrl.includes('#')
      || configOrUrl.includes('//');
    const issue = hasInvalidChars
      ? 'must not contain whitespace, control chars, query/fragment, or empty segments.'
      : validateRawUrlPath(configOrUrl, { rejectDotfiles: true });
    if (issue) {
      throw new ConfigError(`Invalid siteUrl path prefix "${configOrUrl}": ${issue}`, {
        key: 'siteUrl', target: configOrUrl,
      });
    }
    return configOrUrl.endsWith('/') ? configOrUrl : `${configOrUrl}/`;
  }
  return new URL(normalizeSiteUrl(configOrUrl)).pathname;
}

export function joinSiteUrl(siteUrl, route) {
  if (siteUrl == null) return null;
  if (typeof route !== 'string') throw new TypeError('joinSiteUrl requires a string route.');
  const base = normalizeSiteUrl(siteUrl);
  return route === '' || route === '/' ? base : `${base}${route.replace(/^\/+/, '')}`;
}

export function stripSiteUrlPrefix(siteUrl, url) {
  if (siteUrl == null || typeof url !== 'string' || url.length === 0) return null;
  const base = new URL(normalizeSiteUrl(siteUrl));
  const head = /^(https?):\/\/([^/?#\\]*)(.*)$/i.exec(url);
  if (!head || !head[2] || head[2].includes('@')) return null;

  let origin;
  try {
    const parsedOrigin = new URL(`${head[1]}://${head[2]}/`);
    if (parsedOrigin.username || parsedOrigin.password) return null;
    origin = parsedOrigin.origin;
  } catch {
    return null;
  }
  if (origin !== base.origin) return null;

  let rawPath = head[3];
  const hashIdx = rawPath.indexOf('#');
  const rawHash = hashIdx >= 0 ? rawPath.slice(hashIdx) : '';
  if (hashIdx >= 0) rawPath = rawPath.slice(0, hashIdx);
  const queryIdx = rawPath.indexOf('?');
  const rawSearch = queryIdx >= 0 ? rawPath.slice(queryIdx) : '';
  if (queryIdx >= 0) rawPath = rawPath.slice(0, queryIdx);

  const pathIssue = validateRawUrlPath(rawPath);
  if (pathIssue) {
    throw Object.assign(new Error(`Invalid URL "${url}": ${pathIssue}`), { code: 'url.invalid', target: url });
  }

  const normPath = rawPath === '' ? '/' : rawPath;
  const basePath = base.pathname;
  let stripped;
  if (basePath === '/') stripped = normPath;
  else if (normPath === basePath.slice(0, -1)) stripped = '/';
  else if (normPath.startsWith(basePath)) stripped = `/${normPath.slice(basePath.length)}`;
  else return null;
  return `${stripped}${rawSearch}${rawHash}`;
}

export function isValidExactWordPressVersion(value) {
  return typeof value === 'string' && EXACT_WP_VERSION_RE.test(value);
}

function resolveRealPathInspectingSymlinks(baseDir, relSegments, key, rawValue, configPath, locations) {
  let current = path.resolve(baseDir);
  const queue = [...relSegments];
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift();
    if (!seg || seg === '.') continue;
    const candidate = path.resolve(current, seg);
    const stat = lstatSync(candidate, { throwIfNoEntry: false });
    if (!stat) {
      current = candidate;
      continue;
    }
    if (stat.isSymbolicLink()) {
      hops += 1;
      if (hops > 40) {
        failAt(
          locations, `paths.${key}`, configPath,
          `Invalid paths.${key} ("${rawValue}"): too many symbolic link levels (possible loop).`,
          { code: 'paths-invalid', target: rawValue, hint: `Point paths.${key} to a real directory inside the project root.` },
        );
      }
      const target = path.resolve(path.dirname(candidate), readlinkSync(candidate));
      const rootPrefix = path.parse(target).root;
      current = rootPrefix;
      queue.unshift(...target.slice(rootPrefix.length).split(path.sep).filter(Boolean));
    } else {
      current = candidate;
    }
  }
  return current;
}

function resolveRealPathWithMissingLeaves(targetAbsPath) {
  const missing = [];
  let cursor = path.resolve(targetAbsPath);
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    missing.unshift(path.basename(cursor));
    cursor = parent;
  }
  const realBase = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return missing.length > 0 ? path.join(realBase, ...missing) : realBase;
}

const normLower = (filePath) => path.resolve(filePath).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const overlaps = (a, b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
const isSameOrAncestor = (candidate, descendant) => candidate === descendant || descendant.startsWith(`${candidate}/`);

function isDarwinSystemAlias(absPath) {
  if (process.platform !== 'darwin' || (absPath !== '/tmp' && absPath !== '/var' && absPath !== '/etc')) return false;
  try {
    return realpathSync(absPath) === `/private${absPath}`;
  } catch {
    return false;
  }
}

export function validateOutputDestination(
  rawValue,
  {
    projectRoot,
    paths: pathsMap = null,
    key = 'paths.output',
    configPath = CONFIG_FILENAME,
    locations = null,
    alternateOutputs = [],
    env = process.env,
  } = {},
) {
  const failOut = (message, hint, target = rawValue) => {
    failAt(locations, key, configPath, message, {
      code: 'paths-invalid', ...(target !== undefined ? { target } : {}), hint,
    });
  };

  if (typeof rawValue !== 'string' || !rawValue.trim()) {
    failOut(
      `Invalid ${key}: expected a nonblank output directory path.`,
      `Set ${key} to a dedicated folder such as "dist" or "../site".`,
      undefined,
    );
  }
  if (rawValue !== rawValue.trim() || CONTROL_CHAR_RE.test(rawValue)) {
    failOut(
      `Invalid ${key} ("${rawValue}"): path must not contain leading/trailing whitespace or control characters.`,
      'Use a clean folder path such as "dist" or "../site".',
    );
  }
  const hasBadPlatformSyntax = process.platform !== 'win32'
    ? WINDOWS_DRIVE_RE.test(rawValue) || rawValue.includes('\\') || rawValue.startsWith('//')
    : rawValue.startsWith('\\\\') || rawValue.startsWith('//');
  if (hasBadPlatformSyntax) {
    failOut(
      `Invalid ${key} ("${rawValue}"): non-native drive, UNC, or backslash paths are not allowed.`,
      'Use a relative path (like "dist" or "../site") or a native absolute path.',
    );
  }

  const absRoot = path.resolve(projectRoot);
  const realProjectRoot = existsSync(absRoot) ? realpathSync(absRoot) : absRoot;
  const resolvedTarget = path.resolve(realProjectRoot, rawValue);
  const parsedRoot = path.parse(resolvedTarget).root;
  const components = resolvedTarget.slice(parsedRoot.length).split(path.sep).filter(Boolean);

  for (const comp of components) {
    const lowerComp = comp.toLowerCase();
    if (lowerComp === '.git' || lowerComp === '.gutendocs') {
      failOut(
        `Invalid ${key} ("${rawValue}"): path must not contain reserved "${comp}" directory.`,
        'Choose an output directory outside ".git/" and ".gutendocs/".',
      );
    }
  }

  // Inspect existing path components with lstat (including dangling symlinks) and track deepest existing ancestor.
  let cursor = parsedRoot;
  let deepestExisting = parsedRoot;
  let firstMissingIdx = components.length;
  for (let i = 0; i < components.length; i += 1) {
    cursor = path.join(cursor, components[i]);
    const st = lstatSync(cursor, { throwIfNoEntry: false });
    if (!st) {
      firstMissingIdx = i;
      break;
    }
    if (st.isSymbolicLink()) {
      if (i < components.length - 1 && isDarwinSystemAlias(cursor)) {
        deepestExisting = cursor;
        continue;
      }
      failOut(
        `Invalid ${key} ("${rawValue}"): symbolic links are not allowed in output path ("${cursor}").`,
        'Point output directly to a real directory without symbolic link components.',
      );
    }
    if (!st.isDirectory()) {
      failOut(
        `Invalid ${key} ("${rawValue}"): existing path "${cursor}" is not a directory.`,
        'Choose an empty folder or remove the conflicting file before building.',
      );
    }
    deepestExisting = cursor;
  }

  const realBase = existsSync(deepestExisting) ? realpathSync(deepestExisting) : deepestExisting;
  const canonicalTarget = firstMissingIdx < components.length
    ? path.join(realBase, ...components.slice(firstMissingIdx))
    : realBase;

  if (components.length === 0 || path.parse(canonicalTarget).root === canonicalTarget) {
    failOut(
      `Invalid ${key} ("${rawValue}"): refusing to write output to filesystem root "${canonicalTarget}".`,
      'Choose a dedicated subdirectory for static build output.',
    );
  }

  const targetLower = normLower(canonicalTarget);
  if (isSameOrAncestor(targetLower, normLower(realProjectRoot))) {
    failOut(
      `Invalid ${key} ("${rawValue}"): output path must not be the project root or one of its ancestors.`,
      'Choose a dedicated subdirectory inside or beside the project (such as "dist" or "../site").',
    );
  }

  const rawHome = env?.HOME || env?.USERPROFILE || os.homedir();
  if (typeof rawHome === 'string' && rawHome.trim()) {
    const canonicalHome = resolveRealPathWithMissingLeaves(path.resolve(rawHome.trim()));
    if (isSameOrAncestor(targetLower, normLower(canonicalHome))) {
      failOut(
        `Invalid ${key} ("${rawValue}"): refusing to write output to the home directory or one of its ancestors.`,
        'Choose a dedicated subdirectory for static build output.',
      );
    }
  }

  const protectedDirs = [
    ...['.git', '.gutendocs'].map((name) => [`reserved directory "${name}/"`, path.join(realProjectRoot, name), `Choose a directory outside "${name}/".`]),
    ...INPUT_PATH_KEYS.map((k) => [`paths.${k}`, path.resolve(realProjectRoot, pathsMap?.[k] ?? DEFAULT_PATHS[k]), 'Keep build output disjoint from all project input directories (docs, plugins, themes, blocks, static).']),
    [STATIC_DIR_NAME, path.join(realProjectRoot, STATIC_DIR_NAME), 'Keep build output disjoint from all project input directories (docs, plugins, themes, blocks, static).'],
  ];
  for (const [label, rawDir, hint] of protectedDirs) {
    const canonicalDir = resolveRealPathWithMissingLeaves(rawDir);
    if (overlaps(targetLower, normLower(rawDir)) || overlaps(targetLower, normLower(canonicalDir))) {
      failOut(`Invalid ${key} ("${rawValue}"): output directory overlaps with ${label}.`, hint);
    }
  }

  for (const altRaw of alternateOutputs) {
    if (!altRaw || typeof altRaw !== 'string') continue;
    const altLower = normLower(resolveRealPathWithMissingLeaves(path.resolve(realProjectRoot, altRaw)));
    if (targetLower !== altLower && overlaps(targetLower, altLower)) {
      failOut(
        `Invalid ${key} ("${rawValue}"): output directory must not nest inside or enclose another output destination ("${altRaw}").`,
        'Choose a separate dedicated folder that does not overlap the configured output directory.',
      );
    }
  }

  const relFromRoot = path.relative(realProjectRoot, canonicalTarget);
  const isInsideRoot = Boolean(relFromRoot) && !relFromRoot.startsWith('..') && !path.isAbsolute(relFromRoot);
  const displayPath = !isInsideRoot && path.isAbsolute(rawValue)
    ? canonicalTarget
    : relFromRoot.split(path.sep).join('/');

  return { absPath: canonicalTarget, displayPath };
}

export function resolveBuildOutputConfig(config, rawOutput = undefined, { env = process.env } = {}) {
  if (!config?.projectRoot || !config?.paths) {
    throw new ConfigError('resolveBuildOutputConfig requires a validated project config.');
  }
  if (rawOutput === undefined) {
    validateOutputDestination(config.paths.output, {
      projectRoot: config.projectRoot, paths: config.paths, key: 'paths.output', configPath: config.configPath, env,
    });
    return config;
  }

  const { absPath, displayPath } = validateOutputDestination(rawOutput, {
    projectRoot: config.projectRoot,
    paths: config.paths,
    key: '--output',
    configPath: config.configPath,
    alternateOutputs: [config.paths.output, path.join(config.projectRoot, DEFAULT_PATHS.output)],
    env,
  });

  return {
    ...config,
    paths: { ...config.paths, output: absPath },
    relativePaths: { ...config.relativePaths, output: displayPath },
  };
}

function validateRelativePathString(key, rawValue, configPath, locations) {
  const fullKey = `paths.${key}`;
  const failPath = (message, hint, withTarget = true) => {
    failAt(locations, fullKey, configPath, message, {
      code: 'paths-invalid', ...(withTarget ? { target: rawValue } : {}), hint,
    });
  };

  if (typeof rawValue !== 'string' || rawValue.trim().length === 0) {
    failPath(
      `Invalid ${fullKey}: expected a nonblank relative directory path.`,
      `Set "${key}" to a relative path inside the project root, such as "${DEFAULT_PATHS[key]}".`,
      false,
    );
  }
  if (rawValue !== rawValue.trim() || rawValue.includes('\0')) {
    failPath(
      `Invalid ${fullKey} ("${rawValue}"): path must not contain leading/trailing whitespace or null bytes.`,
      `Use a clean relative path such as "${DEFAULT_PATHS[key]}".`,
    );
  }
  if (WINDOWS_DRIVE_RE.test(rawValue) || UNC_OR_ROOT_RE.test(rawValue) || path.isAbsolute(rawValue)) {
    failPath(
      `Invalid ${fullKey} ("${rawValue}"): absolute, drive-qualified, and UNC paths are not allowed.`,
      `Use a relative directory path inside the project root, such as "${DEFAULT_PATHS[key]}".`,
    );
  }
  if (rawValue.includes('\\')) {
    failPath(
      `Invalid ${fullKey} ("${rawValue}"): use forward slashes ("/") for portable relative paths.`,
      `Replace backslashes with "/" in ${fullKey}.`,
    );
  }

  const rawSegments = rawValue.split('/');
  const clean = [];
  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i];
    if (seg === '') {
      if (i === rawSegments.length - 1) continue;
      failPath(`Invalid ${fullKey} ("${rawValue}"): path must not contain empty segments.`, `Remove duplicate slashes from ${fullKey}.`);
    }
    if (seg === '..') {
      failPath(`Invalid ${fullKey} ("${rawValue}"): path traversal ("..") is not allowed.`, 'Choose a directory inside the project root without ".." segments.');
    }
    if (seg !== '.') clean.push(seg);
  }

  if (clean.length === 0) {
    failPath(
      `Invalid ${fullKey} ("${rawValue}"): path must not resolve to the project root itself.`,
      `Choose a subdirectory such as "${DEFAULT_PATHS[key]}".`,
    );
  }
  return clean.join('/');
}

export function resolveProjectPaths(rawPaths, projectRoot, configPath = path.join(projectRoot, CONFIG_FILENAME), locations = null) {
  const absRoot = path.resolve(projectRoot);
  const realProjectRoot = existsSync(absRoot) ? realpathSync(absRoot) : absRoot;
  const allowedHint = `Allowed keys in "paths": ${ALLOWED_PATH_KEYS.join(', ')}.`;
  const fail = (key, message, opts) => failAt(locations, key, configPath, message, { code: 'paths-invalid', ...opts });

  if (rawPaths !== undefined && !isPlainObject(rawPaths)) {
    fail('paths', 'Invalid "paths": expected an object mapping path keys to relative directories.', { hint: allowedHint });
  }
  if (rawPaths) assertAllowedKeys(rawPaths, ALLOWED_PATH_KEYS, 'paths', configPath, locations, allowedHint, 'paths-invalid');

  const relative = {};
  const absolute = {};
  for (const key of INPUT_PATH_KEYS) {
    const rawValue = rawPaths && hasOwn(rawPaths, key) ? rawPaths[key] : DEFAULT_PATHS[key];
    const rel = validateRelativePathString(key, rawValue, configPath, locations);
    const realPath = resolveRealPathInspectingSymlinks(realProjectRoot, rel.split('/'), key, rawValue, configPath, locations);
    const relFromRoot = path.relative(realProjectRoot, realPath);
    if (!relFromRoot || relFromRoot === '.' || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
      fail(`paths.${key}`, `Invalid paths.${key} ("${rawValue}"): resolved path escapes the project root via symlink or parent.`, {
        target: rawValue, hint: `Point paths.${key} to a directory whose ancestors stay inside the project root.`,
      });
    }

    for (const reservedDir of ['.git', '.gutendocs']) {
      const reservedReal = resolveRealPathWithMissingLeaves(path.join(realProjectRoot, reservedDir));
      if (overlaps(rel.toLowerCase(), reservedDir) || overlaps(normLower(realPath), normLower(reservedReal))) {
        fail(`paths.${key}`, `Invalid paths.${key} ("${rawValue}"): path must not overlap with reserved directory "${reservedDir}/".`, {
          target: rawValue, hint: `Choose a directory outside "${reservedDir}/".`,
        });
      }
    }
    relative[key] = rel;
    absolute[key] = realPath;
  }

  for (let i = 0; i < INPUT_PATH_KEYS.length; i += 1) {
    for (let j = i + 1; j < INPUT_PATH_KEYS.length; j += 1) {
      const a = INPUT_PATH_KEYS[i];
      const b = INPUT_PATH_KEYS[j];
      if (relative[a].toLowerCase() === relative[b].toLowerCase() || normLower(absolute[a]) === normLower(absolute[b])) {
        fail(`paths.${b}`, `Path collision between paths.${a} ("${relative[a]}") and paths.${b} ("${relative[b]}").`, {
          target: relative[b], hint: `Assign distinct directories to paths.${a} and paths.${b}.`,
        });
      }
    }
  }

  const rawOutput = rawPaths && hasOwn(rawPaths, 'output') ? rawPaths.output : DEFAULT_PATHS.output;
  const resolvedOut = validateOutputDestination(rawOutput, {
    projectRoot: realProjectRoot,
    paths: absolute,
    key: 'paths.output',
    configPath,
    locations,
  });
  relative.output = resolvedOut.displayPath;
  absolute.output = resolvedOut.absPath;

  return { relative, absolute, realProjectRoot };
}

function validateConfigLayer(rawLayer, scope, keyPrefix, configPath, locations) {
  const fail = (key, message, opts) => failAt(locations, key, configPath, message, opts);

  if (!isPlainObject(rawLayer)) {
    fail(keyPrefix, `Invalid "${keyPrefix}": expected an object.`, {
      hint: `Set "${keyPrefix}" to an object with optional "seo" and/or "feed" fields.`,
    });
  }

  const normalized = {};
  for (const key of Object.keys(rawLayer)) {
    const fullKey = `${keyPrefix}.${key}`;
    if (!ALLOWED_LAYER_KEYS.has(key)) {
      if (ENTRY_ONLY_FIELDS.has(key)) {
        fail(fullKey, `Field "${fullKey}" is only allowed in document frontmatter, not in "${scope}".`, {
          hint: `Move "${key}" to individual document frontmatter; "${scope}" supports only "seo" and "feed".`,
        });
      }
      fail(fullKey, `Unknown key "${fullKey}" in ${CONFIG_FILENAME}.`, { hint: `Allowed keys in "${keyPrefix}": seo, feed.` });
    }

    const rawVal = rawLayer[key];
    if (rawVal === undefined) continue;
    if (key === 'feed') {
      if (typeof rawVal !== 'boolean') {
        fail(fullKey, `Invalid "${fullKey}": expected a boolean (true or false).`, {
          hint: `Set "${fullKey}" to true or false, or omit it to inherit.`,
        });
      }
      normalized.feed = rawVal;
      continue;
    }

    if (!isPlainObject(rawVal)) {
      fail(fullKey, `Invalid "${fullKey}": expected an object.`, {
        hint: `Set "${fullKey}" to an object with optional description, noindex, and image keys.`,
      });
    }

    const seoOut = {};
    for (const seoKey of Object.keys(rawVal)) {
      const seoFullKey = `${fullKey}.${seoKey}`;
      if (seoKey === 'title') {
        fail(
          seoFullKey,
          `Field "${seoFullKey}" has been removed; configure page title templates with "titlePattern" under "postTypes".`,
          {
            hint: `Remove "${seoFullKey}" and set "postTypes.<folder>.titlePattern" in ${CONFIG_FILENAME} (or omit it to use "${DEFAULT_TITLE_PATTERN}").`,
          },
        );
      }
      if (!ALLOWED_SEO_LAYER_KEYS.has(seoKey)) {
        fail(seoFullKey, `Unknown key "${seoFullKey}" in ${CONFIG_FILENAME}.`, {
          hint: `Allowed keys in "${fullKey}": description, noindex, image.`,
        });
      }
      const seoVal = rawVal[seoKey];
      if (seoVal === undefined) continue;

      if (seoKey === 'description') {
        const check = validateSeoText(seoVal, seoFullKey, { disallowHtml: true });
        if (!check.ok) fail(seoFullKey, check.message, { hint: check.fix });
        seoOut.description = check.value;
      } else if (seoKey === 'noindex') {
        if (typeof seoVal !== 'boolean') {
          fail(seoFullKey, `Invalid "${seoFullKey}": expected a boolean (true or false).`, {
            hint: `Set "${seoFullKey}" to true or false, or omit it to inherit.`,
          });
        }
        seoOut.noindex = seoVal;
      } else {
        if (typeof seoVal !== 'string' || seoVal.trim().length === 0) {
          fail(seoFullKey, `Invalid "${seoFullKey}": expected a nonblank local image path.`, {
            hint: 'Provide a relative path to a local image file under your docs directory, such as "assets/social.jpg".',
          });
        }
        const check = computeDocsRelativeAssetPath(seoVal, null, seoFullKey);
        if (!check.ok) {
          fail(seoFullKey, check.message, {
            code: check.code === 'unsafe-asset' ? 'unsafe-asset' : 'config-invalid',
            target: seoVal,
            hint: check.fix,
          });
        }
        seoOut.image = seoVal;
      }
    }
    if (Object.keys(seoOut).length > 0) normalized.seo = seoOut;
  }
  return normalized;
}

export function validateStaticFilesList(rawStaticFiles, configPath = CONFIG_FILENAME, locations = null) {
  if (rawStaticFiles === undefined) return [];
  const fail = (key, message, opts) => failAt(locations, key, configPath, message, opts);

  if (!Array.isArray(rawStaticFiles)) {
    fail('staticFiles', 'Invalid "staticFiles": expected an array of flat file basenames under static/.', {
      hint: 'Set "staticFiles" to an array such as ["install.sh", "install.ps1"], or omit it.',
    });
  }

  const seenLower = new Set();
  const normalized = [];
  for (let i = 0; i < rawStaticFiles.length; i += 1) {
    const rawName = rawStaticFiles[i];
    const entryKey = `staticFiles[${i}]`;
    const target = typeof rawName === 'string' ? rawName : String(rawName);

    if (typeof rawName !== 'string' || rawName.trim().length === 0 || rawName !== rawName.trim() || CONTROL_CHAR_RE.test(rawName)) {
      fail(entryKey, `Invalid "${entryKey}": expected a nonblank portable filename without surrounding whitespace or control characters.`, {
        target, hint: 'Use a simple basename inside static/, such as "install.sh".',
      });
    }
    if (rawName.includes('/') || rawName.includes('\\') || WINDOWS_DRIVE_RE.test(rawName) || UNC_OR_ROOT_RE.test(rawName)) {
      fail(entryKey, `Invalid "${entryKey}" ("${rawName}"): path separators, drive-qualified names, and UNC/root paths are not allowed.`, {
        target, hint: 'List only flat file basenames located directly inside project-root static/.',
      });
    }
    if (rawName === '.' || rawName === '..' || rawName.startsWith('.')) {
      fail(entryKey, `Invalid "${entryKey}" ("${rawName}"): dotfiles and dot segments are not allowed in "staticFiles".`, {
        target, hint: 'Do not list hidden files or traversal segments in "staticFiles".',
      });
    }
    if (!STATIC_FILENAME_RE.test(rawName)) {
      fail(entryKey, `Invalid "${entryKey}" ("${rawName}"): expected a simple portable ASCII basename ([A-Za-z0-9._-], no spaces or trailing dot).`, {
        target, hint: 'Rename the file to a portable ASCII basename such as "install.sh".',
      });
    }

    const stemUpper = rawName.split('.')[0].toUpperCase();
    if (WINDOWS_RESERVED_DEVICE_NAMES.has(stemUpper)) {
      fail(entryKey, `Invalid "${entryKey}" ("${rawName}"): "${stemUpper}" is a reserved Windows device name.`, {
        target, hint: 'Choose a non-reserved filename for "staticFiles".',
      });
    }

    const lowerName = rawName.toLowerCase();
    if (RESERVED_STATIC_FILENAMES.has(lowerName)) {
      fail(entryKey, `Invalid "${entryKey}" ("${rawName}"): "${rawName}" is a reserved Gutendocs output name.`, {
        target, hint: 'Choose a filename that does not collide with reserved Gutendocs outputs.',
      });
    }

    const forbidden = findForbiddenArtifactReason(rawName, rawName);
    if (forbidden) {
      fail(entryKey, `Invalid "${entryKey}" ("${rawName}"): ${forbidden}.`, {
        target, hint: 'Remove forbidden artifacts from "staticFiles".',
      });
    }
    if (seenLower.has(lowerName)) {
      fail(entryKey, `Duplicate entry "${rawName}" in "staticFiles" (case-insensitive collision).`, {
        target, hint: 'Remove duplicate or case-conflicting names from "staticFiles".',
      });
    }
    seenLower.add(lowerName);
    normalized.push(rawName);
  }
  return normalized;
}

export function resolveContainedRegularFile(
  rootDir,
  relSegments,
  {
    baseSegments = [], label = 'asset', field = null, file = CONFIG_FILENAME, line = 1, column = 1,
    target = null, allowDirectory = false, checkForbidden = false,
    missingCode = 'missing-asset', unsafeCode = 'unsafe-asset', hint = null,
  } = {},
) {
  function failRes(code, message) {
    const resolvedTarget = target ?? (Array.isArray(relSegments) ? relSegments.join('/') : String(relSegments ?? ''));
    throw new ConfigError(message, {
      code, key: field, path: file, file, line, column, target: resolvedTarget, hint,
    });
  }

  if (!rootDir || typeof rootDir !== 'string' || !existsSync(rootDir)) {
    failRes(missingCode, `Missing ${label}: root directory does not exist.`);
  }

  const realRoot = realpathSync(rootDir);
  const segments = Array.isArray(relSegments)
    ? relSegments
    : String(relSegments ?? '').replace(/\\/g, '/').split('/');
  const current = [];

  function step(seg, isLast, allowParentPop) {
    if (!seg || seg === '.') return;
    if (seg === '..') {
      if (!allowParentPop || current.length === 0) failRes(unsafeCode, `Unsafe ${label}: path escapes root directory.`);
      current.pop();
      return;
    }
    current.push(seg);
    const stat = lstatSync(path.join(realRoot, ...current), { throwIfNoEntry: false });
    if (!stat) failRes(missingCode, `Missing ${label}: "${current.join('/')}" does not exist.`);
    if (stat.isSymbolicLink()) failRes(unsafeCode, `Unsafe ${label}: symbolic links are not allowed.`);
    if (!isLast && !stat.isDirectory()) failRes(missingCode, `Missing ${label}: "${current.join('/')}" is not a directory.`);
  }

  for (const seg of baseSegments) step(seg, false, false);
  for (let i = 0; i < segments.length; i += 1) step(segments[i], i === segments.length - 1, true);
  if (current.length === 0) failRes(unsafeCode, `Unsafe ${label}: path resolves to root directory.`);

  const finalAbs = path.join(realRoot, ...current);
  const finalStat = lstatSync(finalAbs, { throwIfNoEntry: false });
  if (!finalStat) failRes(missingCode, `Missing ${label}: "${current.join('/')}" does not exist.`);
  if (finalStat.isSymbolicLink()) failRes(unsafeCode, `Unsafe ${label}: symbolic links are not allowed.`);
  if (allowDirectory ? !finalStat.isFile() && !finalStat.isDirectory() : !finalStat.isFile()) {
    failRes(unsafeCode, `Unsafe ${label}: target must be a regular file.`);
  }

  const realFinal = realpathSync(finalAbs);
  const relFromRoot = path.relative(realRoot, realFinal);
  if (!relFromRoot || relFromRoot === '.' || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
    failRes(unsafeCode, `Unsafe ${label}: resolved file escapes root directory.`);
  }

  const relPosix = relFromRoot.split(path.sep).join('/');
  if (checkForbidden) {
    const reason = findForbiddenArtifactReason(relPosix);
    if (reason) failRes(unsafeCode, `Unsafe ${label}: ${reason}.`);
  }
  return { absPath: realFinal, relPosix };
}

export function resolveStaticFiles(config) {
  if (!config || typeof config.projectRoot !== 'string' || config.projectRoot.length === 0) {
    throw new ConfigError('resolveStaticFiles requires a config with a projectRoot string.');
  }
  const configPath = config.configPath ?? CONFIG_FILENAME;
  const locations = configLocationsMap.get(config) ?? null;
  const names = validateStaticFilesList(config.staticFiles, configPath, locations);
  if (names.length === 0) return [];

  const absRoot = path.resolve(config.projectRoot);
  const realRoot = existsSync(absRoot) ? realpathSync(absRoot) : absRoot;
  const staticDir = path.join(realRoot, STATIC_DIR_NAME);
  const dirStat = lstatSync(staticDir, { throwIfNoEntry: false });

  if (!dirStat) {
    failAt(locations, 'staticFiles', configPath, `Missing "${STATIC_DIR_NAME}/" directory required by "staticFiles" in ${CONFIG_FILENAME}.`, {
      code: 'missing-static-file', target: STATIC_DIR_NAME,
      hint: `Create "${STATIC_DIR_NAME}/" at the project root containing the listed static files.`,
    });
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || realpathSync(staticDir) !== staticDir) {
    failAt(locations, 'staticFiles', configPath, `Unsafe "${STATIC_DIR_NAME}/" directory: expected a real non-symlink directory at the project root.`, {
      code: 'unsafe-static-file', target: STATIC_DIR_NAME,
      hint: `Keep "${STATIC_DIR_NAME}/" as a real directory inside the project root.`,
    });
  }

  return names.map((name, index) => {
    const entryKey = `staticFiles[${index}]`;
    const loc = lookupLoc(locations, entryKey);
    const { absPath } = resolveContainedRegularFile(staticDir, [name], {
      label: `static file "${STATIC_DIR_NAME}/${name}"`, field: entryKey, file: configPath,
      line: loc.line, column: loc.column, target: name,
      missingCode: 'missing-static-file', unsafeCode: 'unsafe-static-file',
      hint: `Ensure "${STATIC_DIR_NAME}/${name}" is a regular file inside "${STATIC_DIR_NAME}/".`,
    });
    return { name, sourcePath: absPath, relativeSourcePath: `${STATIC_DIR_NAME}/${name}` };
  });
}

export function validateConfig(rawConfig, { projectRoot, configPath, locations = null, configExists = false } = {}) {
  if (!projectRoot || typeof projectRoot !== 'string') {
    throw new ConfigError('validateConfig requires a projectRoot string.');
  }
  const cfgPath = configPath ?? path.join(path.resolve(projectRoot), CONFIG_FILENAME);
  if (!isPlainObject(rawConfig)) {
    throw new ConfigError(`${CONFIG_FILENAME} must contain a JSON object at the top level.`, {
      path: cfgPath, hint: 'Wrap configuration fields in a JSON object: { "version": 1, "siteTitle": "My Docs" }.',
    });
  }

  const fail = (key, message, opts) => failAt(locations, key, cfgPath, message, opts);
  assertAllowedKeys(rawConfig, ALLOWED_TOP_LEVEL_KEYS, '', cfgPath, locations, `Allowed top-level keys: ${ALLOWED_TOP_LEVEL_KEYS.join(', ')}.`);

  if (rawConfig.version !== 1) {
    fail('version', `Unsupported or missing "version" (${JSON.stringify(rawConfig.version)}) in ${CONFIG_FILENAME}.`, {
      hint: 'Set "version": 1.',
    });
  }
  if (typeof rawConfig.siteTitle !== 'string' || rawConfig.siteTitle.trim().length === 0) {
    fail('siteTitle', `Invalid or missing "siteTitle" in ${CONFIG_FILENAME}: expected a nonblank string.`, {
      hint: 'Set "siteTitle" to a nonblank string, e.g. "Docs".',
    });
  }
  const siteTitle = rawConfig.siteTitle.trim();

  let siteTagline = '';
  if (rawConfig.siteTagline !== undefined) {
    const check = validateSeoText(rawConfig.siteTagline, 'siteTagline', { allowEmpty: true });
    if (!check.ok) fail('siteTagline', check.message, { hint: check.fix });
    siteTagline = check.value;
  }

  let logo = null;
  if (rawConfig.logo !== undefined) {
    if (typeof rawConfig.logo !== 'string' || rawConfig.logo.trim().length === 0) {
      fail('logo', 'Invalid "logo": expected a nonblank local image path under your docs directory.', {
        target: typeof rawConfig.logo === 'string' ? rawConfig.logo : String(rawConfig.logo),
        hint: 'Set "logo" to a relative local image path under paths.docs, such as "pages/assets/logo.png", or omit it.',
      });
    }
    const check = computeDocsRelativeAssetPath(rawConfig.logo, null, 'logo');
    if (!check.ok) {
      fail('logo', check.message, {
        code: check.code === 'unsafe-asset' ? 'unsafe-asset' : 'config-invalid',
        target: rawConfig.logo,
        hint: check.fix,
      });
    }
    logo = check.docsRelativePath;
  }

  let siteUrl = null;
  if (rawConfig.siteUrl !== undefined) {
    try {
      siteUrl = normalizeSiteUrl(rawConfig.siteUrl);
    } catch (err) {
      fail('siteUrl', err.message, {
        target: typeof rawConfig.siteUrl === 'string' ? rawConfig.siteUrl : String(rawConfig.siteUrl),
        hint: err.hint ?? 'Set "siteUrl" to an absolute deployment URL such as "https://example.org/".',
      });
    }
  }

  let wordpress = 'latest';
  if (rawConfig.wordpress !== undefined) {
    const validWp = typeof rawConfig.wordpress === 'string'
      && (rawConfig.wordpress === 'latest' || isValidExactWordPressVersion(rawConfig.wordpress));
    if (!validWp) {
      fail('wordpress', `Invalid "wordpress" version ${JSON.stringify(rawConfig.wordpress)}: expected "latest" or an exact stable release number.`, {
        target: typeof rawConfig.wordpress === 'string' ? rawConfig.wordpress : undefined,
        hint: 'Use "latest" or an exact stable WordPress version like "6.8.1".',
      });
    }
    wordpress = rawConfig.wordpress;
  }

  let theme = 'gutendocs';
  if (rawConfig.theme !== undefined) {
    if (typeof rawConfig.theme !== 'string' || !SLUG_RE.test(rawConfig.theme)) {
      fail('theme', `Invalid "theme" (${JSON.stringify(rawConfig.theme)}): expected a lowercase slug.`, {
        hint: 'Use "gutendocs", a lowercase theme folder slug inside your configured themes directory, or a stock WordPress theme slug (such as "twentytwentyfive").',
      });
    }
    theme = rawConfig.theme;
  }

  const postTypes = {};
  if (rawConfig.postTypes !== undefined) {
    if (!isPlainObject(rawConfig.postTypes)) {
      fail('postTypes', 'Invalid "postTypes": expected an object mapping folder slugs to definitions.', {
        hint: 'Define custom or built-in post types as { "guides": { "type": "guide", "label": "Guides" } }.',
      });
    }
    const allowedPostTypeKeys = ['type', 'label', 'hierarchical', 'permalink', 'titlePattern'];
    const allowedPostTypeHint = `Allowed fields for a postType entry: ${allowedPostTypeKeys.join(', ')}.`;
    const usedWpTypes = new Set();

    for (const [folderSlug, def] of Object.entries(rawConfig.postTypes)) {
      const key = `postTypes.${folderSlug}`;
      if (!SLUG_RE.test(folderSlug)) {
        fail(key, `Invalid post type folder key "${folderSlug}": use lowercase ASCII letters, digits, and interior hyphens.`, {
          hint: 'Rename the folder key to a lowercase slug such as "guides" or "api-reference".',
        });
      }
      if (RESERVED_FOLDER_SLUGS.has(folderSlug)) {
        fail(key, `Reserved post type folder name "${folderSlug}" cannot be used in "postTypes".`, {
          hint: 'Use "pages" or "posts" to override built-in post types, or choose another folder name.',
        });
      }
      if (!isPlainObject(def)) {
        fail(key, `Invalid ${key}: expected an object.`, {
          hint: allowedPostTypeHint,
        });
      }
      assertAllowedKeys(def, allowedPostTypeKeys, key, cfgPath, locations, allowedPostTypeHint);

      const patterns = {};
      for (const [field, validate] of [
        ['permalink', validatePermalinkPattern],
        ['titlePattern', validateTitlePattern],
      ]) {
        if (def[field] === undefined) continue;
        const check = validate(def[field], `${key}.${field}`);
        if (!check.ok) {
          fail(`${key}.${field}`, check.message, {
            target: typeof def[field] === 'string' ? def[field] : String(def[field]),
            hint: check.fix,
          });
        }
        patterns[field] = check.value;
      }

      const builtinBase = hasOwn(BUILTIN_POST_TYPES, folderSlug) ? BUILTIN_POST_TYPES[folderSlug] : null;
      let wpType;
      let hierarchical;
      if (builtinBase) {
        if (def.type !== undefined && def.type !== builtinBase.type) {
          fail(`${key}.type`, `Built-in post type "${folderSlug}" uses WordPress type "${builtinBase.type}" and cannot be changed to ${JSON.stringify(def.type)}.`, {
            hint: `Omit "type" or set it to "${builtinBase.type}" for "${folderSlug}".`,
          });
        }
        if (def.hierarchical !== undefined && def.hierarchical !== builtinBase.hierarchical) {
          fail(`${key}.hierarchical`, `Built-in post type "${folderSlug}" has fixed hierarchical=${builtinBase.hierarchical}.`, {
            hint: `Omit "hierarchical" or set it to ${builtinBase.hierarchical} for "${folderSlug}".`,
          });
        }
        if (builtinBase.public === false) {
          for (const field of ['permalink', 'titlePattern']) {
            if (def[field] !== undefined) {
              fail(`${key}.${field}`, `Non-public built-in post type "${folderSlug}" does not support "${field}".`, {
                hint: `Remove "${field}" from "postTypes.${folderSlug}".`,
              });
            }
          }
        }
        wpType = builtinBase.type;
        hierarchical = builtinBase.hierarchical;
      } else {
        if (typeof def.type !== 'string' || !WP_TYPE_RE.test(def.type)) {
          fail(`${key}.type`, `Invalid ${key}.type (${JSON.stringify(def.type)}): must be 1-20 lowercase ASCII letters, digits, underscores, or hyphens.`, {
            hint: 'Use a WordPress-compatible post type slug such as "guide".',
          });
        }
        if (RESERVED_WP_POST_TYPES.has(def.type)) {
          fail(`${key}.type`, `Reserved WordPress post type "${def.type}" cannot be used in ${key}.type.`, {
            hint: 'Choose a custom WordPress post type key that does not collide with core types.',
          });
        }
        if (usedWpTypes.has(def.type)) {
          fail(`${key}.type`, `Duplicate WordPress post type "${def.type}" in ${key}.type.`, {
            hint: 'Assign a unique WordPress "type" to each custom postTypes entry.',
          });
        }
        usedWpTypes.add(def.type);
        if (def.hierarchical !== undefined && typeof def.hierarchical !== 'boolean') {
          fail(`${key}.hierarchical`, `Invalid ${key}.hierarchical: expected a boolean.`, {
            hint: 'Set "hierarchical" to true or false (or omit it to default to false).',
          });
        }
        wpType = def.type;
        hierarchical = def.hierarchical === true;
      }

      const rawLabel = def.label !== undefined ? def.label : builtinBase?.label;
      if (typeof rawLabel !== 'string' || rawLabel.trim().length === 0) {
        fail(`${key}.label`, `Invalid ${key}.label: expected a nonblank string.`, {
          hint: `Set "label" to a human-readable plural label such as "${builtinBase?.label ?? 'Guides'}".`,
        });
      }

      postTypes[folderSlug] = {
        folder: folderSlug,
        type: wpType,
        label: rawLabel.trim(),
        hierarchical,
        ...patterns,
      };
    }
  }

  const defaults = rawConfig.defaults !== undefined
    ? validateConfigLayer(rawConfig.defaults, 'defaults', 'defaults', cfgPath, locations)
    : {};

  let sitemap = true;
  if (rawConfig.sitemap !== undefined) {
    if (typeof rawConfig.sitemap !== 'boolean') {
      fail('sitemap', 'Invalid "sitemap": expected a boolean (true or false).', { hint: 'Set "sitemap" to true or false.' });
    }
    sitemap = rawConfig.sitemap;
  }

  let robots = { rules: [...DEFAULT_ROBOTS_RULES] };
  if (rawConfig.robots !== undefined) {
    if (rawConfig.robots === false) {
      robots = false;
    } else if (!isPlainObject(rawConfig.robots)) {
      fail('robots', 'Invalid "robots": expected false or an object { "rules": [...] }.', {
        hint: 'Set "robots" to false to disable robots.txt or { "rules": ["User-agent: *", "Allow: /"] }.',
      });
    } else {
      assertAllowedKeys(rawConfig.robots, ['rules'], 'robots', cfgPath, locations, 'Allowed key in "robots": rules.');
      const rawRules = rawConfig.robots.rules;
      if (!Array.isArray(rawRules) || rawRules.length === 0) {
        fail('robots.rules', 'Invalid "robots.rules": expected a non-empty array of single-line directive strings.', {
          hint: 'Provide at least one directive line such as ["User-agent: *", "Allow: /"].',
        });
      }
      robots = {
        rules: rawRules.map((rule, index) => {
          const ruleKey = `robots.rules[${index}]`;
          if (typeof rule !== 'string' || rule.trim().length === 0 || /[\r\n\0]/.test(rule)) {
            fail(ruleKey, `Invalid "${ruleKey}": expected a nonblank single-line string without embedded newlines.`, {
              hint: 'Each entry in "robots.rules" must be a single nonblank line.',
            });
          }
          if (SITEMAP_DIRECTIVE_RE.test(rule)) {
            fail(ruleKey, `Invalid "${ruleKey}": manual "Sitemap:" directives are not allowed in "robots.rules".`, {
              target: rule,
              hint: 'Remove the "Sitemap:" line; Gutendocs appends it automatically when siteUrl and sitemap are enabled.',
            });
          }
          return rule;
        }),
      };
    }
  }

  const staticFiles = validateStaticFilesList(rawConfig.staticFiles, cfgPath, locations);
  const resolvedPaths = resolveProjectPaths(rawConfig.paths, projectRoot, cfgPath, locations);
  const config = {
    version: 1, siteTitle, siteTagline, logo, siteUrl, wordpress, theme, staticFiles, postTypes, defaults,
    sitemap, robots, projectRoot: resolvedPaths.realProjectRoot, configPath: cfgPath,
    configExists: Boolean(configExists), paths: resolvedPaths.absolute, relativePaths: resolvedPaths.relative,
  };
  if (locations) configLocationsMap.set(config, locations);
  return config;
}

function readExistingConfigRaw(configPath) {
  const stat = lstatSync(configPath, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isSymbolicLink()) {
    throw new ConfigError(`Unsafe ${CONFIG_FILENAME}: symbolic links are not allowed.`, {
      path: configPath, hint: `Replace ${CONFIG_FILENAME} with a regular JSON file inside the project root.`,
    });
  }
  if (!stat.isFile()) {
    throw new ConfigError(`Invalid ${CONFIG_FILENAME}: expected a regular file.`, {
      path: configPath, hint: `Ensure ${CONFIG_FILENAME} is a regular JSON file.`,
    });
  }

  let buffer;
  try {
    buffer = readFileSync(configPath);
  } catch (err) {
    throw new ConfigError(`Failed to read ${configPath}: ${err.message}`, {
      path: configPath, hint: 'Check file permissions on gutendocs.json.',
    });
  }

  try {
    const { value, locations } = parseStrictJsonWithLocations(buffer.toString('utf8'));
    return { stat, buffer, hash: createHash('sha256').update(buffer).digest('hex'), value, locations };
  } catch (err) {
    const extra = err instanceof JsonParseError ? { key: err.key, line: err.line, column: err.column } : {};
    const hint = extra.key
      ? `Remove the duplicate key "${extra.key}" in ${CONFIG_FILENAME}.`
      : `Fix JSON syntax in ${CONFIG_FILENAME}.`;
    throw new ConfigError(`Invalid JSON in ${CONFIG_FILENAME}: ${err.message}`, { ...extra, path: configPath, hint });
  }
}

export function loadConfig(projectRoot = process.cwd()) {
  const absRoot = path.resolve(projectRoot);
  const configPath = path.join(absRoot, CONFIG_FILENAME);
  const existing = readExistingConfigRaw(configPath);
  if (!existing) {
    return validateConfig({ version: 1, siteTitle: deriveTitle(absRoot) }, { projectRoot: absRoot, configPath, configExists: false });
  }
  return validateConfig(existing.value, {
    projectRoot: absRoot, configPath, locations: existing.locations, configExists: true,
  });
}

function mergeConfigPatch(base, patch) {
  const out = structuredClone(base);
  for (const key of Object.keys(patch)) {
    const incoming = patch[key];
    if (incoming === undefined) {
      delete out[key];
      continue;
    }
    if (isPlainObject(incoming)) {
      const merged = mergeConfigPatch(isPlainObject(out[key]) ? out[key] : {}, incoming);
      if (Object.keys(merged).length === 0 && Object.keys(incoming).length > 0) delete out[key];
      else Object.defineProperty(out, key, { value: merged, enumerable: true, writable: true, configurable: true });
    } else {
      Object.defineProperty(out, key, {
        value: Array.isArray(incoming) ? structuredClone(incoming) : incoming,
        enumerable: true, writable: true, configurable: true,
      });
    }
  }
  return out;
}

function stripDefaultOverrides(merged, validated, defaultTitle) {
  const minimal = { version: 1, siteTitle: validated.siteTitle };
  const checks = [
    ['siteTagline', validated.siteTagline !== '', validated.siteTagline],
    ['logo', validated.logo !== null, validated.logo],
    ['siteUrl', validated.siteUrl !== null, merged.siteUrl],
    ['wordpress', validated.wordpress !== 'latest', validated.wordpress],
    ['theme', validated.theme !== 'gutendocs', validated.theme],
    ['sitemap', validated.sitemap !== true, validated.sitemap],
    ['robots', !isDeepStrictEqual(validated.robots, { rules: [...DEFAULT_ROBOTS_RULES] }), structuredClone(merged.robots)],
    ['staticFiles', validated.staticFiles.length > 0, [...validated.staticFiles]],
    ['postTypes', Object.keys(validated.postTypes).length > 0, structuredClone(merged.postTypes)],
    ['defaults', Object.keys(validated.defaults).length > 0, structuredClone(merged.defaults)],
  ];
  for (const [key, keep, val] of checks) {
    if (hasOwn(merged, key) && keep) minimal[key] = val;
  }
  if (hasOwn(merged, 'paths') && isPlainObject(merged.paths)) {
    const nonDefault = {};
    for (const key of Object.keys(merged.paths)) {
      if (validated.relativePaths[key] !== DEFAULT_PATHS[key]) nonDefault[key] = merged.paths[key];
    }
    if (Object.keys(nonDefault).length > 0) minimal.paths = nonDefault;
  }
  return { minimal, isNoOp: Object.keys(minimal).length === 2 && minimal.siteTitle === defaultTitle };
}

export function saveConfigOverrides(projectRoot, patch) {
  if (!projectRoot || typeof projectRoot !== 'string') {
    throw new ConfigError('saveConfigOverrides requires a projectRoot string.');
  }
  if (!isPlainObject(patch)) {
    throw new ConfigError('saveConfigOverrides requires a plain object patch.');
  }

  const normalizedPatch = { ...patch };
  if (hasOwn(normalizedPatch, 'siteTagline') && (normalizedPatch.siteTagline === null || normalizedPatch.siteTagline === '')) {
    normalizedPatch.siteTagline = undefined;
  }
  if (hasOwn(normalizedPatch, 'logo') && normalizedPatch.logo === null) {
    normalizedPatch.logo = undefined;
  }

  const absRoot = path.resolve(projectRoot);
  const configPath = path.join(absRoot, CONFIG_FILENAME);
  const existing = readExistingConfigRaw(configPath);
  const tmpPath = path.join(absRoot, `.${CONFIG_FILENAME}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);

  if (!existing) {
    const defaultTitle = deriveTitle(absRoot);
    const merged = mergeConfigPatch({ version: 1, siteTitle: defaultTitle }, normalizedPatch);
    const validated = validateConfig(merged, { projectRoot: absRoot, configPath, configExists: false });
    if (hasOwn(normalizedPatch, 'logo') && normalizedPatch.logo !== undefined) {
      const resolvedLogo = resolveMetadataAsset(validated, normalizedPatch.logo, { field: 'logo', file: configPath });
      merged.logo = resolvedLogo;
      validated.logo = resolvedLogo;
    }
    const { minimal, isNoOp } = stripDefaultOverrides(merged, validated, defaultTitle);
    if (isNoOp) return validated;
    try {
      writeFileSync(tmpPath, `${JSON.stringify(minimal, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
      try {
        linkSync(tmpPath, configPath);
      } catch (err) {
        if (err?.code === 'EEXIST') {
          throw new ConfigError(`Concurrent creation detected for ${CONFIG_FILENAME}; refusing to overwrite.`, {
            path: configPath, hint: 'Reload configuration and retry your change.',
          });
        }
        throw err;
      }
    } finally {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore temp file cleanup errors.
      }
    }
    return validateConfig(minimal, { projectRoot: absRoot, configPath, configExists: true });
  }

  if (!isPlainObject(existing.value)) {
    throw new ConfigError(`${CONFIG_FILENAME} must contain a JSON object at the top level.`, { path: configPath });
  }
  const nextRaw = mergeConfigPatch(existing.value, normalizedPatch);
  const validated = validateConfig(nextRaw, { projectRoot: absRoot, configPath, configExists: true });
  if (hasOwn(normalizedPatch, 'logo') && normalizedPatch.logo !== undefined) {
    nextRaw.logo = resolveMetadataAsset(validated, normalizedPatch.logo, { field: 'logo', file: configPath });
  }
  if (isDeepStrictEqual(existing.value, nextRaw)) return validated;

  try {
    writeFileSync(tmpPath, `${JSON.stringify(nextRaw, null, 2)}\n`, {
      encoding: 'utf8', flag: 'wx', mode: existing.stat.mode & 0o777,
    });
    const current = readExistingConfigRaw(configPath);
    if (!current || current.hash !== existing.hash) {
      throw new ConfigError(`Concurrent modification detected for ${CONFIG_FILENAME}; refusing to overwrite.`, {
        path: configPath, hint: 'Reload configuration and retry your change.',
      });
    }
    renameSync(tmpPath, configPath);
  } finally {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore temp file cleanup errors.
    }
  }
  return validateConfig(nextRaw, { projectRoot: absRoot, configPath, configExists: true });
}

export function getContentTypes(config) {
  const raw = config?.postTypes ?? {};
  const types = Object.values(BUILTIN_POST_TYPES).map((base) => {
    const override = raw[base.folder];
    return {
      ...base,
      label: override?.label ?? base.label,
      permalink: override?.permalink ?? null,
      titlePattern: override?.titlePattern ?? null,
    };
  });
  for (const folder of Object.keys(raw).sort()) {
    if (hasOwn(BUILTIN_POST_TYPES, folder)) continue;
    types.push({
      ...raw[folder],
      permalink: raw[folder].permalink ?? null,
      titlePattern: raw[folder].titlePattern ?? null,
      builtin: false,
      public: true,
    });
  }
  return types;
}

export function getReservedOutputPaths(config) {
  const reserved = new Set(['assets', 'pagefind', 'sitemap.xml', 'robots.txt', 'feed.xml']);
  for (const ct of getContentTypes(config)) {
    if (ct.public !== false) reserved.add(`${ct.folder}/feed.xml`);
  }
  return reserved;
}

export function extractConfigAssets(config) {
  const assets = [];
  if (!config) return assets;
  const locations = configLocationsMap.get(config) ?? null;
  if (typeof config.logo === 'string') {
    assets.push({
      field: 'logo',
      rawPath: config.logo,
      ...lookupLoc(locations, 'logo'),
    });
  }
  if (typeof config.defaults?.seo?.image === 'string') {
    assets.push({
      field: 'defaults.seo.image',
      rawPath: config.defaults.seo.image,
      ...lookupLoc(locations, 'defaults.seo.image'),
    });
  }
  return assets;
}

export function resolveMetadataAsset(
  config,
  rawPath,
  { entryPath = null, field = null, file = null, line = 1, column = 1 } = {},
) {
  const diagFile = file ?? config?.configPath ?? CONFIG_FILENAME;
  const fieldLabel = field ?? 'image';

  const syntax = validateLocalImagePathSyntax(rawPath, fieldLabel);
  if (!syntax.ok) {
    throw new ConfigError(syntax.message, {
      code: 'unsafe-asset', key: field, path: diagFile, file: diagFile, line, column,
      target: typeof rawPath === 'string' ? rawPath : String(rawPath), hint: syntax.fix,
    });
  }

  const normalized = computeDocsRelativeAssetPath(rawPath, entryPath, fieldLabel);
  if (!normalized.ok) {
    throw new ConfigError(normalized.message, {
      code: 'unsafe-asset', key: field, path: diagFile, file: diagFile, line, column,
      target: rawPath, hint: normalized.fix,
    });
  }

  if (!config?.paths?.docs || typeof config.paths.docs !== 'string') {
    throw new ConfigError('Invalid configuration: missing resolved paths.docs.', {
      key: 'paths.docs', path: diagFile, file: diagFile, line, column, target: rawPath,
    });
  }

  const baseSegments = [];
  if (entryPath !== null && entryPath !== undefined) {
    const entryDir = path.posix.dirname(String(entryPath).replace(/\\/g, '/').replace(/^\/+/, ''));
    if (entryDir && entryDir !== '.') baseSegments.push(...entryDir.split('/').filter(Boolean));
  }
  return resolveContainedRegularFile(config.paths.docs, rawPath.split('/'), {
    baseSegments, label: `asset "${rawPath}" for ${fieldLabel}`, field, file: diagFile, line, column,
    target: rawPath, hint: `Ensure "${normalized.docsRelativePath}" is a regular image file inside your docs directory.`,
  }).relPosix;
}

function safeDocsRelativePath(rawPath, entryPath) {
  const result = computeDocsRelativeAssetPath(rawPath, entryPath);
  return result.ok ? result.docsRelativePath : null;
}

export function resolveEntryMetadata(
  config,
  folder,
  authoredMetadata,
  { entryPath = null, title = undefined, parents = [], formattedTitle = null, registry = DEFAULT_METADATA_REGISTRY } = {},
) {
  const defaultsLayer = config?.defaults ?? {};
  const authored = {};
  for (const field of registry.values()) {
    const { found, value } = getNestedLeaf(authoredMetadata, field.path);
    if (found && value !== undefined) setNestedLeaf(authored, field.path, cloneLeaf(value));
  }

  const entryTitle = authored.title !== undefined ? authored.title : title;
  const inherited = {};
  const effective = {
    title: entryTitle,
    order: hasOwn(authored, 'order') ? authored.order : 0,
    status: hasOwn(authored, 'status') ? authored.status : 'publish',
  };
  const provenance = {};

  const postTypePattern = config?.postTypes?.[folder]?.titlePattern;
  const hasPostTypePattern = typeof postTypePattern === 'string' && postTypePattern.trim().length > 0;

  for (const field of registry.values()) {
    if (field.path === 'title' || field.path === 'order' || field.path === 'status') {
      continue;
    }

    let hasInherited = false;
    let inheritedValue;
    let inheritedSource;

    if (field.path === 'seo.title') {
      hasInherited = true;
      inheritedSource = hasPostTypePattern ? 'postType' : 'builtin';
      inheritedValue =
        typeof formattedTitle === 'string'
          ? formattedTitle
          : formatTitlePattern(postTypePattern, {
              title: entryTitle ?? '',
              parents,
              siteTitle: config?.siteTitle ?? '',
              siteTagline: config?.siteTagline ?? '',
              date: authored.date ?? null,
            });
    } else if (field.path === 'navTitle') {
      hasInherited = true;
      inheritedSource = 'builtin';
      inheritedValue = entryTitle ?? '';
    } else {
      const fromDefaults = field.scopes.includes('defaults') ? getNestedLeaf(defaultsLayer, field.path) : null;
      if (fromDefaults?.found && fromDefaults.value !== undefined) {
        hasInherited = true;
        inheritedValue = cloneLeaf(fromDefaults.value);
        inheritedSource = 'defaults';
      } else if (field.fallback === 'posts') {
        hasInherited = true;
        inheritedValue = folder === 'posts';
        inheritedSource = 'builtin';
      } else if (field.defaultValue !== undefined) {
        hasInherited = true;
        inheritedValue = cloneLeaf(field.defaultValue);
        inheritedSource = 'builtin';
      }
    }

    if (hasInherited) setNestedLeaf(inherited, field.path, cloneLeaf(inheritedValue));
    const fromEntry = getNestedLeaf(authored, field.path);
    if (fromEntry.found && fromEntry.value !== undefined) {
      setNestedLeaf(effective, field.path, cloneLeaf(fromEntry.value));
      provenance[field.path] = 'entry';
    } else if (hasInherited) {
      setNestedLeaf(effective, field.path, cloneLeaf(inheritedValue));
      provenance[field.path] = inheritedSource;
    }
  }

  let socialImage = null;
  const socialCandidates = [
    ['seo.image', 'entry', getNestedLeaf(authored, 'seo.image'), entryPath],
    ['featuredImage', 'entry', getNestedLeaf(authored, 'featuredImage'), entryPath],
    ['seo.image', 'defaults', getNestedLeaf(defaultsLayer, 'seo.image'), null],
  ];
  for (const [field, source, leaf, ep] of socialCandidates) {
    if (leaf.found && typeof leaf.value === 'string') {
      const docsRelativePath = source === 'entry'
        ? (ep ? safeDocsRelativePath(leaf.value, ep) : null)
        : safeDocsRelativePath(leaf.value, null);
      socialImage = { field, source, rawPath: leaf.value, docsRelativePath };
      break;
    }
  }
  return { authored, effective, inherited, provenance, socialImage };
}
