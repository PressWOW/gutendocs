import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  DeployError,
  deploy,
  getDeployStatePath,
} from '../../src/deploy/index.js';
import {
  createFakeSshWrapper,
  createTempWorkspace,
  listFilesRecursive,
  writeFixtureBuild,
  writeProjectConfig,
} from './helpers.js';

test('rsync adapter validates host alias and safe remote paths', async (t) => {
  const { projectRoot } = await createTempWorkspace(t);

  await writeProjectConfig(projectRoot, {
    deploy: {
      'bad-host-flag': { plugin: 'rsync', options: { host: '-oProxyCommand=evil', path: '~/docs' } },
      'bad-host-user': { plugin: 'rsync', options: { host: 'user@hetzner', path: '~/docs' } },
      'bad-host-space': { plugin: 'rsync', options: { host: 'hetzner evil', path: '~/docs' } },
      'root-path': { plugin: 'rsync', options: { host: 'hetzner', path: '/' } },
      'home-root': { plugin: 'rsync', options: { host: 'hetzner', path: '~' } },
      'home-slash': { plugin: 'rsync', options: { host: 'hetzner', path: '~/' } },
      'rel-path': { plugin: 'rsync', options: { host: 'hetzner', path: 'public_html/docs' } },
      'traversal-path': { plugin: 'rsync', options: { host: 'hetzner', path: '~/public_html/../etc' } },
      'shell-injection': { plugin: 'rsync', options: { host: 'hetzner', path: '~/public_html/docs;rm -rf /' } },
    },
  });

  for (const targetName of [
    'bad-host-flag',
    'bad-host-user',
    'bad-host-space',
    'root-path',
    'home-root',
    'home-slash',
    'rel-path',
    'traversal-path',
    'shell-injection',
  ]) {
    await assert.rejects(
      () => deploy({ projectRoot, target: targetName, skipBuild: true }),
      (err) => err instanceof DeployError && err.stage === 'validate',
      `Expected ${targetName} to fail validation`,
    );
  }
});

