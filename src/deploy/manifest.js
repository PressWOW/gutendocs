import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { DeployError } from './errors.js';
import { assertSafeRelativePosixPath, assertValidSlug, isSameOrInside, resolveCanonicalPath } from './safety.js';

export const BUILD_MANIFEST_RELATIVE_PATH = '.gutendocs/build-manifest.json';
export const DEPLOY_STATE_RELATIVE_DIR = '.gutendocs/deploy-state';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * Compute SHA-256 hex digest of a file using streaming I/O.
 *
 * @param {string} filePath
 * @returns {Promise<string>}
 */
export async function hashFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Compare two strings in deterministic UTF-16 / ASCII code-unit order (POSIX-consistent).
 *
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function comparePosixPaths(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Recursively walk a directory and collect all relative POSIX file paths.
 * Rejects any symbolic links found inside the output tree.
 *
 * @param {string} rootDir
 * @param {string} [prefix='']
 * @param {Map<string, { fullPath: string, size: number }>} [out=new Map()]
 * @returns {Promise<Map<string, { fullPath: string, size: number }>>}
 */
async function collectOutputFiles(rootDir, prefix = '', out = new Map()) {
  const dirPath = prefix ? path.join(rootDir, ...prefix.split('/')) : rootDir;
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  entries.sort((a, b) => comparePosixPaths(a.name, b.name));

  for (const entry of entries) {
    const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    const fullPath = path.join(dirPath, entry.name);

    if (entry.isSymbolicLink()) {
      throw new DeployError(
        `Build output contains a symbolic link at "${relPath}", which is not allowed in static output.`,
        {
          code: 'OUTPUT_SYMLINK',
          stage: 'manifest',
          path: relPath,
          hint: 'Rebuild with `gutendocs build` so output contains only regular static files.',
        },
      );
    }

    if (entry.isDirectory()) {
      await collectOutputFiles(rootDir, relPath, out);
    } else if (entry.isFile()) {
      const stat = await fs.stat(fullPath);
      out.set(relPath, { fullPath, size: stat.size });
    } else {
      throw new DeployError(`Build output contains an unsupported non-file entry at "${relPath}".`, {
        code: 'INVALID_OUTPUT_ENTRY',
        stage: 'manifest',
        path: relPath,
      });
    }
  }

  return out;
}

/**
 * Write a build manifest atomically (utility for tests and build integration).
 *
 * @param {object} params
 * @param {string} params.projectRoot
 * @param {string} params.outputDir - Absolute path to build output directory
 * @param {string} [params.manifestPath]
 * @param {string} [params.wordpressVersion='unknown']
 * @param {boolean} [params.preview=false]
 * @returns {Promise<{ version: 1, output: string, wordpressVersion: string, preview: boolean, builtAt: string, files: Array<{ path: string, size: number, sha256: string, preview: boolean }> }>}
 */
export async function createBuildManifest({
  projectRoot,
  outputDir,
  manifestPath,
  wordpressVersion = 'unknown',
  preview = false,
}) {
  const resolvedManifest = manifestPath ?? path.join(projectRoot, BUILD_MANIFEST_RELATIVE_PATH);
  const { canonicalPath: canonicalRoot } = await resolveCanonicalPath(projectRoot);
  const { canonicalPath: canonicalOut } = await resolveCanonicalPath(outputDir);
  const relOutput = path.relative(canonicalRoot, canonicalOut).split(path.sep).join('/');

  const fileMap = await collectOutputFiles(canonicalOut);
  const sortedPaths = [...fileMap.keys()].sort(comparePosixPaths);

  /** @type {Array<{ path: string, size: number, sha256: string, preview: boolean }>} */
  const files = [];
  for (const relPath of sortedPaths) {
    assertSafeRelativePosixPath(relPath, { stage: 'manifest' });
    const info = fileMap.get(relPath);
    const sha256 = await hashFileSha256(info.fullPath);
    files.push({ path: relPath, size: info.size, sha256, preview: Boolean(preview) });
  }

  const manifest = {
    version: 1,
    output: relOutput,
    wordpressVersion,
    preview: Boolean(preview),
    builtAt: new Date().toISOString(),
    files,
  };

  await writeJsonAtomic(resolvedManifest, manifest);
  return manifest;
}

/**
 * Read and rigorously verify the `.gutendocs/` build manifest against the resolved `paths.output` directory.
 * Rejects missing, malformed, preview (`--include-drafts`), extra, missing, or modified files.
 *
 * @param {object} params
 * @param {string} params.projectRoot - Absolute project root
 * @param {string} params.outputDir - Resolved absolute paths.output directory
 * @param {string} [params.manifestPath] - Optional override path to build manifest
 * @param {string} [params.target] - Target name for error diagnostics
 * @param {AbortSignal} [params.signal]
 * @returns {Promise<{ root: string, files: ReadonlyArray<Readonly<{ path: string, size: number, sha256: string }>>, wordpressVersion: string | null, preview: false }>}
 */
export async function verifyBuildManifest({
  projectRoot,
  outputDir,
  manifestPath,
  target,
  signal,
}) {
  if (signal?.aborted) {
    throw new DeployError('Deployment aborted before manifest verification.', {
      code: 'DEPLOY_ABORTED',
      stage: 'manifest',
      target,
    });
  }

  const resolvedManifest = manifestPath ?? path.join(projectRoot, BUILD_MANIFEST_RELATIVE_PATH);

  // 1. Read and parse manifest
  let rawText;
  try {
    rawText = await fs.readFile(resolvedManifest, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new DeployError(
        `Build manifest not found at "${resolvedManifest}".`,
        {
          code: 'MANIFEST_MISSING',
          stage: 'manifest',
          target,
          path: resolvedManifest,
          hint: 'Run `gutendocs build` (or deploy without `--skip-build`) to generate a verified build manifest.',
          cause: err,
        },
      );
    }
    throw new DeployError(`Failed to read build manifest at "${resolvedManifest}": ${err.message}`, {
      code: 'MANIFEST_READ_ERROR',
      stage: 'manifest',
      target,
      path: resolvedManifest,
      cause: err,
    });
  }

  let manifest;
  try {
    manifest = JSON.parse(rawText);
  } catch (err) {
    throw new DeployError(`Build manifest at "${resolvedManifest}" is not valid JSON.`, {
      code: 'MANIFEST_INVALID',
      stage: 'manifest',
      target,
      path: resolvedManifest,
      hint: 'Run `gutendocs build` to regenerate the build manifest.',
      cause: err,
    });
  }

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new DeployError('Build manifest must be a JSON object.', {
      code: 'MANIFEST_INVALID',
      stage: 'manifest',
      target,
      path: resolvedManifest,
    });
  }

  if (manifest.version !== 1) {
    throw new DeployError(`Unsupported build manifest version "${String(manifest.version)}" (expected 1).`, {
      code: 'MANIFEST_INVALID',
      stage: 'manifest',
      target,
      path: resolvedManifest,
      hint: 'Run `gutendocs build` to regenerate the build manifest.',
    });
  }

  if (typeof manifest.preview !== 'boolean') {
    throw new DeployError('Build manifest is missing boolean "preview" flag.', {
      code: 'MANIFEST_INVALID',
      stage: 'manifest',
      target,
      path: resolvedManifest,
    });
  }

  if (manifest.preview === true) {
    throw new DeployError(
      'Refusing to deploy a preview build generated with `--include-drafts`.',
      {
        code: 'PREVIEW_BUILD_REJECTED',
        stage: 'manifest',
        target,
        path: resolvedManifest,
        hint: 'Run `gutendocs build` without `--include-drafts` to produce a publishable build.',
      },
    );
  }

  if (!Array.isArray(manifest.files)) {
    throw new DeployError('Build manifest must contain a "files" array.', {
      code: 'MANIFEST_INVALID',
      stage: 'manifest',
      target,
      path: resolvedManifest,
    });
  }

  // 2. Verify output directory exists and is a real directory
  let outputStat;
  try {
    outputStat = await fs.lstat(outputDir);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new DeployError(`Build output directory "${outputDir}" does not exist.`, {
        code: 'OUTPUT_MISSING',
        stage: 'manifest',
        target,
        path: outputDir,
        hint: 'Run `gutendocs build` before deploying with `--skip-build`.',
        cause: err,
      });
    }
    throw err;
  }

  if (outputStat.isSymbolicLink() || !outputStat.isDirectory()) {
    throw new DeployError(`Build output path "${outputDir}" must be a real directory (not a file or symlink).`, {
      code: 'OUTPUT_INVALID',
      stage: 'manifest',
      target,
      path: outputDir,
    });
  }

  const realOutputDir = await fs.realpath(outputDir);
  const { canonicalPath: canonicalProjectRoot } = await resolveCanonicalPath(projectRoot);
  if (realOutputDir === canonicalProjectRoot || !isSameOrInside(realOutputDir, canonicalProjectRoot)) {
    throw new DeployError(
      `Build output directory "${outputDir}" resolves to "${realOutputDir}", which escapes or equals the project root.`,
      {
        code: 'OUTPUT_SYMLINK_ESCAPE',
        stage: 'manifest',
        target,
        path: outputDir,
        hint: 'Ensure paths.output and all of its parent directories stay inside the project root without symlink escapes.',
      },
    );
  }
  const expectedRelOutput = path.relative(canonicalProjectRoot, realOutputDir).split(path.sep).join('/');

  if (typeof manifest.output === 'string' && manifest.output.length > 0) {
    const normalizedManifestOutput = manifest.output.replace(/\\/g, '/').replace(/\/+$/, '');
    if (normalizedManifestOutput !== expectedRelOutput) {
      throw new DeployError(
        `Build manifest targets output "${normalizedManifestOutput}", which does not match configured output "${expectedRelOutput}".`,
        {
          code: 'MANIFEST_OUTPUT_MISMATCH',
          stage: 'manifest',
          target,
          path: resolvedManifest,
          hint: 'Run `gutendocs build` to rebuild for the current paths.output configuration.',
        },
      );
    }
  }

  // 3. Validate every manifest entry
  /** @type {Map<string, { path: string, size: number, sha256: string }>} */
  const expectedMap = new Map();
  /** @type {string[]} */
  const previewFiles = [];

  for (let i = 0; i < manifest.files.length; i += 1) {
    const entry = manifest.files[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new DeployError(`Build manifest entry at index ${i} must be an object.`, {
        code: 'MANIFEST_INVALID',
        stage: 'manifest',
        target,
        path: resolvedManifest,
      });
    }
    const relPath = assertSafeRelativePosixPath(entry.path, { stage: 'manifest', target });
    if (expectedMap.has(relPath)) {
      throw new DeployError(`Build manifest contains duplicate entry "${relPath}".`, {
        code: 'MANIFEST_INVALID',
        stage: 'manifest',
        target,
        path: relPath,
      });
    }
    if (!Number.isSafeInteger(entry.size) || entry.size < 0) {
      throw new DeployError(`Build manifest entry "${relPath}" has invalid size "${String(entry.size)}".`, {
        code: 'MANIFEST_INVALID',
        stage: 'manifest',
        target,
        path: relPath,
      });
    }
    if (typeof entry.sha256 !== 'string' || !SHA256_HEX_RE.test(entry.sha256)) {
      throw new DeployError(`Build manifest entry "${relPath}" has invalid sha256 digest.`, {
        code: 'MANIFEST_INVALID',
        stage: 'manifest',
        target,
        path: relPath,
      });
    }
    if (entry.preview !== undefined && typeof entry.preview !== 'boolean') {
      throw new DeployError(`Build manifest entry "${relPath}" has non-boolean preview flag.`, {
        code: 'MANIFEST_INVALID',
        stage: 'manifest',
        target,
        path: relPath,
      });
    }
    if (entry.preview === true) {
      previewFiles.push(relPath);
    }
    expectedMap.set(relPath, {
      path: relPath,
      size: entry.size,
      sha256: entry.sha256,
    });
  }

  if (previewFiles.length > 0) {
    throw new DeployError(
      `Refusing to deploy build containing preview (` + '`--include-drafts`' + `) files: ${formatPathList(previewFiles)}.`,
      {
        code: 'PREVIEW_BUILD_REJECTED',
        stage: 'manifest',
        target,
        path: resolvedManifest,
        hint: 'Run `gutendocs build` without `--include-drafts` first.',
      },
    );
  }

  // 4. Walk output directory and compare against manifest
  const actualMap = await collectOutputFiles(realOutputDir);

  /** @type {string[]} */
  const missing = [];
  /** @type {string[]} */
  const extra = [];
  /** @type {string[]} */
  const modified = [];

  for (const actualPath of actualMap.keys()) {
    if (!expectedMap.has(actualPath)) {
      extra.push(actualPath);
    }
  }

  for (const [expectedPath, expected] of expectedMap.entries()) {
    if (signal?.aborted) {
      throw new DeployError('Deployment aborted during manifest verification.', {
        code: 'DEPLOY_ABORTED',
        stage: 'manifest',
        target,
      });
    }

    const actual = actualMap.get(expectedPath);
    if (!actual) {
      missing.push(expectedPath);
      continue;
    }

    if (actual.size !== expected.size) {
      modified.push(expectedPath);
      continue;
    }

    const actualHash = await hashFileSha256(actual.fullPath);
    if (actualHash !== expected.sha256) {
      modified.push(expectedPath);
    }
  }

  if (missing.length > 0 || extra.length > 0 || modified.length > 0) {
    const parts = [];
    if (missing.length > 0) {
      parts.push(`missing (${missing.length}): ${formatPathList(missing)}`);
    }
    if (extra.length > 0) {
      parts.push(`extra (${extra.length}): ${formatPathList(extra)}`);
    }
    if (modified.length > 0) {
      parts.push(`modified (${modified.length}): ${formatPathList(modified)}`);
    }
    throw new DeployError(
      `Build output "${expectedRelOutput}" does not match build manifest: ${parts.join('; ')}.`,
      {
        code: 'MANIFEST_MISMATCH',
        stage: 'manifest',
        target,
        path: realOutputDir,
        hint: 'Run `gutendocs build` (or deploy without `--skip-build`) to produce a clean verified build.',
      },
    );
  }

  const sortedFiles = [...expectedMap.values()]
    .sort((a, b) => comparePosixPaths(a.path, b.path))
    .map((entry) => Object.freeze({ path: entry.path, size: entry.size, sha256: entry.sha256 }));

  return Object.freeze({
    root: realOutputDir,
    files: Object.freeze(sortedFiles),
    wordpressVersion: typeof manifest.wordpressVersion === 'string' ? manifest.wordpressVersion : null,
    preview: /** @type {const} */ (false),
  });
}

