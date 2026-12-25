import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { FileIpcServer } from '../../src/playground/ipc.js';
import { buildPostContent, discoverBlocks } from '../../src/blocks/index.js';
import { parseDocument } from '../../src/content/index.js';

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

test('PHP IPC client exchanges atomic envelopes and reconciles timed-out replies via result operation', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-php-ipc-'));
  const sessionId = 'php-ipc-test-session';
  let saveRuns = 0;
  let releaseSave;
  const saveGate = new Promise((r) => { releaseSave = r; });

  const server = new FileIpcServer({
    ipcDir: dir,
    sessionId,
    pollIntervalMs: 10,
    handler: async (env) => {
      if (env.operation === 'ping') return { status: 'ok', currentHash: null, pong: env.payload?.nonce };
      if (env.operation === 'save') {
        saveRuns += 1;
        await saveGate;
        return { status: 'ok', currentHash: 'a'.repeat(64), key: env.key };
      }
      return { status: 'invalid', currentHash: null };
    },
  });
  const orig = server._processRequestFile.bind(server);
  server._processRequestFile = async (filename) => {
    if (saveRuns > 0 && filename !== 'req_slow_save_001.json') releaseSave();
    return orig(filename);
  };
  server.start();

  try {
    const phpScript = `
      define('ABSPATH', '/tmp/');
      function wp_json_encode($v) { return json_encode($v); }
      function gutendocs_bridge_config() { return array('ipcDir' => ${JSON.stringify(dir)}, 'sessionId' => ${JSON.stringify(sessionId)}); }
      require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'ipc.php'))};
      $ping = gutendocs_ipc_request('ping', null, null, array('nonce' => 'abc123'), 5000);
      $save = gutendocs_ipc_request('save', 'pages/index', null, array('metadata' => array('title' => 'T')), 250, 'req_slow_save_001');
      echo json_encode(array('ping' => $ping, 'save' => $save));
    `;
    const { stdout } = await execFileAsync('php', ['-r', phpScript], { encoding: 'utf8' });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ping.pong, 'abc123');
    assert.equal(parsed.save.status, 'ok');
    assert.equal(parsed.save.reconciledRequestId, 'req_slow_save_001');
    assert.equal(saveRuns, 1);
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

test('Cut 2: gutendocs_restore_post_from_disk_after_failure deletes failed create and forces disk reimport on rejected update', () => {
  const phpScript = `
    define('ABSPATH', '/tmp/');
    $GLOBALS['__deleted'] = array();
    $GLOBALS['__refreshed'] = array();
    function wp_delete_post($id, $force) { $GLOBALS['__deleted'][] = array($id, $force, !empty($GLOBALS['gutendocs_importing'])); }
    function gutendocs_refresh_single_post_from_disk($id, $force) { $GLOBALS['__refreshed'][] = array($id, $force); return array('status' => 'ok'); }
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'document-metadata.php'))};

    gutendocs_restore_post_from_disk_after_failure(301, true);
    gutendocs_restore_post_from_disk_after_failure(101, false);
    echo json_encode(array('deleted' => $GLOBALS['__deleted'], 'refreshed' => $GLOBALS['__refreshed'], 'hasRollbackFn' => function_exists('gutendocs_rollback_post')));
  `;
  const parsed = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  assert.deepEqual(parsed.deleted, [[301, true, true]]);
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

test('GD-46: gutendocs_register_blocks registers render_callback in edit mode only for exact 8 bundled blocks and local renderPlan blocks with saved-wrapper pass-through', () => {
  const stageRoot = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-register-callbacks-'));
  const bundledSlugs = ['callout', 'tabs', 'tab', 'code', 'steps', 'cards', 'card', 'since'];
  const blocksConfig = [];

  const writeBlock = (slug, name, attrs = {}) => {
    const dir = path.join(stageRoot, slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, 'block.json'),
      JSON.stringify({ apiVersion: 3, name, title: slug, attributes: attrs, editorScript: 'file:./editor.js' }),
    );
    writeFileSync(path.join(dir, 'editor.js'), '// editor');
  };

  for (const slug of bundledSlugs) {
    const name = `gutendocs/${slug}`;
    writeBlock(slug, name);
    blocksConfig.push({ slug, name });
  }

  // Local block sharing the gutendocs/ prefix but WITHOUT renderPlan -> must NOT get render_callback
  writeBlock('custom-no-plan', 'gutendocs/custom-no-plan');
  blocksConfig.push({ slug: 'custom-no-plan', name: 'gutendocs/custom-no-plan' });

  // Local block sharing the gutendocs/ prefix WITH renderPlan -> must use renderPlan
  writeBlock('install-option', 'gutendocs/install-option', {
    slug: { type: 'string' },
    title: { type: 'string' },
  });
  blocksConfig.push({
    slug: 'install-option',
    name: 'gutendocs/install-option',
    renderPlan: {
      tag: 'section',
      classAttr: 'wp-block-gutendocs-install-option gd-install-option',
      text: { tag: 'h3', attribute: 'title' },
      data: [{ attr: 'slug', suffix: 'os' }],
    },
  });

  // Local block demo/hint WITH renderPlan -> must get render_callback
  writeBlock('hint', 'demo/hint', { title: { type: 'string', default: '' } });
  blocksConfig.push({
    slug: 'hint',
    name: 'demo/hint',
    renderPlan: {
      tag: 'aside',
      classAttr: 'wp-block-demo-hint',
      text: { tag: 'strong', attribute: 'title' },
      data: [],
    },
  });

  // Local markup-only block WITHOUT renderPlan -> must NOT get render_callback
  writeBlock('markup-only', 'demo/markup-only');
  blocksConfig.push({ slug: 'markup-only', name: 'demo/markup-only' });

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

        $out = array(
          'filters' => $GLOBALS['filters'],
          'registered' => $GLOBALS['registered'],
        );

        if (${JSON.stringify(mode)} === 'edit') {
          $saved_wrapper = '<div class="saved-wrap"><p>Keep</p></div>';
          $passthrough = array();
          foreach ($GLOBALS['callbacks'] as $slug => $cb) {
            $wp_block = (object) array('parsed_block' => array('innerHTML' => $saved_wrapper));
            $passthrough[$slug] = $cb(array('title' => 'Ignored', 'tone' => 'danger', 'slug' => 'linux'), $saved_wrapper, $wp_block);
          }

          $tabs_saved = array(
            'blockName' => 'gutendocs/tabs',
            'innerHTML' => $saved_wrapper,
            'innerBlocks' => array(
              array('blockName' => 'gutendocs/tab', 'attrs' => array('label' => 'A'), 'innerHTML' => '', 'innerBlocks' => array()),
            ),
          );
          $tabs_saved_after = gutendocs_filter_tabs_block_data($tabs_saved);

          $tabs_parsed = gutendocs_filter_tabs_block_data(array(
            'blockName' => 'gutendocs/tabs',
            'innerHTML' => '',
            'innerBlocks' => array(
              array('blockName' => 'gutendocs/tab', 'attrs' => array('label' => 'One', 'key' => 'one'), 'innerHTML' => '', 'innerBlocks' => array()),
            ),
          ));

          $empty_block = (object) array('parsed_block' => array('innerHTML' => ''));
          $out['passthrough'] = $passthrough;
          $out['tabsSavedHasMeta'] = array_key_exists('gutendocsTabsMeta', $tabs_saved_after);
          $out['rendered'] = array(
            'callout' => $GLOBALS['callbacks']['callout'](array('tone' => 'tip', 'title' => 'Tip Title'), '<p>Body</p>', $empty_block),
            'tab' => $GLOBALS['callbacks']['tab'](array('label' => 'One', 'key' => 'one'), '<p>Panel</p>', (object) array('parsed_block' => $tabs_parsed['innerBlocks'][0])),
            'tabs' => $GLOBALS['callbacks']['tabs'](array(), '<p>Panel</p>', (object) array('parsed_block' => $tabs_parsed)),
            'code' => $GLOBALS['callbacks']['code'](array('language' => 'js', 'title' => 'app.js', 'content' => 'const x = 1;'), '', $empty_block),
            'steps' => $GLOBALS['callbacks']['steps'](array(), '<ol><li>Do</li></ol>', $empty_block),
            'cards' => $GLOBALS['callbacks']['cards'](array(), '<article>Card</article>', $empty_block),
            'card' => $GLOBALS['callbacks']['card'](array('title' => 'Docs', 'href' => '/docs/'), '<p>Read</p>', $empty_block),
            'since' => $GLOBALS['callbacks']['since'](array('version' => 'v1.2'), '<p>Added</p>', $empty_block),
            'install-option' => $GLOBALS['callbacks']['install-option'](array('slug' => 'macos', 'title' => 'macOS'), '<p>Install</p>', $empty_block),
            'hint' => $GLOBALS['callbacks']['hint'](array('title' => 'Keep media nearby'), '<p>Store images next to the page.</p>', $empty_block),
          );
        }

        echo json_encode($out);
      `;
      return JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
    };

    const editOut = runMode('edit');
    assert.deepEqual(
      editOut.filters.map((f) => f.hook),
      ['render_block_core/paragraph', 'render_block_data', 'render_block_core/code'],
    );
    assert.equal(editOut.filters[0].cb, 'gutendocs_enqueue_inline_since_styles');
    assert.equal(editOut.filters[1].cb, 'gutendocs_filter_tabs_block_data');

    for (const slug of [...bundledSlugs, 'install-option', 'hint']) {
      assert.equal(editOut.registered[slug]?.hasRenderCallback, true, `expected render_callback for ${slug} in edit mode`);
      assert.equal(
        editOut.passthrough[slug],
        '<div class="saved-wrap"><p>Keep</p></div>',
        `expected saved-wrapper pass-through for ${slug}`,
      );
    }
    assert.equal(editOut.registered['custom-no-plan']?.hasRenderCallback, false, 'gutendocs/ prefix alone must not register render_callback');
    assert.equal(editOut.registered['markup-only']?.hasRenderCallback, false, 'markup-only block must not register render_callback');
    assert.equal(editOut.tabsSavedHasMeta, false, 'tabs block with saved wrapper innerHTML must be skipped by filter');

    assert.equal(
      editOut.rendered.callout,
      '<div class="wp-block-gutendocs-callout" role="note" data-tone="tip"><strong>Tip Title</strong><p>Body</p></div>',
    );
    assert.match(editOut.rendered.tabs, /^<div class="wp-block-gutendocs-tabs gd-tabs" data-gd-tabs><div class="gd-tabs__list" role="tablist"/);
    assert.match(editOut.rendered.tab, /^<div class="wp-block-gutendocs-tab gd-tabs__panel" role="tabpanel"/);
    assert.match(editOut.rendered.code, /class="wp-block-gutendocs-code gd-code" data-gd-code data-language="js"/);
    assert.equal(editOut.rendered.steps, '<div class="wp-block-gutendocs-steps"><ol><li>Do</li></ol></div>');
    assert.equal(editOut.rendered.cards, '<div class="wp-block-gutendocs-cards"><article>Card</article></div>');
    assert.equal(
      editOut.rendered.card,
      '<article class="wp-block-gutendocs-card"><strong><a href="/docs/">Docs</a></strong><p>Read</p></article>',
    );
    assert.equal(
      editOut.rendered.since,
      '<span class="wp-block-gutendocs-since"><span>v1.2</span></span><p>Added</p>',
    );
    assert.equal(
      editOut.rendered['install-option'],
      '<section class="wp-block-gutendocs-install-option gd-install-option" data-os="macos"><h3>macOS</h3><p>Install</p></section>',
    );
    assert.equal(
      editOut.rendered.hint,
      '<aside class="wp-block-demo-hint"><strong>Keep media nearby</strong><p>Store images next to the page.</p></aside>',
    );

    const buildOut = runMode('build');
    assert.deepEqual(
      buildOut.filters,
      [{ hook: 'render_block_core/paragraph', cb: 'gutendocs_enqueue_inline_since_styles' }],
      'build mode must register only the inline-since paragraph style filter, not edit-only live view filters',
    );
    for (const entry of blocksConfig) {
      assert.equal(
        buildOut.registered[entry.slug]?.hasRenderCallback,
        false,
        `build mode must not register render_callback for ${entry.slug}`,
      );
    }
  } finally {
    rmSync(stageRoot, { recursive: true, force: true });
  }
});

test('GD-46: exact GD-36 demo/hint local block renders identically in static build and PHP Live View', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd36-hint-parity-'));
  const blocksDir = path.join(root, 'blocks');
  const hintDir = path.join(blocksDir, 'hint');
  mkdirSync(hintDir, { recursive: true });
  writeFileSync(
    path.join(hintDir, 'block.json'),
    JSON.stringify({
      apiVersion: 3,
      name: 'demo/hint',
      title: 'Hint',
      category: 'design',
      attributes: { title: { type: 'string', default: '' } },
      gutendocs: {
        version: 1,
        directive: 'hint',
        render: { tag: 'aside', text: { tag: 'strong', attribute: 'title' } },
      },
    }),
  );
  writeFileSync(
    path.join(hintDir, 'editor.js'),
    "(() => { const { createElement: h } = wp.element; const { InnerBlocks, useBlockProps } = wp.blockEditor; wp.blocks.registerBlockType('demo/hint', { edit: () => h('aside', useBlockProps()), save: () => h(InnerBlocks.Content) }); })();\n",
  );
  writeFileSync(path.join(hintDir, 'style.css'), '.wp-block-demo-hint { padding: 1rem; }\n');

  try {
    const registry = discoverBlocks({ blocks: blocksDir });
    const renderPlan = registry.blocks.get('demo/hint')?.renderPlan;
    assert.ok(renderPlan, 'expected demo/hint renderPlan from discoverBlocks');

    const source = [
      '---',
      'title: Demo',
      '---',
      '',
      ':::hint[Keep media nearby]',
      'Store images next to the page and link them with relative paths.',
      ':::',
      '',
    ].join('\n');
    const doc = parseDocument(Buffer.from(source), { path: 'docs/pages/demo.md', ...registry });
    const buildHtml = buildPostContent(doc, { blocks: registry.blocks })
      .replace(/\n?<!--\s*\/?wp:[\s\S]*?-->\n?/g, '')
      .trim();

    const emptySource = [
      '---',
      'title: Demo Empty',
      '---',
      '',
      ':::hint',
      'Body without title.',
      ':::',
      '',
    ].join('\n');
    const emptyDoc = parseDocument(Buffer.from(emptySource), { path: 'docs/pages/empty.md', ...registry });
    const buildEmptyHtml = buildPostContent(emptyDoc, { blocks: registry.blocks })
      .replace(/\n?<!--\s*\/?wp:[\s\S]*?-->\n?/g, '')
      .trim();

    const expectedWithTitle =
      '<aside class="wp-block-demo-hint"><strong>Keep media nearby</strong><p>Store images next to the page and link them with relative paths.</p></aside>';
    const expectedWithoutTitle = '<aside class="wp-block-demo-hint"><p>Body without title.</p></aside>';
    assert.equal(buildHtml, expectedWithTitle);
    assert.equal(buildEmptyHtml, expectedWithoutTitle);

    const blocksConfig = [{ slug: 'hint', name: 'demo/hint', renderPlan }];
    const phpScript = `
      define('ABSPATH', '/tmp/');
      define('WPMU_PLUGIN_URL', 'http://127.0.0.1:4123/wp-content/mu-plugins');
      $GLOBALS['cb'] = null;
      function gutendocs_bridge_config() {
        return array(
          'mode' => 'edit',
          'blocksDir' => ${JSON.stringify(blocksDir)},
          'blocks' => json_decode(${JSON.stringify(JSON.stringify(blocksConfig))}, true),
        );
      }
      function wp_register_script($h, $src, $deps, $ver, $footer) {}
      function add_filter($hook, $cb, $prio = 10, $args = 1) {}
      function register_block_type($p, $args = array()) {
        if (basename($p) === 'hint' && isset($args['render_callback'])) {
          $GLOBALS['cb'] = $args['render_callback'];
        }
      }
      require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'import.php'))};
      gutendocs_register_blocks();
      $wp_block = (object) array('parsed_block' => array('innerHTML' => ''));
      echo json_encode(array(
        'withTitle' => ($GLOBALS['cb'])(
          array('title' => 'Keep media nearby'),
          '<p>Store images next to the page and link them with relative paths.</p>',
          $wp_block
        ),
        'withoutTitle' => ($GLOBALS['cb'])(
          array('title' => ''),
          '<p>Body without title.</p>',
          $wp_block
        ),
      ));
    `;
    const phpOut = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
    assert.equal(phpOut.withTitle, expectedWithTitle);
    assert.equal(phpOut.withoutTitle, expectedWithoutTitle);
  } finally {
    rmSync(root, { recursive: true, force: true });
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
    ));
  `;
  const out = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  const parseUtc = (s) => Math.floor(Date.parse(`${s.replace(' ', 'T')}Z`) / 1000);

  assert.equal(out.futurePostarr.edit_date, true);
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
