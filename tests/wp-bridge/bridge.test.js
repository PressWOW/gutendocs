import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { discoverBlocks, stageLightweightBlocks } from '../../src/blocks/index.js';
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
  let releaseSave;
  const saveGate = new Promise((resolve) => {
    releaseSave = resolve;
  });
  let safetyTimer = null;

  const server = new FileIpcServer({
    ipcDir: dir,
    sessionId,
    pollIntervalMs: 10,
    handler: async (env) => {
      if (env.operation === 'save') {
        saveRuns += 1;
        // Start fallback timer only once save executes so slow PHP CLI startup cannot release the gate early
        safetyTimer = setTimeout(() => releaseSave(), 2500);
        safetyTimer.unref?.();
        // Hold save completion deterministically until PHP sends its `result` reconciliation request
        await saveGate;
        return { status: 'ok', currentHash: 'a'.repeat(64), key: env.key };
      }
      return { status: 'invalid', currentHash: null, message: 'unexpected' };
    },
  });
  const origProcessRequestFile = server._processRequestFile.bind(server);
  server._processRequestFile = async (filename) => {
    if (filename !== 'req_slow_save_001.json') {
      if (safetyTimer) {
        clearTimeout(safetyTimer);
        safetyTimer = null;
      }
      releaseSave();
    }
    return origProcessRequestFile(filename);
  };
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
    if (safetyTimer) clearTimeout(safetyTimer);
    releaseSave();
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

