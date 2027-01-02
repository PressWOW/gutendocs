import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { FileIpcServer } from '../../src/playground/ipc.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BRIDGE_DIR = path.join(REPO_ROOT, 'src', 'wp-bridge');

function collectPhpFiles(dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectPhpFiles(full, acc);
    else if (entry.isFile() && entry.name.endsWith('.php')) acc.push(full);
  }
  return acc;
}

test('all PHP files in src/wp-bridge/ pass php -l and retired bridge files are deleted', () => {
  const phpFiles = collectPhpFiles(BRIDGE_DIR);
  assert.ok(phpFiles.length >= 6);
  for (const file of phpFiles) {
    assert.match(execFileSync('php', ['-l', file], { encoding: 'utf8' }), /No syntax errors detected/);
  }
  assert.equal(existsSync(path.join(BRIDGE_DIR, 'baseline-capture.php')), false);
  assert.equal(existsSync(path.join(BRIDGE_DIR, 'includes', 'admin-cleanup.php')), false);
  assert.equal(existsSync(path.join(BRIDGE_DIR, 'includes', 'writer-preview.php')), false);
  assert.equal(existsSync(path.join(BRIDGE_DIR, 'assets', 'writer-preview.js')), false);
});

test('PHP IPC client exchanges atomic envelopes for surviving operations and returns timeout without result op', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-php-ipc-'));
  const sessionId = 'php-ipc-test-session';
  let releaseSave;
  const saveGate = new Promise((r) => { releaseSave = r; });

  const server = new FileIpcServer({
    ipcDir: dir,
    sessionId,
    pollIntervalMs: 10,
    handler: async (env) => {
      if (env.operation === 'check') return { status: 'ok', currentHash: 'a'.repeat(64), key: env.key };
      if (env.operation === 'save') {
        await saveGate;
        return { status: 'ok', currentHash: 'b'.repeat(64), key: env.key };
      }
      return { status: 'invalid', currentHash: null };
    },
  });
  server.start();

  try {
    const phpScript = `
      define('ABSPATH', '/tmp/');
      function wp_json_encode($v) { return json_encode($v); }
      function gutendocs_bridge_config() { return array('ipcDir' => ${JSON.stringify(dir)}, 'sessionId' => ${JSON.stringify(sessionId)}); }
      require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'ipc.php'))};
      $check = gutendocs_ipc_request('check', 'pages/index', null, array(), 5000);
      $timeout = gutendocs_ipc_request('save', 'pages/index', null, array('metadata' => array('title' => 'T')), 120, 'req_slow_save_001');
      echo json_encode(array('check' => $check, 'timeout' => $timeout));
    `;
    const { stdout } = await execFileAsync('php', ['-r', phpScript], { encoding: 'utf8' });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.check.status, 'ok');
    assert.equal(parsed.check.currentHash, 'a'.repeat(64));
    assert.equal(parsed.timeout.status, 'timeout');
    assert.equal(parsed.timeout.reconciledRequestId, undefined);
  } finally {
    releaseSave();
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Cut 4: gutendocs_apply_disk_documents applies 3-level nested ancestors parents-first and preserves target ID', () => {
  const phpScript = `
    define('ABSPATH', '/tmp/');
    class WP_Post {
      public $ID, $post_type, $post_title, $post_name, $post_content, $post_status, $menu_order, $post_parent, $post_date = '', $post_date_gmt = '';
      public function __construct($a) { foreach ($a as $k => $v) $this->$k = $v; }
    }
    $GLOBALS['__posts'] = array(
      101 => new WP_Post(array('ID' => 101, 'post_type' => 'page', 'post_title' => 'Old Leaf', 'post_name' => 'leaf', 'post_content' => '', 'post_status' => 'publish', 'menu_order' => 0, 'post_parent' => 0)),
    );
    $GLOBALS['__meta'] = array(101 => array('_gutendocs_key' => 'pages/a/b/leaf', '_gutendocs_base_hash' => 'old'));
    $GLOBALS['__next_id'] = 200;

    function gutendocs_managed_post_types() { return array('page'); }
    function gutendocs_valid_document_statuses() { return array('publish', 'draft', 'private', 'pending', 'future'); }
    function gutendocs_normalize_post_status($s) { return in_array($s, gutendocs_valid_document_statuses(), true) ? $s : 'publish'; }
    function gutendocs_apply_status_date_fields(array &$postarr, string $post_status, ?WP_Post $existing = null, ?string $future_date_gmt = null): void {
      if ($post_status === 'future') {
        $future = $future_date_gmt ?? gmdate('Y-m-d H:i:s', time() + 31536000);
        $postarr['post_date'] = $future;
        $postarr['post_date_gmt'] = $future;
        $postarr['edit_date'] = true;
      }
    }
    function gutendocs_normalize_route($r) { return '/' . trim($r, '/') . '/'; }
    function gutendocs_find_local_admin_id() { return 1; }
    function is_post_type_hierarchical($t) { return $t === 'page'; }
    function get_current_user_id() { return 1; }
    function kses_remove_filters() {}
    function kses_init_filters() {}
    function wp_slash($v) { return $v; }
    function wp_json_encode($v) { return json_encode($v); }
    function is_wp_error($v) { return false; }
    function sanitize_title($s) { return strtolower(preg_replace('/[^a-z0-9-]+/i', '-', $s)); }
    function get_post($id) { return $GLOBALS['__posts'][(int)$id] ?? null; }
    function get_posts($args) { return array_values($GLOBALS['__posts']); }
    function get_post_meta($id, $k, $s=true) { return $GLOBALS['__meta'][(int)$id][$k] ?? ''; }
    function update_post_meta($id, $k, $v) { $GLOBALS['__meta'][(int)$id][$k] = $v; return true; }
    function delete_post_meta($id, $k) { unset($GLOBALS['__meta'][(int)$id][$k]); return true; }
    function update_option() {}
    function get_post_thumbnail_id() { return 0; }
    function wp_insert_post($arr) {
      $id = $GLOBALS['__next_id']++;
      $arr['ID'] = $id;
      $GLOBALS['__posts'][$id] = new WP_Post($arr);
      return $id;
    }
    function wp_update_post($arr) {
      $id = (int)$arr['ID'];
      foreach ($arr as $k => $v) $GLOBALS['__posts'][$id]->$k = $v;
      return $id;
    }
    function gutendocs_apply_document_metadata_projection($id, $doc) {
      update_post_meta($id, '_gutendocs_key', $doc['key']);
      update_post_meta($id, '_gutendocs_base_hash', $doc['baseHash']);
      return array('snapshot' => array(), 'thumbnail_id' => 0);
    }

    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'reconcile.php'))};

    $ancestors = array(
      array('key' => 'pages/a/index', 'wpType' => 'page', 'hierarchical' => true, 'slug' => 'a', 'parentKey' => null, 'baseHash' => 'h1', 'metadata' => array('title' => 'Level 1', 'status' => 'publish'), 'postContent' => ''),
      array('key' => 'pages/a/b/index', 'wpType' => 'page', 'hierarchical' => true, 'slug' => 'b', 'parentKey' => 'pages/a/index', 'baseHash' => 'h2', 'metadata' => array('title' => 'Level 2', 'status' => 'publish'), 'postContent' => ''),
    );
    $leaf = array('key' => 'pages/a/b/leaf', 'wpType' => 'page', 'hierarchical' => true, 'slug' => 'leaf', 'parentKey' => 'pages/a/b/index', 'baseHash' => 'h3', 'metadata' => array('title' => 'Level 3 Leaf', 'status' => 'publish'), 'postContent' => '<p>Updated</p>');

    $res = gutendocs_apply_disk_documents('page', $leaf, $ancestors, 101, true);
    echo json_encode(array(
      'ok' => $res['ok'],
      'leafId' => $res['post_id'],
      'l1Parent' => $GLOBALS['__posts'][200]->post_parent,
      'l2Parent' => $GLOBALS['__posts'][201]->post_parent,
      'l3Parent' => $GLOBALS['__posts'][101]->post_parent,
      'l3Title' => $GLOBALS['__posts'][101]->post_title,
    ));
  `;
  const parsed = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  assert.deepEqual(parsed, { ok: true, leafId: 101, l1Parent: 0, l2Parent: 200, l3Parent: 201, l3Title: 'Level 3 Leaf' });
});

test('Cut 2 + GD-56: gutendocs_restore_post_from_disk_after_failure deletes failed create, restores inline conflict document with 0 extra IPC, and falls back to refresh', () => {
  const phpScript = `
    define('ABSPATH', '/tmp/');
    class WP_Post {
      public $ID, $post_type;
      public function __construct($id, $type) { $this->ID = $id; $this->post_type = $type; }
    }
    $GLOBALS['__posts'] = array(101 => new WP_Post(101, 'page'));
    $GLOBALS['__deleted'] = array();
    $GLOBALS['__refreshed'] = array();
    $GLOBALS['__applied'] = array();
    function get_post($id) { return $GLOBALS['__posts'][(int)$id] ?? null; }
    function wp_delete_post($id, $force) { $GLOBALS['__deleted'][] = array($id, $force, !empty($GLOBALS['gutendocs_importing'])); }
    function gutendocs_refresh_single_post_from_disk($id, $force) { $GLOBALS['__refreshed'][] = array($id, $force); return array('status' => 'ok'); }
    function gutendocs_apply_disk_documents($type, $doc, $ancestors, $id, $force) {
      $GLOBALS['__applied'][] = array($type, $doc['key'], count($ancestors), $id, $force);
      return array('ok' => true, 'post_id' => $id);
    }
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'document-metadata.php'))};

    gutendocs_restore_post_from_disk_after_failure(301, true);
    gutendocs_restore_post_from_disk_after_failure(101, false, array('key' => 'pages/index'), array(array('key' => 'pages/root')));
    gutendocs_restore_post_from_disk_after_failure(101, false);
    echo json_encode(array('deleted' => $GLOBALS['__deleted'], 'applied' => $GLOBALS['__applied'], 'refreshed' => $GLOBALS['__refreshed'], 'hasRollbackFn' => function_exists('gutendocs_rollback_post')));
  `;
  const parsed = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  assert.deepEqual(parsed.deleted, [[301, true, true]]);
  assert.deepEqual(parsed.applied, [['page', 'pages/index', 1, 101, true]]);
  assert.deepEqual(parsed.refreshed, [[101, true]]);
  assert.equal(parsed.hasRollbackFn, false, 'gutendocs_rollback_post must be deleted');
});

test('Arch #10: site-editor.php resolves portable navigation markup and merges global styles without local origins', () => {
  const phpScript = `
    define('ABSPATH', '/tmp/');
    function home_url($p = '') { return 'http://127.0.0.1:4123' . $p; }
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'site-editor.php'))};
    $norm = gutendocs_normalize_portable_theme_markup('<a href="http://127.0.0.1:4123/getting-started/">Start</a>');
    $merged = gutendocs_merge_theme_json_recursive(
      array('version' => 3, 'styles' => array('color' => array('background' => '#fff', 'text' => '#111'))),
      array('styles' => array('color' => array('background' => '#fafafa')))
    );
    echo json_encode(array('norm' => $norm, 'merged' => $merged));
  `;
  const parsed = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  assert.equal(parsed.norm, '<a href="/getting-started/">Start</a>');
  assert.deepEqual(parsed.merged.styles.color, { background: '#fafafa', text: '#111' });
});

test('Arch #10: gutendocs_register_blocks pre-registers lightweight block editorScript with WP deps before register_block_type()', () => {
  const stageRoot = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-blocks-php-'));
  const customDir = path.join(stageRoot, 'custom-hint');
  mkdirSync(customDir, { recursive: true });
  writeFileSync(path.join(customDir, 'block.json'), JSON.stringify({ apiVersion: 3, name: 'demo/custom-hint', title: 'Custom Hint', editorScript: 'file:./editor.js' }));
  writeFileSync(path.join(customDir, 'editor.js'), '// editor');
  try {
    const phpScript = `
      define('ABSPATH', '/tmp/');
      define('WPMU_PLUGIN_URL', 'http://127.0.0.1:4123/wp-content/mu-plugins');
      $GLOBALS['scripts'] = array();
      $GLOBALS['blocks'] = array();
      function gutendocs_bridge_config() { return array('blocksDir' => ${JSON.stringify(stageRoot)}, 'blocks' => array(array('slug' => 'custom-hint', 'name' => 'demo/custom-hint'))); }
      function wp_register_script($h, $src, $deps, $ver, $footer) { $GLOBALS['scripts'][$h] = compact('src', 'deps', 'footer'); }
      function register_block_type($p) { $GLOBALS['blocks'][] = $p; }
      require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'import.php'))};
      gutendocs_register_blocks();
      echo json_encode(array('scripts' => $GLOBALS['scripts'], 'blocks' => $GLOBALS['blocks']));
    `;
    const parsed = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
    assert.equal(parsed.blocks.length, 1);
    assert.ok(parsed.scripts['demo-custom-hint-editor-script']);
    assert.equal(parsed.scripts['demo-custom-hint-editor-script'].footer, true);
    assert.ok(parsed.scripts['demo-custom-hint-editor-script'].deps.includes('wp-blocks'));
  } finally {
    rmSync(stageRoot, { recursive: true, force: true });
  }
});

test('GD-57: gutendocs_preregister_lightweight_block_scripts skips scripts with sibling .asset.php', () => {
  const stageRoot = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-blocks-asset-php-'));
  const customDir = path.join(stageRoot, 'with-asset');
  mkdirSync(customDir, { recursive: true });
  writeFileSync(
    path.join(customDir, 'block.json'),
    JSON.stringify({ apiVersion: 3, name: 'demo/with-asset', title: 'With Asset', editorScript: 'file:./editor.js' }),
  );
  writeFileSync(path.join(customDir, 'editor.js'), '// editor');
  writeFileSync(path.join(customDir, 'editor.asset.php'), "<?php return array('dependencies' => array('wp-blocks'), 'version' => '1');\n");
  try {
    const phpScript = `
      define('ABSPATH', '/tmp/');
      define('WPMU_PLUGIN_URL', 'http://127.0.0.1:4123/wp-content/mu-plugins');
      $GLOBALS['scripts'] = array();
      $GLOBALS['blocks'] = array();
      function gutendocs_bridge_config() { return array('blocksDir' => ${JSON.stringify(stageRoot)}, 'blocks' => array(array('slug' => 'with-asset', 'name' => 'demo/with-asset'))); }
      function wp_register_script($h, $src, $deps, $ver, $footer) { $GLOBALS['scripts'][$h] = compact('src', 'deps', 'footer'); }
      function register_block_type($p, $args = array()) { $GLOBALS['blocks'][] = $p; }
      function add_filter() {}
      require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'import.php'))};
      gutendocs_register_blocks();
      echo json_encode(array('scripts' => $GLOBALS['scripts'], 'blocks' => $GLOBALS['blocks']));
    `;
    const parsed = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
    assert.equal(parsed.blocks.length, 1);
    assert.equal(Object.keys(parsed.scripts).length, 0, 'must let WordPress handle editorScript when sibling .asset.php exists');
  } finally {
    rmSync(stageRoot, { recursive: true, force: true });
  }
});

test('GD-57: gutendocs_register_blocks registers native render_callback for exact 8 bundled blocks in BOTH edit and build modes, and never attaches custom callbacks to local blocks', () => {
  const stageRoot = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-register-callbacks-'));
  const bundledSlugs = ['callout', 'tabs', 'tab', 'code', 'steps', 'cards', 'card', 'since'];
  const blocksConfig = [];

  const writeBlock = (slug, name, extraMeta = {}) => {
    const dir = path.join(stageRoot, slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, 'block.json'),
      JSON.stringify({ apiVersion: 3, name, title: slug, editorScript: 'file:./editor.js', ...extraMeta }),
    );
    writeFileSync(path.join(dir, 'editor.js'), '// editor');
    return dir;
  };

  for (const slug of bundledSlugs) {
    const name = `gutendocs/${slug}`;
    writeBlock(slug, name);
    blocksConfig.push({ slug, name });
  }

  // Local block sharing the gutendocs/ prefix -> must NOT get a bundled render_callback
  writeBlock('custom-prefix', 'gutendocs/custom-prefix');
  blocksConfig.push({ slug: 'custom-prefix', name: 'gutendocs/custom-prefix' });

  // Local dynamic block using native render.php -> WordPress handles render.php via register_block_type()
  const hintDir = writeBlock('hint', 'demo/hint', {
    attributes: { title: { type: 'string', default: '' } },
    render: 'file:./render.php',
  });
  writeFileSync(path.join(hintDir, 'render.php'), '<?php echo "<aside>Hint</aside>";\n');
  blocksConfig.push({ slug: 'hint', name: 'demo/hint' });

  // Local static save() block -> must NOT get a render_callback
  writeBlock('static-card', 'demo/static-card');
  blocksConfig.push({ slug: 'static-card', name: 'demo/static-card' });

  try {
    const runMode = (mode) => {
      const phpScript = `
        define('ABSPATH', '/tmp/');
        define('WPMU_PLUGIN_URL', 'http://127.0.0.1:4123/wp-content/mu-plugins');
        $GLOBALS['filters'] = array();
        $GLOBALS['registered'] = array();
        $GLOBALS['callbacks'] = array();
        function gutendocs_bridge_config() {
          return array(
            'mode' => ${JSON.stringify(mode)},
            'blocksDir' => ${JSON.stringify(stageRoot)},
            'blocks' => json_decode(${JSON.stringify(JSON.stringify(blocksConfig))}, true),
          );
        }
        function wp_register_script($h, $src, $deps, $ver, $footer) {}
        function add_filter($hook, $cb, $prio = 10, $args = 1) {
          $GLOBALS['filters'][] = array('hook' => $hook, 'cb' => is_string($cb) ? $cb : 'closure');
        }
        function add_action($hook, $cb, $prio = 10, $args = 1) {
          $GLOBALS['filters'][] = array('hook' => $hook, 'cb' => is_string($cb) ? $cb : 'closure');
        }
        function register_block_type($p, $args = array()) {
          $slug = basename($p);
          $has_cb = is_array($args) && array_key_exists('render_callback', $args) && is_callable($args['render_callback']);
          $GLOBALS['registered'][$slug] = array('hasRenderCallback' => $has_cb);
          if ($has_cb) {
            $GLOBALS['callbacks'][$slug] = $args['render_callback'];
          }
        }
        require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'import.php'))};
        gutendocs_register_blocks();

        $saved_wrapper = '<div class="saved-wrap"><p>Keep</p></div>';
        $passthrough = array();
        foreach ($GLOBALS['callbacks'] as $slug => $cb) {
          $wp_block = (object) array('parsed_block' => array('innerHTML' => $saved_wrapper));
          $passthrough[$slug] = $cb(array('title' => 'Ignored', 'tone' => 'danger'), $saved_wrapper, $wp_block);
        }

        $tabs_parsed = gutendocs_filter_tabs_block_data(array(
          'blockName' => 'gutendocs/tabs',
          'innerHTML' => '',
          'innerBlocks' => array(
            array('blockName' => 'gutendocs/tab', 'attrs' => array('label' => 'One', 'key' => 'one'), 'innerHTML' => '', 'innerBlocks' => array()),
          ),
        ));
        $empty_block = (object) array('parsed_block' => array('innerHTML' => ''));

        echo json_encode(array(
          'filters' => $GLOBALS['filters'],
          'registered' => $GLOBALS['registered'],
          'passthrough' => $passthrough,
          'rendered' => array(
            'callout' => $GLOBALS['callbacks']['callout'](array('tone' => 'tip', 'title' => 'Tip Title'), '<p>Body</p>', $empty_block),
            'tab' => $GLOBALS['callbacks']['tab'](array('label' => 'One', 'key' => 'one'), '<p>Panel</p>', (object) array('parsed_block' => $tabs_parsed['innerBlocks'][0])),
            'tabs' => $GLOBALS['callbacks']['tabs'](array(), '<p>Panel</p>', (object) array('parsed_block' => $tabs_parsed)),
            'code' => $GLOBALS['callbacks']['code'](array('language' => 'js', 'title' => 'app.js', 'content' => 'const x = 1;'), '', $empty_block),
            'steps' => $GLOBALS['callbacks']['steps'](array(), '<ol><li>Do</li></ol>', $empty_block),
            'cards' => $GLOBALS['callbacks']['cards'](array(), '<article>Card</article>', $empty_block),
            'card' => $GLOBALS['callbacks']['card'](array('title' => 'Docs', 'href' => '/docs/'), '<p>Read</p>', $empty_block),
            'since' => $GLOBALS['callbacks']['since'](array('version' => 'v1.2'), '<p>Added</p>', $empty_block),
          ),
        ));
      `;
      return JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
    };

    for (const mode of ['edit', 'build']) {
      const out = runMode(mode);
      const hooks = out.filters.map((f) => f.hook);
      assert.ok(hooks.includes('render_block_core/paragraph'), `${mode}: missing inline-since paragraph filter`);
      assert.ok(hooks.includes('render_block_data'), `${mode}: missing render_block_data filter for tabs`);

      if (mode === 'edit') {
        assert.ok(hooks.includes('render_block_core/code'), 'edit mode must register plain core/code view script filter');
      } else {
        assert.equal(
          hooks.includes('render_block_core/code'),
          false,
          'build mode leaves plain core/code script injection to Node static build',
        );
      }

      for (const slug of bundledSlugs) {
        assert.equal(out.registered[slug]?.hasRenderCallback, true, `expected render_callback for ${slug} in ${mode} mode`);
        assert.equal(out.passthrough[slug], '<div class="saved-wrap"><p>Keep</p></div>', `${mode}: saved-wrapper pass-through for ${slug}`);
      }
      for (const localSlug of ['custom-prefix', 'hint', 'static-card']) {
        assert.equal(
          out.registered[localSlug]?.hasRenderCallback,
          false,
          `${mode}: local block ${localSlug} must not get a bundled PHP render_callback`,
        );
      }

      assert.equal(
        out.rendered.callout,
        '<div class="wp-block-gutendocs-callout" role="note" data-tone="tip"><strong>Tip Title</strong><p>Body</p></div>',
      );
      assert.match(out.rendered.tabs, /^<div class="wp-block-gutendocs-tabs gd-tabs" data-gd-tabs><div class="gd-tabs__list" role="tablist"/);
      assert.match(out.rendered.tab, /^<div class="wp-block-gutendocs-tab gd-tabs__panel" role="tabpanel"/);
      assert.match(out.rendered.code, /class="wp-block-gutendocs-code gd-code" data-gd-code data-language="js"/);
      assert.equal(out.rendered.steps, '<div class="wp-block-gutendocs-steps"><ol><li>Do</li></ol></div>');
      assert.equal(out.rendered.cards, '<div class="wp-block-gutendocs-cards"><article>Card</article></div>');
      assert.equal(
        out.rendered.card,
        '<article class="wp-block-gutendocs-card"><strong><a href="/docs/">Docs</a></strong><p>Read</p></article>',
      );
      assert.equal(
        out.rendered.since,
        '<span class="wp-block-gutendocs-since"><span>v1.2</span></span><p>Added</p>',
      );
    }
  } finally {
    rmSync(stageRoot, { recursive: true, force: true });
  }
});

