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
    siteTitle: 'Bridge Docs',
    metadataFields,
    defaults: {
      feed: true,
      seo: {
        description: 'Global SEO desc',
        image: 'assets/social.png',
      },
    },
    contentTypes: [
      { folder: 'pages', type: 'page', label: 'Pages', hierarchical: true, builtin: true, titlePattern: '%title% - %site-title%' },
      { folder: 'posts', type: 'post', label: 'Posts', hierarchical: false, builtin: true, titlePattern: null },
      { folder: 'guides', type: 'guide', label: 'Guides', hierarchical: true, builtin: false, titlePattern: null },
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
      public $post_title;
      public function __construct($id, $type, $title = 'Install') { $this->ID = $id; $this->post_type = $type; $this->post_title = $title; }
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
    function metadata_exists($type, $id, $key) { return isset($GLOBALS['__post_meta'][$id]) && array_key_exists($key, $GLOBALS['__post_meta'][$id]); }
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
      'patternTitle' => 'Install | Bridge Docs',
      'overrides' => array('seo' => array('title' => 'T'), 'aliases' => array()),
      'featuredImage' => 'guides/assets/hero.png',
    );
    gutendocs_apply_document_metadata_projection(42, $doc);
    $metaAfterFirst = $GLOBALS['__post_meta'][42];

    // Re-applying via live refresh produces identical metadata state without removed bookkeeping postmeta
    gutendocs_apply_document_metadata_projection(42, $doc);
    $metaAfterRefresh = $GLOBALS['__post_meta'][42];
    $computedSnapshot = gutendocs_get_confirmed_snapshot(42);
    // Without seo.title override and without postType titlePattern, seo.title uses default pattern with builtin provenance
    $docFallback = $doc;
    $docFallback['overrides'] = array();
    gutendocs_apply_document_metadata_projection(42, $docFallback);
    $fallbackSnapshot = gutendocs_get_confirmed_snapshot(42);
    // With postType titlePattern and no override, provenance is postType and resolved pattern title is preserved (including empty "")
    $GLOBALS['__current_post'] = new WP_Post(43, 'page', 'Home');
    gutendocs_apply_document_metadata_projection(43, array(
      'key' => 'pages/index',
      'route' => '/',
      'baseHash' => str_repeat('b', 64),
      'metadata' => array('title' => 'Home', 'status' => 'publish', 'order' => 0),
      'patternTitle' => 'Home - Bridge Docs',
      'overrides' => array(),
    ));
    $postTypeSnapshot = gutendocs_get_confirmed_snapshot(43);
    gutendocs_apply_document_metadata_projection(43, array(
      'key' => 'pages/empty',
      'route' => '/empty/',
      'baseHash' => str_repeat('c', 64),
      'metadata' => array('title' => '', 'status' => 'publish', 'order' => 0),
      'patternTitle' => '',
      'overrides' => array(),
    ));
    $emptyPatternSnapshot = gutendocs_get_confirmed_snapshot(43);
    $GLOBALS['__current_post'] = new WP_Post(42, 'guide');
    gutendocs_apply_document_metadata_projection(42, $doc);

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
      'localized' => $GLOBALS['__localized'],
      'managedCount' => $managedCount,
      'hasLastConfirmed' => isset($metaAfterFirst['_gutendocs_last_confirmed']),
      'hasRemovedMeta' => array(
        'metadata' => isset($metaAfterFirst['_gutendocs_metadata']),
        'snapshot' => isset($metaAfterFirst['_gutendocs_snapshot']),
        'bootstrapDigest' => isset($metaAfterFirst['_gutendocs_bootstrap_digest']),
        'dateGmt' => isset($metaAfterFirst['_gutendocs_date_gmt']),
      ),
      'computedSnapshot' => $computedSnapshot,
      'fallbackSnapshot' => $fallbackSnapshot,
      'postTypeSnapshot' => $postTypeSnapshot,
      'emptyPatternSnapshot' => $emptyPatternSnapshot,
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
  assert.deepEqual(res.hasRemovedMeta, { metadata: false, snapshot: false, bootstrapDigest: false, dateGmt: false });
  assert.equal(res.computedSnapshot.inherited.feed, true);
  assert.equal(res.computedSnapshot.effective.feed, true);
  assert.equal(res.computedSnapshot.provenance.feed, 'defaults');
  assert.equal(res.computedSnapshot.inherited.seo.description, 'Global SEO desc');
  assert.equal(res.computedSnapshot.effective.seo.description, 'Global SEO desc');
  assert.equal(res.computedSnapshot.provenance['seo.description'], 'defaults');
  assert.equal(res.computedSnapshot.effective.seo.image, 'assets/social.png');
  assert.equal(res.computedSnapshot.provenance['seo.image'], 'defaults');
  assert.equal(res.computedSnapshot.effective.seo.title, 'T');
  assert.equal(res.computedSnapshot.inherited.seo.title, 'Install | Bridge Docs');
  assert.equal(res.computedSnapshot.provenance['seo.title'], 'entry');
  assert.equal(res.computedSnapshot.featuredImage, 'guides/assets/hero.png');
  assert.equal(res.fallbackSnapshot.effective.seo.title, 'Install | Bridge Docs');
  assert.equal(res.fallbackSnapshot.inherited.seo.title, 'Install | Bridge Docs');
  assert.equal(res.fallbackSnapshot.provenance['seo.title'], 'builtin');
  assert.equal(res.postTypeSnapshot.effective.seo.title, 'Home - Bridge Docs');
  assert.equal(res.postTypeSnapshot.inherited.seo.title, 'Home - Bridge Docs');
  assert.equal(res.postTypeSnapshot.provenance['seo.title'], 'postType');
  assert.equal(res.emptyPatternSnapshot.effective.seo.title, '');
  assert.equal(res.emptyPatternSnapshot.inherited.seo.title, '');
  assert.equal(res.emptyPatternSnapshot.provenance['seo.title'], 'postType');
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
  const panelState = res.localized?.['gutendocs-document-panel']?.gutendocsDocumentPanelState;
  assert.equal(panelState?.effective?.seo?.title, 'T');
  assert.equal(panelState?.inherited?.seo?.title, 'Install | Bridge Docs');
  assert.equal(panelState?.provenance?.['seo.title'], 'entry');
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
        { path: 'seo.title', binding: { kind: 'override' }, panel: { group: 'seo', control: 'text', label: 'SEO title' } },
      ],
      overrides: { seo: { title: 'Initial SEO Title' } },
      inherited: { seo: { title: 'Doc Title | Site Docs' } },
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
  const findSeoTitleControl = (root) =>
    findAll(root, (n) => n.type === 'TextControl' && n.props.label === 'SEO title')[0];
  const collectText = (node) => {
    if (typeof node === 'string') return [node];
    if (!node || typeof node !== 'object') return [];
    return (node.children ?? []).flatMap(collectText);
  };

  const tree = render();
  findSeoTitleControl(tree).props.onChange('Updated SEO Title');
  assert.deepEqual(JSON.parse(JSON.stringify(editCalls.at(-1)?.meta?._gutendocs_overrides)), { seo: { title: 'Updated SEO Title' } });
  // Keyboard clear (empty or whitespace-only) omits seo.title instead of writing invalid ""
  findSeoTitleControl(render()).props.onChange('');
  assert.deepEqual(JSON.parse(JSON.stringify(editCalls.at(-1)?.meta?._gutendocs_overrides)), {});
  findSeoTitleControl(render()).props.onChange('Temp SEO');
  findSeoTitleControl(render()).props.onChange('   ');
  assert.deepEqual(JSON.parse(JSON.stringify(editCalls.at(-1)?.meta?._gutendocs_overrides)), {});
  // Explicit Reset button also omits seo.title cleanly
  findSeoTitleControl(render()).props.onChange('Resettable SEO');
  findAll(render(), (n) => n.type === 'Button' && typeof n.props.onClick === 'function')[0].props.onClick();
  assert.deepEqual(JSON.parse(JSON.stringify(editCalls.at(-1)?.meta?._gutendocs_overrides)), {});
  assert.equal(saveCalls, 0);

  // Without seo.title override, Document Settings shows resolved pattern title placeholder and distinct provenance per source
  const renderedStatuses = new Map();
  for (const [prov, expectedPattern] of [
    ['builtin', 'Doc Title | Site Docs'],
    ['postType', 'Doc Title | Guides | Site Docs'],
  ]) {
    editedMeta = { _gutendocs_overrides: {} };
    sandbox.gutendocsDocumentPanelState.overrides = {};
    sandbox.gutendocsDocumentPanelState.inherited = { seo: { title: expectedPattern } };
    sandbox.gutendocsDocumentPanelState.effective = { seo: { title: expectedPattern } };
    sandbox.gutendocsDocumentPanelState.provenance = { 'seo.title': prov };
    const inheritedTree = render();
    const textControl = findSeoTitleControl(inheritedTree);
    assert.equal(textControl.props.value, '');
    assert.equal(textControl.props.placeholder, expectedPattern);
    assert.equal(findAll(inheritedTree, (n) => n.type === 'Button').length, 0);
    const statusText = collectText(inheritedTree).join(' ').trim();
    assert.ok(statusText.length > 0);
    renderedStatuses.set(prov, statusText);
  }
  assert.notEqual(renderedStatuses.get('builtin'), renderedStatuses.get('postType'));
});

