import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import { createBuildManifest } from '../deploy/manifest.js';
import { BuildError } from './errors.js';

const FORBIDDEN_FILENAMES = new Set([
  'llms.txt',
  'llms-full.txt',
  '.env',
  'bridge-config.json',
  'blueprint.json',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
]);

const FORBIDDEN_EXTS = new Set(['.md', '.php', '.pem', '.key', '.p12', '.pfx']);

/**
 * Check whether a relative POSIX path / basename is a forbidden static output artifact
 * (Markdown sources, llms.txt twins, .gutendocs/.git state, dotfiles, PHP, or secret/key material).
 * Shared by both `AssetPipeline` (before content-addressed hashing) and `validateStagingTree`.
 *
 * @param {string} relPosix
 * @param {string} [basename]
 * @returns {string|null} reason if forbidden, otherwise null
 */
export function findForbiddenArtifactReason(relPosix, basename = path.posix.basename(relPosix)) {
  const lowerBase = basename.toLowerCase();
  const segments = String(relPosix || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean);

  if (segments.some((seg) => seg.toLowerCase() === '.gutendocs' || seg.toLowerCase() === '.git')) {
    return 'runtime state directory (.gutendocs/ or .git/) is forbidden inside static output';
  }

  if (FORBIDDEN_FILENAMES.has(lowerBase) || lowerBase.startsWith('.env.')) {
    return `forbidden file "${basename}" must never be published in static output`;
  }

  if (segments.some((seg) => seg.startsWith('.'))) {
    return `hidden dotfile or dot-directory "${relPosix}" is forbidden in static output`;
  }

  const ext = path.posix.extname(lowerBase);
  if (FORBIDDEN_EXTS.has(ext)) {
    if (ext === '.md') return 'source Markdown (.md) files are forbidden in static output';
    if (ext === '.php') return 'PHP files are forbidden in static output';
    return `secret/key material (${ext}) is forbidden in static output`;
  }

  return null;
}

/**
 * Strictly validate the fresh staging tree before touching the live output directory.
 * Rejects `.md` files, `llms.txt`, `llms-full.txt`, `.gutendocs/` state, dotfiles, PHP files, secrets, and symlinks.
 *
 * @param {string} stagingDir
 * @returns {{ fileCount: number, files: string[] }}
 */
export function validateStagingTree(stagingDir) {
  const files = [];

  function walk(currentDir, prefix = '') {
    const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const relPosix = prefix ? `${prefix}/${entry.name}` : entry.name;
      const fullPath = path.join(currentDir, entry.name);

      if (entry.isSymbolicLink()) {
        throw new BuildError(
          `Staging output contains a symbolic link at "${relPosix}".`,
          {
            stage: 'validate',
            path: relPosix,
            hint: 'Static output must contain only regular files.',
          },
        );
      }

      const forbiddenReason = findForbiddenArtifactReason(relPosix, entry.name);
      if (forbiddenReason) {
        throw new BuildError(
          `Forbidden artifact "${relPosix}" in staging output: ${forbiddenReason}.`,
          {
            stage: 'validate',
            path: relPosix,
            hint: 'Remove forbidden files from static output before swapping.',
          },
        );
      }

      if (entry.isDirectory()) {
        walk(fullPath, relPosix);
      } else if (entry.isFile()) {
        files.push(relPosix);
      } else {
        throw new BuildError(
          `Unsupported non-file entry "${relPosix}" in staging output.`,
          {
            stage: 'validate',
            path: relPosix,
          },
        );
      }
    }
  }

  walk(stagingDir);
  return { fileCount: files.length, files };
}

/**
 * Create a fresh sibling staging directory next to `outputDir` (same filesystem for atomic rename).
 *
 * @param {string} outputDir
 * @returns {string}
 */
export function createStagingDirectory(outputDir) {
  const parentDir = path.dirname(outputDir);
  mkdirSync(parentDir, { recursive: true });
  const stagingDir = path.join(
    parentDir,
    `.gutendocs-staging-${process.pid}-${randomBytes(6).toString('hex')}`,
  );
  mkdirSync(stagingDir, { recursive: true, mode: 0o755 });
  return stagingDir;
}

/**
 * Atomically swap a validated staging tree into `outputDir` and write `.gutendocs/build-manifest.json`
 * matching the GD-10 manifest contract. Rolls back completely on any failure so a failed rebuild
 * leaves any previous `outputDir` intact and usable.
 *
 * @param {{
 *   projectRoot: string,
 *   outputDir: string,
 *   stagingDir: string,
 *   wordpressVersion: string,
 *   preview: boolean,
 *   beforeSwapHook?: () => void|Promise<void>,
 *   afterSwapHook?: () => void|Promise<void>,
 * }} options
 */
export async function atomicSwapWithManifest({
  projectRoot,
  outputDir,
  stagingDir,
  wordpressVersion,
  preview,
  beforeSwapHook = null,
  afterSwapHook = null,
}) {
  const parentDir = path.dirname(outputDir);
  mkdirSync(parentDir, { recursive: true });

  const backupDir = path.join(
    parentDir,
    `.gutendocs-backup-${process.pid}-${randomBytes(6).toString('hex')}`,
  );
  const failedDir = path.join(
    parentDir,
    `.gutendocs-failed-${process.pid}-${randomBytes(6).toString('hex')}`,
  );

  let hadExistingOutput = false;
  let movedExistingToBackup = false;
  let movedStagingToOutput = false;
  let manifest = null;

  try {
    validateStagingTree(stagingDir);

    // Inspect with lstatSync({ throwIfNoEntry: false }) so dangling symlinks are caught too
    const existingStat = lstatSync(outputDir, { throwIfNoEntry: false });
    hadExistingOutput = Boolean(existingStat);
    if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isDirectory())) {
      throw new BuildError(
        `Configured output path "${outputDir}" exists and is not a regular directory.`,
        {
          stage: 'output',
          path: outputDir,
          hint: 'Remove the conflicting file/symlink or change paths.output in gutendocs.json.',
        },
      );
    }

    if (beforeSwapHook) {
      await beforeSwapHook();
    }

    if (hadExistingOutput) {
      renameSync(outputDir, backupDir);
      movedExistingToBackup = true;
    }

    renameSync(stagingDir, outputDir);
    movedStagingToOutput = true;

    if (afterSwapHook) {
      await afterSwapHook();
    }

    manifest = await createBuildManifest({
      projectRoot,
      outputDir,
      wordpressVersion,
      preview: Boolean(preview),
    });
  } catch (err) {
    // Roll back safely: move failed new output aside BEFORE restoring backup, then remove failed copy
    let movedFailedAside = false;
    try {
      if (movedStagingToOutput && lstatSync(outputDir, { throwIfNoEntry: false })) {
        renameSync(outputDir, failedDir);
        movedFailedAside = true;
      }
    } catch {
      // ignore
    }
    try {
      if (movedExistingToBackup && lstatSync(backupDir, { throwIfNoEntry: false })) {
        renameSync(backupDir, outputDir);
      }
    } catch {
      // ignore rollback failure; surface original error
    }
    if (movedFailedAside) {
      try {
        rmSync(failedDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
    }
    throw err;
  } finally {
    // Clean up staging directory if it was not swapped into place
    try {
      if (existsSync(stagingDir)) {
        rmSync(stagingDir, { recursive: true, force: true });
      }
    } catch {
      // ignore
    }
  }

  // Post-commit best-effort backup cleanup (never rolls back a committed output + manifest)
  if (movedExistingToBackup) {
    try {
      rmSync(backupDir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }

  return manifest;
}
