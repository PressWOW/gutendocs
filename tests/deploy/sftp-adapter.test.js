import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import ssh2 from 'ssh2';
import {
  DeployError,
  deploy,
  getDeployStatePath,
} from '../../src/deploy/index.js';
import {
  createTempWorkspace,
  hashKnownHostEntry,
  listFilesRecursive,
  startInProcessSftpServer,
  writeFixtureBuild,
  writeProjectConfig,
} from './helpers.js';

const { utils: sshUtils } = ssh2;

test('sftp adapter deploys over real in-process ssh2 SFTP server with known_hosts, bounded concurrency, temp-upload rename, dry-run, exclusions, and --delete', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const remoteHome = path.join(root, 'sftp-home');
  const server = await startInProcessSftpServer({
    homeDir: remoteHome,
    username: 'docsbot',
    writeDelayMs: 15,
  });
  t.after(() => server.close());

  const knownHostsPath = path.join(root, 'known_hosts');
  await fs.writeFile(
    knownHostsPath,
    `[127.0.0.1]:${server.port} ${server.hostPublicKeyLine}\n`,
    'utf8',
  );

  const env = {
    ...process.env,
    GUTENDOCS_SSH_KNOWN_HOSTS: knownHostsPath,
    GUTENDOCS_SSH_PRIVATE_KEY: server.clientPrivateKey,
  };

  await writeProjectConfig(projectRoot, {
    deploy: {
      'sftp-target': {
        plugin: 'sftp',
        options: {
          host: '127.0.0.1',
          port: server.port,
          user: 'docsbot',
          path: '~/public_html/docs',
          concurrency: 2,
          exclude: ['**/*.map', 'private/'],
        },
      },
    },
  });

  // 8 files so bounded concurrency (limit 2) is genuinely exercised
  await writeFixtureBuild(projectRoot, {
    'index.html': '<h1>SFTP v1</h1>',
    'docs/a/index.html': '<p>A</p>',
    'docs/b/index.html': '<p>B</p>',
    'docs/c/index.html': '<p>C</p>',
    'docs/d/index.html': '<p>D</p>',
    'docs/e/index.html': '<p>E</p>',
    'assets/app.css': 'body{}',
    'assets/app.css.map': '{}',
    'private/internal.html': '<p>Skip</p>',
    'obsolete/page.html': '<p>Remove me</p>',
    'excluded-later.txt': 'must stay',
  });

  const remoteWebroot = path.join(remoteHome, 'public_html', 'docs');
  await fs.mkdir(remoteWebroot, { recursive: true });
  await fs.writeFile(path.join(remoteWebroot, 'unmanaged.txt'), 'keep forever');

  // 1. --dry-run inspects remote without writing anything
  const dryRes = await deploy({
    projectRoot,
    target: 'sftp-target',
    skipBuild: true,
    dryRun: true,
    env,
  });
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.stateUpdated, false);
  assert.equal(dryRes.result.added.length, 9);
  assert.deepEqual(await listFilesRecursive(remoteWebroot), ['unmanaged.txt']);

  // 2. Real SFTP deploy uploads via temp files + posix-rename with bounded concurrency <= 2
  const res1 = await deploy({
    projectRoot,
    target: 'sftp-target',
    skipBuild: true,
    env,
  });
  assert.equal(res1.stateUpdated, true);
  assert.equal(res1.result.added.length, 9);
  assert.ok(server.stats.maxConcurrentWrites <= 2, `Expected max concurrency <= 2, got ${server.stats.maxConcurrentWrites}`);
  assert.ok(server.stats.tempUploadsSeen.length === 9, 'Every upload must stage to a temporary file first');
  assert.equal(server.stats.renameCalls, 9);
  assert.equal(await fs.readFile(path.join(remoteWebroot, 'index.html'), 'utf8'), '<h1>SFTP v1</h1>');

  // Verify no leftover temp files exist
  const deployedFiles = await listFilesRecursive(remoteWebroot);
  assert.ok(deployedFiles.every((f) => !f.includes('.gutendocs-tmp-')));
  assert.ok(!deployedFiles.includes('assets/app.css.map'));
  assert.ok(!deployedFiles.includes('private/internal.html'));

  // 3. Update index.html, remove obsolete/page.html, add excluded-later.txt to exclude, run --delete
  await writeProjectConfig(projectRoot, {
    deploy: {
      'sftp-target': {
        plugin: 'sftp',
        options: {
          host: '127.0.0.1',
          port: server.port,
          user: 'docsbot',
          path: '~/public_html/docs',
          concurrency: 2,
          exclude: ['**/*.map', 'private/', 'excluded-later.txt'],
        },
      },
    },
  });

  await writeFixtureBuild(projectRoot, {
    'index.html': '<h1>SFTP v2</h1>',
    'docs/a/index.html': '<p>A</p>',
    'docs/b/index.html': '<p>B</p>',
    'docs/c/index.html': '<p>C</p>',
    'docs/d/index.html': '<p>D</p>',
    'docs/e/index.html': '<p>E</p>',
    'assets/app.css': 'body{}',
  });

  const res2 = await deploy({
    projectRoot,
    target: 'sftp-target',
    skipBuild: true,
    delete: true,
    env,
  });
  assert.deepEqual(res2.result.updated, ['index.html']);
  assert.deepEqual(res2.result.deleted, ['obsolete/page.html']);
  assert.equal(await fs.readFile(path.join(remoteWebroot, 'index.html'), 'utf8'), '<h1>SFTP v2</h1>');
  assert.equal(await fs.readFile(path.join(remoteWebroot, 'unmanaged.txt'), 'utf8'), 'keep forever');
  assert.equal(await fs.readFile(path.join(remoteWebroot, 'excluded-later.txt'), 'utf8'), 'must stay');
  await assert.rejects(() => fs.stat(path.join(remoteWebroot, 'obsolete', 'page.html')), { code: 'ENOENT' });
});

