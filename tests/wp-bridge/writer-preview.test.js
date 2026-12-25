// SPDX-License-Identifier: BUSL-1.1
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BRIDGE_DIR = path.join(REPO_ROOT, 'src', 'wp-bridge');
const BRIDGE_ENTRY_PHP = path.join(BRIDGE_DIR, 'gutendocs-bridge.php');
const WRITER_PREVIEW_PHP = path.join(BRIDGE_DIR, 'includes', 'writer-preview.php');
const WRITER_PREVIEW_JS = path.join(BRIDGE_DIR, 'assets', 'writer-preview.js');
const PREVIEW_CLIENT_JS = path.join(REPO_ROOT, 'src', 'playground', 'writer-preview-client.js');

const WRITER_PREVIEW_JS_SOURCE = readFileSync(WRITER_PREVIEW_JS, 'utf8');
const PREVIEW_CLIENT_JS_SOURCE = readFileSync(PREVIEW_CLIENT_JS, 'utf8');

const PHP_STUBS = `
  define('ABSPATH', '/tmp/');
  define('GUTENDOCS_BRIDGE_TESTING', true);
  $GLOBALS['__mode'] = 'edit';
  $GLOBALS['__logged_in'] = true;
  $GLOBALS['__origin'] = 'http://dev-1:4321';
  $GLOBALS['__posts'] = array();
  $GLOBALS['__meta'] = array();
  $GLOBALS['__options'] = array();
  $GLOBALS['__caps'] = array();
  $GLOBALS['__active_map'] = array();
  $GLOBALS['__actions'] = array();
  $GLOBALS['__filters'] = array();
  $GLOBALS['__redirects'] = array();
  $GLOBALS['__dies'] = array();
  $GLOBALS['__enqueued'] = array();
  $GLOBALS['__localized'] = array();
  $GLOBALS['__queried'] = null;
  $GLOBALS['__is_singular'] = false;
  $GLOBALS['__is_front_page'] = false;
  $GLOBALS['__is_admin'] = false;
  $GLOBALS['__is_feed'] = false;
  $GLOBALS['__is_preview'] = false;
  $GLOBALS['__doing_ajax'] = false;

  class WP_Post {
    public $ID;
    public $post_type;
    public $post_status;
    public $post_title;
    public function __construct($id, $type = 'page', $status = 'publish', $title = 'Doc') {
      $this->ID = $id;
      $this->post_type = $type;
      $this->post_status = $status;
      $this->post_title = $title;
    }
  }
  class WP_REST_Response {
    private $data;
    public function __construct($data) { $this->data = $data; }
    public function get_data() { return $this->data; }
    public function set_data($data) { $this->data = $data; }
  }
  function add_action($tag, $cb, $prio = 10, $args = 1) {
    $GLOBALS['__actions'][] = array('tag' => $tag, 'cb' => $cb, 'prio' => $prio);
  }
  function add_filter($tag, $cb, $prio = 10, $args = 1) {
    $GLOBALS['__filters'][] = array('tag' => $tag, 'cb' => $cb, 'prio' => $prio);
  }
  function gutendocs_bridge_mode() { return $GLOBALS['__mode']; }
  function gutendocs_bridge_config() {
    return array(
      'contentTypes' => array(
        array('folder' => 'pages', 'type' => 'page'),
        array('folder' => 'posts', 'type' => 'post'),
        array('folder' => 'guides', 'type' => 'guide'),
      ),
    );
  }
  function gutendocs_managed_post_types() { return array('page', 'post', 'guide'); }
  function gutendocs_get_forwarded_origin() { return $GLOBALS['__origin']; }
  function gutendocs_bridge_url($rel = '') { return $GLOBALS['__origin'] . '/wp-content/mu-plugins/gutendocs-bridge/' . ltrim($rel, '/'); }
  function gutendocs_is_post_tombstoned($id) { return !empty($GLOBALS['__meta'][(int)$id]['_gutendocs_deleted']); }
  function gutendocs_active_key_to_id_map() { return $GLOBALS['__active_map']; }
  function get_post($id = null) {
    if ($id === null) return $GLOBALS['__queried'];
    return $GLOBALS['__posts'][(int)$id] ?? null;
  }
  function get_post_meta($id, $key, $single = true) { return $GLOBALS['__meta'][(int)$id][$key] ?? ''; }
  function get_option($key, $default = false) { return $GLOBALS['__options'][$key] ?? $default; }
  function is_user_logged_in() { return !empty($GLOBALS['__logged_in']); }
  function is_admin() { return !empty($GLOBALS['__is_admin']); }
  function is_feed() { return !empty($GLOBALS['__is_feed']); }
  function wp_doing_ajax() { return !empty($GLOBALS['__doing_ajax']); }
  function is_singular($types = array()) { return !empty($GLOBALS['__is_singular']); }
  function is_front_page() { return !empty($GLOBALS['__is_front_page']); }
  function is_home() { return false; }
  function is_preview() { return !empty($GLOBALS['__is_preview']); }
  function get_queried_object() { return $GLOBALS['__queried']; }
  function get_queried_object_id() { return $GLOBALS['__queried'] ? $GLOBALS['__queried']->ID : 0; }
  function current_user_can($cap, $id = 0) { return !empty($GLOBALS['__caps'][$cap . ':' . (int)$id]); }
  function admin_url($p) { return $GLOBALS['__origin'] . '/wp-admin/' . ltrim($p, '/'); }
  function get_edit_post_link($id, $ctx = 'display') { return admin_url('post.php?post=' . (int)$id . '&action=edit'); }
  function wp_parse_url($url, $comp = -1) { return parse_url($url, $comp); }
  function wp_unslash($s) { return $s; }
  function esc_url($s) { return $s; }
  function esc_attr($s) { return htmlspecialchars((string)$s, ENT_QUOTES, 'UTF-8'); }
  function esc_html($s) { return htmlspecialchars((string)$s, ENT_QUOTES, 'UTF-8'); }
  function wp_safe_redirect($url, $status = 302) { $GLOBALS['__redirects'][] = array('url' => $url, 'status' => $status); }
  function wp_die($msg, $title = '', $args = array()) { $GLOBALS['__dies'][] = array('msg' => $msg, 'title' => $title, 'args' => $args); }
  function wp_enqueue_script($handle, $src, $deps = array(), $ver = false, $in_footer = false) {
    $GLOBALS['__enqueued'][$handle] = array('src' => $src, 'deps' => $deps, 'in_footer' => $in_footer);
  }
  function wp_localize_script($handle, $obj, $data) { $GLOBALS['__localized'][$obj] = $data; }
`;

