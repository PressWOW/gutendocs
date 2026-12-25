import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifyTests, discoverTests } from './select-tests.js';

const RUN_ID_RE = /^[A-Za-z0-9._-]+$/;

function codepointCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function safeRealpath(dirPath) {
  try {
    return realpathSync(dirPath);
  } catch {
    return path.resolve(dirPath);
  }
}

/**
 * Validate a run ID before turning it into a filename under the run store.
 */
export function validateRunId(runId) {
  if (typeof runId !== 'string' || !RUN_ID_RE.test(runId) || runId.includes('..')) {
    throw new Error(`Invalid run ID '${String(runId)}'`);
  }
  return runId;
}

/**
 * Resolve the per-worktree run store directory outside the tracked working tree.
 * Uses `git rev-parse --git-dir` (distinct per git worktree, unlike `--git-common-dir`),
 * falling back to an OS temp directory keyed by repo path hash when `.git` is absent.
 */
export function resolveRunStoreDir(repoRoot) {
  if (process.env.GUTENDOCS_RUN_STORE_DIR) {
    return path.resolve(process.env.GUTENDOCS_RUN_STORE_DIR);
  }
  try {
    const gitDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-dir'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (gitDir) {
      return path.join(gitDir, 'gutendocs-test-runs');
    }
  } catch {
    // Non-git directory (e.g. exported public archive); fall back to tmpdir.
  }
  const hash = createHash('sha256').update(safeRealpath(repoRoot)).digest('hex').slice(0, 16);
  return path.join(os.tmpdir(), 'gutendocs-test-runs', hash);
}

/**
 * Generate a sortable, collision-resistant UTC run ID.
 */
export function generateRunId(now = new Date()) {
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  const stamp =
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}` +
    `-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  return `${stamp}-${randomBytes(3).toString('hex')}`;
}

const MAX_STORED_RUNS = 50;
const STALE_TMP_AGE_MS = 60_000;

/**
 * Best-effort pruning of stale `.tmp` files and old run records beyond `maxRuns`,
 * preserving `preserveIds` and any `retryOf` parent referenced by retained runs.
 */
export function pruneRunStore(storeDir, { maxRuns = MAX_STORED_RUNS, preserveIds = [] } = {}) {
  try {
    if (!existsSync(storeDir)) return;
    const now = Date.now();
    const entries = readdirSync(storeDir);
    const jsonFiles = [];

    for (const name of entries) {
      const fullPath = path.join(storeDir, name);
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
      if (name.endsWith('.json')) {
        jsonFiles.push(name);
      }
    }

    if (jsonFiles.length <= maxRuns) return;
    jsonFiles.sort(codepointCompare);
    const keepNames = new Set(jsonFiles.slice(jsonFiles.length - maxRuns));
    for (const id of preserveIds) {
      if (typeof id === 'string' && id) keepNames.add(`${id}.json`);
    }

    // Also preserve any `retryOf` target referenced by retained runs.
    for (const name of [...keepNames]) {
      if (!jsonFiles.includes(name)) continue;
      try {
        const parsed = JSON.parse(readFileSync(path.join(storeDir, name), 'utf8'));
        if (typeof parsed?.retryOf === 'string' && parsed.retryOf) {
          keepNames.add(`${parsed.retryOf}.json`);
        }
      } catch {
        // Ignore unreadable records.
      }
    }

    for (const name of jsonFiles) {
      if (keepNames.has(name)) continue;
      try {
        rmSync(path.join(storeDir, name), { force: true });
      } catch {
        // Ignore races during cleanup.
      }
    }
  } catch {
    // Pruning is best-effort and must never fail a test run.
  }
}

/**
 * Persist a compact run record atomically without ever overwriting an existing run record.
 */
