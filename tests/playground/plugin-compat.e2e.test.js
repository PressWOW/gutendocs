import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
      writeFileSync(path.join(dir, 'docs', 'pages', 'index.md'), '---\ntitle: Home\n---\n\n[gd_demo_shortcode]\n');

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
