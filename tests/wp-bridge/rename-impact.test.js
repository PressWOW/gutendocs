import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';
import { FileIpcServer } from '../../src/playground/ipc.js';

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BRIDGE_DIR = path.join(REPO_ROOT, 'src', 'wp-bridge');
const RENAME_IMPACT_PHP = path.join(BRIDGE_DIR, 'includes', 'rename-impact.php');
const RENAME_IMPACT_JS = path.join(BRIDGE_DIR, 'assets', 'rename-impact.js');

function collectPhpFiles(dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectPhpFiles(full, acc);
    else if (entry.isFile() && entry.name.endsWith('.php')) acc.push(full);
  }
  return acc;
}

const PHP_WP_STUBS = `
  define('ABSPATH', '/tmp/');
  $GLOBALS['__posts'] = array();
  $GLOBALS['__meta'] = array();
  $GLOBALS['__caps'] = array();
  $GLOBALS['__updates'] = array();

  class WP_Post {
    public $ID;
    public $post_type;
    public $post_name;
    public function __construct($id, $type = 'page', $name = 'install') {
      $this->ID = $id;
      $this->post_type = $type;
      $this->post_name = $name;
    }
  }
  class WP_Error {
    public $code;
    public $message;
    public $data;
    public function __construct($code, $message, $data = array()) {
      $this->code = $code;
      $this->message = $message;
      $this->data = $data;
    }
    public function get_error_code() { return $this->code; }
    public function get_error_message() { return $this->message; }
    public function get_error_data() { return $this->data; }
  }
  class WP_REST_Response {
    public $data;
    public $status;
    public function __construct($data, $status = 200) {
      $this->data = $data;
      $this->status = $status;
    }
  }
  class WP_REST_Request implements ArrayAccess {
    private $params;
    private $headers;
    private $route;
    public function __construct($params = array(), $headers = array(), $route = '/wp/v2/pages/101') {
      $this->params = $params;
      $this->headers = array_change_key_case($headers, CASE_LOWER);
      $this->route = $route;
    }
    public function get_param($key) { return array_key_exists($key, $this->params) ? $this->params[$key] : null; }
    public function get_header($key) { $k = strtolower($key); return isset($this->headers[$k]) ? $this->headers[$k] : null; }
    public function get_route() { return $this->route; }
    public function offsetExists($offset): bool { return isset($this->params[$offset]); }
    public function offsetGet($offset): mixed { return $this->params[$offset] ?? null; }
    public function offsetSet($offset, $value): void { $this->params[$offset] = $value; }
    public function offsetUnset($offset): void { unset($this->params[$offset]); }
  }
  function is_wp_error($v) { return $v instanceof WP_Error; }
  function wp_json_encode($v) { return json_encode($v); }
  function wp_slash($v) { return $v; }
  function kses_remove_filters() {}
  function kses_init_filters() {}
  function sanitize_title($s) { return strtolower(preg_replace('/[^a-zA-Z0-9-]+/', '-', trim((string)$s))); }
  function get_post($id) { return $GLOBALS['__posts'][(int)$id] ?? null; }
  function get_post_meta($id, $key, $single = true) { return $GLOBALS['__meta'][(int)$id][$key] ?? ''; }
  function update_post_meta($id, $key, $val) { $GLOBALS['__meta'][(int)$id][$key] = $val; return true; }
  function wp_update_post($arr) { $GLOBALS['__updates'][] = $arr; return $arr['ID'] ?? 0; }
  function current_user_can($cap, $id = 0) { return !empty($GLOBALS['__caps'][$cap . ':' . (int)$id]); }
  function gutendocs_managed_post_types() { return array('page', 'post', 'guide'); }
  function gutendocs_is_importing() { return !empty($GLOBALS['gutendocs_importing']); }
  function gutendocs_normalize_route($route) {
    $t = trim(str_replace('\\\\', '/', $route), '/');
    return '' === $t ? '/' : '/' . $t . '/';
  }
  function gutendocs_request_base_hash($post_id, $request = null) {
    if ($request instanceof WP_REST_Request) {
      $h = $request->get_header('x-gutendocs-base-hash');
      if (is_string($h) && preg_match('/^[a-f0-9]{64}$/i', trim($h))) return strtolower(trim($h));
    }
    $stored = get_post_meta($post_id, '_gutendocs_base_hash', true);
    return is_string($stored) && '' !== $stored ? $stored : null;
  }
`;

