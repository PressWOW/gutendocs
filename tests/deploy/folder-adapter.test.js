import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { DeployError, deploy } from '../../src/deploy/index.js';
import {
  createTempWorkspace,
  listFilesRecursive,
  writeFixtureBuild,
  writeProjectConfig,
} from './helpers.js';

test('folder default mode does full fresh replacement, removes private/removed pages & assets, preserves siblings, and keeps prior site intact on failure', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const destDir = path.join(root, 'site');
  const siblingFile = path.join(root, 'sibling.txt');
  const siblingDir = path.join(root, 'sibling-dir');
  await fs.writeFile(siblingFile, 'keep sibling file');
  await fs.mkdir(siblingDir, { recursive: true });
  await fs.writeFile(path.join(siblingDir, 'note.txt'), 'keep sibling dir');

  await writeProjectConfig(projectRoot, {
    deploy: {
      default: {
        plugin: 'folder',
        options: {
          path: '../site',
          exclude: ['**/*.map', 'internal/'],
        },
      },
    },
  });

  await writeFixtureBuild(projectRoot, {
    'index.html': '<h1>v1</h1>',
    'secret-later/index.html': '<p>Published in v1</p>',
    'assets/hero.svg': '<svg>v1</svg>',
    'assets/style.css.map': '{"mappings":""}',
    'internal/hidden.html': '<p>Excluded</p>',
  });

  // 1. --dry-run does not create destination
  const dryLogs = [];
  const dryRes = await deploy({
    projectRoot,
    skipBuild: true,
    dryRun: true,
    log: (m) => dryLogs.push(m),
  });
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.mode, 'replace');
  assert.deepEqual(dryRes.result.copied, [
    'assets/hero.svg',
    'index.html',
    'secret-later/index.html',
  ]);
  await assert.rejects(() => fs.stat(destDir), { code: 'ENOENT' });

  // 2. First real deploy creates full replacement tree with zero deploy-state files
  const res1 = await deploy({ projectRoot, skipBuild: true });
  assert.equal(res1.mode, 'replace');
  assert.deepEqual(await listFilesRecursive(destDir), [
    'assets/hero.svg',
    'index.html',
    'secret-later/index.html',
  ]);
  await assert.rejects(
    () => fs.stat(path.join(projectRoot, '.gutendocs', 'deploy-state')),
    { code: 'ENOENT' },
  );

  // 3. Identical redeploy performs a fresh copy (new inode on replacement tree)
  const inoBefore = (await fs.stat(path.join(destDir, 'index.html'))).ino;
  const resSame = await deploy({ projectRoot, skipBuild: true });
  assert.equal(resSame.result.copied.length, 3);
  const inoAfter = (await fs.stat(path.join(destDir, 'index.html'))).ino;
  assert.notEqual(inoAfter, inoBefore, 'identical redeploy must perform a fresh copy');

  // 4. Published -> private (secret-later removed) and removed asset (assets/hero.svg removed) are removed cleanly
  await writeFixtureBuild(projectRoot, {
    'index.html': '<h1>v2</h1>',
  });
  const res2 = await deploy({ projectRoot, skipBuild: true });
  assert.deepEqual(res2.result.copied, ['index.html']);
  assert.deepEqual(await listFilesRecursive(destDir), ['index.html']);
  assert.equal(await fs.readFile(path.join(destDir, 'index.html'), 'utf8'), '<h1>v2</h1>');

  // 5. Failed transfer before swap leaves previous destination 100% intact and cleans sibling staging dir
  await writeFixtureBuild(projectRoot, { 'index.html': '<h1>v3-broken</h1>', 'extra.html': '<p>x</p>' });
  await assert.rejects(
    () =>
      deploy({
        projectRoot,
        skipBuild: true,
        beforeSwapHook: async () => {
          throw new Error('simulated mid-transfer failure');
        },
      }),
    (err) => err instanceof DeployError && err.code === 'DEPLOY_FAILED',
  );
  assert.deepEqual(await listFilesRecursive(destDir), ['index.html']);
  assert.equal(await fs.readFile(path.join(destDir, 'index.html'), 'utf8'), '<h1>v2</h1>');
  const parentEntries = await fs.readdir(root);
  assert.ok(parentEntries.every((name) => !name.includes('.gutendocs-stage-')));

  // 6. Sibling files and directories outside dedicated site dir are untouched
  assert.equal(await fs.readFile(siblingFile, 'utf8'), 'keep sibling file');
  assert.equal(await fs.readFile(path.join(siblingDir, 'note.txt'), 'utf8'), 'keep sibling dir');
});

