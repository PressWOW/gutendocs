import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { validateConfig } from '../../src/config/index.js';
import { exportBootstrapMetadataSchema } from '../../src/content/index.js';
import { DocumentStore } from '../../src/playground/documents.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BRIDGE_DIR = path.join(REPO_ROOT, 'src', 'wp-bridge');

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-bridge-meta-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('PHP bridge registers supports, builds strict REST schema, isolates edit vs view context, and projects metadata uniformly (Cut 5)', () => {
  const metadataFields = exportBootstrapMetadataSchema();
  const bridgeConfig = {
    mode: 'edit',
    metadataFields,
    contentTypes: [
      { folder: 'pages', type: 'page', label: 'Pages', hierarchical: true, builtin: true },
      { folder: 'posts', type: 'post', label: 'Posts', hierarchical: false, builtin: true },
      { folder: 'guides', type: 'guide', label: 'Guides', hierarchical: true, builtin: false },
    ],
  };

  const phpScript = `
    define('ABSPATH', '/tmp/');
    define('WPMU_PLUGIN_URL', 'http://127.0.0.1:4321/wp-content/mu-plugins');

    $GLOBALS['__gd_cfg'] = json_decode(${JSON.stringify(JSON.stringify(bridgeConfig))}, true);
    $GLOBALS['__theme_support'] = array();
    $GLOBALS['__post_type_support'] = array();
    $GLOBALS['__registered_meta'] = array();
    $GLOBALS['__enqueued'] = array();
    $GLOBALS['__localized'] = array();
    $GLOBALS['__can_edit'] = true;
    $GLOBALS['__post_meta'] = array();
    $GLOBALS['__thumbnails'] = array();
    $GLOBALS['__attachments'] = array();
    $GLOBALS['__get_posts_calls'] = 0;

    class WP_Post {
      public $ID;
      public $post_type;
      public function __construct($id, $type) { $this->ID = $id; $this->post_type = $type; }
    }
    class WP_REST_Request {
      private $params;
      public function __construct($params = array()) { $this->params = $params; }
      public function get_param($k) { return $this->params[$k] ?? null; }
    }
    $GLOBALS['__current_post'] = new WP_Post(42, 'guide');

    function gutendocs_bridge_config() { return $GLOBALS['__gd_cfg']; }
    function gutendocs_bridge_mode() { return 'edit'; }
    function gutendocs_bridge_url($p = '') { return 'http://127.0.0.1:4321/wp-content/mu-plugins/gutendocs-bridge/' . ltrim($p, '/'); }
    function add_action() {}
    function add_filter() {}
    function wp_json_encode($v) { return json_encode($v); }
    function home_url($p = '') { return 'http://127.0.0.1:4321' . $p; }
    function sanitize_text_field($s) { return trim((string) $s); }
    function add_theme_support($f) { $GLOBALS['__theme_support'][$f] = true; }
    function current_theme_supports($f) { return !empty($GLOBALS['__theme_support'][$f]); }
    function post_type_exists($pt) { return in_array($pt, array('page', 'post', 'guide'), true); }
    function add_post_type_support($pt, $f) { $GLOBALS['__post_type_support'][$pt][] = $f; }
    function register_post_meta($pt, $key, $args) { $GLOBALS['__registered_meta'][$pt][$key] = $args; }
    function current_user_can($cap, $id = 0) { return $cap === 'edit_post' && !empty($GLOBALS['__can_edit']); }
    function get_post() { return $GLOBALS['__current_post']; }
    function get_posts($args) { $GLOBALS['__get_posts_calls']++; return array(); }
    function get_post_meta($id, $key, $single = false) { return $GLOBALS['__post_meta'][$id][$key] ?? ''; }
    function update_post_meta($id, $key, $val) { $GLOBALS['__post_meta'][$id][$key] = $val; return true; }
    function delete_post_meta($id, $key) { unset($GLOBALS['__post_meta'][$id][$key]); return true; }
    function get_post_thumbnail_id($id) { return $GLOBALS['__thumbnails'][$id] ?? 0; }
    function set_post_thumbnail($id, $att) { $GLOBALS['__thumbnails'][$id] = $att; return true; }
    function delete_post_thumbnail($id) { unset($GLOBALS['__thumbnails'][$id]); return true; }
    function wp_insert_attachment($arr, $file, $parent) {
      $id = 500 + count($GLOBALS['__attachments']);
      $GLOBALS['__attachments'][$id] = array('args' => $arr, 'file' => $file, 'parent' => $parent);
      return $id;
    }
    function is_wp_error($v) { return false; }
    function wp_update_attachment_metadata($id, $meta) { $GLOBALS['__attachments'][$id]['meta'] = $meta; }
    function wp_enqueue_script($handle, $src, $deps, $ver, $in_footer) { $GLOBALS['__enqueued'][] = compact('handle', 'src', 'deps', 'ver', 'in_footer'); }
    function wp_localize_script($handle, $obj, $data) { $GLOBALS['__localized'][$handle][$obj] = $data; }

    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'import.php'))};
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'document-metadata.php'))};

    gutendocs_enable_managed_post_type_supports();
    gutendocs_register_override_post_meta();

    $doc = array(
      'key' => 'guides/install',
      'route' => '/guides/install/',
      'baseHash' => str_repeat('a', 64),
      'metadata' => array('title' => 'Install', 'status' => 'publish', 'order' => 0),
      'overrides' => array('seo' => array('title' => 'T'), 'aliases' => array()),
      'inherited' => array('feed' => true),
      'effective' => array('seo' => array('title' => 'T'), 'feed' => true),
      'provenance' => array('seo.title' => 'entry', 'feed' => 'defaults'),
      'featuredImage' => 'guides/assets/hero.png',
    );
    gutendocs_apply_document_metadata_projection(42, $doc);
    $metaAfterFirst = $GLOBALS['__post_meta'][42];

    // Re-applying via live refresh produces identical metadata state (no _gutendocs_last_confirmed)
    gutendocs_apply_document_metadata_projection(42, $doc);
    $metaAfterRefresh = $GLOBALS['__post_meta'][42];

    // Memoized override descriptors invalidate cleanly when config changes
    $listPathsBefore = gutendocs_override_list_paths();
    $GLOBALS['__gd_cfg']['metadataFields'][] = array(
      'path' => 'tags',
      'type' => 'string[]',
      'binding' => array('kind' => 'override'),
    );
    $listPathsAfter = gutendocs_override_list_paths();
    array_pop($GLOBALS['__gd_cfg']['metadataFields']);

    // Attachment lookup cache avoids N+1 get_posts() queries across repeated and new media,
    // and invalidates cleanly when get_post() reports a deleted cached attachment.
    $attFirst = gutendocs_ensure_media_attachment('guides/assets/hero.png', 42);
    $attSecond = gutendocs_ensure_media_attachment('guides/assets/second.png', 42);
    $attSecondRepeat = gutendocs_ensure_media_attachment('guides/assets/second.png', 42);
    $savedCurrentPost = $GLOBALS['__current_post'];
    $GLOBALS['__current_post'] = null;
    $attSecondAfterDelete = gutendocs_ensure_media_attachment('guides/assets/second.png', 42);
    $GLOBALS['__current_post'] = $savedCurrentPost;
    $getPostsCallsAfterMedia = $GLOBALS['__get_posts_calls'];

    $schema = gutendocs_build_overrides_rest_schema();
    $prepareCb = $GLOBALS['__registered_meta']['guide']['_gutendocs_overrides']['show_in_rest']['prepare_callback'];
    $emptyPrepared = $prepareCb(array(), new WP_REST_Request(), array());
    $withEmptyAliases = $prepareCb(array('seo' => array(), 'aliases' => array()), new WP_REST_Request(), array());

    $viewData = gutendocs_attach_edit_snapshot_to_rest_data(array('key' => 'guides/install', 'baseHash' => 'h1'), 42, new WP_REST_Request(array('context' => 'view')));
    $editData = gutendocs_attach_edit_snapshot_to_rest_data(array('key' => 'guides/install', 'baseHash' => 'h1'), 42, new WP_REST_Request(array('context' => 'edit')));
    $GLOBALS['__can_edit'] = false;
    $unauthEditData = gutendocs_attach_edit_snapshot_to_rest_data(array('key' => 'guides/install', 'baseHash' => 'h1'), 42, new WP_REST_Request(array('context' => 'edit')));
    $authDenied = ($GLOBALS['__registered_meta']['guide']['_gutendocs_overrides']['auth_callback'])(true, '_gutendocs_overrides', 42);
    $GLOBALS['__can_edit'] = true;
    $authAllowed = ($GLOBALS['__registered_meta']['guide']['_gutendocs_overrides']['auth_callback'])(false, '_gutendocs_overrides', 42);

    gutendocs_enqueue_document_panel_assets();
    $managedCount = count($GLOBALS['__enqueued']);
    $GLOBALS['__current_post'] = new WP_Post(99, 'attachment');
    gutendocs_enqueue_document_panel_assets();

    echo json_encode(array(
      'themeSupport' => $GLOBALS['__theme_support'],
      'postTypeSupport' => $GLOBALS['__post_type_support'],
      'registeredKeys' => array_map('array_keys', $GLOBALS['__registered_meta']),
      'authDenied' => $authDenied,
      'authAllowed' => $authAllowed,
      'schema' => $schema,
      'emptyPreparedJson' => json_encode($emptyPrepared),
      'withEmptyAliasesJson' => json_encode($withEmptyAliases),
      'viewData' => $viewData,
      'editData' => $editData,
      'unauthEditData' => $unauthEditData,
      'enqueued' => $GLOBALS['__enqueued'],
      'managedCount' => $managedCount,
      'hasLastConfirmed' => isset($metaAfterFirst['_gutendocs_last_confirmed']),
      'parityIdentical' => $metaAfterFirst === $metaAfterRefresh,
      'listPathsBefore' => $listPathsBefore,
      'listPathsAfter' => $listPathsAfter,
      'attFirst' => $attFirst,
      'attSecond' => $attSecond,
      'attSecondRepeat' => $attSecondRepeat,
      'attSecondAfterDelete' => $attSecondAfterDelete,
      'getPostsCallsAfterMedia' => $getPostsCallsAfterMedia,
      'relpathValid' => gutendocs_normalize_safe_media_relpath('guides/assets/hero.png'),
      'relpathBad' => array(
        gutendocs_normalize_safe_media_relpath('../escape.png'),
        gutendocs_normalize_safe_media_relpath('http://x/a.png'),
        gutendocs_normalize_safe_media_relpath('shell.php'),
        gutendocs_normalize_safe_media_relpath('notes.md'),
        gutendocs_normalize_safe_media_relpath('a//b.png'),
        gutendocs_normalize_safe_media_relpath("a\\0b.png"),
        gutendocs_normalize_safe_media_relpath(''),
      ),
    ));
  `;

  const res = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  assert.equal(res.themeSupport['post-thumbnails'], true);
  for (const pt of ['page', 'post', 'guide']) {
    assert.ok(res.postTypeSupport[pt].includes('custom-fields'));
    assert.ok(res.postTypeSupport[pt].includes('thumbnail'));
    assert.deepEqual(res.registeredKeys[pt], ['_gutendocs_overrides']);
  }
  assert.equal(res.authDenied, false);
  assert.equal(res.authAllowed, true);
  assert.equal(res.hasLastConfirmed, false, 'Cut 2: _gutendocs_last_confirmed must be removed');
  assert.equal(res.parityIdentical, true, 'Cut 5: initial import and refresh projection must be identical');
  assert.deepEqual(res.listPathsBefore, ['aliases']);
  assert.deepEqual(res.listPathsAfter, ['aliases', 'tags']);
  assert.equal(res.attFirst, 500);
  assert.equal(res.attSecond, 501);
  assert.equal(res.attSecondRepeat, 501);
  assert.equal(res.attSecondAfterDelete, 502);
  assert.equal(res.getPostsCallsAfterMedia, 1, 'media attachment lookup must preload once and avoid N+1 get_posts()');
  assert.equal(res.emptyPreparedJson, '{}');
  assert.equal(res.withEmptyAliasesJson, '{"aliases":[]}');
  assert.deepEqual(res.viewData, { key: 'guides/install', baseHash: 'h1' });
  assert.deepEqual(res.unauthEditData, { key: 'guides/install', baseHash: 'h1' });
  assert.equal(res.editData.featuredImage, 'guides/assets/hero.png');
  assert.equal(res.managedCount, 1);
  assert.equal(res.enqueued.length, 1);
  assert.equal(res.enqueued[0].in_footer, true);
  assert.equal(res.relpathValid, 'guides/assets/hero.png');
  assert.deepEqual(res.relpathBad, [null, null, null, null, null, null, null]);
});

