import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { loadConfig } from '../../src/config/index.js';
import { startPlaygroundSession } from '../../src/playground/index.js';
import {
  assertNoForbiddenTextInTree,
  assertRestoreStrategy,
  BUILD_INDEX_URL,
  CONFIG_INDEX_URL,
  createIsolatedEnv,
  createSiteFixture,
  HEALTH_PROBE_PATH,
  parseWpConfigSalts,
  PLAYGROUND_INDEX_URL,
  publishedBaselineKeys,
  readSpawnLog,
  runSubprocess,
  seedIsolatedWarmBaseline,
  snapshotDigests,
  TINY_PNG_A,
  TINY_PNG_B,
  verifyPublishedBaselineOffline,
  withProcessEnv,
} from './wp-baseline-helpers.js';

// =============================================================================
// Suite 2: Zero identity leakage across edit A -> edit B -> build B -> build A
// (edit B runs immediately after edit A to shrink the unbound exact-port reuse window)
// =============================================================================
describe('GD-37 E2E 2: zero identity leakage across edit A -> edit B -> build B -> build A', () => {
  let iso = null;
  let projA = null;
  let projB = null;
  let editAState = null;

  before(async () => {
    iso = createIsolatedEnv('s2', { useSharedWarmCache: true });
    projA = createSiteFixture(path.join(iso.rootDir, 'proj-a'), {
      label: 'A',
      sentinel: 'GD37_ALPHA_SENTINEL',
      draftSentinel: 'GD37_ALPHA_DRAFT',
      themeSlug: 'theme-a',
      themePhp: true,
      pluginSlug: 'plugin-a',
      withImage: { name: 'alpha.png', bytes: TINY_PNG_A },
      aliases: ['/old-route-a/'],
    });
    projB = createSiteFixture(path.join(iso.rootDir, 'proj-b'), {
      label: 'B',
      sentinel: 'GD37_BETA_SENTINEL',
      draftSentinel: 'GD37_BETA_DRAFT',
      themeSlug: 'theme-b',
      themePhp: true,
      pluginSlug: 'plugin-b',
      withImage: { name: 'beta.png', bytes: TINY_PNG_B },
      aliases: ['/old-route-b/'],
    });
    await seedIsolatedWarmBaseline(iso, projA);
  }, { timeout: 180_000 });

  after(() => {
    iso?.cleanup();
  });

  async function ensureEditARun() {
    if (editAState) return editAState;
    await seedIsolatedWarmBaseline(iso, projA);
    const baselineDigestsBefore = snapshotDigests(iso.baselineCacheDir);
    const editARes = await runSubprocess(`
      import { readFileSync, statSync, writeFileSync } from 'node:fs';
      import path from 'node:path';
      import { DatabaseSync } from 'node:sqlite';
      import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
      import { startEditGateway, startPlaygroundSession } from ${JSON.stringify(PLAYGROUND_INDEX_URL)};
      const s = await startPlaygroundSession({ config: loadConfig(${JSON.stringify(projA)}), mode: 'edit', includeDrafts: true, cacheDir: ${JSON.stringify(iso.wpArchiveCacheDir)}, baselineCacheDir: ${JSON.stringify(iso.baselineCacheDir)} });
      let gw = null;
      let out;
      try {
        gw = await startEditGateway({ session: s, host: '127.0.0.1', port: 0 });
        const { token } = gw.issueLaunchUrl();
        const login = await fetch(gw.localOrigin + '/_gutendocs/session', { method: 'POST', headers: { Origin: gw.localOrigin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
        const cookies = login.headers.getSetCookie?.() ?? [];
        const bCfg = JSON.parse(readFileSync(path.join(s.ipcDir, 'bridge-config.json'), 'utf8'));
        const wpCfgPath = path.join(s.sessionDir, 'wordpress', 'wp-config.php');
        const wpCfg = readFileSync(wpCfgPath, 'utf8');
        const dbPath = path.join(s.sessionDir, 'db', 'site.sqlite');
        const db = new DatabaseSync(dbPath);
        const adminPass = db.prepare("SELECT user_pass FROM wp_users WHERE user_login = 'admin'").get().user_pass;
        const themeOpt = db.prepare("SELECT option_value FROM wp_options WHERE option_name = 'gd37_theme_opt'").get()?.option_value;
        const pluginOpt = db.prepare("SELECT option_value FROM wp_options WHERE option_name = 'gd37_plugin_opt'").get()?.option_value;
        db.prepare("INSERT OR REPLACE INTO wp_options (option_name, option_value) VALUES ('gd37_run_a_marker', 'MUST_NOT_LEAK')").run();
        db.close();
        writeFileSync(path.join(s.sessionDir, 'wordpress', 'wp-load.php'), readFileSync(path.join(s.sessionDir, 'wordpress', 'wp-load.php'), 'utf8') + '\\n// mutated-clone-a\\n');
        out = {
          baselineMode: s.baselineMode,
          restoreStrategy: s.timings?.restoreStrategy ?? null,
          gwPort: gw.port,
          token,
          cookies,
          sessionId: s.sessionId,
          loginSecret: s.loginSecret,
          proxySecret: s.proxySecret,
          healthChallenge: bCfg.healthChallenge,
          wpCfgMode: statSync(wpCfgPath).mode & 0o777,
          sessionMode: statSync(s.sessionDir).mode & 0o777,
          wpCfg,
          adminPass,
          themeOpt,
          pluginOpt,
        };
      } finally {
        if (gw) await gw.stop();
        await s.stop();
      }
      console.log(JSON.stringify(out));
    `, iso.env);
    assert.equal(editARes.code, 0, editARes.stderr);
    const editA = JSON.parse(editARes.stdout.trim().split('\n').pop());
    for (const sec of [editA.loginSecret, editA.proxySecret, editA.healthChallenge, editA.token]) {
      assert.equal(editARes.stderr.includes(sec), false, 'stderr must never log secrets');
    }
    iso.saveArchivesToSuite();

    const keysAfterA = publishedBaselineKeys(iso.baselineCacheDir);
    assert.equal(keysAfterA.length, 1);
    const baselineKey = keysAfterA[0];
    assert.deepEqual(snapshotDigests(iso.baselineCacheDir), baselineDigestsBefore);
    editAState = {
      editA,
      saltsA: parseWpConfigSalts(editA.wpCfg),
      baselineKey,
      baselineDigests: baselineDigestsBefore,
      cachedLoadIno: statSync(path.join(iso.baselineCacheDir, baselineKey, 'wordpress', 'wp-load.php')).ino,
      cachedDbIno: statSync(path.join(iso.baselineCacheDir, baselineKey, 'db', 'site.sqlite')).ino,
    };
    return editAState;
  }

  it('edit A reuses shared baseline key with private permissions, 8 distinct salts, and zero secret logs', { timeout: 180_000 }, async () => {
    const state = await ensureEditARun();
    assert.equal(state.editA.baselineMode, 'warm');
    assertRestoreStrategy(state.editA.restoreStrategy, 'Scenario 2 warm edit A');
    assert.equal(state.editA.themeOpt, 'GD37_ALPHA_SENTINEL');
    assert.equal(state.editA.pluginOpt, 'GD37_ALPHA_SENTINEL');
    assert.equal(state.editA.wpCfgMode, 0o600);
    assert.equal(state.editA.sessionMode, 0o700);
    assert.equal(new Set(Object.values(state.saltsA)).size, 8);
  });

  it('warm edit B reuses exact gateway port with fresh salts/passwords/inodes and rejects all prior edit A credentials', { timeout: 120_000 }, async () => {
    const state = await ensureEditARun();
    const { editA, saltsA, baselineDigests, cachedLoadIno, cachedDbIno } = state;
    const editBRes = await runSubprocess(`
      import { existsSync, readFileSync, statSync } from 'node:fs';
      import path from 'node:path';
      import { DatabaseSync } from 'node:sqlite';
      import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
      import { startEditGateway, startPlaygroundSession } from ${JSON.stringify(PLAYGROUND_INDEX_URL)};
      const prior = ${JSON.stringify({
        port: editA.gwPort,
        token: editA.token,
        cookies: editA.cookies,
        loginSecret: editA.loginSecret,
        proxySecret: editA.proxySecret,
        healthChallenge: editA.healthChallenge,
      })};
      const s = await startPlaygroundSession({ config: loadConfig(${JSON.stringify(projB)}), mode: 'edit', includeDrafts: true, cacheDir: ${JSON.stringify(iso.wpArchiveCacheDir)}, baselineCacheDir: ${JSON.stringify(iso.baselineCacheDir)} });
      let gw = null;
      let out;
      try {
        gw = await startEditGateway({ session: s, host: '127.0.0.1', port: prior.port });
        const bCfg = JSON.parse(readFileSync(path.join(s.ipcDir, 'bridge-config.json'), 'utf8'));
        const wpCfgPath = path.join(s.sessionDir, 'wordpress', 'wp-config.php');
        const wpCfg = readFileSync(wpCfgPath, 'utf8');
        const dbPath = path.join(s.sessionDir, 'db', 'site.sqlite');
        const db = new DatabaseSync(dbPath, { readOnly: true });
        const adminPass = db.prepare("SELECT user_pass FROM wp_users WHERE user_login = 'admin'").get().user_pass;
        const home = db.prepare("SELECT option_value FROM wp_options WHERE option_name = 'home'").get().option_value;
        const siteurl = db.prepare("SELECT option_value FROM wp_options WHERE option_name = 'siteurl'").get().option_value;
        const themeOpt = db.prepare("SELECT option_value FROM wp_options WHERE option_name = 'gd37_theme_opt'").get()?.option_value;
        const pluginOpt = db.prepare("SELECT option_value FROM wp_options WHERE option_name = 'gd37_plugin_opt'").get()?.option_value;
        const runAMarker = db.prepare("SELECT option_value FROM wp_options WHERE option_name = 'gd37_run_a_marker'").get()?.option_value ?? null;
        const integrity = db.prepare('PRAGMA integrity_check').get().integrity_check;
        db.close();

        const priorCookieHeader = prior.cookies.map((c) => c.split(';')[0]).join('; ');
        const replayTok = await fetch(gw.localOrigin + '/_gutendocs/session', { method: 'POST', headers: { Origin: gw.localOrigin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: prior.token }) });
        const replayCookie = await fetch(gw.localOrigin + '/wp-admin/', { headers: { Cookie: priorCookieHeader } });
        const replayRestCookie = await fetch(gw.localOrigin + '/wp-json/wp/v2/pages', { headers: { Cookie: priorCookieHeader } });
        const replayLogin = await fetch(s.playgroundOrigin + '/?gutendocs_internal_login=1', { method: 'POST', headers: { 'X-Gutendocs-Login-Secret': prior.loginSecret } });
        const replayProbe = await fetch(s.playgroundOrigin + ${JSON.stringify(HEALTH_PROBE_PATH)}, { headers: { 'X-Gutendocs-Health-Challenge': prior.healthChallenge, 'X-Gutendocs-Proxy-Secret': prior.proxySecret } });
        const mixed1 = await fetch(s.playgroundOrigin + ${JSON.stringify(HEALTH_PROBE_PATH)}, { headers: { 'X-Gutendocs-Health-Challenge': prior.healthChallenge, 'X-Gutendocs-Proxy-Secret': s.proxySecret } });
        const mixed2 = await fetch(s.playgroundOrigin + ${JSON.stringify(HEALTH_PROBE_PATH)}, { headers: { 'X-Gutendocs-Health-Challenge': bCfg.healthChallenge, 'X-Gutendocs-Proxy-Secret': prior.proxySecret } });
        const front = await fetch(s.playgroundOrigin + '/', { redirect: 'manual' });
        const frontHtml = await front.text();
        const hdrText = JSON.stringify(Object.fromEntries(front.headers.entries()));

        out = {
          baselineMode: s.baselineMode,
          restoreStrategy: s.timings?.restoreStrategy ?? null,
          gwPort: gw.port,
          loadIno: statSync(path.join(s.sessionDir, 'wordpress', 'wp-load.php')).ino,
          dbIno: statSync(dbPath).ino,
          dbMode: statSync(dbPath).mode & 0o777,
          wpCfgMode: statSync(wpCfgPath).mode & 0o777,
          sessionMode: statSync(s.sessionDir).mode & 0o777,
          hasDbNameStock: /define\\(\\s*'DB_NAME'\\s*,\\s*'database_name_here'\\s*\\)/.test(wpCfg),
          webrootDbExists: existsSync(path.join(s.sessionDir, 'wordpress', 'wp-content', 'database')) || existsSync(path.join(s.sessionDir, 'wordpress', 'wp-content', 'db.php')),
          wpCfg,
          adminPass,
          home,
          siteurl,
          expectedOrigin: s.playgroundOrigin,
          themeOpt,
          pluginOpt,
          runAMarker,
          integrity,
          replayTokStatus: replayTok.status,
          replayCookieStatus: replayCookie.status,
          replayRestCookieStatus: replayRestCookie.status,
          replayLoginStatus: replayLogin.status,
          replayProbeStatus: replayProbe.status,
          mixed1Status: mixed1.status,
          mixed2Status: mixed2.status,
          frontHasB: frontHtml.includes('GD37_BETA_SENTINEL'),
          frontHasA: frontHtml.includes('GD37_ALPHA_SENTINEL') || frontHtml.includes('GD37_ALPHA_DRAFT'),
          frontHasInvalid: frontHtml.includes('baseline.invalid') || hdrText.includes('baseline.invalid'),
          frontHasSecrets: [bCfg.healthChallenge, s.proxySecret, s.loginSecret, s.sessionId].some((sec) => frontHtml.includes(sec) || hdrText.includes(sec)),
        };
      } finally {
        if (gw) await gw.stop();
        await s.stop();
      }
      console.log(JSON.stringify(out));
    `, iso.env);
    assert.equal(editBRes.code, 0, editBRes.stderr);
    const editB = JSON.parse(editBRes.stdout.trim().split('\n').pop());
    assert.equal(editB.baselineMode, 'warm');
    assertRestoreStrategy(editB.restoreStrategy, 'Scenario 2 warm edit B');
    assert.equal(editB.gwPort, editA.gwPort, 'Must verify exact same-port reuse without swallowing bind errors');
    assert.notEqual(editB.loadIno, cachedLoadIno);
    assert.notEqual(editB.dbIno, cachedDbIno);
    assert.equal(editB.dbMode, 0o600);
    assert.equal(editB.wpCfgMode, 0o600);
    assert.equal(editB.sessionMode, 0o700);
    assert.equal(editB.hasDbNameStock, true);
    assert.equal(editB.webrootDbExists, false);
    assert.equal(editB.integrity, 'ok');
    assert.equal(editB.themeOpt, 'GD37_BETA_SENTINEL');
    assert.equal(editB.pluginOpt, 'GD37_BETA_SENTINEL');
    assert.equal(editB.runAMarker, null);
    assert.equal(editB.home, editB.expectedOrigin);
    assert.equal(editB.siteurl, editB.expectedOrigin);
    assert.ok(editB.adminPass.startsWith('!disabled-session-'));
    assert.notEqual(editB.adminPass, editA.adminPass);
    const saltsB = parseWpConfigSalts(editB.wpCfg);
    assert.equal(new Set(Object.values(saltsB)).size, 8);
    for (const k of Object.keys(saltsA)) assert.notEqual(saltsA[k], saltsB[k]);
    assert.equal(editB.replayTokStatus, 401);
    assert.equal(editB.replayCookieStatus, 401);
    assert.equal(editB.replayRestCookieStatus, 401);
    assert.equal(editB.replayLoginStatus, 403);
    assert.equal(editB.replayProbeStatus, 403);
    assert.equal(editB.mixed1Status, 403);
    assert.equal(editB.mixed2Status, 403);
    assert.equal(editB.frontHasB, true);
    assert.equal(editB.frontHasA, false);
    assert.equal(editB.frontHasInvalid, false);
    assert.equal(editB.frontHasSecrets, false);
    assert.deepEqual(snapshotDigests(iso.baselineCacheDir), baselineDigests);
  });

  it('warm build B renders only project B content, media, and routes without touching shared baseline', { timeout: 120_000 }, async () => {
    const state = await ensureEditARun();
    const { editA, baselineKey, baselineDigests } = state;
    const buildBRes = await runSubprocess(`
      import { existsSync, readFileSync } from 'node:fs';
      import path from 'node:path';
      import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
      import { runBuild } from ${JSON.stringify(BUILD_INDEX_URL)};
      const cfg = loadConfig(${JSON.stringify(projB)});
      await runBuild({ config: cfg, includeDrafts: false });
      const html = readFileSync(path.join(cfg.paths.output, 'index.html'), 'utf8');
      console.log(JSON.stringify({
        hasB: html.includes('GD37_BETA_SENTINEL'),
        hasA: html.includes('GD37_ALPHA_SENTINEL'),
        hasDraft: html.includes('GD37_BETA_DRAFT'),
        hasRouteB: existsSync(path.join(cfg.paths.output, 'old-route-b', 'index.html')),
        hasRouteA: existsSync(path.join(cfg.paths.output, 'old-route-a', 'index.html')),
        hasAlphaImg: html.includes('alpha-'),
        hasBetaImg: html.includes('beta-'),
      }));
    `, iso.env);
    assert.equal(buildBRes.code, 0, buildBRes.stderr);
    assert.deepEqual(JSON.parse(buildBRes.stdout.trim().split('\n').pop()), {
      hasB: true,
      hasA: false,
      hasDraft: false,
      hasRouteB: true,
      hasRouteA: false,
      hasAlphaImg: false,
      hasBetaImg: true,
    });
    assertNoForbiddenTextInTree(path.join(projB, 'dist'), [
      'baseline.invalid',
      'GD37_ALPHA_SENTINEL',
      'GD37_ALPHA_DRAFT',
      'GD37_BETA_DRAFT',
      editA.loginSecret,
      editA.proxySecret,
      editA.healthChallenge,
      editA.sessionId,
      editA.token,
    ]);
    assert.deepEqual(snapshotDigests(iso.baselineCacheDir), baselineDigests);
    assert.deepEqual(publishedBaselineKeys(iso.baselineCacheDir), [baselineKey]);
  });

  it('warm build A restores only project A content and routes on the same single baseline key', { timeout: 120_000 }, async () => {
    const state = await ensureEditARun();
    const { baselineKey, baselineDigests } = state;
    const buildARes = await runSubprocess(`
      import { existsSync, readFileSync } from 'node:fs';
      import path from 'node:path';
      import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
      import { runBuild } from ${JSON.stringify(BUILD_INDEX_URL)};
      const cfg = loadConfig(${JSON.stringify(projA)});
      await runBuild({ config: cfg, includeDrafts: false });
      const html = readFileSync(path.join(cfg.paths.output, 'index.html'), 'utf8');
      console.log(JSON.stringify({
        hasA: html.includes('GD37_ALPHA_SENTINEL'),
        hasB: html.includes('GD37_BETA_SENTINEL'),
        hasDraft: html.includes('GD37_ALPHA_DRAFT'),
        hasRouteA: existsSync(path.join(cfg.paths.output, 'old-route-a', 'index.html')),
        hasRouteB: existsSync(path.join(cfg.paths.output, 'old-route-b', 'index.html')),
      }));
    `, iso.env);
    assert.equal(buildARes.code, 0, buildARes.stderr);
    assert.deepEqual(JSON.parse(buildARes.stdout.trim().split('\n').pop()), {
      hasA: true,
      hasB: false,
      hasDraft: false,
      hasRouteA: true,
      hasRouteB: false,
    });
    assertNoForbiddenTextInTree(path.join(projA, 'dist'), [
      'baseline.invalid',
      'GD37_BETA_SENTINEL',
      'GD37_BETA_DRAFT',
      'GD37_ALPHA_DRAFT',
    ]);
    assert.deepEqual(snapshotDigests(iso.baselineCacheDir), baselineDigests);
    assert.deepEqual(publishedBaselineKeys(iso.baselineCacheDir), [baselineKey]);
  });
});

