import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

export const TIER1_LPT_ORDER = Object.freeze([
  'tests/runner/check-cache.test.js',
  'tests/runner/select-tests.test.js',
  'tests/runner/continue-retry.test.js',
  'tests/installer/install-sh.test.js',
  'tests/installer/delivery.test.js',
  'tests/playground/baseline-unit.test.js',
  'tests/deploy/sftp-adapter.test.js',
  'tests/cli/distribution.test.js',
]);

export const TIER2_LPT_ORDER = Object.freeze([
  'tests/playground/wp-baseline-concurrency.e2e.test.js',
  'tests/playground/wp-baseline-parity.e2e.test.js',
  'tests/playground/wp-baseline-recovery.e2e.test.js',
  'tests/playground/wp-baseline-isolation.e2e.test.js',
  'tests/theme/theme-compat-classic.e2e.test.js',
  'tests/theme/theme-compat-block.e2e.test.js',
  'tests/public-docs/docs-build.e2e.test.js',
  'tests/playground/plugin-compat.e2e.test.js',
  'tests/playground/live-integration.test.js',
  'tests/playground/wp-baseline-cold.e2e.test.js',
  'tests/playground/gd14-live-e2e.test.js',
  'tests/blocks/local-e2e.test.js',
  'tests/playground/writer-preview-parity-errors.e2e.test.js',
  'tests/playground/writer-preview-parity-root.e2e.test.js',
  'tests/playground/writer-preview-parity-subpath.e2e.test.js',
  'tests/cli/e2e-check-preview.test.js',
  'tests/build/blocks-theme.e2e.test.js',
  'tests/build/gd14-metadata-discovery.e2e.test.js',
  'tests/build/e2e.test.js',
  'tests/skill/skill-build.e2e.test.js',
  'tests/public-docs/marketing-build.e2e.test.js',
  'tests/theme/theme-live.e2e.test.js',
]);

export const TIER3_LPT_ORDER = Object.freeze([
  'tests/playground/writer-preview-browser-handoff.test.js',
  'tests/playground/editor-browser.test.js',
  'tests/playground/gd29-refresh-handoff-browser.test.js',
  'tests/playground/gd29-admin-network-browser.test.js',
  'tests/playground/gd29-dirty-guards-browser.test.js',
  'tests/playground/writer-preview-browser-network-draft.test.js',
  'tests/blocks/custom-block-browser.e2e.test.js',
  'tests/blocks/code-copy-browser.test.js',
]);

const THEME_COMPAT_TESTS = Object.freeze([
  'tests/theme/theme-compat-block.e2e.test.js',
  'tests/theme/theme-compat-classic.e2e.test.js',
]);

const WP_BASELINE_TESTS = Object.freeze([
  'tests/playground/wp-baseline-cold.e2e.test.js',
  'tests/playground/wp-baseline-concurrency.e2e.test.js',
  'tests/playground/wp-baseline-isolation.e2e.test.js',
  'tests/playground/wp-baseline-parity.e2e.test.js',
  'tests/playground/wp-baseline-recovery.e2e.test.js',
]);

const WRITER_PREVIEW_PARITY_TESTS = Object.freeze([
  'tests/playground/writer-preview-parity-errors.e2e.test.js',
  'tests/playground/writer-preview-parity-root.e2e.test.js',
  'tests/playground/writer-preview-parity-subpath.e2e.test.js',
]);

const WRITER_PREVIEW_BROWSER_TESTS = Object.freeze([
  'tests/playground/writer-preview-browser-handoff.test.js',
  'tests/playground/writer-preview-browser-network-draft.test.js',
]);

const GD29_REFRESH_BROWSER_TESTS = Object.freeze([
  'tests/playground/gd29-admin-network-browser.test.js',
  'tests/playground/gd29-dirty-guards-browser.test.js',
  'tests/playground/gd29-refresh-handoff-browser.test.js',
]);

export const SPLIT_E2E_PAIRS = Object.freeze([
  Object.freeze({
    legacy: 'tests/build/e2e.test.js',
    e2e: Object.freeze(['tests/build/blocks-theme.e2e.test.js']),
  }),
  Object.freeze({
    legacy: 'tests/build/gd14-metadata-discovery.test.js',
    e2e: Object.freeze(['tests/build/gd14-metadata-discovery.e2e.test.js']),
  }),
  Object.freeze({
    legacy: 'tests/public-docs/sites.test.js',
    e2e: Object.freeze([
      'tests/public-docs/docs-build.e2e.test.js',
      'tests/public-docs/marketing-build.e2e.test.js',
    ]),
  }),
  Object.freeze({
    legacy: 'tests/skill/skill.test.js',
    e2e: Object.freeze(['tests/skill/skill-build.e2e.test.js']),
  }),
  Object.freeze({
    legacy: 'tests/theme/theme.test.js',
    e2e: Object.freeze(['tests/theme/theme-live.e2e.test.js']),
  }),
  Object.freeze({
    legacy: 'tests/theme/theme-compat.e2e.test.js',
    e2e: THEME_COMPAT_TESTS,
  }),
  Object.freeze({
    legacy: 'tests/playground/wp-baseline.e2e.test.js',
    e2e: WP_BASELINE_TESTS,
  }),
  Object.freeze({
    legacy: 'tests/playground/writer-preview-parity.e2e.test.js',
    e2e: WRITER_PREVIEW_PARITY_TESTS,
  }),
  Object.freeze({
    legacy: 'tests/playground/writer-preview-browser.test.js',
    e2e: WRITER_PREVIEW_BROWSER_TESTS,
  }),
  Object.freeze({
    legacy: 'tests/playground/gd29-refresh-browser.test.js',
    e2e: GD29_REFRESH_BROWSER_TESTS,
  }),
]);

export const BARREL_FILES = new Set([
  'src/cli/index.js',
  'src/playground/index.js',
  'src/deploy/index.js',
  'src/content/index.js',
  'src/build/index.js',
  'src/blocks/index.js',
  'src/config/index.js',
]);

const EXTRA_TIER3_RE = /-browser(?:\.e2e)?\.test\.js$/;
const EXTRA_TIER2_RE = /(?:\.e2e|-e2e|\/e2e[^/]*|\/live-integration)\.test\.js$/;
const TIER1_RANK = new Map(TIER1_LPT_ORDER.map((file, idx) => [file, idx]));
const TIER2_RANK = new Map(TIER2_LPT_ORDER.map((file, idx) => [file, idx]));
const TIER3_RANK = new Map(TIER3_LPT_ORDER.map((file, idx) => [file, idx]));

const E2E_TO_LEGACY = new Map();
const LEGACY_TO_E2E = new Map();
for (const pair of SPLIT_E2E_PAIRS) {
  LEGACY_TO_E2E.set(pair.legacy, pair.e2e);
  for (const e2eFile of pair.e2e) {
    E2E_TO_LEGACY.set(e2eFile, pair.legacy);
  }
}

const SKIP_DIRS = new Set(['node_modules', '.gutendocs', '.git']);

const INFRA_FULL_FILES = new Set([
  'bin/check',
  'bin/merge',
  'bin/sync-public',
  'package.json',
  'package-lock.json',
]);

const PLAYGROUND_NARROW_FILES = new Set([
  'src/playground/documents.js',
  'src/playground/live-documents.js',
  'src/playground/gateway.js',
  'src/playground/ipc.js',
]);

const WRITER_PREVIEW_NARROW_FILES = new Set([
  'src/playground/writer-preview.js',
  'src/playground/writer-preview-worker.js',
  'src/playground/writer-preview-inputs.js',
  'src/playground/writer-preview-http.js',
  'src/playground/writer-preview-client.js',
]);

const WRITER_PREVIEW_BRIDGE_FILES = new Set([
  'src/wp-bridge/includes/writer-preview.php',
  'src/wp-bridge/assets/writer-preview.js',
]);

const WP_BRIDGE_NARROW_PHP = new Set([
  'src/wp-bridge/includes/admin-cleanup.php',
  'src/wp-bridge/includes/auth.php',
  'src/wp-bridge/includes/document-metadata.php',
  'src/wp-bridge/includes/ipc.php',
  'src/wp-bridge/includes/reconcile.php',
  'src/wp-bridge/includes/rename-impact.php',
  'src/wp-bridge/includes/sync.php',
]);

const PLAYGROUND_BOOTSTRAP_FULL_FILES = new Set([
  'src/playground/baseline.js',
  'src/playground/runner.js',
  'src/playground/wp-version.js',
  'src/playground/plugins.js',
  'src/playground/loopback-guard.js',
  'src/playground/fallback-content.js',
  'src/playground/ids.js',
  'src/playground/index.js',
  'src/wp-bridge/baseline-capture.php',
  'src/wp-bridge/gutendocs-bridge.php',
  'src/wp-bridge/health-probe.php',
  'src/wp-bridge/includes/import.php',
  'src/wp-bridge/LICENSE',
  'src/wp-bridge/README.md',
]);

const BUILTIN_BLOCK_SLUGS = new Set([
  'callout',
  'card',
  'cards',
  'code',
  'since',
  'steps',
  'tab',
  'tabs',
]);

const BUILTIN_BLOCK_ASSET_RE =
  /^src\/blocks\/([a-z0-9]+(?:-[a-z0-9]+)*)\/(view\.js|style\.css|editor\.js|block\.json|gutendocs\.json)$/;

const THEME_TEMPLATE_OR_PART_RE = /^src\/theme\/(?:templates|parts)\/[a-z0-9-]+\.html$/;

const DOMAIN_GROUPS = Object.freeze({
  'tests/playground/gd29-refresh-handoff-browser.test.js': 'editor-browser',
  'tests/playground/gd29-admin-network-browser.test.js': 'editor-browser',
  'tests/playground/gd29-dirty-guards-browser.test.js': 'editor-browser',
  'tests/playground/editor-browser.test.js': 'editor-browser',
  'tests/playground/writer-preview-browser-handoff.test.js': 'editor-browser',
  'tests/playground/writer-preview-browser-network-draft.test.js': 'editor-browser',
  'tests/blocks/custom-block-browser.e2e.test.js': 'editor-browser',
  'tests/blocks/code-copy-browser.test.js': 'reader-browser',
  'tests/playground/wp-baseline-cold.e2e.test.js': 'playground-runtime',
  'tests/playground/wp-baseline-concurrency.e2e.test.js': 'playground-runtime',
  'tests/playground/wp-baseline-isolation.e2e.test.js': 'playground-runtime',
  'tests/playground/wp-baseline-parity.e2e.test.js': 'playground-runtime',
  'tests/playground/wp-baseline-recovery.e2e.test.js': 'playground-runtime',
  'tests/playground/live-integration.test.js': 'playground-runtime',
  'tests/playground/plugin-compat.e2e.test.js': 'playground-runtime',
  'tests/playground/gd14-live-e2e.test.js': 'playground-runtime',
  'tests/build/e2e.test.js': 'static-build',
  'tests/playground/writer-preview-parity-errors.e2e.test.js': 'static-build',
  'tests/playground/writer-preview-parity-root.e2e.test.js': 'static-build',
  'tests/playground/writer-preview-parity-subpath.e2e.test.js': 'static-build',
  'tests/build/blocks-theme.e2e.test.js': 'static-build',
  'tests/build/gd14-metadata-discovery.e2e.test.js': 'static-build',
  'tests/build/gd14-metadata-discovery.test.js': 'static-build',
  'tests/blocks/local-e2e.test.js': 'static-build',
  'tests/cli/e2e-check-preview.test.js': 'static-build',
  'tests/public-docs/docs-build.e2e.test.js': 'public-sites',
  'tests/public-docs/marketing-build.e2e.test.js': 'public-sites',
  'tests/public-docs/sites.test.js': 'public-sites',
  'tests/skill/skill-build.e2e.test.js': 'skill-and-theme',
  'tests/skill/skill.test.js': 'skill-and-theme',
  'tests/theme/theme-live.e2e.test.js': 'skill-and-theme',
  'tests/theme/theme-compat-block.e2e.test.js': 'skill-and-theme',
  'tests/theme/theme-compat-classic.e2e.test.js': 'skill-and-theme',
  'tests/theme/theme.test.js': 'skill-and-theme',
});

function codepointCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Normalize a repository-relative path to POSIX form without leading `./`.
 * Returns null if the path is empty, absolute, Windows-drive-prefixed, or traverses `..`.
 */
export function normalizeRepoPath(rawPath) {
  if (typeof rawPath !== 'string') return null;
  let value = rawPath.trim().replaceAll('\\', '/');
  if (!value || value.includes('\0')) return null;
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) return null;
  value = value.replace(/\/{2,}/g, '/');
  while (value.startsWith('./')) {
    value = value.slice(2);
  }
  while (value.endsWith('/') && value.length > 1) {
    value = value.slice(0, -1);
  }
  if (!value || value === '.' || value === '/') return null;
  const segments = value.split('/');
  if (segments.some((seg) => seg === '..')) return null;
  return segments.filter((seg) => seg !== '.').join('/');
}

export function isMergeInternalPath(repoPath) {
  return repoPath.startsWith('internal-docs/') || repoPath.startsWith('.paseo/');
}

export function isInternalOnlyPath(repoPath) {
  return (
    isMergeInternalPath(repoPath) ||
    repoPath === 'AGENTS.md' ||
    repoPath === 'CLAUDE.md' ||
    repoPath === 'paseo.json'
  );
}

function walkFiles(absDir, relPrefix, out, predicate) {
  if (!existsSync(absDir)) return;
  let stat;
  try {
    stat = statSync(absDir);
  } catch {
    return;
  }
  if (!stat.isDirectory()) return;
  const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
    codepointCompare(a.name, b.name),
  );
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkFiles(
        path.join(absDir, entry.name),
        relPrefix ? `${relPrefix}/${entry.name}` : entry.name,
        out,
        predicate,
      );
    } else if (entry.isFile()) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (!predicate || predicate(rel)) {
        out.push(rel);
      }
    }
  }
}

/**
 * Dynamically discover all `tests/**\/*.test.js` files in deterministic codepoint order.
 */
export function discoverTests(repoRoot) {
  const out = [];
  walkFiles(path.join(repoRoot, 'tests'), 'tests', out, (rel) => rel.endsWith('.test.js'));
  out.sort(codepointCompare);
  return out;
}

function getTier3Rank(file, allTestsSet) {
  if (TIER3_RANK.has(file)) {
    return TIER3_RANK.get(file);
  }
  const e2eTargets = LEGACY_TO_E2E.get(file);
  if (e2eTargets && !e2eTargets.some((t) => allTestsSet.has(t))) {
    let best = Number.POSITIVE_INFINITY;
    for (const target of e2eTargets) {
      const rank = TIER3_RANK.get(target);
      if (rank !== undefined && rank < best) best = rank;
    }
    if (Number.isFinite(best)) return best;
  }
  if (EXTRA_TIER3_RE.test(file)) {
    return TIER3_LPT_ORDER.length + 1000;
  }
  return -1;
}

function getTier2Rank(file, allTestsSet) {
  if (TIER2_RANK.has(file)) {
    return TIER2_RANK.get(file);
  }
  const e2eTargets = LEGACY_TO_E2E.get(file);
  if (e2eTargets && !e2eTargets.some((t) => allTestsSet.has(t))) {
    let best = Number.POSITIVE_INFINITY;
    for (const target of e2eTargets) {
      const rank = TIER2_RANK.get(target);
      if (rank !== undefined && rank < best) best = rank;
    }
    if (Number.isFinite(best)) return best;
  }
  if (EXTRA_TIER2_RE.test(file)) {
    return TIER2_LPT_ORDER.length + 1000;
  }
  return -1;
}

/**
 * Classify discovered tests into Tier 1 (fast, LPT-then-codepoint), Tier 2 (headless heavy, LPT),
 * and Tier 3 (Chromium browser E2E, LPT).
 */
export function classifyTests(allTests) {
  const sorted = [...new Set(allTests)].sort(codepointCompare);
  const allTestsSet = new Set(sorted);
  const tier1WithRank = [];
  const tier2WithRank = [];
  const tier3WithRank = [];

  for (const file of sorted) {
    const t3Rank = getTier3Rank(file, allTestsSet);
    if (t3Rank >= 0) {
      tier3WithRank.push({ file, rank: t3Rank });
      continue;
    }
    const t2Rank = getTier2Rank(file, allTestsSet);
    if (t2Rank >= 0) {
      tier2WithRank.push({ file, rank: t2Rank });
      continue;
    }
    const t1Rank = TIER1_RANK.has(file) ? TIER1_RANK.get(file) : TIER1_LPT_ORDER.length + 1000;
    tier1WithRank.push({ file, rank: t1Rank });
  }

  const byRankThenPath = (a, b) => a.rank - b.rank || codepointCompare(a.file, b.file);
  tier1WithRank.sort(byRankThenPath);
  tier2WithRank.sort(byRankThenPath);
  tier3WithRank.sort(byRankThenPath);
  const tier1 = tier1WithRank.map((entry) => entry.file);
  const tier2 = tier2WithRank.map((entry) => entry.file);
  const tier3 = tier3WithRank.map((entry) => entry.file);

  return {
    all: sorted,
    allSet: allTestsSet,
    tier1,
    tier1Set: new Set(tier1),
    tier2,
    tier2Set: new Set(tier2),
    tier3,
    tier3Set: new Set(tier3),
  };
}

/**
 * Resolve a target test path against discovered tests, transparently mapping split
 * `.e2e.test.js` filenames back to their pre-split legacy file when needed.
 */
export function resolveTestTarget(targetPath, allTestsSet) {
  if (allTestsSet.has(targetPath)) return targetPath;
  const legacy = E2E_TO_LEGACY.get(targetPath);
  if (legacy && allTestsSet.has(legacy)) return legacy;
  return null;
}

/**
 * Parse NUL-delimited `git diff --name-status -M -z` output.
 * For `R*` (rename) and `C*` (copy) entries, emits BOTH old and new paths.
 * Throws on malformed/truncated output so callers fall back to FULL.
 */
export function parseGitNameStatusZ(raw) {
  if (typeof raw !== 'string') {
    throw new Error('git diff output must be a string');
  }
  if (!raw.length) return [];
  const tokens = raw.split('\0');
  if (tokens[tokens.length - 1] === '') {
    tokens.pop();
  }
  const files = new Set();
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i++];
    if (!status) {
      throw new Error('Malformed git name-status output: empty status token');
    }
    const code = status[0];
    if (code === 'R' || code === 'C') {
      if (i + 1 >= tokens.length) {
        throw new Error(`Malformed git name-status output: truncated ${status} entry`);
      }
      const oldPath = normalizeRepoPath(tokens[i++]);
      const newPath = normalizeRepoPath(tokens[i++]);
      if (!oldPath || !newPath) {
        throw new Error(`Malformed git name-status output: invalid path in ${status} entry`);
      }
      files.add(oldPath);
      files.add(newPath);
    } else if ('ADMTUXB'.includes(code)) {
      if (i >= tokens.length) {
        throw new Error(`Malformed git name-status output: truncated ${status} entry`);
      }
      const filePath = normalizeRepoPath(tokens[i++]);
      if (!filePath) {
        throw new Error(`Malformed git name-status output: invalid path in ${status} entry`);
      }
      files.add(filePath);
    } else {
      throw new Error(`Malformed git name-status output: unknown status '${status}'`);
    }
  }
  return [...files].sort(codepointCompare);
}

function parseNulList(raw) {
  if (!raw) return [];
  const out = [];
  for (const part of raw.split('\0')) {
    if (!part) continue;
    const norm = normalizeRepoPath(part);
    if (!norm) {
      throw new Error(`Invalid untracked file path from git: '${part}'`);
    }
    out.push(norm);
  }
  return out;
}

function defaultExecGit(repoRoot, args) {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  });
}

function diffRangeSpec(spec, { isExtra, exec }) {
  const tripleIdx = spec.indexOf('...');
  if (tripleIdx !== -1) {
    const left = spec.slice(0, tripleIdx).trim();
    const right = spec.slice(tripleIdx + 3).trim();
    if (!left || !right) {
      throw new Error(`Invalid diff range '${spec}'`);
    }
    exec(['rev-parse', '--verify', '--quiet', `${left}^{commit}`]);
    exec(['rev-parse', '--verify', '--quiet', `${right}^{commit}`]);
    const mb = exec(['merge-base', left, right]).trim();
    if (!mb) throw new Error(`Could not compute merge-base for '${spec}'`);
    const raw = exec(['diff', '--name-status', '-M', '-z', mb, right]);
    return { files: parseGitNameStatusZ(raw), label: spec };
  }

  const doubleIdx = spec.indexOf('..');
  if (doubleIdx !== -1) {
    const left = spec.slice(0, doubleIdx).trim();
    const right = spec.slice(doubleIdx + 2).trim();
    if (!left || !right) {
      throw new Error(`Invalid diff range '${spec}'`);
    }
    exec(['rev-parse', '--verify', '--quiet', `${left}^{commit}`]);
    exec(['rev-parse', '--verify', '--quiet', `${right}^{commit}`]);
    const raw = exec(['diff', '--name-status', '-M', '-z', left, right]);
    return { files: parseGitNameStatusZ(raw), label: spec };
  }

  // Single ref
  exec(['rev-parse', '--verify', '--quiet', `${spec}^{commit}`]);
  const mb = exec(['merge-base', spec, 'HEAD']).trim();
  if (!mb) throw new Error(`Could not compute merge-base between '${spec}' and HEAD`);
  if (isExtra) {
    const raw = exec(['diff', '--name-status', '-M', '-z', mb, spec]);
    return { files: parseGitNameStatusZ(raw), label: spec };
  }

  const combined = new Set();
  const unstagedAndCommitted = exec(['diff', '--name-status', '-M', '-z', mb]);
  const staged = exec(['diff', '--cached', '--name-status', '-M', '-z', mb]);
  const untracked = exec(['ls-files', '--others', '--exclude-standard', '-z']);
  for (const f of parseGitNameStatusZ(unstagedAndCommitted)) combined.add(f);
  for (const f of parseGitNameStatusZ(staged)) combined.add(f);
  for (const f of parseNulList(untracked)) combined.add(f);
  return { files: [...combined].sort(codepointCompare), label: spec };
}

/**
 * Detect changed files using git diff against `base` (and optional `extraBases` for merge union).
 * Never throws: returns `{ ok: false, fallbackReason }` on any git or diff-base failure.
 */
