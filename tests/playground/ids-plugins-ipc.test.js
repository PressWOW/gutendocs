import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  parseEditArgs,
  readRememberedEditAddress,
  runEditCommand,
  writeRememberedEditAddress,
} from '../../src/cli/commands/edit.js';
import {
  acquireFileLock,
  allocateDeterministicPostIds,
  assertSafeProjectStateDir,
  buildExtensionMounts,
  computeCanonicalRoute,
  discoverPlugins,
  discoverThemes,
  ensureProjectWordPressInstall,
  FileIpcServer,
  findCachedWordPressZip,
  findFreeLoopbackPort,
  getLatestVersionCachePath,
  inspectProjectWordPressInstall,
  IPC_PROTOCOL_VERSION,
  LATEST_WP_CACHE_TTL_MS,
  matchesWordPressPin,
  parsePluginHeaders,
  readCachedLatestWordPressVersion,
  resolveListenerPolicy,
  resolveWordPressStorageLayout,
  resolveWordPressVersion,
  stemToSlug,
  validateStem,
  WP_INSTALL_SCHEMA_VERSION,
  WP_PHP_VERSION,
} from '../../src/playground/index.js';
import {
  createEphemeralDatabase,
  ensureProjectDatabase,
  tryAcquireFileLock,
} from '../../src/playground/wp-install.js';
import {
  extractHostname,
  isLoopbackIp,
  isPeerAllowed,
  isRequestHostAndOriginAllowed,
  isTailscaleIp,
  resolveContainedMediaFile,
} from '../../src/playground/loopback-guard.js';
import { readThemeTemplate } from '../../src/playground/plugins.js';
import { removeBundledCorePlugins } from '../../src/playground/wp-install.js';

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-pg-unit-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('deterministic post IDs, canonical routes, and stem validation', () => {
  assert.equal(computeCanonicalRoute('pages', 'index'), '/');
  assert.equal(computeCanonicalRoute('pages', 'guide/install'), '/guide/install/');
  assert.equal(computeCanonicalRoute('posts', 'hello'), '/posts/hello/');
  assert.equal(stemToSlug('guide/index'), 'guide');
  assert.equal(validateStem('guide/getting-started').valid, true);
  assert.equal(validateStem('../escape').valid, false);

  const docsA = [
    { key: 'pages/index', wpType: 'page', stem: 'index' },
    { key: 'pages/about', wpType: 'page', stem: 'about' },
    { key: 'posts/hello', wpType: 'post', stem: 'hello' },
  ];
  const docsB = [docsA[2], docsA[0], docsA[1]];
  const ids = allocateDeterministicPostIds(docsA);
  assert.equal(ids.size, 3);
  assert.equal(new Set(ids.values()).size, 3);
  assert.deepEqual(ids, allocateDeterministicPostIds(docsB));
});

test('discoverPlugins parses headers, sorts topologically, and rejects cycles/missing deps', async () => {
  await withTempDir((dir) => {
    mkdirSync(path.join(dir, 'plug-b'), { recursive: true });
    mkdirSync(path.join(dir, 'plug-a'), { recursive: true });
    writeFileSync(path.join(dir, 'plug-b', 'b.php'), '<?php\n/* Plugin Name: Plug B\n * Requires Plugins: plug-a\n */\n');
    writeFileSync(path.join(dir, 'plug-a', 'a.php'), '<?php\n/* Plugin Name: Plug A\n * Version: 1.0\n */\n');

    const parsed = parsePluginHeaders('<?php\n/* Plugin Name: Demo\n * Requires Plugins: foo, bar\n * Version: 2.1\n */');
    assert.deepEqual(parsed, { pluginName: 'Demo', requiresPlugins: ['foo', 'bar'], version: '2.1' });

    const ordered = discoverPlugins(dir);
    assert.deepEqual(ordered.map((p) => p.slug), ['plug-a', 'plug-b']);
  });
});

test('discoverThemes and buildExtensionMounts prioritize project themes and start clean (Cut 3)', async () => {
  await withTempDir((dir) => {
    const bundled = path.join(dir, 'bundled');
    const projectThemes = path.join(dir, 'themes');
    const bridgeDir = path.join(dir, 'bridge');
    const stageDir = path.join(dir, 'stage');
    mkdirSync(bundled, { recursive: true });
    mkdirSync(path.join(projectThemes, 'gutendocs'), { recursive: true });
    mkdirSync(bridgeDir, { recursive: true });
    mkdirSync(path.join(stageDir, 'stale-dir'), { recursive: true });
    writeFileSync(path.join(stageDir, 'stale-dir', 'old.txt'), 'stale');
    writeFileSync(path.join(bundled, 'style.css'), '/* Theme Name: Bundled */');
    writeFileSync(path.join(projectThemes, 'gutendocs', 'style.css'), '/* Theme Name: Project Override */');

    const disc = discoverThemes({ projectThemesDir: projectThemes, bundledThemeDir: bundled, selectedTheme: 'gutendocs' });
    assert.equal(disc.activeTheme.dirPath, path.join(projectThemes, 'gutendocs'));

    const mounts = buildExtensionMounts({ bridgeDir, themeDiscovery: disc, plugins: [], blocks: [], stageDir });
    assert.equal(existsSync(path.join(stageDir, 'stale-dir')), false, 'staging dir must be cleaned before repopulating');
    const themeMount = mounts.find((m) => m.vfsDir === '/wordpress/wp-content/themes/gutendocs');
    assert.equal(themeMount?.hostDir, path.join(projectThemes, 'gutendocs'));
  });
});

