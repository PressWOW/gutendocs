import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { DeployError } from '../errors.js';
import {
  assertSafeRelativePosixPath,
  isFilesystemRoot,
  validateLocalDestination,
} from '../safety.js';

const ALLOWED_KEYS = new Set(['path', 'exclude']);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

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

async function copyFileWithMode(srcFile, destFile, signal) {
  await pipeline(
    createReadStream(srcFile),
    createWriteStream(destFile, { flags: 'wx', mode: 0o644 }),
    ...(signal ? [{ signal }] : []),
  );
  await fs.chmod(destFile, 0o644);
}

async function stageAndRenameFile(srcFile, destFile, signal) {
  const token = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const tmpFile = path.join(
    path.dirname(destFile),
    `.${path.basename(destFile)}.gutendocs-tmp-${token}`,
  );
  try {
    await copyFileWithMode(srcFile, tmpFile, signal);
    await fs.rename(tmpFile, destFile);
  } catch (err) {
    await fs.unlink(tmpFile).catch(() => {});
    throw err;
  }
}

async function preflightNoDeleteConflicts(realDestRoot, files, target) {
  const verifiedDirs = new Set([realDestRoot]);
  for (const file of files) {
    const safeRel = assertSafeRelativePosixPath(file.path, { stage: 'deploy', target });
    const segments = safeRel.split('/');
    let cursor = realDestRoot;

    for (let i = 0; i < segments.length - 1; i += 1) {
      cursor = path.join(cursor, segments[i]);
      if (verifiedDirs.has(cursor)) {
        continue;
      }
      const stat = await lstatOrNull(cursor);
      if (!stat) {
        break;
      }
      if (stat.isSymbolicLink()) {
        throw new DeployError(
          `Refusing to traverse symbolic link "${path.relative(realDestRoot, cursor)}" inside destination.`,
          { code: 'SYMLINK_ESCAPE', stage: 'deploy', target, plugin: 'folder', path: cursor },
        );
      }
      if (!stat.isDirectory()) {
        throw new DeployError(
          `Cannot write "${safeRel}": "${path.relative(realDestRoot, cursor)}" exists and is not a directory.`,
          { code: 'DESTINATION_CONFLICT', stage: 'deploy', target, plugin: 'folder', path: cursor },
        );
      }
      verifiedDirs.add(cursor);
    }

    const leafPath = path.join(realDestRoot, ...segments);
    const leafStat = await lstatOrNull(leafPath);
    if (!leafStat) {
      continue;
    }
    if (leafStat.isSymbolicLink()) {
      throw new DeployError(`Refusing to overwrite symbolic link at "${safeRel}".`, {
        code: 'SYMLINK_ESCAPE',
        stage: 'deploy',
        target,
        plugin: 'folder',
        path: leafPath,
      });
    }
    if (leafStat.isDirectory()) {
      throw new DeployError(`Cannot overwrite directory at "${safeRel}" with a file.`, {
        code: 'DESTINATION_CONFLICT',
        stage: 'deploy',
        target,
        plugin: 'folder',
        path: leafPath,
      });
    }
  }
}

