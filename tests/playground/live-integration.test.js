import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, describe, it } from 'node:test';
import { parse as parseYaml } from 'yaml';
import { loadConfig } from '../../src/config/index.js';
import {
  computeBasePostId,
  startEditGateway,
  startPlaygroundSession,
} from '../../src/playground/index.js';

function createTempProject() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-live-test-'));

  writeFileSync(
    path.join(dir, 'gutendocs.json'),
    JSON.stringify(
      {
        version: 1,
        title: 'Live Integration Docs',
        wordpress: 'latest',
        postTypes: {
          guides: { type: 'guide', label: 'Guides', hierarchical: true },
        },
      },
      null,
      2,
    ),
    'utf8',
  );

  // Nested docs + custom post type + post
  mkdirSync(path.join(dir, 'docs', 'pages', 'getting-started'), { recursive: true });
  mkdirSync(path.join(dir, 'docs', 'posts'), { recursive: true });
  mkdirSync(path.join(dir, 'docs', 'guides'), { recursive: true });

  writeFileSync(
    path.join(dir, 'docs', 'pages', 'index.md'),
    `---\ntitle: Home\norder: 1\n---\n\n<!-- wp:html -->\n<div data-gutendocs-keep="yes">Welcome to Gutendocs.</div>\n<!-- /wp:html -->\n`,
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'getting-started', 'index.md'),
    `---\ntitle: Getting Started\norder: 2\n---\n\nStart here.\n`,
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'getting-started', 'install.md'),
    `---\ntitle: Install\norder: 10\n---\n\nRun npm install.\n`,
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'docs', 'posts', 'release-notes.md'),
    `---\ntitle: Release Notes\n---\n\nFirst release.\n`,
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'docs', 'guides', 'quickstart.md'),
    `---\ntitle: Quickstart Guide\n---\n\nFollow the guide.\n`,
    'utf8',
  );

  // Two third-party WordPress plugins testing:
  // 1) Dependency order (`child-plugin` requires `base-plugin`)
  // 2) Top-level plugin admin menu (`base-plugin`)
  // 3) Nested plugin submenu under hidden core parent Settings (`child-plugin` under `options-general.php`)
  mkdirSync(path.join(dir, 'plugins', 'base-plugin'), { recursive: true });
  writeFileSync(
    path.join(dir, 'plugins', 'base-plugin', 'base-plugin.php'),
    `<?php
/**
 * Plugin Name: Base Test Plugin
 * Version: 1.0.0
 */
defined( 'ABSPATH' ) || exit;
define( 'GD_BASE_PLUGIN_LOADED', true );
add_action( 'admin_menu', function () {
	add_menu_page(
		'Base Plugin Page',
		'Base Plugin Menu',
		'manage_options',
		'gd-base-plugin-page',
		function () { echo '<div class="wrap"><h1>Base Plugin Works</h1></div>'; },
		'dashicons-admin-generic',
		80
	);
} );
`,
    'utf8',
  );

  mkdirSync(path.join(dir, 'plugins', 'child-plugin'), { recursive: true });
  writeFileSync(
    path.join(dir, 'plugins', 'child-plugin', 'child-plugin.php'),
    `<?php
/**
 * Plugin Name: Child Nested Plugin
 * Requires Plugins: base-plugin
 * Version: 1.0.0
 */
defined( 'ABSPATH' ) || exit;
add_action( 'admin_menu', function () {
	add_options_page(
		'Nested Plugin Settings',
		'Nested Plugin Settings',
		'manage_options',
		'gd-nested-settings',
		function () { echo '<div class="wrap"><h1>Nested Plugin Settings Works</h1></div>'; }
	);
} );
`,
    'utf8',
  );

  return dir;
}

function collectCookieJar(existingJar, response) {
  const jar = new Map(existingJar);
  const setCookies = response.headers.getSetCookie?.() ?? [];
  for (const header of setCookies) {
    const firstPart = header.split(';')[0];
    const eq = firstPart.indexOf('=');
    if (eq > 0) {
      const name = firstPart.slice(0, eq).trim();
      const val = firstPart.slice(eq + 1).trim();
      jar.set(name, val);
    }
  }
  return jar;
}