test('GD-46: render_block_core/paragraph enqueues gutendocs/since styles for gd-since-inline in both edit and build modes and adds wp-rich-text dep', () => {
  const stageRoot = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-inline-since-php-'));
  const sinceDir = path.join(stageRoot, 'since');
  mkdirSync(sinceDir, { recursive: true });
  writeFileSync(
    path.join(sinceDir, 'block.json'),
    JSON.stringify({
      apiVersion: 3,
      name: 'gutendocs/since',
      title: 'Since',
      category: 'design',
      editorScript: 'file:./editor.js',
      style: 'file:./style.css',
    }),
  );
  writeFileSync(path.join(sinceDir, 'editor.js'), '// since\n');
  writeFileSync(path.join(sinceDir, 'style.css'), '.gd-since-inline {}\n');

  try {
    for (const mode of ['edit', 'build']) {
      const phpScript = `
        define('ABSPATH', '/tmp/');
        define('WPMU_PLUGIN_URL', 'http://127.0.0.1:4123/wp-content/mu-plugins');
        $GLOBALS['filters'] = array();
        $GLOBALS['scripts'] = array();
        $GLOBALS['enqueued_styles'] = array();
        class WP_Block_Type_Registry {
          private static $inst;
          public static function get_instance() {
            if (!self::$inst) self::$inst = new self();
            return self::$inst;
          }
          public function get_registered($name) {
            if ($name === 'gutendocs/since') {
              return (object) array('style_handles' => array('gutendocs-since-style'));
            }
            return null;
          }
        }
        function gutendocs_bridge_config() {
          return array(
            'mode' => ${JSON.stringify(mode)},
            'blocksDir' => ${JSON.stringify(stageRoot)},
            'blocks' => array(array('slug' => 'since', 'name' => 'gutendocs/since')),
          );
        }
        function wp_register_script($h, $src, $deps, $ver, $footer) { $GLOBALS['scripts'][$h] = $deps; }
        function add_filter($hook, $cb, $prio = 10, $args = 1) { $GLOBALS['filters'][$hook][] = $cb; }
        function register_block_type($p, $args = array()) {}
        function wp_enqueue_style($h) { $GLOBALS['enqueued_styles'][] = $h; }
        require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'import.php'))};
        gutendocs_register_blocks();

        $cb = $GLOBALS['filters']['render_block_core/paragraph'][0] ?? null;
        $plainOut = $cb ? $cb('<p>Plain text</p>') : null;
        $afterPlain = $GLOBALS['enqueued_styles'];
        $inlineHtml = '<p>Feature <span class="gd-since-inline">v1.5</span> inline.</p>';
        $inlineOut = $cb ? $cb($inlineHtml) : null;
        $afterInline = $GLOBALS['enqueued_styles'];

        echo json_encode(array(
          'hasFilter' => is_callable($cb),
          'deps' => $GLOBALS['scripts']['gutendocs-since-editor-script'] ?? array(),
          'plainOut' => $plainOut,
          'afterPlain' => $afterPlain,
          'inlineOut' => $inlineOut,
          'afterInline' => $afterInline,
        ));
      `;
      const parsed = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
      assert.equal(parsed.hasFilter, true, `${mode}: render_block_core/paragraph filter must be registered`);
      assert.ok(parsed.deps.includes('wp-rich-text'), `${mode}: editor script deps must include wp-rich-text`);
      assert.equal(parsed.plainOut, '<p>Plain text</p>');
      assert.deepEqual(parsed.afterPlain, [], `${mode}: plain paragraph must not enqueue since style`);
      assert.equal(parsed.inlineOut, '<p>Feature <span class="gd-since-inline">v1.5</span> inline.</p>');
      assert.deepEqual(
        parsed.afterInline,
        ['gutendocs-since-style'],
        `${mode}: gd-since-inline paragraph must enqueue gutendocs-since-style`,
      );
    }
  } finally {
    rmSync(stageRoot, { recursive: true, force: true });
  }
});

test('GD-44: status date helpers set future dates and clear future dates on transition to publish/draft/pending/private', () => {
  const phpScript = `
    define('ABSPATH', '/tmp/');
    define('GUTENDOCS_IPC_CONFIG_PATH', '/tmp/nonexistent-gutendocs-ipc-config.json');
    class WP_Post {
      public $ID, $post_status, $post_date, $post_date_gmt;
      public function __construct($a) { foreach ($a as $k => $v) $this->$k = $v; }
    }
    class WP_REST_Request {
      private $params;
      public function __construct($params = array()) { $this->params = $params; }
      public function has_param($key) { return array_key_exists($key, $this->params); }
      public function get_param($key) { return $this->params[$key] ?? null; }
    }
    function add_action() {}
    function add_filter() {}
    function is_admin() { return !empty($GLOBALS['__title_is_admin']); }
    function is_singular() { return array_key_exists('__title_is_singular', $GLOBALS) ? (bool) $GLOBALS['__title_is_singular'] : true; }
    function get_queried_object_id() { return $GLOBALS['__title_post_id'] ?? 0; }
    function metadata_exists($type, $id, $key) { return isset($GLOBALS['__title_meta'][$id]) && array_key_exists($key, $GLOBALS['__title_meta'][$id]); }
    function get_post_meta($id, $key, $single = false) { return $GLOBALS['__title_meta'][$id][$key] ?? ''; }
    function get_date_from_gmt($gmt) { return $gmt; }
    function get_gmt_from_date($local) { return $local; }
    function current_time($type, $gmt = false) { return $gmt ? '2026-12-25 12:00:00' : '2026-12-25 13:00:00'; }

    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'gutendocs-bridge.php'))};
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'sync.php'))};

    $futurePostarr = array();
    gutendocs_apply_status_date_fields($futurePostarr, 'future', null);

    $futureGmt = gmdate('Y-m-d H:i:s', time() + 86400 * 30);
    $futureExisting = new WP_Post(array('ID' => 10, 'post_status' => 'future', 'post_date' => $futureGmt, 'post_date_gmt' => $futureGmt));
    $pastExisting = new WP_Post(array('ID' => 11, 'post_status' => 'publish', 'post_date' => '2025-01-01 00:00:00', 'post_date_gmt' => '2025-01-01 00:00:00'));

    $transitions = array();
    foreach (array('publish', 'draft', 'pending', 'private') as $target) {
      $arr = array();
      gutendocs_apply_status_date_fields($arr, $target, $futureExisting);
      $transitions[$target] = $arr;
    }

    $pastArr = array();
    gutendocs_apply_status_date_fields($pastArr, 'publish', $pastExisting);

    $restFuture = (object) array('post_status' => 'future');
    gutendocs_adjust_rest_prepared_post_dates($restFuture, new WP_REST_Request(array()), null);

    $restTransitions = array();
    foreach (array('publish', 'draft', 'pending', 'private') as $target) {
      $prep = (object) array('post_status' => $target);
      gutendocs_adjust_rest_prepared_post_dates($prep, new WP_REST_Request(array()), $futureExisting);
      $restTransitions[$target] = $prep;
    }

    $explicitFutureGmt = gmdate('Y-m-d H:i:s', time() + 86400 * 60);
    $restExplicitFuture = (object) array('post_status' => 'draft', 'post_date' => $explicitFutureGmt, 'post_date_gmt' => $explicitFutureGmt);
    gutendocs_adjust_rest_prepared_post_dates($restExplicitFuture, new WP_REST_Request(array('date_gmt' => $explicitFutureGmt)), $futureExisting);

    $expiredFutureExisting = new WP_Post(array('ID' => 12, 'post_status' => 'future', 'post_date' => '2025-01-01 00:00:00', 'post_date_gmt' => '2025-01-01 00:00:00'));
    $restExpiredFuture = (object) array('post_status' => 'future');
    gutendocs_adjust_rest_prepared_post_dates($restExpiredFuture, new WP_REST_Request(array()), $expiredFutureExisting);

    $restNullDateFuture = (object) array('post_status' => 'future');
    gutendocs_adjust_rest_prepared_post_dates($restNullDateFuture, new WP_REST_Request(array('date' => null)), null);

    // GD-76: document title filter prioritizes seo.title override over _gutendocs_pattern_title, escapes non-empty, preserves empty "", and respects admin/non-singular guards
    $GLOBALS['__title_meta'] = array(
      100 => array(
        '_gutendocs_overrides'     => array('seo' => array('title' => 'Explicit & <Title>')),
        '_gutendocs_pattern_title' => 'Ignored | Site',
      ),
      101 => array('_gutendocs_pattern_title' => 'A & B <1>'),
      102 => array('_gutendocs_pattern_title' => ''),
      103 => array(),
    );
    $titleCases = array(
      'override'    => array(100, false, true),
      'pattern'     => array(101, false, true),
      'empty'       => array(102, false, true),
      'unset'       => array(103, false, true),
      'nonSingular' => array(102, false, false),
      'admin'       => array(102, true, true),
    );
    $titleChecks = array();
    foreach ($titleCases as $label => $cfg) {
      $GLOBALS['__title_post_id'] = $cfg[0];
      $GLOBALS['__title_is_admin'] = $cfg[1];
      $GLOBALS['__title_is_singular'] = $cfg[2];
      $titleChecks[$label] = gutendocs_filter_document_title('WP Default');
    }

    echo json_encode(array(
      'futurePostarr' => $futurePostarr,
      'transitions' => $transitions,
      'pastArr' => $pastArr,
      'restFuture' => $restFuture,
      'restTransitions' => $restTransitions,
      'restExplicitFuture' => $restExplicitFuture,
      'restExpiredFuture' => $restExpiredFuture,
      'restNullDateFuture' => $restNullDateFuture,
      'zeroDateFuture' => gutendocs_is_future_mysql_date('0000-00-00 00:00:00', '0000-00-00 00:00:00'),
      'draftLocalFuture' => gutendocs_is_future_mysql_date('0000-00-00 00:00:00', $futureGmt),
      'gmtPrecedencePast' => gutendocs_is_future_mysql_date('2025-01-01 00:00:00', $futureGmt),
      'explicitFutureGmt' => $explicitFutureGmt,
      'nowTs' => time(),
      'titleChecks' => $titleChecks,
    ));
  `;
  const out = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  const parseUtc = (s) => Math.floor(Date.parse(`${s.replace(' ', 'T')}Z`) / 1000);

  assert.equal(out.futurePostarr.edit_date, true);
  assert.deepEqual(out.titleChecks, {
    override: 'Explicit &amp; &lt;Title&gt;',
    pattern: 'A &amp; B &lt;1&gt;',
    empty: '',
    unset: 'WP Default',
    nonSingular: 'WP Default',
    admin: 'WP Default',
  });
  assert.ok(parseUtc(out.futurePostarr.post_date_gmt) > out.nowTs + 86400 * 300);
  assert.equal(out.futurePostarr.post_date, out.futurePostarr.post_date_gmt);

  for (const status of ['publish', 'draft', 'pending', 'private']) {
    assert.deepEqual(out.transitions[status], {
      post_date: '2026-12-25 13:00:00',
      post_date_gmt: '2026-12-25 12:00:00',
      edit_date: true,
    });
    assert.equal(out.restTransitions[status].post_date, '2026-12-25 13:00:00');
    assert.equal(out.restTransitions[status].post_date_gmt, '2026-12-25 12:00:00');
    assert.equal(out.restTransitions[status].edit_date, true);
  }

  assert.deepEqual(out.pastArr, []);
  assert.equal(out.restFuture.edit_date, true);
  assert.ok(parseUtc(out.restFuture.post_date_gmt) > out.nowTs + 86400 * 300);
  assert.equal(out.restExplicitFuture.post_date_gmt, out.explicitFutureGmt);
  assert.equal(out.restExplicitFuture.edit_date, undefined);
  assert.equal(out.restExpiredFuture.edit_date, true);
  assert.ok(parseUtc(out.restExpiredFuture.post_date_gmt) > out.nowTs + 86400 * 300);
  assert.equal(out.restNullDateFuture.edit_date, true);
  assert.ok(parseUtc(out.restNullDateFuture.post_date_gmt) > out.nowTs + 86400 * 300);
  assert.equal(out.zeroDateFuture, false);
  assert.equal(out.draftLocalFuture, true);
  assert.equal(out.gmtPrecedencePast, false);
});

test('GD-49: import.php includes wp_navigation in stale theme post cleanup', () => {
  const phpScript = `
    $src = file_get_contents(${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'import.php'))});
    preg_match("/'post_type'\\s*=>\\s*array\\(([^\\)]+)\\)/", $src, $m);
    echo json_encode(array('match' => $m[1] ?? ''));
  `;
  const parsed = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  assert.match(parsed.match, /'wp_template'/);
  assert.match(parsed.match, /'wp_template_part'/);
  assert.match(parsed.match, /'wp_global_styles'/);
  assert.match(parsed.match, /'wp_navigation'/);
});

test('GD-49: site-editor.php normalizes portable URLs without prefix collisions and handles JSON-escaped slashes', () => {
  const phpScript = `
    define('ABSPATH', '/tmp/');
    $GLOBALS['__home'] = 'http://127.0.0.1:4123';
    function home_url($p = '') { return $GLOBALS['__home'] . $p; }
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'site-editor.php'))};

    $cases = array(
      'rootSlash' => gutendocs_normalize_portable_theme_markup('{"url":"http://127.0.0.1:4123/"}'),
      'rootNoSlash' => gutendocs_normalize_portable_theme_markup('{"url":"http://127.0.0.1:4123"}'),
      'rootFragment' => gutendocs_normalize_portable_theme_markup('<a href="http://127.0.0.1:4123#main">Main</a>'),
      'rootQuery' => gutendocs_normalize_portable_theme_markup('<a href="http://localhost:8080?s=docs">Search</a>'),
      'differentLoopbackPort' => gutendocs_normalize_portable_theme_markup('<a href="http://127.0.0.1:41230/other/">Other</a>'),
      'jsonEscapedPath' => gutendocs_normalize_portable_theme_markup('{"url":"http:\\/\\/127.0.0.1:4123\\/guide\\/intro\\/"}'),
      'jsonEscapedRoot' => gutendocs_normalize_portable_theme_markup('{"url":"http:\\/\\/127.0.0.1:4123"}'),
      'jsonEscapedOtherPort' => gutendocs_normalize_portable_theme_markup('{"url":"http:\\/\\/127.0.0.1:41230\\/other\\/"}'),
      'localhostDomainSafe' => gutendocs_normalize_portable_theme_markup('<a href="http://localhost.example.com/page/">Ext</a>'),
    );

    $GLOBALS['__home'] = 'http://dev-1:4123';
    $cases['tailscaleExact'] = gutendocs_normalize_portable_theme_markup('{"url":"http://dev-1:4123/guide/"}');
    $cases['tailscaleRoot'] = gutendocs_normalize_portable_theme_markup('{"url":"http://dev-1:4123"}');
    $cases['tailscaleNoPrefixCollision'] = gutendocs_normalize_portable_theme_markup('{"url":"http://dev-1:41230/other/"}');

    echo json_encode($cases);
  `;
  const out = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  assert.equal(out.rootSlash, '{"url":"/"}');
  assert.equal(out.rootNoSlash, '{"url":"/"}');
  assert.equal(out.rootFragment, '<a href="/#main">Main</a>');
  assert.equal(out.rootQuery, '<a href="/?s=docs">Search</a>');
  assert.equal(out.differentLoopbackPort, '<a href="/other/">Other</a>');
  assert.equal(out.jsonEscapedPath, '{"url":"/guide/intro/"}');
  assert.equal(out.jsonEscapedRoot, '{"url":"/"}');
  assert.equal(out.jsonEscapedOtherPort, '{"url":"/other/"}');
  assert.equal(out.localhostDomainSafe, '<a href="http://localhost.example.com/page/">Ext</a>');
  assert.equal(out.tailscaleExact, '{"url":"/guide/"}');
  assert.equal(out.tailscaleRoot, '{"url":"/"}');
  assert.equal(out.tailscaleNoPrefixCollision, '{"url":"http://dev-1:41230/other/"}');
});

test('GD-49: site-editor.php enforces block-theme guard, active-theme wp_theme scoping, and IPC error propagation', () => {
  const phpScript = `
    define('ABSPATH', '/tmp/');
    class WP_Post {
      public $ID, $post_type, $post_name, $post_content, $post_status;
      public function __construct($a) { foreach ($a as $k => $v) $this->$k = $v; }
    }
    class WP_Error {
      public $code, $message, $data;
      public function __construct($c, $m, $d = array()) { $this->code = $c; $this->message = $m; $this->data = $d; }
    }

    $GLOBALS['__is_block_theme'] = false;
    $GLOBALS['__stylesheet'] = 'gutendocs';
    $GLOBALS['__terms'] = array();
    $GLOBALS['__ipc_calls'] = array();
    $GLOBALS['__ipc_reply'] = array('status' => 'ok');
    $GLOBALS['__recorded_errors'] = array();

    function wp_is_block_theme() { return $GLOBALS['__is_block_theme']; }
    function get_stylesheet() { return $GLOBALS['__stylesheet']; }
    function wp_get_post_terms($id, $tax, $args = array()) { return $GLOBALS['__terms'][$id] ?? array(); }
    function is_wp_error($v) { return $v instanceof WP_Error; }
    function gutendocs_is_importing() { return false; }
    function wp_is_post_revision($id) { return false; }
    function wp_is_post_autosave($id) { return false; }
    function home_url($p = '') { return 'http://127.0.0.1:4123' . $p; }
    function gutendocs_sync_error($code, $msg, $status, $gd = array()) {
      return new WP_Error($code, $msg, array('status' => $status, 'gutendocs' => $gd));
    }
    function gutendocs_record_sync_error($err) { $GLOBALS['__recorded_errors'][] = $err; }
    function gutendocs_ipc_request($op, $key, $hash, $payload, $timeout) {
      $GLOBALS['__ipc_calls'][] = array('op' => $op, 'payload' => $payload);
      return $GLOBALS['__ipc_reply'];
    }

    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'site-editor.php'))};

    $tpl = new WP_Post(array('ID' => 10, 'post_type' => 'wp_template', 'post_name' => 'page', 'post_content' => '<p>Body</p>', 'post_status' => 'publish'));
    $part = new WP_Post(array('ID' => 11, 'post_type' => 'wp_template_part', 'post_name' => 'header', 'post_content' => '<p>Hdr</p>', 'post_status' => 'publish'));

    // 1. Classic theme (wp_is_block_theme === false) must not trigger IPC
    gutendocs_on_save_site_editor_template(10, $tpl, true);
    gutendocs_on_save_site_editor_template_part(11, $part, true);
    $afterClassic = count($GLOBALS['__ipc_calls']);

    // 2. Block theme active, but post belongs to another theme -> skipped
    $GLOBALS['__is_block_theme'] = true;
    $GLOBALS['__terms'][10] = array('twentytwentyfive');
    gutendocs_on_save_site_editor_template(10, $tpl, true);
    $afterOtherTheme = count($GLOBALS['__ipc_calls']);

    // 3. Post belongs to active theme -> persisted
    $GLOBALS['__terms'][10] = array('gutendocs');
    gutendocs_on_save_site_editor_template(10, $tpl, true);
    $afterActiveTheme = count($GLOBALS['__ipc_calls']);

    // 4. IPC failure records WP_Error with status 422 / 503 / 500
    $GLOBALS['__ipc_reply'] = array('status' => 'invalid', 'message' => 'Disallowed path');
    gutendocs_on_save_site_editor_template_part(11, $part, true);
    $GLOBALS['__ipc_reply'] = array('status' => 'timeout', 'message' => 'IPC timed out');
    gutendocs_on_save_site_editor_template_part(11, $part, true);
    $GLOBALS['__ipc_reply'] = array('status' => 'error', 'message' => 'Disk full');
    gutendocs_on_save_site_editor_template_part(11, $part, true);

    echo json_encode(array(
      'afterClassic' => $afterClassic,
      'afterOtherTheme' => $afterOtherTheme,
      'afterActiveTheme' => $afterActiveTheme,
      'errors' => array_map(fn($e) => array('code' => $e->code, 'message' => $e->message, 'status' => $e->data['status']), $GLOBALS['__recorded_errors']),
    ));
  `;
  const out = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  assert.equal(out.afterClassic, 0, 'classic themes must not persist Site Editor hooks');
  assert.equal(out.afterOtherTheme, 0, 'saves for non-active wp_theme must be ignored');
  assert.equal(out.afterActiveTheme, 1, 'saves for active wp_theme must persist');
  assert.deepEqual(out.errors, [
    { code: 'gutendocs_theme_save_failed', message: 'Disallowed path', status: 422 },
    { code: 'gutendocs_theme_save_failed', message: 'IPC timed out', status: 503 },
    { code: 'gutendocs_theme_save_failed', message: 'Disk full', status: 500 },
  ]);
});

test('GD-49: site-editor.php resolves nested navigation refs, URLs, empty menus, and active-theme templates via get_block_templates + parse_blocks', () => {
  const phpScript = `
    define('ABSPATH', '/tmp/');
    class WP_Post {
      public $ID, $post_type, $post_name, $post_content, $post_status;
      public function __construct($a) { foreach ($a as $k => $v) $this->$k = $v; }
    }

    // Minimal recursive Gutenberg block parser/serializer for unit tests
    function parse_blocks($markup) {
      $tokens = preg_split('/(<!--\\s*\\/?wp:[a-z0-9\\/-]+(?:\\s+\\{.*?\\})?\\s*\\/?-->)/s', $markup, -1, PREG_SPLIT_DELIM_CAPTURE | PREG_SPLIT_NO_EMPTY);
      $stack = array(array('innerBlocks' => array(), 'innerContent' => array(), 'innerHTML' => ''));
      foreach ($tokens as $tok) {
        if (preg_match('/^<!--\\s*wp:([a-z0-9\\/-]+)(?:\\s+(\\{.*?\\}))?\\s*(\\/)?-->$/s', $tok, $m)) {
          $name = strpos($m[1], '/') === false ? 'core/' . $m[1] : $m[1];
          $attrs = !empty($m[2]) ? (json_decode($m[2], true) ?: array()) : array();
          $blk = array('blockName' => $name, 'attrs' => $attrs, 'innerBlocks' => array(), 'innerHTML' => '', 'innerContent' => array());
          if (!empty($m[3])) {
            $top = count($stack) - 1;
            $stack[$top]['innerBlocks'][] = $blk;
            $stack[$top]['innerContent'][] = null;
          } else {
            $stack[] = $blk;
          }
        } elseif (preg_match('/^<!--\\s*\\/wp:[a-z0-9\\/-]+\\s*-->$/s', $tok)) {
          if (count($stack) > 1) {
            $blk = array_pop($stack);
            $top = count($stack) - 1;
            $stack[$top]['innerBlocks'][] = $blk;
            $stack[$top]['innerContent'][] = null;
          }
        } else {
          $top = count($stack) - 1;
          $stack[$top]['innerHTML'] .= $tok;
          $stack[$top]['innerContent'][] = $tok;
        }
      }
      return $stack[0]['innerBlocks'];
    }
    function serialize_blocks($blocks) {
      $out = '';
      foreach ($blocks as $b) {
        if (!is_array($b) || empty($b['blockName'])) continue;
        $short = strpos($b['blockName'], 'core/') === 0 ? substr($b['blockName'], 5) : $b['blockName'];
        $attrs = !empty($b['attrs']) ? ' ' . json_encode($b['attrs'], JSON_UNESCAPED_SLASHES) : '';
        if (empty($b['innerBlocks']) && '' === trim((string)($b['innerHTML'] ?? ''))) {
          $out .= "<!-- wp:{$short}{$attrs} /-->";
        } else {
          $inner = serialize_blocks($b['innerBlocks'] ?? array());
          $out .= "<!-- wp:{$short}{$attrs} -->{$inner}<!-- /wp:{$short} -->";
        }
      }
      return $out;
    }

    $GLOBALS['__posts'] = array(
      42 => new WP_Post(array(
        'ID' => 42,
        'post_type' => 'wp_navigation',
        'post_name' => 'main-nav',
        'post_status' => 'publish',
        'post_content' => '<!-- wp:home-link {"label":"Home","url":"http://127.0.0.1:4123"} /-->'
          . '<!-- wp:navigation-link {"label":"Guide","url":"http://127.0.0.1:4123/guide/"} /-->'
          . '<!-- wp:navigation-submenu {"label":"More","url":"http://127.0.0.1:4123/more/"} --><!-- wp:navigation-link {"label":"API","url":"http://127.0.0.1:4123/api/"} /--><!-- /wp:navigation-submenu -->',
      )),
      43 => new WP_Post(array(
        'ID' => 43,
        'post_type' => 'wp_navigation',
        'post_name' => 'empty-nav',
        'post_status' => 'publish',
        'post_content' => "   \n  ",
      )),
      44 => new WP_Post(array(
        'ID' => 44,
        'post_type' => 'wp_navigation',
        'post_name' => 'cyclic-nav',
        'post_status' => 'publish',
        'post_content' => '<!-- wp:navigation {"ref":44} /-->',
      )),
    );
    $GLOBALS['__block_templates'] = array(
      'wp_template' => array(
        (object) array('slug' => 'other', 'theme' => 'gutendocs', 'source' => 'theme', 'content' => '<!-- wp:navigation {"ref":420} /-->'),
      ),
      'wp_template_part' => array(
        (object) array('slug' => 'header', 'theme' => 'gutendocs', 'source' => 'custom', 'content' => '<!-- wp:group --><!-- wp:navigation {"layout":{"type":"flex"},"ref": 42} /--><!-- /wp:group -->'),
        (object) array('slug' => 'footer', 'theme' => 'gutendocs', 'source' => 'theme', 'content' => '<!-- wp:group {"tagName":"footer"} --><!-- wp:navigation {"ref": 42} /--><!-- /wp:group -->'),
        (object) array('slug' => 'other-theme', 'theme' => 'twentytwentyfive', 'source' => 'custom', 'content' => '<!-- wp:navigation {"ref":42} /-->'),
        (object) array('slug' => 'plugin-part', 'theme' => 'gutendocs', 'source' => 'plugin', 'content' => '<!-- wp:navigation {"ref":42} /-->'),
        (object) array('slug' => 'sidebar', 'theme' => 'gutendocs', 'source' => 'custom', 'content' => '<!-- wp:paragraph --><p>Navigation removed in DB</p><!-- /wp:paragraph -->'),
      ),
    );
    $GLOBALS['__persisted'] = array();

    function home_url($p = '') { return 'http://127.0.0.1:4123' . $p; }
    function wp_is_block_theme() { return true; }
    function get_stylesheet() { return 'gutendocs'; }
    function gutendocs_is_importing() { return false; }
    function wp_is_post_revision($id) { return false; }
    function wp_is_post_autosave($id) { return false; }
    function get_post($id) { return $GLOBALS['__posts'][(int)$id] ?? null; }
    function get_block_templates($query = array(), $type = 'wp_template') { return $GLOBALS['__block_templates'][$type] ?? array(); }
    function gutendocs_ipc_request($op, $key, $hash, $payload, $timeout) {
      $GLOBALS['__persisted'][] = $payload['files'];
      return array('status' => 'ok');
    }

    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'site-editor.php'))};

    gutendocs_on_save_site_editor_navigation(42, $GLOBALS['__posts'][42], true);
    $emptyResolved = gutendocs_resolve_portable_navigation_blocks('<!-- wp:navigation {"ref":43} /-->');
    $cyclicResolved = gutendocs_resolve_portable_navigation_blocks('<!-- wp:navigation {"ref":44} /-->');

    echo json_encode(array(
      'persisted' => $GLOBALS['__persisted'],
      'emptyResolved' => $emptyResolved,
      'cyclicResolved' => $cyclicResolved,
      'matches420' => gutendocs_markup_references_navigation_ref('<!-- wp:navigation {"ref":420} /-->', 42),
      'matchesSpaced42' => gutendocs_markup_references_navigation_ref('<!-- wp:group --><!-- wp:navigation {"ref": 42} /--><!-- /wp:group -->', 42),
    ));
  `;
  const out = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  assert.equal(out.matches420, false, 'ref 42 must not match ref 420');
  assert.equal(out.matchesSpaced42, true, 'spaced nested ref 42 must match');
  assert.equal(out.emptyResolved, '<!-- wp:navigation /-->');
  assert.equal(out.cyclicResolved, '<!-- wp:navigation --><!-- wp:navigation /--><!-- /wp:navigation -->');

  assert.equal(out.persisted.length, 1);
  const byPath = Object.fromEntries(out.persisted[0].map((f) => [f.path, f.content]));
  assert.deepEqual(Object.keys(byPath).sort(), ['parts/footer.html', 'parts/header.html']);
  for (const html of Object.values(byPath)) {
    assert.doesNotMatch(html, /"ref"\s*:/);
    assert.doesNotMatch(html, /127\.0\.0\.1/);
    assert.match(html, /"url":"\/"/);
    assert.match(html, /"url":"\/guide\/"/);
    assert.match(html, /"url":"\/more\/"/);
    assert.match(html, /"url":"\/api\/"/);
  }
});

