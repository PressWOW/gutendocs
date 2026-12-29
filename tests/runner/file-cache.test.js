import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  computeProjectState,
  evaluateCheckCache,
  invalidateCheckCache,
  resolveCheckCacheDir,
} from './check-cache.js';
import {
  computeFileInputHashes,
  invalidateFileCacheEntries,
  isFileCacheable,
  lookupFileCache,
  needsResolvedWpVersion,
  readFileCache,
  recordFileCachePasses,
} from './file-cache.js';
import {
  cloneFixtureRepo,
  hasInternalBinScripts,
  withTempDirAsync,
  writeFile,
} from './fixture-helpers.js';

function appendMarkerTest(repoDir, relPath, markerName, failFlagName = null) {
  const failSnippet = failFlagName
    ? `if (m && existsSync(path.join(m, ${JSON.stringify(failFlagName)}))) throw new Error(${JSON.stringify(`${markerName} failed`)});`
    : '';
  writeFile(
    repoDir,
    relPath,
    `import { appendFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
test(${JSON.stringify(markerName)}, () => {
  const m = process.env.GD_FX_MARKERS_DIR;
  if (m) appendFileSync(path.join(m, ${JSON.stringify(`${markerName}.log`)}), 'ran\\n');
  ${failSnippet}
});
`,
  );
}

test('two-sided merge escalating to --full reuses unchanged per-file cache entries and upgrades tree cache', { skip: !hasInternalBinScripts }, async () => {
  const fx = await cloneFixtureRepo({ preChecked: false, prefix: 'gd-fc-merge-' });
  try {
    const { repoDir, env, cacheDir, markerDir } = fx;
    const unrelatedLog = path.join(markerDir, 'unrelated.log');
    const helpLog = path.join(markerDir, 'help.log');
    const deliveryLog = path.join(markerDir, 'delivery.log');
    const skillE2eLog = path.join(markerDir, 'skill-e2e.log');

    // Add stub WP version helpers so Tier 2 e2e.test.js can be per-file cached too
    writeFile(
      repoDir,
      'src/playground/wp-version.js',
      `export async function resolveWordPressVersion() { return { resolved: '6.8.1' }; }
export function findAnyCachedWordPressVersion() { return '6.8.1'; }
`,
    );
    writeFile(
      repoDir,
      'src/config/index.js',
      `export function isValidExactWordPressVersion(v) { return /^\\d+\\.\\d+(?:\\.\\d+)?$/.test(String(v)); }
`,
    );
    writeFile(repoDir, 'src/cli/help.js', 'export const help = "v1";\n');
    writeFile(repoDir, 'bin/deploy', '#!/usr/bin/env bash\necho deploy1\n');
    writeFile(repoDir, 'tests/hygiene.test.js', 'import test from "node:test"; test("hyg", () => {});\n');
    appendMarkerTest(repoDir, 'tests/skill/skill-build.e2e.test.js', 'skill-e2e');
    appendMarkerTest(repoDir, 'tests/installer/unrelated.test.js', 'unrelated');
    appendMarkerTest(repoDir, 'tests/cli/help.test.js', 'help');
    appendMarkerTest(repoDir, 'tests/installer/delivery.test.js', 'delivery');
    fx.git(['add', '.']);
    fx.git(['commit', '-m', 'seed file-cache merge repo']);

    // Initial full check populates tree cache + per-file cache and stamps HEAD for push
    fx.resetMarkers();
    const initRes = await fx.runCmdAsync('bash', ['bin/check', '--full']);
    assert.equal(initRes.status, 0, initRes.stderr + initRes.stdout);
    fx.git(['push', '-u', 'origin', 'main']);
    assert.equal(fx.countLines(unrelatedLog), 1);
    assert.equal(fx.countLines(helpLog), 1);
    assert.equal(fx.countLines(deliveryLog), 1);
    assert.equal(fx.countLines(skillE2eLog), 1);
    assert.equal(fx.countLines(fx.tier2Marker), 1);
    assert.equal(fx.countLines(fx.tier1Marker), 1);

    const fileCache = readFileCache(cacheDir);
    assert.ok(fileCache.entries['tests/installer/unrelated.test.js']?.length === 1);
    assert.ok(fileCache.entries['tests/build/e2e.test.js']?.length === 1);
    assert.equal(fileCache.entries['tests/baseline.test.js'], undefined);
    assert.equal(fileCache.entries['tests/hygiene.test.js'], undefined);

    // Branch feat touches src/cli/help.js; main touches bin/deploy -> 2-sided merge escalates to --full
    fx.git(['checkout', '-b', 'feat-help']);
    writeFile(repoDir, 'src/cli/help.js', 'export const help = "v2";\n');
    fx.git(['add', 'src/cli/help.js']);
    fx.git(['commit', '-m', 'update help']);

    fx.git(['checkout', 'main']);
    writeFile(repoDir, 'bin/deploy', '#!/usr/bin/env bash\necho deploy2\n');
    fx.git(['add', 'bin/deploy']);
    fx.git(['commit', '-m', 'update bin/deploy']);
    const mainSha = fx.git(['rev-parse', 'HEAD']).trim();
    fx.git(['update-ref', 'refs/remotes/origin/main', mainSha]);
    fx.git(['merge', '--no-ff', '--no-edit', 'feat-help']);
    const mergedTree = fx.git(['rev-parse', 'HEAD^{tree}']).trim();

    fx.resetMarkers();
    rmSync(unrelatedLog, { force: true });
    rmSync(helpLog, { force: true });
    rmSync(deliveryLog, { force: true });
    rmSync(skillE2eLog, { force: true });
    const mergeCheck = await fx.runCmdAsync('bash', ['bin/check']);
    assert.equal(mergeCheck.status, 0, mergeCheck.stderr + mergeCheck.stdout);
    assert.match(mergeCheck.stdout, /mode=full/);
    assert.match(mergeCheck.stdout, /Reusing \d+ already-verified test file/);
    assert.equal(fx.countLines(unrelatedLog), 0, 'unrelated Tier 1 file must be reused from per-file cache');
    assert.equal(fx.countLines(fx.tier2Marker), 0, 'unchanged Tier 2 file must be reused from per-file cache');
    assert.equal(fx.countLines(skillE2eLog), 0, 'unchanged skill-build.e2e must be reused from per-file cache');
    assert.equal(fx.countLines(helpLog), 1, 'help-affected test must re-run');
    assert.equal(fx.countLines(deliveryLog), 1, 'bin/deploy-affected test must re-run');
    assert.equal(fx.countLines(fx.tier1Marker), 1, 'non-file-cacheable baseline.test.js must always re-run');

    // Tree cache is now upgraded to fullPassed: true so repeat --full skips everything
    const treeDoc = JSON.parse(readFileSync(path.join(cacheDir, `${mergedTree}.json`), 'utf8'));
    const envState = computeProjectState(repoDir, env);
    assert.equal(treeDoc.entries[envState.envKey].fullPassed, true);

    fx.resetMarkers();
    rmSync(unrelatedLog, { force: true });
    rmSync(helpLog, { force: true });
    rmSync(deliveryLog, { force: true });
    const repeatFull = await fx.runCmdAsync('bash', ['bin/check', '--full']);
    assert.equal(repeatFull.status, 0, repeatFull.stderr + repeatFull.stdout);
    assert.equal(fx.countLines(fx.tier1Marker), 0);
    assert.equal(fx.countLines(fx.tier2Marker), 0);
    assert.equal(fx.countLines(unrelatedLog), 0);
    assert.equal(fx.countLines(helpLog), 0);
    assert.equal(fx.countLines(deliveryLog), 0);
  } finally {
    fx.cleanup();
  }
});

