import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  buildImportGraph,
  classifyTests,
  computeTestInputSets,
  discoverTests,
} from './select-tests.js';

const FILE_CACHE_SCHEMA_VERSION = 1;
const FILE_CACHE_FILENAME = 'file-cache.json';
const MAX_HASHES_PER_FILE = 10;
const EXACT_WP_VERSION_RE = /^\d+\.\d+(?:\.\d+)?$/;

const NON_CACHEABLE_FILES = new Set([
  'tests/baseline.test.js',
  'tests/hygiene.test.js',
]);

export function isTruthyFlag(val) {
  if (val === true) return true;
  if (typeof val !== 'string') return false;
  const lower = val.trim().toLowerCase();
  return lower === '1' || lower === 'true';
}

function emptyFileCacheDoc() {
  return {
    version: FILE_CACHE_SCHEMA_VERSION,
    entries: {},
  };
}

/**
 * Meta-checks that inspect repository-wide invariants must run on every distinct tree.
 */
export function isFileCacheable(testFile) {
  if (typeof testFile !== 'string' || !testFile) return false;
  if (NON_CACHEABLE_FILES.has(testFile)) return false;
  if (testFile.startsWith('tests/runner/') && testFile.endsWith('.test.js')) return false;
  return true;
}

export const NON_WP_BROWSER_FILES = new Set([
  'tests/blocks/code-copy-browser.test.js',
  'tests/theme/theme-browser.test.js',
]);

/**
 * Whether a test file boots WordPress Playground and depends on the resolved WP version.
 */
export function needsResolvedWpVersion(testFile, classified) {
  if (!testFile || NON_WP_BROWSER_FILES.has(testFile)) return false;
  return Boolean(classified?.tier2Set?.has(testFile) || classified?.tier3Set?.has(testFile));
}

