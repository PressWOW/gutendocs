import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { DeployError } from '../errors.js';
import { hashFileSha256 } from '../manifest.js';
import {
  assertNoSymlinkEscapeInside,
  isFilesystemRoot,
  isSameOrInside,
  validateLocalDestination,
} from '../safety.js';

const ALLOWED_KEYS = new Set(['path', 'exclude']);

/**
 * Validate `folder` adapter options.
 *
 * @param {unknown} options
 */
function validate(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new DeployError('folder adapter requires an options object with "path".', {
      code: 'INVALID_OPTIONS',
      stage: 'validate',
      plugin: 'folder',
    });
  }

  for (const key of Object.keys(options)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new DeployError(`Unknown option "${key}" for folder adapter.`, {
        code: 'UNKNOWN_OPTION',
        stage: 'validate',
        plugin: 'folder',
        hint: 'Allowed folder options are: path, exclude.',
      });
    }
  }

  const rawPath = /** @type {Record<string, unknown>} */ (options).path;
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0 || /[\u0000-\u001f\u007f]/.test(rawPath)) {
    throw new DeployError('folder adapter requires a non-empty options.path string.', {
      code: 'INVALID_DESTINATION',
      stage: 'validate',
      plugin: 'folder',
      hint: 'Set options.path to a destination directory outside the project root, e.g. "../site".',
    });
  }

  if (path.isAbsolute(rawPath) && isFilesystemRoot(rawPath)) {
    throw new DeployError(`Refusing to deploy to filesystem root "${rawPath}".`, {
      code: 'UNSAFE_DESTINATION',
      stage: 'validate',
      plugin: 'folder',
      path: rawPath,
      hint: 'Choose a dedicated subdirectory for deployment.',
    });
  }
}

/**
 * Safely ensure all intermediate parent directories for `relPath` exist under `destRoot`
 * without ever following a symbolic link.
 *
 * @param {string} destRoot - Real absolute destination directory
 * @param {string} relPath - Validated relative POSIX file path
 * @param {string | undefined} target
 */
async function ensureSafeParentDirs(destRoot, relPath, target) {
  const segments = relPath.split('/');
  segments.pop(); // drop filename
  let current = destRoot;

  for (const segment of segments) {
    current = path.join(current, segment);
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) {
        throw new DeployError(
          `Refusing to traverse symbolic link directory "${path.relative(destRoot, current)}" inside destination.`,
          {
            code: 'SYMLINK_ESCAPE',
            stage: 'deploy',
            target,
            plugin: 'folder',
            path: current,
          },
        );
      }
      if (!stat.isDirectory()) {
        throw new DeployError(
          `Cannot create directory "${path.relative(destRoot, current)}": a file exists at that path.`,
          {
            code: 'DESTINATION_CONFLICT',
            stage: 'deploy',
            target,
            plugin: 'folder',
            path: current,
          },
        );
      }
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        await fs.mkdir(current, { mode: 0o755 });
        continue;
      }
      throw err;
    }
  }
}

/**
 * Copy a file from `srcFile` to a sibling temp file beside `destFile` and atomically rename into place.
 *
 * @param {string} srcFile
 * @param {string} destFile
 * @param {AbortSignal | undefined} signal
 */
