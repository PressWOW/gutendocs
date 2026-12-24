import assert from 'node:assert/strict';
import http from 'node:http';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { validateConfig } from '../../src/config/index.js';
import {
  DocumentStore,
  FileIpcServer,
  loadContentAdapter,
  projectEditDocumentMedia,
  sha256Hex,
  startEditGateway,
  stripEditorMediaProjection,
} from '../../src/playground/index.js';

const TINY_PNG_A = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const TINY_PNG_B = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function createProject(extraConfig = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd29-unit-'));
  const config = validateConfig(
    {
      version: 1,
      title: 'GD-29 Unit Docs',
      postTypes: {
        guides: { type: 'guide', label: 'Guides', hierarchical: true },
      },
      ...extraConfig,
    },
    { projectRoot: dir },
  );
  mkdirSync(path.join(dir, 'docs', 'pages', 'assets'), { recursive: true });
  mkdirSync(path.join(dir, 'docs', 'posts'), { recursive: true });
  mkdirSync(path.join(dir, 'docs', 'guides'), { recursive: true });
  const stageMedia = path.join(dir, '.staged-media');
  mkdirSync(stageMedia, { recursive: true });
  return { dir, config, stageMedia };
}

test('DocumentStore version tuple V, generation retirement, and same-path/same-byte recreation allocate a new generation', async () => {
  const { dir, config, stageMedia } = createProject();
  try {
    const adapter = await loadContentAdapter();
    const pagePath = path.join(dir, 'docs', 'pages', 'index.md');
    const originalMd = '---\ntitle: Home\n---\n\nInitial body.\n';
    writeFileSync(pagePath, originalMd, 'utf8');

    const store = new DocumentStore({
      config,
      contentAdapter: adapter,
      settleOptions: { quietMs: 20, missingRetryMs: 60, maxWaitMs: 300, pollStepMs: 15 },
    });
    store.setStagedMediaDir(stageMedia);
    store.initialize();

    const bootDocs = store.projectBootstrapDocumentsForEdit();
    assert.equal(bootDocs.length, 1);
    const gen1 = bootDocs[0].sourceGeneration;
    const hash1 = bootDocs[0].baseHash;
    const proj1 = bootDocs[0].projectionHash;
    assert.match(gen1, /^g\d+$/);
    assert.match(proj1, /^[a-f0-9]{64}$/);

    // 1. Unchanged check hits fast path and leaves file bytes and mtime untouched
    const mtimeBefore = statSync(pagePath, { bigint: true }).mtimeNs;
    const okCheck = await store.check({
      key: 'pages/index',
      baseHash: hash1,
      sourceGeneration: gen1,
      projectionHash: proj1,
    });
    assert.equal(okCheck.status, 'ok');
    assert.equal(okCheck.reason, 'unchanged');
    assert.equal(okCheck.sourceGeneration, gen1);
    assert.equal(statSync(pagePath, { bigint: true }).mtimeNs, mtimeBefore);

    // 2. Confirmed deletion retires gen1
    unlinkSync(pagePath);
    const missingCheck = await store.check({
      key: 'pages/index',
      baseHash: hash1,
      sourceGeneration: gen1,
    });
    assert.equal(missingCheck.status, 'missing');
    assert.equal(missingCheck.exists, false);
    assert.equal(missingCheck.retired, true);

    // 3. Recreating the EXACT SAME bytes at the EXACT SAME path allocates a NEW generation (gen2 !== gen1)
    writeFileSync(pagePath, originalMd, 'utf8');
    const rec = await store.reconcile({ type: 'page', known: {}, knownGenerations: {} });
    assert.equal(rec.status, 'ok');
    assert.equal(rec.complete, true);
    const gen2 = rec.activeGenerations['pages/index'];
    assert.match(gen2, /^g\d+$/);
    assert.notEqual(gen2, gen1, 'Recreated file after confirmed deletion must receive a brand-new sourceGeneration');

    // 4. Old tab holding retired gen1 is permanently rejected even though identical bytes exist on disk
    const oldTabCheck = await store.check({
      key: 'pages/index',
      baseHash: hash1,
      sourceGeneration: gen1,
    });
    assert.equal(oldTabCheck.status, 'missing');
    assert.equal(oldTabCheck.retired, true);

    const oldTabSave = await store.save({
      key: 'pages/index',
      baseHash: hash1,
      sourceGeneration: gen1,
      metadata: { title: 'Resurrection Attempt' },
      postContent: '<!-- wp:paragraph -->\n<p>Must not resurrect.</p>\n<!-- /wp:paragraph -->',
    });
    assert.equal(oldTabSave.status, 'conflict');
    assert.equal(oldTabSave.retired, true);
    assert.equal(readFileSync(pagePath, 'utf8'), originalMd);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('malformed file returns invalid (distinct from missing), retains diagnostics, and recovers even when repaired to identical bytes', async () => {
  const { dir, config, stageMedia } = createProject();
  try {
    const adapter = await loadContentAdapter();
    const pagePath = path.join(dir, 'docs', 'pages', 'index.md');
    const validMd = '---\ntitle: Home\n---\n\nValid body.\n';
    writeFileSync(pagePath, validMd, 'utf8');

    const store = new DocumentStore({
      config,
      contentAdapter: adapter,
      settleOptions: { quietMs: 20, missingRetryMs: 60, maxWaitMs: 300, pollStepMs: 15 },
    });
    store.setStagedMediaDir(stageMedia);
    store.initialize();
    const [boot] = store.projectBootstrapDocumentsForEdit();

    // Break frontmatter (missing title / bad YAML)
    writeFileSync(pagePath, '---\ntitle: ""\nstatus: bogus\n---\n\nBroken.\n', 'utf8');
    const badCheck = await store.check({
      key: 'pages/index',
      baseHash: boot.baseHash,
      sourceGeneration: boot.sourceGeneration,
    });
    assert.equal(badCheck.status, 'invalid');
    assert.equal(badCheck.exists, true);
    assert.equal(badCheck.retired, false);
    assert.ok(badCheck.diagnostics.length >= 1);
    assert.equal(badCheck.diagnostics[0].relativeFile, 'pages/index.md');

    // Reconcile must keep pages/index in presentKeys & invalidKeys (NEVER retiredKeys!)
    const badRec = await store.reconcile({
      type: 'page',
      known: { 'pages/index': boot.projectionHash },
      knownGenerations: { 'pages/index': boot.sourceGeneration },
    });
    assert.equal(badRec.status, 'ok');
    assert.ok(badRec.presentKeys.includes('pages/index'));
    assert.ok(badRec.invalidKeys.includes('pages/index'));
    assert.equal(badRec.retiredKeys.includes('pages/index'), false);
    assert.ok(badRec.diagnostics.some((d) => d.relativeFile === 'pages/index.md'));

    // Repair file back to the EXACT prior bytes -> recovers cleanly!
    writeFileSync(pagePath, validMd, 'utf8');
    const recoveredCheck = await store.check({
      key: 'pages/index',
      baseHash: boot.baseHash,
      sourceGeneration: boot.sourceGeneration,
    });
    assert.equal(recoveredCheck.status, 'ok');
    assert.equal(recoveredCheck.exists, true);
    assert.deepEqual(recoveredCheck.diagnostics, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('atomic temp+rename replacement settles cleanly, and post-temp/pre-rename save race discards temp and returns 409 conflict', async () => {
  const { dir, config, stageMedia } = createProject();
  try {
    const adapter = await loadContentAdapter();
    const pagePath = path.join(dir, 'docs', 'pages', 'index.md');
    writeFileSync(pagePath, '---\ntitle: Home\n---\n\nV1.\n', 'utf8');

    const store = new DocumentStore({
      config,
      contentAdapter: adapter,
      settleOptions: { quietMs: 25, missingRetryMs: 80, maxWaitMs: 400, pollStepMs: 15 },
    });
    store.setStagedMediaDir(stageMedia);
    store.initialize();
    const [boot] = store.projectBootstrapDocumentsForEdit();

    // Atomic replacement via temp file + rename
    const tmpSwap = path.join(dir, 'docs', 'pages', '.atomic-swap.tmp');
    const v2Md = '---\ntitle: Home V2\n---\n\nAtomic swap body.\n';
    writeFileSync(tmpSwap, v2Md, 'utf8');
    renameSync(tmpSwap, pagePath);

    const swapCheck = await store.check({
      key: 'pages/index',
      baseHash: boot.baseHash,
      sourceGeneration: boot.sourceGeneration,
      includeDocument: true,
    });
    assert.equal(swapCheck.status, 'conflict');
    assert.equal(swapCheck.reason, 'changed');
    assert.equal(swapCheck.sourceGeneration, boot.sourceGeneration, 'Atomic update keeps active generation');
    assert.equal(swapCheck.document.metadata.title, 'Home V2');

    // Inject late race AFTER temp file is written and immediately BEFORE renameSync commits
    const racingMd = '---\ntitle: Racing External Write\n---\n\nWritten mid-save.\n';
    let capturedTempPath = null;
    store._beforeCommitHook = async ({ op, tempPath }) => {
      assert.equal(op, 'save');
      capturedTempPath = tempPath;
      assert.equal(existsSync(tempPath), true, 'Temp file should exist before pre-rename check');
      writeFileSync(pagePath, racingMd, 'utf8');
    };

    const raceRes = await store.save({
      key: 'pages/index',
      baseHash: swapCheck.currentHash,
      sourceGeneration: boot.sourceGeneration,
      metadata: { title: 'Editor Save Losing Race' },
      postContent: '<!-- wp:paragraph -->\n<p>Must lose race.</p>\n<!-- /wp:paragraph -->',
    });
    store._beforeCommitHook = null;

    assert.equal(raceRes.status, 'conflict');
    assert.equal(raceRes.code, 'BASE_HASH_CONFLICT');
    assert.equal(raceRes.currentHash, sha256Hex(Buffer.from(racingMd, 'utf8')));
    assert.equal(existsSync(capturedTempPath), false, 'Temp file must be cleaned up on late conflict');
    assert.equal(readFileSync(pagePath, 'utf8'), racingMd, 'Racing external bytes must remain untouched');

    // Exclusive create fails with conflict if destination already exists on disk
    const existingTarget = path.join(dir, 'docs', 'pages', 'concurrent.md');
    writeFileSync(existingTarget, '---\ntitle: Already There\n---\n\nKeep me.\n', 'utf8');
    const createRes = await store.save({
      key: 'pages/concurrent',
      baseHash: null,
      metadata: { title: 'Concurrent Create' },
      postContent: '<!-- wp:paragraph -->\n<p>Should conflict.</p>\n<!-- /wp:paragraph -->',
    });
    assert.equal(createRes.status, 'conflict');
    assert.match(readFileSync(existingTarget, 'utf8'), /Already There/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('edit-only media projection mirrors changed assets, updates projectionHash on same-name image swap, and strips reversibly', async () => {
  const { dir, config, stageMedia } = createProject();
  try {
    const adapter = await loadContentAdapter();
    const imgPath = path.join(dir, 'docs', 'pages', 'assets', 'hero.png');
    const pagePath = path.join(dir, 'docs', 'pages', 'index.md');
    writeFileSync(imgPath, TINY_PNG_A);
    const mdSource = [
      '---',
      'title: Media Test',
      'featuredImage: ./assets/hero.png',
      '---',
      '',
      '![Hero](assets/hero.png?size=large#top)',
      '',
      '```html',
      '<img src="/wp-content/gutendocs-media/pages/assets/hero.png?gd=deadbeef1234" />',
      '```',
      '',
    ].join('\n');
    writeFileSync(pagePath, mdSource, 'utf8');

    const store = new DocumentStore({
      config,
      contentAdapter: adapter,
      settleOptions: { quietMs: 20, missingRetryMs: 60, maxWaitMs: 300, pollStepMs: 15 },
    });
    store.setStagedMediaDir(stageMedia);
    store.initialize();

    const [boot] = store.projectBootstrapDocumentsForEdit();
    assert.match(
      boot.postContent,
      /src="\/wp-content\/gutendocs-media\/pages\/assets\/hero\.png\?size=large&amp;gd=[a-f0-9]{12}#top"/,
    );
    assert.equal(existsSync(path.join(stageMedia, 'pages', 'assets', 'hero.png')), true);
    assert.deepEqual(readFileSync(path.join(stageMedia, 'pages', 'assets', 'hero.png')), TINY_PNG_A);

    // Stripping generated editor URLs restores exact original spelling (`assets/hero.png?size=large#top`) and leaves code blocks untouched
    const stripped = stripEditorMediaProjection(boot.postContent, {
      entryRelPath: 'pages/index.md',
      docsDir: config.paths.docs,
      absPath: pagePath,
      existingPostContent: store.byKey.get('pages/index').postContent,
    });
    assert.match(stripped, /src="assets\/hero\.png\?size=large#top"/);
    assert.match(stripped, /gd=deadbeef1234/, 'Code block literal URL must remain untouched');

    // Replace same-name image pixels WITHOUT modifying Markdown bytes
    const mdMtimeBefore = statSync(pagePath, { bigint: true }).mtimeNs;
    writeFileSync(imgPath, TINY_PNG_B);

    const imgCheck = await store.check({
      key: 'pages/index',
      baseHash: boot.baseHash,
      sourceGeneration: boot.sourceGeneration,
      projectionHash: boot.projectionHash,
      includeDocument: true,
    });
    assert.equal(imgCheck.status, 'conflict');
    assert.equal(imgCheck.reason, 'projection-changed');
    assert.equal(imgCheck.currentHash, boot.baseHash, 'Markdown byte hash stays identical');
    assert.notEqual(imgCheck.projectionHash, boot.projectionHash, 'projectionHash updates on same-name image swap');
    assert.deepEqual(
      readFileSync(path.join(stageMedia, 'pages', 'assets', 'hero.png')),
      TINY_PNG_B,
      'Staged media mirror must update atomically with new pixels',
    );
    assert.equal(statSync(pagePath, { bigint: true }).mtimeNs, mdMtimeBefore, 'Read/refresh must not touch Markdown file');

    // Saving unchanged content back through store.save strips generated ?gd= token and keeps Markdown byte-identical!
    const noopSave = await store.save({
      key: 'pages/index',
      baseHash: boot.baseHash,
      sourceGeneration: boot.sourceGeneration,
      metadata: { title: 'Media Test', status: 'publish', order: 0 },
      postContent: imgCheck.document.postContent,
    });
    assert.equal(noopSave.status, 'ok');
    assert.equal(noopSave.written, false);
    assert.equal(readFileSync(pagePath, 'utf8'), mdSource);

    // Symlink asset escape is rejected before mirroring
    const outsideImg = path.join(dir, 'outside.png');
    writeFileSync(outsideImg, TINY_PNG_A);
    const symlinkAsset = path.join(dir, 'docs', 'pages', 'assets', 'link.png');
    symlinkSync(outsideImg, symlinkAsset);
    const badProj = projectEditDocumentMedia(config, {
      postContent: '<img src="./assets/link.png" alt="escape" />',
      entryRelPath: 'pages/index.md',
      absPath: pagePath,
      stagedMediaDir: stageMedia,
      mirror: true,
    });
    assert.equal(badProj.ok, false);
    assert.equal(existsSync(path.join(stageMedia, 'pages', 'assets', 'link.png')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('incomplete scan (unreadable directory) never retires existing documents, and IPC reconcile skips 2000-entry mutation cache bloat', async () => {
  const { dir, config, stageMedia } = createProject();
  const ipcDir = path.join(dir, '.ipc');
  const pagesDir = path.join(dir, 'docs', 'pages');
  try {
    const adapter = await loadContentAdapter();
    writeFileSync(path.join(pagesDir, 'index.md'), '---\ntitle: Home\n---\n\nBody.\n', 'utf8');

    const store = new DocumentStore({
      config,
      contentAdapter: adapter,
      settleOptions: { quietMs: 20, missingRetryMs: 60, maxWaitMs: 300, pollStepMs: 15 },
    });
    store.setStagedMediaDir(stageMedia);
    store.initialize();
    const [boot] = store.projectBootstrapDocumentsForEdit();

    // Test FileIpcServer accepts `reconcile` and places it in bounded readOutcomes instead of mutation outcomes
    const server = new FileIpcServer({
      ipcDir,
      sessionId: 'sess-gd29-ipc',
      pollIntervalMs: 10,
      handler: async (env) => {
        if (env.operation === 'reconcile') {
          return store.reconcile(env.payload ?? {});
        }
        return { status: 'ok', currentHash: null };
      },
    });
    server.start();
    try {
      const reqId = 'req_reconcile_001';
      writeFileSync(
        path.join(ipcDir, 'inbox', `${reqId}.json`),
        JSON.stringify({
          version: 1,
          session: 'sess-gd29-ipc',
          requestId: reqId,
          operation: 'reconcile',
          key: null,
          baseHash: null,
          payload: { type: 'page', known: {}, knownGenerations: {} },
        }),
      );
      const outPath = path.join(ipcDir, 'outbox', `${reqId}.json`);
      const deadline = Date.now() + 3000;
      while (!existsSync(outPath) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(existsSync(outPath), true);
      const reply = JSON.parse(readFileSync(outPath, 'utf8'));
      assert.equal(reply.status, 'ok');
      assert.equal(reply.complete, true);
      assert.equal(server.outcomes.has(reqId), false, 'reconcile must not bloat the 2000-entry mutation outcome cache');
      assert.equal(server.readOutcomes.has(reqId), true);
    } finally {
      await server.stop();
    }

    // Unreadable directory test (skip if running as root where chmod 000 still allows reads)
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      chmodSync(pagesDir, 0o000);
      try {
        const failedRec = await store.reconcile({
          type: 'page',
          known: { 'pages/index': boot.projectionHash },
          knownGenerations: { 'pages/index': boot.sourceGeneration },
        });
        assert.equal(failedRec.complete, false);
        assert.equal(store.getLifecycle('pages/index')?.state, 'active', 'Incomplete scan must never retire lifecycle');
      } finally {
        chmodSync(pagesDir, 0o755);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('O(target/changed) scaling: idle polling, single-target first open, and admin reconcile never re-parse unchanged project files (5 vs 120 docs)', async () => {
  const realAdapter = await loadContentAdapter();

  async function measureProject(docCount) {
    const { dir, config, stageMedia } = createProject();
    let parseCount = 0;
    const countingAdapter = {
      parseDocument(buffer, opts) {
        parseCount += 1;
        return realAdapter.parseDocument(buffer, opts);
      },
      serializeDocument(doc, opts) {
        return realAdapter.serializeDocument(doc, opts);
      },
    };

    try {
      const pagesDir = path.join(dir, 'docs', 'pages');
      writeFileSync(path.join(pagesDir, 'index.md'), '---\ntitle: Home\n---\n\nHome body.\n', 'utf8');
      for (let i = 1; i < docCount; i += 1) {
        writeFileSync(
          path.join(pagesDir, `page-${String(i).padStart(3, '0')}.md`),
          `---\ntitle: Page ${i}\norder: ${i}\n---\n\nContent for page ${i} with **Markdown**.\n`,
          'utf8',
        );
      }

      const store = new DocumentStore({
        config,
        contentAdapter: countingAdapter,
        settleOptions: { quietMs: 0, missingRetryMs: 30, maxWaitMs: 200, pollStepMs: 10 },
      });
      store.setStagedMediaDir(stageMedia);
      store.initialize();
      const boot = store.projectBootstrapDocumentsForEdit();
      const known = Object.fromEntries(boot.map((d) => [d.key, d.projectionHash]));
      const knownGenerations = Object.fromEntries(boot.map((d) => [d.key, d.sourceGeneration]));
      const targetDoc = boot.find((d) => d.key === 'pages/page-001');
      const targetPath = path.join(pagesDir, 'page-001.md');

      // 1. Idle poll (0 files changed) -> MUST parse 0 files
      parseCount = 0;
      const tIdle0 = performance.now();
      const idleRes = await store.check({
        key: targetDoc.key,
        baseHash: targetDoc.baseHash,
        sourceGeneration: targetDoc.sourceGeneration,
        projectionHash: targetDoc.projectionHash,
        includeDocument: false,
      });
      const idleMs = performance.now() - tIdle0;
      assert.equal(idleRes.status, 'ok');
      assert.equal(parseCount, 0, `Idle poll in ${docCount}-doc project must parse 0 files`);

      // 2. Single-target first open (0 files changed) -> MUST parse 0 files
      parseCount = 0;
      const tOpenUnchanged0 = performance.now();
      const openUnchangedRes = await store.check({
        key: targetDoc.key,
        baseHash: null,
        sourceGeneration: targetDoc.sourceGeneration,
        includeDocument: true,
        includeAncestors: true,
      });
      const openUnchangedMs = performance.now() - tOpenUnchanged0;
      assert.equal(openUnchangedRes.status, 'ok');
      assert.equal(parseCount, 0, `Unchanged first open in ${docCount}-doc project must parse 0 files`);

      // 3. Edit 1 file on disk -> single-target first open -> MUST parse ONLY 1 file!
      writeFileSync(targetPath, '---\ntitle: Page 1 Edited\norder: 1\n---\n\nEdited body once.\n', 'utf8');
      parseCount = 0;
      const tOpenChanged0 = performance.now();
      const openChangedRes = await store.check({
        key: targetDoc.key,
        baseHash: null,
        sourceGeneration: targetDoc.sourceGeneration,
        includeDocument: true,
        includeAncestors: true,
      });
      const openChangedMs = performance.now() - tOpenChanged0;
      assert.equal(openChangedRes.status, 'ok');
      assert.equal(openChangedRes.document.metadata.title, 'Page 1 Edited');
      assert.equal(parseCount, 1, `Changed single-target open in ${docCount}-doc project must parse only 1 file`);

      // 4. Edit 1 different file on disk -> admin list reconcile -> MUST parse ONLY 1 file!
      writeFileSync(
        path.join(pagesDir, 'page-002.md'),
        '---\ntitle: Page 2 Edited\norder: 2\n---\n\nEdited for list reconcile.\n',
        'utf8',
      );
      parseCount = 0;
      const tReconcile0 = performance.now();
      const recRes = await store.reconcile({ type: 'page', known, knownGenerations });
      const reconcileMs = performance.now() - tReconcile0;
      assert.equal(recRes.status, 'ok');
      assert.equal(recRes.complete, true);
      assert.equal(parseCount, 1, `Admin list reconcile with 1 changed file in ${docCount}-doc project must parse only 1 file`);
      assert.equal(recRes.changedDocuments.length, 2); // page-001 (edited above) + page-002 (edited now)

      return {
        docCount,
        idleMs: Number(idleMs.toFixed(2)),
        openUnchangedMs: Number(openUnchangedMs.toFixed(2)),
        openChangedMs: Number(openChangedMs.toFixed(2)),
        reconcileMs: Number(reconcileMs.toFixed(2)),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const small = await measureProject(5);
  const large = await measureProject(120);
  console.log('[GD-29 scaling benchmark]', JSON.stringify({ small, large }));
  assert.ok(large.openChangedMs < 250, `120-doc single-target open should stay fast (got ${large.openChangedMs}ms)`);
  assert.ok(large.reconcileMs < 500, `120-doc incremental reconcile should stay fast (got ${large.reconcileMs}ms)`);
});

function rawHttpGet({ host = '127.0.0.1', port, pathAndQuery, headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host, port, method: 'GET', path: pathAndQuery, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test('gateway GET /_gutendocs/poll enforces Host/auth/key validation, no-store, minimal { changed, status } contract, and header stripping on proxied WP calls', async () => {
  const { dir, config, stageMedia } = createProject();
  const loginSecret = 'login-secret-value-0123456789abcdef';
  const proxySecret = 'proxy-secret-value-fedcba9876543210';
  const sessionId = 'ipc-session-secret-xyz';
  let lastUpstreamHeaders = null;
  let upstreamServer = null;
  let gateway = null;

  try {
    const adapter = await loadContentAdapter();
    const pagePath = path.join(dir, 'docs', 'pages', 'index.md');
    const heroPath = path.join(dir, 'docs', 'pages', 'assets', 'hero.png');
    writeFileSync(heroPath, TINY_PNG_A);
    const initialMd = '---\ntitle: Secret Poll Title\nfeaturedImage: ./assets/hero.png\n---\n\nConfidential body text.\n';
    writeFileSync(pagePath, initialMd, 'utf8');

    const store = new DocumentStore({
      config,
      contentAdapter: adapter,
      settleOptions: { quietMs: 20, missingRetryMs: 60, maxWaitMs: 300, pollStepMs: 10 },
    });
    store.setStagedMediaDir(stageMedia);
    store.initialize();
    const [boot] = store.projectBootstrapDocumentsForEdit();

    upstreamServer = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/?gutendocs_internal_login=1') {
        if (req.headers['x-gutendocs-login-secret'] !== loginSecret) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false }));
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': ['wordpress_logged_in_test=wp-auth-token; Path=/; HttpOnly'],
        });
        res.end(JSON.stringify({ ok: true, userId: 1, homePostId: 100001, editUrl: '/wp-admin/post.php?post=100001&action=edit' }));
        return;
      }
      lastUpstreamHeaders = { ...req.headers };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
    const upstreamPort = upstreamServer.address().port;

    gateway = await startEditGateway({
      session: {
        mode: 'edit',
        playgroundPort: upstreamPort,
        playgroundOrigin: `http://127.0.0.1:${upstreamPort}`,
        loginSecret,
        proxySecret,
        homePostId: 100001,
        store,
      },
      host: '127.0.0.1',
      port: 0,
    });

    const origin = gateway.localOrigin;

    // 1. Wrong Host rejected with 403 + Cache-Control: no-store
    const badHost = await rawHttpGet({
      port: gateway.port,
      pathAndQuery: '/_gutendocs/poll?key=pages/index',
      headers: { Host: 'evil.example:12345' },
    });
    assert.equal(badHost.status, 403);
    assert.match(String(badHost.headers['cache-control'] || ''), /no-store/);

    // 2. Missing cookie & forged cookie rejected with 401 + Cache-Control: no-store
    const noAuth = await fetch(`${origin}/_gutendocs/poll?key=pages/index`, {
      headers: { Accept: 'application/json' },
    });
    assert.equal(noAuth.status, 401);
    assert.match(noAuth.headers.get('cache-control') || '', /no-store/);

    const forgedAuth = await fetch(`${origin}/_gutendocs/poll?key=pages/index`, {
      headers: { Accept: 'application/json', Cookie: 'gutendocs_gateway_session=forged-session' },
    });
    assert.equal(forgedAuth.status, 401);
    assert.match(forgedAuth.headers.get('cache-control') || '', /no-store/);

    // Authenticate legitimately via single-use launch token
    const { token } = gateway.issueLaunchUrl(origin);
    const loginRes = await fetch(`${origin}/_gutendocs/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ token }),
    });
    assert.equal(loginRes.status, 200);
    const cookieHeader = (loginRes.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');

    // 3. Blocked internal query parameters rejected even when authenticated
    for (const q of ['gutendocs_internal_login=1', 'gutendocs_health=1', 'gutendocs.internal_login=1']) {
      const blocked = await fetch(`${origin}/_gutendocs/poll?key=pages/index&${q}`, {
        headers: { Cookie: cookieHeader },
      });
      assert.equal(blocked.status, 403, `Expected 403 for internal param ${q}`);
      assert.match(blocked.headers.get('cache-control') || '', /no-store/);
    }

    // 4. Invalid / traversal / uppercase / oversized keys rejected with 400 + no-store
    for (const badKey of ['', '../secret', 'pages/../index', 'Pages/Index', `pages/${'a'.repeat(520)}`]) {
      const badRes = await fetch(`${origin}/_gutendocs/poll?key=${encodeURIComponent(badKey)}`, {
        headers: { Cookie: cookieHeader },
      });
      assert.equal(badRes.status, 400, `Expected 400 for bad key "${badKey.slice(0, 40)}"`);
      assert.match(badRes.headers.get('cache-control') || '', /no-store/);
    }

    async function assertMinimalPoll(query, expected) {
      const res = await fetch(`${origin}/_gutendocs/poll?${query}`, {
        headers: { Cookie: cookieHeader },
      });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('cache-control') || '', /no-store/);
      const raw = await res.text();
      const body = JSON.parse(raw);
      assert.deepEqual(Object.keys(body).sort(), ['changed', 'status'], 'poll response must expose strictly { changed, status }');
      assert.deepEqual(body, expected);
      for (const forbidden of [
        'Secret Poll Title',
        'Confidential body text',
        dir,
        pagePath,
        boot.baseHash,
        boot.projectionHash,
        loginSecret,
        proxySecret,
        sessionId,
        'diagnostics',
        'currentHash',
        'ipcDir',
      ]) {
        assert.equal(raw.includes(forbidden), false, `poll response leaked forbidden substring: ${forbidden}`);
      }
    }

    const baseQuery = `key=pages/index&baseHash=${boot.baseHash}&sourceGeneration=${boot.sourceGeneration}&projectionHash=${boot.projectionHash}`;

    // 5a. Unchanged -> { changed: false, status: 'ok' } without touching file bytes or mtime
    const mtimeBefore = statSync(pagePath, { bigint: true }).mtimeNs;
    await assertMinimalPoll(baseQuery, { changed: false, status: 'ok' });
    assert.equal(readFileSync(pagePath, 'utf8'), initialMd);
    assert.equal(statSync(pagePath, { bigint: true }).mtimeNs, mtimeBefore);

    // 5b. External Markdown change -> { changed: true, status: 'conflict' }
    writeFileSync(pagePath, initialMd.replace('Confidential body text.', 'Updated secret body.'), 'utf8');
    await assertMinimalPoll(baseQuery, { changed: true, status: 'conflict' });

    // 5c. Media-only same-name swap (Markdown untouched) -> { changed: true, status: 'conflict' }
    const afterMdEdit = await store.check({
      key: 'pages/index',
      baseHash: null,
      sourceGeneration: boot.sourceGeneration,
      includeDocument: false,
    });
    writeFileSync(heroPath, TINY_PNG_B);
    await assertMinimalPoll(
      `key=pages/index&baseHash=${afterMdEdit.currentHash}&sourceGeneration=${afterMdEdit.sourceGeneration}&projectionHash=${afterMdEdit.projectionHash}`,
      { changed: true, status: 'conflict' },
    );

    // 5d. Malformed Markdown -> { changed: true, status: 'invalid' } (never leaks diagnostics or file content)
    writeFileSync(pagePath, '---\ntitle: ""\nstatus: bogus\n---\n\nConfidential broken body.\n', 'utf8');
    await assertMinimalPoll(baseQuery, { changed: true, status: 'invalid' });

    // 5e. Deleted file -> { changed: true, status: 'missing' }
    unlinkSync(pagePath);
    await assertMinimalPoll(baseQuery, { changed: true, status: 'missing' });

    // 5f. Recreated same path + bytes -> old retired generation still gets { changed: true, status: 'missing' }
    writeFileSync(pagePath, initialMd, 'utf8');
    await assertMinimalPoll(baseQuery, { changed: true, status: 'missing' });

    // 6. Proxied WP REST header boundary: strips spoofed internal secrets & invalid version headers, preserves nonce/cookie/valid headers
    const proxyRes = await fetch(`${origin}/wp-json/wp/v2/pages/100001`, {
      method: 'POST',
      headers: {
        Origin: origin,
        Cookie: cookieHeader,
        'Content-Type': 'application/json',
        'X-WP-Nonce': 'nonce-abc123',
        'X-Gutendocs-Login-Secret': 'spoofed-login',
        'X-Gutendocs-Proxy-Secret': 'spoofed-proxy',
        'X-Gutendocs-Base-Hash': 'not-a-sha256',
        'X-Gutendocs-Key': 'pages/../escape',
        'X-Gutendocs-Source-Generation': 'g1',
      },
      body: JSON.stringify({ title: 'Test' }),
    });
    assert.equal(proxyRes.status, 200);
    assert.equal(lastUpstreamHeaders['x-gutendocs-proxy-secret'], proxySecret);
    assert.equal(lastUpstreamHeaders['x-gutendocs-login-secret'], undefined);
    assert.equal(lastUpstreamHeaders['x-gutendocs-base-hash'], undefined);
    assert.equal(lastUpstreamHeaders['x-gutendocs-key'], undefined);
    assert.equal(lastUpstreamHeaders['x-gutendocs-source-generation'], 'g1');
    assert.equal(lastUpstreamHeaders['x-wp-nonce'], 'nonce-abc123');
    assert.match(String(lastUpstreamHeaders.cookie || ''), /wordpress_logged_in_test=wp-auth-token/);
  } finally {
    if (gateway) await gateway.stop().catch(() => {});
    if (upstreamServer) await new Promise((r) => upstreamServer.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lifecycle transitions: untracked missing, atomic same-byte replacement, rename retirement, and old-token delete rejection', async () => {
  const { dir, config, stageMedia } = createProject();
  try {
    const adapter = await loadContentAdapter();
    const pagesDir = path.join(dir, 'docs', 'pages');
    const homePath = path.join(pagesDir, 'index.md');
    const origMd = '---\ntitle: Lifecycle Home\n---\n\nOriginal body.\n';
    writeFileSync(homePath, origMd, 'utf8');

    const store = new DocumentStore({
      config,
      contentAdapter: adapter,
      settleOptions: { quietMs: 15, missingRetryMs: 60, maxWaitMs: 300, pollStepMs: 10 },
    });
    store.setStagedMediaDir(stageMedia);
    store.initialize();
    const [boot] = store.projectBootstrapDocumentsForEdit();

    // 1. Untracked missing file (no lifecycle, baseHash: null) -> missing with retired: false
    const untrackedMissing = await store.check({ key: 'pages/never-existed', baseHash: null });
    assert.equal(untrackedMissing.status, 'missing');
    assert.equal(untrackedMissing.retired, false);

    // 2. Atomic temp+rename replacement with IDENTICAL bytes keeps SAME sourceGeneration & returns ok
    const sameTmp = path.join(pagesDir, '.same-bytes.tmp');
    writeFileSync(sameTmp, origMd, 'utf8');
    renameSync(sameTmp, homePath);
    const sameByteCheck = await store.check({
      key: 'pages/index',
      baseHash: boot.baseHash,
      sourceGeneration: boot.sourceGeneration,
      projectionHash: boot.projectionHash,
    });
    assert.equal(sameByteCheck.status, 'ok');
    assert.equal(sameByteCheck.sourceGeneration, boot.sourceGeneration);

    // 3. Approved bridge move retires old key generation; stale old-key check/save/delete all rejected with retired: true
    const moveTarget = path.join(pagesDir, 'moved-doc.md');
    const moveSrc = path.join(pagesDir, 'move-src.md');
    const moveMd = '---\ntitle: Move Source\n---\n\nMove me.\n';
    writeFileSync(moveSrc, moveMd, 'utf8');
    const srcInit = await store.check({ key: 'pages/move-src', baseHash: null });
    assert.equal(srcInit.status, 'ok');
    const oldMoveGen = srcInit.sourceGeneration;
    const oldMoveHash = srcInit.currentHash;

    const imp = store.impact({ oldKey: 'pages/move-src', proposedKey: 'pages/moved-doc', baseHash: oldMoveHash });
    assert.equal(imp.status, 'ok');
    const moveRes = await store.save({
      key: 'pages/move-src',
      newKey: 'pages/moved-doc',
      baseHash: oldMoveHash,
      sourceGeneration: oldMoveGen,
      snapshotDigest: imp.report.snapshotDigest,
      metadata: { title: 'Moved Doc', status: 'publish', order: 0 },
      postContent: '<!-- wp:paragraph -->\n<p>Moved body.</p>\n<!-- /wp:paragraph -->',
    });
    assert.equal(moveRes.status, 'ok');
    assert.equal(existsSync(moveSrc), false);
    assert.equal(existsSync(moveTarget), true);
    assert.notEqual(moveRes.sourceGeneration, oldMoveGen);

    const oldCheck = await store.check({ key: 'pages/move-src', baseHash: oldMoveHash, sourceGeneration: oldMoveGen });
    assert.equal(oldCheck.status, 'missing');
    assert.equal(oldCheck.retired, true);

    const oldSave = await store.save({
      key: 'pages/move-src',
      baseHash: oldMoveHash,
      sourceGeneration: oldMoveGen,
      metadata: { title: 'Old Key Save' },
      postContent: '<p>Nope</p>',
    });
    assert.equal(oldSave.status, 'conflict');
    assert.equal(oldSave.retired, true);

    const oldDelete = await store.delete({
      key: 'pages/move-src',
      baseHash: oldMoveHash,
      sourceGeneration: oldMoveGen,
    });
    assert.equal(oldDelete.status, 'conflict');
    assert.equal(oldDelete.retired, true);

    // 4. Delete + recreate exact same bytes at same path -> old sourceGeneration calling delete is rejected & preserves recreated file
    unlinkSync(homePath);
    const delCheck = await store.check({ key: 'pages/index', baseHash: boot.baseHash, sourceGeneration: boot.sourceGeneration });
    assert.equal(delCheck.status, 'missing');
    assert.equal(delCheck.retired, true);

    writeFileSync(homePath, origMd, 'utf8');
    const deleteRecreateAttempt = await store.delete({
      key: 'pages/index',
      baseHash: boot.baseHash,
      sourceGeneration: boot.sourceGeneration,
    });
    assert.equal(deleteRecreateAttempt.status, 'conflict');
    assert.equal(deleteRecreateAttempt.retired, true);
    assert.equal(readFileSync(homePath, 'utf8'), origMd);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settling handles rapid write bursts, transient unlink+recreate ENOENT, bounded settling status, and ignored temp filenames', async () => {
  const { dir, config, stageMedia } = createProject();
  try {
    const adapter = await loadContentAdapter();
    const pagesDir = path.join(dir, 'docs', 'pages');
    const pagePath = path.join(pagesDir, 'index.md');
    writeFileSync(pagePath, '---\ntitle: Burst V0\n---\n\nStart.\n', 'utf8');

    const store = new DocumentStore({
      config,
      contentAdapter: adapter,
      settleOptions: { quietMs: 180, missingRetryMs: 350, maxWaitMs: 1500, pollStepMs: 15 },
    });
    store.setStagedMediaDir(stageMedia);
    store.initialize();
    const [boot] = store.projectBootstrapDocumentsForEdit();

    // 1. Rapid burst of 5 consecutive writes spaced < quietMs settles on final V5 bytes
    writeFileSync(pagePath, '---\ntitle: Burst V1\n---\n\nBody version 1.\n', 'utf8');
    const burstCheckPromise = store.check({
      key: 'pages/index',
      baseHash: boot.baseHash,
      sourceGeneration: boot.sourceGeneration,
      includeDocument: true,
    });
    for (let i = 2; i <= 5; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
      writeFileSync(pagePath, `---\ntitle: Burst V${i}\n---\n\nBody version ${i}.\n`, 'utf8');
    }
    const burstRes = await burstCheckPromise;
    assert.equal(burstRes.status, 'conflict');
    assert.equal(burstRes.document.metadata.title, 'Burst V5');
    assert.match(burstRes.document.postContent, /Body version 5\./);

    // 2. Transient unlink + recreate within missingRetryMs does NOT retire lifecycle or return missing
    const curHash = burstRes.currentHash;
    const savedMd = readFileSync(pagePath, 'utf8');
    const transientCheckPromise = store.check({
      key: 'pages/index',
      baseHash: curHash,
      sourceGeneration: boot.sourceGeneration,
    });
    unlinkSync(pagePath);
    await new Promise((r) => setTimeout(r, 30));
    writeFileSync(pagePath, savedMd, 'utf8');
    const transientRes = await transientCheckPromise;
    assert.equal(transientRes.status, 'ok');
    assert.equal(transientRes.retired, false);
    assert.equal(store.getLifecycle('pages/index')?.state, 'active');

    // 3. Continuous mutations exceeding maxWaitMs return status: 'settling' while lifecycle stays 'active'
    const tightStore = new DocumentStore({
      config,
      contentAdapter: adapter,
      settleOptions: { quietMs: 120, missingRetryMs: 180, maxWaitMs: 260, pollStepMs: 10 },
    });
    tightStore.setStagedMediaDir(stageMedia);
    tightStore.initialize();
    const [tightBoot] = tightStore.projectBootstrapDocumentsForEdit();
    let keepMutating = true;
    const writer = (async () => {
      let n = 0;
      while (keepMutating) {
        n += 1;
        writeFileSync(pagePath, `---\ntitle: Thrash ${n}\n---\n\nChanging ${n}.\n`, 'utf8');
        await new Promise((r) => setTimeout(r, 10));
      }
    })();
    try {
      const settlingRes = await tightStore.check({
        key: 'pages/index',
        baseHash: tightBoot.baseHash,
        sourceGeneration: tightBoot.sourceGeneration,
      });
      assert.equal(settlingRes.status, 'settling');
      assert.equal(tightStore.getLifecycle('pages/index')?.state, 'active');
    } finally {
      keepMutating = false;
      await writer;
    }

    // 4. Temp/hidden filenames are completely ignored by reconcile
    writeFileSync(path.join(pagesDir, '.hidden.md'), '---\ntitle: Hidden\n---\n', 'utf8');
    writeFileSync(path.join(pagesDir, 'draft.md.tmp'), 'broken tmp', 'utf8');
    writeFileSync(path.join(pagesDir, 'page.md~'), 'backup', 'utf8');
    writeFileSync(path.join(pagesDir, '#autosave.md#'), 'emacs', 'utf8');
    writeFileSync(path.join(pagesDir, 'foo.swp'), 'vim', 'utf8');

    const rec = await tightStore.reconcile({ type: 'page', known: {}, knownGenerations: {} });
    assert.equal(rec.status, 'ok');
    assert.deepEqual(rec.presentKeys, ['pages/index']);
    assert.deepEqual(rec.diagnostics, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('injected races (before-queue, noop pre-ack, post-temp delete, move pre-commit, delete pre-unlink), concurrent EEXIST creates, and route collision', async () => {
  const { dir, config, stageMedia } = createProject();
  try {
    const adapter = await loadContentAdapter();
    const pagesDir = path.join(dir, 'docs', 'pages');
    const homePath = path.join(pagesDir, 'index.md');
    const origMd = '---\ntitle: Home\n---\n\nInitial.\n';
    writeFileSync(homePath, origMd, 'utf8');

    const store = new DocumentStore({
      config,
      contentAdapter: adapter,
      settleOptions: { quietMs: 15, missingRetryMs: 60, maxWaitMs: 300, pollStepMs: 10 },
    });
    store.setStagedMediaDir(stageMedia);
    store.initialize();
    const [boot] = store.projectBootstrapDocumentsForEdit();

    // 1. Before-queue race: another queued op mutates disk before save runs
    const racerMd = '---\ntitle: Before Queue Winner\n---\n\nExternal before queue.\n';
    const blocker = store.enqueue(async () => {
      await new Promise((r) => setTimeout(r, 30));
      writeFileSync(homePath, racerMd, 'utf8');
    });
    const queuedSave = store.save({
      key: 'pages/index',
      baseHash: boot.baseHash,
      sourceGeneration: boot.sourceGeneration,
      metadata: { title: 'Queued Loser' },
      postContent: '<p>Lose</p>',
    });
    await blocker;
    const queuedRes = await queuedSave;
    assert.equal(queuedRes.status, 'conflict');
    assert.equal(queuedRes.code, 'BASE_HASH_CONFLICT');
    assert.equal(queuedRes.currentHash, sha256Hex(Buffer.from(racerMd, 'utf8')));
    assert.equal(readFileSync(homePath, 'utf8'), racerMd);

    // 2. No-op pre-ack race
    const noopCheck = await store.check({ key: 'pages/index', baseHash: null });
    const noopRaceMd = '---\ntitle: Noop Race Winner\n---\n\nWritten before ack.\n';
    store._beforeCommitHook = async ({ op }) => {
      assert.equal(op, 'noop');
      writeFileSync(homePath, noopRaceMd, 'utf8');
    };
    const noopRes = await store.save({
      key: 'pages/index',
      baseHash: noopCheck.currentHash,
      sourceGeneration: boot.sourceGeneration,
      metadata: { title: 'Before Queue Winner', status: 'publish', order: 0 },
      postContent: '<!-- wp:paragraph -->\n<p>External before queue.</p>\n<!-- /wp:paragraph -->',
    });
    store._beforeCommitHook = null;
    assert.equal(noopRes.status, 'conflict');
    assert.equal(noopRes.code, 'BASE_HASH_CONFLICT');
    assert.equal(readFileSync(homePath, 'utf8'), noopRaceMd);

    // 3. Post-temp / pre-rename deletion cleans up temp file and retires generation
    const saveDelCheck = await store.check({ key: 'pages/index', baseHash: null });
    let delTempPath = null;
    store._beforeCommitHook = async ({ op, tempPath }) => {
      assert.equal(op, 'save');
      delTempPath = tempPath;
      unlinkSync(homePath);
    };
    const saveDelRes = await store.save({
      key: 'pages/index',
      baseHash: saveDelCheck.currentHash,
      sourceGeneration: boot.sourceGeneration,
      metadata: { title: 'Must Not Recreate' },
      postContent: '<!-- wp:paragraph -->\n<p>Nope</p>\n<!-- /wp:paragraph -->',
    });
    store._beforeCommitHook = null;
    assert.equal(saveDelRes.status, 'conflict');
    assert.equal(saveDelRes.code, 'DOCUMENT_MISSING');
    assert.equal(saveDelRes.retired, true);
    assert.equal(existsSync(delTempPath), false, 'Temp file must be deleted on pre-rename missing conflict');
    assert.equal(existsSync(homePath), false, 'Deleted file must not be recreated by late save');

    // 4. Move pre-commit race cleans up journal, does NOT create destination, preserves source
    const moveSrc = path.join(pagesDir, 'move-race.md');
    const moveDst = path.join(pagesDir, 'move-race-dst.md');
    const moveSrcMd = '---\ntitle: Move Race Src\n---\n\nInitial.\n';
    const moveRaceMd = '---\ntitle: Move Race External\n---\n\nChanged mid-move.\n';
    writeFileSync(moveSrc, moveSrcMd, 'utf8');
    const moveInit = await store.check({ key: 'pages/move-race', baseHash: null });
    const moveImpact = store.impact({ oldKey: 'pages/move-race', proposedKey: 'pages/move-race-dst', baseHash: moveInit.currentHash });
    store._beforeCommitHook = async ({ op }) => {
      assert.equal(op, 'move');
      writeFileSync(moveSrc, moveRaceMd, 'utf8');
    };
    const moveRaceRes = await store.save({
      key: 'pages/move-race',
      newKey: 'pages/move-race-dst',
      baseHash: moveInit.currentHash,
      sourceGeneration: moveInit.sourceGeneration,
      snapshotDigest: moveImpact.report.snapshotDigest,
      metadata: { title: 'Should Abort' },
      postContent: '<!-- wp:paragraph -->\n<p>Abort</p>\n<!-- /wp:paragraph -->',
    });
    store._beforeCommitHook = null;
    assert.equal(moveRaceRes.status, 'conflict');
    assert.equal(moveRaceRes.code, 'BASE_HASH_CONFLICT');
    assert.equal(existsSync(moveDst), false);
    assert.equal(readFileSync(moveSrc, 'utf8'), moveRaceMd);
    assert.equal(existsSync(store.journalDir) ? readdirSyncSafe(store.journalDir).length : 0, 0);

    // 5. Delete pre-unlink race preserves externally modified source
    const delRaceCheck = await store.check({ key: 'pages/move-race', baseHash: null });
    const delRaceWinner = '---\ntitle: Delete Race Winner\n---\n\nKeep me.\n';
    store._beforeCommitHook = async ({ op }) => {
      assert.equal(op, 'delete');
      writeFileSync(moveSrc, delRaceWinner, 'utf8');
    };
    const delRaceRes = await store.delete({
      key: 'pages/move-race',
      baseHash: delRaceCheck.currentHash,
      sourceGeneration: delRaceCheck.sourceGeneration,
    });
    store._beforeCommitHook = null;
    assert.equal(delRaceRes.status, 'conflict');
    assert.equal(delRaceRes.code, 'BASE_HASH_CONFLICT');
    assert.equal(readFileSync(moveSrc, 'utf8'), delRaceWinner);

    // 6. Concurrent exclusive creates -> exactly 1 succeeds, 1 conflicts, winner bytes intact
    const [c1, c2] = await Promise.all([
      store.save({
        key: 'pages/race-create',
        baseHash: null,
        metadata: { title: 'Creator One' },
        postContent: '<!-- wp:paragraph -->\n<p>Winner One</p>\n<!-- /wp:paragraph -->',
      }),
      store.save({
        key: 'pages/race-create',
        baseHash: null,
        metadata: { title: 'Creator Two' },
        postContent: '<!-- wp:paragraph -->\n<p>Winner Two</p>\n<!-- /wp:paragraph -->',
      }),
    ]);
    const statuses = [c1.status, c2.status].sort();
    assert.deepEqual(statuses, ['conflict', 'ok']);
    const winnerTitle = c1.status === 'ok' ? 'Creator One' : 'Creator Two';
    assert.match(readFileSync(path.join(pagesDir, 'race-create.md'), 'utf8'), new RegExp(winnerTitle));

    // 7. Route collision (pages/dup.md vs pages/dup/index.md)
    writeFileSync(path.join(pagesDir, 'dup.md'), '---\ntitle: Dup Leaf\n---\n\nLeaf.\n', 'utf8');
    await store.check({ key: 'pages/dup', baseHash: null });
    const dupRouteRes = await store.save({
      key: 'pages/dup/index',
      baseHash: null,
      metadata: { title: 'Dup Index' },
      postContent: '<p>Collides</p>',
    });
    assert.equal(dupRouteRes.status, 'conflict');
    assert.equal(existsSync(path.join(pagesDir, 'dup', 'index.md')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function readdirSyncSafe(dirPath) {
  try {
    return existsSync(dirPath) ? readdirSync(dirPath) : [];
  } catch {
    return [];
  }
}

test('malformed parent/child and duplicate-alias dependencies recover cleanly, symlinks rejected, and nested unreadable dir never retires', async () => {
  const { dir, config, stageMedia } = createProject();
  try {
    const adapter = await loadContentAdapter();
    const pagesDir = path.join(dir, 'docs', 'pages');
    const nestedDir = path.join(pagesDir, 'nested');
    mkdirSync(nestedDir, { recursive: true });

    const parentPath = path.join(pagesDir, 'parent-doc.md');
    const childPath = path.join(pagesDir, 'child-doc.md');
    const siblingPath = path.join(pagesDir, 'valid-sibling.md');
    const aliasAPath = path.join(pagesDir, 'alias-a.md');
    const aliasBPath = path.join(pagesDir, 'alias-b.md');
    const nestedPath = path.join(nestedDir, 'leaf.md');

    const parentValid = '---\ntitle: Parent Doc\n---\n\nValid parent.\n';
    const childValid = '---\ntitle: Child Doc\nparent: parent-doc\n---\n\nExplicit child.\n';
    const aliasAValid = '---\ntitle: Alias A\naliases:\n  - /shared-old/\n---\n\nA.\n';
    const aliasBValid = '---\ntitle: Alias B\n---\n\nB.\n';
    const aliasBDup = '---\ntitle: Alias B\naliases:\n  - /shared-old/\n---\n\nB.\n';

    writeFileSync(parentPath, parentValid, 'utf8');
    writeFileSync(childPath, childValid, 'utf8');
    writeFileSync(siblingPath, '---\ntitle: Valid Sibling\n---\n\nOk.\n', 'utf8');
    writeFileSync(aliasAPath, aliasAValid, 'utf8');
    writeFileSync(aliasBPath, aliasBValid, 'utf8');
    writeFileSync(nestedPath, '---\ntitle: Nested Leaf\n---\n\nLeaf.\n', 'utf8');

    const store = new DocumentStore({
      config,
      contentAdapter: adapter,
      settleOptions: { quietMs: 15, missingRetryMs: 60, maxWaitMs: 300, pollStepMs: 10 },
    });
    store.setStagedMediaDir(stageMedia);
    store.initialize();
    const boot = store.projectBootstrapDocumentsForEdit();
    const known = Object.fromEntries(boot.map((d) => [d.key, d.projectionHash]));
    const knownGenerations = Object.fromEntries(boot.map((d) => [d.key, d.sourceGeneration]));

    // 1. Break parent -> both parent and explicit child become invalid; valid sibling stays valid
    writeFileSync(parentPath, '---\ntitle: ""\n---\n\nBroken parent.\n', 'utf8');
    const badParentRec = await store.reconcile({ type: 'page', known, knownGenerations });
    assert.equal(badParentRec.status, 'ok');
    assert.ok(badParentRec.invalidKeys.includes('pages/parent-doc'));
    assert.ok(badParentRec.invalidKeys.includes('pages/child-doc'));
    assert.ok(badParentRec.validKeys.includes('pages/valid-sibling'));
    assert.ok(badParentRec.diagnostics.some((d) => d.code === 'parent-invalid' && d.relativeFile === 'pages/child-doc.md'));

    // Repair parent to exact prior bytes -> both parent and child recover!
    writeFileSync(parentPath, parentValid, 'utf8');
    const fixedParentRec = await store.reconcile({ type: 'page', known, knownGenerations });
    assert.equal(fixedParentRec.status, 'ok');
    assert.ok(fixedParentRec.validKeys.includes('pages/parent-doc'));
    assert.ok(fixedParentRec.validKeys.includes('pages/child-doc'));
    assert.equal(fixedParentRec.invalidKeys.includes('pages/child-doc'), false);

    // 2. Duplicate alias across two pages -> first claimant (alias-a) stays valid, duplicate (alias-b) flagged with alias-duplicate; fixing alias-b recovers it
    writeFileSync(aliasBPath, aliasBDup, 'utf8');
    const dupAliasRec = await store.reconcile({ type: 'page', known, knownGenerations });
    assert.ok(dupAliasRec.validKeys.includes('pages/alias-a'));
    assert.ok(dupAliasRec.invalidKeys.includes('pages/alias-b'));
    assert.ok(dupAliasRec.diagnostics.some((d) => d.code === 'alias-duplicate' && d.relativeFile === 'pages/alias-b.md'));

    writeFileSync(aliasBPath, aliasBValid, 'utf8');
    const fixedAliasRec = await store.reconcile({ type: 'page', known, knownGenerations });
    assert.ok(fixedAliasRec.validKeys.includes('pages/alias-a'));
    assert.ok(fixedAliasRec.validKeys.includes('pages/alias-b'));

    // 3. Symlinked .md targeting outside docs/ rejected as invalid
    const outsideMd = path.join(dir, 'outside-secret.md');
    writeFileSync(outsideMd, '---\ntitle: Outside\n---\n\nEscape.\n', 'utf8');
    symlinkSync(outsideMd, path.join(pagesDir, 'escape-link.md'));
    const symCheck = await store.check({ key: 'pages/escape-link', baseHash: null });
    assert.equal(symCheck.status, 'invalid');
    assert.equal(symCheck.diagnostics[0]?.code, 'unsafe-asset');
    unlinkSync(path.join(pagesDir, 'escape-link.md'));

    // 4. Nested unreadable subdirectory -> complete: false and never retires active lifecycles
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      chmodSync(nestedDir, 0o000);
      try {
        const failedNested = await store.reconcile({ type: 'page', known, knownGenerations });
        assert.equal(failedNested.complete, false);
        assert.equal(store.getLifecycle('pages/nested/leaf')?.state, 'active');
        assert.equal(store.getLifecycle('pages/valid-sibling')?.state, 'active');
      } finally {
        chmodSync(nestedDir, 0o755);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reversible asset URLs cover srcset, poster, href, block comment JSON, and origin-qualified URLs while read/refresh never touches mtime', async () => {
  const { dir, config, stageMedia } = createProject();
  try {
    const adapter = await loadContentAdapter();
    const assetsDir = path.join(dir, 'docs', 'pages', 'assets');
    const pagePath = path.join(dir, 'docs', 'pages', 'index.md');
    writeFileSync(path.join(assetsDir, 'hero.png'), TINY_PNG_A);
    writeFileSync(path.join(assetsDir, 'hero-2x.png'), TINY_PNG_A);
    writeFileSync(path.join(assetsDir, 'guide.pdf'), Buffer.from('%PDF-1.4\n'));

    const postContent = [
      '<!-- wp:cover {"url":"./assets/hero.png"} -->',
      '<div class="wp-block-cover"><img src="./assets/hero.png" srcset="./assets/hero.png 1x, ./assets/hero-2x.png 2x" alt="Cover" /></div>',
      '<!-- /wp:cover -->',
      '<video poster="./assets/hero.png" src="https://example.com/video.mp4"></video>',
      '<p><a href="./assets/guide.pdf">Download PDF</a> <a href="https://example.com/docs">External</a></p>',
      '<pre><code>./assets/hero.png /wp-content/gutendocs-media/pages/assets/hero.png?gd=deadbeef1234</code></pre>',
    ].join('\n');

    const proj = projectEditDocumentMedia(config, {
      postContent,
      entryRelPath: 'pages/index.md',
      absPath: pagePath,
      stagedMediaDir: stageMedia,
      mirror: true,
    });
    assert.equal(proj.ok, true);
    assert.match(proj.editorPostContent, /"url":"\/wp-content\/gutendocs-media\/pages\/assets\/hero\.png\?gd=[a-f0-9]{12}"/);
    assert.match(proj.editorPostContent, /srcset="\/wp-content\/gutendocs-media\/pages\/assets\/hero\.png\?gd=[a-f0-9]{12} 1x, \/wp-content\/gutendocs-media\/pages\/assets\/hero-2x\.png\?gd=[a-f0-9]{12} 2x"/);
    assert.match(proj.editorPostContent, /poster="\/wp-content\/gutendocs-media\/pages\/assets\/hero\.png\?gd=[a-f0-9]{12}"/);
    assert.match(proj.editorPostContent, /href="\/wp-content\/gutendocs-media\/pages\/assets\/guide\.pdf\?gd=[a-f0-9]{12}"/);
    assert.match(proj.editorPostContent, /https:\/\/example\.com\/video\.mp4/);
    assert.match(proj.editorPostContent, /https:\/\/example\.com\/docs/);
    assert.match(proj.editorPostContent, /<pre><code>\.\/assets\/hero\.png \/wp-content\/gutendocs-media\/pages\/assets\/hero\.png\?gd=deadbeef1234<\/code><\/pre>/);

    const restored = stripEditorMediaProjection(proj.editorPostContent, {
      entryRelPath: 'pages/index.md',
      docsDir: config.paths.docs,
      absPath: pagePath,
      existingPostContent: postContent,
    });
    assert.equal(restored, postContent);

    // Origin-qualified gateway projection URL also strips back cleanly
    const originQualified = '<img src="http://dev-1:4321/wp-content/gutendocs-media/pages/assets/hero.png?gd=deadbeef1234" alt="Net" />';
    assert.equal(
      stripEditorMediaProjection(originQualified, {
        entryRelPath: 'pages/index.md',
        docsDir: config.paths.docs,
        absPath: pagePath,
        existingPostContent: '<img src="./assets/hero.png" alt="Net" />',
      }),
      '<img src="./assets/hero.png" alt="Net" />',
    );

    // All read/refresh paths leave Markdown bytes AND mtimeNs completely untouched
    const mdSource = '---\ntitle: Untouched Read\nfeaturedImage: ./assets/hero.png\n---\n\n![Hero](./assets/hero.png)\n';
    writeFileSync(pagePath, mdSource, 'utf8');
    const store = new DocumentStore({
      config,
      contentAdapter: adapter,
      settleOptions: { quietMs: 15, missingRetryMs: 60, maxWaitMs: 300, pollStepMs: 10 },
    });
    store.setStagedMediaDir(stageMedia);
    store.initialize();
    const [boot] = store.projectBootstrapDocumentsForEdit();
    const mtimeBefore = statSync(pagePath, { bigint: true }).mtimeNs;

    await store.check({ key: 'pages/index', baseHash: null, includeDocument: true });
    await store.check({ key: 'pages/index', baseHash: boot.baseHash, includeDocumentOnChange: true });
    await store.reconcile({ type: 'page', known: {}, knownGenerations: {} });
    writeFileSync(path.join(assetsDir, 'hero.png'), TINY_PNG_B);
    await store.check({
      key: 'pages/index',
      baseHash: boot.baseHash,
      sourceGeneration: boot.sourceGeneration,
      projectionHash: boot.projectionHash,
      includeDocumentOnChange: true,
    });

    assert.equal(readFileSync(pagePath, 'utf8'), mdSource);
    assert.equal(statSync(pagePath, { bigint: true }).mtimeNs, mtimeBefore);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('REGRESSION (Bug A1): single-target check on explicit child must report invalid after its parent is invalidated on disk', async () => {
  const { dir, config, stageMedia } = createProject();
  try {
    const adapter = await loadContentAdapter();
    const pagesDir = path.join(dir, 'docs', 'pages');
    writeFileSync(path.join(pagesDir, 'parent-doc.md'), '---\ntitle: Parent\n---\n\nParent body.\n', 'utf8');
    writeFileSync(path.join(pagesDir, 'child-doc.md'), '---\ntitle: Child\nparent: parent-doc\n---\n\nChild body.\n', 'utf8');

    const store = new DocumentStore({
      config,
      contentAdapter: adapter,
      settleOptions: { quietMs: 15, missingRetryMs: 60, maxWaitMs: 300, pollStepMs: 10 },
    });
    store.setStagedMediaDir(stageMedia);
    store.initialize();
    const boot = store.projectBootstrapDocumentsForEdit();
    const childBoot = boot.find((d) => d.key === 'pages/child-doc');
    const parentBoot = boot.find((d) => d.key === 'pages/parent-doc');

    // Break parent on disk and check parent (returns invalid), then check child immediately
    writeFileSync(path.join(pagesDir, 'parent-doc.md'), '---\ntitle: ""\n---\n\nBroken parent.\n', 'utf8');
    const parentCheck = await store.check({
      key: 'pages/parent-doc',
      baseHash: parentBoot.baseHash,
      sourceGeneration: parentBoot.sourceGeneration,
    });
    assert.equal(parentCheck.status, 'invalid');

    const childCheck = await store.check({
      key: 'pages/child-doc',
      baseHash: childBoot.baseHash,
      sourceGeneration: childBoot.sourceGeneration,
    });
    assert.equal(childCheck.status, 'invalid', 'Child whose explicit parent is invalid must report status: invalid');
    assert.ok(childCheck.diagnostics.some((d) => d.code === 'parent-invalid'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('REGRESSION (Bug A2): single-target check on nested leaf must pick up a newly created inferred parent index.md', async () => {
  const { dir, config, stageMedia } = createProject();
  try {
    const adapter = await loadContentAdapter();
    const nestedDir = path.join(dir, 'docs', 'pages', 'nested');
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(path.join(dir, 'docs', 'pages', 'index.md'), '---\ntitle: Home\n---\n\nHome.\n', 'utf8');
    writeFileSync(path.join(nestedDir, 'leaf.md'), '---\ntitle: Leaf\n---\n\nLeaf.\n', 'utf8');

    const store = new DocumentStore({
      config,
      contentAdapter: adapter,
      settleOptions: { quietMs: 15, missingRetryMs: 60, maxWaitMs: 300, pollStepMs: 10 },
    });
    store.setStagedMediaDir(stageMedia);
    store.initialize();
    const boot = store.projectBootstrapDocumentsForEdit();
    const leafBoot = boot.find((d) => d.key === 'pages/nested/leaf');
    assert.equal(leafBoot.parentKey, 'pages/index');

    // Create a brand-new intermediate enclosing index.md on disk without restarting or calling reconcile
    writeFileSync(path.join(nestedDir, 'index.md'), '---\ntitle: Nested Index\n---\n\nSection.\n', 'utf8');
    const leafCheck = await store.check({
      key: 'pages/nested/leaf',
      baseHash: null,
      sourceGeneration: leafBoot.sourceGeneration,
      includeDocument: true,
      includeAncestors: true,
    });
    assert.equal(leafCheck.status, 'ok');
    assert.equal(
      leafCheck.document.parentKey,
      'pages/nested/index',
      'Opening nested leaf after creating nested/index.md must resolve the closer inferred parent',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
