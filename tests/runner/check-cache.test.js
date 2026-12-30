import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  computeProjectState,
  evaluateCheckCache,
  invalidateCheckCache,
  isTimeoutOnlyFailureReport,
  pruneCheckCache,
  recordCheckResult,
  resolveCheckCacheDir,
} from './check-cache.js';
import { readFileCache } from './file-cache.js';
import {
  cloneFixtureRepo,
  hasInternalBinScripts,
  seedNodeModulesStamp,
  withTempDirAsync,
  writeFile,
} from './fixture-helpers.js';

async function runPoolSettled(items, concurrency, fn) {
  const limit = Math.min(Math.max(1, Math.floor(concurrency) || 1), items.length);
  let nextIdx = 0;
  const errors = [];
  const workers = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) break;
      try {
        await fn(items[idx], idx);
      } catch (err) {
        errors.push({ idx, err });
      }
    }
  });
  await Promise.allSettled(workers);
  if (errors.length > 0) {
    errors.sort((a, b) => a.idx - b.idx);
    throw new AggregateError(
      errors.map((e) => e.err),
      errors.map((e) => `group ${e.idx + 1}: ${e.err?.message || String(e.err)}`).join('\n'),
    );
  }
}

function seedTimeoutFixture(fx) {
  const { repoDir, markerDir } = fx;
  const paths = {
    stampPath: path.join(repoDir, '.git', 'check-passed'),
    passFastLog: path.join(markerDir, 'pass-fast.log'),
    timeoutALog: path.join(markerDir, 'timeout-a.log'),
    timeoutAFlag: path.join(markerDir, 'timeout-a-flag'),
    assertAFlag: path.join(markerDir, 'assert-a-flag'),
    assertThenTimeoutAFlag: path.join(markerDir, 'assert-then-timeout-a-flag'),
    assertThenTimeoutCount: path.join(markerDir, 'assert-then-timeout-count'),
    hangT2Flag: path.join(markerDir, 'hang-t2-flag'),
    hardTimeoutT2Flag: path.join(markerDir, 'hard-timeout-t2-flag'),
    resetLogs() {
      fx.resetMarkers();
      rmSync(this.passFastLog, { force: true });
      rmSync(this.timeoutALog, { force: true });
    },
    commitTouch(relPaths, tag) {
      for (const rel of relPaths) {
        const abs = path.join(repoDir, rel);
        writeFileSync(abs, `${readFileSync(abs, 'utf8')}// ${tag}\n`, 'utf8');
      }
      fx.git(['add', ...relPaths]);
      fx.git(['commit', '-m', tag]);
      return {
        head: fx.git(['rev-parse', 'HEAD']).trim(),
        tree: fx.git(['rev-parse', 'HEAD^{tree}']).trim(),
      };
    },
  };
  writeFile(
    repoDir,
    'src/playground/wp-version.js',
    `export async function resolveWordPressVersion() { return { resolved: '6.8.1' }; }
export function findAnyCachedWordPressVersion() { return '6.8.1'; }
`,
  );
  writeFile(
    repoDir,
    'src/config/index.js',
    `export function isValidExactWordPressVersion(v) { return /^\\d+\\.\\d+(?:\\.\\d+)?$/.test(String(v)); }
`,
  );
  writeFile(
    repoDir,
    'tests/installer/pass-fast.test.js',
    `import { appendFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
test('pass-fast', () => {
  const m = process.env.GD_FX_MARKERS_DIR;
  if (m) appendFileSync(path.join(m, 'pass-fast.log'), 'ran\\n');
});
`,
  );
  writeFile(
    repoDir,
    'tests/cli/timeout-a.test.js',
    `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
test('timeout-a', { timeout: 120 }, async () => {
  const m = process.env.GD_FX_MARKERS_DIR;
  if (m) appendFileSync(path.join(m, 'timeout-a.log'), 'ran\\n');
  if (m && existsSync(path.join(m, 'assert-then-timeout-a-flag'))) {
    const cntPath = path.join(m, 'assert-then-timeout-count');
    const n = existsSync(cntPath) ? Number(readFileSync(cntPath, 'utf8')) : 0;
    writeFileSync(cntPath, String(n + 1), 'utf8');
    if (n === 0) throw new Error('attempt-1 assertion before attempt-2 timeout');
    await new Promise(() => {});
  }
  if (m && existsSync(path.join(m, 'assert-a-flag'))) throw new Error('real assertion error in timeout-a');
  if (m && existsSync(path.join(m, 'timeout-a-flag'))) await new Promise(() => {});
});
`,
  );
  writeFile(
    repoDir,
    'tests/build/e2e.test.js',
    `import { appendFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
test('tier2-hangable', async () => {
  const m = process.env.GD_FX_MARKERS_DIR;
  if (m) appendFileSync(path.join(m, 'tier2.log'), 'ran\\n');
  if (m && existsSync(path.join(m, 'hard-timeout-t2-flag'))) {
    const iv = setInterval(() => { process.stdout.write('still-working\\n'); }, 80);
    await new Promise(() => { void iv; });
  }
  if (m && existsSync(path.join(m, 'hang-t2-flag'))) await new Promise(() => {});
  if (m && existsSync(path.join(m, 'fail-t2'))) throw new Error('tier2 assertion failure');
});
`,
  );
  fx.git(['add', '.']);
  fx.git(['commit', '-m', 'seed timeout recovery fixture']);
  return paths;
}

