import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseBuildArgs, runBuildCommand } from '../../src/cli/commands/build.js';
import { parseDeployArgs } from '../../src/cli/commands/deploy.js';
import { parseEditArgs } from '../../src/cli/commands/edit.js';
import { formatCliError, runCli } from '../../src/cli/index.js';
import { createProgress } from '../../src/cli/progress.js';
import { loadConfig } from '../../src/config/index.js';
import { toDeployError } from '../../src/deploy/errors.js';
import {
  createWordPressDownloadObserver,
  findAnyCachedWordPressVersion,
  findCachedWordPressZip,
  resolveWordPressVersion,
} from '../../src/playground/wp-version.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI_ENTRY = path.join(REPO_ROOT, 'src', 'cli', 'index.js');
const HAS_NODE_MODULES = existsSync(path.join(REPO_ROOT, 'node_modules', 'parse5'));
const HAS_BUILD_DEPS =
  HAS_NODE_MODULES &&
  existsSync(path.join(REPO_ROOT, 'node_modules', 'pagefind')) &&
  existsSync(path.join(REPO_ROOT, 'node_modules', 'sharp'));
const HAS_DEPLOY_DEPS = HAS_NODE_MODULES && existsSync(path.join(REPO_ROOT, 'node_modules', 'ssh2'));

async function captureProcessStderr(fn) {
  let text = '';
  const origWrite = process.stderr.write;
  process.stderr.write = (chunk) => {
    text += String(chunk);
    return true;
  };
  try {
    const result = await fn();
    return { result, stderr: text };
  } finally {
    process.stderr.write = origWrite;
  }
}

const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
function stripAnsi(text) {
  return text.replace(ANSI_CSI_RE, '');
}

function createCapturingStream({ isTTY = false, columns = 80 } = {}) {
  const chunks = [];
  return {
    isTTY,
    columns,
    chunks,
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
    toString() {
      return chunks.join('');
    },
    plain() {
      return stripAnsi(chunks.join(''));
    },
  };
}

function createTempProject(extraConfig = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd30-wiring-'));
  mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
  writeFileSync(
    path.join(dir, 'gutendocs.json'),
    JSON.stringify(
      {
        version: 1,
        title: 'My Docs',
        wordpress: '7.2',
        deploy: {
          default: { plugin: 'folder', options: { path: '../published' } },
          staging: { plugin: 'folder', options: { path: '../staging' } },
        },
        ...extraConfig,
      },
      null,
      2,
    ),
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'index.md'),
    '---\ntitle: Home\n---\n\nHello Gutendocs.\n',
    'utf8',
  );
  return dir;
}

function createFakeChildProcess(onSpawn) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.exitCode = null;
  child.killed = false;
  child.killSignals = [];
  child.kill = (sig = 'SIGTERM') => {
    child.killSignals.push(sig);
    child.killed = true;
    if (child.exitCode === null) {
      child.exitCode = 0;
      queueMicrotask(() => child.emit('exit', null, sig));
    }
    return true;
  };
  if (typeof onSpawn === 'function') {
    queueMicrotask(() => onSpawn(child));
  }
  return child;
}

