#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildImportGraph,
  classifyTests,
  discoverTests,
  formatSelectionSummary,
  resolveSelection,
} from './select-tests.js';
import {
  computeFileInputHashes,
  invalidateFileCacheEntries,
  isTruthyFlag,
  lookupFileCache,
  needsResolvedWpVersion,
  recordFileCachePasses,
  writeJsonAtomic,
} from './file-cache.js';

const MODULE_PATH = fileURLToPath(import.meta.url);
const DEFAULT_REPO_ROOT = path.resolve(path.dirname(MODULE_PATH), '..', '..');
const CACHE_SCHEMA_VERSION = 1;
const MAX_CACHE_ENTRIES = 60;
const MAX_VERIFICATIONS_PER_ENV = 20;
const STALE_TMP_AGE_MS = 60_000;
const UNMERGED_STATUS_RE = /^(?:DD|AU|UD|UA|DU|AA|UU) /m;
const FILE_CACHE_FILENAME = 'file-cache.json';
const EXACT_WP_VERSION_RE = /^\d+\.\d+(?:\.\d+)?$/;
const TIMEOUT_FAILURE_STATUSES = new Set(['timeout', 'hung']);

function getTierResults(timingReport) {
  return [
    ...(Array.isArray(timingReport?.tier1?.results) ? timingReport.tier1.results : []),
    ...(Array.isArray(timingReport?.tier2?.results) ? timingReport.tier2.results : []),
    ...(Array.isArray(timingReport?.tier3?.results) ? timingReport.tier3.results : []),
  ];
}

function isTimeoutFailureEntry(entry, requireFile = false) {
  return Boolean(
    entry &&
    typeof entry === 'object' &&
    (!requireFile || (typeof entry.file === 'string' && entry.file.length > 0)) &&
    TIMEOUT_FAILURE_STATUSES.has(entry.status),
  );
}

/**
 * Return true iff `timingReport` represents a completed failing run whose ONLY failures
 * were timeouts (hang timeout, hard wall-clock timeout, or node:test testTimeoutFailure),
 * with zero non-timeout assertion/crash/stale failures, zero cancellations, and zero unrun files.
 */
export function isTimeoutOnlyFailureReport(timingReport) {
  if (!timingReport || typeof timingReport !== 'object') return false;
  if (typeof timingReport.exitCode !== 'number' || timingReport.exitCode === 0) return false;
  if (timingReport.cancelledFiles?.length > 0 || timingReport.unrunFiles?.length > 0) return false;
  const failures = Array.isArray(timingReport.failures) ? timingReport.failures : [];
  if (failures.length === 0 || !failures.every((f) => isTimeoutFailureEntry(f, true))) return false;

  let failedResultsCount = 0;
  for (const res of getTierResults(timingReport)) {
    if (!res || typeof res !== 'object' || res.passed === true) continue;
    failedResultsCount += 1;
    if (res.terminateReason === 'CANCELLED' || res.hadNonTimeoutFailure === true) return false;
    const resFailures = Array.isArray(res.failures) ? res.failures : [];
    const ok = resFailures.length > 0
      ? resFailures.every((f) => isTimeoutFailureEntry(f))
      : res.terminateReason === 'HANG' || res.terminateReason === 'TIMEOUT';
    if (!ok) return false;
  }
  return failedResultsCount > 0;
}

