import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { DeployError, deploy } from '../../src/deploy/index.js';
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

test('rsync default mode performs atomic sibling-stage full replacement, removes private/removed files, preserves siblings, and leaves prior site intact on failure', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const fakeHome = path.join(root, 'remote-home');
  const publicHtml = path.join(fakeHome, 'public_html');
  const remoteWebroot = path.join(publicHtml, 'docs.gutendocs.com');
  const siblingDir = path.join(publicHtml, 'gutendocs.com');
  await fs.mkdir(remoteWebroot, { recursive: true });
  await fs.mkdir(siblingDir, { recursive: true });
  await fs.writeFile(path.join(siblingDir, 'keep-sibling.txt'), 'sibling intact');
  await fs.writeFile(path.join(remoteWebroot, 'stale-preexisting.html'), '<p>stale</p>');

  const sshLogFile = path.join(root, 'ssh-invocations.jsonl');
  const rsyncLogFile = path.join(root, 'rsync-invocations.jsonl');
  const fakeSsh = await createFakeSshWrapper({
    binDir: path.join(root, 'bin'),
    fakeHomeDir: fakeHome,
    logFile: sshLogFile,
  });
  const loggingRsync = path.join(root, 'bin', 'log-rsync.mjs');
  await fs.writeFile(
    loggingRsync,
    `#!${process.execPath}
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
fs.appendFileSync(${JSON.stringify(rsyncLogFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');
const res = spawnSync('rsync', process.argv.slice(2), { stdio: 'inherit' });
process.exit(res.status ?? 1);
`,
    { mode: 0o755 },
  );
  const env = { ...process.env, GUTENDOCS_SSH_BIN: fakeSsh, GUTENDOCS_RSYNC_BIN: loggingRsync };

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

  const { outputDir: v1Out } = await writeFixtureBuild(projectRoot, {
    'index.html': '<h1>Docs v1</h1>',
    'private-soon/index.html': '<p>Soon private</p>',
    'assets/hero.svg': '<svg>1</svg>',
    'assets/main.css.map': '{"map":true}',
    'drafts/wip.html': '<p>WIP</p>',
  });
  await fs.chmod(path.join(v1Out, 'index.html'), 0o600);

  // 1. --dry-run does not alter remote webroot and lists exact included files
  const dryLogs = [];
  const dryRes = await deploy({
    projectRoot,
    target: 'live',
    skipBuild: true,
    dryRun: true,
    env,
    log: (line) => dryLogs.push(line),
  });
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.mode, 'replace');
  assert.ok(dryLogs.some((line) => line.includes('[dry-run] + index.html')));
  assert.ok(dryLogs.some((line) => line.includes('full replacement')));
  assert.ok(!dryLogs.some((line) => line.includes('drafts/wip.html')));
  assert.deepEqual(await listFilesRecursive(remoteWebroot), ['stale-preexisting.html']);

  // 2. Real default deploy performs full fresh replacement via sibling staging + atomic swap
  const res1 = await deploy({ projectRoot, target: 'live', skipBuild: true, env });
  assert.equal(res1.mode, 'replace');
  assert.deepEqual(await listFilesRecursive(remoteWebroot), [
    'assets/hero.svg',
    'index.html',
    'private-soon/index.html',
  ]);
  assert.equal((await fs.stat(path.join(remoteWebroot, 'index.html'))).mode & 0o777, 0o644);
  assert.equal((await fs.stat(path.join(remoteWebroot, 'private-soon'))).mode & 0o777, 0o755);

  const rsyncCalls = (await fs.readFile(rsyncLogFile, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rsyncCalls.length, 1);
  assert.ok(rsyncCalls[0].includes('--ignore-times'), 'rsync must pass --ignore-times for full fresh copy');
  assert.ok(rsyncCalls[0].includes('--whole-file'), 'rsync must pass --whole-file for full fresh copy');

  const loggedLines = (await fs.readFile(sshLogFile, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(loggedLines.length >= 2);
  assert.ok(loggedLines.every((args) => args.includes('BatchMode=yes') && args.includes('StrictHostKeyChecking=yes')));

  // 3. Identical redeploy still performs a fresh copy (new inode from fresh sibling staging)
  const inoBefore = (await fs.stat(path.join(remoteWebroot, 'index.html'))).ino;
  await deploy({ projectRoot, target: 'live', skipBuild: true, env });
  const inoAfter = (await fs.stat(path.join(remoteWebroot, 'index.html'))).ino;
  assert.notEqual(inoAfter, inoBefore, 'identical rsync redeploy must perform a fresh copy');

  // 4. Published -> private and removed asset are removed cleanly on redeploy
  await writeFixtureBuild(projectRoot, { 'index.html': '<h1>Docs v2</h1>' });
  await deploy({ projectRoot, target: 'live', skipBuild: true, env });
  assert.deepEqual(await listFilesRecursive(remoteWebroot), ['index.html']);
  assert.equal(await fs.readFile(path.join(remoteWebroot, 'index.html'), 'utf8'), '<h1>Docs v2</h1>');

  // 5. Failed transfer (failing rsync binary) leaves previous remote webroot 100% intact and cleans stage dir
  const failingRsync = path.join(root, 'bin', 'fail-rsync.sh');
  await fs.writeFile(failingRsync, '#!/bin/sh\necho "simulated rsync failure" >&2\nexit 23\n', { mode: 0o755 });
  await writeFixtureBuild(projectRoot, { 'index.html': '<h1>Docs v3-fail</h1>', 'broken.html': '<p>nope</p>' });
  await assert.rejects(
    () =>
      deploy({
        projectRoot,
        target: 'live',
        skipBuild: true,
        env: { ...env, GUTENDOCS_RSYNC_BIN: failingRsync },
      }),
    (err) => err instanceof DeployError && err.code === 'RSYNC_FAILED',
  );
  assert.deepEqual(await listFilesRecursive(remoteWebroot), ['index.html']);
  assert.equal(await fs.readFile(path.join(remoteWebroot, 'index.html'), 'utf8'), '<h1>Docs v2</h1>');
  const publicEntries = await fs.readdir(publicHtml);
  assert.ok(publicEntries.every((name) => !name.includes('.gutendocs-stage-')));

  // 6. Failed atomic promote swap rolls back previous remote webroot and cleans staging directory
  const failPromoteSsh = path.join(root, 'bin', 'fail-promote-ssh.mjs');
  await fs.writeFile(
    failPromoteSsh,
    `#!${process.execPath}
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
const last = args[args.length - 1] || '';
if (last.includes('mv "$t" "$b"')) {
  // Simulate second mv failing so the rollback branch executes (restoring "$b" -> "$t" and removing "$s")
  const mutated = last.replace('if ! mv "$s" "$t"; then', 'if ! false; then');
  args[args.length - 1] = mutated;
}
const res = spawnSync(${JSON.stringify(fakeSsh)}, args, { stdio: 'inherit' });
process.exit(res.status ?? 1);
`,
    { mode: 0o755 },
  );
  await assert.rejects(
    () =>
      deploy({
        projectRoot,
        target: 'live',
        skipBuild: true,
        env: { ...env, GUTENDOCS_SSH_BIN: failPromoteSsh },
      }),
    (err) => err instanceof DeployError && err.code === 'RSYNC_FAILED',
  );
  assert.deepEqual(await listFilesRecursive(remoteWebroot), ['index.html']);
  assert.equal(await fs.readFile(path.join(remoteWebroot, 'index.html'), 'utf8'), '<h1>Docs v2</h1>');
  const postRollbackEntries = await fs.readdir(publicHtml);
  assert.ok(postRollbackEntries.every((name) => !name.includes('.gutendocs-stage-') && !name.includes('.gutendocs-prev-')));

  // 7. Sibling site directory outside dedicated target dir is untouched
  assert.equal(await fs.readFile(path.join(siblingDir, 'keep-sibling.txt'), 'utf8'), 'sibling intact');
});

test('rsync --no-delete overwrites matching files freshly, retains .htaccess, warns explicitly, and fails pre-write on file/dir conflicts', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const fakeHome = path.join(root, 'remote-home-nd');
  const remoteWebroot = path.join(fakeHome, 'public_html', 'gutendocs.com');
  await fs.mkdir(remoteWebroot, { recursive: true });
  await fs.writeFile(path.join(remoteWebroot, '.htaccess'), 'Options -Indexes\n');
  await fs.writeFile(path.join(remoteWebroot, 'old-page.html'), '<p>Old</p>');
  await fs.writeFile(path.join(remoteWebroot, 'index.html'), '<h1>Old1</h1>');

  const fakeSsh = await createFakeSshWrapper({
    binDir: path.join(root, 'bin-nd'),
    fakeHomeDir: fakeHome,
    logFile: path.join(root, 'ssh-nd.log'),
  });
  const ndRsyncLog = path.join(root, 'rsync-nd.jsonl');
  const ndRsync = path.join(root, 'bin-nd', 'log-rsync.mjs');
  await fs.writeFile(
    ndRsync,
    `#!${process.execPath}
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
fs.appendFileSync(${JSON.stringify(ndRsyncLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
const res = spawnSync('rsync', process.argv.slice(2), { stdio: 'inherit' });
process.exit(res.status ?? 1);
`,
    { mode: 0o755 },
  );
  const env = { ...process.env, GUTENDOCS_SSH_BIN: fakeSsh, GUTENDOCS_RSYNC_BIN: ndRsync };

  await writeProjectConfig(projectRoot, {
    deploy: {
      live: { plugin: 'rsync', options: { host: 'hetzner', path: '~/public_html/gutendocs.com' } },
    },
  });

  // Same byte length and identical mtime still overwritten freshly because of --ignore-times
  const fixedTime = new Date('2026-01-01T00:00:00Z');
  await fs.utimes(path.join(remoteWebroot, 'index.html'), fixedTime, fixedTime);
  const { outputDir } = await writeFixtureBuild(projectRoot, {
    'index.html': '<h1>New2</h1>',
    'install.sh': '#!/bin/sh\necho hi\n',
  });
  await fs.utimes(path.join(outputDir, 'index.html'), fixedTime, fixedTime);

  // --dry-run with --no-delete warns explicitly without touching destination
  const ndDryLogs = [];
  const ndDryRes = await deploy({
    projectRoot,
    target: 'live',
    skipBuild: true,
    dryRun: true,
    noDelete: true,
    env,
    log: (m) => ndDryLogs.push(m),
  });
  assert.equal(ndDryRes.dryRun, true);
  assert.equal(ndDryRes.mode, 'no-delete');
  assert.ok(ndDryLogs.some((line) => /Warning:.*--no-delete/i.test(line) && /remain accessible/i.test(line)));
  assert.equal(await fs.readFile(path.join(remoteWebroot, 'index.html'), 'utf8'), '<h1>Old1</h1>');

  const logs = [];
  const res = await deploy({
    projectRoot,
    target: 'live',
    skipBuild: true,
    noDelete: true,
    env,
    log: (m) => logs.push(m),
  });
  assert.equal(res.mode, 'no-delete');
  assert.ok(
    logs.some((line) => /Warning:.*--no-delete/i.test(line) && /remain accessible/i.test(line)),
    `Expected explicit stale-files warning, got: ${JSON.stringify(logs)}`,
  );
  const ndRsyncCalls = (await fs.readFile(ndRsyncLog, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(ndRsyncCalls.length, 1);
  assert.ok(ndRsyncCalls[0].includes('--ignore-times'));
  assert.ok(ndRsyncCalls[0].includes('--whole-file'));
  assert.deepEqual(await listFilesRecursive(remoteWebroot), [
    '.htaccess',
    'index.html',
    'install.sh',
    'old-page.html',
  ]);
  assert.equal(await fs.readFile(path.join(remoteWebroot, 'index.html'), 'utf8'), '<h1>New2</h1>');
  assert.equal(await fs.readFile(path.join(remoteWebroot, '.htaccess'), 'utf8'), 'Options -Indexes\n');

  // 1. Leaf file/directory type conflict fails BEFORE writing any file
  await fs.mkdir(path.join(remoteWebroot, 'conflict-file'), { recursive: true });
  await writeFixtureBuild(projectRoot, {
    'a-new.html': '<p>Must not write</p>',
    'index.html': '<h1>Must not write</h1>',
    'conflict-file': 'collides with dir',
  });
  await assert.rejects(
    () => deploy({ projectRoot, target: 'live', skipBuild: true, noDelete: true, env }),
    (err) => err instanceof DeployError && err.code === 'DESTINATION_CONFLICT',
  );
  assert.equal(await fs.readFile(path.join(remoteWebroot, 'index.html'), 'utf8'), '<h1>New2</h1>');
  await assert.rejects(() => fs.stat(path.join(remoteWebroot, 'a-new.html')), { code: 'ENOENT' });
  await fs.rm(path.join(remoteWebroot, 'conflict-file'), { recursive: true, force: true });

  // 2. Parent-segment file blocking a nested directory fails BEFORE writing any file
  await fs.writeFile(path.join(remoteWebroot, 'docs'), 'blocking regular file');
  await writeFixtureBuild(projectRoot, {
    'index.html': '<h1>Must not overwrite parent conflict</h1>',
    'docs/guide/index.html': '<p>Nested</p>',
  });
  await assert.rejects(
    () => deploy({ projectRoot, target: 'live', skipBuild: true, noDelete: true, env }),
    (err) => err instanceof DeployError && err.code === 'DESTINATION_CONFLICT',
  );
  assert.equal(await fs.readFile(path.join(remoteWebroot, 'index.html'), 'utf8'), '<h1>New2</h1>');
  await fs.unlink(path.join(remoteWebroot, 'docs'));

  // 3. Symlink parent or leaf inside destination fails with SYMLINK_ESCAPE BEFORE writing any file
  const outsideDir = path.join(root, 'outside-symlink-target');
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.symlink(outsideDir, path.join(remoteWebroot, 'linked'));
  await writeFixtureBuild(projectRoot, {
    'index.html': '<h1>Must not overwrite symlink conflict</h1>',
    'linked/nested.html': '<p>Escape</p>',
  });
  await assert.rejects(
    () => deploy({ projectRoot, target: 'live', skipBuild: true, noDelete: true, env }),
    (err) => err instanceof DeployError && err.code === 'SYMLINK_ESCAPE',
  );
  assert.equal(await fs.readFile(path.join(remoteWebroot, 'index.html'), 'utf8'), '<h1>New2</h1>');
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

  // 2. Missing rsync executable (hint must not mention retired "sftp")
  const okHome = path.join(root, 'home-ok');
  const okSsh = await createFakeSshWrapper({
    binDir: path.join(root, 'bin-ok'),
    fakeHomeDir: okHome,
    logFile: path.join(root, 'ok-ssh.log'),
  });
  await assert.rejects(
    () =>
      deploy({
        projectRoot,
        target: 'live',
        skipBuild: true,
        env: {
          ...process.env,
          GUTENDOCS_SSH_BIN: okSsh,
          GUTENDOCS_RSYNC_BIN: path.join(root, 'nonexistent-rsync'),
        },
      }),
    (err) => err instanceof DeployError && err.code === 'RSYNC_NOT_FOUND' && !/\bsftp\b/i.test(err.hint || ''),
  );

  // 3. AbortSignal mid-transfer leaves previous destination intact
  const goodHome = path.join(root, 'home-good');
  const goodWebroot = path.join(goodHome, 'public_html', 'docs');
  await fs.mkdir(goodWebroot, { recursive: true });
  const goodSsh = await createFakeSshWrapper({
    binDir: path.join(root, 'bin-good'),
    fakeHomeDir: goodHome,
    logFile: path.join(root, 'good-ssh.log'),
  });
  await writeFixtureBuild(projectRoot, { 'index.html': '<h1>v1</h1>' });
  await deploy({
    projectRoot,
    target: 'live',
    skipBuild: true,
    env: { ...process.env, GUTENDOCS_SSH_BIN: goodSsh },
  });

  const signalFile = path.join(root, 'call-2-started.marker');
  const slowSsh = await createFakeSshWrapper({
    binDir: path.join(root, 'bin-slow'),
    fakeHomeDir: goodHome,
    logFile: path.join(root, 'slow-ssh.log'),
    delayMs: 10_000,
    delayOnCall: 2,
    signalFile,
  });
  await writeFixtureBuild(projectRoot, { 'index.html': '<h1>v2-aborted</h1>' });
  const controller = new AbortController();
  let pollingActive = true;
  const poll = (async () => {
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

  try {
    await assert.rejects(
      () =>
        deploy({
          projectRoot,
          target: 'live',
          skipBuild: true,
          signal: controller.signal,
          env: { ...process.env, GUTENDOCS_SSH_BIN: slowSsh },
        }),
      (err) => err instanceof DeployError && err.code === 'DEPLOY_ABORTED',
    );
  } finally {
    pollingActive = false;
    await poll;
  }

  assert.equal(await fs.readFile(path.join(goodWebroot, 'index.html'), 'utf8'), '<h1>v1</h1>');
});