test('rsync adapter deploys over real rsync protocol with strict SSH flags, ~/ paths, checksum, chmod, dry-run, exclusions, and scoped --delete', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const fakeHome = path.join(root, 'remote-home');
  const remoteWebroot = path.join(fakeHome, 'public_html', 'docs.gutendocs.com');
  await fs.mkdir(remoteWebroot, { recursive: true });
  const sshLogFile = path.join(root, 'ssh-invocations.jsonl');

  const fakeSsh = await createFakeSshWrapper({
    binDir: path.join(root, 'bin'),
    fakeHomeDir: fakeHome,
    logFile: sshLogFile,
  });

  const env = {
    ...process.env,
    GUTENDOCS_SSH_BIN: fakeSsh,
  };

  await writeProjectConfig(projectRoot, {
    deploy: {
      live: {
        plugin: 'rsync',
        options: {
          host: 'hetzner',
          path: '~/public_html/docs.gutendocs.com',
          exclude: ['**/*.map', 'drafts/'],
        },
      },
    },
  });

  const { outputDir: v1OutputDir } = await writeFixtureBuild(projectRoot, {
    'index.html': '<h1>Docs v1</h1>',
    'guide/setup/index.html': '<p>Setup</p>',
    'assets/main.css': 'body{margin:0}',
    'assets/main.css.map': '{"map":true}',
    'drafts/wip.html': '<p>WIP</p>',
    'old/removed.html': '<p>Will be deleted</p>',
    'excluded-later.txt': 'keep when excluded',
  });
  // Restrict source permissions to 0600 and pre-seed an existing 0600 file at destination
  // to prove `--perms --chmod=D755,F644` actively enforces web-safe 0644/0755 permissions!
  await fs.chmod(path.join(v1OutputDir, 'index.html'), 0o600);
  await fs.writeFile(path.join(remoteWebroot, 'index.html'), '<h1>Preexisting</h1>', { mode: 0o600 });
  await fs.chmod(path.join(remoteWebroot, 'index.html'), 0o600);

  // Pre-seed unmanaged remote files (root + nested)
  await fs.writeFile(path.join(remoteWebroot, '.htaccess'), 'Options -Indexes\n');
  await fs.mkdir(path.join(remoteWebroot, 'old'), { recursive: true });
  await fs.writeFile(path.join(remoteWebroot, 'old', 'unmanaged-keep.txt'), 'do not touch');

  // 1. --dry-run does not write any files or state
  const dryRes = await deploy({ projectRoot, target: 'live', skipBuild: true, dryRun: true, env });
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.stateUpdated, false);
  assert.deepEqual(await listFilesRecursive(remoteWebroot), ['.htaccess', 'index.html', 'old/unmanaged-keep.txt']);
  assert.equal((await fs.stat(path.join(remoteWebroot, 'index.html'))).mode & 0o777, 0o600);

  // Verify strict SSH options were passed to ssh
  const loggedLines = (await fs.readFile(sshLogFile, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(loggedLines.length >= 1);
  assert.ok(loggedLines[0].includes('BatchMode=yes'));
  assert.ok(loggedLines[0].includes('StrictHostKeyChecking=yes'));
  assert.ok(loggedLines[0].includes('hetzner'));

  // 2. Real deploy transfers only non-excluded files with web-safe permissions (0644/0755)
  const res1 = await deploy({ projectRoot, target: 'live', skipBuild: true, env });
  assert.equal(res1.stateUpdated, true);
  assert.deepEqual(await listFilesRecursive(remoteWebroot), [
    '.htaccess',
    'assets/main.css',
    'excluded-later.txt',
    'guide/setup/index.html',
    'index.html',
    'old/removed.html',
    'old/unmanaged-keep.txt',
  ]);

  const fileStat = await fs.stat(path.join(remoteWebroot, 'index.html'));
  assert.equal(fileStat.mode & 0o777, 0o644);
  const dirStat = await fs.stat(path.join(remoteWebroot, 'guide', 'setup'));
  assert.equal(dirStat.mode & 0o777, 0o755);

  // 3. Same-size content change with identical mtime still updates because of --checksum
  const fixedTime = new Date('2026-01-01T00:00:00Z');
  await fs.utimes(path.join(remoteWebroot, 'index.html'), fixedTime, fixedTime);
  await writeProjectConfig(projectRoot, {
    deploy: {
      live: {
        plugin: 'rsync',
        options: {
          host: 'hetzner',
          path: '~/public_html/docs.gutendocs.com',
          exclude: ['**/*.map', 'drafts/', 'excluded-later.txt'],
        },
      },
    },
  });
  const { outputDir } = await writeFixtureBuild(projectRoot, {
    'index.html': '<h1>Docs v2</h1>', // exact same byte length as v1
    'guide/setup/index.html': '<p>Setup</p>',
    'assets/main.css': 'body{margin:0}',
  });
  await fs.utimes(path.join(outputDir, 'index.html'), fixedTime, fixedTime);

  // 4. --dry-run --delete reports planned deletion without removing old/removed.html
  const dryDel = await deploy({ projectRoot, target: 'live', skipBuild: true, dryRun: true, delete: true, env });
  assert.deepEqual(dryDel.result.deleted, ['old/removed.html']);
  assert.equal(await fs.readFile(path.join(remoteWebroot, 'old/removed.html'), 'utf8'), '<p>Will be deleted</p>');

  // 5. Real --delete updates index.html via --checksum, removes ONLY old/removed.html,
  //    and leaves unmanaged (.htaccess, old/unmanaged-keep.txt) AND excluded (excluded-later.txt) untouched!
  const res2 = await deploy({ projectRoot, target: 'live', skipBuild: true, delete: true, env });
  assert.deepEqual(res2.result.deleted, ['old/removed.html']);
  assert.equal(await fs.readFile(path.join(remoteWebroot, 'index.html'), 'utf8'), '<h1>Docs v2</h1>');
  assert.deepEqual(await listFilesRecursive(remoteWebroot), [
    '.htaccess',
    'assets/main.css',
    'excluded-later.txt',
    'guide/setup/index.html',
    'index.html',
    'old/unmanaged-keep.txt',
  ]);
});