export function detectChangedFiles({ repoRoot, base, extraBases = [], execGit } = {}) {
  const exec = (args) => (execGit ? execGit(args, repoRoot) : defaultExecGit(repoRoot, args));
  try {
    let resolvedBase = base;
    let resolvedBaseSha = null;
    if (!resolvedBase) {
      for (const candidate of ['origin/main', 'main']) {
        try {
          const sha = exec(['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`]).trim();
          if (sha) {
            resolvedBase = candidate;
            resolvedBaseSha = sha;
            break;
          }
        } catch {
          // Try next default base candidate
        }
      }
      if (!resolvedBase) {
        return {
          ok: false,
          files: [],
          extraFileSets: [],
          base: null,
          extraBases,
          fallbackReason: 'Could not resolve default diff base (neither origin/main nor main exists)',
        };
      }
    }

    // Pure automatic mode: detect a 2-parent merge commit whose first parent equals
    // the default tracking ref (e.g. bin/merge on main before push) so both merge sides
    // are unioned and two-sided non-internal merges escalate to FULL without manual flags.
    if (!base && extraBases.length === 0 && resolvedBaseSha) {
      let parent2 = '';
      try {
        parent2 = exec(['rev-parse', '--verify', '--quiet', 'HEAD^2^{commit}']).trim();
      } catch {
        parent2 = '';
      }
      if (parent2) {
        let parent1 = '';
        try {
          parent1 = exec(['rev-parse', '--verify', '--quiet', 'HEAD^1^{commit}']).trim();
        } catch {
          parent1 = '';
        }
        if (parent1 === resolvedBaseSha) {
          let hasParent3 = false;
          try {
            hasParent3 = Boolean(exec(['rev-parse', '--verify', '--quiet', 'HEAD^3^{commit}']).trim());
          } catch {
            hasParent3 = false;
          }
          if (hasParent3) {
            return {
              ok: false,
              files: [],
              extraFileSets: [],
              base: resolvedBase,
              extraBases: [],
              fallbackReason: 'Octopus merge commit (3+ parents) detected; falling back to full suite',
            };
          }
          const bases = exec(['merge-base', '--all', 'HEAD^1', 'HEAD^2'])
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
          if (bases.length === 0) {
            return {
              ok: false,
              files: [],
              extraFileSets: [],
              base: resolvedBase,
              extraBases: [],
              fallbackReason: 'Could not compute merge-base for merge commit HEAD^1..HEAD^2',
            };
          }
          if (bases.length > 1) {
            return {
              ok: false,
              files: [],
              extraFileSets: [],
              base: resolvedBase,
              extraBases: [],
              fallbackReason: 'Multiple merge-bases detected for merge commit (criss-cross merge); falling back to full suite',
            };
          }
          const mb = bases[0];
          const sideACombined = new Set();
          for (const f of parseGitNameStatusZ(exec(['diff', '--name-status', '-M', '-z', mb, 'HEAD^2']))) {
            sideACombined.add(f);
          }
          for (const f of parseGitNameStatusZ(exec(['diff', '--name-status', '-M', '-z', 'HEAD^1', 'HEAD']))) {
            sideACombined.add(f);
          }
          for (const f of parseGitNameStatusZ(exec(['diff', '--name-status', '-M', '-z', 'HEAD']))) {
            sideACombined.add(f);
          }
          for (const f of parseGitNameStatusZ(exec(['diff', '--cached', '--name-status', '-M', '-z', 'HEAD']))) {
            sideACombined.add(f);
          }
          for (const f of parseNulList(exec(['ls-files', '--others', '--exclude-standard', '-z']))) {
            sideACombined.add(f);
          }
          const sideBFiles = parseGitNameStatusZ(exec(['diff', '--name-status', '-M', '-z', mb, 'HEAD^1']));
          return {
            ok: true,
            files: [...sideACombined].sort(codepointCompare),
            extraFileSets: [sideBFiles],
            base: `${resolvedBase} (merge ${mb.slice(0, 7)}..HEAD^2)`,
            extraBases: [`${mb.slice(0, 7)}..HEAD^1`],
            fallbackReason: null,
          };
        }
      }
    }

    const primary = diffRangeSpec(resolvedBase, { isExtra: false, exec });
    const extraFileSets = [];
    for (const extraSpec of extraBases) {
      const extra = diffRangeSpec(extraSpec, { isExtra: true, exec });
      extraFileSets.push(extra.files);
    }

    return {
      ok: true,
      files: primary.files,
      extraFileSets,
      base: primary.label,
      extraBases: [...extraBases],
      fallbackReason: null,
    };
  } catch (err) {
    return {
      ok: false,
      files: [],
      extraFileSets: [],
      base: base ?? null,
      extraBases: [...extraBases],
      fallbackReason: `Git diff detection failed: ${err?.message || String(err)}`,
    };
  }
}

/**
 * Check two-sided merge escalation: if primary side AND any extra side both modify
 * at least one path outside `internal-docs/` and `.paseo/`, escalate to FULL.
 */
export function evaluateTwoSidedMerge(sideAFiles, extraFileSets = []) {
  const sideANonInternal = sideAFiles.filter((p) => !isMergeInternalPath(p));
  if (sideANonInternal.length === 0) {
    return {
      escalateToFull: false,
      reason: null,
      sideANonInternal: [],
      sideBNonInternal: [],
    };
  }
  for (const sideB of extraFileSets) {
    const sideBNonInternal = sideB.filter((p) => !isMergeInternalPath(p));
    if (sideBNonInternal.length > 0) {
      return {
        escalateToFull: true,
        reason: `Both merge sides modified non-internal paths (side A: ${sideANonInternal.slice(0, 3).join(', ')}; side B: ${sideBNonInternal.slice(0, 3).join(', ')})`,
        sideANonInternal,
        sideBNonInternal,
      };
    }
  }
  return {
    escalateToFull: false,
    reason: null,
    sideANonInternal,
    sideBNonInternal: [],
  };
}

function readStringLiteral(src, startIdx) {
  const quote = src[startIdx];
  let value = '';
  let i = startIdx + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      if (i + 1 >= src.length) return null;
      const next = src[i + 1];
      value += next;
      i += 2;
      continue;
    }
    if (ch === quote) {
      return { value, end: i + 1 };
    }
    if (ch === '\n' && quote !== '`') {
      return null;
    }
    if (quote === '`' && ch === '$' && src[i + 1] === '{') {
      // Template literal with interpolation is not a static specifier.
      return null;
    }
    value += ch;
    i += 1;
  }
  return null;
}

function tokenizeCode(source) {
  const tokens = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const lit = readStringLiteral(source, i);
      if (lit) {
        tokens.push({ type: 'string', value: lit.value });
        i = lit.end;
        continue;
      }
      // Skip interpolated template literal cleanly
      if (ch === '`') {
        i += 1;
        let depth = 0;
        while (i < n) {
          if (source[i] === '\\') {
            i += 2;
            continue;
          }
          if (depth === 0 && source[i] === '`') {
            i += 1;
            break;
          }
          if (source[i] === '$' && source[i + 1] === '{') {
            depth += 1;
            i += 2;
            continue;
          }
          if (depth > 0 && source[i] === '{') {
            depth += 1;
            i += 1;
            continue;
          }
          if (depth > 0 && source[i] === '}') {
            depth -= 1;
            i += 1;
            continue;
          }
          if (depth > 0 && (source[i] === '"' || source[i] === "'")) {
            const inner = readStringLiteral(source, i);
            i = inner ? inner.end : i + 1;
            continue;
          }
          i += 1;
        }
        tokens.push({ type: 'template', value: '' });
        continue;
      }
      i += 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < n && /[A-Za-z0-9_$]/.test(source[end])) end += 1;
      tokens.push({ type: 'ident', value: source.slice(i, end) });
      i = end;
      continue;
    }
    tokens.push({ type: 'punct', value: ch });
    i += 1;
  }
  return tokens;
}

/**
 * Extract relative ESM module specifiers from JS source using a comment- and string-safe tokenizer.
 * Captures: `import ... from './x'`, `import './x'`, `export ... from './x'`,
 * `import('./x')`, and `new URL('./x.js', import.meta.url)`.
 */