test('failing run invalidates ONLY failed file hash while preserving unrelated passing file cache', { skip: !hasInternalBinScripts }, async () => {
  const fx = await cloneFixtureRepo({ preChecked: false, prefix: 'gd-fc-fail-iso-' });
  try {
    const { repoDir, cacheDir, markerDir } = fx;
    const passALog = path.join(markerDir, 'pass-a.log');
    const failBLog = path.join(markerDir, 'fail-b.log');
    const failBFlag = path.join(markerDir, 'fail-b-flag');

    appendMarkerTest(repoDir, 'tests/installer/pass-a.test.js', 'pass-a');
    appendMarkerTest(repoDir, 'tests/cli/fail-b.test.js', 'fail-b', 'fail-b-flag');
    fx.git(['add', '.']);
    fx.git(['commit', '-m', 'add pass-a and fail-b']);

    // Populate tree cache + per-file cache and stamp HEAD for push
    const first = await fx.runCmdAsync('bash', ['bin/check', '--full']);
    assert.equal(first.status, 0, first.stderr + first.stdout);
    fx.git(['push', '-u', 'origin', 'main']);
    const cacheBefore = readFileCache(cacheDir);
    assert.equal(cacheBefore.entries['tests/installer/pass-a.test.js'].length, 1);
    assert.equal(cacheBefore.entries['tests/cli/fail-b.test.js'].length, 1);

    // Forced failing run on fail-b invalidates fail-b only and leaves pass-a cached
    writeFileSync(failBFlag, '1', 'utf8');
    fx.resetMarkers();
    rmSync(passALog, { force: true });
    rmSync(failBLog, { force: true });
    const forcedFail = await fx.runCmdAsync('bash', ['bin/check', '--full', '--force']);
    assert.notEqual(forcedFail.status, 0);
    assert.equal(fx.countLines(passALog), 1);
    assert.equal(fx.countLines(failBLog), 2);

    const cacheAfterFail = readFileCache(cacheDir);
    assert.equal(cacheAfterFail.entries['tests/installer/pass-a.test.js']?.length, 1, 'unrelated passing file must stay cached');
    assert.equal(cacheAfterFail.entries['tests/cli/fail-b.test.js'], undefined, 'failed file hash must be removed');

    // Once fixed, non-forced --full skips pass-a via per-file cache and re-runs fail-b + baseline
    rmSync(failBFlag, { force: true });
    fx.resetMarkers();
    rmSync(passALog, { force: true });
    rmSync(failBLog, { force: true });
    const recover = await fx.runCmdAsync('bash', ['bin/check', '--full']);
    assert.equal(recover.status, 0, recover.stderr + recover.stdout);
    assert.equal(fx.countLines(passALog), 0, 'pass-a must be reused from per-file cache');
    assert.equal(fx.countLines(failBLog), 1, 'invalidated fail-b must re-run');
    assert.equal(fx.countLines(fx.tier1Marker), 1, 'non-file-cacheable baseline must re-run');
  } finally {
    fx.cleanup();
  }
});

