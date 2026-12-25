import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { before, describe, it } from 'node:test';
import {
  CONFIG_INDEX_URL,
  createIsolatedEnv,
  createSiteFixture,
  PLAYGROUND_INDEX_URL,
  publishedBaselineKeys,
  readSpawnLog,
  REPO_ROOT,
  runSubprocess,
  SUITE_ROOT,
  verifyPublishedBaselineOffline,
} from './wp-baseline-helpers.js';

describe('GD-37 E2E 1b: interrupted capture recovery', () => {
  let projS1Template = null;

  before(() => {
    projS1Template = createSiteFixture(path.join(SUITE_ROOT, 'proj-s1-recovery'), {
      label: 'S1',
      sentinel: 'GD37_S1_MARKER',
      draftSentinel: 'GD37_S1_DRAFT',
      themeSlug: 'custom-s1-theme',
      pluginSlug: 'custom-s1-plugin',
    });
  });

  it('interrupted capture at barrier preserves pristine hygiene and recovers cleanly in one launch', { timeout: 180_000 }, async () => {
    const recoverIso = createIsolatedEnv('s1-stock-recover');
    const recLog = path.join(recoverIso.rootDir, 'spawns-rec.jsonl');
    let interrupter = null;
    const MAX_TAIL = 8192;
    let interrupterStdout = '';
    let interrupterStderr = '';
    const appendTail = (prev, chunk) => {
      const next = prev + chunk.toString('utf8');
      return next.length > MAX_TAIL ? next.slice(-MAX_TAIL) : next;
    };
    const formatInterrupterOutput = () =>
      `exit=${interrupter?.exitCode ?? 'null'} signal=${interrupter?.signalCode ?? 'null'}\nstdout tail:\n${interrupterStdout}\nstderr tail:\n${interrupterStderr}`;
    try {
      interrupter = spawn(process.execPath, ['--input-type=module', '-e', `
        import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
        import { startPlaygroundSession } from ${JSON.stringify(PLAYGROUND_INDEX_URL)};
        const cfg = loadConfig(${JSON.stringify(projS1Template)});
        await startPlaygroundSession({ config: cfg, mode: 'build', cacheDir: ${JSON.stringify(recoverIso.wpArchiveCacheDir)}, baselineCacheDir: ${JSON.stringify(recoverIso.baselineCacheDir)} });
      `], { cwd: REPO_ROOT, env: { ...process.env, ...recoverIso.env }, detached: true, stdio: 'pipe' });
      interrupter.stdout?.on('data', (c) => { interrupterStdout = appendTail(interrupterStdout, c); });
      interrupter.stderr?.on('data', (c) => { interrupterStderr = appendTail(interrupterStderr, c); });

      const deadline = Date.now() + 90_000;
      let sawBarrier = false;
      while (Date.now() < deadline && !sawBarrier) {
        for (const name of existsSync(recoverIso.tmpDir) ? readdirSync(recoverIso.tmpDir) : []) {
          const runDir = path.join(recoverIso.tmpDir, name);
          const capReady = path.join(runDir, 'capture', 'capture-ready.json');
          if (existsSync(capReady)) {
            const pausedWp = path.join(runDir, 'wordpress');
            const pausedIpc = path.join(runDir, 'ipc');
            assert.equal(existsSync(path.join(pausedWp, 'wp-content', 'mu-plugins', 'gutendocs-bridge')), false);
            assert.equal(existsSync(path.join(pausedWp, 'wp-content', 'mu-plugins', '00-gutendocs-bridge.php')), false);
            assert.equal(existsSync(path.join(pausedWp, 'wp-content', 'gutendocs-media')), false);
            assert.equal(existsSync(path.join(pausedWp, 'wp-content', 'themes', 'custom-s1-theme')), false);
            assert.equal(existsSync(path.join(pausedWp, 'wp-content', 'plugins', 'custom-s1-plugin')), false);
            assert.equal(existsSync(path.join(pausedIpc, 'bridge-config.json')), false, 'No bridge-config/IPC secret before capture');
            assert.equal(readFileSync(path.join(pausedWp, 'wp-includes', 'version.php'), 'utf8').includes('GD37_S1_MARKER'), false);
            try { process.kill(-interrupter.pid, 'SIGKILL'); } catch {}
            sawBarrier = true;
            break;
          }
        }
        if (!sawBarrier && (interrupter.exitCode !== null || interrupter.signalCode !== null)) {
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      if (interrupter.exitCode === null && interrupter.signalCode === null) {
        try { process.kill(-interrupter.pid, 'SIGKILL'); } catch {}
        await new Promise((r) => interrupter.once('exit', r));
      }
      assert.equal(sawBarrier, true, `Expected to observe baseline capture barrier\n${formatInterrupterOutput()}`);
      assert.deepEqual(publishedBaselineKeys(recoverIso.baselineCacheDir), []);

      const recRes = await runSubprocess(`
        import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
        import { startPlaygroundSession } from ${JSON.stringify(PLAYGROUND_INDEX_URL)};
        const cfg = loadConfig(${JSON.stringify(projS1Template)});
        const s = await startPlaygroundSession({ config: cfg, mode: 'build', cacheDir: ${JSON.stringify(recoverIso.wpArchiveCacheDir)}, baselineCacheDir: ${JSON.stringify(recoverIso.baselineCacheDir)} });
        let out;
        try {
          out = { baselineMode: s.baselineMode, wpVersion: s.wordpressVersion, sessionDir: s.sessionDir };
        } finally {
          await s.stop();
        }
        console.log(JSON.stringify(out));
      `, recoverIso.env, { observeSpawnsLog: recLog });

      assert.equal(recRes.code, 0, recRes.stderr);
      const rec = JSON.parse(recRes.stdout.trim().split('\n').pop());
      assert.equal(readSpawnLog(recLog).length, 1);
      assert.equal(rec.baselineMode, 'cold-capture');
      assert.equal(existsSync(rec.sessionDir), false);
      assert.deepEqual(existsSync(path.join(recoverIso.baselineCacheDir, '.locks')) ? readdirSync(path.join(recoverIso.baselineCacheDir, '.locks')) : [], []);
      recoverIso.saveArchivesToSuite();

      const recEntries = publishedBaselineKeys(recoverIso.baselineCacheDir);
      assert.equal(recEntries.length, 1);
      verifyPublishedBaselineOffline(
        path.join(recoverIso.baselineCacheDir, recEntries[0]),
        recEntries[0],
        rec.wpVersion,
        recoverIso.wpArchiveCacheDir,
      );
    } finally {
      if (interrupter && interrupter.exitCode === null && interrupter.signalCode === null) {
        try { process.kill(-interrupter.pid, 'SIGKILL'); } catch {}
      }
      recoverIso.cleanup();
    }
  });
});
