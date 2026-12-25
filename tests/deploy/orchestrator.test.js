import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { inspect } from 'node:util';
import { loadConfig } from '../../src/config/index.js';
import {
  DeployError,
  checkInputInventoryFreshness,
  collectInputInventory,
  deploy,
  hashFileSha256,
  isDirectFolderTarget,
  redactSecrets,
  resolveDeployTarget,
  verifyBuildManifest,
} from '../../src/deploy/index.js';
import folderAdapter from '../../src/deploy/adapters/folder.js';
import rsyncAdapter from '../../src/deploy/adapters/rsync.js';
import {
  createTempWorkspace,
  listFilesRecursive,
  writeFixtureBuild,
  writeProjectConfig,
} from './helpers.js';

test('deploy validates target and adapter options before running build and hints ./name on unknown bare target', async (t) => {
  const { projectRoot } = await createTempWorkspace(t);
  await writeProjectConfig(projectRoot, {
    deploy: {
      broken: { plugin: 'folder', options: { path: '' } },
    },
  });

  let buildCalls = 0;
  const build = async () => { buildCalls += 1; };

  await assert.rejects(
    () => deploy({ projectRoot, target: 'missing', build }),
    (err) => err instanceof DeployError && err.code === 'TARGET_NOT_FOUND' && err.stage === 'config' && err.hint.includes('./missing'),
  );
  assert.equal(buildCalls, 0);

  await assert.rejects(
    () => deploy({ projectRoot, target: 'broken', build }),
    (err) => err instanceof DeployError && err.code === 'INVALID_DESTINATION' && err.stage === 'validate',
  );
  assert.equal(buildCalls, 0);
});

test('deploy runs build once by default and supports custom paths.output with --skip-build without build/WP', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const destDir = path.join(root, 'published');

  await writeProjectConfig(projectRoot, {
    paths: { output: 'build/site' },
    deploy: {
      default: { plugin: 'folder', options: { path: destDir } },
    },
  });

  let buildCalls = 0;
  const logs = [];
  const result1 = await deploy({
    projectRoot,
    log: (line) => logs.push(line),
    build: async ({ paths }) => {
      buildCalls += 1;
      assert.equal(paths.output, path.join(projectRoot, 'build', 'site'));
      await writeFixtureBuild(
        projectRoot,
        { 'index.html': '<h1>Custom Output</h1>', 'guide/intro/index.html': '<p>Nested</p>' },
        { outputRel: 'build/site' },
      );
    },
  });

  assert.equal(buildCalls, 1);
  assert.equal(result1.buildExecuted, true);
  assert.equal(result1.mode, 'replace');
  assert.ok(logs.some((l) => l.includes('Destination: default (folder ->')));
  assert.equal(await fs.readFile(path.join(destDir, 'index.html'), 'utf8'), '<h1>Custom Output</h1>');

  // --skip-build succeeds without invoking a failing build hook or requiring inputInventory
  const result2 = await deploy({
    projectRoot,
    skipBuild: true,
    build: async () => { throw new Error('must not build on --skip-build'); },
  });
  assert.equal(result2.buildExecuted, false);
  assert.equal(result2.skipBuild, true);
  assert.equal(result2.fileCount, 2);
});