test('partial failing run records freshly passed per-file hashes while refusing tree cache and stamp', { skip: !hasInternalBinScripts }, async () => {
  const fx = await cloneFixtureRepo({ preChecked: false, prefix: 'gd-fc-partial-fail-' });
  try {
    const { repoDir, cacheDir, markerDir } = fx;
    const freshPassLog = path.join(markerDir, 'fresh-pass.log');
    const freshFailLog = path.join(markerDir, 'fresh-fail.log');
    const freshFailFlag = path.join(markerDir, 'fresh-fail-flag');
    const stampPath = path.join(repoDir, '.git', 'check-passed');

    appendMarkerTest(repoDir, 'tests/installer/fresh-pass.test.js', 'fresh-pass');
    appendMarkerTest(repoDir, 'tests/cli/fresh-fail.test.js', 'fresh-fail', 'fresh-fail-flag');
    fx.git(['add', '.']);
    fx.git(['commit', '-m', 'add fresh-pass and fresh-fail']);
    const headSha = fx.git(['rev-parse', 'HEAD']).trim();
    const treeSha = fx.git(['rev-parse', 'HEAD^{tree}']).trim();
    const treeCachePath = path.join(cacheDir, `${treeSha}.json`);

    writeFileSync(freshFailFlag, '1', 'utf8');
    const failRun = await fx.runCmdAsync('bash', ['bin/check', '--full']);
    assert.notEqual(failRun.status, 0);
    assert.equal(fx.countLines(freshPassLog), 1);
    assert.equal(fx.countLines(freshFailLog), 2);
    assert.equal(existsSync(stampPath), false, 'failing run must not stamp HEAD');
    assert.equal(existsSync(treeCachePath), false, 'failing run must not write tree cache');

    const partialCache = readFileCache(cacheDir);
    assert.equal(
      partialCache.entries['tests/installer/fresh-pass.test.js']?.length,
      1,
      'freshly passed cacheable file must be recorded on partial failure',
    );
    assert.equal(
      partialCache.entries['tests/cli/fresh-fail.test.js'],
      undefined,
      'failed file must not be cached',
    );
    assert.equal(
      partialCache.entries['tests/baseline.test.js'],
      undefined,
      'non-file-cacheable baseline must not be cached',
    );

    rmSync(freshFailFlag, { force: true });
    fx.resetMarkers();
    rmSync(freshPassLog, { force: true });
    rmSync(freshFailLog, { force: true });
    const passRun = await fx.runCmdAsync('bash', ['bin/check', '--full']);
    assert.equal(passRun.status, 0, passRun.stderr + passRun.stdout);
    assert.equal(fx.countLines(freshPassLog), 0, 'fresh-pass must be reused from partial file cache');
    assert.equal(fx.countLines(freshFailLog), 1, 'previously failed fresh-fail must re-run');
    assert.equal(fx.countLines(fx.tier1Marker), 1, 'non-file-cacheable baseline must re-run');
    assert.equal(existsSync(treeCachePath), true, 'clean passing run must write tree cache');
    assert.equal(readFileSync(stampPath, 'utf8').trim(), headSha, 'clean passing run must stamp HEAD');
  } finally {
    fx.cleanup();
  }
});

