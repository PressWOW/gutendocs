import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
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

test('all PHP files in src/wp-bridge/ pass php -l syntax validation', () => {
  const phpFiles = collectPhpFiles(BRIDGE_DIR);
  assert.ok(phpFiles.length >= 6, 'expected bridge loader and include PHP files');
  for (const file of phpFiles) {
    const out = execFileSync('php', ['-l', file], { encoding: 'utf8' });
    assert.match(out, /No syntax errors detected/);
  }
});

test('PHP IPC client exchanges atomic envelopes with Node FileIpcServer', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-php-ipc-'));
  const sessionId = 'php-ipc-test-session';

  // Start real Node FileIpcServer
  const server = new FileIpcServer({
    ipcDir: dir,
    sessionId,
    pollIntervalMs: 10,
    handler: async (env) => {
      if (env.operation === 'ping') {
        return { status: 'ok', currentHash: null, pong: env.payload?.nonce ?? 'yes' };
      }
      return { status: 'invalid', currentHash: null, message: 'unexpected op' };
    },
  });
  server.start();

  try {
    // Run PHP CLI loading src/wp-bridge/includes/ipc.php against our live Node FileIpcServer
    const phpScript = `
      define('ABSPATH', '/tmp/');
      function wp_json_encode($v) { return json_encode($v); }
      function gutendocs_bridge_config() {
        return array('ipcDir' => ${JSON.stringify(dir)}, 'sessionId' => ${JSON.stringify(sessionId)});
      }
      require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'ipc.php'))};
      $reply = gutendocs_ipc_request('ping', null, null, array('nonce' => 'abc123'), 5000);
      echo json_encode($reply);
    `;
    const { stdout } = await execFileAsync('php', ['-r', phpScript], { encoding: 'utf8' });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.status, 'ok');
    assert.equal(parsed.pong, 'abc123');
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PHP IPC client reconciles a timed-out / lost reply via the result operation', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-php-ipc-timeout-'));
  const sessionId = 'php-ipc-timeout-session';
  let saveRuns = 0;

  const server = new FileIpcServer({
    ipcDir: dir,
    sessionId,
    pollIntervalMs: 10,
    handler: async (env) => {
      if (env.operation === 'save') {
        saveRuns += 1;
        // Delay longer than PHP's 300ms initial wait so PHP times out and reconciles via `result`
        await new Promise((r) => setTimeout(r, 450));
        return { status: 'ok', currentHash: 'a'.repeat(64), key: env.key };
      }
      return { status: 'invalid', currentHash: null, message: 'unexpected' };
    },
  });
  server.start();

  try {
    const phpScript = `
      define('ABSPATH', '/tmp/');
      function wp_json_encode($v) { return json_encode($v); }
      function gutendocs_bridge_config() {
        return array('ipcDir' => ${JSON.stringify(dir)}, 'sessionId' => ${JSON.stringify(sessionId)});
      }
      require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'ipc.php'))};
      $reply = gutendocs_ipc_request('save', 'pages/index', null, array('metadata' => array('title' => 'T')), 300, 'req_slow_save_001');
      echo json_encode($reply);
    `;
    const { stdout } = await execFileAsync('php', ['-r', phpScript], { encoding: 'utf8' });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.status, 'ok');
    assert.equal(parsed.reconciledRequestId, 'req_slow_save_001');
    assert.equal(parsed.currentHash, 'a'.repeat(64));
    assert.equal(saveRuns, 1, 'reconciliation must return cached outcome without re-running mutation');
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PHP bridge helper gutendocs_compute_sibling_key handles leaf and nested index documents', () => {
  const phpScript = `
    define('ABSPATH', '/tmp/');
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'sync.php'))};
    echo json_encode(array(
      'leaf' => gutendocs_compute_sibling_key('pages/getting-started/install', 'setup'),
      'dirIndex' => gutendocs_compute_sibling_key('pages/getting-started/index', 'start-here'),
      'rootIndex' => gutendocs_compute_sibling_key('pages/index', 'home')
    ));
  `;
  const stdout = execFileSync('php', ['-r', phpScript], { encoding: 'utf8' });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.leaf, 'pages/getting-started/setup');
  assert.equal(parsed.dirIndex, 'pages/start-here/index');
  assert.equal(parsed.rootIndex, 'pages/home');
});

