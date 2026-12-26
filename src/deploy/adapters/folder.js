import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DeployError } from '../errors.js';
import {
  assertSafeRelativePosixPath,
  isFilesystemRoot,
  validateLocalDestination,
} from '../safety.js';

const ALLOWED_KEYS = new Set(['path', 'exclude']);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const COPY_CONCURRENCY = 16;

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
  const rawPath = options.path;
  if (typeof rawPath !== 'string' || !rawPath.trim() || CONTROL_CHAR_RE.test(rawPath)) {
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

async function lstatOrNull(targetPath) {
  try {
    return await fs.lstat(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

const isAbortError = (err, signal) =>
  Boolean(err?.name === 'AbortError' || err?.code === 'ABORT_ERR' || signal?.aborted);

async function copyFileWithMode(srcFile, destFile) {
  await fs.copyFile(srcFile, destFile, fs.constants.COPYFILE_EXCL);
  await fs.chmod(destFile, 0o644);
}

async function runConcurrent(items, limit, worker) {
  if (items.length === 0) return;
  const workers = Math.min(limit, items.length);
  let nextIdx = 0;
  let firstErr = null;
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (!firstErr && nextIdx < items.length) {
        const idx = nextIdx++;
        try {
          await worker(items[idx], idx);
        } catch (err) {
          if (!firstErr) firstErr = err;
        }
      }
    }),
  );
  if (firstErr) throw firstErr;
}

async function stageAndRenameFile(srcFile, destFile) {
  const token = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const tmpFile = path.join(
    path.dirname(destFile),
    `.${path.basename(destFile)}.gutendocs-tmp-${token}`,
  );
  try {
    await copyFileWithMode(srcFile, tmpFile);
    await fs.rename(tmpFile, destFile);
  } catch (err) {
    await fs.unlink(tmpFile).catch(() => {});
    throw err;
  }
}

async function assertSafeNoDeleteParent(realDestRoot, relPath, target, verifiedDirs, { create = false } = {}) {
  const segments = relPath.split('/');
  let cursor = realDestRoot;
  for (let i = 0; i < segments.length - 1; i += 1) {
    cursor = path.join(cursor, segments[i]);
    if (verifiedDirs.has(cursor)) continue;
    const stat = await lstatOrNull(cursor);
    if (!stat) {
      if (!create) break;
      await fs.mkdir(cursor, { mode: 0o755 });
    } else if (stat.isSymbolicLink()) {
      throw new DeployError(
        `Refusing to traverse symbolic link "${path.relative(realDestRoot, cursor)}" inside destination.`,
        { code: 'SYMLINK_ESCAPE', stage: 'deploy', target, plugin: 'folder', path: cursor },
      );
    } else if (!stat.isDirectory()) {
      throw new DeployError(
        `Cannot write "${relPath}": "${path.relative(realDestRoot, cursor)}" exists and is not a directory.`,
        { code: 'DESTINATION_CONFLICT', stage: 'deploy', target, plugin: 'folder', path: cursor },
      );
    }
    verifiedDirs.add(cursor);
  }
  return path.join(realDestRoot, ...segments);
}

async function assertSafeNoDeleteLeaf(leafPath, relPath, target) {
  const leafStat = await lstatOrNull(leafPath);
  if (!leafStat) return;
  if (leafStat.isSymbolicLink()) {
    throw new DeployError(`Refusing to overwrite symbolic link at "${relPath}".`, {
      code: 'SYMLINK_ESCAPE',
      stage: 'deploy',
      target,
      plugin: 'folder',
      path: leafPath,
    });
  }
  if (leafStat.isDirectory()) {
    throw new DeployError(`Cannot overwrite directory at "${relPath}" with a file.`, {
      code: 'DESTINATION_CONFLICT',
      stage: 'deploy',
      target,
      plugin: 'folder',
      path: leafPath,
    });
  }
}

async function preflightNoDeleteConflicts(realDestRoot, relPaths, target) {
  const verifiedDirs = new Set([realDestRoot]);
  for (const relPath of relPaths) {
    const leafPath = await assertSafeNoDeleteParent(realDestRoot, relPath, target, verifiedDirs);
    await assertSafeNoDeleteLeaf(leafPath, relPath, target);
  }
}

const folderAdapter = {
  version: 1,
  validate,

  async resolveDestination(options, context) {
    const { canonicalPath } = await validateLocalDestination(options.path, {
      ...context,
      stage: 'validate',
    });
    return canonicalPath;
  },

  async deploy({
    root,
    files,
    options,
    dryRun,
    noDelete = false,
    signal,
    log = () => {},
    projectRoot = path.dirname(root),
    projectPaths,
    env = process.env,
    target,
    onProgress = null,
    beforeSwapHook = null,
  }) {
    const fail = (message, code, extra = {}) => {
      throw new DeployError(message, {
        code,
        stage: 'deploy',
        target,
        plugin: 'folder',
        ...extra,
      });
    };

    if (signal?.aborted) {
      fail('Folder deployment aborted before starting.', 'DEPLOY_ABORTED');
    }

    const { canonicalPath: destRoot } = await validateLocalDestination(options.path, {
      projectRoot,
      outputRoot: root,
      projectPaths,
      target,
      env,
      stage: 'deploy',
    });

    const assertSafeDestRoot = async (verb) => {
      const stat = await lstatOrNull(destRoot);
      if (stat?.isSymbolicLink()) {
        fail(`Refusing to ${verb} symbolic link destination "${destRoot}".`, 'SYMLINK_ESCAPE', {
          path: destRoot,
        });
      }
      if (stat && !stat.isDirectory()) {
        fail(`Destination "${destRoot}" exists and is not a directory.`, 'DESTINATION_CONFLICT', {
          path: destRoot,
        });
      }
      return stat;
    };

    const destStat = await assertSafeDestRoot('deploy to');
    const mode = noDelete ? 'no-delete' : 'replace';
    const copiedPaths = files.map((file) =>
      assertSafeRelativePosixPath(file.path, { stage: 'deploy', target }),
    );

    if (noDelete && destStat?.isDirectory()) {
      const realDest = await fs.realpath(destRoot);
      await preflightNoDeleteConflicts(realDest, copiedPaths, target);
    }

    const warnNoDelete = (dir) => {
      log(
        `Warning: --no-delete retains destination-only files at ${dir}; previously published pages or removed assets may remain accessible.`,
      );
    };

    if (dryRun) {
      for (const relPath of copiedPaths) {
        log(`[dry-run] + ${relPath}`);
      }
      if (noDelete) warnNoDelete(destRoot);
      const modeLabel = noDelete ? 'full copy, --no-delete' : 'full replacement';
      log(`[dry-run] folder ${destRoot}: ${copiedPaths.length} files (${modeLabel})`);
      return { dryRun: true, mode, copied: copiedPaths, affectedFiles: [] };
    }

    const totalOps = copiedPaths.length;
    let completedOps = 0;
    const reportProgress = () => {
      if (typeof onProgress === 'function' && totalOps > 0) {
        onProgress({ current: completedOps, total: totalOps });
      }
    };
    reportProgress();

    if (noDelete) {
      const affectedSet = new Set();
      const getAffectedFiles = () => copiedPaths.filter((p) => affectedSet.has(p));
      const checkAbort = (realDestRoot) => {
        if (!signal?.aborted) return;
        const affectedFiles = getAffectedFiles();
        fail(`Folder deployment aborted after modifying ${affectedFiles.length} file(s).`, 'DEPLOY_ABORTED', {
          path: realDestRoot,
          affectedFiles,
        });
      };
      try {
        await fs.mkdir(destRoot, { recursive: true, mode: 0o755 });
        const realDestRoot = await fs.realpath(destRoot);
        await preflightNoDeleteConflicts(realDestRoot, copiedPaths, target);

        const verifiedDirs = new Set([realDestRoot]);
        const destFiles = [];
        for (const relPath of copiedPaths) {
          checkAbort(realDestRoot);
          destFiles.push(
            await assertSafeNoDeleteParent(realDestRoot, relPath, target, verifiedDirs, { create: true }),
          );
        }

        await runConcurrent(copiedPaths, COPY_CONCURRENCY, async (relPath, idx) => {
          checkAbort(realDestRoot);
          const destFile = destFiles[idx];
          await assertSafeNoDeleteLeaf(destFile, relPath, target);
          await stageAndRenameFile(path.join(root, ...relPath.split('/')), destFile);
          affectedSet.add(relPath);
          completedOps += 1;
          reportProgress();
        });

        checkAbort(realDestRoot);
        warnNoDelete(realDestRoot);
        log(`Deployed to ${realDestRoot}: ${copiedPaths.length} files (full copy, --no-delete)`);
        return { dryRun: false, mode, copied: copiedPaths, affectedFiles: copiedPaths };
      } catch (err) {
        const affectedFiles = getAffectedFiles();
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
        const isAbort = isAbortError(err, signal);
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
    }

    const parentDir = path.dirname(destRoot);
    const baseName = path.basename(destRoot);
    const token = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    const stageDir = path.join(parentDir, `.${baseName}.gutendocs-stage-${token}`);
    const backupDir = path.join(parentDir, `.${baseName}.gutendocs-prev-${token}`);
    let swapped = false;

    try {
      await fs.mkdir(parentDir, { recursive: true, mode: 0o755 });
      await fs.mkdir(stageDir, { mode: 0o755 });

      const stagedDirs = new Set([stageDir]);
      for (const relPath of copiedPaths) {
        const dir = path.dirname(path.join(stageDir, ...relPath.split('/')));
        if (!stagedDirs.has(dir)) {
          await fs.mkdir(dir, { recursive: true, mode: 0o755 });
          stagedDirs.add(dir);
        }
      }

      await runConcurrent(copiedPaths, COPY_CONCURRENCY, async (relPath) => {
        if (signal?.aborted) {
          fail('Folder deployment aborted during staging.', 'DEPLOY_ABORTED', { path: destRoot });
        }
        const segments = relPath.split('/');
        await copyFileWithMode(path.join(root, ...segments), path.join(stageDir, ...segments));
        completedOps += 1;
        reportProgress();
      });

      if (signal?.aborted) {
        fail('Folder deployment aborted during staging.', 'DEPLOY_ABORTED', { path: destRoot });
      }
      if (typeof beforeSwapHook === 'function') {
        await beforeSwapHook({ stageDir, destRoot });
      }
      if (signal?.aborted) {
        fail('Folder deployment aborted before swap.', 'DEPLOY_ABORTED', { path: destRoot });
      }

      const currentStat = await assertSafeDestRoot('replace');

      if (currentStat) {
        await fs.rename(destRoot, backupDir);
        try {
          await fs.rename(stageDir, destRoot);
          swapped = true;
        } catch (swapErr) {
          await fs.rename(backupDir, destRoot).catch(() => {});
          throw swapErr;
        }
        await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
      } else {
        await fs.rename(stageDir, destRoot);
        swapped = true;
      }

      log(`Deployed to ${destRoot}: ${copiedPaths.length} files (full replacement)`);
      return { dryRun: false, mode, copied: copiedPaths, affectedFiles: copiedPaths };
    } catch (err) {
      if (!swapped) {
        await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
      }
      if (err instanceof DeployError) {
        throw err;
      }
      const isAbort = isAbortError(err, signal);
      throw new DeployError(
        isAbort
          ? 'Folder deployment aborted; previous destination left intact.'
          : `Folder deployment failed: ${err instanceof Error ? err.message : String(err)}`,
        {
          code: isAbort ? 'DEPLOY_ABORTED' : 'DEPLOY_FAILED',
          stage: 'deploy',
          target,
          plugin: 'folder',
          path: destRoot,
          cause: err,
        },
      );
    }
  },
};

export default folderAdapter;