test('document-panel.js parses cleanly, updates overrides via editPost, and never calls savePost', () => {
  const adminCommonSource = readFileSync(path.join(BRIDGE_DIR, 'assets', 'admin-common.js'), 'utf8');
  const source = readFileSync(path.join(BRIDGE_DIR, 'assets', 'document-panel.js'), 'utf8');
  assert.doesNotThrow(() => new vm.Script(adminCommonSource));
  assert.doesNotThrow(() => new vm.Script(source));
  assert.doesNotMatch(adminCommonSource, /127\.0\.0\.1|localhost|\[::1\]/);
  assert.doesNotMatch(source, /127\.0\.0\.1|localhost|\[::1\]/);

  const registered = new Map();
  const editCalls = [];
  let saveCalls = 0;
  let editedMeta = { _gutendocs_overrides: { seo: { title: 'Initial SEO Title' } } };
  const h = (type, props = null, ...children) =>
    typeof type === 'function'
      ? type({ ...(props ?? {}), children: children.flat() })
      : { type, props: props ?? {}, children: children.flat() };
  const findAll = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (pred(node)) out.push(node);
    for (const c of node.children ?? []) findAll(c, pred, out);
    return out;
  };
  const sandbox = {
    window: { addEventListener() {}, removeEventListener() {} },
    gutendocsDocumentPanelState: {
      metadataFields: [
        { path: 'seo.title', binding: { kind: 'override' }, fallback: 'title', panel: { group: 'seo', control: 'text', label: 'SEO title' } },
      ],
      overrides: { seo: { title: 'Initial SEO Title' } },
      inherited: {},
      effective: { seo: { title: 'Initial SEO Title' } },
      provenance: { 'seo.title': 'entry' },
      featuredImage: null,
    },
    wp: {
      element: { createElement: h, Fragment: 'Fragment', useEffect() {}, useState: (init) => [typeof init === 'function' ? init() : init, () => {}] },
      i18n: { __: (s) => s },
      components: { TextControl: 'TextControl', TextareaControl: 'TextareaControl', SelectControl: 'SelectControl', Button: 'Button', BaseControl: 'BaseControl' },
      editor: { PluginDocumentSettingPanel: 'PluginDocumentSettingPanel' },
      plugins: { registerPlugin: (name, def) => registered.set(name, def) },
      data: {
        useSelect: (fn) => fn((s) => (s === 'core/editor' ? { getCurrentPost: () => ({}), getEditedPostAttribute: (a) => (a === 'meta' ? editedMeta : 'Doc Title') } : null)),
        useDispatch: () => ({
          editPost: (patch) => { editCalls.push(patch); if (patch.meta) editedMeta = patch.meta; },
          savePost: () => { saveCalls += 1; },
        }),
      },
    },
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(adminCommonSource, ctx, { filename: 'admin-common.js' });
  vm.runInContext(source, ctx, { filename: 'document-panel.js' });
  const [{ render }] = registered.values();
  const tree = render();
  findAll(tree, (n) => n.type === 'TextControl')[0].props.onChange('Updated SEO Title');
  assert.deepEqual(JSON.parse(JSON.stringify(editCalls.at(-1)?.meta?._gutendocs_overrides)), { seo: { title: 'Updated SEO Title' } });
  findAll(tree, (n) => n.type === 'Button' && typeof n.props.onClick === 'function')[0].props.onClick();
  assert.deepEqual(JSON.parse(JSON.stringify(editCalls.at(-1)?.meta?._gutendocs_overrides)), {});
  assert.equal(saveCalls, 0);
});

