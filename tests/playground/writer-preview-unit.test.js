// SPDX-License-Identifier: BUSL-1.1
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runEditCommand } from '../../src/cli/commands/edit.js';
import { loadConfig } from '../../src/config/index.js';
import { createWriterPreview } from '../../src/playground/writer-preview.js';
import { capturePreviewInputs, scanPreviewInputs } from '../../src/playground/writer-preview-inputs.js';
import { runPreviewWorker } from '../../src/playground/writer-preview-worker.js';

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function createProjectDir({ withDist = false, withManifest = false, siteUrl = null } = {}) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'gd38-unit-proj-')));
  mkdirSync(path.join(dir, 'docs', 'pages', 'assets'), { recursive: true });
  mkdirSync(path.join(dir, 'blocks'), { recursive: true });
  writeFileSync(
    path.join(dir, 'gutendocs.json'),
    JSON.stringify({ version: 1, title: 'Unit Preview Docs', ...(siteUrl ? { siteUrl } : {}) }, null, 2),
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'index.md'),
    '---\ntitle: Home\n---\n\nHello preview.\n',
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'guide.md'),
    '---\ntitle: Guide\n---\n\nGuide body.\n',
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'draft.md'),
    '---\ntitle: Draft Note\nstatus: draft\n---\n\nSecret draft.\n',
    'utf8',
  );
  writeFileSync(path.join(dir, 'docs', 'pages', 'assets', 'hero.txt'), 'hero-v1', 'utf8');

  if (withDist) {
    mkdirSync(path.join(dir, 'dist'), { recursive: true });
    writeFileSync(path.join(dir, 'dist', 'index.html'), '<h1>Real Dist</h1>', 'utf8');
  }
  if (withManifest) {
    mkdirSync(path.join(dir, '.gutendocs'), { recursive: true });
    writeFileSync(
      path.join(dir, '.gutendocs', 'build-manifest.json'),
      JSON.stringify({ version: 1, output: 'dist', preview: false, files: [] }),
      'utf8',
    );
  }
  return dir;
}

function createFakeStore(config) {
  const byKey = new Map();
  const retiredGens = new Set();
  const forcedErrors = new Map();
  let nextGen = 1;

  function syncKey(key) {
    const file = path.join(config.paths.docs, `${key}.md`);
    if (!existsSync(file)) return null;
    const raw = readFileSync(file, 'utf8');
    const hash = sha256(raw);
    const isDraft = /^status:\s*draft\s*$/m.test(raw);
    const prev = byKey.get(key);
    const sourceGeneration = prev && !retiredGens.has(prev.sourceGeneration)
      ? prev.sourceGeneration
      : `g${nextGen++}`;
    const doc = {
      key,
      sourceGeneration,
      hash,
      metadata: { status: isDraft ? 'draft' : 'publish' },
    };
    byKey.set(key, doc);
    return doc;
  }

  for (const key of ['pages/index', 'pages/guide', 'pages/draft']) {
    syncKey(key);
  }

  return {
    byKey,
    syncKey,
    setForcedError(key, err) {
      if (err) forcedErrors.set(key, err);
      else forcedErrors.delete(key);
    },
    retire(key) {
      const prev = byKey.get(key);
      if (prev) {
        retiredGens.add(prev.sourceGeneration);
        byKey.delete(key);
      }
    },
    async check({ key, sourceGeneration }) {
      const forced = forcedErrors.get(key);
      if (forced) throw forced;
      if (retiredGens.has(sourceGeneration)) {
        return { status: 'missing', retired: true, sourceGeneration: null, currentHash: null };
      }
      const doc = syncKey(key);
      if (!doc) {
        return { status: 'missing', retired: true, sourceGeneration: null, currentHash: null };
      }
      if (sourceGeneration && doc.sourceGeneration !== sourceGeneration) {
        return { status: 'missing', retired: true, sourceGeneration: doc.sourceGeneration, currentHash: null };
      }
      return {
        status: 'ok',
        retired: false,
        sourceGeneration: doc.sourceGeneration,
        currentHash: doc.hash,
        document: doc,
      };
    },
  };
}

