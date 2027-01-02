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
    $GLOBALS['__is_admin'] = false;
    $GLOBALS['__is_importing'] = false;
    $GLOBALS['__meta_cache_calls'] = array();

    class WP_Post {
      public $ID;
      public $post_type;
      public $post_title;
      public $post_name = '';
      public $post_content = '';
      public $post_status = 'publish';
      public $menu_order = 0;
      public $post_parent = 0;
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
    function is_admin() { return !empty($GLOBALS['__is_admin']); }
    function gutendocs_is_importing() { return !empty($GLOBALS['__is_importing']); }
    function gutendocs_normalize_post_status($s) { return (string) $s; }
    function update_meta_cache($type, $ids) { $GLOBALS['__meta_cache_calls'][] = array($type, array_values($ids)); }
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
    // GD-79: navTitle snapshot inheritance + override, blocked custom meta key, projected post match, and get_pages clone/guard behavior
    $docWithNav = $doc;
    $docWithNav['wpType'] = 'guide';
    $docWithNav['slug'] = 'install';
    $docWithNav['overrides'] = array('navTitle' => 'Quick Install', 'seo' => array('title' => 'T'), 'aliases' => array());
    gutendocs_apply_document_metadata_projection(42, $docWithNav);
    $navOverrideSnapshot = gutendocs_get_confirmed_snapshot(42);
    $postForMatch = new WP_Post(42, 'guide', 'Install');
    $postForMatch->post_name = 'install';
    $projectedNavMatchesSame = gutendocs_projected_post_matches($postForMatch, $docWithNav, 0);
    $docWithDiffNav = $docWithNav;
    $docWithDiffNav['overrides']['navTitle'] = 'Changed Install';
    $projectedNavMatchesDiff = gutendocs_projected_post_matches($postForMatch, $docWithDiffNav, 0);
    gutendocs_apply_document_metadata_projection(42, $doc);

    $p1 = new WP_Post(101, 'page', 'Alpha Page');
    $p2 = new WP_Post(102, 'page', 'Beta Page');
    $p3 = new WP_Post(103, 'page', 'Gamma Page');
    $GLOBALS['__post_meta'][101]['_gutendocs_overrides'] = array('navTitle' => 'Zzz Short');
    $GLOBALS['__post_meta'][103]['_gutendocs_overrides'] = array('navTitle' => '   ');
    $navFront = gutendocs_apply_nav_titles_to_pages(array($p1, $p2, $p3));
    $GLOBALS['__is_admin'] = true;
    $navAdmin = gutendocs_apply_nav_titles_to_pages(array($p1, $p2, $p3));
    $GLOBALS['__is_admin'] = false;
    $GLOBALS['__is_importing'] = true;
    $navImporting = gutendocs_apply_nav_titles_to_pages(array($p1, $p2, $p3));
    $GLOBALS['__is_importing'] = false;
    define('REST_REQUEST', true);
    $navRest = gutendocs_apply_nav_titles_to_pages(array($p1, $p2, $p3));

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
      'navOverrideSnapshot' => $navOverrideSnapshot,
      'navBlockedCustomMeta' => gutendocs_is_blocked_custom_meta_key('navTitle'),
      'projectedNavMatchesSame' => $projectedNavMatchesSame,
      'projectedNavMatchesDiff' => $projectedNavMatchesDiff,
      'navPagesFront' => array(
        'ids' => array_map(static fn($p) => $p->ID, $navFront),
        'titles' => array_map(static fn($p) => $p->post_title, $navFront),
        'p1OrigTitle' => $p1->post_title,
        'p1Cloned' => $navFront[0] !== $p1,
        'p2SameObj' => $navFront[1] === $p2,
        'p3SameObj' => $navFront[2] === $p3,
        'metaCacheCalls' => $GLOBALS['__meta_cache_calls'],
      ),
      'navPagesSkipped' => array(
        'adminSame' => $navAdmin[0] === $p1 && $navAdmin[0]->post_title === 'Alpha Page',
        'importingSame' => $navImporting[0] === $p1 && $navImporting[0]->post_title === 'Alpha Page',
        'restSame' => $navRest[0] === $p1 && $navRest[0]->post_title === 'Alpha Page',
      ),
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
  assert.equal(res.computedSnapshot.inherited.navTitle, 'Install');
  assert.equal(res.computedSnapshot.effective.navTitle, 'Install');
  assert.equal(res.computedSnapshot.provenance.navTitle, 'builtin');
  assert.equal(res.navOverrideSnapshot.inherited.navTitle, 'Install');
  assert.equal(res.navOverrideSnapshot.effective.navTitle, 'Quick Install');
  assert.equal(res.navOverrideSnapshot.provenance.navTitle, 'entry');
  assert.equal(res.navBlockedCustomMeta, true);
  assert.equal(res.projectedNavMatchesSame, true);
  assert.equal(res.projectedNavMatchesDiff, false);
  assert.deepEqual(res.navPagesFront, {
    ids: [101, 102, 103],
    titles: ['Zzz Short', 'Beta Page', 'Gamma Page'],
    p1OrigTitle: 'Alpha Page',
    p1Cloned: true,
    p2SameObj: true,
    p3SameObj: true,
    metaCacheCalls: [['post', [101, 102, 103]]],
  });
  assert.deepEqual(res.navPagesSkipped, { adminSame: true, importingSame: true, restSame: true });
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
  let editedTitle = 'Doc Title';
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
        useSelect: (fn) => fn((s) => (s === 'core/editor' ? { getCurrentPost: () => ({}), getEditedPostAttribute: (a) => (a === 'meta' ? editedMeta : editedTitle) } : null)),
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

  // GD-79: Navigation > Navigation title control appears before SEO, tracks live editedTitle as placeholder, and resets cleanly
  editedTitle = 'Live Edited Title';
  sandbox.gutendocsDocumentPanelState.metadataFields = [
    { path: 'navTitle', binding: { kind: 'override' }, panel: { group: 'navigation', control: 'text', label: 'Navigation title' } },
    { path: 'seo.title', binding: { kind: 'override' }, panel: { group: 'seo', control: 'text', label: 'SEO title' } },
  ];
  editedMeta = { _gutendocs_overrides: {} };
  sandbox.gutendocsDocumentPanelState.overrides = {};
  sandbox.gutendocsDocumentPanelState.inherited = { navTitle: 'Saved Title', seo: { title: 'Saved Title | Site Docs' } };
  sandbox.gutendocsDocumentPanelState.effective = { navTitle: 'Saved Title', seo: { title: 'Saved Title | Site Docs' } };
  sandbox.gutendocsDocumentPanelState.provenance = { navTitle: 'builtin', 'seo.title': 'builtin' };
  const navTree = render();
  const groupHeadings = collectText(navTree).filter((t) => t === 'Navigation' || t === 'SEO');
  assert.deepEqual(groupHeadings, ['Navigation', 'SEO']);
  const findNavTitleControl = (root) =>
    findAll(root, (n) => n.type === 'TextControl' && n.props.label === 'Navigation title')[0];
  assert.equal(findNavTitleControl(navTree).props.value, '');
  assert.equal(findNavTitleControl(navTree).props.placeholder, 'Live Edited Title');
  editedTitle = '';
  assert.equal(findNavTitleControl(render()).props.placeholder, 'Saved Title');
  findNavTitleControl(render()).props.onChange('Short Nav');
  assert.deepEqual(JSON.parse(JSON.stringify(editCalls.at(-1)?.meta?._gutendocs_overrides)), { navTitle: 'Short Nav' });
  findAll(render(), (n) => n.type === 'Button' && typeof n.props.onClick === 'function')[0].props.onClick();
  assert.deepEqual(JSON.parse(JSON.stringify(editCalls.at(-1)?.meta?._gutendocs_overrides)), {});
  assert.equal(saveCalls, 0);

  // GD-73: uppercase alias segments validate cleanly and case-only duplicate aliases alert on both rows
  sandbox.gutendocsDocumentPanelState.metadataFields = [
    { path: 'aliases', type: 'string[]', binding: { kind: 'override' }, panel: { group: 'redirects', control: 'route-list', label: 'Aliases' } },
  ];
  for (const [aliases, expectedAlerts] of [
    [['/Old-Path/Setup'], 0],
    [['/Old-Path/Setup', '/old-path/setup/'], 2],
    [['/Old-Path/Setup', '/Bad_Alias/'], 1],
  ]) {
    editedMeta = { _gutendocs_overrides: { aliases } };
    sandbox.gutendocsDocumentPanelState.overrides = editedMeta._gutendocs_overrides;
    sandbox.gutendocsDocumentPanelState.effective = editedMeta._gutendocs_overrides;
    sandbox.gutendocsDocumentPanelState.provenance = { aliases: 'entry' };
    assert.equal(findAll(render(), (n) => n.props?.role === 'alert').length, expectedAlerts);
  }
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
      overrides: { navTitle: 'CLI', seo: { title: 'CLI Setup', noindex: false, image: './assets/seo.png' }, feed: false, aliases: ['/guides/setup'] },
      hasFeaturedImage: true,
      featuredImage: 'guides/assets/hero.png',
    });
    assert.equal(saved.status, 'ok');
    const afterSaveText = readFileSync(installPath, 'utf8');
    assert.ok(afterSaveText.startsWith('\uFEFF---\r\n'));
    assert.ok(afterSaveText.includes('owner: docs-team # keep unknown\r\n'));
    assert.ok(afterSaveText.includes('navTitle: CLI\r\n'));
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
      { navTitle: '' },
      { navTitle: '   ' },
      { navTitle: null },
      { navTitle: 123 },
      { navTitle: 'Line 1\nLine 2' },
      { navTitle: '<b>Short</b>' },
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

