import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  computeProjectState,
  pruneCheckCache,
  resolveCheckCacheDir,
} from './check-cache.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const hasInternalBinScripts = [
  'bin/check',
  'bin/merge',
  'bin/deploy',
  'bin/sync-public',
  '.githooks/pre-push',
].every((rel) => existsSync(path.join(REPO_ROOT, rel)));

const activeTempDirs = new Set();
process.on('exit', () => {
  for (const dir of [...activeTempDirs]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors on exit.
    }
  }
});

function withTempDir(prefix, fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  activeTempDirs.add(dir);
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      activeTempDirs.delete(dir);
      rmSync(dir, { recursive: true, force: true });
    });
}

function writeFile(root, rel, content) {
  const abs = path.join(root, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

function offlineGitEnv(extra = {}) {
  const env = { ...process.env };
  delete env.GUTENDOCS_CHECK_CACHE_DIR;
  delete env.GUTENDOCS_CHECK_FORCE;
  delete env.GUTENDOCS_SKIP_LIVE_PLAYGROUND;
  delete env.GUTENDOCS_SKIP_BROWSER_TESTS;
  delete env.SSH_AUTH_SOCK;
  delete env.SSH_AGENT_PID;
  return {
    ...env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND: '/bin/false',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
    ...extra,
  };
}

function git(cwd, args, env = offlineGitEnv()) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function runPrePush(dir, sha, env = offlineGitEnv()) {
  return spawnSync('bash', ['.githooks/pre-push'], {
    cwd: dir,
    env,
    input: `refs/heads/main ${sha} refs/heads/main 0000000000000000000000000000000000000000\n`,
    encoding: 'utf8',
  });
}

function seedNodeModulesStamp(dir) {
  writeFile(dir, 'node_modules/.package-lock.json', '{}\n');
  const futureSec = Date.now() / 1000 + 60;
  utimesSync(path.join(dir, 'node_modules/.package-lock.json'), futureSec, futureSec);
}

function createFixtureRepo(parent, { withDeploySites = false } = {}) {
  const mainWt = path.join(parent, 'repo');
  const originBare = path.join(parent, 'origin.git');
  const publicBare = path.join(parent, 'public.git');
  const markersDir = path.join(parent, 'markers');
  mkdirSync(mainWt, { recursive: true });
  mkdirSync(markersDir, { recursive: true });

  const tier1Marker = path.join(markersDir, 'tier1.log');
  const tier2Marker = path.join(markersDir, 'tier2.log');
  const failTier1Flag = path.join(markersDir, 'fail-t1');
  const failTier2Flag = path.join(markersDir, 'fail-t2');
  const mutateDuringTestFlag = path.join(markersDir, 'mutate-during-test');
  const cliLog = path.join(markersDir, 'cli.log');

  git(mainWt, ['init', '-b', 'main']);
  git(parent, ['init', '--bare', '-b', 'main', originBare]);
  git(parent, ['init', '--bare', '-b', 'main', publicBare]);
  git(mainWt, ['remote', 'add', 'origin', originBare]);
  git(mainWt, ['remote', 'add', 'public', publicBare]);
  git(mainWt, ['config', 'core.hooksPath', '.githooks']);

  writeFile(mainWt, 'LICENSE', 'Business Source License 1.1\n');
  writeFile(mainWt, 'README.md', '# Fixture\n');
  writeFile(mainWt, 'AGENTS.md', '# Agents\n');
  symlinkSync('AGENTS.md', path.join(mainWt, 'CLAUDE.md'));
  writeFile(mainWt, 'paseo.json', '{}\n');
  writeFile(mainWt, '.paseo/engineers.json', '{}\n');
  writeFile(mainWt, 'internal-docs/notes.md', 'initial\n');
  writeFile(mainWt, 'src/wp-bridge/LICENSE', 'GNU GENERAL PUBLIC LICENSE\n');
  writeFile(mainWt, 'src/content/sample.js', 'export const v = 1;\n');
  writeFile(mainWt, 'skills/gutendocs/SKILL.md', '---\nname: gutendocs\ndescription: Fixture skill.\n---\n');
  writeFile(
    mainWt,
    'src/cli/index.js',
    `#!/usr/bin/env node
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(cliLog)}, JSON.stringify({ cwd: process.cwd(), args }) + '\\n');
if (args[0] === 'build' || args[0] === 'deploy') {
  const distDir = path.join(process.cwd(), 'dist');
  mkdirSync(distDir, { recursive: true });
  writeFileSync(path.join(distDir, 'index.html'), '<html></html>\\n', 'utf8');
}
`,
  );
  chmodSync(path.join(mainWt, 'src/cli/index.js'), 0o755);

  const pkg = {
    name: '@presswow/gutendocs',
    version: '0.0.0',
    type: 'module',
    license: 'SEE LICENSE IN LICENSE',
    publishConfig: { access: 'public' },
    engines: { node: '>=24.18.0', npm: '>=11.16.0' },
    bin: { gutendocs: 'src/cli/index.js' },
    files: ['src/', 'skills/', 'LICENSE', 'README.md'],
    scripts: { test: 'node tests/runner/run-tests.js --full' },
  };
  writeFile(mainWt, 'package.json', `${JSON.stringify(pkg, null, 2)}\n`);
  writeFile(
    mainWt,
    'package-lock.json',
    `${JSON.stringify({
      name: pkg.name,
      version: pkg.version,
      lockfileVersion: 3,
      packages: { '': { name: pkg.name, version: pkg.version, engines: pkg.engines } },
    }, null, 2)}\n`,
  );
  writeFile(mainWt, '.gitignore', 'node_modules/\ndist/\n.gutendocs/\n');

  writeFile(
    mainWt,
    'tests/baseline.test.js',
    `import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
test('tier1', () => {
  appendFileSync(${JSON.stringify(tier1Marker)}, 'ran\\n');
  mkdirSync(path.join(process.cwd(), 'dist'), { recursive: true });
  writeFileSync(path.join(process.cwd(), 'dist', 'ignored-test-artifact.txt'), 'ok\\n');
  if (existsSync(${JSON.stringify(mutateDuringTestFlag)})) {
    writeFileSync(path.join(process.cwd(), 'mutated-mid-run.tmp'), 'changed\\n');
  }
  if (existsSync(${JSON.stringify(failTier1Flag)})) {
    throw new Error('tier1 failed intentionally');
  }
});
`,
  );
  writeFile(
    mainWt,
    'tests/build/e2e.test.js',
    `import { appendFileSync, existsSync } from 'node:fs';
import test from 'node:test';
test('tier2', () => {
  appendFileSync(${JSON.stringify(tier2Marker)}, 'ran\\n');
  if (existsSync(${JSON.stringify(failTier2Flag)})) {
    throw new Error('tier2 failed intentionally');
  }
});
`,
  );

  if (withDeploySites) {
    writeFile(mainWt, 'public-docs/marketing/gutendocs.json', JSON.stringify({ version: 1, title: 'Mkt', staticFiles: [] }));
    writeFile(mainWt, 'public-docs/docs/gutendocs.json', JSON.stringify({ version: 1, title: 'Docs' }));
  }

  for (const rel of [
    'bin/check',
    'bin/merge',
    'bin/deploy',
    'bin/sync-public',
    '.githooks/pre-push',
    'tests/runner/select-tests.js',
    'tests/runner/run-tests.js',
    'tests/runner/run-store.js',
    'tests/runner/check-cache.js',
    'tests/runner/case-reporter.mjs',
    'tests/runner/case-filter.mjs',
  ]) {
    mkdirSync(path.dirname(path.join(mainWt, rel)), { recursive: true });
    copyFileSync(path.join(REPO_ROOT, rel), path.join(mainWt, rel));
  }
  for (const execRel of ['bin/check', 'bin/merge', 'bin/deploy', 'bin/sync-public', '.githooks/pre-push']) {
    chmodSync(path.join(mainWt, execRel), 0o755);
  }

  seedNodeModulesStamp(mainWt);
  git(mainWt, ['add', '.']);
  git(mainWt, ['commit', '-m', 'init']);

  const countLines = (file) =>
    existsSync(file)
      ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length
      : 0;
  const resetMarkers = () => {
    rmSync(tier1Marker, { force: true });
    rmSync(tier2Marker, { force: true });
    rmSync(cliLog, { force: true });
  };

  resetMarkers();
  const initCheck = spawnSync('bash', ['bin/check'], { cwd: mainWt, env: offlineGitEnv(), encoding: 'utf8' });
  assert.equal(initCheck.status, 0, initCheck.stderr + initCheck.stdout);
  assert.equal(countLines(tier1Marker), 1, 'initial check must execute Tier 1');
  assert.equal(countLines(tier2Marker), 1, 'initial check without base must fall back to full and execute Tier 2');
  git(mainWt, ['push', '-u', 'origin', 'main']);

  return {
    mainWt,
    originBare,
    publicBare,
    tier1Marker,
    tier2Marker,
    failTier1Flag,
    failTier2Flag,
    mutateDuringTestFlag,
    cliLog,
    countLines,
    resetMarkers,
  };
}

test('repeat check, dirty->commit, amend, invalidations, corrupt cache, and read-only --explain', { skip: !hasInternalBinScripts }, async () => {
  await withTempDir('gd-check-cache-basic-', async (parent) => {
    const fx = createFixtureRepo(parent);
    const { mainWt } = fx;
    const env = offlineGitEnv();
    const stampPath = path.join(mainWt, '.git', 'check-passed');
    const cacheDir = resolveCheckCacheDir(mainWt, env);
    assert.equal(cacheDir, path.join(mainWt, '.git', 'gutendocs-check-cache'));

    // 1. Repeat bin/check on unchanged clean HEAD skips both tiers (including gitignored artifact created by tier1)
    fx.resetMarkers();
    const repeat = spawnSync('bash', ['bin/check'], { cwd: mainWt, env, encoding: 'utf8' });
    assert.equal(repeat.status, 0, repeat.stderr + repeat.stdout);
    assert.equal(fx.countLines(fx.tier1Marker), 0);
    assert.equal(fx.countLines(fx.tier2Marker), 0);
    const head1 = git(mainWt, ['rev-parse', 'HEAD'], env).trim();
    assert.equal(readFileSync(stampPath, 'utf8').trim(), head1);
    assert.equal(runPrePush(mainWt, head1, env).status, 0);

    // 2. Dirty working tree check runs tests without stamping, then committing exact same bytes hits cache and stamps
    git(mainWt, ['checkout', '-b', 'feat-dirty'], env);
    writeFile(mainWt, 'AGENTS.md', '# Agents updated\n');
    const cacheEntriesBeforeDirtyExplain = readdirSync(cacheDir).sort();
    const statusBeforeDirtyExplain = git(mainWt, ['status', '--porcelain'], env);
    const dirtyExplain = spawnSync('bash', ['bin/check', '--explain'], { cwd: mainWt, env, encoding: 'utf8' });
    assert.equal(dirtyExplain.status, 0, dirtyExplain.stderr + dirtyExplain.stdout);
    assert.match(dirtyExplain.stdout, /Check cache: uncacheable/);
    assert.equal(git(mainWt, ['status', '--porcelain'], env), statusBeforeDirtyExplain);
    assert.deepEqual(readdirSync(cacheDir).sort(), cacheEntriesBeforeDirtyExplain);

    fx.resetMarkers();
    rmSync(stampPath, { force: true });
    const dirtyCheck = spawnSync('bash', ['bin/check'], { cwd: mainWt, env, encoding: 'utf8' });
    assert.equal(dirtyCheck.status, 0, dirtyCheck.stderr + dirtyCheck.stdout);
    assert.equal(fx.countLines(fx.tier1Marker), 1);
    assert.equal(fx.countLines(fx.tier2Marker), 0);
    assert.equal(existsSync(stampPath), false, 'dirty working tree must never stamp');

    git(mainWt, ['add', 'AGENTS.md'], env);
    git(mainWt, ['commit', '-m', 'update agents'], env);
    const featHead = git(mainWt, ['rev-parse', 'HEAD'], env).trim();

    // --explain on clean cached commit reports HIT and PARTIAL for --full without creating stamp
    const cleanExplain = spawnSync('bash', ['bin/check', '--explain'], { cwd: mainWt, env, encoding: 'utf8' });
    assert.equal(cleanExplain.status, 0, cleanExplain.stderr + cleanExplain.stdout);
    assert.match(cleanExplain.stdout, /Check cache: HIT/);
    assert.equal(existsSync(stampPath), false);

    const partialExplain = spawnSync('bash', ['bin/check', '--full', '--explain'], { cwd: mainWt, env, encoding: 'utf8' });
    assert.equal(partialExplain.status, 0, partialExplain.stderr + partialExplain.stdout);
    assert.match(partialExplain.stdout, /Check cache: PARTIAL/);
    assert.equal(existsSync(stampPath), false);

    fx.resetMarkers();
    const afterCommit = spawnSync('bash', ['bin/check'], { cwd: mainWt, env, encoding: 'utf8' });
    assert.equal(afterCommit.status, 0, afterCommit.stderr + afterCommit.stdout);
    assert.equal(fx.countLines(fx.tier1Marker), 0);
    assert.equal(fx.countLines(fx.tier2Marker), 0);
    assert.equal(readFileSync(stampPath, 'utf8').trim(), featHead);
    assert.equal(runPrePush(mainWt, featHead, env).status, 0);

    // Message-only amend changes HEAD SHA while keeping tree identical -> skips tests and re-stamps new HEAD
    git(mainWt, ['commit', '--amend', '-m', 'update agents (reworded)'], env);
    const amendedHead = git(mainWt, ['rev-parse', 'HEAD'], env).trim();
    assert.notEqual(amendedHead, featHead);
    fx.resetMarkers();
    const afterAmend = spawnSync('bash', ['bin/check'], { cwd: mainWt, env, encoding: 'utf8' });
    assert.equal(afterAmend.status, 0, afterAmend.stderr + afterAmend.stdout);
    assert.equal(fx.countLines(fx.tier1Marker), 0);
    assert.equal(fx.countLines(fx.tier2Marker), 0);
    assert.equal(readFileSync(stampPath, 'utf8').trim(), amendedHead);
    assert.equal(runPrePush(mainWt, amendedHead, env).status, 0);

    // 3. --timing-json on a cache hit writes a valid cached timing report
    const cachedTimingPath = path.join(parent, 'cached-timing.json');
    const hitWithTiming = spawnSync('bash', ['bin/check', '--timing-json', cachedTimingPath], {
      cwd: mainWt,
      env,
      encoding: 'utf8',
    });
    assert.equal(hitWithTiming.status, 0, hitWithTiming.stderr + hitWithTiming.stdout);
    const cachedTiming = JSON.parse(readFileSync(cachedTimingPath, 'utf8'));
    assert.equal(cachedTiming.cached, true);
    assert.equal(cachedTiming.exitCode, 0);
    assert.deepEqual(cachedTiming.failures, []);

    // 4. Corrupt cache JSON fails closed (re-runs tests and rewrites valid cache file)
    const featTree = git(mainWt, ['rev-parse', 'HEAD^{tree}'], env).trim();
    const featCacheFile = path.join(cacheDir, `${featTree}.json`);
    writeFileSync(featCacheFile, '{corrupt json', 'utf8');
    fx.resetMarkers();
    const afterCorrupt = spawnSync('bash', ['bin/check'], { cwd: mainWt, env, encoding: 'utf8' });
    assert.equal(afterCorrupt.status, 0, afterCorrupt.stderr + afterCorrupt.stdout);
    assert.equal(fx.countLines(fx.tier1Marker), 1, 'corrupt cache file must fail closed and re-run tests');
    assert.doesNotThrow(() => JSON.parse(readFileSync(featCacheFile, 'utf8')));

    // 5. Invalidations: tracked edit, staged vs unstaged divergence, rename, mode bit, symlink target, delete, untracked file
    writeFile(mainWt, 'AGENTS.md', '# Clean uncached commit\n');
    git(mainWt, ['add', 'AGENTS.md'], env);
    git(mainWt, ['commit', '-m', 'clean uncached commit'], env);
    const missExplain = spawnSync('bash', ['bin/check', '--explain'], {
      cwd: mainWt,
      env,
      encoding: 'utf8',
    });
    assert.equal(missExplain.status, 0);
    assert.match(missExplain.stdout, /Check cache: MISS/);

    writeFile(mainWt, 'AGENTS.md', '# Staged\n');
    git(mainWt, ['add', 'AGENTS.md'], env);
    fx.resetMarkers();
    assert.equal(spawnSync('bash', ['bin/check'], { cwd: mainWt, env, encoding: 'utf8' }).status, 0);
    assert.equal(fx.countLines(fx.tier1Marker), 1, 'staged change must run tests');

    // Diverge working tree from staged index -> different tree, must miss
    writeFile(mainWt, 'AGENTS.md', '# Unstaged diverges from staged\n');
    fx.resetMarkers();
    assert.equal(spawnSync('bash', ['bin/check'], { cwd: mainWt, env, encoding: 'utf8' }).status, 0);
    assert.equal(fx.countLines(fx.tier1Marker), 1, 'unstaged edit over staged file must invalidate cache');

    git(mainWt, ['add', 'AGENTS.md'], env);
    git(mainWt, ['commit', '-m', 'diverged content'], env);

    // Rename (same bytes, new path)
    git(mainWt, ['mv', 'internal-docs/notes.md', 'internal-docs/notes-moved.md'], env);
    fx.resetMarkers();
    assert.equal(spawnSync('bash', ['bin/check'], { cwd: mainWt, env, encoding: 'utf8' }).status, 0);
    assert.equal(fx.countLines(fx.tier1Marker), 1, 'file rename must invalidate cache');

    // Executable mode bit change
    chmodSync(path.join(mainWt, 'internal-docs/notes-moved.md'), 0o755);
    fx.resetMarkers();
    assert.equal(spawnSync('bash', ['bin/check'], { cwd: mainWt, env, encoding: 'utf8' }).status, 0);
    assert.equal(fx.countLines(fx.tier1Marker), 1, 'mode bit change must invalidate cache');

    // Delete tracked file
    git(mainWt, ['rm', '-f', 'internal-docs/notes-moved.md'], env);
    fx.resetMarkers();
    assert.equal(spawnSync('bash', ['bin/check'], { cwd: mainWt, env, encoding: 'utf8' }).status, 0);
    assert.equal(fx.countLines(fx.tier1Marker), 1, 'file deletion must invalidate cache');

    // Untracked file
    writeFile(mainWt, 'new-untracked.txt', 'hello\n');
    fx.resetMarkers();
    assert.equal(spawnSync('bash', ['bin/check'], { cwd: mainWt, env, encoding: 'utf8' }).status, 0);
    assert.equal(fx.countLines(fx.tier1Marker), 1, 'new untracked file must invalidate cache');

    // Symlink target change (commit clean state first, then repoint CLAUDE.md)
    rmSync(path.join(mainWt, 'new-untracked.txt'), { force: true });
    unlinkSync(path.join(mainWt, 'CLAUDE.md'));
    symlinkSync('README.md', path.join(mainWt, 'CLAUDE.md'));
    assert.equal(computeProjectState(mainWt, env).treeSha !== featTree, true);
  });
});

test('cross-worktree Tier 2 check -> merge -> post-merge check & deploy skip duplicates and origin/main shift widens required tests', { skip: !hasInternalBinScripts }, async () => {
  await withTempDir('gd-check-cache-e2e-', async (parent) => {
    const fx = createFixtureRepo(parent, { withDeploySites: true });
    const { mainWt, publicBare } = fx;
    const env = offlineGitEnv({ GUTENDOCS_PUBLIC_REMOTE: publicBare });
    const sharedCacheDir = resolveCheckCacheDir(mainWt, env);
    const wtDir = path.join(parent, 'wt-feat');

    // 1. Real src/ change requiring BOTH Tier 1 and Tier 2 across worktrees
    git(mainWt, ['worktree', 'add', '-b', 'feat-src', wtDir, 'main'], env);
    seedNodeModulesStamp(wtDir);
    assert.equal(resolveCheckCacheDir(wtDir, env), sharedCacheDir, 'worktrees must share check cache dir');
    writeFile(wtDir, 'src/content/sample.js', 'export const v = 2;\n');
    git(wtDir, ['add', 'src/content/sample.js'], env);
    git(wtDir, ['commit', '-m', 'update src content'], env);

    fx.resetMarkers();
    const wtCheck = spawnSync('bash', ['bin/check'], { cwd: wtDir, env, encoding: 'utf8' });
    assert.equal(wtCheck.status, 0, wtCheck.stderr + wtCheck.stdout);
    assert.equal(fx.countLines(fx.tier1Marker), 1);
    assert.equal(fx.countLines(fx.tier2Marker), 1, 'src/content change must run Tier 2');

    // Direct bin/deploy after bin/check (before merge) also skips tests and creates dist/
    fx.resetMarkers();
    const directDeploy = spawnSync('bash', ['bin/deploy', '--dry-run'], { cwd: wtDir, env, encoding: 'utf8' });
    assert.equal(directDeploy.status, 0, directDeploy.stderr + directDeploy.stdout);
    assert.equal(fx.countLines(fx.tier1Marker), 0);
    assert.equal(fx.countLines(fx.tier2Marker), 0);
    assert.equal(fx.countLines(fx.cliLog), 2);

    // bin/merge from feature worktree reuses shared tree cache on main without re-running Tier 1 or Tier 2
    fx.resetMarkers();
    const mergeRes = spawnSync('bash', ['bin/merge'], { cwd: wtDir, env, encoding: 'utf8' });
    assert.equal(mergeRes.status, 0, mergeRes.stderr + mergeRes.stdout);
    assert.equal(fx.countLines(fx.tier1Marker), 0);
    assert.equal(fx.countLines(fx.tier2Marker), 0);
    const mergedSha = git(mainWt, ['rev-parse', 'HEAD'], env).trim();
    assert.equal(git(mainWt, ['rev-parse', 'origin/main'], env).trim(), mergedSha);
    assert.equal(readFileSync(path.join(mainWt, '.git', 'check-passed'), 'utf8').trim(), mergedSha);

    // Post-merge bin/check and repeat bin/deploy on main (HEAD === origin/main) both skip tests
    fx.resetMarkers();
    assert.equal(spawnSync('bash', ['bin/check'], { cwd: mainWt, env, encoding: 'utf8' }).status, 0);
    assert.equal(fx.countLines(fx.tier1Marker), 0);
    assert.equal(fx.countLines(fx.tier2Marker), 0);

    fx.resetMarkers();
    const postMergeDeploy = spawnSync('bash', ['bin/deploy', '--dry-run'], { cwd: mainWt, env, encoding: 'utf8' });
    assert.equal(postMergeDeploy.status, 0, postMergeDeploy.stderr + postMergeDeploy.stdout);
    assert.equal(fx.countLines(fx.tier1Marker), 0);
    assert.equal(fx.countLines(fx.tier2Marker), 0);
    assert.equal(fx.countLines(fx.cliLog), 2);

    // 2. Local unverified edit makes bin/deploy run tests, clear stamp on fail, avoid stamping dirty pass, and cache repeat
    const mainStamp = path.join(mainWt, '.git', 'check-passed');
    writeFile(mainWt, 'AGENTS.md', '# Local unverified edit\n');
    writeFileSync(fx.failTier1Flag, '1', 'utf8');
    fx.resetMarkers();
    const deployFail = spawnSync('bash', ['bin/deploy', '--dry-run'], { cwd: mainWt, env, encoding: 'utf8' });
    assert.notEqual(deployFail.status, 0);
    assert.equal(fx.countLines(fx.tier1Marker), 1);
    assert.equal(fx.countLines(fx.cliLog), 0);
    assert.equal(existsSync(mainStamp), false, 'failing pre-deploy check must clear check-passed stamp');

    fx.resetMarkers();
    const deployBypass = spawnSync('bash', ['bin/deploy', '--dry-run', '--skip-check'], {
      cwd: mainWt,
      env,
      encoding: 'utf8',
    });
    assert.equal(deployBypass.status, 0, deployBypass.stderr + deployBypass.stdout);
    assert.equal(fx.countLines(fx.tier1Marker), 0);
    assert.equal(fx.countLines(fx.cliLog), 2);

    rmSync(fx.failTier1Flag, { force: true });
    fx.resetMarkers();
    const deployFix = spawnSync('bash', ['bin/deploy', '--dry-run'], { cwd: mainWt, env, encoding: 'utf8' });
    assert.equal(deployFix.status, 0, deployFix.stderr + deployFix.stdout);
    assert.equal(fx.countLines(fx.tier1Marker), 1);
    assert.equal(existsSync(mainStamp), false, 'dirty pre-deploy pass must not stamp HEAD');

    fx.resetMarkers();
    const deploySecond = spawnSync('bash', ['bin/deploy', '--dry-run'], { cwd: mainWt, env, encoding: 'utf8' });
    assert.equal(deploySecond.status, 0, deploySecond.stderr + deploySecond.stdout);
    assert.equal(fx.countLines(fx.tier1Marker), 0, 'second bin/deploy on same unedited tree (even with dist/ written) must skip tests');

    git(mainWt, ['checkout', '--', 'AGENTS.md'], env);

    // 3. Same tree under a shifted origin/main base widens required scope -> cache runs newly required Tier 2
    git(mainWt, ['checkout', '-b', 'feat-shifted-base'], env);
    writeFile(mainWt, 'AGENTS.md', '# Agents shifted base\n');
    git(mainWt, ['add', 'AGENTS.md'], env);
    git(mainWt, ['commit', '-m', 'agents only relative to main'], env);
    fx.resetMarkers();
    assert.equal(spawnSync('bash', ['bin/check'], { cwd: mainWt, env, encoding: 'utf8' }).status, 0);
    assert.equal(fx.countLines(fx.tier1Marker), 1);
    assert.equal(fx.countLines(fx.tier2Marker), 0);

    // Point origin/main back to the commit before src/content/sample.js changed so the same tree now diffs src/ too
    const priorBase = git(mainWt, ['rev-parse', 'main~1'], env).trim();
    git(mainWt, ['update-ref', 'refs/remotes/origin/main', priorBase], env);
    fx.resetMarkers();
    const shiftedRes = spawnSync('bash', ['bin/check'], { cwd: mainWt, env, encoding: 'utf8' });
    assert.equal(shiftedRes.status, 0, shiftedRes.stderr + shiftedRes.stdout);
    assert.equal(fx.countLines(fx.tier1Marker), 0, 'already-passed Tier 1 can still be reused');
    assert.equal(fx.countLines(fx.tier2Marker), 1, 'newly required Tier 2 after origin/main shift must execute');
    git(mainWt, ['update-ref', 'refs/remotes/origin/main', mergedSha], env);
    git(mainWt, ['checkout', 'main'], env);

    // 4. Divergent 2-sided non-internal merge produces a new tree -> runs full suite and rolls back on failure
    const wtDiv = path.join(parent, 'wt-div');
    git(mainWt, ['worktree', 'add', '-b', 'feat-div', wtDiv, 'main'], env);
    seedNodeModulesStamp(wtDiv);
    writeFile(wtDiv, 'AGENTS.md', '# Agents diverged branch\n');
    git(wtDiv, ['add', 'AGENTS.md'], env);
    git(wtDiv, ['commit', '-m', 'branch div change'], env);
    assert.equal(spawnSync('bash', ['bin/check'], { cwd: wtDiv, env, encoding: 'utf8' }).status, 0);

    writeFile(mainWt, 'README.md', '# Fixture updated on main\n');
    git(mainWt, ['add', 'README.md'], env);
    git(mainWt, ['commit', '-m', 'main readme change'], env);
    assert.equal(spawnSync('bash', ['bin/check'], { cwd: mainWt, env, encoding: 'utf8' }).status, 0);
    git(mainWt, ['push', 'origin', 'main'], env);
    const preMergeMainSha = git(mainWt, ['rev-parse', 'HEAD'], env).trim();

    writeFileSync(fx.failTier2Flag, '1', 'utf8');
    fx.resetMarkers();
    const mergeDivFail = spawnSync('bash', ['bin/merge'], { cwd: wtDiv, env, encoding: 'utf8' });
    assert.notEqual(mergeDivFail.status, 0);
    assert.equal(fx.countLines(fx.tier1Marker), 1);
    assert.equal(fx.countLines(fx.tier2Marker), 1);
    assert.equal(git(mainWt, ['rev-parse', 'HEAD'], env).trim(), preMergeMainSha);

    rmSync(fx.failTier2Flag, { force: true });
    fx.resetMarkers();
    const mergeDivOk = spawnSync('bash', ['bin/merge'], { cwd: wtDiv, env, encoding: 'utf8' });
    assert.equal(mergeDivOk.status, 0, mergeDivOk.stderr + mergeDivOk.stdout);
    assert.equal(fx.countLines(fx.tier1Marker), 1);
    assert.equal(fx.countLines(fx.tier2Marker), 1);

    // 5. bin/merge --force re-runs tests even when merged tree matches already-checked branch tree
    const wtForce = path.join(parent, 'wt-force');
    git(mainWt, ['worktree', 'add', '-b', 'feat-force', wtForce, 'main'], env);
    seedNodeModulesStamp(wtForce);
    writeFile(wtForce, 'AGENTS.md', '# Agents force check\n');
    git(wtForce, ['add', 'AGENTS.md'], env);
    git(wtForce, ['commit', '-m', 'force branch'], env);
    assert.equal(spawnSync('bash', ['bin/check'], { cwd: wtForce, env, encoding: 'utf8' }).status, 0);
    fx.resetMarkers();
    const mergeForced = spawnSync('bash', ['bin/merge', '--force'], { cwd: wtForce, env, encoding: 'utf8' });
    assert.equal(mergeForced.status, 0, mergeForced.stderr + mergeForced.stdout);
    assert.equal(fx.countLines(fx.tier1Marker), 1);
  });
});

test('partial reuse, --force, fail-closed guards, mid-run mutation, manual flags, and cache pruning', { skip: !hasInternalBinScripts }, async () => {
  await withTempDir('gd-check-cache-guards-', async (parent) => {
    const fx = createFixtureRepo(parent);
    const { mainWt } = fx;
    const env = offlineGitEnv();
    const stampPath = path.join(mainWt, '.git', 'check-passed');
    const cacheDir = resolveCheckCacheDir(mainWt, env);

    git(mainWt, ['checkout', '-b', 'feat-partial'], env);
    writeFile(mainWt, 'AGENTS.md', '# Agents partial\n');
    git(mainWt, ['add', 'AGENTS.md'], env);
    git(mainWt, ['commit', '-m', 'agents partial'], env);
    const partialHead = git(mainWt, ['rev-parse', 'HEAD'], env).trim();

    // 1. --select passes Tier 1 only; --full skips Tier 1 and runs only Tier 2
    fx.resetMarkers();
    assert.equal(spawnSync('bash', ['bin/check', '--select'], { cwd: mainWt, env, encoding: 'utf8' }).status, 0);
    assert.equal(fx.countLines(fx.tier1Marker), 1);
    assert.equal(fx.countLines(fx.tier2Marker), 0);

    writeFileSync(fx.failTier2Flag, '1', 'utf8');
    fx.resetMarkers();
    assert.notEqual(spawnSync('bash', ['bin/check', '--full'], { cwd: mainWt, env, encoding: 'utf8' }).status, 0);
    assert.equal(fx.countLines(fx.tier1Marker), 0);
    assert.equal(fx.countLines(fx.tier2Marker), 1);
    assert.equal(existsSync(stampPath), false);

    rmSync(fx.failTier2Flag, { force: true });
    fx.resetMarkers();
    assert.equal(spawnSync('bash', ['bin/check', '--full'], { cwd: mainWt, env, encoding: 'utf8' }).status, 0);
    assert.equal(fx.countLines(fx.tier1Marker), 0);
    assert.equal(fx.countLines(fx.tier2Marker), 1);

    fx.resetMarkers();
    assert.equal(spawnSync('bash', ['bin/check', '--full'], { cwd: mainWt, env, encoding: 'utf8' }).status, 0);
    assert.equal(fx.countLines(fx.tier1Marker), 0);
    assert.equal(fx.countLines(fx.tier2Marker), 0);

    // 2. --force and GUTENDOCS_CHECK_FORCE=1 re-run all tests
    fx.resetMarkers();
    assert.equal(spawnSync('bash', ['bin/check', '--full', '--force'], { cwd: mainWt, env, encoding: 'utf8' }).status, 0);
    assert.equal(fx.countLines(fx.tier1Marker), 1);
    assert.equal(fx.countLines(fx.tier2Marker), 1);

    fx.resetMarkers();
    assert.equal(
      spawnSync('bash', ['bin/check', '--full'], { cwd: mainWt, env: { ...env, GUTENDOCS_CHECK_FORCE: '1' }, encoding: 'utf8' }).status,
      0,
    );
    assert.equal(fx.countLines(fx.tier1Marker), 1);
    assert.equal(fx.countLines(fx.tier2Marker), 1);

    // 3. External callers cannot pass --skip-files-file, and invalid flag preserves existing valid stamp
    writeFileSync(stampPath, `${partialHead}\n`, 'utf8');
    const forged = spawnSync('bash', ['bin/check', '--skip-files-file', 'anything.json'], {
      cwd: mainWt,
      env,
      encoding: 'utf8',
    });
    assert.equal(forged.status, 2);
    assert.equal(readFileSync(stampPath, 'utf8').trim(), partialHead);

    // 4. Skip env vars never read or write cache
    writeFile(mainWt, 'AGENTS.md', '# Agents skip env\n');
    git(mainWt, ['add', 'AGENTS.md'], env);
    git(mainWt, ['commit', '-m', 'skip env test'], env);
    for (const skipEnv of [
      { GUTENDOCS_SKIP_BROWSER_TESTS: '1' },
      { GUTENDOCS_SKIP_LIVE_PLAYGROUND: '1' },
    ]) {
      fx.resetMarkers();
      assert.equal(computeProjectState(mainWt, { ...env, ...skipEnv }).cacheable, false);
      assert.equal(spawnSync('bash', ['bin/check'], { cwd: mainWt, env: { ...env, ...skipEnv }, encoding: 'utf8' }).status, 0);
      assert.equal(fx.countLines(fx.tier1Marker), 1);
    }
    fx.resetMarkers();
    assert.equal(spawnSync('bash', ['bin/check'], { cwd: mainWt, env, encoding: 'utf8' }).status, 0);
    assert.equal(fx.countLines(fx.tier1Marker), 1);

    // 5. Real failing Tier 1 check + repeat check + manually seeded stamp never create a cache hit
    writeFile(mainWt, 'AGENTS.md', '# Agents failing run\n');
    git(mainWt, ['add', 'AGENTS.md'], env);
    git(mainWt, ['commit', '-m', 'failing run test'], env);
    const failHead = git(mainWt, ['rev-parse', 'HEAD'], env).trim();
    writeFileSync(fx.failTier1Flag, '1', 'utf8');
    fx.resetMarkers();
    assert.notEqual(spawnSync('bash', ['bin/check'], { cwd: mainWt, env, encoding: 'utf8' }).status, 0);
    assert.equal(fx.countLines(fx.tier1Marker), 1);
    assert.equal(existsSync(stampPath), false);

    fx.resetMarkers();
    assert.notEqual(spawnSync('bash', ['bin/check'], { cwd: mainWt, env, encoding: 'utf8' }).status, 0);
    assert.equal(fx.countLines(fx.tier1Marker), 1, 'failed run must not cache or skip repeat run');

    rmSync(fx.failTier1Flag, { force: true });
    writeFileSync(stampPath, `${failHead}\n`, 'utf8');
    fx.resetMarkers();
    assert.equal(spawnSync('bash', ['bin/check'], { cwd: mainWt, env, encoding: 'utf8' }).status, 0);
    assert.equal(fx.countLines(fx.tier1Marker), 1, 'manual check-passed stamp must never satisfy cache');

    // 6. Mid-run mutation refuses to write cache for either pre- or post-mutation tree and does not stamp
    writeFile(mainWt, 'AGENTS.md', '# Agents mutate\n');
    git(mainWt, ['add', 'AGENTS.md'], env);
    git(mainWt, ['commit', '-m', 'mutate mid run'], env);
    const preMutateHead = git(mainWt, ['rev-parse', 'HEAD'], env).trim();
    const preMutateTree = git(mainWt, ['rev-parse', 'HEAD^{tree}'], env).trim();
    writeFileSync(fx.mutateDuringTestFlag, '1', 'utf8');
    fx.resetMarkers();
    assert.equal(spawnSync('bash', ['bin/check'], { cwd: mainWt, env, encoding: 'utf8' }).status, 0);
    assert.equal(existsSync(stampPath), false);
    const postMutateTree = computeProjectState(mainWt, env).treeSha;
    assert.notEqual(postMutateTree, preMutateTree);
    assert.equal(existsSync(path.join(cacheDir, `${preMutateTree}.json`)), false);
    assert.equal(existsSync(path.join(cacheDir, `${postMutateTree}.json`)), false);

    rmSync(fx.mutateDuringTestFlag, { force: true });
    rmSync(path.join(mainWt, 'mutated-mid-run.tmp'), { force: true });
    fx.resetMarkers();
    assert.equal(spawnSync('bash', ['bin/check'], { cwd: mainWt, env, encoding: 'utf8' }).status, 0);
    assert.equal(fx.countLines(fx.tier1Marker), 1);

    // 7. --fast and manual scope overrides actually execute tests (bypass cache) and clear valid current-HEAD stamp
    writeFileSync(stampPath, `${preMutateHead}\n`, 'utf8');
    fx.resetMarkers();
    assert.equal(spawnSync('bash', ['bin/check', '--fast'], { cwd: mainWt, env, encoding: 'utf8' }).status, 0);
    assert.equal(fx.countLines(fx.tier1Marker), 1, '--fast must execute Tier 1 rather than hitting cache');
    assert.equal(existsSync(stampPath), false);

    writeFileSync(stampPath, `${preMutateHead}\n`, 'utf8');
    fx.resetMarkers();
    assert.equal(spawnSync('bash', ['bin/check', '--select', '--files', 'AGENTS.md'], { cwd: mainWt, env, encoding: 'utf8' }).status, 0);
    assert.equal(fx.countLines(fx.tier1Marker), 1, '--select --files must execute rather than hitting cache');
    assert.equal(existsSync(stampPath), false);

    // 8. pruneCheckCache removes stale .tmp, preserves fresh .tmp, keeps preserved + newest within maxEntries
    const pruneDir = path.join(parent, 'prune-cache');
    mkdirSync(pruneDir, { recursive: true });
    const oldTmp = path.join(pruneDir, 'stale.tmp');
    const freshTmp = path.join(pruneDir, 'fresh.tmp');
    writeFileSync(oldTmp, 'tmp', 'utf8');
    writeFileSync(freshTmp, 'tmp', 'utf8');
    const oldSec = Date.now() / 1000 - 120;
    utimesSync(oldTmp, oldSec, oldSec);
    for (let i = 0; i < 5; i += 1) {
      const f = path.join(pruneDir, `${String(i).padStart(40, 'a')}.json`);
      writeFileSync(f, '{}', 'utf8');
      utimesSync(f, Date.now() / 1000 - (100 - i), Date.now() / 1000 - (100 - i));
    }
    const keepName = `${String(0).padStart(40, 'a')}.json`;
    const newestName = `${String(4).padStart(40, 'a')}.json`;
    pruneCheckCache(pruneDir, { maxEntries: 2, preserveFiles: [keepName] });
    const remaining = readdirSync(pruneDir).sort();
    assert.deepEqual(remaining, [keepName, newestName, 'fresh.tmp'].sort());
  });
});