export function extractRelativeImports(source) {
  const tokens = tokenizeCode(source);
  const specifiers = new Set();

  const maybeAdd = (spec, requireJsExt = false) => {
    if (typeof spec !== 'string') return;
    if (!spec.startsWith('./') && !spec.startsWith('../')) return;
    const clean = spec.split(/[?#]/)[0];
    if (!clean) return;
    if (requireJsExt && !/\.(?:js|mjs|cjs)$/.test(clean)) return;
    specifiers.add(clean);
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.type !== 'ident') continue;

    if (tok.value === 'import') {
      const next = tokens[i + 1];
      if (!next) continue;
      // Dynamic import('./x')
      if (next.type === 'punct' && next.value === '(') {
        if (tokens[i + 2]?.type === 'string') {
          maybeAdd(tokens[i + 2].value);
        }
        continue;
      }
      // Side-effect import './x'
      if (next.type === 'string') {
        maybeAdd(next.value);
        continue;
      }
      // Ignore `import.meta`
      if (next.type === 'punct' && next.value === '.') continue;
      // Scan forward within this import statement for `from './x'`
      let j = i + 1;
      while (j < tokens.length) {
        const t = tokens[j];
        if (t.type === 'punct' && t.value === ';') break;
        if (t.type === 'ident' && t.value === 'from' && tokens[j + 1]?.type === 'string') {
          maybeAdd(tokens[j + 1].value);
          break;
        }
        j += 1;
      }
      continue;
    }

    if (tok.value === 'export') {
      const next = tokens[i + 1];
      if (!next) continue;
      if (
        (next.type === 'punct' && (next.value === '{' || next.value === '*')) ||
        (next.type === 'ident' && next.value === 'type')
      ) {
        let j = i + 1;
        while (j < tokens.length) {
          const t = tokens[j];
          if (t.type === 'punct' && t.value === ';') break;
          if (t.type === 'ident' && t.value === 'from' && tokens[j + 1]?.type === 'string') {
            maybeAdd(tokens[j + 1].value);
            break;
          }
          if (t.type === 'punct' && t.value === '=') break;
          j += 1;
        }
      }
      continue;
    }

    // new URL('./foo.js', import.meta.url)
    if (
      tok.value === 'new' &&
      tokens[i + 1]?.type === 'ident' &&
      tokens[i + 1].value === 'URL' &&
      tokens[i + 2]?.type === 'punct' &&
      tokens[i + 2].value === '(' &&
      tokens[i + 3]?.type === 'string' &&
      tokens[i + 4]?.type === 'punct' &&
      tokens[i + 4].value === ',' &&
      tokens[i + 5]?.type === 'ident' &&
      tokens[i + 5].value === 'import' &&
      tokens[i + 6]?.type === 'punct' &&
      tokens[i + 6].value === '.' &&
      tokens[i + 7]?.type === 'ident' &&
      tokens[i + 7].value === 'meta' &&
      tokens[i + 8]?.type === 'punct' &&
      tokens[i + 8].value === '.' &&
      tokens[i + 9]?.type === 'ident' &&
      tokens[i + 9].value === 'url'
    ) {
      maybeAdd(tokens[i + 3].value, true);
    }
  }

  return [...specifiers].sort(codepointCompare);
}

/**
 * Extract `tests/fixtures/<name>` references from a JS source file.
 */
export function extractFixtureReferences(source) {
  const fixtures = new Set();
  for (const match of source.matchAll(/fixtures\/([A-Za-z0-9._-]+)/g)) {
    fixtures.add(`tests/fixtures/${match[1]}`);
  }
  for (const match of source.matchAll(/['"]fixtures['"]\s*,\s*['"]([A-Za-z0-9._-]+)['"]/g)) {
    fixtures.add(`tests/fixtures/${match[1]}`);
  }
  return [...fixtures].sort(codepointCompare);
}

function resolveImportTarget(fromFile, spec) {
  const dir = path.posix.dirname(fromFile);
  return path.posix.normalize(path.posix.join(dir, spec));
}

/**
 * Build the static ESM forward/reverse import graph and fixture usage map across `src/` and `tests/`.
 * Records reverse edges even when the imported target no longer exists on disk (catches deletions).
 */
export function buildImportGraph(repoRoot) {
  const files = [];
  walkFiles(path.join(repoRoot, 'src'), 'src', files, (rel) => /\.(?:js|mjs)$/.test(rel));
  walkFiles(
    path.join(repoRoot, 'tests'),
    'tests',
    files,
    (rel) => /\.(?:js|mjs)$/.test(rel) && !rel.startsWith('tests/runner/'),
  );
  files.sort(codepointCompare);

  const imports = new Map();
  const importers = new Map();
  const directFixtureUsers = new Map();

  for (const file of files) {
    const absPath = path.join(repoRoot, file);
    let source = '';
    try {
      source = readFileSync(absPath, 'utf8');
    } catch {
      continue;
    }

    const specs = extractRelativeImports(source);
    const targets = new Set();
    for (const spec of specs) {
      const target = resolveImportTarget(file, spec);
      if (target.startsWith('..')) continue;
      targets.add(target);
      if (!importers.has(target)) importers.set(target, new Set());
      importers.get(target).add(file);
    }
    imports.set(file, targets);

    for (const fixtureKey of extractFixtureReferences(source)) {
      if (!directFixtureUsers.has(fixtureKey)) directFixtureUsers.set(fixtureKey, new Set());
      directFixtureUsers.get(fixtureKey).add(file);
    }
  }

  // Propagate fixture users transitively through reverse importers to *.test.js files.
  const fixtureUsers = new Map();
  for (const [fixtureKey, seedUsers] of directFixtureUsers.entries()) {
    const tests = new Set();
    const visited = new Set();
    const queue = [...seedUsers];
    while (queue.length > 0) {
      const current = queue.shift();
      if (visited.has(current)) continue;
      visited.add(current);
      if (current.endsWith('.test.js')) {
        tests.add(current);
        continue;
      }
      const rev = importers.get(current);
      if (rev) {
        for (const imp of rev) {
          if (!visited.has(imp)) queue.push(imp);
        }
      }
    }
    fixtureUsers.set(fixtureKey, tests);
  }

  return { imports, importers, fixtureUsers };
}

function getTier1ByPrefix(classified, prefix) {
  return classified.tier1.filter((f) => f.startsWith(prefix));
}

function addResolved(selected, allTestsSet, targets) {
  for (const target of targets) {
    const resolved = resolveTestTarget(target, allTestsSet);
    if (resolved) selected.add(resolved);
  }
}

function addFastTarget(selected, classified, legacyPath) {
  if (classified.tier1Set.has(legacyPath)) {
    selected.add(legacyPath);
  }
}

function addAllTier1(selected, classified) {
  for (const f of classified.tier1) selected.add(f);
}

function addAllTier2(selected, classified, exclude = new Set()) {
  for (const f of classified.tier2) {
    if (!exclude.has(f)) selected.add(f);
  }
}

function addAllTier3(selected, classified, exclude = new Set()) {
  for (const f of classified.tier3) {
    if (!exclude.has(f)) selected.add(f);
  }
}

function addProgressCliTests(selected, allTestsSet) {
  for (const f of allTestsSet) {
    if (/^tests\/cli\/progress.*\.test\.js$/.test(f)) {
      selected.add(f);
    }
  }
}

function addDeployRule(selected, classified) {
  for (const f of classified.all) {
    if (f.startsWith('tests/deploy/') && f.endsWith('.test.js')) selected.add(f);
  }
  addFastTarget(selected, classified, 'tests/installer/delivery.test.js');
  addResolved(selected, classified.allSet, [
    'tests/cli/cli.test.js',
    'tests/cli/help.test.js',
    'tests/build/redirects.test.js',
    'tests/config/v1.1-config.test.js',
  ]);
  addProgressCliTests(selected, classified.allSet);
}

/**
 * Determine whether a changed path matches an explicit domain/manifest rule.
 * Returns `{ kind: 'full'|'ruled'|'unruled', reason, apply?(selected, classified) }`.
 */
function matchManifestRule(file) {
  // 1. Infra/harness -> FULL
  if (
    INFRA_FULL_FILES.has(file) ||
    file.startsWith('.githooks/') ||
    file.startsWith('tests/runner/')
  ) {
    return {
      kind: 'full',
      reason: `Test/repository infrastructure changed (${file})`,
    };
  }

  // 2. Internal-only guidance/memory -> baseline + hygiene only
  if (isInternalOnlyPath(file)) {
    return {
      kind: 'ruled',
      reason: `Internal-only file (${file})`,
      apply() {},
    };
  }

  // 3. Root public/legal
  if (file === 'README.md' || file === 'LICENSE') {
    return {
      kind: 'ruled',
      reason: `Root public/legal file (${file})`,
      apply(selected, classified) {
        addFastTarget(selected, classified, 'tests/public-docs/sites.test.js');
        if (file === 'README.md') {
          addFastTarget(selected, classified, 'tests/installer/website-ui.test.js');
        }
        addResolved(selected, classified.allSet, ['tests/playground/ids-plugins-ipc.test.js']);
      },
    };
  }

  // 4. Dogfooded sites and bundled skill
  if (file.startsWith('public-docs/marketing/static/')) {
    return {
      kind: 'ruled',
      reason: `Marketing static installer asset (${file})`,
      apply(selected, classified) {
        addFastTarget(selected, classified, 'tests/installer/install-sh.test.js');
        addFastTarget(selected, classified, 'tests/installer/install-ps1.test.js');
        addFastTarget(selected, classified, 'tests/installer/delivery.test.js');
        addFastTarget(selected, classified, 'tests/installer/website-ui.test.js');
        addFastTarget(selected, classified, 'tests/cli/distribution.test.js');
        addFastTarget(selected, classified, 'tests/public-docs/sites.test.js');
        addResolved(selected, classified.allSet, [
          'tests/public-docs/marketing-build.e2e.test.js',
        ]);
      },
    };
  }
  if (file.startsWith('public-docs/marketing/')) {
    return {
      kind: 'ruled',
      reason: `Marketing site content (${file})`,
      apply(selected, classified) {
        addFastTarget(selected, classified, 'tests/public-docs/sites.test.js');
        addFastTarget(selected, classified, 'tests/installer/website-ui.test.js');
        addFastTarget(selected, classified, 'tests/installer/delivery.test.js');
        addResolved(selected, classified.allSet, [
          'tests/cli/check.test.js',
          'tests/public-docs/marketing-build.e2e.test.js',
        ]);
      },
    };
  }
  if (file.startsWith('public-docs/docs/')) {
    return {
      kind: 'ruled',
      reason: `Docs site content (${file})`,
      apply(selected, classified) {
        addFastTarget(selected, classified, 'tests/public-docs/sites.test.js');
        addFastTarget(selected, classified, 'tests/skill/skill.test.js');
        addFastTarget(selected, classified, 'tests/installer/website-ui.test.js');
        addResolved(selected, classified.allSet, [
          'tests/cli/check.test.js',
          'tests/public-docs/docs-build.e2e.test.js',
        ]);
      },
    };
  }
  if (file.startsWith('skills/gutendocs/')) {
    return {
      kind: 'ruled',
      reason: `Bundled agent skill (${file})`,
      apply(selected, classified) {
        addFastTarget(selected, classified, 'tests/skill/skill.test.js');
        addFastTarget(selected, classified, 'tests/public-docs/sites.test.js');
        addFastTarget(selected, classified, 'tests/installer/website-ui.test.js');
        addResolved(selected, classified.allSet, [
          'tests/cli/cli.test.js',
          'tests/skill/skill-build.e2e.test.js',
        ]);
      },
    };
  }

  // 5. Dev/deploy wrapper scripts
  if (file === 'bin/dev') {
    return {
      kind: 'ruled',
      reason: 'Dev launcher script (bin/dev)',
      apply(selected, classified) {
        addFastTarget(selected, classified, 'tests/public-docs/sites.test.js');
      },
    };
  }
  if (file === 'bin/deploy') {
    return {
      kind: 'ruled',
      reason: 'Deploy wrapper script (bin/deploy)',
      apply(selected, classified) {
        addFastTarget(selected, classified, 'tests/public-docs/sites.test.js');
        addFastTarget(selected, classified, 'tests/installer/delivery.test.js');
        addResolved(selected, classified.allSet, [
          'tests/public-docs/marketing-build.e2e.test.js',
          'tests/public-docs/docs-build.e2e.test.js',
        ]);
      },
    };
  }
  // 6. CLI subcommand isolation
  if (file === 'src/cli/help.js') {
    return {
      kind: 'ruled',
      reason: 'CLI help text (src/cli/help.js)',
      isolatedFromRevs: true,
      apply(selected, classified) {
        for (const f of getTier1ByPrefix(classified, 'tests/cli/')) selected.add(f);
        addFastTarget(selected, classified, 'tests/skill/skill.test.js');
      },
    };
  }
  if (file === 'src/cli/commands/init.js') {
    return {
      kind: 'ruled',
      reason: 'CLI init command (src/cli/commands/init.js)',
      isolatedFromRevs: true,
      apply(selected, classified) {
        for (const f of getTier1ByPrefix(classified, 'tests/cli/')) selected.add(f);
        addFastTarget(selected, classified, 'tests/skill/skill.test.js');
        addResolved(selected, classified.allSet, ['tests/build/gd14-metadata-discovery.e2e.test.js']);
      },
    };
  }
  if (file === 'src/cli/commands/check.js') {
    return {
      kind: 'ruled',
      reason: 'CLI check command (src/cli/commands/check.js)',
      isolatedFromRevs: true,
      apply(selected, classified) {
        addResolved(selected, classified.allSet, [
          'tests/cli/check.test.js',
          'tests/cli/cli.test.js',
          'tests/cli/help.test.js',
          'tests/content/graph.test.js',
          'tests/content/roundtrip.test.js',
          'tests/cli/e2e-check-preview.test.js',
        ]);
        addProgressCliTests(selected, classified.allSet);
      },
    };
  }
  if (file === 'src/cli/commands/preview.js') {
    return {
      kind: 'ruled',
      reason: 'CLI preview command (src/cli/commands/preview.js)',
      isolatedFromRevs: true,
      apply(selected, classified) {
        addResolved(selected, classified.allSet, [
          'tests/cli/preview.test.js',
          'tests/cli/cli.test.js',
          'tests/cli/help.test.js',
          'tests/playground/writer-preview-http.test.js',
          'tests/cli/e2e-check-preview.test.js',
        ]);
      },
    };
  }
  if (file === 'src/cli/commands/build.js') {
    return {
      kind: 'ruled',
      reason: 'CLI build command (src/cli/commands/build.js)',
      isolatedFromRevs: true,
      apply(selected, classified) {
        for (const f of getTier1ByPrefix(classified, 'tests/cli/')) selected.add(f);
        for (const f of getTier1ByPrefix(classified, 'tests/build/')) selected.add(f);
        addResolved(selected, classified.allSet, [
          'tests/build/e2e.test.js',
          'tests/build/blocks-theme.e2e.test.js',
          'tests/cli/e2e-check-preview.test.js',
          'tests/skill/skill-build.e2e.test.js',
          'tests/public-docs/docs-build.e2e.test.js',
          ...THEME_COMPAT_TESTS,
          'tests/playground/plugin-compat.e2e.test.js',
        ]);
      },
    };
  }
  if (file === 'src/cli/commands/edit.js') {
    return {
      kind: 'ruled',
      reason: 'CLI edit command (src/cli/commands/edit.js)',
      isolatedFromRevs: true,
      apply(selected, classified) {
        for (const f of getTier1ByPrefix(classified, 'tests/cli/')) selected.add(f);
        for (const f of getTier1ByPrefix(classified, 'tests/playground/')) selected.add(f);
        addResolved(selected, classified.allSet, [
          'tests/playground/live-integration.test.js',
          ...WRITER_PREVIEW_BROWSER_TESTS,
          'tests/cli/e2e-check-preview.test.js',
          ...THEME_COMPAT_TESTS,
          'tests/playground/plugin-compat.e2e.test.js',
        ]);
      },
    };
  }
  if (file === 'src/cli/commands/deploy.js') {
    return {
      kind: 'ruled',
      reason: 'CLI deploy command (src/cli/commands/deploy.js)',
      isolatedFromRevs: true,
      apply(selected, classified) {
        addDeployRule(selected, classified);
      },
    };
  }
  if (file === 'src/cli/index.js' || file === 'src/cli/progress.js') {
    return {
      kind: 'ruled',
      reason: `Shared CLI entrypoint/progress (${file})`,
      isolatedFromRevs: true,
      apply(selected, classified) {
        addAllTier1(selected, classified);
        addResolved(selected, classified.allSet, [
          'tests/build/e2e.test.js',
          'tests/build/blocks-theme.e2e.test.js',
          'tests/build/gd14-metadata-discovery.e2e.test.js',
          'tests/cli/e2e-check-preview.test.js',
          'tests/playground/live-integration.test.js',
          'tests/skill/skill-build.e2e.test.js',
          'tests/public-docs/docs-build.e2e.test.js',
        ]);
      },
    };
  }

  // 7. Deploy pipeline
  if (file.startsWith('src/deploy/')) {
    const touchesManifestOrBarrel = file === 'src/deploy/manifest.js' || file === 'src/deploy/index.js';
    return {
      kind: 'ruled',
      reason: `Deploy module (${file})`,
      isolatedFromRevs: true,
      apply(selected, classified) {
        addDeployRule(selected, classified);
        if (touchesManifestOrBarrel) {
          addResolved(selected, classified.allSet, ['tests/build/e2e.test.js']);
        }
        if (file === 'src/deploy/manifest.js') {
          // preview.js reads .gutendocs/build-manifest.json without a static ESM import after GD-30
          addResolved(selected, classified.allSet, [
            'tests/build/unit.test.js',
            'tests/cli/preview.test.js',
          ]);
        }
      },
    };
  }

  // 8. Theme (bundled docs theme only; marketing uses its own standalone `landing` theme)
  if (file.startsWith('src/theme/')) {
    const isStyleCss = file === 'src/theme/style.css';
    const isThemeJson = file === 'src/theme/theme.json';
    const isTemplateOrPart = THEME_TEMPLATE_OR_PART_RE.test(file);
    if (isStyleCss || isThemeJson || isTemplateOrPart) {
      const reason = isStyleCss
        ? `Bundled theme presentation stylesheet (${file})`
        : isThemeJson
          ? `Bundled theme settings and global styles (${file})`
          : `Bundled theme template/part (${file})`;
      return {
        kind: 'ruled',
        reason,
        apply(selected, classified) {
          addFastTarget(selected, classified, 'tests/theme/theme.test.js');
          addFastTarget(selected, classified, 'tests/public-docs/sites.test.js');
          addResolved(selected, classified.allSet, [
            'tests/build/unit.test.js',
            'tests/build/redirects.test.js',
            'tests/theme/theme-live.e2e.test.js',
            'tests/public-docs/docs-build.e2e.test.js',
            'tests/blocks/code-copy-browser.test.js',
          ]);
        },
      };
    }
    return {
      kind: 'full',
      reason: `Unclassified bundled theme file changed (${file})`,
    };
  }

  // 9. Blocks (separate reader scripts, block styles, editor scripts, metadata, schema, render, and registration)
  if (file.startsWith('src/blocks/')) {
    if (file === 'src/blocks/index.js') {
      return {
        kind: 'ruled',
        reason: `Block registration and discovery barrel (${file})`,
        apply(selected, classified) {
          for (const f of getTier1ByPrefix(classified, 'tests/blocks/')) selected.add(f);
          for (const f of classified.all) {
            if (f.startsWith('tests/content/') && f.endsWith('.test.js')) selected.add(f);
          }
          addFastTarget(selected, classified, 'tests/skill/skill.test.js');
          addFastTarget(selected, classified, 'tests/public-docs/sites.test.js');
          addResolved(selected, classified.allSet, [
            'tests/cli/check.test.js',
            'tests/wp-bridge/bridge.test.js',
            'tests/build/unit.test.js',
            'tests/blocks/local-e2e.test.js',
            'tests/build/e2e.test.js',
            'tests/build/blocks-theme.e2e.test.js',
            'tests/playground/editor-browser.test.js',
            'tests/public-docs/docs-build.e2e.test.js',
            'tests/public-docs/marketing-build.e2e.test.js',
            'tests/skill/skill-build.e2e.test.js',
            'tests/blocks/code-copy-browser.test.js',
            'tests/blocks/custom-block-browser.e2e.test.js',
          ]);
        },
      };
    }

    if (file === 'src/blocks/render.js') {
      return {
        kind: 'ruled',
        reason: `Build-only block HTML renderer (${file})`,
        isolatedFromRevs: true,
        apply(selected, classified) {
          for (const f of getTier1ByPrefix(classified, 'tests/blocks/')) selected.add(f);
          for (const f of classified.all) {
            if (f.startsWith('tests/content/') && f.endsWith('.test.js')) selected.add(f);
          }
          addFastTarget(selected, classified, 'tests/skill/skill.test.js');
          addFastTarget(selected, classified, 'tests/public-docs/sites.test.js');
          addResolved(selected, classified.allSet, [
            'tests/cli/check.test.js',
            'tests/build/unit.test.js',
            'tests/blocks/local-e2e.test.js',
            'tests/build/blocks-theme.e2e.test.js',
            'tests/public-docs/docs-build.e2e.test.js',
            'tests/public-docs/marketing-build.e2e.test.js',
            'tests/skill/skill-build.e2e.test.js',
            'tests/blocks/code-copy-browser.test.js',
            'tests/blocks/custom-block-browser.e2e.test.js',
            'tests/installer/website-ui.test.js',
          ]);
        },
      };
    }

    if (file === 'src/blocks/block.schema.json') {
      return {
        kind: 'ruled',
        reason: `Authoring block JSON Schema (${file})`,
        isolatedFromRevs: true,
        apply(selected, classified) {
          for (const f of getTier1ByPrefix(classified, 'tests/blocks/')) selected.add(f);
          addFastTarget(selected, classified, 'tests/skill/skill.test.js');
          addFastTarget(selected, classified, 'tests/public-docs/sites.test.js');
        },
      };
    }

    const assetMatch = BUILTIN_BLOCK_ASSET_RE.exec(file);
    if (assetMatch && BUILTIN_BLOCK_SLUGS.has(assetMatch[1])) {
      const [, blockSlug, assetName] = assetMatch;
      if (assetName === 'view.js') {
        return {
          kind: 'ruled',
          reason: `Reader-only block view script (${file})`,
          isolatedFromRevs: true,
          apply(selected, classified) {
            addFastTarget(selected, classified, 'tests/blocks/views.test.js');
            addFastTarget(selected, classified, 'tests/blocks/registry.test.js');
            if (blockSlug === 'code') {
              addFastTarget(selected, classified, 'tests/build/unit.test.js');
              addFastTarget(selected, classified, 'tests/public-docs/sites.test.js');
              addResolved(selected, classified.allSet, [
                'tests/blocks/code-copy-browser.test.js',
                'tests/installer/website-ui.test.js',
              ]);
            }
            addResolved(selected, classified.allSet, ['tests/public-docs/docs-build.e2e.test.js']);
          },
        };
      }
      if (assetName === 'style.css') {
        return {
          kind: 'ruled',
          reason: `Block presentation stylesheet (${file})`,
          apply(selected, classified) {
            addFastTarget(selected, classified, 'tests/theme/theme.test.js');
            addFastTarget(selected, classified, 'tests/blocks/registry.test.js');
            addFastTarget(selected, classified, 'tests/public-docs/sites.test.js');
            addResolved(selected, classified.allSet, ['tests/public-docs/docs-build.e2e.test.js']);
            if (blockSlug === 'code') {
              addResolved(selected, classified.allSet, ['tests/blocks/code-copy-browser.test.js']);
            }
          },
        };
      }
      if (assetName === 'editor.js') {
        return {
          kind: 'ruled',
          reason: `Gutenberg editor-only block script (${file})`,
          isolatedFromRevs: true,
          apply(selected, classified) {
            addFastTarget(selected, classified, 'tests/blocks/content.test.js');
            addFastTarget(selected, classified, 'tests/blocks/registry.test.js');
            addResolved(selected, classified.allSet, [
              'tests/wp-bridge/bridge.test.js',
              'tests/playground/editor-browser.test.js',
            ]);
          },
        };
      }
      // block.json / gutendocs.json: shared block metadata and directive mapping
      return {
        kind: 'ruled',
        reason: `Block metadata and directive mapping (${file})`,
        apply(selected, classified) {
          for (const f of getTier1ByPrefix(classified, 'tests/blocks/')) selected.add(f);
          for (const f of classified.all) {
            if (f.startsWith('tests/content/') && f.endsWith('.test.js')) selected.add(f);
          }
          addFastTarget(selected, classified, 'tests/skill/skill.test.js');
          addFastTarget(selected, classified, 'tests/public-docs/sites.test.js');
          addResolved(selected, classified.allSet, [
            'tests/cli/check.test.js',
            'tests/wp-bridge/bridge.test.js',
            'tests/playground/editor-browser.test.js',
            'tests/build/blocks-theme.e2e.test.js',
            'tests/public-docs/docs-build.e2e.test.js',
            'tests/skill/skill-build.e2e.test.js',
            'tests/blocks/custom-block-browser.e2e.test.js',
          ]);
          if (blockSlug === 'callout' || blockSlug === 'code') {
            addResolved(selected, classified.allSet, [
              'tests/public-docs/marketing-build.e2e.test.js',
            ]);
          }
          if (blockSlug === 'code') {
            addResolved(selected, classified.allSet, ['tests/blocks/code-copy-browser.test.js']);
          }
        },
      };
    }

    return {
      kind: 'full',
      reason: `Unclassified block file changed (${file})`,
    };
  }

  // 10. Static build pipeline
  if (file === 'src/build/client.js') {
    return {
      kind: 'ruled',
      reason: `Static client runtime (${file})`,
      isolatedFromRevs: true,
      apply(selected, classified) {
        addFastTarget(selected, classified, 'tests/build/unit.test.js');
        addFastTarget(selected, classified, 'tests/build/redirects.test.js');
        addFastTarget(selected, classified, 'tests/cli/preview.test.js');
        addFastTarget(selected, classified, 'tests/theme/theme.test.js');
        addFastTarget(selected, classified, 'tests/public-docs/sites.test.js');
        addResolved(selected, classified.allSet, [
          'tests/build/e2e.test.js',
          'tests/public-docs/docs-build.e2e.test.js',
          'tests/public-docs/marketing-build.e2e.test.js',
          'tests/blocks/code-copy-browser.test.js',
          ...THEME_COMPAT_TESTS,
        ]);
      },
    };
  }
  if (file === 'src/build/search.js') {
    return {
      kind: 'ruled',
      reason: `Static search indexing module (${file})`,
      isolatedFromRevs: true,
      apply(selected, classified) {
        addFastTarget(selected, classified, 'tests/build/unit.test.js');
        addResolved(selected, classified.allSet, [
          'tests/build/e2e.test.js',
          'tests/public-docs/docs-build.e2e.test.js',
          'tests/public-docs/marketing-build.e2e.test.js',
          'tests/cli/e2e-check-preview.test.js',
          ...WRITER_PREVIEW_PARITY_TESTS,
          'tests/playground/writer-preview-browser-handoff.test.js',
        ]);
      },
    };
  }
  if (file === 'src/build/images.js') {
    return {
      kind: 'ruled',
      reason: `Responsive images module (${file})`,
      isolatedFromRevs: true,
      apply(selected, classified) {
        for (const f of getTier1ByPrefix(classified, 'tests/build/')) selected.add(f);
        addFastTarget(selected, classified, 'tests/playground/baseline-unit.test.js');
        addResolved(selected, classified.allSet, [
          'tests/build/blocks-theme.e2e.test.js',
          'tests/public-docs/docs-build.e2e.test.js',
          'tests/public-docs/marketing-build.e2e.test.js',
          'tests/playground/writer-preview-parity-root.e2e.test.js',
          'tests/playground/writer-preview-parity-subpath.e2e.test.js',
          'tests/playground/wp-baseline-parity.e2e.test.js',
        ]);
      },
    };
  }
  if (file === 'src/build/static-files.js') {
    return {
      kind: 'ruled',
      reason: `Static file copy module (${file})`,
      isolatedFromRevs: true,
      apply(selected, classified) {
        for (const f of classified.all) {
          if (f.startsWith('tests/deploy/') && f.endsWith('.test.js')) selected.add(f);
        }
        addFastTarget(selected, classified, 'tests/build/unit.test.js');
        addFastTarget(selected, classified, 'tests/installer/delivery.test.js');
        addFastTarget(selected, classified, 'tests/public-docs/sites.test.js');
        addResolved(selected, classified.allSet, [
          'tests/public-docs/marketing-build.e2e.test.js',
          'tests/public-docs/docs-build.e2e.test.js',
        ]);
      },
    };
  }
  if (file === 'src/build/redirects.js') {
    return {
      kind: 'ruled',
      reason: `Redirect stub generator (${file})`,
      isolatedFromRevs: true,
      apply(selected, classified) {
        for (const f of classified.all) {
          if (f.startsWith('tests/deploy/') && f.endsWith('.test.js')) selected.add(f);
        }
        addFastTarget(selected, classified, 'tests/build/unit.test.js');
        addFastTarget(selected, classified, 'tests/build/redirects.test.js');
        addFastTarget(selected, classified, 'tests/installer/delivery.test.js');
        addFastTarget(selected, classified, 'tests/public-docs/sites.test.js');
        addResolved(selected, classified.allSet, [
          'tests/build/e2e.test.js',
          'tests/public-docs/docs-build.e2e.test.js',
          'tests/public-docs/marketing-build.e2e.test.js',
          ...WRITER_PREVIEW_PARITY_TESTS,
          'tests/playground/writer-preview-browser-handoff.test.js',
          'tests/playground/wp-baseline-parity.e2e.test.js',
        ]);
      },
    };
  }
  if (file === 'src/build/discovery.js' || file === 'src/build/head.js') {
    return {
      kind: 'ruled',
      reason: `Metadata discovery/head module (${file})`,
      isolatedFromRevs: true,
      apply(selected, classified) {
        addFastTarget(selected, classified, 'tests/build/unit.test.js');
        addFastTarget(selected, classified, 'tests/build/gd14-metadata-discovery.test.js');
        addFastTarget(selected, classified, 'tests/public-docs/sites.test.js');
        addResolved(selected, classified.allSet, [
          'tests/build/gd14-metadata-discovery.e2e.test.js',
          'tests/build/e2e.test.js',
          'tests/public-docs/docs-build.e2e.test.js',
          'tests/public-docs/marketing-build.e2e.test.js',
          'tests/playground/writer-preview-parity-root.e2e.test.js',
          'tests/playground/writer-preview-parity-subpath.e2e.test.js',
        ]);
      },
    };
  }
  if (file === 'src/build/toc.js' || file === 'src/build/navigation.js') {
    return {
      kind: 'ruled',
      reason: `Table-of-contents/navigation module (${file})`,
      isolatedFromRevs: true,
      apply(selected, classified) {
        addFastTarget(selected, classified, 'tests/build/unit.test.js');
        addFastTarget(selected, classified, 'tests/content/graph.test.js');
        addResolved(selected, classified.allSet, [
          'tests/build/e2e.test.js',
          'tests/public-docs/docs-build.e2e.test.js',
          'tests/public-docs/marketing-build.e2e.test.js',
          ...THEME_COMPAT_TESTS,
          'tests/playground/writer-preview-parity-root.e2e.test.js',
          'tests/playground/writer-preview-parity-subpath.e2e.test.js',
          'tests/playground/writer-preview-browser-handoff.test.js',
        ]);
      },
    };
  }
  if (file.startsWith('src/build/')) {
    return {
      kind: 'ruled',
      reason: `Static build module (${file})`,
      apply(selected, classified) {
        for (const f of getTier1ByPrefix(classified, 'tests/build/')) selected.add(f);
        addFastTarget(selected, classified, 'tests/skill/skill.test.js');
        addFastTarget(selected, classified, 'tests/public-docs/sites.test.js');
        addFastTarget(selected, classified, 'tests/installer/delivery.test.js');
        addResolved(selected, classified.allSet, [
          'tests/deploy/redirects.test.js',
          'tests/cli/preview.test.js',
          'tests/build/e2e.test.js',
          ...WRITER_PREVIEW_PARITY_TESTS,
          'tests/build/blocks-theme.e2e.test.js',
          'tests/build/gd14-metadata-discovery.e2e.test.js',
          'tests/blocks/local-e2e.test.js',
          'tests/cli/e2e-check-preview.test.js',
          'tests/public-docs/marketing-build.e2e.test.js',
          'tests/public-docs/docs-build.e2e.test.js',
          'tests/skill/skill-build.e2e.test.js',
          ...THEME_COMPAT_TESTS,
          'tests/playground/plugin-compat.e2e.test.js',
        ]);
        addProgressCliTests(selected, classified.allSet);
      },
    };
  }

  // 11. Playground & WP bridge (narrow allowlist vs shared bootstrap FULL)
  if (file.startsWith('src/playground/') || file.startsWith('src/wp-bridge/')) {
    if (WRITER_PREVIEW_NARROW_FILES.has(file)) {
      return {
        kind: 'ruled',
        reason: `Saved-page writer preview module (${file})`,
        isolatedFromRevs: true,
        apply(selected, classified) {
          addResolved(selected, classified.allSet, [
            'tests/playground/writer-preview-unit.test.js',
            'tests/playground/writer-preview-http.test.js',
            'tests/playground/gateway-static.test.js',
            'tests/playground/live-refresh-unit.test.js',
            'tests/wp-bridge/writer-preview.test.js',
            'tests/cli/cli.test.js',
            'tests/cli/preview.test.js',
            ...WRITER_PREVIEW_PARITY_TESTS,
            ...WRITER_PREVIEW_BROWSER_TESTS,
          ]);
        },
      };
    }
    if (WRITER_PREVIEW_BRIDGE_FILES.has(file)) {
      return {
        kind: 'ruled',
        reason: `Writer preview WordPress bridge module (${file})`,
        isolatedFromRevs: true,
        apply(selected, classified) {
          for (const f of classified.all) {
            if (f.startsWith('tests/wp-bridge/') && f.endsWith('.test.js')) selected.add(f);
          }
          addResolved(selected, classified.allSet, [
            'tests/playground/writer-preview-unit.test.js',
            'tests/playground/writer-preview-http.test.js',
            ...GD29_REFRESH_BROWSER_TESTS,
            'tests/playground/editor-browser.test.js',
            ...WRITER_PREVIEW_BROWSER_TESTS,
            'tests/playground/live-integration.test.js',
          ]);
        },
      };
    }
    if (
      PLAYGROUND_NARROW_FILES.has(file) ||
      file.startsWith('src/wp-bridge/assets/') ||
      WP_BRIDGE_NARROW_PHP.has(file)
    ) {
      return {
        kind: 'ruled',
        reason: `Editor/sync/REST/IPC/metadata module (${file})`,
        isolatedFromRevs: true,
        apply(selected, classified) {
          for (const f of getTier1ByPrefix(classified, 'tests/playground/')) selected.add(f);
          for (const f of classified.all) {
            if (f.startsWith('tests/wp-bridge/') && f.endsWith('.test.js')) selected.add(f);
          }
          for (const f of getTier1ByPrefix(classified, 'tests/cli/')) selected.add(f);
          addResolved(selected, classified.allSet, [
            'tests/playground/live-integration.test.js',
            ...THEME_COMPAT_TESTS,
            'tests/playground/plugin-compat.e2e.test.js',
            'tests/playground/gd14-live-e2e.test.js',
            'tests/playground/editor-browser.test.js',
            ...GD29_REFRESH_BROWSER_TESTS,
            ...WRITER_PREVIEW_BROWSER_TESTS,
            'tests/cli/e2e-check-preview.test.js',
          ]);
          if (file === 'src/playground/gateway.js') {
            addResolved(selected, classified.allSet, WRITER_PREVIEW_PARITY_TESTS);
          }
          if (file === 'src/wp-bridge/includes/document-metadata.php') {
            addResolved(selected, classified.allSet, [
              'tests/build/gd14-metadata-discovery.e2e.test.js',
              'tests/build/e2e.test.js',
              'tests/build/blocks-theme.e2e.test.js',
            ]);
          }
        },
      };
    }
    if (PLAYGROUND_BOOTSTRAP_FULL_FILES.has(file)) {
      return {
        kind: 'full',
        reason: `Shared Playground/bridge bootstrap file changed (${file})`,
      };
    }
    return {
      kind: 'full',
      reason: `Unclassified Playground/bridge file changed (${file})`,
    };
  }

  // 12. Content & config
  if (file === 'src/content/roundtrip.js') {
    return {
      kind: 'ruled',
      reason: 'Content round-trip module (src/content/roundtrip.js)',
      isolatedFromRevs: true,
      apply(selected, classified) {
        for (const f of classified.all) {
          if (f.startsWith('tests/content/') && f.endsWith('.test.js')) selected.add(f);
        }
        addResolved(selected, classified.allSet, [
          'tests/cli/check.test.js',
          'tests/cli/cli.test.js',
          'tests/cli/e2e-check-preview.test.js',
        ]);
      },
    };
  }
  if (file === 'src/content/headings.js') {
    return {
      kind: 'ruled',
      reason: 'Content heading ID/extraction module (src/content/headings.js)',
      isolatedFromRevs: true,
      apply(selected, classified) {
        for (const f of classified.all) {
          if (f.startsWith('tests/content/') && f.endsWith('.test.js')) selected.add(f);
        }
        addFastTarget(selected, classified, 'tests/build/unit.test.js');
        addFastTarget(selected, classified, 'tests/cli/check.test.js');
        addResolved(selected, classified.allSet, [
          'tests/build/e2e.test.js',
          'tests/blocks/local-e2e.test.js',
          'tests/public-docs/docs-build.e2e.test.js',
          'tests/public-docs/marketing-build.e2e.test.js',
          'tests/playground/writer-preview-parity-root.e2e.test.js',
          'tests/playground/writer-preview-parity-subpath.e2e.test.js',
          'tests/playground/writer-preview-browser-handoff.test.js',
        ]);
      },
    };
  }
  if (file === 'src/content/check.js') {
    return {
      kind: 'ruled',
      reason: 'Leaf content check module (src/content/check.js)',
      isolatedFromRevs: true,
      apply(selected, classified) {
        for (const f of classified.all) {
          if (f.startsWith('tests/content/') && f.endsWith('.test.js')) selected.add(f);
        }
        addResolved(selected, classified.allSet, [
          'tests/cli/check.test.js',
          'tests/cli/cli.test.js',
          'tests/cli/e2e-check-preview.test.js',
        ]);
      },
    };
  }
  if (file.startsWith('src/content/') || file.startsWith('src/config/')) {
    return {
      kind: 'ruled',
      reason: `Core content/config module (${file})`,
      apply(selected, classified) {
        addAllTier1(selected, classified);
        const exclude = new Set();
        if (classified.allSet.has('tests/theme/theme-live.e2e.test.js')) {
          exclude.add('tests/theme/theme-live.e2e.test.js');
        } else if (classified.tier2Set.has('tests/theme/theme.test.js')) {
          exclude.add('tests/theme/theme.test.js');
        }
        addAllTier2(selected, classified, exclude);
        addAllTier3(selected, classified);
      },
    };
  }

  return {
    kind: 'unruled',
    reason: `No manifest rule for ${file}`,
  };
}

function shouldStopRevEdgeForRuledFile(changedFile, edgeTarget) {
  if (BARREL_FILES.has(edgeTarget)) return true;
  if (changedFile === 'src/cli/help.js' && edgeTarget.startsWith('src/cli/commands/')) return true;
  if (PLAYGROUND_NARROW_FILES.has(changedFile) && edgeTarget === 'src/playground/runner.js') {
    return true;
  }
  if (
    WRITER_PREVIEW_NARROW_FILES.has(changedFile) &&
    (edgeTarget === 'src/playground/gateway.js' || edgeTarget === 'src/cli/commands/edit.js')
  ) {
    return true;
  }
  if (
    changedFile.startsWith('src/deploy/') &&
    (edgeTarget === 'src/build/staging.js' ||
      (edgeTarget === 'src/cli/commands/preview.js' && changedFile !== 'src/deploy/manifest.js'))
  ) {
    return true;
  }
  return false;
}

function collectReverseImporters(startFile, importGraph, { stopPredicate } = {}) {
  const reachedTests = new Set();
  const reachedSrc = new Set();
  const visited = new Set([startFile]);
  const queue = [...(importGraph.importers.get(startFile) ?? [])];

  while (queue.length > 0) {
    const current = queue.shift();
    if (visited.has(current)) continue;
    visited.add(current);

    if (current.endsWith('.test.js')) {
      reachedTests.add(current);
      continue;
    }
    if (current.startsWith('src/')) {
      reachedSrc.add(current);
      if (stopPredicate && stopPredicate(current)) continue;
    }
    const next = importGraph.importers.get(current);
    if (next) {
      for (const imp of next) {
        if (!visited.has(imp)) queue.push(imp);
      }
    }
  }

  return { reachedTests, reachedSrc };
}

function buildOmittedGroups(tierFiles, selectedSet, mode) {
  if (mode === 'full') return [];
  const omitted = tierFiles.filter((f) => !selectedSet.has(f));
  if (omitted.length === 0) return [];
  const grouped = new Map();
  for (const file of omitted) {
    const group = DOMAIN_GROUPS[file] ?? 'other-e2e';
    if (!grouped.has(group)) grouped.set(group, []);
    grouped.get(group).push(file);
  }
  return [...grouped.entries()]
    .sort(([a], [b]) => codepointCompare(a, b))
    .map(([group, files]) => ({ group, files }));
}

function buildFullSelection(classified, {
  mode,
  base = null,
  extraBases = [],
  changedFiles = [],
  fallbackReason = null,
  escalated = false,
  reasons = [],
}) {
  return {
    mode: 'full',
    requestedMode: mode,
    fallback: Boolean(fallbackReason),
    fallbackReason,
    escalated,
    base,
    extraBases: [...extraBases],
    changedFiles: [...changedFiles].sort(codepointCompare),
    deletedTestFiles: [],
    tier1: [...classified.tier1],
    tier2: [...classified.tier2],
    tier3: [...classified.tier3],
    selected: [...classified.tier1, ...classified.tier2, ...classified.tier3],
    omittedTier2Groups: [],
    omittedTier3Groups: [],
    omittedReason: null,
    reasons: reasons.length > 0 ? reasons : fallbackReason ? [fallbackReason] : ['Full suite requested'],
  };
}

/**
 * Select Tier 1, Tier 2 (headless Playground/build, LPT), and Tier 3 (browser E2E, LPT)
 * test files for a set of changed repository paths using the hybrid explicit manifest +
 * static ESM import graph strategy.
 * Always falls back conservatively to FULL on ambiguity, unknown impact, or errors.
 */
export function selectTests({
  repoRoot,
  mode = 'select',
  changedFiles = null,
  extraFileSets = [],
  base = null,
  extraBases = [],
  allTests = null,
  classified: preClassified = null,
  importGraph = null,
  allowEmptySelection = false,
} = {}) {
  const discovered = allTests ?? discoverTests(repoRoot);
  const classified = preClassified ?? classifyTests(discovered);

  if (mode === 'full') {
    return buildFullSelection(classified, {
      mode: 'full',
      base,
      extraBases,
      changedFiles: Array.isArray(changedFiles) ? changedFiles : [],
      reasons: ['Full suite explicitly requested'],
    });
  }

  if (mode === 'fast' || mode === 'tier1') {
    return {
      mode,
      requestedMode: mode,
      fallback: false,
      fallbackReason: null,
      escalated: false,
      base: null,
      extraBases: [],
      changedFiles: [],
      deletedTestFiles: [],
      tier1: [...classified.tier1],
      tier2: [],
      tier3: [],
      selected: [...classified.tier1],
      omittedTier2Groups: buildOmittedGroups(classified.tier2, classified.tier1Set, mode),
      omittedTier3Groups: buildOmittedGroups(classified.tier3, classified.tier1Set, mode),
      omittedReason: `${mode === 'fast' ? 'Fast' : 'Tier 1'} mode skips all Tier 2 and Tier 3 E2E tests (never stamps git push)`,
      reasons: [`${mode === 'fast' ? 'Fast' : 'Tier 1'} mode runs all Tier 1 non-Playground tests`],
    };
  }

  if (mode === 'tier2') {
    return {
      mode: 'tier2',
      requestedMode: 'tier2',
      fallback: false,
      fallbackReason: null,
      escalated: false,
      base: null,
      extraBases: [],
      changedFiles: [],
      deletedTestFiles: [],
      tier1: [],
      tier2: [...classified.tier2],
      tier3: [],
      selected: [...classified.tier2],
      omittedTier2Groups: [],
      omittedTier3Groups: buildOmittedGroups(classified.tier3, classified.tier2Set, 'tier2'),
      omittedReason: 'Tier 2 mode runs only headless Playground/build E2E tests (never stamps git push)',
      reasons: ['Tier 2 mode runs all Tier 2 headless E2E tests'],
    };
  }

  if (mode === 'tier3') {
    return {
      mode: 'tier3',
      requestedMode: 'tier3',
      fallback: false,
      fallbackReason: null,
      escalated: false,
      base: null,
      extraBases: [],
      changedFiles: [],
      deletedTestFiles: [],
      tier1: [],
      tier2: [],
      tier3: [...classified.tier3],
      selected: [...classified.tier3],
      omittedTier2Groups: buildOmittedGroups(classified.tier2, classified.tier3Set, 'tier3'),
      omittedTier3Groups: [],
      omittedReason: 'Tier 3 mode runs only Chromium browser E2E tests (never stamps git push)',
      reasons: ['Tier 3 mode runs all Tier 3 browser E2E tests'],
    };
  }

  try {
    if (!Array.isArray(changedFiles)) {
      return buildFullSelection(classified, {
        mode,
        base,
        extraBases,
        fallbackReason: 'Changed file list was unavailable; falling back to full suite',
      });
    }

    const normalizedPrimary = [];
    for (const raw of changedFiles) {
      const norm = normalizeRepoPath(raw);
      if (!norm) {
        return buildFullSelection(classified, {
          mode,
          base,
          extraBases,
          fallbackReason: `Invalid changed path '${String(raw)}'; falling back to full suite`,
        });
      }
      normalizedPrimary.push(norm);
    }

    const normalizedExtras = [];
    for (const side of extraFileSets) {
      const normSide = [];
      for (const raw of side) {
        const norm = normalizeRepoPath(raw);
        if (!norm) {
          return buildFullSelection(classified, {
            mode,
            base,
            extraBases,
            fallbackReason: `Invalid extra-base changed path '${String(raw)}'; falling back to full suite`,
          });
        }
        normSide.push(norm);
      }
      normalizedExtras.push(normSide);
    }

    const allChanged = [
      ...new Set([
        ...normalizedPrimary,
        ...normalizedExtras.flat(),
      ]),
    ].sort(codepointCompare);

    if (allChanged.length === 0 && !allowEmptySelection) {
      return buildFullSelection(classified, {
        mode,
        base,
        extraBases,
        changedFiles: [],
        fallbackReason: 'No changed files detected relative to diff base; falling back to full suite',
      });
    }

    // Two-sided merge escalation check (bin/merge passes both sides via --base + --extra-base).
    if (normalizedExtras.length > 0) {
      const mergeCheck = evaluateTwoSidedMerge(normalizedPrimary, normalizedExtras);
      if (mergeCheck.escalateToFull) {
        return buildFullSelection(classified, {
          mode,
          base,
          extraBases,
          changedFiles: allChanged,
          fallbackReason: mergeCheck.reason,
          escalated: true,
          reasons: [mergeCheck.reason],
        });
      }
    }

    const graph = importGraph ?? buildImportGraph(repoRoot);
    const selected = new Set();
    const deletedTestFiles = [];
    const reasons = [];

    // Always include baseline (and hygiene when present).
    for (const always of ['tests/baseline.test.js', 'tests/hygiene.test.js']) {
      if (classified.allSet.has(always)) selected.add(always);
    }

    for (const file of allChanged) {
      // Changed test file always runs itself.
      if (
        file.startsWith('tests/') &&
        !file.startsWith('tests/runner/') &&
        file.endsWith('.test.js')
      ) {
        if (classified.allSet.has(file)) {
          selected.add(file);
          reasons.push(`Changed test runs itself (${file})`);
        } else {
          deletedTestFiles.push(file);
          reasons.push(`Deleted test recorded (${file})`);
        }
        continue;
      }

      // Changed fixture directory -> tests referencing tests/fixtures/<name> (transitively).
      if (file.startsWith('tests/fixtures/')) {
        const parts = file.split('/');
        if (parts.length < 3) {
          return buildFullSelection(classified, {
            mode,
            base,
            extraBases,
            changedFiles: allChanged,
            fallbackReason: `Unscoped fixture change (${file}); falling back to full suite`,
          });
        }
        const fixtureKey = `tests/fixtures/${parts[2]}`;
        const users = graph.fixtureUsers.get(fixtureKey);
        if (!users || users.size === 0) {
          return buildFullSelection(classified, {
            mode,
            base,
            extraBases,
            changedFiles: allChanged,
            fallbackReason: `No test consumers found for fixture ${fixtureKey}; falling back to full suite`,
          });
        }
        for (const testFile of users) {
          if (classified.allSet.has(testFile)) selected.add(testFile);
        }
        reasons.push(`Fixture ${fixtureKey} consumers (${file})`);
        continue;
      }

      // Changed non-test helper under tests/ (outside tests/runner/ and tests/fixtures/).
      if (file.startsWith('tests/') && !file.startsWith('tests/runner/')) {
        if (/\.(?:js|mjs)$/.test(file)) {
          const { reachedTests } = collectReverseImporters(file, graph);
          const existing = [...reachedTests].filter((t) => classified.allSet.has(t));
          if (existing.length === 0) {
            return buildFullSelection(classified, {
              mode,
              base,
              extraBases,
              changedFiles: allChanged,
              fallbackReason: `No importing tests found for test helper ${file}; falling back to full suite`,
            });
          }
          for (const t of existing) selected.add(t);
          reasons.push(`Test helper reverse importers (${file})`);
          continue;
        }
        return buildFullSelection(classified, {
          mode,
          base,
          extraBases,
          changedFiles: allChanged,
          fallbackReason: `Unmapped test asset (${file}); falling back to full suite`,
        });
      }

      // Explicit manifest rule lookup
      const rule = matchManifestRule(file);
      if (rule.kind === 'full') {
        return buildFullSelection(classified, {
          mode,
          base,
          extraBases,
          changedFiles: allChanged,
          fallbackReason: rule.reason,
          escalated: true,
          reasons: [rule.reason],
        });
      }

      if (rule.kind === 'ruled') {
        rule.apply(selected, classified);
        reasons.push(rule.reason);

        // Augment with static ESM reverse dependencies (bounded by barrel & isolation rules).
        if (/\.(?:js|mjs)$/.test(file) && file.startsWith('src/')) {
          const { reachedTests } = collectReverseImporters(file, graph, {
            stopPredicate: (target) => shouldStopRevEdgeForRuledFile(file, target),
          });
          const directImporters = graph.importers.get(file) ?? new Set();
          for (const t of reachedTests) {
            if (!classified.allSet.has(t)) continue;
            if (directImporters.has(t) || !rule.isolatedFromRevs || classified.tier1Set.has(t)) {
              selected.add(t);
            }
          }
        }
        continue;
      }

      // Unruled file: trace static ESM reverse deps for src/ JS files; otherwise FULL fallback.
      if (file.startsWith('src/') && /\.(?:js|mjs)$/.test(file)) {
        const { reachedTests, reachedSrc } = collectReverseImporters(file, graph, {
          stopPredicate: (target) => BARREL_FILES.has(target) || target === 'src/cli/commands/preview.js',
        });
        let appliedAny = false;
        for (const t of reachedTests) {
          if (classified.allSet.has(t)) {
            selected.add(t);
            appliedAny = true;
          }
        }
        for (const srcDep of reachedSrc) {
          const depRule = matchManifestRule(srcDep);
          if (depRule.kind === 'full') {
            return buildFullSelection(classified, {
              mode,
              base,
              extraBases,
              changedFiles: allChanged,
              fallbackReason: `${file} feeds shared/bootstrap module ${srcDep} (${depRule.reason})`,
              escalated: true,
              reasons: [`Indirect impact via ${srcDep}: ${depRule.reason}`],
            });
          }
          if (depRule.kind === 'ruled') {
            depRule.apply(selected, classified);
            reasons.push(`Indirect impact of ${file} via ${srcDep}: ${depRule.reason}`);
            appliedAny = true;
          }
        }
        if (!appliedAny) {
          return buildFullSelection(classified, {
            mode,
            base,
            extraBases,
            changedFiles: allChanged,
            fallbackReason: `Unmapped source file with no reverse importers (${file}); falling back to full suite`,
          });
        }
        continue;
      }

      return buildFullSelection(classified, {
        mode,
        base,
        extraBases,
        changedFiles: allChanged,
        fallbackReason: `Unknown/unmapped path (${file}); falling back to full suite`,
      });
    }

    const tier1 = classified.tier1.filter((f) => selected.has(f));
    const tier2 = classified.tier2.filter((f) => selected.has(f));
    const tier3 = classified.tier3.filter((f) => selected.has(f));
    const finalSelectedSet = new Set([...tier1, ...tier2, ...tier3]);
    const omittedTier2Groups = buildOmittedGroups(classified.tier2, finalSelectedSet, 'select');
    const omittedTier3Groups = buildOmittedGroups(classified.tier3, finalSelectedSet, 'select');
    const omittedReason =
      omittedTier2Groups.length > 0 || omittedTier3Groups.length > 0
        ? 'Not affected by changed paths (manifest + static ESM reverse dependency graph)'
        : null;

    return {
      mode: 'select',
      requestedMode: mode,
      fallback: false,
      fallbackReason: null,
      escalated: false,
      base,
      extraBases: [...extraBases],
      changedFiles: allChanged,
      deletedTestFiles: deletedTestFiles.sort(codepointCompare),
      tier1,
      tier2,
      tier3,
      selected: [...tier1, ...tier2, ...tier3],
      omittedTier2Groups,
      omittedTier3Groups,
      omittedReason,
      reasons: [...new Set(reasons)],
    };
  } catch (err) {
    return buildFullSelection(classified, {
      mode,
      base,
      extraBases,
      fallbackReason: `Selection error (${err?.message || String(err)}); falling back to full suite`,
    });
  }
}

/**
 * Compute exact sorted repository input paths per test file by reusing a single
 * `classifyTests` and `buildImportGraph` across `selectTests` for each path in `repoPaths`.
 * Every FULL fallback automatically adds that path to every test file's input set.
 */
export function computeTestInputSets({
  repoRoot,
  repoPaths = [],
  allTests = null,
  importGraph = null,
} = {}) {
  const discovered = allTests ?? discoverTests(repoRoot);
  const classified = classifyTests(discovered);
  const graph = importGraph ?? buildImportGraph(repoRoot);
  const inputSets = new Map();
  for (const testFile of classified.all) {
    inputSets.set(testFile, new Set());
  }

  const uniquePaths = [...new Set(repoPaths)].sort(codepointCompare);
  for (const repoPath of uniquePaths) {
    const sel = selectTests({
      repoRoot,
      mode: 'select',
      changedFiles: [repoPath],
      allTests: discovered,
      classified,
      importGraph: graph,
      allowEmptySelection: false,
    });
    for (const testFile of sel.selected) {
      let bucket = inputSets.get(testFile);
      if (!bucket) {
        bucket = new Set();
        inputSets.set(testFile, bucket);
      }
      bucket.add(repoPath);
    }
  }

  const result = new Map();
  for (const [testFile, paths] of inputSets.entries()) {
    result.set(testFile, [...paths].sort(codepointCompare));
  }
  return result;
}

/**
 * End-to-end helper that resolves changed files from explicit `--files` or git diff
 * and returns the selection result.
 */
export function resolveSelection({
  repoRoot,
  mode = 'select',
  base = null,
  extraBases = [],
  explicitFiles = null,
  execGit,
  allTests = null,
  importGraph = null,
} = {}) {
  const discovered = allTests ?? discoverTests(repoRoot);
  const classified = classifyTests(discovered);

  if (mode === 'full') {
    return buildFullSelection(classified, {
      mode: 'full',
      base,
      extraBases,
      reasons: ['Full suite explicitly requested'],
    });
  }

  if (mode === 'fast' || mode === 'tier1' || mode === 'tier2' || mode === 'tier3') {
    return selectTests({
      repoRoot,
      mode,
      allTests: discovered,
      classified,
      importGraph,
    });
  }

  if (Array.isArray(explicitFiles)) {
    return selectTests({
      repoRoot,
      mode,
      changedFiles: explicitFiles,
      base: base ?? 'explicit --files',
      extraBases,
      allTests: discovered,
      importGraph,
    });
  }

  const detected = detectChangedFiles({ repoRoot, base, extraBases, execGit });
  if (!detected.ok) {
    return buildFullSelection(classified, {
      mode,
      base: detected.base,
      extraBases: detected.extraBases,
      fallbackReason: detected.fallbackReason,
    });
  }

  return selectTests({
    repoRoot,
    mode,
    changedFiles: detected.files,
    extraFileSets: detected.extraFileSets,
    base: detected.base,
    extraBases: detected.extraBases,
    allTests: discovered,
    importGraph,
  });
}

/**
 * Format a concise, human-readable selection summary for CLI output and `--explain`.
 */
export function formatSelectionSummary(selection) {
  const lines = [];
  const headerBits = [`mode=${selection.mode}`];
  if (selection.requestedMode && selection.requestedMode !== selection.mode) {
    headerBits.push(`requested=${selection.requestedMode}`);
  }
  if (selection.base) headerBits.push(`base=${selection.base}`);
  if (selection.extraBases?.length) {
    headerBits.push(`extraBase=${selection.extraBases.join(',')}`);
  }
  if (selection.changedFiles?.length) {
    headerBits.push(`changed=${selection.changedFiles.length}`);
  }
  lines.push(`==> Test selection (${headerBits.join(', ')})`);

  if (selection.fallback && selection.fallbackReason) {
    lines.push(`    Fallback to FULL: ${selection.fallbackReason}`);
  } else if (selection.escalated && selection.reasons?.length) {
    lines.push(`    Escalated to FULL: ${selection.reasons.join('; ')}`);
  }

  if (selection.changedFiles?.length) {
    const sample = selection.changedFiles.slice(0, 8).join(', ');
    const more =
      selection.changedFiles.length > 8
        ? ` (+${selection.changedFiles.length - 8} more)`
        : '';
    lines.push(`    Changed: ${sample}${more}`);
  }

  if (selection.deletedTestFiles?.length) {
    lines.push(`    Deleted tests: ${selection.deletedTestFiles.join(', ')}`);
  }

  const t1Preview =
    selection.tier1.length <= 12
      ? selection.tier1.join(', ') || '(none)'
      : `${selection.tier1.slice(0, 6).join(', ')} (+${selection.tier1.length - 6} more)`;
  lines.push(`    Tier 1 (fast): ${selection.tier1.length} file(s) - ${t1Preview}`);

  const t2Preview =
    selection.tier2.length > 0 ? selection.tier2.join(', ') : '(none)';
  lines.push(`    Tier 2 (heavy, LPT order): ${selection.tier2.length} file(s) - ${t2Preview}`);

  const tier3 = selection.tier3 ?? [];
  const t3Preview = tier3.length > 0 ? tier3.join(', ') : '(none)';
  lines.push(`    Tier 3 (browser, LPT order): ${tier3.length} file(s) - ${t3Preview}`);

  if (selection.omittedTier2Groups?.length) {
    const groups = selection.omittedTier2Groups
      .map((g) => `${g.group} (${g.files.length})`)
      .join(', ');
    lines.push(`    Omitted Tier 2: ${groups}${selection.omittedReason ? ` - ${selection.omittedReason}` : ''}`);
  }

  if (selection.omittedTier3Groups?.length) {
    const groups = selection.omittedTier3Groups
      .map((g) => `${g.group} (${g.files.length})`)
      .join(', ');
    lines.push(`    Omitted Tier 3: ${groups}${selection.omittedReason ? ` - ${selection.omittedReason}` : ''}`);
  }

  return lines.join('\n');
}