function writeFakeReadySite(job, extraFiles = {}) {
  const siteDir = path.join(job.workRoot, 'site');
  mkdirSync(path.join(siteDir, 'guide'), { recursive: true });
  mkdirSync(path.join(siteDir, 'draft'), { recursive: true });
  writeFileSync(path.join(siteDir, 'index.html'), '<!doctype html><html><body>Home</body></html>', 'utf8');
  writeFileSync(path.join(siteDir, 'guide', 'index.html'), '<!doctype html><html><body>Guide</body></html>', 'utf8');
  const routes = [
    { key: 'pages/index', route: '/' },
    { key: 'pages/guide', route: '/guide/' },
  ];
  const files = ['index.html', 'guide/index.html'];
  if (job.scope === 'draft') {
    writeFileSync(path.join(siteDir, 'draft', 'index.html'), '<!doctype html><html><body>Draft</body></html>', 'utf8');
    routes.push({ key: 'pages/draft', route: '/draft/' });
    files.push('draft/index.html');
  }
  for (const [rel, body] of Object.entries(extraFiles)) {
    const abs = path.join(siteDir, ...rel.split('/'));
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, body, 'utf8');
    if (!files.includes(rel)) files.push(rel);
  }
  return {
    type: 'ready',
    jobId: job.jobId,
    revision: job.jobId,
    scope: job.scope,
    digest: job.digest,
    routes,
    files,
    prefix: '/',
    timings: { renderMs: 5 },
  };
}

async function waitForStatus(wp, target, predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = await wp.status(target);
    if (predicate(st)) return st;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error(`Timed out waiting for writer preview status for ${target.key}`);
}

async function waitForRemoved(targetPath, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!existsSync(targetPath)) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(existsSync(targetPath), false, `Expected ${targetPath} to be removed`);
}

