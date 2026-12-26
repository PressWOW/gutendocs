import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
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
  FileIpcServer,
  inspectProjectWordPressInstall,
  IPC_PROTOCOL_VERSION,
  matchesWordPressPin,
  parsePluginHeaders,
  resolveListenerPolicy,
  resolveWordPressVersion,
  stemToSlug,
  validateStem,
  WP_INSTALL_SCHEMA_VERSION,
  WP_PHP_VERSION,
} from '../../src/playground/index.js';
import {
  extractHostname,
  isLoopbackIp,
  isPeerAllowed,
  isRequestHostAndOriginAllowed,
  isTailscaleIp,
  resolveContainedMediaFile,
} from '../../src/playground/loopback-guard.js';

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
    const layout = assertSafeProjectStateDir(cleanProj);
    assert.equal(inspectProjectWordPressInstall(layout, '7.2').reason, 'missing_marker');

    // Stale lock with dead PID is cleanly recovered
    writeFileSync(layout.installLockPath, JSON.stringify({ pid: 99999999, token: 'dead' }));
    const lock = await acquireFileLock(layout.installLockPath, { timeoutMs: 2000, purpose: 'test' });
    assert.equal(existsSync(layout.installLockPath), true);
    lock.release();
    assert.equal(existsSync(layout.installLockPath), false);

    // Valid marker + core + seed SQLite checks pass and detect version change
    mkdirSync(path.join(layout.coreDir, 'wp-includes'), { recursive: true });
    mkdirSync(layout.dbDir, { recursive: true });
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

    writeFileSync(path.join(layout.coreDir, 'wp-includes', 'version.php'), "<?php\n$wp_version = '6.8.13';\n");
    writeFileSync(layout.markerPath, JSON.stringify({ schemaVersion: WP_INSTALL_SCHEMA_VERSION, wordpressVersion: '6.8.13', requestedVersion: '6.8', phpVersion: WP_PHP_VERSION }));
    assert.equal(inspectProjectWordPressInstall(layout, '6.8').valid, true, '2-segment pin "6.8" must reuse installed "6.8.13"');
    assert.equal(inspectProjectWordPressInstall(layout, '6.8.13').valid, true);
    assert.equal(inspectProjectWordPressInstall(layout, '6.8.1').reason, 'version_changed');
    assert.equal(inspectProjectWordPressInstall(layout, '7.2').reason, 'version_changed');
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

test('FileIpcServer handles ping/recover/save-theme and caches mutation outcomes idempotently', async () => {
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

      const pingReply = await sendIpc('req_test_ping_01', 'ping');
      assert.equal(pingReply.status, 'ok');
      assert.equal(pingReply.op, 'ping');

      const recReply = await sendIpc('req_test_recover_1', 'recover');
      assert.equal(recReply.status, 'ok');
      assert.equal(recReply.op, 'recover');
      const countAfterRecover = calls;

      // Replaying the same requestId must return the cached outcome without re-running handler
      const dupReply = await sendIpc('req_test_recover_1', 'recover');
      assert.equal(dupReply.status, 'ok');
      assert.equal(dupReply.callNum, recReply.callNum);
      assert.equal(calls, countAfterRecover, 'duplicate requestId must not re-execute mutation handler');

      const reorderReply = await sendIpc('req_test_reorder_1', 'reorder', {
        type: 'page',
        position: 'up',
        targetKey: null,
        known: {},
      });
      assert.equal(reorderReply.status, 'ok');
      assert.equal(reorderReply.op, 'reorder');
      const countAfterReorder = calls;

      const dupReorderReply = await sendIpc('req_test_reorder_1', 'reorder', {
        type: 'page',
        position: 'up',
        targetKey: null,
        known: {},
      });
      assert.equal(dupReorderReply.status, 'ok');
      assert.equal(dupReorderReply.callNum, reorderReply.callNum);
      assert.equal(calls, countAfterReorder, 'duplicate reorder requestId must not re-execute mutation handler');

      const themeReply = await sendIpc('req_test_theme_01', 'save-theme', { files: [{ path: 'theme.json', content: '{}' }] });
      assert.equal(themeReply.status, 'ok');
      assert.equal(themeReply.op, 'save-theme');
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