test('check-cache E2E groups run independently (repeat, dirty->commit, cross-worktree merge/deploy, guards, failing --force invalidation, timeout-only recovery)', { skip: !hasInternalBinScripts }, async () => {
  const groups = [
    async () => {
      const fx = await cloneFixtureRepo({ preChecked: true, prefix: 'gd-cc-basic-' });
      try {
        const { repoDir: mainWt, env, cacheDir, parent } = fx;
        const stampPath = path.join(mainWt, '.git', 'check-passed');
        assert.equal(resolveCheckCacheDir(mainWt, env), path.join(mainWt, '.git', 'gutendocs-check-cache'));

        // 1. Repeat bin/check on unchanged clean HEAD skips both tiers
        fx.resetMarkers();
        const repeat = await fx.runCmdAsync('bash', ['bin/check']);
        assert.equal(repeat.status, 0, repeat.stderr + repeat.stdout);
        assert.equal(fx.countLines(fx.tier1Marker), 0);
        assert.equal(fx.countLines(fx.tier2Marker), 0);
        const head1 = fx.git(['rev-parse', 'HEAD']).trim();
        assert.equal(readFileSync(stampPath, 'utf8').trim(), head1);
        assert.equal(fx.runPrePush(head1).status, 0);

        // 2. Dirty working tree check runs tests without stamping; committing exact bytes hits cache and stamps
        fx.git(['checkout', '-b', 'feat-dirty']);
        writeFile(mainWt, 'AGENTS.md', '# Agents updated\n');
        const cacheEntriesBeforeDirtyExplain = readdirSync(cacheDir).sort();
        const statusBeforeDirtyExplain = fx.git(['status', '--porcelain']);
        const dirtyExplain = await fx.runCmdAsync('bash', ['bin/check', '--explain']);
        assert.equal(dirtyExplain.status, 0, dirtyExplain.stderr + dirtyExplain.stdout);
        assert.match(dirtyExplain.stdout, /Check cache: uncacheable/);
        assert.equal(fx.git(['status', '--porcelain']), statusBeforeDirtyExplain);
        assert.deepEqual(readdirSync(cacheDir).sort(), cacheEntriesBeforeDirtyExplain);

        fx.resetMarkers();
        rmSync(stampPath, { force: true });
        const dirtyCheck = await fx.runCmdAsync('bash', ['bin/check']);
        assert.equal(dirtyCheck.status, 0, dirtyCheck.stderr + dirtyCheck.stdout);
        assert.equal(fx.countLines(fx.tier1Marker), 1);
        assert.equal(fx.countLines(fx.tier2Marker), 0);
        assert.equal(existsSync(stampPath), false, 'dirty working tree must never stamp');

        fx.git(['add', 'AGENTS.md']);
        fx.git(['commit', '-m', 'update agents']);
        const featHead = fx.git(['rev-parse', 'HEAD']).trim();

        const cacheEntriesBeforeExplain = readdirSync(cacheDir).sort();
        const cleanExplain = await fx.runCmdAsync('bash', ['bin/check', '--explain']);
        assert.equal(cleanExplain.status, 0, cleanExplain.stderr + cleanExplain.stdout);
        assert.match(cleanExplain.stdout, /Check cache: HIT/);
        assert.equal(existsSync(stampPath), false);
        assert.deepEqual(readdirSync(cacheDir).sort(), cacheEntriesBeforeExplain);

        const partialExplain = await fx.runCmdAsync('bash', ['bin/check', '--full', '--explain']);
        assert.equal(partialExplain.status, 0, partialExplain.stderr + partialExplain.stdout);
        assert.match(partialExplain.stdout, /Check cache: PARTIAL/);
        assert.equal(existsSync(stampPath), false);
        assert.deepEqual(readdirSync(cacheDir).sort(), cacheEntriesBeforeExplain);

        fx.resetMarkers();
        const afterCommit = await fx.runCmdAsync('bash', ['bin/check']);
        assert.equal(afterCommit.status, 0, afterCommit.stderr + afterCommit.stdout);
        assert.equal(fx.countLines(fx.tier1Marker), 0);
        assert.equal(fx.countLines(fx.tier2Marker), 0);
        assert.equal(readFileSync(stampPath, 'utf8').trim(), featHead);
        assert.equal(fx.runPrePush(featHead).status, 0);

        // Message-only amend changes HEAD SHA while keeping tree identical -> skips tests and re-stamps
        fx.git(['commit', '--amend', '-m', 'update agents (reworded)']);
        const amendedHead = fx.git(['rev-parse', 'HEAD']).trim();
        assert.notEqual(amendedHead, featHead);
        fx.resetMarkers();
        const afterAmend = await fx.runCmdAsync('bash', ['bin/check']);
        assert.equal(afterAmend.status, 0, afterAmend.stderr + afterAmend.stdout);
        assert.equal(fx.countLines(fx.tier1Marker), 0);
        assert.equal(fx.countLines(fx.tier2Marker), 0);
        assert.equal(readFileSync(stampPath, 'utf8').trim(), amendedHead);
        assert.equal(fx.runPrePush(amendedHead).status, 0);

        // 3. --timing-json on a cache hit writes a valid cached timing report
        const cachedTimingPath = path.join(parent, 'cached-timing.json');
        const hitWithTiming = await fx.runCmdAsync('bash', ['bin/check', '--timing-json', cachedTimingPath]);
        assert.equal(hitWithTiming.status, 0, hitWithTiming.stderr + hitWithTiming.stdout);
        const cachedTiming = JSON.parse(readFileSync(cachedTimingPath, 'utf8'));
        assert.equal(cachedTiming.cached, true);
        assert.equal(cachedTiming.exitCode, 0);
        assert.deepEqual(cachedTiming.failures, []);

        // 4. Corrupt cache JSON fails closed (re-runs tests and rewrites valid cache file)
        const featTree = fx.git(['rev-parse', 'HEAD^{tree}']).trim();
        const featCacheFile = path.join(cacheDir, `${featTree}.json`);
        writeFileSync(featCacheFile, '{corrupt json', 'utf8');
        fx.resetMarkers();
        const afterCorrupt = await fx.runCmdAsync('bash', ['bin/check']);
        assert.equal(afterCorrupt.status, 0, afterCorrupt.stderr + afterCorrupt.stdout);
        assert.equal(fx.countLines(fx.tier1Marker), 1, 'corrupt cache file must fail closed and re-run tests');
        assert.doesNotThrow(() => JSON.parse(readFileSync(featCacheFile, 'utf8')));

        // 5. E2E miss on clean uncached commit + staged change, then direct tree-SHA mutation checks
        writeFile(mainWt, 'AGENTS.md', '# Clean uncached commit\n');
        fx.git(['add', 'AGENTS.md']);
        fx.git(['commit', '-m', 'clean uncached commit']);
        const missExplain = await fx.runCmdAsync('bash', ['bin/check', '--explain']);
        assert.equal(missExplain.status, 0);
        assert.match(missExplain.stdout, /Check cache: MISS/);

        writeFile(mainWt, 'AGENTS.md', '# Staged\n');
        fx.git(['add', 'AGENTS.md']);
        fx.resetMarkers();
        assert.equal((await fx.runCmdAsync('bash', ['bin/check'])).status, 0);
        assert.equal(fx.countLines(fx.tier1Marker), 1, 'staged change must run tests');

        const seenTrees = new Set([computeProjectState(mainWt, env).treeSha]);
        const assertMutatedMiss = async (label) => {
          const state = computeProjectState(mainWt, env);
          assert.equal(state.cacheable, true, `${label} must remain cacheable`);
          assert.equal(seenTrees.has(state.treeSha), false, `${label} must yield a new tree SHA`);
          seenTrees.add(state.treeSha);
          const plan = await evaluateCheckCache({ repoRoot: mainWt, requestedMode: 'select', env });
          assert.equal(plan.status, 'miss', `${label} must miss check cache`);
        };

        // Unstaged edit over staged file
        writeFile(mainWt, 'AGENTS.md', '# Unstaged diverges from staged\n');
        await assertMutatedMiss('unstaged edit over staged file');

        fx.git(['add', 'AGENTS.md']);
        fx.git(['commit', '-m', 'diverged content']);

        // Rename (same bytes, new path)
        fx.git(['mv', 'internal-docs/notes.md', 'internal-docs/notes-moved.md']);
        await assertMutatedMiss('file rename');

        // Executable mode bit change
        chmodSync(path.join(mainWt, 'internal-docs/notes-moved.md'), 0o755);
        await assertMutatedMiss('mode bit change');

        // Delete tracked file
        fx.git(['rm', '-f', 'internal-docs/notes-moved.md']);
        await assertMutatedMiss('file deletion');

        // Untracked file
        writeFile(mainWt, 'new-untracked.txt', 'hello\n');
        await assertMutatedMiss('new untracked file');

        // Symlink target change
        rmSync(path.join(mainWt, 'new-untracked.txt'), { force: true });
        unlinkSync(path.join(mainWt, 'CLAUDE.md'));
        symlinkSync('README.md', path.join(mainWt, 'CLAUDE.md'));
        await assertMutatedMiss('symlink target change');
      } finally {
        fx.cleanup();
      }
    },

    async () => {
      const fx = await cloneFixtureRepo({ withDeploySites: true, preChecked: true, prefix: 'gd-cc-e2e-' });
      try {
        const { repoDir: mainWt, publicDir, parent } = fx;
        const env = { ...fx.env, GUTENDOCS_PUBLIC_REMOTE: publicDir };
        const sharedCacheDir = resolveCheckCacheDir(mainWt, env);
        const wtDir = path.join(parent, 'wt-feat');

        // 1. Real src/ change requiring BOTH Tier 1 and Tier 2 across worktrees
        fx.git(['worktree', 'add', '-b', 'feat-src', wtDir, 'main'], env);
        seedNodeModulesStamp(wtDir);
        assert.equal(resolveCheckCacheDir(wtDir, env), sharedCacheDir, 'worktrees must share check cache dir');
        writeFile(wtDir, 'src/content/sample.js', 'export const v = 2;\n');
        fx.git(['add', 'src/content/sample.js'], env, wtDir);
        fx.git(['commit', '-m', 'update src content'], env, wtDir);

        fx.resetMarkers();
        const wtCheck = await fx.runCmdAsync('bash', ['bin/check'], { cwd: wtDir, env });
        assert.equal(wtCheck.status, 0, wtCheck.stderr + wtCheck.stdout);
        assert.equal(fx.countLines(fx.tier1Marker), 1);
        assert.equal(fx.countLines(fx.tier2Marker), 1, 'src/content change must run Tier 2');

        // Direct bin/deploy after bin/check (before merge) skips tests and creates dist/
        fx.resetMarkers();
        const directDeploy = await fx.runCmdAsync('bash', ['bin/deploy', '--dry-run'], { cwd: wtDir, env });
        assert.equal(directDeploy.status, 0, directDeploy.stderr + directDeploy.stdout);
        assert.equal(fx.countLines(fx.tier1Marker), 0);
        assert.equal(fx.countLines(fx.tier2Marker), 0);
        assert.equal(fx.countLines(fx.cliLog), 2);

        // bin/merge from feature worktree reuses shared tree cache on main without re-running tests
        fx.resetMarkers();
        const mergeRes = await fx.runCmdAsync('bash', ['bin/merge'], { cwd: wtDir, env });
        assert.equal(mergeRes.status, 0, mergeRes.stderr + mergeRes.stdout);
        assert.equal(fx.countLines(fx.tier1Marker), 0);
        assert.equal(fx.countLines(fx.tier2Marker), 0);
        const mergedSha = fx.git(['rev-parse', 'HEAD'], env).trim();
        assert.equal(fx.git(['rev-parse', 'origin/main'], env).trim(), mergedSha);
        assert.equal(readFileSync(path.join(mainWt, '.git', 'check-passed'), 'utf8').trim(), mergedSha);

        // Post-merge bin/check and repeat bin/deploy on main both skip tests
        fx.resetMarkers();
        assert.equal((await fx.runCmdAsync('bash', ['bin/check'], { cwd: mainWt, env })).status, 0);
        assert.equal(fx.countLines(fx.tier1Marker), 0);
        assert.equal(fx.countLines(fx.tier2Marker), 0);

        fx.resetMarkers();
        const postMergeDeploy = await fx.runCmdAsync('bash', ['bin/deploy', '--dry-run'], { cwd: mainWt, env });
        assert.equal(postMergeDeploy.status, 0, postMergeDeploy.stderr + postMergeDeploy.stdout);
        assert.equal(fx.countLines(fx.tier1Marker), 0);
        assert.equal(fx.countLines(fx.tier2Marker), 0);
        assert.equal(fx.countLines(fx.cliLog), 2);

        // 2. Local unverified edit makes bin/deploy run tests, clear stamp on fail, avoid stamping dirty pass, and cache repeat
        const mainStamp = path.join(mainWt, '.git', 'check-passed');
        writeFile(mainWt, 'AGENTS.md', '# Local unverified edit\n');
        writeFileSync(fx.failTier1Flag, '1', 'utf8');
        fx.resetMarkers();
        const deployFail = await fx.runCmdAsync('bash', ['bin/deploy', '--dry-run'], { cwd: mainWt, env });
        assert.notEqual(deployFail.status, 0);
        assert.equal(fx.countLines(fx.tier1Marker), 2);
        assert.equal(fx.countLines(fx.cliLog), 0);
        assert.equal(existsSync(mainStamp), false, 'failing pre-deploy check must clear check-passed stamp');

        fx.resetMarkers();
        const deployBypass = await fx.runCmdAsync('bash', ['bin/deploy', '--dry-run', '--skip-check'], { cwd: mainWt, env });
        assert.equal(deployBypass.status, 0, deployBypass.stderr + deployBypass.stdout);
        assert.equal(fx.countLines(fx.tier1Marker), 0);
        assert.equal(fx.countLines(fx.cliLog), 2);

        rmSync(fx.failTier1Flag, { force: true });
        fx.resetMarkers();
        const deployFix = await fx.runCmdAsync('bash', ['bin/deploy', '--dry-run'], { cwd: mainWt, env });
        assert.equal(deployFix.status, 0, deployFix.stderr + deployFix.stdout);
        assert.equal(fx.countLines(fx.tier1Marker), 1);
        assert.equal(existsSync(mainStamp), false, 'dirty pre-deploy pass must not stamp HEAD');

        fx.resetMarkers();
        const deploySecond = await fx.runCmdAsync('bash', ['bin/deploy', '--dry-run'], { cwd: mainWt, env });
        assert.equal(deploySecond.status, 0, deploySecond.stderr + deploySecond.stdout);
        assert.equal(fx.countLines(fx.tier1Marker), 0, 'second bin/deploy on same unedited tree must skip tests');

        fx.git(['checkout', '--', 'AGENTS.md'], env);
      } finally {
        fx.cleanup();
      }
    },

    async () => {
      const fx = await cloneFixtureRepo({ preChecked: true, prefix: 'gd-cc-merge-' });
      try {
        const { repoDir: mainWt, publicDir, parent } = fx;
        const env = { ...fx.env, GUTENDOCS_PUBLIC_REMOTE: publicDir };

        // 1. Same tree under a shifted origin/main base widens required scope -> cache runs newly required Tier 2
        const wtSeed = path.join(parent, 'wt-seed');
        fx.git(['worktree', 'add', '-b', 'feat-seed', wtSeed, 'main'], env);
        seedNodeModulesStamp(wtSeed);
        writeFile(wtSeed, 'src/content/sample.js', 'export const v = 2;\n');
        fx.git(['add', 'src/content/sample.js'], env, wtSeed);
        fx.git(['commit', '-m', 'seed src change on main'], env, wtSeed);
        assert.equal((await fx.runCmdAsync('bash', ['bin/merge'], { cwd: wtSeed, env })).status, 0);
        const mergedSha = fx.git(['rev-parse', 'HEAD'], env).trim();

        fx.git(['checkout', '-b', 'feat-shifted-base'], env);
        writeFile(mainWt, 'AGENTS.md', '# Agents shifted base\n');
        fx.git(['add', 'AGENTS.md'], env);
        fx.git(['commit', '-m', 'agents only relative to main'], env);
        fx.resetMarkers();
        assert.equal((await fx.runCmdAsync('bash', ['bin/check'], { cwd: mainWt, env })).status, 0);
        assert.equal(fx.countLines(fx.tier1Marker), 1);
        assert.equal(fx.countLines(fx.tier2Marker), 0);

        const priorBase = fx.git(['rev-parse', 'main~1'], env).trim();
        fx.git(['update-ref', 'refs/remotes/origin/main', priorBase], env);
        fx.resetMarkers();
        const shiftedRes = await fx.runCmdAsync('bash', ['bin/check'], { cwd: mainWt, env });
        assert.equal(shiftedRes.status, 0, shiftedRes.stderr + shiftedRes.stdout);
        assert.equal(fx.countLines(fx.tier1Marker), 0, 'already-passed Tier 1 can still be reused');
        assert.equal(fx.countLines(fx.tier2Marker), 1, 'newly required Tier 2 after origin/main shift must execute');
        fx.git(['update-ref', 'refs/remotes/origin/main', mergedSha], env);
        fx.git(['checkout', 'main'], env);

        // 2. Divergent 2-sided non-internal merge produces a new tree -> runs full suite and rolls back on failure
        const wtDiv = path.join(parent, 'wt-div');
        fx.git(['worktree', 'add', '-b', 'feat-div', wtDiv, 'main'], env);
        seedNodeModulesStamp(wtDiv);
        writeFile(wtDiv, 'AGENTS.md', '# Agents diverged branch\n');
        fx.git(['add', 'AGENTS.md'], env, wtDiv);
        fx.git(['commit', '-m', 'branch div change'], env, wtDiv);
        assert.equal((await fx.runCmdAsync('bash', ['bin/check'], { cwd: wtDiv, env })).status, 0);

        writeFile(mainWt, 'README.md', '# Fixture updated on main\n');
        fx.git(['add', 'README.md'], env);
        fx.git(['commit', '-m', 'main readme change'], env);
        assert.equal((await fx.runCmdAsync('bash', ['bin/check'], { cwd: mainWt, env })).status, 0);
        fx.git(['push', 'origin', 'main'], env);
        const preMergeMainSha = fx.git(['rev-parse', 'HEAD'], env).trim();

        writeFileSync(fx.failTier2Flag, '1', 'utf8');
        fx.resetMarkers();
        const mergeDivFail = await fx.runCmdAsync('bash', ['bin/merge'], { cwd: wtDiv, env });
        assert.notEqual(mergeDivFail.status, 0);
        assert.equal(fx.countLines(fx.tier1Marker), 1);
        assert.equal(fx.countLines(fx.tier2Marker), 2);
        assert.equal(fx.git(['rev-parse', 'HEAD'], env).trim(), preMergeMainSha);

        rmSync(fx.failTier2Flag, { force: true });
        fx.resetMarkers();
        const mergeDivOk = await fx.runCmdAsync('bash', ['bin/merge'], { cwd: wtDiv, env });
        assert.equal(mergeDivOk.status, 0, mergeDivOk.stderr + mergeDivOk.stdout);
        assert.equal(fx.countLines(fx.tier1Marker), 1);
        assert.equal(fx.countLines(fx.tier2Marker), 1);
        const divMergedSha = fx.git(['rev-parse', 'HEAD'], env).trim();
        assert.equal(fx.git(['rev-parse', 'origin/main'], env).trim(), divMergedSha);
        assert.equal(readFileSync(path.join(mainWt, '.git', 'check-passed'), 'utf8').trim(), divMergedSha);
        assert.equal(fx.git(['show', 'main:README.md'], env, publicDir), '# Fixture updated on main\n');

        // 3. bin/merge --force re-runs tests (both Tier 1 and Tier 2) even when merged tree matches already-checked branch tree
        const wtForce = path.join(parent, 'wt-force');
        fx.git(['worktree', 'add', '-b', 'feat-force', wtForce, 'main'], env);
        seedNodeModulesStamp(wtForce);
        writeFile(wtForce, 'src/content/sample.js', 'export const v = 3;\n');
        fx.git(['add', 'src/content/sample.js'], env, wtForce);
        fx.git(['commit', '-m', 'force branch'], env, wtForce);
        assert.equal((await fx.runCmdAsync('bash', ['bin/check'], { cwd: wtForce, env })).status, 0);
        fx.resetMarkers();
        const mergeForced = await fx.runCmdAsync('bash', ['bin/merge', '--force'], { cwd: wtForce, env });
        assert.equal(mergeForced.status, 0, mergeForced.stderr + mergeForced.stdout);
        assert.equal(fx.countLines(fx.tier1Marker), 1);
        assert.equal(fx.countLines(fx.tier2Marker), 1);
        const forceMergedSha = fx.git(['rev-parse', 'HEAD'], env).trim();
        assert.equal(fx.git(['rev-parse', 'origin/main'], env).trim(), forceMergedSha);
        assert.equal(readFileSync(path.join(mainWt, '.git', 'check-passed'), 'utf8').trim(), forceMergedSha);
        assert.equal(fx.git(['show', 'main:src/content/sample.js'], env, publicDir), 'export const v = 3;\n');
      } finally {
        fx.cleanup();
      }
    },

    async () => {
      const fx = await cloneFixtureRepo({ preChecked: true, prefix: 'gd-cc-guards-' });
      try {
        const { repoDir: mainWt, env, cacheDir, parent } = fx;
        const stampPath = path.join(mainWt, '.git', 'check-passed');

        fx.git(['checkout', '-b', 'feat-partial']);
        writeFile(mainWt, 'AGENTS.md', '# Agents partial\n');
        fx.git(['add', 'AGENTS.md']);
        fx.git(['commit', '-m', 'agents partial']);
        const partialHead = fx.git(['rev-parse', 'HEAD']).trim();

        // 1. --select passes Tier 1 only; --full skips Tier 1 and runs only Tier 2
        fx.resetMarkers();
        assert.equal((await fx.runCmdAsync('bash', ['bin/check', '--select'])).status, 0);
        assert.equal(fx.countLines(fx.tier1Marker), 1);
        assert.equal(fx.countLines(fx.tier2Marker), 0);

        writeFileSync(fx.failTier2Flag, '1', 'utf8');
        fx.resetMarkers();
        assert.notEqual((await fx.runCmdAsync('bash', ['bin/check', '--full'])).status, 0);
        assert.equal(fx.countLines(fx.tier1Marker), 0);
        assert.equal(fx.countLines(fx.tier2Marker), 2);
        assert.equal(existsSync(stampPath), false);

        // Failing --full invalidates the tree cache entry; non-file-cacheable baseline re-runs until clean pass re-caches
        rmSync(fx.failTier2Flag, { force: true });
        fx.resetMarkers();
        assert.equal((await fx.runCmdAsync('bash', ['bin/check', '--full'])).status, 0);
        assert.equal(fx.countLines(fx.tier1Marker), 1);
        assert.equal(fx.countLines(fx.tier2Marker), 1);

        fx.resetMarkers();
        assert.equal((await fx.runCmdAsync('bash', ['bin/check', '--full'])).status, 0);
        assert.equal(fx.countLines(fx.tier1Marker), 0);
        assert.equal(fx.countLines(fx.tier2Marker), 0);

        // 2. --force and GUTENDOCS_CHECK_FORCE=1 re-run all tests
        fx.resetMarkers();
        assert.equal((await fx.runCmdAsync('bash', ['bin/check', '--full', '--force'])).status, 0);
        assert.equal(fx.countLines(fx.tier1Marker), 1);
        assert.equal(fx.countLines(fx.tier2Marker), 1);

        fx.resetMarkers();
        assert.equal(
          (await fx.runCmdAsync('bash', ['bin/check', '--full'], {
            env: { ...env, GUTENDOCS_CHECK_FORCE: '1' },
          })).status,
          0,
        );
        assert.equal(fx.countLines(fx.tier1Marker), 1);
        assert.equal(fx.countLines(fx.tier2Marker), 1);

        // 3. External callers cannot pass --skip-files-file or --plan-file, and invalid flags preserve existing valid stamp
        writeFileSync(stampPath, `${partialHead}\n`, 'utf8');
        for (const flag of ['--skip-files-file', '--plan-file']) {
          const forged = await fx.runCmdAsync('bash', ['bin/check', flag, 'anything.json']);
          assert.equal(forged.status, 2);
          assert.equal(readFileSync(stampPath, 'utf8').trim(), partialHead);
        }

        // 4. Skip env vars never read or write cache
        writeFile(mainWt, 'AGENTS.md', '# Agents skip env\n');
        fx.git(['add', 'AGENTS.md']);
        fx.git(['commit', '-m', 'skip env test']);
        for (const skipEnv of [
          { GUTENDOCS_SKIP_BROWSER_TESTS: '1' },
          { GUTENDOCS_SKIP_LIVE_PLAYGROUND: '1' },
        ]) {
          fx.resetMarkers();
          assert.equal(computeProjectState(mainWt, { ...env, ...skipEnv }).cacheable, false);
          assert.equal(
            (await fx.runCmdAsync('bash', ['bin/check'], { env: { ...env, ...skipEnv } })).status,
            0,
          );
          assert.equal(fx.countLines(fx.tier1Marker), 1);
        }
        fx.resetMarkers();
        assert.equal((await fx.runCmdAsync('bash', ['bin/check'])).status, 0);
        assert.equal(fx.countLines(fx.tier1Marker), 1);

        // 5. Real failing Tier 1 check + repeat check + manually seeded stamp never create a cache hit
        writeFile(mainWt, 'AGENTS.md', '# Agents failing run\n');
        fx.git(['add', 'AGENTS.md']);
        fx.git(['commit', '-m', 'failing run test']);
        const failHead = fx.git(['rev-parse', 'HEAD']).trim();
        writeFileSync(fx.failTier1Flag, '1', 'utf8');
        fx.resetMarkers();
        assert.notEqual((await fx.runCmdAsync('bash', ['bin/check'])).status, 0);
        assert.equal(fx.countLines(fx.tier1Marker), 2);
        assert.equal(existsSync(stampPath), false);

        fx.resetMarkers();
        assert.notEqual((await fx.runCmdAsync('bash', ['bin/check'])).status, 0);
        assert.equal(fx.countLines(fx.tier1Marker), 2, 'failed run must not cache or skip repeat run');

        rmSync(fx.failTier1Flag, { force: true });
        writeFileSync(stampPath, `${failHead}\n`, 'utf8');
        fx.resetMarkers();
        assert.equal((await fx.runCmdAsync('bash', ['bin/check'])).status, 0);
        assert.equal(fx.countLines(fx.tier1Marker), 1, 'manual check-passed stamp must never satisfy cache');

        // 6. Mid-run mutation refuses to write cache for either pre- or post-mutation tree and does not stamp
        writeFile(mainWt, 'AGENTS.md', '# Agents mutate\n');
        fx.git(['add', 'AGENTS.md']);
        fx.git(['commit', '-m', 'mutate mid run']);
        const preMutateHead = fx.git(['rev-parse', 'HEAD']).trim();
        const preMutateTree = fx.git(['rev-parse', 'HEAD^{tree}']).trim();
        writeFileSync(fx.mutateDuringTestFlag, '1', 'utf8');
        fx.resetMarkers();
        assert.equal((await fx.runCmdAsync('bash', ['bin/check'])).status, 0);
        assert.equal(existsSync(stampPath), false);
        const postMutateTree = computeProjectState(mainWt, env).treeSha;
        assert.notEqual(postMutateTree, preMutateTree);
        assert.equal(existsSync(path.join(cacheDir, `${preMutateTree}.json`)), false);
        assert.equal(existsSync(path.join(cacheDir, `${postMutateTree}.json`)), false);

        rmSync(fx.mutateDuringTestFlag, { force: true });
        rmSync(path.join(mainWt, 'mutated-mid-run.tmp'), { force: true });
        fx.resetMarkers();
        assert.equal((await fx.runCmdAsync('bash', ['bin/check'])).status, 0);
        assert.equal(fx.countLines(fx.tier1Marker), 1);

        // 7. --fast and manual scope overrides execute tests (bypass cache) and clear valid stamp
        writeFileSync(stampPath, `${preMutateHead}\n`, 'utf8');
        fx.resetMarkers();
        assert.equal((await fx.runCmdAsync('bash', ['bin/check', '--fast'])).status, 0);
        assert.equal(fx.countLines(fx.tier1Marker), 1, '--fast must execute Tier 1 rather than hitting cache');
        assert.equal(existsSync(stampPath), false);

        writeFileSync(stampPath, `${preMutateHead}\n`, 'utf8');
        fx.resetMarkers();
        assert.equal((await fx.runCmdAsync('bash', ['bin/check', '--select', '--files', 'AGENTS.md'])).status, 0);
        assert.equal(fx.countLines(fx.tier1Marker), 1, '--select --files must execute rather than hitting cache');
        assert.equal(existsSync(stampPath), false);

        // 8. pruneCheckCache removes stale .tmp, preserves fresh .tmp and file-cache.json, keeps preserved + newest
        const pruneDir = path.join(parent, 'prune-cache');
        mkdirSync(pruneDir, { recursive: true });
        const oldTmp = path.join(pruneDir, 'stale.tmp');
        const freshTmp = path.join(pruneDir, 'fresh.tmp');
        const fileCachePath = path.join(pruneDir, 'file-cache.json');
        writeFileSync(oldTmp, 'tmp', 'utf8');
        writeFileSync(freshTmp, 'tmp', 'utf8');
        writeFileSync(fileCachePath, '{"version":1,"entries":{}}', 'utf8');
        const oldSec = Date.now() / 1000 - 120;
        utimesSync(oldTmp, oldSec, oldSec);
        utimesSync(fileCachePath, oldSec, oldSec);
        for (let i = 0; i < 5; i += 1) {
          const f = path.join(pruneDir, `${String(i).padStart(40, 'a')}.json`);
          writeFileSync(f, '{}', 'utf8');
          utimesSync(f, Date.now() / 1000 - (100 - i), Date.now() / 1000 - (100 - i));
        }
        const keepName = `${String(0).padStart(40, 'a')}.json`;
        const newestName = `${String(4).padStart(40, 'a')}.json`;
        pruneCheckCache(pruneDir, { maxEntries: 2, preserveFiles: [keepName] });
        const remaining = readdirSync(pruneDir).sort();
        assert.deepEqual(remaining, [keepName, newestName, 'file-cache.json', 'fresh.tmp'].sort());
      } finally {
        fx.cleanup();
      }
    },

    async () => {
      // Failing --force run must invalidate prior cached passing entry for (treeSha, envKey)
      const fx = await cloneFixtureRepo({ preChecked: true, prefix: 'gd-cc-inv-' });
      try {
        const { repoDir: mainWt, env, cacheDir } = fx;
        const stampPath = path.join(mainWt, '.git', 'check-passed');
        const treeSha = fx.git(['rev-parse', 'HEAD^{tree}']).trim();
        const cacheFile = path.join(cacheDir, `${treeSha}.json`);
        assert.equal(existsSync(cacheFile), true, 'pre-checked tree must have a cached entry');

        // Confirm non-forced check initially hits cache
        fx.resetMarkers();
        const hitBefore = await fx.runCmdAsync('bash', ['bin/check']);
        assert.equal(hitBefore.status, 0, hitBefore.stderr + hitBefore.stdout);
        assert.equal(fx.countLines(fx.tier1Marker), 0);
        assert.equal(fx.countLines(fx.tier2Marker), 0);

        // Failing --force run must clear stamp and invalidate the cached pass
        writeFileSync(fx.failTier1Flag, '1', 'utf8');
        fx.resetMarkers();
        const forcedFail = await fx.runCmdAsync('bash', ['bin/check', '--force']);
        assert.notEqual(forcedFail.status, 0, 'forced failing run must exit non-zero');
        assert.equal(fx.countLines(fx.tier1Marker), 2);
        assert.equal(existsSync(stampPath), false, 'forced failing run must clear stamp');
        const explainAfterFail = await fx.runCmdAsync('bash', ['bin/check', '--explain']);
        assert.equal(explainAfterFail.status, 0, explainAfterFail.stderr + explainAfterFail.stdout);
        assert.match(explainAfterFail.stdout, /Check cache: MISS/, 'invalidated tree must report cache MISS');

        // Subsequent non-forced run must MISS cache, re-run tests, and fail (never reusing old pass)
        fx.resetMarkers();
        const nonForcedFail = await fx.runCmdAsync('bash', ['bin/check']);
        assert.notEqual(nonForcedFail.status, 0, 'non-forced check after invalidated pass must fail');
        assert.equal(fx.countLines(fx.tier1Marker), 2, 'non-forced check must re-run invalidated tests');
        assert.equal(existsSync(stampPath), false);

        // Once fixed, non-forced run misses cache, re-runs, passes, stamps, and re-caches
        rmSync(fx.failTier1Flag, { force: true });
        fx.resetMarkers();
        const fixedRun = await fx.runCmdAsync('bash', ['bin/check']);
        assert.equal(fixedRun.status, 0, fixedRun.stderr + fixedRun.stdout);
        assert.equal(fx.countLines(fx.tier1Marker), 1);
        assert.equal(fx.countLines(fx.tier2Marker), 1);
        const headSha = fx.git(['rev-parse', 'HEAD']).trim();
        assert.equal(readFileSync(stampPath, 'utf8').trim(), headSha);

        fx.resetMarkers();
        const hitAfterFix = await fx.runCmdAsync('bash', ['bin/check']);
        assert.equal(hitAfterFix.status, 0, hitAfterFix.stderr + hitAfterFix.stdout);
        assert.equal(fx.countLines(fx.tier1Marker), 0);
        assert.equal(fx.countLines(fx.tier2Marker), 0);
      } finally {
        fx.cleanup();
      }
    },
    async () => {
      // --tier1, --tier2, --tier3 isolate tiers, bypass cache, clear stamp, and block pre-push;
      // negative post-push verification refuses select-only entry from a different commit/base.
      const fx = await cloneFixtureRepo({ preChecked: false, prefix: 'gd-cc-tiers-' });
      try {
        const { repoDir: mainWt, env, markerDir } = fx;
        const stampPath = path.join(mainWt, '.git', 'check-passed');
        const tier3Marker = path.join(markerDir, 'tier3.log');
        writeFile(
          mainWt,
          'tests/blocks/code-copy-browser.test.js',
          `import { appendFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
test('tier3', () => {
  const m = process.env.GD_FX_MARKERS_DIR;
  if (m) appendFileSync(path.join(m, 'tier3.log'), 'ran\\n');
});
`,
        );
        fx.git(['add', 'tests/blocks/code-copy-browser.test.js']);
        fx.git(['commit', '-m', 'add tier3 marker']);
        const baseSha = fx.git(['rev-parse', 'HEAD']).trim();

        // Populate cache and stamp HEAD via full check before pushing
        fx.resetMarkers();
        rmSync(tier3Marker, { force: true });
        assert.equal((await fx.runCmdAsync('bash', ['bin/check', '--full'])).status, 0);
        fx.git(['push', '-u', 'origin', 'main']);
        assert.equal(fx.countLines(fx.tier1Marker), 1);
        assert.equal(fx.countLines(fx.tier2Marker), 1);
        assert.equal(fx.countLines(tier3Marker), 1);
        assert.equal(readFileSync(stampPath, 'utf8').trim(), baseSha);

        // --tier1, --tier2, --tier3 each execute only their tier, bypass cache, clear stamp, and block pre-push
        for (const [flag, t1, t2, t3] of [
          ['--tier1', 1, 0, 0],
          ['--tier2', 0, 1, 0],
          ['--tier3', 0, 0, 1],
        ]) {
          writeFileSync(stampPath, `${baseSha}\n`, 'utf8');
          fx.resetMarkers();
          rmSync(tier3Marker, { force: true });
          const res = await fx.runCmdAsync('bash', ['bin/check', flag]);
          assert.equal(res.status, 0, `${flag}: ${res.stderr}${res.stdout}`);
          assert.equal(fx.countLines(fx.tier1Marker), t1, `${flag} tier1 count`);
          assert.equal(fx.countLines(fx.tier2Marker), t2, `${flag} tier2 count`);
          assert.equal(fx.countLines(tier3Marker), t3, `${flag} tier3 count`);
          assert.equal(existsSync(stampPath), false, `${flag} must clear .git/check-passed`);
          assert.notEqual(fx.runPrePush(baseSha).status, 0, `${flag} must block pre-push`);
        }

        // Negative findMatchingPostPushVerification:
        // (a) select-only entry from commit C1 must NOT hit when amended commit C2 is pushed (origin/main === C2)
        fx.git(['checkout', '-b', 'feat-pp-neg']);
        writeFile(mainWt, 'AGENTS.md', '# Post-push neg\n');
        fx.git(['add', 'AGENTS.md']);
        fx.git(['commit', '-m', 'c1 agents']);
        const c1 = fx.git(['rev-parse', 'HEAD']).trim();
        fx.resetMarkers();
        rmSync(tier3Marker, { force: true });
        assert.equal((await fx.runCmdAsync('bash', ['bin/check'])).status, 0);
        assert.equal(fx.countLines(fx.tier1Marker), 1);
        assert.equal(fx.countLines(fx.tier2Marker), 0);
        assert.equal(fx.countLines(tier3Marker), 0);

        fx.git(['commit', '--amend', '-m', 'c2 agents reworded']);
        const c2 = fx.git(['rev-parse', 'HEAD']).trim();
        const c2Tree = fx.git(['rev-parse', 'HEAD^{tree}']).trim();
        assert.notEqual(c2, c1);
        fx.git(['update-ref', 'refs/remotes/origin/main', c2]);

        const ppPlanAmend = await evaluateCheckCache({ repoRoot: mainWt, requestedMode: 'select', env });
        assert.equal(ppPlanAmend.postPushReuse, false, 'select-only verification from C1 must not post-push hit on C2');
        assert.equal(ppPlanAmend.status, 'partial');
        assert.ok(ppPlanAmend.remainingFiles.includes('tests/build/e2e.test.js'));
        assert.ok(ppPlanAmend.remainingFiles.includes('tests/blocks/code-copy-browser.test.js'));

        // (b) 2-parent merge commit with parent2 === C1 but parent1 !== baseSha must NOT post-push hit
        fx.git(['checkout', '--detach', baseSha]);
        const otherParent = fx.git(['commit-tree', `${baseSha}^{tree}`, '-p', baseSha, '-m', 'different base']).trim();
        const mergeDifferentBase = fx.git(['commit-tree', c2Tree, '-p', otherParent, '-p', c1, '-m', 'merge diff base']).trim();
        fx.git(['checkout', '--detach', mergeDifferentBase]);
        fx.git(['update-ref', 'refs/remotes/origin/main', mergeDifferentBase]);

        const ppPlanMerge = await evaluateCheckCache({ repoRoot: mainWt, requestedMode: 'select', env });
        assert.equal(ppPlanMerge.postPushReuse, false, 'select-only verification with mismatched baseCommit must not post-push hit');
        assert.equal(ppPlanMerge.status, 'partial');
        assert.ok(ppPlanMerge.remainingFiles.includes('tests/build/e2e.test.js'));
        assert.ok(ppPlanMerge.remainingFiles.includes('tests/blocks/code-copy-browser.test.js'));
      } finally {
        fx.cleanup();
      }
    },

    async () => {
      // Timeout-only failures (test timeout, hang timeout, hard wall-clock timeout) preserve passed files across retries,
      // integrate partial recoveries into file-cache + tree-cache, and stamp HEAD once all pass.
      const fx = await cloneFixtureRepo({ preChecked: false, prefix: 'gd-cc-to-rec-' });
      try {
        const { repoDir, env, cacheDir } = fx;
        const t = seedTimeoutFixture(fx);
        const head1 = fx.git(['rev-parse', 'HEAD']).trim();
        const tree1 = fx.git(['rev-parse', 'HEAD^{tree}']).trim();
        const envKey = computeProjectState(repoDir, env).envKey;

        // Run 1: baseline + pass-fast pass; timeout-a hits test timeout, build/e2e hits hang timeout (each retried once)
        writeFileSync(t.timeoutAFlag, '1', 'utf8');
        writeFileSync(t.hangT2Flag, '1', 'utf8');
        t.resetLogs();
        const run1 = await fx.runCmdAsync('bash', ['bin/check', '--full', '--hang-timeout-ms', '450']);
        assert.notEqual(run1.status, 0);
        assert.match(run1.stdout, /Timeout-only failure on tree/);
        assert.equal(fx.countLines(fx.tier1Marker), 1);
        assert.equal(fx.countLines(t.passFastLog), 1);
        assert.equal(fx.countLines(t.timeoutALog), 2);
        assert.equal(fx.countLines(fx.tier2Marker), 2);
        assert.equal(existsSync(t.stampPath), false, 'timeout-only failure must never stamp HEAD');
        assert.notEqual(fx.runPrePush(head1).status, 0);

        const fc1 = readFileCache(cacheDir);
        assert.equal(fc1.entries['tests/installer/pass-fast.test.js']?.length, 1);
        assert.equal(fc1.entries['tests/cli/timeout-a.test.js'], undefined);
        assert.equal(fc1.entries['tests/build/e2e.test.js'], undefined);

        const entry1 = JSON.parse(readFileSync(path.join(cacheDir, `${tree1}.json`), 'utf8')).entries[envKey];
        assert.equal(entry1.fullPassed, false);
        assert.deepEqual(entry1.verifications, []);
        assert.deepEqual(entry1.passedTests, ['tests/baseline.test.js', 'tests/installer/pass-fast.test.js']);
        assert.deepEqual(entry1.timedOutTests, ['tests/build/e2e.test.js', 'tests/cli/timeout-a.test.js']);

        const explain1 = await fx.runCmdAsync('bash', ['bin/check', '--full', '--explain']);
        assert.equal(explain1.status, 0);
        assert.match(explain1.stdout, /Check cache: PARTIAL/);
        assert.match(explain1.stdout, /2 previously timed out/);

        // Run 2: timeout-a passes while build/e2e still hangs -> only the 2 timed-out files run; timeout-a integrates
        rmSync(t.timeoutAFlag, { force: true });
        t.resetLogs();
        const run2 = await fx.runCmdAsync('bash', ['bin/check', '--full', '--hang-timeout-ms', '450']);
        assert.notEqual(run2.status, 0);
        assert.equal(fx.countLines(fx.tier1Marker), 0);
        assert.equal(fx.countLines(t.passFastLog), 0);
        assert.equal(fx.countLines(t.timeoutALog), 1);
        assert.equal(fx.countLines(fx.tier2Marker), 2);
        assert.equal(existsSync(t.stampPath), false);
        assert.equal(readFileCache(cacheDir).entries['tests/cli/timeout-a.test.js']?.length, 1);
        const entry2 = JSON.parse(readFileSync(path.join(cacheDir, `${tree1}.json`), 'utf8')).entries[envKey];
        assert.deepEqual(entry2.passedTests, ['tests/baseline.test.js', 'tests/cli/timeout-a.test.js', 'tests/installer/pass-fast.test.js']);
        assert.deepEqual(entry2.timedOutTests, ['tests/build/e2e.test.js']);

        // Run 3: build/e2e passes -> ONLY build/e2e runs; gate releases cleanly and stamps HEAD
        rmSync(t.hangT2Flag, { force: true });
        t.resetLogs();
        const run3 = await fx.runCmdAsync('bash', ['bin/check', '--full']);
        assert.equal(run3.status, 0, run3.stderr + run3.stdout);
        assert.equal(fx.countLines(fx.tier1Marker), 0);
        assert.equal(fx.countLines(t.passFastLog), 0);
        assert.equal(fx.countLines(t.timeoutALog), 0);
        assert.equal(fx.countLines(fx.tier2Marker), 1);
        assert.equal(readFileSync(t.stampPath, 'utf8').trim(), head1);
        assert.equal(fx.runPrePush(head1).status, 0);
        assert.equal(readFileCache(cacheDir).entries['tests/build/e2e.test.js']?.length, 1);
        const entry3 = JSON.parse(readFileSync(path.join(cacheDir, `${tree1}.json`), 'utf8')).entries[envKey];
        assert.equal(entry3.fullPassed, true);
        assert.equal(entry3.timedOutTests, undefined);

        // Run 4: repeat check skips everything cleanly
        t.resetLogs();
        assert.equal((await fx.runCmdAsync('bash', ['bin/check', '--full'])).status, 0);
        assert.equal(fx.countLines(fx.tier1Marker) + fx.countLines(t.passFastLog) + fx.countLines(t.timeoutALog) + fx.countLines(fx.tier2Marker), 0);

        // Hard wall-clock timeout (--hard-timeout-ms) preserves passed files and recovers cleanly on retry
        const { head: head2, tree: tree2 } = t.commitTouch(['tests/build/e2e.test.js'], 'hard-timeout');
        writeFileSync(t.hardTimeoutT2Flag, '1', 'utf8');
        t.resetLogs();
        const hardFail = await fx.runCmdAsync('bash', ['bin/check', '--full', '--hang-timeout-ms', '2000', '--hard-timeout-ms', '450']);
        assert.notEqual(hardFail.status, 0);
        assert.match(hardFail.stdout, /Timeout-only failure on tree/);
        assert.equal(existsSync(t.stampPath), false);
        assert.deepEqual(
          JSON.parse(readFileSync(path.join(cacheDir, `${tree2}.json`), 'utf8')).entries[envKey].timedOutTests,
          ['tests/build/e2e.test.js'],
        );

        rmSync(t.hardTimeoutT2Flag, { force: true });
        t.resetLogs();
        const hardRecover = await fx.runCmdAsync('bash', ['bin/check', '--full']);
        assert.equal(hardRecover.status, 0, hardRecover.stderr + hardRecover.stdout);
        assert.equal(fx.countLines(fx.tier1Marker) + fx.countLines(t.passFastLog) + fx.countLines(t.timeoutALog), 0);
        assert.equal(fx.countLines(fx.tier2Marker), 1);
        assert.equal(readFileSync(t.stampPath, 'utf8').trim(), head2);
      } finally {
        fx.cleanup();
      }
    },

    async () => {
      // Non-timeout failures (assertion after timeout, mixed timeout + assertion, attempt-1 assertion -> attempt-2 timeout)
      // must always invalidate tree cache and refuse to stamp.
      const fx = await cloneFixtureRepo({ preChecked: false, prefix: 'gd-cc-to-neg-' });
      try {
        const { cacheDir } = fx;
        const t = seedTimeoutFixture(fx);

        // 1. Timeout-only run followed by real assertion error clears tree cache and forces baseline re-run
        const tree1Path = path.join(cacheDir, `${fx.git(['rev-parse', 'HEAD^{tree}']).trim()}.json`);
        writeFileSync(t.timeoutAFlag, '1', 'utf8');
        assert.notEqual((await fx.runCmdAsync('bash', ['bin/check', '--full'])).status, 0);
        assert.equal(existsSync(tree1Path), true);
        assert.equal(existsSync(t.stampPath), false);

        rmSync(t.timeoutAFlag, { force: true });
        writeFileSync(t.assertAFlag, '1', 'utf8');
        assert.notEqual((await fx.runCmdAsync('bash', ['bin/check', '--full'])).status, 0);
        assert.equal(existsSync(tree1Path), false, 'real non-timeout assertion failure must delete tree cache entry');
        assert.equal(existsSync(t.stampPath), false);

        rmSync(t.assertAFlag, { force: true });
        t.resetLogs();
        assert.equal((await fx.runCmdAsync('bash', ['bin/check', '--full'])).status, 0);
        assert.equal(fx.countLines(fx.tier1Marker), 1, 'baseline must re-run after non-timeout failure invalidated tree cache');
        assert.equal(fx.countLines(t.timeoutALog), 1);

        // 2. Mixed timeout + real assertion failure in the same run must NOT preserve tree cache or stamp
        const { tree: tree2 } = t.commitTouch(['tests/cli/timeout-a.test.js', 'tests/build/e2e.test.js'], 'mixed-check');
        writeFileSync(t.assertAFlag, '1', 'utf8');
        writeFileSync(t.hangT2Flag, '1', 'utf8');
        assert.notEqual((await fx.runCmdAsync('bash', ['bin/check', '--full', '--hang-timeout-ms', '450'])).status, 0);
        assert.equal(existsSync(path.join(cacheDir, `${tree2}.json`)), false);
        assert.equal(existsSync(t.stampPath), false);
        rmSync(t.assertAFlag, { force: true });
        rmSync(t.hangT2Flag, { force: true });

        // 3. Attempt-1 assertion followed by attempt-2 timeout on auto-retry must NOT preserve tree cache
        const { tree: tree3 } = t.commitTouch(['tests/cli/timeout-a.test.js'], 'assert-then-timeout');
        rmSync(t.assertThenTimeoutCount, { force: true });
        writeFileSync(t.assertThenTimeoutAFlag, '1', 'utf8');
        assert.notEqual((await fx.runCmdAsync('bash', ['bin/check', '--full'])).status, 0);
        assert.equal(readFileSync(t.assertThenTimeoutCount, 'utf8'), '2');
        assert.equal(existsSync(path.join(cacheDir, `${tree3}.json`)), false);
        assert.equal(existsSync(t.stampPath), false);
      } finally {
        fx.cleanup();
      }
    },

    async () => {
      // bin/merge timeout-only retry across worktrees: second merge re-runs ONLY the timed-out test and pushes
      const fx = await cloneFixtureRepo({ preChecked: false, prefix: 'gd-cc-to-merge-' });
      try {
        const t = seedTimeoutFixture(fx);
        const mergeEnv = { ...fx.env, GUTENDOCS_PUBLIC_REMOTE: fx.publicDir };
        assert.equal((await fx.runCmdAsync('bash', ['bin/check', '--full'])).status, 0);
        fx.git(['push', '-u', 'origin', 'main']);
        const wtDir = path.join(fx.parent, 'wt-merge-timeout');
        fx.git(['worktree', 'add', '-b', 'feat-merge-timeout', wtDir, 'main'], mergeEnv);
        seedNodeModulesStamp(wtDir);
        writeFile(wtDir, 'src/content/sample.js', 'export const v = 99;\n');
        fx.git(['add', 'src/content/sample.js'], mergeEnv, wtDir);
        fx.git(['commit', '-m', 'touch content for merge timeout retry'], mergeEnv, wtDir);

        // First bin/merge hits test timeout in timeout-a; rolls back main without pushing
        writeFileSync(t.timeoutAFlag, '1', 'utf8');
        t.resetLogs();
        assert.notEqual((await fx.runCmdAsync('bash', ['bin/merge'], { cwd: wtDir, env: mergeEnv })).status, 0);
        assert.equal(fx.countLines(fx.tier1Marker), 1);
        assert.equal(fx.countLines(t.passFastLog), 1);
        assert.equal(fx.countLines(fx.tier2Marker), 1);
        assert.equal(fx.countLines(t.timeoutALog), 2);

        // Second bin/merge on unchanged branch re-runs ONLY timeout-a, stamps, and pushes origin main
        rmSync(t.timeoutAFlag, { force: true });
        t.resetLogs();
        const mergeOk = await fx.runCmdAsync('bash', ['bin/merge'], { cwd: wtDir, env: mergeEnv });
        assert.equal(mergeOk.status, 0, mergeOk.stderr + mergeOk.stdout);
        assert.equal(fx.countLines(fx.tier1Marker), 0);
        assert.equal(fx.countLines(t.passFastLog), 0);
        assert.equal(fx.countLines(fx.tier2Marker), 0);
        assert.equal(fx.countLines(t.timeoutALog), 1);
        const mergedSha = fx.git(['rev-parse', 'HEAD'], mergeEnv).trim();
        assert.equal(fx.git(['rev-parse', 'origin/main'], mergeEnv).trim(), mergedSha);
        assert.equal(readFileSync(t.stampPath, 'utf8').trim(), mergedSha);
      } finally {
        fx.cleanup();
      }
    },
  ];

  await runPoolSettled(groups, 4, async (fn) => fn());
});