test('all PHP files in src/wp-bridge/ including rename-impact.php pass php -l', () => {
  const phpFiles = collectPhpFiles(BRIDGE_DIR);
  assert.ok(phpFiles.some((f) => f.endsWith('rename-impact.php')));
  for (const file of phpFiles) {
    const out = execFileSync('php', ['-l', file], { encoding: 'utf8' });
    assert.match(out, /No syntax errors detected/);
  }
});

test('PHP rename-impact helpers validate keys, compute routes/slugs, and guard gutendocs_move', () => {
  const phpScript = `
    ${PHP_WP_STUBS}
    require_once ${JSON.stringify(RENAME_IMPACT_PHP)};

    $GLOBALS['__posts'][101] = new WP_Post(101, 'page', 'install');
    $GLOBALS['__meta'][101] = array(
      '_gutendocs_key' => 'pages/getting-started/install',
      '_gutendocs_base_hash' => str_repeat('a', 64),
      '_gutendocs_metadata' => json_encode(array('title' => 'Install', 'aliases' => array('/old-setup/'))),
    );
    $GLOBALS['__caps']['edit_post:101'] = true;

    // 1. Route & key validation helpers
    $routes = array(
      'root' => gutendocs_compute_route_from_key('pages/index'),
      'nestedIndex' => gutendocs_compute_route_from_key('pages/guides/index'),
      'leaf' => gutendocs_compute_route_from_key('pages/getting-started/install'),
      'post' => gutendocs_compute_route_from_key('posts/hello'),
      'cptIndex' => gutendocs_compute_route_from_key('guides/index'),
    );
    $valOk = gutendocs_validate_proposed_key('pages/setup/v2/install', 'pages');
    $valCrossType = gutendocs_validate_proposed_key('posts/install', 'pages');
    $valAssets = gutendocs_validate_proposed_key('pages/assets/pic', 'pages');
    $valUpper = gutendocs_validate_proposed_key('pages/BadCase', 'pages');

    // 2. Permission check requires edit_post + managed post type
    $permOk = gutendocs_rest_impact_permission_check(new WP_REST_Request(array('id' => 101)));
    $GLOBALS['__posts'][102] = new WP_Post(102, 'attachment', 'img');
    $GLOBALS['__caps']['edit_post:102'] = true;
    $permUnmanaged = gutendocs_rest_impact_permission_check(new WP_REST_Request(array('id' => 102)));

    // 3. rest_pre_insert_move_guard rejects slug mismatch and accepts folder move without explicit slug
    $prepBad = (object) array('ID' => 101, 'post_name' => 'install');
    $reqMismatch = new WP_REST_Request(array(
      'slug' => 'wrong-slug',
      'gutendocs_move' => array(
        'proposedKey' => 'pages/setup/install',
        'snapshotDigest' => str_repeat('b', 64),
        'keepOldUrlAsAlias' => true,
      ),
    ));
    $resMismatch = gutendocs_rest_pre_insert_move_guard($prepBad, $reqMismatch);

    $prepMove = (object) array('ID' => 101, 'post_name' => 'install');
    $reqFolderMove = new WP_REST_Request(array(
      'gutendocs_move' => array(
        'proposedKey' => 'pages/setup/quickstart',
        'snapshotDigest' => str_repeat('b', 64),
        'keepOldUrlAsAlias' => true,
      ),
    ));
    $resFolderMove = gutendocs_rest_pre_insert_move_guard($prepMove, $reqFolderMove);

    // 4. Filter forwards newKey, snapshotDigest, keepOldUrlAsAlias into save IPC payload
    $ipcPayload = gutendocs_filter_save_ipc_payload_for_move(
      array('newKey' => null, 'metadata' => array('title' => 'Install'), 'postContent' => ''),
      $GLOBALS['__posts'][101],
      'pages/getting-started/install',
      false
    );

    // 5. Error code & data propagation for IMPACT_STALE and RENAME_BLOCKED
    $staleCode = gutendocs_filter_save_error_code_for_move('gutendocs_disk_conflict', array('code' => 'IMPACT_STALE'));
    $staleData = gutendocs_filter_save_error_data_for_move(
      array('key' => 'pages/getting-started/install', 'currentHash' => str_repeat('a', 64)),
      array('code' => 'IMPACT_STALE', 'report' => array('snapshotDigest' => str_repeat('f', 64))),
      $GLOBALS['__posts'][101]
    );

    // 6. Post-save metadata sync + REST response enrichment
    gutendocs_after_save_ok_sync_move_meta(101, $GLOBALS['__posts'][101], array(
      'slug' => 'quickstart',
      'route' => '/setup/quickstart/',
      'metadata' => array('title' => 'Install', 'aliases' => array('/old-setup/', '/getting-started/install/')),
    ));
    $GLOBALS['__meta'][101]['_gutendocs_key'] = 'pages/setup/quickstart';
    $restGd = gutendocs_filter_rest_sync_metadata_for_move(
      array('key' => 'pages/setup/quickstart', 'baseHash' => str_repeat('c', 64)),
      $GLOBALS['__posts'][101]
    );

    echo json_encode(array(
      'routes' => $routes,
      'valOk' => $valOk,
      'valCrossType' => $valCrossType,
      'valAssets' => $valAssets,
      'valUpper' => $valUpper,
      'permOk' => $permOk,
      'permUnmanaged' => $permUnmanaged,
      'mismatchCode' => is_wp_error($resMismatch) ? $resMismatch->get_error_code() : null,
      'folderMoveSlug' => $resFolderMove->post_name,
      'ipcPayload' => $ipcPayload,
      'staleCode' => $staleCode,
      'staleData' => $staleData,
      'updates' => $GLOBALS['__updates'],
      'restGd' => $restGd,
    ));
  `;

  const stdout = execFileSync('php', ['-r', phpScript], { encoding: 'utf8' });
  const res = JSON.parse(stdout);

  assert.deepEqual(res.routes, {
    root: '/',
    nestedIndex: '/guides/',
    leaf: '/getting-started/install/',
    post: '/posts/hello/',
    cptIndex: '/guides/',
  });
  assert.equal(res.valOk.valid, true);
  assert.equal(res.valOk.slug, 'install');
  assert.equal(res.valCrossType.valid, false);
  assert.equal(res.valAssets.valid, false);
  assert.equal(res.valUpper.valid, false);
  assert.equal(res.permOk, true);
  assert.equal(res.permUnmanaged, false);
  assert.equal(res.mismatchCode, 'gutendocs_move_slug_mismatch');
  assert.equal(res.folderMoveSlug, 'quickstart');
  assert.equal(res.ipcPayload.newKey, 'pages/setup/quickstart');
  assert.equal(res.ipcPayload.snapshotDigest, 'b'.repeat(64));
  assert.equal(res.ipcPayload.keepOldUrlAsAlias, true);
  assert.equal(res.staleCode, 'gutendocs_impact_stale');
  assert.equal(res.staleData.code, 'IMPACT_STALE');
  assert.equal(res.staleData.report.snapshotDigest, 'f'.repeat(64));
  assert.equal(res.updates.length, 1);
  assert.equal(res.updates[0].post_name, 'quickstart');
  assert.deepEqual(res.restGd.aliases, ['/old-setup/', '/getting-started/install/']);
  assert.equal(res.restGd.route, '/setup/quickstart/');
});

