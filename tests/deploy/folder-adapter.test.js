import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  DeployError,
  deploy,
  getDeployStatePath,
} from '../../src/deploy/index.js';
import {
  createTempWorkspace,
  listFilesRecursive,
  writeFixtureBuild,
  writeProjectConfig,
} from './helpers.js';

test('folder adapter deploys nested files, supports --dry-run, additive updates, exclusions, and safe --delete', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const destDir = path.join(root, 'site');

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
    'guides/getting-started/index.html': '<p>Start</p>',
    'assets/style.css': 'body { color: #111; }',
    'assets/style.css.map': '{"mappings":""}',
    'internal/secret.html': '<p>Hidden</p>',
    'legacy/old.html': '<p>Old page</p>',
    'keep-later-excluded.txt': 'initially deployed',
  });

  // 1. --delete fails before any prior state exists
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true, delete: true }),
    (err) => err instanceof DeployError && err.code === 'DELETE_REQUIRES_PRIOR_STATE',
  );

  // 2. --dry-run reports planned additions without creating destination or state
  /** @type {string[]} */
  const dryLogs = [];
  const dryRes = await deploy({
    projectRoot,
    skipBuild: true,
    dryRun: true,
    log: (m) => dryLogs.push(m),
  });
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.stateUpdated, false);
  assert.deepEqual(dryRes.result.added, [
    'assets/style.css',
    'guides/getting-started/index.html',
    'index.html',
    'keep-later-excluded.txt',
    'legacy/old.html',
  ]);
  await assert.rejects(() => fs.stat(destDir), { code: 'ENOENT' });
  await assert.rejects(() => fs.stat(getDeployStatePath(projectRoot, 'default')), { code: 'ENOENT' });

  // 3. Real deploy creates nested files and leaves no temp artifacts
  const res1 = await deploy({ projectRoot, skipBuild: true });
  assert.equal(res1.stateUpdated, true);
  assert.deepEqual(await listFilesRecursive(destDir), [
    'assets/style.css',
    'guides/getting-started/index.html',
    'index.html',
    'keep-later-excluded.txt',
    'legacy/old.html',
  ]);

  // Add an unmanaged file to destination (must NEVER be deleted!)
  await fs.writeFile(path.join(destDir, 'robots-manual.txt'), 'User-agent: *\n');
  await fs.writeFile(path.join(destDir, 'legacy', 'manual-note.txt'), 'keep me');

  // 4. Additive deploy (without --delete): removes legacy/old.html from build, adds new-page/index.html,
  //    updates index.html. Additive deploy must keep legacy/old.html on disk AND preserve it in tracked state!
  await writeFixtureBuild(projectRoot, {
    'index.html': '<h1>v2</h1>',
    'guides/getting-started/index.html': '<p>Start</p>',
    'assets/style.css': 'body { color: #111; }',
    'new-page/index.html': '<p>New</p>',
    'keep-later-excluded.txt': 'initially deployed',
  });

  const res2 = await deploy({ projectRoot, skipBuild: true });
  assert.deepEqual(res2.result.added, ['new-page/index.html']);
  assert.deepEqual(res2.result.updated, ['index.html']);
  assert.deepEqual(res2.result.deleted, []);
  assert.equal(await fs.readFile(path.join(destDir, 'legacy/old.html'), 'utf8'), '<p>Old page</p>');

  // 5. Subsequent --delete deploy after an additive deploy:
  //    exclude keep-later-excluded.txt and omit both legacy/old.html and new-page/index.html from v3 build.
  //    Both legacy/old.html (retained across additive deploy!) and new-page/index.html must be deleted,
  //    while unmanaged files and keep-later-excluded.txt remain untouched!
  await writeProjectConfig(projectRoot, {
    deploy: {
      default: {
        plugin: 'folder',
        options: { path: '../site', exclude: ['**/*.map', 'internal/', 'keep-later-excluded.txt'] },
      },
    },
  });
  await writeFixtureBuild(projectRoot, {
    'index.html': '<h1>v3</h1>',
    'guides/getting-started/index.html': '<p>Start</p>',
    'assets/style.css': 'body { color: #111; }',
  });

  // --dry-run --delete reports both planned deletions without touching files
  const dryDel = await deploy({ projectRoot, skipBuild: true, dryRun: true, delete: true });
  assert.deepEqual(dryDel.result.deleted, ['legacy/old.html', 'new-page/index.html']);
  assert.equal(await fs.readFile(path.join(destDir, 'legacy/old.html'), 'utf8'), '<p>Old page</p>');

  // Real --delete removes BOTH legacy/old.html and new-page/index.html; keeps unmanaged & excluded files!
  const delRes = await deploy({ projectRoot, skipBuild: true, delete: true });
  assert.deepEqual(delRes.result.deleted, ['legacy/old.html', 'new-page/index.html']);
  assert.deepEqual(await listFilesRecursive(destDir), [
    'assets/style.css',
    'guides/getting-started/index.html',
    'index.html',
    'keep-later-excluded.txt',
    'legacy/manual-note.txt',
    'robots-manual.txt',
  ]);
  assert.equal(await fs.readFile(path.join(destDir, 'index.html'), 'utf8'), '<h1>v3</h1>');
  assert.equal(await fs.readFile(path.join(destDir, 'keep-later-excluded.txt'), 'utf8'), 'initially deployed');
  assert.equal(await fs.readFile(path.join(destDir, 'robots-manual.txt'), 'utf8'), 'User-agent: *\n');

  // 5. Changing destination path refuses --delete until a fresh non-delete deploy establishes state
  const otherDest = path.join(root, 'site-2');
  await writeProjectConfig(projectRoot, {
    deploy: {
      default: { plugin: 'folder', options: { path: otherDest } },
    },
  });
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true, delete: true }),
    (err) => err instanceof DeployError && err.code === 'DELETE_REQUIRES_PRIOR_STATE',
  );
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

  // Symlink placed inside destination directory pointing outside
  const outsideFile = path.join(root, 'outside.txt');
  await fs.writeFile(outsideFile, 'do not overwrite');
  await fs.symlink(outsideFile, path.join(realTarget, 'index.html'));

  await assert.rejects(
    () => deploy({ projectRoot, target: 'valid-target', skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'SYMLINK_ESCAPE',
  );
  assert.equal(await fs.readFile(outsideFile, 'utf8'), 'do not overwrite');
});