test('GD-49: site-editor.php preserves theme CSS idempotently and flattens origin-keyed preset maps into schema-valid theme.json', () => {
  const themeDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gs-theme-'));
  const baseThemeJson = {
    $schema: 'https://schemas.wp.org/wp/6.6/theme.json',
    version: 3,
    settings: {
      color: {
        palette: [
          { slug: 'paper', name: 'Paper', color: '#ffffff' },
          { slug: 'accent', name: 'Accent', color: '#0f52ba' },
        ],
        gradients: [{ slug: 'soft', name: 'Soft', gradient: 'linear-gradient(#fff,#eee)' }],
        duotone: [{ slug: 'mono', name: 'Mono', colors: ['#000', '#fff'] }],
      },
      typography: {
        fontSizes: [{ slug: 'base', name: 'Base', size: '1rem', fluid: false }],
        fontFamilies: [{ slug: 'sans', name: 'Sans', fontFamily: 'sans-serif' }],
      },
      spacing: {
        spacingSizes: [{ slug: '20', name: 'XS', size: '0.5rem' }],
      },
      shadow: {
        presets: [{ slug: 'subtle', name: 'Subtle', shadow: '0 1px 2px #0002' }],
      },
      blocks: {
        'core/button': {
          color: {
            palette: [{ slug: 'btn-primary', name: 'Primary', color: '#0f52ba' }],
          },
        },
      },
    },
    styles: {
      color: { background: '#ffffff', text: '#111111' },
      css: 'body { margin: 0; }',
      blocks: {
        'core/button': {
          css: '& { font-weight: 600; }',
        },
      },
    },
  };
  writeFileSync(path.join(themeDir, 'theme.json'), JSON.stringify(baseThemeJson, null, 2) + '\n');

  try {
    const phpScript = `
      define('ABSPATH', '/tmp/');
      class WP_Post {
        public $ID, $post_type, $post_name, $post_content, $post_status;
        public function __construct($a) { foreach ($a as $k => $v) $this->$k = $v; }
      }
      $GLOBALS['__meta'] = array();
      function wp_is_block_theme() { return true; }
      function get_stylesheet() { return 'gutendocs'; }
      function get_stylesheet_directory() { return ${JSON.stringify(themeDir)}; }
      function wp_get_post_terms($id, $tax, $args = array()) { return array('gutendocs'); }
      function gutendocs_is_importing() { return false; }
      function wp_is_post_revision($id) { return false; }
      function wp_is_post_autosave($id) { return false; }
      function get_post_meta($id, $k, $s = true) { return $GLOBALS['__meta'][$id][$k] ?? ''; }
      function update_post_meta($id, $k, $v) { $GLOBALS['__meta'][$id][$k] = $v; return true; }
      function wp_json_encode($v, $f = 0) { return json_encode($v, $f); }
      function gutendocs_ipc_request($op, $key, $hash, $payload, $timeout) {
        foreach ($payload['files'] as $f) {
          file_put_contents(${JSON.stringify(themeDir)} . '/' . $f['path'], $f['content']);
        }
        return array('status' => 'ok');
      }

      require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'site-editor.php'))};

      // Save 1: origin-keyed presets + WP 7.2 inherited CSS + appended rule + block CSS + lower version + isGlobalStylesUserThemeJSON
      $save1 = array(
        'version' => 2,
        'isGlobalStylesUserThemeJSON' => true,
        'settings' => array(
          'color' => array(
            'palette' => array(
              'theme' => array(array('slug' => 'accent', 'name' => 'Accent', 'color' => '#cc0000')),
              'custom' => array(array('slug' => 'gold', 'name' => 'Gold', 'color' => '#eab308')),
            ),
            'gradients' => array('custom' => array(array('slug' => 'warm', 'name' => 'Warm', 'gradient' => 'linear-gradient(#f00,#ff0)'))),
            'duotone' => array('custom' => array(array('slug' => 'ink', 'name' => 'Ink', 'colors' => array('#111', '#eee')))),
          ),
          'typography' => array(
            'fontSizes' => array('theme' => array(array('slug' => 'base', 'size' => '1.0625rem'))),
            'fontFamilies' => array('custom' => array(array('slug' => 'serif', 'name' => 'Serif', 'fontFamily' => 'Georgia, serif'))),
          ),
          'spacing' => array(
            'spacingSizes' => array('custom' => array(array('slug' => '30', 'name' => 'SM', 'size' => '1rem'))),
          ),
          'shadow' => array(
            'presets' => array('custom' => array(array('slug' => 'deep', 'name' => 'Deep', 'shadow' => '0 8px 24px #0004'))),
          ),
          'blocks' => array(
            'core/button' => array(
              'color' => array(
                'palette' => array(
                  'theme' => array(array('slug' => 'btn-primary', 'color' => '#111111')),
                  'custom' => array(array('slug' => 'btn-alt', 'name' => 'Alt', 'color' => '#22c55e')),
                ),
              ),
            ),
          ),
        ),
        'styles' => array(
          'css' => "body { margin: 0; }\r\n.custom-banner { color: red; }",
          'blocks' => array('core/button' => array('css' => "& { font-weight: 600; }\n& { letter-spacing: 0.02em; }")),
        ),
      );
      $post = new WP_Post(array('ID' => 77, 'post_type' => 'wp_global_styles', 'post_name' => 'wp-global-styles-gutendocs', 'post_status' => 'publish', 'post_content' => json_encode($save1)));
      gutendocs_on_save_site_editor_global_styles(77, $post, true);
      $after1 = file_get_contents(${JSON.stringify(themeDir)} . '/theme.json');

      // Save 2: repeat identical save -> byte-identical (no duplicate CSS or presets)
      gutendocs_on_save_site_editor_global_styles(77, $post, true);
      $after2 = file_get_contents(${JSON.stringify(themeDir)} . '/theme.json');

      // Save 3 (simulated restart): edit only non-CSS styles with nested empty objects {} -> leaves styles.css untouched & prunes empty objects
      $save3 = array(
        'version' => 3,
        'isGlobalStylesUserThemeJSON' => true,
        'settings' => new stdClass(),
        'styles' => array(
          'color' => array('background' => '#fafafa'),
          'elements' => new stdClass(),
          'blocks' => array('core/paragraph' => array('typography' => new stdClass())),
        ),
      );
      $postRestart = new WP_Post(array('ID' => 88, 'post_type' => 'wp_global_styles', 'post_name' => 'wp-global-styles-gutendocs', 'post_status' => 'publish', 'post_content' => json_encode($save3)));
      gutendocs_on_save_site_editor_global_styles(88, $postRestart, true);
      $afterRestartColor = json_decode(file_get_contents(${JSON.stringify(themeDir)} . '/theme.json'), true);

      // Save 4: user deletes added rules back to clean base CSS -> removes user additions with zero stale resurrection
      $postReverted = new WP_Post(array('ID' => 88, 'post_type' => 'wp_global_styles', 'post_name' => 'wp-global-styles-gutendocs', 'post_status' => 'publish', 'post_content' => json_encode(array(
        'version' => 3,
        'styles' => array(
          'css' => 'body { margin: 0; }',
          'blocks' => array('core/button' => array('css' => '& { font-weight: 600; }')),
        ),
      ))));
      gutendocs_on_save_site_editor_global_styles(88, $postReverted, true);
      $afterReverted = json_decode(file_get_contents(${JSON.stringify(themeDir)} . '/theme.json'), true);

      // Save 5: explicit clear to empty/whitespace unsets styles.css and block css without resurrecting prior rules
      $postEmptyCss = new WP_Post(array('ID' => 88, 'post_type' => 'wp_global_styles', 'post_name' => 'wp-global-styles-gutendocs', 'post_status' => 'publish', 'post_content' => json_encode(array(
        'version' => 3,
        'styles' => array(
          'css' => '   ',
          'blocks' => array('core/button' => array('css' => '')),
        ),
      ))));
      gutendocs_on_save_site_editor_global_styles(88, $postEmptyCss, true);
      $afterEmptyCss = json_decode(file_get_contents(${JSON.stringify(themeDir)} . '/theme.json'), true);

      echo json_encode(array(
        'after1' => json_decode($after1, true),
        'idempotent' => $after1 === $after2,
        'afterRestartColor' => $afterRestartColor,
        'afterReverted' => $afterReverted,
        'afterEmptyCss' => $afterEmptyCss,
      ));
    `;
    const out = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
    assert.equal(out.idempotent, true, 'repeated global styles save must be byte-identical');
    assert.equal(out.after1.$schema, 'https://schemas.wp.org/wp/6.6/theme.json');
    assert.equal(out.after1.version, 3);
    assert.equal(out.after1.isGlobalStylesUserThemeJSON, undefined);

    // Flat schema-valid preset arrays with merged theme overrides + preserved base + custom presets
    assert.deepEqual(out.after1.settings.color.palette, [
      { slug: 'paper', name: 'Paper', color: '#ffffff' },
      { slug: 'accent', name: 'Accent', color: '#cc0000' },
      { slug: 'gold', name: 'Gold', color: '#eab308' },
    ]);
    assert.equal(out.after1.settings.color.gradients.length, 2);
    assert.equal(out.after1.settings.color.duotone.length, 2);
    assert.deepEqual(out.after1.settings.typography.fontSizes, [
      { slug: 'base', name: 'Base', size: '1.0625rem', fluid: false },
    ]);
    assert.equal(out.after1.settings.typography.fontFamilies.length, 2);
    assert.equal(out.after1.settings.spacing.spacingSizes.length, 2);
    assert.equal(out.after1.settings.shadow.presets.length, 2);
    assert.deepEqual(out.after1.settings.blocks['core/button'].color.palette, [
      { slug: 'btn-primary', name: 'Primary', color: '#111111' },
      { slug: 'btn-alt', name: 'Alt', color: '#22c55e' },
    ]);

    // Theme base CSS + appended rule stored cleanly once (CRLF normalized, no markers)
    assert.equal(out.after1.styles.css, 'body { margin: 0; }\n.custom-banner { color: red; }');
    assert.equal(out.after1.styles.blocks['core/button'].css, '& { font-weight: 600; }\n& { letter-spacing: 0.02em; }');

    // Restart + unrelated color edit keeps persisted CSS, does not wipe settings, and prunes nested empty objects
    assert.equal(out.afterRestartColor.styles.color.background, '#fafafa');
    assert.equal(out.afterRestartColor.styles.elements, undefined);
    assert.equal(out.afterRestartColor.styles.blocks['core/paragraph'], undefined);
    assert.equal(out.afterRestartColor.styles.css, 'body { margin: 0; }\n.custom-banner { color: red; }');
    assert.equal(out.afterRestartColor.settings.color.palette.length, 3);

    // Deleting user additions back to base CSS persists clean base without resurrecting removed rules
    assert.equal(out.afterReverted.styles.css, 'body { margin: 0; }');
    assert.equal(out.afterReverted.styles.blocks['core/button'].css, '& { font-weight: 600; }');

    // Explicit clear to empty/whitespace removes styles.css and prunes empty block CSS entries cleanly
    assert.equal(out.afterEmptyCss.styles.css, undefined);
    assert.equal(out.afterEmptyCss.styles.blocks, undefined);
    assert.equal(out.afterEmptyCss.styles.color.background, '#fafafa');
  } finally {
    rmSync(themeDir, { recursive: true, force: true });
  }
});

test('GD-49: site-editor.php skips empty placeholder wp_global_styles inserts before Save', () => {
  const themeDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gs-placeholder-'));
  writeFileSync(
    path.join(themeDir, 'theme.json'),
    JSON.stringify(
      {
        $schema: 'https://schemas.wp.org/wp/6.6/theme.json',
        version: 3,
        styles: { css: 'body { margin: 0; }' },
      },
      null,
      2,
    ) + '\n',
  );

  try {
    const phpScript = `
      define('ABSPATH', '/tmp/');
      class WP_Post {
        public $ID, $post_type, $post_name, $post_content, $post_status;
        public function __construct($a) { foreach ($a as $k => $v) $this->$k = $v; }
      }
      $GLOBALS['__ipc_calls'] = 0;
      function wp_is_block_theme() { return true; }
      function get_stylesheet() { return 'gutendocs'; }
      function get_stylesheet_directory() { return ${JSON.stringify(themeDir)}; }
      function wp_get_post_terms($id, $tax, $args = array()) { return array('gutendocs'); }
      function gutendocs_is_importing() { return false; }
      function wp_is_post_revision($id) { return false; }
      function wp_is_post_autosave($id) { return false; }
      function wp_json_encode($v, $f = 0) { return json_encode($v, $f); }
      function gutendocs_ipc_request($op, $key, $hash, $payload, $timeout) {
        $GLOBALS['__ipc_calls']++;
        foreach ($payload['files'] as $f) {
          file_put_contents(${JSON.stringify(themeDir)} . '/' . $f['path'], $f['content']);
        }
        return array('status' => 'ok');
      }

      require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'site-editor.php'))};

      // Placeholder payloads created automatically when opening Site Editor must NOT trigger IPC
      $placeholders = array(
        '{"version":3,"isGlobalStylesUserThemeJSON":true}',
        '{"$schema":"https://schemas.wp.org/trunk/theme.json","version":3,"isGlobalStylesUserThemeJSON":true,"styles":{},"settings":{}}',
        '{"version":3,"isGlobalStylesUserThemeJSON":true,"styles":{"color":{},"blocks":{"core/paragraph":{}}},"settings":{"color":{}}}',
      );
      foreach ($placeholders as $raw) {
        $p = new WP_Post(array('ID' => 50, 'post_type' => 'wp_global_styles', 'post_name' => 'wp-global-styles-gutendocs', 'post_status' => 'publish', 'post_content' => $raw));
        gutendocs_on_save_site_editor_global_styles(50, $p, false);
      }
      $afterPlaceholders = $GLOBALS['__ipc_calls'];

      // A real customization triggers IPC once
      $real = new WP_Post(array('ID' => 50, 'post_type' => 'wp_global_styles', 'post_name' => 'wp-global-styles-gutendocs', 'post_status' => 'publish', 'post_content' => '{"version":3,"isGlobalStylesUserThemeJSON":true,"styles":{"color":{"background":"#fafafa"}}}'));
      gutendocs_on_save_site_editor_global_styles(50, $real, true);
      $afterReal = $GLOBALS['__ipc_calls'];

      // Reopen-then-clear-to-empty on a theme with saved user CSS MUST invoke IPC and unset styles.css cleanly
      file_put_contents(${JSON.stringify(themeDir)} . '/theme.json', json_encode(array(
        '$schema' => 'https://schemas.wp.org/wp/6.6/theme.json',
        'version' => 3,
        'styles' => array(
          'color' => array('background' => '#ffffff'),
          'css' => '.my-rule { color: red; }',
          'blocks' => array('core/button' => array('css' => '& { border: 1px solid red; }')),
        ),
      ), JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES) . "\\n");

      $clearRoot = new WP_Post(array('ID' => 51, 'post_type' => 'wp_global_styles', 'post_name' => 'wp-global-styles-gutendocs', 'post_status' => 'publish', 'post_content' => '{"version":3,"styles":{"css":""}}'));
      gutendocs_on_save_site_editor_global_styles(51, $clearRoot, true);
      $afterClearRoot = $GLOBALS['__ipc_calls'];
      $diskAfterClearRoot = json_decode(file_get_contents(${JSON.stringify(themeDir)} . '/theme.json'), true);

      $clearBlock = new WP_Post(array('ID' => 51, 'post_type' => 'wp_global_styles', 'post_name' => 'wp-global-styles-gutendocs', 'post_status' => 'publish', 'post_content' => '{"version":3,"styles":{"blocks":{"core/button":{"css":""}}}}'));
      gutendocs_on_save_site_editor_global_styles(51, $clearBlock, true);
      $afterClearBlock = $GLOBALS['__ipc_calls'];
      $diskAfterClearBlock = json_decode(file_get_contents(${JSON.stringify(themeDir)} . '/theme.json'), true);

      echo json_encode(array(
        'afterPlaceholders' => $afterPlaceholders,
        'afterReal' => $afterReal,
        'afterClearRoot' => $afterClearRoot,
        'diskAfterClearRoot' => $diskAfterClearRoot,
        'afterClearBlock' => $afterClearBlock,
        'diskAfterClearBlock' => $diskAfterClearBlock,
      ));
    `;
    const out = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
    assert.equal(out.afterPlaceholders, 0, 'opening Site Editor placeholder wp_global_styles must not invoke save-theme IPC');
    assert.equal(out.afterReal, 1);
    assert.equal(out.afterClearRoot, 2, 'explicit styles.css="" clear must invoke save-theme IPC');
    assert.equal(out.diskAfterClearRoot.styles.css, undefined, 'cleared styles.css must not resurrect .my-rule');
    assert.equal(out.diskAfterClearRoot.styles.blocks['core/button'].css, '& { border: 1px solid red; }');
    assert.equal(out.afterClearBlock, 3, 'explicit block css="" clear must invoke save-theme IPC');
    assert.equal(out.diskAfterClearBlock.styles.blocks, undefined, 'cleared block css must prune empty blocks entry');
    assert.equal(out.diskAfterClearBlock.styles.color.background, '#ffffff');
  } finally {
    rmSync(themeDir, { recursive: true, force: true });
  }
});

test('GD-49: theme.json CSS merge follows native WP 7.2 semantics without duplication or stale-rule resurrection', () => {
  const phpScript = `
    define('ABSPATH', '/tmp/');
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'site-editor.php'))};

    $baseCss = '*, *::before, *::after { box-sizing: border-box; } body { margin: 0; color: #12161f; } .gd-site-header { position: sticky; top: 0; }';
    $base = array(
      'version' => 3,
      'styles' => array(
        'css' => $baseCss,
        'blocks' => array('core/button' => array('css' => '& { font-weight: 600; }')),
      ),
    );

    // 1. Append a new rule to inherited base_css (zero duplication, valid CSS)
    $appended = gutendocs_merge_theme_json_recursive($base, array(
      'styles' => array('css' => $baseCss . "\\r\\n.custom-callout { border-left: 4px solid #0f52ba; }"),
    ));

    // 2. Change a bundled rule in place (user edit preserved, zero duplication)
    $editedInPlace = gutendocs_merge_theme_json_recursive($base, array(
      'styles' => array('css' => str_replace('color: #12161f;', 'color: #222222;', $baseCss)),
    ));

    // 3. Repeat save after reopening from previously saved theme.json, removing/replacing a rule -> zero duplication & no stale resurrection
    $reopenedEdited = gutendocs_merge_theme_json_recursive($appended, array(
      'styles' => array('css' => $baseCss . "\\n.replacement-rule { opacity: 0.9; }"),
    ));

    // 4. Clearing user additions:
    // 4a. Deleting added rule back to base_css
    $deletedBackToBase = gutendocs_merge_theme_json_recursive($appended, array(
      'styles' => array('css' => $baseCss),
    ));
    // 4b. Clearing textarea to "" removes styles.css & block css cleanly (no stale rule resurrection)
    $clearedToEmpty = gutendocs_merge_theme_json_recursive($base, array(
      'styles' => array('css' => '   ', 'blocks' => array('core/button' => array('css' => ''))),
    ));
    // 4c. Clearing textarea to "" when base has no css also unsets empty css key cleanly
    $clearedNoBase = gutendocs_merge_theme_json_recursive(
      array('version' => 3, 'styles' => array('color' => array('background' => '#fff'))),
      array('styles' => array('css' => '', 'blocks' => array('core/quote' => array('css' => '  '))))
    );
    // 4d. Editing only non-CSS styles leaves styles.css and block css untouched
    $nonCssOnly = gutendocs_merge_theme_json_recursive($appended, array(
      'styles' => array('color' => array('background' => '#f4efe6')),
    ));

    // 5. Block-level styles.blocks.*.css follows the same native rule
    $blockEdited = gutendocs_merge_theme_json_recursive($base, array(
      'styles' => array('blocks' => array('core/button' => array('css' => '& { font-weight: 700; }'))),
    ));

    echo json_encode(array(
      'baseCss' => $baseCss,
      'appendedCss' => $appended['styles']['css'],
      'editedInPlaceCss' => $editedInPlace['styles']['css'],
      'reopenedEditedCss' => $reopenedEdited['styles']['css'],
      'deletedBackToBaseCss' => $deletedBackToBase['styles']['css'],
      'clearedToEmpty' => $clearedToEmpty,
      'clearedNoBase' => $clearedNoBase,
      'nonCssOnlyRoot' => $nonCssOnly['styles']['css'],
      'nonCssOnlyBlock' => $nonCssOnly['styles']['blocks']['core/button']['css'],
      'blockEditedCss' => $blockEdited['styles']['blocks']['core/button']['css'],
    ));
  `;
  const out = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));

  assert.equal(out.appendedCss, `${out.baseCss}\n.custom-callout { border-left: 4px solid #0f52ba; }`);
  assert.equal(out.appendedCss.split('.gd-site-header').length - 1, 1);

  assert.match(out.editedInPlaceCss, /color: #222222;/);
  assert.equal(out.editedInPlaceCss.split('.gd-site-header').length - 1, 1);

  assert.equal(out.reopenedEditedCss, `${out.baseCss}\n.replacement-rule { opacity: 0.9; }`);
  assert.doesNotMatch(out.reopenedEditedCss, /custom-callout/, 'removed rule must not resurrect');
  assert.equal(out.reopenedEditedCss.split('.gd-site-header').length - 1, 1);

  assert.equal(out.deletedBackToBaseCss, out.baseCss);
  assert.equal(out.clearedToEmpty.styles, undefined);
  assert.equal(out.clearedNoBase.styles.css, undefined);
  assert.equal(out.clearedNoBase.styles.blocks, undefined);
  assert.equal(out.nonCssOnlyRoot, `${out.baseCss}\n.custom-callout { border-left: 4px solid #0f52ba; }`);
  assert.equal(out.nonCssOnlyBlock, '& { font-weight: 600; }');
  assert.equal(out.blockEditedCss, '& { font-weight: 700; }');
});