function createEventHub() {
  const capture = new Map();
  const bubble = new Map();
  return {
    addEventListener(type, fn, useCapture = false) {
      const map = useCapture ? capture : bubble;
      const list = map.get(type) ?? [];
      list.push(fn);
      map.set(type, list);
    },
    removeEventListener(type, fn, useCapture = false) {
      const map = useCapture ? capture : bubble;
      const list = map.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(rawEvent) {
      const event = typeof rawEvent === 'string' ? { type: rawEvent } : { ...rawEvent };
      let stopped = false;
      let immediate = false;
      let prevented = false;
      event.preventDefault = () => { prevented = true; };
      event.stopPropagation = () => { stopped = true; };
      event.stopImmediatePropagation = () => { stopped = true; immediate = true; };
      event.getOutcome = () => ({ stopped, immediate, prevented });

      for (const fn of [...(capture.get(event.type) ?? [])]) {
        fn(event);
        if (immediate) return event;
      }
      if (stopped) return event;
      for (const fn of [...(bubble.get(event.type) ?? [])]) {
        fn(event);
        if (immediate) return event;
      }
      return event;
    },
  };
}

function matchesSingleCompoundSelector(el, compound) {
  if (!el || !el.tagName) return false;
  let rest = compound.trim();
  if (!rest) return false;

  const tagMatch = /^[a-z][a-z0-9-]*/i.exec(rest);
  if (tagMatch) {
    if (String(el.tagName).toUpperCase() !== tagMatch[0].toUpperCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }

  while (rest.length > 0) {
    if (rest.startsWith('.')) {
      const clsMatch = /^\.([a-zA-Z0-9_-]+)/.exec(rest);
      if (!clsMatch) return false;
      if (!el.classList?.contains(clsMatch[1])) return false;
      rest = rest.slice(clsMatch[0].length);
    } else if (rest.startsWith('[')) {
      const attrMatch = /^\[([a-zA-Z0-9_-]+)(?:(\^?=)"([^"]*)")?\]/.exec(rest);
      if (!attrMatch) return false;
      const actual = el.getAttribute?.(attrMatch[1]);
      if (attrMatch[2] === undefined) {
        if (actual === null || actual === undefined) return false;
      } else if (attrMatch[2] === '=') {
        if (actual !== attrMatch[3]) return false;
      } else if (attrMatch[2] === '^=') {
        if (typeof actual !== 'string' || !actual.startsWith(attrMatch[3])) return false;
      }
      rest = rest.slice(attrMatch[0].length);
    } else {
      return false;
    }
  }
  return true;
}

function makeFakeElement({ tag = 'A', target = '', href = '', classes = [], role = '', attrs = {}, parent = null } = {}) {
  const attrMap = new Map(Object.entries(attrs));
  if (target) attrMap.set('target', target);
  if (href) attrMap.set('href', href);
  if (role) attrMap.set('role', role);
  const el = {
    tagName: String(tag).toUpperCase(),
    href,
    parentNode: parent,
    classList: { contains: (c) => classes.includes(c) },
    getAttribute: (name) => (attrMap.has(name) ? attrMap.get(name) : null),
    closest(selectorList) {
      const selectors = String(selectorList).split(',').map((s) => s.trim()).filter(Boolean);
      let cursor = el;
      while (cursor) {
        if (selectors.some((sel) => matchesSingleCompoundSelector(cursor, sel))) {
          return cursor;
        }
        cursor = cursor.parentNode || null;
      }
      return null;
    },
  };
  return el;
}

function renderVNodeText(node, acc = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return acc;
  if (typeof node === 'string' || typeof node === 'number') {
    acc.push(String(node));
    return acc;
  }
  if (Array.isArray(node)) {
    for (const child of node) renderVNodeText(child, acc);
    return acc;
  }
  if (typeof node === 'object') {
    for (const child of node.children || []) renderVNodeText(child, acc);
  }
  return acc;
}

function findVNode(node, predicate) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findVNode(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (predicate(node)) return node;
  for (const child of node.children || []) {
    const hit = findVNode(child, predicate);
    if (hit) return hit;
  }
  return null;
}

function createEditorHarness({
  key = 'pages/index',
  sourceGeneration = 'g1',
  postId = 101,
  postType = 'page',
  retired = false,
  previewEnabled = undefined,
  withSyncSources = true,
  isDirty = false,
  syncDirty = false,
  nonTransientEdits = {},
  pendingMove = false,
  isSaving = false,
  isAutosaving = false,
  saveFailed = false,
  permalink = 'http://127.0.0.1:4321/edited-unsaved-slug/',
  openImpl = null,
  fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ state: 'idle', stage: null, scope: 'published', revision: null, url: null, error: null }),
  }),
} = {}) {
  const origin = 'http://127.0.0.1:4321';
  const notices = [];
  const subscribers = new Set();
  const openedUrls = [];
  const commandLoaders = [];
  const staticCommands = [];
  const registeredPlugins = new Map();
  const timers = new Map();
  let nextTimer = 1;
  let focusCount = 0;
  let saveCalls = 0;
  let autosaveCalls = 0;
  let renderTicks = 0;
  let effectMounted = false;
  let stateVal = 0;

  const stateObj = {
    key,
    sourceGeneration,
    postId,
    postType,
    retired,
    isDirty,
    syncDirty,
    nonTransientEdits,
    pendingMove,
    isSaving,
    isAutosaving,
    saveFailed,
    permalink,
    previewLink: `${origin}/?page_id=${postId}&preview=true`,
    postLink: `${origin}/old-link/`,
  };

  const doc = {
    ...createEventHub(),
    visibilityState: 'visible',
    readyState: 'complete',
  };

  const win = {
    ...createEventHub(),
    location: { origin, href: `${origin}/wp-admin/post.php?post=${postId}&action=edit` },
    document: doc,
    focus() {
      focusCount += 1;
    },
    open(url, target) {
      openedUrls.push({ url, target });
      if (openImpl) return openImpl(url, target);
      return {
        closed: false,
        focus() {},
        postMessage() {},
      };
    },
    fetch: fetchImpl,
    setTimeout(fn, ms) {
      const id = nextTimer++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    ...(withSyncSources ? {
      gutendocsEditorSync: {
        getState: () => ({
          postId: stateObj.postId,
          postType: stateObj.postType,
          key: stateObj.key,
          sourceGeneration: stateObj.sourceGeneration,
          retired: stateObj.retired,
          isDirty: stateObj.syncDirty,
          isSaving: stateObj.isSaving && !stateObj.isAutosaving,
        }),
      },
    } : {}),
    gutendocsRenameImpactBridge: {
      hasPendingMove: () => stateObj.pendingMove,
    },
  };

  const wp = {
    plugins: {
      registerPlugin(name, def) {
        registeredPlugins.set(name, def);
      },
    },
    element: {
      Fragment: 'Fragment',
      createElement(type, props, ...children) {
        return { type, props: props || {}, children };
      },
      useState(init) {
        if (stateVal === 0 && init !== undefined) stateVal = init;
        return [stateVal, (updater) => {
          stateVal = typeof updater === 'function' ? updater(stateVal) : updater;
          renderTicks += 1;
        }];
      },
      useEffect(fn) {
        if (!effectMounted && typeof fn === 'function') {
          effectMounted = true;
          fn();
        }
      },
    },
    components: {
      Button: 'Button',
      Modal: 'Modal',
    },
    editor: {
      PluginDocumentSettingPanel: 'PluginDocumentSettingPanel',
    },
    data: {
      select(name) {
        if (name === 'core/editor') {
          return {
            getCurrentPost: () => ({
              id: stateObj.postId,
              type: stateObj.postType,
              link: stateObj.postLink,
              ...(withSyncSources ? {
                gutendocs: { key: stateObj.key, sourceGeneration: stateObj.sourceGeneration, retired: stateObj.retired },
              } : {}),
            }),
            isEditedPostDirty: () => stateObj.isDirty,
            isSavingPost: () => stateObj.isSaving,
            isAutosavingPost: () => stateObj.isAutosaving,
            didPostSaveRequestFail: () => stateObj.saveFailed,
            getPermalink: () => stateObj.permalink,
            getEditedPostPreviewLink: () => stateObj.previewLink,
          };
        }
        if (name === 'core') {
          return {
            getEntityRecordNonTransientEdits: () => stateObj.nonTransientEdits,
            hasEditsForEntityRecord: () => Object.keys(stateObj.nonTransientEdits).length > 0,
          };
        }
        if (name === 'core/notices') {
          return { getNotices: () => notices };
        }
        if (name === 'core/commands') {
          return {
            getCommandLoaders: () => commandLoaders,
            getCommands: () => staticCommands,
          };
        }
        return {};
      },
      dispatch(name) {
        if (name === 'core/editor') {
          return {
            savePost() { saveCalls += 1; },
            autosave() { autosaveCalls += 1; },
          };
        }
        if (name === 'core/notices') {
          return {
            createNotice(status, content, opts = {}) {
              const idx = notices.findIndex((n) => n.id === opts.id);
              const rec = { status, content, ...opts };
              if (idx >= 0) notices[idx] = rec;
              else notices.push(rec);
            },
            createWarningNotice(content, opts = {}) {
              this.createNotice('warning', content, opts);
            },
            createErrorNotice(content, opts = {}) {
              this.createNotice('error', content, opts);
            },
            removeNotice(id) {
              for (let i = notices.length - 1; i >= 0; i -= 1) {
                if (notices[i].id === id) notices.splice(i, 1);
              }
            },
          };
        }
        if (name === 'core/commands') {
          return {
            registerCommandLoader(loader) {
              const idx = commandLoaders.findIndex((l) => l.name === loader.name);
              if (idx >= 0) commandLoaders[idx] = loader;
              else commandLoaders.push(loader);
            },
            registerCommand(cmd) {
              const idx = staticCommands.findIndex((c) => c.name === cmd.name);
              if (idx >= 0) staticCommands[idx] = cmd;
              else staticCommands.push(cmd);
            },
          };
        }
        return {};
      },
      subscribe(fn) {
        subscribers.add(fn);
        return () => subscribers.delete(fn);
      },
    },
  };

  const ctx = vm.createContext({
    window: win,
    document: doc,
    wp,
    gutendocsWriterPreviewState: {
      postId,
      postType,
      key,
      sourceGeneration,
      retired,
      ...(previewEnabled !== undefined ? { previewEnabled } : {}),
      previewBasePath: '/_gutendocs/preview',
      pollIntervalMs: 1000,
      listUrl: '/wp-admin/edit.php?post_type=page',
    },
    URL,
    Set,
    Date,
    Object,
    Array,
    String,
    Number,
    Boolean,
    JSON,
    encodeURIComponent,
    decodeURIComponent,
  });

  vm.runInContext(WRITER_PREVIEW_JS_SOURCE, ctx, { filename: WRITER_PREVIEW_JS });

  function renderPlugin() {
    const def = registeredPlugins.get('gutendocs-writer-preview');
    assert.ok(def && typeof def.render === 'function', 'Expected gutendocs-writer-preview plugin to be registered');
    return def.render();
  }

  return {
    origin,
    win,
    doc,
    stateObj,
    notices,
    openedUrls,
    commandLoaders,
    staticCommands,
    getFocusCount: () => focusCount,
    getSaveCalls: () => saveCalls,
    getAutosaveCalls: () => autosaveCalls,
    getRenderTicks: () => renderTicks,
    getTimerCount: () => timers.size,
    renderPlugin,
    renderPluginText: () => renderVNodeText(renderPlugin()).join(' '),
    notify() {
      for (const fn of [...subscribers]) fn();
    },
    api: win.gutendocsWriterPreview,
  };
}

test('includes/writer-preview.php passes php -l, declares GPL-2.0-or-later, and registers zero hooks in build mode', () => {
  const lint = execFileSync('php', ['-l', WRITER_PREVIEW_PHP], { encoding: 'utf8' });
  assert.match(lint, /No syntax errors detected/);
  assert.match(readFileSync(WRITER_PREVIEW_PHP, 'utf8'), /GPL-2\.0-or-later/);

  const php = `
    ${PHP_STUBS}
    require_once ${JSON.stringify(WRITER_PREVIEW_PHP)};
    $GLOBALS['__mode'] = 'build';
    gutendocs_register_writer_preview_hooks();
    gutendocs_register_writer_preview_rest_filters();
    $buildCount = count($GLOBALS['__actions']) + count($GLOBALS['__filters']);

    $GLOBALS['__mode'] = 'edit';
    gutendocs_register_writer_preview_hooks();
    gutendocs_register_writer_preview_rest_filters();
    echo json_encode(array(
      'buildCount' => $buildCount,
      'actions' => $GLOBALS['__actions'],
      'filters' => $GLOBALS['__filters'],
    ));
  `;
  const parsed = JSON.parse(execFileSync('php', ['-r', php], { encoding: 'utf8' }));
  assert.equal(parsed.buildCount, 0);
  const actionTags = parsed.actions.map((a) => a.tag);
  const filterTags = parsed.filters.map((f) => f.tag);
  assert.ok(actionTags.includes('template_redirect'));
  assert.ok(actionTags.includes('admin_post_gutendocs_return_to_editor'));
  assert.ok(actionTags.includes('enqueue_block_editor_assets'));
  assert.ok(filterTags.includes('preview_post_link'));
  assert.ok(filterTags.includes('page_row_actions'));
  assert.ok(filterTags.includes('post_row_actions'));
  for (const pt of ['page', 'post', 'guide']) {
    const restHook = parsed.filters.find((f) => f.tag === `rest_prepare_${pt}`);
    assert.ok(restHook, `Missing rest_prepare_${pt}`);
    assert.equal(restHook.prio, 30, `rest_prepare_${pt} must run after sync metadata priority 20`);
  }
});

test('PHP REST links, row actions, template_redirect callback, admin_post callback, and asset enqueue', () => {
  const php = `
    ${PHP_STUBS}
    require_once ${JSON.stringify(WRITER_PREVIEW_PHP)};
    $_SERVER['HTTP_X_GUTENDOCS_WRITER_PREVIEW'] = '1';

    $GLOBALS['__posts'][101] = new WP_Post(101, 'page', 'publish', 'Home');
    $GLOBALS['__meta'][101] = array('_gutendocs_key' => 'pages/index', '_gutendocs_source_generation' => 'g3');
    $GLOBALS['__posts'][102] = new WP_Post(102, 'page', 'draft', 'WIP');
    $GLOBALS['__meta'][102] = array('_gutendocs_key' => 'pages/wip', '_gutendocs_source_generation' => 'g4');
    $GLOBALS['__posts'][103] = new WP_Post(103, 'page', 'gutendocs_retired', 'Gone');
    $GLOBALS['__meta'][103] = array('_gutendocs_key' => 'pages/gone', '_gutendocs_source_generation' => 'g1', '_gutendocs_deleted' => '1');
    $GLOBALS['__posts'][104] = new WP_Post(104, 'attachment', 'inherit', 'Img');
    $GLOBALS['__posts'][105] = new WP_Post(105, 'page', 'auto-draft', 'New');
    $GLOBALS['__posts'][106] = new WP_Post(106, 'guide', 'publish', 'Guide');
    $GLOBALS['__meta'][106] = array('_gutendocs_key' => 'guides/setup', '_gutendocs_source_generation' => 'g7');
    $GLOBALS['__posts'][107] = new WP_Post(107, 'page', 'gutendocs_retired', 'TombActive');
    $GLOBALS['__meta'][107] = array('_gutendocs_key' => 'pages/tomb-active', '_gutendocs_source_generation' => 'g1', '_gutendocs_deleted' => '1');
    $GLOBALS['__active_map'] = array('pages/index' => 101, 'pages/wip' => 102, 'guides/setup' => 106, 'pages/tomb-active' => 107);
    $GLOBALS['__options']['page_on_front'] = 101;
    $GLOBALS['__caps']['edit_post:101'] = true;
    $GLOBALS['__caps']['edit_post:105'] = true;
    $GLOBALS['__caps']['edit_post:106'] = true;

    // 1. rest_prepare link rewrite in edit vs build mode
    $respOk = gutendocs_rest_filter_preview_link(new WP_REST_Response(array(
      'link' => 'http://127.0.0.1:4321/',
      'permalink_template' => 'http://127.0.0.1:4321/%pagename%/',
      'gutendocs' => array('key' => 'pages/index', 'sourceGeneration' => 'g9', 'retired' => false),
    )), $GLOBALS['__posts'][101]);

    $respRetired = gutendocs_rest_filter_preview_link(new WP_REST_Response(array(
      'link' => 'http://127.0.0.1:4321/gone/',
      'gutendocs' => array('key' => 'pages/gone', 'sourceGeneration' => 'g1', 'retired' => true),
    )), $GLOBALS['__posts'][103]);

    $respUnmanaged = gutendocs_rest_filter_preview_link(new WP_REST_Response(array(
      'link' => 'http://127.0.0.1:4321/img/',
    )), $GLOBALS['__posts'][104]);

    $GLOBALS['__mode'] = 'build';
    $respBuild = gutendocs_rest_filter_preview_link(new WP_REST_Response(array(
      'link' => 'http://127.0.0.1:4321/canonical/',
      'gutendocs' => array('key' => 'pages/index', 'sourceGeneration' => 'g9', 'retired' => false),
    )), $GLOBALS['__posts'][101]);
    $GLOBALS['__mode'] = 'edit';

    // 2. preview_post_link and row actions
    $previewLink = gutendocs_filter_preview_post_link('http://127.0.0.1:4321/?preview=true', $GLOBALS['__posts'][102]);
    $rowPub = gutendocs_filter_row_actions_view_link(array('view' => '<a>View</a>'), $GLOBALS['__posts'][101]);
    $rowDraft = gutendocs_filter_row_actions_view_link(array(), $GLOBALS['__posts'][102]);

    // 3. Invoke real template_redirect callback across GET, HEAD, front page, exclusions, unresolved, tombstone
    $tr = array();
    $GLOBALS['__redirects'] = array(); $GLOBALS['__dies'] = array();
    $_SERVER['REQUEST_METHOD'] = 'GET';
    $_SERVER['REQUEST_URI'] = '/guides/setup/';
    $GLOBALS['__is_singular'] = true;
    $GLOBALS['__queried'] = $GLOBALS['__posts'][106];
    gutendocs_intercept_managed_frontend_preview();
    $tr['getSingular'] = $GLOBALS['__redirects'];

    $GLOBALS['__redirects'] = array(); $GLOBALS['__dies'] = array();
    $_SERVER['REQUEST_METHOD'] = 'HEAD';
    gutendocs_intercept_managed_frontend_preview();
    $tr['headSingular'] = $GLOBALS['__redirects'];

    $GLOBALS['__redirects'] = array(); $GLOBALS['__dies'] = array();
    $_SERVER['REQUEST_METHOD'] = 'GET';
    $_SERVER['REQUEST_URI'] = '/';
    $GLOBALS['__is_singular'] = false;
    $GLOBALS['__is_front_page'] = true;
    $GLOBALS['__queried'] = null;
    gutendocs_intercept_managed_frontend_preview();
    $tr['frontPage'] = $GLOBALS['__redirects'];
    $GLOBALS['__is_front_page'] = false;

    $GLOBALS['__redirects'] = array(); $GLOBALS['__dies'] = array();
    $GLOBALS['__is_singular'] = true;
    $GLOBALS['__queried'] = $GLOBALS['__posts'][106];
    $GLOBALS['__is_admin'] = true; $_SERVER['REQUEST_URI'] = '/guides/setup/';
    gutendocs_intercept_managed_frontend_preview(); $GLOBALS['__is_admin'] = false;
    $GLOBALS['__is_feed'] = true;
    gutendocs_intercept_managed_frontend_preview(); $GLOBALS['__is_feed'] = false;
    $GLOBALS['__doing_ajax'] = true;
    gutendocs_intercept_managed_frontend_preview(); $GLOBALS['__doing_ajax'] = false;
    $_GET['gutendocs_health'] = '1';
    gutendocs_intercept_managed_frontend_preview(); unset($_GET['gutendocs_health']);
    $_SERVER['REQUEST_URI'] = '/wp-json/wp/v2/pages';
    gutendocs_intercept_managed_frontend_preview();
    $tr['exclusions'] = array('redirects' => $GLOBALS['__redirects'], 'dies' => $GLOBALS['__dies']);

    $GLOBALS['__redirects'] = array(); $GLOBALS['__dies'] = array();
    $_SERVER['REQUEST_URI'] = '/?page_id=105';
    $GLOBALS['__queried'] = $GLOBALS['__posts'][105];
    gutendocs_intercept_managed_frontend_preview();
    $tr['unsaved'] = $GLOBALS['__dies'];

    $GLOBALS['__redirects'] = array(); $GLOBALS['__dies'] = array();
    $_SERVER['REQUEST_URI'] = '/gone/';
    $GLOBALS['__queried'] = $GLOBALS['__posts'][103];
    gutendocs_intercept_managed_frontend_preview();
    $tr['tombstone'] = $GLOBALS['__dies'];

    // 4. Invoke real admin_post_gutendocs_return_to_editor callback (ignores $_GET['redirect_to'])
    $ap = array();
    $GLOBALS['__redirects'] = array(); $GLOBALS['__dies'] = array();
    $_GET = array('key' => 'guides/setup', 'sourceGeneration' => 'g7', 'redirect_to' => 'https://evil.example/phish');
    gutendocs_handle_return_to_editor();
    $ap['ok'] = $GLOBALS['__redirects'];

    $GLOBALS['__redirects'] = array(); $GLOBALS['__dies'] = array();
    $_GET = array('key' => '../bad', 'sourceGeneration' => 'g7', 'redirect_to' => 'https://evil.example/phish');
    gutendocs_handle_return_to_editor();
    $ap['invalid'] = $GLOBALS['__redirects'];

    $GLOBALS['__redirects'] = array(); $GLOBALS['__dies'] = array();
    $_GET = array();
    gutendocs_handle_return_to_editor();
    $ap['missing'] = $GLOBALS['__redirects'];

    $GLOBALS['__redirects'] = array(); $GLOBALS['__dies'] = array();
    $_GET = array('key' => 'guides/setup', 'sourceGeneration' => 'g7');
    $GLOBALS['__logged_in'] = false;
    gutendocs_handle_return_to_editor();
    $ap['anon'] = $GLOBALS['__dies'];
    $GLOBALS['__logged_in'] = true;

    $GLOBALS['__redirects'] = array(); $GLOBALS['__dies'] = array();
    $GLOBALS['__mode'] = 'build';
    gutendocs_handle_return_to_editor();
    $ap['build'] = $GLOBALS['__dies'];
    $GLOBALS['__mode'] = 'edit';

    // Helper checks for generation mismatch, missing cap, tombstone
    $retBadGen = gutendocs_resolve_return_to_editor_target('guides/setup', 'g2');
    $retNoCap = gutendocs_resolve_return_to_editor_target('pages/wip', 'g4');
    $retTomb = gutendocs_resolve_return_to_editor_target('pages/gone', 'g1');
    $retTombActive = gutendocs_resolve_return_to_editor_target('pages/tomb-active', 'g1');

    // 5. Enqueue skips unmanaged post types and build mode; enqueues on managed edit screen
    $GLOBALS['__queried'] = $GLOBALS['__posts'][104];
    gutendocs_enqueue_writer_preview_assets();
    $enqUnmanaged = $GLOBALS['__enqueued'];

    $GLOBALS['__queried'] = $GLOBALS['__posts'][101];
    $GLOBALS['__mode'] = 'build';
    gutendocs_enqueue_writer_preview_assets();
    $enqBuild = $GLOBALS['__enqueued'];

    $GLOBALS['__mode'] = 'edit';
    gutendocs_enqueue_writer_preview_assets();

    // 5b. Capability disabled (header absent and '0'): zero redirects/rewrites, localized previewEnabled false
    $disabledChecks = array();
    foreach (array('absent', 'zero') as $case) {
      if ($case === 'absent') {
        unset($_SERVER['HTTP_X_GUTENDOCS_WRITER_PREVIEW']);
      } else {
        $_SERVER['HTTP_X_GUTENDOCS_WRITER_PREVIEW'] = '0';
      }
      $GLOBALS['__redirects'] = array();
      $GLOBALS['__dies'] = array();
      $GLOBALS['__localized'] = array();
      $_SERVER['REQUEST_METHOD'] = 'GET';
      $_SERVER['REQUEST_URI'] = '/guides/setup/';
      $GLOBALS['__is_singular'] = true;
      $GLOBALS['__queried'] = $GLOBALS['__posts'][106];
      gutendocs_intercept_managed_frontend_preview();
      $GLOBALS['__queried'] = $GLOBALS['__posts'][101];
      gutendocs_enqueue_writer_preview_assets();
      $disabledChecks[$case] = array(
        'enabled' => gutendocs_writer_preview_gateway_enabled(),
        'restLink' => gutendocs_rest_filter_preview_link(new WP_REST_Response(array(
          'link' => 'http://127.0.0.1:4321/canonical/',
          'gutendocs' => array('key' => 'pages/index', 'sourceGeneration' => 'g9', 'retired' => false),
        )), $GLOBALS['__posts'][101])->get_data()['link'],
        'previewLink' => gutendocs_filter_preview_post_link('http://127.0.0.1:4321/?preview=true', $GLOBALS['__posts'][102]),
        'rowPub' => gutendocs_filter_row_actions_view_link(array('view' => '<a>View</a>'), $GLOBALS['__posts'][101]),
        'rowDraft' => gutendocs_filter_row_actions_view_link(array(), $GLOBALS['__posts'][102]),
        'redirects' => $GLOBALS['__redirects'],
        'dies' => $GLOBALS['__dies'],
        'previewEnabled' => $GLOBALS['__localized']['gutendocsWriterPreviewState']['previewEnabled'] ?? null,
      );
    }
    $_SERVER['HTTP_X_GUTENDOCS_WRITER_PREVIEW'] = '1';
    $GLOBALS['__localized'] = array();
    $GLOBALS['__queried'] = $GLOBALS['__posts'][101];
    gutendocs_enqueue_writer_preview_assets();

    // 6. Strict key validation parity with Node regex
    $keyCases = array(
      'pages/index',
      'guides/sub_dir/step-1',
      'a/b',
      'pages/' . str_repeat('a', 506),
      '',
      'index',
      'Pages/index',
      '/pages/index',
      'pages/index/',
      'pages//index',
      'pages/../index',
      'pages/.hidden',
      'pages/-bad',
      'pages/_bad',
      'pages/a b',
      "pages/a\nb",
      'pages/' . str_repeat('a', 507),
    );
    $keyResults = array();
    foreach ($keyCases as $kc) {
      $keyResults[$kc] = gutendocs_writer_preview_is_valid_key($kc);
    }

    echo json_encode(array(
      'respOk' => $respOk->get_data(),
      'respRetiredLink' => $respRetired->get_data()['link'],
      'respUnmanagedLink' => $respUnmanaged->get_data()['link'],
      'respBuildLink' => $respBuild->get_data()['link'],
      'previewLink' => $previewLink,
      'rowPub' => $rowPub['view'],
      'rowDraft' => $rowDraft['view'],
      'tr' => $tr,
      'ap' => $ap,
      'retBadGen' => $retBadGen,
      'retNoCap' => $retNoCap,
      'retTomb' => $retTomb,
      'retTombActive' => $retTombActive,
      'enqUnmanaged' => $enqUnmanaged,
      'enqBuild' => $enqBuild,
      'enqueued' => $GLOBALS['__enqueued'],
      'localized' => $GLOBALS['__localized'],
      'disabledChecks' => $disabledChecks,
      'keyResults' => $keyResults,
    ));
  `;

  const out = JSON.parse(execFileSync('php', ['-r', php], { encoding: 'utf8' }));
  assert.equal(out.respOk.link, 'http://dev-1:4321/_gutendocs/preview/view?key=pages%2Findex&sourceGeneration=g9');
  assert.equal(out.respOk.permalink_template, 'http://127.0.0.1:4321/%pagename%/');
  assert.equal(out.respRetiredLink, 'http://127.0.0.1:4321/gone/');
  assert.equal(out.respUnmanagedLink, 'http://127.0.0.1:4321/img/');
  assert.equal(out.respBuildLink, 'http://127.0.0.1:4321/canonical/');
  assert.equal(out.previewLink, 'http://dev-1:4321/_gutendocs/preview/view?key=pages%2Fwip&sourceGeneration=g4');
  assert.match(out.rowPub, /target="_blank".*data-gutendocs-preview-key="pages\/index".*data-gutendocs-preview-generation="g3".*>View</);
  assert.match(out.rowDraft, /data-gutendocs-preview-key="pages\/wip".*>Preview</);

  assert.equal(out.tr.getSingular[0]?.status, 302);
  assert.equal(out.tr.getSingular[0]?.url, 'http://dev-1:4321/_gutendocs/preview/view?key=guides%2Fsetup&sourceGeneration=g7');
  assert.equal(out.tr.headSingular[0]?.status, 302);
  assert.equal(out.tr.frontPage[0]?.url, 'http://dev-1:4321/_gutendocs/preview/view?key=pages%2Findex&sourceGeneration=g3');
  assert.deepEqual(out.tr.exclusions, { redirects: [], dies: [] });
  assert.equal(out.tr.unsaved[0]?.args?.response, 404);
  assert.match(out.tr.unsaved[0]?.msg, /post\.php\?post=105/);
  assert.match(out.tr.unsaved[0]?.msg, /edit\.php\?post_type=page/);
  assert.equal(out.tr.tombstone[0]?.args?.response, 404);
  assert.match(out.tr.tombstone[0]?.msg, /edit\.php\?post_type=page/);
  assert.doesNotMatch(out.tr.tombstone[0]?.msg, /post\.php\?/);

  assert.equal(out.ap.ok[0]?.status, 302);
  assert.equal(out.ap.ok[0]?.url, 'http://dev-1:4321/wp-admin/post.php?post=106&action=edit');
  assert.equal(out.ap.invalid[0]?.url, 'http://dev-1:4321/wp-admin/edit.php?post_type=page');
  assert.equal(out.ap.missing[0]?.url, 'http://dev-1:4321/wp-admin/edit.php?post_type=page');
  assert.equal(out.ap.anon[0]?.args?.response, 403);
  assert.equal(out.ap.build[0]?.args?.response, 403);

  assert.equal(out.retBadGen.url, 'http://dev-1:4321/wp-admin/edit.php?post_type=guide');
  assert.equal(out.retNoCap.reason, 'missing-edit-capability');
  assert.equal(out.retTomb.reason, 'not-in-active-map');
  assert.equal(out.retTombActive.reason, 'tombstoned-or-unmanaged');
  assert.deepEqual(out.enqUnmanaged, []);
  assert.deepEqual(out.enqBuild, []);
  assert.ok(out.enqueued['gutendocs-writer-preview'].deps.includes('gutendocs-editor-sync'));
  assert.equal(out.localized.gutendocsWriterPreviewState.key, 'pages/index');
  assert.equal(out.localized.gutendocsWriterPreviewState.sourceGeneration, 'g3');
  assert.equal(out.localized.gutendocsWriterPreviewState.previewEnabled, true);

  for (const label of ['absent', 'zero']) {
    const dc = out.disabledChecks[label];
    assert.equal(dc.enabled, false, `disabled(${label}): enabled`);
    assert.equal(dc.restLink, 'http://127.0.0.1:4321/canonical/', `disabled(${label}): restLink`);
    assert.equal(dc.previewLink, 'http://127.0.0.1:4321/?preview=true', `disabled(${label}): previewLink`);
    assert.deepEqual(dc.rowPub, { view: '<a>View</a>' }, `disabled(${label}): rowPub`);
    assert.deepEqual(dc.rowDraft, [], `disabled(${label}): rowDraft`);
    assert.deepEqual(dc.redirects, [], `disabled(${label}): redirects`);
    assert.deepEqual(dc.dies, [], `disabled(${label}): dies`);
    assert.equal(dc.previewEnabled, false, `disabled(${label}): localized previewEnabled`);
  }

  const secretFailPhp = `
    ${PHP_STUBS}
    function gutendocs_verify_proxy_secret() { return false; }
    function gutendocs_verify_login_secret() { return false; }
    require_once ${JSON.stringify(WRITER_PREVIEW_PHP)};
    $_SERVER['HTTP_X_GUTENDOCS_WRITER_PREVIEW'] = '1';
    echo json_encode(array('enabled' => gutendocs_writer_preview_gateway_enabled()));
  `;
  assert.equal(JSON.parse(execFileSync('php', ['-r', secretFailPhp], { encoding: 'utf8' })).enabled, false);

  const nodeKeyRe = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)+$/;
  for (const [candidate, phpValid] of Object.entries(out.keyResults)) {
    const nodeValid = candidate.length <= 512 && nodeKeyRe.test(candidate);
    assert.equal(phpValid, nodeValid, `Key validation mismatch for ${JSON.stringify(candidate)}`);
  }
});

