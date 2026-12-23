import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { isGeneratedRedirectStub, renderRedirectStub } from '../build/redirects.js';
import { DeployError } from './errors.js';
import {
  ALL_NATIVE_REDIRECT_FILES,
  isNormalizedLiteralRoute,
  normalizeDeploySiteUrl,
  routeToOutputRelPath,
} from './redirects.js';
import { assertSafeRelativePosixPath, assertValidSlug, isSameOrInside, resolveCanonicalPath } from './safety.js';

export const BUILD_MANIFEST_RELATIVE_PATH = '.gutendocs/build-manifest.json';
export const DEPLOY_STATE_RELATIVE_DIR = '.gutendocs/deploy-state';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const REDIRECT_STUB_PREFIX_BUF = Buffer.from(
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex"><meta http-equiv="refresh" content="0;url=',
  'utf8',
);
const MAX_REDIRECT_STUB_BYTES = 65536;
const HASH_CONCURRENCY = 16;

/**
 * Compute SHA-256 hex digest of a file using streaming I/O, optionally detecting
 * whether the file matches the frozen Gutendocs HTML redirect stub in the same pass.
 *
 * @param {string} filePath
 * @param {boolean} [checkRedirectStub=false]
 * @returns {Promise<{ sha256: string, isRedirectStub: boolean }>}
 */
async function hashFileWithStubCheck(filePath, checkRedirectStub = false) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = createReadStream(filePath);
    let maybeStub = checkRedirectStub;
    let totalBytes = 0;
    /** @type {Buffer[]} */
    const stubChunks = [];

    stream.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(buf);
      if (maybeStub) {
        totalBytes += buf.length;
        if (totalBytes > MAX_REDIRECT_STUB_BYTES) {
          maybeStub = false;
          stubChunks.length = 0;
          return;
        }
        stubChunks.push(buf);
        // Check prefix as soon as enough bytes have arrived so normal HTML pages never buffer further
        if (totalBytes >= REDIRECT_STUB_PREFIX_BUF.length) {
          const head = stubChunks.length === 1 ? stubChunks[0] : Buffer.concat(stubChunks);
          if (
            head.subarray(0, REDIRECT_STUB_PREFIX_BUF.length).compare(REDIRECT_STUB_PREFIX_BUF) !== 0
          ) {
            maybeStub = false;
            stubChunks.length = 0;
          }
        }
      }
    });
    stream.on('error', reject);
    stream.on('end', () => {
      const sha256 = hash.digest('hex');
      let isRedirectStub = false;
      if (maybeStub && stubChunks.length > 0) {
        const fullBuf = stubChunks.length === 1 ? stubChunks[0] : Buffer.concat(stubChunks);
        isRedirectStub = isGeneratedRedirectStub(fullBuf);
      }
      resolve({ sha256, isRedirectStub });
    });
  });
}

/**
 * Compute SHA-256 hex digest of a file using streaming I/O.
 *
 * @param {string} filePath
 * @returns {Promise<string>}
 */