test('PHP POST /gutendocs/v1/impact/{id} exchanges impact IPC with Node and maps 200 ok + 409 conflict', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-php-impact-'));
  const sessionId = 'php-impact-session';
  const expectedOldHash = 'a'.repeat(64);
  const freshHash = 'd'.repeat(64);

  const server = new FileIpcServer({
    ipcDir: dir,
    sessionId,
    pollIntervalMs: 10,
    handler: async (env) => {
      if (env.operation !== 'impact') {
        return { status: 'invalid', currentHash: null };
      }
      if (env.baseHash !== expectedOldHash) {
        return {
          status: 'conflict',
          code: 'BASE_HASH_CONFLICT',
          currentHash: freshHash,
          message: 'Changed on disk.',
          report: {
            oldKey: env.key,
            proposedKey: env.payload.proposedKey,
            snapshotDigest: 'e'.repeat(64),
            incoming: [],
            outgoing: [],
            blockers: [],
            canKeepAlias: true,
          },
        };
      }
      return {
        status: 'ok',
        currentHash: expectedOldHash,
        report: {
          oldKey: env.key,
          proposedKey: env.payload.proposedKey,
          oldRoute: '/getting-started/install/',
          proposedRoute: '/setup/install/',
          snapshotDigest: 'b'.repeat(64),
          incoming: [],
          outgoing: [],
          blockers: [],
          canKeepAlias: true,
        },
      };
    },
  });
  server.start();

  try {
    const phpScript = `
      ${PHP_WP_STUBS}
      function gutendocs_bridge_config() {
        return array('ipcDir' => ${JSON.stringify(dir)}, 'sessionId' => ${JSON.stringify(sessionId)});
      }
      require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'ipc.php'))};
      require_once ${JSON.stringify(RENAME_IMPACT_PHP)};

      $GLOBALS['__posts'][101] = new WP_Post(101, 'page', 'install');
      $GLOBALS['__meta'][101] = array(
        '_gutendocs_key' => 'pages/getting-started/install',
        '_gutendocs_base_hash' => ${JSON.stringify(expectedOldHash)},
      );

      // Client tries to spoof oldKey -> server MUST ignore it and use _gutendocs_key
      $okResp = gutendocs_rest_compute_rename_impact(new WP_REST_Request(array(
        'id' => 101,
        'oldKey' => 'pages/spoofed',
        'proposedKey' => 'pages/setup/install',
      )));

      $conflictResp = gutendocs_rest_compute_rename_impact(new WP_REST_Request(array(
        'id' => 101,
        'proposedKey' => 'pages/setup/install',
        'baseHash' => str_repeat('0', 64),
      )));

      echo json_encode(array(
        'okStatus' => $okResp->status,
        'okData' => $okResp->data,
        'conflictCode' => $conflictResp->get_error_code(),
        'conflictData' => $conflictResp->get_error_data(),
      ));
    `;
    const { stdout } = await execFileAsync('php', ['-r', phpScript], { encoding: 'utf8' });
    const parsed = JSON.parse(stdout);

    assert.equal(parsed.okStatus, 200);
    assert.equal(parsed.okData.report.oldKey, 'pages/getting-started/install');
    assert.equal(parsed.okData.report.proposedKey, 'pages/setup/install');
    assert.equal(parsed.okData.report.snapshotDigest, 'b'.repeat(64));

    assert.equal(parsed.conflictCode, 'gutendocs_disk_conflict');
    assert.equal(parsed.conflictData.status, 409);
    assert.equal(parsed.conflictData.gutendocs.code, 'BASE_HASH_CONFLICT');
    assert.equal(parsed.conflictData.gutendocs.currentHash, freshHash);
    assert.equal(parsed.conflictData.gutendocs.report.snapshotDigest, 'e'.repeat(64));
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rename-impact.js middleware intercepts moves, cancels cleanly, attaches gutendocs_move, and reopens modal on IMPACT_STALE without auto-retry', async () => {
  const source = readFileSync(RENAME_IMPACT_JS, 'utf8');
  const middlewares = [];
  const notices = [];
  let registeredPlugin = null;
  let lastModalProps = null;

  // Lightweight mock of wp globals to exercise the real IIFE + middleware + React modal tree
  function createElement(type, props, ...children) {
    return { type, props: props || {}, children };
  }

  function findButtons(node, acc = []) {
    if (!node || typeof node !== 'object') return acc;
    if (Array.isArray(node)) {
      for (const item of node) findButtons(item, acc);
      return acc;
    }
    if (node.type === 'Button') {
      acc.push(node);
    }
    if (node.children) findButtons(node.children, acc);
    return acc;
  }

  let impactCalls = 0;
  let fakeImpactReport = null;

  function apiFetch(opts) {
    if (opts.path && opts.path.startsWith('/gutendocs/v1/impact/')) {
      impactCalls += 1;
      return Promise.resolve({
        status: 'ok',
        currentHash: 'a'.repeat(64),
        report: fakeImpactReport,
      });
    }
    return Promise.resolve({});
  }
  apiFetch.use = (mw) => {
    middlewares.push(mw);
  };

  let stateTick = 0;
  const hooks = [];
  let hookIdx = 0;
  let activeEffectCleanup = null;

  const sandbox = {
    window: {},
    Promise,
    Error,
    Object,
    Array,
    String,
    Number,
    Boolean,
    JSON,
    gutendocsRenameImpactState: {
      postId: 101,
      postType: 'page',
      key: 'pages/getting-started/install',
      folder: 'pages',
      stem: 'getting-started/install',
      route: '/getting-started/install/',
      baseHash: 'a'.repeat(64),
      aliases: [],
    },
    wp: {
      apiFetch,
      element: {
        createElement,
        Fragment: 'Fragment',
        useState(init) {
          const i = hookIdx++;
          if (!(i in hooks)) hooks[i] = init;
          return [
            hooks[i],
            (val) => {
              hooks[i] = typeof val === 'function' ? val(hooks[i]) : val;
              renderController();
            },
          ];
        },
        useEffect(fn) {
          if (!activeEffectCleanup) {
            activeEffectCleanup = fn();
          }
        },
      },
      components: {
        Modal: 'Modal',
        Button: 'Button',
        Notice: 'Notice',
        TextControl: 'TextControl',
      },
      editor: {
        PluginDocumentSettingPanel: 'PluginDocumentSettingPanel',
      },
      plugins: {
        registerPlugin(name, def) {
          registeredPlugin = { name, def };
        },
      },
      data: {
        dispatch(storeName) {
          if (storeName === 'core/notices') {
            return {
              createInfoNotice: (msg) => notices.push({ type: 'info', msg }),
              createSuccessNotice: (msg) => notices.push({ type: 'success', msg }),
              createErrorNotice: (msg) => notices.push({ type: 'error', msg }),
              removeNotice: (id) => notices.push({ type: 'remove', id }),
            };
          }
          return {};
        },
        select() {
          return {};
        },
      },
    },
  };

  function renderController() {
    if (!registeredPlugin) return null;
    hookIdx = 0;
    stateTick += 1;
    const tree = registeredPlugin.def.render();
    // Evaluate child RenameImpactModal element
    const modalEl = tree.children.find((c) => c && typeof c.type === 'function');
    lastModalProps = modalEl ? modalEl.type(modalEl.props) : null;
    return tree;
  }

  vm.runInNewContext(source, sandbox, { filename: 'rename-impact.js' });

  const helpers = sandbox.window.gutendocsRenameImpactHelpers;
  assert.equal(helpers.computeSiblingKey('pages/getting-started/install', 'setup'), 'pages/getting-started/setup');
  assert.equal(helpers.computeSiblingKey('pages/getting-started/index', 'start'), 'pages/start/index');
  assert.equal(helpers.validateStemInput('setup/v2/install').valid, true);
  assert.equal(helpers.validateStemInput('assets/bad').valid, false);
  assert.equal(helpers.validateStemInput('BadCase').valid, false);

  const partitioned = helpers.partitionIncomingReferences([
    { sourceKey: 'pages/index', file: 'docs/pages/index.md', line: 5, rawTarget: '/old/', aliasHelps: true },
    { sourceKey: 'pages/index', file: 'docs/pages/index.md', line: 8, rawTarget: './old.md', aliasHelps: false },
  ]);
  assert.equal(partitioned.helpedByAlias.length, 1);
  assert.equal(partitioned.unfixedByAlias.length, 1);

  assert.equal(middlewares.length, 1);
  renderController();

  const middleware = middlewares[0];

  // Scenario 1: Cancel aborts save without calling next()
  fakeImpactReport = {
    oldKey: 'pages/getting-started/install',
    proposedKey: 'pages/getting-started/setup',
    oldRoute: '/getting-started/install/',
    proposedRoute: '/getting-started/setup/',
    snapshotDigest: '1'.repeat(64),
    incoming: [
      { sourceKey: 'pages/index', file: 'docs/pages/index.md', line: 4, column: 1, rawTarget: './getting-started/install.md', replacement: './getting-started/setup.md', aliasHelps: false },
    ],
    outgoing: [],
    blockers: [],
    canKeepAlias: true,
  };

  let nextCalled = 0;
  const cancelPromise = middleware(
    { path: '/wp/v2/pages/101', method: 'POST', data: { slug: 'setup', title: 'Setup' } },
    async () => {
      nextCalled += 1;
      return {};
    },
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(impactCalls, 1);
  assert.ok(lastModalProps, 'modal should be open');
  const cancelBtn = findButtons(lastModalProps).find((b) => b.children[0] === 'Cancel');
  assert.ok(cancelBtn);
  cancelBtn.props.onClick();

  await assert.rejects(cancelPromise, (err) => err.code === 'gutendocs_move_cancelled');
  assert.equal(nextCalled, 0, 'Cancel must NEVER forward save to WordPress');

  // Scenario 2: IMPACT_STALE reopens modal with fresh report and NEVER auto-retries without second click
  let saveAttempts = 0;
  const forwardedPayloads = [];
  const staleFlowPromise = middleware(
    { path: '/wp/v2/pages/101', method: 'POST', data: { slug: 'setup', title: 'Setup' } },
    async (opts) => {
      saveAttempts += 1;
      forwardedPayloads.push(opts.data.gutendocs_move);
      if (saveAttempts === 1) {
        const err = new Error('Link impact changed on disk.');
        err.data = {
          status: 409,
          gutendocs: {
            code: 'IMPACT_STALE',
            currentHash: 'a'.repeat(64),
            report: {
              ...fakeImpactReport,
              snapshotDigest: '2'.repeat(64),
            },
          },
        };
        throw err;
      }
      return {
        id: 101,
        slug: 'setup',
        gutendocs: {
          key: 'pages/getting-started/setup',
          folder: 'pages',
          stem: 'getting-started/setup',
          route: '/getting-started/setup/',
          baseHash: '9'.repeat(64),
          aliases: ['/getting-started/install/'],
        },
      };
    },
  );

  await new Promise((r) => setTimeout(r, 10));
  const aliasBtn1 = findButtons(lastModalProps).find((b) => b.children[0] === 'Keep old URL as alias');
  assert.ok(aliasBtn1 && !aliasBtn1.props.disabled);
  aliasBtn1.props.onClick();

  // Wait for 409 IMPACT_STALE -> modal MUST reopen and NOT auto-retry
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(saveAttempts, 1, 'IMPACT_STALE must NOT auto-retry without user confirmation');
  assert.ok(lastModalProps, 'modal must reopen with updated impact report');
  assert.ok(
    notices.some((n) => n.type === 'remove' && n.id === 'gutendocs-disk-conflict-notice'),
    'generic disk conflict notice should be cleared when modal reopens for IMPACT_STALE',
  );

  // User clicks Keep old URL as alias a second time after reviewing updated report
  const aliasBtn2 = findButtons(lastModalProps).find((b) => b.children[0] === 'Keep old URL as alias');
  assert.ok(aliasBtn2);
  aliasBtn2.props.onClick();

  const finalResult = await staleFlowPromise;
  assert.equal(saveAttempts, 2);
  assert.equal(forwardedPayloads[0].snapshotDigest, '1'.repeat(64));
  assert.equal(forwardedPayloads[0].keepOldUrlAsAlias, true);
  assert.equal(forwardedPayloads[1].snapshotDigest, '2'.repeat(64));
  assert.equal(forwardedPayloads[1].keepOldUrlAsAlias, true);
  assert.equal(finalResult.gutendocs.key, 'pages/getting-started/setup');
  assert.equal(lastModalProps, null, 'modal must close after confirmed move succeeds');
  assert.ok(stateTick > 0);
});