/**
 * Resolve the path to a target's deployment state manifest inside `.gutendocs/`.
 *
 * @param {string} projectRoot
 * @param {string} targetName
 * @param {string} [stateDir]
 * @returns {string}
 */
export function getDeployStatePath(projectRoot, targetName, stateDir) {
  const safeTarget = assertValidSlug(targetName, 'deploy target', 'state');
  const dir = stateDir ?? path.join(projectRoot, DEPLOY_STATE_RELATIVE_DIR);
  return path.join(dir, `${safeTarget}.json`);
}

/**
 * Read a target's prior deployment state manifest if it exists and matches the exact target,
 * plugin, and canonical destination key.
 *
 * @param {object} params
 * @param {string} params.projectRoot
 * @param {string} params.target
 * @param {string} params.plugin
 * @param {string} params.destinationKey
 * @param {string} [params.stateDir]
 * @returns {Promise<{ matched: boolean, reason?: string, state: { version: 1, target: string, plugin: string, destinationKey: string, updatedAt: string, files: ReadonlyArray<Readonly<{ path: string, size: number, sha256: string }>> } | null }>}
 */
export async function readDeployState({ projectRoot, target, plugin, destinationKey, stateDir }) {
  const statePath = getDeployStatePath(projectRoot, target, stateDir);
  let raw;
  try {
    raw = await fs.readFile(statePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { matched: false, reason: 'missing', state: null };
    }
    throw new DeployError(`Failed to read deployment state at "${statePath}": ${err.message}`, {
      code: 'STATE_READ_ERROR',
      stage: 'state',
      target,
      plugin,
      path: statePath,
      cause: err,
    });
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new DeployError(`Deployment state at "${statePath}" is corrupted JSON.`, {
      code: 'STATE_CORRUPT',
      stage: 'state',
      target,
      plugin,
      path: statePath,
      hint: 'Remove the corrupted state file and deploy once without `--delete` to re-establish state.',
      cause: err,
    });
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    parsed.version !== 1 ||
    !Array.isArray(parsed.files) ||
    typeof parsed.destinationKey !== 'string' ||
    typeof parsed.plugin !== 'string'
  ) {
    throw new DeployError(`Deployment state at "${statePath}" has an invalid format.`, {
      code: 'STATE_CORRUPT',
      stage: 'state',
      target,
      plugin,
      path: statePath,
    });
  }

  if (parsed.target !== target || parsed.plugin !== plugin || parsed.destinationKey !== destinationKey) {
    return { matched: false, reason: 'destination_mismatch', state: null };
  }

  /** @type {Array<Readonly<{ path: string, size: number, sha256: string }>>} */
  const validatedFiles = [];
  const seen = new Set();
  for (const entry of parsed.files) {
    if (!entry || typeof entry !== 'object') {
      throw new DeployError(`Deployment state at "${statePath}" contains an invalid file entry.`, {
        code: 'STATE_CORRUPT',
        stage: 'state',
        target,
        plugin,
        path: statePath,
      });
    }
    const relPath = assertSafeRelativePosixPath(entry.path, { stage: 'state', target });
    if (seen.has(relPath)) {
      continue;
    }
    seen.add(relPath);
    if (!Number.isSafeInteger(entry.size) || entry.size < 0 || typeof entry.sha256 !== 'string' || !SHA256_HEX_RE.test(entry.sha256)) {
      throw new DeployError(`Deployment state at "${statePath}" contains invalid metadata for "${relPath}".`, {
        code: 'STATE_CORRUPT',
        stage: 'state',
        target,
        plugin,
        path: statePath,
      });
    }
    validatedFiles.push(Object.freeze({ path: relPath, size: entry.size, sha256: entry.sha256 }));
  }

  validatedFiles.sort((a, b) => comparePosixPaths(a.path, b.path));

  return {
    matched: true,
    state: Object.freeze({
      version: /** @type {const} */ (1),
      target,
      plugin,
      destinationKey,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
      files: Object.freeze(validatedFiles),
    }),
  };
}