test('computeProjectState fails closed on non-git dir, unborn repo, and unmerged conflicts', async () => {
  await withTempDirAsync('gd-cc-git-fail-closed-', async (parent) => {
    const nonGit = path.join(parent, 'non-git');
    mkdirSync(nonGit, { recursive: true });
    assert.equal(computeProjectState(nonGit).cacheable, false);
    assert.equal((await evaluateCheckCache({ repoRoot: nonGit, requestedMode: 'select' })).status, 'uncacheable');

    const fx = await cloneFixtureRepo({ preChecked: false, prefix: 'gd-cc-unborn-' });
    try {
      const unbornDir = path.join(parent, 'unborn');
      mkdirSync(unbornDir, { recursive: true });
      fx.git(['init', '-b', 'main'], fx.env, unbornDir);
      assert.equal(computeProjectState(unbornDir, fx.env).cacheable, false);
      assert.equal((await evaluateCheckCache({ repoRoot: unbornDir, requestedMode: 'select', env: fx.env })).status, 'uncacheable');

      // Real UU merge conflict fails closed
      fx.git(['checkout', '-b', 'conflict-branch']);
      writeFile(fx.repoDir, 'README.md', '# Branch line\n');
      fx.git(['add', 'README.md']);
      fx.git(['commit', '-m', 'branch readme']);
      fx.git(['checkout', 'main']);
      writeFile(fx.repoDir, 'README.md', '# Main line\n');
      fx.git(['add', 'README.md']);
      fx.git(['commit', '-m', 'main readme']);
      const conflictMerge = await fx.runCmdAsync('git', ['merge', '--no-edit', 'conflict-branch']);
      assert.notEqual(conflictMerge.status, 0);
      const conflictState = computeProjectState(fx.repoDir, fx.env);
      assert.equal(conflictState.cacheable, false);
      assert.match(conflictState.reason, /unmerged/);
      assert.equal((await evaluateCheckCache({ repoRoot: fx.repoDir, requestedMode: 'select', env: fx.env })).status, 'uncacheable');
    } finally {
      fx.cleanup();
    }
  });
});

