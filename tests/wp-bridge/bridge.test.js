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
      public $ID, $post_type, $post_title, $post_name, $post_content, $post_status, $menu_order, $post_parent;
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