test('sftp adapter verifies hashed known_hosts, SSH config aliases, SFTP v3 rename fallback, and rejects unknown/mismatched/revoked hosts', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const remoteHome = path.join(root, 'sftp-v3-home');
  const server = await startInProcessSftpServer({
    homeDir: remoteHome,
    username: 'aliasuser',
    strictV3Rename: true, // Exercise SFTP v3 fallback overwrite path
  });
  t.after(() => server.close());

  const sshConfigPath = path.join(root, 'ssh_config');
  await fs.writeFile(
    sshConfigPath,
    `Host my-docs-host\n  HostName 127.0.0.1\n  User aliasuser\n  Port ${server.port}\n`,
    'utf8',
  );

  await writeProjectConfig(projectRoot, {
    deploy: {
      'alias-target': {
        plugin: 'sftp',
        options: {
          host: 'my-docs-host',
          path: '~/www/site',
        },
      },
    },
  });

  await writeFixtureBuild(projectRoot, { 'index.html': '<h1>v1</h1>' });

  // 1. Missing known_hosts file rejected
  await assert.rejects(
    () =>
      deploy({
        projectRoot,
        target: 'alias-target',
        skipBuild: true,
        env: {
          ...process.env,
          GUTENDOCS_SSH_CONFIG: sshConfigPath,
          GUTENDOCS_SSH_KNOWN_HOSTS: path.join(root, 'missing_known_hosts'),
          GUTENDOCS_SSH_PRIVATE_KEY: server.clientPrivateKey,
        },
      }),
    (err) => err instanceof DeployError && err.code === 'HOST_VERIFICATION_FAILED',
  );

  // 2. Mismatched host key rejected
  const wrongKey = sshUtils.generateKeyPairSync('ed25519');
  const wrongPub = sshUtils.parseKey(wrongKey.public);
  const wrongKnownHosts = path.join(root, 'wrong_known_hosts');
  await fs.writeFile(
    wrongKnownHosts,
    `[127.0.0.1]:${server.port} ${wrongPub.type} ${wrongPub.getPublicSSH().toString('base64')}\n`,
    'utf8',
  );
  await assert.rejects(
    () =>
      deploy({
        projectRoot,
        target: 'alias-target',
        skipBuild: true,
        env: {
          ...process.env,
          GUTENDOCS_SSH_CONFIG: sshConfigPath,
          GUTENDOCS_SSH_KNOWN_HOSTS: wrongKnownHosts,
          GUTENDOCS_SSH_PRIVATE_KEY: server.clientPrivateKey,
        },
      }),
    (err) => err instanceof DeployError && err.code === 'HOST_VERIFICATION_FAILED' && /mismatch/i.test(err.message),
  );

  // 3. @revoked host key rejected EVEN WHEN it appears AFTER a matching valid entry!
  const revokedKnownHosts = path.join(root, 'revoked_known_hosts');
  await fs.writeFile(
    revokedKnownHosts,
    `[127.0.0.1]:${server.port} ${server.hostPublicKeyLine}\n@revoked [127.0.0.1]:${server.port} ${server.hostPublicKeyLine}\n`,
    'utf8',
  );
  await assert.rejects(
    () =>
      deploy({
        projectRoot,
        target: 'alias-target',
        skipBuild: true,
        env: {
          ...process.env,
          GUTENDOCS_SSH_CONFIG: sshConfigPath,
          GUTENDOCS_SSH_KNOWN_HOSTS: revokedKnownHosts,
          GUTENDOCS_SSH_PRIVATE_KEY: server.clientPrivateKey,
        },
      }),
    (err) => err instanceof DeployError && err.code === 'HOST_VERIFICATION_FAILED' && /revoked/i.test(err.message),
  );

  // 3b. Case-insensitive plain host matching in known_hosts
  const caseKnownHosts = path.join(root, 'case_known_hosts');
  await fs.writeFile(
    caseKnownHosts,
    `[MY-DOCS-HOST]:${server.port} ${server.hostPublicKeyLine}\n`,
    'utf8',
  );
  await deploy({
    projectRoot,
    target: 'alias-target',
    skipBuild: true,
    env: {
      ...process.env,
      GUTENDOCS_SSH_CONFIG: sshConfigPath,
      GUTENDOCS_SSH_KNOWN_HOSTS: caseKnownHosts,
      GUTENDOCS_SSH_PRIVATE_KEY: server.clientPrivateKey,
    },
  });

  // 4. Hashed |1|... known_hosts + SSH config alias succeeds, including overwrite on SFTP v3 without posix-rename
  const hashedKnownHosts = path.join(root, 'hashed_known_hosts');
  const hashedEntry = hashKnownHostEntry(`[127.0.0.1]:${server.port}`);
  await fs.writeFile(hashedKnownHosts, `${hashedEntry} ${server.hostPublicKeyLine}\n`, 'utf8');

  const validEnv = {
    ...process.env,
    GUTENDOCS_SSH_CONFIG: sshConfigPath,
    GUTENDOCS_SSH_KNOWN_HOSTS: hashedKnownHosts,
    GUTENDOCS_SSH_PRIVATE_KEY: server.clientPrivateKey,
  };

  await deploy({ projectRoot, target: 'alias-target', skipBuild: true, env: validEnv });
  assert.equal(await fs.readFile(path.join(remoteHome, 'www', 'site', 'index.html'), 'utf8'), '<h1>v1</h1>');

  // Overwrite existing file over SFTP v3 (strict RENAME fails on existing target -> fallback unlinks & renames)
  await writeFixtureBuild(projectRoot, { 'index.html': '<h1>v2-sftp-v3</h1>' });
  await deploy({ projectRoot, target: 'alias-target', skipBuild: true, env: validEnv });
  assert.equal(await fs.readFile(path.join(remoteHome, 'www', 'site', 'index.html'), 'utf8'), '<h1>v2-sftp-v3</h1>');
  assert.ok(server.stats.renameCalls >= 2);
});