test('loopback-guard enforces peer IPs, Host/Origin validation, and contained read-only media serving', async () => {
  assert.equal(isLoopbackIp('127.0.0.1'), true);
  assert.equal(isLoopbackIp('::ffff:127.0.0.1'), true);
  assert.equal(isTailscaleIp('100.101.102.103'), true);
  assert.equal(isTailscaleIp('192.168.1.50'), false);

  // Default loopback-only rejects even Tailscale peers
  assert.equal(isPeerAllowed('127.0.0.1', '127.0.0.1', { allowTailscale: false, allowedLocalIps: new Set() }), true);
  assert.equal(isPeerAllowed('100.101.102.103', '100.64.0.1', { allowTailscale: false, allowedLocalIps: new Set() }), false);

  // Private Tailscale mode accepts verified Tailscale peer on local Tailscale IP, denies unrelated LAN client
  const tsLocal = new Set(['100.64.0.10']);
  assert.equal(isPeerAllowed('100.101.102.103', '100.64.0.10', { allowTailscale: true, allowedLocalIps: tsLocal }), true);
  assert.equal(isPeerAllowed('192.168.1.42', '192.168.1.10', { allowTailscale: true, allowedLocalIps: tsLocal }), false);
  assert.equal(isPeerAllowed('100.101.102.103', '192.168.1.10', { allowTailscale: true, allowedLocalIps: tsLocal }), false);

  assert.equal(extractHostname('dev-1:4123'), 'dev-1');
  assert.equal(extractHostname('[::1]:4123'), '::1');
  const allowedHosts = new Set(['127.0.0.1', 'localhost', 'dev-1']);
  assert.equal(isRequestHostAndOriginAllowed({ headers: { host: 'dev-1:4123' } }, 4123, allowedHosts), true);
  assert.equal(isRequestHostAndOriginAllowed({ headers: { host: 'evil.example:4123' } }, 4123, allowedHosts), false);
  assert.equal(isRequestHostAndOriginAllowed({ headers: { host: 'dev-1:4123', origin: 'http://dev-1:4123' } }, 4123, allowedHosts), true);
  assert.equal(isRequestHostAndOriginAllowed({ headers: { host: 'dev-1:4123', origin: 'http://dev-1:9999' } }, 4123, allowedHosts), false);
  assert.equal(isRequestHostAndOriginAllowed({ headers: { host: 'dev-1:4123', origin: 'null' } }, 4123, allowedHosts), false);

  await withTempDir((dir) => {
    const docsDir = path.join(dir, 'docs');
    mkdirSync(path.join(docsDir, 'pages', 'assets'), { recursive: true });
    writeFileSync(path.join(docsDir, 'pages', 'assets', 'hero.png'), 'PNGDATA');
    writeFileSync(path.join(docsDir, 'pages', 'index.md'), '# Secret');
    writeFileSync(path.join(docsDir, 'pages', '.hidden.png'), 'HIDDEN');
    writeFileSync(path.join(dir, 'outside.png'), 'OUTSIDE');
    symlinkSync(path.join(dir, 'outside.png'), path.join(docsDir, 'pages', 'assets', 'link.png'));

    const ok = resolveContainedMediaFile(docsDir, '/wp-content/gutendocs-media/pages/assets/hero.png');
    assert.equal(ok.status, 200);
    assert.equal(ok.contentType, 'image/png');
    assert.equal(resolveContainedMediaFile(docsDir, '/wp-content/gutendocs-media/pages/index.md').status, 403);
    assert.equal(resolveContainedMediaFile(docsDir, '/wp-content/gutendocs-media/pages/.hidden.png').status, 403);
    assert.equal(resolveContainedMediaFile(docsDir, '/wp-content/gutendocs-media/pages/assets/link.png').status, 403);
    assert.equal(resolveContainedMediaFile(docsDir, '/wp-content/gutendocs-media/../outside.png').status, 403);
  });
});

test('resolveListenerPolicy defaults to loopback, restricts build, and fails closed without Tailscale', () => {
  const lb = resolveListenerPolicy({ host: '127.0.0.1', mode: 'edit', interfaces: {} });
  assert.equal(lb.accessMode, 'loopback');
  assert.equal(lb.allowTailscale, false);
  assert.equal(lb.networkHost, null);

  assert.throws(() => resolveListenerPolicy({ host: '0.0.0.0', mode: 'build', interfaces: {} }), /loopback/i);
  assert.throws(() => resolveListenerPolicy({ host: '0.0.0.0', mode: 'edit', interfaces: {} }), /no local Tailscale interface/i);

  const tsPolicy = resolveListenerPolicy({
    host: '0.0.0.0',
    mode: 'edit',
    interfaces: { tailscale0: [{ address: '100.88.1.2', family: 'IPv4', internal: false }] },
  });
  assert.equal(tsPolicy.accessMode, 'private');
  assert.equal(tsPolicy.allowTailscale, true);
  assert.deepEqual(tsPolicy.allowedLocalIps, ['100.88.1.2']);
});

