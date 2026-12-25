import assert from 'node:assert/strict';
import { cpSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  assertNoForbiddenTextInTree,
  assertRestoreStrategy,
  BUILD_INDEX_URL,
  CONFIG_INDEX_URL,
  createIsolatedEnv,
  createSiteFixture,
  normalizeDist,
  publishedBaselineKeys,
  readSpawnLog,
  runSubprocess,
  verifyPublishedBaselineOffline,
} from './wp-baseline-helpers.js';

describe('GD-37 E2E 1a: cold start capture and warm hit', () => {
  let iso = null;
  let projS1Template = null;
  let projS1Cold = null;
  let projS1Warm = null;

  before(() => {
    iso = createIsolatedEnv('s1-cold', { copySuiteArchive: true, useSharedWarmCache: false });
    projS1Template = createSiteFixture(path.join(iso.rootDir, 'proj-s1'), {
      label: 'S1',
      sentinel: 'GD37_S1_MARKER',
      draftSentinel: 'GD37_S1_DRAFT',
      themeSlug: 'custom-s1-theme',
      pluginSlug: 'custom-s1-plugin',
    });
    projS1Cold = path.join(iso.rootDir, 'proj-s1-cold');
    projS1Warm = path.join(iso.rootDir, 'proj-s1-warm');
    cpSync(projS1Template, projS1Cold, { recursive: true, preserveTimestamps: true });
    cpSync(projS1Template, projS1Warm, { recursive: true, preserveTimestamps: true });
  });

  after(() => {
    iso?.cleanup();
  });

  async function runS1ColdBuild() {
    const spawnLogCold = path.join(iso.rootDir, 'spawns-cold.jsonl');
    const timingColdPath = path.join(iso.rootDir, 'timing-cold.json');
    const coldRes = await runSubprocess(`
      import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
      import { runBuild } from ${JSON.stringify(BUILD_INDEX_URL)};
      await runBuild({ config: loadConfig(${JSON.stringify(projS1Cold)}), includeDrafts: false });
    `, { ...iso.env, GD37_TIMING_FILE: timingColdPath }, { observeSpawnsLog: spawnLogCold });

    assert.equal(coldRes.code, 0, coldRes.stderr);
    const coldSpawns = readSpawnLog(spawnLogCold);
    assert.equal(coldSpawns.length, 1, 'Empty baseline must launch Playground exactly once');
    assert.equal(coldSpawns[0].installMode, 'download-and-install');
    assert.equal(coldSpawns[0].blueprintSteps.some((s) => s.hasCapture), true, 'Cold start must run capture step');

    const coldTimings = JSON.parse(readFileSync(timingColdPath, 'utf8'));
    assert.equal(coldTimings.baselineMode, 'cold-capture');
    const coldDist = path.join(projS1Cold, 'dist');
    assert.equal(readFileSync(path.join(coldDist, 'index.html'), 'utf8').includes('GD37_S1_MARKER'), true);
    assertNoForbiddenTextInTree(coldDist, ['baseline.invalid']);
    assert.deepEqual(
      readdirSync(iso.tmpDir).filter((n) => n.startsWith('gutendocs-run-')),
      [],
      'sessionDir must be cleaned up on stop',
    );
    assert.deepEqual(existsSync(path.join(iso.baselineCacheDir, '.locks')) ? readdirSync(path.join(iso.baselineCacheDir, '.locks')) : [], []);
    iso.saveArchivesToSuite();

    const entries = publishedBaselineKeys(iso.baselineCacheDir);
    assert.equal(entries.length, 1);
    const entryDir = path.join(iso.baselineCacheDir, entries[0]);
    const manifest = JSON.parse(readFileSync(path.join(entryDir, 'manifest.json'), 'utf8'));
    verifyPublishedBaselineOffline(entryDir, entries[0], manifest.wpVersion, iso.wpArchiveCacheDir);
  }

  it('cold start with cached archive and empty baseline launches Playground once and publishes verified sanitized baseline', { timeout: 180_000 }, async () => {
    await runS1ColdBuild();
  });

  it('warm hit in a fresh process skips installer and capture, reports restore strategy, and matches cold-capture output', { timeout: 120_000 }, async () => {
    if (!existsSync(path.join(projS1Cold, 'dist'))) {
      await runS1ColdBuild();
    }
    const spawnLogWarm = path.join(iso.rootDir, 'spawns-warm.jsonl');
    const timingWarmPath = path.join(iso.rootDir, 'timing-warm.json');
    const warmRes = await runSubprocess(`
      import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
      import { runBuild } from ${JSON.stringify(BUILD_INDEX_URL)};
      await runBuild({ config: loadConfig(${JSON.stringify(projS1Warm)}), includeDrafts: false });
    `, { ...iso.env, GD37_TIMING_FILE: timingWarmPath }, { observeSpawnsLog: spawnLogWarm });

    assert.equal(warmRes.code, 0, warmRes.stderr);
    const warmSpawns = readSpawnLog(spawnLogWarm);
    assert.equal(warmSpawns.length, 1);
    assert.equal(warmSpawns[0].installMode, 'do-not-attempt-installing');
    assert.equal(warmSpawns[0].blueprintSteps.some((s) => s.hasCapture), false, 'Warm hit must skip capture step');

    const warmTimings = JSON.parse(readFileSync(timingWarmPath, 'utf8'));
    assert.equal(warmTimings.baselineMode, 'warm');
    assertRestoreStrategy(warmTimings.restoreStrategy, 'Scenario 1 warm hit');
    assert.deepEqual(
      readdirSync(iso.tmpDir).filter((n) => n.startsWith('gutendocs-run-')),
      [],
      'sessionDir must be cleaned up on stop',
    );
    const warmDist = path.join(projS1Warm, 'dist');
    assertNoForbiddenTextInTree(warmDist, ['baseline.invalid']);
    assert.deepEqual(normalizeDist(projS1Warm), normalizeDist(projS1Cold));
  });
});
