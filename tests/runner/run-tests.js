#!/usr/bin/env node
import { spawn } from 'node:child_process';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  closeSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { NON_WP_BROWSER_FILES } from './file-cache.js';
import {
  buildRetryPlan,
  formatRetryCaseCommand,
  formatRetryFailedCommand,
  generateRunId,
  saveRunRecord,
  validateRunId,
} from './run-store.js';
import {
  classifyTests,
  discoverTests,
  formatSelectionSummary,
  normalizeRepoPath,
  resolveSelection,
} from './select-tests.js';

const MODULE_PATH = fileURLToPath(import.meta.url);
const RUNNER_DIR = path.dirname(MODULE_PATH);
const DEFAULT_REPO_ROOT = path.resolve(RUNNER_DIR, '..', '..');
const CASE_REPORTER_URL = pathToFileURL(path.join(RUNNER_DIR, 'case-reporter.mjs')).href;
const CASE_FILTER_URL = pathToFileURL(path.join(RUNNER_DIR, 'case-filter.mjs')).href;

const DEFAULT_TIER1_HANG_TIMEOUT_MS = 90_000;
const DEFAULT_TIER2_HANG_TIMEOUT_MS = 180_000;
const DEFAULT_TIER3_HANG_TIMEOUT_MS = 180_000;
const DEFAULT_TIER1_HARD_TIMEOUT_MS = 180_000;
const DEFAULT_TIER2_HARD_TIMEOUT_MS = 600_000;
const DEFAULT_TIER3_HARD_TIMEOUT_MS = 600_000;
const DEFAULT_SLOW_CASE_MS = 60_000;
const DEFAULT_MAX_RETRIES = 1;
const KILL_GRACE_MS = 600;
const WATCHDOG_INTERVAL_MS = 80;
const MIN_SHM_FREE_BYTES = 1.5 * 1024 ** 3;
const TIMEOUT_FAILURE_STATUSES = new Set(['timeout', 'hung']);

function isTimeoutFailureList(failures, terminateReason) {
  if (terminateReason === 'CANCELLED') return false;
  if (!Array.isArray(failures) || failures.length === 0) return false;
  return failures.every((f) => f && typeof f === 'object' && TIMEOUT_FAILURE_STATUSES.has(f.status));
}

const activeTempDirs = new Set();

function registerTempDir(dirPath) {
  activeTempDirs.add(dirPath);
  return dirPath;
}

function cleanupTempDir(dirPath) {
  if (!dirPath) return;
  activeTempDirs.delete(dirPath);
  try {
    rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // Ignore temp cleanup errors.
  }
}

process.on('exit', () => {
  for (const dirPath of [...activeTempDirs]) {
    cleanupTempDir(dirPath);
  }
});

const USAGE = `Usage: node tests/runner/run-tests.js [options] [-- <node --test args>]

Modes (mutually exclusive; default: --full):
  --full                        Run all Tier 1, Tier 2, and Tier 3 tests
  --select                      Run tests selected for changed files (falls back to --full)
  --explain                     Print selection summary without running tests
  --fast, --tier1               Run Tier 1 tests only (never stamps .git/check-passed)
  --tier2                       Run Tier 2 tests only (never stamps .git/check-passed)
  --tier3                       Run Tier 3 tests only (never stamps .git/check-passed)
  --retry-run <run-id>          Retry specific failed case(s) from a previous run (requires --case)
  --retry-failed <run-id>       Retry all failed/timed-out cases from a previous run
  --only <file>::<case>         Run one named case directly (repeatable; never stamps push)

Options:
  --case <case-id>              Failure case ID from --retry-run (repeatable)
  --base <ref>                  Primary git diff base or range (A..B or A...B)
  --extra-base <ref>            Additional git diff base/range for merge union (repeatable)
  --files <list>                Explicit comma-separated changed paths (repeatable)
  --test-concurrency=<n>        Override concurrency for all tiers (env: GUTENDOCS_TEST_CONCURRENCY)
  --concurrency <n>             Alias for --test-concurrency
  --tier1-concurrency <n>       Tier 1 worker concurrency (env: GUTENDOCS_TIER1_CONCURRENCY)
  --tier2-concurrency <n>       Tier 2 worker concurrency (env: GUTENDOCS_TIER2_CONCURRENCY)
  --tier3-concurrency <n>       Tier 3 worker concurrency (env: GUTENDOCS_TIER3_CONCURRENCY)
  --heavy-concurrency <n>       Combined Tier 2 + Tier 3 cap (env: GUTENDOCS_HEAVY_CONCURRENCY)
  --fail-fast                   Stop starting later tiers/files after the first failure
  --hang-timeout-ms <ms>        Inactivity timeout per file (env: GUTENDOCS_TEST_HANG_TIMEOUT_MS)
  --hard-timeout-ms <ms>        Hard wall-clock cap per file (env: GUTENDOCS_TEST_HARD_TIMEOUT_MS)
  --slow-case-ms <ms>           Review threshold per individual case (env: GUTENDOCS_SLOW_CASE_MS, default: 60000; never fails/kills)
  --retries <n>                 Automatic retries per failed test/file (env: GUTENDOCS_TEST_RETRIES, default: 1; 0 disables)
  --no-retry                    Disable automatic retry-once on failure (alias for --retries 0)
  --timing-json <path>          Write structured JSON timing report
  --plan-file <path>            Internal: precomputed JSON plan from check-cache.js
  --skip-files-file <path>      Internal: JSON array of already-verified files to skip
  --repo-root <dir>             Override repository root (default: repo containing runner)
  -h, --help                    Show help
`;

const MAX_CAPTURE_CHARS = 2 * 1024 * 1024;

const RESOURCE_ERROR_PATTERNS = Object.freeze([
  Object.freeze({ code: 'EMFILE', re: /\bEMFILE\b|too many open files|inotify.*(?:limit|instances|exhausted)/i }),
  Object.freeze({ code: 'ENFILE', re: /\bENFILE\b|file table overflow/i }),
  Object.freeze({ code: 'ENOSPC', re: /\bENOSPC\b|no space left on device|System limit for number of file watchers reached/i }),
  Object.freeze({ code: 'ENOMEM', re: /\bENOMEM\b|cannot allocate memory|JavaScript heap out of memory/i }),
  Object.freeze({ code: 'EAGAIN', re: /\bEAGAIN\b|resource temporarily unavailable|pthread_create failed/i }),
  Object.freeze({ code: 'SIGKILL', re: /\bSIGKILL\b|killed by signal SIGKILL|OOM-?kill/i }),
  Object.freeze({
    code: 'BROWSER_SPAWN',
    re: /Failed to launch the browser process|DevToolsActivePort file doesn't exist|Chrome DevTools.*(?:spawn|launch|failed|error)|browserType\.launch[^\n]*(?:launch|crash|sandbox|DevTools|OOM|timeout|Target page, context or browser has been closed)/is,
  }),
]);

/**
 * Append output while keeping a rolling tail window so late resource errors are never truncated.
 */
export function appendCaptureTail(existing, chunk, maxChars = MAX_CAPTURE_CHARS) {
  const combined = `${existing}${chunk}`;
  if (combined.length <= maxChars) return combined;
  return combined.slice(combined.length - maxChars);
}

/**
 * Line-buffer prefixed stream output so partial chunks never inject `[label]` mid-line.
 */
export function createPrefixedWriter(dest, prefixLabel) {
  let pending = '';
  const prefix = prefixLabel ? `[${prefixLabel}] ` : '';
  return {
    write(chunk) {
      if (!prefixLabel) {
        dest.write(chunk);
        return;
      }
      pending += chunk;
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      if (lines.length > 0) {
        dest.write(`${lines.map((line) => `${prefix}${line}`).join('\n')}\n`);
      }
    },
    flush() {
      if (prefixLabel && pending.length > 0) {
        dest.write(`${prefix}${pending}\n`);
        pending = '';
      }
    },
  };
}

function parsePositiveInt(raw, flagName) {
  if (typeof raw !== 'string' || !/^[1-9][0-9]*$/.test(raw)) {
    throw new Error(`${flagName} must be a positive integer (got '${raw}')`);
  }
  return Number.parseInt(raw, 10);
}

function parseNonNegativeInt(raw, flagName) {
  if (typeof raw !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(raw)) {
    throw new Error(`${flagName} must be a non-negative integer (got '${raw}')`);
  }
  return Number.parseInt(raw, 10);
}

function splitFilesArg(raw) {
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error('--files requires at least one non-empty path');
  }
  return parts;
}

function hasTestIsolationFlag(args) {
  return args.some((a) => a === '--test-isolation' || a.startsWith('--test-isolation='));
}

function formatCaseLabel(namePath, occurrenceOrdinal) {
  const pathText = Array.isArray(namePath) && namePath.length > 0 ? namePath.join(' > ') : '<unknown>';
  return occurrenceOrdinal && occurrenceOrdinal > 1 ? `${pathText} (#${occurrenceOrdinal})` : pathText;
}

function formatMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '0ms';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

/**
 * Parse a direct single-case `--only <file>::<casePath>[#<ordinal>]` specification.
 * Suite segments are separated by `>`.
 */