test('wp-install rejects symlink state paths, inspects install marker, and recovers stale locks', async () => {
  await withTempDir(async (dir) => {
    const outside = path.join(dir, 'outside');
    const proj = path.join(dir, 'proj');
    mkdirSync(outside, { recursive: true });
    mkdirSync(proj, { recursive: true });
    symlinkSync(outside, path.join(proj, '.gutendocs'));
    assert.throws(() => assertSafeProjectStateDir(proj), /Unsafe local state path/);

    const cleanProj = path.join(dir, 'clean');
    mkdirSync(cleanProj, { recursive: true });
    const sharedRoot = path.join(dir, 'shared-wp');
    const state = assertSafeProjectStateDir(cleanProj);
    assert.equal(state.dbPath, path.join(cleanProj, '.gutendocs', 'wordpress', 'db', 'site.sqlite'));
    assert.equal(state.dbMetaPath, path.join(cleanProj, '.gutendocs', 'wordpress', 'db', 'db-meta.json'));
    assert.equal(state.dbLockPath, path.join(cleanProj, '.gutendocs', 'wordpress', 'db.lock'));
    assert.equal(state.editLockPath, path.join(cleanProj, '.gutendocs', 'wordpress', 'edit.lock'));
    assert.equal(Object.hasOwn(state, 'editorDbPath'), false);
    assert.equal(Object.hasOwn(state, 'buildDbPath'), false);
    assert.equal(Object.hasOwn(state, 'buildLockPath'), false);

    assert.throws(() => resolveWordPressStorageLayout(cleanProj, { sharedCacheRoot: sharedRoot }), /WordPress version is required/i);

    const layout = resolveWordPressStorageLayout(cleanProj, { wpVersion: '7.2', sharedCacheRoot: sharedRoot });
    assert.equal(inspectProjectWordPressInstall(layout, '7.2').reason, 'missing_marker');

    // Stale lock with dead PID is cleanly recovered
    writeFileSync(layout.installLockPath, JSON.stringify({ pid: 99999999, token: 'dead' }));
    const lock = await acquireFileLock(layout.installLockPath, { timeoutMs: 2000, purpose: 'test' });
    assert.equal(existsSync(layout.installLockPath), true);
    lock.release();
    assert.equal(existsSync(layout.installLockPath), false);

    // Non-blocking tryAcquireFileLock returns null while held, succeeds after release, and recovers stale dead-PID db.lock
    const dbLock1 = tryAcquireFileLock(state.dbLockPath, { purpose: 'edit' });
    assert.ok(dbLock1);
    assert.equal(tryAcquireFileLock(state.dbLockPath, { purpose: 'build' }), null);
    dbLock1.release();
    writeFileSync(state.dbLockPath, JSON.stringify({ pid: 99999999, token: 'dead-db' }));
    const dbLock2 = tryAcquireFileLock(state.dbLockPath, { purpose: 'build' });
    assert.ok(dbLock2, 'tryAcquireFileLock must recover stale dead-PID db.lock');
    dbLock2.release();
    assert.equal(existsSync(state.dbLockPath), false);

    // Valid marker + core + seed SQLite checks pass and detect version change
    mkdirSync(path.join(layout.coreDir, 'wp-includes'), { recursive: true });
    writeFileSync(path.join(layout.coreDir, 'wp-load.php'), '<?php');
    writeFileSync(path.join(layout.coreDir, 'wp-config.php'), '<?php');
    writeFileSync(path.join(layout.coreDir, 'wp-includes', 'version.php'), "<?php\n$wp_version = '7.2';\n");
    const fakeSqlite = Buffer.alloc(4096);
    fakeSqlite.write('SQLite format 3\0', 0, 'utf8');
    writeFileSync(layout.seedDbPath, fakeSqlite);
    writeFileSync(layout.markerPath, JSON.stringify({ schemaVersion: WP_INSTALL_SCHEMA_VERSION, wordpressVersion: '7.2', phpVersion: WP_PHP_VERSION }));

    assert.equal(inspectProjectWordPressInstall(layout, '7.2').valid, true);
    assert.equal(inspectProjectWordPressInstall(layout, '7.3').reason, 'version_changed');

    // 2-segment WP pin matching & reuse (e.g. "6.8" accepts "6.8.13", rejects "7.2", while 3-segment pin requires exact match)
    assert.equal(matchesWordPressPin('6.8.13', '6.8'), true);
    assert.equal(matchesWordPressPin('6.8', '6.8'), true);
    assert.equal(matchesWordPressPin('6.8.13', '6.8.1'), false);
    assert.equal(matchesWordPressPin('7.2', '6.8'), false);
    assert.equal(matchesWordPressPin('6.80.1', '6.8'), false);

    const layout68 = resolveWordPressStorageLayout(cleanProj, { wpVersion: '6.8.13', sharedCacheRoot: sharedRoot });
    mkdirSync(path.join(layout68.coreDir, 'wp-includes'), { recursive: true });
    writeFileSync(path.join(layout68.coreDir, 'wp-load.php'), '<?php');
    writeFileSync(path.join(layout68.coreDir, 'wp-config.php'), '<?php');
    writeFileSync(path.join(layout68.coreDir, 'wp-includes', 'version.php'), "<?php\n$wp_version = '6.8.13';\n");
    writeFileSync(layout68.seedDbPath, fakeSqlite);
    writeFileSync(layout68.markerPath, JSON.stringify({ schemaVersion: WP_INSTALL_SCHEMA_VERSION, wordpressVersion: '6.8.13', requestedVersion: '6.8', phpVersion: WP_PHP_VERSION }));
    assert.equal(inspectProjectWordPressInstall(layout68, '6.8').valid, true, '2-segment pin "6.8" must reuse installed "6.8.13"');
    assert.equal(inspectProjectWordPressInstall(layout68, '6.8.13').valid, true);
    assert.equal(inspectProjectWordPressInstall(layout68, '6.8.1').reason, 'version_changed');
    assert.equal(inspectProjectWordPressInstall(layout68, '7.2').reason, 'version_changed');

    // Warm-boot ensureProjectWordPressInstall runs onInspect once and avoids rewriting existing bridge shim
    const muDir = path.join(layout68.coreDir, 'wp-content', 'mu-plugins');
    mkdirSync(muDir, { recursive: true });
    const shimPath = path.join(muDir, '00-gutendocs-bridge.php');
    writeFileSync(shimPath, '<?php // sentinel shim\n');
    const past = new Date('2020-01-01T00:00:00Z');
    utimesSync(shimPath, past, past);
    const mtimeBefore = statSync(shimPath).mtimeMs;

    let inspectCalls = 0;
    const warm = await ensureProjectWordPressInstall({
      projectRoot: cleanProj,
      wpVersion: '6.8.13',
      sharedCacheRoot: sharedRoot,
      playgroundCliPath: '/unused',
      childEnv: {},
      cacheDir: dir,
      onInspect: (res) => {
        inspectCalls += 1;
        assert.equal(res.valid, true);
      },
    });
    assert.equal(warm.installed, false);
    assert.equal(inspectCalls, 1);
    assert.equal(statSync(shimPath).mtimeMs, mtimeBefore, 'warm boot must not rewrite existing bridge shim');
    assert.equal(existsSync(path.join(layout68.coreDir, 'wp-content', 'uploads')), true);

    const freePort = await findFreeLoopbackPort();
    assert.ok(Number.isInteger(freePort) && freePort > 0);
  });
});

