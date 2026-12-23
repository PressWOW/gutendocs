import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { DeployError } from './errors.js';

export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const SSH_HOST_ALIAS_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const SSH_USER_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/;
const REMOTE_SEGMENT_RE = /^[A-Za-z0-9._+-]+$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/**
 * Validate a Gutendocs slug (target name or plugin slug).
 *
 * @param {unknown} value
 * @param {string} label
 * @param {string} [stage='validate']
 * @returns {string}
 */
export function assertValidSlug(value, label, stage = 'validate') {
  if (typeof value !== 'string' || !SLUG_RE.test(value)) {
    throw new DeployError(
      `Invalid ${label} "${String(value)}": must use lowercase ASCII letters, digits, and interior hyphens.`,
      {
        code: 'INVALID_SLUG',
        stage,
        hint: `Use a slug matching /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/, e.g. "default", "live", or "my-adapter".`,
      },
    );
  }
  return value;
}

/**
 * Validate a relative POSIX path inside the build output or deployment state.
 * Rejects absolute paths, backslashes, traversal segments, empty segments, and control characters.
 *
 * @param {unknown} filePath
 * @param {object} [context]
 * @param {string} [context.stage='manifest']
 * @param {string} [context.target]
 * @returns {string}
 */
export function assertSafeRelativePosixPath(filePath, context = {}) {
  const stage = context.stage ?? 'manifest';
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new DeployError('File path must be a non-empty relative POSIX path.', {
      code: 'INVALID_RELATIVE_PATH',
      stage,
      target: context.target,
    });
  }
  if (CONTROL_CHAR_RE.test(filePath) || filePath.includes('\\')) {
    throw new DeployError(`Unsafe file path "${filePath}": control characters and backslashes are forbidden.`, {
      code: 'INVALID_RELATIVE_PATH',
      stage,
      target: context.target,
      path: filePath,
    });
  }
  if (filePath.startsWith('/') || filePath.endsWith('/') || /^[a-zA-Z]:/.test(filePath)) {
    throw new DeployError(`Unsafe file path "${filePath}": must be a relative POSIX file path.`, {
      code: 'INVALID_RELATIVE_PATH',
      stage,
      target: context.target,
      path: filePath,
    });
  }
  const segments = filePath.split('/');
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg === '..') {
      throw new DeployError(`Unsafe file path "${filePath}": contains empty or traversal segment.`, {
        code: 'INVALID_RELATIVE_PATH',
        stage,
        target: context.target,
        path: filePath,
      });
    }
  }
  return filePath;
}

/**
 * Check if path `child` is strictly inside or equal to `parent`.
 *
 * @param {string} child - Normalized absolute path
 * @param {string} parent - Normalized absolute path
 * @returns {boolean}
 */
export function isSameOrInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Check if two absolute paths overlap (equal, or one contains the other).
 *
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function pathsOverlap(a, b) {
  return isSameOrInside(a, b) || isSameOrInside(b, a);
}

/**
 * Check if an absolute path is a filesystem root (e.g. `/` or `C:\`).
 *
 * @param {string} absPath
 * @returns {boolean}
 */
export function isFilesystemRoot(absPath) {
  const normalized = path.resolve(absPath);
  return path.parse(normalized).root === normalized;
}

/**
 * Resolve the canonical path of `targetPath` by walking up to the nearest existing ancestor
 * and resolving symlinks via `realpath`, then re-appending non-existent tail segments.
 *
 * @param {string} targetPath
 * @returns {Promise<{ canonicalPath: string, existingAncestor: string, targetExists: boolean }>}
 */
export async function resolveCanonicalPath(targetPath) {
  const resolved = path.resolve(targetPath);
  /** @type {string[]} */
  const tail = [];
  let cursor = resolved;

  while (true) {
    try {
      const real = await fs.realpath(cursor);
      const canonicalPath = tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
      return {
        canonicalPath,
        existingAncestor: real,
        targetExists: tail.length === 0,
      };
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        const parent = path.dirname(cursor);
        if (parent === cursor) {
          throw err;
        }
        tail.push(path.basename(cursor));
        cursor = parent;
        continue;
      }
      throw err;
    }
  }
}