async function stageAndRenameFile(srcFile, destFile, signal) {
  const dir = path.dirname(destFile);
  const tmpFile = path.join(
    dir,
    `.${path.basename(destFile)}.gutendocs-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
  );

  try {
    await pipeline(
      createReadStream(srcFile),
      createWriteStream(tmpFile, { mode: 0o644 }),
      signal ? { signal } : undefined,
    );
    await fs.chmod(tmpFile, 0o644);
    await fs.rename(tmpFile, destFile);
  } catch (err) {
    await fs.unlink(tmpFile).catch(() => {});
    throw err;
  }
}

/**
 * Remove now-empty parent directories strictly inside `destRoot`.
 *
 * @param {string} destRoot
 * @param {string} deletedFile
 */
async function pruneEmptyParents(destRoot, deletedFile) {
  let cursor = path.dirname(deletedFile);
  while (cursor !== destRoot && isSameOrInside(cursor, destRoot)) {
    try {
      const stat = await fs.lstat(cursor);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        break;
      }
      const entries = await fs.readdir(cursor);
      if (entries.length > 0) {
        break;
      }
      await fs.rmdir(cursor);
      cursor = path.dirname(cursor);
    } catch {
      break;
    }
  }
}

/**
 * Built-in local folder deployment adapter.
 */
const folderAdapter = {
  version: 1,
  validate,

  /**
   * Compute canonical destination key for state tracking.
   *
   * @param {Record<string, unknown>} options
   * @param {{ projectRoot: string, outputRoot?: string, projectPaths?: Record<string, string>, target?: string }} context
   * @returns {Promise<string>}
   */
  async resolveDestinationKey(options, context) {
    const { canonicalPath } = await validateLocalDestination(/** @type {string} */ (options.path), {
      projectRoot: context.projectRoot,
      outputRoot: context.outputRoot,
      projectPaths: context.projectPaths,
      target: context.target,
      stage: 'validate',
    });
    return `folder:${canonicalPath}`;
  },

  /**
   * Deploy files to a local directory with sibling temp staging and atomic renames.
   *
   * @param {object} ctx
   * @param {string} ctx.root
   * @param {readonly { path: string, size: number, sha256: string }[]} ctx.files
   * @param {Record<string, unknown>} ctx.options
   * @param {boolean} ctx.dryRun
   * @param {AbortSignal} [ctx.signal]
   * @param {(message: string) => void} [ctx.log]
   * @param {readonly string[]} [ctx.deletePaths]
   * @param {string} [ctx.projectRoot]
   * @param {Record<string, string>} [ctx.projectPaths]
   * @param {string} [ctx.target]
   */
  async deploy({
    root,
    files,
    options,
    dryRun,
    signal,
    log = () => {},
    deletePaths = [],
    projectRoot = path.dirname(root),
    projectPaths,
    target,
  }) {
    if (signal?.aborted) {
      throw new DeployError('Folder deployment aborted before starting.', {
        code: 'DEPLOY_ABORTED',
        stage: 'deploy',
        target,
        plugin: 'folder',
      });
    }

    const { canonicalPath: destRoot } = await validateLocalDestination(
      /** @type {string} */ (options.path),
      {
        projectRoot,
        outputRoot: root,
        projectPaths,
        target,
        stage: 'deploy',
      },
    );

    let destExists = false;
    try {
      const stat = await fs.lstat(destRoot);
      if (stat.isSymbolicLink()) {
        throw new DeployError(`Refusing to deploy to symbolic link destination "${destRoot}".`, {
          code: 'SYMLINK_ESCAPE',
          stage: 'deploy',
          target,
          plugin: 'folder',
          path: destRoot,
        });
      }
      destExists = stat.isDirectory();
    } catch (err) {
      if (!(err && err.code === 'ENOENT')) {
        throw err;
      }
    }

    /** @type {Array<{ path: string, size: number, sha256: string }>} */
    const toAdd = [];
    /** @type {Array<{ path: string, size: number, sha256: string }>} */
    const toUpdate = [];
    /** @type {string[]} */
    const unchanged = [];
    /** @type {string[]} */
    const toDelete = [];

    for (const file of files) {
      if (signal?.aborted) {
        throw new DeployError('Folder deployment aborted while planning changes.', {
          code: 'DEPLOY_ABORTED',
          stage: 'deploy',
          target,
          plugin: 'folder',
        });
      }

      if (!destExists) {
        toAdd.push(file);
        continue;
      }

      const destFile = await assertNoSymlinkEscapeInside(destRoot, file.path, {
        target,
        stage: 'deploy',
      });

      try {
        const stat = await fs.lstat(destFile);
        if (stat.isSymbolicLink()) {
          throw new DeployError(`Refusing to overwrite symbolic link at "${file.path}".`, {
            code: 'SYMLINK_ESCAPE',
            stage: 'deploy',
            target,
            plugin: 'folder',
            path: destFile,
          });
        }
        if (stat.isDirectory()) {
          throw new DeployError(`Cannot overwrite directory at "${file.path}" with a file.`, {
            code: 'DESTINATION_CONFLICT',
            stage: 'deploy',
            target,
            plugin: 'folder',
            path: destFile,
          });
        }
        if (stat.size === file.size) {
          const existingHash = await hashFileSha256(destFile);
          if (existingHash === file.sha256) {
            unchanged.push(file.path);
            continue;
          }
        }
        toUpdate.push(file);
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          toAdd.push(file);
        } else {
          throw err;
        }
      }
    }

    const effectiveDeletePaths = options.delete === true ? deletePaths : [];
    if (destExists) {
      for (const relPath of effectiveDeletePaths) {
        const destFile = await assertNoSymlinkEscapeInside(destRoot, relPath, {
          target,
          stage: 'deploy',
        });
        try {
          const stat = await fs.lstat(destFile);
          if (stat.isSymbolicLink()) {
            throw new DeployError(`Refusing to delete symbolic link at "${relPath}".`, {
              code: 'SYMLINK_ESCAPE',
              stage: 'deploy',
              target,
              plugin: 'folder',
              path: destFile,
            });
          }
          if (stat.isFile()) {
            toDelete.push(relPath);
          }
        } catch (err) {
          if (!(err && err.code === 'ENOENT')) {
            throw err;
          }
        }
      }
    }

    if (dryRun) {
      for (const f of toAdd) {
        log(`[dry-run] + ${f.path}`);
      }
      for (const f of toUpdate) {
        log(`[dry-run] ~ ${f.path}`);
      }
      for (const p of toDelete) {
        log(`[dry-run] - ${p}`);
      }
      log(
        `[dry-run] folder ${destRoot}: ${toAdd.length} add, ${toUpdate.length} update, ${toDelete.length} delete, ${unchanged.length} unchanged`,
      );
      return {
        dryRun: true,
        added: toAdd.map((f) => f.path),
        updated: toUpdate.map((f) => f.path),
        deleted: [...toDelete],
        unchanged,
        affectedFiles: [],
      };
    }

    /** @type {string[]} */
    const affectedFiles = [];
    /** @type {string[]} */
    const addedDone = [];
    /** @type {string[]} */
    const updatedDone = [];
    /** @type {string[]} */
    const deletedDone = [];

    try {
      await fs.mkdir(destRoot, { recursive: true, mode: 0o755 });
      const realDestRoot = await fs.realpath(destRoot);

      for (const entry of [
        ...toAdd.map((f) => ({ file: f, kind: 'add' })),
        ...toUpdate.map((f) => ({ file: f, kind: 'update' })),
      ]) {
        if (signal?.aborted) {
          throw new DeployError(
            `Folder deployment aborted after modifying ${affectedFiles.length} file(s).`,
            {
              code: 'DEPLOY_ABORTED',
              stage: 'deploy',
              target,
              plugin: 'folder',
              path: realDestRoot,
              affectedFiles,
            },
          );
        }

        const relPath = entry.file.path;
        await ensureSafeParentDirs(realDestRoot, relPath, target);
        const destFile = await assertNoSymlinkEscapeInside(realDestRoot, relPath, {
          target,
          stage: 'deploy',
        });
        const srcFile = path.join(root, ...relPath.split('/'));

        await stageAndRenameFile(srcFile, destFile, signal);
        affectedFiles.push(relPath);
        if (entry.kind === 'add') {
          addedDone.push(relPath);
        } else {
          updatedDone.push(relPath);
        }
      }

      for (const relPath of toDelete) {
        if (signal?.aborted) {
          throw new DeployError(
            `Folder deployment aborted during cleanup after modifying ${affectedFiles.length} file(s).`,
            {
              code: 'DEPLOY_ABORTED',
              stage: 'deploy',
              target,
              plugin: 'folder',
              path: realDestRoot,
              affectedFiles,
            },
          );
        }

        const destFile = await assertNoSymlinkEscapeInside(realDestRoot, relPath, {
          target,
          stage: 'deploy',
        });
        const stat = await fs.lstat(destFile);
        if (!stat.isFile()) {
          continue;
        }
        await fs.unlink(destFile);
        affectedFiles.push(relPath);
        deletedDone.push(relPath);
        await pruneEmptyParents(realDestRoot, destFile);
      }

      log(
        `Deployed to ${realDestRoot}: ${addedDone.length} added, ${updatedDone.length} updated, ${deletedDone.length} deleted, ${unchanged.length} unchanged`,
      );

      return {
        dryRun: false,
        added: addedDone,
        updated: updatedDone,
        deleted: deletedDone,
        unchanged,
        affectedFiles,
      };
    } catch (err) {
      if (err instanceof DeployError) {
        throw new DeployError(err.message, {
          code: err.code,
          stage: err.stage,
          target: err.target ?? target,
          plugin: 'folder',
          path: err.path ?? destRoot,
          hint: err.hint,
          affectedFiles: [...new Set([...err.affectedFiles, ...affectedFiles])],
          cause: err.cause ?? err,
        });
      }
      const isAbort = err && (err.name === 'AbortError' || err.code === 'ABORT_ERR' || signal?.aborted);
      throw new DeployError(
        isAbort
          ? `Folder deployment aborted after modifying ${affectedFiles.length} file(s).`
          : `Folder deployment failed: ${err instanceof Error ? err.message : String(err)}`,
        {
          code: isAbort ? 'DEPLOY_ABORTED' : 'DEPLOY_FAILED',
          stage: 'deploy',
          target,
          plugin: 'folder',
          path: destRoot,
          affectedFiles,
          cause: err,
        },
      );
    }
  },
};

export default folderAdapter;