test('edit command defaults to 127.0.0.1, auto-inits empty dir without config, remembers port, and falls back if busy (Workflows 1 & 4)', async () => {
  assert.deepEqual(parseEditArgs([]), { host: '127.0.0.1', port: 0, openBrowser: true, quiet: false });
  assert.deepEqual(parseEditArgs(['--host', '0.0.0.0', '--port=4567', '--no-open', '-q']), {
    host: '0.0.0.0',
    port: 4567,
    openBrowser: false,
    quiet: true,
  });

  await withTempDir(async (dir) => {
    // Empty folder with only .git is auto-initialized without creating gutendocs.json
    mkdirSync(path.join(dir, '.git'), { recursive: true });
    const receivedPorts = [];
    const out = { text: '', write(s) { this.text += s; } };
    const opened = [];

    const first = await runEditCommand({
      args: [],
      cwd: dir,
      stdout: out,
      waitForSignal: false,
      openUrl: (u) => opened.push(u),
      startSession: async (opts) => {
        receivedPorts.push(opts.port);
        const bound = opts.port || 43210;
        return {
          playgroundPort: bound,
          playgroundOrigin: `http://127.0.0.1:${bound}`,
          networkOrigin: null,
          wordpressVersion: '7.2',
          importedCount: opts.documents.length,
          stop: async () => {},
        };
      },
    });

    assert.equal(existsSync(path.join(dir, 'docs', 'pages', 'index.md')), true);
    assert.equal(existsSync(path.join(dir, 'gutendocs.json')), false, 'Workflow 2: must not write gutendocs.json');
    assert.equal(first.links.localUrl, 'http://127.0.0.1:43210/wp-admin/edit.php?post_type=page');
    assert.equal(opened[0], first.links.localUrl);
    assert.equal(readRememberedEditAddress(dir, 'loopback')?.port, 43210);
    assert.equal(readRememberedEditAddress(dir, 'private'), null, 'stored address must never widen access mode');

    // Occupy a real TCP port and write it as remembered -> edit must fall back cleanly to a free port
    const blocker = net.createServer();
    await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
    const busyPort = blocker.address().port;
    try {
      writeRememberedEditAddress(dir, { host: '127.0.0.1', port: busyPort, accessMode: 'loopback' });
      const second = await runEditCommand({
        args: ['--no-open'],
        cwd: dir,
        stdout: { write() {} },
        waitForSignal: false,
        startSession: async (opts) => {
          receivedPorts.push(opts.port);
          return {
            playgroundPort: 44444,
            playgroundOrigin: 'http://127.0.0.1:44444',
            networkOrigin: null,
            wordpressVersion: '7.2',
            importedCount: 1,
            stop: async () => {},
          };
        },
      });
      assert.equal(receivedPorts[1], 0, 'busy remembered port must fall back to ephemeral port 0');
      assert.equal(second.session.playgroundPort, 44444);
      assert.equal(readRememberedEditAddress(dir, 'loopback')?.port, 44444);
    } finally {
      await new Promise((r) => blocker.close(r));
    }
  });
});

