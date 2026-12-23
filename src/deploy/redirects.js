import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DeployError } from './errors.js';
import { compileExcludeMatcher } from './glob.js';
import { assertSafeRelativePosixPath } from './safety.js';

function comparePosixPaths(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export const ALLOWED_REDIRECT_FORMATS = Object.freeze(['html', 'htaccess', '_redirects']);
export const ALLOWED_TARGET_REDIRECTS = Object.freeze(['auto', 'html', 'htaccess', '_redirects']);
export const NATIVE_REDIRECT_FILE_BY_FORMAT = Object.freeze({
  htaccess: '.htaccess',
  _redirects: '_redirects',
});
export const ALL_NATIVE_REDIRECT_FILES = Object.freeze(['.htaccess', '_redirects']);

const ROUTE_SEGMENT_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const PCT_CONTROL_CHAR_RE = /%(?:0[0-9a-f]|1[0-9a-f]|7f)/i;
const WHITESPACE_RE = /\s/;
const REGEX_META_RE = /[.*+?^${}()|[\]\\]/g;
const LOOPBACK_IPV4_RE = /^127(?:\.\d{1,3}){3}$/;

/**
 * Check whether `route` is a normalized site-root-relative literal route (`/` or `/slug/.../`).
 *
 * @param {unknown} route
 * @returns {route is string}
 */
export function isNormalizedLiteralRoute(route) {
  if (typeof route !== 'string' || route.length === 0) {
    return false;
  }
  if (CONTROL_CHAR_RE.test(route) || WHITESPACE_RE.test(route)) {
    return false;
  }
  if (route === '/') {
    return true;
  }
  if (!route.startsWith('/') || !route.endsWith('/')) {
    return false;
  }
  const segments = route.slice(1, -1).split('/');
  if (segments.length === 0) {
    return false;
  }
  for (const seg of segments) {
    if (!ROUTE_SEGMENT_RE.test(seg)) {
      return false;
    }
  }
  return true;
}

/**
 * Map a normalized literal route to its static output relative POSIX path.
 * `/` -> `index.html`, `/old/` -> `old/index.html`.
 *
 * @param {string} route
 * @returns {string}
 */
export function routeToOutputRelPath(route) {
  if (route === '/') {
    return 'index.html';
  }
  return `${route.slice(1)}index.html`;
}

/**
 * Check whether a parsed URL hostname refers to a loopback/unspecified local host.
 *
 * @param {string} hostname
 * @returns {boolean}
 */
function isLoopbackHostname(hostname) {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower === '::1' ||
    lower === '0:0:0:0:0:0:0:1' ||
    lower === '0.0.0.0' ||
    lower === '::'
  ) {
    return true;
  }
  return LOOPBACK_IPV4_RE.test(lower);
}

/**
 * Validate and normalize an optional `siteUrl` value (absolute HTTP(S) URL with trailing slash).
 * Rejects credentials, query strings, fragments, and loopback hosts.
 *
 * @param {unknown} rawSiteUrl
 * @param {object} [context]
 * @param {string} [context.target]
 * @param {string} [context.stage='config']
 * @returns {string | null}
 */