export async function hashFileSha256(filePath) {
  const { sha256 } = await hashFileWithStubCheck(filePath, false);
  return sha256;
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
      const stat = await fs.lstat(fullPath);
      if (stat.isSymbolicLink()) {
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
 * @param {readonly { from: string, to: string, status?: number }[]} [params.redirects]
 * @param {string | null} [params.redirectSiteUrl]
 * @returns {Promise<{ version: 1, output: string, wordpressVersion: string, preview: boolean, builtAt: string, files: Array<{ path: string, size: number, sha256: string, preview: boolean }>, redirects?: Array<{ from: string, to: string, status: 301 }>, redirectSiteUrl?: string | null }>}
 */
export async function createBuildManifest({
  projectRoot,
  outputDir,
  manifestPath,
  wordpressVersion = 'unknown',
  preview = false,
  redirects,
  redirectSiteUrl,
}) {
  const resolvedManifest = manifestPath ?? path.join(projectRoot, BUILD_MANIFEST_RELATIVE_PATH);
  const { canonicalPath: canonicalRoot } = await resolveCanonicalPath(projectRoot);
  const { canonicalPath: canonicalOut } = await resolveCanonicalPath(outputDir);
  const relOutput = path.relative(canonicalRoot, canonicalOut).split(path.sep).join('/');

  const fileMap = await collectOutputFiles(canonicalOut);
  const sortedPaths = [...fileMap.keys()].sort(comparePosixPaths);

  /** @type {Array<{ path: string, size: number, sha256: string, preview: boolean }>} */
  const files = new Array(sortedPaths.length);
  for (const relPath of sortedPaths) {
    assertSafeRelativePosixPath(relPath, { stage: 'manifest' });
  }
  const previewFlag = Boolean(preview);
  const concurrency = Math.min(HASH_CONCURRENCY, Math.max(1, sortedPaths.length));
  let hashCursor = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (hashCursor < sortedPaths.length) {
        const idx = hashCursor++;
        const relPath = sortedPaths[idx];
        const info = fileMap.get(relPath);
        const sha256 = await hashFileSha256(info.fullPath);
        files[idx] = { path: relPath, size: info.size, sha256, preview: previewFlag };
      }
    }),
  );

  /** @type {{ version: 1, output: string, wordpressVersion: string, preview: boolean, builtAt: string, files: Array<{ path: string, size: number, sha256: string, preview: boolean }>, redirects?: Array<{ from: string, to: string, status: 301 }>, redirectSiteUrl?: string | null }} */
  const manifest = {
    version: 1,
    output: relOutput,
    wordpressVersion,
    preview: Boolean(preview),
    builtAt: new Date().toISOString(),
    files,
  };

  if (redirects !== undefined) {
    if (!Array.isArray(redirects)) {
      throw new DeployError('Build manifest "redirects" must be an array.', {
        code: 'MANIFEST_INVALID',
        stage: 'manifest',
        path: resolvedManifest,
      });
    }
    if (redirects.length > 0) {
      const normalizedRedirects = redirects
        .map((entry, idx) => {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            throw new DeployError(`Build manifest redirect at index ${idx} must be an object.`, {
              code: 'MANIFEST_INVALID',
              stage: 'manifest',
              path: resolvedManifest,
            });
          }
          if (!isNormalizedLiteralRoute(entry.from) || !isNormalizedLiteralRoute(entry.to)) {
            throw new DeployError(
              `Build manifest redirect at index ${idx} has invalid routes ("${String(entry.from)}" -> "${String(entry.to)}").`,
              {
                code: 'MANIFEST_INVALID',
                stage: 'manifest',
                path: resolvedManifest,
              },
            );
          }
          if (entry.status !== undefined && entry.status !== 301) {
            throw new DeployError(
              `Build manifest redirect "${entry.from}" has unsupported status "${String(entry.status)}" (expected 301).`,
              {
                code: 'MANIFEST_INVALID',
                stage: 'manifest',
                path: resolvedManifest,
              },
            );
          }
          return { from: entry.from, to: entry.to, status: /** @type {const} */ (301) };
        })
        .sort((a, b) => comparePosixPaths(a.from, b.from));

      const fromSet = new Set();
      for (const r of normalizedRedirects) {
        if (fromSet.has(r.from)) {
          throw new DeployError(`Build manifest contains duplicate redirect source "${r.from}".`, {
            code: 'MANIFEST_INVALID',
            stage: 'manifest',
            path: resolvedManifest,
          });
        }
        fromSet.add(r.from);
      }
      for (const r of normalizedRedirects) {
        if (r.from === r.to || fromSet.has(r.to)) {
          throw new DeployError(
            `Build manifest redirect "${r.from}" -> "${r.to}" forms a self-redirect, chain, or cycle.`,
            {
              code: 'MANIFEST_REDIRECT_INVALID',
              stage: 'manifest',
              path: resolvedManifest,
            },
          );
        }
      }

      manifest.redirects = normalizedRedirects;
      manifest.redirectSiteUrl = normalizeDeploySiteUrl(redirectSiteUrl ?? null, { stage: 'manifest' });
    }
  }

  await writeJsonAtomic(resolvedManifest, manifest);
  return manifest;
}

/**
 * Read and rigorously verify the `.gutendocs/` build manifest against the resolved `paths.output` directory.
 * Rejects missing, malformed, preview (`--include-drafts`), extra, missing, modified files,
 * and invalid or tampered redirects/stubs.
 *
 * @param {object} params
 * @param {string} params.projectRoot - Absolute project root
 * @param {string} params.outputDir - Resolved absolute paths.output directory
 * @param {string} [params.manifestPath] - Optional override path to build manifest
 * @param {string} [params.target] - Target name for error diagnostics
 * @param {AbortSignal} [params.signal]
 * @param {string | null | undefined} [params.siteUrl] - Optional configured siteUrl to verify against manifest
 * @returns {Promise<{
 *   root: string,
 *   files: ReadonlyArray<Readonly<{ path: string, size: number, sha256: string }>>,
 *   redirects: ReadonlyArray<Readonly<{ from: string, to: string, status: 301 }>>,
 *   redirectSiteUrl: string | null,
 *   wordpressVersion: string | null,
 *   preview: false
 * }>}
 */