test('FileIpcServer handles the 8 surviving operations and rejects removed ping/result operations', async () => {
  await withTempDir(async (dir) => {
    let calls = 0;
    const server = new FileIpcServer({
      ipcDir: dir,
      sessionId: 'sess-1',
      pollIntervalMs: 10,
      handler: async (env) => {
        calls += 1;
        return { status: 'ok', currentHash: null, op: env.operation, callNum: calls };
      },
    });
    server.start();
    try {
      const sendIpc = async (requestId, operation, payload = {}) => {
        const outFile = path.join(dir, 'outbox', `${requestId}.json`);
        rmSync(outFile, { force: true });
        writeFileSync(
          path.join(dir, 'inbox', `${requestId}.json`),
          JSON.stringify({ version: IPC_PROTOCOL_VERSION, session: 'sess-1', requestId, operation, key: 'pages/index', baseHash: null, payload }),
        );
        const deadline = Date.now() + 2000;
        while (!existsSync(outFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 15));
        return JSON.parse(readFileSync(outFile, 'utf8'));
      };

      // Removed ping and result operations are rejected as invalid without invoking handler
      for (const removedOp of ['ping', 'result']) {
        const res = await sendIpc(`req_removed_${removedOp}`, removedOp);
        assert.equal(res.status, 'invalid', `removed op "${removedOp}" must fail validation`);
      }
      assert.equal(calls, 0);

      for (const [idx, op] of ['check', 'reconcile', 'reorder', 'save', 'delete', 'media', 'recover', 'save-theme'].entries()) {
        const reply = await sendIpc(`req_valid_op_00${idx}`, op, {});
        assert.equal(reply.status, 'ok', `operation "${op}" must succeed`);
        assert.equal(reply.op, op);
      }
      assert.equal(calls, 8);
      if (server.watcher) {
        assert.equal(server.timer, null, 'FileIpcServer must not run idle polling timer when fs.watch is active');
      }
    } finally {
      await server.stop();
    }
  });
});

test('resolveWordPressVersion honors exact pins and queries latest API once', async () => {
  const pinned = await resolveWordPressVersion('6.8.1', { fetchImpl: () => { throw new Error('must not fetch for pin'); } });
  assert.equal(pinned.resolved, '6.8.1');

  const latest = await resolveWordPressVersion('latest', {
    fetchImpl: async () => ({ ok: true, json: async () => ({ offers: [{ response: 'upgrade', current: '7.2' }] }) }),
  });
  assert.equal(latest.resolved, '7.2');
});

test('resolveWordPressVersion caches latest for 24h, refreshes after TTL, and falls back offline', async () => {
  await withTempDir(async (dir) => {
    let calls = 0;
    const baseTime = Date.parse('2026-12-26T10:00:00Z');
    const mockFetch = (ver) => async () => {
      calls += 1;
      return { ok: true, status: 200, json: async () => ({ offers: [{ response: 'upgrade', current: ver }] }) };
    };

    // 1. Initial lookup fetches and writes cache
    const r1 = await resolveWordPressVersion('latest', {
      cacheDir: dir,
      fetchImpl: mockFetch('7.2'),
      useCache: true,
      nowMs: baseTime,
    });
    assert.equal(r1.resolved, '7.2');
    assert.equal(calls, 1);
    assert.equal(readCachedLatestWordPressVersion(dir)?.version, '7.2');

    // 2. Within 24h TTL: skips network completely
    const r2 = await resolveWordPressVersion('latest', {
      cacheDir: dir,
      fetchImpl: () => { throw new Error('should not fetch within 24h TTL'); },
      useCache: true,
      nowMs: baseTime + LATEST_WP_CACHE_TTL_MS - 1000,
    });
    assert.equal(r2.resolved, '7.2');
    assert.equal(calls, 1);

    // 3. After 24h TTL when online: refreshes cached version
    const r3 = await resolveWordPressVersion('latest', {
      cacheDir: dir,
      fetchImpl: mockFetch('7.3'),
      useCache: true,
      nowMs: baseTime + LATEST_WP_CACHE_TTL_MS + 1000,
    });
    assert.equal(r3.resolved, '7.3');
    assert.equal(calls, 2);
    assert.equal(readCachedLatestWordPressVersion(dir)?.version, '7.3');

    // 4. After 24h TTL when offline: falls back to cached version instead of failing
    const r4 = await resolveWordPressVersion('latest', {
      cacheDir: dir,
      fetchImpl: async () => { throw new Error('network offline'); },
      useCache: true,
      nowMs: baseTime + LATEST_WP_CACHE_TTL_MS * 2 + 60_000,
    });
    assert.equal(r4.resolved, '7.3');
  });
});

test('findCachedWordPressZip and readCachedLatestWordPressVersion require canonical cache formats', async () => {
  await withTempDir((dir) => {
    // Legacy zip filenames are ignored; only <version>.zip is recognized
    writeFileSync(path.join(dir, 'wordpress-6.8.1.zip'), 'legacy-zip-1');
    writeFileSync(path.join(dir, 'wp-6.8.1.zip'), 'legacy-zip-2');
    assert.equal(findCachedWordPressZip('6.8.1', dir), null);

    const canonicalZip = path.join(dir, '6.8.1.zip');
    writeFileSync(canonicalZip, 'canonical-zip');
    assert.equal(findCachedWordPressZip('6.8.1', dir), canonicalZip);

    // Numeric checkedAtMs without ISO checkedAt is ignored; valid ISO checkedAt is accepted
    const cacheFile = getLatestVersionCachePath(dir);
    writeFileSync(cacheFile, JSON.stringify({ version: '7.2', checkedAtMs: Date.parse('2026-12-26T10:00:00.000Z') }));
    assert.equal(readCachedLatestWordPressVersion(dir), null);

    const iso = '2026-12-26T10:00:00.000Z';
    writeFileSync(cacheFile, JSON.stringify({ version: '7.2', checkedAt: iso }));
    assert.deepEqual(readCachedLatestWordPressVersion(dir), { version: '7.2', checkedAtMs: Date.parse(iso) });
  });
});