test('--skip-build rejects missing, preview, per-file preview, tampered, extra, missing, output mismatch, and symlinks; allowPreview works only when opted in', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const destDir = path.join(root, 'site');

  await writeProjectConfig(projectRoot, {
    deploy: { default: { plugin: 'folder', options: { path: destDir } } },
  });

  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'MANIFEST_MISSING',
  );

  // Preview manifest rejected by deploy, allowed only by verifyBuildManifest({ allowPreview: true })
  const { outputDir: previewOut } = await writeFixtureBuild(projectRoot, { 'index.html': '<h1>Draft</h1>' }, { preview: true });
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'PREVIEW_BUILD_REJECTED',
  );
  const previewSnapshot = await verifyBuildManifest({ projectRoot, outputDir: previewOut, allowPreview: true });
  assert.equal(previewSnapshot.preview, true);
  assert.equal(previewSnapshot.files.length, 1);

  // Per-entry preview flag
  await writeFixtureBuild(
    projectRoot,
    { 'index.html': '<h1>Home</h1>', 'draft/index.html': '<h1>Secret</h1>' },
    { preview: false, previewFilePaths: ['draft/index.html'] },
  );
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'PREVIEW_BUILD_REJECTED' && err.message.includes('draft/index.html'),
  );

  // Extra untracked file, missing file, same-size tampered file, symlink inside output
  const { outputDir } = await writeFixtureBuild(projectRoot, { 'index.html': '<h1>OK</h1>' });
  await fs.writeFile(path.join(outputDir, 'stray.html'), 'extra');
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'MANIFEST_MISMATCH' && err.message.includes('extra'),
  );
  await fs.unlink(path.join(outputDir, 'stray.html'));

  await fs.unlink(path.join(outputDir, 'index.html'));
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'MANIFEST_MISMATCH' && err.message.includes('missing'),
  );

  await fs.writeFile(path.join(outputDir, 'index.html'), '<h1>NO</h1>');
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'MANIFEST_MISMATCH' && err.message.includes('modified'),
  );

  await writeFixtureBuild(projectRoot, { 'index.html': '<h1>OK</h1>' });
  await fs.symlink('/etc/hosts', path.join(outputDir, 'leak.txt'));
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'OUTPUT_SYMLINK',
  );
  await fs.unlink(path.join(outputDir, 'leak.txt'));

  // Output path mismatch
  await writeProjectConfig(projectRoot, {
    paths: { output: 'custom-out' },
    deploy: { default: { plugin: 'folder', options: { path: destDir } } },
  });
  await fs.mkdir(path.join(projectRoot, 'custom-out'), { recursive: true });
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'MANIFEST_OUTPUT_MISMATCH',
  );

  // Symlink escape on outputDir rejected directly by verifyBuildManifest
  const escapedParent = path.join(root, 'outside-parent');
  await fs.mkdir(path.join(escapedParent, 'site'), { recursive: true });
  await fs.symlink(escapedParent, path.join(projectRoot, 'escaped-link'));
  await assert.rejects(
    () => verifyBuildManifest({ projectRoot, outputDir: path.join(projectRoot, 'escaped-link', 'site') }),
    (err) => err instanceof DeployError && err.code === 'OUTPUT_SYMLINK_ESCAPE',
  );
});

test('direct folder destinations support paths, ~/, backslashes, isolated state, unrelated files, and reject overlap/symlinks', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const fakeHome = path.join(root, 'home');
  await fs.mkdir(fakeHome, { recursive: true });
  const env = { ...process.env, HOME: fakeHome };

  assert.equal(isDirectFolderTarget('.'), true);
  assert.equal(isDirectFolderTarget('..'), true);
  assert.equal(isDirectFolderTarget('./out'), true);
  assert.equal(isDirectFolderTarget('../site'), true);
  assert.equal(isDirectFolderTarget('~/site'), true);
  assert.equal(isDirectFolderTarget('..\\site'), true);
  assert.equal(isDirectFolderTarget('/tmp/site'), true);
  assert.equal(isDirectFolderTarget('live'), false);

  // Works even when gutendocs.json does NOT exist yet
  await writeFixtureBuild(projectRoot, { 'index.html': '<h1>Direct v1</h1>', 'old.html': '<p>old</p>' });

  // Overlap and symlink destinations rejected before transfer
  const symlinkDest = path.join(root, 'link-dest');
  const realDest = path.join(root, 'real-dest');
  await fs.mkdir(realDest, { recursive: true });
  await fs.symlink(realDest, symlinkDest);

  for (const [badTarget, expectedCode] of [
    ['.', 'OVERLAPPING_DESTINATION'],
    ['..', 'OVERLAPPING_DESTINATION'],
    ['./nested', 'OVERLAPPING_DESTINATION'],
    ['~', 'UNSAFE_DESTINATION'],
    [fakeHome, 'UNSAFE_DESTINATION'],
    [symlinkDest, 'SYMLINK_ESCAPE'],
  ]) {
    await assert.rejects(
      () => deploy({ projectRoot, target: badTarget, skipBuild: true, env }),
      (err) => err instanceof DeployError && err.code === expectedCode,
      `Expected direct target "${badTarget}" to fail with ${expectedCode}`,
    );
  }

  // Deploy via ../direct-a (default replaces dedicated folder; --no-delete retains destination-only files)
  const directA = path.join(root, 'direct-a');
  await fs.mkdir(directA, { recursive: true });
  await fs.writeFile(path.join(directA, 'keep-manual.txt'), 'manual');

  const logsA = [];
  const resA = await deploy({ projectRoot, target: '../direct-a', skipBuild: true, noDelete: true, env, log: (l) => logsA.push(l) });
  assert.equal(resA.direct, true);
  assert.equal(resA.plugin, 'folder');
  assert.equal(resA.mode, 'no-delete');
  assert.ok(logsA.some((l) => l.includes(directA) && l.includes('(folder)')));
  assert.deepEqual(await listFilesRecursive(directA), ['index.html', 'keep-manual.txt', 'old.html']);

  // Deploy via ~/tilde-site and backslash ..\\direct-b
  await deploy({ projectRoot, target: '~/tilde-site', skipBuild: true, env });
  await deploy({ projectRoot, target: '..\\direct-b', skipBuild: true, env });
  assert.equal(await fs.readFile(path.join(fakeHome, 'tilde-site', 'index.html'), 'utf8'), '<h1>Direct v1</h1>');
  assert.equal(await fs.readFile(path.join(root, 'direct-b', 'index.html'), 'utf8'), '<h1>Direct v1</h1>');

  // Default full replacement on direct-a removes stale files while leaving direct-b sibling untouched
  await writeFixtureBuild(projectRoot, { 'index.html': '<h1>Direct v2</h1>' });
  const repA = await deploy({ projectRoot, target: '../direct-a', skipBuild: true, env });
  assert.equal(repA.mode, 'replace');
  assert.deepEqual(await listFilesRecursive(directA), ['index.html']);
  assert.equal(await fs.readFile(path.join(root, 'direct-b', 'old.html'), 'utf8'), '<p>old</p>');
});

