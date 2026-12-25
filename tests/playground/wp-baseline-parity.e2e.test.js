import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { runBuild } from '../../src/build/index.js';
import { loadConfig } from '../../src/config/index.js';
import { BUILD_MANIFEST_RELATIVE_PATH } from '../../src/deploy/index.js';
import {
  assertNoForbiddenTextInTree,
  BUILD_INDEX_URL,
  CONFIG_INDEX_URL,
  createIsolatedEnv,
  createSiteFixture,
  listFilesRecursive,
  normalizeDist,
  publishedBaselineKeys,
  queryBuiltPagefind,
  readSpawnLog,
  REPO_ROOT,
  runSubprocess,
  seedIsolatedWarmBaseline,
  snapshotDigests,
  TINY_PNG_A,
  TINY_PNG_B,
  withProcessEnv,
} from './wp-baseline-helpers.js';

// =============================================================================
// Suite 6: Output parity (bypass vs warm), drafts, mutations, rollback, leak checks
// (Browser warm editor round-trip is verified inside tests/playground/gd29-refresh-browser.test.js)
// =============================================================================
describe('GD-37 E2E 6: warm-vs-bypass-vs-first-use build output parity, mutations, rollback, and leak checks', () => {
  let iso = null;
  let projTemplate = null;
  let projBypass = null;
  let projWarm = null;

  before(async () => {
    iso = createIsolatedEnv('s6', { useSharedWarmCache: true });
    projTemplate = createSiteFixture(path.join(iso.rootDir, 'p-template'), {
      label: 'Parity',
      sentinel: 'qxmvzkrbtplw',
      draftSentinel: 'zplqnrwmkbvx',
      themeSlug: 'parity-theme',
      themePhp: false,
      pluginSlug: 'parity-plugin',
      withImage: { name: 'pic.png', bytes: TINY_PNG_A },
      aliases: ['/old-home/'],
      extraPage: true,
      extraOrder: 2,
    });
    const cfg = JSON.parse(readFileSync(path.join(projTemplate, 'gutendocs.json'), 'utf8'));
    cfg.siteUrl = 'https://docs.example.com/';
    writeFileSync(path.join(projTemplate, 'gutendocs.json'), JSON.stringify(cfg, null, 2));
    writeFileSync(path.join(projTemplate, 'docs', 'pages', 'assets', 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"></svg>');
    mkdirSync(path.join(projTemplate, 'blocks', 'gd37-badge'), { recursive: true });
    writeFileSync(path.join(projTemplate, 'blocks', 'gd37-badge', 'block.json'), JSON.stringify({ apiVersion: 3, name: 'docs/gd37-badge', title: 'Badge', category: 'text', attributes: {}, editorScript: 'file:./editor.js' }));
    writeFileSync(path.join(projTemplate, 'blocks', 'gd37-badge', 'editor.js'), '/* gd37 badge v1 */\n');

    projBypass = path.join(iso.rootDir, 'p-bypass');
    projWarm = path.join(iso.rootDir, 'p-warm');
    for (const dest of [projBypass, projWarm]) {
      cpSync(projTemplate, dest, { recursive: true, preserveTimestamps: true });
    }
    await seedIsolatedWarmBaseline(iso, projTemplate);
  }, { timeout: 180_000 });

  after(() => {
    iso?.cleanup();
  });

  it('bypass and warm builds produce identical multi-page dist output and manifests with zero cache or draft leaks', { timeout: 180_000 }, async () => {
    const bypassIso = createIsolatedEnv('s6-bypass', { useSharedWarmCache: false });
    try {
      const bypassLog = path.join(bypassIso.rootDir, 's6-bypass.jsonl');
      const warmLog = path.join(iso.rootDir, 's6-warm.jsonl');

      const bRes = await runSubprocess(`
        import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
        import { runBuild } from ${JSON.stringify(BUILD_INDEX_URL)};
        await runBuild({ config: loadConfig(${JSON.stringify(projBypass)}), includeDrafts: false });
      `, { ...bypassIso.env, GUTENDOCS_DISABLE_WP_BASELINE: '1' }, { observeSpawnsLog: bypassLog });
      assert.equal(bRes.code, 0, bRes.stderr);
      assert.deepEqual(publishedBaselineKeys(bypassIso.baselineCacheDir), []);
      bypassIso.saveArchivesToSuite();
      const bypass = normalizeDist(projBypass);

      await seedIsolatedWarmBaseline(iso, projWarm);
      const wRes = await runSubprocess(`
        import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
        import { runBuild } from ${JSON.stringify(BUILD_INDEX_URL)};
        await runBuild({ config: loadConfig(${JSON.stringify(projWarm)}), includeDrafts: false });
      `, iso.env, { observeSpawnsLog: warmLog });
      assert.equal(wRes.code, 0, wRes.stderr);
      assert.equal(readSpawnLog(warmLog)[0].installMode, 'do-not-attempt-installing', 'Warm build must skip installer');
      const warm = normalizeDist(projWarm);

      assert.deepEqual(warm.files, bypass.files);
      assert.deepEqual(warm.digests, bypass.digests);
      assert.deepEqual(warm.manifest, bypass.manifest);
      assertNoForbiddenTextInTree(path.join(projWarm, 'dist'), ['baseline.invalid', '.sqlite', 'wp-baselines', 'zplqnrwmkbvx']);
    } finally {
      bypassIso.cleanup();
    }
  });

  it('draft-preview warm build matches bypass output byte-for-byte', { timeout: 180_000 }, async () => {
    const bypassDraftIso = createIsolatedEnv('s6-draft-bypass', { useSharedWarmCache: false });
    const draftBypassProj = path.join(iso.rootDir, 'p-draft-bypass');
    const draftWarmProj = path.join(iso.rootDir, 'p-draft-warm');
    cpSync(projTemplate, draftBypassProj, { recursive: true, preserveTimestamps: true });
    cpSync(projTemplate, draftWarmProj, { recursive: true, preserveTimestamps: true });
    try {
      await withProcessEnv({ ...bypassDraftIso.env, GUTENDOCS_DISABLE_WP_BASELINE: '1' }, async () => {
        await runBuild({ config: loadConfig(draftBypassProj), includeDrafts: true });
      });
      assert.deepEqual(publishedBaselineKeys(bypassDraftIso.baselineCacheDir), []);
      bypassDraftIso.saveArchivesToSuite();

      await seedIsolatedWarmBaseline(iso, draftWarmProj);
      await withProcessEnv(iso.env, async () => {
        await runBuild({ config: loadConfig(draftWarmProj), includeDrafts: true });
      });

      const bypassDraft = normalizeDist(draftBypassProj);
      const warmDraft = normalizeDist(draftWarmProj);
      assert.deepEqual(warmDraft.digests, bypassDraft.digests);
      assert.equal(readFileSync(path.join(draftWarmProj, 'dist', 'secret-draft', 'index.html'), 'utf8').includes('zplqnrwmkbvx'), true);
    } finally {
      bypassDraftIso.cleanup();
    }
  });

  it('warm rebuild reflects 1-line edit, page deletion, config/theme/plugin/block/image/redirect mutations and updates Pagefind tokens', { timeout: 120_000 }, async () => {
    const mutatedProj = path.join(iso.rootDir, 'p-mutated');
    cpSync(projTemplate, mutatedProj, { recursive: true, preserveTimestamps: true });
    await seedIsolatedWarmBaseline(iso, mutatedProj);

    writeFileSync(
      path.join(mutatedProj, 'docs', 'pages', 'index.md'),
      readFileSync(path.join(mutatedProj, 'docs', 'pages', 'index.md'), 'utf8')
        .replace('qxmvzkrbtplw', 'wjfnchdygspq')
        .replace('/old-home/', '/renamed-home/'),
    );
    rmSync(path.join(mutatedProj, 'docs', 'pages', 'extra.md'));
    const warmCfg = JSON.parse(readFileSync(path.join(mutatedProj, 'gutendocs.json'), 'utf8'));
    warmCfg.title = 'GD-37 Mutated Title';
    writeFileSync(path.join(mutatedProj, 'gutendocs.json'), JSON.stringify(warmCfg, null, 2));
    writeFileSync(path.join(mutatedProj, 'docs', 'pages', 'assets', 'pic.png'), TINY_PNG_B);
    writeFileSync(path.join(mutatedProj, 'themes', 'parity-theme', 'templates', 'index.html'), '<!-- wp:group {"tagName":"main"} --><main class="wp-block-group" data-theme-v2="yes"><!-- wp:site-title /--><!-- wp:post-title {"level":1} /--><!-- wp:post-content /--></main><!-- /wp:group -->\n');
    writeFileSync(path.join(mutatedProj, 'plugins', 'parity-plugin', 'parity-plugin.php'), `<?php\n/*\n * Plugin Name: parity-plugin\n */\ndefined('ABSPATH') || exit;\nadd_action('init', function () { update_option('gd37_plugin_opt', 'v2'); });\n`);
    writeFileSync(path.join(mutatedProj, 'blocks', 'gd37-badge', 'editor.js'), '/* gd37 badge v2 */\n');

    await withProcessEnv(iso.env, async () => {
      await runBuild({ config: loadConfig(mutatedProj), includeDrafts: false });
    });

    assert.equal(existsSync(path.join(mutatedProj, 'dist', 'extra', 'index.html')), false);
    assert.equal(existsSync(path.join(mutatedProj, 'dist', 'old-home', 'index.html')), false);
    assert.equal(existsSync(path.join(mutatedProj, 'dist', 'renamed-home', 'index.html')), true);
    const mutatedHome = readFileSync(path.join(mutatedProj, 'dist', 'index.html'), 'utf8');
    assert.match(mutatedHome, /GD-37 Mutated Title/);
    assert.match(mutatedHome, /data-theme-v2="yes"/);
    assert.equal(mutatedHome.includes('wjfnchdygspq'), true);
    assert.equal(mutatedHome.includes('qxmvzkrbtplw'), false);
    const assetFiles = listFilesRecursive(path.join(mutatedProj, 'dist', 'assets'));
    const pngMatch = assetFiles.find((f) => f.startsWith('pic-') && f.endsWith('.png'));
    assert.ok(pngMatch && readFileSync(path.join(mutatedProj, 'dist', 'assets', pngMatch)).equals(TINY_PNG_B));
    assert.ok((await queryBuiltPagefind(path.join(mutatedProj, 'dist'), 'wjfnchdygspq')).length >= 1);
    assert.equal((await queryBuiltPagefind(path.join(mutatedProj, 'dist'), 'qxmvzkrbtplw')).length, 0);
    assert.equal((await queryBuiltPagefind(path.join(mutatedProj, 'dist'), 'zplqnrwmkbvx')).length, 0);
  });

  it('failed build preserves prior dist output byte-for-byte and repository tracks zero caches, SQLite files, or secrets', { timeout: 90_000 }, async () => {
    const rollbackProj = path.join(iso.rootDir, 'p-rollback');
    cpSync(projTemplate, rollbackProj, { recursive: true, preserveTimestamps: true });
    await seedIsolatedWarmBaseline(iso, rollbackProj);

    const warmDistDir = path.join(projWarm, 'dist');
    const warmManifestPath = path.join(projWarm, BUILD_MANIFEST_RELATIVE_PATH);
    await withProcessEnv(iso.env, async () => {
      if (existsSync(path.join(warmDistDir, 'index.html')) && existsSync(warmManifestPath)) {
        // Reuse Case 6.1's warm build output to avoid a redundant warm boot.
        cpSync(warmDistDir, path.join(rollbackProj, 'dist'), { recursive: true, preserveTimestamps: true });
        cpSync(path.join(projWarm, '.gutendocs'), path.join(rollbackProj, '.gutendocs'), { recursive: true, preserveTimestamps: true });
      } else {
        // Fallback for isolated --only execution when Case 6.1 did not run.
        await runBuild({ config: loadConfig(rollbackProj), includeDrafts: false });
      }
      const goodDistDigests = snapshotDigests(path.join(rollbackProj, 'dist'));
      writeFileSync(path.join(rollbackProj, 'docs', 'pages', 'broken.md'), '---\ntitle: Broken\nparent: does-not-exist\n---\n\nFail.\n');
      await assert.rejects(() => runBuild({ config: loadConfig(rollbackProj), includeDrafts: false }));
      assert.deepEqual(snapshotDigests(path.join(rollbackProj, 'dist')), goodDistDigests);
    });

    const tracked = execFileSync('git', ['ls-files'], { cwd: REPO_ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);
    assert.deepEqual(
      tracked.filter((f) => /wp-baselines|\.sqlite3?(?:-wal|-shm|-journal)?$|\.locks\/|\.staging-|\.quarantine-|(?:^|\/)\.env(?:\.|$)/i.test(f)),
      [],
      'Git must never track baseline caches, SQLite DBs, locks, or secrets',
    );
  });
});
