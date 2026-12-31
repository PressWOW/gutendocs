import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as parse5 from 'parse5';
import { findElements, getAttr } from '../../src/build/html-utils.js';
import { runEditCommand } from '../../src/cli/commands/edit.js';
import { loadConfig } from '../../src/config/index.js';
import { startPlaygroundSession } from '../../src/playground/runner.js';

const SKIP_LIVE = process.env.GUTENDOCS_SKIP_LIVE_PLAYGROUND === '1';

test(
  'Plugins activate in Requires Plugins order, keep top-level and submenu admin screens under menu cleanup, hide bundled plugins, and fail cleanly on broken plugins',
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
  add_options_page('GD Options', 'GD Options', 'manage_options', 'gd-plugin-options', function () {
    echo '<div class="wrap"><h1>GD_PLUGIN_OPTIONS_SCREEN</h1></div>';
  });
  add_management_page('GD Tools', 'GD Tools', 'manage_options', 'gd-plugin-tools', function () {
    echo '<div class="wrap"><h1>GD_PLUGIN_TOOLS_SCREEN</h1></div>';
  });
  add_users_page('GD Users', 'GD Users', 'manage_options', 'gd-plugin-users', function () {
    echo '<div class="wrap"><h1>GD_PLUGIN_USERS_SCREEN</h1></div>';
  });
  add_comments_page('GD Comments', 'GD Comments', 'manage_options', 'gd-plugin-comments', function () {
    echo '<div class="wrap"><h1>GD_PLUGIN_COMMENTS_SCREEN</h1></div>';
  });
  if (file_exists(__DIR__ . '/enable-plugins-submenu.flag')) {
    add_plugins_page('GD Plugins', 'GD Plugins', 'manage_options', 'gd-plugin-plugins', function () {
      echo '<div class="wrap"><h1>GD_PLUGIN_PLUGINS_SCREEN</h1></div>';
    });
  }
});
add_action('wp_dashboard_setup', function () {
  wp_add_dashboard_widget('gd_plugin_dashboard_widget', 'GD Plugin Widget', function () {
    echo '<p>GD_PLUGIN_DASHBOARD_WIDGET_BODY</p>';
  });
});
add_filter('pre_site_transient_update_core', function () {
  return (object) array(
    'last_checked' => time(),
    'version_checked' => '6.0',
    'updates' => array((object) array('response' => 'upgrade', 'current' => '99.0.0', 'version' => '99.0.0', 'locale' => 'en_US')),
  );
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

        // Arch #9 & GD-54: Native top-level plugin menu and Settings/Tools submenus stay reachable while core submenus and unused parents are hidden
        const screenRes = await fetch(`${edit.session.playgroundOrigin}/wp-admin/admin.php?page=gd-plugin-screen`);
        assert.equal(screenRes.status, 200);
        assert.match(await screenRes.text(), /GD_NATIVE_PLUGIN_SCREEN/);

        const optionsRes = await fetch(`${edit.session.playgroundOrigin}/wp-admin/options-general.php?page=gd-plugin-options`, { redirect: 'manual' });
        assert.equal(optionsRes.status, 200);
        const optionsHtml = await optionsRes.text();
        assert.match(optionsHtml, /GD_PLUGIN_OPTIONS_SCREEN/);
        const optionsAst = parse5.parse(optionsHtml);
        const adminMenu = findElements(optionsAst, (n) => getAttr(n, 'id') === 'adminmenu')[0];
        assert.ok(adminMenu, 'Expected #adminmenu on options screen');
        const inspectParentMenu = (menuRoot, menuId) => {
          const item = findElements(menuRoot, (n) => getAttr(n, 'id') === menuId)[0];
          assert.ok(item, `Expected #${menuId} to remain visible when plugin registers a submenu`);
          const anchors = findElements(item, (n) => n.tagName === 'a' && Boolean(getAttr(n, 'href')));
          const topAnchor = anchors.find((a) => (getAttr(a, 'class') || '').split(/\s+/).includes('menu-top'));
          assert.ok(topAnchor, `Expected top-level link inside #${menuId}`);
          return { topHref: getAttr(topAnchor, 'href'), subHrefs: anchors.filter((a) => a !== topAnchor).map((a) => getAttr(a, 'href')) };
        };
        const wpAdminBase = `${edit.session.playgroundOrigin}/wp-admin/`;
        for (const [menuId, pageSlug, marker] of [
          ['menu-settings', 'gd-plugin-options', /GD_PLUGIN_OPTIONS_SCREEN/],
          ['menu-tools', 'gd-plugin-tools', /GD_PLUGIN_TOOLS_SCREEN/],
          ['menu-users', 'gd-plugin-users', /GD_PLUGIN_USERS_SCREEN/],
          ['menu-comments', 'gd-plugin-comments', /GD_PLUGIN_COMMENTS_SCREEN/],
        ]) {
          const { topHref, subHrefs } = inspectParentMenu(adminMenu, menuId);
          assert.equal(subHrefs.length, 1, `Expected only plugin submenu under #${menuId}, got ${JSON.stringify(subHrefs)}`);
          assert.equal(new URL(topHref, wpAdminBase).searchParams.get('page'), pageSlug, `Unexpected top link for #${menuId}: ${topHref}`);
          assert.equal(new URL(subHrefs[0], wpAdminBase).searchParams.get('page'), pageSlug, `Unexpected submenu link for #${menuId}: ${subHrefs[0]}`);
          for (const href of new Set([topHref, ...subHrefs])) {
            const linkRes = await fetch(new URL(href, wpAdminBase).href, { redirect: 'manual' });
            assert.equal(linkRes.status, 200, `Rendered sidebar link ${href} for #${menuId} expected HTTP 200, got ${linkRes.status}`);
            assert.match(await linkRes.text(), marker, `Rendered sidebar link ${href} for #${menuId} missing expected plugin screen`);
          }
        }
        assert.equal(findElements(adminMenu, (n) => getAttr(n, 'id') === 'toplevel_page_gd-plugin-screen').length, 1);
        assert.equal(findElements(adminMenu, (n) => getAttr(n, 'id') === 'menu-plugins').length, 0, 'Expected #menu-plugins hidden by default');

        // GD-70: Dashboard preserves plugin & core authoring widgets while removing welcome/update banners and clutter widgets
        const dashRes = await fetch(`${edit.session.playgroundOrigin}/wp-admin/index.php`, { redirect: 'manual' });
        assert.equal(dashRes.status, 200);
        const dashHtml = await dashRes.text();
        assert.match(dashHtml, /GD_PLUGIN_DASHBOARD_WIDGET_BODY/);
        assert.doesNotMatch(dashHtml, /99\.0\.0/, 'Expected simulated core update banner suppressed on Dashboard');
        const dashAst = parse5.parse(dashHtml);
        for (const id of ['gd_plugin_dashboard_widget', 'dashboard_right_now', 'dashboard_quick_press', 'wp-admin-bar-site-name']) {
          assert.equal(findElements(dashAst, (n) => getAttr(n, 'id') === id).length, 1, `Expected #${id} on Dashboard`);
        }
        for (const id of ['welcome-panel', 'dashboard_site_health', 'dashboard_activity', 'dashboard_primary', 'wp-admin-bar-my-account']) {
          assert.equal(findElements(dashAst, (n) => getAttr(n, 'id') === id).length, 0, `Expected #${id} absent on Dashboard`);
        }
        assert.equal(findElements(dashAst, (n) => (getAttr(n, 'class') || '').split(/\s+/).includes('update-nag')).length, 0);

        // GD-70: Plugin submenu under Plugins keeps only that plugin screen under #menu-plugins and stays reachable
        const plugFlag = path.join(dir, 'plugins', 'gd-child', 'enable-plugins-submenu.flag');
        writeFileSync(plugFlag, '1');
        try {
          const plugSubRes = await fetch(`${edit.session.playgroundOrigin}/wp-admin/plugins.php?page=gd-plugin-plugins`, { redirect: 'manual' });
          assert.equal(plugSubRes.status, 200);
          const plugSubHtml = await plugSubRes.text();
          assert.match(plugSubHtml, /GD_PLUGIN_PLUGINS_SCREEN/);
          const plugSubMenu = findElements(parse5.parse(plugSubHtml), (n) => getAttr(n, 'id') === 'adminmenu')[0];
          const { topHref, subHrefs } = inspectParentMenu(plugSubMenu, 'menu-plugins');
          assert.equal(subHrefs.length, 1, `Expected only plugin submenu under #menu-plugins, got ${JSON.stringify(subHrefs)}`);
          assert.equal(new URL(topHref, wpAdminBase).searchParams.get('page'), 'gd-plugin-plugins');
          assert.equal(new URL(subHrefs[0], wpAdminBase).searchParams.get('page'), 'gd-plugin-plugins');
        } finally {
          rmSync(plugFlag, { force: true });
        }

        const pluginsRes = await fetch(`${edit.session.playgroundOrigin}/wp-admin/plugins.php`, { redirect: 'manual' });
        assert.equal(pluginsRes.status, 200);
        const pluginsAst = parse5.parse(await pluginsRes.text());
        const pluginList = findElements(pluginsAst, (n) => getAttr(n, 'id') === 'the-list')[0];
        assert.ok(pluginList, 'Expected #the-list on plugins.php');
        const pluginFiles = [...new Set(
          findElements(pluginList, (n) => n.tagName === 'tr' && Boolean(getAttr(n, 'data-plugin')) && !(getAttr(n, 'class') || '').includes('plugin-update-tr'))
            .map((tr) => getAttr(tr, 'data-plugin')),
        )].sort();
        assert.deepEqual(pluginFiles, ['gd-base/gd-base.php', 'gd-child/gd-child.php']);
        const pluginsPerPageInput = findElements(pluginsAst, (n) => n.tagName === 'input' && getAttr(n, 'id') === 'plugins_per_page')[0];
        assert.equal(getAttr(pluginsPerPageInput, 'value'), '200');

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