test('target inference selects sole folder/rsync target, prefers default, rejects ambiguity, and never implicitly selects command', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const destA = path.join(root, 'site-a');
  const destB = path.join(root, 'site-b');
  await writeFixtureBuild(projectRoot, { 'index.html': '<h1>Hello</h1>' });

  // 1. No targets configured -> TARGET_NOT_FOUND with ../site hint
  await writeProjectConfig(projectRoot, { deploy: {} });
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'TARGET_NOT_FOUND' && err.hint.includes('../site'),
  );

  // 2. Sole non-command target inferred automatically and printed
  await writeProjectConfig(projectRoot, {
    deploy: { staging: { plugin: 'folder', options: { path: destA } } },
  });
  const logs = [];
  const soleRes = await deploy({ projectRoot, skipBuild: true, log: (l) => logs.push(l) });
  assert.equal(soleRes.target, 'staging');
  assert.ok(logs.some((l) => l.includes('Destination: staging (folder ->')));

  // 3. Multiple targets without default -> TARGET_AMBIGUOUS listing all choices before build
  let buildCalls = 0;
  await writeProjectConfig(projectRoot, {
    deploy: {
      prod: { plugin: 'folder', options: { path: destB } },
      staging: { plugin: 'folder', options: { path: destA } },
    },
  });
  await assert.rejects(
    () => deploy({ projectRoot, build: async () => { buildCalls += 1; } }),
    (err) => err instanceof DeployError && err.code === 'TARGET_AMBIGUOUS' && err.message.includes('prod') && err.message.includes('staging'),
  );
  assert.equal(buildCalls, 0);

  // 4. Multiple targets WITH default -> selects default
  await writeProjectConfig(projectRoot, {
    deploy: {
      default: { plugin: 'folder', options: { path: destB } },
      staging: { plugin: 'folder', options: { path: destA } },
    },
  });
  const defRes = await deploy({ projectRoot, skipBuild: true });
  assert.equal(defRes.target, 'default');
  assert.equal(await fs.readFile(path.join(destB, 'index.html'), 'utf8'), '<h1>Hello</h1>');

  // 5. Command target NEVER runs implicitly even when sole OR named "default"
  await writeProjectConfig(projectRoot, {
    deploy: {
      publish: { plugin: 'command', options: { command: process.execPath, args: ['-e', 'process.exit(0)'] } },
    },
  });
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'EXPLICIT_TARGET_REQUIRED' && err.hint.includes('gutendocs deploy publish'),
  );

  await writeProjectConfig(projectRoot, {
    deploy: {
      default: { plugin: 'command', options: { command: process.execPath, args: ['-e', 'process.exit(0)'] } },
    },
  });
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'EXPLICIT_TARGET_REQUIRED' && err.hint.includes('gutendocs deploy default'),
  );
});