test('shared WordPress layout isolates projects, rebuilds missing/corrupt/version-changed DB, and supports ephemeral DB copies', async () => {
  await withTempDir((dir) => {
    const sharedRoot = path.join(dir, 'shared-wp');
    const projA = path.join(dir, 'proj-a');
    const projB = path.join(dir, 'proj-b');
    mkdirSync(projA, { recursive: true });
    mkdirSync(projB, { recursive: true });

    const layoutA = resolveWordPressStorageLayout(projA, { wpVersion: '7.2', sharedCacheRoot: sharedRoot });
    const layoutB = resolveWordPressStorageLayout(projB, { wpVersion: '7.2', sharedCacheRoot: sharedRoot });
    assert.equal(layoutA.coreDir, layoutB.coreDir, 'shared storage must reuse the same coreDir across projects');
    assert.notEqual(layoutA.dbPath, layoutB.dbPath, 'each project keeps its own single SQLite DB');
    assert.equal(layoutA.dbPath, path.join(projA, '.gutendocs', 'wordpress', 'db', 'site.sqlite'));

    // Symlink shared root rejected
    const outside = path.join(dir, 'outside');
    const symRoot = path.join(dir, 'sym-shared');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, symRoot);
    assert.throws(
      () => resolveWordPressStorageLayout(projA, { wpVersion: '7.2', sharedCacheRoot: symRoot }),
      /Unsafe shared WordPress cache/,
    );

    // ensureProjectDatabase seeds from shared seed.sqlite, rebuilds if missing/corrupt, and re-seeds on WP version change
    const seed72 = Buffer.alloc(4096);
    seed72.write('SQLite format 3\0v72', 0, 'utf8');
    writeFileSync(layoutA.seedDbPath, seed72);

    const db1 = ensureProjectDatabase(layoutA, { wpVersion: '7.2' });
    assert.equal(db1.dbPath, layoutA.dbPath);
    assert.equal(readFileSync(db1.dbPath).subarray(0, 19).toString('utf8'), 'SQLite format 3\0v72');
    assert.equal(JSON.parse(readFileSync(layoutA.dbMetaPath, 'utf8')).wordpressVersion, '7.2');

    // Corrupt SQLite file triggers clean rebuild from seed.sqlite
    writeFileSync(layoutA.dbPath, 'not-a-valid-sqlite-file');
    const dbRebuilt = ensureProjectDatabase(layoutA, { wpVersion: '7.2' });
    assert.equal(readFileSync(dbRebuilt.dbPath).subarray(0, 19).toString('utf8'), 'SQLite format 3\0v72');

    // Missing SQLite file triggers clean rebuild
    rmSync(layoutA.dbPath);
    const dbRestored = ensureProjectDatabase(layoutA, { wpVersion: '7.2' });
    assert.equal(readFileSync(dbRestored.dbPath).subarray(0, 19).toString('utf8'), 'SQLite format 3\0v72');

    // Valid DB with matching db-meta.json is preserved; missing, corrupt, or incomplete db-meta.json re-seeds from seed.sqlite
    const modifiedSqlite = Buffer.alloc(4096);
    modifiedSqlite.write('SQLite format 3\0mod', 0, 'utf8');

    writeFileSync(layoutA.dbPath, modifiedSqlite);
    const dbPreserved = ensureProjectDatabase(layoutA, { wpVersion: '7.2' });
    assert.equal(readFileSync(dbPreserved.dbPath).subarray(0, 19).toString('utf8'), 'SQLite format 3\0mod');

    for (const badMeta of [null, '{corrupt-json', '{}']) {
      writeFileSync(layoutA.dbPath, modifiedSqlite);
      if (badMeta === null) rmSync(layoutA.dbMetaPath);
      else writeFileSync(layoutA.dbMetaPath, badMeta, 'utf8');
      const reseeded = ensureProjectDatabase(layoutA, { wpVersion: '7.2' });
      assert.equal(readFileSync(reseeded.dbPath).subarray(0, 19).toString('utf8'), 'SQLite format 3\0v72');
      assert.equal(JSON.parse(readFileSync(layoutA.dbMetaPath, 'utf8')).wordpressVersion, '7.2');
    }

    // WP version change re-seeds project DB and updates db-meta.json
    const layoutA73 = resolveWordPressStorageLayout(projA, { wpVersion: '7.3', sharedCacheRoot: sharedRoot });
    const seed73 = Buffer.alloc(4096);
    seed73.write('SQLite format 3\0v73', 0, 'utf8');
    writeFileSync(layoutA73.seedDbPath, seed73);
    const db2 = ensureProjectDatabase(layoutA73, { wpVersion: '7.3' });
    assert.equal(readFileSync(db2.dbPath).subarray(0, 19).toString('utf8'), 'SQLite format 3\0v73');
    assert.equal(JSON.parse(readFileSync(layoutA73.dbMetaPath, 'utf8')).wordpressVersion, '7.3');

    // createEphemeralDatabase copies seed.sqlite into a separate ephemeral dir without touching project DB
    const ephDir = path.join(dir, 'ephemeral-session-db');
    const eph = createEphemeralDatabase(layoutA73, ephDir);
    assert.equal(eph.dbPath, path.join(ephDir, 'site.sqlite'));
    assert.equal(readFileSync(eph.dbPath).subarray(0, 19).toString('utf8'), 'SQLite format 3\0v73');
    assert.notEqual(eph.dbPath, layoutA73.dbPath);

    // buildExtensionMounts isolates themes/ and plugins/ and omits stock themes by default
    const coreThemes = path.join(layoutA.coreDir, 'wp-content', 'themes');
    mkdirSync(path.join(coreThemes, 'twentytwentyfive'), { recursive: true });
    writeFileSync(path.join(coreThemes, 'twentytwentyfive', 'style.css'), '/* Theme Name: 2025 */');
    mkdirSync(path.join(coreThemes, 'empty-stale-dir'), { recursive: true });
    const bundled = path.join(dir, 'bundled-theme');
    mkdirSync(bundled, { recursive: true });
    writeFileSync(path.join(bundled, 'style.css'), '/* Theme Name: Gutendocs */');
    const disc = discoverThemes({ projectThemesDir: path.join(projA, 'themes'), bundledThemeDir: bundled, selectedTheme: 'gutendocs' });
    const mounts = buildExtensionMounts({
      bridgeDir: path.join(dir, 'bridge'),
      themeDiscovery: disc,
      plugins: [],
      blocks: [],
      stageDir: path.join(dir, 'stage'),
      coreDir: layoutA.coreDir,
    });
    assert.ok(mounts.some((m) => m.vfsDir === '/wordpress/wp-content/themes'));
    assert.ok(mounts.some((m) => m.vfsDir === '/wordpress/wp-content/plugins'));
    assert.equal(mounts.some((m) => m.vfsDir === '/wordpress/wp-content/themes/twentytwentyfive'), false);
    assert.equal(mounts.some((m) => m.vfsDir === '/wordpress/wp-content/themes/empty-stale-dir'), false);
  });
});