function formatCookieHeader(jar) {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

async function authenticateSession(gateway, homePostId) {
  const origin = gateway.localOrigin;
  const { token } = gateway.issueLaunchUrl(origin);
  const loginRes = await fetch(`${origin}/_gutendocs/session`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: origin,
    },
    body: JSON.stringify({ token }),
  });
  assert.equal(loginRes.status, 200);
  const cookieJar = collectCookieJar(new Map(), loginRes);
  const editorRes = await fetch(`${origin}/wp-admin/post.php?post=${homePostId}&action=edit`, {
    redirect: 'manual',
    headers: { Cookie: formatCookieHeader(cookieJar) },
  });
  assert.equal(editorRes.status, 200);
  const editorHtml = await editorRes.text();
  const nonceMatch =
    editorHtml.match(/wpApiSettings\s*=\s*\{[^}]*"nonce"\s*:\s*"([a-f0-9]+)"/i) ||
    editorHtml.match(/createNonceMiddleware\(\s*"([a-f0-9]+)"\s*\)/i);
  assert.ok(nonceMatch, 'Expected WP REST nonce in block editor HTML');
  return { origin, cookieJar, restNonce: nonceMatch[1] };
}

describe('live Playground edit subprocess integration', { concurrency: false }, () => {
  let projectDir = null;
  let session = null;
  let gateway = null;
  let expectedHomeId = null;
  let expectedInstallId = null;
  let expectedGuideId = null;

  before(
    async () => {
      projectDir = createTempProject();
      const config = loadConfig(projectDir);
      session = await startPlaygroundSession({
        config,
        mode: 'edit',
        includeDrafts: true,
      });
      gateway = await startEditGateway({
        session,
        host: '127.0.0.1',
        port: 0,
      });
      expectedHomeId = computeBasePostId('page', 'index');
      expectedInstallId = computeBasePostId('page', 'getting-started/install');
      expectedGuideId = computeBasePostId('guide', 'quickstart');
    },
    { timeout: 120_000 },
  );

  after(
    async () => {
      if (gateway) await gateway.stop().catch(() => {});
      if (session) await session.stop().catch(() => {});
      if (projectDir) rmSync(projectDir, { recursive: true, force: true });
    },
    { timeout: 30_000 },
  );

  it(
    'bootstrap isolation, gateway auth/CSRF/replay security, wp-admin decluttering, plugin menus, posts permalink, and KSES preservation',
    { timeout: 120_000 },
    async () => {
      // 1. Verify bootstrap invariants & deterministic IDs
      assert.equal(session.importedCount, 5);
      assert.equal(session.theme, 'gutendocs');
      assert.deepEqual(session.plugins, ['base-plugin', 'child-plugin']);

      assert.equal(session.homePostId, expectedHomeId);
      assert.equal(session.keyToPostId['pages/index'], expectedHomeId);
      assert.equal(session.keyToPostId['pages/getting-started/install'], expectedInstallId);
      assert.equal(session.keyToPostId['guides/quickstart'], expectedGuideId);

      // 2. Verify private IPC exchange dir is NOT served over HTTP
      const directIpcRes = await fetch(`${session.playgroundOrigin}/gutendocs-ipc/bridge-config.json`);
      assert.equal(directIpcRes.status, 404);
      const directIpcBody = await directIpcRes.text();
      assert.doesNotMatch(directIpcBody, new RegExp(session.sessionId));
      assert.doesNotMatch(directIpcBody, new RegExp(session.loginSecret));

      // 3. Verify direct Playground internal login without secret is rejected (403)
      const noSecretLogin = await fetch(`${session.playgroundOrigin}/?gutendocs_internal_login=1`, {
        method: 'POST',
        redirect: 'manual',
      });
      assert.equal(noSecretLogin.status, 403);

      const origin = gateway.localOrigin;

      // 5. Unauthenticated request to gateway is rejected (401)
      const unauthRes = await fetch(`${origin}/wp-admin/`, { redirect: 'manual' });
      assert.equal(unauthRes.status, 401);

      // 6. Launch page renders with Cache-Control: no-store
      const launchPage = await fetch(`${origin}/_gutendocs/launch`, { redirect: 'manual' });
      assert.equal(launchPage.status, 200);
      assert.match(launchPage.headers.get('cache-control') || '', /no-store/);

      // 7. Issue single-use launch token & exchange over same-origin POST
      const { token } = gateway.issueLaunchUrl(origin);

      // Cross-origin POST must be rejected (403)
      const crossOriginRes = await fetch(`${origin}/_gutendocs/session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://evil.example',
        },
        body: JSON.stringify({ token }),
      });
      assert.equal(crossOriginRes.status, 403);

      // Valid same-origin POST exchanges token for HttpOnly SameSite gateway cookie + WP admin cookie
      const loginRes = await fetch(`${origin}/_gutendocs/session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: origin,
        },
        body: JSON.stringify({ token }),
      });
      assert.equal(loginRes.status, 200);
      const loginJson = await loginRes.json();
      assert.equal(loginJson.ok, true);
      assert.equal(loginJson.redirect, `/wp-admin/post.php?post=${expectedHomeId}&action=edit`);

      const setCookies = loginRes.headers.getSetCookie?.() ?? [];
      const gwCookieHeader = setCookies.find((c) => c.startsWith('gutendocs_gateway_session='));
      assert.ok(gwCookieHeader, 'gateway cookie must be set');
      assert.match(gwCookieHeader, /HttpOnly/i);
      assert.match(gwCookieHeader, /SameSite=Lax/i);
      assert.ok(
        setCookies.some((c) => c.startsWith('wordpress_logged_in_')),
        'native WordPress auth cookie must be set',
      );

      const cookieJar = collectCookieJar(new Map(), loginRes);

      // 8. Replaying the same launch token MUST fail (401)
      const replayRes = await fetch(`${origin}/_gutendocs/session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: origin,
        },
        body: JSON.stringify({ token }),
      });
      assert.equal(replayRes.status, 401);

      // 9. Second unauthenticated client MUST still be rejected (401)
      const secondClientRes = await fetch(`${origin}/wp-admin/post.php?post=${expectedHomeId}&action=edit`, {
        redirect: 'manual',
      });
      assert.equal(secondClientRes.status, 401);

      // 10. Authenticated browser loads the home document editor directly without wp-login redirect
      const editorRes = await fetch(`${origin}${loginJson.redirect}`, {
        redirect: 'manual',
        headers: { Cookie: formatCookieHeader(cookieJar) },
      });
      assert.equal(editorRes.status, 200);
      const editorHtml = await editorRes.text();
      assert.match(editorHtml, /gutendocsEditorState/);
      assert.match(editorHtml, /gutendocs-editor-sync/);

      // 11. Verify wp-admin decluttering + top-level & nested third-party plugin menus + ephemeral notice
      const pagesListRes = await fetch(`${origin}/wp-admin/edit.php?post_type=page`, {
        redirect: 'manual',
        headers: { Cookie: formatCookieHeader(cookieJar) },
      });
      assert.equal(pagesListRes.status, 200);
      const adminHtml = await pagesListRes.text();

      // Clutter removed
      assert.doesNotMatch(adminHtml, /id="menu-comments"/);
      assert.doesNotMatch(adminHtml, /id="menu-tools"/);
      assert.doesNotMatch(adminHtml, /id="menu-users"/);
      assert.doesNotMatch(adminHtml, /href="options-reading\.php"/);
      assert.doesNotMatch(adminHtml, /href="options-discussion\.php"/);
      assert.doesNotMatch(adminHtml, /href="options-permalink\.php"/);
      assert.doesNotMatch(adminHtml, /href="update-core\.php"/);

      // Core docs + plugin menus retained
      assert.match(adminHtml, /id="menu-pages"/);
      assert.match(adminHtml, /id="menu-posts"/);
      assert.match(adminHtml, /id="menu-posts-guide"/);
      assert.match(adminHtml, /id="menu-media"/);
      assert.match(adminHtml, /id="menu-appearance"/);
      assert.match(adminHtml, /Base Plugin Menu/);
      assert.match(adminHtml, /gd-base-plugin-page/);
      assert.match(adminHtml, /id="menu-settings"/, 'Settings parent must be retained because child-plugin attaches under it');
      assert.match(adminHtml, /Nested Plugin Settings/);
      assert.match(adminHtml, /gd-nested-settings/);
      assert.match(adminHtml, /gutendocs-ephemeral-notice/);

      // Verify nested plugin page actually loads cleanly
      const nestedPluginRes = await fetch(`${origin}/wp-admin/options-general.php?page=gd-nested-settings`, {
        redirect: 'manual',
        headers: { Cookie: formatCookieHeader(cookieJar) },
      });
      assert.equal(nestedPluginRes.status, 200);
      assert.match(await nestedPluginRes.text(), /Nested Plugin Settings Works/);

      // 11b. Verify canonical posts permalink (`/posts/release-notes/`) and KSES preservation on home page
      const postUrlRes = await fetch(`${origin}/posts/release-notes/`, {
        redirect: 'manual',
        headers: { Cookie: formatCookieHeader(cookieJar) },
      });
      assert.equal(postUrlRes.status, 200, 'posts must resolve at /posts/<slug>/');
      assert.match(await postUrlRes.text(), /First release\./);

      const homeFrontRes = await fetch(`${origin}/`, {
        redirect: 'manual',
        headers: { Cookie: formatCookieHeader(cookieJar) },
      });
      assert.equal(homeFrontRes.status, 200);
      assert.match(
        await homeFrontRes.text(),
        /data-gutendocs-keep="yes"/,
        'KSES must not strip valid custom HTML attributes during bootstrap import',
      );
    },
  );

  it(
    'IPC write-through REST save with exact v1 frontmatter keys, media upload staging, stale 409 conflict guard, and disk reload',
    { timeout: 120_000 },
    async () => {
      const { origin, cookieJar, restNonce } = await authenticateSession(gateway, expectedHomeId);

      // 12. Write-through update via WP REST API -> writes directly to docs/pages/index.md on disk
      //     and returns updated gutendocs.baseHash directly on the save response (zero post-save self-conflict!)
      const initialStatusRes = await fetch(`${origin}/wp-json/gutendocs/v1/status/${expectedHomeId}`, {
        headers: {
          Cookie: formatCookieHeader(cookieJar),
          'X-WP-Nonce': restNonce,
        },
      });
      assert.equal(initialStatusRes.status, 200);
      const initialStatus = await initialStatusRes.json();
      assert.equal(initialStatus.status, 'ok');
      const originalHash = initialStatus.currentHash;
      const homeGen = initialStatus.sourceGeneration;
      assert.match(originalHash, /^[a-f0-9]{64}$/);
      assert.match(homeGen || '', /^g[1-9][0-9]*$/);

      const updateRes = await fetch(`${origin}/wp-json/wp/v2/pages/${expectedHomeId}`, {
        method: 'POST',
        headers: {
          Cookie: formatCookieHeader(cookieJar),
          Origin: origin,
          'Content-Type': 'application/json',
          'X-WP-Nonce': restNonce,
          'X-Gutendocs-Key': 'pages/index',
          'X-Gutendocs-Source-Generation': homeGen,
          'X-Gutendocs-Base-Hash': originalHash,
        },
        body: JSON.stringify({
          title: 'Home Updated',
          content: '<!-- wp:paragraph -->\n<p>Updated from Gutenberg REST.</p>\n<!-- /wp:paragraph -->',
        }),
      });
      assert.equal(updateRes.status, 200);
      const updatedPostJson = await updateRes.json();
      const postSaveHash = updatedPostJson.gutendocs?.baseHash;
      assert.match(postSaveHash || '', /^[a-f0-9]{64}$/);
      assert.notEqual(postSaveHash, originalHash);
      assert.equal(updateRes.headers.get('x-gutendocs-base-hash'), postSaveHash);

      // Polling immediately after save with the hash returned by the save response MUST report 'ok' (no self-conflict)
      const afterSavePoll = await (
        await fetch(`${origin}/wp-json/gutendocs/v1/status/${expectedHomeId}`, {
          headers: {
            Cookie: formatCookieHeader(cookieJar),
            'X-WP-Nonce': restNonce,
            'X-Gutendocs-Base-Hash': postSaveHash,
          },
        })
      ).json();
      assert.equal(afterSavePoll.status, 'ok');

      const diskAfterUpdate = readFileSync(path.join(projectDir, 'docs', 'pages', 'index.md'), 'utf8');
      assert.match(diskAfterUpdate, /Home Updated/);
      assert.match(diskAfterUpdate, /Updated from Gutenberg REST\./);
      const fmMatch = diskAfterUpdate.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
      assert.ok(fmMatch, 'plain v1 save must preserve YAML frontmatter block');
      assert.deepEqual(
        Object.keys(parseYaml(fmMatch[1])),
        ['title', 'order'],
        'unmodified v1 project edit must preserve exact frontmatter keys without materializing v1.1 fields or omitted defaults',
      );

      // 12b. Media upload via WP REST API -> stages into docs/pages/assets/ and returns /wp-content/gutendocs-media/... source_url
      const tinyPng = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      );
      const mediaUploadRes = await fetch(`${origin}/wp-json/wp/v2/media?post=${expectedHomeId}`, {
        method: 'POST',
        headers: {
          Cookie: formatCookieHeader(cookieJar),
          Origin: origin,
          'X-WP-Nonce': restNonce,
          'Content-Type': 'image/png',
          'Content-Disposition': 'attachment; filename="pixel.png"',
        },
        body: tinyPng,
      });
      assert.equal(mediaUploadRes.status, 201);
      const mediaJson = await mediaUploadRes.json();
      assert.match(
        mediaJson.source_url,
        /\/wp-content\/gutendocs-media\/pages\/assets\/pixel\.png$/,
        `Expected staged media source_url, got: ${mediaJson.source_url}`,
      );
      assert.equal(existsSync(path.join(projectDir, 'docs', 'pages', 'assets', 'pixel.png')), true);
      const fetchedMediaRes = await fetch(mediaJson.source_url, {
        headers: { Cookie: formatCookieHeader(cookieJar) },
      });
      assert.equal(fetchedMediaRes.status, 200);
      assert.deepEqual(Buffer.from(await fetchedMediaRes.arrayBuffer()), tinyPng);

      // 13. Conflict guard: external edit on disk -> stale save returns HTTP 409 without overwriting disk
      const externalDiskContent = `---\ntitle: External Edit\norder: 1\n---\n\nEdited by git or coding agent.\n`;
      writeFileSync(path.join(projectDir, 'docs', 'pages', 'index.md'), externalDiskContent, 'utf8');

      const conflictSaveRes = await fetch(`${origin}/wp-json/wp/v2/pages/${expectedHomeId}`, {
        method: 'POST',
        headers: {
          Cookie: formatCookieHeader(cookieJar),
          Origin: origin,
          'Content-Type': 'application/json',
          'X-WP-Nonce': restNonce,
          'X-Gutendocs-Key': 'pages/index',
          'X-Gutendocs-Source-Generation': homeGen,
          'X-Gutendocs-Base-Hash': originalHash, // stale hash!
        },
        body: JSON.stringify({
          title: 'Stale Tab Overwrite Attempt',
          content: '<!-- wp:paragraph -->\n<p>Must NOT overwrite external edit.</p>\n<!-- /wp:paragraph -->',
        }),
      });
      assert.equal(conflictSaveRes.status, 409);
      const conflictJson = await conflictSaveRes.json();
      assert.equal(conflictJson.code, 'gutendocs_disk_conflict');
      assert.ok(conflictJson.data?.gutendocs?.currentHash);

      // Confirm disk file was NOT overwritten
      assert.equal(
        readFileSync(path.join(projectDir, 'docs', 'pages', 'index.md'), 'utf8'),
        externalDiskContent,
      );

      // 14. Reload from disk via /gutendocs/v1/reload/{id}
      const reloadRes = await fetch(`${origin}/wp-json/gutendocs/v1/reload/${expectedHomeId}`, {
        method: 'POST',
        headers: {
          Cookie: formatCookieHeader(cookieJar),
          Origin: origin,
          'X-WP-Nonce': restNonce,
        },
      });
      assert.equal(reloadRes.status, 200);
      const reloadJson = await reloadRes.json();
      assert.equal(reloadJson.title, 'External Edit');
      assert.equal(reloadJson.baseHash, conflictJson.data.gutendocs.currentHash);
    },
  );

  it(
    'impact-checked rename with alias, REST page creation, collision rollback, stale delete 409 veto, and recoverable delete',
    { timeout: 120_000 },
    async () => {
      const { origin, cookieJar, restNonce } = await authenticateSession(gateway, expectedHomeId);

      // 15. Sibling rename on slug change (`getting-started/install` -> `getting-started/setup`)
      //     requires confirmed impact snapshotDigest via POST /gutendocs/v1/impact/{id} + gutendocs_move
      const installStatusRes = await fetch(`${origin}/wp-json/gutendocs/v1/status/${expectedInstallId}`, {
        headers: {
          Cookie: formatCookieHeader(cookieJar),
          'X-WP-Nonce': restNonce,
        },
      });
      const installStatus = await installStatusRes.json();

      // Unconfirmed rename (without gutendocs_move) must return 409 IMPACT_STALE with fresh report
      const unconfirmedRenameRes = await fetch(`${origin}/wp-json/wp/v2/pages/${expectedInstallId}`, {
        method: 'POST',
        headers: {
          Cookie: formatCookieHeader(cookieJar),
          Origin: origin,
          'Content-Type': 'application/json',
          'X-WP-Nonce': restNonce,
          'X-Gutendocs-Key': 'pages/getting-started/install',
          'X-Gutendocs-Source-Generation': installStatus.sourceGeneration,
          'X-Gutendocs-Base-Hash': installStatus.currentHash,
        },
        body: JSON.stringify({
          slug: 'setup',
          title: 'Setup Guide',
        }),
      });
      assert.equal(unconfirmedRenameRes.status, 409);
      const staleJson = await unconfirmedRenameRes.json();
      assert.equal(staleJson.data?.gutendocs?.code, 'IMPACT_STALE');
      assert.ok(staleJson.data?.gutendocs?.report?.snapshotDigest);

      const impactRes = await fetch(`${origin}/wp-json/gutendocs/v1/impact/${expectedInstallId}`, {
        method: 'POST',
        headers: {
          Cookie: formatCookieHeader(cookieJar),
          Origin: origin,
          'Content-Type': 'application/json',
          'X-WP-Nonce': restNonce,
          'X-Gutendocs-Base-Hash': installStatus.currentHash,
        },
        body: JSON.stringify({
          proposedKey: 'pages/getting-started/setup',
          baseHash: installStatus.currentHash,
        }),
      });
      assert.equal(impactRes.status, 200);
      const impactJson = await impactRes.json();
      assert.equal(impactJson.status, 'ok');
      assert.equal(impactJson.report.oldRoute, '/getting-started/install/');
      assert.equal(impactJson.report.proposedRoute, '/getting-started/setup/');

      const renameRes = await fetch(`${origin}/wp-json/wp/v2/pages/${expectedInstallId}`, {
        method: 'POST',
        headers: {
          Cookie: formatCookieHeader(cookieJar),
          Origin: origin,
          'Content-Type': 'application/json',
          'X-WP-Nonce': restNonce,
          'X-Gutendocs-Key': 'pages/getting-started/install',
          'X-Gutendocs-Source-Generation': installStatus.sourceGeneration,
          'X-Gutendocs-Base-Hash': installStatus.currentHash,
        },
        body: JSON.stringify({
          slug: 'setup',
          title: 'Setup Guide',
          gutendocs_move: {
            proposedKey: 'pages/getting-started/setup',
            snapshotDigest: impactJson.report.snapshotDigest,
            keepOldUrlAsAlias: true,
          },
        }),
      });
      assert.equal(renameRes.status, 200);
      const renamedJson = await renameRes.json();
      assert.equal(renamedJson.gutendocs?.key, 'pages/getting-started/setup');
      assert.deepEqual(renamedJson.gutendocs?.aliases, ['/getting-started/install/']);
      assert.equal(existsSync(path.join(projectDir, 'docs', 'pages', 'getting-started', 'install.md')), false);
      assert.equal(existsSync(path.join(projectDir, 'docs', 'pages', 'getting-started', 'setup.md')), true);
      const setupDiskContent = readFileSync(
        path.join(projectDir, 'docs', 'pages', 'getting-started', 'setup.md'),
        'utf8',
      );
      assert.match(setupDiskContent, /Setup Guide/);
      assert.match(setupDiskContent, /\/getting-started\/install\//);

      // 16. Create a new page via WP REST API -> writes a brand new Markdown file on disk
      const createRes = await fetch(`${origin}/wp-json/wp/v2/pages`, {
        method: 'POST',
        headers: {
          Cookie: formatCookieHeader(cookieJar),
          Origin: origin,
          'Content-Type': 'application/json',
          'X-WP-Nonce': restNonce,
        },
        body: JSON.stringify({
          title: 'Fresh Page',
          slug: 'fresh-page',
          status: 'publish',
          content: '<!-- wp:paragraph -->\n<p>Created inside Gutenberg.</p>\n<!-- /wp:paragraph -->',
        }),
      });
      assert.equal(createRes.status, 201);
      const createdPage = await createRes.json();
      assert.equal(createdPage.gutendocs?.key, 'pages/fresh-page');
      assert.match(createdPage.gutendocs?.baseHash || '', /^[a-f0-9]{64}$/);
      assert.equal(existsSync(path.join(projectDir, 'docs', 'pages', 'fresh-page.md')), true);
      assert.match(
        readFileSync(path.join(projectDir, 'docs', 'pages', 'fresh-page.md'), 'utf8'),
        /Created inside Gutenberg\./,
      );

      // 17. Rename collision rollback: renaming `fresh-page` to occupied `index` fails with 409 AND rolls back SQLite
      const badRenameRes = await fetch(`${origin}/wp-json/wp/v2/pages/${createdPage.id}`, {
        method: 'POST',
        headers: {
          Cookie: formatCookieHeader(cookieJar),
          Origin: origin,
          'Content-Type': 'application/json',
          'X-WP-Nonce': restNonce,
          'X-Gutendocs-Key': createdPage.gutendocs.key,
          'X-Gutendocs-Source-Generation': createdPage.gutendocs.sourceGeneration,
          'X-Gutendocs-Base-Hash': createdPage.gutendocs.baseHash,
        },
        body: JSON.stringify({ slug: 'index', title: 'Should Roll Back' }),
      });
      assert.equal(badRenameRes.status, 409);
      // Confirm SQLite rolled back to original title/slug
      const afterRollback = await (
        await fetch(`${origin}/wp-json/wp/v2/pages/${createdPage.id}`, {
          headers: { Cookie: formatCookieHeader(cookieJar), 'X-WP-Nonce': restNonce },
        })
      ).json();
      assert.equal(afterRollback.slug, 'fresh-page');
      assert.equal(afterRollback.title.rendered, 'Fresh Page');

      // 17b. Failed delete veto: DELETE with stale X-Gutendocs-Base-Hash returns 409 AND preserves both SQLite and disk
      const staleDeleteRes = await fetch(`${origin}/wp-json/wp/v2/pages/${createdPage.id}`, {
        method: 'DELETE',
        headers: {
          Cookie: formatCookieHeader(cookieJar),
          Origin: origin,
          'X-WP-Nonce': restNonce,
          'X-Gutendocs-Base-Hash': '0'.repeat(64),
        },
      });
      assert.equal(staleDeleteRes.status, 409);
      assert.equal(existsSync(path.join(projectDir, 'docs', 'pages', 'fresh-page.md')), true);
      const stillExistsInWp = await fetch(`${origin}/wp-json/wp/v2/pages/${createdPage.id}`, {
        headers: { Cookie: formatCookieHeader(cookieJar), 'X-WP-Nonce': restNonce },
      });
      assert.equal(stillExistsInWp.status, 200);

      // 18. Delete via REST API -> removes file on disk AND saves recoverable copy under .gutendocs/recovery/
      const deleteRes = await fetch(`${origin}/wp-json/wp/v2/pages/${expectedInstallId}`, {
        method: 'DELETE',
        headers: {
          Cookie: formatCookieHeader(cookieJar),
          Origin: origin,
          'X-WP-Nonce': restNonce,
        },
      });
      assert.equal(deleteRes.status, 200);
      assert.equal(existsSync(path.join(projectDir, 'docs', 'pages', 'getting-started', 'setup.md')), false);
      const recoveryFiles = readdirSync(path.join(projectDir, '.gutendocs', 'recovery'));
      assert.ok(
        recoveryFiles.some((f) => f.includes('setup') && f.endsWith('.md')),
        'Expected recoverable deleted copy in .gutendocs/recovery/',
      );
    },
  );
});

test('live Playground build mode disables internal login, respects custom paths overrides, and excludes drafts by default', { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-build-mode-'));
  let session = null;

  try {
    writeFileSync(
      path.join(dir, 'gutendocs.json'),
      JSON.stringify(
        {
          version: 1,
          title: 'Custom Path Build',
          paths: {
            docs: 'content/manual',
            plugins: 'wp/plugins',
            themes: 'wp/themes',
            blocks: 'ext/blocks',
            output: 'build/site',
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    mkdirSync(path.join(dir, 'content', 'manual', 'pages'), { recursive: true });
    writeFileSync(
      path.join(dir, 'content', 'manual', 'pages', 'index.md'),
      '---\ntitle: Custom Home\nstatus: publish\n---\n\nPublished content.\n',
    );
    writeFileSync(
      path.join(dir, 'content', 'manual', 'pages', 'wip.md'),
      '---\ntitle: Work In Progress\nstatus: draft\n---\n\nDraft content.\n',
    );

    const config = loadConfig(dir);
    session = await startPlaygroundSession({
      config,
      mode: 'build',
      includeDrafts: false,
    });

    assert.equal(session.importedCount, 1, 'build mode without --include-drafts must exclude draft documents');
    assert.equal(session.loginSecret, null, 'build mode must not issue a login secret');

    // Internal login route MUST return 403 in build mode
    const buildLoginRes = await fetch(`${session.playgroundOrigin}/?gutendocs_internal_login=1`, {
      method: 'POST',
      redirect: 'manual',
    });
    assert.equal(buildLoginRes.status, 403);

    // Anonymous frontend GET renders the home page cleanly
    const homeRes = await fetch(`${session.playgroundOrigin}/`, { redirect: 'manual' });
    assert.equal(homeRes.status, 200);
    const homeHtml = await homeRes.text();
    assert.match(homeHtml, /Published content\./);
  } finally {
    if (session) await session.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('live Playground startup detects CPT conflicts registered by active third-party plugins', { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-cpt-conflict-'));
  try {
    writeFileSync(
      path.join(dir, 'gutendocs.json'),
      JSON.stringify(
        {
          version: 1,
          title: 'CPT Conflict Test',
          postTypes: {
            guides: { type: 'guide', label: 'Guides', hierarchical: false },
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
    writeFileSync(path.join(dir, 'docs', 'pages', 'index.md'), '---\ntitle: Home\n---\n\nHi\n');
    mkdirSync(path.join(dir, 'plugins', 'clashing-cpt'), { recursive: true });
    writeFileSync(
      path.join(dir, 'plugins', 'clashing-cpt', 'clashing-cpt.php'),
      `<?php
/*
 * Plugin Name: Clashing CPT Plugin
 */
defined( 'ABSPATH' ) || exit;
add_action( 'init', function () {
	register_post_type( 'guide', array( 'label' => 'Plugin Guides', 'public' => true ) );
} );
`,
      'utf8',
    );

    const config = loadConfig(dir);
    await assert.rejects(
      () => startPlaygroundSession({ config, mode: 'build', includeDrafts: false }),
      (err) => err.stage === 'postTypes' && /guide/.test(err.message),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
