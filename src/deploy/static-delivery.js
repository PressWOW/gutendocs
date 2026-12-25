import crypto from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import path from 'node:path';
import { loadConfig, resolveStaticFiles, validateStaticFilesList } from '../config/index.js';
import { DeployError } from './errors.js';
import { compileExcludeMatcher, filterExcludedFiles, validateExcludePatterns } from './glob.js';
import { readDeployState, verifyBuildManifest } from './manifest.js';
import { BUILTIN_ADAPTERS } from './registry.js';
import { assertSafeRelativePosixPath } from './safety.js';

export const PROTECTED_HOST_PATHS = Object.freeze(['.htaccess']);
export const DEFAULT_PROTECTED_INSTALLER_FILES = Object.freeze(['install.sh', 'install.ps1']);
export const EXPECTED_INSTALLER_CONTENT_TYPE = 'text/plain; charset=utf-8';
export const EXPECTED_INSTALLER_XCTO = 'nosniff';
export const EXPECTED_INSTALLER_CACHE_CONTROL = 'no-store, no-transform';

/**
 * Validate raw static script bytes (no empty content, no UTF-8 BOM, no CR bytes,
 * and ASCII-only UTF-8 for `.ps1` scripts including comments).
 *
 * @param {Buffer | Uint8Array} bytes
 * @param {string} [filename='']
 * @returns {{ ok: boolean, errors: string[], sha256: string, byteLength: number }}
 */
export function validateStaticScriptBytes(bytes, filename = '') {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const errors = [];
  const label = filename || 'static script';

  if (buf.length === 0) {
    errors.push(`${label} must not be empty.`);
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    errors.push(`${label} must not contain a UTF-8 BOM (EF BB BF).`);
  }
  if (buf.includes(0x0d)) {
    errors.push(`${label} must use LF line endings (no CR / 0x0D bytes).`);
  }
  if (String(filename).toLowerCase().endsWith('.ps1')) {
    for (let i = 0; i < buf.length; i += 1) {
      const b = buf[i];
      if (!(b === 0x09 || b === 0x0a || (b >= 0x20 && b <= 0x7e))) {
        errors.push(
          `${label} must be ASCII-only UTF-8 (disallowed byte 0x${b.toString(16).padStart(2, '0')} at offset ${i}).`,
        );
        break;
      }
    }
  }

  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return {
    ok: errors.length === 0,
    errors,
    sha256,
    byteLength: buf.length,
  };
}

function readRegularFileNoFollow(filePath, { target, code = 'STATIC_SOURCE_INVALID' } = {}) {
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fd = -1;
  try {
    try {
      fd = openSync(filePath, openFlags);
    } catch (err) {
      if (err && err.code === 'ELOOP') {
        throw new DeployError(`Refusing symbolic link at "${filePath}".`, {
          code,
          stage: 'guard',
          target,
          path: filePath,
          cause: err,
        });
      }
      if (err && err.code === 'ENOENT') {
        throw new DeployError(`Missing required static source file "${filePath}".`, {
          code,
          stage: 'guard',
          target,
          path: filePath,
          cause: err,
        });
      }
      throw err;
    }

    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new DeployError(`Expected regular file at "${filePath}".`, {
        code,
        stage: 'guard',
        target,
        path: filePath,
      });
    }
    return readFileSync(fd);
  } finally {
    if (fd !== -1) {
      closeSync(fd);
    }
  }
}

function readStaticSourceEntriesFromDir(sourceDir, names, target) {
  const absDir = path.resolve(sourceDir);
  const dirStat = lstatSync(absDir, { throwIfNoEntry: false });
  if (!dirStat) {
    throw new DeployError(`Static source directory "${absDir}" does not exist.`, {
      code: 'STATIC_SOURCE_INVALID',
      stage: 'guard',
      target,
      path: absDir,
    });
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new DeployError(`Static source directory "${absDir}" must be a real directory (not a symlink).`, {
      code: 'STATIC_SOURCE_INVALID',
      stage: 'guard',
      target,
      path: absDir,
    });
  }
  const realDir = realpathSync(absDir);
  const entries = [];
  for (const name of names) {
    const candidate = path.join(realDir, name);
    const stat = lstatSync(candidate, { throwIfNoEntry: false });
    if (!stat) {
      throw new DeployError(`Missing static source file "${name}" in "${realDir}".`, {
        code: 'STATIC_SOURCE_INVALID',
        stage: 'guard',
        target,
        path: candidate,
      });
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new DeployError(`Static source file "${name}" in "${realDir}" must be a regular non-symlink file.`, {
        code: 'STATIC_SOURCE_INVALID',
        stage: 'guard',
        target,
        path: candidate,
      });
    }
    const realCandidate = realpathSync(candidate);
    if (realCandidate !== candidate) {
      throw new DeployError(`Static source file "${name}" escapes "${realDir}".`, {
        code: 'STATIC_SOURCE_INVALID',
        stage: 'guard',
        target,
        path: candidate,
      });
    }
    entries.push({ name, sourcePath: realCandidate });
  }
  return entries;
}