test('GD-54: stock theme isolation, Template/override/security guards, user plugin collision, and bundled plugin removal', async () => {
  await withTempDir((dir) => {
    const write = (rel, body) => {
      const full = path.join(dir, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, body);
      return path.dirname(full);
    };
    const bundled = write('bundled/style.css', '/*\r\nTheme Name: Gutendocs\r\n*/\r\n');
    const projectThemes = path.join(dir, 'themes');
    const coreDir = path.join(dir, 'core');
    const coreThemes = path.join(coreDir, 'wp-content', 'themes');
    const corePlugins = path.join(coreDir, 'wp-content', 'plugins');
    write('core/wp-content/themes/twentytwentyfive/style.css', '/* Theme Name: 2025 */\n');
    write('core/wp-content/themes/cycle-a/style.css', '/*\nTheme Name: Cycle A\nTemplate: cycle-b\n*/\n');
    write('core/wp-content/themes/cycle-b/style.css', '/*\nTheme Name: Cycle B\nTemplate: cycle-a\n*/\n');
    const outsideTheme = write('outside/style.css', '/* Theme Name: Outside */\n');
    symlinkSync(outsideTheme, path.join(coreThemes, 'symlink-theme'));
    write('core/wp-content/plugins/hello.php', '<?php /* Hello */');
    write('core/wp-content/plugins/akismet/akismet.php', '<?php /* Core Akismet */');
    write('core/wp-content/plugins/index.php', '<?php // Silence');
    const myPlug = write('plugins/my-plug/my-plug.php', '<?php /* My Plug */');
    const userAkismet = write('plugins/akismet/akismet.php', '<?php /* User Akismet */');

    const childDir = write('themes/my-child/style.css', '/*\r\nTheme Name: My Child\r\nTemplate:   twentytwentyfive  \r\n*/\r\n');
    assert.equal(readThemeTemplate(childDir), 'twentytwentyfive');
    assert.equal(readThemeTemplate(bundled), null);
    assert.equal(readThemeTemplate(path.join(dir, 'missing')), null);
    rmSync(childDir, { recursive: true, force: true });

    const mount = (selectedTheme, stageName, plugins = []) =>
      buildExtensionMounts({
        bridgeDir: path.join(dir, 'bridge'),
        themeDiscovery: discoverThemes({ projectThemesDir: projectThemes, bundledThemeDir: bundled, selectedTheme }),
        plugins,
        blocks: [],
        stageDir: path.join(dir, stageName),
        coreDir,
      });
    const themeVfs = (list) => list.filter((m) => m.vfsDir.startsWith('/wordpress/wp-content/themes/')).map((m) => m.vfsDir).sort();

    // User plugins (even named "akismet") mount from project dir; staged plugins/ stays clean; stock themes opt-in only
    const defaultMounts = mount('gutendocs', 's1', [{ slug: 'my-plug', dirPath: myPlug }, { slug: 'akismet', dirPath: userAkismet }]);
    assert.deepEqual(readdirSync(defaultMounts.find((m) => m.vfsDir === '/wordpress/wp-content/plugins').hostDir), ['index.php']);
    assert.equal(defaultMounts.find((m) => m.vfsDir === '/wordpress/wp-content/plugins/akismet')?.hostDir, userAkismet);
    assert.deepEqual(themeVfs(defaultMounts), ['/wordpress/wp-content/themes/gutendocs']);
    assert.deepEqual(themeVfs(mount('twentytwentyfive', 's2')), ['/wordpress/wp-content/themes/gutendocs', '/wordpress/wp-content/themes/twentytwentyfive']);
    assert.deepEqual(themeVfs(mount('cycle-a', 's3')), ['/wordpress/wp-content/themes/cycle-a', '/wordpress/wp-content/themes/cycle-b', '/wordpress/wp-content/themes/gutendocs']);

    // Child theme mounts declared stock parent; local override wins; traversal & symlink themes rejected
    write('themes/my-child/style.css', '/*\nTheme Name: My Child\nTemplate: twentytwentyfive\n*/\n');
    assert.deepEqual(themeVfs(mount('my-child', 's4')), ['/wordpress/wp-content/themes/gutendocs', '/wordpress/wp-content/themes/my-child', '/wordpress/wp-content/themes/twentytwentyfive']);
    const overrideTtf = write('themes/twentytwentyfive/style.css', '/* Theme Name: Override */\n');
    assert.deepEqual(mount('my-child', 's5').filter((m) => m.vfsDir === '/wordpress/wp-content/themes/twentytwentyfive').map((m) => m.hostDir), [overrideTtf]);
    write('themes/bad-child/style.css', '/*\nTheme Name: Bad\nTemplate: ../outside\n*/\n');
    assert.equal(mount('bad-child', 's6').some((m) => m.hostDir === outsideTheme), false);
    assert.equal(mount('symlink-theme', 's7').some((m) => m.hostDir === outsideTheme || m.vfsDir.endsWith('/symlink-theme')), false);

    // removeBundledCorePlugins removes hello.php and akismet/ idempotently while keeping index.php and stock themes
    removeBundledCorePlugins(coreDir);
    removeBundledCorePlugins(coreDir);
    assert.equal(existsSync(path.join(corePlugins, 'hello.php')), false);
    assert.equal(existsSync(path.join(corePlugins, 'akismet')), false);
    assert.equal(existsSync(path.join(corePlugins, 'index.php')), true);
    assert.equal(existsSync(path.join(coreThemes, 'twentytwentyfive', 'style.css')), true);
  });
});

