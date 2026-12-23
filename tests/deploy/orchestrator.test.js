import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { inspect } from 'node:util';
import {
  BUILTIN_ADAPTERS,
  DeployError,
  deploy,
  hashFileSha256,
  loadAdapter,
  redactSecrets,
} from '../../src/deploy/index.js';
import {
  createTempWorkspace,
  writeFixtureBuild,
  writeProjectConfig,
} from './helpers.js';

test('deploy validates target and adapter options before running build', async (t) => {
  const { projectRoot } = await createTempWorkspace(t);
  await writeProjectConfig(projectRoot, {
    deploy: {
      broken: { plugin: 'folder', options: { path: '' } },
    },
  });

  let buildCalls = 0;
  const build = async () => {
    buildCalls += 1;
  };

  await assert.rejects(
    () => deploy({ projectRoot, target: 'missing', build }),
    (err) => err instanceof DeployError && err.code === 'TARGET_NOT_FOUND' && err.stage === 'config',
  );
  assert.equal(buildCalls, 0);

  await assert.rejects(
    () => deploy({ projectRoot, target: 'broken', build }),
    (err) => err instanceof DeployError && err.code === 'INVALID_DESTINATION' && err.stage === 'validate',
  );
  assert.equal(buildCalls, 0);
});

test('deploy runs build once by default and supports custom paths.output with --skip-build', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const destDir = path.join(root, 'published');

  await writeProjectConfig(projectRoot, {
    paths: { output: 'build/site' },
    deploy: {
      default: { plugin: 'folder', options: { path: destDir } },
    },
  });

  let buildCalls = 0;
  const result1 = await deploy({
    projectRoot,
    build: async ({ paths }) => {
      buildCalls += 1;
      assert.equal(paths.output, path.join(projectRoot, 'build', 'site'));
      await writeFixtureBuild(
        projectRoot,
        {
          'index.html': '<h1>Custom Output</h1>',
          'guide/intro/index.html': '<p>Nested</p>',
        },
        { outputRel: 'build/site' },
      );
    },
  });

  assert.equal(buildCalls, 1);
  assert.equal(result1.buildExecuted, true);
  assert.equal(result1.stateUpdated, true);
  assert.equal(await fs.readFile(path.join(destDir, 'index.html'), 'utf8'), '<h1>Custom Output</h1>');

  // Re-deploy using --skip-build without supplying a build callback
  const result2 = await deploy({
    projectRoot,
    skipBuild: true,
  });

  assert.equal(result2.buildExecuted, false);
  assert.equal(result2.skipBuild, true);
  assert.equal(result2.fileCount, 2);
});

test('--skip-build rejects missing, preview, per-file preview, missing/extra/modified files, output mismatch, and symlinks', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const destDir = path.join(root, 'site');

  await writeProjectConfig(projectRoot, {
    deploy: {
      default: { plugin: 'folder', options: { path: destDir } },
    },
  });

  // 1. Missing manifest
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'MANIFEST_MISSING',
  );

  // 2. Top-level preview manifest (--include-drafts)
  await writeFixtureBuild(projectRoot, { 'index.html': '<h1>Draft</h1>' }, { preview: true });
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'PREVIEW_BUILD_REJECTED',
  );

  // 3. Per-entry preview flag
  await writeFixtureBuild(
    projectRoot,
    { 'index.html': '<h1>Home</h1>', 'draft/index.html': '<h1>Secret</h1>' },
    { preview: false, previewFilePaths: ['draft/index.html'] },
  );
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'PREVIEW_BUILD_REJECTED' && err.message.includes('draft/index.html'),
  );

  // 4. Extra untracked file in output
  const { outputDir } = await writeFixtureBuild(projectRoot, { 'index.html': '<h1>OK</h1>' });
  await fs.writeFile(path.join(outputDir, 'stray.html'), 'extra');
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'MANIFEST_MISMATCH' && err.message.includes('extra'),
  );
  await fs.unlink(path.join(outputDir, 'stray.html'));

  // 5. Missing file in output
  await fs.unlink(path.join(outputDir, 'index.html'));
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'MANIFEST_MISMATCH' && err.message.includes('missing'),
  );

  // 6. Tampered file with identical byte length (catches SHA-256 mismatch)
  await fs.writeFile(path.join(outputDir, 'index.html'), '<h1>NO</h1>');
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'MANIFEST_MISMATCH' && err.message.includes('modified'),
  );

  // 7. Symlink inside output directory
  await writeFixtureBuild(projectRoot, { 'index.html': '<h1>OK</h1>' });
  await fs.symlink('/etc/hosts', path.join(outputDir, 'leak.txt'));
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'OUTPUT_SYMLINK',
  );
  await fs.unlink(path.join(outputDir, 'leak.txt'));

  // 8. Output path changed since manifest was built
  await writeProjectConfig(projectRoot, {
    paths: { output: 'custom-out' },
    deploy: {
      default: { plugin: 'folder', options: { path: destDir } },
    },
  });
  await fs.mkdir(path.join(projectRoot, 'custom-out'), { recursive: true });
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'MANIFEST_OUTPUT_MISMATCH',
  );

  // 9. Symlinked parent directory in paths.output escaping projectRoot
  const escapedParent = path.join(root, 'outside-parent');
  await fs.mkdir(path.join(escapedParent, 'site'), { recursive: true });
  await fs.symlink(escapedParent, path.join(projectRoot, 'escaped-link'));
  await writeProjectConfig(projectRoot, {
    paths: { output: 'escaped-link/site' },
    deploy: {
      default: { plugin: 'folder', options: { path: destDir } },
    },
  });
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'OUTPUT_SYMLINK_ESCAPE',
  );
});

