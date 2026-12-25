import { createHash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { resolveStaticFiles } from '../config/index.js';
import { BuildError } from './errors.js';
import { normalizeRoute, routeToOutputRelPath } from './html-utils.js';
import { findForbiddenArtifactReason } from './staging.js';

/**
 * Validate that configured `staticFiles` basenames do not collide (case-insensitively)
 * with any document route output path or redirect stub top-level segment.
 *
 * @param {object} config
 * @param {Array<object>} [documents=[]]
 * @param {Array<{ from: string, to?: string }>} [redirects=[]]
 */
export function validateStaticFileCollisions(config, documents = [], redirects = []) {
  if (!Array.isArray(config?.staticFiles) || config.staticFiles.length === 0) {
    return;
  }

  const staticByLower = new Map();
  for (const name of config.staticFiles) {
    staticByLower.set(String(name).toLowerCase(), name);
  }

  for (const doc of documents ?? []) {
    const outputRelPath = doc?.outputRelPath
      ? String(doc.outputRelPath).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
      : routeToOutputRelPath(normalizeRoute(doc?.route ?? '/'));
    const firstSegment = outputRelPath.split('/')[0].toLowerCase();
    if (staticByLower.has(firstSegment)) {
      const staticName = staticByLower.get(firstSegment);
      throw new BuildError(
        `Document route "${doc?.route ?? outputRelPath}" (${doc?.relPath ?? outputRelPath}) collides with static file "${staticName}".`,
        {
          stage: 'build',
          path: doc?.relPath ?? outputRelPath,
          target: staticName,
          hint: `Rename the document route or remove "${staticName}" from "staticFiles".`,
        },
      );
    }
  }

  for (const redirect of redirects ?? []) {
    if (!redirect?.from) continue;
    const outputRelPath = routeToOutputRelPath(normalizeRoute(redirect.from));
    const firstSegment = outputRelPath.split('/')[0].toLowerCase();
    if (staticByLower.has(firstSegment)) {
      const staticName = staticByLower.get(firstSegment);
      throw new BuildError(
        `Redirect stub "${outputRelPath}" (from "${redirect.from}") collides with static file "${staticName}".`,
        {
          stage: 'build',
          path: outputRelPath,
          target: staticName,
          hint: `Remove or rename the colliding alias or remove "${staticName}" from "staticFiles".`,
        },
      );
    }
  }
}

/**
 * Copy explicitly listed project-root `static/` files verbatim into `stagingDir`
 * with exclusive writes (`wx`). Call after `writeRedirectStubs` and before `atomicSwapWithManifest`.
 *
 * @param {string} stagingDir
 * @param {object} config
 * @returns {Array<{ name: string, sourcePath: string, outputRelPath: string, bytes: number, sha256: string }>}
 */
export function writeStaticFiles(stagingDir, config) {
  if (!Array.isArray(config?.staticFiles) || config.staticFiles.length === 0) {
    return [];
  }

  const stagingStat = lstatSync(stagingDir, { throwIfNoEntry: false });
  if (!stagingStat || stagingStat.isSymbolicLink() || !stagingStat.isDirectory()) {
    throw new BuildError(
      `Staging directory "${stagingDir}" must be a real directory (not a symbolic link or missing path).`,
      {
        stage: 'build',
        path: stagingDir,
      },
    );
  }

  const resolved = resolveStaticFiles(config);
  const realStaging = realpathSync(stagingDir);
  const existingLower = new Set(readdirSync(realStaging).map((entry) => entry.toLowerCase()));
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  const written = [];

  for (const { name, sourcePath } of resolved) {
    const forbiddenReason = findForbiddenArtifactReason(name, name);
    if (forbiddenReason) {
      throw new BuildError(
        `Forbidden static file "${name}": ${forbiddenReason}.`,
        {
          stage: 'build',
          path: name,
          target: name,
        },
      );
    }

    const lowerName = name.toLowerCase();
    if (existingLower.has(lowerName)) {
      throw new BuildError(
        `Static file "${name}" collides with an existing generated file or directory in staging output.`,
        {
          stage: 'build',
          path: name,
          target: name,
          hint: `Rename or remove the colliding output path or remove "${name}" from "staticFiles".`,
        },
      );
    }

    let fd = -1;
    let bytes;
    try {
      try {
        fd = openSync(sourcePath, openFlags);
      } catch (err) {
        if (err && err.code === 'ELOOP') {
          throw new BuildError(
            `Unsafe static file "static/${name}": symbolic links are not allowed.`,
            {
              stage: 'build',
              path: name,
              target: name,
              cause: err,
            },
          );
        }
        throw err;
      }
      const stat = fstatSync(fd);
      if (!stat.isFile()) {
        throw new BuildError(
          `Unsafe static file "static/${name}": expected a regular file.`,
          {
            stage: 'build',
            path: name,
            target: name,
          },
        );
      }
      bytes = readFileSync(fd);
    } finally {
      if (fd !== -1) {
        closeSync(fd);
      }
    }

    const destAbsPath = path.join(realStaging, name);
    try {
      writeFileSync(destAbsPath, bytes, { flag: 'wx', mode: 0o644 });
    } catch (err) {
      if (err && (err.code === 'EEXIST' || err.code === 'EISDIR' || err.code === 'ENOTDIR')) {
        throw new BuildError(
          `Static file "${name}" collides with an existing generated file or directory in staging output.`,
          {
            stage: 'build',
            path: name,
            target: name,
            hint: `Rename or remove the colliding output path or remove "${name}" from "staticFiles".`,
            cause: err,
          },
        );
      }
      throw err;
    }

    existingLower.add(lowerName);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    written.push({
      name,
      sourcePath,
      outputRelPath: name,
      bytes: bytes.length,
      sha256,
    });
  }

  return written;
}