test('GD-33: footnotes PHP bridge registers missing meta, slashes projection, repairs stale reconcile rows, and forwards REST meta cleanly', () => {
  const expectedFnRaw = JSON.stringify([{ id: 'fn1', content: '<em>Café</em> "quoted" &amp; C:\\path' }]);
  const phpScript = `
    define('ABSPATH', '/tmp/');
    class WP_Post {
      public $ID, $post_type, $post_name, $post_title, $post_content, $post_status, $menu_order = 0, $post_parent = 0, $post_date = '', $post_date_gmt = '';
      public function __construct($a) { foreach ($a as $k => $v) $this->$k = $v; }
    }
    class WP_REST_Request implements ArrayAccess {
      private $params;
      public function __construct($params = array()) { $this->params = $params; }
      public function get_route() { return '/wp/v2/guides/10'; }
      public function get_param($k) { return $this->params[$k] ?? null; }
      public function has_param($k) { return array_key_exists($k, $this->params); }
      public function get_header($k) { return null; }
      public function offsetExists($k): bool { return array_key_exists($k, $this->params); }
      #[\ReturnTypeWillChange]
      public function offsetGet($k) { return $this->params[$k] ?? null; }
      public function offsetSet($k, $v): void { $this->params[$k] = $v; }
      public function offsetUnset($k): void { unset($this->params[$k]); }
    }
    class WP_REST_Response {
      public $data, $status;
      public function __construct($d, $s = 200) { $this->data = $d; $this->status = $s; }
    }
    class WP_Error {
      public $code, $message, $data;
      public function __construct($c, $m, $d = array()) { $this->code = $c; $this->message = $m; $this->data = $d; }
      public function get_error_message() { return $this->message; }
    }

    $GLOBALS['__registered_meta'] = array();
    $GLOBALS['__existing_meta'] = array('post' => array('footnotes' => true));
    $GLOBALS['__post_meta'] = array();
    $GLOBALS['__posts'] = array();
    $GLOBALS['__ipc_calls'] = array();
    $GLOBALS['__thumbnails'] = array();

    function gutendocs_bridge_config() {
      return array(
        'mode' => 'edit',
        'contentTypes' => array(
          array('folder' => 'pages', 'type' => 'page', 'hierarchical' => true),
          array('folder' => 'posts', 'type' => 'post', 'hierarchical' => false),
          array('folder' => 'guides', 'type' => 'guide', 'hierarchical' => true),
        ),
      );
    }
    function gutendocs_bridge_mode() { return 'edit'; }
    function gutendocs_is_importing() { return !empty($GLOBALS['gutendocs_importing']); }
    function gutendocs_valid_document_statuses() { return array('publish', 'draft', 'private', 'pending', 'future'); }
    function gutendocs_normalize_post_status($s) { return is_string($s) && $s !== '' ? $s : 'publish'; }
    function gutendocs_apply_status_date_fields(&$postarr, $status, $existing = null) {}
    function post_type_exists($pt) { return in_array($pt, array('page', 'post', 'guide'), true); }
    function registered_meta_key_exists($obj, $key, $pt) { return !empty($GLOBALS['__existing_meta'][$pt][$key]); }
    function post_type_supports($pt, $f) { return $pt !== 'guide' ? true : ($f === 'revisions'); }
    function register_post_meta($pt, $key, $args) { $GLOBALS['__registered_meta'][$pt][$key] = $args; }
    function wp_json_encode($v) { return json_encode($v); }
    function wp_slash($v) {
      if (is_array($v)) return array_map('wp_slash', $v);
      return is_string($v) ? addslashes($v) : $v;
    }
    function wp_unslash($v) {
      if (is_array($v)) return array_map('wp_unslash', $v);
      return is_string($v) ? stripslashes($v) : $v;
    }
    function update_post_meta($id, $k, $v) {
      // Simulate real WordPress update_post_meta() calling wp_unslash() on incoming value
      $GLOBALS['__post_meta'][$id][$k] = wp_unslash($v);
      return true;
    }
    function get_post_meta($id, $k, $single = false) { return $GLOBALS['__post_meta'][$id][$k] ?? ''; }
    function delete_post_meta($id, $k) { unset($GLOBALS['__post_meta'][$id][$k]); return true; }
    function get_post_thumbnail_id($id) { return $GLOBALS['__thumbnails'][$id] ?? 0; }
    function set_post_thumbnail($id, $t) { $GLOBALS['__thumbnails'][$id] = $t; return true; }
    function delete_post_thumbnail($id) { unset($GLOBALS['__thumbnails'][$id]); return true; }
    function get_post($id) { return $GLOBALS['__posts'][$id] ?? null; }
    function wp_is_post_revision($id) { return false; }
    function wp_is_post_autosave($id) { return false; }
    function is_post_type_hierarchical($pt) { return $pt !== 'post'; }
    function sanitize_title($s) { return strtolower(preg_replace('/[^a-z0-9-]+/i', '-', trim($s))); }
    function kses_remove_filters() {}
    function kses_init_filters() {}
    function is_wp_error($v) { return $v instanceof WP_Error; }
    function wp_update_post($arr, $wp_err = false) {
      $arr = wp_unslash($arr);
      $id = (int) $arr['ID'];
      foreach ($arr as $k => $v) { $GLOBALS['__posts'][$id]->$k = $v; }
      return $id;
    }
    function gutendocs_ipc_request($op, $key, $hash, $payload, $timeout) {
      $GLOBALS['__ipc_calls'][] = array('op' => $op, 'key' => $key, 'payload' => $payload);
      return array('status' => 'ok', 'key' => $key, 'currentHash' => str_repeat('b', 64), 'document' => array('metadata' => $payload['metadata'], 'postContent' => $payload['postContent'] ?? ''));
    }

    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'import.php'))};
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'document-metadata.php'))};
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'reconcile.php'))};
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'sync.php'))};

    // 1. Footnotes registration registers only on missing managed types (page, guide; skips post)
    gutendocs_register_footnotes_post_meta();

    // 2. Projection slashes quotes, backslashes, HTML, Unicode cleanly so WP wp_unslash preserves exact string
    $fnRaw = ${JSON.stringify(expectedFnRaw)};
    $doc = array(
      'key' => 'guides/install',
      'wpType' => 'guide',
      'slug' => 'install',
      'route' => '/guides/install/',
      'baseHash' => str_repeat('a', 64),
      'postContent' => '<p>Body</p>',
      'metadata' => array('title' => 'Install', 'status' => 'publish', 'order' => 0, 'footnotes' => $fnRaw),
    );
    $GLOBALS['__posts'][10] = new WP_Post(array(
      'ID' => 10, 'post_type' => 'guide', 'post_name' => 'install',
      'post_title' => 'Install', 'post_content' => '<p>Body</p>', 'post_status' => 'publish',
    ));
    gutendocs_apply_document_metadata_projection(10, $doc);
    $storedFn = get_post_meta(10, 'footnotes', true);
    $hasRemovedMeta = isset($GLOBALS['__post_meta'][10]['_gutendocs_metadata']);

    // 3. Reconcile skips when footnotes matches, but repairs same-hash post when footnotes meta is stale
    $map = array('guides/install' => 10);
    $reconcileSame = gutendocs_upsert_projected_document($doc, $map);
    $GLOBALS['__post_meta'][10]['footnotes'] = '[{"id":"stale","content":"old"}]';
    $reconcileStale = gutendocs_upsert_projected_document($doc, $map);
    $repairedFn = get_post_meta(10, 'footnotes', true);

    // Clearing footnotes on authoritative absence deletes post meta
    $docNoFn = $doc;
    unset($docNoFn['metadata']['footnotes']);
    gutendocs_apply_document_metadata_projection(10, $docNoFn);
    $clearedFn = get_post_meta(10, 'footnotes', true);

    // 4. REST after-insert forwards meta.footnotes ONLY when key is present in request meta
    $GLOBALS['__post_meta'][10]['footnotes'] = $fnRaw;
    gutendocs_begin_pending_rest_write(array('post_id' => 10, 'post_type' => 'guide', 'base_hash' => str_repeat('a', 64)));
    gutendocs_on_rest_after_insert($GLOBALS['__posts'][10], new WP_REST_Request(array('meta' => array('footnotes' => $fnRaw))), false);
    $saveWithFn = end($GLOBALS['__ipc_calls']);

    gutendocs_begin_pending_rest_write(array('post_id' => 10, 'post_type' => 'guide', 'base_hash' => str_repeat('b', 64)));
    gutendocs_on_rest_after_insert($GLOBALS['__posts'][10], new WP_REST_Request(array('title' => 'Quick')), false);
    $saveWithoutFn = end($GLOBALS['__ipc_calls']);

    // 5. Recovery forwards supplied meta.footnotes without inferring clear on omission
    gutendocs_rest_recover_document(new WP_REST_Request(array('id' => 10, 'title' => 'Rec1', 'meta' => array('footnotes' => $fnRaw))));
    $recWithFn = end($GLOBALS['__ipc_calls']);
    gutendocs_rest_recover_document(new WP_REST_Request(array('id' => 10, 'title' => 'Rec2')));
    $recWithoutFn = end($GLOBALS['__ipc_calls']);

    echo json_encode(array(
      'registeredTypes' => array_keys($GLOBALS['__registered_meta']),
      'guideFnArgs' => $GLOBALS['__registered_meta']['guide']['footnotes'],
      'storedFnMatches' => $storedFn === $fnRaw,
      'hasRemovedMeta' => $hasRemovedMeta,
      'reconcileSameSkipped' => $reconcileSame['skipped'],
      'reconcileStaleSkipped' => $reconcileStale['skipped'],
      'repairedFnMatches' => $repairedFn === $fnRaw,
      'clearedFn' => $clearedFn,
      'saveWithFnHasKey' => array_key_exists('footnotes', $saveWithFn['payload']['metadata']),
      'saveWithFnVal' => $saveWithFn['payload']['metadata']['footnotes'] ?? null,
      'saveWithoutFnHasKey' => array_key_exists('footnotes', $saveWithoutFn['payload']['metadata']),
      'recWithFnVal' => $recWithFn['payload']['metadata']['footnotes'] ?? null,
      'recWithoutFnHasKey' => array_key_exists('footnotes', $recWithoutFn['payload']['metadata']),
    ));
  `;
  const out = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  assert.deepEqual(out.registeredTypes.sort(), ['guide', 'page']);
  assert.equal(out.guideFnArgs.show_in_rest, true);
  assert.equal(out.guideFnArgs.single, true);
  assert.equal(out.guideFnArgs.type, 'string');
  assert.equal(out.guideFnArgs.revisions_enabled, true);
  assert.equal(out.storedFnMatches, true);
  assert.equal(out.hasRemovedMeta, false, '_gutendocs_metadata must not be stored');
  assert.equal(out.reconcileSameSkipped, true);
  assert.equal(out.reconcileStaleSkipped, false);
  assert.equal(out.repairedFnMatches, true);
  assert.equal(out.clearedFn, '');
  assert.equal(out.saveWithFnHasKey, true);
  assert.equal(out.saveWithFnVal, expectedFnRaw);
  assert.equal(out.saveWithoutFnHasKey, false);
  assert.equal(out.recWithFnVal, expectedFnRaw);
  assert.equal(out.recWithoutFnHasKey, false);
});

test('GD-33: core/image lightbox render_block_data fallback and build-mode remote fetch guards work cleanly without affecting edit mode', () => {
  const phpScript = `
    define('ABSPATH', '/tmp/');
    class WP_Error {
      public $code, $message;
      public function __construct($c, $m) { $this->code = $c; $this->message = $m; }
    }
    $GLOBALS['__mode'] = 'build';
    $GLOBALS['__att_urls'] = array(
      10 => 'http://127.0.0.1:41999/wp-content/gutendocs-media/pages/assets/logo.png',
      20 => 'http://127.0.0.1:41999/wp-content/gutendocs-media/pages/assets/diagram.png',
    );
    $GLOBALS['__post_meta'] = array(
      10 => array('_gutendocs_media_relpath' => 'pages/assets/logo.png'),
      20 => array('_gutendocs_media_relpath' => 'pages/assets/diagram.png'),
    );
    function gutendocs_bridge_config() { return array('mode' => $GLOBALS['__mode'], 'mediaBasePath' => '/wp-content/gutendocs-media'); }
    function gutendocs_bridge_mode() { return $GLOBALS['__mode']; }
    function home_url($p = '') { return 'http://127.0.0.1:41999' . $p; }
    function wp_get_attachment_url($id) { return $GLOBALS['__att_urls'][$id] ?? false; }
    function get_post_meta($id, $k, $s = false) { return $GLOBALS['__post_meta'][$id][$k] ?? ''; }

    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'import.php'))};
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'document-metadata.php'))};

    // 1. core/image render_block_data: missing ID -> unset; colliding ID -> unset; matching ID -> preserved
    $missingId = gutendocs_filter_image_lightbox_block_data(array(
      'blockName' => 'core/image',
      'attrs' => array('id' => 999, 'lightbox' => array('enabled' => true)),
      'innerHTML' => '<figure><img src="/wp-content/gutendocs-media/pages/assets/diagram.png"/></figure>',
    ));
    $collidingId = gutendocs_filter_image_lightbox_block_data(array(
      'blockName' => 'core/image',
      'attrs' => array('id' => 10, 'lightbox' => array('enabled' => true)),
      'innerHTML' => '<figure><img data-src="https://example.org/ignored.png" src="http://127.0.0.1:41999/wp-content/gutendocs-media/pages/assets/diagram.png"/></figure>',
    ));
    $validId = gutendocs_filter_image_lightbox_block_data(array(
      'blockName' => 'core/image',
      'attrs' => array('id' => 20, 'lightbox' => array('enabled' => true), 'metadata' => array('bindings' => array('url' => array('source' => 'core/post-meta')))),
      'innerHTML' => '<figure><img src="/wp-content/gutendocs-media/pages/assets/diagram.png"/></figure>',
    ));

    // 2. Build-mode guards
    $oembedBuild = gutendocs_guard_build_pre_oembed_result(null, 'https://youtube.com/watch?v=1', array());
    $httpExtBuild = gutendocs_guard_build_pre_http_request(false, array(), 'https://example.org/feed.xml');
    $httpLocalBuild = gutendocs_guard_build_pre_http_request(false, array(), 'http://127.0.0.1:41999/wp-content/a.css');
    $httpPreempted = gutendocs_guard_build_pre_http_request(array('body' => 'ok'), array(), 'https://example.org/x');
    $rssConfiguredBuild = gutendocs_guard_build_pre_render_rss_block(null, array('blockName' => 'core/rss', 'attrs' => array('feedURL' => 'https://example.org/feed.xml?a=1&b=2')));
    $rssUnconfiguredBuild = gutendocs_guard_build_pre_render_rss_block(null, array('blockName' => 'core/rss', 'attrs' => array()));

    // 3. Edit mode is unaffected by build-mode guards
    $GLOBALS['__mode'] = 'edit';
    $oembedEdit = gutendocs_guard_build_pre_oembed_result(null, 'https://youtube.com/watch?v=1', array());
    $httpExtEdit = gutendocs_guard_build_pre_http_request(false, array(), 'https://example.org/feed.xml');
    $rssConfiguredEdit = gutendocs_guard_build_pre_render_rss_block(null, array('blockName' => 'core/rss', 'attrs' => array('feedURL' => 'https://example.org/feed.xml')));

    echo json_encode(array(
      'missingIdUnset' => !array_key_exists('id', $missingId['attrs']) && $missingId['attrs']['lightbox']['enabled'] === true,
      'collidingIdUnset' => !array_key_exists('id', $collidingId['attrs']) && $collidingId['attrs']['lightbox']['enabled'] === true,
      'validIdPreserved' => ($validId['attrs']['id'] ?? null) === 20 && isset($validId['attrs']['metadata']['bindings']),
      'oembedBuild' => $oembedBuild,
      'httpExtBuildCode' => $httpExtBuild instanceof WP_Error ? $httpExtBuild->code : null,
      'httpLocalBuild' => $httpLocalBuild,
      'httpPreempted' => $httpPreempted,
      'rssConfiguredBuild' => $rssConfiguredBuild,
      'rssUnconfiguredBuild' => $rssUnconfiguredBuild,
      'oembedEdit' => $oembedEdit,
      'httpExtEdit' => $httpExtEdit,
      'rssConfiguredEdit' => $rssConfiguredEdit,
    ));
  `;
  const out = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  assert.equal(out.missingIdUnset, true);
  assert.equal(out.collidingIdUnset, true);
  assert.equal(out.validIdPreserved, true);
  assert.equal(out.oembedBuild, false);
  assert.equal(out.httpExtBuildCode, 'gutendocs_build_offline');
  assert.equal(out.httpLocalBuild, false);
  assert.deepEqual(out.httpPreempted, { body: 'ok' });
  assert.equal(out.rssConfiguredBuild, '<div data-gutendocs-blocked-rss="https://example.org/feed.xml?a=1&amp;b=2"></div>');
  assert.equal(out.rssUnconfiguredBuild, null);
  assert.equal(out.oembedEdit, null);
  assert.equal(out.httpExtEdit, false);
  assert.equal(out.rssConfiguredEdit, null);
});

test('GD-33: site-editor.php persists tagline & site_logo via /wp/v2/settings with guards, rollback, and bootstrap restore', () => {
  const phpScript = `
    define('ABSPATH', '/tmp/');
    class WP_Post {
      public $ID, $post_type, $post_mime_type;
      public function __construct($a) { foreach ($a as $k => $v) $this->$k = $v; }
    }
    class WP_REST_Request {
      private $method, $route, $params;
      public function __construct($method, $route, $params = array()) {
        $this->method = $method; $this->route = $route; $this->params = $params;
      }
      public function get_method() { return $this->method; }
      public function get_route() { return $this->route; }
      public function has_param($k) { return array_key_exists($k, $this->params); }
      public function get_param($k) { return $this->params[$k] ?? null; }
    }
    class WP_REST_Response {
      public $status;
      public function __construct($status = 200) { $this->status = $status; }
      public function get_status() { return $this->status; }
      public function is_error() { return $this->status >= 400; }
    }
    class WP_Error {
      public $code, $message, $data;
      public function __construct($c, $m, $d = array()) { $this->code = $c; $this->message = $m; $this->data = $d; }
    }

    $GLOBALS['__block_theme'] = true;
    $GLOBALS['__importing'] = false;
    $GLOBALS['__options'] = array('blogdescription' => 'Initial tagline');
    $GLOBALS['__posts'] = array(
      50 => new WP_Post(array('ID' => 50, 'post_type' => 'attachment', 'post_mime_type' => 'image/png')),
      51 => new WP_Post(array('ID' => 51, 'post_type' => 'attachment', 'post_mime_type' => 'image/png')),
    );
    $GLOBALS['__post_meta'] = array(
      50 => array('_gutendocs_media_relpath' => 'pages/assets/logo.png'),
      // 51 is unmanaged (no _gutendocs_media_relpath)
    );
    $GLOBALS['__ipc_calls'] = array();
    $GLOBALS['__ipc_reply'] = array('status' => 'ok', 'settingsSaved' => true);

    function wp_is_block_theme() { return $GLOBALS['__block_theme']; }
    function gutendocs_is_importing() { return $GLOBALS['__importing']; }
    function get_stylesheet() { return 'gutendocs'; }
    function get_option($k, $default = false) { return array_key_exists($k, $GLOBALS['__options']) ? $GLOBALS['__options'][$k] : $default; }
    function update_option($k, $v) { $GLOBALS['__options'][$k] = $v; return true; }
    function delete_option($k) { unset($GLOBALS['__options'][$k]); return true; }
    function get_post($id) { return $GLOBALS['__posts'][$id] ?? null; }
    function wp_attachment_is_image($id) { return isset($GLOBALS['__posts'][$id]); }
    function get_post_meta($id, $k, $s = false) { return $GLOBALS['__post_meta'][$id][$k] ?? ''; }
    function is_wp_error($v) { return $v instanceof WP_Error; }
    function wp_specialchars_decode($s, $q = ENT_QUOTES) { return html_entity_decode($s, $q, 'UTF-8'); }
    function gutendocs_ipc_request($op, $key, $hash, $payload, $timeout) {
      $GLOBALS['__ipc_calls'][] = $payload;
      return $GLOBALS['__ipc_reply'];
    }

    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'document-metadata.php'))};
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'site-editor.php'))};

    // 1. GET, classic theme, importing, failed REST response, and no-op all send ZERO IPC
    $rGet = new WP_REST_Request('GET', '/wp/v2/settings', array('description' => 'X'));
    gutendocs_capture_site_settings_snapshot(null, $rGet);
    gutendocs_persist_site_settings_after_rest(new WP_REST_Response(200), array(), $rGet);

    $GLOBALS['__block_theme'] = false;
    $rClassic = new WP_REST_Request('POST', '/wp/v2/settings', array('description' => 'X'));
    gutendocs_capture_site_settings_snapshot(null, $rClassic);
    gutendocs_persist_site_settings_after_rest(new WP_REST_Response(200), array(), $rClassic);
    $GLOBALS['__block_theme'] = true;

    $GLOBALS['__importing'] = true;
    $rImp = new WP_REST_Request('POST', '/wp/v2/settings', array('description' => 'X'));
    gutendocs_capture_site_settings_snapshot(null, $rImp);
    gutendocs_persist_site_settings_after_rest(new WP_REST_Response(200), array(), $rImp);
    $GLOBALS['__importing'] = false;

    $rErr = new WP_REST_Request('POST', '/wp/v2/settings', array('description' => 'Changed'));
    gutendocs_capture_site_settings_snapshot(null, $rErr);
    update_option('blogdescription', 'Changed');
    gutendocs_persist_site_settings_after_rest(new WP_REST_Response(403), array(), $rErr);
    update_option('blogdescription', 'Initial tagline');

    $rNoop = new WP_REST_Request('POST', '/wp/v2/settings', array('description' => 'Initial tagline'));
    gutendocs_capture_site_settings_snapshot(null, $rNoop);
    gutendocs_persist_site_settings_after_rest(new WP_REST_Response(200), array(), $rNoop);

    $callsAfterIgnored = count($GLOBALS['__ipc_calls']);

    // 2. Combined description (entity-encoded in WP option) + managed site_logo persists in ONE IPC call
    $rCombined = new WP_REST_Request('POST', '/wp/v2/settings', array('description' => 'Fast & clean', 'site_logo' => 50));
    gutendocs_capture_site_settings_snapshot(null, $rCombined);
    update_option('blogdescription', 'Fast &amp; clean');
    update_option('site_logo', 50);
    $resCombined = gutendocs_persist_site_settings_after_rest(new WP_REST_Response(200), array(), $rCombined);
    $combinedPayload = end($GLOBALS['__ipc_calls']);

    // 3. Explicit clearing to '' and null/0 sends null clears
    $rClear = new WP_REST_Request('POST', '/wp/v2/settings', array('description' => '', 'site_logo' => null));
    gutendocs_capture_site_settings_snapshot(null, $rClear);
    update_option('blogdescription', '');
    update_option('site_logo', 0);
    gutendocs_persist_site_settings_after_rest(new WP_REST_Response(200), array(), $rClear);
    $clearPayload = end($GLOBALS['__ipc_calls']);

    // 4. Unmanaged attachment ID rejects with WP_Error and rolls back both options
    update_option('blogdescription', 'Keep me');
    delete_option('site_logo');
    $rBadLogo = new WP_REST_Request('POST', '/wp/v2/settings', array('description' => 'Should rollback', 'site_logo' => 51));
    gutendocs_capture_site_settings_snapshot(null, $rBadLogo);
    update_option('blogdescription', 'Should rollback');
    update_option('site_logo', 51);
    $resBadLogo = gutendocs_persist_site_settings_after_rest(new WP_REST_Response(200), array(), $rBadLogo);
    $afterBadLogoDesc = get_option('blogdescription');
    $afterBadLogoExists = false !== get_option('site_logo', false);

    // 5. Unconfirmed IPC reply (pre-Phase-2B runner without settingsSaved) fails and rolls back option
    $GLOBALS['__ipc_reply'] = array('status' => 'ok', 'written' => array());
    $rUnconfirmed = new WP_REST_Request('POST', '/wp/v2/settings', array('description' => 'Unconfirmed'));
    gutendocs_capture_site_settings_snapshot(null, $rUnconfirmed);
    update_option('blogdescription', 'Unconfirmed');
    $resUnconfirmed = gutendocs_persist_site_settings_after_rest(new WP_REST_Response(200), array(), $rUnconfirmed);
    $afterUnconfirmedDesc = get_option('blogdescription');

    echo json_encode(array(
      'callsAfterIgnored' => $callsAfterIgnored,
      'combinedOk' => $resCombined instanceof WP_REST_Response,
      'combinedPayload' => $combinedPayload,
      'clearPayload' => $clearPayload,
      'badLogoCode' => $resBadLogo instanceof WP_Error ? $resBadLogo->code : null,
      'afterBadLogoDesc' => $afterBadLogoDesc,
      'afterBadLogoExists' => $afterBadLogoExists,
      'unconfirmedCode' => $resUnconfirmed instanceof WP_Error ? $resUnconfirmed->code : null,
      'afterUnconfirmedDesc' => $afterUnconfirmedDesc,
    ));
  `;
  const out = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  assert.equal(out.callsAfterIgnored, 0);
  assert.equal(out.combinedOk, true);
  assert.deepEqual(out.combinedPayload, {
    themeSlug: 'gutendocs',
    files: [],
    settings: { siteTagline: 'Fast & clean', logo: 'pages/assets/logo.png' },
  });
  assert.deepEqual(out.clearPayload, {
    themeSlug: 'gutendocs',
    files: [],
    settings: { siteTagline: null, logo: null },
  });
  assert.equal(out.badLogoCode, 'gutendocs_invalid_site_logo');
  assert.equal(out.afterBadLogoDesc, 'Keep me');
  assert.equal(out.afterBadLogoExists, false);
  assert.equal(out.unconfirmedCode, 'gutendocs_settings_save_failed');
  assert.equal(out.afterUnconfirmedDesc, 'Keep me');
});