test('rejects options.delete in gutendocs.json and plaintext secrets in config', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const destDir = path.join(root, 'site');

  await writeProjectConfig(projectRoot, {
    deploy: {
      'bad-delete': { plugin: 'folder', options: { path: destDir, delete: true } },
      'bad-password': { plugin: 'sftp', options: { host: 'example.com', path: '~/site', password: 'hunter2' } },
      'bad-pem': {
        plugin: 'custom-a',
        options: { endpoint: 'https://user:supersecret@cdn.example.com' },
      },
    },
  });

  await assert.rejects(
    () => deploy({ projectRoot, target: 'bad-delete', skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'DELETE_IN_CONFIG_FORBIDDEN',
  );

  await assert.rejects(
    () => deploy({ projectRoot, target: 'bad-password', skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'PLAINTEXT_SECRET_FORBIDDEN',
  );

  await assert.rejects(
    () => deploy({ projectRoot, target: 'bad-pem', skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'PLAINTEXT_SECRET_FORBIDDEN',
  );

  // Built-in adapters also reject `delete` when validate() is called directly
  assert.throws(
    () => BUILTIN_ADAPTERS.folder.validate({ path: destDir, delete: true }),
    (err) => err instanceof DeployError && err.code === 'UNKNOWN_OPTION',
  );
  assert.throws(
    () => BUILTIN_ADAPTERS.rsync.validate({ host: 'hetzner', path: '~/site', delete: true }),
    (err) => err instanceof DeployError && err.code === 'UNKNOWN_OPTION',
  );
  assert.throws(
    () => BUILTIN_ADAPTERS.sftp.validate({ host: 'hetzner', path: '~/site', delete: true }),
    (err) => err instanceof DeployError && err.code === 'UNKNOWN_OPTION',
  );
});

test('custom ESM deploy plugin loads, validates, executes without altering output, and enforces contract/collisions/escapes', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const capturePath = path.join(root, 'capture.json');

  // Create valid custom plugin
  const pluginDir = path.join(projectRoot, 'deploy-plugins', 'my-cdn');
  await fs.mkdir(pluginDir, { recursive: true });
  await fs.writeFile(
    path.join(pluginDir, 'index.mjs'),
    `import fs from 'node:fs/promises';
export default {
  version: 1,
  validate(options) {
    if (typeof options.bucket !== 'string' || options.bucket.length === 0) {
      throw new Error('my-cdn requires a non-empty bucket option');
    }
  },
  async deploy(ctx) {
    const { root, files, options, dryRun, signal, log } = ctx;
    log('Uploading to ' + options.bucket + ' token=ghp_1234567890abcdef1234567890 env=' + (options.echoEnv ?? ''));
    if (options.failWithSecret) {
      throw new Error('Auth failed with Bearer super_secret_bearer_token_value env=' + (options.echoEnv ?? ''));
    }
    await fs.writeFile(${JSON.stringify(capturePath)}, JSON.stringify({
      contextKeys: Object.keys(ctx).sort(),
      root,
      files,
      options,
      dryRun,
      hasSignal: Boolean(signal && typeof signal.aborted === 'boolean'),
      filesFrozen: Object.isFrozen(files),
      optionsFrozen: Object.isFrozen(options),
    }));
  },
};
`,
    'utf8',
  );

  await writeProjectConfig(projectRoot, {
    deploy: {
      cdn: {
        plugin: 'my-cdn',
        options: {
          bucket: 'docs-bucket',
          exclude: ['**/*.map', 'internal/', '*/hidden/'],
          echoEnv: 'not-a-secret-placeholder',
        },
      },
      'cdn-invalid': {
        plugin: 'my-cdn',
        options: { bucket: '' },
      },
      'cdn-fail': {
        plugin: 'my-cdn',
        options: { bucket: 'docs-bucket', failWithSecret: true },
      },
    },
  });

  const { outputDir } = await writeFixtureBuild(projectRoot, {
    'index.html': '<h1>Hello CDN</h1>',
    'assets/app.js': 'console.log(1);',
    'assets/app.js.map': '{"version":3}',
    'internal/notes.html': '<p>Internal</p>',
    'internal/.htaccess': 'Deny from all',
    'sub/hidden/.env': 'HIDDEN=1',
  });
  const indexHashBefore = await hashFileSha256(path.join(outputDir, 'index.html'));

  // Validation error from custom plugin
  await assert.rejects(
    () => deploy({ projectRoot, target: 'cdn-invalid', skipBuild: true }),
    (err) => err instanceof DeployError && err.stage === 'validate' && err.message.includes('bucket'),
  );

  // Successful execution + log redaction (including trailing-slash dotfile excludes)
  /** @type {string[]} */
  const logs = [];
  const res = await deploy({
    projectRoot,
    target: 'cdn',
    skipBuild: true,
    log: (line) => logs.push(line),
  });

  assert.equal(res.fileCount, 2);
  assert.equal(res.excludedCount, 4);
  assert.equal(res.stateUpdated, true);
  assert.ok(logs.some((l) => l.includes('docs-bucket') && !l.includes('ghp_1234567890abcdef1234567890') && l.includes('[REDACTED]')));

  const captured = JSON.parse(await fs.readFile(capturePath, 'utf8'));
  // Custom plugin context must strictly match the published contract keys
  assert.deepEqual(captured.contextKeys, ['dryRun', 'files', 'log', 'options', 'root', 'signal']);
  assert.equal(captured.root, await fs.realpath(outputDir));
  assert.deepEqual(
    captured.files.map((f) => f.path),
    ['assets/app.js', 'index.html'],
  );
  assert.equal(captured.options.delete, false);
  assert.equal(captured.dryRun, false);
  assert.equal(captured.hasSignal, true);
  assert.equal(captured.filesFrozen, true);
  assert.equal(captured.optionsFrozen, true);

  // Rendered output remains byte-for-byte unchanged
  assert.equal(await hashFileSha256(path.join(outputDir, 'index.html')), indexHashBefore);

  // Error message AND error.cause AND util.inspect() must all redact secrets
  let caughtErr;
  try {
    await deploy({ projectRoot, target: 'cdn-fail', skipBuild: true });
    assert.fail('Expected cdn-fail to throw');
  } catch (err) {
    caughtErr = err;
  }
  assert.ok(caughtErr instanceof DeployError);
  const inspected = inspect(caughtErr, { depth: 5 });
  assert.ok(!caughtErr.message.includes('super_secret_bearer_token_value'));
  assert.ok(!inspected.includes('super_secret_bearer_token_value'));
  assert.ok(caughtErr.message.includes('[REDACTED]'));

  // End-to-end collectEnvSecrets redaction in both log() and thrown DeployError/cause
  const envSecret = 'z9x8c7v6b5n4m3_opaque_env_secret';
  const envPluginDir = path.join(projectRoot, 'deploy-plugins', 'env-echo');
  await fs.mkdir(envPluginDir, { recursive: true });
  await fs.writeFile(
    path.join(envPluginDir, 'index.mjs'),
    `export default {
  version: 1,
  validate() {},
  async deploy({ log }) {
    log('Saw value: ' + ${JSON.stringify(envSecret)});
    throw new Error('Boom with value: ' + ${JSON.stringify(envSecret)});
  },
};
`,
    'utf8',
  );
  await writeProjectConfig(projectRoot, {
    deploy: {
      'env-test': { plugin: 'env-echo', options: {} },
    },
  });
  /** @type {string[]} */
  const envLogs = [];
  let envErr;
  try {
    await deploy({
      projectRoot,
      target: 'env-test',
      skipBuild: true,
      env: { ...process.env, MY_DEPLOY_API_TOKEN: envSecret },
      log: (line) => envLogs.push(line),
    });
    assert.fail('Expected env-test to throw');
  } catch (err) {
    envErr = err;
  }
  assert.ok(envLogs.length === 1);
  assert.ok(!envLogs[0].includes(envSecret));
  assert.ok(envLogs[0].includes('[REDACTED]'));
  assert.ok(envErr instanceof DeployError);
  assert.ok(!inspect(envErr, { depth: 5 }).includes(envSecret));

  // Reject name collision with built-in adapter
  const collidingDir = path.join(projectRoot, 'deploy-plugins', 'folder');
  await fs.mkdir(collidingDir, { recursive: true });
  await fs.writeFile(path.join(collidingDir, 'index.mjs'), 'export default { version: 1, validate() {}, async deploy() {} };');
  await assert.rejects(
    () => loadAdapter({ projectRoot, slug: 'folder' }),
    (err) => err instanceof DeployError && err.code === 'PLUGIN_NAME_COLLISION',
  );
  await fs.rm(collidingDir, { recursive: true, force: true });

  // Reject symlink escape for user plugin
  const externalPlugin = path.join(root, 'external-plugin');
  await fs.mkdir(externalPlugin, { recursive: true });
  await fs.writeFile(
    path.join(externalPlugin, 'index.mjs'),
    'export default { version: 1, validate() {}, async deploy() {} };',
  );
  await fs.symlink(externalPlugin, path.join(projectRoot, 'deploy-plugins', 'escaped'));
  await assert.rejects(
    () => loadAdapter({ projectRoot, slug: 'escaped' }),
    (err) => err instanceof DeployError && err.code === 'PLUGIN_PATH_ESCAPE',
  );

  // Reject unsupported plugin version
  const badVerDir = path.join(projectRoot, 'deploy-plugins', 'bad-ver');
  await fs.mkdir(badVerDir, { recursive: true });
  await fs.writeFile(
    path.join(badVerDir, 'index.mjs'),
    'export default { version: 2, validate() {}, async deploy() {} };',
  );
  await assert.rejects(
    () => loadAdapter({ projectRoot, slug: 'bad-ver' }),
    (err) => err instanceof DeployError && err.code === 'UNSUPPORTED_PLUGIN_VERSION',
  );
});

test('redactSecrets scrubs PEM keys, URL credentials, Bearer tokens, KV secrets, and env secrets', () => {
  const fakeKey = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAACmZha2U=\n-----END OPENSSH PRIVATE KEY-----';
  const raw = [
    `key=${fakeKey}`,
    'url=https://alice:s3cr3tPass@host.example/repo',
    'Authorization: Bearer my_secret_token_999',
    'password="top-secret-password"',
    'custom=myEnvSecretValue123',
  ].join('\n');

  const redacted = redactSecrets(raw, ['myEnvSecretValue123', fakeKey]);
  assert.ok(!redacted.includes('b3BlbnNzaC1rZXktdjE'));
  assert.ok(!redacted.includes('s3cr3tPass'));
  assert.ok(!redacted.includes('my_secret_token_999'));
  assert.ok(!redacted.includes('top-secret-password'));
  assert.ok(!redacted.includes('myEnvSecretValue123'));
  assert.ok(redacted.includes('https://alice:[REDACTED]@host.example/repo'));
});