test('file-cache invalidates exact dependency, fixture, lockfile, deletion, new unmapped file, WP version, and Chromium identity inputs', async () => {
  const fx = await cloneFixtureRepo({ preChecked: false, prefix: 'gd-fc-inputs-' });
  try {
    const { repoDir, env } = fx;
    const chromeV1 = { path: '/opt/chrome', size: 1000, mtimeMs: 10 };
    const chromeV2 = { path: '/opt/chrome', size: 1001, mtimeMs: 20 };

    writeFile(repoDir, 'src/build/toc.js', 'export const toc = 1;\n');
    writeFile(repoDir, 'src/widget/leaf.js', 'export const leaf = 1;\n');
    writeFile(repoDir, 'src/widget/consumer.js', "import { leaf } from './leaf.js'; export const c = leaf;\n");
    writeFile(repoDir, 'tests/fixtures/my-fx/data.txt', 'fixture-v1\n');
    writeFile(repoDir, 'tests/unit/a.test.js', 'import test from "node:test"; test("a", () => {});\n');
    writeFile(
      repoDir,
      'tests/unit/b.test.js',
      `import { toc } from '../../src/build/toc.js'; import test from 'node:test'; test('b', () => toc);\n`,
    );
    writeFile(
      repoDir,
      'tests/unit/widget.test.js',
      `import { c } from '../../src/widget/consumer.js'; import test from 'node:test'; test('w', () => c);\n`,
    );
    writeFile(
      repoDir,
      'tests/unit/fixture-user.test.js',
      `import path from 'node:path'; import test from 'node:test'; const p = path.join('fixtures', 'my-fx'); test('fx', () => p);\n`,
    );
    writeFile(repoDir, 'tests/blocks/code-copy-browser.test.js', 'import test from "node:test"; test("cc", () => {});\n');
    writeFile(repoDir, 'tests/playground/editor-browser.test.js', 'import test from "node:test"; test("ed", () => {});\n');

    const targets = [
      'tests/unit/a.test.js',
      'tests/unit/b.test.js',
      'tests/unit/widget.test.js',
      'tests/unit/fixture-user.test.js',
      'tests/build/e2e.test.js',
      'tests/blocks/code-copy-browser.test.js',
      'tests/playground/editor-browser.test.js',
    ];

    const hashCurrent = (wpVersion = '6.8.1', chromeIdentity = chromeV1) => {
      const state = computeProjectState(repoDir, env);
      assert.equal(state.cacheable, true);
      return computeFileInputHashes({
        repoRoot: repoDir,
        treeSha: state.treeSha,
        envKey: state.envKey,
        resolvedWpVersion: wpVersion,
        chromeIdentity,
        targetFiles: targets,
        env,
      });
    };

    const commitAll = (msg) => {
      fx.git(['add', '-A']);
      fx.git(['commit', '-m', msg]);
    };

    commitAll('base input graph');
    const base = hashCurrent();
    for (const t of targets) {
      assert.equal(typeof base[t], 'string', `expected hash for ${t}`);
    }

    // Direct test edit invalidates only that test
    writeFile(repoDir, 'tests/unit/a.test.js', 'import test from "node:test"; test("a2", () => {});\n');
    commitAll('direct test edit');
    const afterDirect = hashCurrent();
    assert.notEqual(afterDirect['tests/unit/a.test.js'], base['tests/unit/a.test.js']);
    assert.equal(afterDirect['tests/unit/b.test.js'], base['tests/unit/b.test.js']);
    assert.equal(afterDirect['tests/build/e2e.test.js'], base['tests/build/e2e.test.js']);

    // Transitive src/ import edit invalidates widget.test.js only (not b.test.js)
    writeFile(repoDir, 'src/widget/leaf.js', 'export const leaf = 2;\n');
    commitAll('transitive src edit');
    const afterTransitive = hashCurrent();
    assert.notEqual(afterTransitive['tests/unit/widget.test.js'], afterDirect['tests/unit/widget.test.js']);
    assert.equal(afterTransitive['tests/unit/b.test.js'], afterDirect['tests/unit/b.test.js']);

    // Fixture edit invalidates fixture-user.test.js only (not b.test.js)
    writeFile(repoDir, 'tests/fixtures/my-fx/data.txt', 'fixture-v2\n');
    commitAll('fixture edit');
    const afterFixture = hashCurrent();
    assert.notEqual(afterFixture['tests/unit/fixture-user.test.js'], afterTransitive['tests/unit/fixture-user.test.js']);
    assert.equal(afterFixture['tests/unit/b.test.js'], afterTransitive['tests/unit/b.test.js']);

    // Deleted file invalidates widget.test.js (leaves b.test.js unchanged)
    rmSync(path.join(repoDir, 'src/widget/leaf.js'));
    commitAll('delete leaf');
    const afterDelete = hashCurrent();
    assert.notEqual(afterDelete['tests/unit/widget.test.js'], afterFixture['tests/unit/widget.test.js']);
    assert.equal(afterDelete['tests/unit/b.test.js'], afterFixture['tests/unit/b.test.js']);

    // package-lock.json edit invalidates ALL cacheable test hashes
    const lock = JSON.parse(readFileSync(path.join(repoDir, 'package-lock.json'), 'utf8'));
    lock.packages[''].description = 'changed';
    writeFile(repoDir, 'package-lock.json', `${JSON.stringify(lock, null, 2)}\n`);
    commitAll('lockfile edit');
    const afterLock = hashCurrent();
    for (const t of targets) {
      assert.notEqual(afterLock[t], afterDelete[t], `package-lock.json change must invalidate ${t}`);
    }

    // Newly added unmapped file escalates to FULL -> invalidates ALL cacheable test hashes
    writeFile(repoDir, 'unmapped-root-file.txt', 'new\n');
    commitAll('unmapped file');
    const afterUnmapped = hashCurrent();
    for (const t of targets) {
      assert.notEqual(afterUnmapped[t], afterLock[t], `unmapped file must invalidate ${t}`);
    }

    // Resolved WP version change invalidates Tier 2 + WP-backed Tier 3 only (Tier 1 & code-copy-browser hit!)
    const afterWpBump = hashCurrent('6.8.2', chromeV1);
    assert.notEqual(afterWpBump['tests/build/e2e.test.js'], afterUnmapped['tests/build/e2e.test.js']);
    assert.notEqual(afterWpBump['tests/playground/editor-browser.test.js'], afterUnmapped['tests/playground/editor-browser.test.js']);
    assert.equal(afterWpBump['tests/unit/a.test.js'], afterUnmapped['tests/unit/a.test.js']);
    assert.equal(afterWpBump['tests/unit/b.test.js'], afterUnmapped['tests/unit/b.test.js']);
    assert.equal(afterWpBump['tests/blocks/code-copy-browser.test.js'], afterUnmapped['tests/blocks/code-copy-browser.test.js']);

    // Chromium identity change invalidates Tier 3 only (Tier 1 & Tier 2 hit!)
    const afterChromeBump = hashCurrent('6.8.2', chromeV2);
    assert.notEqual(afterChromeBump['tests/blocks/code-copy-browser.test.js'], afterWpBump['tests/blocks/code-copy-browser.test.js']);
    assert.notEqual(afterChromeBump['tests/playground/editor-browser.test.js'], afterWpBump['tests/playground/editor-browser.test.js']);
    assert.equal(afterChromeBump['tests/unit/a.test.js'], afterWpBump['tests/unit/a.test.js']);
    assert.equal(afterChromeBump['tests/unit/b.test.js'], afterWpBump['tests/unit/b.test.js']);
    assert.equal(afterChromeBump['tests/build/e2e.test.js'], afterWpBump['tests/build/e2e.test.js']);
  } finally {
    fx.cleanup();
  }
});