test('sftp adapter rejects remote symlinks (including --delete symlinked parent dir), handles encrypted keys safely, and aborts mid-deploy with affectedFiles', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const remoteHome = path.join(root, 'sftp-abort-home');
  let abortController = null;
  let renamedCount = 0;

  const server = await startInProcessSftpServer({
    homeDir: remoteHome,
    username: 'docsbot',
    writeDelayMs: 20,
    onRename: () => {
      renamedCount += 1;
      if (abortController && renamedCount === 1) {
        abortController.abort();
      }
    },
  });
  t.after(() => server.close());

  const knownHostsPath = path.join(root, 'known_hosts');
  await fs.writeFile(knownHostsPath, `[127.0.0.1]:${server.port} ${server.hostPublicKeyLine}\n`, 'utf8');

  const env = {
    ...process.env,
    GUTENDOCS_SSH_KNOWN_HOSTS: knownHostsPath,
    GUTENDOCS_SSH_PRIVATE_KEY: server.clientPrivateKey,
  };

  await writeProjectConfig(projectRoot, {
    deploy: {
      'sftp-target': {
        plugin: 'sftp',
        options: {
          host: '127.0.0.1',
          port: server.port,
          user: 'docsbot',
          path: '~/public_html/site',
          concurrency: 1,
        },
      },
    },
  });

  // 1. Remote file symlink rejection on upload
  const remoteSite = path.join(remoteHome, 'public_html', 'site');
  await fs.mkdir(remoteSite, { recursive: true });
  const outsideFile = path.join(root, 'outside-secret.txt');
  await fs.writeFile(outsideFile, 'untouched');
  await fs.symlink(outsideFile, path.join(remoteSite, 'index.html'));

  await writeFixtureBuild(projectRoot, { 'index.html': '<h1>overwrite?</h1>' });
  await assert.rejects(
    () => deploy({ projectRoot, target: 'sftp-target', skipBuild: true, env }),
    (err) => err instanceof DeployError && err.code === 'SYMLINK_ESCAPE',
  );
  assert.equal(await fs.readFile(outsideFile, 'utf8'), 'untouched');
  await fs.unlink(path.join(remoteSite, 'index.html'));

  // 2. Remote symlinked parent directory rejection during --delete
  await writeFixtureBuild(projectRoot, {
    'index.html': '<h1>v1</h1>',
    'nested/old.html': '<p>old</p>',
  });
  await deploy({ projectRoot, target: 'sftp-target', skipBuild: true, env });
  const outsideDir = path.join(root, 'outside-dir');
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.writeFile(path.join(outsideDir, 'old.html'), 'precious outside file');
  await fs.rm(path.join(remoteSite, 'nested'), { recursive: true, force: true });
  await fs.symlink(outsideDir, path.join(remoteSite, 'nested'));

  await writeFixtureBuild(projectRoot, { 'index.html': '<h1>v1</h1>' });
  await assert.rejects(
    () => deploy({ projectRoot, target: 'sftp-target', skipBuild: true, delete: true, env }),
    (err) => err instanceof DeployError && err.code === 'SYMLINK_ESCAPE',
  );
  assert.equal(await fs.readFile(path.join(outsideDir, 'old.html'), 'utf8'), 'precious outside file');
  await fs.unlink(path.join(remoteSite, 'nested'));

  // 3. Encrypted local SSH key without passphrase:
  //    a) Without SSH_AUTH_SOCK -> fails cleanly with SSH_AUTH_PASSPHRASE_REQUIRED
  //    b) With SSH_AUTH_SOCK -> skips encrypted local key cleanly (does not throw synchronously on encrypted key!)
  const fakeUserHome = path.join(root, 'enc-user-home');
  await fs.mkdir(path.join(fakeUserHome, '.ssh'), { recursive: true });
  const encKey = sshUtils.generateKeyPairSync('ed25519', { passphrase: 'lock-password', cipher: 'aes256-ctr' });
  await fs.writeFile(path.join(fakeUserHome, '.ssh', 'id_ed25519'), encKey.private, { mode: 0o600 });
  await assert.rejects(
    () =>
      deploy({
        projectRoot,
        target: 'sftp-target',
        skipBuild: true,
        env: {
          HOME: fakeUserHome,
          GUTENDOCS_SSH_KNOWN_HOSTS: knownHostsPath,
        },
      }),
    (err) => err instanceof DeployError && err.code === 'SSH_AUTH_PASSPHRASE_REQUIRED',
  );
  await assert.rejects(
    () =>
      deploy({
        projectRoot,
        target: 'sftp-target',
        skipBuild: true,
        env: {
          HOME: fakeUserHome,
          SSH_AUTH_SOCK: path.join(root, 'nonexistent-agent.sock'),
          GUTENDOCS_SSH_KNOWN_HOSTS: knownHostsPath,
        },
      }),
    (err) =>
      err instanceof DeployError &&
      err.code !== 'SSH_AUTH_PASSPHRASE_REQUIRED' &&
      !/encrypted private key/i.test(err.message),
  );

  // 4. Deterministic mid-deploy abort reports non-empty affectedFiles, cleans up temp files, and preserves prior state
  const stateBefore = await fs.readFile(getDeployStatePath(projectRoot, 'sftp-target'), 'utf8');
  await writeFixtureBuild(projectRoot, {
    '1.html': 'a'.repeat(1024),
    '2.html': 'b'.repeat(1024),
    '3.html': 'c'.repeat(1024),
    '4.html': 'd'.repeat(1024),
  });

  renamedCount = 0;
  abortController = new AbortController();

  let abortErr;
  try {
    await deploy({ projectRoot, target: 'sftp-target', skipBuild: true, signal: abortController.signal, env });
    assert.fail('Expected mid-deploy SFTP abort to throw');
  } catch (err) {
    abortErr = err;
  } finally {
    abortController = null;
  }

  assert.ok(abortErr instanceof DeployError);
  assert.equal(abortErr.code, 'DEPLOY_ABORTED');
  assert.ok(abortErr.affectedFiles.length >= 1, `Expected >= 1 affected file, got ${abortErr.affectedFiles.length}`);
  assert.ok(abortErr.affectedFiles.length < 4, `Expected partial deploy (< 4), got ${abortErr.affectedFiles.length}`);
  const remaining = await listFilesRecursive(remoteSite);
  assert.ok(remaining.every((f) => !f.includes('.gutendocs-tmp-')));
  assert.equal(await fs.readFile(getDeployStatePath(projectRoot, 'sftp-target'), 'utf8'), stateBefore);
});