test('explicit command target runs once with shell:false in verified output, supports dry-run/abort/redaction, rejects --delete, writes no state', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const recordPath = path.join(root, 'recorded.json');
  const scriptPath = path.join(root, 'record-cmd.mjs');
  const envSecret = 'z9x8c7v6b5n4m3_cmd_secret_token';

  await fs.writeFile(
    scriptPath,
    `import fs from 'node:fs';
const out = { cwd: process.cwd(), argv: process.argv.slice(2), hasIndex: fs.existsSync('index.html') };
fs.writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify(out));
console.log('published ok token=' + (process.env.MY_API_SECRET || ''));
if (process.argv.includes('--fail')) { console.error('err ' + (process.env.MY_API_SECRET || '')); process.exit(42); }
if (process.argv.includes('--sleep')) { setTimeout(() => {}, 10000); }
`,
    'utf8',
  );

  const { outputDir } = await writeFixtureBuild(projectRoot, { 'index.html': '<h1>Cmd</h1>' });
  const indexHashBefore = await hashFileSha256(path.join(outputDir, 'index.html'));

  await writeProjectConfig(projectRoot, {
    deploy: {
      pub: { plugin: 'command', options: { command: process.execPath, args: [scriptPath, '--site', '$(echo nope)', 'a;b'] } },
      fail: { plugin: 'command', options: { command: process.execPath, args: [scriptPath, '--fail'] } },
      slow: { plugin: 'command', options: { command: process.execPath, args: [scriptPath, '--sleep'] } },
      missing: { plugin: 'command', options: { command: path.join(root, 'no-such-bin'), args: [] } },
    },
  });

  // 1. Retired --delete and unsupported --no-delete are rejected before build
  let buildCalls = 0;
  await assert.rejects(
    () => deploy({ projectRoot, target: 'pub', delete: true, build: async () => { buildCalls += 1; } }),
    (err) => err instanceof DeployError && err.code === 'DELETE_FLAG_RETIRED' && err.stage === 'validate' && err.hint.includes('--no-delete'),
  );
  await assert.rejects(
    () => deploy({ projectRoot, target: 'pub', noDelete: true, build: async () => { buildCalls += 1; } }),
    (err) => err instanceof DeployError && err.code === 'NO_DELETE_UNSUPPORTED' && err.stage === 'validate',
  );
  assert.equal(buildCalls, 0);

  // 2. --dry-run reports plan without spawning
  const dryLogs = [];
  const dryRes = await deploy({ projectRoot, target: 'pub', skipBuild: true, dryRun: true, log: (l) => dryLogs.push(l) });
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.mode, 'command');
  assert.ok(dryLogs.some((l) => l.includes('[dry-run] command')));
  await assert.rejects(() => fs.stat(recordPath), { code: 'ENOENT' });

  // 3. Explicit run executes in verified output with shell:false, redacts logs, writes no deploy state
  const logs = [];
  const res = await deploy({
    projectRoot,
    target: 'pub',
    skipBuild: true,
    env: { ...process.env, MY_API_SECRET: envSecret },
    log: (l) => logs.push(l),
  });
  assert.equal(res.mode, 'command');
  assert.equal(res.result.exitCode, 0);
  await assert.rejects(() => fs.stat(path.join(projectRoot, '.gutendocs', 'deploy-state')), { code: 'ENOENT' });

  const recorded = JSON.parse(await fs.readFile(recordPath, 'utf8'));
  assert.equal(recorded.cwd, await fs.realpath(outputDir));
  assert.equal(recorded.hasIndex, true);
  assert.deepEqual(recorded.argv, ['--site', '$(echo nope)', 'a;b']);
  assert.ok(logs.some((l) => l.includes('published ok') && l.includes('[REDACTED]') && !l.includes(envSecret)));
  assert.equal(await hashFileSha256(path.join(outputDir, 'index.html')), indexHashBefore);

  // 4. Non-zero exit propagates as COMMAND_FAILED with redacted stderr
  let failErr;
  try {
    await deploy({ projectRoot, target: 'fail', skipBuild: true, env: { ...process.env, MY_API_SECRET: envSecret } });
    assert.fail('Expected command failure');
  } catch (err) {
    failErr = err;
  }
  assert.ok(failErr instanceof DeployError && failErr.code === 'COMMAND_FAILED');
  assert.ok(!inspect(failErr, { depth: 5 }).includes(envSecret));

  // 5. Missing executable -> COMMAND_NOT_FOUND
  await assert.rejects(
    () => deploy({ projectRoot, target: 'missing', skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'COMMAND_NOT_FOUND',
  );

  // 6. AbortSignal terminates running command -> DEPLOY_ABORTED
  const controller = new AbortController();
  const slowPromise = deploy({ projectRoot, target: 'slow', skipBuild: true, signal: controller.signal });
  setTimeout(() => controller.abort(), 80);
  await assert.rejects(
    () => slowPromise,
    (err) => err instanceof DeployError && err.code === 'DEPLOY_ABORTED',
  );
});

