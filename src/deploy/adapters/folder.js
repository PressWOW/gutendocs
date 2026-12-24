import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { DeployError } from '../errors.js';
import { hashFileSha256 } from '../manifest.js';
import { runRedirectRulesPreflight } from '../redirects.js';
import {
  assertNoSymlinkEscapeInside,
  assertSafeRelativePosixPath,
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
async function ensureSafeParentDirs(destRoot, relPath, target, verifiedDirs = null) {
  const segments = relPath.split('/');
  segments.pop(); // drop filename
  let current = destRoot;

  for (const segment of segments) {
    current = path.join(current, segment);
    if (verifiedDirs && verifiedDirs.has(current)) {
      continue;
    }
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
      verifiedDirs?.add(current);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        await fs.mkdir(current, { mode: 0o755 });
        verifiedDirs?.add(current);
        continue;
      }
      throw err;
    }
  }
}

/**
 * Verify all existing parent directory components of `relPath` under `realDestRoot` are real directories
 * (caching verified dirs and missing subtrees) and return the leaf path + whether parents exist.
 *
 * @param {string} realDestRoot
 * @param {string} relPath
 * @param {string | undefined} target
 * @param {Set<string>} verifiedDirs
 * @param {Set<string>} missingDirs
 * @returns {Promise<{ destFile: string, parentMissing: boolean }>}
 */
async function resolveVerifiedDestLeaf(realDestRoot, relPath, target, verifiedDirs, missingDirs) {
  const safeRel = assertSafeRelativePosixPath(relPath, { stage: 'deploy', target });
  const segments = safeRel.split('/');
  const destFile = path.join(realDestRoot, ...segments);
  let current = realDestRoot;

  for (let i = 0; i < segments.length - 1; i += 1) {
    current = path.join(current, segments[i]);
    if (verifiedDirs.has(current)) {
      continue;
    }
    if (missingDirs.has(current)) {
      return { destFile, parentMissing: true };
    }
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) {
        throw new DeployError(
          `Refusing to traverse symbolic link at "${path.relative(realDestRoot, current)}" inside destination.`,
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
          `Cannot traverse "${path.relative(realDestRoot, current)}": a file exists at that path.`,
          {
            code: 'DESTINATION_CONFLICT',
            stage: 'deploy',
            target,
            plugin: 'folder',
            path: current,
          },
        );
      }
      verifiedDirs.add(current);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        missingDirs.add(current);
        return { destFile, parentMissing: true };
      }
      throw err;
    }
  }

  return { destFile, parentMissing: false };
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
      createWriteStream(tmpFile, { flags: 'wx', mode: 0o644 }),
      ...(signal ? [{ signal }] : []),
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
  capabilities: Object.freeze({
    redirects: Object.freeze({
      formats: Object.freeze(['html', 'htaccess', '_redirects']),
      default: 'html',
    }),
  }),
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
    redirectRulesGuard = null,
    onProgress = null,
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

    const preflight = await runRedirectRulesPreflight({
      guard: redirectRulesGuard,
      target,
      plugin: 'folder',
      inspectPath: async (relPath) => {
        if (!destExists) {
          return { status: 'absent' };
        }
        const safeRel = assertSafeRelativePosixPath(relPath, { stage: 'deploy', target });
        const destFile = path.join(destRoot, ...safeRel.split('/'));
        try {
          const stat = await fs.lstat(destFile);
          if (stat.isSymbolicLink()) {
            return { status: 'symlink', path: destFile };
          }
          if (!stat.isFile()) {
            return { status: 'non_file', path: destFile };
          }
          const sha256 = await hashFileSha256(destFile);
          return { status: 'file', sha256, path: destFile };
        } catch (err) {
          if (err && err.code === 'ENOENT') {
            return { status: 'absent' };
          }
          throw err;
        }
      },
    });

    /** @type {Array<{ path: string, size: number, sha256: string }>} */
    const toAdd = [];
    /** @type {Array<{ path: string, size: number, sha256: string }>} */
    const toUpdate = [];
    /** @type {string[]} */
    const unchanged = [];
    /** @type {string[]} */
    const toDelete = [];

    const planRealDestRoot = destExists ? await fs.realpath(destRoot) : null;
    /** @type {Set<string>} */
    const planVerifiedDirs = new Set(planRealDestRoot ? [planRealDestRoot] : []);
    /** @type {Set<string>} */
    const planMissingDirs = new Set();

    for (const file of files) {
      if (signal?.aborted) {
        throw new DeployError('Folder deployment aborted while planning changes.', {
          code: 'DEPLOY_ABORTED',
          stage: 'deploy',
          target,
          plugin: 'folder',
        });
      }

      if (!destExists || !planRealDestRoot) {
        toAdd.push(file);
        continue;
      }

      const { destFile, parentMissing } = await resolveVerifiedDestLeaf(
        planRealDestRoot,
        file.path,
        target,
        planVerifiedDirs,
        planMissingDirs,
      );
      if (parentMissing) {
        toAdd.push(file);
        continue;
      }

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
    if (destExists && planRealDestRoot) {
      for (const relPath of effectiveDeletePaths) {
        const { destFile, parentMissing } = await resolveVerifiedDestLeaf(
          planRealDestRoot,
          relPath,
          target,
          planVerifiedDirs,
          planMissingDirs,
        );
        if (parentMissing) {
          continue;
        }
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
        absentStaleRedirectFiles: preflight.absentStalePaths,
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

    const totalOps = toAdd.length + toUpdate.length + toDelete.length;
    let completedOps = 0;
    const reportOp = () => {
      if (typeof onProgress === 'function' && totalOps > 0) {
        onProgress({ current: completedOps, total: totalOps });
      }
    };
    reportOp();

    try {
      await fs.mkdir(destRoot, { recursive: true, mode: 0o755 });
      const realDestRoot = await fs.realpath(destRoot);
      /** @type {Set<string>} */
      const execVerifiedDirs = new Set([realDestRoot]);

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

        const relPath = assertSafeRelativePosixPath(entry.file.path, { stage: 'deploy', target });
        await ensureSafeParentDirs(realDestRoot, relPath, target, execVerifiedDirs);
        const destFile = path.join(realDestRoot, ...relPath.split('/'));
        try {
          const leafStat = await fs.lstat(destFile);
          if (leafStat.isSymbolicLink()) {
            throw new DeployError(`Refusing to overwrite symbolic link at "${relPath}".`, {
              code: 'SYMLINK_ESCAPE',
              stage: 'deploy',
              target,
              plugin: 'folder',
              path: destFile,
            });
          }
        } catch (err) {
          if (!(err && err.code === 'ENOENT')) {
            throw err;
          }
        }
        const srcFile = path.join(root, ...relPath.split('/'));

        await stageAndRenameFile(srcFile, destFile, signal);
        affectedFiles.push(relPath);
        if (entry.kind === 'add') {
          addedDone.push(relPath);
        } else {
          updatedDone.push(relPath);
        }
        completedOps += 1;
        reportOp();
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
        let stat;
        try {
          stat = await fs.lstat(destFile);
        } catch (err) {
          if (err && err.code === 'ENOENT') {
            continue;
          }
          throw err;
        }
        if (!stat.isFile()) {
          continue;
        }
        try {
          await fs.unlink(destFile);
        } catch (err) {
          if (err && err.code === 'ENOENT') {
            continue;
          }
          throw err;
        }
        affectedFiles.push(relPath);
        deletedDone.push(relPath);
        await pruneEmptyParents(realDestRoot, destFile);
        completedOps += 1;
        reportOp();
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
        absentStaleRedirectFiles: preflight.absentStalePaths,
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