test('assets/writer-preview.js intercepts real WP 7.2 selectors, renders plugin/modal copy, protects dirty & brand-new/retired docs, and handles save errors/autosaves', async () => {
  // 1. Capture-phase interception across nested WP 7.2 elements, button-only PostPreviewButton, portal menu, PostViewLink
  const h = createEditorHarness({ isDirty: false });
  let coreHandlerRan = 0;
  h.doc.addEventListener('click', () => { coreHandlerRan += 1; }, false);
  h.doc.addEventListener('auxclick', () => { coreHandlerRan += 1; }, false);
  h.doc.addEventListener('keydown', () => { coreHandlerRan += 1; }, false);

  const previewAnchor = makeFakeElement({ tag: 'A', target: 'wp-preview-101', href: 'http://127.0.0.1:4321/?preview=true' });
  const nestedSpan = makeFakeElement({ tag: 'SPAN', parent: previewAnchor });
  const previewBtn = makeFakeElement({ tag: 'BUTTON', classes: ['editor-post-preview'] });
  const portalLink = makeFakeElement({ tag: 'A', href: 'http://127.0.0.1:4321/_gutendocs/preview/view?key=pages%2Findex&sourceGeneration=g1' });
  const menuRoleAnchor = makeFakeElement({ tag: 'A', role: 'menuitem', target: 'wp-preview-101', href: 'http://127.0.0.1:4321/?preview=true' });
  const menuRoleDiv = makeFakeElement({ tag: 'DIV', role: 'menuitem', target: 'wp-preview-101' });
  const viewLink = makeFakeElement({ tag: 'A', href: 'http://127.0.0.1:4321/edited-unsaved-slug/' });
  const unrelatedLink = makeFakeElement({ tag: 'A', href: 'https://example.com' });

  const clickEvt = h.doc.dispatchEvent({ type: 'click', target: nestedSpan });
  assert.equal(clickEvt.getOutcome().prevented, true);
  assert.equal(clickEvt.getOutcome().stopped, true);
  assert.equal(coreHandlerRan, 0);
  assert.equal(h.openedUrls[0]?.url, '/_gutendocs/preview/view?key=pages%2Findex&sourceGeneration=g1');

  h.doc.dispatchEvent({ type: 'click', target: previewBtn });
  h.doc.dispatchEvent({ type: 'click', target: portalLink });
  h.doc.dispatchEvent({ type: 'click', target: viewLink });
  h.doc.dispatchEvent({ type: 'auxclick', button: 1, target: previewAnchor });
  h.doc.dispatchEvent({ type: 'keydown', key: 'Enter', target: previewAnchor });
  h.doc.dispatchEvent({ type: 'keydown', key: ' ', target: menuRoleAnchor });
  h.doc.dispatchEvent({ type: 'keydown', key: ' ', target: menuRoleDiv });
  h.doc.dispatchEvent({ type: 'click', ctrlKey: true, target: previewAnchor });
  h.doc.dispatchEvent({ type: 'click', metaKey: true, target: previewAnchor });
  assert.equal(coreHandlerRan, 0);
  assert.equal(h.getSaveCalls(), 0);
  assert.equal(h.getAutosaveCalls(), 0);
  assert.equal(h.openedUrls.length, 10);

  // Plain <a> without role="menuitem" does NOT intercept Space key
  const plainSpaceEvt = h.doc.dispatchEvent({ type: 'keydown', key: ' ', target: previewAnchor });
  assert.equal(plainSpaceEvt.getOutcome().prevented, false);
  assert.equal(h.openedUrls.length, 10);
  assert.equal(h.api.isInterceptableControl(unrelatedLink), null);

  // Device preview controls and canvas links are NOT intercepted
  const deviceRadio = makeFakeElement({ tag: 'BUTTON', role: 'menuitemradio' });
  const canvasWrap = makeFakeElement({ tag: 'DIV', classes: ['block-editor-block-list__layout'] });
  const canvasLink = makeFakeElement({ tag: 'A', href: h.stateObj.permalink, parent: canvasWrap });
  assert.equal(h.api.isInterceptableControl(deviceRadio), null);
  assert.equal(h.api.isInterceptableControl(canvasLink), null);

  // Command palette dynamic loader and static commands wrapped
  let origCmdCalled = 0;
  h.commandLoaders.push({
    name: 'core/editor/edit-ui',
    hook: () => ({
      commands: [
        { name: 'core/preview-link', callback: () => { origCmdCalled += 1; } },
        { name: 'core/view-link', callback: () => { origCmdCalled += 1; } },
      ],
    }),
  });
  h.staticCommands.push({ name: 'core/preview-link', callback: () => { origCmdCalled += 1; } });
  h.notify();
  h.commandLoaders[0].hook().commands[0].callback({ close() {} });
  h.staticCommands[0].callback({ close() {} });
  assert.equal(origCmdCalled, 0);

  // editor-save snackbar keeps native label and refreshes identity after rename
  h.notices.push({
    id: 'editor-save',
    status: 'success',
    content: 'Page updated.',
    type: 'snackbar',
    actions: [{ label: 'View Page', url: 'http://127.0.0.1:4321/old/' }],
  });
  h.stateObj.key = 'pages/renamed';
  h.stateObj.sourceGeneration = 'g2';
  h.notify();
  const snackAction = h.notices.find((n) => n.id === 'editor-save').actions[0];
  assert.equal(snackAction.label, 'View Page');
  assert.equal(snackAction.url, '/_gutendocs/preview/view?key=pages%2Frenamed&sourceGeneration=g2');
  snackAction.onClick({ preventDefault() {}, stopPropagation() {} });
  assert.equal(h.openedUrls[h.openedUrls.length - 1]?.url, '/_gutendocs/preview/view?key=pages%2Frenamed&sourceGeneration=g2');
  h.api.destroy();

  // 2. Brand-new unsaved page: exact guidance, never opens/auto-saves; failed save & autosave must NOT mark savedToMarkdown
  const brandNew = createEditorHarness({ key: '', sourceGeneration: '', postId: 202 });
  const newRes = brandNew.api.openPreview({ source: 'click' });
  assert.equal(newRes.opened, false);
  assert.equal(newRes.reason, 'unsaved-new');
  assert.match(brandNew.notices.find((n) => n.id === 'gutendocs-writer-preview-unsaved-notice')?.content || '', /save/i);
  assert.equal(brandNew.openedUrls.length, 0);
  assert.equal(brandNew.getSaveCalls(), 0);

  // Autosave transition must NOT falsely mark savedToMarkdown
  brandNew.stateObj.isSaving = true;
  brandNew.stateObj.isAutosaving = true;
  brandNew.notify();
  brandNew.stateObj.isSaving = false;
  brandNew.stateObj.isAutosaving = false;
  brandNew.notify();
  assert.equal(brandNew.api.getState().savedToMarkdown, false);

  // Failed save with identity must NOT falsely mark savedToMarkdown
  brandNew.stateObj.isSaving = true;
  brandNew.notify();
  brandNew.stateObj.isSaving = false;
  brandNew.stateObj.saveFailed = true;
  brandNew.notify();
  assert.equal(brandNew.api.getState().savedToMarkdown, false);

  brandNew.win.dispatchEvent({
    type: 'gutendocs:snapshot-updated',
    detail: { key: 'pages/fresh', sourceGeneration: 'g1', retired: false },
  });
  assert.equal(brandNew.api.getState().unsavedNoticeMessage, null);
  assert.equal(brandNew.api.getState().savedToMarkdown, true);
  assert.match(brandNew.renderPluginText(), /saved/i);
  brandNew.api.destroy();

  // 3. Retired document click emits error notice and never opens preview
  const retired = createEditorHarness({ retired: true });
  const retRes = retired.api.openPreview({ source: 'menu' });
  assert.equal(retRes.opened, false);
  assert.equal(retRes.reason, 'retired');
  assert.match(retired.notices.find((n) => n.id === 'gutendocs-writer-preview-unsaved-notice')?.content || '', /deleted or moved/);
  assert.equal(retired.openedUrls.length, 0);
  retired.api.destroy();

  // 4. All 5 dirty signals (incl. pending media edit) render actual .gutendocs-preview-dirty-modal copy
  for (const [label, patch] of [
    ['syncDirty', { syncDirty: true }],
    ['isEditedPostDirty', { isDirty: true }],
    ['nonTransientEdits (media)', { nonTransientEdits: { featured_media: 7 } }],
    ['pendingRenameMove', { pendingMove: true }],
    ['IME composition', {}],
  ]) {
    const d = createEditorHarness(patch);
    if (label === 'IME composition') d.doc.dispatchEvent({ type: 'compositionstart' });
    const res = d.api.openPreview({ source: 'menu' });
    assert.equal(res.reason, 'dirty-warning', label);
    const modal = findVNode(d.renderPlugin(), (n) => n.type === 'Modal' && n.props.className === 'gutendocs-preview-dirty-modal');
    assert.ok(modal, `${label}: dirty modal must render`);
    assert.match(renderVNodeText(modal).join(' '), /saved|unsaved/i, label);
    assert.equal(d.getSaveCalls(), 0, label);
    assert.equal(d.getAutosaveCalls(), 0, label);
    d.api.cancelDirtyPreview();
    assert.equal(d.openedUrls.length, 0, label);
    d.api.openPreview({ source: 'menu' });
    d.api.confirmDirtyPreview();
    assert.equal(d.openedUrls.length, 1, label);
    if (label === 'IME composition') d.doc.dispatchEvent({ type: 'compositionend' });
    d.api.destroy();
  }

  // 5. Rendered panel copy across idle, current, stale, failed (prior outdated), offline, and 401
  let statusPayload = { state: 'idle', stage: null, scope: 'published', revision: null, url: null, error: null };
  let statusHttp = 200;
  let throwNet = false;
  const uiH = createEditorHarness({
    isSaving: true,
    openImpl: () => null,
    fetchImpl: async () => {
      if (throwNet) throw new Error('offline');
      return { ok: statusHttp === 200, status: statusHttp, json: async () => statusPayload };
    },
  });
  assert.equal(uiH.api.openPreview().reason, 'saving');
  uiH.stateObj.isSaving = false;
  uiH.notify();
  await new Promise((r) => setImmediate(r));

  assert.equal(uiH.api.getState().previewStatus.state, 'idle');
  const idleText = uiH.renderPluginText();
  assert.match(idleText, /saved/i);

  statusPayload = { state: 'current', stage: null, scope: 'published', revision: 'c'.repeat(32), url: `/_gutendocs/preview/site/published/${'c'.repeat(32)}/`, error: null };
  await uiH.api.pollNow();
  assert.equal(uiH.api.getState().previewStatus.state, 'current');
  const currentPanelText = uiH.renderPluginText();
  assert.match(currentPanelText, /preview|local/i);
  assert.doesNotMatch(currentPanelText, /outdated|failed/i);

  statusPayload = { ...statusPayload, state: 'stale' };
  await uiH.api.pollNow();
  assert.equal(uiH.api.getState().previewStatus.state, 'stale');
  const stalePanelText = uiH.renderPluginText();
  assert.match(stalePanelText, /outdated|stale/i);
  assert.doesNotMatch(stalePanelText, /previewed locally/i);

  statusPayload = { ...statusPayload, state: 'failed', error: { file: 'pages/index.md', line: 8, column: 1, message: 'Broken link.', hint: 'Fix it.' } };
  await uiH.api.pollNow();
  assert.equal(uiH.api.getState().previewStatus.state, 'failed');
  const failedPanelText = uiH.renderPluginText();
  assert.match(failedPanelText, /Broken link\./);
  assert.match(failedPanelText, /outdated|failed/i);
  assert.doesNotMatch(failedPanelText, /previewed locally/i);

  throwNet = true;
  await uiH.api.pollNow();
  assert.equal(uiH.api.getState().offline, true);
  assert.match(uiH.renderPluginText(), /cannot verify|offline|reach/i);
  throwNet = false;

  const blocked = uiH.api.openPreview();
  assert.equal(blocked.popupBlocked, true);
  assert.ok(uiH.api.getState().popupBlockedUrl);

  // Popup-blocked fallback notice link inside .components-notice is NOT re-intercepted
  const noticeWrap = makeFakeElement({ tag: 'DIV', classes: ['components-notice'] });
  const noticeLink = makeFakeElement({
    tag: 'A',
    href: 'http://127.0.0.1:4321/_gutendocs/preview/view?key=pages%2Findex&sourceGeneration=g1',
    parent: noticeWrap,
  });
  const opensBeforeNoticeClick = uiH.openedUrls.length;
  assert.equal(uiH.api.isInterceptableControl(noticeLink), null);
  const noticeClickEvt = uiH.doc.dispatchEvent({ type: 'click', target: noticeLink });
  assert.equal(noticeClickEvt.getOutcome().prevented, false);
  assert.equal(uiH.openedUrls.length, opensBeforeNoticeClick);

  // Sidebar panel re-renders via wp.data.subscribe when isDirty or isSaving changes
  const textBeforeDirty = uiH.renderPluginText();
  const ticks0 = uiH.getRenderTicks();
  uiH.stateObj.isDirty = true;
  uiH.notify();
  assert.ok(uiH.getRenderTicks() > ticks0, 'Panel must re-render when isDirty changes');
  assert.equal(uiH.api.getState().isDirty, true);
  const textWhenDirty = uiH.renderPluginText();
  assert.notEqual(textWhenDirty, textBeforeDirty, 'Panel text must update when isDirty changes');
  assert.match(textWhenDirty, /unsaved|dirty/i);
  const ticks1 = uiH.getRenderTicks();
  uiH.stateObj.isSaving = true;
  uiH.notify();
  assert.ok(uiH.getRenderTicks() > ticks1, 'Panel must re-render when isSaving changes');
  assert.equal(uiH.api.getState().isSaving, true);
  const textWhenSaving = uiH.renderPluginText();
  assert.notEqual(textWhenSaving, textWhenDirty, 'Panel text must update when isSaving changes');
  assert.match(textWhenSaving, /saving/i);

  statusHttp = 401;
  await uiH.api.pollNow();
  assert.equal(uiH.api.getState().sessionExpired, true);
  assert.match(uiH.renderPluginText(), /expired/i);
  uiH.api.destroy();

  // 6. previewEnabled: false skips polling/timers and leaves click/auxclick/keydown un-intercepted
  let disabledFetches = 0;
  const disH = createEditorHarness({
    previewEnabled: false,
    fetchImpl: async () => {
      disabledFetches += 1;
      return { ok: true, status: 200, json: async () => ({ state: 'current' }) };
    },
  });
  let disBubbleHits = 0;
  disH.doc.addEventListener('click', () => { disBubbleHits += 1; }, false);
  disH.doc.addEventListener('auxclick', () => { disBubbleHits += 1; }, false);
  disH.doc.addEventListener('keydown', () => { disBubbleHits += 1; }, false);
  assert.equal(disH.api.getState().previewEnabled, false);
  assert.equal(disH.api.getState().previewUnavailable, true);
  assert.equal(disH.getTimerCount(), 0);
  assert.equal(await disH.api.pollNow(), null);
  disH.notify();
  disH.win.dispatchEvent({
    type: 'gutendocs:snapshot-updated',
    detail: { key: 'pages/index', sourceGeneration: 'g2', retired: false },
  });
  assert.equal(disabledFetches, 0);
  assert.equal(disH.getTimerCount(), 0);
  const disBtn = makeFakeElement({ tag: 'A', target: 'wp-preview-101', role: 'menuitem', href: 'http://127.0.0.1:4321/?preview=true' });
  for (const evt of [
    { type: 'click', target: disBtn },
    { type: 'auxclick', button: 1, target: disBtn },
    { type: 'keydown', key: ' ', target: disBtn },
  ]) {
    const outEvt = disH.doc.dispatchEvent(evt);
    assert.equal(outEvt.getOutcome().prevented, false, `previewEnabled=false must not intercept ${evt.type}`);
  }
  assert.equal(disBubbleHits, 3);
  assert.equal(disH.openedUrls.length, 0);
  disH.api.destroy();

  // 7. HTTP 404 on /_gutendocs/preview/status stops polling cleanly (previewUnavailable: true) and drops interception
  let notFoundFetches = 0;
  const nfH = createEditorHarness({
    fetchImpl: async () => {
      notFoundFetches += 1;
      return { ok: false, status: 404, json: async () => ({ error: 'Preview unavailable.' }) };
    },
  });
  assert.equal(nfH.api.getState().previewEnabled, true);
  assert.equal(nfH.api.getState().previewUnavailable, false);
  assert.equal(await nfH.api.pollNow(), null);
  assert.equal(notFoundFetches, 1);
  assert.equal(nfH.api.getState().previewUnavailable, true);
  assert.equal(nfH.api.getState().offline, false);
  assert.equal(nfH.getTimerCount(), 0);
  assert.equal(await nfH.api.pollNow(), null);
  assert.equal(notFoundFetches, 1);
  const nfBtn = makeFakeElement({ tag: 'A', target: 'wp-preview-101', role: 'menuitem', href: 'http://127.0.0.1:4321/?preview=true' });
  const nfClick = nfH.doc.dispatchEvent({ type: 'click', target: nfBtn });
  assert.equal(nfClick.getOutcome().prevented, false);
  assert.equal(nfH.openedUrls.length, 0);
  nfH.api.destroy();
});