function readVerifiedSourceFiles({ marketingConfig, staticFiles, sourceDir, target }) {
  let entries;
  if (sourceDir !== null && sourceDir !== undefined) {
    entries = readStaticSourceEntriesFromDir(sourceDir, staticFiles, target);
  } else {
    const effectiveConfig =
      staticFiles.length === (marketingConfig.staticFiles?.length ?? 0) &&
      staticFiles.every((name, idx) => name === marketingConfig.staticFiles[idx])
        ? marketingConfig
        : { ...marketingConfig, staticFiles };
    entries = resolveStaticFiles(effectiveConfig).map(({ name, sourcePath }) => ({ name, sourcePath }));
  }

  return entries.map(({ name, sourcePath }) => {
    const bytes = readRegularFileNoFollow(sourcePath, { target });
    const lower = name.toLowerCase();
    if (lower.endsWith('.sh') || lower.endsWith('.ps1')) {
      const check = validateStaticScriptBytes(bytes, name);
      if (!check.ok) {
        throw new DeployError(
          `Invalid static script "${name}": ${check.errors.join(' ')}`,
          {
            code: 'STATIC_SOURCE_INVALID',
            stage: 'guard',
            target,
            path: name,
          },
        );
      }
      return { name, sourcePath, bytes, byteLength: check.byteLength, sha256: check.sha256 };
    }
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    return { name, sourcePath, bytes, byteLength: bytes.length, sha256 };
  });
}

function isHtaccessPath(relPath) {
  const lower = String(relPath).toLowerCase();
  return lower === '.htaccess' || lower.endsWith('/.htaccess');
}

/**
 * Pre-transfer digest guard for marketing static files and docs leak prevention.
 * Runs before transfer (including `--skip-build`).
 *
 * @param {object} params
 * @param {string} params.marketingRoot
 * @param {string | null} [params.docsRoot=null]
 * @param {string} [params.target='live']
 * @param {string | null} [params.sourceDir=null]
 * @param {string[] | null} [params.expectedStaticFiles=null]
 * @param {AbortSignal} [params.signal]
 */
