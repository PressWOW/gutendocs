import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import { findForbiddenArtifactReason } from '../config/index.js';
import { createBuildManifest } from '../deploy/manifest.js';
import { BuildError } from './errors.js';

export { findForbiddenArtifactReason };

function siblingTempDir(parentDir, kind) {
  return path.join(parentDir, `.gutendocs-${kind}-${process.pid}-${randomBytes(6).toString('hex')}`);
}

function tryBestEffort(fn) {
  try {
    fn();
  } catch {
    // Best-effort cleanup / rollback helper.
  }
}

/**
 * Strictly validate the fresh staging tree before touching the live output directory.
 * Rejects `.md` files, `llms.txt`, `llms-full.txt`, `.gutendocs/` state, dotfiles, PHP files, secrets, and symlinks.
 */
export function validateStagingTree(stagingDir) {
  const rootStat = lstatSync(stagingDir, { throwIfNoEntry: false });
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new BuildError(
      `Staging directory "${stagingDir}" must be a real directory (not a symbolic link or missing path).`,
      { stage: 'validate', path: stagingDir },
    );
  }
  const files = [];

  function walk(currentDir, prefix = '') {
    const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const relPosix = prefix ? `${prefix}/${entry.name}` : entry.name;
      const fullPath = path.join(currentDir, entry.name);

      if (entry.isSymbolicLink()) {
        throw new BuildError(`Staging output contains a symbolic link at "${relPosix}".`, {
          stage: 'validate',
          path: relPosix,
          hint: 'Static output must contain only regular files.',
        });
      }

      const forbiddenReason = findForbiddenArtifactReason(relPosix, entry.name);
      if (forbiddenReason) {
        throw new BuildError(`Forbidden artifact "${relPosix}" in staging output: ${forbiddenReason}.`, {
          stage: 'validate',
          path: relPosix,
          hint: 'Remove forbidden files from static output before swapping.',
        });
      }

      if (entry.isDirectory()) {
        walk(fullPath, relPosix);
      } else if (entry.isFile()) {
        files.push(relPosix);
      } else {
        throw new BuildError(`Unsupported non-file entry "${relPosix}" in staging output.`, {
          stage: 'validate',
          path: relPosix,
        });
      }
    }
  }

  walk(stagingDir);
  return { fileCount: files.length, files };
}

export function createStagingDirectory(outputDir) {
  const parentDir = path.dirname(outputDir);
  mkdirSync(parentDir, { recursive: true });
  const stagingDir = siblingTempDir(parentDir, 'staging');
  mkdirSync(stagingDir, { recursive: false, mode: 0o755 });
  return stagingDir;
}

/**
 * Atomically swap a validated staging tree into `outputDir` and write `.gutendocs/build-manifest.json`.
 * Rolls back completely on failure so any previous `outputDir` remains intact.
 */
export async function atomicSwapWithManifest({
  projectRoot,
  outputDir,
  stagingDir,
  wordpressVersion,
  preview,
  redirects = [],
  redirectSiteUrl = null,
  inputInventory = undefined,
  beforeSwapHook = null,
  afterSwapHook = null,
}) {
  const parentDir = path.dirname(outputDir);
  mkdirSync(parentDir, { recursive: true });

  const realProjectRoot = realpathSync(projectRoot);
  const realParentDir = realpathSync(parentDir);
  const relParent = path.relative(realProjectRoot, realParentDir);
  if (relParent.startsWith('..') || path.isAbsolute(relParent)) {
    throw new BuildError(
      `Output parent directory "${parentDir}" resolves outside project root "${projectRoot}".`,
      {
        stage: 'output',
        path: outputDir,
        hint: 'Ensure paths.output stays strictly inside the project root without symlink escapes.',
      },
    );
  }
  if (path.resolve(realParentDir, path.basename(outputDir)) === realProjectRoot) {
    throw new BuildError(`Configured output path "${outputDir}" must not equal the project root.`, {
      stage: 'output',
      path: outputDir,
    });
  }

  const backupDir = siblingTempDir(parentDir, 'backup');
  const failedDir = siblingTempDir(parentDir, 'failed');
  let movedExistingToBackup = false;
  let movedStagingToOutput = false;
  let manifest = null;

  try {
    const validated = validateStagingTree(stagingDir);

    const existingStat = lstatSync(outputDir, { throwIfNoEntry: false });
    if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isDirectory())) {
      throw new BuildError(`Configured output path "${outputDir}" exists and is not a regular directory.`, {
        stage: 'output',
        path: outputDir,
        hint: 'Remove the conflicting file/symlink or change paths.output in gutendocs.json.',
      });
    }

    if (beforeSwapHook) await beforeSwapHook();

    if (existingStat) {
      renameSync(outputDir, backupDir);
      movedExistingToBackup = true;
    }

    renameSync(stagingDir, outputDir);
    movedStagingToOutput = true;

    if (afterSwapHook) await afterSwapHook();

    manifest = await createBuildManifest({
      projectRoot,
      outputDir,
      wordpressVersion,
      preview: Boolean(preview),
      redirects,
      redirectSiteUrl,
      inputInventory,
      prevalidatedFiles: afterSwapHook ? undefined : validated.files,
    });
  } catch (err) {
    let movedFailedAside = false;
    tryBestEffort(() => {
      if (movedStagingToOutput && lstatSync(outputDir, { throwIfNoEntry: false })) {
        renameSync(outputDir, failedDir);
        movedFailedAside = true;
      }
    });
    tryBestEffort(() => {
      if (movedExistingToBackup && lstatSync(backupDir, { throwIfNoEntry: false })) {
        renameSync(backupDir, outputDir);
      }
    });
    if (movedFailedAside) tryBestEffort(() => rmSync(failedDir, { recursive: true, force: true }));
    throw err;
  } finally {
    tryBestEffort(() => {
      if (existsSync(stagingDir)) rmSync(stagingDir, { recursive: true, force: true });
    });
  }

  if (movedExistingToBackup) tryBestEffort(() => rmSync(backupDir, { recursive: true, force: true }));
  return manifest;
}