test('rsync adapter surfaces host verification errors, missing binary errors, and supports AbortSignal cancellation', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  await writeProjectConfig(projectRoot, {
    deploy: {
      live: { plugin: 'rsync', options: { host: 'hetzner', path: '~/public_html/docs' } },
    },
  });
  await writeFixtureBuild(projectRoot, { 'index.html': '<h1>Hi</h1>' });

  // 1. Host key verification failure
  const badSsh = await createFakeSshWrapper({
    binDir: path.join(root, 'bin-bad'),
    fakeHomeDir: path.join(root, 'home-bad'),
    logFile: path.join(root, 'bad-ssh.log'),
    failHostKey: true,
  });
  await assert.rejects(
    () =>
      deploy({
        projectRoot,
        target: 'live',
        skipBuild: true,
        env: { ...process.env, GUTENDOCS_SSH_BIN: badSsh },
      }),
    (err) => err instanceof DeployError && err.code === 'HOST_VERIFICATION_FAILED',
  );

  // 2. Missing rsync executable
  await assert.rejects(
    () =>
      deploy({
        projectRoot,
        target: 'live',
        skipBuild: true,
        env: { ...process.env, GUTENDOCS_RSYNC_BIN: path.join(root, 'nonexistent-rsync') },
      }),
    (err) => err instanceof DeployError && err.code === 'RSYNC_NOT_FOUND',
  );

  // 3. Mid-deploy cancellation via AbortSignal reports non-empty affectedFiles and preserves prior state
  const goodHome = path.join(root, 'home-good');
  const goodWebroot = path.join(goodHome, 'public_html', 'docs');
  await fs.mkdir(goodWebroot, { recursive: true });
  const goodSsh = await createFakeSshWrapper({
    binDir: path.join(root, 'bin-good'),
    fakeHomeDir: goodHome,
    logFile: path.join(root, 'good-ssh.log'),
  });
  await writeFixtureBuild(projectRoot, { 'index.html': '<h1>v1</h1>', 'old.html': '<p>old</p>' });
  await deploy({
    projectRoot,
    target: 'live',
    skipBuild: true,
    env: { ...process.env, GUTENDOCS_SSH_BIN: goodSsh },
  });
  const stateBefore = await fs.readFile(getDeployStatePath(projectRoot, 'live'), 'utf8');

  // Upload step (call 1) succeeds and updates files; delete step (call 2) writes signalFile and pauses -> abort fires deterministically once call 2 starts
  const midAbortLog = path.join(root, 'mid-abort-ssh.log');
  const signalFile = path.join(root, 'call-2-started.marker');
  const midAbortSsh = await createFakeSshWrapper({
    binDir: path.join(root, 'bin-slow'),
    fakeHomeDir: goodHome,
    logFile: midAbortLog,
    delayMs: 10_000,
    delayOnCall: 2,
    signalFile,
  });
  await writeFixtureBuild(projectRoot, { 'index.html': '<h1>v2-updated</h1>', 'second.html': '<h2>2</h2>' });
  const controller = new AbortController();
  let pollingActive = true;
  const pollForCall2 = (async () => {
    const deadline = Date.now() + 10_000;
    while (pollingActive && Date.now() < deadline) {
      try {
        await fs.access(signalFile);
        controller.abort();
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 15));
      }
    }
  })();
  t.after(() => {
    pollingActive = false;
  });

  let abortErr;
  try {
    await deploy({
      projectRoot,
      target: 'live',
      skipBuild: true,
      delete: true,
      signal: controller.signal,
      env: { ...process.env, GUTENDOCS_SSH_BIN: midAbortSsh },
    });
    assert.fail('Expected mid-deploy rsync abort to throw');
  } catch (err) {
    abortErr = err;
  } finally {
    pollingActive = false;
    await pollForCall2;
  }

  assert.ok(abortErr instanceof DeployError);
  assert.equal(abortErr.code, 'DEPLOY_ABORTED');
  assert.ok(abortErr.affectedFiles.includes('second.html'), `Expected affectedFiles to include second.html, got ${JSON.stringify(abortErr.affectedFiles)}`);
  assert.equal(await fs.readFile(getDeployStatePath(projectRoot, 'live'), 'utf8'), stateBefore);
});