export async function verifyStaticDeliveryGuard({
  marketingRoot,
  docsRoot = null,
  target = 'live',
  sourceDir = null,
  expectedStaticFiles = null,
  signal = undefined,
}) {
  const marketingConfig = loadConfig(marketingRoot);
  const staticFiles =
    expectedStaticFiles !== null && expectedStaticFiles !== undefined
      ? validateStaticFilesList(expectedStaticFiles, marketingConfig.configPath)
      : [...(marketingConfig.staticFiles ?? [])];

  if (staticFiles.length === 0) {
    return { ok: true, skipped: true, staticFiles: [], verified: [] };
  }

  const sources = readVerifiedSourceFiles({
    marketingConfig,
    staticFiles,
    sourceDir,
    target,
  });

  const targetDef = Object.prototype.hasOwnProperty.call(marketingConfig.deploy ?? {}, target)
    ? marketingConfig.deploy[target]
    : null;
  if (!targetDef) {
    throw new DeployError(`Deploy target "${target}" was not found in marketing gutendocs.json.`, {
      code: 'TARGET_NOT_FOUND',
      stage: 'guard',
      target,
      path: marketingConfig.configPath,
    });
  }

  if (targetDef.redirects === 'htaccess' || targetDef.options?.redirects === 'htaccess') {
    throw new DeployError(
      `Deploy target "${target}" must not generate native ".htaccess" redirects when staticFiles are configured.`,
      {
        code: 'NATIVE_HTACCESS_FORBIDDEN',
        stage: 'guard',
        target,
        path: marketingConfig.configPath,
        hint: `Set deploy.${target}.redirects to "html" so host-managed Apache .htaccess rules stay separate.`,
      },
    );
  }

  const excludePatterns = validateExcludePatterns(targetDef.options?.exclude, { target });
  const isExcluded = compileExcludeMatcher(excludePatterns);
  for (const name of staticFiles) {
    if (isExcluded(name)) {
      throw new DeployError(
        `Deploy target "${target}" excludes required static file "${name}".`,
        {
          code: 'STATIC_FILE_EXCLUDED',
          stage: 'guard',
          target,
          path: name,
          hint: `Remove the options.exclude pattern matching "${name}" from deploy.${target}.`,
        },
      );
    }
  }

  const marketingSnapshot = await verifyBuildManifest({
    projectRoot: marketingConfig.projectRoot,
    outputDir: marketingConfig.paths.output,
    target,
    signal,
    siteUrl: marketingConfig.siteUrl,
  });

  if (
    marketingSnapshot.redirects.length > 0 &&
    (targetDef.redirects === undefined || targetDef.redirects === 'auto') &&
    BUILTIN_ADAPTERS[targetDef.plugin]?.capabilities?.redirects?.default === 'htaccess'
  ) {
    throw new DeployError(
      `Deploy target "${target}" must not generate native ".htaccess" redirects when staticFiles are configured.`,
      {
        code: 'NATIVE_HTACCESS_FORBIDDEN',
        stage: 'guard',
        target,
        path: marketingConfig.configPath,
        hint: `Set deploy.${target}.redirects to "html" so host-managed Apache .htaccess rules stay separate.`,
      },
    );
  }

  const manifestByPath = new Map(marketingSnapshot.files.map((entry) => [entry.path, entry]));
  const verified = [];
  for (const src of sources) {
    const manifestEntry = manifestByPath.get(src.name);
    if (!manifestEntry) {
      throw new DeployError(
        `Marketing build manifest is missing required static file "${src.name}".`,
        {
          code: 'STATIC_MANIFEST_MISSING',
          stage: 'guard',
          target,
          path: src.name,
          hint: 'Rebuild the marketing site so dist/ and .gutendocs/build-manifest.json include all configured staticFiles.',
        },
      );
    }
    if (manifestEntry.size !== src.byteLength || manifestEntry.sha256 !== src.sha256) {
      throw new DeployError(
        `Marketing build output digest mismatch for "${src.name}" (manifest ${manifestEntry.sha256}, source ${src.sha256}).`,
        {
          code: 'STATIC_DIGEST_MISMATCH',
          stage: 'guard',
          target,
          path: src.name,
          hint: 'Rebuild the marketing site before deploying so outputs match reviewed sources.',
        },
      );
    }
    verified.push({
      name: src.name,
      byteLength: src.byteLength,
      sha256: src.sha256,
    });
  }

  if (docsRoot !== null && docsRoot !== undefined) {
    const docsConfig = loadConfig(docsRoot);
    const forbiddenLower = new Set(staticFiles.map((n) => n.toLowerCase()));
    for (const entry of docsConfig.staticFiles ?? []) {
      if (forbiddenLower.has(String(entry).toLowerCase())) {
        throw new DeployError(
          `Docs site must not configure marketing static installer "${entry}".`,
          {
            code: 'DOCS_STATIC_LEAK',
            stage: 'guard',
            target,
            path: entry,
          },
        );
      }
    }

    const docsSnapshot = await verifyBuildManifest({
      projectRoot: docsConfig.projectRoot,
      outputDir: docsConfig.paths.output,
      target,
      signal,
      siteUrl: docsConfig.siteUrl,
    });
    for (const file of docsSnapshot.files) {
      const lowerPath = file.path.toLowerCase();
      const lowerBase = path.posix.basename(file.path).toLowerCase();
      if (forbiddenLower.has(lowerPath) || forbiddenLower.has(lowerBase)) {
        throw new DeployError(
          `Docs build output must not contain marketing static installer "${file.path}".`,
          {
            code: 'DOCS_STATIC_LEAK',
            stage: 'guard',
            target,
            path: file.path,
          },
        );
      }
    }
  }

  return {
    ok: true,
    skipped: false,
    staticFiles,
    verified,
    marketingFileCount: marketingSnapshot.files.length,
  };
}