test('retired sftp, custom plugins, and host-specific redirects fail cleanly before build with migration guidance', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const destDir = path.join(root, 'site');

  await writeProjectConfig(projectRoot, {
    deploy: {
      legacySftp: undefined,
      'legacy-sftp': { plugin: 'sftp', options: { host: 'example.com', path: '~/site' } },
      'legacy-custom': { plugin: 'my-cdn', options: { bucket: 'docs' } },
      'legacy-htaccess': { plugin: 'folder', redirects: 'htaccess', options: { path: destDir } },
      'legacy-netlify': { plugin: 'folder', redirects: '_redirects', options: { path: destDir } },
      'legacy-opt-redir': { plugin: 'folder', options: { path: destDir, redirects: 'htaccess' } },
    },
  });

  // Config remains loadable so editing still works during migration
  const cfg = loadConfig(projectRoot);
  assert.ok(cfg.deploy['legacy-sftp']);

  let buildCalls = 0;
  const build = async () => { buildCalls += 1; };

  await assert.rejects(
    () => deploy({ projectRoot, target: 'legacy-sftp', build }),
    (err) =>
      err instanceof DeployError &&
      err.code === 'RETIRED_PLUGIN' &&
      err.stage === 'config' &&
      err.message.includes('deploy.legacy-sftp.plugin') &&
      err.hint.includes('rsync') &&
      err.hint.includes('command'),
  );

  await assert.rejects(
    () => deploy({ projectRoot, target: 'legacy-custom', build }),
    (err) =>
      err instanceof DeployError &&
      err.code === 'RETIRED_PLUGIN' &&
      err.stage === 'config' &&
      err.message.includes('deploy.legacy-custom.plugin') &&
      err.hint.includes('command'),
  );

  for (const targetName of ['legacy-htaccess', 'legacy-netlify', 'legacy-opt-redir']) {
    await assert.rejects(
      () => deploy({ projectRoot, target: targetName, build }),
      (err) =>
        err instanceof DeployError &&
        err.code === 'RETIRED_REDIRECTS' &&
        err.stage === 'config' &&
        err.message.includes(`deploy.${targetName}.redirects`) &&
        err.hint.includes('portable HTML redirects'),
    );
  }
  assert.equal(buildCalls, 0);
});