test('GD-78 PHP bridge: media-library sync creates non-image attachments, reassigns parents, prunes stale items while keeping session uploads, and blocks referenced deletes', () => {
  const phpScript = `
    define('ABSPATH', '/tmp/');
    define('WPMU_PLUGIN_URL', 'http://127.0.0.1:4321/wp-content/mu-plugins');

    $GLOBALS['__gd_cfg'] = array(
      'mode' => 'edit', 'sessionId' => 'sess-active-1', 'mediaBasePath' => '/wp-content/gutendocs-media',
      'contentTypes' => array(array('folder' => 'pages', 'type' => 'page', 'label' => 'Pages', 'hierarchical' => true, 'builtin' => true)),
    );
    $GLOBALS['__posts'] = $GLOBALS['__post_meta'] = $GLOBALS['__att_meta'] = $GLOBALS['__deleted'] = $GLOBALS['__del_filters'] = $GLOBALS['__wp_die'] = $GLOBALS['__ipc_replies'] = $GLOBALS['__ipc_sent'] = array();
    $GLOBALS['__options'] = array('site_logo' => 0);
    $GLOBALS['__last_err'] = null;
    $GLOBALS['__is_admin'] = $GLOBALS['__doing_ajax'] = false;
    $GLOBALS['__next_id'] = 700;

    class WP_Post {
      public $ID; public $post_type; public $post_status; public $post_parent; public $post_mime_type; public $post_title;
      public function __construct($args) { foreach ($args as $k => $v) { $this->$k = $v; } }
    }
    class WP_Error {
      public $code; public $message; public $data;
      public function __construct($c, $m, $d = array()) { $this->code = $c; $this->message = $m; $this->data = $d; }
    }

    function gutendocs_bridge_config() { return $GLOBALS['__gd_cfg']; }
    function gutendocs_bridge_mode() { return 'edit'; }
    function gutendocs_is_importing() { return !empty($GLOBALS['gutendocs_importing']); }
    function gutendocs_managed_post_types() { return array('page'); }
    function add_action() {}
    function add_filter($tag, $fn) { if ($tag === 'wp_delete_file') { $GLOBALS['__del_filters'][] = $fn; } }
    function remove_filter($tag, $fn) { if ($tag === 'wp_delete_file') { $GLOBALS['__del_filters'] = array_values(array_filter($GLOBALS['__del_filters'], static fn($f) => $f !== $fn)); } }
    function home_url($p = '') { return 'http://127.0.0.1:4321' . $p; }
    function esc_html($s) { return (string) $s; }
    function sanitize_text_field($s) { return trim((string) $s); }
    function wp_slash($v) { return $v; }
    function is_wp_error($v) { return $v instanceof WP_Error; }
    function get_option($k, $d = false) { return $GLOBALS['__options'][$k] ?? $d; }
    function gutendocs_update_option_if_changed($k, $v) { $GLOBALS['__options'][$k] = $v; }
    function is_admin() { return !empty($GLOBALS['__is_admin']); }
    function wp_doing_ajax() { return !empty($GLOBALS['__doing_ajax']); }
    function current_user_can() { return true; }
    function get_current_user_id() { return 1; }
    function get_post($id) { return $GLOBALS['__posts'][$id] ?? null; }
    function get_post_meta($id, $k) { return $GLOBALS['__post_meta'][$id][$k] ?? ''; }
    function update_post_meta($id, $k, $v) { $GLOBALS['__post_meta'][$id][$k] = $v; return true; }
    function delete_post_meta($id, $k) { unset($GLOBALS['__post_meta'][$id][$k]); return true; }
    function wp_get_attachment_metadata($id) { return $GLOBALS['__att_meta'][$id] ?? false; }
    function wp_update_attachment_metadata($id, $m) { $GLOBALS['__att_meta'][$id] = $m; return true; }
    function wp_get_mime_types() {
      return array('pdf' => 'application/pdf', 'mp3' => 'audio/mpeg', 'mp4' => 'video/mp4', 'zip' => 'application/zip');
    }
    function wp_check_filetype($name, $mimes = null) {
      $ext = strtolower((string) pathinfo($name, PATHINFO_EXTENSION));
      $map = is_array($mimes) ? $mimes : wp_get_mime_types();
      return array('ext' => isset($map[$ext]) ? $ext : false, 'type' => $map[$ext] ?? false);
    }
    function get_posts($args) {
      $out = array();
      foreach ($GLOBALS['__posts'] as $p) {
        if (($args['post_type'] ?? '') === 'attachment' && $p->post_type !== 'attachment') continue;
        if (!empty($args['meta_key'])) {
          $val = $GLOBALS['__post_meta'][$p->ID][$args['meta_key']] ?? null;
          if ($val === null || (isset($args['meta_value']) && (string) $val !== (string) $args['meta_value'])) continue;
        }
        $out[] = (($args['fields'] ?? '') === 'ids') ? $p->ID : $p;
      }
      return $out;
    }
    function wp_insert_attachment($arr, $file, $parent = 0) {
      $id = $GLOBALS['__next_id']++;
      $GLOBALS['__posts'][$id] = new WP_Post(array('ID' => $id, 'post_type' => 'attachment', 'post_status' => 'inherit', 'post_parent' => (int) $parent, 'post_mime_type' => (string) ($arr['post_mime_type'] ?? ''), 'post_title' => (string) ($arr['post_title'] ?? '')));
      $GLOBALS['__post_meta'][$id]['_wp_attached_file'] = $file;
      return $id;
    }
    function wp_update_post($arr) {
      $id = (int) $arr['ID'];
      foreach ($arr as $k => $v) { if ($k !== 'ID') { $GLOBALS['__posts'][$id]->$k = $v; } }
      return $id;
    }
    function wp_delete_attachment($id, $force = false) {
      $filtered = !empty($GLOBALS['__del_filters']) ? ($GLOBALS['__del_filters'][0])('/fake/path') : '/fake/path';
      $GLOBALS['__deleted'][] = array('id' => $id, 'force' => $force, 'fileAfterFilter' => $filtered);
      unset($GLOBALS['__posts'][$id], $GLOBALS['__post_meta'][$id], $GLOBALS['__att_meta'][$id]);
      return true;
    }
    function wp_die($msg, $title = '', $args = array()) { $GLOBALS['__wp_die'][] = array('msg' => $msg, 'response' => $args['response'] ?? 0); }
    function gutendocs_sync_error($c, $m, $s, $e = array()) { return new WP_Error($c, $m, array_merge(array('status' => $s), $e)); }
    function gutendocs_record_sync_error($err) { $GLOBALS['__last_err'] = $err; }
    function gutendocs_ipc_request($op, $key, $hash, $payload = array()) {
      $GLOBALS['__ipc_sent'][] = $payload;
      return array_shift($GLOBALS['__ipc_replies']) ?? array('status' => 'error');
    }

    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'document-metadata.php'))};
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'media-library.php'))};

    $seedAtt = static function ($mime, $rel, $parent = 0, $sess = null) {
      $id = wp_insert_attachment(array('post_mime_type' => $mime, 'post_title' => basename($rel)), $rel, $parent);
      update_post_meta($id, '_gutendocs_media_relpath', $rel);
      if ($sess !== null) { update_post_meta($id, '_gutendocs_upload_session', $sess); }
      return $id;
    };

    // 1. Non-image MIME support (native wp_check_filetype + svg fallback) + require_image + attachment_link
    $pdfId = gutendocs_ensure_media_attachment('pages/assets/manual.pdf', 10, array('filesize' => 2048));
    $pdfRejectedAsImage = gutendocs_ensure_media_attachment('pages/assets/manual.pdf', 10, array('require_image' => true));
    $svgId = gutendocs_ensure_media_attachment('assets/logo.svg', 0);
    $mp3Id = gutendocs_ensure_media_attachment('pages/assets/clip.mp3', 10);
    $mp4Id = gutendocs_ensure_media_attachment('pages/assets/demo.mp4', 10);
    $zipId = gutendocs_ensure_media_attachment('pages/assets/bundle.zip', 10);
    $createdMimes = array(
      'pdf' => $GLOBALS['__posts'][$pdfId]->post_mime_type ?? '',
      'svg' => $GLOBALS['__posts'][$svgId]->post_mime_type ?? '',
      'mp3' => $GLOBALS['__posts'][$mp3Id]->post_mime_type ?? '',
      'mp4' => $GLOBALS['__posts'][$mp4Id]->post_mime_type ?? '',
      'zip' => $GLOBALS['__posts'][$zipId]->post_mime_type ?? '',
    );
    $pdfLink = gutendocs_filter_staged_attachment_url('http://127.0.0.1:4321/?attachment_id=' . $pdfId, $pdfId);

    $activeSessId = $seedAtt('image/png', 'pages/assets/new-upload.png', 0, 'sess-active-1');
    $missingSessId = $seedAtt('image/png', 'pages/assets/vanished-upload.png', 10, 'sess-active-1');
    $oldSessId = $seedAtt('image/png', 'pages/assets/old-upload.png', 10, 'sess-previous-0');
    $unmanagedId = wp_insert_attachment(array('post_mime_type' => 'image/png', 'post_title' => 'unmanaged'), '2026/12/manual.png', 0);
    $dupLogoId = $seedAtt('image/svg+xml', 'assets/logo.svg', 0);
    $GLOBALS['__options']['site_logo'] = $dupLogoId;

    // 2. Sync manifest: reassigns pdf, keeps site_logo duplicate, prunes stale/old/missing-session items without disk delete
    $sync1 = gutendocs_sync_media_library_from_manifest(
      array(
        'manifestHash' => 'hash-1',
        'items' => array(
          array('relPath' => 'pages/assets/manual.pdf', 'parentKey' => 'pages/guide', 'filesize' => 4096),
          array('relPath' => 'assets/logo.svg', 'parentKey' => null, 'filesize' => 128),
          array('relPath' => 'pages/assets/demo.mp4', 'parentKey' => 'pages/home', 'filesize' => 8192),
          array('relPath' => 'pages/assets/bundle.zip', 'parentKey' => 'pages/home', 'filesize' => 512),
        ),
      ),
      array('pages/home' => 10, 'pages/guide' => 20),
      array('pages/assets/vanished-upload.png')
    );

    $afterSync1 = array(
      'pdfParent' => $GLOBALS['__posts'][$pdfId]->post_parent ?? null,
      'pdfSize' => $GLOBALS['__att_meta'][$pdfId]['filesize'] ?? null,
      'logoKeptSiteLogoId' => isset($GLOBALS['__posts'][$dupLogoId]) && !isset($GLOBALS['__posts'][$svgId]),
      'mp3Pruned' => !isset($GLOBALS['__posts'][$mp3Id]),
      'oldSessionPruned' => !isset($GLOBALS['__posts'][$oldSessId]),
      'missingSessionPruned' => !isset($GLOBALS['__posts'][$missingSessId]),
      'activeSessionKept' => isset($GLOBALS['__posts'][$activeSessId]),
      'unmanagedKept' => isset($GLOBALS['__posts'][$unmanagedId]),
      'deletedRecords' => $GLOBALS['__deleted'],
      'expectedDeletedIds' => array($svgId, $mp3Id, $missingSessId, $oldSessId),
      'remainingDeleteFileFilters' => count($GLOBALS['__del_filters']),
    );

    // 3. Session-scoped hash in sync_media_library_from_disk: same session passes knownHash, new session resets knownHash to null
    $GLOBALS['__ipc_replies'][] = array('status' => 'ok', 'unchanged' => true, 'manifestHash' => 'hash-1', 'missingSessionUploads' => array());
    $diskSameSess = gutendocs_sync_media_library_from_disk(true);
    $sentSameSess = end($GLOBALS['__ipc_sent']);
    $GLOBALS['__gd_cfg']['sessionId'] = 'sess-active-2';
    unset($GLOBALS['gutendocs_request_pinned']);
    $GLOBALS['__ipc_replies'][] = array('status' => 'ok', 'unchanged' => true, 'manifestHash' => 'hash-1', 'missingSessionUploads' => array());
    gutendocs_sync_media_library_from_disk();
    $sentNewSess = end($GLOBALS['__ipc_sent']);
    $GLOBALS['__gd_cfg']['sessionId'] = 'sess-active-1';

    // 4. Active session upload becomes referenced -> session meta cleared and parent reassigned 0 -> 20
    gutendocs_sync_media_library_from_manifest(
      array('manifestHash' => 'hash-2', 'items' => array(array('relPath' => 'pages/assets/new-upload.png', 'parentKey' => 'pages/guide', 'filesize' => 300), array('relPath' => 'assets/logo.svg', 'parentKey' => null, 'filesize' => 128))),
      array('pages/home' => 10, 'pages/guide' => 20)
    );

    // 5. Delete guard: REST 409, upload.php wp_die 409, IPC error fail-closed, unreferenced allowed, importing bypassed
    $attPost = $GLOBALS['__posts'][$activeSessId];
    $GLOBALS['__ipc_replies'] = array(
      array('status' => 'ok', 'referenced' => true),
      array('status' => 'ok', 'referenced' => true),
      array('status' => 'error'),
      array('status' => 'ok', 'referenced' => false),
    );
    $delBlockedRest = gutendocs_on_pre_delete_attachment(null, $attPost, true);
    $restErr = $GLOBALS['__last_err'];
    $GLOBALS['__is_admin'] = true; $GLOBALS['pagenow'] = 'upload.php';
    $delBlockedAdmin = gutendocs_on_pre_delete_attachment(null, $attPost, true);
    $GLOBALS['__is_admin'] = false;
    $delBlockedIpcErr = gutendocs_on_pre_delete_attachment(null, $attPost, true);
    $delAllowedUnref = gutendocs_on_pre_delete_attachment(null, $attPost, true);
    $GLOBALS['gutendocs_importing'] = true;
    $delBypassedImport = gutendocs_on_pre_delete_attachment(null, $attPost, true);
    $GLOBALS['gutendocs_importing'] = false;

    echo json_encode(array(
      'createdMimes' => $createdMimes,
      'pdfRejectedAsImage' => $pdfRejectedAsImage,
      'pdfLink' => $pdfLink,
      'sync1' => $sync1,
      'afterSync1' => $afterSync1,
      'diskSameSess' => $diskSameSess,
      'sentSameSess' => $sentSameSess,
      'sentNewSess' => $sentNewSess,
      'afterSessionRef' => array('parent' => $GLOBALS['__posts'][$activeSessId]->post_parent ?? null, 'sessionMeta' => get_post_meta($activeSessId, '_gutendocs_upload_session', true)),
      'delBlockedRest' => $delBlockedRest, 'restErrCode' => $restErr->code ?? null, 'restErrStatus' => $restErr->data['status'] ?? null, 'restErrMsg' => $restErr->message ?? '',
      'delBlockedAdmin' => $delBlockedAdmin, 'wpDieCalls' => $GLOBALS['__wp_die'],
      'delBlockedIpcErr' => $delBlockedIpcErr, 'delAllowedUnref' => $delAllowedUnref, 'delBypassedImport' => $delBypassedImport,
      'errorDeletingString' => gutendocs_filter_media_view_strings(array('errorDeleting' => 'Error in deleting the attachment.'))['errorDeleting'],
    ));
  `;

  const out = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  assert.deepEqual(out.createdMimes, { pdf: 'application/pdf', svg: 'image/svg+xml', mp3: 'audio/mpeg', mp4: 'video/mp4', zip: 'application/zip' });
  assert.equal(out.pdfRejectedAsImage, 0);
  assert.equal(out.pdfLink, 'http://127.0.0.1:4321/wp-content/gutendocs-media/pages/assets/manual.pdf');
  assert.equal(out.sync1.status, 'ok');
  assert.equal(out.afterSync1.pdfParent, 20);
  assert.equal(out.afterSync1.pdfSize, 4096);
  assert.equal(out.afterSync1.logoKeptSiteLogoId, true);
  assert.equal(out.afterSync1.mp3Pruned, true);
  assert.equal(out.afterSync1.oldSessionPruned, true);
  assert.equal(out.afterSync1.missingSessionPruned, true);
  assert.equal(out.afterSync1.activeSessionKept, true);
  assert.equal(out.afterSync1.unmanagedKept, true);
  assert.equal(out.afterSync1.remainingDeleteFileFilters, 0);
  assert.deepEqual(out.afterSync1.deletedRecords.map((r) => r.id).sort((a, b) => a - b), out.afterSync1.expectedDeletedIds.sort((a, b) => a - b));
  for (const rec of out.afterSync1.deletedRecords) {
    assert.equal(rec.force, true);
    assert.equal(rec.fileAfterFilter, '');
  }
  assert.equal(out.diskSameSess.unchanged, true);
  assert.deepEqual(out.sentSameSess.sessionUploads, ['pages/assets/new-upload.png']);
  assert.equal(out.sentNewSess.knownHash, null, 'new session must ignore previous session manifest hash');
  assert.equal(out.afterSessionRef.parent, 20);
  assert.equal(out.afterSessionRef.sessionMeta, '');
  assert.equal(out.delBlockedRest, false);
  assert.equal(out.restErrCode, 'gutendocs_media_referenced');
  assert.equal(out.restErrStatus, 409);
  assert.ok(out.restErrMsg.length > 0);
  assert.equal(out.delBlockedAdmin, false);
  assert.equal(out.wpDieCalls.length, 1);
  assert.equal(out.wpDieCalls[0].response, 409);
  assert.equal(out.delBlockedIpcErr, false);
  assert.equal(out.delAllowedUnref, null);
  assert.equal(out.delBypassedImport, null);
  assert.ok(out.errorDeletingString.length > 0 && out.errorDeletingString !== 'Error in deleting the attachment.');
});