test('gutendocs_register_blocks pre-registers editorScript handles with WP editor deps and footer loading for bundled and project-local PHP-free blocks', () => {
  const stageRoot = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-blocks-php-'));
  const customBlockDir = path.join(stageRoot, 'custom-hint');
  try {
    // Stage a real bundled block (callout) plus a custom project-local block with array editorScript
    const calloutSrc = path.join(REPO_ROOT, 'src', 'blocks', 'callout');
    const calloutStage = path.join(stageRoot, 'callout');
    execFileSync('cp', ['-R', calloutSrc, calloutStage]);

    execFileSync('mkdir', ['-p', customBlockDir]);
    const customBlockJson = JSON.stringify({
      apiVersion: 3,
      name: 'demo/custom-hint',
      title: 'Custom Hint',
      category: 'design',
      editorScript: ['my-preexisting-handle', 'file:./editor.js', 'file:./missing.js', 'file:../escape.js', 'file:./extra.js'],
      style: 'file:./style.css',
    });
    const phpScript = `
      define('ABSPATH', '/tmp/');
      define('WPMU_PLUGIN_URL', 'http://127.0.0.1:41234/wp-content/mu-plugins');
      $_SERVER['HTTP_X_GUTENDOCS_PROXY_SECRET'] = 'proxy-secret-test';
      $_SERVER['HTTP_X_GUTENDOCS_FORWARDED_ORIGIN'] = 'http://dev-1:8765';

      file_put_contents(${JSON.stringify(path.join(stageRoot, 'escape.js'))}, '// outside block dir');
      file_put_contents(${JSON.stringify(path.join(customBlockDir, 'block.json'))}, ${JSON.stringify(customBlockJson)});
      file_put_contents(${JSON.stringify(path.join(customBlockDir, 'editor.js'))}, '// custom editor');
      file_put_contents(${JSON.stringify(path.join(customBlockDir, 'extra.js'))}, '// custom extra');

      $GLOBALS['registered_scripts'] = array();
      $GLOBALS['registered_blocks'] = array();

      function wp_parse_url($url) { return parse_url($url); }
      function wp_normalize_path($path) { return str_replace('\\\\', '/', $path); }
      function gutendocs_bridge_mode() { return 'edit'; }
      function gutendocs_bridge_config() {
        return array(
          'mode' => 'edit',
          'proxySecret' => 'proxy-secret-test',
          'blocksDir' => ${JSON.stringify(stageRoot)},
          'blocks' => array(
            array('slug' => 'callout', 'name' => 'gutendocs/callout'),
            array('slug' => 'custom-hint', 'name' => 'demo/custom-hint'),
          ),
        );
      }
      function generate_block_asset_handle($block_name, $field_name, $index = 0) {
        $handle = str_replace('/', '-', $block_name) . '-editor-script';
        if ($index > 0) { $handle .= '-' . ($index + 1); }
        return $handle;
      }
      function remove_block_asset_path_prefix($path) {
        return preg_replace('#^file:(?:\\./)?#', '', $path);
      }
      function get_block_asset_url($file) {
        $rel = ltrim(str_replace(${JSON.stringify(stageRoot)}, '', $file), '/');
        return 'http://127.0.0.1:41234/wp-content/mu-plugins/gutendocs-blocks/' . $rel;
      }
      function wp_script_is($handle, $list = 'enqueued') {
        return isset($GLOBALS['registered_scripts'][$handle]);
      }
      function wp_register_script($handle, $src, $deps = array(), $ver = false, $in_footer = false) {
        $GLOBALS['registered_scripts'][$handle] = array(
          'src' => $src,
          'deps' => $deps,
          'ver' => $ver,
          'in_footer' => $in_footer,
        );
        return true;
      }
      function register_block_type($path) {
        // Verify scripts are already registered BEFORE register_block_type() runs
        $GLOBALS['registered_blocks'][] = array(
          'path' => $path,
          'scriptsAtRegistration' => array_keys($GLOBALS['registered_scripts']),
        );
      }

      require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'auth.php'))};
      require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'import.php'))};

      gutendocs_register_blocks();

      echo json_encode(array(
        'scripts' => $GLOBALS['registered_scripts'],
        'blocks' => $GLOBALS['registered_blocks'],
      ));
    `;
    const stdout = execFileSync('php', ['-r', phpScript], { encoding: 'utf8' });
    const parsed = JSON.parse(stdout);

    const expectedDeps = ['wp-blocks', 'wp-element', 'wp-block-editor', 'wp-components', 'wp-i18n'];

    // Bundled block (gutendocs/callout)
    const calloutScript = parsed.scripts['gutendocs-callout-editor-script'];
    assert.ok(calloutScript, 'expected gutendocs-callout-editor-script to be pre-registered');
    assert.deepEqual(calloutScript.deps, expectedDeps);
    assert.equal(calloutScript.in_footer, true);
    assert.equal(calloutScript.src, 'http://dev-1:8765/wp-content/mu-plugins/gutendocs-blocks/callout/editor.js');
    assert.match(calloutScript.ver, /^\d+$/);

    // Project-local block with mixed non-local handle, valid files, missing file, and traversal attempt
    const customFirst = parsed.scripts['demo-custom-hint-editor-script-2'];
    const customSecond = parsed.scripts['demo-custom-hint-editor-script-5'];
    assert.ok(customFirst, 'expected valid file:./editor.js handle at array index 1');
    assert.ok(customSecond, 'expected valid file:./extra.js handle at array index 4');
    assert.equal(parsed.scripts['demo-custom-hint-editor-script'], undefined, 'non-file handle must not be pre-registered');
    assert.equal(parsed.scripts['demo-custom-hint-editor-script-3'], undefined, 'missing file must not be pre-registered');
    assert.equal(parsed.scripts['demo-custom-hint-editor-script-4'], undefined, 'path traversal must not be pre-registered');
    assert.deepEqual(customFirst.deps, expectedDeps);
    assert.deepEqual(customSecond.deps, expectedDeps);
    assert.equal(customFirst.in_footer, true);
    assert.equal(customSecond.in_footer, true);
    assert.equal(customFirst.src, 'http://dev-1:8765/wp-content/mu-plugins/gutendocs-blocks/custom-hint/editor.js');
    assert.equal(customSecond.src, 'http://dev-1:8765/wp-content/mu-plugins/gutendocs-blocks/custom-hint/extra.js');

    // Verify pre-registration happened BEFORE register_block_type() was invoked
    assert.equal(parsed.blocks.length, 2);
    assert.ok(parsed.blocks[0].scriptsAtRegistration.includes('gutendocs-callout-editor-script'));
    assert.ok(parsed.blocks[1].scriptsAtRegistration.includes('demo-custom-hint-editor-script-2'));
    assert.ok(parsed.blocks[1].scriptsAtRegistration.includes('demo-custom-hint-editor-script-5'));
  } finally {
    rmSync(stageRoot, { recursive: true, force: true });
  }
});