/**
 * Validate a planned `--delete` list against prior target state, host rules (`.htaccess`),
 * and protected static files (e.g. `install.sh`, `install.ps1`).
 *
 * @param {object} params
 * @param {readonly string[]} params.deletePaths
 * @param {ReadonlyArray<string | { path: string }> | null} [params.priorStateFiles=null]
 * @param {readonly string[]} [params.protectedPaths=[]]
 * @param {readonly string[]} [params.allowedWithdrawals=[]]
 * @param {string} [params.target='live']
 */
export function validateDeletePlan({
  deletePaths,
  priorStateFiles = null,
  protectedPaths = [],
  allowedWithdrawals = [],
  target = 'live',
}) {
  if (!Array.isArray(deletePaths)) {
    throw new DeployError('validateDeletePlan requires an array of deletePaths.', {
      code: 'DELETE_PLAN_INVALID',
      stage: 'guard',
      target,
    });
  }
  if (deletePaths.length === 0) {
    return { ok: true, allowedDeletes: [], blockedDeletes: [] };
  }
  if (!Array.isArray(priorStateFiles)) {
    throw new DeployError(
      `Refusing deletion on target "${target}": prior deployment state is required.`,
      {
        code: 'DELETE_REQUIRES_PRIOR_STATE',
        stage: 'guard',
        target,
      },
    );
  }

  const withdrawalList = allowedWithdrawals
    .map((entry) => String(entry).trim())
    .filter(Boolean);
  for (const w of withdrawalList) {
    if (isHtaccessPath(w)) {
      throw new DeployError(
        `Refusing scoped withdrawal of protected host rule "${w}".`,
        {
          code: 'DELETE_PROTECTED_HOST_RULE',
          stage: 'guard',
          target,
          path: w,
        },
      );
    }
  }

  const priorSet = new Set(priorStateFiles.map((f) => (typeof f === 'string' ? f : f.path)));
  const protectedLower = new Set(
    [...PROTECTED_HOST_PATHS, ...protectedPaths].map((p) => String(p).toLowerCase()),
  );
  const withdrawalLower = new Set(withdrawalList.map((p) => p.toLowerCase()));

  for (const relPath of deletePaths) {
    const safeRel = assertSafeRelativePosixPath(relPath, { stage: 'guard', target });
    const lowerRel = safeRel.toLowerCase();

    if (isHtaccessPath(safeRel)) {
      throw new DeployError(
        `Refusing deletion of protected host rule "${safeRel}" on target "${target}".`,
        {
          code: 'DELETE_PROTECTED_HOST_RULE',
          stage: 'guard',
          target,
          path: safeRel,
          hint: 'Manage Hetzner Apache host rules separately; never delete .htaccess via site deploy.',
        },
      );
    }

    if (!priorSet.has(safeRel)) {
      throw new DeployError(
        `Refusing deletion of unowned path "${safeRel}" not present in prior target "${target}" state.`,
        {
          code: 'DELETE_UNOWNED_PATH',
          stage: 'guard',
          target,
          path: safeRel,
        },
      );
    }

    if (protectedLower.has(lowerRel) && !withdrawalLower.has(lowerRel)) {
      throw new DeployError(
        `Refusing unexpected deletion of protected static file "${safeRel}" on target "${target}".`,
        {
          code: 'DELETE_PROTECTED_PATH',
          stage: 'guard',
          target,
          path: safeRel,
          hint: `Keep "${safeRel}" in staticFiles, or explicitly pass a reviewed scoped withdrawal list when rolling back first rollout.`,
        },
      );
    }
  }

  return { ok: true, allowedDeletes: [...deletePaths], blockedDeletes: [] };
}

/**
 * Compute and validate the `--delete` plan for a project target against its matching prior state.
 *
 * @param {object} params
 * @param {string} params.projectRoot
 * @param {string} [params.target='live']
 * @param {readonly string[]} [params.protectedPaths=[]]
 * @param {readonly string[]} [params.allowedWithdrawals=[]]
 * @param {string} [params.stateDir]
 * @param {string} [params.manifestPath]
 * @param {Record<string, string | undefined>} [params.env=process.env]
 * @param {AbortSignal} [params.signal]
 */