export function saveRunRecord(repoRoot, record) {
  const runId = validateRunId(record?.runId);
  const storeDir = resolveRunStoreDir(repoRoot);
  mkdirSync(storeDir, { recursive: true });
  const targetPath = path.join(storeDir, `${runId}.json`);
  const tmpPath = path.join(storeDir, `.${runId}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    linkSync(tmpPath, targetPath);
  } finally {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
  pruneRunStore(storeDir, {
    preserveIds: record?.retryOf ? [runId, record.retryOf] : [runId],
  });
  return targetPath;
}

/**
 * Read a persisted run record read-only for the given worktree.
 */
export function loadRunRecord(repoRoot, runId) {
  const safeId = validateRunId(runId);
  const storeDir = resolveRunStoreDir(repoRoot);
  const targetPath = path.join(storeDir, `${safeId}.json`);
  if (!existsSync(targetPath)) {
    throw new Error(`Run record '${safeId}' not found for this worktree (${storeDir})`);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(targetPath, 'utf8'));
  } catch (err) {
    throw new Error(`Run record '${safeId}' is unreadable: ${err?.message || String(err)}`);
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.failures)) {
    throw new Error(`Run record '${safeId}' has invalid format`);
  }
  return { record: parsed, path: targetPath };
}

/**
 * Choose `./bin/check` in the internal repo and `node tests/runner/run-tests.js`
 * in the public repo (where `bin/` does not exist).
 */
export function getCommandPrefix(repoRoot) {
  return existsSync(path.join(repoRoot, 'bin', 'check'))
    ? './bin/check'
    : 'node tests/runner/run-tests.js';
}

export function formatRetryCaseCommand(repoRoot, runId, caseId) {
  return `${getCommandPrefix(repoRoot)} --retry-run ${runId} --case ${caseId}`;
}

export function formatRetryFailedCommand(repoRoot, runId) {
  return `${getCommandPrefix(repoRoot)} --retry-failed ${runId}`;
}

/**
 * Resolve a focused retry plan from an existing run record without mutating it.
 * Never broadens to unrelated files or silently accepts missing/stale targets.
 */
export function buildRetryPlan({ repoRoot, runId, caseIds = null, retryFailed = false }) {
  const { record, path: recordPath } = loadRunRecord(repoRoot, runId);
  const failures = record.failures;

  let chosen = [];
  if (retryFailed) {
    if (failures.length === 0) {
      throw new Error(`Run '${runId}' has no recorded failures to retry`);
    }
    chosen = failures.filter((f) => f.scope !== 'stale');
    if (chosen.length === 0) {
      throw new Error(
        `Run '${runId}' has no retryable failures (only stale-target errors were recorded)`,
      );
    }
  } else {
    const requested = Array.isArray(caseIds) ? [...new Set(caseIds)] : [];
    if (requested.length === 0) {
      throw new Error('--retry-run requires at least one --case <case-id> (or use --retry-failed <run-id>)');
    }
    const byId = new Map(failures.map((f) => [f.caseId, f]));
    const missing = requested.filter((id) => !byId.has(id));
    if (missing.length > 0) {
      const available = failures.map((f) => f.caseId).join(', ') || '(none)';
      throw new Error(
        `Stale or missing retry target: case ID(s) ${missing.join(', ')} not found in run '${runId}' (available: ${available})`,
      );
    }
    chosen = requested.map((id) => byId.get(id));
    const staleEntry = chosen.find((entry) => entry.scope === 'stale');
    if (staleEntry) {
      throw new Error(
        `Stale or missing retry target: case '${staleEntry.caseId}' in run '${runId}' is a stale-target error and cannot be retried`,
      );
    }
  }

  for (const entry of chosen) {
    const absFile = path.join(repoRoot, entry.file);
    if (!existsSync(absFile)) {
      throw new Error(
        `Stale or missing retry target: file '${entry.file}' (case ${entry.caseId}) no longer exists`,
      );
    }
  }

  const classified = classifyTests(discoverTests(repoRoot));
  const byFile = new Map();
  for (const entry of chosen) {
    if (!byFile.has(entry.file)) byFile.set(entry.file, []);
    byFile.get(entry.file).push(entry);
  }

  const tier1Tasks = [];
  const tier2Tasks = [];
  const tier3Tasks = [];

  for (const [file, entries] of byFile.entries()) {
    const hasFileScope = entries.some((e) => e.scope === 'file');
    const task = {
      file,
      scope: hasFileScope ? 'file' : 'case',
      targets: entries,
    };
    if (classified.tier3Set.has(file)) {
      tier3Tasks.push(task);
    } else if (classified.tier2Set.has(file)) {
      tier2Tasks.push(task);
    } else {
      tier1Tasks.push(task);
    }
  }

  const byTierOrder = (order) => (a, b) => {
    const ai = order.indexOf(a.file);
    const bi = order.indexOf(b.file);
    return (ai === -1 ? 9999 : ai) - (bi === -1 ? 9999 : bi) || codepointCompare(a.file, b.file);
  };
  tier1Tasks.sort(byTierOrder(classified.tier1));
  tier2Tasks.sort(byTierOrder(classified.tier2));
  tier3Tasks.sort(byTierOrder(classified.tier3));

  return {
    runId: record.runId,
    recordPath,
    record,
    chosen,
    tier1Tasks,
    tier2Tasks,
    tier3Tasks,
  };
}