export function parseOnlySpec(raw) {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid --only spec: expected string (got '${String(raw)}')`);
  }
  const sepIdx = raw.indexOf('::');
  if (sepIdx <= 0) {
    throw new Error(`Invalid --only spec '${raw}': expected '<file>::<casePath>'`);
  }
  const filePart = raw.slice(0, sepIdx);
  let casePart = raw.slice(sepIdx + 2).trim();
  const file = normalizeRepoPath(filePart);
  if (!file) {
    throw new Error(`Invalid --only spec '${raw}': invalid repository-relative file path '${filePart}'`);
  }
  if (!casePart) {
    throw new Error(`Invalid --only spec '${raw}': missing case name after '::'`);
  }
  let occurrenceOrdinal = 1;
  const ordMatch = /^(.*?)#([1-9][0-9]*)$/.exec(casePart);
  if (ordMatch && ordMatch[1].trim().length > 0) {
    casePart = ordMatch[1].trim();
    occurrenceOrdinal = Number.parseInt(ordMatch[2], 10);
  }
  const namePath = casePart
    .split('>')
    .map((seg) => seg.trim())
    .filter(Boolean);
  if (namePath.length === 0) {
    throw new Error(`Invalid --only spec '${raw}': empty case name path`);
  }
  return { file, namePath, occurrenceOrdinal };
}

/**
 * Choose the worker temp directory root, preferring Linux `/dev/shm` tmpfs when it is
 * a writable real directory with at least 1.5 GiB free.
 */
export function resolveWorkerTmpBase(env = process.env) {
  const override = env?.GUTENDOCS_TEST_TMPDIR?.trim();
  if (override) {
    try {
      mkdirSync(override, { recursive: true });
      if (statSync(override).isDirectory()) {
        accessSync(override, fsConstants.W_OK | fsConstants.X_OK);
        return override;
      }
    } catch {
      return os.tmpdir();
    }
    return os.tmpdir();
  }

  if (process.platform === 'linux') {
    try {
      const shmStat = lstatSync('/dev/shm');
      if (!shmStat.isSymbolicLink() && shmStat.isDirectory()) {
        accessSync('/dev/shm', fsConstants.W_OK | fsConstants.X_OK);
        const fsStat = statfsSync('/dev/shm');
        const freeBytes = Number(fsStat.bavail) * Number(fsStat.bsize);
        if (Number.isFinite(freeBytes) && freeBytes >= MIN_SHM_FREE_BYTES) {
          return '/dev/shm';
        }
      }
    } catch {
      // Fall back to os.tmpdir().
    }
  }

  return os.tmpdir();
}

/**
 * Parse CLI arguments for `tests/runner/run-tests.js`.
 */
export function parseRunnerArgs(argv = [], env = process.env) {
  let mode = null;
  let explain = false;
  let base = null;
  const extraBases = [];
  let explicitFiles = null;
  let explicitConcurrency = null;
  let tier1Concurrency = null;
  let tier2Concurrency = null;
  let tier3Concurrency = null;
  let heavyConcurrency = null;
  let failFast = false;
  let hangTimeoutMs = null;
  let hardTimeoutMs = null;
  let slowCaseMs = null;
  let maxRetries = null;
  let retryRun = null;
  let retryFailed = null;
  const caseIds = [];
  const onlySpecs = [];
  let timingJson = null;
  let planFile = null;
  let skipFilesFile = null;
  let repoRoot = DEFAULT_REPO_ROOT;
  let help = false;
  const passthroughArgs = [];

  const setMode = (next) => {
    if (next === 'explain') {
      explain = true;
      return;
    }
    if (mode !== null && mode !== next) {
      throw new Error(`Conflicting mode flags: --${mode} and --${next}`);
    }
    mode = next;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      passthroughArgs.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h' || arg === '--help') {
      help = true;
      continue;
    }
    if (arg === '--fail-fast') {
      failFast = true;
      continue;
    }
    if (arg === '--no-retry') {
      maxRetries = 0;
      continue;
    }
    if (['--full', '--select', '--fast', '--tier1', '--tier2', '--tier3', '--explain'].includes(arg)) {
      setMode(arg.slice(2));
      continue;
    }

    const eqIdx = arg.indexOf('=');
    const flag = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
    const inlineVal = eqIdx === -1 ? undefined : arg.slice(eqIdx + 1);
    const readVal = (allowEmptyInline = false) => {
      if (inlineVal !== undefined) {
        if (!allowEmptyInline && !inlineVal) throw new Error(`Missing value for ${flag}`);
        return inlineVal;
      }
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
      return argv[++i];
    };

    switch (flag) {
      case '--retry-run':
        retryRun = validateRunId(readVal());
        setMode('retry-run');
        break;
      case '--retry-failed':
        retryFailed = validateRunId(readVal());
        setMode('retry-failed');
        break;
      case '--case': {
        const val = readVal(true).trim();
        if (!val) throw new Error('--case requires a non-empty case ID');
        caseIds.push(val);
        break;
      }
      case '--only':
        onlySpecs.push(parseOnlySpec(readVal()));
        setMode('only');
        break;
      case '--hang-timeout-ms':
        hangTimeoutMs = parsePositiveInt(readVal(true), flag);
        break;
      case '--hard-timeout-ms':
        hardTimeoutMs = parsePositiveInt(readVal(true), flag);
        break;
      case '--slow-case-ms':
        slowCaseMs = parsePositiveInt(readVal(true), flag);
        break;
      case '--retries':
        maxRetries = parseNonNegativeInt(readVal(true), flag);
        break;
      case '--base':
        base = readVal();
        break;
      case '--extra-base':
        extraBases.push(readVal());
        break;
      case '--files':
        explicitFiles = [...(explicitFiles ?? []), ...splitFilesArg(readVal(true))];
        break;
      case '--test-concurrency':
      case '--concurrency':
        explicitConcurrency = parsePositiveInt(readVal(true), flag);
        break;
      case '--tier1-concurrency':
        tier1Concurrency = parsePositiveInt(readVal(true), flag);
        break;
      case '--tier2-concurrency':
        tier2Concurrency = parsePositiveInt(readVal(true), flag);
        break;
      case '--tier3-concurrency':
        tier3Concurrency = parsePositiveInt(readVal(true), flag);
        break;
      case '--heavy-concurrency':
        heavyConcurrency = parsePositiveInt(readVal(true), flag);
        break;
      case '--timing-json':
        timingJson = readVal();
        break;
      case '--plan-file':
        planFile = readVal();
        break;
      case '--skip-files-file':
        skipFilesFile = readVal();
        break;
      case '--repo-root':
        repoRoot = path.resolve(readVal());
        break;
      default:
        if (arg.startsWith('--test-')) {
          passthroughArgs.push(arg);
          break;
        }
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (explain && (retryRun || retryFailed || onlySpecs.length > 0)) {
    throw new Error('--explain cannot be combined with --retry-run, --retry-failed, or --only');
  }
  const isUnsupportedCacheFlagMode =
    explain ||
    mode === 'fast' ||
    mode === 'tier1' ||
    mode === 'tier2' ||
    mode === 'tier3' ||
    retryRun ||
    retryFailed ||
    onlySpecs.length > 0;
  if (skipFilesFile && isUnsupportedCacheFlagMode) {
    throw new Error('--skip-files-file can only be used with --select or --full');
  }
  if (planFile && (isUnsupportedCacheFlagMode || base || extraBases.length > 0 || explicitFiles)) {
    throw new Error('--plan-file can only be used with --select or --full without manual scope overrides');
  }
  if (caseIds.length > 0 && !retryRun) {
    throw new Error('--case can only be used together with --retry-run <run-id>');
  }
  if (retryRun && caseIds.length === 0 && !help) {
    throw new Error('--retry-run requires at least one --case <case-id> (or use --retry-failed <run-id>)');
  }

  if (explicitConcurrency === null && env?.GUTENDOCS_TEST_CONCURRENCY) {
    explicitConcurrency = parsePositiveInt(env.GUTENDOCS_TEST_CONCURRENCY, 'GUTENDOCS_TEST_CONCURRENCY');
  }
  if (tier1Concurrency === null && env?.GUTENDOCS_TIER1_CONCURRENCY) {
    tier1Concurrency = parsePositiveInt(env.GUTENDOCS_TIER1_CONCURRENCY, 'GUTENDOCS_TIER1_CONCURRENCY');
  }
  if (tier2Concurrency === null && env?.GUTENDOCS_TIER2_CONCURRENCY) {
    tier2Concurrency = parsePositiveInt(env.GUTENDOCS_TIER2_CONCURRENCY, 'GUTENDOCS_TIER2_CONCURRENCY');
  }
  if (tier3Concurrency === null && env?.GUTENDOCS_TIER3_CONCURRENCY) {
    tier3Concurrency = parsePositiveInt(env.GUTENDOCS_TIER3_CONCURRENCY, 'GUTENDOCS_TIER3_CONCURRENCY');
  }
  if (heavyConcurrency === null && env?.GUTENDOCS_HEAVY_CONCURRENCY) {
    heavyConcurrency = parsePositiveInt(env.GUTENDOCS_HEAVY_CONCURRENCY, 'GUTENDOCS_HEAVY_CONCURRENCY');
  }

  const cpuCount = Math.max(1, os.cpus()?.length || 1);
  const totalMemBytes = typeof os.totalmem === 'function' ? os.totalmem() : 0;
  const defaultTier1Concurrency = Math.min(4, Math.max(2, cpuCount));
  const defaultTier2Concurrency = 2;
  const defaultTier3Concurrency = 2;
  const defaultHeavyConcurrency = cpuCount >= 4 && totalMemBytes >= 6 * 1024 ** 3 ? 3 : 2;

  if (explicitConcurrency !== null) {
    tier1Concurrency = tier1Concurrency ?? explicitConcurrency;
    tier2Concurrency = tier2Concurrency ?? explicitConcurrency;
    tier3Concurrency = tier3Concurrency ?? explicitConcurrency;
    heavyConcurrency = heavyConcurrency ?? explicitConcurrency;
  } else {
    tier1Concurrency = tier1Concurrency ?? defaultTier1Concurrency;
    tier2Concurrency = tier2Concurrency ?? defaultTier2Concurrency;
    tier3Concurrency = tier3Concurrency ?? defaultTier3Concurrency;
    heavyConcurrency = heavyConcurrency ?? defaultHeavyConcurrency;
  }
  const concurrency = explicitConcurrency ?? Math.max(tier1Concurrency, heavyConcurrency);

  if (hangTimeoutMs === null && env?.GUTENDOCS_TEST_HANG_TIMEOUT_MS) {
    hangTimeoutMs = parsePositiveInt(env.GUTENDOCS_TEST_HANG_TIMEOUT_MS, 'GUTENDOCS_TEST_HANG_TIMEOUT_MS');
  }
  if (hardTimeoutMs === null && env?.GUTENDOCS_TEST_HARD_TIMEOUT_MS) {
    hardTimeoutMs = parsePositiveInt(env.GUTENDOCS_TEST_HARD_TIMEOUT_MS, 'GUTENDOCS_TEST_HARD_TIMEOUT_MS');
  }
  if (slowCaseMs === null) {
    const envVal = env?.GUTENDOCS_SLOW_CASE_MS;
    slowCaseMs = envVal ? parsePositiveInt(envVal, 'GUTENDOCS_SLOW_CASE_MS') : DEFAULT_SLOW_CASE_MS;
  }
  if (maxRetries === null) {
    const envVal = env?.GUTENDOCS_TEST_RETRIES;
    maxRetries =
      envVal !== undefined && envVal !== ''
        ? parseNonNegativeInt(envVal, 'GUTENDOCS_TEST_RETRIES')
        : DEFAULT_MAX_RETRIES;
  }

  const effectiveMode = mode ?? (explain ? 'select' : 'full');

  return {
    mode: effectiveMode,
    explain,
    base,
    extraBases,
    explicitFiles,
    concurrency,
    tier1Concurrency,
    tier2Concurrency,
    tier3Concurrency,
    heavyConcurrency,
    failFast,
    hangTimeoutMs,
    hardTimeoutMs,
    slowCaseMs,
    maxRetries,
    retryRun,
    retryFailed,
    caseIds,
    onlySpecs,
    timingJson,
    planFile,
    skipFilesFile,
    repoRoot,
    help,
    passthroughArgs,
  };
}

function stripNonDiagnosticLines(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(ANSI_ESCAPE_RE, ''))
    .filter((line) => {
      const trimmed = line.trim();
      if (!trimmed) return false;
      // Ignore passing/informational spec-reporter and TAP lines (e.g., passing test titles).
      if (/^(?:\[[^\]]+\]\s+)?(?:[✔▶ℹ⊘−]\s|ok\s+\d+\b)/.test(trimmed)) return false;
      return true;
    })
    .join('\n');
}

/**
 * Detect shared-host OS/browser resource exhaustion errors in diagnostic test output.
 * Always informational: callers MUST still fail closed with a non-zero exit code.
 */
export function detectResourceErrors(text) {
  if (!text || typeof text !== 'string') return [];
  const diagnosticText = stripNonDiagnosticLines(text);
  if (!diagnosticText) return [];
  const hits = [];
  for (const entry of RESOURCE_ERROR_PATTERNS) {
    const match = diagnosticText.match(entry.re);
    if (match) {
      hits.push({
        code: entry.code,
        sample: match[0].replace(/\s+/g, ' ').slice(0, 160),
      });
    }
  }
  return hits;
}

/**
 * Collect best-effort Linux inotify/load/memory/fd telemetry without ever throwing.
 */
export function collectHostTelemetry(deps = {}) {
  const readFile = deps.readFileSync ?? readFileSync;
  const readDir = deps.readdirSync ?? readdirSync;
  const readLink = deps.readlinkSync ?? readlinkSync;
  const loadavgFn = deps.loadavg ?? os.loadavg;
  const freememFn = deps.freemem ?? os.freemem;
  const totalmemFn = deps.totalmem ?? os.totalmem;
  const platform = deps.platform ?? process.platform;

  const readTrim = (filePath) => {
    try {
      return String(readFile(filePath, 'utf8')).trim();
    } catch {
      return null;
    }
  };

  const telemetry = {
    platform,
    loadavg: (() => {
      try {
        return loadavgFn().map((n) => Number(n.toFixed(2)));
      } catch {
        return null;
      }
    })(),
    memoryMb: (() => {
      try {
        return {
          free: Math.round(freememFn() / (1024 * 1024)),
          total: Math.round(totalmemFn() / (1024 * 1024)),
        };
      } catch {
        return null;
      }
    })(),
    inotify: null,
    maxOpenFiles: null,
  };

  if (platform === 'linux') {
    const maxUserInstances = readTrim('/proc/sys/fs/inotify/max_user_instances');
    const maxUserWatches = readTrim('/proc/sys/fs/inotify/max_user_watches');
    const maxQueuedEvents = readTrim('/proc/sys/fs/inotify/max_queued_events');

    let activeUserInotifyFds = 0;
    let scannedPids = 0;
    try {
      const entries = readDir('/proc');
      for (const entry of entries) {
        if (!/^[0-9]+$/.test(entry)) continue;
        scannedPids += 1;
        let fds;
        try {
          fds = readDir(`/proc/${entry}/fd`);
        } catch {
          continue;
        }
        for (const fd of fds) {
          try {
            const target = readLink(`/proc/${entry}/fd/${fd}`);
            if (target === 'anon_inode:inotify') activeUserInotifyFds += 1;
          } catch {
            // Process exited or permission denied
          }
        }
      }
    } catch {
      activeUserInotifyFds = null;
    }

    telemetry.inotify = {
      maxUserInstances: maxUserInstances !== null ? Number.parseInt(maxUserInstances, 10) : null,
      maxUserWatches: maxUserWatches !== null ? Number.parseInt(maxUserWatches, 10) : null,
      maxQueuedEvents: maxQueuedEvents !== null ? Number.parseInt(maxQueuedEvents, 10) : null,
      activeUserInotifyFds,
      scannedPids,
    };

    const limits = readTrim('/proc/self/limits');
    if (limits) {
      const line = limits.split('\n').find((l) => l.startsWith('Max open files'));
      if (line) telemetry.maxOpenFiles = line.replace(/\s+/g, ' ').trim();
    }
  }

  return telemetry;
}

function formatTelemetryReport(hits, telemetry) {
  const lines = [
    '==> Host resource error detected (test run still fails closed):',
    `    Matched: ${hits.map((h) => `${h.code} ("${h.sample}")`).join(', ')}`,
  ];
  if (telemetry.loadavg) {
    lines.push(`    Load average: ${telemetry.loadavg.join(', ')}`);
  }
  if (telemetry.memoryMb) {
    lines.push(`    Memory (MB): free=${telemetry.memoryMb.free} / total=${telemetry.memoryMb.total}`);
  }
  if (telemetry.maxOpenFiles) {
    lines.push(`    Limits: ${telemetry.maxOpenFiles}`);
  }
  if (telemetry.inotify) {
    const i = telemetry.inotify;
    lines.push(
      `    inotify: max_user_instances=${i.maxUserInstances ?? 'n/a'}, max_user_watches=${i.maxUserWatches ?? 'n/a'}, max_queued_events=${i.maxQueuedEvents ?? 'n/a'}, readable_inotify_fds=${i.activeUserInotifyFds ?? 'n/a'} (scanned ${i.scannedPids} pids)`,
    );
  }
  return `${lines.join('\n')}\n`;
}

function isGroupAlive(pid) {
  try {
    process.kill(process.platform === 'win32' ? pid : -pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function sendGroupSignal(pid, signal) {
  try {
    process.kill(process.platform === 'win32' ? pid : -pid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * Stop a test worker's entire POSIX process group (SIGTERM -> short grace -> SIGKILL)
 * so spawned child processes (wp-playground-cli, chromium, shell subprocesses) are
 * guaranteed dead before freeing the worker slot.
 */
export async function killProcessGroup(pid, graceMs = KILL_GRACE_MS) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  if (!isGroupAlive(pid)) return;
  sendGroupSignal(pid, 'SIGTERM');
  const deadline = Date.now() + Math.max(0, graceMs);
  while (Date.now() < deadline) {
    if (!isGroupAlive(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  if (isGroupAlive(pid)) {
    sendGroupSignal(pid, 'SIGKILL');
    const killDeadline = Date.now() + 400;
    while (Date.now() < killDeadline && isGroupAlive(pid)) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

function isFileLevelEventName(name, absFile, relFile) {
  if (!name) return false;
  if (name === absFile || name === relFile) return true;
  const norm = name.replaceAll('\\', '/');
  return norm === relFile || norm === absFile.replaceAll('\\', '/');
}

function createEventTracker({ file, absFile, retryTargets = null, onImmediateFailure }) {
  const activeStack = [];
  const seenCounts = new Map();
  const leafFailures = [];
  const executedCases = [];
  const executedSuites = [];
  let topLevelErrorMessage = null;
  let sawActivity = false;

  const mapRetryOrdinal = (namePath, fallbackOrdinal) => {
    if (!Array.isArray(retryTargets) || retryTargets.length === 0) return fallbackOrdinal;
    const matches = retryTargets
      .filter(
        (t) =>
          Number.isInteger(t.occurrenceOrdinal) &&
          Array.isArray(t.namePath) &&
          t.namePath.length === namePath.length &&
          t.namePath.every((seg, i) => seg === namePath[i]),
      )
      .sort((a, b) => a.occurrenceOrdinal - b.occurrenceOrdinal);
    if (matches.length > 0) {
      return matches[fallbackOrdinal - 1]?.occurrenceOrdinal ?? fallbackOrdinal;
    }
    return fallbackOrdinal;
  };

  const findAtNesting = (nesting) => {
    for (let i = activeStack.length - 1; i >= 0; i -= 1) {
      if (activeStack[i].nesting === nesting) return i;
    }
    return -1;
  };

  const deepestActiveCase = () => {
    for (let i = activeStack.length - 1; i >= 0; i -= 1) {
      if (!activeStack[i].completed) return activeStack[i];
    }
    return activeStack.length > 0 ? activeStack[activeStack.length - 1] : null;
  };

  function handleEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    sawActivity = true;
    const type = ev.type;
    if (type === 'activity') return;

    const nesting = Number.isInteger(ev.nesting) ? ev.nesting : 0;

    if (type === 'test:dequeue') {
      if (nesting === 0 && isFileLevelEventName(ev.name, absFile, file)) {
        return;
      }
      while (activeStack.length > nesting) {
        activeStack.pop();
      }
      const name = typeof ev.name === 'string' ? ev.name : '<anonymous>';
      const namePath = [...activeStack.map((e) => e.name), name];
      const occKey = JSON.stringify(namePath);
      const occurrenceOrdinal = (seenCounts.get(occKey) ?? 0) + 1;
      seenCounts.set(occKey, occurrenceOrdinal);
      activeStack.push({
        name,
        nesting,
        namePath,
        occurrenceOrdinal,
        line: ev.line ?? null,
        column: ev.column ?? null,
        durationMs: null,
        childCaseMs: 0,
        completed: false,
        hasFailedChild: false,
        hasChildCase: false,
      });
      return;
    }

    if (type === 'test:complete') {
      const idx = findAtNesting(nesting);
      if (idx !== -1) {
        activeStack[idx].completed = true;
        if (typeof ev.durationMs === 'number') {
          activeStack[idx].durationMs = ev.durationMs;
        }
      }
      return;
    }

    if (type === 'test:pass') {
      const idx = findAtNesting(nesting);
      const entry = idx !== -1 ? activeStack.splice(idx, 1)[0] : null;
      if (ev.skip || ev.todo) return;
      if (nesting === 0 && isFileLevelEventName(ev.name, absFile, file)) return;

      const dur = typeof ev.durationMs === 'number' ? ev.durationMs : entry?.durationMs ?? 0;
      const rawNamePath =
        entry?.namePath ??
        (nesting > 0
          ? [...activeStack.slice(0, nesting).map((e) => e.name), ev.name ?? '<unknown>']
          : ev.name
            ? [ev.name]
            : ['<unknown>']);

      if (ev.detailsType === 'suite') {
        executedSuites.push({
          namePath: rawNamePath,
          nesting,
          durationMs: dur,
          childCaseMs: entry?.childCaseMs ?? 0,
        });
        return;
      }

      if (!entry?.hasChildCase) {
        for (const ancestor of activeStack) {
          ancestor.hasChildCase = true;
          ancestor.childCaseMs += dur;
        }
        executedCases.push({
          file,
          namePath: rawNamePath,
          occurrenceOrdinal: mapRetryOrdinal(rawNamePath, entry?.occurrenceOrdinal ?? 1),
          status: 'passed',
          durationMs: Math.round(dur),
        });
      }
      return;
    }

    if (type === 'test:fail') {
      const idx = findAtNesting(nesting);
      const entry = idx !== -1 ? activeStack.splice(idx, 1)[0] : null;

      if (ev.skip || ev.todo) return;
      if (ev.failureType === 'cancelledByParent') return;

      if (nesting === 0 && isFileLevelEventName(ev.name, absFile, file)) {
        topLevelErrorMessage = ev.errorMessage ?? topLevelErrorMessage;
        return;
      }

      const dur = typeof ev.durationMs === 'number' ? ev.durationMs : entry?.durationMs ?? 0;
      const rawNamePath =
        entry?.namePath ??
        (nesting > 0
          ? [...activeStack.slice(0, nesting).map((e) => e.name), ev.name ?? '<unknown>']
          : ev.name
            ? [ev.name]
            : ['<unknown>']);

      if (ev.detailsType === 'suite') {
        executedSuites.push({
          namePath: rawNamePath,
          nesting,
          durationMs: dur,
          childCaseMs: entry?.childCaseMs ?? 0,
        });
      }

      for (const ancestor of activeStack) {
        ancestor.hasFailedChild = true;
      }

      const isParentRollup =
        ev.failureType !== 'hookFailed' &&
        (Boolean(entry?.hasFailedChild) ||
          ev.failureType === 'subtestFailed' ||
          ev.failureType === 'subtestsFailed');
      if (isParentRollup) return;

      if (ev.detailsType !== 'suite' && !entry?.hasChildCase) {
        for (const ancestor of activeStack) {
          ancestor.hasChildCase = true;
          ancestor.childCaseMs += dur;
        }
      }

      const occ = mapRetryOrdinal(rawNamePath, entry?.occurrenceOrdinal ?? 1);
      const failStatus = ev.failureType === 'testTimeoutFailure' ? 'timeout' : 'failed';
      const failure = {
        scope: 'case',
        status: failStatus,
        file,
        namePath: rawNamePath,
        occurrenceOrdinal: occ,
        line: ev.line ?? entry?.line ?? null,
        column: ev.column ?? entry?.column ?? null,
        durationMs: typeof ev.durationMs === 'number' ? ev.durationMs : entry?.durationMs ?? null,
        errorMessage: ev.errorMessage ?? 'Test failed',
        recoveryScope: file,
      };
      if (ev.detailsType !== 'suite') {
        executedCases.push({
          file,
          namePath: rawNamePath,
          occurrenceOrdinal: occ,
          status: failStatus,
          durationMs: Math.round(dur),
        });
      }
      leafFailures.push(failure);
      if (onImmediateFailure) onImmediateFailure(failure);
    }
  }

  return {
    handleEvent,
    deepestActiveCase,
    getLeafFailures: () => leafFailures,
    getExecutedCases: () => executedCases,
    getExecutedSuites: () => executedSuites,
    getTopLevelErrorMessage: () => topLevelErrorMessage,
    hadActivity: () => sawActivity,
    resetActivity: () => {
      const had = sawActivity;
      sawActivity = false;
      return had;
    },
    mapRetryOrdinal,
  };
}

function createNdjsonTailReader(filePath) {
  let byteOffset = 0;
  let remainder = '';

  return {
    readNewLines() {
      let size;
      try {
        size = statSync(filePath).size;
      } catch {
        return [];
      }
      if (size <= byteOffset) return [];
      const toRead = size - byteOffset;
      const buf = Buffer.allocUnsafe(toRead);
      let fd;
      let bytesRead = 0;
      try {
        fd = openSync(filePath, 'r');
        bytesRead = readSync(fd, buf, 0, toRead, byteOffset);
      } catch {
        return [];
      } finally {
        if (fd !== undefined) {
          try {
            closeSync(fd);
          } catch {
            // Ignore
          }
        }
      }
      if (bytesRead <= 0) return [];
      byteOffset += bytesRead;
      const text = remainder + buf.toString('utf8', 0, bytesRead);
      const lines = text.split('\n');
      remainder = lines.pop() ?? '';
      return lines.filter(Boolean);
    },
  };
}

function emitImmediateFailure(stderr, failure) {
  if (failure.scope === 'case') {
    const dur = failure.durationMs !== null ? ` (${formatMs(failure.durationMs)})` : '';
    const loc = failure.line ? `:${failure.line}` : '';
    const tag = failure.status.toUpperCase();
    stderr.write(
      `    [${tag}] ${failure.file}${loc} > ${formatCaseLabel(failure.namePath, failure.occurrenceOrdinal)}${dur}: ${failure.errorMessage}\n`,
    );
  } else {
    const tag = failure.status.toUpperCase();
    stderr.write(
      `    [${tag}] ${failure.file} (recovery scope: ${failure.recoveryScope}): ${failure.errorMessage}\n`,
    );
  }
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*m/g;
const SPEC_CHROME_RE = /^(?:[✔✖▶ℹ⊘⚠◌−]\s|Promise resolution is still pending|test at )/;
const TAGGED_MILESTONE_RE = /^\[(?:milestone|stage|[^\]]+\b(?:stage|milestone))\]/i;
const MAX_MILESTONE_CHARS = 200;

function createMilestoneTracker() {
  const pending = { stdout: '', stderr: '' };
  let lastTaggedMilestone = null;
  let lastOutputLine = null;

  const consumeLine = (rawLine) => {
    const line = rawLine.replace(ANSI_ESCAPE_RE, '').trim();
    if (!line || SPEC_CHROME_RE.test(line)) return;
    if (TAGGED_MILESTONE_RE.test(line)) {
      lastTaggedMilestone = line;
    } else {
      lastOutputLine = line;
    }
  };

  return {
    write(streamName, chunk) {
      const text = pending[streamName] + chunk;
      const lines = text.split('\n');
      pending[streamName] = lines.pop() ?? '';
      for (const line of lines) {
        consumeLine(line);
      }
    },
    flush() {
      for (const streamName of ['stdout', 'stderr']) {
        if (pending[streamName].length > 0) {
          consumeLine(pending[streamName]);
          pending[streamName] = '';
        }
      }
    },
    getLastMilestone() {
      const chosen = lastTaggedMilestone ?? lastOutputLine;
      if (!chosen) return null;
      return chosen.length > MAX_MILESTONE_CHARS
        ? `${chosen.slice(0, MAX_MILESTONE_CHARS)}...`
        : chosen;
    },
  };
}

function spawnTrackedTestFile({
  repoRoot,
  task,
  passthroughArgs = [],
  stdout,
  stderr,
  hangTimeoutMs,
  hardTimeoutMs,
  cancelState,
  baseEnv = process.env,
  extraEnv = null,
  workerTmpBase = null,
}) {
  const file = task.file;
  const absFile = path.resolve(repoRoot, file);
  const prefixLabel = path.basename(file);
  const tmpBase = workerTmpBase ?? resolveWorkerTmpBase(baseEnv);
  let workerTmp;
  try {
    workerTmp = registerTempDir(mkdtempSync(path.join(tmpBase, 'gdw-')));
  } catch (err) {
    if (tmpBase !== os.tmpdir()) {
      try {
        workerTmp = registerTempDir(mkdtempSync(path.join(os.tmpdir(), 'gdw-')));
      } catch (fallbackErr) {
        return Promise.resolve({
          exitCode: 1,
          signal: null,
          durationMs: 0,
          output: `${fallbackErr?.message || String(fallbackErr)}\n`,
          terminateReason: null,
          failures: [{
            scope: 'file',
            status: 'crashed',
            file,
            namePath: null,
            occurrenceOrdinal: null,
            line: null,
            column: null,
            durationMs: 0,
            errorMessage: `Failed to create worker temp dir: ${fallbackErr?.message || String(fallbackErr)}`,
            recoveryScope: file,
          }],
          staleTargets: [],
        });
      }
    } else {
      return Promise.resolve({
        exitCode: 1,
        signal: null,
        durationMs: 0,
        output: `${err?.message || String(err)}\n`,
        terminateReason: null,
        failures: [{
          scope: 'file',
          status: 'crashed',
          file,
          namePath: null,
          occurrenceOrdinal: null,
          line: null,
          column: null,
          durationMs: 0,
          errorMessage: `Failed to create worker temp dir: ${err?.message || String(err)}`,
          recoveryScope: file,
        }],
        staleTargets: [],
      });
    }
  }
  const workerChildTmp = path.join(workerTmp, 't');
  const eventFile = path.join(workerTmp, 'events.ndjson');
  const matchReportFile = path.join(workerTmp, 'matches.json');
  const isCaseRetry = task.scope === 'case' && Array.isArray(task.targets) && task.targets.length > 0;

  try {
    mkdirSync(workerChildTmp, { recursive: true });
  } catch (err) {
    cleanupTempDir(workerTmp);
    return Promise.resolve({
      exitCode: 1,
      signal: null,
      durationMs: 0,
      output: `${err?.message || String(err)}\n`,
      terminateReason: null,
      failures: [{
        scope: 'file',
        status: 'crashed',
        file,
        namePath: null,
        occurrenceOrdinal: null,
        line: null,
        column: null,
        durationMs: 0,
        errorMessage: `Failed to create worker temp dir: ${err?.message || String(err)}`,
        recoveryScope: file,
      }],
      staleTargets: [],
    });
  }

  const nodeArgs = [];
  if (isCaseRetry) {
    nodeArgs.push('--import', CASE_FILTER_URL);
  }
  nodeArgs.push('--test');
  if (!hasTestIsolationFlag(passthroughArgs)) {
    nodeArgs.push('--test-isolation=none');
  }
  nodeArgs.push(
    '--test-reporter=spec',
    '--test-reporter-destination=stdout',
    `--test-reporter=${CASE_REPORTER_URL}`,
    '--test-reporter-destination=stdout',
    ...passthroughArgs,
    file,
  );

  const childEnv = {
    ...baseEnv,
    ...(extraEnv && typeof extraEnv === 'object' ? extraEnv : {}),
    GUTENDOCS_EVENT_FILE: eventFile,
    TMPDIR: workerChildTmp,
    TMP: workerChildTmp,
    TEMP: workerChildTmp,
  };
  delete childEnv.NODE_TEST_CONTEXT;
  if (isCaseRetry) {
    childEnv.GUTENDOCS_RETRY_FILTER = JSON.stringify({
      targets: task.targets.map((t) => ({
        caseId: t.caseId,
        namePath: t.namePath,
        occurrenceOrdinal: t.occurrenceOrdinal,
      })),
      matchReportFile,
    });
  } else {
    delete childEnv.GUTENDOCS_RETRY_FILTER;
  }

  return new Promise((resolve) => {
    const startMs = Date.now();
    const startPerf = performance.now();
    let lastActivityAt = startMs;
    let captured = '';
    let terminateReason = null;
    let terminatingPromise = null;
    let settled = false;

    const stdoutWriter = createPrefixedWriter(stdout, prefixLabel);
    const stderrWriter = createPrefixedWriter(stderr, prefixLabel);
    const milestoneTracker = createMilestoneTracker();
    const tailReader = createNdjsonTailReader(eventFile);
    const tracker = createEventTracker({
      file,
      absFile,
      retryTargets: isCaseRetry ? task.targets : null,
      onImmediateFailure: (failure) => emitImmediateFailure(stderr, failure),
    });

    const drainEvents = () => {
      const lines = tailReader.readNewLines();
      if (lines.length === 0) return;
      lastActivityAt = Date.now();
      for (const line of lines) {
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        tracker.handleEvent(ev);
      }
      if (tracker.hadActivity()) {
        tracker.resetActivity();
        lastActivityAt = Date.now();
      }
    };

    let child;
    try {
      child = spawn(process.execPath, nodeArgs, {
        cwd: repoRoot,
        env: childEnv,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      const msg = `${err?.message || String(err)}\n`;
      cleanupTempDir(workerTmp);
      resolve({
        exitCode: 1,
        signal: null,
        durationMs: Math.round(performance.now() - startPerf),
        output: msg,
        terminateReason: null,
        failures: [{
          scope: 'file',
          status: 'crashed',
          file,
          namePath: null,
          occurrenceOrdinal: null,
          line: null,
          column: null,
          durationMs: Math.round(performance.now() - startPerf),
          errorMessage: msg.trim(),
          recoveryScope: file,
        }],
        staleTargets: [],
      });
      return;
    }

    const triggerKill = (reason) => {
      if (terminateReason === null) {
        milestoneTracker.flush();
        terminateReason = reason;
      }
      if (!terminatingPromise && child.pid) {
        terminatingPromise = killProcessGroup(child.pid, KILL_GRACE_MS);
      }
      return terminatingPromise;
    };

    const activeEntry = {
      file,
      get pid() {
        return child.pid;
      },
      cancel: () => triggerKill('CANCELLED'),
    };
    if (cancelState) cancelState.active.add(activeEntry);

    const watchdog = setInterval(() => {
      drainEvents();
      if (terminateReason !== null) return;
      const now = Date.now();
      if (cancelState?.cancelled) {
        triggerKill('CANCELLED');
        return;
      }
      if (hardTimeoutMs && now - startMs >= hardTimeoutMs) {
        triggerKill('TIMEOUT');
        return;
      }
      if (hangTimeoutMs && now - lastActivityAt >= hangTimeoutMs) {
        triggerKill('HANG');
      }
    }, WATCHDOG_INTERVAL_MS);
    if (typeof watchdog.unref === 'function') watchdog.unref();

    const handleChunk = (streamName, writer, chunk) => {
      const text = chunk.toString('utf8');
      lastActivityAt = Date.now();
      captured = appendCaptureTail(captured, text);
      if (terminateReason === null) {
        milestoneTracker.write(streamName, text);
      }
      writer.write(text);
    };

    child.stdout.on('data', (chunk) => handleChunk('stdout', stdoutWriter, chunk));
    child.stderr.on('data', (chunk) => handleChunk('stderr', stderrWriter, chunk));

    const finish = async (code, signal, spawnErr = null) => {
      if (settled) return;
      settled = true;
      clearInterval(watchdog);
      if (cancelState) cancelState.active.delete(activeEntry);

      if (spawnErr) {
        const msg = `${spawnErr?.message || String(spawnErr)}\n`;
        captured = appendCaptureTail(captured, msg);
        stderrWriter.write(msg);
      }
      if (terminatingPromise) {
        await terminatingPromise;
      }
      drainEvents();
      milestoneTracker.flush();
      stdoutWriter.flush();
      stderrWriter.flush();

      const durationMs = Math.round(performance.now() - startPerf);
      let exitCode = code ?? (signal ? 1 : 0);
      const failures = [...tracker.getLeafFailures()];
      const executedCases = [...tracker.getExecutedCases()];
      const executedSuites = tracker.getExecutedSuites();
      const staleTargets = [];

      if (terminateReason === 'HANG' || terminateReason === 'TIMEOUT') {
        exitCode = 1;
        const activeCase = tracker.deepestActiveCase();
        const status = terminateReason === 'HANG' ? 'hung' : 'timeout';
        const lastMilestone = milestoneTracker.getLastMilestone();
        const milestoneSuffix = lastMilestone ? ` (last milestone: ${lastMilestone})` : '';
        const reasonMsg =
          (terminateReason === 'HANG'
            ? `No stdout/stderr/event activity for ${hangTimeoutMs}ms (process group killed)`
            : `Exceeded hard wall-clock cap of ${hardTimeoutMs}ms (process group killed)`) +
          milestoneSuffix;
        const rec = activeCase
          ? {
              scope: 'case',
              status,
              file,
              namePath: activeCase.namePath,
              occurrenceOrdinal: tracker.mapRetryOrdinal(
                activeCase.namePath,
                activeCase.occurrenceOrdinal,
              ),
              line: activeCase.line ?? null,
              column: activeCase.column ?? null,
              durationMs,
              lastMilestone,
              errorMessage: reasonMsg,
              recoveryScope: file,
            }
          : {
              scope: 'file',
              status,
              file,
              namePath: null,
              occurrenceOrdinal: null,
              line: null,
              column: null,
              durationMs,
              lastMilestone,
              errorMessage: reasonMsg,
              recoveryScope: file,
            };
        if (activeCase) {
          executedCases.push({
            file,
            namePath: rec.namePath,
            occurrenceOrdinal: rec.occurrenceOrdinal,
            status,
            durationMs,
          });
        }
        failures.push(rec);
        emitImmediateFailure(stderr, rec);
      } else if (terminateReason === 'CANCELLED') {
        exitCode = exitCode || 130;
      } else {
        // Check retry match completeness before treating exit 0 as pass.
        if (isCaseRetry) {
          let matchedIds = [];
          try {
            if (existsSync(matchReportFile)) {
              const parsed = JSON.parse(readFileSync(matchReportFile, 'utf8'));
              if (Array.isArray(parsed?.matchedCaseIds)) {
                matchedIds = parsed.matchedCaseIds;
              }
            }
          } catch {
            matchedIds = [];
          }
          const matchedSet = new Set(matchedIds);
          for (const target of task.targets) {
            if (!matchedSet.has(target.caseId)) {
              const stale = {
                scope: 'stale',
                status: 'stale',
                file,
                originalCaseId: target.caseId,
                namePath: target.namePath ?? null,
                occurrenceOrdinal: target.occurrenceOrdinal ?? null,
                line: target.line ?? null,
                column: target.column ?? null,
                durationMs,
                errorMessage: `Stale or missing retry target: case '${target.caseId}' (${formatCaseLabel(target.namePath, target.occurrenceOrdinal)}) did not match any test in ${file}`,
                recoveryScope: file,
              };
              staleTargets.push(stale);
              failures.push(stale);
              emitImmediateFailure(stderr, stale);
              exitCode = exitCode || 1;
            }
          }
        }

        // Crash / non-zero exit with no identified leaf failure -> record smallest safe scope (this file).
        if (exitCode !== 0 && failures.length === 0) {
          const activeCase = tracker.deepestActiveCase();
          const topMsg = tracker.getTopLevelErrorMessage();
          const crashDetail =
            signal === 'SIGKILL'
              ? 'Worker killed by SIGKILL (possible Linux OOM killer)'
              : topMsg || (signal ? `Worker exited on signal ${signal}` : `Worker exited with code ${exitCode} before a test case failed`);
          const rec = activeCase && signal === 'SIGKILL'
            ? {
                scope: 'case',
                status: 'crashed',
                file,
                namePath: activeCase.namePath,
                occurrenceOrdinal: tracker.mapRetryOrdinal(
                  activeCase.namePath,
                  activeCase.occurrenceOrdinal,
                ),
                line: activeCase.line ?? null,
                column: activeCase.column ?? null,
                durationMs,
                errorMessage: crashDetail,
                recoveryScope: file,
              }
            : {
                scope: 'file',
                status: 'crashed',
                file,
                namePath: null,
                occurrenceOrdinal: null,
                line: null,
                column: null,
                durationMs,
                errorMessage: crashDetail,
                recoveryScope: file,
              };
          failures.push(rec);
          emitImmediateFailure(stderr, rec);
        }
      }

      cleanupTempDir(workerTmp);

      const caseDurationMs = Math.round(
        executedCases.reduce((sum, c) => sum + (c.durationMs ?? 0), 0),
      );
      const sharedSetupTeardownMs = Math.max(0, durationMs - caseDurationMs);
      const suiteHookMs = Math.round(
        executedSuites
          .filter((s) => s.nesting === 0)
          .reduce((sum, s) => sum + Math.max(0, (s.durationMs ?? 0) - s.childCaseMs), 0),
      );

      resolve({
        exitCode,
        signal: signal ?? null,
        durationMs,
        caseDurationMs,
        sharedSetupTeardownMs,
        suiteHookMs,
        cases: executedCases,
        output: captured,
        terminateReason,
        failures,
        staleTargets,
      });
    };

    child.on('error', (err) => {
      finish(1, null, err);
    });
    child.on('close', (code, signal) => {
      finish(code, signal, null);
    });
  });
}

async function executeTaskRecord({
  repoRoot,
  task,
  idx,
  total,
  tierLabel,
  passthroughArgs,
  stdout,
  stderr,
  hangTimeoutMs,
  hardTimeoutMs,
  cancelState,
  baseEnv = process.env,
  extraEnv = null,
  getExtraEnv = null,
  workerTmpBase = null,
  runOne = null,
  maxRetries = 0,
}) {
  const file = task.file;
  const retryNote =
    task.scope === 'case' && task.targets?.length
      ? ' [retry ' + task.targets.map((t) => t.caseId).join(',') + ']'
      : '';
  stdout.write('    [' + tierLabel + ' ' + (idx + 1) + '/' + total + '] start ' + file + retryNote + '\n');
  let resolvedExtraEnv = extraEnv;
  if (typeof getExtraEnv === 'function') {
    resolvedExtraEnv = await getExtraEnv(task);
  }
  if (cancelState?.cancelled) {
    stdout.write('    [' + tierLabel + ' ' + (idx + 1) + '/' + total + '] CANCELLED ' + file + ' (0ms)\n');
    return {
      file, order: idx + 1, durationMs: 0, caseDurationMs: 0, sharedSetupTeardownMs: 0, suiteHookMs: 0,
      cases: [], exitCode: 130, signal: null, terminateReason: 'CANCELLED', passed: false, failures: [], flaky: [], retryAttempts: 0, output: '',
    };
  }
  const runAttempt = async (attemptTask) => {
    try {
      return runOne
        ? await runOne(repoRoot, [...passthroughArgs, file], { stdout, stderr, prefixLabel: path.basename(file), task: attemptTask, extraEnv: resolvedExtraEnv })
        : await spawnTrackedTestFile({ repoRoot, task: attemptTask, passthroughArgs, stdout, stderr, hangTimeoutMs, hardTimeoutMs, cancelState, baseEnv, extraEnv: resolvedExtraEnv, workerTmpBase });
    } catch (err) {
      const msg = err?.message || String(err);
      const failure = { scope: 'file', status: 'crashed', file, namePath: null, occurrenceOrdinal: null, line: null, column: null, durationMs: 0, errorMessage: msg, recoveryScope: file };
      emitImmediateFailure(stderr, failure);
      return { exitCode: 1, signal: null, durationMs: 0, output: msg + '\n', terminateReason: null, failures: [failure] };
    }
  };
  let res = await runAttempt(task);
  let failures = Array.isArray(res.failures) ? res.failures : [];
  let passed = res.exitCode === 0 && res.terminateReason !== 'CANCELLED' && failures.length === 0;
  let totalDurationMs = res.durationMs ?? 0;
  let totalCaseDurationMs = res.caseDurationMs ?? 0;
  let totalSharedSetupTeardownMs = res.sharedSetupTeardownMs ?? Math.max(0, (res.durationMs ?? 0) - (res.caseDurationMs ?? 0));
  let totalSuiteHookMs = res.suiteHookMs ?? 0;
  let mergedCases = Array.isArray(res.cases) ? [...res.cases] : [];
  let combinedOutput = res.output ?? '';
  let flaky = [];
  let retryAttempts = 0;
  let hadNonTimeoutFailure = !passed && !isTimeoutFailureList(failures, res.terminateReason);
  if (!passed && res.terminateReason !== 'CANCELLED' && !cancelState?.cancelled && maxRetries > 0) {
    const firstFailures = failures.length > 0 ? failures : [{
      scope: 'file', status: res.terminateReason === 'HANG' ? 'hung' : res.terminateReason === 'TIMEOUT' ? 'timeout' : 'failed',
      file, namePath: null, occurrenceOrdinal: null, line: null, column: null, durationMs: res.durationMs ?? 0,
      errorMessage: 'Exited with code ' + res.exitCode + (res.signal ? ', signal ' + res.signal : ''), recoveryScope: file,
    }];
    for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
      if (cancelState?.cancelled) break;
      retryAttempts = attempt;
      const canRetryCases = res.terminateReason === null && failures.length > 0 && failures.every((f) => f.scope === 'case' && Array.isArray(f.namePath) && f.namePath.length > 0);
      const retryTask = canRetryCases ? { scope: 'case', file, targets: failures.map((f, i) => ({ caseId: 'auto-r' + attempt + '-' + (i + 1), namePath: f.namePath, occurrenceOrdinal: f.occurrenceOrdinal ?? 1, line: f.line ?? null })) } : task;
      const scopeDesc = canRetryCases ? (retryTask.targets.length + ' failed case(s)') : 'full file';
      stdout.write('    [' + tierLabel + ' ' + (idx + 1) + '/' + total + '] RETRY ' + attempt + '/' + maxRetries + ' ' + file + ' (' + scopeDesc + ')\n');
      const retryRes = await runAttempt(retryTask);
      const retryFailures = Array.isArray(retryRes.failures) ? retryRes.failures : [];
      const retryPassed = retryRes.exitCode === 0 && retryRes.terminateReason !== 'CANCELLED' && retryFailures.length === 0;
      totalDurationMs += retryRes.durationMs ?? 0;
      totalCaseDurationMs += retryRes.caseDurationMs ?? 0;
      totalSharedSetupTeardownMs += retryRes.sharedSetupTeardownMs ?? Math.max(0, (retryRes.durationMs ?? 0) - (retryRes.caseDurationMs ?? 0));
      totalSuiteHookMs += retryRes.suiteHookMs ?? 0;
      if (retryRes.output) combinedOutput = combinedOutput ? (combinedOutput + '\n' + retryRes.output) : retryRes.output;
      if (Array.isArray(retryRes.cases) && retryRes.cases.length > 0) mergedCases = [...mergedCases, ...retryRes.cases];
      res = retryRes; failures = retryFailures; passed = retryPassed;
      if (!passed && !isTimeoutFailureList(failures, res.terminateReason)) {
        hadNonTimeoutFailure = true;
      }
      if (retryRes.terminateReason === 'CANCELLED') break;
      if (passed) {
        flaky = firstFailures.map((f) => ({
          scope: f.scope, file: f.file, namePath: f.namePath ?? null, occurrenceOrdinal: f.occurrenceOrdinal ?? null, line: f.line ?? null,
          firstStatus: f.status ?? 'failed', firstErrorMessage: f.errorMessage ?? 'Test failed', retryAttempt: attempt, retryDurationMs: retryRes.durationMs ?? 0,
        }));
        break;
      }
    }
  }
  const record = {
    file, order: idx + 1, durationMs: totalDurationMs, caseDurationMs: totalCaseDurationMs, sharedSetupTeardownMs: totalSharedSetupTeardownMs, suiteHookMs: totalSuiteHookMs,
    cases: mergedCases, exitCode: passed ? 0 : res.exitCode, signal: passed ? null : (res.signal ?? null), terminateReason: passed ? null : (res.terminateReason ?? null),
    passed, hadNonTimeoutFailure: passed ? false : hadNonTimeoutFailure, failures: passed ? [] : failures, flaky, retryAttempts, output: combinedOutput,
  };
  if (record.terminateReason === 'CANCELLED') {
    stdout.write('    [' + tierLabel + ' ' + (idx + 1) + '/' + total + '] CANCELLED ' + file + ' (' + formatMs(record.durationMs) + ')\n');
  } else if (record.passed && flaky.length > 0) {
    stdout.write('    [' + tierLabel + ' ' + (idx + 1) + '/' + total + '] FLAKY (passed on retry ' + retryAttempts + '/' + maxRetries + ') ' + file + ' (' + formatMs(record.durationMs) + ')\n');
  } else {
    const retrySuffix = !record.passed && retryAttempts > 0 ? (' after ' + retryAttempts + ' retry') : '';
    const statusLabel = record.passed
      ? 'PASS'
      : record.terminateReason === 'HANG'
        ? 'HANG (killed after ' + hangTimeoutMs + 'ms' + retrySuffix + ')'
        : record.terminateReason === 'TIMEOUT'
          ? 'TIMEOUT (killed after ' + hardTimeoutMs + 'ms' + retrySuffix + ')'
          : 'FAIL (' + (record.signal ? ('exit ' + record.exitCode + ', signal ' + record.signal) : ('exit ' + record.exitCode)) + retrySuffix + ')';
    stdout.write('    [' + tierLabel + ' ' + (idx + 1) + '/' + total + '] ' + statusLabel + ' ' + file + ' (' + formatMs(record.durationMs) + ')\n');
  }
  return record;
}

function summarizeTierPoolResults(results, durationMs, cancelledFiles, unrunFiles) {
  results.sort((a, b) => a.order - b.order);
  const failed = results.filter((r) => !r.passed && r.terminateReason !== 'CANCELLED');
  return {
    durationMs,
    results,
    failed,
    failures: results.flatMap((r) => r.failures),
    flaky: results.flatMap((r) => r.flaky || []),
    cancelledFiles,
    unrunFiles,
    combinedOutput: results.map((r) => r.output).join('\n'),
    failedDiagnosticOutput: failed
      .map((r) => {
        const errMsgs = (r.failures || []).map((f) => f.errorMessage).filter(Boolean).join('\n');
        return `${r.output || ''}\n${errMsgs}`;
      })
      .join('\n'),
  };
}

/**
 * Run a list of per-file tasks through an async worker pool preserving exact input order
 * (Tier 1 sorted, Tier 2/3 LPT order). Supports cancellation, hang/hard timeouts, and live reporting.
 */
export async function runFilePool({
  repoRoot,
  tasks,
  tierLabel,
  concurrency,
  passthroughArgs = [],
  stdout = process.stdout,
  stderr = process.stderr,
  hangTimeoutMs,
  hardTimeoutMs,
  failFast = false,
  cancelState = null,
  baseEnv = process.env,
  extraEnv = null,
  getExtraEnv = null,
  workerTmpBase = null,
  runOne = null,
  maxRetries = 0,
}) {
  const start = performance.now();
  const results = [];
  const unrunFiles = [];
  const cancelledFiles = [];
  let nextIdx = 0;
  let stopDispatching = false;

  const workerCount = Math.min(Math.max(1, concurrency), tasks.length);
  const worker = async () => {
    while (true) {
      if (stopDispatching || cancelState?.cancelled) break;
      const idx = nextIdx++;
      if (idx >= tasks.length) break;
      const record = await executeTaskRecord({
        repoRoot,
        task: tasks[idx],
        idx,
        total: tasks.length,
        tierLabel,
        passthroughArgs,
        stdout,
        stderr,
        hangTimeoutMs,
        hardTimeoutMs,
        cancelState,
        baseEnv,
        extraEnv,
        getExtraEnv,
        workerTmpBase,
        runOne,
        maxRetries,
      });
      results.push(record);
      if (record.terminateReason === 'CANCELLED') {
        cancelledFiles.push(record.file);
      } else if (!record.passed && failFast) {
        stopDispatching = true;
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  for (let i = nextIdx; i < tasks.length; i += 1) {
    unrunFiles.push(tasks[i].file);
  }

  return summarizeTierPoolResults(
    results,
    Math.round(performance.now() - start),
    cancelledFiles,
    unrunFiles,
  );
}

/**
 * Dispatch Tier 1, Tier 2, and Tier 3 tasks across one shared token-budgeted slot pool.
 * Drains Tier 1 first while immediately overlapping Tier 2 and Tier 3 into free slots
 * during Tier 1's tail. Keeps `tier2Active + tier3Active <= heavyConcurrency` and respects
 * per-tier caps. Interleaves Tier 2 and Tier 3 LPT queues evenly when tied.
 */
export async function runOverlappingTiers({
  repoRoot,
  tier1Tasks = [],
  tier2Tasks = [],
  tier3Tasks = [],
  tier1Concurrency,
  tier2Concurrency,
  tier3Concurrency,
  heavyConcurrency,
  tier1Hang,
  tier1Hard,
  tier2Hang,
  tier2Hard,
  tier3Hang,
  tier3Hard,
  passthroughArgs = [],
  stdout = process.stdout,
  stderr = process.stderr,
  cancelState = null,
  baseEnv = process.env,
  getTierExtraEnv = null,
  workerTmpBase = null,
  runOne = null,
  maxRetries = 0,
}) {
  const mkState = (name, displayName, tasks, hangTimeoutMs, hardTimeoutMs, startBanner) => ({
    name,
    displayName,
    tasks,
    hangTimeoutMs,
    hardTimeoutMs,
    startBanner,
    nextIdx: 0,
    active: 0,
    finishedCount: 0,
    firstStartPerf: null,
    lastEndPerf: null,
    announcedStart: false,
    announcedFinish: false,
    results: [],
    cancelledFiles: [],
  });

  const tier1 = mkState(
    'tier1',
    'Tier 1',
    tier1Tasks,
    tier1Hang,
    tier1Hard,
    `==> Running Tier 1 (${tier1Tasks.length} file(s), concurrency=${tier1Concurrency}, hang=${tier1Hang}ms, hard=${tier1Hard}ms)`,
  );
  const tier2 = mkState(
    'tier2',
    'Tier 2',
    tier2Tasks,
    tier2Hang,
    tier2Hard,
    `==> Running Tier 2 in LPT order (${tier2Tasks.length} file(s), concurrency=${tier2Concurrency}, heavyCap=${heavyConcurrency}, hang=${tier2Hang}ms, hard=${tier2Hard}ms)`,
  );
  const tier3 = mkState(
    'tier3',
    'Tier 3',
    tier3Tasks,
    tier3Hang,
    tier3Hard,
    `==> Running Tier 3 in LPT order (${tier3Tasks.length} file(s), concurrency=${tier3Concurrency}, heavyCap=${heavyConcurrency}, hang=${tier3Hang}ms, hard=${tier3Hard}ms)`,
  );

  const tierMap = { tier1, tier2, tier3 };
  const totalSlots = Math.max(1, Math.max(tier1Concurrency, heavyConcurrency));
  let activeTotal = 0;
  let inFlightCount = 0;
  let nextHeavyTieBreak = 'tier3';

  const pickNextTier = () => {
    if (cancelState?.cancelled || activeTotal >= totalSlots) return null;
    if (tier1.nextIdx < tier1.tasks.length && tier1.active < tier1Concurrency) {
      return tier1;
    }
    if (tier2.active + tier3.active >= heavyConcurrency) return null;
    const canT2 = tier2.nextIdx < tier2.tasks.length && tier2.active < tier2Concurrency;
    const canT3 = tier3.nextIdx < tier3.tasks.length && tier3.active < tier3Concurrency;
    if (!canT2 && !canT3) return null;
    if (canT2 && !canT3) return tier2;
    if (canT3 && !canT2) return tier3;
    if (tier3.active < tier2.active) return tier3;
    if (tier2.active < tier3.active) return tier2;
    const chosen = tierMap[nextHeavyTieBreak];
    nextHeavyTieBreak = nextHeavyTieBreak === 'tier3' ? 'tier2' : 'tier3';
    return chosen;
  };

  await new Promise((resolve) => {
    const pump = () => {
      while (true) {
        const tier = pickNextTier();
        if (!tier) break;
        const idx = tier.nextIdx++;
        const task = tier.tasks[idx];
        if (!tier.announcedStart) {
          tier.announcedStart = true;
          stdout.write(`${tier.startBanner}\n`);
        }
        if (tier.firstStartPerf === null) {
          tier.firstStartPerf = performance.now();
        }
        tier.active += 1;
        activeTotal += 1;
        inFlightCount += 1;

        void executeTaskRecord({
          repoRoot,
          task,
          idx,
          total: tier.tasks.length,
          tierLabel: tier.name,
          passthroughArgs,
          stdout,
          stderr,
          hangTimeoutMs: tier.hangTimeoutMs,
          hardTimeoutMs: tier.hardTimeoutMs,
          cancelState,
          baseEnv,
          getExtraEnv:
            typeof getTierExtraEnv === 'function' ? () => getTierExtraEnv(tier.name, task) : null,
          workerTmpBase,
          runOne,
          maxRetries,
        })
          .then((record) => {
            tier.results.push(record);
            if (record.terminateReason === 'CANCELLED') {
              tier.cancelledFiles.push(record.file);
            }
          })
          .finally(() => {
            tier.active -= 1;
            activeTotal -= 1;
            inFlightCount -= 1;
            tier.finishedCount += 1;
            tier.lastEndPerf = performance.now();
            if (tier.finishedCount === tier.tasks.length && !tier.announcedFinish) {
              tier.announcedFinish = true;
              const tierDur = Math.round(
                tier.lastEndPerf - (tier.firstStartPerf ?? tier.lastEndPerf),
              );
              const failCount = tier.results.filter(
                (r) => !r.passed && r.terminateReason !== 'CANCELLED',
              ).length;
              stdout.write(
                `==> ${tier.displayName} finished in ${formatMs(tierDur)} (${failCount} failed)\n`,
              );
            }
            pump();
          });
      }
      if (inFlightCount === 0) {
        resolve();
      }
    };
    pump();
  });

  const finalize = (tier) => {
    const unrunFiles = tier.tasks.slice(tier.nextIdx).map((t) => t.file);
    const durationMs =
      tier.results.length > 0 && tier.firstStartPerf !== null && tier.lastEndPerf !== null
        ? Math.round(tier.lastEndPerf - tier.firstStartPerf)
        : 0;
    return {
      ...summarizeTierPoolResults(tier.results, durationMs, tier.cancelledFiles, unrunFiles),
      skipped: tier.tasks.length === 0 || (tier.results.length === 0 && tier.cancelledFiles.length === 0),
    };
  };

  return {
    tier1: finalize(tier1),
    tier2: finalize(tier2),
    tier3: finalize(tier3),
  };
}

/**
 * Compatibility wrapper preserving the Tier 2 LPT pool API.
 */
export async function runTier2LptPool({
  repoRoot,
  files,
  concurrency,
  passthroughArgs = [],
  stdout = process.stdout,
  stderr = process.stderr,
  hangTimeoutMs = DEFAULT_TIER2_HANG_TIMEOUT_MS,
  hardTimeoutMs = DEFAULT_TIER2_HARD_TIMEOUT_MS,
  runOne = null,
}) {
  return runFilePool({
    repoRoot,
    tasks: files.map((file) => ({ file, scope: 'full', targets: [] })),
    tierLabel: 'tier2',
    concurrency,
    passthroughArgs,
    stdout,
    stderr,
    hangTimeoutMs,
    hardTimeoutMs,
    runOne,
  });
}

function writeTimingReport(timingPath, report) {
  const absPath = path.resolve(timingPath);
  mkdirSync(path.dirname(absPath), { recursive: true });
  writeFileSync(absPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
}

function printEndSummary({
  stdout,
  repoRoot,
  runId,
  retryOf,
  isFocused,
  status,
  failures,
  flaky = [],
  slowCases,
  slowCaseMs,
  timingBreakdown,
  allCases,
  cancelledFiles,
  unrunFiles,
  timing,
}) {
  const lines = [];
  const retryTag = retryOf ? `, retryOf=${retryOf}` : '';
  const flakyTag = flaky.length > 0 ? ', flaky=' + flaky.length : '';
  lines.push(
    `==> Test summary (runId=${runId}${retryTag}, status=${status}${flakyTag}): total=${formatMs(timing.totalDurationMs)}, tier1=${formatMs(timing.tier1.durationMs)}, tier2=${formatMs(timing.tier2.durationMs)}, tier3=${formatMs(timing.tier3.durationMs)}, exit=${timing.exitCode}`,
  );

  if (isFocused) {
    const hookPart = timingBreakdown.suiteHookMs > 0 ? ` (suite hooks: ${formatMs(timingBreakdown.suiteHookMs)})` : '';
    lines.push(
      `==> Focused timing: shared setup/teardown=${formatMs(timingBreakdown.sharedSetupTeardownMs)}${hookPart}, individual cases=${formatMs(timingBreakdown.caseDurationMs)}, total ${retryOf ? 'retry' : 'focused'} elapsed=${formatMs(timingBreakdown.totalDurationMs)}`,
    );
    for (const c of allCases) {
      lines.push(
        `    case [${c.status}] ${c.file} > ${formatCaseLabel(c.namePath, c.occurrenceOrdinal)} (${formatMs(c.durationMs)})`,
      );
    }
  } else if (allCases.length > 0 || timingBreakdown.sharedSetupTeardownMs > 0) {
    const hookPart = timingBreakdown.suiteHookMs > 0 ? ` (suite hooks: ${formatMs(timingBreakdown.suiteHookMs)})` : '';
    lines.push(
      `==> Timing breakdown: total=${formatMs(timingBreakdown.totalDurationMs)}, individual cases=${formatMs(timingBreakdown.caseDurationMs)}, shared setup/teardown=${formatMs(timingBreakdown.sharedSetupTeardownMs)}${hookPart}`,
    );
  }

  if (slowCases.length > 0) {
    lines.push(
      `==> Slow individual cases over ${formatMs(slowCaseMs)} review threshold (review signal only; never fails or kills a passing case):`,
    );
    for (const sc of slowCases) {
      lines.push(
        `    ${sc.file} > ${formatCaseLabel(sc.namePath, sc.occurrenceOrdinal)} (${formatMs(sc.durationMs)}, ${sc.status})`,
      );
    }
  }

  if (flaky.length > 0) {
    lines.push('==> Flaky tests (passed on retry, ' + flaky.length + '):');
    for (const item of flaky) {
      if (item.scope === 'case') {
        const loc = item.line ? ':' + item.line : '';
        lines.push('    [FLAKY] ' + item.file + loc + ' > ' + formatCaseLabel(item.namePath, item.occurrenceOrdinal) + ' (passed on retry ' + item.retryAttempt + '; first failure: ' + item.firstErrorMessage + ')');
      } else {
        lines.push('    [FLAKY] ' + item.file + ' (passed on retry ' + item.retryAttempt + '; first failure: ' + item.firstErrorMessage + ')');
      }
    }
  }

  if (failures.length > 0) {
    lines.push(`==> Failures and timeouts (${failures.length}):`);
    for (const f of failures) {
      const dur = typeof f.durationMs === 'number' ? ` (${formatMs(f.durationMs)})` : '';
      if (f.scope === 'case') {
        const loc = f.line ? `:${f.line}` : '';
        lines.push(
          `    ${f.caseId} [${f.status}] ${f.file}${loc} > ${formatCaseLabel(f.namePath, f.occurrenceOrdinal)}${dur}: ${f.errorMessage}`,
        );
        lines.push(`       retry: ${formatRetryCaseCommand(repoRoot, runId, f.caseId)}`);
      } else if (f.scope === 'stale') {
        lines.push(`    ${f.caseId} [stale] ${f.file}${dur}: ${f.errorMessage}`);
      } else {
        lines.push(
          `    ${f.caseId} [${f.status}] ${f.file}${dur}: ${f.errorMessage} (smallest safe recovery scope: ${f.recoveryScope})`,
        );
        lines.push(`       retry: ${formatRetryCaseCommand(repoRoot, runId, f.caseId)}`);
      }
    }
    const retryable = failures.filter((f) => f.scope !== 'stale');
    if (retryable.length > 0) {
      lines.push(`    retry all failures: ${formatRetryFailedCommand(repoRoot, runId)}`);
    }
  }

  if (cancelledFiles.length > 0) {
    lines.push(`==> Cancelled active files (${cancelledFiles.length}): ${cancelledFiles.join(', ')}`);
  }
  if (unrunFiles.length > 0) {
    lines.push(`==> Unrun pending files (${unrunFiles.length}): ${unrunFiles.join(', ')}`);
  }

  stdout.write(`${lines.join('\n')}\n`);
}

export async function runTestsCli(
  argv = process.argv.slice(2),
  { stdout = process.stdout, stderr = process.stderr, env = process.env } = {},
) {
  let opts;
  try {
    opts = parseRunnerArgs(argv, env);
  } catch (err) {
    stderr.write(`run-tests: ${err?.message || String(err)}\n`);
    return 2;
  }

  if (opts.help) {
    stdout.write(USAGE);
    return 0;
  }

  const totalStart = performance.now();
  const runId = generateRunId();
  const isRetry = opts.mode === 'retry-run' || opts.mode === 'retry-failed';
  const isOnly = opts.mode === 'only';
  const isFocused = isRetry || isOnly;
  let retryOf = null;
  let tier1Tasks = [];
  let tier2Tasks = [];
  let tier3Tasks = [];
  let skippedCachedFiles = [];
  let planResolvedWpVersion = null;
  let selectionMeta = {
    mode: opts.mode,
    requestedMode: opts.mode,
    base: opts.base,
    extraBases: opts.extraBases,
    fallback: false,
    fallbackReason: null,
    escalated: false,
    changedCount: 0,
  };

  if (isOnly) {
    const classified = classifyTests(discoverTests(opts.repoRoot));
    const byFile = new Map();
    const targets = [];
    for (let i = 0; i < opts.onlySpecs.length; i += 1) {
      const spec = opts.onlySpecs[i];
      if (!existsSync(path.join(opts.repoRoot, spec.file))) {
        stderr.write(
          `run-tests: Stale or missing retry target: file '${spec.file}' no longer exists\n`,
        );
        return 1;
      }
      const entry = {
        caseId: `only${i + 1}`,
        scope: 'case',
        file: spec.file,
        namePath: spec.namePath,
        occurrenceOrdinal: spec.occurrenceOrdinal,
      };
      targets.push(entry);
      if (!byFile.has(spec.file)) byFile.set(spec.file, []);
      byFile.get(spec.file).push(entry);
    }
    for (const [file, entries] of byFile.entries()) {
      const task = { file, scope: 'case', targets: entries };
      if (classified.tier3Set?.has(file)) tier3Tasks.push(task);
      else if (classified.tier2Set.has(file)) tier2Tasks.push(task);
      else tier1Tasks.push(task);
    }
    stdout.write(
      `==> Focused run (--only, runId=${runId}, targets=${targets.length}, tier1=${tier1Tasks.length} file(s), tier2=${tier2Tasks.length} file(s), tier3=${tier3Tasks.length} file(s))\n`,
    );
    for (const entry of targets) {
      stdout.write(
        `    target ${entry.caseId}: ${entry.file} > ${formatCaseLabel(entry.namePath, entry.occurrenceOrdinal)}\n`,
      );
    }
  } else if (isRetry) {
    const sourceRunId = opts.retryFailed ?? opts.retryRun;
    let plan;
    try {
      plan = buildRetryPlan({
        repoRoot: opts.repoRoot,
        runId: sourceRunId,
        caseIds: opts.mode === 'retry-run' ? opts.caseIds : null,
        retryFailed: opts.mode === 'retry-failed',
      });
    } catch (err) {
      stderr.write(`run-tests: ${err?.message || String(err)}\n`);
      return 1;
    }
    retryOf = plan.runId;
    tier1Tasks = plan.tier1Tasks;
    tier2Tasks = plan.tier2Tasks;
    tier3Tasks = plan.tier3Tasks ?? [];
    stdout.write(
      `==> Focused retry (runId=${runId}, retryOf=${retryOf}, targets=${plan.chosen.length}, tier1=${tier1Tasks.length} file(s), tier2=${tier2Tasks.length} file(s), tier3=${tier3Tasks.length} file(s))\n`,
    );
    for (const entry of plan.chosen) {
      if (entry.scope === 'case') {
        stdout.write(
          `    target ${entry.caseId}: ${entry.file} > ${formatCaseLabel(entry.namePath, entry.occurrenceOrdinal)}\n`,
        );
      } else {
        stdout.write(
          `    target ${entry.caseId}: ${entry.file} (file-scope recovery; case could not be isolated before worker exit)\n`,
        );
      }
    }
  } else {
    let selection;
    let planSkipList = null;
    if (opts.planFile) {
      let plan;
      try {
        plan = JSON.parse(readFileSync(path.resolve(opts.planFile), 'utf8'));
      } catch (err) {
        stderr.write(`run-tests: could not read --plan-file '${opts.planFile}': ${err?.message || String(err)}\n`);
        return 2;
      }
      if (
        !plan ||
        typeof plan !== 'object' ||
        !plan.selection ||
        typeof plan.selection !== 'object' ||
        !Array.isArray(plan.selection.tier1) ||
        !Array.isArray(plan.selection.tier2)
      ) {
        stderr.write(`run-tests: --plan-file '${opts.planFile}' must contain a valid check-cache plan object\n`);
        return 2;
      }
      selection = plan.selection;
      if (plan.status === 'partial' && Array.isArray(plan.reusedFiles)) {
        planSkipList = plan.reusedFiles;
      }
      if (typeof plan.resolvedWpVersion === 'string' && plan.resolvedWpVersion) {
        planResolvedWpVersion = plan.resolvedWpVersion;
      }
    } else {
      selection = resolveSelection({
        repoRoot: opts.repoRoot,
        mode: opts.mode,
        base: opts.base,
        extraBases: opts.extraBases,
        explicitFiles: opts.explicitFiles,
      });
    }
    stdout.write(`${formatSelectionSummary(selection)}\n`);
    selectionMeta = {
      mode: selection.mode,
      requestedMode: selection.requestedMode,
      base: selection.base,
      extraBases: selection.extraBases,
      fallback: selection.fallback,
      fallbackReason: selection.fallbackReason,
      escalated: selection.escalated,
      changedCount: selection.changedFiles.length,
    };
    tier1Tasks = selection.tier1.map((file) => ({ file, scope: 'full', targets: [] }));
    tier2Tasks = selection.tier2.map((file) => ({ file, scope: 'full', targets: [] }));
    tier3Tasks = (selection.tier3 ?? []).map((file) => ({ file, scope: 'full', targets: [] }));
    let skipList = null;
    if (opts.skipFilesFile && !opts.explain) {
      try {
        skipList = JSON.parse(readFileSync(path.resolve(opts.skipFilesFile), 'utf8'));
      } catch (err) {
        stderr.write(`run-tests: could not read --skip-files-file '${opts.skipFilesFile}': ${err?.message || String(err)}\n`);
        return 2;
      }
      if (!Array.isArray(skipList) || skipList.some((f) => typeof f !== 'string' || !f)) {
        stderr.write(`run-tests: --skip-files-file '${opts.skipFilesFile}' must contain a JSON array of repo-relative file paths\n`);
        return 2;
      }
    } else if (planSkipList && !opts.explain) {
      skipList = planSkipList;
    }
    if (skipList) {
      const skipSet = new Set(skipList);
      const nextTier1 = tier1Tasks.filter((t) => !skipSet.has(t.file));
      const nextTier2 = tier2Tasks.filter((t) => !skipSet.has(t.file));
      const nextTier3 = tier3Tasks.filter((t) => !skipSet.has(t.file));
      skippedCachedFiles = [
        ...tier1Tasks.filter((t) => skipSet.has(t.file)).map((t) => t.file),
        ...tier2Tasks.filter((t) => skipSet.has(t.file)).map((t) => t.file),
        ...tier3Tasks.filter((t) => skipSet.has(t.file)).map((t) => t.file),
      ];
      tier1Tasks = nextTier1;
      tier2Tasks = nextTier2;
      tier3Tasks = nextTier3;
      stdout.write(
        `==> Skipping ${skippedCachedFiles.length} already-verified test file(s) from check cache (${tier1Tasks.length} Tier 1, ${tier2Tasks.length} Tier 2, ${tier3Tasks.length} Tier 3 remaining)\n`,
      );
    }
  }

  const timing = {
    runId,
    retryOf,
    mode: selectionMeta.mode,
    requestedMode: selectionMeta.requestedMode,
    explain: opts.explain,
    concurrency: opts.concurrency,
    tier1Concurrency: opts.tier1Concurrency,
    tier2Concurrency: opts.tier2Concurrency,
    tier3Concurrency: opts.tier3Concurrency,
    heavyConcurrency: opts.heavyConcurrency,
    base: selectionMeta.base,
    extraBases: selectionMeta.extraBases,
    fallback: selectionMeta.fallback,
    fallbackReason: selectionMeta.fallbackReason,
    escalated: selectionMeta.escalated,
    changedCount: selectionMeta.changedCount,
    tier1: {
      files: tier1Tasks.map((t) => t.file),
      durationMs: 0,
      exitCode: 0,
      signal: null,
      results: [],
      skipped: false,
    },
    tier2: {
      files: tier2Tasks.map((t) => t.file),
      durationMs: 0,
      exitCode: 0,
      signal: null,
      results: [],
      skipped: false,
    },
    tier3: {
      files: tier3Tasks.map((t) => t.file),
      durationMs: 0,
      exitCode: 0,
      signal: null,
      results: [],
      skipped: false,
    },
    failures: [],
    slowCaseThresholdMs: opts.slowCaseMs,
    slowCases: [],
    timingBreakdown: {
      totalDurationMs: 0,
      caseDurationMs: 0,
      sharedSetupTeardownMs: 0,
      suiteHookMs: 0,
    },
    cancelledFiles: [],
    unrunFiles: [],
    skippedCachedFiles,
    totalDurationMs: 0,
    resourceErrors: [],
    exitCode: 0,
  };

  if (opts.explain) {
    timing.tier1.skipped = true;
    timing.tier2.skipped = true;
    timing.tier3.skipped = true;
    timing.totalDurationMs = Math.round(performance.now() - totalStart);
    if (opts.timingJson) writeTimingReport(opts.timingJson, timing);
    return 0;
  }

  const workerTmpBase = resolveWorkerTmpBase(env);
  const sharedExtraEnv = {};
  if (
    planResolvedWpVersion &&
    !env?.GUTENDOCS_TEST_RESOLVED_LATEST_WP &&
    !env?.GUTENDOCS_SKIP_LIVE_PLAYGROUND
  ) {
    sharedExtraEnv.GUTENDOCS_TEST_RESOLVED_LATEST_WP = planResolvedWpVersion;
  }

  // Single-resolve latest WordPress version once per run when heavy Playground tiers need it.
  const needsWpResolve =
    [...tier2Tasks, ...tier3Tasks].some((t) => !NON_WP_BROWSER_FILES.has(t.file)) &&
    !env?.GUTENDOCS_TEST_RESOLVED_LATEST_WP &&
    !sharedExtraEnv.GUTENDOCS_TEST_RESOLVED_LATEST_WP &&
    !env?.GUTENDOCS_SKIP_LIVE_PLAYGROUND;
  if (needsWpResolve) {
    const wpVersionModulePath = path.join(opts.repoRoot, 'src', 'playground', 'wp-version.js');
    try {
      if (existsSync(wpVersionModulePath)) {
        const wpMod = await import(pathToFileURL(wpVersionModulePath).href);
        let resolvedWp = null;
        if (typeof wpMod.resolveWordPressVersion === 'function') {
          try {
            const info = await wpMod.resolveWordPressVersion('latest');
            resolvedWp = info?.resolved ?? null;
          } catch {
            resolvedWp =
              typeof wpMod.findAnyCachedWordPressVersion === 'function'
                ? (wpMod.findAnyCachedWordPressVersion() ?? null)
                : null;
          }
        }
        if (resolvedWp) {
          sharedExtraEnv.GUTENDOCS_TEST_RESOLVED_LATEST_WP = resolvedWp;
          stdout.write(`==> Resolved WordPress version once for test run: ${resolvedWp}\n`);
        }
      }
    } catch {
      // Minimal synthetic repos or unavailable module; leave individual tests to handle resolution.
    }
  }

  const cancelState = {
    cancelled: false,
    signal: null,
    active: new Set(),
  };

  const canUseSharedChrome =
    tier3Tasks.length >= 2 &&
    !env?.GUTENDOCS_SKIP_BROWSER_TESTS &&
    !env?.GUTENDOCS_SHARED_CHROME_WS;
  let sharedChrome = null;
  let sharedChromePromise = null;
  let sharedChromeClosed = false;

  const closeSharedChrome = async () => {
    if (sharedChromeClosed) return;
    sharedChromeClosed = true;
    const instance =
      sharedChrome ??
      (sharedChromePromise ? await sharedChromePromise.catch(() => null) : null);
    sharedChrome = null;
    if (instance && typeof instance.close === 'function') {
      await instance.close().catch(() => {});
    }
  };

  const ensureSharedChrome = async () => {
    if (!canUseSharedChrome || cancelState.cancelled || sharedChromeClosed) return null;
    if (!sharedChromePromise) {
      sharedChromePromise = (async () => {
        const cdpBrowserPath = path.join(opts.repoRoot, 'tests', 'helpers', 'cdp-browser.js');
        if (!existsSync(cdpBrowserPath)) return null;
        try {
          const cdpMod = await import(pathToFileURL(cdpBrowserPath).href);
          if (typeof cdpMod.launchChromium !== 'function') return null;
          if (cancelState.cancelled || sharedChromeClosed) return null;
          const launched = await cdpMod.launchChromium({ prefix: 'gd-shared-chrome-' });
          if (cancelState.cancelled || sharedChromeClosed) {
            await launched?.close?.().catch(() => {});
            return null;
          }
          sharedChrome = launched;
          stdout.write('==> Launched shared Chromium for Tier 3 browser tests\n');
          return launched;
        } catch (err) {
          stderr.write(
            `run-tests: warning: could not launch shared Chromium for Tier 3 (${err?.message || String(err)}); falling back to per-test browser launch\n`,
          );
          return null;
        }
      })();
    }
    return sharedChromePromise;
  };

  const getTierExtraEnv = async (tierName) => {
    if (tierName === 'tier3' && canUseSharedChrome) {
      const chrome = await ensureSharedChrome();
      if (chrome?.wsUrl) {
        return {
          ...sharedExtraEnv,
          GUTENDOCS_SHARED_CHROME_WS: chrome.wsUrl,
        };
      }
    }
    return sharedExtraEnv;
  };

  const onCancelSignal = (sig) => {
    if (cancelState.cancelled) return;
    cancelState.cancelled = true;
    cancelState.signal = sig;
    stderr.write(`\n==> Received ${sig}; cancelling active test workers and cleaning up child process groups...\n`);
    for (const active of cancelState.active) {
      active.cancel();
    }
    void closeSharedChrome();
  };
  process.on('SIGINT', onCancelSignal);
  process.on('SIGTERM', onCancelSignal);

  const tier1Hang = opts.hangTimeoutMs ?? DEFAULT_TIER1_HANG_TIMEOUT_MS;
  const tier1Hard = opts.hardTimeoutMs ?? DEFAULT_TIER1_HARD_TIMEOUT_MS;
  const tier2Hang = opts.hangTimeoutMs ?? DEFAULT_TIER2_HANG_TIMEOUT_MS;
  const tier2Hard = opts.hardTimeoutMs ?? DEFAULT_TIER2_HARD_TIMEOUT_MS;
  const tier3Hang = opts.hangTimeoutMs ?? DEFAULT_TIER3_HANG_TIMEOUT_MS;
  const tier3Hard = opts.hardTimeoutMs ?? DEFAULT_TIER3_HARD_TIMEOUT_MS;

  let combinedOutput = '';
  let failedDiagnosticOutput = '';
  const allFailures = [];
  const allFlaky = [];
  const cancelledFiles = [];
  const unrunFiles = [];
  let exitCode = 0;

  const recordTierOutcome = (tierKey, res) => {
    timing[tierKey].durationMs = res.durationMs;
    timing[tierKey].results = res.results.map(({ output, ...rest }) => rest);
    const firstFailed = res.failed[0] ?? null;
    timing[tierKey].exitCode = firstFailed ? (firstFailed.exitCode || 1) : 0;
    timing[tierKey].signal = firstFailed?.signal ?? null;
    timing[tierKey].skipped = Boolean(res.skipped);
    if (res.combinedOutput) {
      combinedOutput += combinedOutput ? `\n${res.combinedOutput}` : res.combinedOutput;
    }
    if (res.failedDiagnosticOutput) {
      failedDiagnosticOutput += `${res.failedDiagnosticOutput}\n`;
    }
    allFailures.push(...res.failures);
    if (Array.isArray(res.flaky)) allFlaky.push(...res.flaky);
    cancelledFiles.push(...res.cancelledFiles);
    unrunFiles.push(...res.unrunFiles);
    if (res.failed.length > 0 && exitCode === 0) {
      exitCode = firstFailed.exitCode || 1;
    }
  };

  try {
    if (opts.failFast) {
      // Strict sequential Tier 1 -> Tier 2 -> Tier 3 barrier when --fail-fast is requested.
      if (tier1Tasks.length > 0 && !cancelState.cancelled) {
        stdout.write(
          `==> Running Tier 1 (${tier1Tasks.length} file(s), concurrency=${opts.tier1Concurrency}, hang=${tier1Hang}ms, hard=${tier1Hard}ms)\n`,
        );
        const t1Res = await runFilePool({
          repoRoot: opts.repoRoot,
          tasks: tier1Tasks,
          tierLabel: 'tier1',
          concurrency: opts.tier1Concurrency,
          passthroughArgs: opts.passthroughArgs,
          stdout,
          stderr,
          hangTimeoutMs: tier1Hang,
          hardTimeoutMs: tier1Hard,
          failFast: true,
          cancelState,
          baseEnv: env,
          extraEnv: sharedExtraEnv,
          workerTmpBase,
          maxRetries: opts.maxRetries,
        });
        recordTierOutcome('tier1', { ...t1Res, skipped: false });
        stdout.write(
          `==> Tier 1 finished in ${formatMs(t1Res.durationMs)} (${t1Res.failed.length} failed)\n`,
        );
      } else {
        timing.tier1.skipped = true;
        if (cancelState.cancelled && tier1Tasks.length > 0) {
          unrunFiles.push(...tier1Tasks.map((t) => t.file));
        }
      }

      const skipTier2ForFailFast = exitCode !== 0;
      if (tier2Tasks.length > 0 && !cancelState.cancelled && !skipTier2ForFailFast) {
        const effT2Concurrency = Math.min(opts.tier2Concurrency, opts.heavyConcurrency);
        stdout.write(
          `==> Running Tier 2 in LPT order (${tier2Tasks.length} file(s), concurrency=${effT2Concurrency}, hang=${tier2Hang}ms, hard=${tier2Hard}ms)\n`,
        );
        const t2Res = await runFilePool({
          repoRoot: opts.repoRoot,
          tasks: tier2Tasks,
          tierLabel: 'tier2',
          concurrency: effT2Concurrency,
          passthroughArgs: opts.passthroughArgs,
          stdout,
          stderr,
          hangTimeoutMs: tier2Hang,
          hardTimeoutMs: tier2Hard,
          failFast: true,
          cancelState,
          baseEnv: env,
          extraEnv: sharedExtraEnv,
          workerTmpBase,
          maxRetries: opts.maxRetries,
        });
        recordTierOutcome('tier2', { ...t2Res, skipped: false });
        stdout.write(
          `==> Tier 2 finished in ${formatMs(t2Res.durationMs)} (${t2Res.failed.length} failed)\n`,
        );
      } else {
        timing.tier2.skipped = true;
        if (skipTier2ForFailFast && tier2Tasks.length > 0) {
          unrunFiles.push(...tier2Tasks.map((t) => t.file));
          stdout.write(
            `==> Skipping Tier 2 (${tier2Tasks.length} heavy file(s)) due to explicit --fail-fast\n`,
          );
        } else if (cancelState.cancelled && tier2Tasks.length > 0) {
          unrunFiles.push(...tier2Tasks.map((t) => t.file));
        }
      }

      const skipTier3ForFailFast = exitCode !== 0;
      if (tier3Tasks.length > 0 && !cancelState.cancelled && !skipTier3ForFailFast) {
        const effT3Concurrency = Math.min(opts.tier3Concurrency, opts.heavyConcurrency);
        stdout.write(
          `==> Running Tier 3 in LPT order (${tier3Tasks.length} file(s), concurrency=${effT3Concurrency}, hang=${tier3Hang}ms, hard=${tier3Hard}ms)\n`,
        );
        const t3Res = await runFilePool({
          repoRoot: opts.repoRoot,
          tasks: tier3Tasks,
          tierLabel: 'tier3',
          concurrency: effT3Concurrency,
          passthroughArgs: opts.passthroughArgs,
          stdout,
          stderr,
          hangTimeoutMs: tier3Hang,
          hardTimeoutMs: tier3Hard,
          failFast: true,
          cancelState,
          baseEnv: env,
          getExtraEnv: () => getTierExtraEnv('tier3'),
          workerTmpBase,
          maxRetries: opts.maxRetries,
        });
        recordTierOutcome('tier3', { ...t3Res, skipped: false });
        stdout.write(
          `==> Tier 3 finished in ${formatMs(t3Res.durationMs)} (${t3Res.failed.length} failed)\n`,
        );
      } else {
        timing.tier3.skipped = true;
        if (skipTier3ForFailFast && tier3Tasks.length > 0) {
          unrunFiles.push(...tier3Tasks.map((t) => t.file));
          stdout.write(
            `==> Skipping Tier 3 (${tier3Tasks.length} heavy browser file(s)) due to explicit --fail-fast\n`,
          );
        } else if (cancelState.cancelled && tier3Tasks.length > 0) {
          unrunFiles.push(...tier3Tasks.map((t) => t.file));
        }
      }
    } else {
      const overlapped = await runOverlappingTiers({
        repoRoot: opts.repoRoot,
        tier1Tasks,
        tier2Tasks,
        tier3Tasks,
        tier1Concurrency: opts.tier1Concurrency,
        tier2Concurrency: opts.tier2Concurrency,
        tier3Concurrency: opts.tier3Concurrency,
        heavyConcurrency: opts.heavyConcurrency,
        tier1Hang,
        tier1Hard,
        tier2Hang,
        tier2Hard,
        tier3Hang,
        tier3Hard,
        passthroughArgs: opts.passthroughArgs,
        stdout,
        stderr,
        cancelState,
        baseEnv: env,
        getTierExtraEnv,
        workerTmpBase,
        maxRetries: opts.maxRetries,
      });
      recordTierOutcome('tier1', overlapped.tier1);
      recordTierOutcome('tier2', overlapped.tier2);
      recordTierOutcome('tier3', overlapped.tier3);
    }
  } finally {
    process.off('SIGINT', onCancelSignal);
    process.off('SIGTERM', onCancelSignal);
    await closeSharedChrome();
  }

  if (cancelState.cancelled) {
    exitCode = cancelState.signal === 'SIGTERM' ? 143 : 130;
  } else if (allFailures.length > 0 && exitCode === 0) {
    exitCode = 1;
  }

  const numberedFailures = allFailures.map((f, idx) => ({
    caseId: `f${idx + 1}`,
    ...f,
  }));

  const allFileResults = [
    ...timing.tier1.results,
    ...timing.tier2.results,
    ...timing.tier3.results,
  ];
  const allCases = allFileResults.flatMap((r) => (Array.isArray(r.cases) ? r.cases : []));
  const slowCases = allCases
    .filter((c) => typeof c.durationMs === 'number' && c.durationMs > opts.slowCaseMs)
    .sort((a, b) => b.durationMs - a.durationMs);
  const caseDurationMs = Math.round(
    allFileResults.reduce((sum, r) => sum + (r.caseDurationMs ?? 0), 0),
  );
  const sharedSetupTeardownMs = Math.round(
    allFileResults.reduce((sum, r) => sum + (r.sharedSetupTeardownMs ?? 0), 0),
  );
  const suiteHookMs = Math.round(
    allFileResults.reduce((sum, r) => sum + (r.suiteHookMs ?? 0), 0),
  );
  const totalDurationMs = Math.round(performance.now() - totalStart);
  const timingBreakdown = {
    totalDurationMs,
    caseDurationMs,
    sharedSetupTeardownMs,
    suiteHookMs,
  };

  timing.failures = numberedFailures;
  timing.flaky = allFlaky;
  timing.slowCases = slowCases;
  timing.timingBreakdown = timingBreakdown;
  timing.cancelledFiles = cancelledFiles;
  timing.unrunFiles = unrunFiles;
  timing.totalDurationMs = totalDurationMs;
  timing.exitCode = exitCode;

  if (exitCode !== 0) {
    const resourceHits = detectResourceErrors(failedDiagnosticOutput);
    const sigkillSeen =
      timing.tier1.results.some((r) => !r.passed && r.signal === 'SIGKILL') ||
      timing.tier2.results.some((r) => !r.passed && r.signal === 'SIGKILL') ||
      timing.tier3.results.some((r) => !r.passed && r.signal === 'SIGKILL');
    if (sigkillSeen && !resourceHits.some((h) => h.code === 'SIGKILL')) {
      resourceHits.push({
        code: 'SIGKILL',
        sample: 'child process killed by SIGKILL (possible Linux OOM killer)',
      });
    }
    if (resourceHits.length > 0) {
      timing.resourceErrors = resourceHits;
      const telemetry = collectHostTelemetry();
      stderr.write(formatTelemetryReport(resourceHits, telemetry));
    }
  }

  const status = cancelState.cancelled ? 'CANCELLED' : exitCode === 0 ? 'PASS' : 'FAIL';
  try {
    saveRunRecord(opts.repoRoot, {
      version: 1,
      runId,
      retryOf,
      createdAt: new Date().toISOString(),
      mode: selectionMeta.mode,
      status: status.toLowerCase(),
      exitCode,
      base: selectionMeta.base,
      extraBases: selectionMeta.extraBases,
      tier1Files: tier1Tasks.map((t) => t.file),
      tier2Files: tier2Tasks.map((t) => t.file),
      tier3Files: tier3Tasks.map((t) => t.file),
      totalDurationMs: timing.totalDurationMs,
      tier1DurationMs: timing.tier1.durationMs,
      tier2DurationMs: timing.tier2.durationMs,
      tier3DurationMs: timing.tier3.durationMs,
      timingBreakdown,
      slowCaseThresholdMs: opts.slowCaseMs,
      slowCases,
      failures: numberedFailures,
      flaky: allFlaky,
      cancelledFiles,
      unrunFiles,
    });
  } catch (err) {
    stderr.write(`run-tests: warning: could not persist run record '${runId}': ${err?.message || String(err)}\n`);
  }

  printEndSummary({
    stdout,
    repoRoot: opts.repoRoot,
    runId,
    retryOf,
    isFocused,
    status,
    failures: numberedFailures,
    flaky: allFlaky,
    slowCases,
    slowCaseMs: opts.slowCaseMs,
    timingBreakdown,
    allCases,
    cancelledFiles,
    unrunFiles,
    timing,
  });

  if (opts.timingJson) {
    writeTimingReport(opts.timingJson, timing);
  }

  return exitCode;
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
  const exitCode = await runTestsCli(process.argv.slice(2));
  if (exitCode !== 0) {
    process.exitCode = exitCode;
  }
}
