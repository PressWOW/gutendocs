import crypto from 'node:crypto';
import { createReadStream, lstatSync, readdirSync, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isGeneratedRedirectStub, renderRedirectStub } from '../build/redirects.js';
import { normalizeSiteUrl } from '../config/index.js';
import { DeployError } from './errors.js';
import { assertSafeRelativePosixPath, isSameOrInside, resolveCanonicalPath } from './safety.js';

export const BUILD_MANIFEST_RELATIVE_PATH = '.gutendocs/build-manifest.json';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const ROUTE_SEGMENT_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REDIRECT_STUB_PREFIX_BUF = Buffer.from(
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex"><meta http-equiv="refresh" content="0;url=',
  'utf8',
);
const MAX_REDIRECT_STUB_BYTES = 65536;
const HASH_CONCURRENCY = 16;

function isNormalizedLiteralRoute(route) {
  if (typeof route !== 'string' || !route || /[\u0000-\u001f\u007f\s]/.test(route)) return false;
  if (route === '/') return true;
  if (!route.startsWith('/') || !route.endsWith('/')) return false;
  const segs = route.slice(1, -1).split('/');
  return segs.length > 0 && segs.every((seg) => ROUTE_SEGMENT_RE.test(seg));
}

function routeToOutputRelPath(route) {
  return route === '/' ? 'index.html' : `${route.slice(1)}index.html`;
}

function normalizeManifestSiteUrl(rawSiteUrl, { target, stage = 'manifest' } = {}) {
  if (rawSiteUrl === undefined || rawSiteUrl === null) return null;
  try {
    return normalizeSiteUrl(rawSiteUrl);
  } catch (err) {
    throw new DeployError(err instanceof Error ? err.message : String(err), {
      code: 'INVALID_SITE_URL', stage, target, hint: err?.hint, cause: err,
    });
  }
}

async function hashFileWithStubCheck(filePath, checkRedirectStub = false) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = createReadStream(filePath);
    let maybeStub = checkRedirectStub;
    let totalBytes = 0;
    const stubChunks = [];

    stream.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(buf);
      if (!maybeStub) return;
      totalBytes += buf.length;
      if (totalBytes > MAX_REDIRECT_STUB_BYTES) {
        maybeStub = false;
        stubChunks.length = 0;
        return;
      }
      stubChunks.push(buf);
      if (totalBytes >= REDIRECT_STUB_PREFIX_BUF.length) {
        const head = stubChunks.length === 1 ? stubChunks[0] : Buffer.concat(stubChunks);
        if (head.subarray(0, REDIRECT_STUB_PREFIX_BUF.length).compare(REDIRECT_STUB_PREFIX_BUF) !== 0) {
          maybeStub = false;
          stubChunks.length = 0;
        }
      }
    });

    stream.on('error', reject);
    stream.on('end', () => {
      const fullBuf = maybeStub && stubChunks.length > 0
        ? (stubChunks.length === 1 ? stubChunks[0] : Buffer.concat(stubChunks))
        : null;
      resolve({
        sha256: hash.digest('hex'),
        isRedirectStub: fullBuf ? isGeneratedRedirectStub(fullBuf) : false,
      });
    });
  });
}

export async function hashFileSha256(filePath) {
  return (await hashFileWithStubCheck(filePath, false)).sha256;
}

