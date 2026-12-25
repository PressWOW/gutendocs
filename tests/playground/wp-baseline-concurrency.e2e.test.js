import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { MAX_CACHE_TOTAL_BYTES, MAX_CACHED_BASELINES } from '../../src/playground/index.js';
import {
  assertRestoreStrategy,
  CONFIG_INDEX_URL,
  createIsolatedEnv,
  createSiteFixture,
  measureDirBytes,
  PLAYGROUND_INDEX_URL,
  publishedBaselineKeys,
  runSubprocess,
  seedIsolatedWarmBaseline,
  waitForFilePoll,
} from './wp-baseline-helpers.js';

describe('GD-37 E2E 3: concurrent live workers and cache caps', () => {
  let iso = null;
  let barrierDir = null;
  let projA = null;
  let projB = null;
  let workerEnv = null;

  before(() => {
    iso = createIsolatedEnv('s3');
    barrierDir = path.join(iso.rootDir, 'barrier');
    mkdirSync(barrierDir, { recursive: true });
    projA = createSiteFixture(path.join(iso.rootDir, 'w-proj-a'), {
      label: 'WA',
      sentinel: 'GD37_WA_MARKER',
      draftSentinel: 'GD37_WA_DRAFT',
    });
    projB = createSiteFixture(path.join(iso.rootDir, 'w-proj-b'), {
      label: 'WB',
      sentinel: 'GD37_WB_MARKER',
      draftSentinel: 'GD37_WB_DRAFT',
    });
    workerEnv = { ...iso.env, GUTENDOCS_TEST_CONCURRENCY: '2' };
  });

  after(() => {
    iso?.cleanup();
  });

  it('two competing first starts with empty baseline synchronize on one key with separate writable sessions and DB inodes', { timeout: 180_000 }, async () => {
    const makeColdWorker = (id, projectDir) => `
      import { existsSync, statSync, writeFileSync } from 'node:fs';
      import path from 'node:path';
      import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
      import { startPlaygroundSession } from ${JSON.stringify(PLAYGROUND_INDEX_URL)};
      writeFileSync(${JSON.stringify(path.join(barrierDir, `cold-ready-${id}`))}, '1');
      const dl = Date.now() + 30000;
      while (!existsSync(${JSON.stringify(path.join(barrierDir, 'cold-go'))})) {
        if (Date.now() > dl) throw new Error('barrier timeout');
        await new Promise((r) => setTimeout(r, 20));
      }
      const s = await startPlaygroundSession({ config: loadConfig(${JSON.stringify(projectDir)}), mode: 'build', cacheDir: ${JSON.stringify(iso.wpArchiveCacheDir)}, baselineCacheDir: ${JSON.stringify(iso.baselineCacheDir)} });
      let out;
      try {
        const res = await fetch(s.playgroundOrigin + '/');
        const body = await res.text();
        out = {
          id: ${id},
          baselineMode: s.baselineMode,
          sessionDir: s.sessionDir,
          ipcDir: s.ipcDir,
          dbIno: statSync(path.join(s.sessionDir, 'db', 'site.sqlite')).ino,
          hasOwn: body.includes(${JSON.stringify(id === 1 ? 'GD37_WA_MARKER' : 'GD37_WB_MARKER')}),
          hasOther: body.includes(${JSON.stringify(id === 1 ? 'GD37_WB_MARKER' : 'GD37_WA_MARKER')}),
        };
      } finally {
        await s.stop();
      }
      console.log(JSON.stringify(out));
    `;

    const c1 = runSubprocess(makeColdWorker(1, projA), workerEnv);
    const c2 = runSubprocess(makeColdWorker(2, projB), workerEnv);
    assert.equal(await waitForFilePoll(path.join(barrierDir, 'cold-ready-1')), true);
    assert.equal(await waitForFilePoll(path.join(barrierDir, 'cold-ready-2')), true);
    writeFileSync(path.join(barrierDir, 'cold-go'), '1');
    const [cr1, cr2] = await Promise.all([c1, c2]);
    assert.equal(cr1.code, 0, cr1.stderr);
    assert.equal(cr2.code, 0, cr2.stderr);

    const coldOut = [
      JSON.parse(cr1.stdout.trim().split('\n').pop()),
      JSON.parse(cr2.stdout.trim().split('\n').pop()),
    ];
    assert.deepEqual(coldOut.map((o) => o.baselineMode).sort(), ['cold-capture', 'warm']);
    assert.notEqual(coldOut[0].sessionDir, coldOut[1].sessionDir);
    assert.notEqual(coldOut[0].ipcDir, coldOut[1].ipcDir);
    assert.notEqual(coldOut[0].dbIno, coldOut[1].dbIno);
    for (const o of coldOut) {
      assert.equal(o.hasOwn, true);
      assert.equal(o.hasOther, false);
      assert.equal(existsSync(o.sessionDir), false);
    }
    iso.saveArchivesToSuite();

    const locksDir = path.join(iso.baselineCacheDir, '.locks');
    assert.deepEqual(existsSync(locksDir) ? readdirSync(locksDir) : [], []);
    const published = publishedBaselineKeys(iso.baselineCacheDir);
    assert.equal(published.length, 1, 'Competing first starts must publish one clean entry');
    assert.ok(published.length <= MAX_CACHED_BASELINES);
    assert.ok(measureDirBytes(iso.baselineCacheDir) <= MAX_CACHE_TOTAL_BYTES);
  });

  it('two simultaneous warm workers edit-save and build-render independently across peer stop', { timeout: 150_000 }, async () => {
    await seedIsolatedWarmBaseline(iso, projA);
    const w1 = runSubprocess(`
      import { existsSync, readFileSync, writeFileSync } from 'node:fs';
      import path from 'node:path';
      import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
      import { startEditGateway, startPlaygroundSession } from ${JSON.stringify(PLAYGROUND_INDEX_URL)};
      writeFileSync(${JSON.stringify(path.join(barrierDir, 'warm-ready-1'))}, '1');
      const warmDl = Date.now() + 30000;
      while (!existsSync(${JSON.stringify(path.join(barrierDir, 'warm-go'))})) {
        if (Date.now() > warmDl) throw new Error('barrier timeout');
        await new Promise((r) => setTimeout(r, 20));
      }
      const s = await startPlaygroundSession({ config: loadConfig(${JSON.stringify(projA)}), mode: 'edit', cacheDir: ${JSON.stringify(iso.wpArchiveCacheDir)}, baselineCacheDir: ${JSON.stringify(iso.baselineCacheDir)} });
      let gw = null;
      let out;
      try {
        gw = await startEditGateway({ session: s, host: '127.0.0.1', port: 0 });
        const { token } = gw.issueLaunchUrl();
        const login = await fetch(gw.localOrigin + '/_gutendocs/session', { method: 'POST', headers: { Origin: gw.localOrigin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
        const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
        const homeId = s.keyToPostId['pages/index'];
        const edHtml = await (await fetch(gw.localOrigin + '/wp-admin/post.php?post=' + homeId + '&action=edit', { headers: { Cookie: cookie } })).text();
        const nonce = (edHtml.match(/wpApiSettings\\s*=\\s*\\{[^}]*"nonce"\\s*:\\s*"([a-f0-9]+)"/i) || edHtml.match(/createNonceMiddleware\\(\\s*"([a-f0-9]+)"\\s*\\)/i))[1];
        const st = await (await fetch(gw.localOrigin + '/wp-json/gutendocs/v1/status/' + homeId, { headers: { Cookie: cookie, 'X-WP-Nonce': nonce } })).json();
        const saveRes = await fetch(gw.localOrigin + '/wp-json/wp/v2/pages/' + homeId, {
          method: 'POST',
          headers: { Cookie: cookie, Origin: gw.localOrigin, 'Content-Type': 'application/json', 'X-WP-Nonce': nonce, 'X-Gutendocs-Key': 'pages/index', 'X-Gutendocs-Source-Generation': st.sourceGeneration, 'X-Gutendocs-Base-Hash': st.currentHash },
          body: JSON.stringify({ title: 'WA Saved Live' }),
        });
        out = {
          baselineMode: s.baselineMode,
          restoreStrategy: s.timings?.restoreStrategy ?? null,
          saveStatus: saveRes.status,
          sessionDir: s.sessionDir,
          diskHasSave: readFileSync(${JSON.stringify(path.join(projA, 'docs', 'pages', 'index.md'))}, 'utf8').includes('WA Saved Live'),
        };
      } finally {
        if (gw) await gw.stop();
        await s.stop();
        writeFileSync(${JSON.stringify(path.join(barrierDir, 'w1-stopped'))}, '1');
      }
      console.log(JSON.stringify(out));
    `, workerEnv);

    const w2 = runSubprocess(`
      import { existsSync, writeFileSync } from 'node:fs';
      import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
      import { startPlaygroundSession } from ${JSON.stringify(PLAYGROUND_INDEX_URL)};
      writeFileSync(${JSON.stringify(path.join(barrierDir, 'warm-ready-2'))}, '1');
      const warmDl = Date.now() + 30000;
      while (!existsSync(${JSON.stringify(path.join(barrierDir, 'warm-go'))})) {
        if (Date.now() > warmDl) throw new Error('barrier timeout');
        await new Promise((r) => setTimeout(r, 20));
      }
      const s = await startPlaygroundSession({ config: loadConfig(${JSON.stringify(projB)}), mode: 'build', cacheDir: ${JSON.stringify(iso.wpArchiveCacheDir)}, baselineCacheDir: ${JSON.stringify(iso.baselineCacheDir)} });
      let out;
      try {
        const dl = Date.now() + 90000;
        while (!existsSync(${JSON.stringify(path.join(barrierDir, 'w1-stopped'))}) && Date.now() < dl) await new Promise((r) => setTimeout(r, 30));
        const after = await fetch(s.playgroundOrigin + '/');
        const body = await after.text();
        out = {
          baselineMode: s.baselineMode,
          restoreStrategy: s.timings?.restoreStrategy ?? null,
          peerStatus: after.status,
          hasOwn: body.includes('GD37_WB_MARKER'),
          hasOther: body.includes('GD37_WA_MARKER') || body.includes('WA Saved Live'),
          sessionDir: s.sessionDir,
        };
      } finally {
        await s.stop();
      }
      console.log(JSON.stringify(out));
    `, workerEnv);

    assert.equal(await waitForFilePoll(path.join(barrierDir, 'warm-ready-1')), true);
    assert.equal(await waitForFilePoll(path.join(barrierDir, 'warm-ready-2')), true);
    writeFileSync(path.join(barrierDir, 'warm-go'), '1');
    const [wr1, wr2] = await Promise.all([w1, w2]);
    assert.equal(wr1.code, 0, wr1.stderr);
    assert.equal(wr2.code, 0, wr2.stderr);

    const o1 = JSON.parse(wr1.stdout.trim().split('\n').pop());
    const o2 = JSON.parse(wr2.stdout.trim().split('\n').pop());
    assert.equal(o1.baselineMode, 'warm');
    assertRestoreStrategy(o1.restoreStrategy, 'Scenario 3 warm worker 1');
    assert.equal(o1.saveStatus, 200);
    assert.equal(o1.diskHasSave, true);
    assert.equal(existsSync(o1.sessionDir), false);
    assert.equal(o2.baselineMode, 'warm');
    assertRestoreStrategy(o2.restoreStrategy, 'Scenario 3 warm worker 2');
    assert.equal(o2.peerStatus, 200);
    assert.equal(o2.hasOwn, true);
    assert.equal(o2.hasOther, false);
    assert.equal(existsSync(o2.sessionDir), false);

    const locksDir = path.join(iso.baselineCacheDir, '.locks');
    assert.deepEqual(existsSync(locksDir) ? readdirSync(locksDir) : [], []);
    const published = publishedBaselineKeys(iso.baselineCacheDir);
    assert.equal(published.length, 1);
    assert.ok(published.length <= MAX_CACHED_BASELINES);
    assert.ok(measureDirBytes(iso.baselineCacheDir) <= MAX_CACHE_TOTAL_BYTES);
  });
});