test('paired VM handshake between editor and preview rejects forged/replayed messages and handles return cleanly', async () => {
  const origin = 'http://127.0.0.1:4321';
  const buildCalls = [];
  let previewWinRef = null;
  let openerBridge = null;

  const editor = createEditorHarness({
    isDirty: true,
    openImpl: () => ({
      closed: false,
      focus() {},
      postMessage(msg, targetOrigin) {
        previewWinRef.dispatchEvent({ type: 'message', origin: targetOrigin, source: openerBridge, data: msg });
      },
    }),
  });
  const editorApi = editor.api;

  const opened = editorApi.confirmDirtyPreview();
  assert.equal(opened.opened, true);
  const postedToBad = [];
  const fakeWin = { closed: false, postMessage: (m) => postedToBad.push(m) };

  // Editor ignores cross-origin and unknown-source preview-ready before consuming handshake
  editor.win.dispatchEvent({
    type: 'message',
    origin: 'http://evil.example',
    source: opened.win,
    data: { channel: 'gutendocs-preview', type: 'preview-ready', key: 'pages/index', sourceGeneration: 'g1' },
  });
  editor.win.dispatchEvent({
    type: 'message',
    origin,
    source: fakeWin,
    data: { channel: 'gutendocs-preview', type: 'preview-ready', key: 'pages/index', sourceGeneration: 'g1' },
  });
  assert.equal(postedToBad.length, 0);

  openerBridge = {
    closed: false,
    postMessage(msg, targetOrigin) {
      editor.win.dispatchEvent({ type: 'message', origin: targetOrigin, source: opened.win, data: msg });
    },
  };

  let closed = false;
  const navigations = [];
  const doc = {
    ...createEventHub(),
    readyState: 'complete',
    visibilityState: 'visible',
    currentScript: {
      getAttribute(name) {
        return {
          'data-gutendocs-preview-mode': 'view',
          'data-gutendocs-preview-key': 'pages/index',
          'data-gutendocs-preview-generation': 'g1',
        }[name] ?? null;
      },
    },
    documentElement: { style: {} },
    body: { style: {}, appendChild() {} },
    createElement: () => ({
      style: {},
      childNodes: [],
      setAttribute() {},
      getAttribute() { return null; },
      appendChild() {},
      removeChild() {},
      addEventListener() {},
      attachShadow() { return this; },
    }),
    createTextNode: (t) => ({ textContent: String(t), childNodes: [] }),
    getElementById: () => null,
    querySelector: () => null,
  };
  previewWinRef = {
    ...createEventHub(),
    location: {
      origin,
      href: `${origin}/_gutendocs/preview/view?key=pages%2Findex&sourceGeneration=g1`,
      search: '?key=pages%2Findex&sourceGeneration=g1',
      replace(url) { navigations.push(url); },
      assign(url) { navigations.push(url); },
    },
    opener: openerBridge,
    document: doc,
    fetch: async (url, opts) => {
      if (opts?.method === 'POST') buildCalls.push({ url, opts });
      return {
        ok: true,
        status: opts?.method === 'POST' ? 202 : 200,
        json: async () => ({ state: 'building', stage: 'queued', scope: 'published', revision: null, url: null, error: null }),
      };
    },
    setTimeout: () => 1,
    clearTimeout() {},
    close() { closed = true; },
  };
  vm.runInContext(
    PREVIEW_CLIENT_JS_SOURCE,
    vm.createContext({
      window: previewWinRef,
      document: doc,
      URL,
      URLSearchParams,
      Promise,
      Object,
      Array,
      String,
      Number,
      Boolean,
      Math,
      Date,
      JSON,
      Error,
      encodeURIComponent,
      decodeURIComponent,
    }),
  );
  const previewClientApi = previewWinRef.gutendocsPreviewClient;

  await new Promise((r) => setImmediate(r));
  assert.equal(buildCalls.length, 1, 'Verified preview-ready -> preview-request triggers exactly one POST P/build');

  // Replayed second preview-ready after handshake is consumed is ignored
  editor.win.dispatchEvent({
    type: 'message',
    origin,
    source: opened.win,
    data: { channel: 'gutendocs-preview', type: 'preview-ready', key: 'pages/index', sourceGeneration: 'g1' },
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(buildCalls.length, 1);

  // Editor ignores cross-origin and unknown-source preview-return
  editor.win.dispatchEvent({
    type: 'message',
    origin: 'http://evil.example',
    source: opened.win,
    data: { channel: 'gutendocs-preview', type: 'preview-return', key: 'pages/index', sourceGeneration: 'g1' },
  });
  editor.win.dispatchEvent({
    type: 'message',
    origin,
    source: fakeWin,
    data: { channel: 'gutendocs-preview', type: 'preview-return', key: 'pages/index', sourceGeneration: 'g1' },
  });
  assert.equal(editor.getFocusCount(), 0);
  assert.equal(postedToBad.length, 0);

  // Matching return focuses dirty editor without saving/navigating and closes preview
  previewClientApi.returnToEditor();
  assert.equal(editor.getFocusCount(), 1);
  assert.equal(editor.getSaveCalls(), 0);
  assert.equal(closed, true);

  // Mismatched document return triggers admin-post fallback instead of navigating opener
  editor.stateObj.key = 'pages/guide';
  editor.stateObj.sourceGeneration = 'g2';
  previewClientApi.returnToEditor();
  assert.equal(
    navigations[navigations.length - 1],
    '/wp-admin/admin-post.php?action=gutendocs_return_to_editor&key=pages%2Findex&sourceGeneration=g1',
  );
  previewClientApi.destroy();
  editorApi.destroy();
});

test('assets/writer-preview.js parses wp_localize_script() stringified booleans for previewEnabled and retired', async () => {
  for (const val of ['', '0', 0, 'false']) {
    let fetches = 0;
    const h = createEditorHarness({
      previewEnabled: val,
      fetchImpl: async () => {
        fetches += 1;
        return { ok: true, status: 200, json: async () => ({ state: 'current' }) };
      },
    });
    let bubbleHits = 0;
    h.doc.addEventListener('click', () => { bubbleHits += 1; }, false);
    h.doc.addEventListener('auxclick', () => { bubbleHits += 1; }, false);
    h.doc.addEventListener('keydown', () => { bubbleHits += 1; }, false);
    assert.equal(h.api.getState().previewEnabled, false, `previewEnabled=${JSON.stringify(val)}`);
    assert.equal(h.api.getState().previewUnavailable, true, `previewUnavailable for ${JSON.stringify(val)}`);
    assert.equal(h.getTimerCount(), 0, `timers for ${JSON.stringify(val)}`);
    assert.equal(await h.api.pollNow(), null, `pollNow for ${JSON.stringify(val)}`);
    assert.equal(fetches, 0, `fetches for ${JSON.stringify(val)}`);
    const btn = makeFakeElement({ tag: 'A', target: 'wp-preview-101', role: 'menuitem', href: 'http://127.0.0.1:4321/?preview=true' });
    for (const evt of [
      { type: 'click', target: btn },
      { type: 'auxclick', button: 1, target: btn },
      { type: 'keydown', key: ' ', target: btn },
    ]) {
      const outEvt = h.doc.dispatchEvent(evt);
      assert.equal(outEvt.getOutcome().prevented, false, `must not intercept ${evt.type} for previewEnabled=${JSON.stringify(val)}`);
    }
    assert.equal(bubbleHits, 3, `bubbleHits for ${JSON.stringify(val)}`);
    assert.equal(h.openedUrls.length, 0, `openedUrls for ${JSON.stringify(val)}`);
    h.api.destroy();
  }

  const enabledH = createEditorHarness({ previewEnabled: '1' });
  assert.equal(enabledH.api.getState().previewEnabled, true);
  assert.equal(enabledH.api.getState().previewUnavailable, false);
  assert.equal(enabledH.getTimerCount(), 1);
  enabledH.api.destroy();

  for (const val of ['', '0']) {
    const r = createEditorHarness({ retired: val, withSyncSources: false });
    assert.equal(r.api.getState().retired, false, `retired=${JSON.stringify(val)}`);
    assert.equal(r.api.getState().savedToMarkdown, true, `savedToMarkdown for retired=${JSON.stringify(val)}`);
    r.api.destroy();
  }

  const retiredTrue = createEditorHarness({ retired: '1', withSyncSources: false });
  assert.equal(retiredTrue.api.getState().retired, true);
  assert.equal(retiredTrue.api.getState().savedToMarkdown, false);
  retiredTrue.api.destroy();
});

test('gutendocs-bridge.php loads writer-preview hooks only in edit mode and not in build mode', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gd-bridge-mode-'));
  try {
    const script = `
      define('ABSPATH', '/tmp/');
      define('WPMU_PLUGIN_URL', 'http://example.test/wp-content/mu-plugins');
      define('GUTENDOCS_IPC_CONFIG_PATH', getenv('GD_TEST_CFG'));
      $GLOBALS['__actions'] = array();
      $GLOBALS['__filters'] = array();
      function add_action($tag, $cb, $prio = 10, $args = 1) { $GLOBALS['__actions'][] = array($tag, is_string($cb) ? $cb : ''); }
      function add_filter($tag, $cb, $prio = 10, $args = 1) { $GLOBALS['__filters'][] = array($tag, is_string($cb) ? $cb : ''); }
      require_once getenv('GD_TEST_ENTRY');
      echo json_encode(array(
        'writerPreviewLoaded' => function_exists('gutendocs_register_writer_preview_hooks'),
        'actions' => $GLOBALS['__actions'],
        'filters' => $GLOBALS['__filters'],
      ));
    `;
    const runMode = (mode) => {
      const cfgPath = path.join(dir, `bridge-${mode}.json`);
      writeFileSync(cfgPath, JSON.stringify({ mode }), 'utf8');
      const out = execFileSync('php', ['-r', script], {
        env: { ...process.env, GD_TEST_CFG: cfgPath, GD_TEST_ENTRY: BRIDGE_ENTRY_PHP },
        encoding: 'utf8',
      });
      return JSON.parse(out);
    };
    const buildRes = runMode('build');
    assert.equal(buildRes.writerPreviewLoaded, false, 'build mode must not load writer-preview.php');
    assert.equal(
      [...buildRes.actions, ...buildRes.filters].some(([, cb]) => String(cb).includes('writer_preview')),
      false,
      'build mode must register zero writer-preview hooks',
    );
    const editRes = runMode('edit');
    assert.equal(editRes.writerPreviewLoaded, true, 'edit mode must load writer-preview.php');
    assert.equal(
      [...editRes.actions, ...editRes.filters].some(([, cb]) => String(cb).includes('writer_preview')),
      true,
      'edit mode must register writer-preview hooks',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