test('GD-33: gutendocs_bootstrap_import restores tagline and site_logo, clears stale site_logo, and fails on unresolvable logo', () => {
  const ipcDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-boot-settings-'));
  writeFileSync(path.join(ipcDir, 'bootstrap-documents.json'), '[]');
  try {
    const phpScript = `
      define('ABSPATH', '/tmp/');
      class WP_Post { public $ID, $post_type; public function __construct($a) { foreach ($a as $k => $v) $this->$k = $v; } }
      class WP_Rewrite { public function set_permalink_structure($s) {} public function flush_rules($h = false) {} }
      $GLOBALS['wp_rewrite'] = new WP_Rewrite();
      $GLOBALS['__options'] = array('site_logo' => 777);
      $GLOBALS['__cfg'] = array('mode' => 'edit', 'ipcDir' => ${JSON.stringify(ipcDir)}, 'theme' => 'gutendocs', 'siteTitle' => 'Docs', 'siteTagline' => 'Tagline v1', 'logo' => 'pages/assets/brand.png');
      $GLOBALS['__attachments'] = array();
      $GLOBALS['__post_meta'] = array();
      $GLOBALS['__user_meta'] = array();

      function gutendocs_bridge_config() { return $GLOBALS['__cfg']; }
      function gutendocs_bridge_mode() { return $GLOBALS['__cfg']['mode']; }
      function gutendocs_valid_document_statuses() { return array('publish', 'draft', 'private', 'pending', 'future'); }
      function gutendocs_find_local_admin_id() { return 1; }
      function get_current_user_id() { return 1; }
      function wp_set_current_user($id) {}
      function kses_remove_filters() {}
      function kses_init_filters() {}
      function get_stylesheet() { return 'gutendocs'; }
      function get_template() { return 'gutendocs'; }
      function get_bloginfo($k) { return '7.2'; }
      function get_option($k, $d = false) { return array_key_exists($k, $GLOBALS['__options']) ? $GLOBALS['__options'][$k] : $d; }
      function update_option($k, $v, $a = null) { $GLOBALS['__options'][$k] = $v; return true; }
      function delete_option($k) { unset($GLOBALS['__options'][$k]); return true; }
      function get_user_option($k, $uid = 0) { return $GLOBALS['__user_meta'][(int) $uid][$k] ?? false; }
      function update_user_option($uid, $k, $v) { $GLOBALS['__user_meta'][(int) $uid][$k] = $v; return true; }
      function update_user_meta($uid, $k, $v) { $GLOBALS['__user_meta'][(int) $uid][$k] = $v; return true; }
      function get_posts($args) { return array(); }
      function home_url($p = '') { return 'http://127.0.0.1:41999' . $p; }
      function sanitize_text_field($s) { return trim((string) $s); }
      function is_wp_error($v) { return false; }
      function wp_insert_attachment($arr, $file, $parent, $wp_err = false) {
        $id = 600 + count($GLOBALS['__attachments']);
        $GLOBALS['__attachments'][$id] = $file;
        return $id;
      }
      function update_post_meta($id, $k, $v) { $GLOBALS['__post_meta'][$id][$k] = $v; return true; }
      function wp_update_attachment_metadata($id, $m) {}
      function gutendocs_write_atomic_json($path, $data) { file_put_contents($path, json_encode($data)); }

      require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'import.php'))};
      require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'document-metadata.php'))};

      // 1. Configured siteTitle + siteTagline + logo restored; edit mode initializes per-page defaults to 200
      gutendocs_bootstrap_import();
      $run1 = array(
        'name' => get_option('blogname'),
        'desc' => get_option('blogdescription'),
        'logo' => get_option('site_logo'),
        'perPage' => $GLOBALS['__user_meta'][1] ?? array(),
        'status' => json_decode(file_get_contents(${JSON.stringify(ipcDir)} . '/bootstrap-status.json'), true),
      );

      // 2. Unconfigured siteTagline + logo deletes stale site_logo option and resets blogdescription; build mode skips per-page defaults
      @unlink(${JSON.stringify(ipcDir)} . '/bootstrap-status.json');
      $GLOBALS['__cfg']['mode'] = 'build';
      $GLOBALS['__cfg']['siteTagline'] = '';
      $GLOBALS['__cfg']['logo'] = null;
      $GLOBALS['__user_meta'] = array();
      gutendocs_bootstrap_import();
      $run2 = array(
        'desc' => get_option('blogdescription'),
        'logoExists' => false !== get_option('site_logo', false),
        'perPage' => (object) ($GLOBALS['__user_meta'][1] ?? array()),
      );

      // 3. Invalid/unresolvable configured logo fails bootstrap cleanly
      @unlink(${JSON.stringify(ipcDir)} . '/bootstrap-status.json');
      $GLOBALS['__cfg']['logo'] = '../escape.png';
      gutendocs_bootstrap_import();
      $run3 = json_decode(file_get_contents(${JSON.stringify(ipcDir)} . '/bootstrap-status.json'), true);

      echo json_encode(array('run1' => $run1, 'run2' => $run2, 'run3' => $run3));
    `;
    const out = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
    assert.equal(out.run1.name, 'Docs');
    assert.equal(out.run1.desc, 'Tagline v1');
    assert.equal(out.run1.logo, 600);
    const { persisted_preferences: bootPrefs, ...bootPerPage } = out.run1.perPage;
    assert.deepEqual(bootPerPage, {
      upload_per_page: 200,
      plugins_per_page: 200,
      edit_page_per_page: 200,
      edit_post_per_page: 200,
    });
    assert.deepEqual(bootPrefs['core/edit-post'], { welcomeGuide: false, welcomeGuideTemplate: false });
    assert.deepEqual(bootPrefs['core/edit-site'], {
      welcomeGuide: false,
      welcomeGuidePage: false,
      welcomeGuideStyles: false,
      welcomeGuideTemplate: false,
    });
    assert.match(bootPrefs._modified, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(out.run1.status.ok, true);
    assert.equal(out.run2.desc, '');
    assert.equal(out.run2.logoExists, false);
    assert.deepEqual(out.run2.perPage, {});
    assert.equal(out.run3.ok, false);
    assert.match(out.run3.error, /site logo/i);
  } finally {
    rmSync(ipcDir, { recursive: true, force: true });
  }
});

test('GD-45: local-frontend.php handles search reconcile/query/headings, scoped core/page-list, display-only .md#fragment links, page prev-next hierarchy, adjacent post WHERE, and client enqueue', () => {
  const phpScript = `
    define('ABSPATH', '/tmp/');
    class WP {
      public $request = '';
      public $query_vars = array();
      public function __construct($req = '', $qv = array()) { $this->request = $req; $this->query_vars = $qv; }
    }
    class WP_Query {
      public $vars = array();
      private $main = true;
      private $search = false;
      public function __construct($main = true, $search = false) { $this->main = $main; $this->search = $search; }
      public function is_main_query() { return $this->main; }
      public function is_search() { return $this->search; }
      public function get($k) { return $this->vars[$k] ?? ''; }
      public function set($k, $v) { $this->vars[$k] = $v; }
    }
    class WP_Post {
      public $ID, $post_type, $post_title, $post_parent = 0, $menu_order = 0, $post_status = 'publish';
      public function __construct($a) { foreach ($a as $k => $v) $this->$k = $v; }
    }
    class WP_HTML_Tag_Processor {
      private $html;
      private $matches = array();
      private $idx = -1;
      private $replacements = array();
      public function __construct($html) {
        $this->html = $html;
        preg_match_all('/<a\\b[^>]*>/i', $html, $m, PREG_OFFSET_CAPTURE);
        $this->matches = $m[0] ?? array();
      }
      public function next_tag($tag) {
        if (strtoupper($tag) !== 'A') return false;
        $this->idx += 1;
        return $this->idx < count($this->matches);
      }
      public function get_attribute($name) {
        $tag = $this->matches[$this->idx][0];
        if (preg_match('/\\b' . preg_quote($name, '/') . '\\s*=\\s*"([^"]*)"/i', $tag, $m)) {
          return html_entity_decode($m[1], ENT_QUOTES | ENT_HTML5, 'UTF-8');
        }
        return null;
      }
      public function set_attribute($name, $value) {
        $tag = $this->matches[$this->idx][0];
        $escaped = htmlspecialchars($value, ENT_QUOTES, 'UTF-8');
        $updated = preg_replace('/(\\b' . preg_quote($name, '/') . '\\s*=\\s*")[^"]*(")/i', '$1' . addcslashes($escaped, '\\\\$') . '$2', $tag, 1);
        $this->replacements[$this->idx] = $updated;
      }
      public function get_updated_html() {
        $out = $this->html;
        for ($i = count($this->matches) - 1; $i >= 0; $i--) {
          if (!isset($this->replacements[$i])) continue;
          $offset = $this->matches[$i][1];
          $len = strlen($this->matches[$i][0]);
          $out = substr($out, 0, $offset) . $this->replacements[$i] . substr($out, $offset + $len);
        }
        return $out;
      }
    }

    $GLOBALS['__is_admin'] = false;
    $GLOBALS['__template'] = 'gutendocs';
    $GLOBALS['__is_search'] = false;
    $GLOBALS['__is_singular'] = false;
    $GLOBALS['__singular_type'] = 'page';
    $GLOBALS['__queried_id'] = 10;
    $GLOBALS['__search_query'] = '';
    $GLOBALS['__reconciled'] = array();
    $GLOBALS['__enqueued'] = array();
    $GLOBALS['__filters'] = array();
    $GLOBALS['__posts'] = array(
      10 => new WP_Post(array('ID' => 10, 'post_type' => 'page', 'post_title' => 'Home', 'menu_order' => 0, 'post_parent' => 0, 'post_status' => 'publish')),
      11 => new WP_Post(array('ID' => 11, 'post_type' => 'page', 'post_title' => 'Draft Page', 'menu_order' => 1, 'post_parent' => 10, 'post_status' => 'draft')),
      12 => new WP_Post(array('ID' => 12, 'post_type' => 'page', 'post_title' => 'Future Page', 'menu_order' => 2, 'post_parent' => 0, 'post_status' => 'future')),
      20 => new WP_Post(array('ID' => 20, 'post_type' => 'post', 'post_title' => 'Private Post', 'post_status' => 'private')),
      30 => new WP_Post(array('ID' => 30, 'post_type' => 'guide', 'post_title' => 'Pending Guide', 'post_status' => 'pending')),
      40 => new WP_Post(array('ID' => 40, 'post_type' => 'wp_block', 'post_title' => 'Synced Pattern', 'post_status' => 'publish')),
    );
    $GLOBALS['__meta'] = array(
      10 => array('_gutendocs_key' => 'pages/index', '_gutendocs_route' => '/'),
      11 => array('_gutendocs_key' => 'pages/draft-page', '_gutendocs_route' => '/draft-page/'),
      12 => array('_gutendocs_key' => 'pages/future-page', '_gutendocs_route' => '/future-page/'),
      20 => array('_gutendocs_key' => 'posts/private-post', '_gutendocs_route' => '/posts/private-post/'),
      30 => array('_gutendocs_key' => 'guides/pending-guide', '_gutendocs_route' => '/guides/pending-guide/'),
      40 => array('_gutendocs_key' => 'patterns/synced', '_gutendocs_route' => ''),
    );
    $GLOBALS['wpdb'] = new class {
      public function prepare($query, ...$args) {
        $i = 0;
        return preg_replace_callback('/%s/', static function () use (&$i, $args) {
          return "'" . addslashes((string) $args[$i++]) . "'";
        }, $query);
      }
    };

    function is_admin() { return $GLOBALS['__is_admin']; }
    function get_template() { return $GLOBALS['__template']; }
    function is_search() { return $GLOBALS['__is_search']; }
    function is_singular($t = '') { return $GLOBALS['__is_singular'] && ('' === $t || $t === $GLOBALS['__singular_type']); }
    function get_queried_object_id() { return $GLOBALS['__queried_id']; }
    function get_search_query($escaped = true) { return $escaped ? htmlspecialchars($GLOBALS['__search_query'], ENT_QUOTES, 'UTF-8') : $GLOBALS['__search_query']; }
    function gutendocs_is_importing() { return false; }
    function gutendocs_managed_post_types() { return array('page', 'post', 'guide'); }
    function gutendocs_valid_document_statuses() { return array('publish', 'draft', 'private', 'pending', 'future'); }
    function gutendocs_is_reconcilable_frontend_request(WP $wp) { return !is_admin(); }
    function gutendocs_reconcile_post_type_from_disk($type) { $GLOBALS['__reconciled'][] = $type; }
    function gutendocs_bridge_config() {
      return array(
        'localFrontend' => array(
          'searchHtml' => '<button data-gutendocs-search-trigger></button><dialog id="gd-search-dialog"><form class="gd-search-controls" method="get" action="/"></form></dialog>',
          'client' => '../sneaky/gutendocs-client-abc123456789.js',
        ),
      );
    }
    function content_url($p = '') { return 'http://127.0.0.1:4123/wp-content/' . ltrim($p, '/'); }
    function wp_enqueue_script($h, $src, $deps, $ver, $args) { $GLOBALS['__enqueued'][$h] = compact('src', 'deps', 'ver', 'args'); }
    function add_filter($tag, $cb, $prio = 10, $args = 1) { $GLOBALS['__filters'][$tag][] = $cb; }
    function remove_filter($tag, $cb, $prio = 10) {
      $GLOBALS['__filters'][$tag] = array_values(array_filter($GLOBALS['__filters'][$tag] ?? array(), static fn($c) => $c !== $cb));
    }
    function get_post($id = null) { return $GLOBALS['__posts'][(int) ($id ?? $GLOBALS['__queried_id'])] ?? null; }
    function get_post_type($id) { return $GLOBALS['__posts'][(int) $id]->post_type ?? false; }
    function get_post_meta($id, $k, $s = true) { return $GLOBALS['__meta'][(int) $id][$k] ?? ''; }
    function get_permalink($post) {
      $id = $post instanceof WP_Post ? (int) $post->ID : (int) $post;
      $route = $GLOBALS['__meta'][$id]['_gutendocs_route'] ?? '';
      return '' !== $route ? 'http://127.0.0.1:4123' . $route : '';
    }
    function esc_url($u) { return $u; }
    function esc_html($s) { return htmlspecialchars($s, ENT_QUOTES, 'UTF-8'); }
    function esc_attr($s) { return htmlspecialchars($s, ENT_QUOTES, 'UTF-8'); }
    function gutendocs_managed_singular_document_title() { return $GLOBALS['__doc_title'] ?? null; }
    function get_pages($args) {
      $pt = $args['post_type'] ?? 'page';
      if ($pt === 'page') return array($GLOBALS['__posts'][12], $GLOBALS['__posts'][10], $GLOBALS['__posts'][11]);
      return array_values(array_filter($GLOBALS['__posts'], static fn($p) => $p->post_type === $pt));
    }
    function gutendocs_active_key_to_id_map() {
      return array(
        'pages/index' => 10,
        'pages/draft-page' => 11,
        'pages/future-page' => 12,
        'posts/private-post' => 20,
        'guides/pending-guide' => 30,
      );
    }

    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'local-frontend.php'))};

    // 1. parse_request search reconcile
    $handledSearch = gutendocs_local_frontend_handle_parse_request(new WP('', array('s' => 'hello')));
    $handledNormal = gutendocs_local_frontend_handle_parse_request(new WP('draft-page', array()));

    // 2. pre_get_posts for search
    $searchQuery = new WP_Query(true, true);
    gutendocs_local_frontend_pre_get_posts($searchQuery);

    // 3. Client enqueue + attributes
    gutendocs_local_frontend_enqueue_client();
    $scriptAttrs = gutendocs_local_frontend_script_attributes(array('id' => 'gutendocs-local-frontend-client-js', 'src' => 'x'));
    $otherAttrs = gutendocs_local_frontend_script_attributes(array('id' => 'other-js', 'src' => 'y'));

    // 4. Header search slot filled once + page prev-next filled hierarchically (Home -> Draft Page -> Future Page)
    $searchSlotFirst = gutendocs_local_frontend_filter_html_block('<div class="gd-search-slot" data-gutendocs="search" data-pagefind-ignore></div>');
    $searchSlotSecond = gutendocs_local_frontend_filter_html_block('<div class="gd-search-slot" data-gutendocs="search" data-pagefind-ignore></div>');
    $GLOBALS['__is_singular'] = true;
    $GLOBALS['__singular_type'] = 'page';
    $GLOBALS['__queried_id'] = 11;
    $prevNextMid = gutendocs_local_frontend_filter_html_block('<nav class="gd-prev-next" data-gutendocs="prev-next"></nav>');

    // 5. Search heading and no-results
    $GLOBALS['__is_search'] = true;
    $GLOBALS['__search_query'] = 'a < b & "c"';
    $searchHeadingWithQuery = gutendocs_local_frontend_filter_search_heading(
      '<h1 class="wp-block-heading gd-archive-title">Documentation</h1>',
      array('attrs' => array('level' => 1, 'className' => 'gd-archive-title'))
    );
    $searchHeadingPrefixOnly = gutendocs_local_frontend_filter_search_heading(
      '<h1 class="wp-block-heading gd-archive-title-other">Documentation</h1>',
      array('attrs' => array('level' => 1, 'className' => 'gd-archive-title-other'))
    );
    $GLOBALS['__search_query'] = '   ';
    $searchHeadingEmpty = gutendocs_local_frontend_filter_search_heading(
      '<h1 class="wp-block-heading gd-archive-title">Documentation</h1>',
      array('attrs' => array('level' => 1, 'className' => 'gd-archive-title'))
    );
    $searchNoResults = gutendocs_local_frontend_filter_search_no_results('<p class="gd-empty-state">No documents published yet.</p>');
    $GLOBALS['__is_search'] = false;

    // 6. Scoped core/page-list via register_block_type_args (nested-safe + exception-safe + admin-skipped + ID tiebreaker)
    $filtersInsideOuter = array();
    $filtersInsideInner = array();
    $filtersAfterInner = array();
    $wrappedInner = gutendocs_local_frontend_wrap_page_list_block_args(
      array('render_callback' => static function () use (&$filtersInsideInner) {
        $filtersInsideInner = $GLOBALS['__filters']['get_pages_query_args'] ?? array();
        return '<ul><li>Inner</li></ul>';
      }),
      'core/page-list'
    );
    $wrappedOuter = gutendocs_local_frontend_wrap_page_list_block_args(
      array('render_callback' => static function () use ($wrappedInner, &$filtersInsideOuter, &$filtersAfterInner) {
        $filtersInsideOuter = $GLOBALS['__filters']['get_pages_query_args'] ?? array();
        $wrappedInner['render_callback'](array(), '', null);
        $filtersAfterInner = $GLOBALS['__filters']['get_pages_query_args'] ?? array();
        return '<ul><li>Outer</li></ul>';
      }),
      'core/page-list'
    );
    $wrappedOuter['render_callback'](array(), '', null);
    $filtersAfterOuter = $GLOBALS['__filters']['get_pages_query_args'] ?? array();

    $wrappedThrowing = gutendocs_local_frontend_wrap_page_list_block_args(
      array('render_callback' => static function () {
        throw new RuntimeException('boom');
      }),
      'core/page-list'
    );
    $threw = false;
    try {
      $wrappedThrowing['render_callback'](array(), '', null);
    } catch (RuntimeException $e) {
      $threw = true;
    }
    $filtersAfterThrow = $GLOBALS['__filters']['get_pages_query_args'] ?? array();
    $pageListQueryArgs = gutendocs_local_frontend_filter_page_list_query_args(array('orderby' => array('menu_order' => 'ASC', 'post_title' => 'ASC')), array());

    // 7. Relative .md#fragment rewriting on render_block_core/post-content
    $postBlock = (object) array('context' => array('postId' => 10));
    $rawContent = '<p>'
      . '<a href="./draft-page.md">Draft</a> '
      . '<a href="../posts/private-post.md#sec-2">Private</a> '
      . '<a href="../guides/pending-guide.md?foo=1#top">Guide</a> '
      . '<a href="../../escape.md">Escape</a> '
      . '<a href="/pages/draft-page.md">RootRel</a> '
      . '<a href="%2fpages/draft-page.md">EncodedRootRel</a> '
      . '<a href="https://example.com/foo.md">External</a> '
      . '<a href="#local-only">Hash</a> '
      . '<a href="./bad%5cpath.md">Backslash</a> '
      . '<a href="./null%00byte.md">Null</a>'
      . '</p>';
    $rewrittenContent = gutendocs_local_frontend_rewrite_post_content_md_links($rawContent, array(), $postBlock);

    // 8. Adjacent post WHERE expansion for managed singulars (both logged-out and logged-in SQL forms)
    $GLOBALS['__singular_type'] = 'post';
    $GLOBALS['__queried_id'] = 20;
    $origWhere = "WHERE p.post_date < '2026-12-26 00:00:00' AND p.post_type = 'post' AND p.post_status = 'publish'";
    $nextWhere = gutendocs_local_frontend_adjacent_post_where($origWhere, false, '', 'category', $GLOBALS['__posts'][20]);
    $loggedInWhere = "WHERE p.post_date > '2026-12-26 00:00:00' AND p.post_type = 'post' AND ( p.post_status = 'publish' OR p.post_status = 'private' )";
    $nextWhereLoggedIn = gutendocs_local_frontend_adjacent_post_where($loggedInWhere, false, '', 'category', $GLOBALS['__posts'][20]);

    // 9. GD-69: pre-paint theme init script prints only for gutendocs parent template
    ob_start();
    gutendocs_local_frontend_print_theme_init_script();
    $themeInitGutendocs = ob_get_clean();
    $GLOBALS['__template'] = 'twentytwentyfive';
    ob_start();
    gutendocs_local_frontend_print_theme_init_script();
    $themeInitOther = ob_get_clean();
    $GLOBALS['__template'] = 'gutendocs';

    // 10. GD-76: social title meta tags print escaped non-empty title, empty "" title, and omit when unset
    $socialTitleMeta = array();
    foreach (array('escaped' => 'A & B <1>', 'empty' => '', 'unset' => null) as $label => $val) {
      $GLOBALS['__doc_title'] = $val;
      ob_start();
      gutendocs_local_frontend_print_social_title_meta();
      $socialTitleMeta[$label] = ob_get_clean();
    }

    // 11. GD-79: local-frontend.php sidebar & prev-next use navTitle, preserve title order, skip data-gutendocs-toggle="sidebar", and skip non-public types
    $GLOBALS['__meta'][10]['_gutendocs_overrides'] = array('navTitle' => 'Zzz Start & Home');
    $GLOBALS['__meta'][12]['_gutendocs_overrides'] = array('navTitle' => 'Next Short');
    $GLOBALS['__meta'][30]['_gutendocs_overrides'] = array('navTitle' => 'Short Guide');
    $GLOBALS['__is_singular'] = true;
    $GLOBALS['__singular_type'] = 'page';
    $GLOBALS['__queried_id'] = 11;
    $navSidebarPage = gutendocs_local_frontend_filter_html_block('<nav data-gutendocs="sidebar"></nav>');
    $navPrevNextPage = gutendocs_local_frontend_filter_html_block('<nav data-gutendocs="prev-next"></nav>');
    $navToggleUnchanged = gutendocs_local_frontend_filter_html_block('<button type="button" data-gutendocs-toggle="sidebar" aria-controls="gd-sidebar">Menu</button>');
    $GLOBALS['__singular_type'] = 'guide';
    $GLOBALS['__queried_id'] = 30;
    $navSidebarGuide = gutendocs_local_frontend_filter_html_block('<nav data-gutendocs="sidebar"></nav>');
    $GLOBALS['__singular_type'] = 'wp_block';
    $GLOBALS['__queried_id'] = 40;
    $navSidebarNonPublic = gutendocs_local_frontend_filter_html_block('<nav data-gutendocs="sidebar"></nav>');

    echo json_encode(array(
      'handledSearch' => $handledSearch,
      'handledNormal' => $handledNormal,
      'reconciled' => $GLOBALS['__reconciled'],
      'searchQueryVars' => $searchQuery->vars,
      'enqueued' => $GLOBALS['__enqueued'],
      'scriptAttrs' => $scriptAttrs,
      'otherAttrs' => $otherAttrs,
      'searchSlotFirst' => $searchSlotFirst,
      'searchSlotSecond' => $searchSlotSecond,
      'prevNextMid' => $prevNextMid,
      'searchHeadingWithQuery' => $searchHeadingWithQuery,
      'searchHeadingPrefixOnly' => $searchHeadingPrefixOnly,
      'searchHeadingEmpty' => $searchHeadingEmpty,
      'searchNoResults' => $searchNoResults,
      'filtersInsideOuter' => $filtersInsideOuter,
      'filtersInsideInner' => $filtersInsideInner,
      'filtersAfterInner' => $filtersAfterInner,
      'filtersAfterOuter' => $filtersAfterOuter,
      'threw' => $threw,
      'filtersAfterThrow' => $filtersAfterThrow,
      'pageListQueryArgs' => $pageListQueryArgs,
      'rewrittenContent' => $rewrittenContent,
      'nextWhere' => $nextWhere,
      'nextWhereLoggedIn' => $nextWhereLoggedIn,
      'themeInitGutendocs' => $themeInitGutendocs,
      'themeInitOther' => $themeInitOther,
      'socialTitleMeta' => $socialTitleMeta,
      'navSidebarPage' => $navSidebarPage,
      'navPrevNextPage' => $navPrevNextPage,
      'navToggleUnchanged' => $navToggleUnchanged,
      'navSidebarGuide' => $navSidebarGuide,
      'navSidebarNonPublic' => $navSidebarNonPublic,
    ));
  `;
  const out = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));

  assert.equal(out.handledSearch, true);
  assert.equal(out.handledNormal, false);
  assert.deepEqual(out.reconciled, ['page', 'post', 'guide']);

  assert.deepEqual(out.searchQueryVars.post_type, ['page', 'post', 'guide']);
  assert.deepEqual(out.searchQueryVars.post_status, ['publish', 'draft', 'private', 'pending', 'future']);
  assert.equal(out.searchQueryVars.meta_query[0].key, '_gutendocs_key');

  assert.equal(out.enqueued['gutendocs-local-frontend-client'].src,
    'http://127.0.0.1:4123/wp-content/gutendocs-client/gutendocs-client-abc123456789.js',
  );
  assert.match(out.themeInitGutendocs, /^<script>\(function\(\)\{[\s\S]*gutendocs\.theme[\s\S]*data-gd-theme[\s\S]*<\/script>\n$/);
  assert.equal(out.themeInitOther, '');
  assert.equal(
    out.socialTitleMeta.escaped,
    '<meta property="og:title" content="A &amp; B &lt;1&gt;">\n<meta name="twitter:title" content="A &amp; B &lt;1&gt;">\n',
  );
  assert.equal(
    out.socialTitleMeta.empty,
    '<meta property="og:title" content="">\n<meta name="twitter:title" content="">\n',
  );
  assert.equal(out.socialTitleMeta.unset, '');
  assert.deepEqual(out.enqueued['gutendocs-local-frontend-client'].args, { in_footer: true, strategy: 'defer' });
  assert.equal(out.scriptAttrs['data-gutendocs-local-frontend'], '1');
  assert.equal(out.otherAttrs['data-gutendocs-local-frontend'], undefined);

  assert.match(out.searchSlotFirst, /<form class="gd-search-controls" method="get" action="\/">/);
  assert.equal(out.searchSlotSecond, '<div class="gd-search-slot" data-gutendocs="search" data-pagefind-ignore></div>');
  assert.equal(
    out.prevNextMid,
    '<nav class="gd-prev-next" data-gutendocs="prev-next"><a rel="prev" href="http://127.0.0.1:4123/">Home</a><a rel="next" href="http://127.0.0.1:4123/future-page/">Future Page</a></nav>',
  );
  assert.equal(
    out.navSidebarPage,
    '<nav data-gutendocs="sidebar"><ul><li><a href="http://127.0.0.1:4123/">Zzz Start &amp; Home</a></li><li><a href="http://127.0.0.1:4123/draft-page/" aria-current="page">Draft Page</a></li><li><a href="http://127.0.0.1:4123/future-page/">Next Short</a></li></ul></nav>',
  );
  assert.equal(
    out.navPrevNextPage,
    '<nav data-gutendocs="prev-next"><a rel="prev" href="http://127.0.0.1:4123/">Zzz Start &amp; Home</a><a rel="next" href="http://127.0.0.1:4123/future-page/">Next Short</a></nav>',
  );
  assert.equal(
    out.navToggleUnchanged,
    '<button type="button" data-gutendocs-toggle="sidebar" aria-controls="gd-sidebar">Menu</button>',
  );
  assert.equal(
    out.navSidebarGuide,
    '<nav data-gutendocs="sidebar"><ul><li><a href="http://127.0.0.1:4123/guides/pending-guide/" aria-current="page">Short Guide</a></li></ul></nav>',
  );
  assert.equal(out.navSidebarNonPublic, '<nav data-gutendocs="sidebar"></nav>');

  assert.equal(
    out.searchHeadingWithQuery,
    '<h1 class="wp-block-heading gd-archive-title">Search results for “a &lt; b &amp; &quot;c&quot;”</h1>',
  );
  assert.equal(
    out.searchHeadingPrefixOnly,
    '<h1 class="wp-block-heading gd-archive-title-other">Documentation</h1>',
  );
  assert.equal(out.searchHeadingEmpty, '<h1 class="wp-block-heading gd-archive-title">Search</h1>');
  assert.equal(out.searchNoResults, '<p class="gd-empty-state">No matching documents found.</p>');

  assert.deepEqual(out.filtersInsideOuter, ['gutendocs_local_frontend_filter_page_list_query_args']);
  assert.deepEqual(out.filtersInsideInner, ['gutendocs_local_frontend_filter_page_list_query_args']);
  assert.deepEqual(out.filtersAfterInner, ['gutendocs_local_frontend_filter_page_list_query_args']);
  assert.deepEqual(out.filtersAfterOuter, []);
  assert.equal(out.threw, true);
  assert.deepEqual(out.filtersAfterThrow, []);
  assert.deepEqual(out.pageListQueryArgs.post_status, ['publish', 'draft', 'private', 'pending', 'future']);
  assert.deepEqual(out.pageListQueryArgs.orderby, { menu_order: 'ASC', post_title: 'ASC', ID: 'ASC' });

  assert.match(out.rewrittenContent, /href="http:\/\/127\.0\.0\.1:4123\/draft-page\/"/);
  assert.match(out.rewrittenContent, /href="http:\/\/127\.0\.0\.1:4123\/posts\/private-post\/#sec-2"/);
  assert.match(out.rewrittenContent, /href="http:\/\/127\.0\.0\.1:4123\/guides\/pending-guide\/#top"/);
  assert.match(out.rewrittenContent, /href="\.\.\/\.\.\/escape\.md"/);
  assert.match(out.rewrittenContent, /href="\/pages\/draft-page\.md"/);
  assert.match(out.rewrittenContent, /href="%2fpages\/draft-page\.md"/);
  assert.match(out.rewrittenContent, /href="https:\/\/example\.com\/foo\.md"/);
  assert.match(out.rewrittenContent, /href="#local-only"/);
  assert.match(out.rewrittenContent, /href="\.\/bad%5cpath\.md"/);
  assert.match(out.rewrittenContent, /href="\.\/null%00byte\.md"/);

  assert.equal(
    out.nextWhere,
    "WHERE p.post_date < '2026-12-26 00:00:00' AND p.post_type = 'post' AND p.post_status IN ('publish', 'draft', 'private', 'pending', 'future')",
  );
  assert.equal(
    out.nextWhereLoggedIn,
    "WHERE p.post_date > '2026-12-26 00:00:00' AND p.post_type = 'post' AND p.post_status IN ('publish', 'draft', 'private', 'pending', 'future')",
  );
});

test('bootstrap import skips unchanged posts via native post/meta comparison and bridge disables revisions', () => {
  const ipcDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-boot-digest-'));
  try {
    const phpScript = `
      define('ABSPATH', '/tmp/');
      class WP_Post {
        public $ID, $post_type, $post_status, $post_name, $post_title, $menu_order, $post_parent, $post_content, $post_date, $post_date_gmt, $guid;
        public function __construct($a) { foreach ($a as $k => $v) $this->$k = $v; }
      }
      class WP_Rewrite {
        public $flushes = 0;
        public function set_permalink_structure($s) { $GLOBALS['__options']['permalink_structure'] = $s; }
        public function flush_rules($h = false) { $this->flushes++; $GLOBALS['__options']['rewrite_rules'] = array('a' => 'b'); }
      }
      $GLOBALS['wp_rewrite'] = new WP_Rewrite();
      $GLOBALS['__options'] = array();
      $GLOBALS['__posts'] = array();
      $GLOBALS['__meta'] = array();
      $GLOBALS['__writes'] = 0;
      $fileDocs = array(
        array(
          'key' => 'pages/index',
          'wpType' => 'page',
          'postId' => 101,
          'slug' => 'index',
          'route' => '/',
          'baseHash' => 'hash-v1',
          'metadata' => array('title' => 'Home', 'status' => 'publish', 'order' => 0),
          'overrides' => array(),
          'featuredImage' => null,
          'postContent' => '<p>Hello v1</p>',
        ),
      );
      $GLOBALS['__cfg'] = array(
        'mode' => 'edit',
        'ipcDir' => ${JSON.stringify(ipcDir)},
        'theme' => 'gutendocs',
        'siteTitle' => 'Docs',
        'documents' => array(
          array_merge($fileDocs[0], array('key' => 'pages/inline-ignored', 'postId' => 999, 'slug' => 'inline-ignored', 'route' => '/inline-ignored/')),
        ),
      );

      function gutendocs_bridge_config() { return $GLOBALS['__cfg']; }
      function gutendocs_bridge_mode() { return $GLOBALS['__cfg']['mode']; }
      function gutendocs_valid_document_statuses() { return array('publish', 'draft', 'private', 'pending', 'future'); }
      function gutendocs_find_local_admin_id() { return 1; }
      function get_current_user_id() { return 1; }
      function wp_set_current_user($id) {}
      function kses_remove_filters() {}
      function kses_init_filters() {}
      function get_stylesheet() { return 'gutendocs'; }
      function get_template() { return 'gutendocs'; }
      function get_bloginfo($k) { return '7.2'; }
      function get_option($k, $d = false) { return array_key_exists($k, $GLOBALS['__options']) ? $GLOBALS['__options'][$k] : $d; }
      function update_option($k, $v, $a = null) { $GLOBALS['__options'][$k] = $v; return true; }
      function delete_option($k) { unset($GLOBALS['__options'][$k]); return true; }
      function get_posts($args) {
        if (!empty($args['fields']) && $args['fields'] === 'ids') return array();
        return array_values($GLOBALS['__posts']);
      }
      function get_post($id) { return $GLOBALS['__posts'][$id] ?? null; }
      function get_post_meta($id, $k, $single = false) { return $GLOBALS['__meta'][$id][$k] ?? ($single ? '' : array()); }
      function update_post_meta($id, $k, $v) { $GLOBALS['__meta'][$id][$k] = $v; return true; }
      function delete_post_meta($id, $k) { unset($GLOBALS['__meta'][$id][$k]); return true; }
      function get_post_thumbnail_id($id) { return 0; }
      function wp_slash($v) { return $v; }
      function is_wp_error($v) { return false; }
      function wp_json_encode($v) { return json_encode($v); }
      function gutendocs_normalize_post_status($s) { return is_string($s) ? $s : 'publish'; }
      function gutendocs_apply_status_date_fields(&$a, $s, $e = null, $f = null) {}
      function gutendocs_write_atomic_json($path, $data) { file_put_contents($path, json_encode($data)); }
      function wp_insert_post($arr, $err = false) {
        $GLOBALS['__writes']++;
        $id = (int) ($arr['import_id'] ?? $arr['ID']);
        $arr['ID'] = $id;
        $GLOBALS['__posts'][$id] = new WP_Post($arr);
        return $id;
      }
      function wp_update_post($arr, $err = false) {
        $GLOBALS['__writes']++;
        $id = (int) $arr['ID'];
        $GLOBALS['__posts'][$id] = new WP_Post($arr);
        return $id;
      }

      require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'import.php'))};
      require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'document-metadata.php'))};

      // 0. Inline $config['documents'] is ignored when bootstrap-documents.json is absent
      $docsWithoutFile = gutendocs_bootstrap_documents();

      // 1. Cold import reads bootstrap-documents.json, writes post once, and flushes rewrite rules once
      file_put_contents(${JSON.stringify(ipcDir)} . '/bootstrap-documents.json', json_encode($fileDocs));
      gutendocs_bootstrap_import();
      $w1 = $GLOBALS['__writes'];
      $f1 = $GLOBALS['wp_rewrite']->flushes;
      $importedInlineDoc = isset($GLOBALS['__posts'][999]);

      // 2. Warm restart with identical doc performs ZERO post writes and ZERO rewrite flushes
      @unlink(${JSON.stringify(ipcDir)} . '/bootstrap-status.json');
      gutendocs_bootstrap_import();
      $w2 = $GLOBALS['__writes'];
      $f2 = $GLOBALS['wp_rewrite']->flushes;

      // 3. Changing doc content in bootstrap-documents.json triggers exactly 1 post write
      @unlink(${JSON.stringify(ipcDir)} . '/bootstrap-status.json');
      $fileDocs[0]['postContent'] = '<p>Hello v2</p>';
      $fileDocs[0]['baseHash'] = 'hash-v2';
      file_put_contents(${JSON.stringify(ipcDir)} . '/bootstrap-documents.json', json_encode($fileDocs));
      gutendocs_bootstrap_import();
      $w3 = $GLOBALS['__writes'];
      $contentAfterFileDocs = $GLOBALS['__posts'][101]->post_content ?? '';

      $bridgeSrc = file_get_contents(${JSON.stringify(path.join(BRIDGE_DIR, 'gutendocs-bridge.php'))});
      $disablesRevisions = false !== strpos($bridgeSrc, "add_filter( 'wp_revisions_to_keep', '__return_zero'");

      echo json_encode(array('docsWithoutFile' => $docsWithoutFile, 'importedInlineDoc' => $importedInlineDoc, 'w1' => $w1, 'w2' => $w2, 'w3' => $w3, 'f1' => $f1, 'f2' => $f2, 'contentAfterFileDocs' => $contentAfterFileDocs, 'disablesRevisions' => $disablesRevisions));
    `;
    const out = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
    assert.deepEqual(out.docsWithoutFile, [], 'gutendocs_bootstrap_documents() must ignore inline $config["documents"]');
    assert.equal(out.importedInlineDoc, false, 'inline $config["documents"] must never be imported');
    assert.equal(out.w1, 1);
    assert.equal(out.w2, 1, 'unchanged post must be skipped on warm restart');
    assert.equal(out.w3, 2, 'changed post from bootstrap-documents.json must be updated');
    assert.equal(out.contentAfterFileDocs, '<p>Hello v2</p>');
    assert.equal(out.f1, 1);
    assert.equal(out.f2, 1, 'rewrite rules must not be reflushed when unchanged');
    assert.equal(out.disablesRevisions, true);
  } finally {
    rmSync(ipcDir, { recursive: true, force: true });
  }
});

test('bootstrap activate skips activate_plugin() for already-active plugins', () => {
  const ipcDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-boot-plugins-'));
  const fakeWp = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-fake-wp-'));
  mkdirSync(path.join(fakeWp, 'wp-admin', 'includes'), { recursive: true });
  writeFileSync(path.join(fakeWp, 'wp-admin', 'includes', 'plugin.php'), '<?php\n');
  try {
    const phpScript = `
      define('ABSPATH', ${JSON.stringify(fakeWp + '/')});
      $GLOBALS['__options'] = array('active_plugins' => array('plug-a/a.php'));
      $GLOBALS['__activated_calls'] = array();
      $GLOBALS['__deactivated_calls'] = array();
      function gutendocs_bridge_config() {
        return array(
          'ipcDir' => ${JSON.stringify(ipcDir)},
          'theme' => 'gutendocs',
          'plugins' => array(
            array('slug' => 'plug-a', 'pluginFile' => 'plug-a/a.php'),
            array('slug' => 'plug-b', 'pluginFile' => 'plug-b/b.php'),
          ),
        );
      }
      function get_option($k, $d = false) { return array_key_exists($k, $GLOBALS['__options']) ? $GLOBALS['__options'][$k] : $d; }
      function update_option($k, $v, $a = null) { $GLOBALS['__options'][$k] = $v; return true; }
      function deactivate_plugins($p, $s = false) { $GLOBALS['__deactivated_calls'][] = $p; }
      function activate_plugin($p) { $GLOBALS['__activated_calls'][] = $p; return null; }
      function is_wp_error($v) { return false; }
      function get_stylesheet() { return 'gutendocs'; }
      function wp_get_theme($t) { return new class { public function errors() { return false; } public function exists() { return true; } }; }
      function gutendocs_write_atomic_json($path, $data) { file_put_contents($path, json_encode($data)); }

      require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'import.php'))};
      gutendocs_bootstrap_activate();
      echo json_encode(array(
        'activatedCalls' => $GLOBALS['__activated_calls'],
        'hasRemovedOption' => array_key_exists('gutendocs_activated_plugins', $GLOBALS['__options']),
      ));
    `;
    const out = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
    assert.deepEqual(out.activatedCalls, ['plug-b/b.php']);
    assert.equal(out.hasRemovedOption, false, 'gutendocs_activated_plugins option must be removed');
  } finally {
    rmSync(ipcDir, { recursive: true, force: true });
    rmSync(fakeWp, { recursive: true, force: true });
  }
});

test('dateGmt, modifiedGmt, and customMeta sync across bridge date helper, raw PDO batch import, WP fallback, reconcile, and editor saves', () => {
  const ipcDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-date-meta-bridge-'));
  try {
    // Part A: real gutendocs_apply_status_date_fields from gutendocs-bridge.php
    const bridgeDateScript = `
      define('ABSPATH', '/tmp/');
      define('GUTENDOCS_IPC_CONFIG_PATH', '/tmp/nonexistent-gutendocs-date-meta.json');
      class WP_Post {
        public $ID, $post_status, $post_date, $post_date_gmt;
        public function __construct($a) { foreach ($a as $k => $v) $this->$k = $v; }
      }
      function add_action() {}
      function add_filter() {}
      function get_date_from_gmt($gmt) {
        $ts = strtotime($gmt . ' UTC');
        return false !== $ts ? gmdate('Y-m-d H:i:s', $ts + 3600) : $gmt;
      }
      function get_gmt_from_date($local) { return $local; }
      function current_time($type, $gmt = false) { return $gmt ? '2026-12-26 12:00:00' : '2026-12-26 13:00:00'; }
      require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'gutendocs-bridge.php'))};

      $arrAuthored = array();
      gutendocs_apply_status_date_fields($arrAuthored, 'publish', null, null, '2024-07-04 10:15:00');
      $arrFutureFallback = array();
      gutendocs_apply_status_date_fields($arrFutureFallback, 'future', null, '2027-12-26 12:00:00', null);
      echo json_encode(array('arrAuthored' => $arrAuthored, 'arrFutureFallback' => $arrFutureFallback));
    `;
    const bridgeDates = JSON.parse(execFileSync('php', ['-r', bridgeDateScript], { encoding: 'utf8' }));
    assert.deepEqual(bridgeDates.arrAuthored, {
      post_date: '2024-07-04 11:15:00',
      post_date_gmt: '2024-07-04 10:15:00',
      edit_date: true,
    });
    assert.deepEqual(bridgeDates.arrFutureFallback, {
      post_date: '2027-12-26 13:00:00',
      post_date_gmt: '2027-12-26 12:00:00',
      edit_date: true,
    });

    // Part B: raw PDO batch import, WP fallback import, reconcile, and editor saves
    const phpScript = `
      define('ABSPATH', '/tmp/');

      class WP_Post {
        public $ID, $post_type, $post_status, $post_name, $post_title, $menu_order = 0, $post_parent = 0, $post_content = '', $post_date = '', $post_date_gmt = '', $post_modified = '', $post_modified_gmt = '', $comment_status = 'closed', $ping_status = 'closed', $guid = '';
        public function __construct($a) { foreach ($a as $k => $v) $this->$k = $v; }
      }
      class WP_REST_Request {
        private $params;
        public function __construct($params = array()) { $this->params = $params; }
        public function get_route() { return '/wp/v2/posts/201'; }
        public function has_param($k) { return array_key_exists($k, $this->params); }
        public function get_param($k) { return $this->params[$k] ?? null; }
      }
      class WP_Rewrite {
        public function set_permalink_structure($s) {}
        public function flush_rules($h = false) {}
      }

      // Lightweight in-memory PDO subclass so raw PDO batch tests run even when host CLI php lacks pdo_sqlite
      class FakePdo extends PDO {
        public $posts = array();
        public $postmeta = array();
        private $inTx = false;
        public function __construct() {}
        public function inTransaction(): bool { return $this->inTx; }
        public function exec(string $statement): int|false {
          if (stripos($statement, 'BEGIN') === 0) $this->inTx = true;
          elseif (stripos($statement, 'COMMIT') === 0 || stripos($statement, 'ROLLBACK') === 0) $this->inTx = false;
          return 0;
        }
        public function prepare(string $query, array $options = array()): PDOStatement|false {
          return new class($this, $query) extends PDOStatement {
            private $pdo, $sql, $last = false;
            public function __construct($pdo, $sql) { $this->pdo = $pdo; $this->sql = $sql; }
            public function execute(?array $params = null): bool { $this->last = $this->pdo->runSql($this->sql, $params ?? array()); return true; }
            public function fetchColumn(int $column = 0): mixed { return $this->last; }
          };
        }
        public function runSql(string $sql, array $params) {
          if (0 === strpos($sql, 'INSERT OR REPLACE INTO wp_posts')) {
            $id = (int) $params[0];
            $this->posts[$id] = array(
              'post_date' => $params[2],
              'post_date_gmt' => $params[3],
              'post_content' => $params[4],
              'post_title' => $params[5],
              'post_status' => $params[6],
              'post_name' => $params[9],
              'post_modified' => $params[10],
              'post_modified_gmt' => $params[11],
            );
            return true;
          }
          if (0 === strpos($sql, 'SELECT meta_value FROM wp_postmeta')) {
            $id = (int) $params[0];
            return $this->postmeta[$id]['_gutendocs_custom_meta_keys'] ?? false;
          }
          if (0 === strpos($sql, 'DELETE FROM wp_postmeta WHERE post_id = ? AND meta_key IN (')) {
            $id = (int) $params[0];
            if (preg_match_all("/'([^']+)'/", $sql, $m)) {
              foreach ($m[1] as $k) unset($this->postmeta[$id][$k]);
            }
            return true;
          }
          if (0 === strpos($sql, 'DELETE FROM wp_postmeta WHERE post_id = ? AND meta_key = ?')) {
            unset($this->postmeta[(int) $params[0]][(string) $params[1]]);
            return true;
          }
          if (0 === strpos($sql, 'INSERT INTO wp_postmeta')) {
            $this->postmeta[(int) $params[0]][(string) $params[1]] = (string) $params[2];
            return true;
          }
          return false;
        }
      }
      $pdo = new FakePdo();

      $GLOBALS['__wpdb_updates'] = array();
      $GLOBALS['wpdb'] = new class {
        public $posts = 'wp_posts';
        public $postmeta = 'wp_postmeta';
        public function update($table, $data, $where) {
          $GLOBALS['__wpdb_updates'][] = array('table' => $table, 'data' => $data, 'where' => $where);
          $id = (int) ($where['ID'] ?? 0);
          if ($table === 'wp_posts' && isset($GLOBALS['__posts'][$id])) {
            foreach ($data as $k => $v) { $GLOBALS['__posts'][$id]->$k = $v; }
          }
          return 1;
        }
      };
      $GLOBALS['wp_rewrite'] = new WP_Rewrite();
      $GLOBALS['__posts'] = array();
      $GLOBALS['__meta'] = array();
      $GLOBALS['__options'] = array();
      $GLOBALS['__ipc_calls'] = array();
      $GLOBALS['__cfg'] = array(
        'mode' => 'edit',
        'ipcDir' => ${JSON.stringify(ipcDir)},
        'theme' => 'gutendocs',
        'siteTitle' => 'Blog',
        'contentTypes' => array(
          array('folder' => 'posts', 'type' => 'post', 'hierarchical' => false),
          array('folder' => 'pages', 'type' => 'page', 'hierarchical' => true),
        ),
      );

      function add_action() {}
      function add_filter() {}
      function gutendocs_bridge_config() { return $GLOBALS['__cfg']; }
      function gutendocs_bridge_mode() { return 'edit'; }
      function gutendocs_is_importing() { return !empty($GLOBALS['gutendocs_importing']); }
      function gutendocs_valid_document_statuses() { return array('publish', 'draft', 'private', 'pending', 'future'); }
      function gutendocs_normalize_post_status($s) { return in_array($s, gutendocs_valid_document_statuses(), true) ? $s : 'publish'; }
      function gutendocs_is_future_mysql_date($gmt, $local = '', $cutoff = null) {
        $c = $cutoff ?? time();
        $ts = '' !== trim($gmt) && '0000-00-00 00:00:00' !== trim($gmt) ? strtotime(trim($gmt) . ' UTC') : false;
        return false !== $ts && $ts > $c;
      }
      function gutendocs_post_has_future_date(WP_Post $p) { return 'future' === $p->post_status || gutendocs_is_future_mysql_date((string) $p->post_date_gmt, (string) $p->post_date); }
      function gutendocs_apply_status_date_fields(array &$postarr, string $post_status, ?WP_Post $existing = null, ?string $future_date_gmt = null, ?string $explicit_date_gmt = null): void {
        $authored = gutendocs_normalize_mysql_datetime($explicit_date_gmt);
        if (null !== $authored) {
          $postarr['post_date'] = get_date_from_gmt($authored);
          $postarr['post_date_gmt'] = $authored;
          $postarr['edit_date'] = true;
          return;
        }
        if ('future' === $post_status) {
          $fg = $future_date_gmt ?? gmdate('Y-m-d H:i:s', time() + 31536000);
          $postarr['post_date'] = get_date_from_gmt($fg);
          $postarr['post_date_gmt'] = $fg;
          $postarr['edit_date'] = true;
        }
      }
      function gutendocs_find_local_admin_id() { return 1; }
      function get_current_user_id() { return 1; }
      function wp_set_current_user($id) {}
      function kses_remove_filters() {}
      function kses_init_filters() {}
      function get_stylesheet() { return 'gutendocs'; }
      function get_template() { return 'gutendocs'; }
      function get_bloginfo($k) { return '7.2'; }
      function home_url($p = '') { return 'http://127.0.0.1:4123' . $p; }
      function get_date_from_gmt($gmt) {
        $ts = strtotime($gmt . ' UTC');
        return false !== $ts ? gmdate('Y-m-d H:i:s', $ts + 3600) : $gmt;
      }
      function get_gmt_from_date($local) {
        $ts = strtotime($local . ' UTC');
        return false !== $ts ? gmdate('Y-m-d H:i:s', $ts - 3600) : $local;
      }
      function current_time($type, $gmt = false) { return $gmt ? '2026-12-26 12:00:00' : '2026-12-26 13:00:00'; }
      function get_option($k, $d = false) { return array_key_exists($k, $GLOBALS['__options']) ? $GLOBALS['__options'][$k] : $d; }
      function update_option($k, $v, $a = null) { $GLOBALS['__options'][$k] = $v; return true; }
      function delete_option($k) { unset($GLOBALS['__options'][$k]); return true; }
      function get_posts($args) { return array_values($GLOBALS['__posts']); }
      function get_post($id) { return $GLOBALS['__posts'][(int) $id] ?? null; }
      function get_post_meta($id, $k = '', $single = false) {
        if ($k === '') return $GLOBALS['__meta'][(int) $id] ?? array();
        if (!isset($GLOBALS['__meta'][(int) $id][$k])) return $single ? '' : array();
        $v = $GLOBALS['__meta'][(int) $id][$k];
        return $single ? $v[0] : $v;
      }
      function update_post_meta($id, $k, $v) { $GLOBALS['__meta'][(int) $id][$k] = array($v); return true; }
      function delete_post_meta($id, $k) { unset($GLOBALS['__meta'][(int) $id][$k]); return true; }
      function get_post_thumbnail_id($id) { return 0; }
      function set_post_thumbnail($id, $t) { return true; }
      function delete_post_thumbnail($id) { return true; }
      function wp_slash($v) { return $v; }
      function is_wp_error($v) { return false; }
      function wp_json_encode($v) { return json_encode($v); }
      function wp_is_post_revision($id) { return false; }
      function wp_is_post_autosave($id) { return false; }
      function is_post_type_hierarchical($t) { return $t === 'page'; }
      function sanitize_title($s) { return strtolower(preg_replace('/[^a-z0-9-]+/i', '-', trim($s))); }
      function wp_insert_post($arr, $err = false) {
        $id = (int) ($arr['import_id'] ?? $arr['ID'] ?? 201);
        $arr['ID'] = $id;
        $arr['post_modified'] = current_time('mysql');
        $arr['post_modified_gmt'] = current_time('mysql', true);
        $GLOBALS['__posts'][$id] = new WP_Post($arr);
        return $id;
      }
      function wp_update_post($arr, $err = false) {
        $id = (int) $arr['ID'];
        foreach ($arr as $k => $v) $GLOBALS['__posts'][$id]->$k = $v;
        $GLOBALS['__posts'][$id]->post_modified = current_time('mysql');
        $GLOBALS['__posts'][$id]->post_modified_gmt = current_time('mysql', true);
        return $id;
      }
      function gutendocs_ipc_request($op, $key, $hash, $payload, $timeout) {
        $GLOBALS['__ipc_calls'][] = array('op' => $op, 'key' => $key, 'payload' => $payload);
        return array('status' => 'ok', 'key' => $key, 'currentHash' => str_repeat('d', 64), 'document' => array('metadata' => $payload['metadata'], 'postContent' => $payload['postContent'] ?? ''));
      }

      require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'import.php'))};
      require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'document-metadata.php'))};
      require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'reconcile.php'))};
      require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'sync.php'))};

      // 1. Raw PDO batch upsert writes dateGmt, modifiedGmt, and customMeta (without removed _gutendocs_date_gmt/_gutendocs_bootstrap_digest), then removes deleted customMeta on update
      $pdoDoc1 = array(
        'key' => 'posts/launch',
        'wpType' => 'post',
        'postId' => 301,
        'slug' => 'launch',
        'route' => '/posts/launch/',
        'baseHash' => 'h1',
        'dateGmt' => '2025-05-01 08:30:00',
        'modifiedGmt' => '2025-06-02 09:45:00',
        'metadata' => array('title' => 'Launch', 'status' => 'publish', 'order' => 0),
        'customMeta' => array('subtitle' => 'Day one', 'old_key' => 'drop-later', '_edit_lock' => 'blocked'),
      );
      $pdoOk1 = gutendocs_bootstrap_raw_pdo_upsert_batch($pdo, array(array(
        'post_id' => 301, 'wp_type' => 'post', 'post_status' => 'publish', 'existing' => null,
        'doc' => $pdoDoc1, 'post_content' => '<p>Go</p>', 'post_title' => 'Launch', 'slug' => 'launch',
        'post_parent' => 0, 'menu_order' => 0,
      )), 1, '2027-12-26 12:00:00');

      $pdoRow1 = array_intersect_key($pdo->posts[301] ?? array(), array_flip(array('post_date', 'post_date_gmt', 'post_modified', 'post_modified_gmt')));
      $pdoMeta1 = $pdo->postmeta[301] ?? array();

      // Second raw PDO batch removes old_key and updates modifiedGmt
      $pdoDoc2 = $pdoDoc1;
      unset($pdoDoc2['customMeta']['old_key']);
      $pdoDoc2['modifiedGmt'] = '2025-07-03 11:00:00';
      $pdoOk2 = gutendocs_bootstrap_raw_pdo_upsert_batch($pdo, array(array(
        'post_id' => 301, 'wp_type' => 'post', 'post_status' => 'publish', 'existing' => null,
        'doc' => $pdoDoc2, 'post_content' => '<p>Go</p>', 'post_title' => 'Launch', 'slug' => 'launch',
        'post_parent' => 0, 'menu_order' => 0,
      )), 1, '2027-12-26 12:00:00');
      $pdoRow2 = array_intersect_key($pdo->posts[301] ?? array(), array_flip(array('post_modified', 'post_modified_gmt')));
      $pdoMeta2 = $pdo->postmeta[301] ?? array();

      // gutendocs_bootstrap_post_matches_current detects dateGmt, modifiedGmt, baseHash, parent, order, status, and title drift
      $existing301 = new WP_Post(array(
        'ID' => 301, 'post_type' => 'post', 'post_status' => 'publish', 'post_name' => 'launch',
        'post_title' => 'Launch', 'menu_order' => 0, 'post_parent' => 0, 'post_content' => '<p>Go</p>',
        'post_date_gmt' => '2025-05-01 08:30:00', 'post_modified_gmt' => '2025-06-02 09:45:00',
      ));
      update_post_meta(301, '_gutendocs_key', 'posts/launch');
      update_post_meta(301, '_gutendocs_route', '/posts/launch/');
      update_post_meta(301, '_gutendocs_base_hash', 'h1');
      $matchSame = gutendocs_bootstrap_post_matches_current($existing301, $pdoDoc1, 'Launch', 'publish', 0, 0, '<p>Go</p>');
      $matchDateDiff = gutendocs_bootstrap_post_matches_current($existing301, array_merge($pdoDoc1, array('dateGmt' => '2025-05-02 08:30:00')), 'Launch', 'publish', 0, 0, '<p>Go</p>');
      $matchModDiff = gutendocs_bootstrap_post_matches_current($existing301, array_merge($pdoDoc1, array('modifiedGmt' => '2025-06-03 09:45:00')), 'Launch', 'publish', 0, 0, '<p>Go</p>');
      $matchHashDiff = gutendocs_bootstrap_post_matches_current($existing301, array_merge($pdoDoc1, array('baseHash' => 'h2')), 'Launch', 'publish', 0, 0, '<p>Go</p>');
      $matchParentDiff = gutendocs_bootstrap_post_matches_current($existing301, $pdoDoc1, 'Launch', 'publish', 0, 10, '<p>Go</p>');
      $matchOrderDiff = gutendocs_bootstrap_post_matches_current($existing301, $pdoDoc1, 'Launch', 'publish', 5, 0, '<p>Go</p>');
      $matchStatusDiff = gutendocs_bootstrap_post_matches_current($existing301, $pdoDoc1, 'Launch', 'draft', 0, 0, '<p>Go</p>');
      $matchTitleDiff = gutendocs_bootstrap_post_matches_current($existing301, $pdoDoc1, 'Renamed', 'publish', 0, 0, '<p>Go</p>');

      // 2. Reconcile applies dateGmt + modifiedGmt via $wpdb->update without _gutendocs_date_gmt, and detects modifiedGmt change
      $map = array();
      $recDoc = array(
        'key' => 'posts/release',
        'wpType' => 'post',
        'slug' => 'release',
        'route' => '/posts/release/',
        'baseHash' => str_repeat('a', 64),
        'dateGmt' => '2025-09-10 14:00:00',
        'modifiedGmt' => '2025-09-12 16:30:00',
        'metadata' => array('title' => 'Release', 'status' => 'publish', 'order' => 0),
        'postContent' => '<p>Notes</p>',
      );
      $recRes1 = gutendocs_upsert_projected_document($recDoc, $map);
      $pid = $recRes1['post_id'];
      $recPost1 = array(
        'post_date' => $GLOBALS['__posts'][$pid]->post_date,
        'post_date_gmt' => $GLOBALS['__posts'][$pid]->post_date_gmt,
        'post_modified' => $GLOBALS['__posts'][$pid]->post_modified,
        'post_modified_gmt' => $GLOBALS['__posts'][$pid]->post_modified_gmt,
        'hasRemovedDateMeta' => '' !== (string) get_post_meta($pid, '_gutendocs_date_gmt', true),
      );
      $recSame = gutendocs_upsert_projected_document($recDoc, $map);
      $recTouched = gutendocs_upsert_projected_document(array_merge($recDoc, array('modifiedGmt' => '2025-09-15 18:00:00')), $map);
      $recModAfterTouch = $GLOBALS['__posts'][$pid]->post_modified_gmt;

      // 3. Editor saves: unchanged date omits metadata.date; edited date sends ISO-8601 UTC; auto future placeholder omits metadata.date
      gutendocs_begin_pending_rest_write(array('post_id' => $pid, 'post_type' => 'post', 'base_hash' => str_repeat('a', 64), 'prev_date_gmt' => '2025-09-10 14:00:00'));
      gutendocs_on_rest_after_insert($GLOBALS['__posts'][$pid], new WP_REST_Request(array('title' => 'Release')), false);
      $saveUnchanged = end($GLOBALS['__ipc_calls']);

      $GLOBALS['__posts'][$pid]->post_date_gmt = '2026-03-15 14:45:00';
      $GLOBALS['__posts'][$pid]->post_date = get_date_from_gmt('2026-03-15 14:45:00');
      gutendocs_begin_pending_rest_write(array('post_id' => $pid, 'post_type' => 'post', 'base_hash' => str_repeat('d', 64), 'prev_date_gmt' => '2025-09-10 14:00:00'));
      gutendocs_on_rest_after_insert($GLOBALS['__posts'][$pid], new WP_REST_Request(array('date_gmt' => '2026-03-15T14:45:00')), false);
      $saveEditedDate = end($GLOBALS['__ipc_calls']);

      // Auto-adjusted placeholder future date must NOT leak metadata.date
      $prepFuture = (object) array('post_status' => 'future');
      gutendocs_begin_pending_rest_write(array('post_id' => $pid, 'post_type' => 'post', 'base_hash' => str_repeat('d', 64), 'prev_date_gmt' => '2026-03-15 14:45:00'));
      gutendocs_adjust_rest_prepared_post_dates($prepFuture, new WP_REST_Request(array('status' => 'future')), $GLOBALS['__posts'][$pid]);
      $GLOBALS['__posts'][$pid]->post_status = 'future';
      $GLOBALS['__posts'][$pid]->post_date_gmt = $prepFuture->post_date_gmt;
      $GLOBALS['__posts'][$pid]->post_date = $prepFuture->post_date;
      gutendocs_on_rest_after_insert($GLOBALS['__posts'][$pid], new WP_REST_Request(array('status' => 'future')), false);
      $saveAutoFuture = end($GLOBALS['__ipc_calls']);

      echo json_encode(array(
        'pdoOk1' => $pdoOk1,
        'pdoRow1' => $pdoRow1,
        'pdoMeta1' => $pdoMeta1,
        'pdoOk2' => $pdoOk2,
        'pdoRow2' => $pdoRow2,
        'pdoMeta2HasOldKey' => array_key_exists('old_key', $pdoMeta2),
        'pdoMeta2Subtitle' => $pdoMeta2['subtitle'] ?? null,
        'matchChecks' => array(
          'same' => $matchSame,
          'dateDiff' => $matchDateDiff,
          'modDiff' => $matchModDiff,
          'hashDiff' => $matchHashDiff,
          'parentDiff' => $matchParentDiff,
          'orderDiff' => $matchOrderDiff,
          'statusDiff' => $matchStatusDiff,
          'titleDiff' => $matchTitleDiff,
        ),
        'recPost1' => $recPost1,
        'recSameSkipped' => $recSame['skipped'],
        'recTouchedSkipped' => $recTouched['skipped'],
        'recModAfterTouch' => $recModAfterTouch,
        'saveUnchangedHasDate' => array_key_exists('date', $saveUnchanged['payload']['metadata']),
        'saveEditedDateVal' => $saveEditedDate['payload']['metadata']['date'] ?? null,
        'saveAutoFutureHasDate' => array_key_exists('date', $saveAutoFuture['payload']['metadata']),
      ));
    `;
    const out = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));

    assert.equal(out.pdoOk1, true);
    assert.deepEqual(out.pdoRow1, {
      post_date: '2025-05-01 09:30:00',
      post_date_gmt: '2025-05-01 08:30:00',
      post_modified: '2025-06-02 10:45:00',
      post_modified_gmt: '2025-06-02 09:45:00',
    });
    assert.equal(out.pdoMeta1._gutendocs_date_gmt, undefined);
    assert.equal(out.pdoMeta1._gutendocs_bootstrap_digest, undefined);
    assert.equal(out.pdoMeta1._gutendocs_snapshot, undefined);
    assert.equal(out.pdoMeta1._gutendocs_metadata, undefined);
    assert.equal(out.pdoMeta1.subtitle, 'Day one');
    assert.equal(out.pdoMeta1.old_key, 'drop-later');
    assert.equal(out.pdoMeta1._edit_lock, undefined);

    assert.equal(out.pdoOk2, true);
    assert.deepEqual(out.pdoRow2, {
      post_modified: '2025-07-03 12:00:00',
      post_modified_gmt: '2025-07-03 11:00:00',
    });
    assert.equal(out.pdoMeta2HasOldKey, false);
    assert.equal(out.pdoMeta2Subtitle, 'Day one');

    assert.deepEqual(out.matchChecks, {
      same: true,
      dateDiff: false,
      modDiff: false,
      hashDiff: false,
      parentDiff: false,
      orderDiff: false,
      statusDiff: false,
      titleDiff: false,
    });

    assert.deepEqual(out.recPost1, {
      post_date: '2025-09-10 15:00:00',
      post_date_gmt: '2025-09-10 14:00:00',
      post_modified: '2025-09-12 17:30:00',
      post_modified_gmt: '2025-09-12 16:30:00',
      hasRemovedDateMeta: false,
    });
    assert.equal(out.recSameSkipped, true);
    assert.equal(out.recTouchedSkipped, false);
    assert.equal(out.recModAfterTouch, '2025-09-15 18:00:00');

    assert.equal(out.saveUnchangedHasDate, false);
    assert.equal(out.saveEditedDateVal, '2026-03-15T14:45:00Z');
    assert.equal(out.saveAutoFutureHasDate, false);
  } finally {
    rmSync(ipcDir, { recursive: true, force: true });
  }
});