/**
 * Verify that `targetPath` (walking all existing segments from `boundaryRoot`) does not
 * traverse or land on a symlink escaping `boundaryRoot`.
 *
 * @param {string} boundaryRoot - Real absolute directory boundary
 * @param {string} relativePosixPath - Relative POSIX path inside boundaryRoot
 * @param {object} [context]
 * @param {string} [context.target]
 * @param {string} [context.stage='deploy']
 * @returns {Promise<string>} Resolved absolute path guaranteed inside boundaryRoot
 */
export async function assertNoSymlinkEscapeInside(boundaryRoot, relativePosixPath, context = {}) {
  const safeRel = assertSafeRelativePosixPath(relativePosixPath, context);
  const realBoundary = await fs.realpath(boundaryRoot);
  const segments = safeRel.split('/');
  let current = realBoundary;

  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i]);
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) {
        throw new DeployError(
          `Refusing to follow symbolic link at "${safeRel}" inside destination.`,
          {
            code: 'SYMLINK_ESCAPE',
            stage: context.stage ?? 'deploy',
            target: context.target,
            path: current,
            hint: 'Remove symbolic links inside the deployment destination before deploying.',
          },
        );
      }
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        // Remaining segments do not exist yet; safe to proceed
        break;
      }
      throw err;
    }
  }

  const finalPath = path.join(realBoundary, ...segments);
  if (!isSameOrInside(finalPath, realBoundary) || finalPath === realBoundary) {
    throw new DeployError(`Resolved path "${safeRel}" escapes destination boundary.`, {
      code: 'SYMLINK_ESCAPE',
      stage: context.stage ?? 'deploy',
      target: context.target,
      path: finalPath,
    });
  }
  return finalPath;
}

/**
 * Validate a local folder destination path against root, overlap, and symlink escape rules.
 *
 * @param {string} rawDestPath - Raw options.path (relative to projectRoot or absolute)
 * @param {object} params
 * @param {string} params.projectRoot - Absolute project root
 * @param {string} [params.outputRoot] - Absolute build output directory
 * @param {Record<string, string>} [params.projectPaths] - Additional resolved project directories
 * @param {string} [params.target]
 * @param {string} [params.stage='validate']
 * @returns {Promise<{ resolvedPath: string, canonicalPath: string }>}
 */