test('real CLI spawn emits first stderr heading before heavy imports (under 100ms target)', async () => {
  const dir = createTempProject();
  try {
    const measureFirstStderrByte = (args) =>
      new Promise((resolve, reject) => {
        const startedAt = performance.now();
        let firstByteMs = null;
        let stderr = '';
        let signaled = false;
        let killTimer = null;
        const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
          cwd: dir,
          env: { ...process.env, LANG: 'en_US.UTF-8', CI: '1' },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.stderr.on('data', (chunk) => {
          if (firstByteMs === null) {
            firstByteMs = performance.now() - startedAt;
          }
          stderr += chunk.toString('utf8');
          // Stop the child immediately once the heading line is flushed so this test never launches Playground
          if (!signaled && stderr.includes('\n')) {
            signaled = true;
            try {
              child.kill('SIGINT');
            } catch {
              // ignore if already exited
            }
            killTimer = setTimeout(() => {
              try {
                child.kill('SIGKILL');
              } catch {
                // ignore if already exited
              }
            }, 2000);
            killTimer.unref?.();
          }
        });
        child.on('error', (err) => {
          if (killTimer) clearTimeout(killTimer);
          reject(err);
        });
        child.on('close', (code) => {
          if (killTimer) clearTimeout(killTimer);
          resolve({ firstByteMs, stderr, code });
        });
      });

    // Measure build, edit, and deploy --dry-run heading latency before heavy imports
    const buildRun = await measureFirstStderrByte(['build']);
    assert.ok(buildRun.firstByteMs !== null, 'Expected stderr output from gutendocs build');
    assert.ok(
      buildRun.stderr.startsWith('==> Building My Docs\n'),
      `Expected immediate heading first on stderr, got:\n${buildRun.stderr}`,
    );
    assert.ok(
      buildRun.firstByteMs < 1500,
      `Expected fast spawn-to-first-stderr-byte (target <100ms idle; measured ${buildRun.firstByteMs.toFixed(1)}ms)`,
    );

    const editRun = await measureFirstStderrByte(['edit']);
    assert.ok(editRun.firstByteMs !== null, 'Expected stderr output from gutendocs edit');
    assert.ok(
      editRun.stderr.startsWith('==> Starting editor for My Docs\n'),
      `Expected immediate edit heading first on stderr, got:\n${editRun.stderr}`,
    );
    assert.ok(
      editRun.firstByteMs < 1500,
      `Expected fast spawn-to-first-stderr-byte for edit (target <100ms idle; measured ${editRun.firstByteMs.toFixed(1)}ms)`,
    );

    const deployRun = await measureFirstStderrByte(['deploy', 'staging', '--dry-run']);
    assert.ok(deployRun.firstByteMs !== null, 'Expected stderr output from gutendocs deploy --dry-run');
    assert.ok(
      deployRun.stderr.startsWith('==> Dry-run deploy My Docs to staging\n'),
      `Expected immediate dry-run heading first on stderr, got:\n${deployRun.stderr}`,
    );
    assert.ok(
      deployRun.firstByteMs < 1500,
      `Expected fast spawn-to-first-stderr-byte for deploy (target <100ms idle; measured ${deployRun.firstByteMs.toFixed(1)}ms)`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('arg parsers support -q and --quiet while retaining existing validation and help text', async () => {
  assert.deepEqual(parseBuildArgs(['--include-drafts', '-q']), { includeDrafts: true, quiet: true });
  assert.deepEqual(parseBuildArgs(['--quiet']), { includeDrafts: false, quiet: true });
  assert.deepEqual(parseEditArgs(['--no-open', '-q', '--port', '4321']), {
    host: '0.0.0.0',
    port: 4321,
    openBrowser: false,
    quiet: true,
  });
  assert.deepEqual(parseDeployArgs(['staging', '--dry-run', '--skip-build', '--delete', '--quiet']), {
    target: 'staging',
    dryRun: true,
    skipBuild: true,
    delete: true,
    quiet: true,
  });
  assert.throws(() => parseBuildArgs(['--unknown']), (err) => /--quiet/.test(err.hint));
  assert.throws(() => parseEditArgs(['--unknown']), (err) => /--quiet/.test(err.hint));
  assert.throws(() => parseDeployArgs(['--unknown']), (err) => /--quiet/.test(err.hint));

  const out = createCapturingStream();
  const code = await runCli(['--help'], { stdout: out, stderr: createCapturingStream() });
  assert.equal(code, 0);
  assert.match(out.toString(), /build \[--include-drafts\] \[-q\|--quiet\]/);
  assert.match(out.toString(), /edit \[--host HOST\] \[--port N\] \[--no-open\] \[-q\|--quiet\]/);
  assert.match(out.toString(), /deploy \[target\] \[--dry-run\] \[--skip-build\] \[--delete\] \[-q\|--quiet\]/);

  // Verify per-command --help/-h with interactive TTY stderr emits zero progress chrome and zero side effects
  const emptyDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-help-tty-'));
  try {
    for (const cmd of ['init', 'edit', 'check', 'build', 'preview', 'deploy']) {
      for (const flag of ['--help', '-h']) {
        const cmdOut = createCapturingStream();
        const cmdErr = createCapturingStream({ isTTY: true, columns: 80 });
        const cmdCode = await runCli([cmd, flag], {
          cwd: emptyDir,
          stdout: cmdOut,
          stderr: cmdErr,
          env: { LANG: 'en_US.UTF-8' },
        });
        assert.equal(cmdCode, 0);
        assert.equal(cmdErr.toString(), '', `"gutendocs ${cmd} ${flag}" must emit zero stderr progress on TTY`);
        if (cmd === 'build' || cmd === 'edit' || cmd === 'deploy') {
          assert.match(cmdOut.toString(), /-q, --quiet/);
        }
      }
    }
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
  }
});

test('findCachedWordPressZip checks <ver>.zip first, retains legacy names, handles races, and resolveWordPressVersion gives actionable pin hints', async () => {
  const cacheDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-wp-cache-'));
  try {
    // Empty file must be ignored
    writeFileSync(path.join(cacheDir, '7.2.zip'), '', 'utf8');
    assert.equal(findCachedWordPressZip('7.2', cacheDir), null);

    // Legacy name works for findCachedWordPressZip when primary is absent/empty,
    // but findAnyCachedWordPressVersion only returns usable `<ver>.zip` files
    writeFileSync(path.join(cacheDir, 'wordpress-7.2.zip'), 'legacy-zip', 'utf8');
    assert.equal(findCachedWordPressZip('7.2', cacheDir), path.join(cacheDir, 'wordpress-7.2.zip'));
    assert.equal(findAnyCachedWordPressVersion(cacheDir), null);

    // Primary `<version>.zip` takes precedence over legacy names
    writeFileSync(path.join(cacheDir, '7.2.zip'), 'primary-zip', 'utf8');
    assert.equal(findCachedWordPressZip('7.2', cacheDir), path.join(cacheDir, '7.2.zip'));

    // Legacy `wp-<version>.zip` also supported by findCachedWordPressZip,
    // but resolveWordPressVersion must NOT label it "(cached)" since Playground only uses `<version>.zip`,
    // and findAnyCachedWordPressVersion ignores legacy-only zips
    writeFileSync(path.join(cacheDir, 'wp-6.8.1.zip'), 'wp-legacy', 'utf8');
    assert.equal(findCachedWordPressZip('6.8.1', cacheDir), path.join(cacheDir, 'wp-6.8.1.zip'));
    const legacyErrStream = createCapturingStream({ isTTY: false });
    const legacyProgress = createProgress({ stream: legacyErrStream, env: { LANG: 'en_US.UTF-8' } });
    const legacyInfo = await resolveWordPressVersion('6.8.1', { cacheDir, progress: legacyProgress });
    assert.equal(legacyInfo.cachedZip, path.join(cacheDir, 'wp-6.8.1.zip'));
    assert.doesNotMatch(legacyErrStream.toString(), /\(cached\)/);

    // Newest usable cached version detection + excludeVersion fallback
    assert.equal(findAnyCachedWordPressVersion(cacheDir), '7.2');
    assert.equal(findAnyCachedWordPressVersion(cacheDir, { excludeVersion: '7.2' }), null);
    writeFileSync(path.join(cacheDir, '6.8.1.zip'), 'usable-older-zip', 'utf8');
    assert.equal(findAnyCachedWordPressVersion(cacheDir, { excludeVersion: '7.2' }), '6.8.1');

    // Missing cache dir handled cleanly
    assert.equal(findCachedWordPressZip('7.2', path.join(cacheDir, 'nonexistent')), null);
    assert.equal(findAnyCachedWordPressVersion(path.join(cacheDir, 'nonexistent')), null);

    // resolveWordPressVersion emits `resolve` stage with progress and stays completely silent on process.stderr without progress
    const silentPin = await captureProcessStderr(() => resolveWordPressVersion('7.2', { cacheDir }));
    assert.equal(silentPin.result.resolved, '7.2');
    assert.equal(silentPin.stderr, '', 'programmatic resolveWordPressVersion (pin) must be silent on stderr');

    const silentLatest = await captureProcessStderr(() =>
      resolveWordPressVersion('latest', {
        cacheDir,
        fetchImpl: async () => ({
          ok: true,
          json: async () => ({ offers: [{ response: 'upgrade', current: '7.2' }] }),
        }),
      }),
    );
    assert.equal(silentLatest.result.resolved, '7.2');
    assert.equal(silentLatest.stderr, '', 'programmatic resolveWordPressVersion (latest) must be silent on stderr');

    const errStream = createCapturingStream({ isTTY: false });
    const progress = createProgress({ stream: errStream, env: { LANG: 'en_US.UTF-8' } });
    const info = await resolveWordPressVersion('latest', {
      cacheDir,
      progress,
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ offers: [{ response: 'upgrade', current: '7.2' }] }),
      }),
    });
    assert.equal(info.resolved, '7.2');
    assert.equal(info.cachedZip, path.join(cacheDir, '7.2.zip'));
    assert.match(errStream.toString(), /WordPress 7\.2 \(cached\)/);
    assert.equal(progress.getTimings().map((t) => t.id).join(','), 'resolve');

    // Version lookup failure suggests pinning exact "wordpress" setting in gutendocs.json with detected cached version
    await assert.rejects(
      () =>
        resolveWordPressVersion('latest', {
          cacheDir,
          fetchImpl: async () => {
            throw new Error('ENOTFOUND api.wordpress.org');
          },
        }),
      (err) =>
        err.stage === 'wordpress-version' &&
        /or pin "wordpress": "7\.2"/.test(err.hint) &&
        /pin/i.test(err.hint) &&
        /gutendocs\.json/.test(err.hint),
    );

    // Version lookup failure with empty cache still suggests "wordpress" setting in gutendocs.json
    const emptyCache = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-wp-empty-cache-'));
    try {
      await assert.rejects(
        () =>
          resolveWordPressVersion('latest', {
            cacheDir: emptyCache,
            fetchImpl: async () => {
              throw new Error('ENOTFOUND api.wordpress.org');
            },
          }),
        (err) =>
          err.stage === 'wordpress-version' &&
          /"wordpress"/.test(err.hint) &&
          /gutendocs\.json/.test(err.hint),
      );
    } finally {
      rmSync(emptyCache, { recursive: true, force: true });
    }

    // AbortSignal cancels cleanly
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => resolveWordPressVersion('latest', { cacheDir, signal: ac.signal }),
      (err) => err.code === 'ABORT_ERR',
    );
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('createWordPressDownloadObserver tracks new/growing/truncated partials, ignores stale partials, and switches cleanly on rename', () => {
  const cacheDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-dl-obs-'));
  try {
    // 1. Pre-existing stale partial must be ignored
    const partialPath = path.join(cacheDir, '7.2.zip.partial');
    const zipPath = path.join(cacheDir, '7.2.zip');
    writeFileSync(partialPath, 'stale-bytes');

    const events = [];
    const fakeProgress = {
      phase: (id, label, metric) => events.push({ op: 'phase', id, label, metric }),
      update: (metric) => events.push({ op: 'update', metric }),
    };

    const obs = createWordPressDownloadObserver({
      version: '7.2',
      cacheDir,
      initialCachedZip: null,
    });
    assert.equal(obs.didUseCache(), false);

    obs.poll(fakeProgress);
    assert.equal(events.length, 0, 'Untouched stale partial must not trigger download phase');

    // 2. Growing new partial enters download phase and reports exact byte counts
    writeFileSync(partialPath, Buffer.alloc(4096, 1));
    obs.poll(fakeProgress);
    assert.equal(obs.wasDownloading(), true);
    assert.deepEqual(events[0], {
      op: 'phase',
      id: 'download',
      label: 'Downloading WordPress 7.2',
      metric: { bytes: 4096 },
    });

    writeFileSync(partialPath, Buffer.alloc(16384, 2));
    obs.poll(fakeProgress);
    assert.deepEqual(events[1], { op: 'update', metric: { bytes: 16384 } });

    // 3. Truncation updates truthfully
    writeFileSync(partialPath, Buffer.alloc(2048, 3));
    obs.poll(fakeProgress);
    assert.deepEqual(events[2], { op: 'update', metric: { bytes: 2048 } });

    // 4. Rename to final `<version>.zip` reports final size and transitions to `boot`
    rmSync(partialPath);
    writeFileSync(zipPath, Buffer.alloc(32768, 4));
    obs.poll(fakeProgress);
    assert.deepEqual(events[3], { op: 'update', metric: { bytes: 32768 } });
    assert.deepEqual(events[4], {
      op: 'phase',
      id: 'boot',
      label: 'Starting WordPress and importing docs',
      metric: undefined,
    });
    assert.equal(obs.wasDownloading(), false, 'Completed rename must clear active download state before boot');
    assert.equal(obs.didUseCache(), false, 'Observed download must never claim cached');

    // 5. Usable cached `<version>.zip` sets didUseCache()=true unless download occurs
    const cachedObs = createWordPressDownloadObserver({
      version: '7.2',
      cacheDir,
      initialCachedZip: zipPath,
    });
    assert.equal(cachedObs.didUseCache(), true);

    // 6. Legacy-only initialCachedZip (when `<version>.zip` is absent) must NOT claim cached
    const legacyDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-dl-legacy-'));
    try {
      const legacyZip = path.join(legacyDir, 'wordpress-7.2.zip');
      writeFileSync(legacyZip, Buffer.alloc(1024, 7));
      const legacyObs = createWordPressDownloadObserver({
        version: '7.2',
        cacheDir: legacyDir,
        initialCachedZip: legacyZip,
      });
      assert.equal(legacyObs.didUseCache(), false);
    } finally {
      rmSync(legacyDir, { recursive: true, force: true });
    }

    // 7. New growing partial clears an initial cached claim
    const reDlDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-dl-clear-cache-'));
    try {
      const reZip = path.join(reDlDir, '7.2.zip');
      const rePartial = path.join(reDlDir, '7.2.zip.partial');
      writeFileSync(reZip, Buffer.alloc(2048, 1));
      const reEvents = [];
      const reProgress = {
        phase: (id, label, metric) => reEvents.push({ op: 'phase', id, label, metric }),
        update: (metric) => reEvents.push({ op: 'update', metric }),
      };
      const reObs = createWordPressDownloadObserver({
        version: '7.2',
        cacheDir: reDlDir,
        initialCachedZip: reZip,
      });
      assert.equal(reObs.didUseCache(), true);
      writeFileSync(rePartial, Buffer.alloc(512, 2));
      reObs.poll(reProgress);
      assert.equal(reObs.wasDownloading(), true);
      assert.equal(reObs.didUseCache(), false, 'Observed partial download must clear cached claim');
      assert.equal(reEvents[0].op, 'phase');
      assert.equal(reEvents[0].id, 'download');
    } finally {
      rmSync(reDlDir, { recursive: true, force: true });
    }

    // 8. Fast unobserved download (final zip appears without any partial) stays neutral
    const fastDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-dl-fast-'));
    try {
      const fastEvents = [];
      const fastObs = createWordPressDownloadObserver({
        version: '7.2',
        cacheDir: fastDir,
        initialCachedZip: null,
      });
      writeFileSync(path.join(fastDir, '7.2.zip'), Buffer.alloc(4096, 3));
      fastObs.poll({
        phase: (id, label, metric) => fastEvents.push({ op: 'phase', id, label, metric }),
        update: (metric) => fastEvents.push({ op: 'update', metric }),
      });
      assert.equal(fastEvents.length, 0);
      assert.equal(fastObs.wasDownloading(), false);
      assert.equal(fastObs.didUseCache(), false);
    } finally {
      rmSync(fastDir, { recursive: true, force: true });
    }

    // 9. New 0-byte partial does not trigger download until size > 0; truncation to 0 while downloading updates truthfully; stop() preserves wasDownloading()
    const zeroDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-dl-zero-'));
    try {
      const zeroPartial = path.join(zeroDir, '7.2.zip.partial');
      const zeroEvents = [];
      const zeroProgress = {
        phase: (id, label, metric) => zeroEvents.push({ op: 'phase', id, label, metric }),
        update: (metric) => zeroEvents.push({ op: 'update', metric }),
      };
      const zeroObs = createWordPressDownloadObserver({
        version: '7.2',
        cacheDir: zeroDir,
        initialCachedZip: null,
      });
      writeFileSync(zeroPartial, Buffer.alloc(0));
      zeroObs.poll(zeroProgress);
      assert.equal(zeroEvents.length, 0, '0-byte new partial must not enter download phase');
      assert.equal(zeroObs.wasDownloading(), false);

      writeFileSync(zeroPartial, Buffer.alloc(1024, 5));
      zeroObs.poll(zeroProgress);
      assert.equal(zeroObs.wasDownloading(), true);
      assert.deepEqual(zeroEvents[0].metric, { bytes: 1024 });

      writeFileSync(zeroPartial, Buffer.alloc(0));
      zeroObs.poll(zeroProgress);
      assert.deepEqual(zeroEvents[1], { op: 'update', metric: { bytes: 0 } });

      zeroObs.stop();
      writeFileSync(zeroPartial, Buffer.alloc(8192, 6));
      zeroObs.poll(zeroProgress);
      assert.equal(zeroEvents.length, 2, 'stop() must suppress further poll callbacks');
      assert.equal(zeroObs.wasDownloading(), true, 'stop() must preserve wasDownloading() for timeout/exit hints');
    } finally {
      rmSync(zeroDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test(
  'startPlaygroundSession records observable bootstrap/import markers, truthful cache vs download, command-aware timeout hints, and abort cleanup',
  { skip: !HAS_NODE_MODULES && 'requires node_modules (parse5) to import runner.js' },
  async () => {
  const { startPlaygroundSession } = await import('../../src/playground/runner.js');
  const dir = createTempProject();
  const cacheDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-runner-cache-'));
  try {
    const config = loadConfig(dir);
    writeFileSync(path.join(cacheDir, '7.2.zip'), Buffer.alloc(8192, 9));

    // A. Cached run with observable bootstrap -> import -> health phase markers
    const cachedStream = createCapturingStream({ isTTY: true, columns: 80 });
    const cachedProgress = createProgress({
      stream: cachedStream,
      env: { LANG: 'en_US.UTF-8', NO_COLOR: '1' },
      setInterval: () => ({ unref() {} }),
      clearInterval: () => {},
    });

    let capturedIpcDir = null;
    const cachedSession = await startPlaygroundSession({
      config,
      mode: 'build',
      includeDrafts: false,
      progress: cachedProgress,
      cacheDir,
      playgroundCliPath: '/fake/wp-playground.js',
      pollIntervalMs: 10,
      verifyLoopback: async () => {},
      spawnImpl: (_bin, args) => {
        const ipcIdx = args.indexOf('/gutendocs-ipc');
        const ipcDir = args[ipcIdx - 1];
        capturedIpcDir = ipcDir;
        return createFakeChildProcess(() => {
          setTimeout(() => {
            writeFileSync(path.join(ipcDir, 'bootstrap-phase.json'), JSON.stringify({ phase: 'bootstrap' }));
          }, 5);
          setTimeout(() => {
            writeFileSync(path.join(ipcDir, 'bootstrap-phase.json'), JSON.stringify({ phase: 'import' }));
          }, 20);
          setTimeout(() => {
            writeFileSync(
              path.join(ipcDir, 'bootstrap-status.json'),
              JSON.stringify({
                ok: true,
                protocolVersion: 1,
                wordpressVersion: '7.2',
                theme: 'gutendocs',
                activatedPlugins: [],
                importedCount: 1,
                homePostId: 100001,
                keyToPostId: { 'pages/index': 100001 },
              }),
            );
          }, 35);
        });
      },
      fetchImpl: async (_url, init) => {
        const cfg = JSON.parse(readFileSync(path.join(capturedIpcDir, 'bridge-config.json'), 'utf8'));
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'cache-control': 'no-store' }),
          json: async () => ({
            ok: true,
            protocolVersion: 1,
            sessionId: cfg.sessionId,
            challenge: init?.headers?.['X-Gutendocs-Health-Challenge'] ?? cfg.healthChallenge,
            mode: cfg.mode,
            wordpressVersion: '7.2',
            theme: 'gutendocs',
            importedCount: 1,
          }),
        };
      },
    });
    await cachedSession.stop();

    const cachedIds = cachedProgress.getTimings().map((t) => `${t.parentId ?? 'stage'}:${t.id}`);
    assert.deepEqual(cachedIds, [
      'stage:prepare',
      'stage:resolve',
      'stage:wordpress',
      'wordpress:setup',
      'wordpress:cachedLaunch',
      'wordpress:bootstrap',
      'wordpress:import',
      'wordpress:health',
    ]);
    assert.match(cachedStream.plain(), /WordPress 7\.2 ready \(cached\)/);

    // B. Generic startup/bootstrap timeout gives concrete retry command (NO version-pinning advice, NO raw child stderr leak)
    await assert.rejects(
      () =>
        startPlaygroundSession({
          config,
          mode: 'build',
          cacheDir,
          retryCommand: 'gutendocs build',
          startupTimeoutMs: 40,
          pollIntervalMs: 10,
          playgroundCliPath: '/fake/wp-playground.js',
          verifyLoopback: async () => {},
          spawnImpl: () =>
            createFakeChildProcess((child) => {
              child.stderr.emit('data', Buffer.from('/home/alice/node_modules/@wp-playground/cli/internal.js: stack trace'));
            }),
        }),
      (err) => {
        assert.equal(err.stage, 'playground');
        assert.match(err.message, /Timed out waiting for WordPress 7\.2 to start/);
        assert.doesNotMatch(err.message, /node_modules|stack trace/);
        assert.equal(err.hint, 'Retry "gutendocs build".');
        assert.doesNotMatch(err.hint, /pin|wordpress/i);
        return true;
      },
    );

    // C. Observed download timeout DOES suggest "wordpress" setting in gutendocs.json with cached version fallback
    const emptyCacheDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-dl-timeout-'));
    try {
      writeFileSync(path.join(emptyCacheDir, '6.8.1.zip'), Buffer.alloc(1024, 1));
      const dlProgress = createProgress({
        stream: createCapturingStream({ isTTY: false }),
        env: { LANG: 'en_US.UTF-8' },
      });
      await assert.rejects(
        () =>
          startPlaygroundSession({
            config,
            mode: 'edit',
            progress: dlProgress,
            cacheDir: emptyCacheDir,
            retryCommand: 'gutendocs edit',
            startupTimeoutMs: 60,
            pollIntervalMs: 10,
            playgroundCliPath: '/fake/wp-playground.js',
            verifyLoopback: async () => {},
            spawnImpl: () =>
              createFakeChildProcess(() => {
                writeFileSync(path.join(emptyCacheDir, '7.2.zip.partial'), Buffer.alloc(4096, 5));
              }),
          }),
        (err) => {
          assert.match(err.message, /Timed out downloading WordPress 7\.2/);
          assert.match(err.hint, /gutendocs edit/);
          assert.match(err.hint, /or pin "wordpress": "6\.8\.1"/);
          assert.match(err.hint, /gutendocs\.json/);
          return true;
        },
      );
    } finally {
      rmSync(emptyCacheDir, { recursive: true, force: true });
    }

    // D. Abort signal kills fake child and cleans up ephemeral session directory cleanly
    const ac = new AbortController();
    let capturedChild = null;
    let capturedSessionDir = null;
    await assert.rejects(
      () =>
        startPlaygroundSession({
          config,
          mode: 'build',
          cacheDir,
          signal: ac.signal,
          startupTimeoutMs: 5000,
          pollIntervalMs: 10,
          playgroundCliPath: '/fake/wp-playground.js',
          verifyLoopback: async () => {},
          spawnImpl: (_bin, _args, opts) => {
            capturedSessionDir = opts.cwd;
            capturedChild = createFakeChildProcess(() => {
              setTimeout(() => ac.abort(), 15);
            });
            return capturedChild;
          },
        }),
      (err) => err.code === 'ABORT_ERR',
    );
    assert.ok(capturedChild.killed, 'Child process must be terminated on abort');
    assert.equal(existsSync(capturedSessionDir), false, 'Ephemeral session dir must be cleaned up on abort');

    // E. Download timeout when cacheDir ONLY contains the failed version must NEVER suggest pinning that failed version
    const sameVerCache = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-dl-same-ver-'));
    try {
      writeFileSync(path.join(sameVerCache, '7.2.zip'), Buffer.alloc(1024, 1));
      const sameVerProgress = createProgress({
        stream: createCapturingStream({ isTTY: false }),
        env: { LANG: 'en_US.UTF-8' },
      });
      await assert.rejects(
        () =>
          startPlaygroundSession({
            config,
            mode: 'build',
            progress: sameVerProgress,
            cacheDir: sameVerCache,
            retryCommand: 'gutendocs build',
            startupTimeoutMs: 60,
            pollIntervalMs: 10,
            playgroundCliPath: '/fake/wp-playground.js',
            verifyLoopback: async () => {},
            spawnImpl: () =>
              createFakeChildProcess(() => {
                writeFileSync(path.join(sameVerCache, '7.2.zip.partial'), Buffer.alloc(2048, 3));
              }),
          }),
        (err) => {
          assert.match(err.message, /Timed out downloading WordPress 7\.2/);
          assert.doesNotMatch(err.hint, /"wordpress": "7\.2"/);
          assert.match(err.hint, /"wordpress"/);
          assert.match(err.hint, /gutendocs\.json/);
          return true;
        },
      );
    } finally {
      rmSync(sameVerCache, { recursive: true, force: true });
    }

    // F. Early child exit while downloading vs while starting without download
    const exitDlCache = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-dl-early-exit-'));
    try {
      const exitDlProgress = createProgress({
        stream: createCapturingStream({ isTTY: false }),
        env: { LANG: 'en_US.UTF-8' },
      });
      await assert.rejects(
        () =>
          startPlaygroundSession({
            config,
            mode: 'build',
            progress: exitDlProgress,
            cacheDir: exitDlCache,
            retryCommand: 'gutendocs build',
            startupTimeoutMs: 5000,
            pollIntervalMs: 10,
            playgroundCliPath: '/fake/wp-playground.js',
            verifyLoopback: async () => {},
            spawnImpl: () =>
              createFakeChildProcess((proc) => {
                writeFileSync(path.join(exitDlCache, '7.2.zip.partial'), Buffer.alloc(4096, 4));
                setTimeout(() => {
                  proc.exitCode = 1;
                  proc.emit('exit', 1, null);
                }, 25);
              }),
          }),
        (err) => {
          assert.match(err.message, /download was interrupted/);
          assert.match(err.hint, /gutendocs build/);
          assert.match(err.hint, /"wordpress"/);
          assert.match(err.hint, /gutendocs\.json/);
          return true;
        },
      );
    } finally {
      rmSync(exitDlCache, { recursive: true, force: true });
    }

    await assert.rejects(
      () =>
        startPlaygroundSession({
          config,
          mode: 'build',
          cacheDir,
          retryCommand: 'gutendocs build',
          startupTimeoutMs: 5000,
          pollIntervalMs: 10,
          playgroundCliPath: '/fake/wp-playground.js',
          verifyLoopback: async () => {},
          spawnImpl: () =>
            createFakeChildProcess((proc) => {
              setTimeout(() => {
                proc.exitCode = 2;
                proc.emit('exit', 2, null);
              }, 10);
            }),
        }),
      (err) => {
        assert.match(err.message, /exited unexpectedly during startup/);
        assert.equal(err.hint, 'Retry "gutendocs build".');
        return true;
      },
    );

    // G. Programmatic startPlaygroundSession without progress writes zero bytes to process.stderr
    const silentRunner = await captureProcessStderr(async () => {
      let silentIpcDir = null;
      const s = await startPlaygroundSession({
        config,
        mode: 'build',
        cacheDir,
        playgroundCliPath: '/fake/wp-playground.js',
        pollIntervalMs: 10,
        verifyLoopback: async () => {},
        spawnImpl: (_bin, args) => {
          const ipcIdx = args.indexOf('/gutendocs-ipc');
          const ipcDir = args[ipcIdx - 1];
          silentIpcDir = ipcDir;
          return createFakeChildProcess(() => {
            setTimeout(() => {
              writeFileSync(
                path.join(ipcDir, 'bootstrap-status.json'),
                JSON.stringify({
                  ok: true,
                  protocolVersion: 1,
                  wordpressVersion: '7.2',
                  theme: 'gutendocs',
                  activatedPlugins: [],
                  importedCount: 1,
                  homePostId: 100001,
                  keyToPostId: { 'pages/index': 100001 },
                }),
              );
            }, 5);
          });
        },
        fetchImpl: async (_url, init) => {
          const cfg = JSON.parse(readFileSync(path.join(silentIpcDir, 'bridge-config.json'), 'utf8'));
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'cache-control': 'no-store' }),
            json: async () => ({
              ok: true,
              protocolVersion: 1,
              sessionId: cfg.sessionId,
              challenge: init?.headers?.['X-Gutendocs-Health-Challenge'] ?? cfg.healthChallenge,
              mode: cfg.mode,
              wordpressVersion: '7.2',
              theme: 'gutendocs',
              importedCount: 1,
            }),
          };
        },
      });
      await s.stop();
      return s;
    });
    assert.equal(silentRunner.stderr, '', 'programmatic startPlaygroundSession must stay silent on stderr');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('runCli wires build, edit, deploy, quiet, signals (130/143), warnings, and stdout compatibility', async () => {
  const dir = createTempProject();
  try {
    // 1. Interactive standalone build: heading, stages, warning during live stage, stdout summary, Next hint
    const buildOut = createCapturingStream();
    const buildErr = createCapturingStream({ isTTY: true, columns: 80 });
    const buildCode = await runCli(['build', '--include-drafts'], {
      cwd: dir,
      stdout: buildOut,
      stderr: buildErr,
      env: { LANG: 'en_US.UTF-8', NO_COLOR: '1' },
      buildHandler: async ({ progress, stdout }) => {
        progress.done(); // closes check
        progress.start('render', 'Rendering pages', { current: 0, total: 2 });
        progress.warn('Warning: docs/pages/index.md:1:1: [alias-link] Use canonical.');
        progress.update({ current: 2, total: 2 });
        progress.done();
        stdout.write('Built 2 pages, 0 assets, indexed 2 pages -> dist/ (preview: includes drafts)\n');
      },
    });
    assert.equal(buildCode, 0);
    assert.equal(
      buildOut.toString(),
      'Built 2 pages, 0 assets, indexed 2 pages -> dist/ (preview: includes drafts)\n',
    );
    assert.match(buildErr.plain(), /==> Building My Docs \(including drafts\)/);
    assert.match(buildErr.plain(), /Warning: docs\/pages\/index\.md:1:1: \[alias-link\] Use canonical\./);
    assert.match(buildErr.plain(), /    Next: gutendocs preview\n$/);

    // 2. Quiet mode (`-q`) suppresses progress chrome, preserves warnings + stdout summary
    const quietOut = createCapturingStream();
    const quietErr = createCapturingStream({ isTTY: true, columns: 80 });
    const quietCode = await runCli(['build', '-q'], {
      cwd: dir,
      stdout: quietOut,
      stderr: quietErr,
      env: { LANG: 'en_US.UTF-8' },
      buildHandler: async ({ progress, stdout }) => {
        progress.warn('Warning: Keep me in quiet mode');
        progress.done();
        stdout.write('Built 1 page, 0 assets, indexed 1 page -> dist/\n');
      },
    });
    assert.equal(quietCode, 0);
    assert.equal(quietErr.toString(), 'Warning: Keep me in quiet mode\n');
    assert.equal(quietOut.toString(), 'Built 1 page, 0 assets, indexed 1 page -> dist/\n');

    // 3. Edit command finishes progress before stdout ready lines, suppresses Next hint, and hands off signals cleanly
    const editOut = createCapturingStream();
    const editErr = createCapturingStream({ isTTY: true, columns: 80 });
    const fakeSignals = new EventEmitter();
    const editCode = await runCli(['edit', '--no-open'], {
      cwd: dir,
      stdout: editOut,
      stderr: editErr,
      env: { LANG: 'en_US.UTF-8', NO_COLOR: '1' },
      signalTarget: fakeSignals,
      editDeps: {
        waitForSignal: false,
        startSession: async ({ progress }) => {
          assert.equal(fakeSignals.listenerCount('SIGINT'), 1, 'runCli should own startup SIGINT');
          progress.done(); // ends check
          progress.start('wordpress', 'Starting WordPress 7.2');
          progress.done('WordPress 7.2 ready (cached)');
          return {
            mode: 'edit',
            wordpressVersion: '7.2',
            importedCount: 1,
            stop: async () => {},
          };
        },
        startGateway: async () => ({
          issueLaunchLinks: () => ({
            localUrl: 'http://127.0.0.1:4321/_gutendocs/launch#tok',
            networkUrl: null,
            browserUrl: 'http://127.0.0.1:4321/_gutendocs/launch#tok',
          }),
          stop: async () => {},
        }),
      },
    });
    assert.equal(editCode, 0);
    assert.equal(fakeSignals.listenerCount('SIGINT'), 0, 'startup signal listener must be removed on ready');
    assert.equal(fakeSignals.listenerCount('SIGTERM'), 0);
    assert.match(editErr.plain(), /==> Starting editor for My Docs/);
    assert.match(editErr.plain(), /Starting editor gateway/);
    assert.doesNotMatch(editErr.plain(), /Next: gutendocs preview/);
    assert.match(editOut.toString(), /^Gutendocs edit ready \(WordPress 7\.2, 1 docs\)\n/);

    // 4. Deploy implicit build bypasses standalone heading & Next hint; dry-run keeps prefix first
    const deployOut = createCapturingStream();
    const deployErr = createCapturingStream({ isTTY: true, columns: 48 });
    const deployCode = await runCli(['deploy', 'staging', '--dry-run'], {
      cwd: dir,
      stdout: deployOut,
      stderr: deployErr,
      env: { LANG: 'en_US.UTF-8', NO_COLOR: '1' },
      deployHandler: async ({ progress, target, dryRun, stdout }) => {
        progress.done(); // ends target
        // Simulate implicit build reusing the SAME reporter
        progress.start('render', 'Rendering pages', { current: 1, total: 1 });
        progress.done();
        progress.start('dryRun', `Reviewing changes for ${target}`);
        progress.interrupt(() => stdout.write('[dry-run] + index.html\n'));
        progress.done();
        assert.equal(dryRun, true);
        stdout.write('Dry-run deploy target "staging" (folder): 1 files\n');
      },
    });
    assert.equal(deployCode, 0);
    assert.match(deployErr.plain(), /^==> Dry-run deploy My Docs to staging\n/);
    assert.doesNotMatch(deployErr.plain(), /==> Building/);
    assert.doesNotMatch(deployErr.plain(), /Next: gutendocs preview/);
    assert.match(deployOut.toString(), /\[dry-run\] \+ index\.html/);
    assert.match(deployOut.toString(), /Dry-run deploy target "staging"/);

    // 5. SIGINT and SIGTERM cancel synchronously, erase live line, clean up listeners, and return 130 / 143
    for (const [sigName, expectedCode] of [
      ['SIGINT', 130],
      ['SIGTERM', 143],
    ]) {
      const sigTarget = new EventEmitter();
      const sigErr = createCapturingStream({ isTTY: true, columns: 80 });
      let sawAbort = false;
      let syncLineErased = false;
      let syncListenersCleared = false;
      let chunksAfterFirstSignal = -1;
      let chunksAfterSecondSignal = -1;
      const code = await runCli(['build'], {
        cwd: dir,
        stdout: createCapturingStream(),
        stderr: sigErr,
        env: { LANG: 'en_US.UTF-8', NO_COLOR: '1' },
        signalTarget: sigTarget,
        buildHandler: async ({ signal }) => {
          await new Promise((resolve) => {
            signal.addEventListener('abort', () => {
              sawAbort = true;
              // Assert synchronously inside abort handler while async command is still pending
              syncLineErased = sigErr.chunks[sigErr.chunks.length - 1] === '\r\x1b[2K';
              syncListenersCleared =
                sigTarget.listenerCount('SIGINT') === 0 && sigTarget.listenerCount('SIGTERM') === 0;
              chunksAfterFirstSignal = sigErr.chunks.length;
              // Repeated signal during teardown must be a no-op
              sigTarget.emit(sigName);
              chunksAfterSecondSignal = sigErr.chunks.length;
              resolve();
            });
            queueMicrotask(() => sigTarget.emit(sigName));
          });
          throw Object.assign(new Error('Aborted'), { code: 'ABORT_ERR' });
        },
      });
      assert.equal(code, expectedCode, `Expected ${sigName} exit code ${expectedCode}`);
      assert.equal(sawAbort, true);
      assert.equal(syncLineErased, true, `${sigName} must erase live line synchronously on abort`);
      assert.equal(syncListenersCleared, true, `${sigName} must detach listeners synchronously on abort`);
      assert.equal(chunksAfterSecondSignal, chunksAfterFirstSignal, `Repeated ${sigName} must be a no-op`);
      assert.equal(sigTarget.listenerCount('SIGINT'), 0);
      assert.equal(sigTarget.listenerCount('SIGTERM'), 0);
      assert.ok(sigErr.chunks[sigErr.chunks.length - 1] === '\r\x1b[2K', 'Live line must be erased on signal');
      assert.doesNotMatch(sigErr.plain(), /Error \[/, 'Signal cancellation must not print error block');
    }

    // 5b. Non-TTY SIGINT exits 130 with zero ANSI escapes or error blocks
    const nonTtySigTarget = new EventEmitter();
    const nonTtySigErr = createCapturingStream({ isTTY: false, columns: 80 });
    const nonTtyCode = await runCli(['build'], {
      cwd: dir,
      stdout: createCapturingStream(),
      stderr: nonTtySigErr,
      env: { LANG: 'en_US.UTF-8' },
      signalTarget: nonTtySigTarget,
      buildHandler: async ({ signal }) => {
        await new Promise((resolve) => {
          signal.addEventListener('abort', resolve, { once: true });
          queueMicrotask(() => nonTtySigTarget.emit('SIGINT'));
        });
        throw Object.assign(new Error('Aborted'), { code: 'ABORT_ERR' });
      },
    });
    assert.equal(nonTtyCode, 130);
    assert.doesNotMatch(nonTtySigErr.toString(), /\x1b|\r|Error \[/);
    // 6. Quick commands stay quiet on stderr with zero progress chrome
    const initTmp = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-quick-init-'));
    try {
      const initErr = createCapturingStream({ isTTY: true, columns: 80 });
      const initCode = await runCli(['init', 'site'], {
        cwd: initTmp,
        stdout: createCapturingStream(),
        stderr: initErr,
        env: { LANG: 'en_US.UTF-8' },
      });
      assert.equal(initCode, 0);
      assert.equal(initErr.toString(), '');
    } finally {
      rmSync(initTmp, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('edit cleans up session and gateway without double stop on abort, gateway failure, launch link failure, and ready-state handoff', async () => {
  const dir = createTempProject();
  try {
    // Case A: Abort right as startSession resolves -> session.stop() once, startGateway not called, exit 130
    {
      const sigTarget = new EventEmitter();
      const errStream = createCapturingStream({ isTTY: true, columns: 80 });
      let sessionStops = 0;
      let gatewayCalls = 0;
      const code = await runCli(['edit', '--no-open'], {
        cwd: dir,
        stdout: createCapturingStream(),
        stderr: errStream,
        env: { LANG: 'en_US.UTF-8', NO_COLOR: '1' },
        signalTarget: sigTarget,
        editDeps: {
          waitForSignal: false,
          startSession: async () => {
            sigTarget.emit('SIGINT');
            return {
              mode: 'edit',
              wordpressVersion: '7.2',
              importedCount: 1,
              stop: async () => {
                sessionStops += 1;
              },
            };
          },
          startGateway: async () => {
            gatewayCalls += 1;
            throw new Error('should not be called');
          },
        },
      });
      assert.equal(code, 130);
      assert.equal(sessionStops, 1);
      assert.equal(gatewayCalls, 0);
      assert.equal(sigTarget.listenerCount('SIGINT'), 0);
      assert.equal(sigTarget.listenerCount('SIGTERM'), 0);
      assert.doesNotMatch(errStream.plain(), /Error \[/);
    }

    // Case B: startGateway rejects -> session.stop() once, gateway marked failed, hint printed, exit 1
    {
      const errStream = createCapturingStream({ isTTY: true, columns: 80 });
      let sessionStops = 0;
      const code = await runCli(['edit', '--no-open'], {
        cwd: dir,
        stdout: createCapturingStream(),
        stderr: errStream,
        env: { LANG: 'en_US.UTF-8', NO_COLOR: '1' },
        signalTarget: new EventEmitter(),
        editDeps: {
          waitForSignal: false,
          startSession: async () => ({
            mode: 'edit',
            wordpressVersion: '7.2',
            importedCount: 1,
            stop: async () => {
              sessionStops += 1;
            },
          }),
          startGateway: async () => {
            const err = new Error('Port 4321 is already in use.');
            err.stage = 'gateway';
            err.hint = 'Choose another port.';
            throw err;
          },
        },
      });
      assert.equal(code, 1);
      assert.equal(sessionStops, 1);
      assert.match(errStream.plain(), /✗ Starting editor gateway/);
      assert.match(errStream.plain(), /Error \[gateway\]: Port 4321 is already in use\./);
      assert.match(errStream.plain(), /Fix: Choose another port\./);
    }

    // Case C: Abort right as startGateway resolves -> gateway.stop() before session.stop(), once each, exit 143
    {
      const sigTarget = new EventEmitter();
      const errStream = createCapturingStream({ isTTY: true, columns: 80 });
      const stopOrder = [];
      const code = await runCli(['edit', '--no-open'], {
        cwd: dir,
        stdout: createCapturingStream(),
        stderr: errStream,
        env: { LANG: 'en_US.UTF-8', NO_COLOR: '1' },
        signalTarget: sigTarget,
        editDeps: {
          waitForSignal: false,
          startSession: async () => ({
            mode: 'edit',
            wordpressVersion: '7.2',
            importedCount: 1,
            stop: async () => {
              stopOrder.push('session.stop');
            },
          }),
          startGateway: async () => {
            sigTarget.emit('SIGTERM');
            return {
              issueLaunchLinks: () => ({ localUrl: 'http://127.0.0.1:4321/_gutendocs/launch#tok' }),
              stop: async () => {
                stopOrder.push('gateway.stop');
              },
            };
          },
        },
      });
      assert.equal(code, 143);
      assert.deepEqual(stopOrder, ['gateway.stop', 'session.stop']);
      assert.equal(sigTarget.listenerCount('SIGINT'), 0);
      assert.equal(sigTarget.listenerCount('SIGTERM'), 0);
      assert.doesNotMatch(errStream.plain(), /Error \[/);
    }

    // Case D: gateway.issueLaunchLinks() throws -> gateway.stop() before session.stop(), once each, exit 1
    {
      const errStream = createCapturingStream({ isTTY: true, columns: 80 });
      const stopOrder = [];
      const code = await runCli(['edit', '--no-open'], {
        cwd: dir,
        stdout: createCapturingStream(),
        stderr: errStream,
        env: { LANG: 'en_US.UTF-8', NO_COLOR: '1' },
        signalTarget: new EventEmitter(),
        editDeps: {
          waitForSignal: false,
          startSession: async () => ({
            mode: 'edit',
            wordpressVersion: '7.2',
            importedCount: 1,
            stop: async () => {
              stopOrder.push('session.stop');
            },
          }),
          startGateway: async () => ({
            issueLaunchLinks: () => {
              const err = new Error('Could not issue launch links.');
              err.stage = 'gateway';
              err.hint = 'Restart "gutendocs edit".';
              throw err;
            },
            stop: async () => {
              stopOrder.push('gateway.stop');
            },
          }),
        },
      });
      assert.equal(code, 1);
      assert.deepEqual(stopOrder, ['gateway.stop', 'session.stop']);
      assert.match(errStream.plain(), /✗ Starting editor gateway/);
      assert.match(errStream.plain(), /Error \[gateway\]: Could not issue launch links\./);
      assert.match(errStream.plain(), /Fix: Restart "gutendocs edit"\./);
    }

    // Case E: Ready-state handoff order & waitForSignal: true exits cleanly via session.exitPromise
    {
      const procSigintBefore = process.listenerCount('SIGINT');
      const procSigtermBefore = process.listenerCount('SIGTERM');
      const sigTarget = new EventEmitter();
      const errStream = createCapturingStream({ isTTY: false });
      const events = [];
      const stopOrder = [];
      let resolveExit;
      const exitPromise = new Promise((resolve) => {
        resolveExit = resolve;
      });
      let startupListenersAtStdout = -1;
      const outStream = {
        write(chunk) {
          const text = String(chunk);
          if (startupListenersAtStdout === -1) {
            startupListenersAtStdout = sigTarget.listenerCount('SIGINT') + sigTarget.listenerCount('SIGTERM');
            // Emitting SIGINT on startup target after ready must NOT flip exit code to 130
            sigTarget.emit('SIGINT');
            setImmediate(() => resolveExit());
          }
          events.push({ stream: 'stdout', text });
          return true;
        },
      };
      const origErrWrite = errStream.write.bind(errStream);
      errStream.write = (chunk) => {
        events.push({ stream: 'stderr', text: String(chunk) });
        return origErrWrite(chunk);
      };

      const code = await runCli(['edit', '--no-open'], {
        cwd: dir,
        stdout: outStream,
        stderr: errStream,
        env: { LANG: 'en_US.UTF-8' },
        signalTarget: sigTarget,
        editDeps: {
          waitForSignal: true,
          startSession: async ({ progress }) => {
            progress.done();
            progress.start('wordpress', 'Starting WordPress 7.2');
            progress.done('WordPress 7.2 ready (cached)');
            return {
              mode: 'edit',
              wordpressVersion: '7.2',
              importedCount: 1,
              exitPromise,
              stop: async () => {
                stopOrder.push('session.stop');
              },
            };
          },
          startGateway: async () => ({
            issueLaunchLinks: () => ({
              localUrl: 'http://127.0.0.1:4321/_gutendocs/launch#tok_local',
              networkUrl: 'http://dev-1:4321/_gutendocs/launch#tok_net',
              browserUrl: 'http://127.0.0.1:4321/_gutendocs/launch#tok_browser',
            }),
            stop: async () => {
              stopOrder.push('gateway.stop');
            },
          }),
        },
      });

      assert.equal(code, 0);
      assert.equal(startupListenersAtStdout, 0, 'startup signal listeners must be detached before ready stdout');
      assert.deepEqual(stopOrder, ['gateway.stop', 'session.stop']);
      assert.equal(process.listenerCount('SIGINT'), procSigintBefore);
      assert.equal(process.listenerCount('SIGTERM'), procSigtermBefore);

      const lastStderrIdx = events.findLastIndex((e) => e.stream === 'stderr');
      const firstStdoutIdx = events.findIndex((e) => e.stream === 'stdout');
      assert.ok(lastStderrIdx >= 0 && firstStdoutIdx > lastStderrIdx, 'all progress output must finish before stdout ready URLs');
      const combinedStdout = events
        .filter((e) => e.stream === 'stdout')
        .map((e) => e.text)
        .join('');
      assert.match(combinedStdout, /^Gutendocs edit ready \(WordPress 7\.2, 1 docs\)\n/);
      assert.match(combinedStdout, /Local:\s+http:\/\/127\.0\.0\.1:4321/);
      assert.match(combinedStdout, /Network:\s+http:\/\/dev-1:4321/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy propagates implicit build stage, path, and hint, shares one reporter, omits build stages on --skip-build, and reports missing targets', async () => {
  // 1. Direct offline verification of toDeployError metadata preservation and secret redaction
  const wrapped = toDeployError(
    Object.assign(
      new Error('Timed out with https://alice:s3cr3tPass@host.example/repo'),
      {
        stage: 'playground',
        path: '/tmp/my-docs/docs/pages/index.md',
        hint: 'Retry "gutendocs deploy staging".',
      },
    ),
    {
      code: 'BUILD_FAILED',
      stage: 'playground',
      target: 'staging',
      plugin: 'folder',
      path: '/tmp/my-docs/docs/pages/index.md',
      hint: 'Retry "gutendocs deploy staging".',
    },
  );
  assert.equal(wrapped.stage, 'playground');
  assert.equal(wrapped.path, '/tmp/my-docs/docs/pages/index.md');
  assert.equal(wrapped.hint, 'Retry "gutendocs deploy staging".');
  assert.doesNotMatch(wrapped.message, /s3cr3tPass/);
  assert.match(wrapped.message, /https:\/\/alice:\[REDACTED\]@host\.example\/repo/);

  const dir = createTempProject();
  try {
    // 2. Implicit build error propagation through runCli -> runDeployCommand -> runBuildCommand (shared reporter)
    const failErr = createCapturingStream({ isTTY: true, columns: 80 });
    const failCode = await runCli(['deploy', 'staging'], {
      cwd: dir,
      stdout: createCapturingStream(),
      stderr: failErr,
      env: { LANG: 'en_US.UTF-8', NO_COLOR: '1' },
      deployHandler: async ({ config, stdout, stderr, progress, signal }) => {
        progress.done(); // ends target
        await runBuildCommand({
          args: [],
          cwd: dir,
          config,
          stdout,
          stderr,
          progress,
          signal,
          emitHeading: false,
          retryCommand: 'gutendocs deploy staging',
          buildHandler: async ({ retryCommand }) => {
            const err = new Error('Timed out waiting for WordPress 7.2 to start (30s).');
            err.stage = 'playground';
            err.path = path.join(dir, 'docs', 'pages', 'index.md');
            err.hint = `Retry "${retryCommand}".`;
            throw err;
          },
        });
      },
    });
    assert.equal(failCode, 1);
    const failPlain = failErr.plain();
    assert.match(failPlain, /^==> Deploying My Docs to staging\n/);
    assert.doesNotMatch(failPlain, /==> Building/);
    assert.doesNotMatch(failPlain, /Next: gutendocs preview/);
    assert.match(failPlain, /✗ Checking project and content/);
    assert.match(failPlain, /Error \[playground\] \(path=docs\/pages\/index\.md\): Timed out waiting for WordPress 7\.2 to start \(30s\)\./);
    assert.match(failPlain, /Fix: Retry "gutendocs deploy staging"\./);

    // 3. --skip-build omits build stages and prints no Next hint
    const skipErr = createCapturingStream({ isTTY: false });
    const observedStages = [];
    const skipCode = await runCli(['deploy', 'staging', '--skip-build'], {
      cwd: dir,
      stdout: createCapturingStream(),
      stderr: skipErr,
      env: { LANG: 'en_US.UTF-8' },
      deployHandler: async ({ skipBuild, progress }) => {
        assert.equal(skipBuild, true);
        progress.done(); // ends target
        progress.start('verify', 'Verifying build manifest');
        progress.done();
        progress.start('plan', 'Planning deployment');
        progress.done();
        progress.start('transfer', 'Transferring files to staging');
        progress.done();
        observedStages.push(...progress.getTimings().map((t) => t.id));
      },
    });
    assert.equal(skipCode, 0);
    assert.deepEqual(observedStages, ['target', 'verify', 'plan', 'transfer']);
    assert.match(skipErr.toString(), /^==> Deploying My Docs to staging\n/);
    assert.doesNotMatch(skipErr.toString(), /Rendering|Starting WordPress|Next: gutendocs preview/);

    // 4. Missing target fails in target stage with available targets hint
    const missingErr = createCapturingStream({ isTTY: true, columns: 80 });
    const missingCode = await runCli(['deploy', 'nonexistent'], {
      cwd: dir,
      stdout: createCapturingStream(),
      stderr: missingErr,
      env: { LANG: 'en_US.UTF-8', NO_COLOR: '1' },
    });
    assert.equal(missingCode, 1);
    const missingPlain = missingErr.plain();
    assert.match(missingPlain, /^==> Deploying My Docs to nonexistent\n/);
    assert.match(missingPlain, /✗ Validating target/);
    assert.match(missingPlain, /Error \[deploy\] \(target=nonexistent, path=gutendocs\.json\):/);
    assert.match(missingPlain, /Fix: Available targets: default, staging\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'deploy() propagates implicit build error metadata, omits build stages on --skip-build, skips transfer callbacks on --dry-run, and stays silent without progress',
  { skip: !HAS_DEPLOY_DEPS && 'requires node_modules (parse5/ssh2) to import src/deploy/index.js' },
  async () => {
    const { createBuildManifest, deploy } = await import('../../src/deploy/index.js');
    const work = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-deploy-prog-'));
    try {
      const projectRoot = path.join(work, 'project');
      const outputDir = path.join(projectRoot, 'dist');
      const destDir = path.join(work, 'staging');
      const dryDest = path.join(work, 'dry-staging');
      mkdirSync(path.join(projectRoot, 'docs', 'pages'), { recursive: true });
      mkdirSync(outputDir, { recursive: true });
      writeFileSync(path.join(outputDir, 'index.html'), '<h1>Home</h1>', 'utf8');
      writeFileSync(
        path.join(projectRoot, 'gutendocs.json'),
        JSON.stringify(
          {
            version: 1,
            title: 'Deploy Test',
            deploy: {
              staging: { plugin: 'folder', options: { path: '../staging' } },
              dry: { plugin: 'folder', options: { path: '../dry-staging' } },
            },
          },
          null,
          2,
        ),
        'utf8',
      );
      await createBuildManifest({ projectRoot, outputDir, wordpressVersion: '7.2', preview: false });
      const config = loadConfig(projectRoot);

      // 1. Implicit build error propagation preserves stage, path, and hint
      const buildErrPath = path.join(projectRoot, 'docs', 'pages', 'index.md');
      await assert.rejects(
        () =>
          deploy({
            projectRoot,
            config,
            paths: config.paths,
            target: 'staging',
            skipBuild: false,
            build: async () => {
              const err = new Error('Timed out waiting for WordPress 7.2 to start (30s).');
              err.stage = 'playground';
              err.path = buildErrPath;
              err.hint = 'Retry "gutendocs deploy staging".';
              throw err;
            },
          }),
        (err) =>
          err.stage === 'playground' &&
          err.path === buildErrPath &&
          err.hint === 'Retry "gutendocs deploy staging".',
      );

      // 2. --skip-build omits all build stages and reports real transfer counts
      const liveStream = createCapturingStream({ isTTY: false });
      const liveProgress = createProgress({ stream: liveStream, env: { LANG: 'en_US.UTF-8' } });
      const liveSummary = await deploy({
        projectRoot,
        config,
        paths: config.paths,
        target: 'staging',
        skipBuild: true,
        progress: liveProgress,
      });
      assert.equal(liveSummary.buildExecuted, false);
      assert.deepEqual(
        liveProgress.getTimings().map((t) => t.id),
        ['target', 'verify', 'plan', 'transfer'],
      );
      assert.equal(existsSync(path.join(destDir, 'index.html')), true);

      // 3. --dry-run --skip-build emits dryRun stage with zero destination writes and no transfer updates
      const dryLogs = [];
      const dryProgressEvents = [];
      const dryProgress = {
        start: (id) => dryProgressEvents.push({ op: 'start', id }),
        update: (m) => dryProgressEvents.push({ op: 'update', m }),
        done: () => dryProgressEvents.push({ op: 'done' }),
        interrupt: (fn) => fn(),
      };
      await deploy({
        projectRoot,
        config,
        paths: config.paths,
        target: 'dry',
        dryRun: true,
        skipBuild: true,
        progress: dryProgress,
        log: (msg) => dryLogs.push(msg),
      });
      assert.equal(existsSync(dryDest), false);
      assert.deepEqual(
        dryProgressEvents.filter((e) => e.op === 'start').map((e) => e.id),
        ['target', 'verify', 'plan', 'dryRun'],
      );
      assert.equal(
        dryProgressEvents.filter((e) => e.op === 'update').length,
        0,
        'dry-run must never emit transfer progress updates',
      );
      assert.ok(dryLogs.some((l) => l.includes('[dry-run]')));

      // 4. Programmatic deploy() without progress stays silent on process.stderr
      const silentDeploy = await captureProcessStderr(() =>
        deploy({
          projectRoot,
          config,
          paths: config.paths,
          target: 'staging',
          skipBuild: true,
        }),
      );
      assert.equal(silentDeploy.stderr, '', 'programmatic deploy() must be silent on stderr');
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  },
);

test(
  'runBuild() stays silent on stderr without progress and emits full stage sequence with progress',
  { skip: !HAS_BUILD_DEPS && 'requires node_modules (parse5/sharp/pagefind) to import src/build/index.js' },
  async () => {
    const { runBuild } = await import('../../src/build/index.js');
    const dir = createTempProject();
    try {
      const config = loadConfig(dir);
      const mockStartSession = async () => ({
        mode: 'build',
        loginSecret: null,
        playgroundOrigin: 'http://127.0.0.1:43210',
        wordpressVersion: '7.2',
        warnings: ['Warning: sample build warning'],
        stop: async () => {},
      });
      const mockFetch = async () => ({
        status: 200,
        headers: { get: () => null },
        text: async () =>
          '<!doctype html><html><head><title>Home</title></head><body><main><h1>Home</h1><p>Hello Gutendocs.</p></main></body></html>',
      });

      // Without progress: zero progress chrome on errBuf or process.stderr; only warnings reach errBuf
      const errBuf = createCapturingStream({ isTTY: false });
      const silentBuild = await captureProcessStderr(() =>
        runBuild({
          config,
          stdout: createCapturingStream(),
          stderr: errBuf,
          startSession: mockStartSession,
          fetchImpl: mockFetch,
        }),
      );
      assert.equal(silentBuild.stderr, '', 'programmatic runBuild() must write zero bytes to process.stderr');
      assert.equal(errBuf.toString(), 'Warning: sample build warning\n');

      // With progress: full stage sequence and warnings routed through progress.warn
      const progErr = createCapturingStream({ isTTY: false });
      const progress = createProgress({ stream: progErr, env: { LANG: 'en_US.UTF-8' } });
      await runBuild({
        config,
        stdout: createCapturingStream(),
        stderr: createCapturingStream(),
        progress,
        startSession: mockStartSession,
        fetchImpl: mockFetch,
      });
      assert.deepEqual(
        progress.getTimings().map((t) => t.id),
        ['check', 'render', 'assets', 'stage', 'shutdown', 'discovery', 'index', 'output'],
      );
      assert.match(progErr.toString(), /Warning: sample build warning/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'folder adapter reports real completed-file progress counts on transfer and zero progress callbacks on dry-run',
  { skip: !HAS_NODE_MODULES && 'requires node_modules (parse5) via manifest.js' },
  async () => {
  const { default: folderAdapter } = await import('../../src/deploy/adapters/folder.js');
  const work = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-folder-prog-'));
  try {
    const projectRoot = path.join(work, 'project');
    const outputDir = path.join(projectRoot, 'dist');
    const destDir = path.join(work, 'published');
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(path.join(outputDir, 'index.html'), '<h1>Home</h1>', 'utf8');
    writeFileSync(path.join(outputDir, 'about.html'), '<h1>About</h1>', 'utf8');

    const { createHash } = await import('node:crypto');
    const fileEntry = (name) => {
      const content = readFileSync(path.join(outputDir, name));
      return {
        path: name,
        size: content.length,
        sha256: createHash('sha256').update(content).digest('hex'),
      };
    };
    const files = [fileEntry('index.html'), fileEntry('about.html')];

    // Dry-run: never implies files were sent and never triggers transfer progress updates
    const dryProgress = [];
    const dryLogs = [];
    const dryRes = await folderAdapter.deploy({
      root: outputDir,
      files,
      options: { path: destDir },
      dryRun: true,
      log: (m) => dryLogs.push(m),
      projectRoot,
      target: 'default',
      onProgress: (m) => dryProgress.push(m),
    });
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryProgress.length, 0);
    assert.equal(existsSync(destDir), false);
    assert.ok(dryLogs.some((l) => l.includes('[dry-run] + index.html')));

    // Live transfer: reports real completed operations 0/2 -> 1/2 -> 2/2
    const liveProgress = [];
    const liveRes = await folderAdapter.deploy({
      root: outputDir,
      files,
      options: { path: destDir },
      dryRun: false,
      log: () => {},
      projectRoot,
      target: 'default',
      onProgress: (m) => liveProgress.push(m),
    });
    assert.equal(liveRes.added.length, 2);
    assert.deepEqual(liveProgress, [
      { current: 0, total: 2 },
      { current: 1, total: 2 },
      { current: 2, total: 2 },
    ]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('formatCliError redacts gateway and deploy secrets and private paths across every field without importing gateway', () => {
  const projectRoot = '/tmp/my-docs-project';
  const env = { DEPLOY_SECRET_TOKEN: 'envSecretVal999' };

  const privateErr = new Error(
    'Failed http://127.0.0.1:4321/_gutendocs/launch#abcdefghijklmnopqrstuvwxyz123456 with gutendocs_gateway_session=supersecretcookie and https://alice:s3cr3tPass@host.example/repo?token=querySecret456 at /tmp/gutendocs-run-1/file.js and /tmp/my-docs-project/node_modules/@wp-playground/cli/index.js using envSecretVal999',
  );
  privateErr.stage = 'playground\x1b[31m\nfake';
  privateErr.target = 'https://bob:targetPass@host.example/site';
  privateErr.key = 'pages/index?token=keySecret789';
  privateErr.path = '/home/alice/.ssh/id_ed25519';
  privateErr.hint =
    'Check http://127.0.0.1:4321/_gutendocs/launch#hintLaunchToken1234567890 and https://carol:hintPass@host.example/repo?token=hintQuerySecret with envSecretVal999 and /home/alice/.ssh/id_rsa\x1b[0m';

  const formatted = formatCliError(privateErr, { env, projectRoot });
  for (const leaked of [
    'abcdefghijklmnopqrstuvwxyz123456',
    'supersecretcookie',
    's3cr3tPass',
    'querySecret456',
    'targetPass',
    'keySecret789',
    'hintLaunchToken1234567890',
    'hintPass',
    'hintQuerySecret',
    'envSecretVal999',
    'gutendocs-run-1',
    '/home/alice/.ssh/id_ed25519',
    '/home/alice/.ssh/id_rsa',
    'node_modules/@wp-playground/cli',
    '\x1b',
  ]) {
    assert.ok(!formatted.includes(leaked), `formatCliError leaked "${leaked}" in:\n${formatted}`);
  }
  assert.match(formatted, /^Error \[playground fake\] \(/);
  assert.match(formatted, /target=https:\/\/bob:\[REDACTED\]@host\.example\/site/);
  assert.match(formatted, /key=pages\/index\?token=\[REDACTED\]/);
  assert.match(formatted, /path=<ssh>/);
  assert.match(formatted, /<temp>/);
  assert.match(formatted, /<dependency>/);
  assert.match(formatted, /Fix: Check http:\/\/127\.0\.0\.1:4321\/_gutendocs\/launch#\[REDACTED\]/);

  // Project-relative paths inside projectRoot are preserved cleanly without leaking the absolute root
  const relErr = new Error('Missing file at /tmp/my-docs-project/docs/pages/index.md');
  relErr.stage = 'validate';
  relErr.path = '/tmp/my-docs-project/docs/pages/index.md';
  relErr.hint = 'Fix docs/pages/index.md and retry "gutendocs build".';
  const relFormatted = formatCliError(relErr, { env, projectRoot });
  assert.match(relFormatted, /\(path=docs\/pages\/index\.md\)/);
  assert.match(relFormatted, /Missing file at docs\/pages\/index\.md/);
  assert.doesNotMatch(relFormatted, /\/tmp\/my-docs-project/);
  assert.match(relFormatted, /Fix: Fix docs\/pages\/index\.md and retry "gutendocs build"\./);
});

test('PHP gutendocs_write_bootstrap_phase writes bootstrap and import markers to bootstrap-phase.json', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gd-bootstrap-phase-'));
  try {
    const ipcPhp = path.join(REPO_ROOT, 'src', 'wp-bridge', 'includes', 'ipc.php');
    const importPhp = path.join(REPO_ROOT, 'src', 'wp-bridge', 'includes', 'import.php');
    const script = `
      define('ABSPATH', '/tmp/');
      function wp_json_encode($value, $flags = 0) { return json_encode($value, $flags); }
      function gutendocs_bridge_config(): array { return array('ipcDir' => getenv('GD_TEST_IPC_DIR')); }
      require_once getenv('GD_TEST_IPC_PHP');
      require_once getenv('GD_TEST_IMPORT_PHP');
      gutendocs_write_bootstrap_phase(getenv('GD_TEST_PHASE'));
    `;
    const phasePath = path.join(dir, 'bootstrap-phase.json');
    for (const phase of ['bootstrap', 'import']) {
      execFileSync('php', ['-r', script], {
        env: {
          ...process.env,
          GD_TEST_IPC_DIR: dir,
          GD_TEST_IPC_PHP: ipcPhp,
          GD_TEST_IMPORT_PHP: importPhp,
          GD_TEST_PHASE: phase,
        },
        stdio: 'pipe',
      });
      assert.deepEqual(JSON.parse(readFileSync(phasePath, 'utf8')), { phase });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