test('GD-56: reconcile.php uses gutendocs_retired quarantine, native escaped admin_notices, digest marker, and X-Gutendocs-Skip-Reconcile', () => {
  const phpScript = `
    define('ABSPATH', '/tmp/');
    class WP_Post { public $ID, $post_type, $post_status, $post_title = 'Doc', $post_name = 'doc', $menu_order = 0, $post_parent = 0; public function __construct($a) { foreach ($a as $k => $v) $this->$k = $v; } }
    class WP_Post_Type { public $cap; public function __construct() { $this->cap = (object) array('edit_posts' => 'edit_pages'); } }
    $GLOBALS['__posts'] = array(55 => new WP_Post(array('ID' => 55, 'post_type' => 'page', 'post_status' => 'publish')));
    $GLOBALS['__meta'] = array(55 => array('_gutendocs_key' => 'pages/gone', '_gutendocs_base_hash' => str_repeat('a', 64)));
    $GLOBALS['__ipc_calls'] = array();
    function gutendocs_managed_post_types() { return array('page'); }
    function gutendocs_valid_document_statuses() { return array('publish', 'draft', 'private', 'pending', 'future'); }
    function wp_json_encode($v) { return json_encode($v); }
    function get_post($id) { return $GLOBALS['__posts'][(int) $id] ?? null; }
    function get_posts($args = array()) { return array_values($GLOBALS['__posts']); }
    function get_post_meta($id, $k, $s = true) { return $GLOBALS['__meta'][(int) $id][$k] ?? ''; }
    function update_post_meta($id, $k, $v) { $GLOBALS['__meta'][(int) $id][$k] = $v; return true; }
    function delete_post_meta($id, $k) { unset($GLOBALS['__meta'][(int) $id][$k]); return true; }
    function kses_remove_filters() {}
    function kses_init_filters() {}
    function wp_slash($v) { return $v; }
    function wp_update_post($arr) { foreach ($arr as $k => $v) $GLOBALS['__posts'][(int) $arr['ID']]->$k = $v; return (int) $arr['ID']; }
    function get_post_type_object($t) { return $t === 'page' ? new WP_Post_Type() : null; }
    function current_user_can($cap) { return true; }
    function sanitize_key($s) { return preg_replace('/[^a-z0-9_\\-]/', '', strtolower((string) $s)); }
    function esc_html($s) { return htmlspecialchars((string) $s, ENT_QUOTES, 'UTF-8'); }
    function esc_attr($s) { return htmlspecialchars((string) $s, ENT_QUOTES, 'UTF-8'); }
    function gutendocs_ipc_request($op) { $GLOBALS['__ipc_calls'][] = $op; return array('status' => 'ok', 'documents' => array(), 'diagnostics' => array()); }

    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'reconcile.php'))};

    $tombBefore = gutendocs_is_post_tombstoned(55);
    gutendocs_quarantine_post(55);
    $GLOBALS['pagenow'] = 'edit.php';
    $_GET = array('post_type' => 'page');
    ob_start(); gutendocs_render_list_diagnostics_notice(); $emptyNotice = ob_get_clean();
    $GLOBALS['gutendocs_request_pinned']['types']['page']['diagnostics'] = array(
      array('relativeFile' => 'pages/<bad>.md', 'line' => 3, 'column' => 2, 'message' => 'Bad <script>xss</script>'),
    );
    ob_start(); gutendocs_render_list_diagnostics_notice(); $renderedNotice = ob_get_clean();
    ob_start(); gutendocs_render_list_digest_marker('top'); $digestTop = ob_get_clean();
    ob_start(); gutendocs_render_list_digest_marker('bottom'); $digestBottom = ob_get_clean();

    $_SERVER['REQUEST_METHOD'] = 'GET';
    $_SERVER['HTTP_X_GUTENDOCS_SKIP_RECONCILE'] = '1';
    gutendocs_on_load_edit_reconcile();
    $ipcAfterSkip = count($GLOBALS['__ipc_calls']);
    unset($_SERVER['HTTP_X_GUTENDOCS_SKIP_RECONCILE'], $GLOBALS['gutendocs_request_pinned']);
    gutendocs_on_load_edit_reconcile();

    echo json_encode(array(
      'tombBefore' => $tombBefore,
      'tombAfter' => gutendocs_is_post_tombstoned(55),
      'statusAfter' => $GLOBALS['__posts'][55]->post_status,
      'hasLegacyMeta' => isset($GLOBALS['__meta'][55]['_gutendocs_deleted']) || isset($GLOBALS['__meta'][55]['_gutendocs_retired_reason']),
      'emptyNotice' => $emptyNotice,
      'renderedNotice' => $renderedNotice,
      'digestTop' => $digestTop,
      'digestBottom' => $digestBottom,
      'ipcAfterSkip' => $ipcAfterSkip,
      'ipcAfterLoad' => count($GLOBALS['__ipc_calls']),
    ));
  `;
  const out = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  assert.equal(out.tombBefore, false);
  assert.equal(out.tombAfter, true);
  assert.equal(out.statusAfter, 'gutendocs_retired');
  assert.equal(out.hasLegacyMeta, false);
  assert.equal(out.emptyNotice, '');
  assert.match(out.renderedNotice, /gutendocs-list-diagnostics-notice/);
  assert.ok(out.renderedNotice.includes('pages/&lt;bad&gt;.md:3:2') && out.renderedNotice.includes('Bad &lt;script&gt;xss&lt;/script&gt;'));
  assert.equal(out.renderedNotice.includes('<script>'), false);
  assert.match(out.digestTop, /data-gutendocs-list-digest="[a-f0-9]{64}"/);
  assert.equal(out.digestBottom, '');
  assert.equal(out.ipcAfterSkip, 0, 'X-Gutendocs-Skip-Reconcile: 1 must skip reconcile IPC');
  assert.equal(out.ipcAfterLoad, 1);
});