test('scanPreviewInputs and capturePreviewInputs freeze independent copies, exclude .git/dist/.gutendocs, track assets/extensions, reject symlinks/overlap', async () => {
  const dir = createProjectDir({ withDist: true, withManifest: true, siteUrl: 'https://example.com/docs/' });
  const workRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'gd38-unit-work-')));
  const outside = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'gd38-unit-out-')));
  try {
    const config = loadConfig(dir);
    mkdirSync(path.join(dir, 'docs', 'empty-dir'), { recursive: true });
    mkdirSync(path.join(dir, '.git'), { recursive: true });
    writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    mkdirSync(path.join(dir, 'blocks', 'demo'), { recursive: true });
    writeFileSync(path.join(dir, 'blocks', 'demo', 'block.json'), '{"name":"demo/box"}', 'utf8');
    mkdirSync(path.join(dir, 'themes', 'custom'), { recursive: true });
    writeFileSync(path.join(dir, 'themes', 'custom', 'style.css'), 'body{}', 'utf8');
    mkdirSync(path.join(dir, 'plugins', 'demo'), { recursive: true });
    writeFileSync(path.join(dir, 'plugins', 'demo', 'plugin.php'), '<?php', 'utf8');
    writeFileSync(path.join(dir, 'docs', 'pages', '.swp'), 'ignored temp');

    const scan1 = await scanPreviewInputs(config, '7.2');
    assert.equal(scan1.entries.has('dist'), false);
    assert.equal(scan1.entries.has('.gutendocs'), false);
    assert.equal(scan1.entries.has('.git'), false);
    assert.equal(scan1.entries.has('docs/pages/.swp'), false);
    assert.equal(scan1.entries.get('docs/empty-dir')?.directory, true);
    assert.equal(scan1.entries.has('blocks/demo/block.json'), true);
    assert.equal(scan1.entries.has('themes/custom/style.css'), true);
    assert.equal(scan1.entries.has('plugins/demo/plugin.php'), true);
    assert.equal(scan1.drafts.has('pages/draft'), true);

    // Mutating .git/HEAD does NOT change digest
    writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/other\n', 'utf8');
    assert.equal((await scanPreviewInputs(config, '7.2', { previous: scan1 })).digest, scan1.digest);

    // Capture pins wordpressVersion, siteUrl, 0700 dir mode, and creates independent copies (never writable hardlinks)
    const captured = await capturePreviewInputs({
      projectRoot: dir,
      workRoot,
      wordpressVersion: '7.2',
    });
    assert.equal(captured.config.wordpress, '7.2');
    assert.equal(captured.config.siteUrl, 'https://example.com/docs/');
    assert.equal(captured.digest, scan1.digest);
    assert.equal(existsSync(path.join(captured.config.projectRoot, 'dist')), false);
    assert.equal(existsSync(path.join(captured.config.projectRoot, '.gutendocs')), false);
    assert.equal(existsSync(path.join(captured.config.projectRoot, 'docs', 'empty-dir')), true);
    assert.equal(existsSync(path.join(captured.config.projectRoot, 'blocks', 'demo', 'block.json')), true);
    assert.equal(existsSync(path.join(captured.config.projectRoot, 'themes', 'custom', 'style.css')), true);
    assert.equal(existsSync(path.join(captured.config.projectRoot, 'plugins', 'demo', 'plugin.php')), true);

    if (process.platform !== 'win32') {
      assert.equal(statSync(captured.config.projectRoot).mode & 0o777, 0o700);
    }
    const srcAsset = path.join(dir, 'docs', 'pages', 'assets', 'hero.txt');
    const dstAsset = path.join(captured.config.projectRoot, 'docs', 'pages', 'assets', 'hero.txt');
    assert.equal(statSync(dstAsset).nlink, 1);
    writeFileSync(dstAsset, 'replica-mutated', 'utf8');
    assert.equal(readFileSync(srcAsset, 'utf8'), 'hero-v1');

    // Overlapping workRoot rejected
    const insideWork = path.join(dir, 'inside-work');
    mkdirSync(insideWork, { recursive: true });
    await assert.rejects(
      () => capturePreviewInputs({ projectRoot: dir, workRoot: insideWork, wordpressVersion: '7.2' }),
      /overlaps project/i,
    );

    // Cross-page, asset, file addition/deletion, blocks/themes/plugins, and wordpressVersion changes all alter digest
    writeFileSync(path.join(dir, 'docs', 'pages', 'guide.md'), '---\ntitle: Guide v2\n---\n\nChanged.\n');
    const scanGuide = await scanPreviewInputs(config, '7.2', { previous: scan1 });
    assert.notEqual(scanGuide.digest, scan1.digest);

    writeFileSync(srcAsset, 'hero-v2', 'utf8');
    const scanAsset = await scanPreviewInputs(config, '7.2', { previous: scanGuide });
    assert.notEqual(scanAsset.digest, scanGuide.digest);

    const addedFile = path.join(dir, 'docs', 'pages', 'added.md');
    writeFileSync(addedFile, '---\ntitle: Added\n---\n\nHi.\n', 'utf8');
    const scanAdded = await scanPreviewInputs(config, '7.2', { previous: scanAsset });
    assert.notEqual(scanAdded.digest, scanAsset.digest);
    unlinkSync(addedFile);
    const scanDeleted = await scanPreviewInputs(config, '7.2', { previous: scanAdded });
    assert.equal(scanDeleted.digest, scanAsset.digest);

    writeFileSync(path.join(dir, 'themes', 'custom', 'style.css'), 'body{color:red}', 'utf8');
    const scanTheme = await scanPreviewInputs(config, '7.2', { previous: scanDeleted });
    assert.notEqual(scanTheme.digest, scanDeleted.digest);

    const scanVer = await scanPreviewInputs(config, '7.3', { previous: scanTheme });
    assert.notEqual(scanVer.digest, scanTheme.digest);

    // Symlink escape rejected by both scanPreviewInputs and capturePreviewInputs
    writeFileSync(path.join(outside, 'escape.md'), 'secret');
    symlinkSync(path.join(outside, 'escape.md'), path.join(dir, 'docs', 'pages', 'link.md'));
    await assert.rejects(() => scanPreviewInputs(config, '7.2'), /Unsafe preview input/i);
    const symWork = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'gd38-unit-sym-')));
    try {
      await assert.rejects(
        () => capturePreviewInputs({ projectRoot: dir, workRoot: symWork, wordpressVersion: '7.2' }),
        /Unsafe preview input/i,
      );
    } finally {
      rmSync(symWork, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(workRoot, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('runPreviewWorker isolates replica, handles scope mismatch and missing targets, and preserves real dist/', async () => {
  const dir = createProjectDir({ withDist: true, withManifest: true });
  const workRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'gd38-worker-unit-')));
  const mismatchWork = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'gd38-worker-mis-')));
  const missingWork = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'gd38-worker-miss-')));
  try {
    const config = loadConfig(dir);
    const distBefore = readFileSync(path.join(dir, 'dist', 'index.html'), 'utf8');
    const manifestBefore = readFileSync(path.join(dir, '.gutendocs', 'build-manifest.json'), 'utf8');
    const scan = await scanPreviewInputs(config, '7.2');

    let seenConfig = null;
    const reply = await runPreviewWorker(
      {
        type: 'build',
        jobId: 'c'.repeat(32),
        projectRoot: dir,
        workRoot,
        wordpressVersion: '7.2',
        scope: 'published',
        target: { key: 'pages/index', sourceGeneration: 'g1' },
        digest: scan.digest,
      },
      {
        signal: new AbortController().signal,
        onProgress() {},
        async build({ config: replicaCfg, includeDrafts }) {
          seenConfig = replicaCfg;
          assert.equal(includeDrafts, false);
          assert.notEqual(replicaCfg.projectRoot, dir);
          mkdirSync(replicaCfg.paths.output, { recursive: true });
          writeFileSync(path.join(replicaCfg.paths.output, 'index.html'), '<h1>Replica</h1>');
          mkdirSync(path.join(replicaCfg.projectRoot, '.gutendocs'), { recursive: true });
          writeFileSync(path.join(replicaCfg.projectRoot, '.gutendocs', 'build-manifest.json'), '{}');
          return { manifest: { files: [{ path: 'index.html' }] } };
        },
      },
    );

    assert.equal(reply.type, 'ready');
    assert.equal(seenConfig.wordpress, '7.2');
    assert.equal(existsSync(path.join(workRoot, 'site', 'index.html')), true);
    assert.equal(existsSync(path.join(workRoot, 'project')), false);
    assert.equal(readFileSync(path.join(dir, 'dist', 'index.html'), 'utf8'), distBefore);
    assert.equal(readFileSync(path.join(dir, '.gutendocs', 'build-manifest.json'), 'utf8'), manifestBefore);

    // Scope mismatch (draft target built under published scope) returns superseded
    const mismatched = await runPreviewWorker(
      {
        type: 'build',
        jobId: 'd'.repeat(32),
        projectRoot: dir,
        workRoot: mismatchWork,
        wordpressVersion: '7.2',
        scope: 'published',
        target: { key: 'pages/draft', sourceGeneration: 'g3' },
        digest: scan.digest,
      },
      { signal: new AbortController().signal, onProgress() {}, async build() { throw new Error('must not build'); } },
    );
    assert.equal(mismatched.type, 'superseded');

    // Missing target file throws actionable error
    await assert.rejects(
      () => runPreviewWorker(
        {
          type: 'build',
          jobId: 'e'.repeat(32),
          projectRoot: dir,
          workRoot: missingWork,
          wordpressVersion: '7.2',
          scope: 'published',
          target: { key: 'pages/missing', sourceGeneration: 'g9' },
          digest: scan.digest,
        },
        { signal: new AbortController().signal, onProgress() {}, async build() { throw new Error('must not build'); } },
      ),
      /Saved page missing/i,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(workRoot, { recursive: true, force: true });
    rmSync(mismatchWork, { recursive: true, force: true });
    rmSync(missingWork, { recursive: true, force: true });
  }
});