async function ensureNoDeleteParents(realDestRoot, relPath, target, verifiedDirs) {
  const segments = relPath.split('/');
  let cursor = realDestRoot;
  for (let i = 0; i < segments.length - 1; i += 1) {
    cursor = path.join(cursor, segments[i]);
    if (verifiedDirs.has(cursor)) {
      continue;
    }
    const stat = await lstatOrNull(cursor);
    if (!stat) {
      await fs.mkdir(cursor, { mode: 0o755 });
      verifiedDirs.add(cursor);
      continue;
    }
    if (stat.isSymbolicLink()) {
      throw new DeployError(
        `Refusing to traverse symbolic link "${path.relative(realDestRoot, cursor)}" inside destination.`,
        { code: 'SYMLINK_ESCAPE', stage: 'deploy', target, plugin: 'folder', path: cursor },
      );
    }
    if (!stat.isDirectory()) {
      throw new DeployError(
        `Cannot write "${relPath}": "${path.relative(realDestRoot, cursor)}" exists and is not a directory.`,
        { code: 'DESTINATION_CONFLICT', stage: 'deploy', target, plugin: 'folder', path: cursor },
      );
    }
    verifiedDirs.add(cursor);
  }
  return path.join(realDestRoot, ...segments);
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

    const destStat = await lstatOrNull(destRoot);
    if (destStat?.isSymbolicLink()) {
      fail(`Refusing to deploy to symbolic link destination "${destRoot}".`, 'SYMLINK_ESCAPE', {
        path: destRoot,
      });
    }
    if (destStat && !destStat.isDirectory()) {
      fail(`Destination "${destRoot}" exists and is not a directory.`, 'DESTINATION_CONFLICT', {
        path: destRoot,
      });
    }

    if (noDelete && destStat?.isDirectory()) {
      const realDest = await fs.realpath(destRoot);
      await preflightNoDeleteConflicts(realDest, files, target);
    }

    const mode = noDelete ? 'no-delete' : 'replace';
    const copiedPaths = files.map((file) =>
      assertSafeRelativePosixPath(file.path, { stage: 'deploy', target }),
    );

    if (dryRun) {
      for (const relPath of copiedPaths) {
        log(`[dry-run] + ${relPath}`);
      }
      if (noDelete) {
        log(
          `Warning: --no-delete retains destination-only files at ${destRoot}; previously published pages or removed assets may remain accessible.`,
        );
      }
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
      const affectedFiles = [];
      try {
        await fs.mkdir(destRoot, { recursive: true, mode: 0o755 });
        const realDestRoot = await fs.realpath(destRoot);
        await preflightNoDeleteConflicts(realDestRoot, files, target);
        const verifiedDirs = new Set([realDestRoot]);

        for (const relPath of copiedPaths) {
          if (signal?.aborted) {
            fail(
              `Folder deployment aborted after modifying ${affectedFiles.length} file(s).`,
              'DEPLOY_ABORTED',
              { path: realDestRoot, affectedFiles },
            );
          }
          const destFile = await ensureNoDeleteParents(realDestRoot, relPath, target, verifiedDirs);
          const leafStat = await lstatOrNull(destFile);
          if (leafStat?.isSymbolicLink()) {
            fail(`Refusing to overwrite symbolic link at "${relPath}".`, 'SYMLINK_ESCAPE', {
              path: destFile,
            });
          }
          if (leafStat?.isDirectory()) {
            fail(`Cannot overwrite directory at "${relPath}" with a file.`, 'DESTINATION_CONFLICT', {
              path: destFile,
            });
          }
          const srcFile = path.join(root, ...relPath.split('/'));
          await stageAndRenameFile(srcFile, destFile, signal);
          affectedFiles.push(relPath);
          completedOps += 1;
          reportProgress();
        }

        log(
          `Warning: --no-delete retains destination-only files at ${realDestRoot}; previously published pages or removed assets may remain accessible.`,
        );
        log(`Deployed to ${realDestRoot}: ${affectedFiles.length} files (full copy, --no-delete)`);
        return { dryRun: false, mode, copied: affectedFiles, affectedFiles };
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
        const isAbort = Boolean(
          err?.name === 'AbortError' || err?.code === 'ABORT_ERR' || signal?.aborted,
        );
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
        if (signal?.aborted) {
          fail('Folder deployment aborted during staging.', 'DEPLOY_ABORTED', { path: destRoot });
        }
        const segments = relPath.split('/');
        let cursor = stageDir;
        for (let i = 0; i < segments.length - 1; i += 1) {
          cursor = path.join(cursor, segments[i]);
          if (!stagedDirs.has(cursor)) {
            await fs.mkdir(cursor, { mode: 0o755 });
            stagedDirs.add(cursor);
          }
        }
        const srcFile = path.join(root, ...segments);
        const stageFile = path.join(stageDir, ...segments);
        await copyFileWithMode(srcFile, stageFile, signal);
        completedOps += 1;
        reportProgress();
      }

      if (typeof beforeSwapHook === 'function') {
        await beforeSwapHook({ stageDir, destRoot });
      }
      if (signal?.aborted) {
        fail('Folder deployment aborted before swap.', 'DEPLOY_ABORTED', { path: destRoot });
      }

      const currentStat = await lstatOrNull(destRoot);
      if (currentStat?.isSymbolicLink()) {
        fail(`Refusing to replace symbolic link destination "${destRoot}".`, 'SYMLINK_ESCAPE', {
          path: destRoot,
        });
      }
      if (currentStat && !currentStat.isDirectory()) {
        fail(`Destination "${destRoot}" exists and is not a directory.`, 'DESTINATION_CONFLICT', {
          path: destRoot,
        });
      }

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
      const isAbort = Boolean(
        err?.name === 'AbortError' || err?.code === 'ABORT_ERR' || signal?.aborted,
      );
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