test('DocumentStore saves overrides + featuredImage, clears without deleting asset, rebases on move, and rejects invalid overrides', async () => {
  await withTempDir(async (dir) => {
    const cfg = validateConfig(
      {
        version: 1,
        title: 'Store Test',
        postTypes: { guides: { type: 'guide', label: 'Guides', hierarchical: true } },
        defaults: { seo: { description: 'Global desc', image: 'assets/default.png' }, feed: true },
      },
      { projectRoot: dir },
    );

    const guidesDir = path.join(cfg.paths.docs, 'guides');
    const guidesAssetsDir = path.join(guidesDir, 'assets');
    const rootAssetsDir = path.join(cfg.paths.docs, 'assets');
    mkdirSync(guidesAssetsDir, { recursive: true });
    mkdirSync(rootAssetsDir, { recursive: true });
    writeFileSync(path.join(rootAssetsDir, 'default.png'), 'default');
    writeFileSync(path.join(guidesAssetsDir, 'hero.png'), 'hero');
    writeFileSync(path.join(guidesAssetsDir, 'seo.png'), 'seo');

    const original = [
      '\uFEFF---',
      'owner: docs-team # keep unknown',
      'title: Install',
      'seo: # seo map',
      '  custom: keep # nested unknown',
      '---',
      'Initial body.',
      '',
    ].join('\r\n');
    const installPath = path.join(guidesDir, 'install.md');
    writeFileSync(installPath, original, 'utf8');

    const store = new DocumentStore({ config: cfg });
    store.initialize();
    const initial = store.byKey.get('guides/install');

    const saved = await store.save({
      key: 'guides/install',
      baseHash: initial.baseHash,
      metadata: { title: 'Install CLI', status: 'publish', order: 0 },
      postContent: '<!-- wp:paragraph -->\n<p>Updated body.</p>\n<!-- /wp:paragraph -->',
      hasOverrides: true,
      overrides: { seo: { title: 'CLI Setup', noindex: false, image: './assets/seo.png' }, feed: false, aliases: ['/guides/setup'] },
      hasFeaturedImage: true,
      featuredImage: 'guides/assets/hero.png',
    });
    assert.equal(saved.status, 'ok');
    const afterSaveText = readFileSync(installPath, 'utf8');
    assert.ok(afterSaveText.startsWith('\uFEFF---\r\n'));
    assert.ok(afterSaveText.includes('owner: docs-team # keep unknown\r\n'));
    assert.ok(afterSaveText.includes('featuredImage: ./assets/hero.png\r\n'));
    assert.ok(afterSaveText.includes('  - /guides/setup/\r\n'));

    const cleared = await store.save({
      key: 'guides/install',
      baseHash: saved.currentHash,
      metadata: { title: 'Install CLI', status: 'publish', order: 0 },
      postContent: '<!-- wp:paragraph -->\n<p>Updated body.</p>\n<!-- /wp:paragraph -->',
      hasFeaturedImage: true,
      featuredImage: null,
    });
    assert.equal(cleared.status, 'ok');
    assert.doesNotMatch(readFileSync(installPath, 'utf8'), /^featuredImage:/m);
    assert.equal(existsSync(path.join(guidesAssetsDir, 'hero.png')), true);

    const reattached = await store.save({
      key: 'guides/install',
      baseHash: cleared.currentHash,
      metadata: { title: 'Install CLI', status: 'publish', order: 0 },
      postContent: '<!-- wp:paragraph -->\n<p>Updated body.</p>\n<!-- /wp:paragraph -->',
      hasFeaturedImage: true,
      featuredImage: 'guides/assets/hero.png',
    });
    const moved = await store.save({
      key: 'guides/install',
      newKey: 'guides/nested/install',
      baseHash: reattached.currentHash,
      metadata: { title: 'Install CLI', status: 'publish', order: 0 },
      postContent: '<!-- wp:paragraph -->\n<p>Updated body.</p>\n<!-- /wp:paragraph -->',
    });
    assert.equal(moved.status, 'ok');
    const movedText = readFileSync(path.join(guidesDir, 'nested', 'install.md'), 'utf8');
    assert.ok(movedText.includes('featuredImage: ../assets/hero.png\r\n'));
    assert.ok(movedText.includes('  image: ../assets/seo.png\r\n'));

    const movedHash = moved.currentHash;
    for (const bad of [
      { unknownKey: 'x' },
      { seo: { extra: 'x' } },
      { seo: { title: null } },
      { aliases: ['/guides/nested/install/'] },
      { aliases: ['/sitemap.xml/'] },
      { aliases: ['/assets/foo/'] },
      { aliases: ['/dup', '/dup/'] },
      { seo: { image: '../assets/missing.png' } },
    ]) {
      const res = await store.save({
        key: 'guides/nested/install',
        baseHash: movedHash,
        metadata: { title: 'Install CLI', status: 'publish', order: 0 },
        postContent: '<!-- wp:paragraph -->\n<p>Updated body.</p>\n<!-- /wp:paragraph -->',
        hasOverrides: true,
        overrides: bad,
      });
      assert.equal(res.status, 'invalid', `Expected invalid for overrides=${JSON.stringify(bad)}`);
    }
    assert.equal(readFileSync(path.join(guidesDir, 'nested', 'install.md'), 'utf8'), movedText);
  });
});