export async function validateLocalDestination(rawDestPath, params) {
  const stage = params.stage ?? 'validate';
  if (typeof rawDestPath !== 'string' || rawDestPath.trim().length === 0 || CONTROL_CHAR_RE.test(rawDestPath)) {
    throw new DeployError('folder adapter requires a non-empty options.path string.', {
      code: 'INVALID_DESTINATION',
      stage,
      target: params.target,
      plugin: 'folder',
      hint: 'Configure options.path to a destination directory outside the project root, e.g. "../site".',
    });
  }

  const resolvedPath = path.resolve(params.projectRoot, rawDestPath);

  if (isFilesystemRoot(resolvedPath)) {
    throw new DeployError(`Refusing to deploy to filesystem root "${resolvedPath}".`, {
      code: 'UNSAFE_DESTINATION',
      stage,
      target: params.target,
      plugin: 'folder',
      path: resolvedPath,
      hint: 'Choose a dedicated subdirectory for deployment.',
    });
  }

  // Check if destination itself is a symlink pointing elsewhere
  try {
    const destLstat = await fs.lstat(resolvedPath);
    if (destLstat.isSymbolicLink()) {
      throw new DeployError(`Refusing to deploy to symbolic link destination "${resolvedPath}".`, {
        code: 'SYMLINK_ESCAPE',
        stage,
        target: params.target,
        plugin: 'folder',
        path: resolvedPath,
        hint: 'Point options.path directly to a real directory, not a symbolic link.',
      });
    }
    if (!destLstat.isDirectory()) {
      throw new DeployError(`Destination "${resolvedPath}" exists and is not a directory.`, {
        code: 'INVALID_DESTINATION',
        stage,
        target: params.target,
        plugin: 'folder',
        path: resolvedPath,
      });
    }
  } catch (err) {
    if (!(err && err.code === 'ENOENT')) {
      throw err;
    }
  }

  const { canonicalPath } = await resolveCanonicalPath(resolvedPath);
  if (isFilesystemRoot(canonicalPath)) {
    throw new DeployError(`Refusing to deploy to filesystem root "${canonicalPath}".`, {
      code: 'UNSAFE_DESTINATION',
      stage,
      target: params.target,
      plugin: 'folder',
      path: canonicalPath,
    });
  }

  const { canonicalPath: canonicalProjectRoot } = await resolveCanonicalPath(params.projectRoot);
  if (pathsOverlap(canonicalPath, canonicalProjectRoot)) {
    throw new DeployError(
      `Refusing to deploy to "${canonicalPath}" because it overlaps the project directory "${canonicalProjectRoot}".`,
      {
        code: 'OVERLAPPING_DESTINATION',
        stage,
        target: params.target,
        plugin: 'folder',
        path: canonicalPath,
        hint: 'Deploy to a directory outside the project root (for example "../site").',
      },
    );
  }

  if (params.outputRoot) {
    const { canonicalPath: canonicalOutput } = await resolveCanonicalPath(params.outputRoot);
    if (pathsOverlap(canonicalPath, canonicalOutput)) {
      throw new DeployError(
        `Refusing to deploy to "${canonicalPath}" because it overlaps the build output directory "${canonicalOutput}".`,
        {
          code: 'OVERLAPPING_DESTINATION',
          stage,
          target: params.target,
          plugin: 'folder',
          path: canonicalPath,
          hint: 'Choose a destination directory outside paths.output.',
        },
      );
    }
  }

  if (params.projectPaths) {
    for (const [key, dirPath] of Object.entries(params.projectPaths)) {
      if (!dirPath) {
        continue;
      }
      const { canonicalPath: canonicalDir } = await resolveCanonicalPath(dirPath);
      if (pathsOverlap(canonicalPath, canonicalDir)) {
        throw new DeployError(
          `Refusing to deploy to "${canonicalPath}" because it overlaps project directory paths.${key} ("${canonicalDir}").`,
          {
            code: 'OVERLAPPING_DESTINATION',
            stage,
            target: params.target,
            plugin: 'folder',
            path: canonicalPath,
          },
        );
      }
    }
  }

  return { resolvedPath, canonicalPath };
}

/**
 * Validate an SSH host alias, hostname, or IP address.
 *
 * @param {unknown} host
 * @param {object} [context]
 * @param {string} [context.plugin]
 * @param {string} [context.target]
 * @returns {string}
 */
export function validateSshHost(host, context = {}) {
  if (typeof host !== 'string' || host.trim().length === 0) {
    throw new DeployError(`${context.plugin ?? 'ssh'} adapter requires a non-empty options.host string.`, {
      code: 'INVALID_HOST',
      stage: 'validate',
      target: context.target,
      plugin: context.plugin,
      hint: 'Set options.host to an SSH config alias, hostname, or IP address.',
    });
  }
  if (host !== host.trim() || CONTROL_CHAR_RE.test(host) || host.startsWith('-')) {
    throw new DeployError(`Invalid SSH host "${host}": must not contain whitespace, control characters, or start with "-".`, {
      code: 'INVALID_HOST',
      stage: 'validate',
      target: context.target,
      plugin: context.plugin,
    });
  }
  if (net.isIPv6(host)) {
    return host;
  }
  if (!SSH_HOST_ALIAS_RE.test(host) || host.includes('..')) {
    throw new DeployError(
      `Invalid SSH host "${host}": use a valid SSH host alias, DNS hostname, or IP address without user@ prefixes or shell characters.`,
      {
        code: 'INVALID_HOST',
        stage: 'validate',
        target: context.target,
        plugin: context.plugin,
      },
    );
  }
  return host;
}

/**
 * Validate an optional SSH username.
 *
 * @param {unknown} user
 * @param {object} [context]
 * @returns {string | undefined}
 */
export function validateSshUser(user, context = {}) {
  if (user === undefined) {
    return undefined;
  }
  if (typeof user !== 'string' || !SSH_USER_RE.test(user) || user.startsWith('-')) {
    throw new DeployError(`Invalid SSH user "${String(user)}".`, {
      code: 'INVALID_USER',
      stage: 'validate',
      target: context.target,
      plugin: context.plugin,
    });
  }
  return user;
}