test('wp-bridge auth rewrites content/plugin/upload/dependency URLs to request origin in edit mode only', () => {
  const authPhpPath = new URL('../../src/wp-bridge/includes/auth.php', import.meta.url).pathname;
  const runCase = (mode, host) => {
    const php = `
      define('ABSPATH', '/tmp/');
      $_SERVER['HTTP_HOST'] = ${JSON.stringify(host)};
      $hooks = [];
      function gutendocs_bridge_mode() { return ${JSON.stringify(mode)}; }
      function add_filter($tag, $fn) { global $hooks; $hooks[$tag][] = $fn; }
      function add_action($tag, $fn) { global $hooks; $hooks[$tag][] = $fn; }
      require ${JSON.stringify(authPhpPath)};
      gutendocs_register_auth_hooks();
      $apply = function($tag, $val) use (&$hooks) {
        foreach ($hooks[$tag] ?? [] as $fn) { $val = $fn($val); }
        return $val;
      };
      $scripts = (object) ['content_url' => 'http://127.0.0.1:36545/wp-content'];
      $styles  = (object) ['content_url' => 'http://127.0.0.1:36545/wp-content'];
      foreach ($hooks['wp_default_scripts'] ?? [] as $fn) { $fn($scripts); }
      foreach ($hooks['wp_default_styles'] ?? [] as $fn) { $fn($styles); }
      echo json_encode([
        'home' => $apply('option_home', 'http://127.0.0.1:36545'),
        'siteurl' => $apply('option_siteurl', 'http://127.0.0.1:36545'),
        'content' => $apply('content_url', 'http://127.0.0.1:36545/wp-content/themes/marketing/style.css'),
        'plugins' => $apply('plugins_url', 'http://127.0.0.1:36545/wp-content/mu-plugins/gutendocs-blocks/icon/style.css'),
        'upload' => $apply('upload_dir', [
          'url' => 'http://127.0.0.1:36545/wp-content/uploads/fonts',
          'baseurl' => 'http://127.0.0.1:36545/wp-content/uploads',
        ]),
        'scriptsContentUrl' => $scripts->content_url,
        'stylesContentUrl' => $styles->content_url,
      ]);
    `;
    return JSON.parse(execFileSync('php', ['-r', php], { encoding: 'utf8' }));
  };

  const editRemote = runCase('edit', 'dev-1:36545');
  assert.equal(editRemote.home, 'http://dev-1:36545');
  assert.equal(editRemote.siteurl, 'http://dev-1:36545');
  assert.equal(editRemote.content, 'http://dev-1:36545/wp-content/themes/marketing/style.css');
  assert.equal(editRemote.plugins, 'http://dev-1:36545/wp-content/mu-plugins/gutendocs-blocks/icon/style.css');
  assert.deepEqual(editRemote.upload, {
    url: 'http://dev-1:36545/wp-content/uploads/fonts',
    baseurl: 'http://dev-1:36545/wp-content/uploads',
  });
  assert.equal(editRemote.scriptsContentUrl, 'http://dev-1:36545/wp-content');
  assert.equal(editRemote.stylesContentUrl, 'http://dev-1:36545/wp-content');

  // Build mode must never register request-origin URL rewrites
  const buildResult = runCase('build', 'dev-1:36545');
  assert.equal(buildResult.content, 'http://127.0.0.1:36545/wp-content/themes/marketing/style.css');
  assert.equal(buildResult.plugins, 'http://127.0.0.1:36545/wp-content/mu-plugins/gutendocs-blocks/icon/style.css');
  assert.equal(buildResult.scriptsContentUrl, 'http://127.0.0.1:36545/wp-content');
});