test('rejects options.delete in gutendocs.json and plaintext secrets in config', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const destDir = path.join(root, 'site');

  await writeProjectConfig(projectRoot, {
    deploy: {
      'bad-delete': { plugin: 'folder', options: { path: destDir, delete: true } },
      'bad-password': { plugin: 'rsync', options: { host: 'example.com', path: '~/site', password: 'hunter2' } },
      'bad-url-cred': { plugin: 'command', options: { command: 'curl', args: ['https://user:supersecret@cdn.example.com'] } },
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
    () => deploy({ projectRoot, target: 'bad-url-cred', skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'PLAINTEXT_SECRET_FORBIDDEN',
  );

  assert.throws(
    () => folderAdapter.validate({ path: destDir, delete: true }),
    (err) => err instanceof DeployError && err.code === 'UNKNOWN_OPTION',
  );
  assert.throws(
    () => rsyncAdapter.validate({ host: 'hetzner', path: '~/site', delete: true }),
    (err) => err instanceof DeployError && err.code === 'UNKNOWN_OPTION',
  );
});

test('collectInputInventory and checkInputInventoryFreshness detect all relevant source, config, stat, and mode changes', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const pagesDir = path.join(projectRoot, 'docs', 'pages');
  const extraThemeDir = path.join(root, 'bundled-theme');
  await fs.mkdir(pagesDir, { recursive: true });
  await fs.mkdir(extraThemeDir, { recursive: true });
  const indexMd = path.join(pagesDir, 'index.md');
  await fs.writeFile(indexMd, '# Hello World\n', 'utf8');
  await fs.writeFile(path.join(extraThemeDir, 'theme.json'), '{"version":3}\n', 'utf8');
  await writeProjectConfig(projectRoot, { title: 'Freshness Site' });

  const config = loadConfig(projectRoot);
  const inv = collectInputInventory(config, { mode: 'public', toolVersion: '1.0.0', extraRoots: [extraThemeDir] });
  const { manifest } = await writeFixtureBuild(projectRoot, { 'index.html': '<h1>Hi</h1>' }, { inputInventory: inv });

  // Unchanged -> fresh
  assert.deepEqual(
    checkInputInventoryFreshness(projectRoot, manifest, { config, mode: 'public', toolVersion: '1.0.0', extraRoots: [extraThemeDir] }),
    { fresh: true },
  );

  // Legacy manifest without inputInventory -> stale
  assert.equal(
    checkInputInventoryFreshness(projectRoot, { ...manifest, inputInventory: undefined }, { config }).fresh,
    false,
  );

  // Mode switch -> stale
  assert.equal(
    checkInputInventoryFreshness(projectRoot, manifest, { config, mode: 'drafts', toolVersion: '1.0.0', extraRoots: [extraThemeDir] }).fresh,
    false,
  );

  // Tool version change -> stale
  assert.equal(
    checkInputInventoryFreshness(projectRoot, manifest, { config, mode: 'public', toolVersion: '1.0.1', extraRoots: [extraThemeDir] }).fresh,
    false,
  );

  // Same-size edit with restored mtime -> ctimeNs change catches it!
  const beforeStat = await fs.stat(indexMd);
  await fs.writeFile(indexMd, '# Hello Earth\n', 'utf8');
  await fs.utimes(indexMd, beforeStat.atime, beforeStat.mtime);
  assert.equal(
    checkInputInventoryFreshness(projectRoot, manifest, { config, mode: 'public', toolVersion: '1.0.0', extraRoots: [extraThemeDir] }).fresh,
    false,
  );

  // Re-collect inventory after edit, then test new nested page & missing optional root creation
  const inv2 = collectInputInventory(config, { mode: 'public', toolVersion: '1.0.0', extraRoots: [extraThemeDir] });
  const manifest2 = { ...manifest, inputInventory: inv2 };
  assert.equal(
    checkInputInventoryFreshness(projectRoot, manifest2, { config, mode: 'public', toolVersion: '1.0.0', extraRoots: [extraThemeDir] }).fresh,
    true,
  );

  const nestedDir = path.join(pagesDir, 'guide');
  await fs.mkdir(nestedDir, { recursive: true });
  await fs.writeFile(path.join(nestedDir, 'new.md'), '# New\n', 'utf8');
  assert.equal(
    checkInputInventoryFreshness(projectRoot, manifest2, { config, mode: 'public', toolVersion: '1.0.0', extraRoots: [extraThemeDir] }).fresh,
    false,
  );
  await fs.rm(nestedDir, { recursive: true, force: true });

  // Creating previously absent optional themes/ directory invalidates freshness
  const themesDir = path.join(projectRoot, 'themes');
  await fs.mkdir(themesDir, { recursive: true });
  assert.equal(
    checkInputInventoryFreshness(projectRoot, manifest2, { config, mode: 'public', toolVersion: '1.0.0', extraRoots: [extraThemeDir] }).fresh,
    false,
  );
  await fs.rm(themesDir, { recursive: true, force: true });

  // Editing extraRoot file invalidates freshness
  await fs.writeFile(path.join(extraThemeDir, 'theme.json'), '{"version":4}\n', 'utf8');
  assert.equal(
    checkInputInventoryFreshness(projectRoot, manifest2, { config, mode: 'public', toolVersion: '1.0.0', extraRoots: [extraThemeDir] }).fresh,
    false,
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