test('GD-73: local-frontend.php and sync.php resolve mixed-case .MD/route/alias links to canonical lowercase URLs and lowercase keys', () => {
  const phpScript = `
    define('ABSPATH', '/tmp/');
    $GLOBALS['__meta'] = array(
      11 => array(
        '_gutendocs_key' => 'pages/guides/release-notes',
        '_gutendocs_route' => '/guides/release-notes/',
        '_gutendocs_overrides' => array('aliases' => array('/Old-Path/Setup')),
      ),
      12 => array('_gutendocs_key' => 'posts/hello-world', '_gutendocs_route' => '/blog/2026/hello-world/'),
    );
    $GLOBALS['__permalinks'] = array(
      11 => 'http://127.0.0.1:4123/guides/release-notes/',
      12 => 'http://127.0.0.1:4123/blog/2026/hello-world/',
    );
    function home_url($p = '') { return 'http://127.0.0.1:4123' . $p; }
    function get_post_meta($id, $k, $s = true) { return $GLOBALS['__meta'][(int)$id][$k] ?? ''; }
    function get_permalink($id) { return $GLOBALS['__permalinks'][(int)$id] ?? ''; }
    function gutendocs_active_key_to_id_map() {
      return array('pages/guides/release-notes' => 11, 'posts/hello-world' => 12);
    }

    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'import.php'))};
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'document-metadata.php'))};
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'sync.php'))};
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'local-frontend.php'))};

    echo json_encode(array(
      'mdUpper' => gutendocs_local_frontend_resolve_md_href('./Guides/Release-Notes.MD#install-step', 'pages/index'),
      'mdLower' => gutendocs_local_frontend_resolve_md_href('./guides/release-notes.md', 'pages/index'),
      'routeUpper' => gutendocs_local_frontend_resolve_route_href('/Guides/Release-Notes/?tab=1#install-step', '/'),
      'aliasUpper' => gutendocs_local_frontend_resolve_route_href('/Old-Path/Setup/#install-step', '/'),
      'sameOriginUpper' => gutendocs_local_frontend_resolve_route_href('http://127.0.0.1:4123/Blog/2026/Hello-World/', '/'),
      'externalIgnored' => gutendocs_local_frontend_resolve_route_href('https://External.Example.com/Docs/UpperCase/', '/'),
      'normRoute' => gutendocs_normalize_route('/Guides/Release-Notes/'),
      'routeFromKey' => gutendocs_compute_route_from_key('pages/Guides/Index'),
      'siblingKey' => gutendocs_compute_sibling_key('pages/Guides/Release-Notes', 'New-Slug'),
    ));
  `;
  const out = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  assert.deepEqual(out, {
    mdUpper: 'http://127.0.0.1:4123/guides/release-notes/#install-step',
    mdLower: 'http://127.0.0.1:4123/guides/release-notes/',
    routeUpper: '/guides/release-notes/?tab=1#install-step',
    aliasUpper: '/guides/release-notes/#install-step',
    sameOriginUpper: 'http://127.0.0.1:4123/blog/2026/hello-world/',
    externalIgnored: null,
    normRoute: '/guides/release-notes/',
    routeFromKey: '/guides/',
    siblingKey: 'pages/guides/new-slug',
  });
});