export function normalizeDeploySiteUrl(rawSiteUrl, context = {}) {
  if (rawSiteUrl === undefined || rawSiteUrl === null) {
    return null;
  }
  const stage = context.stage ?? 'config';
  if (typeof rawSiteUrl !== 'string' || rawSiteUrl.trim().length === 0 || CONTROL_CHAR_RE.test(rawSiteUrl)) {
    throw new DeployError('Invalid "siteUrl": expected an absolute HTTP(S) URL string.', {
      code: 'INVALID_SITE_URL',
      stage,
      target: context.target,
    });
  }
  const trimmed = rawSiteUrl.trim();
  if (trimmed !== rawSiteUrl || WHITESPACE_RE.test(trimmed)) {
    throw new DeployError(`Invalid "siteUrl" ("${rawSiteUrl}"): must not contain whitespace.`, {
      code: 'INVALID_SITE_URL',
      stage,
      target: context.target,
    });
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (err) {
    throw new DeployError(`Invalid "siteUrl" ("${rawSiteUrl}"): not a valid absolute URL.`, {
      code: 'INVALID_SITE_URL',
      stage,
      target: context.target,
      cause: err,
    });
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DeployError(`Invalid "siteUrl" ("${rawSiteUrl}"): protocol must be http: or https:.`, {
      code: 'INVALID_SITE_URL',
      stage,
      target: context.target,
    });
  }
  if (parsed.username || parsed.password) {
    throw new DeployError('Invalid "siteUrl": embedded credentials are not allowed.', {
      code: 'INVALID_SITE_URL',
      stage,
      target: context.target,
    });
  }
  if (parsed.search || parsed.hash || trimmed.includes('?') || trimmed.includes('#')) {
    throw new DeployError(`Invalid "siteUrl" ("${rawSiteUrl}"): query strings and fragments are not allowed.`, {
      code: 'INVALID_SITE_URL',
      stage,
      target: context.target,
    });
  }
  if (isLoopbackHostname(parsed.hostname)) {
    throw new DeployError(`Invalid "siteUrl" ("${rawSiteUrl}"): loopback hosts are not allowed.`, {
      code: 'INVALID_SITE_URL',
      stage,
      target: context.target,
    });
  }

  const normalizedPathname = parsed.pathname.replace(/\/+$/, '') + '/';
  if (normalizedPathname.includes('//')) {
    throw new DeployError(`Invalid "siteUrl" ("${rawSiteUrl}"): pathname must not contain empty segments.`, {
      code: 'INVALID_SITE_URL',
      stage,
      target: context.target,
    });
  }
  if (
    PCT_CONTROL_CHAR_RE.test(normalizedPathname) ||
    normalizedPathname.includes('"') ||
    normalizedPathname.includes("'")
  ) {
    throw new DeployError(
      `Invalid "siteUrl" ("${rawSiteUrl}"): pathname must not contain quotes or percent-encoded control characters.`,
      {
        code: 'INVALID_SITE_URL',
        stage,
        target: context.target,
      },
    );
  }

  return `${parsed.origin}${normalizedPathname}`;
}

/**
 * Extract the normalized deployment base path prefix from `siteUrl`.
 * `null` or `https://example.org/` -> `""`; `https://example.org/manual/` -> `"/manual"`.
 *
 * @param {string | null | undefined} siteUrl
 * @returns {string}
 */
export function getDeploySiteUrlBasePath(siteUrl) {
  const normalized = normalizeDeploySiteUrl(siteUrl, { stage: 'plan' });
  if (!normalized) {
    return '';
  }
  const pathname = new URL(normalized).pathname;
  const trimmed = pathname.replace(/\/+$/, '');
  return trimmed === '' || trimmed === '/' ? '' : trimmed;
}

/**
 * Apply a deployment `siteUrl` base path prefix once to a normalized site-root-relative literal route.
 *
 * @param {string} route - Normalized route (`/` or `/slug/.../`)
 * @param {string} basePath - `""` or `"/manual"`
 * @returns {string}
 */
export function applySiteUrlBasePath(route, basePath) {
  if (!basePath) {
    return route;
  }
  if (route === '/') {
    return `${basePath}/`;
  }
  return `${basePath}${route}`;
}

/**
 * Validate and resolve the effective redirect format for a deploy target against adapter capabilities.
 *
 * @param {object} params
 * @param {unknown} [params.targetRedirects='auto']
 * @param {{ formats: readonly string[], default: string }} params.capabilities
 * @param {string} [params.target]
 * @param {string} [params.plugin]
 * @returns {'html' | 'htaccess' | '_redirects'}
 */
export function resolveTargetRedirectFormat({
  targetRedirects = 'auto',
  capabilities,
  target,
  plugin,
}) {
  const rawMode = targetRedirects === undefined ? 'auto' : targetRedirects;
  if (typeof rawMode !== 'string' || !ALLOWED_TARGET_REDIRECTS.includes(rawMode)) {
    throw new DeployError(
      `Invalid redirects mode "${String(rawMode)}" for deploy target "${target ?? 'default'}".`,
      {
        code: 'INVALID_REDIRECT_FORMAT',
        stage: 'validate',
        target,
        plugin,
        hint: `Allowed target redirects values are: ${ALLOWED_TARGET_REDIRECTS.join(', ')}.`,
      },
    );
  }

  if (rawMode === 'auto') {
    return /** @type {'html' | 'htaccess' | '_redirects'} */ (capabilities.default);
  }

  if (!capabilities.formats.includes(rawMode)) {
    throw new DeployError(
      `Deploy plugin "${plugin ?? 'unknown'}" does not support redirect format "${rawMode}" (supported: ${capabilities.formats.join(', ')}).`,
      {
        code: 'UNSUPPORTED_REDIRECT_FORMAT',
        stage: 'validate',
        target,
        plugin,
        hint: `Set "redirects" to one of [${capabilities.formats.join(', ')}] (or "auto") for target "${target ?? 'default'}".`,
      },
    );
  }

  return /** @type {'html' | 'htaccess' | '_redirects'} */ (rawMode);
}

/**
 * Validate and sort redirect entries for native rules generation.
 *
 * @param {readonly { from: string, to: string, status?: number }[]} redirects
 * @returns {Array<{ from: string, to: string, status: 301 }>}
 */
function normalizeAndValidateRedirectsForRules(redirects) {
  if (!Array.isArray(redirects)) {
    throw new DeployError('Redirects list must be an array.', {
      code: 'INVALID_REDIRECTS',
      stage: 'plan',
    });
  }

  /** @type {Array<{ from: string, to: string, status: 301 }>} */
  const normalized = [];
  for (let i = 0; i < redirects.length; i += 1) {
    const entry = redirects[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new DeployError(`Redirect entry at index ${i} must be an object.`, {
        code: 'INVALID_REDIRECTS',
        stage: 'plan',
      });
    }
    if (!isNormalizedLiteralRoute(entry.from) || !isNormalizedLiteralRoute(entry.to)) {
      throw new DeployError(
        `Invalid redirect route "${String(entry.from)}" -> "${String(entry.to)}": expected normalized site-root-relative literal routes.`,
        {
          code: 'INVALID_REDIRECTS',
          stage: 'plan',
        },
      );
    }
    if (entry.from === entry.to) {
      throw new DeployError(`Self-redirect is not allowed for "${entry.from}".`, {
        code: 'INVALID_REDIRECTS',
        stage: 'plan',
      });
    }
    if (entry.status !== undefined && entry.status !== 301) {
      throw new DeployError(`Unsupported redirect status "${String(entry.status)}" (expected 301).`, {
        code: 'INVALID_REDIRECTS',
        stage: 'plan',
      });
    }
    normalized.push({ from: entry.from, to: entry.to, status: 301 });
  }

  normalized.sort((a, b) => comparePosixPaths(a.from, b.from));

  const fromSet = new Set();
  for (const r of normalized) {
    if (fromSet.has(r.from)) {
      throw new DeployError(`Duplicate redirect source "${r.from}".`, {
        code: 'INVALID_REDIRECTS',
        stage: 'plan',
      });
    }
    fromSet.add(r.from);
  }

  return normalized;
}

/**
 * Safely URL-encode a POSIX URL pathname while preserving valid `%XX` escapes
 * and additionally encoding `*` and `'` so `_redirects` cannot emit splat wildcards.
 *
 * @param {string} pathname
 * @returns {string}
 */
function encodeSafeUrlPath(pathname) {
  return pathname
    .split('/')
    .map((segment) =>
      segment
        .split(/(%[0-9A-Fa-f]{2})/)
        .map((part, idx) =>
          idx % 2 === 1
            ? part
            : encodeURIComponent(part).replace(/\*/g, '%2A').replace(/'/g, '%27'),
        )
        .join(''),
    )
    .join('/');
}

/**
 * Assert that a generated path token contains no control characters, newlines, quotes, or whitespace.
 *
 * @param {string} value
 * @param {string} label
 */
function assertSafeRuleToken(value, label) {
  if (
    CONTROL_CHAR_RE.test(value) ||
    WHITESPACE_RE.test(value) ||
    value.includes('"') ||
    value.includes("'")
  ) {
    throw new DeployError(`Unsafe characters in ${label} ("${value}") while generating redirect rules.`, {
      code: 'UNSAFE_REDIRECT_RULE',
      stage: 'plan',
    });
  }
}

/**
 * Generate Apache `mod_alias` `.htaccess` 301 rules (`RedirectMatch 301`), never `RewriteEngine`.
 * Applies `siteUrl` pathname prefix once, regex-escapes literal paths, and terminates with LF.
 *
 * @param {readonly { from: string, to: string, status?: number }[]} redirects
 * @param {string | null} [siteUrl=null]
 * @returns {string}
 */
export function generateHtaccess(redirects, siteUrl = null) {
  const entries = normalizeAndValidateRedirectsForRules(redirects);
  if (entries.length === 0) {
    return '';
  }

  const basePath = getDeploySiteUrlBasePath(siteUrl);
  let decodedBasePath = basePath;
  if (basePath) {
    assertSafeRuleToken(basePath, 'siteUrl base path');
    if (basePath.includes('%')) {
      try {
        decodedBasePath = decodeURIComponent(basePath);
      } catch (err) {
        throw new DeployError(`Invalid percent-encoding in siteUrl base path ("${basePath}").`, {
          code: 'UNSAFE_REDIRECT_RULE',
          stage: 'plan',
          cause: err,
        });
      }
      assertSafeRuleToken(decodedBasePath, 'siteUrl base path');
    }
  }

  /** @type {string[]} */
  const lines = [];
  for (const { from, to } of entries) {
    const prefixedFrom = applySiteUrlBasePath(from, decodedBasePath);
    const prefixedTo = applySiteUrlBasePath(to, basePath);
    const encodedTo = encodeSafeUrlPath(prefixedTo);

    assertSafeRuleToken(prefixedFrom, 'redirect source path');
    assertSafeRuleToken(encodedTo, 'redirect destination path');

    let pattern;
    if (prefixedFrom === '/') {
      pattern = '^/$';
    } else {
      const withoutTrailing = prefixedFrom.slice(0, -1);
      const escaped = withoutTrailing.replace(REGEX_META_RE, '\\$&');
      pattern = `^${escaped}/?$`;
    }

    assertSafeRuleToken(pattern, 'RedirectMatch pattern');
    lines.push(`RedirectMatch 301 "${pattern}" "${encodedTo}"`);
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Generate `_redirects` rules (`<source> <destination> 301`, one LF-terminated line per redirect).
 *
 * @param {readonly { from: string, to: string, status?: number }[]} redirects
 * @param {string | null} [siteUrl=null]
 * @returns {string}
 */
export function generateRedirectsFile(redirects, siteUrl = null) {
  const entries = normalizeAndValidateRedirectsForRules(redirects);
  if (entries.length === 0) {
    return '';
  }

  const basePath = getDeploySiteUrlBasePath(siteUrl);
  if (basePath) {
    assertSafeRuleToken(basePath, 'siteUrl base path');
  }

  /** @type {string[]} */
  const lines = [];
  for (const { from, to } of entries) {
    const prefixedFrom = applySiteUrlBasePath(from, basePath);
    const prefixedTo = applySiteUrlBasePath(to, basePath);
    const encodedFrom = encodeSafeUrlPath(prefixedFrom);
    const encodedTo = encodeSafeUrlPath(prefixedTo);

    assertSafeRuleToken(encodedFrom, 'redirect source path');
    assertSafeRuleToken(encodedTo, 'redirect destination path');

    lines.push(`${encodedFrom} ${encodedTo} 301`);
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Reject any `options.exclude` pattern that excludes a generated native rules file,
 * an active redirect stub or destination `index.html`, or a prior managed native rules file
 * scheduled for cleanup.
 *
 * @param {object} params
 * @param {readonly { from: string, to: string }[]} params.redirects
 * @param {string | null} params.nativeRulesPath
 * @param {string[]} params.excludePatterns
 * @param {readonly string[]} [params.priorManagedRedirectFiles=[]]
 * @param {string} [params.target]
 * @param {string} [params.plugin]
 */
export function validateRedirectExclusions({
  redirects = [],
  nativeRulesPath = null,
  excludePatterns = [],
  priorManagedRedirectFiles = [],
  target,
  plugin,
}) {
  if (!excludePatterns || excludePatterns.length === 0) {
    return;
  }

  const isExcluded = compileExcludeMatcher(excludePatterns);

  if (nativeRulesPath && isExcluded(nativeRulesPath)) {
    throw new DeployError(
      `Deploy target "${target ?? 'default'}" options.exclude excludes generated native redirect rules file "${nativeRulesPath}".`,
      {
        code: 'REDIRECT_EXCLUDED',
        stage: 'plan',
        target,
        plugin,
        path: nativeRulesPath,
        hint: `Remove the exclusion matching "${nativeRulesPath}" or set "redirects": "html" on target "${target ?? 'default'}".`,
      },
    );
  }

  for (const priorPath of priorManagedRedirectFiles) {
    if (isExcluded(priorPath)) {
      throw new DeployError(
        `Deploy target "${target ?? 'default'}" options.exclude excludes managed native redirect rules file "${priorPath}", preventing safe cleanup.`,
        {
          code: 'REDIRECT_EXCLUDED',
          stage: 'plan',
          target,
          plugin,
          path: priorPath,
          hint: `Remove the exclusion matching "${priorPath}" so Gutendocs can manage or clean up the stale redirect rules file.`,
        },
      );
    }
  }

  for (const entry of redirects) {
    const stubPath = routeToOutputRelPath(entry.from);
    if (isExcluded(stubPath)) {
      throw new DeployError(
        `Deploy target "${target ?? 'default'}" options.exclude excludes redirect stub "${stubPath}" for alias "${entry.from}".`,
        {
          code: 'REDIRECT_EXCLUDED',
          stage: 'plan',
          target,
          plugin,
          path: stubPath,
          hint: `Update options.exclude so redirect stub "${stubPath}" is not excluded.`,
        },
      );
    }

    const destPath = routeToOutputRelPath(entry.to);
    if (isExcluded(destPath)) {
      throw new DeployError(
        `Deploy target "${target ?? 'default'}" options.exclude excludes redirect destination "${destPath}" (referenced by alias "${entry.from}" -> "${entry.to}").`,
        {
          code: 'REDIRECT_EXCLUDED',
          stage: 'plan',
          target,
          plugin,
          path: destPath,
          hint: `Update options.exclude so redirect destination "${destPath}" is not orphaned.`,
        },
      );
    }
  }
}

/**
 * Materialize a temporary target-specific deployment snapshot containing all verified base output files
 * plus the generated native redirect rules file (`0o644`), without ever mutating `paths.output` or its manifest.
 *
 * @param {object} params
 * @param {string} params.snapshotRoot
 * @param {readonly { path: string, size: number, sha256: string }[]} params.snapshotFiles
 * @param {string} params.nativeRulesPath
 * @param {string} params.content
 * @param {string} [params.target]
 * @param {string} [params.plugin]
 * @returns {Promise<{
 *   root: string,
 *   files: ReadonlyArray<Readonly<{ path: string, size: number, sha256: string }>>,
 *   nativeFileEntry: Readonly<{ path: string, size: number, sha256: string }>,
 *   cleanup: () => Promise<void>
 * }>}
 */
export async function stageNativeRedirectSnapshot({
  snapshotRoot,
  snapshotFiles,
  nativeRulesPath,
  content,
  target,
  plugin,
}) {
  const safeNativePath = assertSafeRelativePosixPath(nativeRulesPath, { stage: 'plan', target });
  if (!ALL_NATIVE_REDIRECT_FILES.includes(safeNativePath)) {
    throw new DeployError(`Unsupported native redirect rules file "${safeNativePath}".`, {
      code: 'INVALID_REDIRECT_FORMAT',
      stage: 'plan',
      target,
      plugin,
      path: safeNativePath,
    });
  }

  if (snapshotFiles.some((f) => f.path === safeNativePath)) {
    throw new DeployError(
      `Build output already contains "${safeNativePath}", colliding with generated native redirect rules.`,
      {
        code: 'REDIRECT_FILE_COLLISION',
        stage: 'plan',
        target,
        plugin,
        path: safeNativePath,
        hint: `Remove "${safeNativePath}" from build output or set "redirects": "html" on target "${target ?? 'default'}".`,
      },
    );
  }

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gutendocs-deploy-redirects-'));
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) {
      return;
    }
    cleaned = true;
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  };

  try {
    const validatedPaths = snapshotFiles.map((file) =>
      assertSafeRelativePosixPath(file.path, { stage: 'plan', target }),
    );
    /** @type {Set<string>} */
    const createdDirs = new Set([tempDir]);
    for (const relPath of validatedPaths) {
      const dstDir = path.dirname(path.join(tempDir, ...relPath.split('/')));
      if (!createdDirs.has(dstDir)) {
        await fs.mkdir(dstDir, { recursive: true });
        createdDirs.add(dstDir);
      }
    }

    const concurrency = Math.min(16, Math.max(1, validatedPaths.length));
    let cursor = 0;
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (cursor < validatedPaths.length) {
          const idx = cursor++;
          const relPath = validatedPaths[idx];
          const srcFile = path.join(snapshotRoot, ...relPath.split('/'));
          const dstFile = path.join(tempDir, ...relPath.split('/'));
          await fs.copyFile(srcFile, dstFile);
        }
      }),
    );

    const buf = Buffer.from(content, 'utf8');
    const nativeFullPath = path.join(tempDir, ...safeNativePath.split('/'));
    await fs.writeFile(nativeFullPath, buf, { mode: 0o644 });
    await fs.chmod(nativeFullPath, 0o644);

    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const nativeFileEntry = Object.freeze({
      path: safeNativePath,
      size: buf.length,
      sha256,
    });

    const merged = [...snapshotFiles, nativeFileEntry].sort((a, b) =>
      comparePosixPaths(a.path, b.path),
    );

    return {
      root: tempDir,
      files: Object.freeze(merged),
      nativeFileEntry,
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

/**
 * Shared built-in adapter destination preflight guard for native redirect rules files.
 * Enforces:
 * - Never overwrite an unmanaged native rules file (even with `--delete`, even if content matches).
 * - Never overwrite or delete an externally modified managed native rules file (even with `--delete`).
 * - Require `--delete` (or verified absence) when retiring stale managed native rules files.
 *
 * @param {object} params
 * @param {{
 *   writePaths?: readonly { path: string, priorManagedSha256: string | null }[],
 *   stalePaths?: readonly { path: string, priorManagedSha256: string | null }[],
 *   deleteFlag?: boolean
 * } | null | undefined} params.guard
 * @param {(relPath: string) => Promise<
 *   | { status: 'absent' }
 *   | { status: 'symlink', path?: string }
 *   | { status: 'non_file', path?: string }
 *   | { status: 'file', sha256: string, path?: string }
 * >} params.inspectPath
 * @param {string} [params.target]
 * @param {string} [params.plugin]
 * @returns {Promise<{ absentStalePaths: string[] }>}
 */
export async function runRedirectRulesPreflight({ guard, inspectPath, target, plugin }) {
  if (!guard) {
    return { absentStalePaths: [] };
  }

  const writePaths = Array.isArray(guard.writePaths) ? guard.writePaths : [];
  const stalePaths = Array.isArray(guard.stalePaths) ? guard.stalePaths : [];
  const deleteFlag = Boolean(guard.deleteFlag);
  /** @type {string[]} */
  const absentStalePaths = [];

  for (const item of writePaths) {
    const inspected = await inspectPath(item.path);
    if (inspected.status === 'absent') {
      continue;
    }
    if (inspected.status === 'symlink') {
      throw new DeployError(
        `Refusing to write native redirect rules "${item.path}": destination path is a symbolic link.`,
        {
          code: 'UNMANAGED_REDIRECT_FILE',
          stage: 'deploy',
          target,
          plugin,
          path: inspected.path ?? item.path,
          hint: `Remove the symbolic link at "${item.path}" before deploying native redirect rules.`,
        },
      );
    }
    if (inspected.status === 'non_file') {
      throw new DeployError(
        `Refusing to write native redirect rules "${item.path}": destination path exists and is not a regular file.`,
        {
          code: 'UNMANAGED_REDIRECT_FILE',
          stage: 'deploy',
          target,
          plugin,
          path: inspected.path ?? item.path,
          hint: `Remove or relocate the non-file entry at "${item.path}" before deploying native redirect rules.`,
        },
      );
    }
    if (!item.priorManagedSha256) {
      throw new DeployError(`Refusing to overwrite unmanaged "${item.path}" at the destination.`, {
        code: 'UNMANAGED_REDIRECT_FILE',
        stage: 'deploy',
        target,
        plugin,
        path: inspected.path ?? item.path,
        hint: `Back up and remove the existing "${item.path}" at the destination (or set "redirects": "html" on target "${target ?? 'default'}") before deploying.`,
      });
    }
    if (inspected.sha256 !== item.priorManagedSha256) {
      throw new DeployError(
        `Refusing to overwrite "${item.path}": the managed file at the destination was modified externally since the last deploy.`,
        {
          code: 'MODIFIED_REDIRECT_FILE',
          stage: 'deploy',
          target,
          plugin,
          path: inspected.path ?? item.path,
          hint: `Review external changes to "${item.path}" and remove or restore it before redeploying.`,
        },
      );
    }
  }

  for (const item of stalePaths) {
    const inspected = await inspectPath(item.path);
    if (inspected.status === 'absent') {
      absentStalePaths.push(item.path);
      continue;
    }
    if (inspected.status === 'symlink' || inspected.status === 'non_file') {
      throw new DeployError(
        `Refusing to clean up stale native redirect rules "${item.path}": destination entry is not a regular file.`,
        {
          code: 'UNMANAGED_REDIRECT_FILE',
          stage: 'deploy',
          target,
          plugin,
          path: inspected.path ?? item.path,
          hint: `Inspect and manually remove "${item.path}" at the destination before redeploying.`,
        },
      );
    }
    if (!item.priorManagedSha256) {
      throw new DeployError(
        `Refusing to remove "${item.path}": prior deploy state has no verified checksum for this file.`,
        {
          code: 'UNMANAGED_REDIRECT_FILE',
          stage: 'deploy',
          target,
          plugin,
          path: inspected.path ?? item.path,
          hint: `Remove "${item.path}" manually at the destination before redeploying.`,
        },
      );
    }
    if (inspected.sha256 !== item.priorManagedSha256) {
      throw new DeployError(
        `Refusing to remove stale "${item.path}": the managed file at the destination was modified externally since the last deploy.`,
        {
          code: 'MODIFIED_REDIRECT_FILE',
          stage: 'deploy',
          target,
          plugin,
          path: inspected.path ?? item.path,
          hint: `Review external changes to "${item.path}" and remove or update it manually at the destination.`,
        },
      );
    }
    if (!deleteFlag) {
      throw new DeployError(
        `Stale managed native redirect rules "${item.path}" still exist at the destination.`,
        {
          code: 'STALE_NATIVE_REDIRECTS',
          stage: 'deploy',
          target,
          plugin,
          path: inspected.path ?? item.path,
          hint: `Re-run with \`--delete\` to remove "${item.path}" cleanly, or delete "${item.path}" manually from the destination before redeploying.`,
        },
      );
    }
  }

  return { absentStalePaths };
}