test('GD-35 stageLightweightBlocks output registers minimal, nested, multi-entry, and opted-out one-file blocks in gutendocs_register_blocks() with zero PHP warnings', () => {
  const workRoot = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd35-php-'));
  const srcRoot = path.join(workRoot, 'blocks');
  const stageRoot = path.join(workRoot, 'staged');

  const writeBlock = (slug, manifest, files) => {
    const dir = path.join(srcRoot, slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'block.json'), JSON.stringify(manifest, null, 2));
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, content);
    }
  };

  try {
    writeBlock(
      'minimal',
      {
        apiVersion: 3,
        name: 'demo/minimal',
        title: 'Minimal',
        category: 'text',
        gutendocs: { version: 1, directive: 'minimal', render: {} },
      },
      { 'editor.js': '// minimal\n' },
    );
    writeBlock(
      'nested',
      {
        $schema: '../../node_modules/@presswow/gutendocs/src/blocks/block.schema.json',
        apiVersion: 3,
        name: 'demo/nested',
        title: 'Nested',
        category: 'design',
        editorScript: 'file:./js/edit.js',
        gutendocs: { version: 1, directive: 'nested', render: { tag: 'aside' } },
      },
      { 'js/edit.js': '// nested edit\n' },
    );
    writeBlock(
      'multi',
      {
        apiVersion: 3,
        name: 'demo/multi',
        title: 'Multi',
        category: 'design',
        editorScript: ['file:./js/helpers.js', 'file:./js/edit.js'],
        style: [],
        viewScript: [],
        gutendocs: { version: 1, directive: 'multi', render: {} },
      },
      {
        'js/helpers.js': '// helpers\n',
        'js/edit.js': '// edit\n',
        'style.css': '/* opted out */\n',
        'view.js': '// opted out\n',
      },
    );

    const registry = discoverBlocks({ blocks: srcRoot });
    const entries = [...registry.blocks.values()]
      .filter((plugin) => !plugin.builtin)
      .map((plugin) => ({
        slug: path.basename(plugin.directory),
        name: plugin.name,
        dirPath: plugin.directory,
        metadata: plugin.metadata,
      }));
    const staged = stageLightweightBlocks(entries, stageRoot);
    assert.equal(staged.length, 3);

    for (const item of staged) {
      const json = JSON.parse(readFileSync(item.manifestPath, 'utf8'));
      assert.equal(Object.hasOwn(json, 'gutendocs'), false);
      assert.equal(Object.hasOwn(json, '$schema'), false);
      assert.equal(existsSync(path.join(item.dirPath, 'gutendocs.json')), false);
    }

    const phpScript = `
      error_reporting(E_ALL);
      ini_set('display_errors', '1');
      define('ABSPATH', '/tmp/');
      define('WPMU_PLUGIN_URL', 'http://127.0.0.1:41234/wp-content/mu-plugins');
      $_SERVER['HTTP_X_GUTENDOCS_PROXY_SECRET'] = 'proxy-secret-test';
      $_SERVER['HTTP_X_GUTENDOCS_FORWARDED_ORIGIN'] = 'http://dev-1:8765';

      $GLOBALS['registered_scripts'] = array();
      $GLOBALS['registered_blocks'] = array();
      $GLOBALS['php_warnings'] = array();
      set_error_handler(function ($errno, $errstr) {
        $GLOBALS['php_warnings'][] = $errstr;
        return true;
      });

      function wp_parse_url($url) { return parse_url($url); }
      function wp_normalize_path($path) { return str_replace('\\\\', '/', $path); }
      function gutendocs_bridge_mode() { return 'edit'; }
      function gutendocs_bridge_config() {
        return array(
          'mode' => 'edit',
          'proxySecret' => 'proxy-secret-test',
          'blocksDir' => ${JSON.stringify(stageRoot)},
          'blocks' => json_decode(${JSON.stringify(JSON.stringify(entries.map((e) => ({ slug: e.slug, name: e.name }))))}, true),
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
        $meta = json_decode(file_get_contents($path . '/block.json'), true);
        $GLOBALS['registered_blocks'][] = array(
          'name' => $meta['name'] ?? null,
          'hasGutendocs' => array_key_exists('gutendocs', $meta),
          'hasSchema' => array_key_exists('$schema', $meta),
          'style' => $meta['style'] ?? null,
          'viewScript' => $meta['viewScript'] ?? null,
          'scriptsAtRegistration' => array_keys($GLOBALS['registered_scripts']),
        );
      }

      require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'auth.php'))};
      require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'import.php'))};

      gutendocs_register_blocks();

      echo json_encode(array(
        'warnings' => $GLOBALS['php_warnings'],
        'scripts' => $GLOBALS['registered_scripts'],
        'blocks' => $GLOBALS['registered_blocks'],
      ));
    `;
    const stdout = execFileSync('php', ['-r', phpScript], { encoding: 'utf8' });
    const parsed = JSON.parse(stdout);
    const expectedDeps = ['wp-blocks', 'wp-element', 'wp-block-editor', 'wp-components', 'wp-i18n'];

    assert.deepEqual(parsed.warnings, []);
    assert.equal(parsed.blocks.length, 3);
    for (const block of parsed.blocks) {
      assert.equal(block.hasGutendocs, false);
      assert.equal(block.hasSchema, false);
    }

    assert.equal(
      parsed.scripts['demo-minimal-editor-script']?.src,
      'http://dev-1:8765/wp-content/mu-plugins/gutendocs-blocks/minimal/editor.js',
    );
    assert.equal(
      parsed.scripts['demo-nested-editor-script']?.src,
      'http://dev-1:8765/wp-content/mu-plugins/gutendocs-blocks/nested/js/edit.js',
    );
    assert.equal(
      parsed.scripts['demo-multi-editor-script']?.src,
      'http://dev-1:8765/wp-content/mu-plugins/gutendocs-blocks/multi/js/helpers.js',
    );
    assert.equal(
      parsed.scripts['demo-multi-editor-script-2']?.src,
      'http://dev-1:8765/wp-content/mu-plugins/gutendocs-blocks/multi/js/edit.js',
    );
    for (const handle of [
      'demo-minimal-editor-script',
      'demo-nested-editor-script',
      'demo-multi-editor-script',
      'demo-multi-editor-script-2',
    ]) {
      assert.deepEqual(parsed.scripts[handle].deps, expectedDeps);
      assert.equal(parsed.scripts[handle].in_footer, true);
    }
    const minimalBlock = parsed.blocks.find((b) => b.name === 'demo/minimal');
    const nestedBlock = parsed.blocks.find((b) => b.name === 'demo/nested');
    const multiBlock = parsed.blocks.find((b) => b.name === 'demo/multi');
    assert.ok(minimalBlock.scriptsAtRegistration.includes('demo-minimal-editor-script'));
    assert.ok(nestedBlock.scriptsAtRegistration.includes('demo-nested-editor-script'));
    assert.ok(multiBlock.scriptsAtRegistration.includes('demo-multi-editor-script'));
    assert.ok(multiBlock.scriptsAtRegistration.includes('demo-multi-editor-script-2'));
    assert.deepEqual(multiBlock.style, []);
    assert.deepEqual(multiBlock.viewScript, []);
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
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

test('reconcile.php quarantines retired posts preserving identity meta, drops out-of-order revisions, rolls back on update error, and allocates new ID on generation change', () => {
  const phpScript = `
    define('ABSPATH', '/tmp/');
    $GLOBALS['__posts'] = array();
    $GLOBALS['__meta'] = array();
    $GLOBALS['__next_id'] = 200;
    $GLOBALS['__update_error'] = false;
    $GLOBALS['__rollback_calls'] = array();
    $GLOBALS['__options'] = array();

    class WP_Post {
      public $ID; public $post_type; public $post_title; public $post_name; public $post_content; public $post_status; public $menu_order; public $post_parent;
      public function __construct($data) {
        $this->ID = (int)($data['ID'] ?? 0);
        $this->post_type = $data['post_type'] ?? 'page';
        $this->post_title = $data['post_title'] ?? '';
        $this->post_name = $data['post_name'] ?? '';
        $this->post_content = $data['post_content'] ?? '';
        $this->post_status = $data['post_status'] ?? 'publish';
        $this->menu_order = (int)($data['menu_order'] ?? 0);
        $this->post_parent = (int)($data['post_parent'] ?? 0);
      }
    }
    class WP_Error {
      public $message;
      public function __construct($c, $m) { $this->message = $m; }
      public function get_error_message() { return $this->message; }
    }
    function is_wp_error($v) { return $v instanceof WP_Error; }
    function kses_remove_filters() {}
    function kses_init_filters() {}
    function wp_slash($v) { return $v; }
    function wp_json_encode($v) { return json_encode($v); }
    function sanitize_title($s) { return strtolower(preg_replace('/[^a-zA-Z0-9-]+/', '-', trim((string)$s))); }
    function is_post_type_hierarchical($pt) { return $pt === 'page'; }
    function get_current_user_id() { return 1; }
    function gutendocs_managed_post_types() { return array('page', 'post'); }
    function get_post($id) { return $GLOBALS['__posts'][(int)$id] ?? null; }
    function get_post_meta($id, $key, $single = true) { return $GLOBALS['__meta'][(int)$id][$key] ?? ''; }
    function update_post_meta($id, $key, $val) { $GLOBALS['__meta'][(int)$id][$key] = $val; return true; }
    function update_option($k, $v) { $GLOBALS['__options'][$k] = $v; return true; }
    function wp_update_post($arr, $wp_error = false) {
      if (!empty($GLOBALS['__update_error'])) return new WP_Error('db_fail', 'simulated failure');
      $id = (int)$arr['ID'];
      $p = $GLOBALS['__posts'][$id] ?? null;
      if (!$p) return 0;
      foreach ($arr as $k => $v) { if (property_exists($p, $k)) $p->$k = $v; }
      return $id;
    }
    function wp_insert_post($arr, $wp_error = false) {
      $id = $GLOBALS['__next_id']++;
      $arr['ID'] = $id;
      $GLOBALS['__posts'][$id] = new WP_Post($arr);
      return $id;
    }
    function gutendocs_rollback_post($post_id) { $GLOBALS['__rollback_calls'][] = $post_id; return true; }

    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'reconcile.php'))};

    // 1. Quarantine preserves key, generation, base_hash and frees slug
    $GLOBALS['__posts'][101] = new WP_Post(array('ID' => 101, 'post_type' => 'page', 'post_title' => 'Old', 'post_name' => 'about', 'post_status' => 'publish'));
    $GLOBALS['__meta'][101] = array(
      '_gutendocs_key' => 'pages/about',
      '_gutendocs_source_generation' => 'g1',
      '_gutendocs_base_hash' => str_repeat('a', 64),
      '_gutendocs_projection_hash' => str_repeat('b', 64),
      '_gutendocs_revision' => 5,
    );
    gutendocs_quarantine_post(101, 'deleted');
    $qPost = $GLOBALS['__posts'][101];
    $qMeta = $GLOBALS['__meta'][101];

    // 2. Out-of-order stale projection skipped (stored_rev 5 > incoming revision 3)
    $GLOBALS['__posts'][102] = new WP_Post(array('ID' => 102, 'post_type' => 'page', 'post_title' => 'Fresh', 'post_name' => 'guide', 'post_status' => 'publish'));
    $GLOBALS['__meta'][102] = array(
      '_gutendocs_key' => 'pages/guide',
      '_gutendocs_source_generation' => 'g2',
      '_gutendocs_base_hash' => str_repeat('c', 64),
      '_gutendocs_projection_hash' => str_repeat('d', 64),
      '_gutendocs_revision' => 5,
    );
    $map = array('pages/guide' => 102);
    $staleUpsert = gutendocs_upsert_projected_document(array(
      'key' => 'pages/guide', 'wpType' => 'page', 'slug' => 'guide',
      'baseHash' => str_repeat('e', 64), 'sourceGeneration' => 'g2',
      'projectionHash' => str_repeat('f', 64), 'revision' => 3,
      'metadata' => array('title' => 'Stale', 'status' => 'publish', 'order' => 0),
      'postContent' => 'stale',
    ), $map);

    // 3. wp_update_post WP_Error invokes gutendocs_rollback_post
    $GLOBALS['__update_error'] = true;
    $errUpsert = gutendocs_upsert_projected_document(array(
      'key' => 'pages/guide', 'wpType' => 'page', 'slug' => 'guide',
      'baseHash' => str_repeat('1', 64), 'sourceGeneration' => 'g2',
      'projectionHash' => str_repeat('2', 64), 'revision' => 6,
      'metadata' => array('title' => 'Fail', 'status' => 'publish', 'order' => 0),
      'postContent' => 'fail',
    ), $map);
    $GLOBALS['__update_error'] = false;

    // 4. sourceGeneration change on existing key quarantines old WP ID and inserts fresh ID
    $genUpsert = gutendocs_upsert_projected_document(array(
      'key' => 'pages/guide', 'wpType' => 'page', 'slug' => 'guide',
      'baseHash' => str_repeat('3', 64), 'sourceGeneration' => 'g9',
      'projectionHash' => str_repeat('4', 64), 'revision' => 1,
      'metadata' => array('title' => 'Recreated', 'status' => 'publish', 'order' => 0),
      'postContent' => 'recreated',
    ), $map);

    echo json_encode(array(
      'qStatus' => $qPost->post_status,
      'qSlug' => $qPost->post_name,
      'qDeleted' => $qMeta['_gutendocs_deleted'],
      'qReason' => $qMeta['_gutendocs_retired_reason'],
      'qKey' => $qMeta['_gutendocs_key'],
      'qGen' => $qMeta['_gutendocs_source_generation'],
      'qHash' => $qMeta['_gutendocs_base_hash'],
      'staleSkipped' => $staleUpsert['skipped'],
      'staleTitleAfter' => $GLOBALS['__posts'][102]->post_title,
      'errOk' => $errUpsert['ok'],
      'rollbackCalls' => $GLOBALS['__rollback_calls'],
      'oldGuideStatus' => $GLOBALS['__posts'][102]->post_status,
      'newGuideId' => $genUpsert['post_id'],
      'newGuideGen' => $GLOBALS['__meta'][$genUpsert['post_id']]['_gutendocs_source_generation'],
    ));
  `;
  const parsed = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  assert.equal(parsed.qStatus, 'gutendocs_retired');
  assert.equal(parsed.qSlug, 'gutendocs-retired-101');
  assert.equal(parsed.qDeleted, '1');
  assert.equal(parsed.qReason, 'deleted');
  assert.equal(parsed.qKey, 'pages/about');
  assert.equal(parsed.qGen, 'g1');
  assert.equal(parsed.qHash, 'a'.repeat(64));
  assert.equal(parsed.staleSkipped, true);
  assert.equal(parsed.staleTitleAfter, 'Fresh');
  assert.equal(parsed.errOk, false);
  assert.deepEqual(parsed.rollbackCalls, [102]);
  assert.equal(parsed.oldGuideStatus, 'gutendocs_retired');
  assert.equal(parsed.newGuideId, 200);
  assert.equal(parsed.newGuideGen, 'g9');
});

test('sync.php conflict guard enforces mandatory version tuple (no SQLite fallback), tombstones, autosave bypass, and REST permission callbacks', () => {
  const phpScript = `
    define('ABSPATH', '/tmp/');
    $GLOBALS['__routes'] = array();
    $GLOBALS['__caps'] = array();
    $GLOBALS['__posts'] = array();
    $GLOBALS['__meta'] = array();

    class WP_Post {
      public $ID; public $post_type; public $post_status;
      public function __construct($id, $type = 'page', $status = 'publish') {
        $this->ID = $id; $this->post_type = $type; $this->post_status = $status;
      }
    }
    class WP_Error {
      public $code; public $message; public $data;
      public function __construct($c, $m, $d = array()) { $this->code = $c; $this->message = $m; $this->data = $d; }
      public function get_error_code() { return $this->code; }
      public function get_error_data() { return $this->data; }
    }
    class WP_REST_Request implements ArrayAccess {
      private $params; private $headers; private $route;
      public function __construct($params = array(), $headers = array(), $route = '/wp/v2/pages/101') {
        $this->params = $params;
        $this->headers = array_change_key_case($headers, CASE_LOWER);
        $this->route = $route;
      }
      public function get_param($k) { return $this->params[$k] ?? null; }
      public function has_param($k) { return array_key_exists($k, $this->params); }
      public function get_header($k) { return $this->headers[strtolower($k)] ?? null; }
      public function get_route() { return $this->route; }
      public function offsetExists($o): bool { return isset($this->params[$o]); }
      public function offsetGet($o): mixed { return $this->params[$o] ?? null; }
      public function offsetSet($o, $v): void { $this->params[$o] = $v; }
      public function offsetUnset($o): void { unset($this->params[$o]); }
    }
    function is_wp_error($v) { return $v instanceof WP_Error; }
    function gutendocs_is_importing() { return false; }
    function gutendocs_managed_post_types() { return array('page', 'post'); }
    function get_option($k, $d = false) { return $d; }
    function get_post($id) { return $GLOBALS['__posts'][(int)$id] ?? null; }
    function get_post_meta($id, $k, $s = true) { return $GLOBALS['__meta'][(int)$id][$k] ?? ''; }
    function get_post_type_object($pt) {
      return (object) array('cap' => (object) array('edit_posts' => 'edit_' . $pt . 's'));
    }
    function sanitize_key($s) { return strtolower(preg_replace('/[^a-z0-9_-]/', '', $s)); }
    function current_filter() { return 'rest_pre_insert_page'; }
    function current_user_can($cap, $id = 0) { return !empty($GLOBALS['__caps'][$cap . ':' . (int)$id]); }
    function register_rest_route($ns, $route, $args) { $GLOBALS['__routes'][$ns . $route] = $args; }
    function gutendocs_ipc_request($op, $key, $base, $payload, $timeout) {
      return array('status' => 'conflict', 'currentHash' => str_repeat('9', 64), 'sourceGeneration' => 'g1', 'exists' => true);
    }

    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'sync.php'))};

    $GLOBALS['__posts'][101] = new WP_Post(101, 'page', 'publish');
    $GLOBALS['__meta'][101] = array(
      '_gutendocs_key' => 'pages/about',
      '_gutendocs_source_generation' => 'g1',
      '_gutendocs_base_hash' => str_repeat('a', 64),
      '_gutendocs_revision' => 2,
    );
    $prep = (object) array('ID' => 101, 'post_type' => 'page');

    $noHash = gutendocs_rest_pre_insert_conflict_guard($prep, new WP_REST_Request(array(), array(
      'X-Gutendocs-Key' => 'pages/about',
      'X-Gutendocs-Source-Generation' => 'g1',
    )));
    $noKey = gutendocs_rest_pre_insert_conflict_guard($prep, new WP_REST_Request(array(), array(
      'X-Gutendocs-Base-Hash' => str_repeat('a', 64),
      'X-Gutendocs-Source-Generation' => 'g1',
    )));
    $noGen = gutendocs_rest_pre_insert_conflict_guard($prep, new WP_REST_Request(array(), array(
      'X-Gutendocs-Key' => 'pages/about',
      'X-Gutendocs-Base-Hash' => str_repeat('a', 64),
    )));
    $stalePartial = gutendocs_rest_pre_insert_conflict_guard($prep, new WP_REST_Request(array(), array(
      'X-Gutendocs-Key' => 'pages/about',
      'X-Gutendocs-Base-Hash' => str_repeat('b', 64),
      'X-Gutendocs-Source-Generation' => 'g1',
    )));

    // Tombstoned post rejected with 409 gutendocs_document_retired
    $GLOBALS['__posts'][102] = new WP_Post(102, 'page', 'gutendocs_retired');
    $GLOBALS['__meta'][102] = array('_gutendocs_key' => 'pages/gone', '_gutendocs_deleted' => '1');
    $tombRes = gutendocs_rest_pre_insert_conflict_guard((object) array('ID' => 102, 'post_type' => 'page'), new WP_REST_Request());

    // /autosaves bypasses conflict guard completely
    $autosavePass = gutendocs_rest_pre_insert_conflict_guard($prep, new WP_REST_Request(array(), array(), '/wp/v2/pages/101/autosaves'));

    // Permission callbacks deny unauthorized callers and allow authorized editors
    gutendocs_register_rest_routes();
    gutendocs_register_reconcile_rest_routes();
    $statusCb = $GLOBALS['__routes']['gutendocs/v1/status/(?P<id>\\d+)']['permission_callback'];
    $reloadCb = $GLOBALS['__routes']['gutendocs/v1/reload/(?P<id>\\d+)']['permission_callback'];
    $listCb = $GLOBALS['__routes']['gutendocs/v1/list/(?P<type>[a-z0-9_-]+)']['permission_callback'];

    $denied = array(
      'status' => $statusCb(new WP_REST_Request(array('id' => 101))),
      'reload' => $reloadCb(new WP_REST_Request(array('id' => 101))),
      'list' => $listCb(new WP_REST_Request(array('type' => 'page'))),
    );
    $GLOBALS['__caps']['edit_post:101'] = true;
    $GLOBALS['__caps']['edit_pages:0'] = true;
    $allowed = array(
      'status' => $statusCb(new WP_REST_Request(array('id' => 101))),
      'reload' => $reloadCb(new WP_REST_Request(array('id' => 101))),
      'list' => $listCb(new WP_REST_Request(array('type' => 'page'))),
    );

    echo json_encode(array(
      'noHash' => array($noHash->get_error_code(), $noHash->get_error_data()['status']),
      'noKey' => array($noKey->get_error_code(), $noKey->get_error_data()['status']),
      'noGen' => array($noGen->get_error_code(), $noGen->get_error_data()['status']),
      'stalePartial' => array($stalePartial->get_error_code(), $stalePartial->get_error_data()['status']),
      'tomb' => array($tombRes->get_error_code(), $tombRes->get_error_data()['status']),
      'autosaveBypassed' => ($autosavePass === $prep),
      'denied' => $denied,
      'allowed' => $allowed,
    ));
  `;
  const parsed = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  assert.deepEqual(parsed.noHash, ['gutendocs_missing_version', 409]);
  assert.deepEqual(parsed.noKey, ['gutendocs_missing_version', 409]);
  assert.deepEqual(parsed.noGen, ['gutendocs_missing_version', 409]);
  assert.deepEqual(parsed.stalePartial, ['gutendocs_disk_conflict', 409]);
  assert.deepEqual(parsed.tomb, ['gutendocs_document_retired', 409]);
  assert.equal(parsed.autosaveBypassed, true);
  assert.deepEqual(parsed.denied, { status: false, reload: false, list: false });
  assert.deepEqual(parsed.allowed, { status: true, reload: true, list: true });
});

test('REGRESSION (Bug 3): explicit overwrite on non-index page with inferred parent must not materialize parent: index in frontmatter', () => {
  const phpScript = `
    define('ABSPATH', '/tmp/');
    $GLOBALS['__captured_ipc'] = null;
    class WP_Post {
      public $ID; public $post_type; public $post_title; public $post_name; public $post_content; public $post_status; public $menu_order; public $post_parent;
      public function __construct($d) {
        foreach ($d as $k => $v) $this->$k = $v;
      }
    }
    function add_action() {}
    function add_filter() {}
    function wp_json_encode($v) { return json_encode($v); }
    function gutendocs_bridge_mode() { return 'edit'; }
    function gutendocs_is_write_locked() { return false; }
    function gutendocs_folder_for_post_type($pt) { return $pt === 'page' ? 'pages' : null; }
    function is_post_type_hierarchical($pt) { return $pt === 'page'; }
    function sanitize_title($s) { return strtolower(preg_replace('/[^a-zA-Z0-9-]+/', '-', trim((string)$s))); }
    function kses_remove_filters() {}
    function kses_init_filters() {}
    function do_action() {}
    function apply_filters($tag, $val, ...$args) {
      if ($tag === 'gutendocs_save_ipc_payload') $GLOBALS['__captured_ipc'] = $val;
      return $val;
    }
    function get_post_meta($id, $k, $single = true) {
      $map = array(
        100 => array('_gutendocs_key' => 'pages/index'),
        101 => array(
          '_gutendocs_key' => 'pages/about',
          '_gutendocs_source_generation' => 'g1',
          '_gutendocs_base_hash' => str_repeat('a', 64),
          '_gutendocs_revision' => 2,
          // NO explicit parent key authored in frontmatter (parent 100 was inferred from pages/index)
          '_gutendocs_metadata' => json_encode(array('title' => 'About', 'status' => 'publish', 'order' => 1)),
          '_gutendocs_last_confirmed' => json_encode(array('key' => 'pages/about', 'post_name' => 'about', 'post_parent' => 100)),
        ),
      );
      return $map[$id][$k] ?? '';
    }
    function update_post_meta() {}
    function delete_post_meta() {}
    function delete_post_thumbnail() {}
    function get_post_thumbnail_id() { return 0; }
    function gutendocs_bridge_config() { return array(); }
    function gutendocs_ipc_request($op, $key, $base, $payload, $timeout) {
      return array('status' => 'ok', 'key' => $key, 'currentHash' => str_repeat('b', 64));
    }
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'document-metadata.php'))};
    $post = new WP_Post(array(
      'ID' => 101, 'post_type' => 'page', 'post_title' => 'About Overwritten',
      'post_name' => 'about', 'post_content' => '<p>Body</p>', 'post_status' => 'publish',
      'menu_order' => 1, 'post_parent' => 100,
    ));
    gutendocs_persist_post_save($post, array(
      'base_hash' => str_repeat('a', 64),
      'source_generation' => 'g1',
      'is_overwrite' => true,
      'explicit_parent_sent' => true,
    ));
    echo json_encode($GLOBALS['__captured_ipc']['metadata']);
  `;
  const metadata = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  assert.equal(
    Object.prototype.hasOwnProperty.call(metadata, 'parent'),
    false,
    `Explicit overwrite materialized inferred parent in metadata: ${JSON.stringify(metadata)}`,
  );
});

test('REGRESSION (Bug 4): gutendocs_prepare_refreshed_record_fields must return mediaRecord with versioned ?gd= URL even if another tab already updated attachment digest', () => {
  const phpScript = `
    define('ABSPATH', '/tmp/');
    class WP_Post {
      public $ID; public $post_type; public $post_title; public $post_name; public $post_content; public $post_status; public $menu_order; public $post_parent;
      public function __construct($d) { foreach ($d as $k => $v) $this->$k = $v; }
    }
    class WP_REST_Request {
      private $params = array();
      public function __construct($m = 'GET', $r = '') {}
      public function set_param($k, $v) { $this->params[$k] = $v; }
      public function get_param($k) { return $this->params[$k] ?? null; }
    }
    class WP_REST_Response {
      private $data;
      public function __construct($d) { $this->data = $d; }
      public function get_data() { return $this->data; }
    }
    class WP_REST_Posts_Controller {
      public function __construct($t) {}
      public function prepare_item_for_response($post, $req) {
        return new WP_REST_Response(array('id' => $post->ID, 'title' => array('raw' => $post->post_title)));
      }
    }
    class WP_REST_Attachments_Controller {
      public function __construct($t) {}
      public function prepare_item_for_response($att, $req) {
        return new WP_REST_Response(array(
          'id' => $att->ID,
          'source_url' => 'http://127.0.0.1:4321/wp-content/gutendocs-media/pages/assets/hero.png?gd=deadbeef1234',
        ));
      }
    }
    function add_action() {}
    function add_filter() {}
    function get_post($id) {
      if ((int)$id === 101) return new WP_Post(array('ID' => 101, 'post_type' => 'page', 'post_title' => 'Home', 'post_name' => 'index', 'post_content' => '', 'post_status' => 'publish', 'menu_order' => 0, 'post_parent' => 0));
      if ((int)$id === 501) return new WP_Post(array('ID' => 501, 'post_type' => 'attachment', 'post_title' => 'hero', 'post_name' => 'hero', 'post_content' => '', 'post_status' => 'inherit', 'menu_order' => 0, 'post_parent' => 101));
      return null;
    }
    function get_post_thumbnail_id($id) { return 501; }
    function get_post_type_object($pt) { return null; }
    function rest_get_route_for_post($post) { return '/wp/v2/pages/' . $post->ID; }
    function get_post_meta($id, $k, $single = true) {
      if ((int)$id === 501 && $k === '_gutendocs_media_digest_versioned') return 'deadbeef1234';
      return '';
    }
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'sync.php'))};
    $fields = gutendocs_prepare_refreshed_record_fields(101, 'pages/index', null, false);
    echo json_encode(array('mediaRecord' => $fields['mediaRecord']));
  `;
  const parsed = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  assert.ok(
    parsed.mediaRecord && /gd=deadbeef1234/.test(parsed.mediaRecord.source_url),
    `Expected mediaRecord with ?gd=deadbeef1234 even when thumbnail_digest_changed=false (got ${JSON.stringify(parsed.mediaRecord)})`,
  );
});