export async function verifyDeployDeleteSafety({
  projectRoot,
  target = 'live',
  protectedPaths = [],
  allowedWithdrawals = [],
  stateDir,
  manifestPath,
  env = process.env,
  signal = undefined,
}) {
  const { planDeploy, resolveDeployTarget } = await import('./index.js');
  const resolved = await resolveDeployTarget({ projectRoot, target, env });
  const priorStateLookup = await readDeployState({
    projectRoot: resolved.projectRoot,
    target: resolved.target,
    plugin: resolved.plugin,
    destinationKey: resolved.destinationKey,
    stateDir,
  });

  if (!priorStateLookup.matched || !priorStateLookup.state) {
    throw new DeployError(
      `Refusing \`--delete\` for target "${resolved.target}": no matching prior deployment state exists.`,
      {
        code: 'DELETE_REQUIRES_PRIOR_STATE',
        stage: 'guard',
        target: resolved.target,
        plugin: resolved.plugin,
      },
    );
  }

  const snapshot = await verifyBuildManifest({
    projectRoot: resolved.projectRoot,
    outputDir: resolved.paths.output,
    manifestPath,
    target: resolved.target,
    signal,
    siteUrl: resolved.siteUrl,
  });

  const { included } = filterExcludedFiles(snapshot.files, resolved.excludePatterns);
  const plan = planDeploy({
    files: included,
    priorState: priorStateLookup.state,
    deleteFlag: true,
    excludePatterns: resolved.excludePatterns,
    target: resolved.target,
    plugin: resolved.plugin,
    destinationKey: resolved.destinationKey,
    stateReason: priorStateLookup.reason,
  });

  validateDeletePlan({
    deletePaths: plan.deletePaths,
    priorStateFiles: priorStateLookup.state.files,
    protectedPaths: [...PROTECTED_HOST_PATHS, ...protectedPaths],
    allowedWithdrawals,
    target: resolved.target,
  });

  return {
    ok: true,
    target: resolved.target,
    deletePaths: [...plan.deletePaths],
    plan,
  };
}

/**
 * Build default negative probe paths for static installer endpoints:
 * absent sibling, extensionless negotiation stem, and extra PATH_INFO segments.
 *
 * @param {readonly string[]} fileNames
 * @returns {string[]}
 */
export function buildDefaultNegativeProbePaths(fileNames) {
  const out = [];
  const seen = new Set();
  const add = (value) => {
    if (!seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  };

  add('install.missing');
  for (const rawName of fileNames) {
    const name = String(rawName).replace(/^\/+/, '');
    const ext = path.posix.extname(name);
    if (ext) {
      const stem = name.slice(0, -ext.length);
      if (stem) add(stem);
    }
  }
  for (const rawName of fileNames) {
    const name = String(rawName).replace(/^\/+/, '');
    if (name) add(`${name}/extra`);
  }
  return out;
}

function assertValidContentType(rawHeader, url) {
  if (!rawHeader) {
    throw new Error(`Missing Content-Type header for ${url} (expected "${EXPECTED_INSTALLER_CONTENT_TYPE}").`);
  }
  const parts = rawHeader
    .split(';')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length !== 2 || parts[0] !== 'text/plain' || parts[1] !== 'charset=utf-8') {
    throw new Error(
      `Invalid Content-Type "${rawHeader}" for ${url} (expected "${EXPECTED_INSTALLER_CONTENT_TYPE}").`,
    );
  }
}

function parseCacheControlDirectives(rawHeader) {
  if (!rawHeader || !rawHeader.trim()) {
    return null;
  }
  const map = new Map();
  for (const token of rawHeader.split(',')) {
    const trimmed = token.trim().toLowerCase();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) {
      map.set(trimmed, true);
    } else {
      const key = trimmed.slice(0, eqIdx).trim();
      const val = trimmed.slice(eqIdx + 1).trim().replace(/^"|"$/g, '');
      map.set(key, val);
    }
  }
  return map;
}

function hasPositiveMaxAge(directives, key) {
  if (!directives.has(key)) return false;
  const val = directives.get(key);
  if (val === true) return true;
  const num = Number(val);
  return !Number.isFinite(num) || num > 0;
}