test('createWriterPreview: single-flight, FIFO queue, superseded, redaction, sticky failed, pre-scope error, overlapping leases, stop() drain, revocation, and 409', async () => {
  const dir = createProjectDir({ withDist: false, withManifest: false });
  const config = loadConfig(dir);
  const store = createFakeStore(config);
  const homeGen = store.byKey.get('pages/index').sourceGeneration;
  const guideGen = store.byKey.get('pages/guide').sourceGeneration;
  const draftGen = store.byKey.get('pages/draft').sourceGeneration;

  let clock = 1_000;
  let scanCalls = 0;
  const workerCalls = [];
  const workerOrder = [];
  let activeWorkers = 0;
  let maxConcurrentWorkers = 0;
  let releaseWorker = null;
  let workerMode = 'ready';
  let holdWorker = false;
  const enteredResolvers = new Map();
  function waitForWorkerEntry(index, timeoutMs = 5_000) {
    if (workerCalls.length >= index) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for worker #${index}`)), timeoutMs);
      enteredResolvers.set(index, () => { clearTimeout(timer); resolve(); });
    });
  }

  const wp = createWriterPreview({
    config,
    session: { store, wordpressVersion: '7.2' },
    now: () => clock,
    graceMs: 60_000,
    scanInputs: async (cfg, ver, opts) => {
      scanCalls += 1;
      return scanPreviewInputs(cfg, ver, opts);
    },
    runWorker: async (job, { onProgress }) => {
      activeWorkers += 1;
      maxConcurrentWorkers = Math.max(maxConcurrentWorkers, activeWorkers);
      workerCalls.push(job);
      workerOrder.push(`${job.scope}:${job.digest.slice(0, 6)}`);
      enteredResolvers.get(workerCalls.length)?.();
      enteredResolvers.delete(workerCalls.length);
      try {
        onProgress('render');
        if (holdWorker) {
          await new Promise((resolve) => { releaseWorker = resolve; });
        }
        if (workerMode === 'superseded') {
          return { type: 'superseded' };
        }
        if (workerMode === 'crash') {
          throw new Error('Preview worker exited unexpectedly.');
        }
        if (workerMode === 'fail') {
          const longMsg = `Route "/guide/missing/" and anchor guide.md#missing-heading in ${dir}/docs/pages/index.md https://user:pass@secret.example/x?token=abc#secret=xyz ${'d'.repeat(32)} ` + 'x'.repeat(520);
          throw Object.assign(new Error('outer'), {
            stage: 'validate',
            path: path.join(dir, 'docs', 'pages', 'index.md'),
            diagnostics: [{
              code: 'broken-link',
              file: 'pages/index.md',
              line: 5,
              column: 2,
              target: 'missing.md',
              message: longMsg,
              fix: 'Fix link.',
            }],
          });
        }
        if (workerMode === 'bad-job') {
          return { ...writeFakeReadySite(job), jobId: 'e'.repeat(32) };
        }
        return writeFakeReadySite(job);
      } finally {
        activeWorkers -= 1;
      }
    },
  });

  try {
    // 1. Initial idle state; concurrent status probes coalesce within 1 s
    const [s1, s2] = await Promise.all([
      wp.status({ key: 'pages/index', sourceGeneration: homeGen }),
      wp.status({ key: 'pages/guide', sourceGeneration: guideGen }),
    ]);
    assert.equal(s1.state, 'idle');
    assert.equal(s2.state, 'idle');
    assert.equal(scanCalls, 1);

    // 2. Single-flight: same scope+digest joins active worker even across different pages
    holdWorker = true;
    const worker1Entered = waitForWorkerEntry(1);
    const b1 = await wp.build({ key: 'pages/index', sourceGeneration: homeGen });
    await worker1Entered;
    const b2 = await wp.build({ key: 'pages/guide', sourceGeneration: guideGen });
    assert.equal(b1.state, 'building');
    assert.ok(b1.stage, 'Expected active build stage');
    assert.equal(b2.state, 'building');
    assert.equal(workerCalls.length, 1);
    holdWorker = false;
    releaseWorker();

    const cur = await waitForStatus(wp, { key: 'pages/index', sourceGeneration: homeGen }, (s) => s.state === 'current');
    const rev1 = cur.revision;
    assert.match(rev1, /^[a-f0-9]{32}$/);

    // Cache hit starts zero workers
    const hit = await wp.build({ key: 'pages/index', sourceGeneration: homeGen });
    assert.equal(hit.state, 'current');
    assert.equal(hit.revision, rev1);
    assert.equal(workerCalls.length, 1);

    // 3. External disk change makes status stale without auto-building
    clock += 2_000;
    const originalGuide = readFileSync(path.join(dir, 'docs', 'pages', 'guide.md'), 'utf8');
    writeFileSync(path.join(dir, 'docs', 'pages', 'guide.md'), `${originalGuide}\nExternal edit.\n`);
    assert.equal((await wp.status({ key: 'pages/index', sourceGeneration: homeGen })).state, 'stale');
    assert.equal(workerCalls.length, 1);

    // 4. Failed refresh sets sticky failed, redacts URL creds/paths/hex inside diagnostics[0].message,
    //    bounds message <= 500, keeps rev1 readable, and stays failed after reverting bytes
    workerMode = 'fail';
    await wp.build({ key: 'pages/index', sourceGeneration: homeGen });
    const failStatus = await waitForStatus(wp, { key: 'pages/index', sourceGeneration: homeGen }, (s) => s.state === 'failed');
    assert.equal(failStatus.revision, rev1);
    assert.equal(failStatus.url, cur.url);
    assert.equal(failStatus.error.stage, 'validate');
    assert.equal(failStatus.error.code, 'broken-link');
    assert.equal(failStatus.error.file, 'pages/index.md');
    assert.equal(failStatus.error.line, 5);
    assert.equal(failStatus.error.column, 2);
    assert.equal(failStatus.error.target, 'missing.md');
    assert.equal(failStatus.error.hint, 'Fix link.');
    assert.ok(failStatus.error.message.length <= 500);
    assert.ok(failStatus.error.message.includes('"/guide/missing/"'), 'Site-relative route must be preserved in diagnostic');
    assert.ok(failStatus.error.message.includes('guide.md#missing-heading'), 'Markdown #heading anchor must be preserved in diagnostic');
    assert.doesNotMatch(failStatus.error.message, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.doesNotMatch(failStatus.error.message, /user:pass|token=abc|secret=xyz|[a-f0-9]{32}/i);

    writeFileSync(path.join(dir, 'docs', 'pages', 'guide.md'), originalGuide);
    clock += 2_000;
    assert.equal((await wp.status({ key: 'pages/index', sourceGeneration: homeGen })).state, 'failed');

    // 5. Worker crash and mismatched jobId unlock queue cleanly and never admit bogus output
    workerMode = 'crash';
    await wp.build({ key: 'pages/index', sourceGeneration: homeGen });
    await waitForStatus(wp, { key: 'pages/index', sourceGeneration: homeGen }, (s) => s.state === 'failed');

    workerMode = 'bad-job';
    await wp.build({ key: 'pages/index', sourceGeneration: homeGen });
    await waitForStatus(wp, { key: 'pages/index', sourceGeneration: homeGen }, (s) => s.state === 'failed');

    // 6. Overlapping read leases: past graceMs new acquire returns null, releasing lease1 keeps files alive for lease2,
    //    releasing lease2 deletes expired workRoot
    workerMode = 'ready';
    const lease1 = wp.acquire('published', rev1);
    const lease2 = wp.acquire('published', rev1);
    assert.ok(lease1 && lease2);
    const rev1WorkRoot = path.dirname(lease1.root);

    await wp.build({ key: 'pages/index', sourceGeneration: homeGen });
    const cur2 = await waitForStatus(wp, { key: 'pages/index', sourceGeneration: homeGen }, (s) => s.state === 'current' && s.revision !== rev1);
    assert.equal(
      (await wp.status({ key: 'pages/index', sourceGeneration: homeGen, scope: 'published', revision: rev1 })).state,
      'stale',
    );
    clock += 61_000;
    assert.equal(wp.acquire('published', rev1), null, 'Expired revision must reject new acquires past graceMs');
    assert.equal(existsSync(path.join(lease1.root, 'index.html')), true);
    lease1.release();
    assert.equal(existsSync(path.join(lease2.root, 'index.html')), true, 'Second active lease must protect files on disk');
    lease2.release();
    assert.equal(wp.acquire('published', rev1), null);
    await waitForRemoved(rev1WorkRoot);

    // 7. Cross-scope serialization + FIFO order (published -> draft -> latest published)
    workerOrder.length = 0;
    const baseCalls = workerCalls.length;
    holdWorker = true;
    writeFileSync(path.join(dir, 'docs', 'pages', 'index.md'), '---\ntitle: Home v2\n---\n\nFIFO A.\n');
    const fifo1Entered = waitForWorkerEntry(baseCalls + 1);
    await wp.build({ key: 'pages/index', sourceGeneration: homeGen });
    await fifo1Entered;

    // Update disk to FIFO B BEFORE queuing draft + published so neither queued job is superseded by FIFO B
    writeFileSync(path.join(dir, 'docs', 'pages', 'index.md'), '---\ntitle: Home v3\n---\n\nFIFO B.\n');
    await wp.build({ key: 'pages/draft', sourceGeneration: draftGen });
    await wp.build({ key: 'pages/index', sourceGeneration: homeGen });

    const fifo2Entered = waitForWorkerEntry(baseCalls + 2);
    releaseWorker();
    await fifo2Entered;

    const fifo3Entered = waitForWorkerEntry(baseCalls + 3);
    releaseWorker();
    await fifo3Entered;

    holdWorker = false;
    releaseWorker();

    const curAfterFifo = await waitForStatus(wp, { key: 'pages/index', sourceGeneration: homeGen }, (s) => s.state === 'current');
    await waitForStatus(wp, { key: 'pages/draft', sourceGeneration: draftGen }, (s) => s.state === 'current');
    assert.equal(maxConcurrentWorkers, 1, 'Coordinator must serialize builds across scopes');
    assert.deepEqual(workerOrder.map((entry) => entry.split(':')[0]), ['published', 'draft', 'published']);

    // 8. Worker returning superseded leaves scope stale without overwriting current revision
    workerMode = 'superseded';
    writeFileSync(path.join(dir, 'docs', 'pages', 'index.md'), '---\ntitle: Home v4\n---\n\nSuperseded.\n');
    await wp.build({ key: 'pages/index', sourceGeneration: homeGen });
    const afterSuperseded = await waitForStatus(wp, { key: 'pages/index', sourceGeneration: homeGen }, (s) => s.state === 'stale');
    assert.equal(afterSuperseded.revision, curAfterFifo.revision);
    workerMode = 'ready';

    // 9. Pre-scope failure overrides prior current with failed
    store.setForcedError('pages/index', Object.assign(new Error('Invalid YAML header'), { stage: 'capture', code: 'metadata-invalid' }));
    const preFail = await wp.build({ key: 'pages/index', sourceGeneration: homeGen });
    assert.equal(preFail.state, 'failed');
    assert.equal(preFail.error.stage, 'capture');
    store.setForcedError('pages/index', null);

    // 10. Publish-to-draft revocation triggered via status() and cross-scope acquire returns null
    await wp.build({ key: 'pages/draft', sourceGeneration: draftGen });
    const draftCur = await waitForStatus(wp, { key: 'pages/draft', sourceGeneration: draftGen }, (s) => s.state === 'current');
    assert.equal(wp.acquire('published', draftCur.revision), null, 'Draft revision must not be acquirable in published scope');
    writeFileSync(path.join(dir, 'docs', 'pages', 'guide.md'), '---\ntitle: Guide Draft\nstatus: draft\n---\n\nNow secret.\n');
    clock += 2_000;
    await wp.status({ key: 'pages/guide', sourceGeneration: guideGen });
    assert.equal(wp.acquire('published', curAfterFifo.revision), null, 'Published revision containing newly drafted page must be revoked via status()');

    // 11. Retired identity rejects with 409
    store.retire('pages/guide');
    await assert.rejects(
      () => wp.status({ key: 'pages/guide', sourceGeneration: guideGen }),
      (err) => err.statusCode === 409,
    );

    // 12. stop() waits for active lease to drain before deleting owned temp root
    const draftLease = wp.acquire('draft', draftCur.revision);
    assert.ok(draftLease);
    const draftWorkRoot = draftLease.root;
    let stopFinished = false;
    const stopPromise = wp.stop().then(() => { stopFinished = true; });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(stopFinished, false, 'stop() must wait for active reader leases');
    assert.equal(existsSync(draftWorkRoot), true);
    draftLease.release();
    await stopPromise;
    assert.equal(stopFinished, true);
    assert.equal(existsSync(draftWorkRoot), false);
    assert.equal(existsSync(path.join(dir, 'dist')), false);
    assert.equal(existsSync(path.join(dir, '.gutendocs', 'build-manifest.json')), false);
  } finally {
    await wp.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createWriterPreview: joined target retirement does not poison surviving target, clears targetErrors, and revokes drafts at 0 ms', async () => {
  const dir = createProjectDir({ withDist: false, withManifest: false });
  const config = loadConfig(dir);
  const store = createFakeStore(config);
  const homeGen = store.byKey.get('pages/index').sourceGeneration;
  const guideGen = store.byKey.get('pages/guide').sourceGeneration;

  let clock = 5_000;
  let holdWorker = false;
  const enteredResolvers = new Map();
  function waitForWorkerEntry(index, timeoutMs = 5_000) {
    if (workerCalls.length >= index) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for worker #${index}`)), timeoutMs);
      enteredResolvers.set(index, () => { clearTimeout(timer); resolve(); });
    });
  }
  let releaseWorker = null;
  let workerCount = 0;

  const wp = createWriterPreview({
    config,
    session: { store, wordpressVersion: '7.2' },
    now: () => clock,
    runWorker: async (job) => {
      workerCount += 1;
      if (holdWorker) {
        await new Promise((resolve) => { releaseWorker = resolve; });
      }
      return writeFakeReadySite(job);
    },
  });

  try {
    // 1. Seed a targetErrors entry on pages/guide, then clear the forced error
    store.setForcedError('pages/guide', Object.assign(new Error('Transient guide error'), { stage: 'capture', code: 'check-failed' }));
    const guideErr = await wp.build({ key: 'pages/guide', sourceGeneration: guideGen });
    assert.equal(guideErr.state, 'failed');
    assert.ok(guideErr.error);
    store.setForcedError('pages/guide', null);

    // 2. Join pages/index and pages/guide on one worker, retire pages/index mid-flight
    holdWorker = true;
    const bHome = await wp.build({ key: 'pages/index', sourceGeneration: homeGen });
    const bGuide = await wp.build({ key: 'pages/guide', sourceGeneration: guideGen });
    assert.equal(bHome.state, 'building');
    assert.equal(bGuide.state, 'building');
    assert.equal(workerCount, 1);

    store.retire('pages/index');
    releaseWorker();
    holdWorker = false;

    const guideReady = await waitForStatus(wp, { key: 'pages/guide', sourceGeneration: guideGen }, (s) => s.state === 'current');
    assert.equal(guideReady.error, null, 'Successful build must clear targetErrors for included surviving target');
    await assert.rejects(
      () => wp.status({ key: 'pages/index', sourceGeneration: homeGen }),
      (err) => err.statusCode === 409,
    );

    // 3. Immediate 0 ms publish-to-draft revocation via in-memory store.byKey inside scan cache TTL
    const rev1 = guideReady.revision;
    const lease = wp.acquire('published', rev1);
    assert.ok(lease);
    lease.release();
    store.byKey.get('pages/guide').metadata.status = 'draft';
    await wp.checkPublished();
    assert.equal(wp.acquire('published', rev1), null, 'In-memory draft flip must revoke published revision at 0 ms');
  } finally {
    await wp.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runEditCommand owns writerPreview creation, gateway injection, startup failure cleanup, and exitPromise shutdown', async () => {
  const dir = createProjectDir();
  const upstream = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.searchParams.get('gutendocs_internal_login') === '1') {
      res.setHeader('Set-Cookie', 'wordpress_logged_in_edit=1; Path=/; HttpOnly');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, editUrl: '/wp-admin/post.php?post=101&action=edit' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));

  try {
    const config = loadConfig(dir);
    const { startEditGateway } = await import('../../src/playground/gateway.js');

    // 1. Normal flow: creates writerPreview, wires it into gateway, serves 200 on status, stops cleanly
    const store1 = createFakeStore(config);
    let stop1Count = 0;
    const handle = await runEditCommand({
      args: ['--host', '127.0.0.1', '--no-open'],
      cwd: dir,
      stdout: { write() {} },
      waitForSignal: false,
      startGateway: startEditGateway,
      startSession: async () => ({
        mode: 'edit',
        store: store1,
        wordpressVersion: '7.2',
        importedCount: 3,
        loginSecret: 'edit-login-sec',
        proxySecret: 'edit-proxy-sec',
        playgroundPort: upstream.address().port,
        playgroundOrigin: `http://127.0.0.1:${upstream.address().port}`,
        homePostId: 101,
        async stop() { stop1Count += 1; },
      }),
    });
    assert.ok(handle.writerPreview);
    const { token } = handle.gateway.issueLaunchUrl(handle.gateway.localOrigin);
    const sessRes = await fetch(`${handle.gateway.localOrigin}/_gutendocs/session`, {
      method: 'POST',
      headers: { Origin: handle.gateway.localOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    assert.equal(sessRes.status, 200);
    const cookie = (sessRes.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
    const homeGen = store1.byKey.get('pages/index').sourceGeneration;
    const stRes = await fetch(
      `${handle.gateway.localOrigin}/_gutendocs/preview/status?key=pages%2Findex&sourceGeneration=${homeGen}`,
      { headers: { Cookie: cookie } },
    );
    assert.equal(stRes.status, 200);
    assert.equal((await stRes.json()).state, 'idle');

    await handle.stop();
    assert.equal(stop1Count, 1);
    await assert.rejects(() => handle.writerPreview.status({ key: 'pages/index', sourceGeneration: homeGen }));

    // 2. Startup failure: gateway throws -> session.stop() still invoked
    let stop2Count = 0;
    let passedPreview = null;
    await assert.rejects(
      () => runEditCommand({
        args: ['--host', '127.0.0.1', '--no-open'],
        cwd: dir,
        stdout: { write() {} },
        waitForSignal: false,
        startGateway: async ({ writerPreview }) => {
          passedPreview = writerPreview;
          throw new Error('gateway boom');
        },
        startSession: async () => ({
          mode: 'edit',
          store: createFakeStore(config),
          wordpressVersion: '7.2',
          importedCount: 3,
          loginSecret: 'edit-login-sec-2',
          proxySecret: 'edit-proxy-sec-2',
          playgroundPort: upstream.address().port,
          playgroundOrigin: `http://127.0.0.1:${upstream.address().port}`,
          homePostId: 101,
          async stop() { stop2Count += 1; },
        }),
      }),
      /gateway boom/,
    );
    assert.ok(passedPreview);
    assert.equal(stop2Count, 1);
    await assert.rejects(() => passedPreview.status({ key: 'pages/index', sourceGeneration: 'g1' }));

    // 3. session.exitPromise shuts down writerPreview, gateway, and session cleanly
    let stop3Count = 0;
    let resolveExit;
    const exitPromise = new Promise((resolve) => { resolveExit = resolve; });
    const editRun = runEditCommand({
      args: ['--host', '127.0.0.1', '--no-open'],
      cwd: dir,
      stdout: { write() {} },
      waitForSignal: true,
      startGateway: startEditGateway,
      startSession: async () => ({
        mode: 'edit',
        store: createFakeStore(config),
        wordpressVersion: '7.2',
        importedCount: 3,
        loginSecret: 'edit-login-sec-3',
        proxySecret: 'edit-proxy-sec-3',
        playgroundPort: upstream.address().port,
        playgroundOrigin: `http://127.0.0.1:${upstream.address().port}`,
        homePostId: 101,
        exitPromise,
        async stop() { stop3Count += 1; },
      }),
      onReady() {
        resolveExit();
      },
    });
    const exited = await editRun;
    assert.equal(stop3Count, 1);
    await assert.rejects(() => exited.writerPreview.status({ key: 'pages/index', sourceGeneration: 'g1' }));
  } finally {
    await new Promise((resolve) => upstream.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