/**
 * Atomically persist deployment state after a completely successful non-dry-run deploy.
 *
 * @param {object} params
 * @param {string} params.projectRoot
 * @param {string} params.target
 * @param {string} params.plugin
 * @param {string} params.destinationKey
 * @param {readonly { path: string, size: number, sha256: string }[]} params.files
 * @param {string} [params.stateDir]
 * @returns {Promise<string>} Path to written state file
 */
export async function writeDeployState({
  projectRoot,
  target,
  plugin,
  destinationKey,
  files,
  stateDir,
}) {
  const statePath = getDeployStatePath(projectRoot, target, stateDir);
  const sorted = [...files]
    .map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 }))
    .sort((a, b) => comparePosixPaths(a.path, b.path));

  const payload = {
    version: 1,
    target,
    plugin,
    destinationKey,
    updatedAt: new Date().toISOString(),
    files: sorted,
  };

  await writeJsonAtomic(statePath, payload);
  return statePath;
}

/**
 * Write JSON to disk atomically via sibling temp file and rename.
 *
 * @param {string} filePath
 * @param {unknown} data
 */
export async function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
  );
  const json = `${JSON.stringify(data, null, 2)}\n`;
  try {
    await fs.writeFile(tmpPath, json, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Format up to 5 paths concisely for error diagnostics.
 *
 * @param {string[]} paths
 * @returns {string}
 */
function formatPathList(paths) {
  const sorted = [...paths].sort(comparePosixPaths);
  if (sorted.length <= 5) {
    return sorted.join(', ');
  }
  return `${sorted.slice(0, 5).join(', ')} (+${sorted.length - 5} more)`;
}