function chromeIdentitiesEqual(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  return a.path === b.path && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

function getExplicitEnvWpVersion(env) {
  const val = env?.GUTENDOCS_TEST_RESOLVED_LATEST_WP;
  return typeof val === 'string' && EXACT_WP_VERSION_RE.test(val) ? val : null;
}

async function loadWpVersionHelpers() {
  try {
    const [wpVer, cfg] = await Promise.all([
      import('../../src/playground/wp-version.js'),
      import('../../src/config/index.js'),
    ]);
    if (
      typeof wpVer.resolveWordPressVersion === 'function' &&
      typeof wpVer.findAnyCachedWordPressVersion === 'function' &&
      typeof cfg.isValidExactWordPressVersion === 'function'
    ) {
      return {
        resolveWordPressVersion: wpVer.resolveWordPressVersion,
        findAnyCachedWordPressVersion: wpVer.findAnyCachedWordPressVersion,
        isValidExactWordPressVersion: cfg.isValidExactWordPressVersion,
      };
    }
  } catch {
    // Minimal synthetic repos do not include src/playground/wp-version.js.
  }
  return null;
}

async function loadChromiumIdentity() {
  try {
    const mod = await import('../helpers/cdp-browser.js');
    if (typeof mod.getChromiumIdentity === 'function') {
      return mod.getChromiumIdentity();
    }
  } catch {
    // Minimal synthetic repos do not include tests/helpers/cdp-browser.js.
  }
  return null;
}

async function resolveLatestWpOnce({ env = process.env, readOnly = false } = {}) {
  if (env?.GUTENDOCS_SKIP_LIVE_PLAYGROUND) return null;
  const envWp = getExplicitEnvWpVersion(env);
  if (envWp) return envWp;

  const helpers = await loadWpVersionHelpers();
  if (!helpers) return null;
  if (readOnly) {
    return null;
  }
  try {
    const res = await helpers.resolveWordPressVersion('latest');
    if (res?.resolved && helpers.isValidExactWordPressVersion(res.resolved)) {
      return res.resolved;
    }
  } catch {
    // Offline fallback to any cached exact WP archive.
  }
  try {
    const cached = helpers.findAnyCachedWordPressVersion();
    return cached && helpers.isValidExactWordPressVersion(cached) ? cached : null;
  } catch {
    return null;
  }
}

function codepointCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function defaultExecGit(repoRoot, args, env = process.env) {
  return execFileSync('git', args, {
    cwd: repoRoot,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  });
}

function tryExecGit(repoRoot, args, env = process.env) {
  try {
    return defaultExecGit(repoRoot, args, env).trim();
  } catch {
    return null;
  }
}

function parseTreeSha(raw) {
  const val = String(raw ?? '').trim();
  return /^[0-9a-f]{40,64}$/.test(val) ? val : null;
}

function uncacheableState(reason, extra = {}) {
  return {
    cacheable: false,
    reason,
    treeSha: null,
    envKey: null,
    headCommit: null,
    clean: false,
    defaultBaseRef: null,
    defaultBaseCommit: null,
    parent1: null,
    parent2: null,
    ...extra,
  };
}

/**
 * Resolve the shared check-cache directory across all worktrees of the repository.
 * Uses `GUTENDOCS_CHECK_CACHE_DIR` when explicitly provided (for isolated tests),
 * otherwise `<git-common-dir>/gutendocs-check-cache/`.
 */
export function resolveCheckCacheDir(repoRoot, env = process.env) {
  if (env?.GUTENDOCS_CHECK_CACHE_DIR) {
    return path.resolve(env.GUTENDOCS_CHECK_CACHE_DIR);
  }
  const commonDir = tryExecGit(
    repoRoot,
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    env,
  );
  if (!commonDir) return null;
  return path.join(commonDir, 'gutendocs-check-cache');
}

function computeEnvKey(env = process.env) {
  const payload = {
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    chromePath: env?.GUTENDOCS_CHROME_PATH ?? '',
    nodeOptions: env?.NODE_OPTIONS ?? '',
    disableBaseline: env?.GUTENDOCS_DISABLE_WP_BASELINE ?? '',
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/**
 * Compute the current Git tree SHA and environment fingerprint for caching verified test runs.
 * Fails closed (`cacheable: false`) whenever git state is unavailable, unmerged, unborn,
 * or test-skipping env vars are set. In `readOnly` mode, dirty working trees are never indexed.
 */
export function computeProjectState(repoRoot, env = process.env, { readOnly = false } = {}) {
  if (env?.GUTENDOCS_SKIP_LIVE_PLAYGROUND) {
    return uncacheableState('GUTENDOCS_SKIP_LIVE_PLAYGROUND is set');
  }
  if (env?.GUTENDOCS_SKIP_BROWSER_TESTS) {
    return uncacheableState('GUTENDOCS_SKIP_BROWSER_TESTS is set');
  }

  const headCommit = tryExecGit(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], env);
  if (!headCommit) {
    return uncacheableState('not inside a git repository with a HEAD commit');
  }

  let statusRaw;
  try {
    statusRaw = defaultExecGit(repoRoot, ['status', '--porcelain', '--untracked-files=all'], env);
  } catch (err) {
    return uncacheableState(`git status failed: ${err?.message || String(err)}`, { headCommit });
  }

  if (UNMERGED_STATUS_RE.test(statusRaw)) {
    return uncacheableState('working tree has unmerged conflict entries', { headCommit });
  }

  const clean = statusRaw.trim().length === 0;
  let treeSha = null;

  if (clean) {
    treeSha = parseTreeSha(tryExecGit(repoRoot, ['rev-parse', 'HEAD^{tree}'], env));
    if (!treeSha) {
      return uncacheableState('could not resolve HEAD^{tree}', { headCommit, clean });
    }
  } else {
    if (readOnly) {
      return uncacheableState('working tree is not clean (read-only explain)', { headCommit });
    }
    let tmpDir = null;
    try {
      tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gd-check-idx-'));
      const tempIndexPath = path.join(tmpDir, 'index');
      const gitEnv = { ...env, GIT_INDEX_FILE: tempIndexPath };
      defaultExecGit(repoRoot, ['read-tree', 'HEAD'], gitEnv);
      defaultExecGit(repoRoot, ['add', '-A'], gitEnv);
      treeSha = parseTreeSha(defaultExecGit(repoRoot, ['write-tree'], gitEnv));
      if (!treeSha) {
        return uncacheableState('git write-tree returned an invalid tree SHA', { headCommit });
      }
    } catch (err) {
      return uncacheableState(`could not snapshot working tree: ${err?.message || String(err)}`, {
        headCommit,
      });
    } finally {
      if (tmpDir) {
        try {
          rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          // Ignore temp cleanup errors.
        }
      }
    }
  }

  let defaultBaseRef = null;
  let defaultBaseCommit = null;
  for (const candidate of ['origin/main', 'main']) {
    const sha = tryExecGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], env);
    if (sha) {
      defaultBaseRef = candidate;
      defaultBaseCommit = sha;
      break;
    }
  }

  const parent1 = tryExecGit(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD^1^{commit}'], env);
  const parent2 = tryExecGit(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD^2^{commit}'], env);

  return {
    cacheable: true,
    reason: null,
    treeSha,
    envKey: computeEnvKey(env),
    headCommit,
    clean,
    defaultBaseRef,
    defaultBaseCommit,
    parent1,
    parent2,
  };
}

function readCacheEntryFile(cacheDir, treeSha) {
  if (!cacheDir || !treeSha) return null;
  const filePath = path.join(cacheDir, `${treeSha}.json`);
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (
      !parsed ||
      parsed.version !== CACHE_SCHEMA_VERSION ||
      parsed.treeSha !== treeSha ||
      typeof parsed.entries !== 'object' ||
      parsed.entries === null
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Best-effort pruning of stale temp files and old cache records beyond `maxEntries`.
 */
export function pruneCheckCache(
  cacheDir,
  { maxEntries = MAX_CACHE_ENTRIES, preserveFiles = [] } = {},
) {
  try {
    if (!cacheDir || !existsSync(cacheDir)) return;
    const now = Date.now();
    const preserve = new Set(preserveFiles);
    const jsonEntries = [];

    for (const name of readdirSync(cacheDir)) {
      const fullPath = path.join(cacheDir, name);
      if (name.endsWith('.tmp')) {
        try {
          if (now - statSync(fullPath).mtimeMs >= STALE_TMP_AGE_MS) {
            rmSync(fullPath, { force: true });
          }
        } catch {
          // Ignore races during cleanup.
        }
        continue;
      }
      if (name.endsWith('.json') && name !== FILE_CACHE_FILENAME) {
        try {
          const st = statSync(fullPath);
          if (st.isFile()) {
            jsonEntries.push({ name, fullPath, mtimeMs: st.mtimeMs });
          }
        } catch {
          // Ignore races during cleanup.
        }
      }
    }

    if (jsonEntries.length <= maxEntries) return;
    jsonEntries.sort((a, b) => b.mtimeMs - a.mtimeMs || codepointCompare(b.name, a.name));

    let kept = jsonEntries.filter((entry) => preserve.has(entry.name)).length;
    for (const entry of jsonEntries) {
      if (preserve.has(entry.name)) continue;
      if (kept < maxEntries) {
        kept += 1;
        continue;
      }
      try {
        rmSync(entry.fullPath, { force: true });
      } catch {
        // Ignore races during cleanup.
      }
    }
  } catch {
    // Pruning is best-effort and must never fail a check run.
  }
}

function findMatchingPostPushVerification(verifications, state) {
  if (!Array.isArray(verifications) || verifications.length === 0) return null;
  for (let i = verifications.length - 1; i >= 0; i -= 1) {
    const v = verifications[i];
    if (!v || typeof v !== 'object') continue;
    if (v.resolvedMode === 'full') return v;
    if (v.commit && v.commit === state.headCommit) return v;
    if (state.parent2 && state.parent1 && v.commit === state.parent2 && v.baseCommit === state.parent1) {
      return v;
    }
  }
  return null;
}

function getLatestRunId(entry, fallbackVerification = null) {
  if (fallbackVerification?.runId) return fallbackVerification.runId;
  const list = Array.isArray(entry?.verifications) ? entry.verifications : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.runId) return list[i].runId;
  }
  return null;
}

/**
 * Evaluate whether verified test results already exist for the exact project tree and environment,
 * falling back to per-file dependency-hashed reuse on tree-level misses and partials.
 */
export async function evaluateCheckCache({
  repoRoot = DEFAULT_REPO_ROOT,
  requestedMode = 'select',
  force = false,
  env = process.env,
  readOnly = false,
  selection = null,
} = {}) {
  let cachedAllTests = null;
  let cachedClassified = null;
  let cachedImportGraph = null;
  const getAllTests = () => (cachedAllTests ??= discoverTests(repoRoot));
  const getClassified = () => (cachedClassified ??= classifyTests(getAllTests()));
  const getImportGraph = () => (cachedImportGraph ??= buildImportGraph(repoRoot));

  const effectiveSelection =
    selection ??
    resolveSelection({
      repoRoot,
      mode: requestedMode,
      allTests: getAllTests(),
      classified: getClassified(),
      importGraph: getImportGraph,
    });
  const requiredTests = [...effectiveSelection.selected];
  const effectiveForce = Boolean(force || isTruthyFlag(env?.GUTENDOCS_CHECK_FORCE));
  const stateBefore = computeProjectState(repoRoot, env, { readOnly });
  const cacheDir = resolveCheckCacheDir(repoRoot, env);
  const tier2Set = new Set(effectiveSelection.tier2 ?? []);
  const tier3Set = new Set(effectiveSelection.tier3 ?? []);
  const classifiedTiers = { tier2Set, tier3Set };
  const fileCacheDisabled = isTruthyFlag(env?.GUTENDOCS_DISABLE_FILE_CACHE);

  const basePlan = {
    requestedMode,
    selection: effectiveSelection,
    stateBefore,
    cacheDir,
    force: effectiveForce,
    postPushReuse: false,
    matchedRunId: null,
    resolvedWpVersion: null,
    chromeIdentity: null,
    fileHashes: {},
    reusedFromFileCache: [],
    timedOutTests: [],
  };

  async function enrichRemainingWithRuntime(
    remainingFiles,
    { lookupCache = true, preloadedChromeIdentity = undefined } = {},
  ) {
    const needsWp =
      !env?.GUTENDOCS_SKIP_LIVE_PLAYGROUND &&
      remainingFiles.some((f) => needsResolvedWpVersion(f, classifiedTiers));
    const needsChrome = remainingFiles.some((f) => tier3Set.has(f));

    const resolvedWpVersion = needsWp ? await resolveLatestWpOnce({ env, readOnly }) : null;
    const chromeIdentity = needsChrome
      ? (preloadedChromeIdentity !== undefined ? preloadedChromeIdentity : await loadChromiumIdentity())
      : null;
    const fileHashes =
      fileCacheDisabled || !stateBefore.cacheable
        ? {}
        : computeFileInputHashes({
            repoRoot,
            treeSha: stateBefore.treeSha,
            envKey: stateBefore.envKey,
            resolvedWpVersion,
            chromeIdentity,
            targetFiles: remainingFiles,
            env,
            allTests: getAllTests(),
            classified: getClassified(),
            importGraph: getImportGraph,
          });
    const fileHits =
      lookupCache && !fileCacheDisabled ? lookupFileCache(cacheDir, fileHashes, env).hits : [];
    return { resolvedWpVersion, chromeIdentity, fileHashes, fileHits };
  }

  if (effectiveForce) {
    const { resolvedWpVersion, chromeIdentity, fileHashes } = stateBefore.cacheable
      ? await enrichRemainingWithRuntime(requiredTests, { lookupCache: false })
      : { resolvedWpVersion: null, chromeIdentity: null, fileHashes: {} };
    return {
      ...basePlan,
      resolvedWpVersion,
      chromeIdentity,
      fileHashes,
      status: stateBefore.cacheable ? 'miss' : 'uncacheable',
      reason: 'forced (--force)',
      reusedFiles: [],
      remainingFiles: requiredTests,
    };
  }

  if (!cacheDir || !stateBefore.cacheable) {
    return {
      ...basePlan,
      status: 'uncacheable',
      reason: !cacheDir ? 'git common directory unavailable' : stateBefore.reason,
      reusedFiles: [],
      remainingFiles: requiredTests,
    };
  }

  const cacheFile = readCacheEntryFile(cacheDir, stateBefore.treeSha);
  const entry = cacheFile?.entries?.[stateBefore.envKey] ?? null;

  let treeReusedFiles = [];
  let treeRemainingFiles = requiredTests;
  let matchedRunId = null;
  let preloadedChromeIdentity = undefined;

  if (entry) {
    const passedSet = new Set(Array.isArray(entry.passedTests) ? entry.passedTests : []);
    const requiredTier3 = requiredTests.filter((t) => tier3Set.has(t));
    const requiredWp = !env?.GUTENDOCS_SKIP_LIVE_PLAYGROUND
      ? requiredTests.filter((t) => needsResolvedWpVersion(t, classifiedTiers))
      : [];
    const invalidatedSet = new Set();

    if (requiredTier3.length > 0 && entry.chromeIdentity) {
      preloadedChromeIdentity = await loadChromiumIdentity();
      if (!chromeIdentitiesEqual(entry.chromeIdentity, preloadedChromeIdentity)) {
        for (const f of requiredTier3) invalidatedSet.add(f);
      }
    }

    const explicitEnvWp = requiredWp.length > 0 ? getExplicitEnvWpVersion(env) : null;
    if (
      requiredWp.length > 0 &&
      entry.resolvedWpVersion &&
      explicitEnvWp &&
      explicitEnvWp !== entry.resolvedWpVersion
    ) {
      for (const f of requiredWp) invalidatedSet.add(f);
    }

    if (
      invalidatedSet.size === 0 &&
      entry.fullPassed === true &&
      requiredTests.every((t) => passedSet.has(t))
    ) {
      return {
        ...basePlan,
        status: 'hit',
        reason: 'full suite already passed for this tree',
        matchedRunId: getLatestRunId(entry),
        reusedFiles: requiredTests,
        remainingFiles: [],
      };
    }

    if (
      invalidatedSet.size === 0 &&
      requestedMode === 'select' &&
      stateBefore.clean === true &&
      effectiveSelection.fallback === true &&
      effectiveSelection.changedFiles.length === 0
    ) {
      const matched = findMatchingPostPushVerification(entry.verifications, stateBefore);
      if (matched) {
        return {
          ...basePlan,
          status: 'hit',
          reason: 'verified before merge/push for this exact clean tree',
          postPushReuse: true,
          matchedRunId: getLatestRunId(entry, matched),
          reusedFiles: [...passedSet].sort(codepointCompare),
          remainingFiles: [],
        };
      }
    }

    treeReusedFiles = requiredTests.filter((t) => passedSet.has(t) && !invalidatedSet.has(t));
    treeRemainingFiles = requiredTests.filter((t) => !passedSet.has(t) || invalidatedSet.has(t));
    matchedRunId = getLatestRunId(entry);

    if (treeRemainingFiles.length === 0 && requiredTests.length > 0) {
      return {
        ...basePlan,
        status: 'hit',
        reason: 'all required tests already passed for this tree',
        matchedRunId,
        reusedFiles: treeReusedFiles,
        remainingFiles: [],
      };
    }
  }

  const { resolvedWpVersion, chromeIdentity, fileHashes, fileHits } =
    await enrichRemainingWithRuntime(treeRemainingFiles, {
      lookupCache: true,
      preloadedChromeIdentity,
    });
  const fileHitSet = new Set(fileHits);
  const reusedSet = new Set([...treeReusedFiles, ...fileHits]);
  const reusedFiles = requiredTests.filter((t) => reusedSet.has(t));
  const reusedFromFileCache = requiredTests.filter((t) => fileHitSet.has(t));
  const remainingFiles = requiredTests.filter((t) => !reusedSet.has(t));
  const remainingSet = new Set(remainingFiles);
  const timedOutTests = Array.isArray(entry?.timedOutTests)
    ? entry.timedOutTests.filter((t) => typeof t === 'string' && remainingSet.has(t))
    : [];

  if (remainingFiles.length === 0 && requiredTests.length > 0) {
    return {
      ...basePlan,
      status: 'hit',
      reason: 'all required tests already passed (tree + per-file cache)',
      matchedRunId,
      resolvedWpVersion,
      chromeIdentity,
      fileHashes,
      reusedFromFileCache,
      reusedFiles,
      remainingFiles: [],
    };
  }

  if (reusedFiles.length > 0 && remainingFiles.length > 0) {
    return {
      ...basePlan,
      status: 'partial',
      reason:
        timedOutTests.length > 0 && timedOutTests.length === remainingFiles.length
          ? `${reusedFiles.length} of ${requiredTests.length} required test file(s) already passed; ${timedOutTests.length} timed-out file(s) pending retry`
          : `${reusedFiles.length} of ${requiredTests.length} required test file(s) already passed (tree + per-file cache)`,
      matchedRunId,
      resolvedWpVersion,
      chromeIdentity,
      fileHashes,
      reusedFromFileCache,
      reusedFiles,
      remainingFiles,
      timedOutTests,
    };
  }

  return {
    ...basePlan,
    status: 'miss',
    reason:
      timedOutTests.length > 0
        ? `${timedOutTests.length} required test file(s) previously timed out and must re-run`
        : entry
          ? 'required tests not yet verified for this tree'
          : 'no cached check record for this tree and environment',
    matchedRunId,
    resolvedWpVersion,
    chromeIdentity,
    fileHashes,
    reusedFromFileCache: [],
    reusedFiles: [],
    remainingFiles: requiredTests,
    timedOutTests,
  };
}

function buildCachedTimingReport(plan) {
  const tier1Set = new Set(plan.selection.tier1 ?? []);
  const tier2Set = new Set(plan.selection.tier2 ?? []);
  const tier3Set = new Set(plan.selection.tier3 ?? []);
  const reused = Array.isArray(plan.reusedFiles) ? plan.reusedFiles : [];
  return {
    runId: plan.matchedRunId ?? null,
    retryOf: null,
    cached: true,
    mode: plan.selection.mode,
    requestedMode: plan.requestedMode,
    explain: false,
    base: plan.selection.base,
    extraBases: plan.selection.extraBases ?? [],
    fallback: plan.selection.fallback,
    fallbackReason: plan.selection.fallbackReason,
    escalated: plan.selection.escalated,
    changedCount: plan.selection.changedFiles?.length ?? 0,
    treeSha: plan.stateBefore.treeSha,
    reusedFiles: reused,
    tier1: {
      files: reused.filter((f) => tier1Set.has(f)),
      durationMs: 0,
      exitCode: 0,
      signal: null,
      results: [],
      skipped: true,
    },
    tier2: {
      files: reused.filter((f) => tier2Set.has(f)),
      durationMs: 0,
      results: [],
      skipped: true,
    },
    tier3: {
      files: reused.filter((f) => tier3Set.has(f)),
      durationMs: 0,
      results: [],
      skipped: true,
    },
    failures: [],
    slowCases: [],
    cancelledFiles: [],
    unrunFiles: [],
    totalDurationMs: 0,
    resourceErrors: [],
    exitCode: 0,
  };
}

function verifyMutableCacheState(repoRoot, plan, env, action) {
  if (!plan || !plan.stateBefore?.cacheable || !plan.cacheDir) {
    return { ok: false, reason: 'plan is not cacheable' };
  }
  const stateAfter = computeProjectState(repoRoot, env, { readOnly: false });
  if (!stateAfter.cacheable) {
    return { ok: false, reason: `project state became uncacheable: ${stateAfter.reason}` };
  }
  if (stateAfter.treeSha !== plan.stateBefore.treeSha) {
    return {
      ok: false,
      reason: `project tree mutated during check (${plan.stateBefore.treeSha.slice(0, 7)} -> ${stateAfter.treeSha.slice(0, 7)}); skipping cache ${action}`,
    };
  }
  if (stateAfter.envKey !== plan.stateBefore.envKey) {
    return { ok: false, reason: `test environment changed during check; skipping cache ${action}` };
  }
  return { ok: true, stateAfter };
}

function resolveNextRuntimeMeta(plan, existingEntry, verifiedNow, preserveExisting = true) {
  const tier2Set = new Set(Array.isArray(plan.selection?.tier2) ? plan.selection.tier2 : []);
  const tier3Set = new Set(Array.isArray(plan.selection?.tier3) ? plan.selection.tier3 : []);
  const classifiedTiers = { tier2Set, tier3Set };
  const verifiedTier3Now = verifiedNow.some((f) => tier3Set.has(f));
  const verifiedWpNow = verifiedNow.some((f) => needsResolvedWpVersion(f, classifiedTiers));
  return {
    chromeIdentity:
      verifiedTier3Now && Object.hasOwn(plan, 'chromeIdentity')
        ? (plan.chromeIdentity ?? null)
        : (preserveExisting ? (existingEntry?.chromeIdentity ?? null) : null),
    resolvedWpVersion:
      verifiedWpNow && Object.hasOwn(plan, 'resolvedWpVersion')
        ? (plan.resolvedWpVersion ?? null)
        : (preserveExisting ? (existingEntry?.resolvedWpVersion ?? null) : null),
  };
}

/**
 * Record verified passing test results (or a verified reuse alias for a merge/push commit)
 * into `<cacheDir>/<treeSha>.json`. Refuses to record if the tree or environment mutated
 * between `plan` and `record`, or if the run had failures, cancellations, or unrun files.
 */
export function recordCheckResult({
  repoRoot = DEFAULT_REPO_ROOT,
  plan,
  timingReport = null,
  reused = false,
  writeCachedTimingPath = null,
  env = process.env,
} = {}) {
  const check = verifyMutableCacheState(repoRoot, plan, env, 'write');
  if (!check.ok) {
    if (reused && writeCachedTimingPath && (!plan || !plan.stateBefore?.cacheable || !plan.cacheDir)) {
      writeJsonAtomic(path.resolve(writeCachedTimingPath), buildCachedTimingReport(plan));
    }
    return { recorded: false, reason: check.reason };
  }
  const { stateAfter } = check;

  const treeSha = plan.stateBefore.treeSha;
  const envKey = plan.stateBefore.envKey;
  const targetPath = path.join(plan.cacheDir, `${treeSha}.json`);
  const existingDoc = readCacheEntryFile(plan.cacheDir, treeSha) ?? {
    version: CACHE_SCHEMA_VERSION,
    treeSha,
    entries: {},
  };
  const existingEntry = existingDoc.entries[envKey] ?? {
    passedTests: [],
    fullPassed: false,
    chromeIdentity: null,
    resolvedWpVersion: null,
    verifications: [],
    updatedAt: null,
  };

  const passedSet = new Set(Array.isArray(existingEntry.passedTests) ? existingEntry.passedTests : []);
  const requiredTests = Array.isArray(plan.selection?.selected) ? plan.selection.selected : [];
  let verificationRunId = plan.matchedRunId ?? null;
  let newFullPassed = Boolean(existingEntry.fullPassed);
  const freshlyPassed = [];

  if (reused) {
    if (writeCachedTimingPath) {
      writeJsonAtomic(path.resolve(writeCachedTimingPath), buildCachedTimingReport(plan));
    }
    if (Array.isArray(plan.reusedFromFileCache) && plan.reusedFromFileCache.length > 0) {
      for (const file of Array.isArray(plan.reusedFiles) ? plan.reusedFiles : []) {
        if (typeof file === 'string' && file) passedSet.add(file);
      }
    }
    if (!stateAfter.clean) {
      return { recorded: false, reason: 'reused run on dirty tree needs no commit alias' };
    }
  } else {
    if (!timingReport || typeof timingReport !== 'object') {
      return { recorded: false, reason: 'timing report missing; skipping cache write' };
    }
    if (
      timingReport.exitCode !== 0 ||
      !Array.isArray(timingReport.failures) ||
      timingReport.failures.length > 0 ||
      !Array.isArray(timingReport.cancelledFiles) ||
      timingReport.cancelledFiles.length > 0 ||
      !Array.isArray(timingReport.unrunFiles) ||
      timingReport.unrunFiles.length > 0
    ) {
      return { recorded: false, reason: 'test run was not cleanly passed; skipping cache write' };
    }

    verificationRunId = timingReport.runId ?? verificationRunId;
    for (const file of Array.isArray(plan.reusedFiles) ? plan.reusedFiles : []) {
      if (typeof file === 'string' && file) passedSet.add(file);
    }
    for (const res of getTierResults(timingReport)) {
      if (res && res.passed === true && typeof res.file === 'string' && res.file) {
        passedSet.add(res.file);
        freshlyPassed.push(res.file);
      }
    }

    if (!requiredTests.every((t) => passedSet.has(t))) {
      return { recorded: false, reason: 'not all required tests were recorded as passed; skipping cache write' };
    }
    if (plan.selection?.mode === 'full') newFullPassed = true;
    if (plan.fileHashes && Object.keys(plan.fileHashes).length > 0 && freshlyPassed.length > 0) {
      recordFileCachePasses(plan.cacheDir, plan.fileHashes, freshlyPassed, {
        runId: verificationRunId,
        env,
      });
    }
  }

  const reusedFromFile = Array.isArray(plan.reusedFromFileCache) ? plan.reusedFromFileCache : [];
  const runtimeMeta = resolveNextRuntimeMeta(
    plan,
    existingEntry,
    reused ? reusedFromFile : [...freshlyPassed, ...reusedFromFile],
  );

  const nowIso = new Date().toISOString();
  const verifications = Array.isArray(existingEntry.verifications)
    ? [...existingEntry.verifications]
    : [];

  verifications.push({
    mode: plan.requestedMode,
    resolvedMode: plan.postPushReuse
      ? 'select'
      : (plan.selection?.mode ?? plan.requestedMode),
    commit: stateAfter.clean ? stateAfter.headCommit : null,
    baseRef: stateAfter.defaultBaseRef,
    baseCommit: stateAfter.defaultBaseCommit,
    requiredCount: requiredTests.length,
    runId: verificationRunId,
    reused: Boolean(reused),
    verifiedAt: nowIso,
  });

  const remainingTimedOut = (Array.isArray(existingEntry.timedOutTests) ? existingEntry.timedOutTests : [])
    .filter((t) => typeof t === 'string' && t && !passedSet.has(t))
    .sort(codepointCompare);

  const nextEntry = {
    passedTests: [...passedSet].sort(codepointCompare),
    fullPassed: newFullPassed,
    ...runtimeMeta,
    verifications: verifications.slice(-MAX_VERIFICATIONS_PER_ENV),
    updatedAt: nowIso,
  };
  if (remainingTimedOut.length > 0) {
    nextEntry.timedOutTests = remainingTimedOut;
    if (existingEntry.timeoutOnlyRunId) {
      nextEntry.timeoutOnlyRunId = existingEntry.timeoutOnlyRunId;
    }
  }
  existingDoc.entries[envKey] = nextEntry;

  writeJsonAtomic(targetPath, existingDoc);
  pruneCheckCache(plan.cacheDir, { preserveFiles: [`${treeSha}.json`] });
  return { recorded: true, path: targetPath, treeSha, fullPassed: newFullPassed };
}

/**
 * Handle a failing check run:
 * - Always removes failed, cancelled, or unrun file hashes from `file-cache.json`.
 * - Records freshly passed cacheable per-file hashes when a failing file was identified.
 * - If EVERY failure in the run was strictly a timeout (hang, hard cap, or test timeout),
 *   preserves already-passed tests for this exact tree (without stamping or marking fullPassed)
 *   and records `timedOutTests`, so the next `./bin/check` or `./bin/merge` on an unchanged tree
 *   re-runs ONLY the timed-out file(s).
 * - On any non-timeout failure, removes the tree-level cache entry completely.
 * Fails safe if the tree or environment mutated.
 */
export function invalidateCheckCache({
  repoRoot = DEFAULT_REPO_ROOT,
  plan,
  timingReport = null,
  env = process.env,
} = {}) {
  const check = verifyMutableCacheState(repoRoot, plan, env, 'invalidation');
  if (!check.ok) return { invalidated: false, reason: check.reason };

  const treeSha = plan.stateBefore.treeSha;
  const envKey = plan.stateBefore.envKey;
  const targetPath = path.join(plan.cacheDir, `${treeSha}.json`);
  const existingDoc = readCacheEntryFile(plan.cacheDir, treeSha);
  const existingEntry = existingDoc?.entries?.[envKey] ?? null;

  const failedFiles = new Set();
  const passedFiles = new Set();
  if (timingReport && typeof timingReport === 'object') {
    for (const res of getTierResults(timingReport)) {
      if (!res || typeof res.file !== 'string' || !res.file) continue;
      (res.passed === true ? passedFiles : failedFiles).add(res.file);
    }
    for (const f of Array.isArray(timingReport.failures) ? timingReport.failures : []) {
      if (f && typeof f.file === 'string' && f.file) failedFiles.add(f.file);
    }
    for (const list of [timingReport.cancelledFiles, timingReport.unrunFiles]) {
      for (const f of Array.isArray(list) ? list : []) {
        if (typeof f === 'string' && f) failedFiles.add(f);
      }
    }
  }
  if (failedFiles.size === 0) {
    passedFiles.clear();
    for (const f of Array.isArray(plan.remainingFiles) ? plan.remainingFiles : []) {
      if (typeof f === 'string' && f) failedFiles.add(f);
    }
  }
  for (const f of failedFiles) passedFiles.delete(f);

  const recordedPassedFiles =
    passedFiles.size > 0 && plan.fileHashes && Object.keys(plan.fileHashes).length > 0
      ? (recordFileCachePasses(plan.cacheDir, plan.fileHashes, [...passedFiles], {
          runId: timingReport?.runId ?? null,
          env,
        })?.recordedCount ?? 0)
      : 0;

  const { removedCount } = invalidateFileCacheEntries(
    plan.cacheDir,
    plan.fileHashes ?? {},
    [...failedFiles],
  );

  if (failedFiles.size > 0 && isTimeoutOnlyFailureReport(timingReport)) {
    const remainingSet = new Set(Array.isArray(plan.remainingFiles) ? plan.remainingFiles : []);
    const nextPassedSet = new Set();
    if (!plan.force) {
      for (const f of Array.isArray(existingEntry?.passedTests) ? existingEntry.passedTests : []) {
        if (typeof f === 'string' && f && !remainingSet.has(f)) nextPassedSet.add(f);
      }
      for (const f of Array.isArray(plan.reusedFiles) ? plan.reusedFiles : []) {
        if (typeof f === 'string' && f) nextPassedSet.add(f);
      }
    }
    for (const f of passedFiles) nextPassedSet.add(f);
    for (const f of failedFiles) nextPassedSet.delete(f);

    const reusedFromFile = Array.isArray(plan.reusedFromFileCache) ? plan.reusedFromFileCache : [];
    const runtimeMeta = resolveNextRuntimeMeta(
      plan,
      existingEntry,
      [...passedFiles, ...reusedFromFile],
      !plan.force,
    );

    const nextTimedOutSet = new Set(failedFiles);
    if (!plan.force) {
      for (const f of Array.isArray(existingEntry?.timedOutTests) ? existingEntry.timedOutTests : []) {
        if (typeof f === 'string' && f && !nextPassedSet.has(f)) nextTimedOutSet.add(f);
      }
    }
    const timedOutTests = [...nextTimedOutSet].sort(codepointCompare);
    const nextDoc = existingDoc ?? {
      version: CACHE_SCHEMA_VERSION,
      treeSha,
      entries: {},
    };
    nextDoc.entries[envKey] = {
      passedTests: [...nextPassedSet].sort(codepointCompare),
      fullPassed: false,
      timedOutTests,
      timeoutOnlyRunId: timingReport?.runId ?? null,
      ...runtimeMeta,
      verifications: [],
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(targetPath, nextDoc);
    pruneCheckCache(plan.cacheDir, { preserveFiles: [`${treeSha}.json`] });
    return {
      invalidated: true,
      treeRemoved: false,
      timeoutOnly: true,
      preservedPassedCount: nextPassedSet.size,
      timedOutFiles: timedOutTests,
      removedFileEntries: removedCount,
      recordedPassedFiles,
    };
  }

  let treeRemoved = false;
  if (existingDoc && Object.hasOwn(existingDoc.entries, envKey)) {
    delete existingDoc.entries[envKey];
    treeRemoved = true;
    if (Object.keys(existingDoc.entries).length === 0) {
      rmSync(targetPath, { force: true });
    } else {
      writeJsonAtomic(targetPath, existingDoc);
    }
  }

  return {
    invalidated: treeRemoved || removedCount > 0,
    treeRemoved,
    timeoutOnly: false,
    preservedPassedCount: 0,
    timedOutFiles: [],
    removedFileEntries: removedCount,
    recordedPassedFiles,
  };
}

function parseCliArgs(argv) {
  const cmd = argv[0];
  if (!cmd || !['plan', 'record', 'invalidate', 'explain'].includes(cmd)) {
    throw new Error(`Expected subcommand 'plan', 'record', 'invalidate', or 'explain' (got '${String(cmd ?? '')}')`);
  }
  const opts = {
    cmd,
    repoRoot: DEFAULT_REPO_ROOT,
    mode: 'select',
    force: false,
    planFile: null,
    statusFile: null,
    skipFilesFile: null,
    wpVersionFile: null,
    timingJson: null,
    reused: false,
    writeCachedTiming: null,
    withSelection: false,
  };

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--repo-root') {
      opts.repoRoot = path.resolve(argv[++i]);
    } else if (arg === '--mode') {
      const m = argv[++i];
      if (m !== 'select' && m !== 'full') {
        throw new Error(`--mode must be 'select' or 'full' (got '${String(m ?? '')}')`);
      }
      opts.mode = m;
    } else if (arg === '--force') {
      opts.force = true;
    } else if (arg === '--plan-file') {
      opts.planFile = path.resolve(argv[++i]);
    } else if (arg === '--status-file') {
      opts.statusFile = path.resolve(argv[++i]);
    } else if (arg === '--skip-files-file') {
      opts.skipFilesFile = path.resolve(argv[++i]);
    } else if (arg === '--wp-version-file') {
      opts.wpVersionFile = path.resolve(argv[++i]);
    } else if (arg === '--timing-json') {
      opts.timingJson = argv[++i];
    } else if (arg === '--reused') {
      opts.reused = true;
    } else if (arg === '--write-cached-timing') {
      opts.writeCachedTiming = argv[++i];
    } else if (arg === '--with-selection') {
      opts.withSelection = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function formatRunTag(runId) {
  return runId ? ` in ${runId}` : '';
}

async function runCli(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);

  if (opts.cmd === 'plan') {
    if (!opts.planFile || !opts.statusFile) {
      throw new Error('plan requires --plan-file and --status-file');
    }
    const plan = await evaluateCheckCache({
      repoRoot: opts.repoRoot,
      requestedMode: opts.mode,
      force: opts.force,
      env: process.env,
      readOnly: false,
    });
    writeJsonAtomic(opts.planFile, plan);
    mkdirSync(path.dirname(opts.statusFile), { recursive: true });
    writeFileSync(opts.statusFile, `${plan.status}\n`, 'utf8');
    if (opts.wpVersionFile) {
      if (plan.resolvedWpVersion) {
        mkdirSync(path.dirname(opts.wpVersionFile), { recursive: true });
        writeFileSync(opts.wpVersionFile, `${plan.resolvedWpVersion}\n`, 'utf8');
      } else {
        rmSync(opts.wpVersionFile, { force: true });
      }
    }
    if (plan.status === 'partial' && opts.skipFilesFile) {
      writeJsonAtomic(opts.skipFilesFile, plan.reusedFiles);
    }

    const shortTree = plan.stateBefore.treeSha ? plan.stateBefore.treeSha.slice(0, 7) : 'unknown';
    if (plan.status === 'hit') {
      process.stdout.write(`${formatSelectionSummary(plan.selection)}\n`);
      process.stdout.write(
        `==> Reusing verified test results for tree ${shortTree} (${plan.reusedFiles.length} file(s) already passed${formatRunTag(plan.matchedRunId)}); skipping duplicate test run (use --force to re-run)\n`,
      );
    } else if (plan.status === 'partial') {
      const onlyTimedOut =
        Array.isArray(plan.timedOutTests) &&
        plan.timedOutTests.length > 0 &&
        plan.timedOutTests.length === plan.remainingFiles.length;
      process.stdout.write(
        onlyTimedOut
          ? `==> Reusing ${plan.reusedFiles.length} already-verified test file(s) for tree ${shortTree}; re-running ${plan.remainingFiles.length} previously timed-out file(s) (use --force to re-run all)\n`
          : `==> Reusing ${plan.reusedFiles.length} already-verified test file(s) for tree ${shortTree}; running ${plan.remainingFiles.length} remaining file(s) (use --force to re-run all)\n`,
      );
    }
    return 0;
  }

  if (opts.cmd === 'record') {
    if (!opts.planFile) {
      throw new Error('record requires --plan-file');
    }
    const plan = JSON.parse(readFileSync(opts.planFile, 'utf8'));
    let timingReport = null;
    if (!opts.reused && opts.timingJson && existsSync(path.resolve(opts.timingJson))) {
      timingReport = JSON.parse(readFileSync(path.resolve(opts.timingJson), 'utf8'));
    }
    const res = recordCheckResult({
      repoRoot: opts.repoRoot,
      plan,
      timingReport,
      reused: opts.reused,
      writeCachedTimingPath: opts.writeCachedTiming,
      env: process.env,
    });
    if (!res.recorded && res.reason && /mutated|changed/.test(res.reason)) {
      process.stderr.write(`check-cache: warning: ${res.reason}\n`);
    }
    return 0;
  }

  if (opts.cmd === 'invalidate') {
    if (!opts.planFile) {
      throw new Error('invalidate requires --plan-file');
    }
    const plan = JSON.parse(readFileSync(opts.planFile, 'utf8'));
    let timingReport = null;
    if (opts.timingJson && existsSync(path.resolve(opts.timingJson))) {
      try {
        timingReport = JSON.parse(readFileSync(path.resolve(opts.timingJson), 'utf8'));
      } catch {
        timingReport = null;
      }
    }
    const res = invalidateCheckCache({
      repoRoot: opts.repoRoot,
      plan,
      timingReport,
      env: process.env,
    });
    if (res.timeoutOnly) {
      const shortTree = plan.stateBefore?.treeSha ? plan.stateBefore.treeSha.slice(0, 7) : 'unknown';
      process.stdout.write(
        `==> Timeout-only failure on tree ${shortTree}: preserved ${res.preservedPassedCount} passing test file(s); next ./bin/check will re-run only the ${res.timedOutFiles.length} timed-out file(s)\n`,
      );
    } else if (!res.invalidated && res.reason && /mutated|changed/.test(res.reason)) {
      process.stderr.write(`check-cache: warning: ${res.reason}\n`);
    }
    return 0;
  }

  // explain (strictly read-only)
  const plan = await evaluateCheckCache({
    repoRoot: opts.repoRoot,
    requestedMode: opts.mode,
    force: opts.force,
    env: process.env,
    readOnly: true,
  });
  if (opts.withSelection) {
    process.stdout.write(`${formatSelectionSummary(plan.selection)}\n`);
  }
  const shortTree = plan.stateBefore.treeSha ? plan.stateBefore.treeSha.slice(0, 7) : 'n/a';
  if (plan.status === 'hit') {
    process.stdout.write(
      `==> Check cache: HIT for tree ${shortTree} (${plan.reusedFiles.length} file(s) already passed${formatRunTag(plan.matchedRunId)}; tests would be skipped)\n`,
    );
  } else if (plan.status === 'partial') {
    const timedOutNote =
      Array.isArray(plan.timedOutTests) && plan.timedOutTests.length > 0
        ? `; ${plan.timedOutTests.length} previously timed out`
        : '';
    process.stdout.write(
      `==> Check cache: PARTIAL for tree ${shortTree} (${plan.reusedFiles.length} cached, ${plan.remainingFiles.length} would run${timedOutNote})\n`,
    );
  } else if (plan.status === 'uncacheable') {
    process.stdout.write(`==> Check cache: uncacheable (${plan.reason})\n`);
  } else {
    process.stdout.write(`==> Check cache: MISS for tree ${shortTree} (${plan.reason})\n`);
  }
  return 0;
}

function resolveRealPathSafe(filePath) {
  try {
    return realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  resolveRealPathSafe(process.argv[1]) === resolveRealPathSafe(MODULE_PATH);

if (isMain) {
  try {
    process.exitCode = await runCli(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`check-cache: ${err?.message || String(err)}\n`);
    process.exitCode = 1;
  }
}