/**
 * Validate an optional TCP port number.
 *
 * @param {unknown} port
 * @param {object} [context]
 * @returns {number | undefined}
 */
export function validatePort(port, context = {}) {
  if (port === undefined) {
    return undefined;
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new DeployError(`Invalid port "${String(port)}": must be an integer between 1 and 65535.`, {
      code: 'INVALID_PORT',
      stage: 'validate',
      target: context.target,
      plugin: context.plugin,
    });
  }
  return port;
}

/**
 * Validate and normalize a remote POSIX deployment path (`/...` or `~/...`).
 * Rejects root (`/`), home root (`~` or `~/`), relative paths without `~/`, traversal segments,
 * and unsafe shell/glob metacharacters.
 *
 * @param {unknown} remotePath
 * @param {object} [context]
 * @param {string} [context.plugin]
 * @param {string} [context.target]
 * @returns {string} Normalized remote path without trailing slash (e.g. `~/public_html/docs` or `/var/www/docs`)
 */
export function validateRemotePath(remotePath, context = {}) {
  if (typeof remotePath !== 'string' || remotePath.length === 0) {
    throw new DeployError(`${context.plugin ?? 'remote'} adapter requires a non-empty options.path string.`, {
      code: 'INVALID_REMOTE_PATH',
      stage: 'validate',
      target: context.target,
      plugin: context.plugin,
      hint: 'Set options.path to an absolute path ("/var/www/docs") or home-relative path ("~/public_html/docs").',
    });
  }
  if (CONTROL_CHAR_RE.test(remotePath) || remotePath.includes('\\')) {
    throw new DeployError(`Invalid remote path "${remotePath}": control characters and backslashes are forbidden.`, {
      code: 'INVALID_REMOTE_PATH',
      stage: 'validate',
      target: context.target,
      plugin: context.plugin,
      path: remotePath,
    });
  }

  let prefix;
  let rest;
  if (remotePath.startsWith('~/')) {
    prefix = '~/';
    rest = remotePath.slice(2);
  } else if (remotePath === '~') {
    throw new DeployError('Refusing to deploy to remote home root "~".', {
      code: 'UNSAFE_DESTINATION',
      stage: 'validate',
      target: context.target,
      plugin: context.plugin,
      path: remotePath,
      hint: 'Specify a dedicated subdirectory under home, e.g. "~/public_html/docs".',
    });
  } else if (remotePath.startsWith('/')) {
    prefix = '/';
    rest = remotePath.slice(1);
  } else {
    throw new DeployError(
      `Invalid remote path "${remotePath}": must start with "/" or "~/".`,
      {
        code: 'INVALID_REMOTE_PATH',
        stage: 'validate',
        target: context.target,
        plugin: context.plugin,
        path: remotePath,
      },
    );
  }

  // Strip a single optional trailing slash
  if (rest.endsWith('/')) {
    rest = rest.slice(0, -1);
  }

  if (rest.length === 0) {
    throw new DeployError(`Refusing to deploy to remote root "${remotePath}".`, {
      code: 'UNSAFE_DESTINATION',
      stage: 'validate',
      target: context.target,
      plugin: context.plugin,
      path: remotePath,
      hint: 'Specify a dedicated subdirectory, not "/" or "~/".',
    });
  }

  const segments = rest.split('/');
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg === '..') {
      throw new DeployError(
        `Invalid remote path "${remotePath}": contains empty or traversal segment.`,
        {
          code: 'INVALID_REMOTE_PATH',
          stage: 'validate',
          target: context.target,
          plugin: context.plugin,
          path: remotePath,
        },
      );
    }
    if (!REMOTE_SEGMENT_RE.test(seg) || seg.startsWith('-')) {
      throw new DeployError(
        `Invalid remote path segment "${seg}" in "${remotePath}": only [A-Za-z0-9._+-] characters are permitted (and segments cannot start with "-").`,
        {
          code: 'INVALID_REMOTE_PATH',
          stage: 'validate',
          target: context.target,
          plugin: context.plugin,
          path: remotePath,
        },
      );
    }
  }

  return `${prefix}${segments.join('/')}`;
}
