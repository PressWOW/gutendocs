import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readSessionLock, runEditCommand, runPreviewCommand } from '../../src/cli/commands/edit.js';
import { runCli } from '../../src/cli/index.js';
import { HEALTH_PROBE_PATH, resolveListenerPolicy } from '../../src/playground/runner.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FAKE_TAILSCALE_INTERFACES = {
  lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
  tailscale0: [{ address: '100.64.0.42', family: 'IPv4', internal: false }],
};

function createBufferStream() {
  let text = '';
  return {
    write(chunk) { text += String(chunk); },
    toString() { return text; },
  };
}

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-preview-unit-'));
  return Promise.resolve().then(() => fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function writeBasicProject(dir) {
  mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
  writeFileSync(path.join(dir, 'gutendocs.json'), JSON.stringify({ version: 1, title: 'Preview Unit Docs' }, null, 2), 'utf8');
  writeFileSync(path.join(dir, 'docs', 'pages', 'index.md'), '---\ntitle: Home\n---\n\nHello preview.\n', 'utf8');
}

function createFakeInteractiveSession({
  projectRoot,
  port = 45101,
  listenHost = '127.0.0.1',
  accessMode = 'loopback',
  networkHost = null,
  sessionId = 'sess-123456',
  healthChallenge = 'test-health-challenge',
  token = 'test-lock-token',
  wordpressVersion = '6.9.1',
  importedCount = 2,
} = {}) {
  const realRoot = realpathSync(projectRoot);
  const wpDir = path.join(realRoot, '.gutendocs', 'wordpress');
  mkdirSync(wpDir, { recursive: true });
  const editLockPath = path.join(wpDir, 'edit.lock');
  const localHost = listenHost === '0.0.0.0' ? '127.0.0.1' : listenHost === '::' ? '::1' : listenHost;
  const playgroundOrigin = `http://${localHost.includes(':') ? `[${localHost}]` : localHost}:${port}`;
  const networkOrigin = networkHost ? `http://${networkHost}:${port}` : null;
  writeFileSync(
    editLockPath,
    JSON.stringify({
      pid: process.pid,
      token,
      purpose: 'edit',
      startedAt: new Date().toISOString(),
      projectRoot: realRoot,
      sessionId,
      healthChallenge,
      accessMode,
      listenHost,
      port,
      localOrigin: playgroundOrigin,
      networkOrigin,
      wordpressVersion,
      importedCount,
    }),
    'utf8',
  );
  let stopped = false;

  const session = {
    sessionId,
    healthChallenge,
    mode: 'edit',
    accessMode,
    listenHost,
    playgroundPort: port,
    playgroundOrigin,
    networkOrigin,
    wordpressVersion,
    importedCount,
    keyToPostId: {},
    warnings: [],
    exitPromise: new Promise(() => {}),
    get stopped() { return stopped; },
    async stop() {
      if (stopped) return;
      stopped = true;
      rmSync(editLockPath, { force: true });
    },
  };

  const fetchImpl = async (url, opts = {}) => {
    assert.equal(opts.redirect, 'manual', 'Health probe must disable redirects');
    if (stopped) throw new Error('ECONNREFUSED');
    if (url !== `${playgroundOrigin}${HEALTH_PROBE_PATH}`) return { ok: false, status: 404, async json() { return { ok: false }; } };
    if (opts.headers?.['X-Gutendocs-Health-Challenge'] !== healthChallenge) return { ok: false, status: 403, async json() { return { ok: false }; } };
    return {
      ok: true,
      status: 200,
      async json() { return { ok: true, sessionId, challenge: healthChallenge, mode: 'edit', wordpressVersion, importedCount }; },
    };
  };

  return { session, fetchImpl };
}

test('reuse contract: openUrl, waitForSignal fast-return, repeated reuse, owner cleanup, and spoofed probe rejection', async () => {
  await withTempDir(async (dir) => {
    writeBasicProject(dir);
    const openedUrls = [];
    let fixture = null;
    const owner = await runEditCommand({
      args: [],
      cwd: dir,
      stdout: createBufferStream(),
      waitForSignal: false,
      openUrl: (u) => openedUrls.push(u),
      startSession: async () => {
        fixture = createFakeInteractiveSession({ projectRoot: dir, port: 45101 });
        return fixture.session;
      },
      fetchImpl: (...a) => fixture.fetchImpl(...a),
    });
    assert.deepEqual(openedUrls, ['http://127.0.0.1:45101/wp-admin/edit.php?post_type=page']);
    const lock = readSessionLock(dir);
    assert.equal(lock?.ready, true);
    assert.equal(lock?.port, 45101);
    assert.equal(existsSync(path.join(dir, '.gutendocs', 'session.json')), false);
    assert.equal(existsSync(path.join(dir, '.gutendocs', 'startup.lock')), false);

    const prevOut = createBufferStream();
    const prevReuse = await runPreviewCommand({
      args: [],
      cwd: dir,
      stdout: prevOut,
      waitForSignal: true,
      openUrl: (u) => openedUrls.push(u),
      startSession: async () => { throw new Error('Must not start a second WordPress session'); },
      fetchImpl: (...a) => fixture.fetchImpl(...a),
    });
    assert.equal(prevReuse.reused, true);
    assert.equal(prevReuse.links.localUrl, 'http://127.0.0.1:45101/');
    assert.equal(prevReuse.links.networkUrl, null);
    assert.deepEqual(openedUrls.slice(1), ['http://127.0.0.1:45101/']);
    assert.match(prevOut.toString(), /reused WordPress 6\.9\.1, 2 docs/);
    assert.equal(fixture.session.stopped, false);
    assert.equal(existsSync(path.join(dir, 'dist')), false);

    // --no-open skips openUrl on reuse; repeated edit still targets Pages
    const editReuse = await runEditCommand({
      args: ['--no-open'],
      cwd: dir,
      stdout: createBufferStream(),
      waitForSignal: true,
      openUrl: (u) => openedUrls.push(u),
      startSession: async () => { throw new Error('Must not start a second WordPress session'); },
      fetchImpl: (...a) => fixture.fetchImpl(...a),
    });
    assert.equal(editReuse.reused, true);
    assert.equal(editReuse.links.localUrl, 'http://127.0.0.1:45101/wp-admin/edit.php?post_type=page');
    assert.equal(openedUrls.length, 2);

    // Spoofed/mismatched health probes must never allow reuse
    for (const badProbe of [
      { ok: true, status: 200, async json() { return { ok: true, sessionId: 'wrong-sess', challenge: 'test-health-challenge', mode: 'edit' }; } },
      { ok: true, status: 200, async json() { return { ok: true, sessionId: 'sess-123456', challenge: 'wrong-chal', mode: 'edit' }; } },
      { ok: false, status: 403, async json() { return { ok: false }; } },
      { ok: false, status: 302, async json() { return { ok: false }; } },
    ]) {
      await assert.rejects(
        () => runPreviewCommand({
          args: ['--no-open'],
          cwd: dir,
          stdout: createBufferStream(),
          startSession: async () => { throw new Error('Must never launch while edit.lock is live'); },
          fetchImpl: async () => badProbe,
        }),
        /Another local WordPress session \(PID \d+\) is active for this project but not ready\./,
      );
    }

    await owner.stop();
    assert.equal(readSessionLock(dir), null, 'Owner stop must remove edit.lock');

    // Initial preview start opens / when browser auto-open is enabled, and skips openUrl with --no-open
    const previewOpened = [];
    const p1 = await runPreviewCommand({
      args: [],
      cwd: dir,
      stdout: createBufferStream(),
      waitForSignal: false,
      openUrl: (u) => previewOpened.push(u),
      startSession: async (opts) => {
        assert.equal(opts.mode, 'edit');
        fixture = createFakeInteractiveSession({ projectRoot: dir, port: 45102 });
        return fixture.session;
      },
    });
    assert.deepEqual(previewOpened, ['http://127.0.0.1:45102/']);
    await p1.stop();

    const p2 = await runPreviewCommand({
      args: ['--no-open'],
      cwd: dir,
      stdout: createBufferStream(),
      waitForSignal: false,
      openUrl: (u) => previewOpened.push(u),
      startSession: async () => {
        fixture = createFakeInteractiveSession({ projectRoot: dir, port: 45103 });
        return fixture.session;
      },
    });
    assert.equal(previewOpened.length, 1);
    await p2.stop();
  });
});

test('stale edit.lock is pruned when owner PID is gone; unready live lock reports busy', async () => {
  await withTempDir(async (dir) => {
    writeBasicProject(dir);
    const realRoot = realpathSync(dir);
    const wpDir = path.join(realRoot, '.gutendocs', 'wordpress');
    const editLockPath = path.join(wpDir, 'edit.lock');
    mkdirSync(wpDir, { recursive: true });
    writeFileSync(
      editLockPath,
      JSON.stringify({
        pid: 999999,
        token: 'stale-tok',
        purpose: 'edit',
        startedAt: new Date().toISOString(),
        projectRoot: realRoot,
        sessionId: 'stale-sess',
        healthChallenge: 'stale-chal',
        accessMode: 'loopback',
        listenHost: '127.0.0.1',
        port: 49999,
      }),
      'utf8',
    );

    let fixture = null;
    const handle = await runPreviewCommand({
      args: ['--no-open'],
      cwd: dir,
      stdout: createBufferStream(),
      waitForSignal: false,
      startSession: async () => {
        fixture = createFakeInteractiveSession({ projectRoot: dir, port: 45201 });
        return fixture.session;
      },
      fetchImpl: (...a) => fixture.fetchImpl(...a),
    });
    assert.equal(handle.reused, false);
    const liveLock = readSessionLock(dir);
    assert.equal(liveLock?.port, 45201);
    assert.equal(liveLock?.ready, true);
    await handle.stop();

    writeFileSync(editLockPath, JSON.stringify({ pid: process.pid, token: 'busy-tok', purpose: 'edit' }), 'utf8');
    await assert.rejects(
      () => runPreviewCommand({
        args: ['--no-open'],
        cwd: dir,
        stdout: createBufferStream(),
        startSession: async () => { throw new Error('Must never start a second writer while edit.lock is live'); },
        fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
      }),
      /Another local WordPress session \(PID \d+\) is active for this project but not ready\./,
    );
  });
});

test('preview auto-initializes empty folder, refreshes untouched skill, and preserves customized skill', async () => {
  await withTempDir(async (dir) => {
    const proj = path.join(dir, 'fresh');
    mkdirSync(proj, { recursive: true });
    const stubSession = async () => ({
      mode: 'edit', playgroundOrigin: 'http://127.0.0.1:45301', networkOrigin: null, playgroundPort: 45301,
      wordpressVersion: '6.9.1', importedCount: 1, keyToPostId: {}, warnings: [],
      exitPromise: new Promise(() => {}), stop: async () => {},
    });

    await runPreviewCommand({ args: ['--no-open'], cwd: proj, stdout: createBufferStream(), waitForSignal: false, startSession: stubSession });
    const skillPath = path.join(proj, '.agents', 'skills', 'gutendocs', 'SKILL.md');
    const statePath = path.join(proj, '.gutendocs', 'skill-state.json');
    const bundledBytes = readFileSync(path.join(REPO_ROOT, 'skills', 'gutendocs', 'SKILL.md'));
    assert.equal(existsSync(path.join(proj, 'docs', 'pages', 'index.md')), true);
    assert.deepEqual(readFileSync(skillPath), bundledBytes);

    const priorBytes = Buffer.from('# Prior skill\n', 'utf8');
    writeFileSync(skillPath, priorBytes);
    writeFileSync(statePath, JSON.stringify({ version: 1, sha256: createHash('sha256').update(priorBytes).digest('hex') }));
    await runPreviewCommand({ args: ['--no-open'], cwd: proj, stdout: createBufferStream(), waitForSignal: false, startSession: stubSession });
    assert.deepEqual(readFileSync(skillPath), bundledBytes);

    const customBytes = Buffer.from('# Customized team skill\n', 'utf8');
    writeFileSync(skillPath, customBytes);
    await runPreviewCommand({ args: ['--no-open'], cwd: proj, stdout: createBufferStream(), waitForSignal: false, startSession: stubSession });
    assert.deepEqual(readFileSync(skillPath), customBytes);
  });
});

test('host/port policy enforces loopback default, rejects public/non-Tailscale hosts, refuses widening/mismatch, and isolates private-only bindings', async () => {
  await withTempDir(async (dir) => {
    // 1. Public/non-Tailscale hosts and 0.0.0.0 without Tailscale fail closed before workspace init or launch
    const emptyDir = path.join(dir, 'empty');
    mkdirSync(emptyDir, { recursive: true });
    for (const [host, interfaces, pattern] of [
      ['8.8.8.8', FAKE_TAILSCALE_INTERFACES, /non-Tailscale host/i],
      ['192.168.1.50', FAKE_TAILSCALE_INTERFACES, /non-Tailscale host/i],
      ['0.0.0.0', { lo: FAKE_TAILSCALE_INTERFACES.lo }, /no local Tailscale interface/i],
    ]) {
      await assert.rejects(
        () => runPreviewCommand({
          args: ['--no-open', '--host', host],
          cwd: emptyDir,
          stdout: createBufferStream(),
          interfaces,
          startSession: async () => { throw new Error('Must not launch on rejected host policy'); },
        }),
        pattern,
      );
    }
    assert.deepEqual(readdirSync(emptyDir), [], 'Rejected host must not initialize empty folder');

    writeBasicProject(dir);
    let activeFixture = null;
    const startOwner = (args, port) => runEditCommand({
      args,
      cwd: dir,
      stdout: createBufferStream(),
      waitForSignal: false,
      interfaces: FAKE_TAILSCALE_INTERFACES,
      startSession: async ({ listenerPolicy }) => {
        activeFixture = createFakeInteractiveSession({
          projectRoot: dir,
          port,
          listenHost: listenerPolicy.listenHost,
          accessMode: listenerPolicy.accessMode,
          networkHost: listenerPolicy.networkHost,
        });
        return activeFixture.session;
      },
    });
    const fetchActive = (...a) => activeFixture.fetchImpl(...a);

    // 2. Loopback owner refuses widening and port mismatch
    const loopbackOwner = await startOwner(['--no-open'], 45401);
    await assert.rejects(
      () => runPreviewCommand({ args: ['--no-open', '--host', '0.0.0.0'], cwd: dir, stdout: createBufferStream(), interfaces: FAKE_TAILSCALE_INTERFACES, fetchImpl: fetchActive }),
      /Cannot apply --host "0\.0\.0\.0" to running session bound to loopback/,
    );
    await assert.rejects(
      () => runPreviewCommand({ args: ['--no-open', '--port', '45999'], cwd: dir, stdout: createBufferStream(), interfaces: FAKE_TAILSCALE_INTERFACES, fetchImpl: fetchActive }),
      /already running on port 45401, not requested port 45999/,
    );
    await loopbackOwner.stop();

    // 3. Wildcard private owner (0.0.0.0): implicit reuse stays loopback-only; explicit matching --host announces exact network URL at /
    const expectedNetworkHost = resolveListenerPolicy({ host: '0.0.0.0', mode: 'edit', interfaces: FAKE_TAILSCALE_INTERFACES }).networkHost;
    const privateOwner = await startOwner(['--no-open', '--host', '0.0.0.0'], 45402);
    const implicitOut = createBufferStream();
    const implicitReuse = await runPreviewCommand({ args: ['--no-open'], cwd: dir, stdout: implicitOut, interfaces: FAKE_TAILSCALE_INTERFACES, fetchImpl: fetchActive });
    assert.equal(implicitReuse.links.localUrl, 'http://127.0.0.1:45402/');
    assert.equal(implicitReuse.links.networkUrl, null);
    assert.doesNotMatch(implicitOut.toString(), /^Network:/m);

    const explicitOut = createBufferStream();
    const explicitReuse = await runPreviewCommand({ args: ['--no-open', '--host', '0.0.0.0'], cwd: dir, stdout: explicitOut, interfaces: FAKE_TAILSCALE_INTERFACES, fetchImpl: fetchActive });
    const expectedNetworkUrl = `http://${expectedNetworkHost}:45402/`;
    assert.equal(explicitReuse.links.networkUrl, expectedNetworkUrl);
    assert.equal(new URL(explicitReuse.links.networkUrl).pathname, '/');
    assert.ok(explicitOut.toString().includes(`Network: ${expectedNetworkUrl}`), explicitOut.toString());
    await privateOwner.stop();

    // 4. Specific private-only IP binding requires matching explicit --host
    const specificOwner = await startOwner(['--no-open', '--host', '100.64.0.42'], 45403);
    await assert.rejects(
      () => runPreviewCommand({ args: ['--no-open'], cwd: dir, stdout: createBufferStream(), interfaces: FAKE_TAILSCALE_INTERFACES, fetchImpl: fetchActive }),
      /private-only address 100\.64\.0\.42:45403/,
    );
    const specificReuse = await runPreviewCommand({ args: ['--no-open', '--host', '100.64.0.42'], cwd: dir, stdout: createBufferStream(), interfaces: FAKE_TAILSCALE_INTERFACES, fetchImpl: fetchActive });
    assert.equal(specificReuse.reused, true);
    assert.equal(specificReuse.links.localUrl, 'http://100.64.0.42:45403/');
    await specificOwner.stop();

    // 5. Symlinked .gutendocs/wordpress/edit.lock or .gutendocs/wordpress fails closed
    const outside = path.join(dir, 'outside.json');
    writeFileSync(outside, '{}', 'utf8');
    const wpDir = path.join(dir, '.gutendocs', 'wordpress');
    const lockLink = path.join(wpDir, 'edit.lock');
    mkdirSync(wpDir, { recursive: true });
    symlinkSync(outside, lockLink);
    assert.throws(() => readSessionLock(dir), (err) => err.stage === 'session' && /symbolic link/i.test(err.message));
    const lockErrOut = createBufferStream();
    assert.equal(await runCli(['preview', '--no-open'], { cwd: dir, stdout: createBufferStream(), stderr: lockErrOut, editDeps: { waitForSignal: false } }), 1);
    assert.match(lockErrOut.toString(), /symbolic link/i);

    rmSync(lockLink);
    rmSync(wpDir, { recursive: true, force: true });
    const outsideDir = path.join(dir, 'outside-wp');
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, wpDir);
    assert.throws(() => readSessionLock(dir), (err) => err.stage === 'session' && /symbolic link/i.test(err.message));
    const dirErrOut = createBufferStream();
    assert.equal(await runCli(['preview', '--no-open'], { cwd: dir, stdout: createBufferStream(), stderr: dirErrOut, editDeps: { waitForSignal: false } }), 1);
    assert.match(dirErrOut.toString(), /symbolic link/i);
  });
});