test('folder adapter aborts cleanly mid-deploy, reports affectedFiles, leaves no temp files, and preserves prior state', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const destDir = path.join(root, 'abort-site');

  await writeProjectConfig(projectRoot, {
    deploy: {
      default: { plugin: 'folder', options: { path: destDir } },
    },
  });

  // Establish prior v1 state
  await writeFixtureBuild(projectRoot, { 'initial.html': '<h1>v1</h1>' });
  await deploy({ projectRoot, skipBuild: true });
  const stateBefore = await fs.readFile(getDeployStatePath(projectRoot, 'default'), 'utf8');

  // Prepare v2 with many sizable files and abort deterministically once the first page file is renamed into destDir (no fs.watch inotify handle needed)
  /** @type {Record<string, string>} */
  const v2Files = { 'initial.html': '<h1>v1</h1>' };
  for (let i = 0; i < 40; i += 1) {
    v2Files[`page-${String(i).padStart(2, '0')}.html`] = 'x'.repeat(65536);
  }
  await writeFixtureBuild(projectRoot, v2Files);

  const controller = new AbortController();
  let sawTransferredPage = false;
  const progress = {
    start() {},
    update(metric) {
      if (!controller.signal.aborted && metric?.current >= 1) {
        const entries = readdirSync(destDir);
        if (entries.some((name) => name.startsWith('page-') && !name.includes('.gutendocs-tmp-'))) {
          sawTransferredPage = true;
          controller.abort();
        }
      }
    },
    done() {},
    interrupt(fn) {
      return fn();
    },
  };

  let caught;
  try {
    await deploy({ projectRoot, skipBuild: true, signal: controller.signal, progress });
    assert.fail('Expected mid-deploy abort to throw');
  } catch (err) {
    caught = err;
  }

  assert.equal(sawTransferredPage, true);
  assert.ok(caught instanceof DeployError);
  assert.equal(caught.code, 'DEPLOY_ABORTED');
  assert.ok(caught.affectedFiles.length >= 1, `Expected >= 1 affected file, got ${caught.affectedFiles.length}`);
  assert.ok(caught.affectedFiles.length < 40, `Expected partial deploy (< 40), got ${caught.affectedFiles.length}`);

  // Zero leftover temp files and prior deploy state completely unchanged
  const remaining = await listFilesRecursive(destDir);
  assert.ok(remaining.every((f) => !f.includes('.gutendocs-tmp-')));
  const stateAfter = await fs.readFile(getDeployStatePath(projectRoot, 'default'), 'utf8');
  assert.equal(stateAfter, stateBefore);
});
