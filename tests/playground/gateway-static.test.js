import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startEditGateway } from '../../src/playground/index.js';
import { registerStockThemeAssetRoots } from '../../src/playground/runner.js';

function createFixtureRoots(rootDir) {
  const coreWpRoot = path.join(rootDir, 'wordpress');
  const bridgeAssetsDir = path.join(rootDir, 'stage', 'bridge-assets');
  const blocksDir = path.join(rootDir, 'stage', 'blocks');
  const mediaDir = path.join(rootDir, 'stage', 'media');
  const projectThemeDir = path.join(rootDir, 'stage', 'themes', 'gutendocs');
  const projectOverrideThemeDir = path.join(rootDir, 'stage', 'themes', 'ipsum');
  const projectPluginDir = path.join(rootDir, 'stage', 'plugins', 'demo-plugin');
  const outsideDir = path.join(rootDir, 'outside');

  mkdirSync(path.join(coreWpRoot, 'wp-includes', 'js'), { recursive: true });
  mkdirSync(path.join(coreWpRoot, 'wp-admin', 'css'), { recursive: true });
  mkdirSync(path.join(coreWpRoot, 'wp-content', 'themes', 'ipsum'), { recursive: true });
  mkdirSync(path.join(coreWpRoot, 'wp-content', 'themes', 'twentytwentyfive'), { recursive: true });
  mkdirSync(bridgeAssetsDir, { recursive: true });
  mkdirSync(path.join(blocksDir, 'callout'), { recursive: true });
  mkdirSync(path.join(mediaDir, 'pages', 'assets'), { recursive: true });
  mkdirSync(projectThemeDir, { recursive: true });
  mkdirSync(projectOverrideThemeDir, { recursive: true });
  mkdirSync(projectPluginDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  writeFileSync(path.join(coreWpRoot, 'wp-includes', 'js', 'editor.min.js'), '/* core editor js v1 */');
  writeFileSync(path.join(coreWpRoot, 'wp-includes', 'js', 'editor.min.js.map'), '{"version":3}');
  writeFileSync(path.join(coreWpRoot, 'wp-includes', 'js', '.hidden.js'), '/* hidden */');
  writeFileSync(path.join(coreWpRoot, 'wp-admin', 'css', 'edit.min.css'), 'body{color:#111}');
  writeFileSync(path.join(coreWpRoot, 'wp-admin', 'post.php'), '<?php echo "php";');
  // Stock files under coreWpRoot/wp-content/themes/ that MUST NEVER be served via shadowed fallback
  writeFileSync(
    path.join(coreWpRoot, 'wp-content', 'themes', 'ipsum', 'only-in-stock.css'),
    '/* shadowed stock ipsum css */',
  );
  writeFileSync(
    path.join(coreWpRoot, 'wp-content', 'themes', 'twentytwentyfive', 'style.css'),
    '/* unregistered stock theme css */',
  );

  writeFileSync(path.join(bridgeAssetsDir, 'sync.js'), '/* bridge sync asset */');
  writeFileSync(path.join(blocksDir, 'callout', 'editor.js'), '/* callout block */');
  writeFileSync(path.join(mediaDir, 'pages', 'assets', 'hero.png'), Buffer.from('fake-png-v1'));
  writeFileSync(
    path.join(mediaDir, 'pages', 'assets', 'diagram.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
  );
  writeFileSync(path.join(projectThemeDir, 'style.css'), '/* gutendocs theme css */');
  writeFileSync(path.join(projectThemeDir, 'theme.json'), '{"version":3}');
  writeFileSync(path.join(projectOverrideThemeDir, 'style.css'), '/* project ipsum override */');
  writeFileSync(path.join(projectPluginDir, 'plugin.js'), '/* demo plugin js */');

  // Symlink escape targets (file symlink + directory symlink)
  writeFileSync(path.join(outsideDir, 'secret.js'), '/* OUTSIDE SECRET */');
  symlinkSync(
    path.join(outsideDir, 'secret.js'),
    path.join(coreWpRoot, 'wp-includes', 'js', 'linked.js'),
  );
  symlinkSync(outsideDir, path.join(coreWpRoot, 'wp-includes', 'linked-dir'));

  return {
    coreWpRoot,
    bridgeAssetsDir,
    blocksDir,
    mediaDir,
    projectThemeDir,
    projectOverrideThemeDir,
    projectPluginDir,
    assetRoots: {
      coreWpRoot,
      bridgeAssetsDir,
      blocksDir,
      mediaDir,
      themes: {
        gutendocs: projectThemeDir,
        ipsum: projectOverrideThemeDir,
      },
      plugins: {
        'demo-plugin': projectPluginDir,
      },
    },
  };
}

async function rawHttpGet(port, rawPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: rawPath,
        headers: { Host: `127.0.0.1:${port}`, ...headers },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test('startEditGateway direct static asset serving enforces auth, security boundaries, session ETags, media no-store, and live edit freshness', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gd37-gw-static-'));
  const upstreamHits = [];

  const mockUpstream = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.searchParams.get('gutendocs_internal_login') === '1') {
      res.setHeader('Set-Cookie', 'wordpress_logged_in_test=abc; Path=/; HttpOnly');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, editUrl: '/wp-admin/post.php?post=100001&action=edit' }));
      return;
    }
    upstreamHits.push({ method: req.method, path: url.pathname, range: req.headers.range ?? null });
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`proxied:${url.pathname}`);
  });

  await new Promise((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = mockUpstream.address().port;
  const fixture = createFixtureRoots(dir);

  const createGateway = () =>
    startEditGateway({
      session: {
        mode: 'edit',
        loginSecret: 'login-sec-static',
        proxySecret: 'proxy-sec-static',
        playgroundPort: upstreamPort,
        playgroundOrigin: `http://127.0.0.1:${upstreamPort}`,
        homePostId: 100001,
        assetRoots: fixture.assetRoots,
      },
      host: '127.0.0.1',
      port: 0,
    });

  const gateway1 = await createGateway();
  let gateway2 = null;

  try {
    // 1. Unauthenticated request to a valid static asset MUST fail with 401 (never bypass cookie auth)
    const unauth = await fetch(`${gateway1.localOrigin}/wp-includes/js/editor.min.js`);
    assert.equal(unauth.status, 401);

    // Exchange launch token for authenticated gateway cookie
    const authenticate = async (gw) => {
      const { token } = gw.issueLaunchUrl();
      const res = await fetch(`${gw.localOrigin}/_gutendocs/session`, {
        method: 'POST',
        headers: { Origin: gw.localOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      assert.equal(res.status, 200);
      return (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
    };
    const cookie1 = await authenticate(gateway1);

    // 2. Direct static serving works across all registered prefixes WITHOUT hitting upstream Playground
    const directCases = [
      ['/wp-includes/js/editor.min.js?ver=7.2', 'application/javascript', '/* core editor js v1 */'],
      ['/wp-admin/css/edit.min.css', 'text/css', 'body{color:#111}'],
      ['/wp-content/mu-plugins/gutendocs-bridge/assets/sync.js', 'application/javascript', '/* bridge sync asset */'],
      ['/wp-content/mu-plugins/gutendocs-blocks/callout/editor.js', 'application/javascript', '/* callout block */'],
      ['/wp-content/themes/gutendocs/style.css', 'text/css', '/* gutendocs theme css */'],
      ['/wp-content/themes/ipsum/style.css', 'text/css', '/* project ipsum override */'],
      ['/wp-content/plugins/demo-plugin/plugin.js', 'application/javascript', '/* demo plugin js */'],
    ];
    for (const [reqPath, expectedMime, expectedBody] of directCases) {
      const res = await fetch(`${gateway1.localOrigin}${reqPath}`, {
        headers: { Cookie: cookie1 },
      });
      assert.equal(res.status, 200, `Expected 200 for ${reqPath}`);
      assert.ok(res.headers.get('content-type').startsWith(expectedMime));
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('cache-control'), 'private, no-cache');
      assert.equal(res.headers.get('vary'), 'Cookie');
      assert.ok(res.headers.get('etag'), `Expected session-scoped ETag for ${reqPath}`);
      assert.equal(await res.text(), expectedBody);
    }
    assert.equal(upstreamHits.length, 0, 'Direct static hits must not proxy to Playground');

    // 3. Authenticated HEAD returns 200 + Content-Length without body
    const headRes = await fetch(`${gateway1.localOrigin}/wp-includes/js/editor.min.js`, {
      method: 'HEAD',
      headers: { Cookie: cookie1 },
    });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('content-length'), String('/* core editor js v1 */'.length));
    assert.equal(await headRes.text(), '');

    // 4. Session-scoped ETag returns 304 on matching If-None-Match in same session,
    //    NEVER matches across a new gateway session, and changes immediately on live file edit
    const firstGet = await fetch(`${gateway1.localOrigin}/wp-includes/js/editor.min.js`, {
      headers: { Cookie: cookie1 },
    });
    const etag1 = firstGet.headers.get('etag');
    const cond304 = await fetch(`${gateway1.localOrigin}/wp-includes/js/editor.min.js`, {
      headers: { Cookie: cookie1, 'If-None-Match': etag1 },
    });
    assert.equal(cond304.status, 304);

    // Live file edit changes mtime/size -> same ETag must return 200 with fresh content
    writeFileSync(
      path.join(fixture.coreWpRoot, 'wp-includes', 'js', 'editor.min.js'),
      '/* core editor js v2 updated */',
    );
    const afterEdit = await fetch(`${gateway1.localOrigin}/wp-includes/js/editor.min.js`, {
      headers: { Cookie: cookie1, 'If-None-Match': etag1 },
    });
    assert.equal(afterEdit.status, 200);
    assert.equal(await afterEdit.text(), '/* core editor js v2 updated */');
    const etagAfterEdit = afterEdit.headers.get('etag');
    assert.notEqual(etagAfterEdit, etag1);

    // Fresh gateway session generates a fresh salt -> old session ETag MUST NOT return 304
    gateway2 = await createGateway();
    const cookie2 = await authenticate(gateway2);
    const crossSession = await fetch(`${gateway2.localOrigin}/wp-includes/js/editor.min.js`, {
      headers: { Cookie: cookie2, 'If-None-Match': etagAfterEdit },
    });
    assert.equal(crossSession.status, 200, 'ETag from previous gateway session must never match a new session');

    // 5. Media under /wp-content/gutendocs-media/ uses Cache-Control: no-store (no ETag),
    //    sandboxes SVG, and reflects live edits immediately
    const mediaRes1 = await fetch(`${gateway1.localOrigin}/wp-content/gutendocs-media/pages/assets/hero.png`, {
      headers: { Cookie: cookie1 },
    });
    assert.equal(mediaRes1.status, 200);
    assert.equal(mediaRes1.headers.get('cache-control'), 'no-store');
    assert.equal(mediaRes1.headers.get('etag'), null);
    assert.equal(await mediaRes1.text(), 'fake-png-v1');

    writeFileSync(path.join(fixture.mediaDir, 'pages', 'assets', 'hero.png'), Buffer.from('fake-png-v2'));
    const mediaRes2 = await fetch(`${gateway1.localOrigin}/wp-content/gutendocs-media/pages/assets/hero.png`, {
      headers: { Cookie: cookie1 },
    });
    assert.equal(mediaRes2.status, 200);
    assert.equal(await mediaRes2.text(), 'fake-png-v2');

    const mediaSvg = await fetch(`${gateway1.localOrigin}/wp-content/gutendocs-media/pages/assets/diagram.svg`, {
      headers: { Cookie: cookie1 },
    });
    assert.equal(mediaSvg.status, 200);
    assert.equal(mediaSvg.headers.get('content-security-policy'), 'sandbox');

    // 6. Strict fail-closed 403 on traversal, encoded separators/dots, dotfiles, symlinks, and PHP PATH_INFO
    const forbiddenRawPaths = [
      '/wp-includes/js/../js/editor.min.js',
      '/wp-includes/js/%2e%2e/js/editor.min.js',
      '/wp-includes/js/%2e/editor.min.js',
      '/wp-includes/js/foo%2fbar.js',
      '/wp-includes/js/foo%5cbar.js',
      '/wp-includes/js/foo%00.js',
      '/wp-includes/js/%ZZbad.js',
      '/wp-includes/js/.hidden.js',
      '/wp-includes/js/linked.js',
      '/wp-includes/linked-dir/secret.js',
      '/wp-admin/post.php/injected.css',
      '/wp-content/mu-plugins/gutendocs-bridge/health-probe.php',
      '/wp-content/mu-plugins/gutendocs-bridge/health-probe.php/foo.js',
    ];
    for (const rawPath of forbiddenRawPaths) {
      const r = await rawHttpGet(gateway1.port, rawPath, { Cookie: cookie1 });
      assert.equal(r.status, 403, `Expected 403 for unsafe path "${rawPath}", got ${r.status}`);
    }

    // 7. Non-static extensions (.php, .map, .json), Range requests, missing files, and shadowed/unregistered
    //    stock theme files MUST proxy upstream (NEVER fall back to coreWpRoot/wp-content/themes/)
    const proxiedCases = [
      ['/wp-admin/post.php?post=100001&action=edit', {}],
      ['/wp-includes/js/editor.min.js.map', {}],
      ['/wp-content/themes/gutendocs/theme.json', {}],
      ['/wp-includes/js/editor.min.js', { Range: 'bytes=0-10' }],
      ['/wp-includes/js/missing.js', {}],
      ['/wp-content/themes/ipsum/only-in-stock.css', {}],
      ['/wp-content/themes/twentytwentyfive/style.css', {}],
    ];
    for (const [reqPath, extraHeaders] of proxiedCases) {
      const r = await fetch(`${gateway1.localOrigin}${reqPath}`, {
        headers: { Cookie: cookie1, ...extraHeaders },
      });
      assert.equal(r.status, 200, `Expected upstream proxy 200 for ${reqPath}`);
      const text = await r.text();
      assert.ok(text.startsWith('proxied:'), `Expected ${reqPath} to proxy upstream, got "${text}"`);
    }
    assert.equal(upstreamHits.length, proxiedCases.length);

    // 8. Verify gateway.getStats() accurately records direct offload vs proxied counts
    const gwStats = gateway1.getStats();
    assert.ok(gwStats.directStaticHits >= 12, `Expected >=12 direct static hits, got ${gwStats.directStaticHits}`);
    assert.equal(gwStats.directStatic304, 1);
    assert.ok(gwStats.directStaticBytes > 0);
    assert.equal(gwStats.proxiedRequests, proxiedCases.length);
    assert.ok(gwStats.proxiedBytes > 0);
  } finally {
    await gateway1.stop();
    if (gateway2) await gateway2.stop();
    await new Promise((resolve) => mockUpstream.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('startEditGateway serves registered active stock theme and child-theme stock parent assets cleanly while keeping inactive stock themes and shadowed project themes isolated', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gd34-gw-stock-theme-'));
  const upstreamHits = [];

  const mockUpstream = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.searchParams.get('gutendocs_internal_login') === '1') {
      res.setHeader('Set-Cookie', 'wordpress_logged_in_test=abc; Path=/; HttpOnly');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, editUrl: '/wp-admin/post.php?post=100001&action=edit' }));
      return;
    }
    upstreamHits.push(url.pathname);
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`proxied:${url.pathname}`);
  });

  await new Promise((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = mockUpstream.address().port;

  const coreWpRoot = path.join(dir, 'wordpress');
  const childThemeDir = path.join(dir, 'stage', 'themes', 'my-child');
  const outsideDir = path.join(dir, 'outside');
  mkdirSync(path.join(coreWpRoot, 'wp-content', 'themes', 'twentytwentyfive', 'assets'), { recursive: true });
  mkdirSync(path.join(coreWpRoot, 'wp-content', 'themes', 'twentytwentyfour'), { recursive: true });
  mkdirSync(childThemeDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  writeFileSync(
    path.join(coreWpRoot, 'wp-content', 'themes', 'twentytwentyfive', 'style.css'),
    '/* stock twentytwentyfive parent */',
  );
  writeFileSync(
    path.join(coreWpRoot, 'wp-content', 'themes', 'twentytwentyfive', 'assets', 'font.woff2'),
    'FAKE-WOFF2',
  );
  writeFileSync(path.join(outsideDir, 'secret.css'), '/* OUTSIDE SECRET */');
  symlinkSync(
    path.join(outsideDir, 'secret.css'),
    path.join(coreWpRoot, 'wp-content', 'themes', 'twentytwentyfive', 'escaped-file.css'),
  );
  symlinkSync(
    outsideDir,
    path.join(coreWpRoot, 'wp-content', 'themes', 'twentytwentyfive', 'escaped-dir'),
  );
  writeFileSync(
    path.join(coreWpRoot, 'wp-content', 'themes', 'twentytwentyfour', 'style.css'),
    '/* inactive stock twentytwentyfour */',
  );
  writeFileSync(path.join(childThemeDir, 'style.css'), '/* child theme css */');

  const assetRoots = {
    coreWpRoot,
    bridgeAssetsDir: null,
    blocksDir: null,
    mediaDir: null,
    themes: Object.assign(Object.create(null), {
      'my-child': childThemeDir,
    }),
    plugins: Object.create(null),
  };
  registerStockThemeAssetRoots(assetRoots, ['my-child', 'twentytwentyfive']);

  const gateway = await startEditGateway({
    session: {
      mode: 'edit',
      loginSecret: 'login-sec-stock',
      proxySecret: 'proxy-sec-stock',
      playgroundPort: upstreamPort,
      playgroundOrigin: `http://127.0.0.1:${upstreamPort}`,
      homePostId: 100001,
      assetRoots,
    },
    host: '127.0.0.1',
    port: 0,
  });

  try {
    // Unauthenticated request to a registered stock theme asset MUST fail with 401
    const unauthStock = await fetch(`${gateway.localOrigin}/wp-content/themes/twentytwentyfive/style.css`);
    assert.equal(unauthStock.status, 401);

    const { token } = gateway.issueLaunchUrl();
    const loginRes = await fetch(`${gateway.localOrigin}/_gutendocs/session`, {
      method: 'POST',
      headers: { Origin: gateway.localOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = (loginRes.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');

    // Child theme asset + active stock parent theme assets serve directly with 200 (zero upstream hits)
    const childCss = await fetch(`${gateway.localOrigin}/wp-content/themes/my-child/style.css`, {
      headers: { Cookie: cookie },
    });
    assert.equal(childCss.status, 200);
    assert.equal(await childCss.text(), '/* child theme css */');

    const parentCss = await fetch(`${gateway.localOrigin}/wp-content/themes/twentytwentyfive/style.css`, {
      headers: { Cookie: cookie },
    });
    assert.equal(parentCss.status, 200);
    assert.equal(await parentCss.text(), '/* stock twentytwentyfive parent */');

    const parentFont = await fetch(`${gateway.localOrigin}/wp-content/themes/twentytwentyfive/assets/font.woff2`, {
      headers: { Cookie: cookie },
    });
    assert.equal(parentFont.status, 200);
    assert.equal(parentFont.headers.get('content-type'), 'font/woff2');
    assert.equal(await parentFont.text(), 'FAKE-WOFF2');
    assert.equal(upstreamHits.length, 0);

    // Traversal and symlinks escaping registered stock theme root are blocked with 403 and never served
    for (const unsafePath of [
      '/wp-content/themes/twentytwentyfive/../twentytwentyfour/style.css',
      '/wp-content/themes/twentytwentyfive/escaped-file.css',
      '/wp-content/themes/twentytwentyfive/escaped-dir/secret.css',
    ]) {
      const blocked = await rawHttpGet(gateway.port, unsafePath, { Cookie: cookie });
      assert.equal(blocked.status, 403, `Expected 403 for unsafe stock theme path ${unsafePath}`);
      assert.doesNotMatch(blocked.body, /OUTSIDE SECRET/);
    }

    // Inactive unregistered stock theme proxies cleanly instead of serving directly from coreWpRoot
    const inactive = await fetch(`${gateway.localOrigin}/wp-content/themes/twentytwentyfour/style.css`, {
      headers: { Cookie: cookie },
    });
    assert.equal(inactive.status, 200);
    assert.equal(await inactive.text(), 'proxied:/wp-content/themes/twentytwentyfour/style.css');
    assert.deepEqual(upstreamHits, ['/wp-content/themes/twentytwentyfour/style.css']);
  } finally {
    await gateway.stop();
    await new Promise((resolve) => mockUpstream.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