function assertNoStoreNoTransform(rawHeader, url) {
  const directives = parseCacheControlDirectives(rawHeader);
  if (!directives) {
    throw new Error(`Missing Cache-Control header for ${url} (expected "${EXPECTED_INSTALLER_CACHE_CONTROL}").`);
  }
  if (!directives.has('no-store') || !directives.has('no-transform')) {
    throw new Error(
      `Invalid Cache-Control "${rawHeader}" for ${url} (must include both no-store and no-transform).`,
    );
  }
  if (
    directives.has('public') ||
    directives.has('immutable') ||
    hasPositiveMaxAge(directives, 'max-age') ||
    hasPositiveMaxAge(directives, 's-maxage')
  ) {
    throw new Error(`Invalid Cache-Control "${rawHeader}" for ${url}: response must not be cacheable.`);
  }
}

function assertUncachedErrorCacheControl(rawHeader, url, label = 'Negative probe') {
  const directives = parseCacheControlDirectives(rawHeader);
  if (!directives) {
    throw new Error(`Missing Cache-Control header on ${label.toLowerCase()} ${url} (errors must stay uncached).`);
  }
  const hasZeroMaxAge = directives.get('max-age') === '0';
  if (!directives.has('no-store') && !directives.has('no-cache') && !hasZeroMaxAge) {
    throw new Error(
      `${label} ${url} returned Cache-Control "${rawHeader}" without no-store, no-cache, or max-age=0.`,
    );
  }
  if (
    directives.has('public') ||
    directives.has('immutable') ||
    hasPositiveMaxAge(directives, 'max-age') ||
    hasPositiveMaxAge(directives, 's-maxage')
  ) {
    throw new Error(`${label} ${url} returned cacheable Cache-Control "${rawHeader}".`);
  }
}

