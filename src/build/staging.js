import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { findForbiddenArtifactReason, validateOutputDestination } from '../config/index.js';
import { BuildError } from './errors.js';
import { isGeneratedRedirectStub } from './redirects.js';

export { findForbiddenArtifactReason };

const GUTENDOCS_GENERATOR_RE =
  /<meta\s+(?:name="generator"\s+content="Gutendocs"|content="Gutendocs"\s+name="generator")\s*\/?>/i;
const HASHED_ASSET_RE = /^assets\/[^/]+-[0-9a-f]{12}(?:\.[a-z0-9]+)?$/i;
const FEED_PATH_RE = /^(?:[a-z0-9][a-z0-9-]*\/)?feed\.xml$/;
const OUTPUT_HINT = 'Choose an empty or dedicated Gutendocs output folder, or remove unrelated files first.';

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

export function assertOutputSafe(projectRoot, outputDir, paths, env = process.env) {
  try {
    return validateOutputDestination(outputDir, { projectRoot, paths, key: 'paths.output', env });
  } catch (err) {
    throw new BuildError(err?.message || String(err), {
      stage: 'output',
      path: outputDir,
      hint: err?.hint ?? null,
      cause: err,
    });
  }
}

function isRecognizedGutendocsHtml(html) {
  return GUTENDOCS_GENERATOR_RE.test(html) || isGeneratedRedirectStub(html);
}

/**
 * Strictly validate a build tree before exposing or replacing an output directory.
 * Rejects `.md` files, `llms.txt`, `llms-full.txt`, `.gutendocs/` state, dotfiles, PHP files, secrets, and symlinks.
 */
export function validateStagingTree(rootDir) {
  const rootStat = lstatSync(rootDir, { throwIfNoEntry: false });
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new BuildError(
      `Directory "${rootDir}" must be a real directory (not a symbolic link or missing path).`,
      { stage: 'validate', path: rootDir },
    );
  }
  const files = [];
  const emptyDirectories = [];

  function walk(currentDir, prefix = '') {
    const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    if (prefix && entries.length === 0) emptyDirectories.push(prefix);

    for (const entry of entries) {
      const relPosix = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        throw new BuildError(`Output contains a symbolic link at "${relPosix}".`, {
          stage: 'validate',
          path: relPosix,
          hint: 'Static output must contain only regular files.',
        });
      }
      const forbiddenReason = findForbiddenArtifactReason(relPosix, entry.name);
      if (forbiddenReason) {
        throw new BuildError(`Forbidden artifact "${relPosix}" in output: ${forbiddenReason}.`, {
          stage: 'validate',
          path: relPosix,
          hint: 'Remove forbidden files from static output before swapping.',
        });
      }
      if (entry.isDirectory()) {
        walk(path.join(currentDir, entry.name), relPosix);
      } else if (entry.isFile()) {
        files.push(relPosix);
      } else {
        throw new BuildError(`Unsupported non-file entry "${relPosix}" in output.`, {
          stage: 'validate',
          path: relPosix,
        });
      }
    }
  }

  walk(rootDir);
  return { fileCount: files.length, files, emptyDirectories };
}

/**
 * Verify that an existing output directory is absent, empty, or contains exclusively
 * Gutendocs-generated build output (never overwriting unrelated sites or files).
 */