test('GD-70: wp-admin cleanup hooks hide Plugins menu, admin bar user menu, welcome/update banners, dashboard widgets, and editor welcome guides', () => {
  const phpScript = `
    define('ABSPATH', '/tmp/');
    $GLOBALS['__actions'] = $GLOBALS['__removed_actions'] = $GLOBALS['__removed_menus'] = $GLOBALS['__removed_meta_boxes'] = $GLOBALS['__dequeued'] = array();
    $GLOBALS['__user_opt'] = array(
      1 => array(
        'persisted_preferences' => array(
          'core/edit-post' => array('welcomeGuide' => true, 'isComplementaryAreaVisible' => true),
          'custom/plugin' => array('keep' => 'yes'),
        ),
      ),
    );
    class WP_Mock_Admin_Bar {
      public $nodes = array('site-name' => true, 'new-content' => true, 'my-account' => true, 'edit' => true);
      public function remove_node($id) { unset($this->nodes[$id]); }
    }
    function add_action($hook, $cb, $prio = 10, $args = 1) { $GLOBALS['__actions'][$hook][] = array($cb, $prio); }
    function add_filter() {}
    function remove_action($hook, $cb, $prio = 10) { $GLOBALS['__removed_actions'][] = array($hook, $cb, $prio); }
    function remove_menu_page($slug) { $GLOBALS['__removed_menus'][] = $slug; }
    function remove_submenu_page($parent, $slug) {
      foreach ($GLOBALS['submenu'][$parent] ?? array() as $idx => $item) {
        if (($item[2] ?? null) === $slug) unset($GLOBALS['submenu'][$parent][$idx]);
      }
    }
    function remove_meta_box($id, $screen, $context) { $GLOBALS['__removed_meta_boxes'][] = array($id, $screen, $context); }
    function wp_dequeue_script($h) { $GLOBALS['__dequeued'][] = 'js:' . $h; }
    function wp_dequeue_style($h) { $GLOBALS['__dequeued'][] = 'css:' . $h; }
    function get_user_option($k, $uid = 0) { return $GLOBALS['__user_opt'][(int) $uid][$k] ?? false; }
    function update_user_option($uid, $k, $v) { $GLOBALS['__user_opt'][(int) $uid][$k] = $v; return true; }

    $cfgFile = tempnam(sys_get_temp_dir(), 'gd70-cfg-');
    file_put_contents($cfgFile, json_encode(array('mode' => 'edit')));
    define('GUTENDOCS_IPC_CONFIG_PATH', $cfgFile);
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'gutendocs-bridge.php'))};
    @unlink($cfgFile);

    $corePlugins = array(5 => array('Installed Plugins', 'activate_plugins', 'plugins.php'), 10 => array('Add Plugin', 'install_plugins', 'plugin-install.php'));
    $GLOBALS['submenu'] = array('plugins.php' => $corePlugins);
    gutendocs_capture_core_admin_submenus();
    gutendocs_cleanup_admin_menu();
    $removedWithoutPlugin = $GLOBALS['__removed_menus'];

    $GLOBALS['__removed_menus'] = array();
    $GLOBALS['submenu'] = array('plugins.php' => $corePlugins);
    gutendocs_capture_core_admin_submenus();
    $GLOBALS['submenu']['plugins.php'][] = array('GD Submenu', 'manage_options', 'gd-plugin-sub');
    gutendocs_cleanup_admin_menu();

    $GLOBALS['__removed_actions'] = array();
    $bar = new WP_Mock_Admin_Bar();
    $GLOBALS['__actions']['admin_bar_menu'][0][0]($bar);
    $GLOBALS['__actions']['admin_init'][0][0]();
    $GLOBALS['__actions']['wp_dashboard_setup'][0][0]();
    gutendocs_init_default_editor_preferences(1);

    echo json_encode(array(
      'removedWithoutPlugin' => $removedWithoutPlugin,
      'removedWithPlugin' => $GLOBALS['__removed_menus'],
      'remainingPluginSlugs' => array_values(array_column($GLOBALS['submenu']['plugins.php'], 2)),
      'barNodes' => array_keys($bar->nodes),
      'removedActions' => $GLOBALS['__removed_actions'],
      'removedMetaBoxes' => $GLOBALS['__removed_meta_boxes'],
      'dequeued' => $GLOBALS['__dequeued'],
      'prefs' => $GLOBALS['__user_opt'][1]['persisted_preferences'],
    ));
  `;
  const out = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  assert.ok(out.removedWithoutPlugin.includes('plugins.php'));
  assert.equal(out.removedWithPlugin.includes('plugins.php'), false);
  assert.deepEqual(out.remainingPluginSlugs, ['gd-plugin-sub']);
  assert.deepEqual(out.barNodes, ['site-name', 'new-content', 'edit']);
  assert.deepEqual(out.removedActions, [
    ['admin_notices', 'update_nag', 3],
    ['welcome_panel', 'wp_welcome_panel', 10],
    ['admin_print_scripts-index.php', 'wp_localize_community_events', 10],
  ]);
  assert.deepEqual(out.removedMetaBoxes, [
    ['dashboard_site_health', 'dashboard', 'normal'],
    ['dashboard_activity', 'dashboard', 'normal'],
    ['dashboard_primary', 'dashboard', 'side'],
  ]);
  assert.deepEqual(out.dequeued, ['js:site-health', 'css:site-health']);
  assert.deepEqual(out.prefs['core/edit-post'], { welcomeGuide: false, welcomeGuideTemplate: false, isComplementaryAreaVisible: true });
  assert.deepEqual(out.prefs['core/edit-site'], { welcomeGuide: false, welcomeGuidePage: false, welcomeGuideStyles: false, welcomeGuideTemplate: false });
  assert.deepEqual(out.prefs['custom/plugin'], { keep: 'yes' });
  assert.match(out.prefs._modified, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
});

test('GD-71: portable-refs.php hydrates/serializes synced patterns (including mixed-case), inlines navigation blocks, rewrites pattern links, and propagates updatedHosts', () => {
  const phpScript = `
    define('ABSPATH', '/tmp/');
    class WP_Post {
      public $ID, $post_type, $post_name, $post_content, $post_status;
      public function __construct($a) { foreach ($a as $k => $v) $this->$k = $v; }
    }
    class WP_REST_Response {
      private $data;
      public function __construct($d) { $this->data = $d; }
      public function get_data() { return $this->data; }
      public function set_data($d) { $this->data = $d; }
    }
    class WP_HTML_Tag_Processor {
      private $html, $matches = array(), $idx = -1;
      public function __construct($html) { $this->html = $html; }
      public function next_tag($tag) {
        if ($this->idx === -1) {
          preg_match_all('/<' . strtolower($tag) . '\\b[^>]*>/i', $this->html, $m, PREG_OFFSET_CAPTURE);
          $this->matches = $m[0];
        }
        $this->idx++;
        return isset($this->matches[$this->idx]);
      }
      public function get_attribute($name) {
        $tagHtml = $this->matches[$this->idx][0];
        return preg_match('/\\b' . preg_quote($name, '/') . '="([^"]*)"/i', $tagHtml, $m) ? $m[1] : null;
      }
      public function set_attribute($name, $val) {
        $oldTag = $this->matches[$this->idx][0];
        $newTag = preg_replace('/(\\b' . preg_quote($name, '/') . '=")[^"]*"/i', '$1' . $val . '"', $oldTag, 1);
        $this->html = str_replace($oldTag, $newTag, $this->html);
        $this->matches[$this->idx][0] = $newTag;
      }
      public function get_updated_html() { return $this->html; }
    }

    function parse_blocks($markup) {
      $tokens = preg_split('/(<!--\\s*\\/?wp:[a-z0-9\\/-]+(?:\\s+\\{.*?\\})?\\s*\\/?-->)/s', $markup, -1, PREG_SPLIT_DELIM_CAPTURE | PREG_SPLIT_NO_EMPTY);
      $stack = array(array('innerBlocks' => array(), 'innerContent' => array(), 'innerHTML' => ''));
      foreach ($tokens as $tok) {
        if (preg_match('/^<!--\\s*wp:([a-z0-9\\/-]+)(?:\\s+(\\{.*?\\}))?\\s*(\\/)?-->$/s', $tok, $m)) {
          $name = strpos($m[1], '/') === false ? 'core/' . $m[1] : $m[1];
          $attrs = !empty($m[2]) ? (json_decode($m[2], true) ?: array()) : array();
          $blk = array('blockName' => $name, 'attrs' => $attrs, 'innerBlocks' => array(), 'innerHTML' => '', 'innerContent' => array());
          if (!empty($m[3])) {
            $top = count($stack) - 1;
            $stack[$top]['innerBlocks'][] = $blk;
            $stack[$top]['innerContent'][] = null;
          } else {
            $stack[] = $blk;
          }
        } elseif (preg_match('/^<!--\\s*\\/wp:[a-z0-9\\/-]+\\s*-->$/s', $tok)) {
          if (count($stack) > 1) {
            $blk = array_pop($stack);
            $top = count($stack) - 1;
            $stack[$top]['innerBlocks'][] = $blk;
            $stack[$top]['innerContent'][] = null;
          }
        } else {
          $top = count($stack) - 1;
          $stack[$top]['innerHTML'] .= $tok;
          $stack[$top]['innerContent'][] = $tok;
        }
      }
      return $stack[0]['innerBlocks'];
    }
    function serialize_blocks($blocks) {
      $out = '';
      foreach ($blocks as $b) {
        if (!is_array($b) || empty($b['blockName'])) continue;
        $short = strpos($b['blockName'], 'core/') === 0 ? substr($b['blockName'], 5) : $b['blockName'];
        $attrs = !empty($b['attrs']) ? ' ' . json_encode($b['attrs'], JSON_UNESCAPED_SLASHES) : '';
        if (empty($b['innerBlocks']) && '' === trim((string)($b['innerHTML'] ?? ''))) {
          $out .= "<!-- wp:{$short}{$attrs} /-->";
        } else {
          $inner = serialize_blocks($b['innerBlocks'] ?? array());
          $out .= "<!-- wp:{$short}{$attrs} -->{$inner}<!-- /wp:{$short} -->";
        }
      }
      return $out;
    }

    $GLOBALS['__cfg'] = array(
      'mode' => 'edit',
      'mediaBasePath' => '/wp-content/gutendocs-media',
      'contentTypes' => array(
        array('folder' => 'pages', 'type' => 'page', 'public' => true),
        array('folder' => 'posts', 'type' => 'post', 'public' => true),
        array('folder' => 'patterns', 'type' => 'wp_block', 'public' => false),
      ),
    );
    $GLOBALS['__posts'] = array(
      10 => new WP_Post(array('ID' => 10, 'post_type' => 'page', 'post_name' => 'guide', 'post_status' => 'publish', 'post_content' => '<!-- wp:navigation {"ref":90} /-->')),
      20 => new WP_Post(array('ID' => 20, 'post_type' => 'wp_block', 'post_name' => 'mycta', 'post_status' => 'publish', 'post_content' => '<p>CTA</p>')),
      90 => new WP_Post(array(
        'ID' => 90,
        'post_type' => 'wp_navigation',
        'post_name' => 'page-nav',
        'post_status' => 'publish',
        'post_content' => '<!-- wp:navigation-link {"label":"Guide","id":10,"type":"page","kind":"post-type","url":"http://127.0.0.1:4123/guide/#sec"} /-->'
          . '<!-- wp:navigation-submenu {"label":"More","id":10,"type":"page","kind":"post-type","url":"http://127.0.0.1:4123/guide/"} --><!-- wp:navigation-link {"label":"Ext","url":"https://example.org/docs"} /--><!-- /wp:navigation-submenu -->',
      )),
    );
    $GLOBALS['__meta'] = array(
      10 => array('_gutendocs_key' => 'pages/guide', '_gutendocs_route' => '/guide/', '_gutendocs_base_hash' => str_repeat('a', 64)),
      20 => array('_gutendocs_key' => 'patterns/shared/mycta'),
    );
    $GLOBALS['__persisted_hosts'] = array();

    function gutendocs_bridge_config() { return $GLOBALS['__cfg']; }
    function gutendocs_valid_document_statuses() { return array('publish', 'draft', 'private', 'pending', 'future'); }
    function home_url($p = '') { return 'http://127.0.0.1:4123' . $p; }
    function is_admin() { return false; }
    function wp_is_block_theme() { return true; }
    function gutendocs_is_importing() { return false; }
    function wp_is_post_revision($id) { return false; }
    function wp_is_post_autosave($id) { return false; }
    function get_post($id) { return $GLOBALS['__posts'][(int)$id] ?? null; }
    function get_posts($args) {
      $types = (array)($args['post_type'] ?? array());
      return array_values(array_filter($GLOBALS['__posts'], fn($p) => in_array($p->post_type, $types, true) && isset($GLOBALS['__meta'][$p->ID]['_gutendocs_key'])));
    }
    function get_post_meta($id, $k, $s = true) { return $GLOBALS['__meta'][(int)$id][$k] ?? ''; }
    function get_permalink($id) { return isset($GLOBALS['__meta'][(int)$id]['_gutendocs_route']) ? home_url($GLOBALS['__meta'][(int)$id]['_gutendocs_route']) : ''; }
    function gutendocs_persist_post_save($post, $opts = array()) {
      $GLOBALS['__persisted_hosts'][] = array('id' => $post->ID, 'base_hash' => $opts['base_hash'] ?? '');
      $GLOBALS['__meta'][$post->ID]['_gutendocs_base_hash'] = str_repeat('b', 64);
    }

    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'portable-refs.php'))};
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'import.php'))};
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'site-editor.php'))};

    // 1. Hydrate mixed-case pattern ref (both gutendocs-doc: and plain theme path) + navigation-link ref; refuse non-public nav link
    $hydratedMd = gutendocs_hydrate_block_refs(
      '<!-- wp:block {"ref":"gutendocs-doc:patterns/Shared/MyCTA.md"} /-->'
      . '<!-- wp:navigation --><!-- wp:navigation-link {"label":"Guide","url":"gutendocs-doc:pages/guide.md#sec"} /-->'
      . '<!-- wp:navigation-link {"label":"NoPattern","url":"gutendocs-doc:patterns/Shared/MyCTA.md"} /--><!-- /wp:navigation -->'
    );
    $hydratedTheme = gutendocs_hydrate_block_refs('<!-- wp:block {"ref":"patterns/Shared/MyCTA.md"} /-->');

    // 2. Runtime route-based nav hydration (for inline Site Editor / Markdown nav blocks with route URLs)
    $runtimeNav = gutendocs_filter_runtime_block_refs(array(
      'blockName' => 'core/navigation-link',
      'attrs' => array('label' => 'Guide', 'url' => '/guide/', 'id' => 999999),
    ));

    // 3. Resolve portable blocks for Markdown save (inlines wp_navigation, strips media override id, converts pattern/nav refs)
    $inlinedNav = false;
    $resolvedMd = gutendocs_resolve_portable_blocks(
      '<!-- wp:block {"ref":20,"content":{"img":{"id":777,"url":"http://127.0.0.1:4123/wp-content/gutendocs-media/pages/assets/pic.png"}}} /-->'
      . '<!-- wp:navigation {"ref":90} /-->',
      true,
      $inlinedNav
    );

    // 4. Resolve portable blocks for Site Editor template save (plain patterns/<key>.md without gutendocs-doc: prefix)
    $resolvedTheme = gutendocs_resolve_portable_blocks('<!-- wp:block {"ref":20} /-->', false);

    // 5. Pattern link rewriting resolves relative .md against pattern folder while preserving host override URL
    $rewrittenPat = gutendocs_rewrite_pattern_block_md_links(
      '<p><a href="../../pages/guide.md#sec">From Pattern</a><a href="./host-override.md">Override</a></p>',
      array('attrs' => array('ref' => 20, 'content' => array('btn' => array('url' => './host-override.md'))))
    );

    // 6. Saving wp_navigation updates referencing Markdown host and exposes updatedHosts on REST response
    gutendocs_on_save_site_editor_navigation(90, $GLOBALS['__posts'][90], true);
    $resp = gutendocs_rest_attach_nav_updated_hosts(new WP_REST_Response(array('id' => 90)), $GLOBALS['__posts'][90]);

    echo json_encode(array(
      'hydratedMd' => $hydratedMd,
      'hydratedTheme' => $hydratedTheme,
      'runtimeNav' => $runtimeNav,
      'inlinedNav' => $inlinedNav,
      'resolvedMd' => $resolvedMd,
      'resolvedTheme' => $resolvedTheme,
      'rewrittenPat' => $rewrittenPat,
      'persistedHosts' => $GLOBALS['__persisted_hosts'],
      'navResponse' => $resp->get_data(),
    ));
  `;
  const out = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  assert.match(out.hydratedMd, /wp:block \{"ref":20\}/);
  assert.match(out.hydratedMd, /"id":10,"type":"page","kind":"post-type"/);
  assert.match(out.hydratedMd, /"url":"http:\/\/127\.0\.0\.1:4123\/guide\/#sec"/);
  assert.match(out.hydratedMd, /"url":"gutendocs-doc:patterns\/Shared\/MyCTA\.md"/, 'non-public wp_block must never hydrate as navigation-link');
  assert.match(out.hydratedTheme, /wp:block \{"ref":20\}/);

  assert.equal(out.runtimeNav.attrs.id, 10);
  assert.equal(out.runtimeNav.attrs.type, 'page');
  assert.equal(out.runtimeNav.attrs.kind, 'post-type');

  assert.equal(out.inlinedNav, true);
  assert.match(out.resolvedMd, /"ref":"gutendocs-doc:patterns\/shared\/mycta\.md"/);
  assert.doesNotMatch(out.resolvedMd, /"id":777/, 'override media numeric attachment id must be stripped');
  assert.doesNotMatch(out.resolvedMd, /"ref":90/, 'ephemeral wp_navigation ref must be stripped');
  assert.match(out.resolvedMd, /"url":"gutendocs-doc:pages\/guide\.md#sec"/);
  assert.doesNotMatch(out.resolvedMd, /"id":10/, 'numeric page id must be stripped from saved navigation-link');
  assert.match(out.resolvedMd, /"url":"https:\/\/example\.org\/docs"/);

  assert.equal(out.resolvedTheme, '<!-- wp:block {"ref":"patterns/shared/mycta.md"} /-->');
  assert.match(out.rewrittenPat, /href="http:\/\/127\.0\.0\.1:4123\/guide\/#sec"/);
  assert.match(out.rewrittenPat, /href="\.\/host-override\.md"/, 'host-page override URL must not be rewritten against pattern dir');
  assert.deepEqual(out.persistedHosts, [{ id: 10, base_hash: 'a'.repeat(64) }]);
  assert.deepEqual(out.navResponse.gutendocs.updatedHosts, [
    { id: 10, postType: 'page', baseHash: 'b'.repeat(64) },
  ]);
});