// =============================================================================
// Suite 4: Bootstrap paths, gateway static offload, health probe security, invalid cache fail-closed
// =============================================================================
describe('GD-37 E2E 4: bootstrap paths, gateway static offload, health probe security, and invalid cache fail-closed', () => {
  let iso = null;

  before(async () => {
    iso = createIsolatedEnv('s4', { useSharedWarmCache: true });
    const seedProj = createSiteFixture(path.join(iso.rootDir, 's4-seed'), {
      label: 'Seed',
      sentinel: 'GD37_S4_SEED',
      draftSentinel: 'GD37_S4_SEED_DRAFT',
    });
    await seedIsolatedWarmBaseline(iso, seedProj);
  }, { timeout: 180_000 });

  after(() => {
    iso?.cleanup();
  });

  it('rejects unsafe projectRoot baselineCacheDir fail-closed with ERR_INVALID_CACHE_DIR without spawning Playground', { timeout: 30_000 }, async () => {
    const unsafeProj = createSiteFixture(path.join(iso.rootDir, 's4-unsafe-cache'), {
      label: 'Unsafe',
      sentinel: 'GD37_S4_UNSAFE',
      draftSentinel: 'GD37_S4_UNSAFE_DRAFT',
    });
    let leakedSession = null;
    try {
      await withProcessEnv(iso.env, async () => {
        await assert.rejects(
          async () => {
            leakedSession = await startPlaygroundSession({
              config: loadConfig(unsafeProj),
              mode: 'build',
              startupTimeoutMs: 5_000,
              cacheDir: iso.wpArchiveCacheDir,
              baselineCacheDir: unsafeProj,
            });
            return leakedSession;
          },
          (err) => err?.code === 'ERR_INVALID_CACHE_DIR' && err?.stage === 'cache',
        );
      });
    } finally {
      if (leakedSession) await leakedSession.stop().catch(() => {});
    }
    assert.equal(existsSync(path.join(unsafeProj, '.locks')), false);
    assert.equal(existsSync(path.join(unsafeProj, 'wp-baselines')), false);
  });

  it('bundled PHP-free theme uses single-request bootstrap, serves authenticated static assets directly, and blocks external/tampered health probes', { timeout: 150_000 }, async () => {
    const bundledLog = path.join(iso.rootDir, 'spawns-bundled.jsonl');
    const bundledProj = createSiteFixture(path.join(iso.rootDir, 's4-bundled'), {
      label: 'Bundled',
      sentinel: 'GD37_S4_BUNDLED',
      draftSentinel: 'GD37_S4_DRAFT',
      withImage: { name: 'feat.png', bytes: TINY_PNG_A },
      extraPage: true,
    });
    const bundledRes = await runSubprocess(`
      import { readFileSync } from 'node:fs';
      import http from 'node:http';
      import path from 'node:path';
      import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
      import { startEditGateway, startPlaygroundSession } from ${JSON.stringify(PLAYGROUND_INDEX_URL)};
      function rawGet(port, rawPath, headers = {}) {
        return new Promise((resolve, reject) => {
          const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: rawPath, headers: { Host: '127.0.0.1:' + port, ...headers } }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          });
          req.on('error', reject);
          req.end();
        });
      }
      const s = await startPlaygroundSession({ config: loadConfig(${JSON.stringify(bundledProj)}), mode: 'edit', includeDrafts: true, cacheDir: ${JSON.stringify(iso.wpArchiveCacheDir)}, baselineCacheDir: ${JSON.stringify(iso.baselineCacheDir)} });
      let gw = null;
      let out;
      try {
        const bCfg = JSON.parse(readFileSync(path.join(s.ipcDir, 'bridge-config.json'), 'utf8'));
        const okProbe = await fetch(s.playgroundOrigin + ${JSON.stringify(HEALTH_PROBE_PATH)}, { redirect: 'manual', headers: { 'X-Gutendocs-Health-Challenge': bCfg.healthChallenge, 'X-Gutendocs-Proxy-Secret': s.proxySecret } });
        const okJson = await okProbe.json();
        const badStatuses = [];
        for (const headers of [
          { 'X-Gutendocs-Health-Challenge': 'wrong', 'X-Gutendocs-Proxy-Secret': s.proxySecret },
          { 'X-Gutendocs-Proxy-Secret': s.proxySecret },
          { 'X-Gutendocs-Health-Challenge': bCfg.healthChallenge },
          { 'X-Gutendocs-Health-Challenge': bCfg.healthChallenge, 'X-Gutendocs-Proxy-Secret': 'wrong-proxy' },
        ]) {
          const r = await fetch(s.playgroundOrigin + ${JSON.stringify(HEALTH_PROBE_PATH)}, { redirect: 'manual', headers });
          badStatuses.push(r.status);
        }

        gw = await startEditGateway({ session: s, host: '127.0.0.1', port: 0 });
        const staticAssetPath = '/wp-content/mu-plugins/gutendocs-bridge/assets/editor-sync.js';
        const unauthStaticStatus = (await fetch(gw.localOrigin + staticAssetPath)).status;

        const { token } = gw.issueLaunchUrl();
        const sessRes = await fetch(gw.localOrigin + '/_gutendocs/session', { method: 'POST', headers: { Origin: gw.localOrigin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
        const cookie = (sessRes.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');

        const authStaticRes = await fetch(gw.localOrigin + staticAssetPath, { headers: { Cookie: cookie } });
        const authStaticBody = await authStaticRes.text();
        const mediaRes = await fetch(gw.localOrigin + '/wp-content/gutendocs-media/pages/assets/feat.png', { headers: { Cookie: cookie } });
        await mediaRes.arrayBuffer();

        const gwStatuses = [];
        for (const p of [
          ${JSON.stringify(HEALTH_PROBE_PATH)},
          '/wp-content/mu-plugins/gutendocs-bridge/HEALTH-PROBE.PHP',
          '/wp-content/mu-plugins/gutendocs-bridge/%68ealth-probe.php',
          '/wp-content/mu-plugins/gutendocs-bridge/health-probe.php/foo',
          '/wp-content/mu-plugins/gutendocs-bridge/assets/%2e%2e/health-probe.php/x',
          '/wp-content/mu-plugins/gutendocs-bridge/%ZZhealth-probe.php',
        ]) {
          gwStatuses.push(await rawGet(gw.port, p, { Cookie: cookie }));
        }

        const captureInWebrootStatus = (await fetch(s.playgroundOrigin + '/wp-content/mu-plugins/gutendocs-bridge/baseline-capture.php', { redirect: 'manual' })).status;
        const extraPageRes = await fetch(gw.localOrigin + '/index/extra/', { headers: { Cookie: cookie } });
        const unnestedExtraRes = await fetch(gw.localOrigin + '/extra/', { headers: { Cookie: cookie } });
        const homeHtml = await (await fetch(gw.localOrigin + '/', { headers: { Cookie: cookie } })).text();
        const editorHtml = await (await fetch(gw.localOrigin + '/wp-admin/post.php?post=' + s.homePostId + '&action=edit', { headers: { Cookie: cookie } })).text();
        const gwStats = gw.getStats();

        out = {
          singleRequestBootstrap: s.timings?.singleRequestBootstrap === true,
          hasCoreAssetRoot: Boolean(s.assetRoots?.coreWpRoot),
          okStatus: okProbe.status,
          noStore: (okProbe.headers.get('cache-control') || '').includes('no-store'),
          probeMatches: okJson.sessionId === s.sessionId && okJson.challenge === bCfg.healthChallenge && okJson.mode === 'edit' && okJson.wordpressVersion === s.wordpressVersion && okJson.theme === 'gutendocs' && okJson.importedCount === s.importedCount,
          badStatuses,
          unauthStaticStatus,
          authStaticStatus: authStaticRes.status,
          authStaticCacheControl: authStaticRes.headers.get('cache-control'),
          authStaticVary: authStaticRes.headers.get('vary'),
          authStaticHasEtag: Boolean(authStaticRes.headers.get('etag')),
          authStaticNonEmpty: authStaticBody.length > 0,
          mediaStatus: mediaRes.status,
          mediaCacheControl: mediaRes.headers.get('cache-control'),
          directStaticHits: gwStats.directStaticHits,
          gwStatuses,
          captureInWebrootStatus,
          extraPageStatus: extraPageRes.status,
          unnestedExtraStatus: unnestedExtraRes.status,
          hasFeaturedImg: homeHtml.includes('feat.png'),
          hasBlockScript: editorHtml.includes('gutendocs-blocks') || editorHtml.includes('gutendocs-editor-sync'),
        };
      } finally {
        if (gw) await gw.stop();
        await s.stop();
      }
      console.log(JSON.stringify(out));
    `, iso.env, { observeSpawnsLog: bundledLog });

    assert.equal(bundledRes.code, 0, bundledRes.stderr);
    const bOut = JSON.parse(bundledRes.stdout.trim().split('\n').pop());
    assert.equal(bOut.singleRequestBootstrap, true);
    assert.equal(bOut.hasCoreAssetRoot, true);
    assert.equal(bOut.okStatus, 200);
    assert.equal(bOut.noStore, true);
    assert.equal(bOut.probeMatches, true);
    assert.deepEqual(bOut.badStatuses, [403, 403, 403, 403]);
    assert.equal(bOut.unauthStaticStatus, 401);
    assert.equal(bOut.authStaticStatus, 200);
    assert.equal(bOut.authStaticCacheControl, 'private, no-cache');
    assert.equal(bOut.authStaticVary, 'Cookie');
    assert.equal(bOut.authStaticHasEtag, true);
    assert.equal(bOut.authStaticNonEmpty, true);
    assert.equal(bOut.mediaStatus, 200);
    assert.equal(bOut.mediaCacheControl, 'no-store');
    assert.ok(bOut.directStaticHits >= 1, `Expected directStaticHits >= 1, got ${bOut.directStaticHits}`);
    assert.deepEqual(bOut.gwStatuses, [403, 403, 403, 403, 403, 403]);
    assert.equal(bOut.captureInWebrootStatus, 404, 'baseline-capture.php must not be staged in webroot bridge');
    assert.equal(bOut.extraPageStatus, 200, 'Hierarchical child page under pages/index must resolve at /index/extra/ in edit mode');
    assert.equal(bOut.unnestedExtraStatus, 404, 'Unnested /extra/ must return 404 in edit mode with fuzzy redirect guessing disabled');
    assert.equal(bOut.hasFeaturedImg, true);
    assert.equal(bOut.hasBlockScript, true);
    const bundledRunPhp = readSpawnLog(bundledLog)[0].blueprintSteps.filter((s) => s.step === 'runPHP' && !s.hasCapture);
    assert.equal(bundledRunPhp.length, 1, 'Bundled PHP-free theme + 0 plugins must use single runPHP fast path');
    iso.saveArchivesToSuite();
  });

  it('same-slug theme override and plugin force 2-request bootstrap and detect late CPT conflicts cleanly', { timeout: 150_000 }, async () => {
    const clashLog = path.join(iso.rootDir, 'spawns-clash.jsonl');
    const clashProj = createSiteFixture(path.join(iso.rootDir, 's4-clash'), {
      label: 'Clash',
      sentinel: 'GD37_S4_CLASH',
      draftSentinel: 'GD37_S4_CLASH_DRAFT',
      themeSlug: 'gutendocs',
      themePhp: false,
    });
    const rawCfg = JSON.parse(readFileSync(path.join(clashProj, 'gutendocs.json'), 'utf8'));
    rawCfg.postTypes = { guides: { type: 'guide', label: 'Guides', hierarchical: false } };
    writeFileSync(path.join(clashProj, 'gutendocs.json'), JSON.stringify(rawCfg, null, 2));
    mkdirSync(path.join(clashProj, 'plugins', 'clash-cpt'), { recursive: true });
    writeFileSync(
      path.join(clashProj, 'plugins', 'clash-cpt', 'clash-cpt.php'),
      `<?php\n/*\n * Plugin Name: Clash CPT\n */\ndefined('ABSPATH') || exit;\nadd_action('init', function () { register_post_type('guide', array('label' => 'Other', 'public' => true)); });\n`,
    );

    const clashRes = await runSubprocess(`
      import { loadConfig } from ${JSON.stringify(CONFIG_INDEX_URL)};
      import { startPlaygroundSession } from ${JSON.stringify(PLAYGROUND_INDEX_URL)};
      let leaked = null;
      try {
        leaked = await startPlaygroundSession({ config: loadConfig(${JSON.stringify(clashProj)}), mode: 'build', cacheDir: ${JSON.stringify(iso.wpArchiveCacheDir)}, baselineCacheDir: ${JSON.stringify(iso.baselineCacheDir)} });
        console.log(JSON.stringify({ threw: false }));
      } catch (err) {
        console.log(JSON.stringify({ threw: true, stage: err.stage, message: err.message }));
      } finally {
        if (leaked) await leaked.stop().catch(() => {});
      }
    `, iso.env, { observeSpawnsLog: clashLog });

    assert.equal(clashRes.code, 0, clashRes.stderr);
    const clashOut = JSON.parse(clashRes.stdout.trim().split('\n').pop());
    assert.equal(clashOut.threw, true);
    assert.equal(clashOut.stage, 'postTypes');
    assert.match(clashOut.message, /guide/);
    const clashRunPhp = readSpawnLog(clashLog)[0].blueprintSteps.filter((s) => s.step === 'runPHP' && !s.hasCapture);
    assert.equal(clashRunPhp.length, 2, 'Same-slug override + plugin must force 2 runPHP requests');
    iso.saveArchivesToSuite();

    const entryName = publishedBaselineKeys(iso.baselineCacheDir)[0];
    if (entryName) {
      verifyPublishedBaselineOffline(
        path.join(iso.baselineCacheDir, entryName),
        entryName,
        JSON.parse(readFileSync(path.join(iso.baselineCacheDir, entryName, 'manifest.json'), 'utf8')).wpVersion,
        iso.wpArchiveCacheDir,
      );
    }
  });

  it('plugin activation failure fails cleanly at plugins stage without corrupting published baseline', { timeout: 150_000 }, async () => {
    const failPlugProj = createSiteFixture(path.join(iso.rootDir, 's4-act-fail'), {
      label: 'ActFail',
      sentinel: 'GD37_S4_ACTFAIL',
      draftSentinel: 'GD37_S4_ACTFAIL_DRAFT',
    });
    // Use an unsatisfiable Requires PHP header so activate_plugin() returns a clean WP_Error
    // instead of crashing the PHP worker via wp_die().
    mkdirSync(path.join(failPlugProj, 'plugins', 'boom-activate'), { recursive: true });
    writeFileSync(
      path.join(failPlugProj, 'plugins', 'boom-activate', 'boom-activate.php'),
      `<?php\n/*\n * Plugin Name: Boom Activate\n * Requires PHP: 99.0\n */\ndefined('ABSPATH') || exit;\n`,
    );

    let leakedSession = null;
    try {
      await withProcessEnv(iso.env, async () => {
        await assert.rejects(
          async () => {
            leakedSession = await startPlaygroundSession({
              config: loadConfig(failPlugProj),
              mode: 'build',
              cacheDir: iso.wpArchiveCacheDir,
              baselineCacheDir: iso.baselineCacheDir,
            });
            return leakedSession;
          },
          (err) => err?.stage === 'plugins' && /Failed to activate plugin "boom-activate"/i.test(String(err?.message || '')),
        );
      });
    } finally {
      if (leakedSession) await leakedSession.stop().catch(() => {});
    }
    iso.saveArchivesToSuite();

    const entryName = publishedBaselineKeys(iso.baselineCacheDir)[0];
    assert.ok(entryName);
    verifyPublishedBaselineOffline(
      path.join(iso.baselineCacheDir, entryName),
      entryName,
      JSON.parse(readFileSync(path.join(iso.baselineCacheDir, entryName, 'manifest.json'), 'utf8')).wpVersion,
      iso.wpArchiveCacheDir,
    );
  });
});