export function comparePosixPaths(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function collectOutputFiles(rootDir, prefix = '', out = new Map()) {
  const dirPath = prefix ? path.join(rootDir, ...prefix.split('/')) : rootDir;
  const entries = (await fs.readdir(dirPath, { withFileTypes: true })).sort((a, b) => comparePosixPaths(a.name, b.name));

  for (const entry of entries) {
    const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    const fullPath = path.join(dirPath, entry.name);
    const stat = entry.isSymbolicLink() ? null : await fs.lstat(fullPath);
    if (!stat || stat.isSymbolicLink()) {
      throw new DeployError(`Build output contains a symbolic link at "${relPath}", which is not allowed in static output.`, {
        code: 'OUTPUT_SYMLINK', stage: 'manifest', path: relPath,
        hint: 'Rebuild with `gutendocs build` so output contains only regular static files.',
      });
    }
    if (stat.isDirectory()) await collectOutputFiles(rootDir, relPath, out);
    else if (stat.isFile()) out.set(relPath, { fullPath, size: stat.size });
    else {
      throw new DeployError(`Build output contains an unsupported non-file entry at "${relPath}".`, {
        code: 'INVALID_OUTPUT_ENTRY', stage: 'manifest', path: relPath,
      });
    }
  }
  return out;
}

function validateRedirectsList(redirects, { strict, target, manifestPath }) {
  const fail = (message, code = 'MANIFEST_INVALID') => {
    throw new DeployError(message, { code, stage: 'manifest', target, path: manifestPath });
  };
  if (!Array.isArray(redirects)) fail('Build manifest "redirects" must be an array.');

  const out = [];
  const fromSet = new Set();
  let prevFrom = null;
  for (let i = 0; i < redirects.length; i += 1) {
    const entry = redirects[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      fail(`Build manifest redirect at index ${i} must be an object.`);
    }
    if (strict) {
      const keys = Object.keys(entry).sort(comparePosixPaths);
      if (keys.length !== 3 || keys[0] !== 'from' || keys[1] !== 'status' || keys[2] !== 'to') {
        fail(`Build manifest redirect at index ${i} must have exact keys { from, to, status }.`);
      }
    }
    if (!isNormalizedLiteralRoute(entry.from) || !isNormalizedLiteralRoute(entry.to)) {
      fail(
        `Build manifest redirect at index ${i} has invalid routes ("${String(entry.from)}" -> "${String(entry.to)}").`,
        strict ? 'MANIFEST_REDIRECT_INVALID' : 'MANIFEST_INVALID',
      );
    }
    if ((strict && entry.status !== 301) || (!strict && entry.status !== undefined && entry.status !== 301)) {
      fail(`Build manifest redirect "${entry.from}" has invalid status "${String(entry.status)}" (expected 301).`);
    }
    if (strict && prevFrom !== null && comparePosixPaths(prevFrom, entry.from) >= 0) {
      fail(`Build manifest "redirects" must be strictly sorted with unique "from" routes (problem near "${entry.from}").`);
    }
    prevFrom = entry.from;
    out.push({ from: entry.from, to: entry.to, status: 301 });
  }

  if (!strict) out.sort((a, b) => comparePosixPaths(a.from, b.from));
  for (const redirect of out) {
    if (fromSet.has(redirect.from)) fail(`Build manifest contains duplicate redirect source "${redirect.from}".`);
    fromSet.add(redirect.from);
  }
  for (const redirect of out) {
    if (redirect.from === redirect.to || fromSet.has(redirect.to)) {
      fail(`Build manifest redirect "${redirect.from}" -> "${redirect.to}" forms a self-redirect, chain, or cycle.`, 'MANIFEST_REDIRECT_INVALID');
    }
  }
  return out;
}

export async function createBuildManifest({
  projectRoot, outputDir, manifestPath, wordpressVersion = 'unknown',
  preview = false, redirects, redirectSiteUrl, inputInventory,
}) {
  const resolvedManifest = manifestPath ?? path.join(projectRoot, BUILD_MANIFEST_RELATIVE_PATH);
  const { canonicalPath: canonicalRoot } = await resolveCanonicalPath(projectRoot);
  const { canonicalPath: canonicalOut } = await resolveCanonicalPath(outputDir);
  const relOutput = path.relative(canonicalRoot, canonicalOut).split(path.sep).join('/');

  const fileMap = await collectOutputFiles(canonicalOut);
  const sortedPaths = [...fileMap.keys()].sort(comparePosixPaths);
  for (const relPath of sortedPaths) assertSafeRelativePosixPath(relPath, { stage: 'manifest' });

  const files = new Array(sortedPaths.length);
  const previewFlag = Boolean(preview);
  const concurrency = Math.min(HASH_CONCURRENCY, Math.max(1, sortedPaths.length));
  let cursor = 0;

  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (cursor < sortedPaths.length) {
      const idx = cursor;
      cursor += 1;
      const relPath = sortedPaths[idx];
      const info = fileMap.get(relPath);
      files[idx] = { path: relPath, size: info.size, sha256: await hashFileSha256(info.fullPath), preview: previewFlag };
    }
  }));

  const manifest = {
    version: 1, output: relOutput, wordpressVersion, preview: previewFlag, builtAt: new Date().toISOString(), files,
  };
  if (redirects !== undefined) {
    const validated = validateRedirectsList(redirects, { strict: false, manifestPath: resolvedManifest });
    if (validated.length > 0) {
      manifest.redirects = validated;
      manifest.redirectSiteUrl = normalizeManifestSiteUrl(redirectSiteUrl ?? null, { stage: 'manifest' });
    }
  }
  if (inputInventory !== undefined && inputInventory !== null) manifest.inputInventory = inputInventory;

  await writeJsonAtomic(resolvedManifest, manifest);
  return manifest;
}

