import path from 'node:path';
import { DeployError } from './errors.js';

const GLOB_META_RE = /[*?[\]{}]/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/**
 * Validate and normalize project-style exclude glob patterns relative to build output.
 *
 * Supported forms:
 * - Relative POSIX globs: `*.map`, `**\/*.map`, `assets/*.png`, `drafts/**`
 * - Root-anchored globs: `/robots.txt`, `/internal/**`
 * - Directory prefixes: `internal/` (matches `internal/**`), or plain directory segment `internal`
 *
 * @param {unknown} exclude
 * @param {object} [context]
 * @param {string} [context.target]
 * @returns {string[]} Normalized pattern list
 */
export function validateExcludePatterns(exclude, context = {}) {
  if (exclude === undefined) {
    return [];
  }
  if (!Array.isArray(exclude)) {
    throw new DeployError('options.exclude must be an array of glob strings.', {
      code: 'INVALID_EXCLUDE',
      stage: 'validate',
      target: context.target,
      hint: 'Set options.exclude to an array of relative POSIX glob patterns, e.g. ["**/*.map", "internal/**"].',
    });
  }

  /** @type {string[]} */
  const normalized = [];
  for (let i = 0; i < exclude.length; i += 1) {
    const raw = exclude[i];
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      throw new DeployError(`options.exclude[${i}] must be a non-empty string.`, {
        code: 'INVALID_EXCLUDE',
        stage: 'validate',
        target: context.target,
      });
    }
    if (CONTROL_CHAR_RE.test(raw)) {
      throw new DeployError(`options.exclude[${i}] contains invalid control characters.`, {
        code: 'INVALID_EXCLUDE',
        stage: 'validate',
        target: context.target,
      });
    }
    if (raw.includes('\\')) {
      throw new DeployError(`options.exclude[${i}] must use POSIX forward slashes ("/"), not backslashes.`, {
        code: 'INVALID_EXCLUDE',
        stage: 'validate',
        target: context.target,
      });
    }
    if (/^[a-zA-Z]:/.test(raw)) {
      throw new DeployError(`options.exclude[${i}] must be relative to output, not drive-qualified.`, {
        code: 'INVALID_EXCLUDE',
        stage: 'validate',
        target: context.target,
      });
    }

    // Strip leading ./ or / (leading / anchors to output root)
    let pattern = raw;
    while (pattern.startsWith('./')) {
      pattern = pattern.slice(2);
    }
    if (pattern.startsWith('/')) {
      pattern = pattern.slice(1);
    }

    if (pattern.length === 0 || pattern === '/') {
      throw new DeployError(`options.exclude[${i}] cannot exclude the entire output root.`, {
        code: 'INVALID_EXCLUDE',
        stage: 'validate',
        target: context.target,
      });
    }

    const segments = pattern.split('/');
    for (const seg of segments) {
      if (seg === '..') {
        throw new DeployError(`options.exclude[${i}] cannot contain parent traversal (".."): ${raw}`, {
          code: 'INVALID_EXCLUDE',
          stage: 'validate',
          target: context.target,
        });
      }
    }

    normalized.push(pattern);
  }

  return normalized;
}

/**
 * Compile validated exclude patterns into a fast predicate for relative POSIX file paths.
 *
 * @param {string[]} patterns
 * @returns {(relativePosixPath: string) => boolean}
 */
export function compileExcludeMatcher(patterns) {
  if (!patterns || patterns.length === 0) {
    return () => false;
  }

  /** @type {Array<(p: string) => boolean>} */
  const checks = [];

  for (const pattern of patterns) {
    if (pattern.endsWith('/')) {
      const dirPrefix = pattern.slice(0, -1);
      if (!GLOB_META_RE.test(dirPrefix)) {
        // Plain directory prefix matches everything inside, including dotfiles (e.g. internal/.htaccess)
        checks.push((filePath) => filePath.startsWith(pattern));
      } else {
        // Glob directory prefix matches if any ancestor directory of filePath matches dirPrefix
        checks.push((filePath) => {
          let slashIdx = filePath.indexOf('/');
          while (slashIdx !== -1) {
            if (path.posix.matchesGlob(filePath.slice(0, slashIdx), dirPrefix)) {
              return true;
            }
            slashIdx = filePath.indexOf('/', slashIdx + 1);
          }
          return false;
        });
      }
      continue;
    }

    // Plain literal path without glob syntax also matches as a directory prefix
    if (!GLOB_META_RE.test(pattern)) {
      const prefix = `${pattern}/`;
      checks.push((filePath) => filePath === pattern || filePath.startsWith(prefix));
      continue;
    }

    checks.push((filePath) => path.posix.matchesGlob(filePath, pattern));
  }

  return (relativePosixPath) => {
    for (const check of checks) {
      if (check(relativePosixPath)) {
        return true;
      }
    }
    return false;
  };
}

/**
 * Filter a sorted list of manifest file entries using project-style exclude globs.
 *
 * @template {{ path: string }} T
 * @param {readonly T[]} files
 * @param {string[]} excludePatterns
 * @returns {{ included: T[], excluded: T[] }}
 */
export function filterExcludedFiles(files, excludePatterns) {
  const isExcluded = compileExcludeMatcher(excludePatterns);
  /** @type {T[]} */
  const included = [];
  /** @type {T[]} */
  const excluded = [];

  for (const file of files) {
    if (isExcluded(file.path)) {
      excluded.push(file);
    } else {
      included.push(file);
    }
  }

  return { included, excluded };
}