test('gutendocs_bridge_url, gutendocs_rewrite_origin_url, and gutendocs_register_auth_hooks rewrite loopback origins cleanly for local and network sessions', () => {
  const cfgDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-bridge-cfg-'));
  const cfgPath = path.join(cfgDir, 'bridge-config.json');
  try {
    const phpScript = `
      define('ABSPATH', '/tmp/');
      define('WPMU_PLUGIN_URL', 'http://127.0.0.1:45123/wp-content/mu-plugins');
      define('GUTENDOCS_IPC_CONFIG_PATH', ${JSON.stringify(cfgPath)});

      file_put_contents(GUTENDOCS_IPC_CONFIG_PATH, json_encode(array(
        'mode' => 'edit',
        'proxySecret' => 'secret-proxy',
      )));

      $GLOBALS['filters'] = array();
      $GLOBALS['actions'] = array();

      function wp_parse_url($url) { return parse_url($url); }
      function add_filter($tag, $cb, $prio = 10, $args = 1) {
        $GLOBALS['filters'][$tag] = array('cb' => is_string($cb) ? $cb : 'closure', 'prio' => $prio);
      }
      function add_action($tag, $cb, $prio = 10, $args = 1) {
        $GLOBALS['actions'][$tag] = array('cb' => is_string($cb) ? $cb : 'closure', 'prio' => $prio);
      }

      $_SERVER['HTTP_X_GUTENDOCS_PROXY_SECRET'] = 'secret-proxy';
      $_SERVER['HTTP_X_GUTENDOCS_FORWARDED_ORIGIN'] = 'http://dev-1:4321';

      require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'gutendocs-bridge.php'))};

      // 1. Network origin (through real gutendocs_bridge_url() & registered filters)
      $network = array(
        'serverPort' => $_SERVER['SERVER_PORT'] ?? null,
        'bridgeUrl' => gutendocs_bridge_url('assets/editor-sync.js'),
        'loopbackIp' => gutendocs_rewrite_origin_url('http://127.0.0.1:45123/wp-content/mu-plugins/gutendocs-bridge/assets/editor-sync.js?ver=1.0.0'),
        'localhost' => gutendocs_rewrite_origin_url('http://localhost:45123/wp-content/themes/gutendocs/style.css'),
        'external' => gutendocs_rewrite_origin_url('https://example.com/script.js'),
        'nonString' => gutendocs_rewrite_origin_url(false),
        'nonArrayUploads' => gutendocs_rewrite_upload_dir(false),
        'uploads' => gutendocs_rewrite_upload_dir(array(
          'url' => 'http://127.0.0.1:45123/wp-content/uploads/2026/12',
          'baseurl' => 'http://127.0.0.1:45123/wp-content/uploads',
        )),
      );

      // 2. Local gateway origin
      $_SERVER['HTTP_X_GUTENDOCS_FORWARDED_ORIGIN'] = 'http://127.0.0.1:4321';
      $local = array(
        'bridgeUrl' => gutendocs_bridge_url('/assets/editor-sync.js'),
        'loopbackIp' => gutendocs_rewrite_origin_url('http://127.0.0.1:45123/wp-includes/js/dist/blocks.min.js'),
        'localhost' => gutendocs_rewrite_origin_url('http://localhost:45123/wp-admin/css/common.min.css'),
        'external' => gutendocs_rewrite_origin_url('https://cdn.example.org/asset.css'),
      );

      // 3. Default port (port 80) origin normalizes SERVER_PORT cleanly
      $_SERVER['HTTP_X_GUTENDOCS_FORWARDED_ORIGIN'] = 'http://dev-1';
      gutendocs_register_auth_hooks();
      $defaultPort = $_SERVER['SERVER_PORT'] ?? null;

      echo json_encode(array(
        'filters' => $GLOBALS['filters'],
        'network' => $network,
        'local' => $local,
        'defaultPort' => $defaultPort,
      ));
    `;
    const stdout = execFileSync('php', ['-r', phpScript], { encoding: 'utf8' });
    const parsed = JSON.parse(stdout);

    // Required filters registered
    assert.equal(parsed.filters.script_loader_src?.cb, 'gutendocs_rewrite_origin_url');
    assert.equal(parsed.filters.style_loader_src?.cb, 'gutendocs_rewrite_origin_url');
    assert.equal(parsed.filters.script_module_loader_src?.cb, 'gutendocs_rewrite_origin_url');
    assert.equal(parsed.filters.wp_get_attachment_url?.cb, 'gutendocs_rewrite_origin_url');
    assert.equal(parsed.filters.upload_dir?.cb, 'gutendocs_rewrite_upload_dir');

    // Network origin rewriting
    assert.equal(parsed.network.serverPort, '4321');
    assert.equal(parsed.network.bridgeUrl, 'http://dev-1:4321/wp-content/mu-plugins/gutendocs-bridge/assets/editor-sync.js');
    assert.equal(
      parsed.network.loopbackIp,
      'http://dev-1:4321/wp-content/mu-plugins/gutendocs-bridge/assets/editor-sync.js?ver=1.0.0',
    );
    assert.equal(parsed.network.localhost, 'http://dev-1:4321/wp-content/themes/gutendocs/style.css');
    assert.equal(parsed.network.external, 'https://example.com/script.js');
    assert.equal(parsed.network.nonString, false);
    assert.equal(parsed.network.nonArrayUploads, false);
    assert.equal(parsed.network.uploads.url, 'http://dev-1:4321/wp-content/uploads/2026/12');
    assert.equal(parsed.network.uploads.baseurl, 'http://dev-1:4321/wp-content/uploads');

    // Local gateway origin rewriting
    assert.equal(parsed.local.bridgeUrl, 'http://127.0.0.1:4321/wp-content/mu-plugins/gutendocs-bridge/assets/editor-sync.js');
    assert.equal(parsed.local.loopbackIp, 'http://127.0.0.1:4321/wp-includes/js/dist/blocks.min.js');
    assert.equal(parsed.local.localhost, 'http://127.0.0.1:4321/wp-admin/css/common.min.css');
    assert.equal(parsed.local.external, 'https://cdn.example.org/asset.css');
    assert.equal(parsed.defaultPort, '80');
  } finally {
    rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('gutendocs-bridge.php defines gutendocs_bridge_url() and resolves active forwarded origin dynamically', () => {
  const phpScript = `
    define('ABSPATH', '/tmp/');
    define('WPMU_PLUGIN_URL', 'http://127.0.0.1:49001/wp-content/mu-plugins');
    $_SERVER['HTTP_X_GUTENDOCS_PROXY_SECRET'] = 'p-sec';
    $_SERVER['HTTP_X_GUTENDOCS_FORWARDED_ORIGIN'] = 'http://dev-1:5000';

    function wp_parse_url($url) { return parse_url($url); }
    function add_action($t, $c, $p = 10, $a = 1) {}
    function add_filter($t, $c, $p = 10, $a = 1) {}

    // Provide a readable bridge-config.json by testing gutendocs_bridge_url after including loader
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'gutendocs-bridge.php'))};

    // Since /gutendocs-ipc/bridge-config.json is absent in offline CLI, gutendocs_bridge_mode() is 'build',
    // so gutendocs_bridge_url() falls back cleanly to WPMU_PLUGIN_URL + path without crashing.
    echo json_encode(array(
      'exists' => function_exists('gutendocs_bridge_url'),
      'root' => gutendocs_bridge_url(),
      'asset' => gutendocs_bridge_url('assets/editor-sync.js'),
      'leadingSlash' => gutendocs_bridge_url('/assets/editor-sync.js'),
    ));
  `;
  const stdout = execFileSync('php', ['-r', phpScript], { encoding: 'utf8' });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.exists, true);
  assert.equal(parsed.root, 'http://127.0.0.1:49001/wp-content/mu-plugins/gutendocs-bridge');
  assert.equal(parsed.asset, 'http://127.0.0.1:49001/wp-content/mu-plugins/gutendocs-bridge/assets/editor-sync.js');
  assert.equal(parsed.leadingSlash, 'http://127.0.0.1:49001/wp-content/mu-plugins/gutendocs-bridge/assets/editor-sync.js');
});