export async function verifyBuildManifest({
  projectRoot, outputDir, manifestPath, target, signal, siteUrl = undefined, allowPreview = false,
}) {
  if (signal?.aborted) {
    throw new DeployError('Deployment aborted before manifest verification.', { code: 'DEPLOY_ABORTED', stage: 'manifest', target });
  }

  const resolvedManifest = manifestPath ?? path.join(projectRoot, BUILD_MANIFEST_RELATIVE_PATH);
  const invalid = (message, code = 'MANIFEST_INVALID', filePath = resolvedManifest, hint, cause) => {
    throw new DeployError(message, { code, stage: 'manifest', target, path: filePath, hint, cause });
  };

  let rawText;
  try {
    rawText = await fs.readFile(resolvedManifest, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      invalid(
        `Build manifest not found at "${resolvedManifest}".`, 'MANIFEST_MISSING', resolvedManifest,
        'Run `gutendocs build` (or deploy without `--skip-build`) to generate a verified build manifest.', err,
      );
    }
    invalid(`Failed to read build manifest at "${resolvedManifest}": ${err.message}`, 'MANIFEST_READ_ERROR', resolvedManifest, undefined, err);
  }

  let manifest;
  try {
    manifest = JSON.parse(rawText);
  } catch (err) {
    invalid(
      `Build manifest at "${resolvedManifest}" is not valid JSON.`,
      'MANIFEST_INVALID',
      resolvedManifest,
      'Run `gutendocs build` to regenerate the build manifest.',
      err,
    );
  }

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    invalid('Build manifest must be a JSON object.');
  }
  if (manifest.version !== 1) {
    invalid(
      `Unsupported build manifest version "${String(manifest.version)}" (expected 1).`,
      'MANIFEST_INVALID',
      resolvedManifest,
      'Run `gutendocs build` to regenerate the build manifest.',
    );
  }
  if (typeof manifest.preview !== 'boolean') invalid('Build manifest is missing boolean "preview" flag.');
  if (!allowPreview && manifest.preview === true) {
    invalid(
      'Refusing to deploy a preview build generated with `--include-drafts`.', 'PREVIEW_BUILD_REJECTED',
      resolvedManifest, 'Run `gutendocs build` without `--include-drafts` to produce a publishable build.',
    );
  }
  if (!Array.isArray(manifest.files)) invalid('Build manifest must contain a "files" array.');

  let outputStat;
  try {
    outputStat = await fs.lstat(outputDir);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      invalid(
        `Build output directory "${outputDir}" does not exist.`,
        'OUTPUT_MISSING',
        outputDir,
        'Run `gutendocs build` before deploying with `--skip-build`.',
        err,
      );
    }
    throw err;
  }
  if (outputStat.isSymbolicLink() || !outputStat.isDirectory()) {
    invalid(`Build output path "${outputDir}" must be a real directory (not a file or symlink).`, 'OUTPUT_INVALID', outputDir);
  }

  const realOutputDir = await fs.realpath(outputDir);
  const { canonicalPath: canonicalProjectRoot } = await resolveCanonicalPath(projectRoot);
  if (realOutputDir === canonicalProjectRoot || !isSameOrInside(realOutputDir, canonicalProjectRoot)) {
    invalid(
      `Build output directory "${outputDir}" resolves to "${realOutputDir}", which escapes or equals the project root.`,
      'OUTPUT_SYMLINK_ESCAPE', outputDir,
      'Ensure paths.output and all of its parent directories stay inside the project root without symlink escapes.',
    );
  }
  const expectedRelOutput = path.relative(canonicalProjectRoot, realOutputDir).split(path.sep).join('/');
  if (typeof manifest.output === 'string' && manifest.output.length > 0) {
    const normalizedManifestOutput = manifest.output.replace(/\\/g, '/').replace(/\/+$/, '');
    if (normalizedManifestOutput !== expectedRelOutput) {
      invalid(
        `Build manifest targets output "${normalizedManifestOutput}", which does not match configured output "${expectedRelOutput}".`,
        'MANIFEST_OUTPUT_MISMATCH', resolvedManifest,
        'Run `gutendocs build` to rebuild for the current paths.output configuration.',
      );
    }
  }

  const expectedMap = new Map();
  const previewFiles = [];
  for (let i = 0; i < manifest.files.length; i += 1) {
    const entry = manifest.files[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      invalid(`Build manifest entry at index ${i} must be an object.`);
    }
    const relPath = assertSafeRelativePosixPath(entry.path, { stage: 'manifest', target });
    if (expectedMap.has(relPath)) invalid(`Build manifest contains duplicate entry "${relPath}".`, 'MANIFEST_INVALID', relPath);
    if (!Number.isSafeInteger(entry.size) || entry.size < 0) {
      invalid(`Build manifest entry "${relPath}" has invalid size "${String(entry.size)}".`, 'MANIFEST_INVALID', relPath);
    }
    if (typeof entry.sha256 !== 'string' || !SHA256_HEX_RE.test(entry.sha256)) {
      invalid(`Build manifest entry "${relPath}" has invalid sha256 digest.`, 'MANIFEST_INVALID', relPath);
    }
    if (entry.preview !== undefined && typeof entry.preview !== 'boolean') {
      invalid(`Build manifest entry "${relPath}" has non-boolean preview flag.`, 'MANIFEST_INVALID', relPath);
    }
    if (entry.preview === true) previewFiles.push(relPath);
    expectedMap.set(relPath, { path: relPath, size: entry.size, sha256: entry.sha256 });
  }
  if (!allowPreview && previewFiles.length > 0) {
    invalid(
      `Refusing to deploy build containing preview (\`--include-drafts\`) files: ${formatPathList(previewFiles)}.`,
      'PREVIEW_BUILD_REJECTED', resolvedManifest, 'Run `gutendocs build` without `--include-drafts` first.',
    );
  }

  const actualMap = await collectOutputFiles(realOutputDir);
  const missing = [];
  const extra = [...actualMap.keys()].filter((relPath) => !expectedMap.has(relPath));
  const modified = [];
  const detectedStubPaths = new Set();
  const toHash = [];
  for (const [expectedPath, expected] of expectedMap.entries()) {
    const actual = actualMap.get(expectedPath);
    if (!actual) missing.push(expectedPath);
    else if (actual.size !== expected.size) modified.push(expectedPath);
    else toHash.push({ expectedPath, expected, actual });
  }

  const verifyConcurrency = Math.min(HASH_CONCURRENCY, Math.max(1, toHash.length));
  let verifyCursor = 0;
  await Promise.all(Array.from({ length: verifyConcurrency }, async () => {
    while (verifyCursor < toHash.length) {
      if (signal?.aborted) {
        throw new DeployError('Deployment aborted during manifest verification.', { code: 'DEPLOY_ABORTED', stage: 'manifest', target });
      }
      const item = toHash[verifyCursor];
      verifyCursor += 1;
      const isIndexHtml = item.expectedPath === 'index.html' || item.expectedPath.endsWith('/index.html');
      const { sha256: actualHash, isRedirectStub } = await hashFileWithStubCheck(item.actual.fullPath, isIndexHtml);
      if (actualHash !== item.expected.sha256) modified.push(item.expectedPath);
      else if (isRedirectStub) detectedStubPaths.add(item.expectedPath);
    }
  }));
  modified.sort(comparePosixPaths);

  if (missing.length > 0 || extra.length > 0 || modified.length > 0) {
    const parts = [];
    if (missing.length > 0) parts.push(`missing (${missing.length}): ${formatPathList(missing)}`);
    if (extra.length > 0) parts.push(`extra (${extra.length}): ${formatPathList(extra)}`);
    if (modified.length > 0) parts.push(`modified (${modified.length}): ${formatPathList(modified)}`);
    invalid(
      `Build output "${expectedRelOutput}" does not match build manifest: ${parts.join('; ')}.`,
      'MANIFEST_MISMATCH', realOutputDir,
      'Run `gutendocs build` (or deploy without `--skip-build`) to produce a clean verified build.',
    );
  }

  let manifestRedirectSiteUrl = null;
  if (manifest.redirectSiteUrl !== undefined && manifest.redirectSiteUrl !== null) {
    try {
      manifestRedirectSiteUrl = normalizeManifestSiteUrl(manifest.redirectSiteUrl, { target, stage: 'manifest' });
    } catch (err) {
      invalid(`Build manifest has invalid "redirectSiteUrl": ${err.message}`, 'MANIFEST_INVALID', resolvedManifest, undefined, err);
    }
  }

  const verifiedRedirects = manifest.redirects !== undefined
    ? validateRedirectsList(manifest.redirects, { strict: true, target, manifestPath: resolvedManifest }).map((r) => Object.freeze(r))
    : [];

  if (siteUrl !== undefined && verifiedRedirects.length > 0) {
    const expectedSiteUrl = normalizeManifestSiteUrl(siteUrl, { target, stage: 'manifest' });
    if (manifestRedirectSiteUrl !== expectedSiteUrl) {
      invalid(
        `Build manifest redirectSiteUrl (${manifestRedirectSiteUrl ?? 'none'}) does not match configured siteUrl (${expectedSiteUrl ?? 'none'}).`,
        'MANIFEST_SITE_URL_MISMATCH', resolvedManifest,
        'Run `gutendocs build` (without `--skip-build`) so redirect stubs match the current siteUrl.',
      );
    }
  }

  const redirectStubPaths = new Set();
  for (const redirect of verifiedRedirects) {
    const stubRel = routeToOutputRelPath(redirect.from);
    const destRel = routeToOutputRelPath(redirect.to);
    if (!expectedMap.has(stubRel)) {
      invalid(
        `Build manifest redirect "${redirect.from}" -> "${redirect.to}" is missing stub file "${stubRel}" in build output.`,
        'MANIFEST_REDIRECT_INVALID', stubRel, 'Run `gutendocs build` to regenerate verified redirect stubs.',
      );
    }
    if (!expectedMap.has(destRel)) {
      invalid(
        `Build manifest redirect "${redirect.from}" -> "${redirect.to}" points to missing destination "${destRel}" in build output.`,
        'MANIFEST_REDIRECT_INVALID', destRel, 'Run `gutendocs build` to regenerate a valid static build.',
      );
    }
    redirectStubPaths.add(stubRel);

    const expectedBuf = Buffer.from(renderRedirectStub({ from: redirect.from, to: redirect.to }, manifestRedirectSiteUrl), 'utf8');
    const expectedSha = crypto.createHash('sha256').update(expectedBuf).digest('hex');
    const verifiedEntry = expectedMap.get(stubRel);
    if (verifiedEntry.size !== expectedBuf.length || verifiedEntry.sha256 !== expectedSha) {
      invalid(
        `Redirect stub "${stubRel}" for "${redirect.from}" -> "${redirect.to}" does not match the expected generated stub bytes.`,
        'MANIFEST_REDIRECT_STUB_MISMATCH', stubRel, 'Run `gutendocs build` to regenerate verified redirect stubs.',
      );
    }
  }

  for (const relPath of [...detectedStubPaths].sort(comparePosixPaths)) {
    if (!redirectStubPaths.has(relPath)) {
      invalid(
        `Build output contains an undeclared redirect stub at "${relPath}" that is missing from build manifest "redirects".`,
        'MANIFEST_REDIRECT_MISSING', relPath, 'Run `gutendocs build` to regenerate a consistent build manifest.',
      );
    }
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
    preview: manifest.preview,
    inputInventory: manifest.inputInventory ?? null,
  });
}