export function assertSafeExistingOutput(outputDir, { staticFiles = [] } = {}) {
  const stat = lstatSync(outputDir, { throwIfNoEntry: false });
  if (!stat) return { exists: false, empty: false };
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new BuildError(`Output path "${outputDir}" is not a regular directory.`, {
      stage: 'output',
      path: outputDir,
    });
  }

  const failExisting = (detail, cause = undefined) => {
    throw new BuildError(`Refusing to replace output directory "${outputDir}": ${detail}`, {
      stage: 'output',
      path: outputDir,
      hint: OUTPUT_HINT,
      ...(cause ? { cause } : {}),
    });
  };

  let tree;
  try {
    tree = validateStagingTree(outputDir);
  } catch (err) {
    failExisting(err?.message || String(err), err);
  }

  if (tree.fileCount === 0 && tree.emptyDirectories.length === 0) {
    return { exists: true, empty: true };
  }
  if (tree.emptyDirectories.length > 0) {
    failExisting(`contains unexpected empty directory "${tree.emptyDirectories[0]}".`);
  }

  const allowedStaticFiles = new Set((staticFiles ?? []).map(String));
  let recognizedHtmlCount = 0;

  for (const relPosix of tree.files) {
    if (
      allowedStaticFiles.has(relPosix)
      || HASHED_ASSET_RE.test(relPosix)
      || relPosix.startsWith('pagefind/')
      || relPosix === 'robots.txt'
      || relPosix === 'sitemap.xml'
      || FEED_PATH_RE.test(relPosix)
    ) {
      continue;
    }

    if (relPosix === 'index.html' || relPosix.endsWith('/index.html')) {
      const html = readFileSync(path.join(outputDir, ...relPosix.split('/')), 'utf8');
      if (isRecognizedGutendocsHtml(html)) {
        recognizedHtmlCount += 1;
        continue;
      }
      failExisting(`"${relPosix}" does not look like Gutendocs-generated HTML.`);
    }

    failExisting(`contains unexpected file "${relPosix}".`);
  }

  if (recognizedHtmlCount === 0) {
    failExisting('no Gutendocs-generated HTML pages found.');
  }

  return { exists: true, empty: false };
}

export function createStagingDirectory(outputDir, { projectRoot = null, paths = null, env = process.env } = {}) {
  const resolvedOut = projectRoot
    ? assertOutputSafe(projectRoot, outputDir, paths, env).absPath
    : path.resolve(outputDir);
  const parentDir = path.dirname(resolvedOut);
  mkdirSync(parentDir, { recursive: true });
  const stagingDir = siblingTempDir(parentDir, 'staging');
  mkdirSync(stagingDir, { recursive: false, mode: 0o755 });
  return stagingDir;
}

/**
 * Validate staging and existing output safety, then swap staging into `outputDir`
 * via sibling renames with automatic rollback on failure so the last good output stays intact.
 */
export async function atomicSwapOutput({
  projectRoot,
  outputDir,
  paths = null,
  staticFiles = [],
  stagingDir,
  beforeSwapHook = null,
  afterSwapHook = null,
  env = process.env,
}) {
  let canonicalOut = null;
  let backupDir = null;
  let failedDir = null;
  let movedExistingToBackup = false;
  let movedStagingToOutput = false;

  try {
    ({ absPath: canonicalOut } = assertOutputSafe(projectRoot, outputDir, paths, env));
    const parentDir = path.dirname(canonicalOut);
    mkdirSync(parentDir, { recursive: true });

    backupDir = siblingTempDir(parentDir, 'backup');
    failedDir = siblingTempDir(parentDir, 'failed');

    validateStagingTree(stagingDir);
    let existing = assertSafeExistingOutput(canonicalOut, { staticFiles });

    if (beforeSwapHook) {
      await beforeSwapHook();
      assertOutputSafe(projectRoot, canonicalOut, paths, env);
      existing = assertSafeExistingOutput(canonicalOut, { staticFiles });
    }

    if (existing.exists) {
      renameSync(canonicalOut, backupDir);
      movedExistingToBackup = true;
    }

    renameSync(stagingDir, canonicalOut);
    movedStagingToOutput = true;

    if (afterSwapHook) await afterSwapHook();
  } catch (err) {
    let movedFailedAside = false;
    tryBestEffort(() => {
      if (movedStagingToOutput && lstatSync(canonicalOut, { throwIfNoEntry: false })) {
        renameSync(canonicalOut, failedDir);
        movedFailedAside = true;
      }
    });
    tryBestEffort(() => {
      if (movedExistingToBackup && lstatSync(backupDir, { throwIfNoEntry: false })) {
        renameSync(backupDir, canonicalOut);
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
  return { outputDir: canonicalOut };
}