export async function verifyBuildManifest({
  projectRoot,
  outputDir,
  manifestPath,
  target,
  signal,
  siteUrl = undefined,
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
  /** @type {Set<string>} */
  const detectedStubPaths = new Set();

  for (const actualPath of actualMap.keys()) {
    if (!expectedMap.has(actualPath)) {
      extra.push(actualPath);
    }
  }

  /** @type {Array<{ expectedPath: string, expected: { path: string, size: number, sha256: string }, actual: { fullPath: string, size: number } }>} */
  const toHash = [];
  for (const [expectedPath, expected] of expectedMap.entries()) {
    const actual = actualMap.get(expectedPath);
    if (!actual) {
      missing.push(expectedPath);
      continue;
    }

    if (actual.size !== expected.size) {
      modified.push(expectedPath);
      continue;
    }

    toHash.push({ expectedPath, expected, actual });
  }

  const verifyConcurrency = Math.min(HASH_CONCURRENCY, Math.max(1, toHash.length));
  let verifyCursor = 0;
  await Promise.all(
    Array.from({ length: verifyConcurrency }, async () => {
      while (verifyCursor < toHash.length) {
        if (signal?.aborted) {
          throw new DeployError('Deployment aborted during manifest verification.', {
            code: 'DEPLOY_ABORTED',
            stage: 'manifest',
            target,
          });
        }
        const item = toHash[verifyCursor++];
        const isIndexHtml =
          item.expectedPath === 'index.html' || item.expectedPath.endsWith('/index.html');
        const { sha256: actualHash, isRedirectStub } = await hashFileWithStubCheck(
          item.actual.fullPath,
          isIndexHtml,
        );
        if (actualHash !== item.expected.sha256) {
          modified.push(item.expectedPath);
        } else if (isRedirectStub) {
          detectedStubPaths.add(item.expectedPath);
        }
      }
    }),
  );
  modified.sort(comparePosixPaths);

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

  // 5. Validate optional manifest.redirects and verify every stub + reverse-check unlisted stubs
  let manifestRedirectSiteUrl = null;
  if (manifest.redirectSiteUrl !== undefined && manifest.redirectSiteUrl !== null) {
    try {
      manifestRedirectSiteUrl = normalizeDeploySiteUrl(manifest.redirectSiteUrl, {
        target,
        stage: 'manifest',
      });
    } catch (err) {
      throw new DeployError(
        `Build manifest has invalid "redirectSiteUrl": ${err instanceof Error ? err.message : String(err)}`,
        {
          code: 'MANIFEST_INVALID',
          stage: 'manifest',
          target,
          path: resolvedManifest,
          cause: err,
        },
      );
    }
  }

  /** @type {Array<Readonly<{ from: string, to: string, status: 301 }>>} */
  const verifiedRedirects = [];
  if (manifest.redirects !== undefined) {
    if (!Array.isArray(manifest.redirects)) {
      throw new DeployError('Build manifest "redirects" must be an array.', {
        code: 'MANIFEST_INVALID',
        stage: 'manifest',
        target,
        path: resolvedManifest,
      });
    }

    const fromSet = new Set();
    let prevFrom = null;
    for (let i = 0; i < manifest.redirects.length; i += 1) {
      const entry = manifest.redirects[i];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new DeployError(`Build manifest redirect at index ${i} must be an object.`, {
          code: 'MANIFEST_INVALID',
          stage: 'manifest',
          target,
          path: resolvedManifest,
        });
      }
      const keys = Object.keys(entry).sort(comparePosixPaths);
      if (keys.length !== 3 || keys[0] !== 'from' || keys[1] !== 'status' || keys[2] !== 'to') {
        throw new DeployError(
          `Build manifest redirect at index ${i} must have exact keys { from, to, status }.`,
          {
            code: 'MANIFEST_INVALID',
            stage: 'manifest',
            target,
            path: resolvedManifest,
          },
        );
      }
      if (!isNormalizedLiteralRoute(entry.from) || !isNormalizedLiteralRoute(entry.to)) {
        throw new DeployError(
          `Build manifest redirect at index ${i} has invalid route "${String(entry.from)}" -> "${String(entry.to)}".`,
          {
            code: 'MANIFEST_REDIRECT_INVALID',
            stage: 'manifest',
            target,
            path: resolvedManifest,
          },
        );
      }
      if (entry.status !== 301) {
        throw new DeployError(
          `Build manifest redirect "${entry.from}" has invalid status "${String(entry.status)}" (expected 301).`,
          {
            code: 'MANIFEST_INVALID',
            stage: 'manifest',
            target,
            path: resolvedManifest,
          },
        );
      }
      if (prevFrom !== null && comparePosixPaths(prevFrom, entry.from) >= 0) {
        throw new DeployError(
          `Build manifest "redirects" must be strictly sorted with unique "from" routes (problem near "${entry.from}").`,
          {
            code: 'MANIFEST_INVALID',
            stage: 'manifest',
            target,
            path: resolvedManifest,
          },
        );
      }
      prevFrom = entry.from;
      fromSet.add(entry.from);
      verifiedRedirects.push(Object.freeze({ from: entry.from, to: entry.to, status: /** @type {const} */ (301) }));
    }

    // Reject self-redirects, chains, and cycles (from and to must be disjoint)
    for (const r of verifiedRedirects) {
      if (r.from === r.to) {
        throw new DeployError(`Build manifest contains self-redirect "${r.from}" -> "${r.to}".`, {
          code: 'MANIFEST_REDIRECT_INVALID',
          stage: 'manifest',
          target,
          path: resolvedManifest,
        });
      }
      if (fromSet.has(r.to)) {
        throw new DeployError(
          `Build manifest redirect "${r.from}" -> "${r.to}" forms a redirect chain or cycle.`,
          {
            code: 'MANIFEST_REDIRECT_INVALID',
            stage: 'manifest',
            target,
            path: resolvedManifest,
          },
        );
      }
    }

    // Verify stub and destination index.html files exist in verified output
    for (const r of verifiedRedirects) {
      const stubRel = routeToOutputRelPath(r.from);
      if (!expectedMap.has(stubRel)) {
        throw new DeployError(
          `Build manifest redirect "${r.from}" -> "${r.to}" is missing stub file "${stubRel}" in build output.`,
          {
            code: 'MANIFEST_REDIRECT_INVALID',
            stage: 'manifest',
            target,
            path: stubRel,
            hint: 'Run `gutendocs build` to regenerate verified redirect stubs.',
          },
        );
      }
      const destRel = routeToOutputRelPath(r.to);
      if (!expectedMap.has(destRel)) {
        throw new DeployError(
          `Build manifest redirect "${r.from}" -> "${r.to}" points to missing destination "${destRel}" in build output.`,
          {
            code: 'MANIFEST_REDIRECT_INVALID',
            stage: 'manifest',
            target,
            path: destRel,
            hint: 'Run `gutendocs build` to regenerate a valid static build.',
          },
        );
      }
    }
  }

  // Catch siteUrl drift between current project config and prebuilt redirect stubs (e.g. on --skip-build)
  if (siteUrl !== undefined && verifiedRedirects.length > 0) {
    const expectedSiteUrl = normalizeDeploySiteUrl(siteUrl, { target, stage: 'manifest' });
    if (manifestRedirectSiteUrl !== expectedSiteUrl) {
      throw new DeployError(
        `Build manifest redirectSiteUrl (${manifestRedirectSiteUrl ?? 'none'}) does not match configured siteUrl (${expectedSiteUrl ?? 'none'}).`,
        {
          code: 'MANIFEST_SITE_URL_MISMATCH',
          stage: 'manifest',
          target,
          path: resolvedManifest,
          hint: 'Run `gutendocs build` (without `--skip-build`) so redirect stubs match the current siteUrl.',
        },
      );
    }
  }

  // Verify every declared redirect stub matches renderRedirectStub() byte-for-byte
  const redirectStubPaths = new Set();
  for (const r of verifiedRedirects) {
    const stubRel = routeToOutputRelPath(r.from);
    redirectStubPaths.add(stubRel);
    const expectedHtml = renderRedirectStub({ from: r.from, to: r.to }, manifestRedirectSiteUrl);
    const expectedBuf = Buffer.from(expectedHtml, 'utf8');
    const expectedSha = crypto.createHash('sha256').update(expectedBuf).digest('hex');
    const verifiedEntry = expectedMap.get(stubRel);
    if (!verifiedEntry || verifiedEntry.size !== expectedBuf.length || verifiedEntry.sha256 !== expectedSha) {
      throw new DeployError(
        `Redirect stub "${stubRel}" for "${r.from}" -> "${r.to}" does not match the expected generated stub bytes.`,
        {
          code: 'MANIFEST_REDIRECT_STUB_MISMATCH',
          stage: 'manifest',
          target,
          path: stubRel,
          hint: 'Run `gutendocs build` to regenerate verified redirect stubs.',
        },
      );
    }
  }

  // Reverse-check every detected redirect stub (captured during the single hash pass)
  // to catch removed/omitted manifest.redirects rows without re-reading every index.html from disk.
  const sortedDetectedStubs = [...detectedStubPaths].sort(comparePosixPaths);
  for (const relPath of sortedDetectedStubs) {
    if (redirectStubPaths.has(relPath)) {
      continue;
    }
    throw new DeployError(
      `Build output contains an undeclared redirect stub at "${relPath}" that is missing from build manifest "redirects".`,
      {
        code: 'MANIFEST_REDIRECT_MISSING',
        stage: 'manifest',
        target,
        path: relPath,
        hint: 'Run `gutendocs build` to regenerate a consistent build manifest.',
      },
    );
  }

  const sortedFiles = [...expectedMap.values()]
    .sort((a, b) => comparePosixPaths(a.path, b.path))
    .map((entry) => Object.freeze({ path: entry.path, size: entry.size, sha256: entry.sha256 }));

  return Object.freeze({
    root: realOutputDir,
    files: Object.freeze(sortedFiles),
    redirects: Object.freeze(verifiedRedirects),
    redirectSiteUrl: manifestRedirectSiteUrl,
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

  /** @type {string[]} */
  const validatedManagedRedirectFiles = [];
  if (parsed.managedRedirectFiles !== undefined) {
    if (!Array.isArray(parsed.managedRedirectFiles)) {
      throw new DeployError(`Deployment state at "${statePath}" has invalid "managedRedirectFiles".`, {
        code: 'STATE_CORRUPT',
        stage: 'state',
        target,
        plugin,
        path: statePath,
      });
    }
    const seenManaged = new Set();
    for (const relPath of parsed.managedRedirectFiles) {
      if (typeof relPath !== 'string' || !ALL_NATIVE_REDIRECT_FILES.includes(relPath)) {
        throw new DeployError(
          `Deployment state at "${statePath}" contains invalid managed redirect file "${String(relPath)}".`,
          {
            code: 'STATE_CORRUPT',
            stage: 'state',
            target,
            plugin,
            path: statePath,
          },
        );
      }
      if (!seenManaged.has(relPath)) {
        seenManaged.add(relPath);
        validatedManagedRedirectFiles.push(relPath);
      }
    }
    validatedManagedRedirectFiles.sort(comparePosixPaths);
  }

  return {
    matched: true,
    state: Object.freeze({
      version: /** @type {const} */ (1),
      target,
      plugin,
      destinationKey,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
      files: Object.freeze(validatedFiles),
      managedRedirectFiles: Object.freeze(validatedManagedRedirectFiles),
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
 * @param {readonly string[]} [params.managedRedirectFiles=[]]
 * @param {string} [params.stateDir]
 * @returns {Promise<string>} Path to written state file
 */
export async function writeDeployState({
  projectRoot,
  target,
  plugin,
  destinationKey,
  files,
  managedRedirectFiles = [],
  stateDir,
}) {
  const statePath = getDeployStatePath(projectRoot, target, stateDir);
  const sorted = [...files]
    .map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 }))
    .sort((a, b) => comparePosixPaths(a.path, b.path));

  const sortedManaged = [...new Set(managedRedirectFiles)]
    .filter((p) => {
      if (typeof p !== 'string' || !ALL_NATIVE_REDIRECT_FILES.includes(p)) {
        throw new DeployError(`Invalid managed redirect file "${String(p)}" for deploy state.`, {
          code: 'STATE_CORRUPT',
          stage: 'state',
          target,
          plugin,
          path: statePath,
        });
      }
      return true;
    })
    .sort(comparePosixPaths);

  /** @type {{ version: 1, target: string, plugin: string, destinationKey: string, updatedAt: string, files: Array<{ path: string, size: number, sha256: string }>, managedRedirectFiles?: string[] }} */
  const payload = {
    version: 1,
    target,
    plugin,
    destinationKey,
    updatedAt: new Date().toISOString(),
    files: sorted,
  };

  if (sortedManaged.length > 0) {
    payload.managedRedirectFiles = sortedManaged;
  }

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
