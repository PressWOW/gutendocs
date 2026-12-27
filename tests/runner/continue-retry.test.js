import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  cloneFixtureRepo,
  hasInternalBinScripts,
  offlineGitEnv,
  REPO_ROOT,
  withTempDirAsync,
  writeFile,
} from './fixture-helpers.js';
import { buildRetryPlan, resolveRunStoreDir } from './run-store.js';
import { runOverlappingTiers } from './run-tests.js';

const RUNNER_PATH = path.join(REPO_ROOT, 'tests', 'runner', 'run-tests.js');
const withTempDir = withTempDirAsync;

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: offlineGitEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readLogLines(filePath) {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function cleanRunnerEnv(extraEnv = {}) {
  const env = { ...process.env };
  delete env.GUTENDOCS_TEST_CONCURRENCY;
  delete env.GUTENDOCS_TIER1_CONCURRENCY;
  delete env.GUTENDOCS_TIER2_CONCURRENCY;
  delete env.GUTENDOCS_TIER3_CONCURRENCY;
  delete env.GUTENDOCS_HEAVY_CONCURRENCY;
  return { ...env, ...extraEnv };
}

function runRunner(args, { cwd = REPO_ROOT, env = {} } = {}) {
  return spawnSync(process.execPath, [RUNNER_PATH, ...args], {
    cwd,
    encoding: 'utf8',
    env: cleanRunnerEnv(env),
  });
}

function parseCommandArgs(cmdLine) {
  const parts = cmdLine.trim().split(/\s+/);
  assert.equal(parts[0], 'node');
  assert.equal(parts[1], 'tests/runner/run-tests.js');
  return parts.slice(2);
}

test('continues after failures and hangs, cleans up child PIDs, retries exact repeated/nested/suite cases, and retains original record', async () => {
  await withTempDir('gutendocs-continue-retry-', async (dir) => {
    const storeDir = path.join(dir, 'run-store');
    const runnerTmp = path.join(dir, 'runner-tmp');
    mkdirSync(runnerTmp, { recursive: true });
    const env = { GUTENDOCS_RUN_STORE_DIR: storeDir, TMPDIR: runnerTmp, TMP: runnerTmp, TEMP: runnerTmp };
    const sideEffectLog = path.join(dir, 'effects.log');
    const fixFlag = path.join(dir, 'fixed');
    const hangPidFile = path.join(dir, 'hang.pid');
    const fileCMarker = path.join(dir, 'file-c.ran');
    const fileDMarker = path.join(dir, 'file-d.ran');
    const timingPath = path.join(dir, 'timing.json');

    writeFile(dir, 'package.json', JSON.stringify({ type: 'module' }));
    writeFile(
      dir,
      'tests/a-mixed.test.js',
      `
import assert from 'node:assert/strict';
import { appendFileSync, existsSync } from 'node:fs';
import test, { describe, before, beforeEach } from 'node:test';

const log = (name) => appendFileSync(${JSON.stringify(sideEffectLog)}, name + '\\n');
const isFixed = () => existsSync(${JSON.stringify(fixFlag)});

test('before-sibling', () => {
  log('before-sibling');
  assert.equal(1, 1);
});

describe('suite-x', () => {
  before(() => log('suite-x:before'));
  beforeEach(() => log('suite-x:beforeEach'));
  test('ok-in-suite', () => {
    log('ok-in-suite');
  });
  test('fail-in-suite', () => {
    log('fail-in-suite');
    if (!isFixed()) throw new Error('suite-failure');
  });
});

test('repeated case', () => {
  log('repeated-1');
});

test('repeated case', () => {
  log('repeated-2');
  if (!isFixed()) throw new Error('repeated-second-failure');
});

test('after-sibling', () => {
  log('after-sibling');
});

test('parent-with-subtests', async (t) => {
  await t.test('sub-pass', () => {
    log('sub-pass');
  });
  await t.test('sub-fail', () => {
    log('sub-fail');
    if (!isFixed()) throw new Error('subtest-failure');
  });
});
`,
    );

    writeFile(
      dir,
      'tests/b-hang.test.js',
      `
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import test from 'node:test';

test('hang-with-child', async () => {
  if (existsSync(${JSON.stringify(fixFlag)})) return;
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  writeFileSync(${JSON.stringify(hangPidFile)}, String(child.pid));
  await new Promise(() => {});
});
`,
    );

    writeFile(
      dir,
      'tests/c-pass.test.js',
      `
import { writeFileSync } from 'node:fs';
import test from 'node:test';
test('c-ok', () => writeFileSync(${JSON.stringify(fileCMarker)}, 'ran'));
`,
    );

    writeFile(
      dir,
      'tests/build/e2e.test.js',
      `
import { writeFileSync } from 'node:fs';
import test from 'node:test';
test('d-ok', () => writeFileSync(${JSON.stringify(fileDMarker)}, 'ran'));
`,
    );

    let hangPid = null;
    try {
      const initial = runRunner(
        ['--full', '--repo-root', dir, '--concurrency=2', '--hang-timeout-ms=500', '--hard-timeout-ms=4000', '--timing-json', timingPath],
        { env },
      );
      assert.notEqual(initial.status, 0, 'run with failures and hang must exit non-zero');
      assert.equal(existsSync(fileCMarker), true, 'Tier 1 File C must finish despite File A failure and File B hang');
      assert.equal(existsSync(fileDMarker), true, 'Tier 2 File D must finish despite Tier 1 failures');
      assert.deepEqual(readdirSync(runnerTmp), [], 'worker temp dirs must be cleaned up after failure and hang');

      // Spawned child inside hung test must be dead
      assert.equal(existsSync(hangPidFile), true, 'hang test should have spawned child');
      hangPid = Number.parseInt(readFileSync(hangPidFile, 'utf8').trim(), 10);
      assert.equal(isPidAlive(hangPid), false, `hung test child PID ${hangPid} must be killed`);

      const timing = JSON.parse(readFileSync(timingPath, 'utf8'));
      const runId = timing.runId;
      assert.ok(runId);

      // Copyable retry commands printed in stdout
      assert.match(initial.stdout, new RegExp(`node tests/runner/run-tests\\.js --retry-failed ${runId}`));

      const readStoredRecord = (id) => {
        const recordPath = path.join(storeDir, `${id}.json`);
        return { path: recordPath, record: JSON.parse(readFileSync(recordPath, 'utf8')) };
      };
      const { record: origRecord, path: origPath } = readStoredRecord(runId);
      const origRaw = readFileSync(origPath, 'utf8');

      // Wait: check immediate failure reporting happened on stderr
      assert.match(initial.stderr, /\[FAILED\].*repeated case \(#2\)/);
      assert.match(initial.stderr, /\[HUNG\].*hang-with-child/);

      const failSuite = origRecord.failures.find((f) => f.namePath?.join('>') === 'suite-x>fail-in-suite');
      const failRepeat2 = origRecord.failures.find(
        (f) => f.namePath?.join('>') === 'repeated case' && f.occurrenceOrdinal === 2,
      );
      const failSub = origRecord.failures.find(
        (f) => f.namePath?.join('>') === 'parent-with-subtests>sub-fail',
      );
      const failHang = origRecord.failures.find((f) => f.file === 'tests/b-hang.test.js' && f.status === 'hung');

      assert.ok(failSuite, 'expected suite-x > fail-in-suite failure');
      assert.ok(failRepeat2, 'expected repeated case (#2) failure');
      assert.ok(failSub, 'expected parent-with-subtests > sub-fail failure');
      assert.ok(failHang, 'expected hang-with-child hung record');
      assert.equal(origRecord.failures.length, 4, `expected 4 leaf/hung failures, got ${JSON.stringify(origRecord.failures)}`);

      // Now "fix" the failing/hanging cases and test exact single-case retries
      writeFileSync(fixFlag, '1', 'utf8');

      // 1) Retry occurrence #2 of repeated case using printed copyable command
      const repeatCmdMatch = initial.stdout.match(
        new RegExp(`retry: (node tests/runner/run-tests\\.js --retry-run ${runId} --case ${failRepeat2.caseId})`),
      );
      assert.ok(repeatCmdMatch, 'expected copyable command for repeated case #2');
      rmSync(sideEffectLog, { force: true });
      const repeatRetry = runRunner([...parseCommandArgs(repeatCmdMatch[1]), '--repo-root', dir], { env });
      assert.equal(repeatRetry.status, 0, repeatRetry.stderr + repeatRetry.stdout);
      assert.deepEqual(readLogLines(sideEffectLog), ['repeated-2']);

      // 2) Retry fail-in-suite inside describe('suite-x') -> runs setup hooks + target only
      rmSync(sideEffectLog, { force: true });
      const suiteRetry = runRunner(
        ['--retry-run', runId, '--case', failSuite.caseId, '--repo-root', dir],
        { env },
      );
      assert.equal(suiteRetry.status, 0, suiteRetry.stderr + suiteRetry.stdout);
      assert.deepEqual(readLogLines(sideEffectLog), [
        'suite-x:before',
        'suite-x:beforeEach',
        'fail-in-suite',
      ]);

      // 3) Retry nested t.test subtest -> skips passing sibling sub-pass
      rmSync(sideEffectLog, { force: true });
      const subRetry = runRunner(
        ['--retry-run', runId, '--case', failSub.caseId, '--repo-root', dir],
        { env },
      );
      assert.equal(subRetry.status, 0, subRetry.stderr + subRetry.stdout);
      assert.deepEqual(readLogLines(sideEffectLog), ['sub-fail']);

      // 4) Retry all failures -> leaves passing files C & D and passing siblings untouched
      rmSync(sideEffectLog, { force: true });
      rmSync(fileCMarker, { force: true });
      rmSync(fileDMarker, { force: true });
      const retryTiming = path.join(dir, 'retry-all-timing.json');
      const allRetry = runRunner(
        ['--retry-failed', runId, '--repo-root', dir, '--timing-json', retryTiming],
        { env },
      );
      assert.equal(allRetry.status, 0, allRetry.stderr + allRetry.stdout);
      assert.equal(existsSync(fileCMarker), false, 'passing File C must not re-run');
      assert.equal(existsSync(fileDMarker), false, 'passing File D must not re-run');
      const retryEffects = readLogLines(sideEffectLog);
      assert.ok(retryEffects.includes('fail-in-suite'));
      assert.ok(retryEffects.includes('repeated-2'));
      assert.ok(retryEffects.includes('sub-fail'));
      assert.ok(!retryEffects.includes('before-sibling'));
      assert.ok(!retryEffects.includes('ok-in-suite'));
      assert.ok(!retryEffects.includes('repeated-1'));
      assert.ok(!retryEffects.includes('after-sibling'));
      assert.ok(!retryEffects.includes('sub-pass'));

      // Original record must remain byte-for-byte intact; new retry record links via retryOf
      assert.equal(readFileSync(origPath, 'utf8'), origRaw);
      const retryMeta = JSON.parse(readFileSync(retryTiming, 'utf8'));
      assert.notEqual(retryMeta.runId, runId);
      assert.equal(readStoredRecord(retryMeta.runId).record.retryOf, runId);
    } finally {
      if (hangPid && isPidAlive(hangPid)) {
        try {
          process.kill(hangPid, 'SIGKILL');
        } catch {
          // Ignore
        }
      }
    }
  });
});

test('distinguishes slow-but-progressing test from noisy infinite loop hitting hard timeout', async () => {
  await withTempDir('gutendocs-timeout-kind-', async (dir) => {
    const runnerTmp = path.join(dir, 'runner-tmp');
    mkdirSync(runnerTmp, { recursive: true });
    const env = { GUTENDOCS_RUN_STORE_DIR: path.join(dir, 'runs'), TMPDIR: runnerTmp, TMP: runnerTmp, TEMP: runnerTmp };
    const noisyPidFile = path.join(dir, 'noisy.pid');
    const timingPath = path.join(dir, 'timing.json');

    writeFile(dir, 'package.json', JSON.stringify({ type: 'module' }));
    writeFile(
      dir,
      'tests/slow-ok.test.js',
      `
import test from 'node:test';
test('slow-progressing', async () => {
  console.log('x'.repeat(200 * 1024));
  for (let i = 0; i < 3; i += 1) {
    console.log('progress ' + i);
    await new Promise((r) => setTimeout(r, 150));
  }
});
`,
    );
    writeFile(
      dir,
      'tests/noisy-loop.test.js',
      `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import test from 'node:test';
test('noisy-infinite', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  writeFileSync(${JSON.stringify(noisyPidFile)}, String(child.pid));
  const timer = setInterval(() => console.log('tick'), 80);
  try {
    await new Promise(() => {});
  } finally {
    clearInterval(timer);
  }
});
`,
    );

    let noisyPid = null;
    try {
      const res = runRunner(
        ['--full', '--repo-root', dir, '--concurrency=2', '--hang-timeout-ms=450', '--hard-timeout-ms=1600', '--timing-json', timingPath],
        { env },
      );
      assert.notEqual(res.status, 0);
      const timing = JSON.parse(readFileSync(timingPath, 'utf8'));
      const slowResult = timing.tier1.results.find((r) => r.file === 'tests/slow-ok.test.js');
      const noisyResult = timing.tier1.results.find((r) => r.file === 'tests/noisy-loop.test.js');
      assert.equal(slowResult.passed, true, 'slow progressing test must not be falsely killed as a hang');
      assert.equal(noisyResult.terminateReason, 'TIMEOUT', 'noisy infinite loop must hit hard timeout');
      noisyPid = Number.parseInt(readFileSync(noisyPidFile, 'utf8').trim(), 10);
      assert.equal(isPidAlive(noisyPid), false, 'noisy loop descendant PID must be killed');
      assert.deepEqual(readdirSync(runnerTmp), [], 'worker temp dirs must be cleaned up after hard timeout');
      const savedSize = statSync(path.join(dir, 'runs', `${timing.runId}.json`)).size;
      assert.ok(savedSize < 8192, `persisted run record must stay compact (got ${savedSize} bytes)`);
    } finally {
      if (noisyPid && isPidAlive(noisyPid)) {
        try {
          process.kill(noisyPid, 'SIGKILL');
        } catch {
          // Ignore
        }
      }
    }
  });
});

test('worker crash before case identification records smallest safe recovery scope (file only)', async () => {
  await withTempDir('gutendocs-crash-scope-', async (dir) => {
    const env = { GUTENDOCS_RUN_STORE_DIR: path.join(dir, 'runs') };
    const fixFlag = path.join(dir, 'fixed');
    const okMarker = path.join(dir, 'ok.ran');
    const timingPath = path.join(dir, 'timing.json');

    writeFile(dir, 'package.json', JSON.stringify({ type: 'module' }));
    writeFile(
      dir,
      'tests/crash.test.js',
      `
import { existsSync } from 'node:fs';
import test from 'node:test';
if (!existsSync(${JSON.stringify(fixFlag)})) {
  throw new Error('top-level-import-boom');
}
test('now-ok', () => {});
`,
    );
    writeFile(
      dir,
      'tests/ok.test.js',
      `
import { writeFileSync } from 'node:fs';
import test from 'node:test';
test('ok', () => writeFileSync(${JSON.stringify(okMarker)}, 'ran'));
`,
    );

    const initial = runRunner(['--full', '--repo-root', dir, '--concurrency=1', '--timing-json', timingPath], { env });
    assert.notEqual(initial.status, 0);
    assert.equal(existsSync(okMarker), true, 'independent file must still run after crash');
    assert.match(initial.stdout, /smallest safe recovery scope: tests\/crash\.test\.js/);

    const timing = JSON.parse(readFileSync(timingPath, 'utf8'));
    assert.equal(timing.failures.length, 1);
    assert.equal(timing.failures[0].scope, 'file');
    assert.equal(timing.failures[0].recoveryScope, 'tests/crash.test.js');

    // Retrying the file-scope failure runs only tests/crash.test.js
    writeFileSync(fixFlag, '1', 'utf8');
    rmSync(okMarker, { force: true });
    const retry = runRunner(
      ['--retry-run', timing.runId, '--case', timing.failures[0].caseId, '--repo-root', dir],
      { env },
    );
    assert.equal(retry.status, 0, retry.stderr + retry.stdout);
    assert.equal(existsSync(okMarker), false, 'retry must not broaden to unrelated files');
  });
});

test('run stores stay isolated per worktree and stale/missing selections fail loudly without broadening', async () => {
  await withTempDir('gutendocs-wt-store-', async (parent) => {
    const wt1 = path.join(parent, 'wt1');
    const wt2 = path.join(parent, 'wt2');
    mkdirSync(wt1, { recursive: true });
    git(wt1, ['init', '-b', 'main']);
    writeFile(wt1, 'package.json', JSON.stringify({ type: 'module' }));
    writeFile(wt1, 'tests/baseline.test.js', `import test from 'node:test'; test('target-a', () => { throw new Error('boom'); });\n`);
    writeFile(wt1, 'tests/other.test.js', `import test from 'node:test'; test('other-ok', () => {});\n`);
    git(wt1, ['add', '.']);
    git(wt1, ['commit', '-m', 'init']);
    git(wt1, ['worktree', 'add', '-b', 'branch-2', wt2]);

    assert.notEqual(resolveRunStoreDir(wt1), resolveRunStoreDir(wt2));

    const timingPath = path.join(parent, 'wt1-timing.json');
    const res1 = runRunner(['--full', '--repo-root', wt1, '--concurrency=1', '--timing-json', timingPath]);
    assert.notEqual(res1.status, 0);
    const { runId, failures } = JSON.parse(readFileSync(timingPath, 'utf8'));
    assert.equal(failures.length, 1);

    // Run ID from wt1 must NOT exist in wt2
    const crossWt = runRunner(['--retry-failed', runId, '--repo-root', wt2]);
    assert.notEqual(crossWt.status, 0);
    assert.match(crossWt.stderr, /not found for this worktree/);

    // Missing run ID & unknown case ID fail clearly
    const missingRun = runRunner(['--retry-failed', 'no-such-run-id', '--repo-root', wt1]);
    assert.notEqual(missingRun.status, 0);
    assert.match(missingRun.stderr, /not found/);

    const missingCase = runRunner(['--retry-run', runId, '--case', 'f999', '--repo-root', wt1]);
    assert.notEqual(missingCase.status, 0);
    assert.match(missingCase.stderr, /Stale or missing retry target/);

    // Renamed test case -> fails loudly as stale, never runs unrelated sibling and never passes with 0 tests
    const siblingMarker = path.join(parent, 'sibling.ran');
    writeFile(
      wt1,
      'tests/baseline.test.js',
      `import { writeFileSync } from 'node:fs'; import test from 'node:test'; test('renamed-target', () => { writeFileSync(${JSON.stringify(siblingMarker)}, 'ran'); });\n`,
    );
    const staleCase = runRunner(['--retry-run', runId, '--case', failures[0].caseId, '--repo-root', wt1]);
    assert.notEqual(staleCase.status, 0);
    assert.match(staleCase.stderr, /Stale or missing retry target/);
    assert.equal(existsSync(siblingMarker), false, 'stale retry must not broaden to execute renamed/other test');

    // Deleted test file -> fails loudly
    rmSync(path.join(wt1, 'tests/baseline.test.js'));
    const deletedFile = runRunner(['--retry-run', runId, '--case', failures[0].caseId, '--repo-root', wt1]);
    assert.notEqual(deletedFile.status, 0);
    assert.match(deletedFile.stderr, /no longer exists/);
  });
});

test('deliberate SIGINT cancellation kills active child process group and reports unrun work', async () => {
  await withTempDir('gutendocs-sigint-', async (dir) => {
    const runnerTmp = path.join(dir, 'runner-tmp');
    mkdirSync(runnerTmp, { recursive: true });
    const env = cleanRunnerEnv({
      GUTENDOCS_RUN_STORE_DIR: path.join(dir, 'runs'),
      TMPDIR: runnerTmp,
      TMP: runnerTmp,
      TEMP: runnerTmp,
    });
    const pidFile = path.join(dir, 'active.pid');
    const secondMarker = path.join(dir, 'second.ran');
    const timingPath = path.join(dir, 'timing.json');

    writeFile(dir, 'package.json', JSON.stringify({ type: 'module' }));
    writeFile(
      dir,
      'tests/a-wait.test.js',
      `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import test from 'node:test';
test('wait-forever', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
  await new Promise(() => {});
});
`,
    );
    writeFile(
      dir,
      'tests/b-pending.test.js',
      `
import { writeFileSync } from 'node:fs';
import test from 'node:test';
test('pending', () => writeFileSync(${JSON.stringify(secondMarker)}, 'ran'));
`,
    );

    const proc = spawn(
      process.execPath,
      [RUNNER_PATH, '--full', '--repo-root', dir, '--concurrency=1', '--timing-json', timingPath],
      { env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (c) => {
      stdout += String(c);
    });
    proc.stderr.on('data', (c) => {
      stderr += String(c);
    });

    let childPid = null;
    try {
      const waitDeadline = Date.now() + 5000;
      while (!existsSync(pidFile) && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(existsSync(pidFile), true, 'test child PID file must appear before SIGINT');
      childPid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10);

      proc.kill('SIGINT');
      const exitCode = await new Promise((resolve) => proc.on('close', resolve));
      assert.equal(exitCode, 130, `expected exit 130 on SIGINT, got ${exitCode}\n${stdout}\n${stderr}`);
      assert.equal(isPidAlive(childPid), false, `cancelled child PID ${childPid} must be killed`);
      assert.equal(existsSync(secondMarker), false, 'pending file must not start after SIGINT');
      const timing = JSON.parse(readFileSync(timingPath, 'utf8'));
      assert.deepEqual(timing.cancelledFiles, ['tests/a-wait.test.js']);
      assert.deepEqual(timing.unrunFiles, ['tests/b-pending.test.js']);
      assert.deepEqual(readdirSync(runnerTmp), [], 'worker temp dirs must be cleaned up after SIGINT cancellation');
    } finally {
      if (proc.exitCode === null) {
        try {
          proc.kill('SIGKILL');
        } catch {
          // Ignore
        }
      }
      if (childPid && isPidAlive(childPid)) {
        try {
          process.kill(childPid, 'SIGKILL');
        } catch {
          // Ignore
        }
      }
    }
  });
});

test('bin/check --retry-run and --retry-failed never stamp .git/check-passed and block pre-push', { skip: !hasInternalBinScripts }, async () => {
  const fx = await cloneFixtureRepo({ preChecked: false, prefix: 'gutendocs-bin-check-retry-' });
  try {
    const { repoDir: dir } = fx;
    writeFile(dir, 'tests/baseline.test.js', `import test from 'node:test'; test('flaky', () => { throw new Error('fail-once'); });\n`);
    fx.git(['add', 'tests/baseline.test.js']);
    fx.git(['commit', '-m', 'init failing']);

    const timingPath = path.join(dir, '.git', 'fail-timing.json');
    const failProc = await fx.runCmdAsync('bash', [
      'bin/check',
      '--select',
      '--files',
      'tests/baseline.test.js',
      '--timing-json',
      timingPath,
    ]);
    assert.notEqual(failProc.status, 0);
    const { runId, failures } = JSON.parse(readFileSync(timingPath, 'utf8'));
    assert.match(failProc.stdout, new RegExp(`\\./bin/check --retry-run ${runId} --case ${failures[0].caseId}`));
    assert.match(failProc.stdout, new RegExp(`\\./bin/check --retry-failed ${runId}`));

    // Fix test, commit, seed valid stamp, then run focused retries: both must clear the stamp!
    writeFile(dir, 'tests/baseline.test.js', `import test from 'node:test'; test('flaky', () => {});\n`);
    fx.git(['add', 'tests/baseline.test.js']);
    fx.git(['commit', '-m', 'fix flaky']);
    const head2 = fx.git(['rev-parse', 'HEAD']).trim();
    const stampPath = path.join(dir, '.git', 'check-passed');

    writeFileSync(stampPath, `${head2}\n`, 'utf8');
    const badCaseTypo = await fx.runCmdAsync('bash', ['bin/check', '--case', failures[0].caseId]);
    assert.equal(badCaseTypo.status, 2, '--case without --retry-run must exit 2');
    assert.equal(readFileSync(stampPath, 'utf8').trim(), head2, '--case typo must not erase valid stamp');

    writeFileSync(stampPath, `${head2}\n`, 'utf8');
    const retryCase = await fx.runCmdAsync('bash', ['bin/check', '--retry-run', runId, '--case', failures[0].caseId]);
    assert.equal(retryCase.status, 0, retryCase.stderr + retryCase.stdout);
    assert.equal(existsSync(stampPath), false, '--retry-run must clear .git/check-passed');
    assert.notEqual(fx.runPrePush(head2).status, 0);

    writeFileSync(stampPath, `${head2}\n`, 'utf8');
    const retryAll = await fx.runCmdAsync('bash', ['bin/check', '--retry-failed', runId]);
    assert.equal(retryAll.status, 0, retryAll.stderr + retryAll.stdout);
    assert.equal(existsSync(stampPath), false, '--retry-failed must clear .git/check-passed');
    assert.notEqual(fx.runPrePush(head2).status, 0);

    // --only shares the exact same non-stamping path and conflict guards
    writeFileSync(stampPath, `${head2}\n`, 'utf8');
    const onlyBad = await fx.runCmdAsync('bash', ['bin/check', '--only', 'tests/baseline.test.js::flaky', '--case', 'f1']);
    assert.equal(onlyBad.status, 2);
    assert.equal(readFileSync(stampPath, 'utf8').trim(), head2, 'conflicting --only/--case must not erase stamp');

    const onlyOk = await fx.runCmdAsync('bash', ['bin/check', '--only', 'tests/baseline.test.js::flaky']);
    assert.equal(onlyOk.status, 0, onlyOk.stderr + onlyOk.stdout);
    assert.equal(existsSync(stampPath), false, '--only must clear .git/check-passed');
    assert.notEqual(fx.runPrePush(head2).status, 0);
  } finally {
    fx.cleanup();
  }
});

test('remaps multi-occurrence repeated retries, retries describe before() hook failures, isolates concurrent subtests, and rejects stale-record retries', async () => {
  await withTempDir('gutendocs-qa-regressions-', async (dir) => {
    const storeDir = path.join(dir, 'runs');
    const env = { GUTENDOCS_RUN_STORE_DIR: storeDir };
    const logFile = path.join(dir, 'events.log');
    const fix2 = path.join(dir, 'fix2');
    const fix3 = path.join(dir, 'fix3');
    const fixHook = path.join(dir, 'fixHook');
    const fixSub = path.join(dir, 'fixSub');

    writeFile(dir, 'package.json', JSON.stringify({ type: 'module' }));
    writeFile(
      dir,
      'tests/dup-multi.test.js',
      `
import { appendFileSync, existsSync } from 'node:fs';
import test from 'node:test';
const log = (s) => appendFileSync(${JSON.stringify(logFile)}, s + '\\n');
test('dup', () => { log('dup-1'); });
test('dup', () => { log('dup-2'); if (!existsSync(${JSON.stringify(fix2)})) throw new Error('dup2-fail'); });
test('dup', () => { log('dup-3'); if (!existsSync(${JSON.stringify(fix3)})) throw new Error('dup3-fail'); });
`,
    );
    writeFile(
      dir,
      'tests/hook-fail.test.js',
      `
import { appendFileSync, existsSync } from 'node:fs';
import test, { describe, before } from 'node:test';
const log = (s) => appendFileSync(${JSON.stringify(logFile)}, s + '\\n');
describe('bad-suite', () => {
  before(() => {
    log('bad-suite:before');
    if (!existsSync(${JSON.stringify(fixHook)})) throw new Error('before-boom');
  });
  test('c1', () => { log('bad-suite:c1'); });
  test('c2', () => { log('bad-suite:c2'); });
});
test('other-ok', () => { log('other-ok'); });
`,
    );
    writeFile(
      dir,
      'tests/conc-sub.test.js',
      `
import { appendFileSync, existsSync } from 'node:fs';
import test from 'node:test';
const log = (s) => appendFileSync(${JSON.stringify(logFile)}, s + '\\n');
test('conc', async (t) => {
  await Promise.all([
    t.test('sub-target', () => { log('sub-target'); if (!existsSync(${JSON.stringify(fixSub)})) throw new Error('sub-boom'); }),
    t.test('sub-sibling', () => { log('sub-sibling'); }),
  ]);
});
`,
    );

    const t1 = path.join(dir, 't1.json');
    const r1 = runRunner(['--full', '--repo-root', dir, '--concurrency=1', '--timing-json', t1], { env });
    assert.notEqual(r1.status, 0);
    const run1 = JSON.parse(readFileSync(t1, 'utf8'));

    const dupFails = run1.failures.filter((f) => f.file === 'tests/dup-multi.test.js');
    assert.deepEqual(dupFails.map((f) => f.occurrenceOrdinal), [2, 3]);

    const hookFails = run1.failures.filter((f) => f.file === 'tests/hook-fail.test.js');
    assert.equal(hookFails.length, 1, `expected only hook failure, got ${JSON.stringify(hookFails)}`);
    assert.deepEqual(hookFails[0].namePath, ['bad-suite']);
    assert.match(hookFails[0].errorMessage, /before-boom/);

    // Fix #2 only -> --retry-failed runs #2 (pass) and #3 (fail) -> Run 2 must record #3!
    writeFileSync(fix2, '1', 'utf8');
    const t2 = path.join(dir, 't2.json');
    const r2 = runRunner(['--retry-failed', run1.runId, '--repo-root', dir, '--timing-json', t2], { env });
    assert.notEqual(r2.status, 0);
    const run2 = JSON.parse(readFileSync(t2, 'utf8'));
    const run2Dup = run2.failures.filter((f) => f.file === 'tests/dup-multi.test.js');
    assert.equal(run2Dup.length, 1);
    assert.equal(run2Dup[0].occurrenceOrdinal, 3, 'multi-occurrence retry must preserve ordinal #3');

    // Fix #3 -> retry Run 2's dup failure runs ONLY dup-3 (not dup-2 or dup-1)
    writeFileSync(fix3, '1', 'utf8');
    rmSync(logFile, { force: true });
    const r3 = runRunner(['--retry-run', run2.runId, '--case', run2Dup[0].caseId, '--repo-root', dir], { env });
    assert.equal(r3.status, 0, r3.stderr + r3.stdout);
    assert.deepEqual(readLogLines(logFile), ['dup-3']);

    // Fix before() hook -> retry hook failure runs bad-suite (before, c1, c2) and skips other-ok
    writeFileSync(fixHook, '1', 'utf8');
    rmSync(logFile, { force: true });
    const rHook = runRunner(['--retry-run', run1.runId, '--case', hookFails[0].caseId, '--repo-root', dir], { env });
    assert.equal(rHook.status, 0, rHook.stderr + rHook.stdout);
    assert.deepEqual(readLogLines(logFile), ['bad-suite:before', 'bad-suite:c1', 'bad-suite:c2']);

    // Concurrent Promise.all subtest retry runs ONLY sub-target, never sub-sibling
    const subFail = run1.failures.find((f) => f.file === 'tests/conc-sub.test.js');
    assert.ok(subFail);
    writeFileSync(fixSub, '1', 'utf8');
    rmSync(logFile, { force: true });
    const rSub = runRunner(['--retry-run', run1.runId, '--case', subFail.caseId, '--repo-root', dir], { env });
    assert.equal(rSub.status, 0, rSub.stderr + rSub.stdout);
    assert.deepEqual(readLogLines(logFile), ['sub-target']);

    // Stale-record retry rejection in buildRetryPlan
    writeFile(
      dir,
      'tests/dup-multi.test.js',
      `import test from 'node:test'; test('renamed', () => {});\n`,
    );
    const tStale = path.join(dir, 't-stale.json');
    const rStale = runRunner(['--retry-run', run2.runId, '--case', run2Dup[0].caseId, '--repo-root', dir, '--timing-json', tStale], { env });
    assert.notEqual(rStale.status, 0);
    const staleRun = JSON.parse(readFileSync(tStale, 'utf8'));
    assert.equal(staleRun.failures[0].scope, 'stale');

    const retryStaleCase = runRunner(['--retry-run', staleRun.runId, '--case', staleRun.failures[0].caseId, '--repo-root', dir], { env });
    assert.notEqual(retryStaleCase.status, 0);
    assert.match(retryStaleCase.stderr, /stale-target error and cannot be retried/);

    const retryStaleAll = runRunner(['--retry-failed', staleRun.runId, '--repo-root', dir], { env });
    assert.notEqual(retryStaleAll.status, 0);
    assert.match(retryStaleAll.stderr, /only stale-target errors were recorded/);
  });
});

test('streams live milestones to reset hang watchdog, reports last milestone on hang, and survives line-number shifts on retry', async () => {
  await withTempDir('gutendocs-milestones-', async (dir) => {
    const storeDir = path.join(dir, 'runs');
    const runnerTmp = path.join(dir, 'runner-tmp');
    mkdirSync(runnerTmp, { recursive: true });
    const env = {
      GUTENDOCS_RUN_STORE_DIR: storeDir,
      TMPDIR: runnerTmp,
      TMP: runnerTmp,
      TEMP: runnerTmp,
    };
    const stuckPidFile = path.join(dir, 'stuck.pid');
    const siblingMarker = path.join(dir, 'sibling.ran');
    const timingPath = path.join(dir, 'timing.json');

    writeFile(dir, 'package.json', JSON.stringify({ type: 'module' }));
    // (a) Single long test emitting completed milestones faster than hangTimeoutMs (total > hangTimeoutMs)
    writeFile(
      dir,
      'tests/a-live-milestones.test.js',
      `
import test from 'node:test';
test('live-milestones', async () => {
  for (let i = 1; i <= 3; i += 1) {
    console.log('[GD-29 stage] step ' + i + ' complete');
    await new Promise((r) => setTimeout(r, 200));
  }
});
`,
    );
    // (b) Stuck stage emitting a tagged milestone followed by an untagged line
    writeFile(
      dir,
      'tests/b-stuck-tagged.test.js',
      `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import test from 'node:test';
test('stuck-after-milestone', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  writeFileSync(${JSON.stringify(stuckPidFile)}, String(child.pid));
  console.log('[editor-browser stage] opened editor');
  console.log('waiting for render...');
  await new Promise(() => {});
});
`,
    );
    // (b-fallback) Stuck test with only untagged output
    writeFile(
      dir,
      'tests/c-stuck-plain.test.js',
      `
import test from 'node:test';
test('stuck-plain', async () => {
  console.log('plain progress checkpoint');
  await new Promise(() => {});
});
`,
    );
    // (c) Failing test whose line number will shift when instrumentation is added
    writeFile(
      dir,
      'tests/d-shift.test.js',
      `
import { writeFileSync } from 'node:fs';
import test from 'node:test';
test('untouched-sibling', () => { writeFileSync(${JSON.stringify(siblingMarker)}, 'ran'); });
test('instrumented-case', () => { throw new Error('initial-fail'); });
`,
    );

    let stuckPid = null;
    try {
      const res = runRunner(
        ['--full', '--repo-root', dir, '--concurrency=2', '--hang-timeout-ms=420', '--hard-timeout-ms=3000', '--timing-json', timingPath],
        { env },
      );
      assert.notEqual(res.status, 0);
      const timing = JSON.parse(readFileSync(timingPath, 'utf8'));

      // (a) Slow test with live milestones passed even though duration > 420ms hang timeout
      const liveRes = timing.tier1.results.find((r) => r.file === 'tests/a-live-milestones.test.js');
      assert.equal(liveRes.passed, true, 'live milestone console.log must reset hang watchdog');
      assert.ok(liveRes.durationMs >= 500, `expected duration >= 500ms, got ${liveRes.durationMs}ms`);

      // (b) Tagged milestone preferred over trailing untagged line; child PID killed cleanly
      stuckPid = Number.parseInt(readFileSync(stuckPidFile, 'utf8').trim(), 10);
      assert.equal(isPidAlive(stuckPid), false, `stuck child PID ${stuckPid} must be killed`);
      const taggedFail = timing.failures.find((f) => f.file === 'tests/b-stuck-tagged.test.js');
      assert.equal(taggedFail.status, 'hung');
      assert.equal(taggedFail.lastMilestone, '[editor-browser stage] opened editor');
      assert.match(res.stderr, /\(last milestone: \[editor-browser stage\] opened editor\)/);
      assert.match(res.stdout, /\(last milestone: \[editor-browser stage\] opened editor\)/);

      // (b-fallback) Untagged line used when no tagged milestone exists
      const plainFail = timing.failures.find((f) => f.file === 'tests/c-stuck-plain.test.js');
      assert.equal(plainFail.status, 'hung');
      assert.equal(plainFail.lastMilestone, 'plain progress checkpoint');

      // (c) Adding instrumentation lines shifts line numbers; retry still resolves via (file, namePath, occurrenceOrdinal)
      const shiftFail = timing.failures.find((f) => f.file === 'tests/d-shift.test.js');
      assert.ok(shiftFail);
      rmSync(siblingMarker, { force: true });
      writeFile(
        dir,
        'tests/d-shift.test.js',
        `
import { writeFileSync } from 'node:fs';
import test from 'node:test';
// instrumentation line 1
// instrumentation line 2
// instrumentation line 3
// instrumentation line 4
// instrumentation line 5
// instrumentation line 6
test('untouched-sibling', () => { writeFileSync(${JSON.stringify(siblingMarker)}, 'ran'); });
test('instrumented-case', () => {
  console.log('[milestone] added instrumentation');
});
`,
      );
      const retryShifted = runRunner(
        ['--retry-run', timing.runId, '--case', shiftFail.caseId, '--repo-root', dir],
        { env },
      );
      assert.equal(retryShifted.status, 0, retryShifted.stderr + retryShifted.stdout);
      assert.equal(existsSync(siblingMarker), false, 'shifted retry must skip untouched sibling');

      // Renaming the test still fails loudly as stale (no bypassing stale protection)
      writeFile(
        dir,
        'tests/d-shift.test.js',
        `
import { writeFileSync } from 'node:fs';
import test from 'node:test';
test('untouched-sibling', () => { writeFileSync(${JSON.stringify(siblingMarker)}, 'ran'); });
test('instrumented-case-renamed', () => {});
`,
      );
      const retryRenamed = runRunner(
        ['--retry-run', timing.runId, '--case', shiftFail.caseId, '--repo-root', dir],
        { env },
      );
      assert.notEqual(retryRenamed.status, 0);
      assert.match(retryRenamed.stderr, /Stale or missing retry target/);
      assert.equal(existsSync(siblingMarker), false, 'stale renamed retry must not run sibling');
      assert.deepEqual(readdirSync(runnerTmp), [], 'worker temp dirs must be cleaned up');
    } finally {
      if (stuckPid && isPidAlive(stuckPid)) {
        try {
          process.kill(stuckPid, 'SIGKILL');
        } catch {
          // Ignore
        }
      }
    }
  });
});

test('flags slow individual cases without failing them, separates shared setup/case/retry timings, supports --only, and rejects split obsolete run IDs', async () => {
  await withTempDir('gutendocs-shared-suite-', async (dir) => {
    const storeDir = path.join(dir, 'runs');
    const env = { GUTENDOCS_RUN_STORE_DIR: storeDir };
    const logFile = path.join(dir, 'suite.log');
    const fix2 = path.join(dir, 'fix2');
    const timingPath = path.join(dir, 'run1.json');

    writeFile(dir, 'package.json', JSON.stringify({ type: 'module' }));
    writeFile(
      dir,
      'tests/shared.test.js',
      `
import { appendFileSync, existsSync } from 'node:fs';
import test, { describe, before, after } from 'node:test';
const log = (s) => appendFileSync(${JSON.stringify(logFile)}, s + '\\n');
describe('shared-suite', () => {
  before(async () => {
    log('before');
    await new Promise((r) => setTimeout(r, 140));
  });
  after(async () => {
    log('after');
    await new Promise((r) => setTimeout(r, 60));
  });
  test('t1-slow-pass', async () => {
    log('t1-slow-pass');
    await new Promise((r) => setTimeout(r, 220));
  });
  test('t2-fail', () => {
    log('t2-fail');
    if (!existsSync(${JSON.stringify(fix2)})) throw new Error('t2-boom');
  });
  test('t3-timeout', { timeout: 220 }, async () => {
    log('t3-timeout');
    await new Promise(() => {});
  });
  test('t4-pass', async () => {
    log('t4-pass');
    await new Promise((r) => setTimeout(r, 30));
  });
});
`,
    );

    // 1) Full run: t2 fails and t3 times out, yet t4 still runs and passes;
    //    t1-slow-pass is flagged over --slow-case-ms=180 WITHOUT failing!
    const r1 = runRunner(
      ['--full', '--repo-root', dir, '--concurrency=1', '--slow-case-ms=180', '--no-retry', '--timing-json', timingPath],
      { env },
    );
    assert.notEqual(r1.status, 0);
    const run1 = JSON.parse(readFileSync(timingPath, 'utf8'));
    assert.deepEqual(readLogLines(logFile), [
      'before',
      't1-slow-pass',
      't2-fail',
      't3-timeout',
      't4-pass',
      'after',
    ]);
    const t2Fail = run1.failures.find((f) => f.namePath?.join('>') === 'shared-suite>t2-fail');
    const t3Fail = run1.failures.find((f) => f.namePath?.join('>') === 'shared-suite>t3-timeout');
    assert.ok(t2Fail && t2Fail.status === 'failed');
    assert.ok(t3Fail && t3Fail.status === 'timeout');
    assert.match(r1.stdout, new RegExp(`retry: node tests/runner/run-tests\\.js --retry-run ${run1.runId} --case ${t2Fail.caseId}`));
    assert.match(r1.stdout, new RegExp(`retry: node tests/runner/run-tests\\.js --retry-run ${run1.runId} --case ${t3Fail.caseId}`));

    const slowT1 = run1.slowCases.find((c) => c.namePath?.join('>') === 'shared-suite>t1-slow-pass');
    assert.ok(slowT1, `expected t1-slow-pass in slowCases, got ${JSON.stringify(run1.slowCases)}`);
    assert.equal(slowT1.status, 'passed', 'slow-case signal must never fail a passing case');
    assert.ok(r1.stdout.includes('t1-slow-pass'), 'expected slow passing case name in stdout');
    assert.ok(run1.timingBreakdown.suiteHookMs >= 160, `expected suiteHookMs >= 160, got ${run1.timingBreakdown.suiteHookMs}`);
    assert.ok(run1.timingBreakdown.sharedSetupTeardownMs >= 160);
    assert.ok(run1.timingBreakdown.caseDurationMs >= 400);

    // 2) Retry ONLY t2-fail via --retry-run -> runs before + t2-fail + after only, printing separated timings
    writeFileSync(fix2, '1', 'utf8');
    rmSync(logFile, { force: true });
    const r2 = runRunner(['--retry-run', run1.runId, '--case', t2Fail.caseId, '--repo-root', dir], { env });
    assert.equal(r2.status, 0, r2.stderr + r2.stdout);
    assert.deepEqual(readLogLines(logFile), ['before', 't2-fail', 'after']);
    assert.match(r2.stdout, /setup|teardown/i);
    assert.match(r2.stdout, /suite hooks/i);
    assert.match(r2.stdout, /case/i);
    assert.match(r2.stdout, /\d+\s*ms/i);

    // 3) Direct single-case run via --only -> runs before + t4-pass + after only, skipping all siblings
    rmSync(logFile, { force: true });
    const rOnly = runRunner(
      ['--only', 'tests/shared.test.js::shared-suite > t4-pass', '--repo-root', dir],
      { env },
    );
    assert.equal(rOnly.status, 0, rOnly.stderr + rOnly.stdout);
    assert.deepEqual(readLogLines(logFile), ['before', 't4-pass', 'after']);
    assert.match(rOnly.stdout, /setup|teardown/i);
    assert.match(rOnly.stdout, /case/i);
    assert.match(rOnly.stdout, /\d+\s*ms/i);

    // Missing --only target fails loudly with zero sibling execution
    rmSync(logFile, { force: true });
    const rOnlyMissing = runRunner(
      ['--only', 'tests/shared.test.js::shared-suite > does-not-exist', '--repo-root', dir],
      { env },
    );
    assert.notEqual(rOnlyMissing.status, 0);
    assert.match(rOnlyMissing.stderr, /Stale or missing retry target/);
    assert.deepEqual(readLogLines(logFile), []);

    // 4) Obsolete saved run ID after splitting a monolith fails safely as stale without executing split scenarios
    writeFile(dir, 'tests/monolith.test.js', `import test from 'node:test'; test('old-monolith', () => { throw new Error('mono-fail'); });\n`);
    const monoTiming = path.join(dir, 'mono.json');
    const rMono = runRunner(['--full', '--repo-root', dir, '--concurrency=1', '--timing-json', monoTiming], { env });
    assert.notEqual(rMono.status, 0);
    const monoRun = JSON.parse(readFileSync(monoTiming, 'utf8'));
    const monoFail = monoRun.failures.find((f) => f.file === 'tests/monolith.test.js');
    assert.ok(monoFail);

    const splitRan = path.join(dir, 'split.ran');
    writeFile(
      dir,
      'tests/monolith.test.js',
      `
import { writeFileSync } from 'node:fs';
import test, { describe } from 'node:test';
describe('new-split', () => {
  test('part-1', () => writeFileSync(${JSON.stringify(splitRan)}, 'ran'));
  test('part-2', () => writeFileSync(${JSON.stringify(splitRan)}, 'ran'));
});
`,
    );
    const rObsCase = runRunner(['--retry-run', monoRun.runId, '--case', monoFail.caseId, '--repo-root', dir], { env });
    assert.notEqual(rObsCase.status, 0);
    assert.match(rObsCase.stderr, /Stale or missing retry target/);
    assert.equal(existsSync(splitRan), false, 'obsolete monolith retry must not execute split scenarios');
  });
});

test('resource error detector ignores passing test titles (including inotify limit) while catching real EMFILE/inotify failures', async () => {
  await withTempDir('gutendocs-resource-filter-', async (dir) => {
    const negDir = path.join(dir, 'neg');
    const posDir = path.join(dir, 'pos');
    const env = { GUTENDOCS_RUN_STORE_DIR: path.join(dir, 'runs') };
    const negTiming = path.join(dir, 'neg-timing.json');
    const posTiming = path.join(dir, 'pos-timing.json');

    // Negative control: passing test titles mention "(host inotify limit)" in both a passing file
    // and as a passing sibling inside a failing file.
    writeFile(negDir, 'package.json', JSON.stringify({ type: 'module' }));
    writeFile(
      negDir,
      'tests/a-pass.test.js',
      `import test from 'node:test';\ntest('guards against (host inotify limit)', () => {});\n`,
    );
    writeFile(
      negDir,
      'tests/b-fail.test.js',
      `import test from 'node:test';\ntest('sibling avoids (host inotify limit)', () => {});\ntest('unrelated-boom', () => { throw new Error('expected 404 to equal 200'); });\n`,
    );
    const negRes = runRunner(
      ['--full', '--repo-root', negDir, '--concurrency=2', '--timing-json', negTiming],
      { env },
    );
    assert.notEqual(negRes.status, 0);
    assert.doesNotMatch(negRes.stderr, /Host resource error detected/);
    const negData = JSON.parse(readFileSync(negTiming, 'utf8'));
    assert.deepEqual(negData.resourceErrors, []);

    // Positive control: real EMFILE / inotify limit error in a failing test still triggers telemetry and fails closed.
    writeFile(posDir, 'package.json', JSON.stringify({ type: 'module' }));
    writeFile(
      posDir,
      'tests/c-emfile.test.js',
      `import test from 'node:test';\ntest('hits-limit', () => { console.error('EMFILE: inotify instances exhausted'); throw new Error('inotify limit reached (EMFILE: too many open files)'); });\n`,
    );
    const posRes = runRunner(
      ['--full', '--repo-root', posDir, '--concurrency=1', '--timing-json', posTiming],
      { env },
    );
    assert.notEqual(posRes.status, 0);
    assert.match(posRes.stderr, /Host resource error detected/);
    assert.match(posRes.stderr, /EMFILE/);
    const posData = JSON.parse(readFileSync(posTiming, 'utf8'));
    assert.equal(posData.resourceErrors.some((e) => e.code === 'EMFILE'), true);
  });
});

test('buildRetryPlan splits failed targets into tier1Tasks, tier2Tasks, and tier3Tasks', async () => {
  await withTempDirAsync('gutendocs-3tier-retry-', async (dir) => {
    const storeDir = path.join(dir, 'runs');
    writeFile(dir, 'tests/a-unit.test.js', 'import test from "node:test"; test("a", () => {});\n');
    writeFile(dir, 'tests/build/e2e.test.js', 'import test from "node:test"; test("b", () => {});\n');
    writeFile(dir, 'tests/playground/editor-browser.test.js', 'import test from "node:test"; test("c", () => {});\n');

    const runStoreUrl = new URL('./run-store.js', import.meta.url).href;
    const script = `
import assert from 'node:assert/strict';
import { buildRetryPlan, saveRunRecord } from ${JSON.stringify(runStoreUrl)};
const dir = ${JSON.stringify(dir)};
saveRunRecord(dir, {
  version: 1,
  runId: '20261225-000000-abcdef',
  retryOf: null,
  createdAt: new Date().toISOString(),
  mode: 'full',
  status: 'fail',
  exitCode: 1,
  failures: [
    { caseId: 'f1', scope: 'case', file: 'tests/a-unit.test.js', namePath: ['a'], occurrenceOrdinal: 1 },
    { caseId: 'f2', scope: 'case', file: 'tests/build/e2e.test.js', namePath: ['b'], occurrenceOrdinal: 1 },
    { caseId: 'f3', scope: 'file', file: 'tests/playground/editor-browser.test.js', namePath: null, occurrenceOrdinal: null },
  ],
});
const allPlan = buildRetryPlan({ repoRoot: dir, runId: '20261225-000000-abcdef', retryFailed: true });
assert.deepEqual(allPlan.tier1Tasks.map((t) => t.file), ['tests/a-unit.test.js']);
assert.deepEqual(allPlan.tier2Tasks.map((t) => t.file), ['tests/build/e2e.test.js']);
assert.deepEqual(allPlan.tier3Tasks.map((t) => t.file), ['tests/playground/editor-browser.test.js']);
assert.equal(allPlan.tier1Tasks[0].scope, 'case');
assert.equal(allPlan.tier3Tasks[0].scope, 'file');
const singleT3 = buildRetryPlan({ repoRoot: dir, runId: '20261225-000000-abcdef', caseIds: ['f3'] });
assert.deepEqual(singleT3.tier1Tasks, []);
assert.deepEqual(singleT3.tier2Tasks, []);
assert.deepEqual(singleT3.tier3Tasks.map((t) => t.file), ['tests/playground/editor-browser.test.js']);
`;
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...process.env, GUTENDOCS_RUN_STORE_DIR: storeDir },
    });
    assert.equal(res.status, 0, res.stderr + res.stdout);
  });
});

test('runOverlappingTiers starts Tier 2/3 during Tier 1 tail, tolerates Tier 1 failure, proves heavy overlap, and enforces per-tier caps', async () => {
  const quiet = { write() {} };
  let releaseTail;
  let tailReleased = false;
  const tailPromise = new Promise((resolve) => {
    releaseTail = () => {
      if (!tailReleased) {
        tailReleased = true;
        resolve();
      }
    };
  });
  let releaseHeavyPair;
  let heavyPairReleased = false;
  const heavyPairPromise = new Promise((resolve) => {
    releaseHeavyPair = () => {
      if (!heavyPairReleased) {
        heavyPairReleased = true;
        resolve();
      }
    };
  });
  const safetyTimer = setTimeout(() => {
    releaseTail();
    releaseHeavyPair();
  }, 2000);

  let tier1Active = 0;
  let maxTier1Active = 0;
  let tier2Active = 0;
  let maxTier2Active = 0;
  let tier3Active = 0;
  let maxTier3Active = 0;
  let heavyActive = 0;
  let maxHeavyActive = 0;
  let heavyStartedWhileT1TailActive = false;
  let t1TailActive = false;
  const startOrder = [];

  try {
    const res = await runOverlappingTiers({
      repoRoot: REPO_ROOT,
      tier1Tasks: [
        { file: 'tests/t1-fail-fast.test.js', scope: 'full', targets: [] },
        { file: 'tests/t1-tail.test.js', scope: 'full', targets: [] },
      ],
      tier2Tasks: [
        { file: 'tests/t2-a.e2e.test.js', scope: 'full', targets: [] },
        { file: 'tests/t2-b.e2e.test.js', scope: 'full', targets: [] },
      ],
      tier3Tasks: [
        { file: 'tests/t3-a-browser.test.js', scope: 'full', targets: [] },
        { file: 'tests/t3-b-browser.test.js', scope: 'full', targets: [] },
      ],
      tier1Concurrency: 2,
      tier2Concurrency: 2,
      tier3Concurrency: 1,
      heavyConcurrency: 2,
      tier1Hang: 5000,
      tier1Hard: 10000,
      tier2Hang: 5000,
      tier2Hard: 10000,
      tier3Hang: 5000,
      tier3Hard: 10000,
      stdout: quiet,
      stderr: quiet,
      runOne: async (_root, args) => {
        const file = args[args.length - 1];
        startOrder.push(file);
        if (file === 'tests/t1-fail-fast.test.js') {
          tier1Active += 1;
          maxTier1Active = Math.max(maxTier1Active, tier1Active);
          try {
            await new Promise((r) => setTimeout(r, 20));
          } finally {
            tier1Active -= 1;
          }
          return { exitCode: 1, durationMs: 20, output: 'intentional t1 failure\n' };
        }
        if (file === 'tests/t1-tail.test.js') {
          tier1Active += 1;
          maxTier1Active = Math.max(maxTier1Active, tier1Active);
          t1TailActive = true;
          try {
            await tailPromise;
          } finally {
            t1TailActive = false;
            tier1Active -= 1;
          }
          return { exitCode: 0, durationMs: 30, output: '' };
        }
        const isT3 = file.includes('-browser.test.js');
        if (t1TailActive) {
          heavyStartedWhileT1TailActive = true;
          releaseTail();
        }
        heavyActive += 1;
        maxHeavyActive = Math.max(maxHeavyActive, heavyActive);
        if (heavyActive === 2) {
          releaseHeavyPair();
        }
        if (isT3) {
          tier3Active += 1;
          maxTier3Active = Math.max(maxTier3Active, tier3Active);
        } else {
          tier2Active += 1;
          maxTier2Active = Math.max(maxTier2Active, tier2Active);
        }
        try {
          if (file === 'tests/t3-a-browser.test.js') {
            await heavyPairPromise;
          } else {
            await new Promise((r) => setTimeout(r, 30));
          }
        } finally {
          heavyActive -= 1;
          if (isT3) tier3Active -= 1;
          else tier2Active -= 1;
        }
        return { exitCode: 0, durationMs: 30, output: '' };
      },
    });

    assert.equal(heavyStartedWhileT1TailActive, true, 'Tier 2/3 must start during Tier 1 tail even when another Tier 1 file failed');
    assert.equal(maxHeavyActive, 2, `expected real heavy overlap reaching heavyConcurrency=2 (got ${maxHeavyActive})`);
    assert.equal(maxTier1Active, 2, `expected tier1Concurrency=2 utilization (got ${maxTier1Active})`);
    assert.ok(maxTier2Active <= 2, `tier2Concurrency=2 cap violated (got ${maxTier2Active})`);
    assert.equal(maxTier3Active, 1, `tier3Concurrency=1 cap violated (got ${maxTier3Active})`);
    assert.equal(res.tier1.failed.length, 1, 'failed Tier 1 file must be reported');
    assert.equal(res.tier2.failed.length, 0);
    assert.equal(res.tier3.failed.length, 0);
    assert.equal(startOrder.length, 6);

    // Explicitly verify per-tier cap enforcement for tier1Concurrency=1 and tier2Concurrency=1
    let cT1 = 0;
    let cMaxT1 = 0;
    let cT2 = 0;
    let cMaxT2 = 0;
    let cT3 = 0;
    let cMaxT3 = 0;
    let cHeavy = 0;
    let cMaxHeavy = 0;
    let releaseCappedPair;
    const cappedPairPromise = new Promise((resolve) => {
      releaseCappedPair = resolve;
    });
    const cappedTimer = setTimeout(releaseCappedPair, 2000);
    try {
      const cappedRes = await runOverlappingTiers({
        repoRoot: REPO_ROOT,
        tier1Tasks: [
          { file: 'tests/cap-t1-a.test.js', scope: 'full', targets: [] },
          { file: 'tests/cap-t1-b.test.js', scope: 'full', targets: [] },
        ],
        tier2Tasks: [
          { file: 'tests/cap-t2-a.e2e.test.js', scope: 'full', targets: [] },
          { file: 'tests/cap-t2-b.e2e.test.js', scope: 'full', targets: [] },
        ],
        tier3Tasks: [
          { file: 'tests/cap-t3-a-browser.test.js', scope: 'full', targets: [] },
          { file: 'tests/cap-t3-b-browser.test.js', scope: 'full', targets: [] },
        ],
        tier1Concurrency: 1,
        tier2Concurrency: 1,
        tier3Concurrency: 1,
        heavyConcurrency: 2,
        tier1Hang: 5000,
        tier1Hard: 10000,
        tier2Hang: 5000,
        tier2Hard: 10000,
        tier3Hang: 5000,
        tier3Hard: 10000,
        stdout: quiet,
        stderr: quiet,
        runOne: async (_root, args) => {
          const file = args[args.length - 1];
          if (file.includes('cap-t1-')) {
            cT1 += 1;
            cMaxT1 = Math.max(cMaxT1, cT1);
            await new Promise((r) => setTimeout(r, 10));
            cT1 -= 1;
            return { exitCode: 0, durationMs: 10, output: '' };
          }
          const isT3 = file.includes('-browser.test.js');
          cHeavy += 1;
          cMaxHeavy = Math.max(cMaxHeavy, cHeavy);
          if (cHeavy === 2) releaseCappedPair();
          if (isT3) {
            cT3 += 1;
            cMaxT3 = Math.max(cMaxT3, cT3);
          } else {
            cT2 += 1;
            cMaxT2 = Math.max(cMaxT2, cT2);
          }
          try {
            if (file === 'tests/cap-t3-a-browser.test.js') {
              await cappedPairPromise;
            } else {
              await new Promise((r) => setTimeout(r, 15));
            }
          } finally {
            cHeavy -= 1;
            if (isT3) cT3 -= 1;
            else cT2 -= 1;
          }
          return { exitCode: 0, durationMs: 15, output: '' };
        },
      });
      assert.equal(cMaxT1, 1, `tier1Concurrency=1 cap violated (got ${cMaxT1})`);
      assert.equal(cMaxT2, 1, `tier2Concurrency=1 cap violated (got ${cMaxT2})`);
      assert.equal(cMaxT3, 1, `tier3Concurrency=1 cap violated (got ${cMaxT3})`);
      assert.equal(cMaxHeavy, 2, `expected Tier 2 and Tier 3 to overlap under heavyConcurrency=2 (got ${cMaxHeavy})`);
      assert.equal(cappedRes.tier1.failed.length, 0);
      assert.equal(cappedRes.tier2.failed.length, 0);
      assert.equal(cappedRes.tier3.failed.length, 0);
    } finally {
      clearTimeout(cappedTimer);
      releaseCappedPair();
    }
  } finally {
    clearTimeout(safetyTimer);
    releaseTail();
    releaseHeavyPair();
  }
});

test('--fail-fast enforces strict Tier 1 -> Tier 2 -> Tier 3 barrier', async () => {
  await withTempDirAsync('gutendocs-3tier-failfast-', async (dir) => {
    const env = { GUTENDOCS_RUN_STORE_DIR: path.join(dir, 'runs') };
    const t2Marker = path.join(dir, 't2.ran');
    const t3Marker = path.join(dir, 't3.ran');
    const t1FailFlag = path.join(dir, 'fail-t1');
    const t2FailFlag = path.join(dir, 'fail-t2');
    const t1DoneFlag = path.join(dir, 't1.done');
    const t2DoneFlag = path.join(dir, 't2.done');
    const orderLog = path.join(dir, 'order.log');

    writeFile(dir, 'package.json', JSON.stringify({ type: 'module' }));
    writeFile(
      dir,
      'tests/baseline.test.js',
      `import { appendFileSync, existsSync, writeFileSync } from 'node:fs'; import test from 'node:test'; test('t1', async () => { if (existsSync(${JSON.stringify(t1FailFlag)})) throw new Error('t1-boom'); await new Promise((r) => setTimeout(r, 120)); appendFileSync(${JSON.stringify(orderLog)}, 't1-end\\n'); writeFileSync(${JSON.stringify(t1DoneFlag)}, '1'); });\n`,
    );
    writeFile(
      dir,
      'tests/build/e2e.test.js',
      `import { appendFileSync, existsSync, writeFileSync } from 'node:fs'; import test from 'node:test'; test('t2', async () => { if (!existsSync(${JSON.stringify(t1DoneFlag)})) throw new Error('t2 started before t1 finished'); appendFileSync(${JSON.stringify(orderLog)}, 't2-start\\n'); writeFileSync(${JSON.stringify(t2Marker)}, 'ran'); if (existsSync(${JSON.stringify(t2FailFlag)})) throw new Error('t2-boom'); await new Promise((r) => setTimeout(r, 60)); appendFileSync(${JSON.stringify(orderLog)}, 't2-end\\n'); writeFileSync(${JSON.stringify(t2DoneFlag)}, '1'); });\n`,
    );
    writeFile(
      dir,
      'tests/playground/editor-browser.test.js',
      `import { appendFileSync, existsSync, writeFileSync } from 'node:fs'; import test from 'node:test'; test('t3', () => { if (!existsSync(${JSON.stringify(t2DoneFlag)})) throw new Error('t3 started before t2 finished'); appendFileSync(${JSON.stringify(orderLog)}, 't3-start\\n'); writeFileSync(${JSON.stringify(t3Marker)}, 'ran'); });\n`,
    );

    // Tier 1 failure skips both Tier 2 and Tier 3
    writeFileSync(t1FailFlag, '1', 'utf8');
    const timingA = path.join(dir, 'timing-a.json');
    const resA = runRunner(['--full', '--fail-fast', '--repo-root', dir, '--timing-json', timingA], { env });
    assert.notEqual(resA.status, 0);
    assert.equal(existsSync(t2Marker), false, 'Tier 1 failure with --fail-fast must skip Tier 2');
    assert.equal(existsSync(t3Marker), false, 'Tier 1 failure with --fail-fast must skip Tier 3');
    const dataA = JSON.parse(readFileSync(timingA, 'utf8'));
    assert.equal(dataA.tier2.skipped, true);
    assert.equal(dataA.tier3.skipped, true);
    assert.ok(dataA.unrunFiles.includes('tests/build/e2e.test.js'));
    assert.ok(dataA.unrunFiles.includes('tests/playground/editor-browser.test.js'));

    // Tier 2 failure runs Tier 1 and Tier 2, skips Tier 3
    rmSync(t1FailFlag, { force: true });
    writeFileSync(t2FailFlag, '1', 'utf8');
    const timingB = path.join(dir, 'timing-b.json');
    const resB = runRunner(['--full', '--fail-fast', '--repo-root', dir, '--timing-json', timingB], { env });
    assert.notEqual(resB.status, 0);
    assert.equal(existsSync(t2Marker), true, 'Tier 2 must run once Tier 1 passes');
    assert.equal(existsSync(t3Marker), false, 'Tier 2 failure with --fail-fast must skip Tier 3');
    const dataB = JSON.parse(readFileSync(timingB, 'utf8'));
    assert.equal(dataB.tier1.skipped, false);
    assert.equal(dataB.tier2.skipped, false);
    assert.equal(dataB.tier3.skipped, true);
    assert.deepEqual(dataB.unrunFiles, ['tests/playground/editor-browser.test.js']);

    // Passing run with --fail-fast still waits strictly for Tier 1 -> Tier 2 -> Tier 3
    rmSync(t2FailFlag, { force: true });
    rmSync(t1DoneFlag, { force: true });
    rmSync(t2DoneFlag, { force: true });
    rmSync(t2Marker, { force: true });
    rmSync(t3Marker, { force: true });
    rmSync(orderLog, { force: true });
    const timingC = path.join(dir, 'timing-c.json');
    const resC = runRunner(
      [
        '--full',
        '--fail-fast',
        '--tier1-concurrency=2',
        '--tier2-concurrency=2',
        '--tier3-concurrency=2',
        '--heavy-concurrency=3',
        '--repo-root',
        dir,
        '--timing-json',
        timingC,
      ],
      { env },
    );
    assert.equal(resC.status, 0, resC.stderr + resC.stdout);
    assert.deepEqual(readLogLines(orderLog), ['t1-end', 't2-start', 't2-end', 't3-start']);
  });
});

test('automatic retry-once recovers flaky cases, skips passing siblings on retry, reports flaky, and still fails persistent errors', async () => {
  await withTempDir('gutendocs-auto-retry-', async (dir) => {
    const storeDir = path.join(dir, 'run-store');
    const runnerTmp = path.join(dir, 'runner-tmp');
    mkdirSync(runnerTmp, { recursive: true });
    const env = { GUTENDOCS_RUN_STORE_DIR: storeDir, TMPDIR: runnerTmp, TMP: runnerTmp, TEMP: runnerTmp };
    const logFile = path.join(dir, 'calls.log');
    const flakeMarker = path.join(dir, 'flaky-once.marker');
    const timingPass = path.join(dir, 'timing-pass.json');
    const timingFail = path.join(dir, 'timing-fail.json');
    writeFile(dir, 'package.json', JSON.stringify({ type: 'module' }));
    const nl = String.fromCharCode(10);
    writeFile(dir, 'tests/flaky.test.js', [
      'import { appendFileSync, existsSync, writeFileSync } from "node:fs";',
      'import test from "node:test";',
      'const log = (v) => appendFileSync(' + JSON.stringify(logFile) + ', v + String.fromCharCode(10));',
      'const marker = ' + JSON.stringify(flakeMarker) + ';',
      'test("stable-pass", () => { log("stable-pass"); });',
      'test("flaky-recovers", () => { log("flaky-recovers"); if (!existsSync(marker)) { writeFileSync(marker, "1"); throw new Error("transient-boom"); } });',
    ].join(nl));
    const r1 = runRunner(['--full', '--repo-root', dir, '--concurrency=1', '--timing-json', timingPass], { env });
    assert.equal(r1.status, 0, r1.stderr + r1.stdout);
    assert.deepEqual(readLogLines(logFile), ['stable-pass', 'flaky-recovers', 'flaky-recovers']);
    assert.match(r1.stdout, /FLAKY \(passed on retry 1\/1\)/);
    assert.match(r1.stdout, /Flaky tests \(passed on retry, 1\)/);
    const report1 = JSON.parse(readFileSync(timingPass, 'utf8'));
    assert.equal(report1.flaky.length, 1);
    assert.deepEqual(report1.flaky[0].namePath, ['flaky-recovers']);
    assert.equal(report1.failures.length, 0);
    rmSync(logFile, { force: true });
    writeFile(dir, 'tests/always-fail.test.js', [
      'import { appendFileSync } from "node:fs";',
      'import test from "node:test";',
      'const log = (v) => appendFileSync(' + JSON.stringify(logFile) + ', v + String.fromCharCode(10));',
      'test("always-fails", () => { log("always-fails"); throw new Error("real-bug"); });',
    ].join(nl));
    const r2 = runRunner(['--full', '--repo-root', dir, '--concurrency=1', '--timing-json', timingFail], { env });
    assert.notEqual(r2.status, 0);
    assert.equal(readLogLines(logFile).filter((l) => l === 'always-fails').length, 2);
    const report2 = JSON.parse(readFileSync(timingFail, 'utf8'));
    assert.equal(report2.failures.length, 1);
  });
});