function statRecord(stat) {
  return {
    size: Number(stat.size),
    mtimeNs: stat.mtimeNs.toString(),
    ctimeNs: stat.ctimeNs.toString(),
    ino: stat.ino.toString(),
    dev: stat.dev.toString(),
  };
}

function statMatches(saved, stat) {
  return Boolean(
    saved
    && saved.size === Number(stat.size)
    && saved.mtimeNs === stat.mtimeNs.toString()
    && saved.ctimeNs === stat.ctimeNs.toString()
    && saved.ino === stat.ino.toString()
    && saved.dev === stat.dev.toString(),
  );
}

function hashDirEntries(entries) {
  const sorted = [...entries].sort((a, b) => comparePosixPaths(a.name, b.name));
  const lines = sorted.map((entry) => {
    const kind = entry.isDirectory() ? 'd' : entry.isFile() ? 'f' : entry.isSymbolicLink() ? 'l' : 'o';
    return `${entry.name}\0${kind}`;
  });
  return crypto.createHash('sha256').update(lines.join('\n')).digest('hex');
}

function toInvPath(absPath, root) {
  const normalized = path.resolve(absPath);
  if (isSameOrInside(normalized, root)) {
    return path.relative(root, normalized).split(path.sep).join('/') || '.';
  }
  return normalized.split(path.sep).join('/');
}