test('recordCheckResult rejects invalid runs and invalidates tree-cache hits on chromeIdentity or resolvedWpVersion change', async () => {
  await withTempDirAsync('gd-cc-tier3-', async (parent) => {
    const fx = await cloneFixtureRepo({ preChecked: false, prefix: 'gd-cc-t3-repo-' });
    try {
      const { repoDir, env, cacheDir } = fx;
      writeFile(
        repoDir,
        'tests/blocks/code-copy-browser.test.js',
        `import test from 'node:test'; test('copy', () => {});\n`,
      );
      fx.git(['add', 'tests/blocks/code-copy-browser.test.js']);
      fx.git(['commit', '-m', 'add tier3 test']);

      const wpEnv = { ...env, GUTENDOCS_TEST_RESOLVED_LATEST_WP: '6.8.1' };
      const plan = await evaluateCheckCache({
        repoRoot: repoDir,
        requestedMode: 'full',
        env: wpEnv,
      });
      assert.equal(plan.status, 'miss');
      assert.deepEqual(plan.selection.tier3, ['tests/blocks/code-copy-browser.test.js']);
      assert.equal(plan.resolvedWpVersion, '6.8.1');

      const basePassingReport = {
        runId: 'run-all-3',
        exitCode: 0,
        failures: [],
        cancelledFiles: [],
        unrunFiles: [],
        tier1: { results: [{ file: 'tests/baseline.test.js', passed: true }] },
        tier2: { results: [{ file: 'tests/build/e2e.test.js', passed: true }] },
        tier3: { results: [{ file: 'tests/blocks/code-copy-browser.test.js', passed: true }] },
      };

      // Reject non-zero exitCode, non-empty failures, cancelledFiles, and unrunFiles
      for (const [label, patch] of [
        ['exitCode !== 0', { exitCode: 1 }],
        ['non-empty failures', { failures: [{ file: 'tests/baseline.test.js' }] }],
        ['non-empty cancelledFiles', { cancelledFiles: ['tests/build/e2e.test.js'] }],
        ['non-empty unrunFiles', { unrunFiles: ['tests/blocks/code-copy-browser.test.js'] }],
      ]) {
        const res = recordCheckResult({
          repoRoot: repoDir,
          plan,
          timingReport: { ...basePassingReport, ...patch },
          env: wpEnv,
        });
        assert.equal(res.recorded, false, `recordCheckResult must reject ${label}`);
      }

      // Omitting tier3 result must refuse to record fullPassed
      const incomplete = recordCheckResult({
        repoRoot: repoDir,
        plan,
        timingReport: { ...basePassingReport, runId: 'run-incomplete', tier3: { results: [] } },
        env: wpEnv,
      });
      assert.equal(incomplete.recorded, false);

      // Failing tier3 result must refuse to record
      const failedT3 = recordCheckResult({
        repoRoot: repoDir,
        plan,
        timingReport: {
          ...basePassingReport,
          runId: 'run-failed-t3',
          tier3: { results: [{ file: 'tests/blocks/code-copy-browser.test.js', passed: false }] },
        },
        env: wpEnv,
      });
      assert.equal(failedT3.recorded, false);

      // Passing all 3 tiers records tier3, chromeIdentity, and resolvedWpVersion
      const recorded = recordCheckResult({
        repoRoot: repoDir,
        plan,
        timingReport: basePassingReport,
        env: wpEnv,
      });
      assert.equal(recorded.recorded, true);
      assert.equal(recorded.fullPassed, true);

      const savedDoc = JSON.parse(readFileSync(path.join(cacheDir, `${plan.stateBefore.treeSha}.json`), 'utf8'));
      const savedEntry = savedDoc.entries[plan.stateBefore.envKey];
      assert.equal(savedEntry.resolvedWpVersion, '6.8.1');
      assert.deepEqual(savedEntry.chromeIdentity, plan.chromeIdentity);

      const hitPlan = await evaluateCheckCache({
        repoRoot: repoDir,
        requestedMode: 'full',
        env: wpEnv,
      });
      assert.equal(hitPlan.status, 'hit');
      assert.ok(hitPlan.reusedFiles.includes('tests/blocks/code-copy-browser.test.js'));

      // Differing GUTENDOCS_TEST_RESOLVED_LATEST_WP invalidates WP-backed Tier 2 only (no network call)
      const wpMismatchPlan = await evaluateCheckCache({
        repoRoot: repoDir,
        requestedMode: 'full',
        env: { ...env, GUTENDOCS_TEST_RESOLVED_LATEST_WP: '6.8.2' },
        readOnly: true,
      });
      assert.equal(wpMismatchPlan.status, 'partial');
      assert.deepEqual(wpMismatchPlan.remainingFiles, ['tests/build/e2e.test.js']);
      assert.ok(wpMismatchPlan.reusedFiles.includes('tests/baseline.test.js'));
      assert.ok(wpMismatchPlan.reusedFiles.includes('tests/blocks/code-copy-browser.test.js'));

      // Differing entry.chromeIdentity invalidates Tier 3 only (tree-cache check with file-cache disabled,
      // because file-cache already holds a genuine pass for the host's current Chromium binary)
      const savedChrome = savedEntry.chromeIdentity;
      savedEntry.chromeIdentity = { path: '/stale/chrome', size: 1, mtimeMs: 1 };
      writeFileSync(path.join(cacheDir, `${plan.stateBefore.treeSha}.json`), `${JSON.stringify(savedDoc, null, 2)}\n`, 'utf8');
      const chromeMismatchPlan = await evaluateCheckCache({
        repoRoot: repoDir,
        requestedMode: 'full',
        env: { ...wpEnv, GUTENDOCS_DISABLE_FILE_CACHE: '1' },
        readOnly: true,
      });
      assert.equal(chromeMismatchPlan.status, 'partial');
      assert.deepEqual(chromeMismatchPlan.remainingFiles, ['tests/blocks/code-copy-browser.test.js']);
      assert.ok(chromeMismatchPlan.reusedFiles.includes('tests/baseline.test.js'));
      assert.ok(chromeMismatchPlan.reusedFiles.includes('tests/build/e2e.test.js'));

      // In-place Chromium binary upgrade with file-cache enabled invalidates Tier 3 across BOTH caches
      const fakeChromePath = path.join(parent, 'fake-chrome');
      writeFileSync(fakeChromePath, 'chrome-v1', 'utf8');
      const checkCacheUrl = new URL('./check-cache.js', import.meta.url).href;
      const chromeUpgradeScript = `
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { evaluateCheckCache, recordCheckResult } from ${JSON.stringify(checkCacheUrl)};
const repoRoot = ${JSON.stringify(repoDir)};
const fakeChrome = ${JSON.stringify(fakeChromePath)};
const plan1 = await evaluateCheckCache({ repoRoot, requestedMode: 'full', env: process.env });
assert.equal(plan1.chromeIdentity?.path, fakeChrome);
const rec = recordCheckResult({
  repoRoot,
  plan: plan1,
  timingReport: {
    runId: 'run-chrome-v1',
    exitCode: 0,
    failures: [],
    cancelledFiles: [],
    unrunFiles: [],
    tier1: { results: [{ file: 'tests/baseline.test.js', passed: true }] },
    tier2: { results: [{ file: 'tests/build/e2e.test.js', passed: true }] },
    tier3: { results: [{ file: 'tests/blocks/code-copy-browser.test.js', passed: true }] },
  },
  env: process.env,
});
assert.equal(rec.recorded, true);
assert.equal((await evaluateCheckCache({ repoRoot, requestedMode: 'full', env: process.env })).status, 'hit');
writeFileSync(fakeChrome, 'chrome-v2-upgraded', 'utf8');
const plan2 = await evaluateCheckCache({ repoRoot, requestedMode: 'full', env: process.env, readOnly: true });
assert.equal(plan2.status, 'partial');
assert.deepEqual(plan2.remainingFiles, ['tests/blocks/code-copy-browser.test.js']);
assert.ok(plan2.reusedFiles.includes('tests/baseline.test.js'));
assert.ok(plan2.reusedFiles.includes('tests/build/e2e.test.js'));
`;
      const chromeUpgradeProc = spawnSync(process.execPath, ['--input-type=module', '-e', chromeUpgradeScript], {
        cwd: repoDir,
        encoding: 'utf8',
        env: { ...wpEnv, GUTENDOCS_CHROME_PATH: fakeChromePath },
      });
      assert.equal(chromeUpgradeProc.status, 0, chromeUpgradeProc.stderr + chromeUpgradeProc.stdout);

      // Restore chromeIdentity and verify cached timing report reuse
      savedEntry.chromeIdentity = savedChrome;
      writeFileSync(path.join(cacheDir, `${plan.stateBefore.treeSha}.json`), `${JSON.stringify(savedDoc, null, 2)}\n`, 'utf8');
      const cachedTimingPath = path.join(parent, 'tier3-cached-timing.json');
      recordCheckResult({
        repoRoot: repoDir,
        plan: hitPlan,
        reused: true,
        writeCachedTimingPath: cachedTimingPath,
        env: wpEnv,
      });
      const cachedTiming = JSON.parse(readFileSync(cachedTimingPath, 'utf8'));
      assert.equal(cachedTiming.cached, true);
      assert.equal(cachedTiming.runId, 'run-all-3');
      assert.deepEqual(cachedTiming.tier1.files, ['tests/baseline.test.js']);
      assert.deepEqual(cachedTiming.tier2.files, ['tests/build/e2e.test.js']);
      assert.deepEqual(cachedTiming.tier3.files, ['tests/blocks/code-copy-browser.test.js']);
      assert.equal(cachedTiming.tier1.skipped, true);
      assert.equal(cachedTiming.tier2.skipped, true);
      assert.equal(cachedTiming.tier3.skipped, true);
      assert.equal(cachedTiming.exitCode, 0);
      assert.deepEqual(cachedTiming.failures, []);
    } finally {
      fx.cleanup();
    }
  });
});