test('folder --no-delete overwrites matching files, retains .htaccess and destination-only files, warns explicitly, and fails before writing on file/dir conflicts', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const destDir = path.join(root, 'site-nodelete');
  await fs.mkdir(destDir, { recursive: true });
  await fs.writeFile(path.join(destDir, '.htaccess'), 'Header set X-Content-Type-Options nosniff\n');
  await fs.writeFile(path.join(destDir, 'legacy.html'), '<p>Previously published</p>');
  await fs.writeFile(path.join(destDir, 'index.html'), '<h1>Old</h1>');

  await writeProjectConfig(projectRoot, {
    deploy: {
      default: { plugin: 'folder', options: { path: '../site-nodelete' } },
    },
  });

  await writeFixtureBuild(projectRoot, {
    'index.html': '<h1>Fresh</h1>',
    'guide/index.html': '<p>Guide</p>',
  });

  // 1. --no-delete overwrites matching files, keeps .htaccess and legacy.html, and emits explicit stale-files warning
  const logs = [];
  const res = await deploy({
    projectRoot,
    skipBuild: true,
    noDelete: true,
    log: (m) => logs.push(m),
  });
  assert.equal(res.mode, 'no-delete');
  assert.equal(res.noDelete, true);
  assert.ok(
    logs.some((line) => /Warning:.*--no-delete/i.test(line) && /remain accessible/i.test(line)),
    `Expected explicit stale-files warning, got: ${JSON.stringify(logs)}`,
  );
  assert.deepEqual(await listFilesRecursive(destDir), [
    '.htaccess',
    'guide/index.html',
    'index.html',
    'legacy.html',
  ]);
  assert.equal(await fs.readFile(path.join(destDir, 'index.html'), 'utf8'), '<h1>Fresh</h1>');
  assert.equal(
    await fs.readFile(path.join(destDir, '.htaccess'), 'utf8'),
    'Header set X-Content-Type-Options nosniff\n',
  );

  // 2. File/directory type conflict fails BEFORE writing ANY file (index.html stays "<h1>Fresh</h1>")
  await fs.mkdir(path.join(destDir, 'conflict-file'), { recursive: true });
  await writeFixtureBuild(projectRoot, {
    'a-first.html': '<p>Must not be written</p>',
    'index.html': '<h1>Must not overwrite</h1>',
    'conflict-file': 'file colliding with existing dir',
  });
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true, noDelete: true }),
    (err) => err instanceof DeployError && err.code === 'DESTINATION_CONFLICT',
  );
  assert.equal(await fs.readFile(path.join(destDir, 'index.html'), 'utf8'), '<h1>Fresh</h1>');
  await assert.rejects(() => fs.stat(path.join(destDir, 'a-first.html')), { code: 'ENOENT' });

  // 3. Parent segment is a file where a directory is needed -> fails before writing
  await fs.rm(path.join(destDir, 'conflict-file'), { recursive: true, force: true });
  await fs.writeFile(path.join(destDir, 'nested'), 'blocking regular file');
  await writeFixtureBuild(projectRoot, {
    'a-first.html': '<p>Must not be written</p>',
    'nested/page.html': '<p>Conflict</p>',
  });
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true, noDelete: true }),
    (err) => err instanceof DeployError && err.code === 'DESTINATION_CONFLICT',
  );
  await assert.rejects(() => fs.stat(path.join(destDir, 'a-first.html')), { code: 'ENOENT' });
});