test('DocumentStore saves overrides + featuredImage, clears without deleting asset, rebases on move, and rejects invalid overrides', async () => {
  await withTempDir(async (dir) => {
    const cfg = validateConfig(
      {
        version: 1,
        siteTitle: 'Store Test',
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
      { seo: { title: '' } },
      { seo: { title: '   ' } },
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

test('PHP bridge syncs customMeta bidirectionally with wp_postmeta and filters syncable keys', () => {
  const phpScript = `
    define('ABSPATH', '/tmp/');
    class WP_Post {
      public $ID, $post_type, $post_name, $post_title, $post_content, $post_status, $menu_order = 0, $post_parent = 0, $post_date = '', $post_date_gmt = '';
      public function __construct($a) { foreach ($a as $k => $v) $this->$k = $v; }
    }
    class WP_REST_Request {
      private $params;
      public function __construct($params = array()) { $this->params = $params; }
      public function get_route() { return '/wp/v2/guides/42'; }
      public function get_param($k) { return $this->params[$k] ?? null; }
      public function has_param($k) { return array_key_exists($k, $this->params); }
    }

    $GLOBALS['__post_meta'] = array();
    $GLOBALS['__posts'] = array(
      42 => new WP_Post(array(
        'ID' => 42,
        'post_type' => 'guide',
        'post_name' => 'install',
        'post_title' => 'Install',
        'post_content' => '<p>Body</p>',
        'post_status' => 'publish',
        'post_date' => '2026-01-10 12:00:00',
        'post_date_gmt' => '2026-01-10 12:00:00',
      )),
    );
    $GLOBALS['__ipc_calls'] = array();
    $GLOBALS['__registered_meta_keys'] = array(
      '' => array(
        '_global_plugin_flag' => array('type' => 'boolean', 'single' => true),
      ),
      'guide' => array(
        '_plugin_rating' => array('type' => 'integer', 'single' => true),
        '_plugin_featured' => array('type' => 'boolean', 'single' => true),
        '_plugin_hidden' => array('type' => 'boolean', 'single' => true),
        '_plugin_score' => array('type' => 'number', 'single' => true),
        '_plugin_tags' => array('type' => 'array', 'single' => true),
      ),
    );

    function gutendocs_bridge_config() {
      return array(
        'mode' => 'edit',
        'contentTypes' => array(
          array('folder' => 'guides', 'type' => 'guide', 'hierarchical' => true),
        ),
      );
    }
    function gutendocs_bridge_mode() { return 'edit'; }
    function gutendocs_is_importing() { return !empty($GLOBALS['gutendocs_importing']); }
    function gutendocs_valid_document_statuses() { return array('publish', 'draft', 'private', 'pending', 'future'); }
    function gutendocs_normalize_post_status($s) { return is_string($s) && $s !== '' ? $s : 'publish'; }
    function get_registered_meta_keys($object_type, $object_subtype = '') {
      if ($object_type !== 'post') return array();
      return $GLOBALS['__registered_meta_keys'][$object_subtype] ?? array();
    }
    function maybe_serialize($data) { return (is_array($data) || is_object($data)) ? serialize($data) : $data; }
    function maybe_unserialize($data) {
      if (is_string($data) && preg_match('/^(?:a|O|s|i|d|b|N):/', trim($data))) {
        $u = @unserialize(trim($data), array('allowed_classes' => false));
        if ($u !== false || trim($data) === 'b:0;') return $u;
      }
      return $data;
    }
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
      $val = wp_unslash($v);
      $stored = maybe_serialize($val);
      if (is_bool($stored)) $stored = $stored ? '1' : '';
      $GLOBALS['__post_meta'][$id][$k] = array((string) $stored);
      return true;
    }
    function get_post_meta($id, $k = '', $single = false) {
      if ($k === '') return $GLOBALS['__post_meta'][$id] ?? array();
      if (!isset($GLOBALS['__post_meta'][$id][$k])) return $single ? '' : array();
      $vals = $GLOBALS['__post_meta'][$id][$k];
      return $single ? maybe_unserialize($vals[0]) : array_map('maybe_unserialize', $vals);
    }
    function delete_post_meta($id, $k) { unset($GLOBALS['__post_meta'][$id][$k]); return true; }
    function get_post_thumbnail_id($id) { return 0; }
    function set_post_thumbnail($id, $t) { return true; }
    function delete_post_thumbnail($id) { return true; }
    function get_post($id) { return $GLOBALS['__posts'][$id] ?? null; }
    function wp_is_post_revision($id) { return false; }
    function wp_is_post_autosave($id) { return false; }
    function is_post_type_hierarchical($pt) { return true; }
    function sanitize_title($s) { return strtolower(preg_replace('/[^a-z0-9-]+/i', '-', trim($s))); }
    function kses_remove_filters() {}
    function kses_init_filters() {}
    function wp_update_post($arr) { return (int) $arr['ID']; }
    function gutendocs_ipc_request($op, $key, $hash, $payload, $timeout) {
      $GLOBALS['__ipc_calls'][] = array('op' => $op, 'key' => $key, 'payload' => $payload);
      return array('status' => 'ok', 'key' => $key, 'currentHash' => str_repeat('c', 64), 'document' => array('metadata' => $payload['metadata'], 'postContent' => $payload['postContent'] ?? ''));
    }

    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'import.php'))};
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'document-metadata.php'))};
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'sync.php'))};

    // 1. Key filter rules
    $syncableChecks = array(
      'nonUnderscore' => gutendocs_is_syncable_custom_meta_key('author_bio', 'guide'),
      'registeredSubtype' => gutendocs_is_syncable_custom_meta_key('_plugin_rating', 'guide'),
      'registeredGlobal' => gutendocs_is_syncable_custom_meta_key('_global_plugin_flag', 'guide'),
      'unregisteredUnderscore' => gutendocs_is_syncable_custom_meta_key('_private_cache', 'guide'),
      'empty' => gutendocs_is_syncable_custom_meta_key('', 'guide'),
      'reservedTitle' => gutendocs_is_syncable_custom_meta_key('title', 'guide'),
      'reservedOrder' => gutendocs_is_syncable_custom_meta_key('order', 'guide'),
      'reservedStatus' => gutendocs_is_syncable_custom_meta_key('status', 'guide'),
      'reservedParent' => gutendocs_is_syncable_custom_meta_key('parent', 'guide'),
      'reservedFeatured' => gutendocs_is_syncable_custom_meta_key('featuredImage', 'guide'),
      'reservedDate' => gutendocs_is_syncable_custom_meta_key('date', 'guide'),
      'reservedSeo' => gutendocs_is_syncable_custom_meta_key('seo', 'guide'),
      'reservedFeed' => gutendocs_is_syncable_custom_meta_key('feed', 'guide'),
      'reservedAliases' => gutendocs_is_syncable_custom_meta_key('aliases', 'guide'),
      'reservedFootnotes' => gutendocs_is_syncable_custom_meta_key('footnotes', 'guide'),
      'noiseGutendocs' => gutendocs_is_syncable_custom_meta_key('_gutendocs_key', 'guide'),
      'noiseEditLock' => gutendocs_is_syncable_custom_meta_key('_edit_lock', 'guide'),
      'noiseWpTemplate' => gutendocs_is_syncable_custom_meta_key('_wp_page_template', 'guide'),
      'noiseOembed' => gutendocs_is_syncable_custom_meta_key('_oembed_1234', 'guide'),
      'noiseThumb' => gutendocs_is_syncable_custom_meta_key('_thumbnail_id', 'guide'),
      'noisePingme' => gutendocs_is_syncable_custom_meta_key('_pingme', 'guide'),
      'noiseEncloseme' => gutendocs_is_syncable_custom_meta_key('_encloseme', 'guide'),
      'noiseEnclosure' => gutendocs_is_syncable_custom_meta_key('_enclosure', 'guide'),
      'noiseTrackbackme' => gutendocs_is_syncable_custom_meta_key('_trackbackme', 'guide'),
    );

    // 2. Frontmatter customMeta -> wp_postmeta projection (including slashing + skipping blocked keys)
    $doc1 = array(
      'key' => 'guides/install',
      'route' => '/guides/install/',
      'baseHash' => str_repeat('a', 64),
      'dateGmt' => '2026-01-10 12:00:00',
      'metadata' => array('title' => 'Install', 'status' => 'publish', 'order' => 0),
      'customMeta' => array(
        'win_path' => 'C:\\\\docs\\\\guide',
        'reviewers' => array('alice', 'bob\\\\jr'),
        'unregistered_int' => 10,
        'unregistered_bool' => true,
        '_frontmatter_private' => 'keep-me',
        'stale_field' => 'to-be-removed',
        'title' => 'blocked-reserved',
        '_edit_lock' => 'blocked-noise',
        '_gutendocs_key' => 'blocked-gd',
      ),
    );
    gutendocs_apply_document_metadata_projection(42, $doc1);
    $afterProj1 = array(
      'winPath' => get_post_meta(42, 'win_path', true),
      'reviewers' => get_post_meta(42, 'reviewers', true),
      'privateFm' => get_post_meta(42, '_frontmatter_private', true),
      'staleField' => get_post_meta(42, 'stale_field', true),
      'trackedKeys' => get_post_meta(42, '_gutendocs_custom_meta_keys', true),
      'hasBlockedTitle' => isset($GLOBALS['__post_meta'][42]['title']),
      'hasBlockedEditLock' => isset($GLOBALS['__post_meta'][42]['_edit_lock']),
      'gdKeyIntact' => get_post_meta(42, '_gutendocs_key', true),
    );

    // 3. Removing stale_field from frontmatter deletes it from wp_postmeta via _gutendocs_custom_meta_keys
    $doc2 = $doc1;
    unset($doc2['customMeta']['stale_field']);
    gutendocs_apply_document_metadata_projection(42, $doc2);
    $afterProj2 = array(
      'staleFieldDeleted' => !isset($GLOBALS['__post_meta'][42]['stale_field']),
      'winPathKept' => get_post_meta(42, 'win_path', true),
      'trackedKeys' => get_post_meta(42, '_gutendocs_custom_meta_keys', true),
    );

    // 4. Plugin writes registered typed meta + noise meta -> IPC save payload includes typed customMeta & excludes noise
    update_post_meta(42, '_plugin_rating', 5);
    update_post_meta(42, '_plugin_featured', true);
    update_post_meta(42, '_plugin_hidden', false);
    update_post_meta(42, '_plugin_score', 9.5);
    update_post_meta(42, '_plugin_tags', array('php', 'wp'));
    update_post_meta(42, '_global_plugin_flag', true);
    update_post_meta(42, 'plain_custom', 'hello');
    update_post_meta(42, '_edit_lock', '123:1');
    update_post_meta(42, '_wp_page_template', 'default');
    update_post_meta(42, '_unregistered_noise', 'skip-me');

    gutendocs_persist_post_save($GLOBALS['__posts'][42], array('base_hash' => str_repeat('a', 64)));
    $saveCall = end($GLOBALS['__ipc_calls']);
    $trackedAfterSave = get_post_meta(42, '_gutendocs_custom_meta_keys', true);

    echo json_encode(array(
      'syncableChecks' => $syncableChecks,
      'afterProj1' => $afterProj1,
      'afterProj2' => $afterProj2,
      'savedCustomMeta' => $saveCall['payload']['customMeta'],
      'trackedAfterSave' => $trackedAfterSave,
    ));
  `;
  const out = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));

  assert.equal(out.syncableChecks.nonUnderscore, true);
  assert.equal(out.syncableChecks.registeredSubtype, true);
  assert.equal(out.syncableChecks.registeredGlobal, true);
  for (const [k, v] of Object.entries(out.syncableChecks)) {
    if (!['nonUnderscore', 'registeredSubtype', 'registeredGlobal'].includes(k)) {
      assert.equal(v, false, `expected ${k} to be rejected by gutendocs_is_syncable_custom_meta_key`);
    }
  }

  assert.equal(out.afterProj1.winPath, 'C:\\docs\\guide');
  assert.deepEqual(out.afterProj1.reviewers, ['alice', 'bob\\jr']);
  assert.equal(out.afterProj1.privateFm, 'keep-me');
  assert.equal(out.afterProj1.staleField, 'to-be-removed');
  assert.deepEqual(out.afterProj1.trackedKeys, ['win_path', 'reviewers', 'unregistered_int', 'unregistered_bool', '_frontmatter_private', 'stale_field']);
  assert.equal(out.afterProj1.hasBlockedTitle, false);
  assert.equal(out.afterProj1.hasBlockedEditLock, false);
  assert.equal(out.afterProj1.gdKeyIntact, 'guides/install');

  assert.equal(out.afterProj2.staleFieldDeleted, true);
  assert.equal(out.afterProj2.winPathKept, 'C:\\docs\\guide');
  assert.deepEqual(out.afterProj2.trackedKeys, ['win_path', 'reviewers', 'unregistered_int', 'unregistered_bool', '_frontmatter_private']);

  assert.deepEqual(out.savedCustomMeta, {
    win_path: 'C:\\docs\\guide',
    reviewers: ['alice', 'bob\\jr'],
    unregistered_int: 10,
    unregistered_bool: true,
    _frontmatter_private: 'keep-me',
    _plugin_rating: 5,
    _plugin_featured: true,
    _plugin_hidden: false,
    _plugin_score: 9.5,
    _plugin_tags: ['php', 'wp'],
    _global_plugin_flag: true,
    plain_custom: 'hello',
  });
  assert.ok(out.trackedAfterSave.includes('_plugin_rating'));
  assert.ok(out.trackedAfterSave.includes('plain_custom'));
  assert.equal(out.trackedAfterSave.includes('_edit_lock'), false);
  assert.equal(out.trackedAfterSave.includes('_unregistered_noise'), false);
});