function normalizeProbeBaseUrl(baseUrl, requireHttps, label = 'Static installer smoke probe') {
  let parsedBase;
  try {
    parsedBase = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid smoke-probe baseUrl "${String(baseUrl)}".`);
  }
  if (requireHttps && parsedBase.protocol !== 'https:') {
    throw new Error(`${label} requires HTTPS baseUrl (got "${parsedBase.href}").`);
  }
  if (!parsedBase.pathname.endsWith('/')) {
    parsedBase.pathname = `${parsedBase.pathname}/`;
  }
  return parsedBase.href;
}

async function probeSingleUncached404({
  normalizedBase,
  relPath,
  timeoutMs,
  fetchImpl,
  label = 'Negative probe',
}) {
  const cleanRel = String(relPath).replace(/^\/+/, '');
  const url = new URL(cleanRel, normalizedBase).href;
  const res = await fetchImpl(url, {
    method: 'GET',
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });
  try {
    if (res.status !== 404) {
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location') || '(none)';
        throw new Error(
          `${label} ${url} must return HTTP 404 without redirect, got HTTP ${res.status} -> ${loc}.`,
        );
      }
      throw new Error(`${label} ${url} must return HTTP 404, got HTTP ${res.status}.`);
    }

    assertUncachedErrorCacheControl(res.headers.get('cache-control'), url, label);
  } finally {
    await res.body?.cancel?.().catch(() => {});
  }
  return { path: cleanRel, url, status: 404 };
}

/**
 * Probe that each given static path is absent on `baseUrl`, returning an uncached HTTP 404
 * without redirect. Never executes or retains response bodies.
 *
 * @param {object} params
 * @param {string} params.baseUrl
 * @param {string[]} [params.fileNames=DEFAULT_PROTECTED_INSTALLER_FILES]
 * @param {number} [params.timeoutMs=20000]
 * @param {typeof fetch} [params.fetchImpl=globalThis.fetch]
 * @param {boolean} [params.requireHttps=false]
 */
export async function probeStaticAbsence({
  baseUrl,
  fileNames = DEFAULT_PROTECTED_INSTALLER_FILES,
  timeoutMs = 20_000,
  fetchImpl = globalThis.fetch,
  requireHttps = false,
}) {
  const normalizedBase = normalizeProbeBaseUrl(baseUrl, requireHttps, 'Static absence smoke probe');
  if (!Array.isArray(fileNames) || fileNames.length === 0) {
    throw new Error('probeStaticAbsence requires a non-empty fileNames array.');
  }

  const seen = new Set();
  const cleanedNames = [];
  for (const rawName of fileNames) {
    if (typeof rawName !== 'string') {
      throw new Error(`Invalid fileNames entry ${JSON.stringify(rawName)} for probeStaticAbsence.`);
    }
    const cleanRel = rawName.replace(/^\/+/, '');
    if (
      !cleanRel ||
      /[\s\x00-\x1f\x7f]/.test(cleanRel) ||
      cleanRel.includes('\\') ||
      cleanRel.split('/').includes('..')
    ) {
      throw new Error(`Invalid fileNames entry "${rawName}" for probeStaticAbsence.`);
    }
    if (!seen.has(cleanRel)) {
      seen.add(cleanRel);
      cleanedNames.push(cleanRel);
    }
  }

  const absent = [];
  for (const relPath of cleanedNames) {
    absent.push(
      await probeSingleUncached404({
        normalizedBase,
        relPath,
        timeoutMs,
        fetchImpl,
        label: 'Absence probe',
      }),
    );
  }

  return { ok: true, absent };
}

/**
 * Run independent no-redirect HTTP(S) GET smoke probes against served static installer endpoints
 * and negative sibling/negotiation/PATH_INFO probes. Never executes fetched responses.
 *
 * @param {object} params
 * @param {string} params.baseUrl
 * @param {Array<{ name: string, expectedBytes: Buffer | Uint8Array }>} params.files
 * @param {string[] | null} [params.negativePaths=null]
 * @param {number} [params.timeoutMs=20000]
 * @param {typeof fetch} [params.fetchImpl=globalThis.fetch]
 * @param {boolean} [params.requireHttps=false]
 */
export async function probeStaticEndpoints({
  baseUrl,
  files,
  negativePaths = null,
  timeoutMs = 20_000,
  fetchImpl = globalThis.fetch,
  requireHttps = false,
}) {
  const normalizedBase = normalizeProbeBaseUrl(baseUrl, requireHttps);

  const positive = [];
  for (const file of files) {
    const cleanName = String(file.name).replace(/^\/+/, '');
    const expectedBuf = Buffer.isBuffer(file.expectedBytes)
      ? file.expectedBytes
      : Buffer.from(file.expectedBytes);
    const expectedSha = crypto.createHash('sha256').update(expectedBuf).digest('hex');

    const lower = cleanName.toLowerCase();
    if (lower.endsWith('.sh') || lower.endsWith('.ps1')) {
      const srcCheck = validateStaticScriptBytes(expectedBuf, cleanName);
      if (!srcCheck.ok) {
        throw new Error(`Reviewed source "${cleanName}" failed validation: ${srcCheck.errors.join(' ')}`);
      }
    }

    const url = new URL(cleanName, normalizedBase).href;
    const res = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      headers: { 'accept-encoding': 'identity' },
      signal: AbortSignal.timeout(timeoutMs),
    });

    let bodyConsumed = false;
    let bodyBuf;
    try {
      if (res.status !== 200) {
        if (res.status >= 300 && res.status < 400) {
          const loc = res.headers.get('location') || '(none)';
          throw new Error(`Expected HTTP 200 without redirect for ${url}, got HTTP ${res.status} -> ${loc}.`);
        }
        throw new Error(`Expected HTTP 200 for ${url}, got HTTP ${res.status}.`);
      }

      assertValidContentType(res.headers.get('content-type'), url);

      const xcto = (res.headers.get('x-content-type-options') || '').trim().toLowerCase();
      if (xcto !== EXPECTED_INSTALLER_XCTO) {
        throw new Error(
          `Invalid X-Content-Type-Options "${res.headers.get('x-content-type-options') || ''}" for ${url} (expected "${EXPECTED_INSTALLER_XCTO}").`,
        );
      }

      assertNoStoreNoTransform(res.headers.get('cache-control'), url);

      const contentDisposition = (res.headers.get('content-disposition') || '').trim().toLowerCase();
      if (contentDisposition.startsWith('attachment')) {
        throw new Error(`Static installer ${url} must be served inline, not as attachment.`);
      }

      const contentEncoding = (res.headers.get('content-encoding') || '').trim().toLowerCase();
      if (contentEncoding && contentEncoding !== 'identity') {
        throw new Error(
          `Unexpected Content-Encoding "${contentEncoding}" for ${url} (no-transform requires raw bytes).`,
        );
      }

      bodyBuf = Buffer.from(await res.arrayBuffer());
      bodyConsumed = true;
    } finally {
      if (!bodyConsumed) {
        await res.body?.cancel?.().catch(() => {});
      }
    }
    const contentLengthHeader = res.headers.get('content-length');
    if (contentLengthHeader !== null) {
      const trimmedLen = contentLengthHeader.trim();
      if (!/^\d+$/.test(trimmedLen)) {
        throw new Error(`Invalid Content-Length "${contentLengthHeader}" for ${url}.`);
      }
      const declaredLen = Number(trimmedLen);
      if (declaredLen !== expectedBuf.length || declaredLen !== bodyBuf.length) {
        throw new Error(
          `Content-Length mismatch for ${url}: header=${declaredLen}, body=${bodyBuf.length}, expected=${expectedBuf.length}.`,
        );
      }
    }

    if (bodyBuf.length !== expectedBuf.length) {
      throw new Error(
        `Byte length mismatch for ${url}: got ${bodyBuf.length} bytes, expected ${expectedBuf.length}.`,
      );
    }

    const bodySha = crypto.createHash('sha256').update(bodyBuf).digest('hex');
    if (bodySha !== expectedSha || !bodyBuf.equals(expectedBuf)) {
      throw new Error(`SHA-256 mismatch for ${url}: got ${bodySha}, expected ${expectedSha}.`);
    }

    if (lower.endsWith('.sh') || lower.endsWith('.ps1')) {
      const fetchedCheck = validateStaticScriptBytes(bodyBuf, cleanName);
      if (!fetchedCheck.ok) {
        throw new Error(`Fetched ${url} failed script byte checks: ${fetchedCheck.errors.join(' ')}`);
      }
    }

    positive.push({
      name: cleanName,
      url,
      status: 200,
      byteLength: bodyBuf.length,
      sha256: bodySha,
    });
  }

  const negatives =
    negativePaths ?? buildDefaultNegativeProbePaths(files.map((file) => file.name));
  const negative = [];
  for (const negRel of negatives) {
    negative.push(
      await probeSingleUncached404({
        normalizedBase,
        relPath: negRel,
        timeoutMs,
        fetchImpl,
        label: 'Negative probe',
      }),
    );
  }

  return { ok: true, positive, negative };
}

/**
 * Convenience wrapper used by `bin/deploy` to probe all configured marketing static installers
 * against reviewed source bytes.
 *
 * @param {object} params
 * @param {string} params.marketingRoot
 * @param {string} params.baseUrl
 * @param {string | null} [params.sourceDir=null]
 * @param {string[] | null} [params.fileNames=null]
 * @param {string[] | null} [params.negativePaths=null]
 * @param {number} [params.timeoutMs=20000]
 * @param {typeof fetch} [params.fetchImpl=globalThis.fetch]
 * @param {boolean} [params.requireHttps=false]
 */
export async function probeSiteStaticInstallers({
  marketingRoot,
  baseUrl,
  sourceDir = null,
  fileNames = null,
  negativePaths = null,
  timeoutMs = 20_000,
  fetchImpl = globalThis.fetch,
  requireHttps = false,
}) {
  const marketingConfig = loadConfig(marketingRoot);
  const names =
    fileNames !== null && fileNames !== undefined
      ? validateStaticFilesList(fileNames, marketingConfig.configPath)
      : [...(marketingConfig.staticFiles ?? [])];

  if (names.length === 0) {
    if (sourceDir !== null && sourceDir !== undefined && String(sourceDir).trim() !== '') {
      throw new DeployError(
        `Static installer smoke sourceDir "${sourceDir}" was provided, but marketing gutendocs.json configures no "staticFiles" and no explicit fileNames were passed.`,
        {
          code: 'STATIC_SMOKE_MISCONFIGURED',
          stage: 'smoke',
          path: String(sourceDir),
          hint: 'Configure "staticFiles" in marketing gutendocs.json, pass explicit fileNames, or unset GUTENDOCS_SMOKE_STATIC_DIR.',
        },
      );
    }
    return { ok: true, skipped: true, positive: [], negative: [] };
  }

  const sources = readVerifiedSourceFiles({
    marketingConfig,
    staticFiles: names,
    sourceDir,
    target: 'live',
  });

  return probeStaticEndpoints({
    baseUrl,
    files: sources.map(({ name, bytes }) => ({ name, expectedBytes: bytes })),
    negativePaths,
    timeoutMs,
    fetchImpl,
    requireHttps,
  });
}