test('file-cache fails closed on skip envs, disable flag, corrupt JSON, missing WP/Chrome identity, and meta tests', async () => {
  const fx = await cloneFixtureRepo({ preChecked: false, prefix: 'gd-fc-fail-closed-' });
  try {
    const { repoDir, env } = fx;
    const cacheDir = resolveCheckCacheDir(repoDir, env);
    writeFile(repoDir, 'tests/hygiene.test.js', 'import test from "node:test"; test("hyg", () => {});\n');
    writeFile(repoDir, 'tests/runner/check-cache.test.js', 'import test from "node:test"; test("cc", () => {});\n');
    writeFile(repoDir, 'tests/blocks/code-copy-browser.test.js', 'import test from "node:test"; test("cc", () => {});\n');
    writeFile(repoDir, 'tests/playground/editor-browser.test.js', 'import test from "node:test"; test("ed", () => {});\n');
    writeFile(repoDir, 'tests/unit/ok.test.js', 'import test from "node:test"; test("ok", () => {});\n');
    fx.git(['add', '.']);
    fx.git(['commit', '-m', 'fail-closed fixture']);

    const state = computeProjectState(repoDir, env);
    const chrome = { path: '/chrome', size: 10, mtimeMs: 10 };

    // Denylisted meta tests
    for (const metaTest of [
      'tests/baseline.test.js',
      'tests/hygiene.test.js',
      'tests/runner/check-cache.test.js',
      'tests/runner/select-tests.test.js',
      'tests/runner/file-cache.test.js',
    ]) {
      assert.equal(isFileCacheable(metaTest), false, metaTest);
    }
    const metaHashes = computeFileInputHashes({
      repoRoot: repoDir,
      treeSha: state.treeSha,
      envKey: state.envKey,
      resolvedWpVersion: '6.8.1',
      chromeIdentity: chrome,
      targetFiles: ['tests/baseline.test.js', 'tests/hygiene.test.js', 'tests/runner/check-cache.test.js'],
      env,
    });
    assert.deepEqual(metaHashes, {
      'tests/baseline.test.js': null,
      'tests/hygiene.test.js': null,
      'tests/runner/check-cache.test.js': null,
    });
    const recMeta = recordFileCachePasses(
      cacheDir,
      { 'tests/baseline.test.js': 'fakehash' },
      ['tests/baseline.test.js'],
    );
    assert.equal(recMeta.recordedCount, 0);

    // needsResolvedWpVersion excludes code-copy-browser.test.js
    const tier2Set = new Set(['tests/build/e2e.test.js']);
    const tier3Set = new Set(['tests/blocks/code-copy-browser.test.js', 'tests/playground/editor-browser.test.js']);
    assert.equal(needsResolvedWpVersion('tests/build/e2e.test.js', { tier2Set, tier3Set }), true);
    assert.equal(needsResolvedWpVersion('tests/playground/editor-browser.test.js', { tier2Set, tier3Set }), true);
    assert.equal(needsResolvedWpVersion('tests/blocks/code-copy-browser.test.js', { tier2Set, tier3Set }), false);

    // Missing WP version fails closed for Tier 2 and WP-backed Tier 3 only
    const missingWp = computeFileInputHashes({
      repoRoot: repoDir,
      treeSha: state.treeSha,
      envKey: state.envKey,
      resolvedWpVersion: null,
      chromeIdentity: chrome,
      targetFiles: [
        'tests/unit/ok.test.js',
        'tests/build/e2e.test.js',
        'tests/blocks/code-copy-browser.test.js',
        'tests/playground/editor-browser.test.js',
      ],
      env,
    });
    assert.equal(typeof missingWp['tests/unit/ok.test.js'], 'string');
    assert.equal(typeof missingWp['tests/blocks/code-copy-browser.test.js'], 'string');
    assert.equal(missingWp['tests/build/e2e.test.js'], null);
    assert.equal(missingWp['tests/playground/editor-browser.test.js'], null);

    // Missing Chrome identity fails closed for all Tier 3 only
    const missingChrome = computeFileInputHashes({
      repoRoot: repoDir,
      treeSha: state.treeSha,
      envKey: state.envKey,
      resolvedWpVersion: '6.8.1',
      chromeIdentity: null,
      targetFiles: [
        'tests/unit/ok.test.js',
        'tests/build/e2e.test.js',
        'tests/blocks/code-copy-browser.test.js',
        'tests/playground/editor-browser.test.js',
      ],
      env,
    });
    assert.equal(typeof missingChrome['tests/unit/ok.test.js'], 'string');
    assert.equal(typeof missingChrome['tests/build/e2e.test.js'], 'string');
    assert.equal(missingChrome['tests/blocks/code-copy-browser.test.js'], null);
    assert.equal(missingChrome['tests/playground/editor-browser.test.js'], null);

    // Record valid pass for unit/ok.test.js, then verify skip envs & disable flag bypass it
    recordFileCachePasses(cacheDir, missingChrome, ['tests/unit/ok.test.js'], { runId: 'r1' });
    assert.deepEqual(lookupFileCache(cacheDir, { 'tests/unit/ok.test.js': missingChrome['tests/unit/ok.test.js'] }).hits, ['tests/unit/ok.test.js']);

    for (const skipEnv of [
      { GUTENDOCS_SKIP_LIVE_PLAYGROUND: '1' },
      { GUTENDOCS_SKIP_BROWSER_TESTS: '1' },
    ]) {
      const plan = await evaluateCheckCache({
        repoRoot: repoDir,
        requestedMode: 'full',
        env: { ...env, ...skipEnv },
      });
      assert.equal(plan.status, 'uncacheable');
      assert.deepEqual(plan.reusedFromFileCache, []);
    }

    const disabledHashes = computeFileInputHashes({
      repoRoot: repoDir,
      treeSha: state.treeSha,
      envKey: state.envKey,
      resolvedWpVersion: '6.8.1',
      chromeIdentity: chrome,
      targetFiles: ['tests/unit/ok.test.js'],
      env: { ...env, GUTENDOCS_DISABLE_FILE_CACHE: '1' },
    });
    assert.deepEqual(disabledHashes, { 'tests/unit/ok.test.js': null });

    const disabledPlan = await evaluateCheckCache({
      repoRoot: repoDir,
      requestedMode: 'full',
      env: { ...env, GUTENDOCS_DISABLE_FILE_CACHE: '1' },
    });
    assert.deepEqual(disabledPlan.reusedFromFileCache, []);

    // Corrupt file-cache.json fails closed cleanly (including malformed entry arrays/objects)
    const fcPath = path.join(cacheDir, 'file-cache.json');
    for (const bad of [
      '{broken',
      JSON.stringify({ version: 99, entries: {} }),
      JSON.stringify({ version: 1, entries: [] }),
      JSON.stringify({ version: 1, entries: { 'tests/unit/ok.test.js': 'not-an-array' } }),
      JSON.stringify({
        version: 1,
        entries: {
          'tests/unit/ok.test.js': [null, 42, {}, { hash: 123 }, { hash: '' }],
        },
      }),
    ]) {
      writeFileSync(fcPath, bad, 'utf8');
      assert.deepEqual(readFileCache(cacheDir), { version: 1, entries: {} });
      const res = lookupFileCache(cacheDir, { 'tests/unit/ok.test.js': missingChrome['tests/unit/ok.test.js'] });
      assert.deepEqual(res.hits, []);
      assert.deepEqual(res.misses, ['tests/unit/ok.test.js']);
    }

    // Standalone lookupFileCache and recordFileCachePasses honor GUTENDOCS_DISABLE_FILE_CACHE directly
    writeFileSync(fcPath, JSON.stringify({ version: 1, entries: {} }), 'utf8');
    recordFileCachePasses(cacheDir, missingChrome, ['tests/unit/ok.test.js'], { runId: 'r-enabled' });
    assert.deepEqual(
      lookupFileCache(cacheDir, { 'tests/unit/ok.test.js': missingChrome['tests/unit/ok.test.js'] }, { GUTENDOCS_DISABLE_FILE_CACHE: '1' }),
      { hits: [], misses: ['tests/unit/ok.test.js'], hitMap: {} },
    );
    assert.deepEqual(
      recordFileCachePasses(
        cacheDir,
        { 'tests/unit/ok.test.js': 'disabled-hash' },
        ['tests/unit/ok.test.js'],
        { env: { GUTENDOCS_DISABLE_FILE_CACHE: 'true' } },
      ),
      { recordedCount: 0 },
    );
    const fileCacheUrl = new URL('./file-cache.js', import.meta.url).href;
    const standaloneProc = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
import assert from 'node:assert/strict';
import { lookupFileCache, recordFileCachePasses, readFileCache } from ${JSON.stringify(fileCacheUrl)};
const dir = ${JSON.stringify(cacheDir)};
const h = ${JSON.stringify(missingChrome['tests/unit/ok.test.js'])};
assert.deepEqual(lookupFileCache(dir, { 'tests/unit/ok.test.js': h }).hits, []);
assert.deepEqual(recordFileCachePasses(dir, { 'tests/unit/ok.test.js': 'should-not-write' }, ['tests/unit/ok.test.js']), { recordedCount: 0 });
assert.equal(readFileCache(dir).entries['tests/unit/ok.test.js'].some((e) => e.hash === 'should-not-write'), false);
`,
      ],
      { encoding: 'utf8', env: { ...process.env, GUTENDOCS_DISABLE_FILE_CACHE: '1' } },
    );
    assert.equal(standaloneProc.status, 0, standaloneProc.stderr + standaloneProc.stdout);
  } finally {
    fx.cleanup();
  }
});

test('bin/check E2E honors GUTENDOCS_DISABLE_FILE_CACHE=1, recovers from corrupt file-cache.json, and never caches tests/runner/*.test.js', { skip: !hasInternalBinScripts }, async () => {
  const fx = await cloneFixtureRepo({ preChecked: false, prefix: 'gd-fc-e2e-guards-' });
  try {
    const { repoDir, env, cacheDir, markerDir } = fx;
    const unrelatedLog = path.join(markerDir, 'unrelated.log');
    const runnerMetaLog = path.join(markerDir, 'runner-meta.log');
    appendMarkerTest(repoDir, 'tests/installer/unrelated.test.js', 'unrelated');
    appendMarkerTest(repoDir, 'tests/runner/meta-marker.test.js', 'runner-meta');
    fx.git(['add', '.']);
    fx.git(['commit', '-m', 'seed e2e file-cache guards']);

    // Initial full check populates file-cache.json for unrelated.test.js but NOT runner/meta-marker.test.js
    const initRes = await fx.runCmdAsync('bash', ['bin/check', '--full']);
    assert.equal(initRes.status, 0, initRes.stderr + initRes.stdout);
    const fcAfterInit = readFileCache(cacheDir);
    assert.equal(fcAfterInit.entries['tests/installer/unrelated.test.js']?.length, 1);
    assert.equal(fcAfterInit.entries['tests/runner/meta-marker.test.js'], undefined);

    // Move to a new tree (edit AGENTS.md only) so tree cache misses and per-file cache is exercised
    writeFile(repoDir, 'AGENTS.md', '# New tree 1\n');
    fx.git(['add', 'AGENTS.md']);
    fx.git(['commit', '-m', 'new tree 1']);

    // 1. GUTENDOCS_DISABLE_FILE_CACHE=1 yields status=miss and re-runs ALL files
    const disabledEnv = { ...env, GUTENDOCS_DISABLE_FILE_CACHE: '1' };
    const disabledPlan = await evaluateCheckCache({ repoRoot: repoDir, requestedMode: 'full', env: disabledEnv });
    assert.equal(disabledPlan.status, 'miss');
    assert.deepEqual(disabledPlan.reusedFromFileCache, []);
    fx.resetMarkers();
    rmSync(unrelatedLog, { force: true });
    rmSync(runnerMetaLog, { force: true });
    const disabledRun = await fx.runCmdAsync('bash', ['bin/check', '--full'], { env: disabledEnv });
    assert.equal(disabledRun.status, 0, disabledRun.stderr + disabledRun.stdout);
    assert.equal(fx.countLines(unrelatedLog), 1, 'GUTENDOCS_DISABLE_FILE_CACHE=1 must re-run unrelated test');
    assert.equal(fx.countLines(runnerMetaLog), 1, 'GUTENDOCS_DISABLE_FILE_CACHE=1 must re-run runner meta test');

    // 2. Corrupt file-cache.json on a new tree recovers cleanly and rewrites valid JSON
    writeFile(repoDir, 'AGENTS.md', '# New tree 2\n');
    fx.git(['add', 'AGENTS.md']);
    fx.git(['commit', '-m', 'new tree 2']);
    const fcPath = path.join(cacheDir, 'file-cache.json');
    writeFileSync(fcPath, '{corrupt json', 'utf8');
    fx.resetMarkers();
    rmSync(unrelatedLog, { force: true });
    rmSync(runnerMetaLog, { force: true });
    const corruptRecover = await fx.runCmdAsync('bash', ['bin/check', '--full']);
    assert.equal(corruptRecover.status, 0, corruptRecover.stderr + corruptRecover.stdout);
    assert.equal(fx.countLines(unrelatedLog), 1, 'corrupt file-cache.json must fail closed and re-run unrelated');
    assert.equal(fx.countLines(runnerMetaLog), 1);
    const recoveredDoc = readFileCache(cacheDir);
    assert.equal(recoveredDoc.entries['tests/installer/unrelated.test.js']?.length, 1);
    assert.equal(recoveredDoc.entries['tests/runner/meta-marker.test.js'], undefined);

    // 3. New tree with valid file-cache.json reuses unrelated.test.js but ALWAYS re-runs tests/runner/*.test.js
    writeFile(repoDir, 'AGENTS.md', '# New tree 3\n');
    fx.git(['add', 'AGENTS.md']);
    fx.git(['commit', '-m', 'new tree 3']);
    fx.resetMarkers();
    rmSync(unrelatedLog, { force: true });
    rmSync(runnerMetaLog, { force: true });
    const reuseCheck = await fx.runCmdAsync('bash', ['bin/check', '--full']);
    assert.equal(reuseCheck.status, 0, reuseCheck.stderr + reuseCheck.stdout);
    assert.equal(fx.countLines(unrelatedLog), 0, 'unrelated test must be reused');
    assert.equal(fx.countLines(runnerMetaLog), 1, 'tests/runner/*.test.js must never be cached');
    assert.equal(readFileCache(cacheDir).entries['tests/runner/meta-marker.test.js'], undefined);
  } finally {
    fx.cleanup();
  }
});

test('invalidateFileCacheEntries removes only targeted hashes and invalidateCheckCache handles missing timing JSON', async () => {
  await withTempDirAsync('gd-fc-inv-direct-', async (dir) => {
    // Missing file-cache.json returns removedCount=0
    assert.deepEqual(
      invalidateFileCacheEntries(dir, { 'tests/a.test.js': 'h1' }, ['tests/a.test.js']),
      { removedCount: 0 },
    );

    recordFileCachePasses(dir, { 'tests/a.test.js': 'h1', 'tests/b.test.js': 'hb' }, ['tests/a.test.js', 'tests/b.test.js']);
    recordFileCachePasses(dir, { 'tests/a.test.js': 'h2' }, ['tests/a.test.js']);
    assert.deepEqual(
      invalidateFileCacheEntries(dir, { 'tests/a.test.js': 'h1' }, ['tests/a.test.js']),
      { removedCount: 1 },
    );
    assert.deepEqual(readFileCache(dir).entries['tests/a.test.js'].map((e) => e.hash), ['h2']);
    assert.deepEqual(readFileCache(dir).entries['tests/b.test.js'].map((e) => e.hash), ['hb']);

    // Removing last hash deletes the file key cleanly
    assert.deepEqual(
      invalidateFileCacheEntries(dir, { 'tests/b.test.js': 'hb' }, ['tests/b.test.js']),
      { removedCount: 1 },
    );
    assert.equal(readFileCache(dir).entries['tests/b.test.js'], undefined);
  });

  const fx = await cloneFixtureRepo({ preChecked: false, prefix: 'gd-fc-inv-notiming-' });
  try {
    const { repoDir, env, cacheDir } = fx;
    writeFile(repoDir, 'tests/unit/crash-target.test.js', 'import test from "node:test"; test("t", () => {});\n');
    writeFile(repoDir, 'tests/unit/other-keep.test.js', 'import test from "node:test"; test("o", () => {});\n');
    fx.git(['add', '.']);
    fx.git(['commit', '-m', 'seed missing timing test']);

    const first = await fx.runCmdAsync('bash', ['bin/check', '--full']);
    assert.equal(first.status, 0, first.stderr + first.stdout);
    const plan = await evaluateCheckCache({ repoRoot: repoDir, requestedMode: 'full', force: true, env });
    assert.equal(typeof plan.fileHashes['tests/unit/crash-target.test.js'], 'string');
    assert.equal(typeof plan.fileHashes['tests/unit/other-keep.test.js'], 'string');

    // Simulate a crash before timing JSON was written for a subset of remainingFiles
    const partialPlan = { ...plan, remainingFiles: ['tests/unit/crash-target.test.js'] };
    const invRes = invalidateCheckCache({ repoRoot: repoDir, plan: partialPlan, timingReport: null, env });
    assert.equal(invRes.invalidated, true);
    assert.equal(invRes.treeRemoved, true);
    assert.equal(invRes.removedFileEntries, 1);
    const afterDoc = readFileCache(cacheDir);
    assert.equal(afterDoc.entries['tests/unit/crash-target.test.js'], undefined);
    assert.equal(afterDoc.entries['tests/unit/other-keep.test.js']?.length, 1);
  } finally {
    fx.cleanup();
  }
});

test('file-cache bounds per-file history with a 10-entry LRU', async () => {
  await withTempDirAsync('gd-fc-lru-', async (cacheDir) => {
    const file = 'tests/unit/lru.test.js';
    for (let i = 1; i <= 12; i += 1) {
      recordFileCachePasses(cacheDir, { [file]: `h${i}` }, [file], { runId: `r${i}` });
    }
    const after12 = readFileCache(cacheDir).entries[file].map((e) => e.hash);
    assert.equal(after12.length, 10);
    assert.deepEqual(after12, ['h3', 'h4', 'h5', 'h6', 'h7', 'h8', 'h9', 'h10', 'h11', 'h12']);
    assert.deepEqual(lookupFileCache(cacheDir, { [file]: 'h1' }).hits, []);
    assert.deepEqual(lookupFileCache(cacheDir, { [file]: 'h2' }).hits, []);

    // Re-recording h3 refreshes its recency so h4 (not h3) is evicted next
    recordFileCachePasses(cacheDir, { [file]: 'h3' }, [file], { runId: 'r3-refresh' });
    recordFileCachePasses(cacheDir, { [file]: 'h13' }, [file], { runId: 'r13' });
    const afterRefresh = readFileCache(cacheDir).entries[file].map((e) => e.hash);
    assert.equal(afterRefresh.length, 10);
    assert.deepEqual(afterRefresh, ['h5', 'h6', 'h7', 'h8', 'h9', 'h10', 'h11', 'h12', 'h3', 'h13']);
    assert.ok(existsSync(path.join(cacheDir, 'file-cache.json')));
  });
});