function fromInvPath(invPath, root) {
  if (path.isAbsolute(invPath)) return invPath;
  return invPath === '.' ? root : path.join(root, ...invPath.split('/'));
}

function resolveRootSync(projectRoot) {
  const abs = path.resolve(projectRoot);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function lstatOrNull(filePath) {
  try {
    return lstatSync(filePath, { bigint: true });
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

export function collectInputInventory(config, { mode = 'public', toolVersion = '0.0.0', extraRoots = [] } = {}) {
  const root = resolveRootSync(config.projectRoot);
  const cfgStat = lstatOrNull(config.configPath ?? path.join(root, 'gutendocs.json'));
  const configExists = Boolean(cfgStat?.isFile());
  const configStat = configExists ? statRecord(cfgStat) : null;

  const dirsMap = new Map();
  const filesMap = new Map();

  function recordFile(fullPath) {
    const stat = lstatOrNull(fullPath);
    if (stat?.isFile()) {
      const key = toInvPath(fullPath, root);
      filesMap.set(key, { path: key, ...statRecord(stat) });
    }
  }

  function walkTree(absDir, recurse = true, onlyFiles = null) {
    const dirKey = toInvPath(absDir, root);
    const stat = lstatOrNull(absDir);
    if (!stat?.isDirectory()) {
      dirsMap.set(dirKey, { path: dirKey, exists: false, entriesHash: null });
      return;
    }
    const entries = readdirSync(absDir, { withFileTypes: true });
    dirsMap.set(dirKey, { path: dirKey, exists: true, entriesHash: hashDirEntries(entries) });
    if (onlyFiles) {
      for (const name of onlyFiles) recordFile(path.join(absDir, name));
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(absDir, entry.name);
      if (entry.isDirectory() && recurse) walkTree(fullPath, true);
      else if (entry.isFile()) recordFile(fullPath);
    }
  }

  const pathsObj = config.paths ?? {};
  for (const key of ['docs', 'themes', 'plugins', 'blocks']) {
    walkTree(pathsObj[key] ? path.resolve(root, pathsObj[key]) : path.join(root, key));
  }
  walkTree(path.join(root, 'static'), false, config.staticFiles ?? []);
  for (const extraRoot of extraRoots) {
    if (extraRoot) walkTree(path.resolve(extraRoot));
  }

  return {
    version: 1,
    mode: mode === 'drafts' ? 'drafts' : 'public',
    configExists,
    configStat,
    effectiveTitle: config.title ?? '',
    siteUrl: config.siteUrl ?? null,
    theme: config.theme ?? null,
    toolVersion: String(toolVersion ?? '0.0.0'),
    dirs: [...dirsMap.values()].sort((a, b) => comparePosixPaths(a.path, b.path)),
    files: [...filesMap.values()].sort((a, b) => comparePosixPaths(a.path, b.path)),
  };
}

export function checkInputInventoryFreshness(
  projectRoot,
  manifest,
  { config = null, mode = 'public', toolVersion = '0.0.0', extraRoots = [] } = {},
) {
  if (!manifest || typeof manifest !== 'object') return { fresh: false, reason: 'missing_manifest' };
  const inv = manifest.inputInventory;
  if (!inv || typeof inv !== 'object' || inv.version !== 1) return { fresh: false, reason: 'missing_inventory' };

  const expectedMode = mode === 'drafts' ? 'drafts' : 'public';
  if (inv.mode !== expectedMode) return { fresh: false, reason: 'mode_mismatch' };
  if (Boolean(manifest.preview) !== (expectedMode === 'drafts')) return { fresh: false, reason: 'preview_mismatch' };
  if (inv.toolVersion !== String(toolVersion ?? '0.0.0')) return { fresh: false, reason: 'tool_version_changed' };
  if (config) {
    if (inv.effectiveTitle !== (config.title ?? '')) return { fresh: false, reason: 'title_changed' };
    if ((inv.siteUrl ?? null) !== (config.siteUrl ?? null)) return { fresh: false, reason: 'site_url_changed' };
    if ((inv.theme ?? null) !== (config.theme ?? null)) return { fresh: false, reason: 'theme_changed' };
  }

  const root = resolveRootSync(projectRoot);
  try {
    const stat = lstatOrNull(config?.configPath ?? path.join(root, 'gutendocs.json'));
    if (!stat) {
      if (inv.configExists) return { fresh: false, reason: 'config_removed' };
    } else if (!inv.configExists || !stat.isFile() || !statMatches(inv.configStat, stat)) {
      return { fresh: false, reason: 'config_changed' };
    }
  } catch {
    return { fresh: false, reason: 'config_unreadable' };
  }

  if (!Array.isArray(inv.dirs) || !Array.isArray(inv.files)) return { fresh: false, reason: 'invalid_inventory' };
  if (extraRoots.length > 0) {
    const recordedDirs = new Set(inv.dirs.map((dir) => dir.path));
    for (const extraRoot of extraRoots) {
      if (extraRoot && !recordedDirs.has(toInvPath(path.resolve(extraRoot), root))) {
        return { fresh: false, reason: 'extra_root_changed' };
      }
    }
  }

  for (const dirEntry of inv.dirs) {
    const absDir = fromInvPath(dirEntry.path, root);
    let stat;
    try {
      stat = lstatOrNull(absDir);
    } catch {
      return { fresh: false, reason: `dir_error:${dirEntry.path}` };
    }
    if (!stat) {
      if (dirEntry.exists) return { fresh: false, reason: `dir_removed:${dirEntry.path}` };
      continue;
    }
    if (!dirEntry.exists) return { fresh: false, reason: `dir_added:${dirEntry.path}` };
    if (!stat.isDirectory()) return { fresh: false, reason: `dir_type_changed:${dirEntry.path}` };
    if (hashDirEntries(readdirSync(absDir, { withFileTypes: true })) !== dirEntry.entriesHash) {
      return { fresh: false, reason: `dir_entries_changed:${dirEntry.path}` };
    }
  }

  for (const fileEntry of inv.files) {
    let stat;
    try {
      stat = lstatOrNull(fromInvPath(fileEntry.path, root));
    } catch {
      return { fresh: false, reason: `file_missing:${fileEntry.path}` };
    }
    if (!stat?.isFile() || !statMatches(fileEntry, stat)) {
      return { fresh: false, reason: `file_changed:${fileEntry.path}` };
    }
  }
  return { fresh: true };
}

export async function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  try {
    await fs.writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function formatPathList(paths) {
  const sorted = [...paths].sort(comparePosixPaths);
  return sorted.length <= 5 ? sorted.join(', ') : `${sorted.slice(0, 5).join(', ')} (+${sorted.length - 5} more)`;
}