test('folder adapter rejects root, overlapping project/build destinations, and symlink escapes', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  await writeFixtureBuild(projectRoot, { 'index.html': '<h1>Safe</h1>' });

  const realTarget = path.join(root, 'real-target');
  const symlinkDest = path.join(root, 'link-dest');
  await fs.mkdir(realTarget, { recursive: true });
  await fs.symlink(realTarget, symlinkDest);

  await writeProjectConfig(projectRoot, {
    deploy: {
      'root-dest': { plugin: 'folder', options: { path: '/' } },
      'project-self': { plugin: 'folder', options: { path: '.' } },
      'project-parent': { plugin: 'folder', options: { path: '..' } },
      'project-sub': { plugin: 'folder', options: { path: 'nested-out' } },
      'build-dist': { plugin: 'folder', options: { path: 'dist' } },
      'symlink-target': { plugin: 'folder', options: { path: symlinkDest } },
      'valid-target': { plugin: 'folder', options: { path: realTarget } },
    },
  });

  for (const [targetName, expectedCode] of [
    ['root-dest', 'UNSAFE_DESTINATION'],
    ['project-self', 'OVERLAPPING_DESTINATION'],
    ['project-parent', 'OVERLAPPING_DESTINATION'],
    ['project-sub', 'OVERLAPPING_DESTINATION'],
    ['build-dist', 'OVERLAPPING_DESTINATION'],
    ['symlink-target', 'SYMLINK_ESCAPE'],
  ]) {
    await assert.rejects(
      () => deploy({ projectRoot, target: targetName, skipBuild: true }),
      (err) => err instanceof DeployError && err.code === expectedCode,
      `Expected ${targetName} to fail with ${expectedCode}`,
    );
  }

  // Symlink placed inside destination directory rejected in --no-delete mode
  const outsideFile = path.join(root, 'outside.txt');
  await fs.writeFile(outsideFile, 'do not overwrite');
  await fs.symlink(outsideFile, path.join(realTarget, 'index.html'));

  await assert.rejects(
    () => deploy({ projectRoot, target: 'valid-target', skipBuild: true, noDelete: true }),
    (err) => err instanceof DeployError && err.code === 'SYMLINK_ESCAPE',
  );
  assert.equal(await fs.readFile(outsideFile, 'utf8'), 'do not overwrite');
});

test('folder adapter aborts cleanly during staging without modifying previous destination', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const destDir = path.join(root, 'abort-site');

  await writeProjectConfig(projectRoot, {
    deploy: {
      default: { plugin: 'folder', options: { path: destDir } },
    },
  });

  await writeFixtureBuild(projectRoot, { 'initial.html': '<h1>v1</h1>' });
  await deploy({ projectRoot, skipBuild: true });

  const v2Files = { 'initial.html': '<h1>v2</h1>' };
  for (let i = 0; i < 40; i += 1) {
    v2Files[`page-${String(i).padStart(2, '0')}.html`] = 'x'.repeat(65536);
  }
  await writeFixtureBuild(projectRoot, v2Files);

  const controller = new AbortController();
  const progress = {
    start() {},
    update(metric) {
      if (!controller.signal.aborted && metric?.current >= 2) {
        controller.abort();
      }
    },
    done() {},
  };

  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true, signal: controller.signal, progress }),
    (err) => err instanceof DeployError && err.code === 'DEPLOY_ABORTED',
  );

  // Previous destination must stay completely intact and no staging dirs left behind
  assert.deepEqual(await listFilesRecursive(destDir), ['initial.html']);
  assert.equal(await fs.readFile(path.join(destDir, 'initial.html'), 'utf8'), '<h1>v1</h1>');
  const parentEntries = await fs.readdir(root);
  assert.ok(parentEntries.every((name) => !name.includes('.gutendocs-stage-')));
});

test('folder adapter copies >16 nested files concurrently in replace and --no-delete modes while enforcing 0644 permissions and deterministic copied order', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const destDir = path.join(root, 'concurrent-site');
  await writeProjectConfig(projectRoot, {
    deploy: { default: { plugin: 'folder', options: { path: destDir } } },
  });

  const fixture = {};
  for (let i = 0; i < 24; i += 1) {
    fixture[`sec-${i % 4}/page-${String(i).padStart(2, '0')}.html`] = `<p>page-${i}</p>`;
  }
  await writeFixtureBuild(projectRoot, fixture);

  // Give a source file restrictive 0600 permissions to verify copied output still gets 0644
  const sampleRel = 'sec-0/page-00.html';
  await fs.chmod(path.join(projectRoot, 'dist', sampleRel), 0o600);

  const expected = Object.keys(fixture).sort();
  const repRes = await deploy({ projectRoot, skipBuild: true });
  assert.deepEqual(repRes.result.copied, expected);
  assert.equal((await fs.stat(path.join(destDir, sampleRel))).mode & 0o777, 0o644);

  const noDelRes = await deploy({ projectRoot, skipBuild: true, noDelete: true });
  assert.deepEqual(noDelRes.result.copied, expected);
  assert.equal((await fs.stat(path.join(destDir, sampleRel))).mode & 0o777, 0o644);
  assert.equal(await fs.readFile(path.join(destDir, 'sec-3/page-23.html'), 'utf8'), '<p>page-23</p>');
});
