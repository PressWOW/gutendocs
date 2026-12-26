import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runEditCommand } from '../../src/cli/commands/edit.js';
import { loadConfig } from '../../src/config/index.js';
import { startPlaygroundSession } from '../../src/playground/runner.js';

const SKIP_LIVE = process.env.GUTENDOCS_SKIP_LIVE_PLAYGROUND === '1';

test(
  'Plugins activate in Requires Plugins order, expose native admin screens without admin-cleanup, and fail cleanly on broken plugins',
  { skip: SKIP_LIVE, timeout: 150_000 },
  async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'gd50-plug-compat-'));
    try {
      mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
      const homePath = path.join(dir, 'docs', 'pages', 'index.md');
      writeFileSync(
        homePath,
        [
          '---',
          'title: Home',
          'date: "2025-05-01T12:30:00Z"',
          '_gd_badge: silver # preserve comment',
          'gd_score: 7',
          'custom_note: keep-me',
          '---',
          '',
          '[gd_demo_shortcode]',
          '',
        ].join('\n'),
      );
      const fixedMtime = new Date('2026-01-15T08:45:00Z');
      utimesSync(homePath, fixedMtime, fixedMtime);

      // Base plugin + dependent plugin with native admin menu page & shortcode
      mkdirSync(path.join(dir, 'plugins', 'gd-base'), { recursive: true });
      writeFileSync(
        path.join(dir, 'plugins', 'gd-base', 'gd-base.php'),
        "<?php\n/* Plugin Name: GD Base */\ndefine('GD_BASE_LOADED', true);\n",
      );
      mkdirSync(path.join(dir, 'plugins', 'gd-child'), { recursive: true });
      writeFileSync(
        path.join(dir, 'plugins', 'gd-child', 'gd-child.php'),
        `<?php
/* Plugin Name: GD Child
 * Requires Plugins: gd-base
 */
add_shortcode('gd_demo_shortcode', function () {
  return defined('GD_BASE_LOADED') ? '<div class="gd-plug-ok">PLUGIN_RENDERED</div>' : 'MISSING_BASE';
});
add_action('init', function () {
  register_post_meta('page', '_gd_badge', array(
    'type' => 'string',
    'single' => true,
    'show_in_rest' => true,
    'auth_callback' => '__return_true',
  ));
  register_post_meta('page', 'gd_score', array(
    'type' => 'integer',
    'single' => true,
    'show_in_rest' => true,
    'auth_callback' => '__return_true',
  ));
});
add_action('admin_menu', function () {
  add_menu_page('GD Plugin Screen', 'GD Plugin', 'manage_options', 'gd-plugin-screen', function () {
    echo '<div class="wrap"><h1>GD_NATIVE_PLUGIN_SCREEN</h1></div>';
  });
});
`,
      );

      const edit = await runEditCommand({ args: ['--no-open'], cwd: dir, stdout: { write() {} }, waitForSignal: false });
      try {
        const baseIdx = edit.session.plugins.indexOf('gd-base');
        const childIdx = edit.session.plugins.indexOf('gd-child');
        assert.ok(baseIdx >= 0 && childIdx > baseIdx, `Expected gd-base before gd-child: ${JSON.stringify(edit.session.plugins)}`);

        // Frontend View renders plugin shortcode
        const viewRes = await fetch(`${edit.session.playgroundOrigin}/`);
        assert.equal(viewRes.status, 200);
        assert.match(await viewRes.text(), /PLUGIN_RENDERED/);

        // Arch #9: Native plugin admin screen deep link works directly (no admin-cleanup stripping menus)
        const screenRes = await fetch(`${edit.session.playgroundOrigin}/wp-admin/admin.php?page=gd-plugin-screen`);
        assert.equal(screenRes.status, 200);
        assert.match(await screenRes.text(), /GD_NATIVE_PLUGIN_SCREEN/);

        // Frontmatter date, mtime -> post_modified_gmt, and registered plugin post meta round-trip
        const adminRes = await fetch(`${edit.session.playgroundOrigin}/wp-admin/post-new.php?post_type=page`);
        assert.equal(adminRes.status, 200);
        const cookieHeader = (adminRes.headers.getSetCookie?.() || [])
          .map((c) => c.split(';')[0])
          .join('; ');
        const adminHtml = await adminRes.text();
        const nonceMatch = adminHtml.match(/wpApiSettings\s*=\s*\{[^}]*"nonce":"([^"]+)"/)
          || adminHtml.match(/createNonceMiddleware\(\s*"([^"]+)"/);
        assert.ok(nonceMatch, 'Expected WP REST nonce in editor HTML');
        const authHeaders = {
          'x-wp-nonce': nonceMatch[1],
          ...(cookieHeader ? { cookie: cookieHeader } : {}),
        };

        const listRes = await fetch(`${edit.session.playgroundOrigin}/wp-json/wp/v2/pages?context=edit`, {
          headers: authHeaders,
        });
        assert.equal(listRes.status, 200);
        const pages = await listRes.json();
        const home = pages.find((entry) => entry.title?.raw === 'Home');
        assert.ok(home, 'Expected Home page in WP REST response');
        assert.equal(home.date_gmt, '2025-05-01T12:30:00');
        assert.equal(home.modified_gmt, '2026-01-15T08:45:00');
        assert.equal(home.meta._gd_badge, 'silver');
        assert.equal(home.meta.gd_score, 7);

        const saveRes = await fetch(`${edit.session.playgroundOrigin}/wp-json/wp/v2/pages/${home.id}`, {
          method: 'POST',
          headers: {
            ...authHeaders,
            'content-type': 'application/json',
            'x-gutendocs-base-hash': home.gutendocs.baseHash,
          },
          body: JSON.stringify({
            date_gmt: '2025-06-10T14:00:00',
            meta: { _gd_badge: 'gold', gd_score: 42 },
          }),
        });
        assert.equal(saveRes.status, 200);
        const savedMd = readFileSync(homePath, 'utf8');
        assert.match(savedMd, /^date: "2025-06-10T14:00:00Z"$/m);
        assert.match(savedMd, /^_gd_badge: gold # preserve comment$/m);
        assert.match(savedMd, /^gd_score: 42$/m);
        assert.match(savedMd, /^custom_note: keep-me$/m);
        assert.doesNotMatch(savedMd, /^footnotes:/m);
        assert.doesNotMatch(savedMd, /^_gutendocs_/m);
        assert.doesNotMatch(savedMd, /^modified/m);
      } finally {
        await edit.stop();
      }

      // Add a failing plugin -> bootstrap fails clearly naming the plugin
      mkdirSync(path.join(dir, 'plugins', 'gd-broken'), { recursive: true });
      writeFileSync(
        path.join(dir, 'plugins', 'gd-broken', 'gd-broken.php'),
        "<?php\n/* Plugin Name: GD Broken */\nthrow new RuntimeException('intentional plugin boom');\n",
      );
      const cfg = loadConfig(dir);
      await assert.rejects(
        () => startPlaygroundSession({ config: cfg, mode: 'edit' }),
        /gd-broken|intentional plugin boom/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