test('isTimeoutOnlyFailureReport and narrow timeout-only preservation handle all timeout and non-timeout cases fail-closed', async () => {
  const mkRes = (file, status, extra = {}) => ({
    file,
    passed: false,
    terminateReason: null,
    hadNonTimeoutFailure: false,
    failures: status ? [{ file, status }] : [],
    ...extra,
  });
  const mkReport = (resList, overrides = {}) => ({
    exitCode: 1,
    cancelledFiles: [],
    unrunFiles: [],
    tier1: { results: [{ file: 'tests/baseline.test.js', passed: true }] },
    tier2: { results: resList },
    tier3: { results: [] },
    failures: resList.flatMap((r) => r.failures),
    ...overrides,
  });

  for (const [label, report] of [
    ['hang timeout', mkReport([mkRes('tests/build/e2e.test.js', 'hung', { terminateReason: 'HANG' })])],
    ['hard timeout', mkReport([mkRes('tests/build/e2e.test.js', 'timeout', { terminateReason: 'TIMEOUT' })])],
    ['node:test testTimeoutFailure', mkReport([mkRes('tests/cli/slow.test.js', 'timeout')])],
  ]) {
    assert.equal(isTimeoutOnlyFailureReport(report), true, `${label} must classify as timeout-only`);
  }

  const hangRes = mkRes('tests/a.test.js', 'hung', { terminateReason: 'HANG' });
  for (const [label, report] of [
    ['null report', null],
    ['missing exitCode', mkReport([hangRes], { exitCode: undefined })],
    ['passing exitCode 0', mkReport([hangRes], { exitCode: 0 })],
    ['empty failures', mkReport([], { failures: [] })],
    ['empty failing tier results', mkReport([], { failures: [{ file: 'tests/a.test.js', status: 'timeout' }] })],
    ['failure entry missing file', mkReport([hangRes], { failures: [{ file: '', status: 'hung' }] })],
    ['failing tier result with empty failures and null terminateReason', mkReport([mkRes('tests/a.test.js', null)], { failures: [{ file: 'tests/a.test.js', status: 'timeout' }] })],
    ['assertion failure', mkReport([mkRes('tests/a.test.js', 'failed')])],
    ['crash failure', mkReport([mkRes('tests/a.test.js', 'crashed')])],
    ['stale failure', mkReport([mkRes('tests/a.test.js', 'stale')])],
    ['mixed timeout + assertion failure', mkReport([hangRes, mkRes('tests/b.test.js', 'failed')])],
    ['attempt-1 assertion then attempt-2 timeout', mkReport([mkRes('tests/build/e2e.test.js', 'hung', { terminateReason: 'HANG', hadNonTimeoutFailure: true })])],
    ['cancelled run', mkReport([hangRes], { cancelledFiles: ['tests/b.test.js'] })],
    ['fail-fast unrun files', mkReport([hangRes], { unrunFiles: ['tests/b.test.js'] })],
  ]) {
    assert.equal(isTimeoutOnlyFailureReport(report), false, `${label} must not classify as timeout-only`);
  }

  // Narrower timeout-only failure preserves prior wider passedTests and timedOutTests for the same tree
  const fx = await cloneFixtureRepo({ preChecked: false, prefix: 'gd-cc-narrow-to-' });
  try {
    const { repoDir, env, cacheDir } = fx;
    const plan = await evaluateCheckCache({ repoRoot: repoDir, requestedMode: 'full', force: true, env });
    const { treeSha, envKey } = plan.stateBefore;
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      path.join(cacheDir, `${treeSha}.json`),
      `${JSON.stringify({
        version: 1,
        treeSha,
        entries: {
          [envKey]: {
            passedTests: ['tests/baseline.test.js', 'tests/installer/pass-fast.test.js', 'tests/runner/meta.test.js'],
            fullPassed: false,
            timedOutTests: ['tests/build/e2e.test.js', 'tests/cli/timeout-a.test.js'],
            verifications: [],
            updatedAt: new Date().toISOString(),
          },
        },
      }, null, 2)}\n`,
      'utf8',
    );
    const inv = invalidateCheckCache({
      repoRoot: repoDir,
      plan: { ...plan, force: false, reusedFiles: ['tests/baseline.test.js'], remainingFiles: ['tests/cli/timeout-a.test.js'] },
      timingReport: { runId: 'narrow-timeout', ...mkReport([mkRes('tests/cli/timeout-a.test.js', 'timeout')]) },
      env,
    });
    assert.equal(inv.timeoutOnly, true);
    const preserved = JSON.parse(readFileSync(path.join(cacheDir, `${treeSha}.json`), 'utf8')).entries[envKey];
    assert.deepEqual(preserved.passedTests, ['tests/baseline.test.js', 'tests/installer/pass-fast.test.js', 'tests/runner/meta.test.js']);
    assert.deepEqual(preserved.timedOutTests, ['tests/build/e2e.test.js', 'tests/cli/timeout-a.test.js']);
  } finally {
    fx.cleanup();
  }
});