test('GD-71: wp_block omits SEO/thumbnail sidebar supports, syncs wp_pattern_sync_status, and DocumentStore projects/unprojects/rebases mixed-case pattern & nav refs', async () => {
  // 1. PHP metadata isolation for wp_block
  const bridgeConfig = {
    mode: 'edit',
    metadataFields: exportBootstrapMetadataSchema(),
    contentTypes: [
      { folder: 'pages', type: 'page', label: 'Pages', hierarchical: true, builtin: true, public: true },
      { folder: 'patterns', type: 'wp_block', label: 'Patterns', hierarchical: false, builtin: true, public: false },
    ],
  };
  const phpScript = `
    define('ABSPATH', '/tmp/');
    $GLOBALS['__gd_cfg'] = json_decode(${JSON.stringify(JSON.stringify(bridgeConfig))}, true);
    $GLOBALS['__supports'] = array();
    $GLOBALS['__enqueued'] = array();
    $GLOBALS['__post_meta'] = array(
      31 => array('wp_pattern_sync_status' => array('unsynced')),
      32 => array('wp_pattern_sync_status' => array('')),
    );
    class WP_Post { public $ID, $post_type; public function __construct($i, $t) { $this->ID = $i; $this->post_type = $t; } }
    $GLOBALS['__current'] = new WP_Post(31, 'wp_block');
    function gutendocs_bridge_config() { return $GLOBALS['__gd_cfg']; }
    function gutendocs_bridge_mode() { return 'edit'; }
    function gutendocs_bridge_url($p = '') { return 'http://127.0.0.1:4321/' . $p; }
    function add_theme_support() {}
    function current_theme_supports() { return true; }
    function post_type_exists($pt) { return in_array($pt, array('page', 'wp_block'), true); }
    function add_post_type_support($pt, $f) { $GLOBALS['__supports'][$pt][] = $f; }
    function get_post() { return $GLOBALS['__current']; }
    function get_registered_meta_keys() { return array(); }
    function maybe_unserialize($v) { return $v; }
    function get_post_meta($id, $k = '', $single = false) {
      if ($k === '') return $GLOBALS['__post_meta'][$id] ?? array();
      return $single ? ($GLOBALS['__post_meta'][$id][$k][0] ?? '') : ($GLOBALS['__post_meta'][$id][$k] ?? array());
    }
    function wp_enqueue_script($h) { $GLOBALS['__enqueued'][] = $h; }
    function wp_localize_script() {}
    function wp_register_script() {}
    function gutendocs_managed_post_types() { return array('page', 'wp_block'); }
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'document-metadata.php'))};
    gutendocs_enable_managed_post_type_supports();
    gutendocs_enqueue_document_panel_assets();
    echo json_encode(array(
      'supports' => $GLOBALS['__supports'],
      'enqueuedForPattern' => $GLOBALS['__enqueued'],
      'unsyncedMeta' => gutendocs_collect_post_custom_meta(31, 'wp_block'),
      'emptySyncMeta' => gutendocs_collect_post_custom_meta(32, 'wp_block'),
    ));
  `;
  const phpOut = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  assert.deepEqual(phpOut.supports.page, ['custom-fields', 'thumbnail']);
  assert.deepEqual(phpOut.supports.wp_block, ['custom-fields'], 'wp_block must not enable featured-image thumbnail support');
  assert.deepEqual(phpOut.enqueuedForPattern, [], 'document SEO/aliases sidebar panel must not enqueue for wp_block');
  assert.deepEqual(phpOut.unsyncedMeta, { wp_pattern_sync_status: 'unsynced' });
  assert.deepEqual(phpOut.emptySyncMeta, [], 'empty wp_pattern_sync_status must be omitted from saved frontmatter');

  // 2. DocumentStore projection, unprojection (preserving mixed-case disk filename), referencedDocuments, and move rebasing
  await withTempDir(async (dir) => {
    mkdirSync(path.join(dir, 'docs', 'pages', 'guide'), { recursive: true });
    mkdirSync(path.join(dir, 'docs', 'patterns', 'Shared'), { recursive: true });
    writeFileSync(
      path.join(dir, 'docs', 'patterns', 'Shared', 'MyCTA.md'),
      '---\ntitle: My CTA\n---\n\n<!-- wp:block {"ref":"../leaf.md"} /-->\n',
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'docs', 'patterns', 'leaf.md'),
      '---\ntitle: Leaf\n---\n\nLeaf body.\n',
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'docs', 'pages', 'target.md'),
      '---\ntitle: Target\n---\n\nTarget body.\n',
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'docs', 'pages', 'index.md'),
      [
        '---',
        'title: Home',
        '---',
        '',
        '<!-- wp:block {"ref":"../patterns/Shared/MyCTA.md"} /-->',
        '',
        '<!-- wp:navigation -->',
        '<!-- wp:navigation-link {"label":"Target","url":"./target.md#top"} /-->',
        '<!-- /wp:navigation -->',
        '',
      ].join('\n'),
      'utf8',
    );

    const cfg = validateConfig({ version: 1, siteTitle: 'Docs' }, { projectRoot: dir });
    const store = new DocumentStore({ config: cfg });
    store.initialize();

    // Projection converts disk relative refs into gutendocs-doc: wire values & collects transitive pattern dependencies
    const status = await store.check({ key: 'pages/index', baseHash: 'stale', includeDocument: true, includeAncestors: true });
    assert.match(status.document.postContent, /"ref":"gutendocs-doc:patterns\/Shared\/MyCTA\.md"/);
    assert.match(status.document.postContent, /"url":"gutendocs-doc:pages\/target\.md#top"/);
    assert.deepEqual(
      status.referencedDocuments.map((d) => d.key).sort(),
      ['patterns/leaf', 'patterns/shared/mycta'],
    );

    // Save with lowercase wire key restores real mixed-case disk filename & moves rebase relative .md paths
    const homeDoc = store.byKey.get('pages/index');
    const saveRes = await store.save({
      key: 'pages/index',
      newKey: 'pages/guide/moved',
      baseHash: homeDoc.baseHash,
      metadata: { title: 'Moved Home', status: 'publish', order: 0 },
      postContent:
        '<!-- wp:block {"ref":"gutendocs-doc:patterns/shared/mycta.md"} /-->\n\n' +
        '<!-- wp:navigation -->\n<!-- wp:navigation-link {"label":"Target","url":"gutendocs-doc:pages/target.md#top"} /-->\n<!-- /wp:navigation -->',
    });
    assert.equal(saveRes.status, 'ok', saveRes.message);
    const movedDisk = readFileSync(path.join(dir, 'docs', 'pages', 'guide', 'moved.md'), 'utf8');
    assert.match(movedDisk, /"ref":"\.\.\/\.\.\/patterns\/Shared\/MyCTA\.md"/, 'move must rebase ref and preserve mixed-case disk filename');
    assert.match(movedDisk, /"url":"\.\.\/target\.md#top"/, 'move must rebase navigation-link .md path');

    // Create a brand-new unsynced pattern directly via DocumentStore.save
    const createPat = await store.save({
      key: 'patterns/new-unsynced',
      baseHash: null,
      metadata: { title: 'New Unsynced', status: 'publish' },
      postContent: '<!-- wp:paragraph -->\n<p>Reusable starter.</p>\n<!-- /wp:paragraph -->',
      hasCustomMeta: true,
      customMeta: { wp_pattern_sync_status: 'unsynced' },
    });
    assert.equal(createPat.status, 'ok', createPat.message);
    const patDisk = readFileSync(path.join(dir, 'docs', 'patterns', 'new-unsynced.md'), 'utf8');
    assert.match(patDisk, /^wp_pattern_sync_status:\s*unsynced$/m);
    assert.match(patDisk, /Reusable starter\./);

    // Non-public patterns reject navTitle override on save
    const badPatNav = await store.save({
      key: 'patterns/new-unsynced',
      baseHash: createPat.currentHash,
      metadata: { title: 'New Unsynced', status: 'publish' },
      postContent: '<!-- wp:paragraph -->\n<p>Reusable starter.</p>\n<!-- /wp:paragraph -->',
      hasOverrides: true,
      overrides: { navTitle: 'Disallowed' },
    });
    assert.equal(badPatNav.status, 'invalid');
    assert.match(badPatNav.message, /Non-public documents do not support "navTitle"/i);
  });
});