export function writeJsonAtomic(targetPath, data) {
  mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = path.join(
    path.dirname(targetPath),
    `.${path.basename(targetPath, '.json')}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
  );
  try {
    writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, targetPath);
  } finally {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore temp cleanup errors.
    }
  }
}

/**
 * Read `<cacheDir>/file-cache.json`, returning an empty valid document if missing or corrupt.
 */
export function readFileCache(cacheDir) {
  if (!cacheDir) return emptyFileCacheDoc();
  const filePath = path.join(cacheDir, FILE_CACHE_FILENAME);
  if (!existsSync(filePath)) return emptyFileCacheDoc();
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (
      !parsed ||
      parsed.version !== FILE_CACHE_SCHEMA_VERSION ||
      typeof parsed.entries !== 'object' ||
      parsed.entries === null ||
      Array.isArray(parsed.entries)
    ) {
      return emptyFileCacheDoc();
    }
    const entries = {};
    for (const [key, list] of Object.entries(parsed.entries)) {
      if (!Array.isArray(list)) continue;
      const validList = list.filter(
        (entry) =>
          entry &&
          typeof entry === 'object' &&
          typeof entry.hash === 'string' &&
          entry.hash.length > 0,
      );
      if (validList.length > 0) {
        entries[key] = validList;
      }
    }
    return {
      version: FILE_CACHE_SCHEMA_VERSION,
      entries,
    };
  } catch {
    return emptyFileCacheDoc();
  }
}

function parseGitLsTreeZ(raw) {
  const entriesByPath = new Map();
  const repoPaths = [];
  if (!raw) return { entriesByPath, repoPaths };
  const records = raw.split('\0');
  for (const record of records) {
    if (!record) continue;
    const tabIdx = record.indexOf('\t');
    if (tabIdx === -1) continue;
    const meta = record.slice(0, tabIdx);
    const repoPath = record.slice(tabIdx + 1);
    const parts = meta.split(' ');
    if (parts.length !== 3 || !repoPath) continue;
    const [mode, type, blobSha] = parts;
    entriesByPath.set(repoPath, { mode, type, blobSha, path: repoPath });
    repoPaths.push(repoPath);
  }
  return { entriesByPath, repoPaths };
}

/**
 * Compute per-test SHA-256 input hashes from a Git tree snapshot and exact test dependency sets.
 * Fails closed (`null` hash) when disabled, when dependency resolution fails, or when a
 * Tier 2/3 file lacks a resolved WordPress version or Chromium identity.
 */
export function computeFileInputHashes({
  repoRoot,
  treeSha,
  envKey,
  resolvedWpVersion = null,
  chromeIdentity = null,
  targetFiles = [],
  env = process.env,
  allTests = null,
  classified = null,
  importGraph = null,
} = {}) {
  const hashes = {};
  const uniqueTargets = [...new Set(targetFiles)].filter((f) => typeof f === 'string' && f);
  for (const testFile of uniqueTargets) {
    hashes[testFile] = null;
  }
  if (
    uniqueTargets.length === 0 ||
    isTruthyFlag(env?.GUTENDOCS_DISABLE_FILE_CACHE) ||
    !repoRoot ||
    !treeSha ||
    !envKey
  ) {
    return hashes;
  }

  let entriesByPath;
  let repoPaths;
  try {
    const raw = execFileSync(
      'git',
      ['-c', 'core.quotepath=false', 'ls-tree', '-r', '-z', treeSha],
      {
        cwd: repoRoot,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    ({ entriesByPath, repoPaths } = parseGitLsTreeZ(raw));
  } catch {
    return hashes;
  }

  if (repoPaths.length === 0) return hashes;

  let resolvedClassified;
  let inputSets;
  try {
    const discoveredTests = allTests ?? discoverTests(repoRoot);
    resolvedClassified = classified ?? classifyTests(discoveredTests);
    const resolvedGraph =
      typeof importGraph === 'function' ? importGraph() : (importGraph ?? buildImportGraph(repoRoot));
    inputSets = computeTestInputSets({
      repoRoot,
      repoPaths,
      allTests: discoveredTests,
      classified: resolvedClassified,
      importGraph: resolvedGraph,
    });
  } catch {
    return hashes;
  }

  const validWpVersion =
    typeof resolvedWpVersion === 'string' && EXACT_WP_VERSION_RE.test(resolvedWpVersion)
      ? resolvedWpVersion
      : null;

  for (const testFile of uniqueTargets) {
    if (!isFileCacheable(testFile)) continue;
    const isTier3 = resolvedClassified.tier3Set.has(testFile);
    const needsWp = needsResolvedWpVersion(testFile, resolvedClassified);
    if (needsWp && !validWpVersion) continue;
    if (isTier3 && !chromeIdentity) continue;
    const inputPaths = inputSets.get(testFile);
    if (!Array.isArray(inputPaths) || inputPaths.length === 0) continue;

    const payload = {
      version: FILE_CACHE_SCHEMA_VERSION,
      testFile,
      envKey,
      wpVersion: needsWp ? validWpVersion : null,
      chrome: isTier3 ? chromeIdentity : null,
      inputs: inputPaths.map((p) => {
        const entry = entriesByPath.get(p);
        return entry ? `${entry.mode}:${entry.blobSha}:${p}` : `missing:${p}`;
      }),
    };
    hashes[testFile] = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  }

  return hashes;
}

/**
 * Look up computed per-file input hashes against `<cacheDir>/file-cache.json`.
 */
export function lookupFileCache(cacheDir, fileHashes = {}, env = process.env) {
  const entries = Object.entries(fileHashes ?? {});
  if (isTruthyFlag(env?.GUTENDOCS_DISABLE_FILE_CACHE)) {
    return {
      hits: [],
      misses: entries.map(([testFile]) => testFile),
      hitMap: {},
    };
  }

  const hits = [];
  const misses = [];
  const hitMap = {};
  const doc = readFileCache(cacheDir);

  for (const [testFile, hash] of entries) {
    if (typeof hash !== 'string' || !hash) {
      misses.push(testFile);
      continue;
    }
    const list = Array.isArray(doc.entries[testFile]) ? doc.entries[testFile] : [];
    const match = list.find(
      (item) =>
        item &&
        typeof item === 'object' &&
        typeof item.hash === 'string' &&
        item.hash === hash,
    );
    if (match) {
      hits.push(testFile);
      hitMap[testFile] = match;
    } else {
      misses.push(testFile);
    }
  }

  return { hits, misses, hitMap };
}

/**
 * Record passing per-file hashes into `<cacheDir>/file-cache.json` using a bounded LRU per file.
 */
export function recordFileCachePasses(cacheDir, fileHashes = {}, passedFiles = [], meta = {}) {
  const effectiveEnv = meta?.env ?? process.env;
  if (
    isTruthyFlag(effectiveEnv?.GUTENDOCS_DISABLE_FILE_CACHE) ||
    !cacheDir ||
    !Array.isArray(passedFiles) ||
    passedFiles.length === 0
  ) {
    return { recordedCount: 0 };
  }
  const doc = readFileCache(cacheDir);
  const passedAt = meta.passedAt ?? new Date().toISOString();
  const runId = meta.runId ?? null;
  let recordedCount = 0;

  for (const testFile of passedFiles) {
    if (!isFileCacheable(testFile)) continue;
    const hash = fileHashes?.[testFile];
    if (typeof hash !== 'string' || !hash) continue;

    const existing = Array.isArray(doc.entries[testFile]) ? doc.entries[testFile] : [];
    const filtered = existing.filter(
      (item) => item && typeof item === 'object' && typeof item.hash === 'string' && item.hash && item.hash !== hash,
    );
    filtered.push({ hash, passedAt, runId });
    doc.entries[testFile] = filtered.slice(-MAX_HASHES_PER_FILE);
    recordedCount += 1;
  }

  if (recordedCount > 0) {
    writeJsonAtomic(path.join(cacheDir, FILE_CACHE_FILENAME), doc);
  }
  return { recordedCount };
}

/**
 * Remove matching hash entries for failed, cancelled, or unrun files from `<cacheDir>/file-cache.json`.
 */
export function invalidateFileCacheEntries(cacheDir, fileHashes = {}, failedFiles = []) {
  if (!cacheDir || !Array.isArray(failedFiles) || failedFiles.length === 0) {
    return { removedCount: 0 };
  }
  const filePath = path.join(cacheDir, FILE_CACHE_FILENAME);
  if (!existsSync(filePath)) return { removedCount: 0 };

  const doc = readFileCache(cacheDir);
  let removedCount = 0;

  for (const testFile of failedFiles) {
    const hash = fileHashes?.[testFile];
    if (typeof hash !== 'string' || !hash) continue;
    const existing = doc.entries[testFile];
    if (!Array.isArray(existing) || existing.length === 0) continue;
    const next = existing.filter((item) => item && item.hash !== hash);
    if (next.length !== existing.length) {
      removedCount += existing.length - next.length;
      if (next.length > 0) {
        doc.entries[testFile] = next;
      } else {
        delete doc.entries[testFile];
      }
    }
  }

  if (removedCount > 0) {
    writeJsonAtomic(filePath, doc);
  }
  return { removedCount };
}
