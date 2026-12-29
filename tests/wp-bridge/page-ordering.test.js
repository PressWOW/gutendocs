import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BRIDGE_DIR = path.join(REPO_ROOT, 'src', 'wp-bridge');
const ADMIN_COMMON_JS = path.join(BRIDGE_DIR, 'assets', 'admin-common.js');
const LIST_SYNC_JS = path.join(BRIDGE_DIR, 'assets', 'list-sync.js');
const PAGE_ORDERING_JS = path.join(BRIDGE_DIR, 'assets', 'page-ordering.js');
const PAGE_ORDERING_CSS = path.join(BRIDGE_DIR, 'assets', 'page-ordering.css');
const ADMIN_COMMON_SOURCE = readFileSync(ADMIN_COMMON_JS, 'utf8');
const LIST_SYNC_SOURCE = readFileSync(LIST_SYNC_JS, 'utf8');
const PAGE_ORDERING_SOURCE = readFileSync(PAGE_ORDERING_JS, 'utf8');
const PAGE_ORDERING_CSS_SOURCE = readFileSync(PAGE_ORDERING_CSS, 'utf8');

function runPhp(phpBody) {
  const bootstrap = `
    define('ABSPATH', '/tmp/');
    define('WPMU_PLUGIN_URL', 'http://127.0.0.1:4321/wp-content/mu-plugins');

    class WpDieException extends RuntimeException {}

    class WP_Post {
      public $ID;
      public $post_type;
      public $post_parent;
      public $post_title;
      public $post_name;
      public $post_status;
      public $post_content;
      public $post_date_gmt = '';
      public $menu_order;
      public function __construct($data = array()) {
        $this->ID = (int) ($data['ID'] ?? 0);
        $this->post_type = (string) ($data['post_type'] ?? 'page');
        $this->post_parent = (int) ($data['post_parent'] ?? 0);
        $this->post_title = (string) ($data['post_title'] ?? 'Page');
        $this->post_name = (string) ($data['post_name'] ?? 'page');
        $this->post_status = (string) ($data['post_status'] ?? 'publish');
        $this->post_content = (string) ($data['post_content'] ?? '');
        $this->menu_order = (int) ($data['menu_order'] ?? 0);
      }
    }

    class WP_Error {
      private $code;
      private $message;
      private $data;
      public function __construct($code = '', $message = '', $data = array()) {
        $this->code = $code;
        $this->message = $message;
        $this->data = $data;
      }
      public function get_error_code() { return $this->code; }
      public function get_error_message() { return $this->message; }
      public function get_error_data() { return $this->data; }
    }

    class WP_REST_Response {
      private $data;
      private $status;
      public function __construct($data = null, $status = 200) {
        $this->data = $data;
        $this->status = (int) $status;
      }
      public function get_data() { return $this->data; }
      public function get_status() { return $this->status; }
    }

    class WP_REST_Request {
      private $params;
      private $headers;
      private $route;
      public function __construct($params = array(), $headers = array(), $route = '/wp/v2/pages/1') {
        $this->params = $params;
        $this->headers = array_change_key_case($headers, CASE_LOWER);
        $this->route = $route;
      }
      public function offsetExists($k) { return array_key_exists($k, $this->params); }
      public function get_param($k) { return $this->params[$k] ?? null; }
      public function has_param($k) { return array_key_exists($k, $this->params); }
      public function get_header($k) { return $this->headers[strtolower($k)] ?? null; }
      public function get_route() { return $this->route; }
    }

    class WP_Query {
      public $max_num_pages = 1;
      public $found_posts = 0;
      public $post_count = 0;
      public $is_main = true;
      public $vars = array();
      public function __construct($args = array()) {
        $this->max_num_pages = (int) ($args['max_num_pages'] ?? 1);
        $this->found_posts = (int) ($args['found_posts'] ?? 0);
        $this->post_count = (int) ($args['post_count'] ?? 0);
        $this->is_main = array_key_exists('is_main', $args) ? (bool) $args['is_main'] : true;
        $this->vars = (array) ($args['vars'] ?? array());
      }
      public function is_main_query() { return $this->is_main; }
      public function set($k, $v) { $this->vars[$k] = $v; }
      public function get($k) { return $this->vars[$k] ?? null; }
    }

    // Minimal ArrayAccess support for $request['type']
    $GLOBALS['__posts'] = array();
    $GLOBALS['__meta'] = array();
    $GLOBALS['__caps'] = array();
    $GLOBALS['__default_cap'] = true;
    $GLOBALS['__hierarchical'] = array('page' => true, 'guide' => true, 'post' => false);
    $GLOBALS['__managed'] = array('pages' => 'page', 'guides' => 'guide', 'posts' => 'post');
    $GLOBALS['__digest'] = str_repeat('1', 64);
    $GLOBALS['__reconcile_calls'] = array();
    $GLOBALS['__upsert_calls'] = array();
    $GLOBALS['__apply_disk_calls'] = array();
    $GLOBALS['__refresh_calls'] = array();
    $GLOBALS['__quarantine_calls'] = array();
    $GLOBALS['__ipc_calls'] = array();
    $GLOBALS['__ipc_handler'] = null;
    $GLOBALS['__enqueued_scripts'] = array();
    $GLOBALS['__enqueued_styles'] = array();
    $GLOBALS['__localized'] = array();
    $GLOBALS['__query_vars'] = array();
    $GLOBALS['__screen'] = null;
    $GLOBALS['__ajax'] = false;
    $GLOBALS['__importing'] = false;
    $GLOBALS['__actions'] = array();
    $GLOBALS['__filters'] = array();
    $GLOBALS['__user_options'] = array();
    $GLOBALS['__taxonomies'] = array();
    $GLOBALS['__post_counts'] = array();
    $GLOBALS['__post_type_objects'] = array();
    $GLOBALS['wp_query'] = null;
    $GLOBALS['per_page'] = null;

    function gutendocs_bridge_config() { return array('mode' => 'edit', 'metadataFields' => array()); }
    function gutendocs_bridge_mode() { return 'edit'; }
    function gutendocs_bridge_url($p = '') { return 'http://127.0.0.1:4321/wp-content/mu-plugins/gutendocs-bridge/' . ltrim($p, '/'); }
    function gutendocs_managed_post_types() { return array_values($GLOBALS['__managed']); }
    function gutendocs_folder_for_post_type($pt) {
      $idx = array_search($pt, $GLOBALS['__managed'], true);
      return false === $idx ? null : $idx;
    }
    function gutendocs_can_edit_managed_type($pt) {
      if (!in_array($pt, gutendocs_managed_post_types(), true)) return null;
      return (object) array('name' => $pt);
    }
    function gutendocs_valid_document_statuses() { return array('publish', 'draft', 'pending', 'private', 'future'); }
    function gutendocs_normalize_post_status($s) { return is_string($s) && '' !== $s ? $s : 'publish'; }
    function gutendocs_is_importing() { return !empty($GLOBALS['__importing']); }
    function gutendocs_is_post_tombstoned($id) {
      $p = $GLOBALS['__posts'][(int) $id] ?? null;
      return $p instanceof WP_Post && 'gutendocs_retired' === $p->post_status;
    }
    function gutendocs_active_key_to_id_map($post_type = null) {
      $map = array();
      foreach ($GLOBALS['__posts'] as $post) {
        if ($post_type !== null && $post->post_type !== $post_type) continue;
        if (gutendocs_is_post_tombstoned($post->ID)) continue;
        $key = (string) ($GLOBALS['__meta'][$post->ID]['_gutendocs_key'] ?? '');
        if ('' !== $key) $map[$key] = (int) $post->ID;
      }
      return $map;
    }
    function gutendocs_compute_admin_list_digest($type) { return $GLOBALS['__digest']; }
    function gutendocs_reconcile_post_type_from_disk($type, $force = false) {
      $GLOBALS['__reconcile_calls'][] = array('type' => $type, 'force' => (bool) $force);
      return $GLOBALS['__reconcile_reply'] ?? array('status' => 'ok');
    }
    function gutendocs_upsert_projected_document($doc, &$key_to_id) {
      $GLOBALS['__upsert_calls'][] = $doc['key'] ?? null;
      return array('ok' => true, 'post_id' => (int) ($key_to_id[$doc['key'] ?? ''] ?? 0));
    }
    function gutendocs_apply_disk_documents($type, $doc, $ancestors = array(), $target_post_id = 0, $force = false) {
      $GLOBALS['__apply_disk_calls'][] = array('type' => $type, 'key' => $doc['key'] ?? null, 'postId' => (int) $target_post_id, 'force' => (bool) $force);
      return array('ok' => true, 'post_id' => (int) $target_post_id);
    }
    function gutendocs_refresh_single_post_from_disk($id, $force = false) {
      $GLOBALS['__refresh_calls'][] = array('id' => (int) $id, 'force' => (bool) $force);
      return array('status' => 'ok');
    }
    function gutendocs_quarantine_post($id, $reason = 'deleted') {
      $GLOBALS['__quarantine_calls'][] = array('id' => (int) $id, 'reason' => $reason);
    }
    function gutendocs_normalize_route($route) { return '/' . trim((string) $route, '/') . '/'; }
    function delete_post_meta($id, $key) { unset($GLOBALS['__meta'][(int) $id][$key]); return true; }
    function get_post_thumbnail_id($id) { return 0; }
    function set_post_thumbnail($id, $att) { return true; }
    function delete_post_thumbnail($id) { return true; }
    function kses_remove_filters() {}
    function kses_init_filters() {}
    function gutendocs_ipc_request($op, $key, $base_hash, $payload = array(), $timeout = 15000) {
      $GLOBALS['__ipc_calls'][] = array(
        'op' => $op,
        'key' => $key,
        'baseHash' => $base_hash,
        'payload' => $payload,
        'timeout' => $timeout,
      );
      if (is_callable($GLOBALS['__ipc_handler'])) {
        return ($GLOBALS['__ipc_handler'])($op, $key, $base_hash, $payload);
      }
      return array('status' => 'ok', 'changedKeys' => array());
    }

    function add_action($tag, $cb, $prio = 10) {
      $GLOBALS['__actions'][$tag][(int) $prio][] = $cb;
    }
    function add_filter($tag, $cb, $prio = 10) {
      $GLOBALS['__filters'][$tag][(int) $prio][] = $cb;
    }
    function apply_filters($tag, $value, ...$args) {
      if (empty($GLOBALS['__filters'][$tag])) return $value;
      $groups = $GLOBALS['__filters'][$tag];
      ksort($groups, SORT_NUMERIC);
      foreach ($groups as $callbacks) {
        foreach ($callbacks as $cb) {
          $value = $cb($value, ...$args);
        }
      }
      return $value;
    }
    function get_user_option($option) {
      return $GLOBALS['__user_options'][$option] ?? false;
    }
    function get_object_taxonomies($post_type, $output = 'names') {
      return $GLOBALS['__taxonomies'][$post_type] ?? array();
    }
    function wp_count_posts($type, $perm = '') {
      return (object) ($GLOBALS['__post_counts'][$type] ?? array());
    }
    function get_post_type_object($post_type) {
      if (isset($GLOBALS['__post_type_objects'][$post_type])) {
        return $GLOBALS['__post_type_objects'][$post_type];
      }
      $label = 'page' === $post_type ? 'Pages' : ('guide' === $post_type ? 'Guides' : ucfirst($post_type) . 's');
      return (object) array('name' => $post_type, 'labels' => (object) array('name' => $label));
    }
    function admin_url($path = '') {
      return 'http://127.0.0.1:4321/wp-admin/' . ltrim((string) $path, '/');
    }
    function add_query_arg($args, $url = '') {
      $parts = parse_url($url);
      parse_str($parts['query'] ?? '', $q);
      foreach ((array) $args as $k => $v) {
        if (false === $v || null === $v) unset($q[$k]);
        else $q[$k] = $v;
      }
      $prefix = '';
      if (isset($parts['scheme']) && isset($parts['host'])) {
        $prefix = $parts['scheme'] . '://' . $parts['host'] . (isset($parts['port']) ? ':' . $parts['port'] : '');
      }
      return $prefix . ($parts['path'] ?? '') . ($q ? '?' . http_build_query($q) : '');
    }
    function current_filter() { return $GLOBALS['__current_filter'] ?? ''; }
    function register_rest_route() {}
    function sanitize_key($s) { return preg_replace('/[^a-z0-9_\\-]/', '', strtolower((string) $s)); }
    function sanitize_title($s) { return preg_replace('/[^a-z0-9\\-]+/', '-', strtolower(trim((string) $s))); }
    function wp_unslash($v) { return $v; }
    function esc_html($s) { return htmlspecialchars((string) $s, ENT_QUOTES, 'UTF-8'); }
    function esc_url($s) { return (string) $s; }
    function wp_json_encode($v) { return json_encode($v); }
    function wp_doing_ajax() { return !empty($GLOBALS['__ajax']); }
    function check_ajax_referer($action, $query_arg) { return true; }
    function wp_die($msg) { throw new WpDieException(html_entity_decode((string) $msg, ENT_QUOTES, 'UTF-8')); }
    function wp_is_post_revision($id) { return false; }
    function wp_is_post_autosave($id) { return false; }
    function wp_slash($v) { return $v; }
    function wp_update_post($arr) { return (int) ($arr['ID'] ?? 0); }
    function is_post_type_hierarchical($pt) { return !empty($GLOBALS['__hierarchical'][$pt]); }
    function current_user_can($cap, $id = 0) {
      if ($cap !== 'edit_post') return true;
      if (array_key_exists((int) $id, $GLOBALS['__caps'])) return (bool) $GLOBALS['__caps'][(int) $id];
      return (bool) $GLOBALS['__default_cap'];
    }
    function get_current_screen() { return $GLOBALS['__screen']; }
    function get_query_var($k) { return $GLOBALS['__query_vars'][$k] ?? ''; }
    function get_post($id) { return $GLOBALS['__posts'][(int) $id] ?? null; }
    function get_posts($args = array()) {
      $pt = $args['post_type'] ?? null;
      $out = array();
      foreach ($GLOBALS['__posts'] as $p) {
        if ($pt && $p->post_type !== $pt) continue;
        $out[] = $p;
      }
      return $out;
    }
    function get_post_meta($id, $key, $single = false) { return $GLOBALS['__meta'][(int) $id][$key] ?? ''; }
    function update_post_meta($id, $key, $val) { $GLOBALS['__meta'][(int) $id][$key] = $val; return true; }
    function remove_query_arg($keys, $url = null) {
      $base = $url ?? ($GLOBALS['__current_url'] ?? 'http://127.0.0.1:4321/wp-admin/edit.php?post_type=page&orderby=title&order=asc&paged=2');
      $parts = parse_url($base);
      parse_str($parts['query'] ?? '', $q);
      foreach ((array) $keys as $k) unset($q[$k]);
      return ($parts['scheme'] ?? 'http') . '://' . ($parts['host'] ?? '127.0.0.1')
        . (isset($parts['port']) ? ':' . $parts['port'] : '')
        . ($parts['path'] ?? '') . ($q ? '?' . http_build_query($q) : '');
    }
    function wp_enqueue_style($handle, $src, $deps = array(), $ver = null) {
      $GLOBALS['__enqueued_styles'][] = compact('handle', 'src', 'deps', 'ver');
    }
    function wp_enqueue_script($handle, $src, $deps = array(), $ver = null, $in_footer = false) {
      $GLOBALS['__enqueued_scripts'][] = compact('handle', 'src', 'deps', 'ver', 'in_footer');
    }
    function wp_localize_script($handle, $obj, $data) {
      $GLOBALS['__localized'][$handle][$obj] = $data;
    }

    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'document-metadata.php'))};
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'sync.php'))};
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'page-ordering.php'))};

    class GD_REST_Request extends WP_REST_Request implements ArrayAccess {
      private $arr;
      public function __construct($params = array(), $headers = array(), $route = '/gutendocs/v1/list/page/reorder') {
        parent::__construct($params, $headers, $route);
        $this->arr = $params;
      }
      #[\ReturnTypeWillChange]
      public function offsetExists($offset) { return array_key_exists($offset, $this->arr); }
      #[\ReturnTypeWillChange]
      public function offsetGet($offset) { return $this->arr[$offset] ?? null; }
      #[\ReturnTypeWillChange]
      public function offsetSet($offset, $value) { $this->arr[$offset] = $value; }
      #[\ReturnTypeWillChange]
      public function offsetUnset($offset) { unset($this->arr[$offset]); }
    }

    function reset_state() {
      $GLOBALS['__ipc_calls'] = array();
      $GLOBALS['__reconcile_calls'] = array();
      $GLOBALS['__upsert_calls'] = array();
      $GLOBALS['__apply_disk_calls'] = array();
      $GLOBALS['__refresh_calls'] = array();
      $GLOBALS['__quarantine_calls'] = array();
      $GLOBALS['__caps'] = array();
      $GLOBALS['__default_cap'] = true;
      $GLOBALS['__ipc_handler'] = null;
      $GLOBALS['__reconcile_reply'] = null;
      $GLOBALS['__actions'] = array();
      $GLOBALS['__filters'] = array();
      $GLOBALS['__user_options'] = array();
      $GLOBALS['__taxonomies'] = array();
      $GLOBALS['__post_counts'] = array();
      $GLOBALS['wp_query'] = null;
      $GLOBALS['per_page'] = null;
      unset($GLOBALS['gutendocs_last_sync_error'], $GLOBALS['gutendocs_prev_parents'], $GLOBALS['gutendocs_quick_edit_base_hash']);
    }

    ${phpBody}
  `;
  return JSON.parse(execFileSync('php', ['-r', bootstrap], { encoding: 'utf8' }));
}

test('PHP page-ordering helpers: cycle check, filter/pagination gating, Order all link, and asset enqueueing', () => {
  const res = runPhp(`
    $p1 = new WP_Post(array('ID' => 1, 'post_parent' => 0));
    $p2 = new WP_Post(array('ID' => 2, 'post_parent' => 1));
    $p3 = new WP_Post(array('ID' => 3, 'post_parent' => 2));
    $p4 = new WP_Post(array('ID' => 4, 'post_parent' => 0));
    // Existing cycle (10 -> 11 -> 10) must terminate safely
    $c1 = new WP_Post(array('ID' => 10, 'post_parent' => 11));
    $c2 = new WP_Post(array('ID' => 11, 'post_parent' => 10));
    $byId = array(1 => $p1, 2 => $p2, 3 => $p3, 4 => $p4, 10 => $c1, 11 => $c2);

    $cycles = array(
      'root' => gutendocs_would_create_parent_cycle(1, 0, $byId),
      'self' => gutendocs_would_create_parent_cycle(1, 1, $byId),
      'child' => gutendocs_would_create_parent_cycle(1, 2, $byId),
      'grandchild' => gutendocs_would_create_parent_cycle(1, 3, $byId),
      'unrelated' => gutendocs_would_create_parent_cycle(1, 4, $byId),
      'existingCycle' => gutendocs_would_create_parent_cycle(10, 11, $byId),
    );

    $canReorder = array(
      'page' => gutendocs_can_reorder_post_type('page'),
      'guide' => gutendocs_can_reorder_post_type('guide'),
      'post' => gutendocs_can_reorder_post_type('post'),
      'unknown' => gutendocs_can_reorder_post_type('unknown'),
    );

    $_GET = array('orderby' => 'menu_order title', 'order' => 'ASC');
    $_REQUEST = $_GET;
    gutendocs_normalize_menu_order_request();
    $normCleared = array('get' => $_GET, 'request' => $_REQUEST);

    $_GET = array('orderby' => 'title', 'order' => 'asc');
    $_REQUEST = $_GET;
    gutendocs_normalize_menu_order_request();
    $normKept = $_GET;

    // Complete filter gating matrix (orderable vs non-orderable)
    $_GET = array('post_type' => 'page');
    $GLOBALS['__taxonomies']['page'] = array((object) array('name' => 'doc_topic', 'query_var' => 'topic'));
    $baseOrder = array('orderby' => 'menu_order title', 'order' => 'asc');
    $matrix = array(
      'empty' => array('orderby' => ''),
      'menuOrderNoDir' => array('orderby' => 'menu_order'),
      'menuOrderAsc' => array('orderby' => 'menu_order', 'order' => 'asc'),
      'menuOrderTitle' => $baseOrder,
      'menuOrderArrayAsc' => array('orderby' => array('menu_order' => 'asc', 'title' => 'asc')),
      'menuOrderArrayDesc' => array('orderby' => array('menu_order' => 'desc', 'title' => 'asc')),
      'menuOrderDesc' => array('orderby' => 'menu_order', 'order' => 'desc'),
      'title' => array('orderby' => 'title', 'order' => 'asc'),
      'date' => array('orderby' => 'date', 'order' => 'desc'),
      'statusAll' => array_merge($baseOrder, array('post_status' => 'all')),
      'zeroNumFilters' => array_merge($baseOrder, array('m' => '0', 'year' => '0', 'monthnum' => '0', 'day' => '0', 'author' => '0', 'cat' => '0', 'topic' => '0')),
      'draft' => array_merge($baseOrder, array('post_status' => 'draft')),
      'pending' => array_merge($baseOrder, array('post_status' => 'pending')),
      'publish' => array_merge($baseOrder, array('post_status' => 'publish')),
      'private' => array_merge($baseOrder, array('post_status' => 'private')),
      'future' => array_merge($baseOrder, array('post_status' => 'future')),
      'trash' => array_merge($baseOrder, array('post_status' => 'trash')),
      'trashArray' => array_merge($baseOrder, array('post_status' => array('trash'))),
      'draftArray' => array_merge($baseOrder, array('post_status' => array('draft'))),
      's' => array_merge($baseOrder, array('s' => 'hello')),
      'm' => array_merge($baseOrder, array('m' => '202612')),
      'year' => array_merge($baseOrder, array('year' => '2026')),
      'monthnum' => array_merge($baseOrder, array('monthnum' => '12')),
      'day' => array_merge($baseOrder, array('day' => '25')),
      'author' => array_merge($baseOrder, array('author' => '1')),
      'author_name' => array_merge($baseOrder, array('author_name' => 'admin')),
      'cat' => array_merge($baseOrder, array('cat' => '3')),
      'category_name' => array_merge($baseOrder, array('category_name' => 'docs')),
      'tag' => array_merge($baseOrder, array('tag' => 'release')),
      'meta_key' => array_merge($baseOrder, array('meta_key' => '_featured')),
      'tax_query' => array_merge($baseOrder, array('tax_query' => array(array('taxonomy' => 'topic', 'terms' => 'api')))),
      'taxonomyQv' => array_merge($baseOrder, array('topic' => 'api')),
    );
    $viewCases = array();
    foreach ($matrix as $name => $qv) {
      $GLOBALS['__query_vars'] = $qv;
      $viewCases[$name] = gutendocs_is_orderable_list_view('page');
    }
    $GLOBALS['__query_vars'] = $baseOrder;
    $viewCases['postTypePost'] = gutendocs_is_orderable_list_view('post');
    $viewCases['postTypeUnknown'] = gutendocs_is_orderable_list_view('unknown');

    // Pagination gating & gutendocs_order=1 unpagination
    $GLOBALS['__query_vars'] = array_merge($baseOrder, array('paged' => 2));
    $pagPagedQv = gutendocs_is_orderable_list_view('page');

    $GLOBALS['__query_vars'] = $baseOrder;
    $_GET = array('post_type' => 'page', 'paged' => '2');
    $pagPagedGet = gutendocs_is_orderable_list_view('page');

    $_GET = array('post_type' => 'page');
    $GLOBALS['wp_query'] = new WP_Query(array('max_num_pages' => 2, 'found_posts' => 25, 'post_count' => 20));
    $pagMaxPages = gutendocs_is_orderable_list_view('page');

    $GLOBALS['wp_query'] = new WP_Query(array('max_num_pages' => 1, 'found_posts' => 25, 'post_count' => 25));
    $pagFoundDefault = gutendocs_is_orderable_list_view('page');

    $GLOBALS['per_page'] = 5;
    $GLOBALS['wp_query'] = new WP_Query(array('max_num_pages' => 1, 'found_posts' => 8, 'post_count' => 8));
    $pagFoundGlobal = gutendocs_is_orderable_list_view('page');
    $GLOBALS['per_page'] = null;

    // Small unfiltered site stays immediately orderable without gutendocs_order=1
    $GLOBALS['__post_counts']['page'] = array('publish' => 6, 'draft' => 2);
    $GLOBALS['wp_query'] = new WP_Query(array('max_num_pages' => 1, 'found_posts' => 8, 'post_count' => 8));
    $smallOrderable = gutendocs_is_orderable_list_view('page');
    $smallNeedsParam = gutendocs_needs_order_all_param('page');

    // Large unfiltered site requires gutendocs_order=1 and hooks pre_get_posts + edit_page_per_page
    $GLOBALS['__post_counts']['page'] = array('publish' => 20, 'draft' => 5);
    $GLOBALS['wp_query'] = new WP_Query(array('max_num_pages' => 1, 'found_posts' => 25, 'post_count' => 25));
    $largeWithoutParam = array(
      'orderable' => gutendocs_is_orderable_list_view('page'),
      'needsParam' => gutendocs_needs_order_all_param('page'),
    );

    $GLOBALS['__actions'] = array();
    $GLOBALS['__filters'] = array();
    $_GET = array('post_type' => 'page', 'gutendocs_order' => '1');
    $canApplyOrderAll = gutendocs_can_apply_order_all_request();
    gutendocs_on_load_edit_page_ordering();
    $mainQuery = new WP_Query(array('is_main' => true));
    $subQuery = new WP_Query(array('is_main' => false));
    gutendocs_order_all_pre_get_posts($mainQuery);
    gutendocs_order_all_pre_get_posts($subQuery);
    $largeWithParam = array(
      'canApply' => $canApplyOrderAll,
      'hasPreGetPosts' => in_array('gutendocs_order_all_pre_get_posts', $GLOBALS['__actions']['pre_get_posts'][20] ?? array(), true),
      'hasPerPageFilter' => in_array('gutendocs_order_all_per_page', $GLOBALS['__filters']['edit_page_per_page'][999] ?? array(), true),
      'mainVars' => $mainQuery->vars,
      'subVars' => $subQuery->vars,
      'resolvedPerPage' => gutendocs_resolve_list_per_page('page'),
      'orderable' => gutendocs_is_orderable_list_view('page'),
      'needsParam' => gutendocs_needs_order_all_param('page'),
    );
    $viewsLargeActive = gutendocs_filter_sort_by_order_view(array('all' => '<a>All</a>'));
    $GLOBALS['__actions'] = array();
    $GLOBALS['__filters'] = array();

    $disqualifiers = array(
      'statusDraft' => array('post_type' => 'page', 'gutendocs_order' => '1', 'post_status' => 'draft'),
      'search' => array('post_type' => 'page', 'gutendocs_order' => '1', 's' => 'foo'),
      'orderbyTitle' => array('post_type' => 'page', 'gutendocs_order' => '1', 'orderby' => 'title'),
      'orderDesc' => array('post_type' => 'page', 'gutendocs_order' => '1', 'order' => 'desc'),
      'paged2' => array('post_type' => 'page', 'gutendocs_order' => '1', 'paged' => '2'),
    );
    $orderAllDisqualified = array();
    foreach ($disqualifiers as $k => $params) {
      $_GET = $params;
      $orderAllDisqualified[$k] = gutendocs_can_apply_order_all_request();
    }

    // "Order all <plural>" view links
    $GLOBALS['__post_counts']['page'] = array('publish' => 6, 'draft' => 2);
    $GLOBALS['wp_query'] = new WP_Query(array('max_num_pages' => 1, 'found_posts' => 8, 'post_count' => 8));
    $_GET = array('post_type' => 'page', 'post_status' => 'draft', 'author' => '5', 'm' => '202612', 's' => 'needle', 'orderby' => 'title', 'order' => 'asc');
    $GLOBALS['__query_vars'] = array('orderby' => 'title', 'order' => 'asc', 'post_status' => 'draft', 's' => 'needle');
    $viewsFilteredSmall = gutendocs_filter_sort_by_order_view(array('all' => '<a>All</a>'));

    $_GET = array('post_type' => 'page', 'paged' => '2');
    $GLOBALS['__query_vars'] = $baseOrder;
    $viewsPagedSmall = gutendocs_filter_sort_by_order_view(array('all' => '<a>All</a>'));

    $_GET = array('post_type' => 'page');
    $GLOBALS['__query_vars'] = $baseOrder;
    $viewsUnfilteredSmall = gutendocs_filter_sort_by_order_view(array('all' => '<a>All</a>'));

    $GLOBALS['__post_counts']['page'] = array('publish' => 20, 'draft' => 5);
    $GLOBALS['wp_query'] = new WP_Query(array('max_num_pages' => 2, 'found_posts' => 25, 'post_count' => 20));
    $viewsLargePaginated = gutendocs_filter_sort_by_order_view(array('all' => '<a>All</a>'));

    $GLOBALS['__post_counts']['guide'] = array('publish' => 4);
    $GLOBALS['wp_query'] = new WP_Query(array('max_num_pages' => 1, 'found_posts' => 4, 'post_count' => 4));
    $_GET = array('post_type' => 'guide');
    $GLOBALS['__query_vars'] = $baseOrder;
    $viewsGuideSmall = gutendocs_filter_sort_by_order_view(array('all' => '<a>All</a>'));

    $GLOBALS['__post_counts']['guide'] = array('publish' => 24);
    $GLOBALS['wp_query'] = new WP_Query(array('max_num_pages' => 2, 'found_posts' => 24, 'post_count' => 20));
    $viewsGuideLarge = gutendocs_filter_sort_by_order_view(array('all' => '<a>All</a>'));

    // Enqueue matrix
    $GLOBALS['__post_counts']['page'] = array('publish' => 6, 'draft' => 2);
    $GLOBALS['wp_query'] = new WP_Query(array('max_num_pages' => 1, 'found_posts' => 8, 'post_count' => 8));
    $_GET = array('post_type' => 'page');
    $GLOBALS['__query_vars'] = $baseOrder;
    gutendocs_enqueue_page_ordering_assets('edit.php');
    $enqPage = array(
      'scripts' => $GLOBALS['__enqueued_scripts'],
      'styles' => $GLOBALS['__enqueued_styles'],
      'state' => $GLOBALS['__localized']['gutendocs-page-ordering']['gutendocsPageOrderingState'] ?? null,
    );

    $GLOBALS['__enqueued_scripts'] = array();
    $GLOBALS['__enqueued_styles'] = array();
    $_GET = array('post_type' => 'page');
    $GLOBALS['__query_vars'] = $baseOrder;
    gutendocs_enqueue_page_ordering_assets('post.php');
    $_GET = array('post_type' => 'post');
    gutendocs_enqueue_page_ordering_assets('edit.php');
    $_GET = array('post_type' => 'page', 'orderby' => 'title', 'order' => 'asc');
    $GLOBALS['__query_vars'] = array('orderby' => 'title', 'order' => 'asc');
    gutendocs_enqueue_page_ordering_assets('edit.php');
    $_GET = array('post_type' => 'page', 'post_status' => 'draft');
    $GLOBALS['__query_vars'] = array_merge($baseOrder, array('post_status' => 'draft'));
    gutendocs_enqueue_page_ordering_assets('edit.php');
    $_GET = array('post_type' => 'page', 's' => 'foo');
    $GLOBALS['__query_vars'] = array_merge($baseOrder, array('s' => 'foo'));
    gutendocs_enqueue_page_ordering_assets('edit.php');
    $_GET = array('post_type' => 'page');
    $GLOBALS['__query_vars'] = $baseOrder;
    $GLOBALS['wp_query'] = new WP_Query(array('max_num_pages' => 2, 'found_posts' => 25, 'post_count' => 20));
    gutendocs_enqueue_page_ordering_assets('edit.php');
    $skippedCount = count($GLOBALS['__enqueued_scripts']) + count($GLOBALS['__enqueued_styles']);

    echo json_encode(compact(
      'cycles',
      'canReorder',
      'normCleared',
      'normKept',
      'viewCases',
      'pagPagedQv',
      'pagPagedGet',
      'pagMaxPages',
      'pagFoundDefault',
      'pagFoundGlobal',
      'smallOrderable',
      'smallNeedsParam',
      'largeWithoutParam',
      'largeWithParam',
      'viewsLargeActive',
      'orderAllDisqualified',
      'viewsFilteredSmall',
      'viewsPagedSmall',
      'viewsUnfilteredSmall',
      'viewsLargePaginated',
      'viewsGuideSmall',
      'viewsGuideLarge',
      'enqPage',
      'skippedCount'
    ));
  `);

  assert.deepEqual(res.cycles, {
    root: false,
    self: true,
    child: true,
    grandchild: true,
    unrelated: false,
    existingCycle: true,
  });
  assert.deepEqual(res.canReorder, { page: true, guide: true, post: false, unknown: false });
  assert.deepEqual(res.normCleared.get, []);
  assert.deepEqual(res.normCleared.request, []);
  assert.deepEqual(res.normKept, { orderby: 'title', order: 'asc' });

  const expectedViews = {
    empty: false,
    menuOrderNoDir: false,
    menuOrderAsc: true,
    menuOrderTitle: true,
    menuOrderArrayAsc: true,
    menuOrderArrayDesc: false,
    menuOrderDesc: false,
    title: false,
    date: false,
    statusAll: true,
    zeroNumFilters: true,
    draft: false,
    pending: false,
    publish: false,
    private: false,
    future: false,
    trash: false,
    trashArray: false,
    draftArray: false,
    s: false,
    m: false,
    year: false,
    monthnum: false,
    day: false,
    author: false,
    author_name: false,
    cat: false,
    category_name: false,
    tag: false,
    meta_key: false,
    tax_query: false,
    taxonomyQv: false,
  };
  assert.deepEqual(res.viewCases, { ...expectedViews, postTypePost: false, postTypeUnknown: false });

  assert.equal(res.pagPagedQv, false);
  assert.equal(res.pagPagedGet, false);
  assert.equal(res.pagMaxPages, false);
  assert.equal(res.pagFoundDefault, false);
  assert.equal(res.pagFoundGlobal, false);
  assert.equal(res.smallOrderable, true);
  assert.equal(res.smallNeedsParam, false);
  assert.deepEqual(res.largeWithoutParam, { orderable: false, needsParam: true });
  assert.deepEqual(res.largeWithParam, {
    canApply: true,
    hasPreGetPosts: true,
    hasPerPageFilter: true,
    mainVars: { posts_per_page: -1, posts_per_archive_page: -1 },
    subVars: [],
    resolvedPerPage: 100000,
    orderable: true,
    needsParam: true,
  });
  assert.deepEqual(res.orderAllDisqualified, {
    statusDraft: false,
    search: false,
    orderbyTitle: false,
    orderDesc: false,
    paged2: false,
  });

  assert.equal(
    res.viewsFilteredSmall.gutendocs_byorder,
    '<a href="http://127.0.0.1:4321/wp-admin/edit.php?post_type=page" data-gutendocs-sort-by-order="1">Order all pages</a>',
  );
  assert.equal(
    res.viewsPagedSmall.gutendocs_byorder,
    '<a href="http://127.0.0.1:4321/wp-admin/edit.php?post_type=page&gutendocs_order=1" data-gutendocs-sort-by-order="1">Order all pages</a>',
  );
  assert.equal(
    res.viewsUnfilteredSmall.gutendocs_byorder,
    '<a href="http://127.0.0.1:4321/wp-admin/edit.php?post_type=page" class="current" aria-current="page" data-gutendocs-sort-by-order="1">Order all pages</a>',
  );
  assert.equal(
    res.viewsLargePaginated.gutendocs_byorder,
    '<a href="http://127.0.0.1:4321/wp-admin/edit.php?post_type=page&gutendocs_order=1" data-gutendocs-sort-by-order="1">Order all pages</a>',
  );
  assert.equal(
    res.viewsLargeActive.gutendocs_byorder,
    '<a href="http://127.0.0.1:4321/wp-admin/edit.php?post_type=page&gutendocs_order=1" class="current" aria-current="page" data-gutendocs-sort-by-order="1">Order all pages</a>',
  );
  assert.equal(
    res.viewsGuideSmall.gutendocs_byorder,
    '<a href="http://127.0.0.1:4321/wp-admin/edit.php?post_type=guide" class="current" aria-current="page" data-gutendocs-sort-by-order="1">Order all guides</a>',
  );
  assert.equal(
    res.viewsGuideLarge.gutendocs_byorder,
    '<a href="http://127.0.0.1:4321/wp-admin/edit.php?post_type=guide&gutendocs_order=1" data-gutendocs-sort-by-order="1">Order all guides</a>',
  );

  assert.equal(res.enqPage.styles.length, 1);
  assert.equal(res.enqPage.styles[0].handle, 'gutendocs-page-ordering');
  assert.equal(res.enqPage.scripts.length, 1);
  assert.deepEqual(res.enqPage.scripts[0].deps, ['gutendocs-list-sync', 'wp-api-fetch']);
  assert.equal(res.enqPage.state.postType, 'page');
  assert.equal(res.enqPage.state.reorderPath, '/gutendocs/v1/list/page/reorder');
  assert.equal(Object.hasOwn(res.enqPage.state.strings, 'dropInside'), false);
  assert.equal(Object.hasOwn(res.enqPage.state.strings, 'dragHandle'), false);
  assert.equal(Object.hasOwn(res.enqPage.state.strings, 'dropBefore'), false);
  assert.equal(Object.hasOwn(res.enqPage.state.strings, 'dropAfter'), false);
  assert.equal(res.skippedCount, 0);
});

test('PHP REST reorder endpoint enforces permissions, validation, cycle/stale guards, IPC payload, and error status mapping', () => {
  const res = runPhp(`
    $digest = str_repeat('a', 64);
    $GLOBALS['__digest'] = $digest;
    $GLOBALS['__posts'] = array(
      1 => new WP_Post(array('ID' => 1, 'post_type' => 'page', 'post_parent' => 0, 'post_title' => 'Parent')),
      2 => new WP_Post(array('ID' => 2, 'post_type' => 'page', 'post_parent' => 1, 'post_title' => 'Child')),
      3 => new WP_Post(array('ID' => 3, 'post_type' => 'page', 'post_parent' => 0, 'post_title' => 'Sibling')),
      9 => new WP_Post(array('ID' => 9, 'post_type' => 'post', 'post_parent' => 0, 'post_title' => 'Blog Post')),
    );
    $GLOBALS['__meta'] = array(
      1 => array('_gutendocs_key' => 'pages/parent', '_gutendocs_base_hash' => str_repeat('1', 64)),
      2 => array('_gutendocs_key' => 'pages/child', '_gutendocs_base_hash' => str_repeat('2', 64)),
      3 => array('_gutendocs_key' => 'pages/sibling', '_gutendocs_base_hash' => str_repeat('3', 64)),
      9 => array('_gutendocs_key' => 'posts/blog-post', '_gutendocs_base_hash' => str_repeat('9', 64)),
    );

    function call_reorder($params) {
      reset_state();
      $r = gutendocs_rest_reorder_list(new GD_REST_Request($params));
      if ($r instanceof WP_Error) {
        return array(
          'kind' => 'error',
          'status' => $r->get_error_data()['status'] ?? 0,
          'wpCode' => $r->get_error_code(),
          'msg' => $r->get_error_message(),
          'gdCode' => $r->get_error_data()['gutendocs']['code'] ?? null,
          'ipcCount' => count($GLOBALS['__ipc_calls']),
          'reconcileCalls' => $GLOBALS['__reconcile_calls'],
        );
      }
      return array(
        'kind' => 'ok',
        'status' => $r->get_status(),
        'data' => $r->get_data(),
        'ipcCalls' => $GLOBALS['__ipc_calls'],
        'reconcileCalls' => $GLOBALS['__reconcile_calls'],
      );
    }

    $out = array();
    $out['nonHierarchical'] = call_reorder(array('type' => 'post', 'id' => 9, 'position' => 'top', 'targetId' => null, 'baseDigest' => $digest));

    // Permission denied on mover, target, and destination sibling
    reset_state();
    $GLOBALS['__caps'][3] = false;
    $errMover = gutendocs_rest_reorder_list(new GD_REST_Request(array('type' => 'page', 'id' => 3, 'position' => 'top', 'targetId' => null, 'baseDigest' => $digest)));
    $out['noCapMover'] = $errMover->get_error_data()['status'];

    reset_state();
    $GLOBALS['__caps'][1] = false;
    $errTarget = gutendocs_rest_reorder_list(new GD_REST_Request(array('type' => 'page', 'id' => 3, 'position' => 'before', 'targetId' => 1, 'baseDigest' => $digest)));
    $out['noCapTarget'] = $errTarget->get_error_data()['status'];

    reset_state();
    $GLOBALS['__caps'][1] = false;
    $errDestSib = gutendocs_rest_reorder_list(new GD_REST_Request(array('type' => 'page', 'id' => 3, 'position' => 'top', 'targetId' => null, 'baseDigest' => $digest)));
    $out['noCapDestSib'] = $errDestSib->get_error_data()['status'];

    // Validation errors (422 INVALID_MOVE)
    $out['badId'] = call_reorder(array('type' => 'page', 'id' => 0, 'position' => 'top', 'targetId' => null, 'baseDigest' => $digest));
    $out['badPos'] = call_reorder(array('type' => 'page', 'id' => 3, 'position' => 'sideways', 'targetId' => null, 'baseDigest' => $digest));
    $out['missingTarget'] = call_reorder(array('type' => 'page', 'id' => 3, 'position' => 'before', 'targetId' => null, 'baseDigest' => $digest));
    $out['unexpectedTarget'] = call_reorder(array('type' => 'page', 'id' => 3, 'position' => 'up', 'targetId' => 1, 'baseDigest' => $digest));
    $out['missingDigest'] = call_reorder(array('type' => 'page', 'id' => 3, 'position' => 'top', 'targetId' => null, 'baseDigest' => ''));
    $out['sameIdTarget'] = call_reorder(array('type' => 'page', 'id' => 1, 'position' => 'before', 'targetId' => 1, 'baseDigest' => $digest));
    $out['crossTypeMover'] = call_reorder(array('type' => 'page', 'id' => 9, 'position' => 'top', 'targetId' => null, 'baseDigest' => $digest));
    $out['crossTypeTarget'] = call_reorder(array('type' => 'page', 'id' => 3, 'position' => 'before', 'targetId' => 9, 'baseDigest' => $digest));

    // Folder-only hierarchy rejections (inside and cross-parent before/after -> 422 INVALID_MOVE, zero IPC)
    $out['insideMove'] = call_reorder(array('type' => 'page', 'id' => 3, 'position' => 'inside', 'targetId' => 1, 'baseDigest' => $digest));
    $out['crossParentBefore'] = call_reorder(array('type' => 'page', 'id' => 2, 'position' => 'before', 'targetId' => 3, 'baseDigest' => $digest));
    $out['crossParentAfter'] = call_reorder(array('type' => 'page', 'id' => 3, 'position' => 'after', 'targetId' => 2, 'baseDigest' => $digest));

    // Guard errors with zero IPC
    $out['cycle'] = call_reorder(array('type' => 'page', 'id' => 1, 'position' => 'inside', 'targetId' => 2, 'baseDigest' => $digest));
    $out['staleDigest'] = call_reorder(array('type' => 'page', 'id' => 3, 'position' => 'top', 'targetId' => null, 'baseDigest' => str_repeat('b', 64)));
    $out['missingDoc'] = call_reorder(array('type' => 'page', 'id' => 999, 'position' => 'top', 'targetId' => null, 'baseDigest' => $digest));

    // Happy path with changedDocuments updates moved sibling rows directly with ZERO full reconcile calls
    reset_state();
    $GLOBALS['__ipc_handler'] = function () {
      $GLOBALS['__digest'] = str_repeat('c', 64);
      return array(
        'status' => 'ok',
        'changedKeys' => array('pages/sibling'),
        'changedDocuments' => array(array('key' => 'pages/sibling', 'wpType' => 'page', 'baseHash' => str_repeat('4', 64))),
      );
    };
    $okResp = gutendocs_rest_reorder_list(new GD_REST_Request(array('type' => 'page', 'id' => 3, 'position' => 'before', 'targetId' => 1, 'baseDigest' => $digest)));
    $out['happy'] = array(
      'status' => $okResp->get_status(),
      'data' => $okResp->get_data(),
      'ipc' => $GLOBALS['__ipc_calls'],
      'upserts' => $GLOBALS['__upsert_calls'],
      'reconcile' => $GLOBALS['__reconcile_calls'],
    );
    $GLOBALS['__digest'] = $digest;

    // IPC rejection mappings (each must reconcile SQLite from disk)
    $ipcCases = array(
      'conflictStale' => array('status' => 'conflict', 'code' => 'STALE_LIST', 'message' => 'Stale list'),
      'invalidCycle' => array('status' => 'invalid', 'code' => 'CYCLE', 'message' => 'Cycle'),
      'missingDoc' => array('status' => 'missing', 'code' => 'DOCUMENT_MISSING', 'message' => 'Missing'),
      'timeout' => array('status' => 'timeout', 'message' => 'Timed out'),
    );
    $out['ipcErrors'] = array();
    foreach ($ipcCases as $label => $reply) {
      reset_state();
      $GLOBALS['__ipc_handler'] = fn() => $reply;
      $err = gutendocs_rest_reorder_list(new GD_REST_Request(array('type' => 'page', 'id' => 3, 'position' => 'top', 'targetId' => null, 'baseDigest' => $digest)));
      $out['ipcErrors'][$label] = array(
        'status' => $err->get_error_data()['status'] ?? 0,
        'gdCode' => $err->get_error_data()['gutendocs']['code'] ?? null,
        'reconcileCalls' => $GLOBALS['__reconcile_calls'],
      );
    }

    echo json_encode($out);
  `);

  assert.equal(res.nonHierarchical.status, 403);
  assert.equal(res.noCapMover, 403);
  assert.equal(res.noCapTarget, 403);
  assert.equal(res.noCapDestSib, 403);

  for (const k of ['badId', 'badPos', 'missingTarget', 'unexpectedTarget', 'missingDigest', 'sameIdTarget', 'crossTypeMover', 'crossTypeTarget', 'insideMove', 'crossParentBefore', 'crossParentAfter']) {
    assert.equal(res[k].status, 422, k);
    assert.equal(res[k].gdCode, 'INVALID_MOVE', k);
    assert.equal(res[k].ipcCount, 0, k);
  }
  for (const k of ['insideMove', 'crossParentBefore', 'crossParentAfter']) {
    assert.match(res[k].msg, /folder structure/i, k);
  }

  assert.equal(res.cycle.status, 422);
  assert.equal(res.cycle.gdCode, 'CYCLE');
  assert.equal(res.cycle.ipcCount, 0);

  assert.equal(res.staleDigest.status, 409);
  assert.equal(res.staleDigest.gdCode, 'STALE_LIST');
  assert.equal(res.staleDigest.ipcCount, 0);

  assert.equal(res.missingDoc.status, 409);
  assert.equal(res.missingDoc.gdCode, 'DOCUMENT_MISSING');
  assert.equal(res.missingDoc.ipcCount, 0);

  assert.equal(res.happy.status, 200);
  assert.deepEqual(res.happy.data, {
    status: 'ok',
    digest: 'c'.repeat(64),
    changedKeys: ['pages/sibling'],
  });
  assert.equal(res.happy.ipc.length, 1);
  assert.equal(res.happy.ipc[0].op, 'reorder');
  assert.equal(res.happy.ipc[0].key, 'pages/sibling');
  assert.equal(res.happy.ipc[0].baseHash, '3'.repeat(64));
  assert.deepEqual(res.happy.ipc[0].payload, {
    type: 'page',
    position: 'before',
    targetKey: 'pages/parent',
    known: {
      'pages/parent': '1'.repeat(64),
      'pages/child': '2'.repeat(64),
      'pages/sibling': '3'.repeat(64),
    },
  });
  assert.deepEqual(res.happy.upserts, ['pages/sibling']);
  assert.deepEqual(res.happy.reconcile, [], 'changedDocuments must apply directly without full reconcile');

  assert.equal(res.ipcErrors.conflictStale.status, 409);
  assert.equal(res.ipcErrors.conflictStale.gdCode, 'STALE_LIST');
  assert.equal(res.ipcErrors.conflictStale.reconcileCalls.length, 1);

  assert.equal(res.ipcErrors.invalidCycle.status, 422);
  assert.equal(res.ipcErrors.invalidCycle.gdCode, 'CYCLE');
  assert.equal(res.ipcErrors.invalidCycle.reconcileCalls.length, 1);

  assert.equal(res.ipcErrors.missingDoc.status, 409);
  assert.equal(res.ipcErrors.missingDoc.gdCode, 'DOCUMENT_MISSING');
  assert.equal(res.ipcErrors.missingDoc.reconcileCalls.length, 1);

  assert.equal(res.ipcErrors.timeout.status, 503);
  assert.equal(res.ipcErrors.timeout.reconcileCalls.length, 1);
});

test('PHP Quick Edit & REST guards render inline base hash, allow order-only saves, reject existing-page parent changes, and reject cycles/malformed/stale hashes', () => {
  const res = runPhp(`
    $h1 = str_repeat('1', 64);
    $h2 = str_repeat('2', 64);
    $h3 = str_repeat('3', 64);
    $GLOBALS['__posts'] = array(
      1 => new WP_Post(array('ID' => 1, 'post_type' => 'page', 'post_parent' => 0, 'post_name' => 'guides', 'post_title' => 'Guides')),
      2 => new WP_Post(array('ID' => 2, 'post_type' => 'page', 'post_parent' => 1, 'post_name' => 'setup', 'post_title' => 'Setup')),
      3 => new WP_Post(array('ID' => 3, 'post_type' => 'page', 'post_parent' => 0, 'post_name' => 'home', 'post_title' => 'Home')),
      9 => new WP_Post(array('ID' => 9, 'post_type' => 'attachment', 'post_parent' => 0, 'post_name' => 'img', 'post_title' => 'Img')),
    );
    $GLOBALS['__meta'] = array(
      1 => array('_gutendocs_key' => 'pages/guides/index', '_gutendocs_base_hash' => $h1),
      2 => array('_gutendocs_key' => 'pages/guides/setup', '_gutendocs_base_hash' => $h2),
      3 => array('_gutendocs_key' => 'pages/index', '_gutendocs_base_hash' => $h3),
    );

    ob_start();
    gutendocs_render_inline_base_hash($GLOBALS['__posts'][2]);
    $managedInlineHtml = ob_get_clean();
    ob_start();
    gutendocs_render_inline_base_hash($GLOBALS['__posts'][9]);
    $unmanagedInlineHtml = ob_get_clean();

    // 1. Clearing folder-derived parent on an existing page is rejected with 422 INVALID_PARENT_CHANGE and zero IPC
    reset_state();
    $before = clone $GLOBALS['__posts'][2];
    $afterClear = clone $GLOBALS['__posts'][2];
    $afterClear->post_parent = 0;
    gutendocs_capture_prev_parent_on_post_updated(2, $afterClear, $before);
    gutendocs_on_save_post(2, $afterClear, true);
    $clearErr = $GLOBALS['gutendocs_last_sync_error'] ?? null;
    $clearReject = array(
      'ipcCount' => count($GLOBALS['__ipc_calls']),
      'refresh' => $GLOBALS['__refresh_calls'],
      'wpCode' => $clearErr instanceof WP_Error ? $clearErr->get_error_code() : null,
      'msg' => $clearErr instanceof WP_Error ? $clearErr->get_error_message() : null,
      'status' => $clearErr instanceof WP_Error ? ($clearErr->get_error_data()['status'] ?? 0) : 0,
      'gdCode' => $clearErr instanceof WP_Error ? ($clearErr->get_error_data()['gutendocs']['code'] ?? null) : null,
    );

    // 2. Order-only update keeps same parent and omits parent metadata
    reset_state();
    $afterOrder = clone $GLOBALS['__posts'][2];
    $afterOrder->menu_order = 5;
    gutendocs_capture_prev_parent_on_post_updated(2, $afterOrder, $before);
    gutendocs_on_save_post(2, $afterOrder, true);
    $orderSave = $GLOBALS['__ipc_calls'][0];

    // 3. Reparenting an existing page under another parent is rejected with 422 INVALID_PARENT_CHANGE and zero IPC
    reset_state();
    $afterReparent = clone $GLOBALS['__posts'][2];
    $afterReparent->post_parent = 3;
    gutendocs_capture_prev_parent_on_post_updated(2, $afterReparent, $before);
    gutendocs_on_save_post(2, $afterReparent, true);
    $reparentErr = $GLOBALS['gutendocs_last_sync_error'] ?? null;
    $reparentReject = array(
      'ipcCount' => count($GLOBALS['__ipc_calls']),
      'refresh' => $GLOBALS['__refresh_calls'],
      'wpCode' => $reparentErr instanceof WP_Error ? $reparentErr->get_error_code() : null,
      'msg' => $reparentErr instanceof WP_Error ? $reparentErr->get_error_message() : null,
      'status' => $reparentErr instanceof WP_Error ? ($reparentErr->get_error_data()['status'] ?? 0) : 0,
      'gdCode' => $reparentErr instanceof WP_Error ? ($reparentErr->get_error_data()['gutendocs']['code'] ?? null) : null,
    );

    // 3b. Creating a new page under an existing parent places its key inside the parent folder
    reset_state();
    $newChild = new WP_Post(array('ID' => 4, 'post_type' => 'page', 'post_parent' => 1, 'post_name' => 'fresh', 'post_title' => 'Fresh'));
    $GLOBALS['__posts'][4] = $newChild;
    gutendocs_on_save_post(4, $newChild, false);
    $createUnderParent = $GLOBALS['__ipc_calls'][0] ?? null;
    unset($GLOBALS['__posts'][4]);

    // 4. REST pre-insert guard rejects cycle with 422 CYCLE and zero IPC
    reset_state();
    $GLOBALS['__current_filter'] = 'rest_pre_insert_page';
    $restCycle = gutendocs_rest_pre_insert_conflict_guard(
      (object) array('ID' => 1, 'post_type' => 'page', 'post_parent' => 2),
      new WP_REST_Request(array('parent' => 2), array(), '/wp/v2/pages/1')
    );
    $restCycleOut = array(
      'status' => $restCycle->get_error_data()['status'] ?? 0,
      'gdCode' => $restCycle->get_error_data()['gutendocs']['code'] ?? null,
      'ipcCount' => count($GLOBALS['__ipc_calls']),
    );

    // 5. Quick Edit inline-save guard: tombstoned, circular parent, parent change, malformed hash, stale hash
    $GLOBALS['__ajax'] = true;
    $qe = array();

    reset_state();
    $GLOBALS['__posts'][2]->post_status = 'gutendocs_retired';
    $_POST = array('action' => 'inline-save', 'post_ID' => '2', 'post_parent' => '1', 'gutendocs_base_hash' => $h2, '_inline_edit' => 'n');
    try { gutendocs_guard_quick_edit_inline_save(); $qe['tombstoned'] = 'no-die'; }
    catch (WpDieException $e) { $qe['tombstoned'] = array('msg' => $e->getMessage(), 'ipc' => count($GLOBALS['__ipc_calls'])); }
    $GLOBALS['__posts'][2]->post_status = 'publish';

    reset_state();
    $_POST = array('action' => 'inline-save', 'post_ID' => '1', 'post_parent' => '2', '_inline_edit' => 'n');
    try { gutendocs_guard_quick_edit_inline_save(); $qe['cycle'] = 'no-die'; }
    catch (WpDieException $e) { $qe['cycle'] = array('msg' => $e->getMessage(), 'ipc' => count($GLOBALS['__ipc_calls'])); }

    reset_state();
    $_POST = array('action' => 'inline-save', 'post_ID' => '2', 'post_parent' => '0', 'gutendocs_base_hash' => $h2, '_inline_edit' => 'n');
    gutendocs_guard_quick_edit_inline_save();
    gutendocs_capture_prev_parent_on_post_updated(2, $afterClear, $before);
    try { gutendocs_on_save_post(2, $afterClear, true); $qe['parentChange'] = 'no-die'; }
    catch (WpDieException $e) { $qe['parentChange'] = array('msg' => $e->getMessage(), 'ipc' => count($GLOBALS['__ipc_calls']), 'refresh' => $GLOBALS['__refresh_calls']); }

    reset_state();
    $_POST = array('action' => 'inline-save', 'post_ID' => '2', 'post_parent' => '1', 'gutendocs_base_hash' => 'not-a-hash', '_inline_edit' => 'n');
    try { gutendocs_guard_quick_edit_inline_save(); $qe['badHash'] = 'no-die'; }
    catch (WpDieException $e) { $qe['badHash'] = array('msg' => $e->getMessage(), 'ipc' => count($GLOBALS['__ipc_calls'])); }

    // Valid hash forwards to gutendocs_on_save_post -> conflict reply with inline disk document rolls back with ZERO extra check/refresh IPC
    reset_state();
    $GLOBALS['__ipc_handler'] = fn() => array(
      'status' => 'conflict',
      'message' => 'Changed on disk.',
      'document' => array('key' => 'pages/guides/setup', 'wpType' => 'page', 'baseHash' => str_repeat('9', 64)),
      'ancestors' => array(),
    );
    $_POST = array('action' => 'inline-save', 'post_ID' => '2', 'post_parent' => '1', 'gutendocs_base_hash' => $h2, '_inline_edit' => 'n');
    gutendocs_guard_quick_edit_inline_save();
    $guardIpc = count($GLOBALS['__ipc_calls']);
    $forwardedHash = $GLOBALS['gutendocs_quick_edit_base_hash'][2] ?? null;
    try { gutendocs_on_save_post(2, $GLOBALS['__posts'][2], true); $qe['staleHash'] = 'no-die'; }
    catch (WpDieException $e) {
      $qe['staleHash'] = array(
        'msg' => $e->getMessage(),
        'guardIpc' => $guardIpc,
        'forwardedHash' => $forwardedHash,
        'applyDisk' => $GLOBALS['__apply_disk_calls'],
        'refresh' => $GLOBALS['__refresh_calls'],
        'ipcCount' => count($GLOBALS['__ipc_calls']),
        'ipcOp' => $GLOBALS['__ipc_calls'][0]['op'] ?? null,
        'ipcBaseHash' => $GLOBALS['__ipc_calls'][0]['baseHash'] ?? null,
      );
    }

    echo json_encode(compact('managedInlineHtml', 'unmanagedInlineHtml', 'clearReject', 'orderSave', 'reparentReject', 'createUnderParent', 'restCycleOut', 'qe'));
  `);

  assert.equal(res.managedInlineHtml, `<div class="gutendocs_base_hash">${'2'.repeat(64)}</div>`);
  assert.equal(res.unmanagedInlineHtml, '');

  assert.equal(res.clearReject.ipcCount, 0);
  assert.deepEqual(res.clearReject.refresh, [{ id: 2, force: true }]);
  assert.equal(res.clearReject.wpCode, 'gutendocs_parent_folder_managed');
  assert.equal(res.clearReject.status, 422);
  assert.equal(res.clearReject.gdCode, 'INVALID_PARENT_CHANGE');
  assert.match(res.clearReject.msg, /folder structure/i);

  assert.equal(res.orderSave.op, 'save');
  assert.equal(Object.hasOwn(res.orderSave.payload.metadata, 'parent'), false);
  assert.equal(res.orderSave.payload.metadata.order, 5);

  assert.equal(res.reparentReject.ipcCount, 0);
  assert.deepEqual(res.reparentReject.refresh, [{ id: 2, force: true }]);
  assert.equal(res.reparentReject.wpCode, 'gutendocs_parent_folder_managed');
  assert.equal(res.reparentReject.status, 422);
  assert.equal(res.reparentReject.gdCode, 'INVALID_PARENT_CHANGE');
  assert.match(res.reparentReject.msg, /folder structure/i);

  assert.equal(res.createUnderParent.op, 'save');
  assert.equal(res.createUnderParent.key, 'pages/guides/fresh');
  assert.equal(Object.hasOwn(res.createUnderParent.payload.metadata, 'parent'), false);

  assert.deepEqual(res.restCycleOut, { status: 422, gdCode: 'CYCLE', ipcCount: 0 });

  assert.match(res.qe.tombstoned.msg, /File deleted or moved/i);
  assert.equal(res.qe.tombstoned.ipc, 0);

  assert.match(res.qe.cycle.msg, /cannot be its own parent|descendants/i);
  assert.equal(res.qe.cycle.ipc, 0);

  assert.match(res.qe.parentChange.msg, /folder structure/i);
  assert.equal(res.qe.parentChange.ipc, 0);
  assert.deepEqual(res.qe.parentChange.refresh, [{ id: 2, force: true }]);

  assert.match(res.qe.badHash.msg, /hash/i);
  assert.equal(res.qe.badHash.ipc, 0);

  assert.match(res.qe.staleHash.msg, /Changed on disk/i);
  assert.equal(res.qe.staleHash.guardIpc, 0);
  assert.equal(res.qe.staleHash.forwardedHash, '2'.repeat(64));
  assert.deepEqual(res.qe.staleHash.applyDisk, [{ type: 'page', key: 'pages/guides/setup', postId: 2, force: true }]);
  assert.deepEqual(res.qe.staleHash.refresh, [], 'inline conflict document must skip extra refresh/check IPC');
  assert.equal(res.qe.staleHash.ipcCount, 1);
  assert.equal(res.qe.staleHash.ipcOp, 'save');
  assert.equal(res.qe.staleHash.ipcBaseHash, '2'.repeat(64));
});

test('list-sync.js and page-ordering.js parse cleanly, avoid loopback hosts, and coordinate reorder pause/refresh in vm', async () => {
  for (const [name, src] of [
    ['admin-common.js', ADMIN_COMMON_SOURCE],
    ['list-sync.js', LIST_SYNC_SOURCE],
    ['page-ordering.js', PAGE_ORDERING_SOURCE],
  ]) {
    assert.doesNotThrow(() => new vm.Script(src), `${name} must parse cleanly`);
    assert.doesNotMatch(src, /127\.0\.0\.1|localhost|\[::1\]/, `${name} must not hardcode loopback hosts`);
  }
  assert.doesNotMatch(PAGE_ORDERING_SOURCE, /gutendocs-po-moved|flashMovedRow|gutendocs-po-flash|notice-dismiss/);
  assert.doesNotMatch(PAGE_ORDERING_CSS_SOURCE, /gutendocs-po-moved|gutendocs-po-flash|gutendocs-po-drop-inside|data-gutendocs-drop-label/);
  assert.match(PAGE_ORDERING_CSS_SOURCE, /\.gutendocs-po-title-cell\b/);
  assert.doesNotMatch(PAGE_ORDERING_CSS_SOURCE, /td\.gutendocs-po-title-cell/);

  const events = [];
  const listeners = new Map();
  const timers = new Map();
  const timerDelays = [];
  let nextTimerId = 1;
  let onSwap = null;
  let fetchRequests = [];
  let fetchCalls = 0;
  let swapCount = 0;
  let nextDigest = 'digest-2';
  let nextHtmlRows = ['row-after'];
  let nextDiagText = '';
  let inlineEditorOpen = false;
  let bulkEditVisible = false;

  const searchInput = { tagName: 'INPUT', type: 'search' };
  const bulkSelect = { tagName: 'SELECT', type: 'select-one' };
  const postsFilter = {
    addEventListener() {},
    contains: (el) => el === searchInput || el === bulkSelect,
  };
  let mutationCallback = null;
  let observedEditorRow = null;
  const fakeHashEl = { textContent: 'e'.repeat(64) };
  const fakeTbody = {
    childNodes: ['row-initial'],
    querySelector: (sel) => (sel === 'tr.inline-editor' ? observedEditorRow : null),
    querySelectorAll: () => [],
    addEventListener() {},
    replaceChildren(frag) {
      swapCount += 1;
      this.childNodes = [...frag.nodes];
      if (onSwap) {
        const cb = onSwap;
        onSwap = null;
        cb();
      }
    },
  };

  const wrapChildren = [];
  const makeNoticeNode = (tagName) => ({
    tagName: tagName.toUpperCase(),
    className: '',
    textContent: '',
    type: '',
    attrs: new Map(),
    children: [],
    parentNode: null,
    setAttribute(k, v) { this.attrs.set(k, String(v)); },
    getAttribute(k) { return this.attrs.get(k) ?? null; },
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
    addEventListener() {},
  });
  const headerEnd = {
    nextSibling: null,
    parentNode: {
      insertBefore(node) {
        node.parentNode = this;
        wrapChildren.push(node);
        return node;
      },
      replaceChild(nextNode, oldNode) {
        const idx = wrapChildren.indexOf(oldNode);
        if (idx >= 0) {
          wrapChildren[idx] = nextNode;
          nextNode.parentNode = this;
          oldNode.parentNode = null;
        }
        return oldNode;
      },
      removeChild(node) {
        const idx = wrapChildren.indexOf(node);
        if (idx >= 0) { wrapChildren.splice(idx, 1); node.parentNode = null; }
        return node;
      },
    },
  };
  const liveDigestEl = makeNoticeNode('span');
  liveDigestEl.setAttribute('data-gutendocs-list-digest', 'digest-1');
  const doc = {
    visibilityState: 'visible',
    readyState: 'complete',
    activeElement: null,
    getElementById: (id) => {
      if (id === 'the-list') return fakeTbody;
      if (id === 'posts-filter') return postsFilter;
      if (id === 'bulk-edit') {
        return bulkEditVisible
          ? { style: { display: '' }, offsetParent: {} }
          : { style: { display: 'none' }, offsetParent: null };
      }
      return null;
    },
    querySelector: (sel) => {
      if (sel === '#the-list tr.inline-editor') return inlineEditorOpen ? {} : null;
      if (sel === '#inline_42 .gutendocs_base_hash') return fakeHashEl;
      if (sel === '[data-gutendocs-list-digest]') return liveDigestEl;
      if (sel === '.wrap .wp-header-end') return headerEnd;
      if (sel.startsWith('.')) {
        const cls = sel.slice(1);
        return wrapChildren.find((n) => String(n.className).split(/\s+/).includes(cls)) ?? null;
      }
      return null;
    },
    querySelectorAll: () => [],
    createElement: (tag) => makeNoticeNode(tag),
    createDocumentFragment: () => ({ nodes: [], appendChild(n) { this.nodes.push(n); } }),
    importNode: (n) => n,
    addEventListener(type, fn) {
      const list = listeners.get(`doc:${type}`) ?? [];
      list.push(fn);
      listeners.set(`doc:${type}`, list);
    },
    dispatchEvent(evt) {
      events.push(evt);
      for (const fn of [...(listeners.get(`doc:${evt.type}`) ?? [])]) fn(evt);
      return true;
    },
  };

  let resolveDeferredFetch = null;
  let deferNextFetch = false;
  let seqVal = 1;
  let seqFetches = 0;

  const win = {
    location: { href: 'http://example.invalid/wp-admin/edit.php?post_type=page' },
    scrollX: 0,
    scrollY: 0,
    scrollTo() {},
    document: doc,
    setTimeout(fn, delay) {
      const id = nextTimerId++;
      timerDelays.push(delay);
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    addEventListener(type, fn) {
      const list = listeners.get(`win:${type}`) ?? [];
      list.push(fn);
      listeners.set(`win:${type}`, list);
    },
    fetch: async (url, opts = {}) => {
      if (url === '/_gutendocs/fs-seq') {
        seqFetches += 1;
        return { ok: true, json: async () => ({ seq: seqVal }) };
      }
      fetchCalls += 1;
      fetchRequests.push({ url, opts });
      const buildResponse = () => {
        const diagHtml = nextDiagText
          ? `<div class="notice notice-error gutendocs-list-diagnostics-notice" data-gutendocs-diagnostics="1">${nextDiagText}</div>`
          : '';
        return {
          ok: true,
          text: async () =>
            `<html><body>${diagHtml}<span data-gutendocs-list-digest="${nextDigest}"></span><tbody id="the-list">${nextHtmlRows.join(',')}</tbody></body></html>`,
        };
      };
      if (deferNextFetch) {
        deferNextFetch = false;
        return new Promise((resolve) => {
          resolveDeferredFetch = () => resolve(buildResponse());
        });
      }
      return buildResponse();
    },
  };

  class MockDOMParser {
    parseFromString(html) {
      const match = html.match(/<tbody id="the-list">([^<]*)<\/tbody>/);
      const rows = match && match[1] ? match[1].split(',') : [];
      const digestMatch = html.match(/data-gutendocs-list-digest="([^"]*)"/);
      const diagMatch = html.match(/<div class="notice notice-error gutendocs-list-diagnostics-notice"[^>]*>([^<]*)<\/div>/);
      const diagNode = diagMatch
        ? Object.assign(makeNoticeNode('div'), {
            className: 'notice notice-error gutendocs-list-diagnostics-notice',
            textContent: diagMatch[1],
          })
        : null;
      return {
        getElementById: (id) => (id === 'the-list' ? { childNodes: rows } : null),
        querySelector: (sel) => {
          if (sel === '[data-gutendocs-list-digest]') {
            return digestMatch ? { getAttribute: () => digestMatch[1] } : null;
          }
          if (sel === '.gutendocs-list-diagnostics-notice') return diagNode;
          return null;
        },
      };
    }
  }
  class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }
  class MockMutationObserver {
    constructor(cb) {
      mutationCallback = cb;
    }
    observe() {}
  }

  const sandbox = {
    window: win,
    document: doc,
    DOMParser: MockDOMParser,
    CustomEvent: MockCustomEvent,
    MutationObserver: MockMutationObserver,
    encodeURIComponent,
    Promise,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Math,
    JSON,
    gutendocsListSyncState: { postType: 'page', initialDigest: 'digest-1', pollInterval: 2000, fsSeqUrl: '/_gutendocs/fs-seq' },
  };

  const ctx = vm.createContext(sandbox);
  vm.runInContext(ADMIN_COMMON_SOURCE, ctx, { filename: ADMIN_COMMON_JS });
  vm.runInContext(LIST_SYNC_SOURCE, ctx, { filename: LIST_SYNC_JS });
  const sync = win.gutendocsListSync;
  assert.ok(sync);
  assert.equal(timers.size, 1, 'initial poll timer must be scheduled');

  const listenerEvents = [];
  sync.onRefresh((payload) => listenerEvents.push(payload));

  // beginReorder pauses timer and defers pollNow
  sync.beginReorder();
  assert.equal(timers.size, 0, 'beginReorder must clear active poll timer');
  await sync.pollNow();
  assert.equal(fetchCalls, 0, 'pollNow must defer while reorder is busy');

  // endReorder(digest-2) fetches window.location.href ONCE with X-Gutendocs-Skip-Reconcile: 1, swaps #the-list, and fires events
  const ok = await sync.endReorder('digest-2', { skipFocusRestore: true });
  assert.equal(ok, true);
  assert.equal(fetchCalls, 1);
  assert.equal(fetchRequests.at(-1).url, win.location.href);
  assert.equal(fetchRequests.at(-1).opts.headers?.['X-Gutendocs-Skip-Reconcile'], '1');
  assert.equal(swapCount, 1);
  assert.deepEqual(fakeTbody.childNodes, ['row-after']);
  assert.equal(sync.getDigest(), 'digest-2');
  assert.equal(listenerEvents.length, 1);
  assert.equal(listenerEvents[0].digest, 'digest-2');
  assert.equal(events.some((e) => e.type === 'gutendocs:list-refreshed' && e.detail.digest === 'digest-2'), true);

  // Subsequent pollNow records fs-seq = 1, fetches edit.php once (without Skip-Reconcile), and skips DOM swap when digest matches
  await sync.pollNow();
  assert.equal(fetchCalls, 2);
  assert.equal(fetchRequests.at(-1).opts.headers?.['X-Gutendocs-Skip-Reconcile'], undefined);
  assert.equal(swapCount, 1);

  // Unchanged fs-seq skips edit.php completely; bumping fs-seq wakes immediately and syncs native admin_notices diagnostics
  const seqBeforeIdle = seqFetches;
  await sync.pollNow();
  assert.equal(seqFetches, seqBeforeIdle + 1);
  assert.equal(fetchCalls, 2, 'unchanged fs-seq must skip edit.php fetch');

  seqVal += 1;
  nextDiagText = 'pages/broken.md:1:1 - Invalid frontmatter';
  await sync.pollNow();
  assert.equal(fetchCalls, 3, 'bumped fs-seq must immediately fetch edit.php');
  assert.equal(wrapChildren.some((n) => n.className.includes('gutendocs-list-diagnostics-notice') && n.textContent.includes('pages/broken.md')), true);
  seqVal += 1;
  nextDiagText = '';
  await sync.pollNow();
  assert.equal(wrapChildren.some((n) => n.className.includes('gutendocs-list-diagnostics-notice')), false);

  // Cancel path with deferred external change flushes pollNow on endReorder(null)
  seqVal += 1;
  nextDigest = 'digest-3';
  nextHtmlRows = ['row-external'];
  const fetchBeforeCancel = fetchCalls;
  sync.beginReorder();
  await sync.pollNow();
  assert.equal(fetchCalls, fetchBeforeCancel, 'deferred poll must not fetch during active drag');
  await sync.endReorder(null);
  assert.equal(fetchCalls, fetchBeforeCancel + 1, 'endReorder(null) must flush deferred poll with a single edit.php fetch');
  assert.equal(sync.getDigest(), 'digest-3');
  assert.deepEqual(fakeTbody.childNodes, ['row-external']);

  // Forced refresh path fetches edit.php once and swaps #the-list
  seqVal += 1;
  nextDigest = 'digest-4';
  nextHtmlRows = ['row-forced'];
  const fetchBeforeForced = fetchCalls;
  sync.beginReorder();
  await sync.endReorder(null, { forceRefresh: true, skipFocusRestore: true });
  assert.equal(fetchCalls, fetchBeforeForced + 1);
  assert.equal(sync.getDigest(), 'digest-4');
  assert.deepEqual(fakeTbody.childNodes, ['row-forced']);
  assert.equal(listenerEvents.at(-1).digest, 'digest-4');
  assert.equal(listenerEvents.at(-1).source, 'refresh');

  // Shared showNotice / clearNotice renders outside #the-list via textContent and replaces existing notice
  sync.showNotice('First alert', { className: 'gutendocs-po-notice', dataAttr: 'data-gutendocs-po-notice' });
  assert.equal(wrapChildren.length, 1);
  assert.equal(wrapChildren[0].getAttribute('role'), 'alert');
  assert.equal(wrapChildren[0].getAttribute('aria-live'), 'assertive');
  assert.equal(wrapChildren[0].getAttribute('data-gutendocs-po-notice'), '1');
  assert.equal(wrapChildren[0].children[0].textContent, 'First alert');
  sync.showNotice('Second alert <raw>', { className: 'gutendocs-po-notice', dataAttr: 'data-gutendocs-po-notice' });
  assert.equal(wrapChildren.length, 1);
  assert.equal(wrapChildren[0].children[0].textContent, 'Second alert <raw>');
  sync.clearNotice('.gutendocs-po-notice');
  assert.equal(wrapChildren.length, 0);

  // Focused #posts-filter toolbar controls defer normal polls, but allowDuringReorder refreshes succeed
  for (const focusedEl of [searchInput, bulkSelect]) {
    doc.activeElement = focusedEl;
    const prevFetch = fetchCalls;
    const prevSwap = swapCount;
    seqVal += 1;
    nextDigest = 'digest-5';
    nextHtmlRows = ['row-toolbar-reorder'];

    await sync.pollNow();
    assert.equal(swapCount, prevSwap, 'normal poll must defer DOM swap while toolbar control is focused');

    sync.beginReorder();
    const toolbarOk = await sync.endReorder('digest-5', { skipFocusRestore: true });
    assert.equal(toolbarOk, true);
    assert.equal(fetchCalls, prevFetch + 2);
    assert.equal(swapCount, prevSwap + 1);
    assert.equal(sync.getDigest(), 'digest-5');
    assert.deepEqual(fakeTbody.childNodes, ['row-toolbar-reorder']);
  }
  doc.activeElement = null;

  // Active inline-edit or visible bulk-edit still blocks allowDuringReorder refreshes
  inlineEditorOpen = true;
  let blockedFetch = fetchCalls;
  let blockedSwap = swapCount;
  sync.beginReorder();
  assert.equal(await sync.endReorder('digest-6', { skipFocusRestore: true }), false);
  assert.equal(fetchCalls, blockedFetch);
  assert.equal(swapCount, blockedSwap);
  inlineEditorOpen = false;

  bulkEditVisible = true;
  blockedFetch = fetchCalls;
  blockedSwap = swapCount;
  sync.beginReorder();
  assert.equal(await sync.endReorder('digest-6', { skipFocusRestore: true }), false);
  assert.equal(fetchCalls, blockedFetch);
  assert.equal(swapCount, blockedSwap);
  bulkEditVisible = false;

  // In-flight pollList() aborted by mid-request pause sets needsRefresh so endReorder(null) flushes immediately
  seqVal += 1;
  deferNextFetch = true;
  const inflightFetchBefore = fetchCalls;
  const inflightSwapBefore = swapCount;
  nextDigest = 'digest-inflight';
  nextHtmlRows = ['row-inflight'];
  const inflightPromise = sync.pollNow();
  await new Promise((r) => setImmediate(r));
  assert.equal(typeof resolveDeferredFetch, 'function');
  sync.beginReorder();
  resolveDeferredFetch();
  resolveDeferredFetch = null;
  assert.equal(await inflightPromise, false);
  assert.equal(swapCount, inflightSwapBefore);

  await sync.endReorder(null);
  assert.equal(fetchCalls, inflightFetchBefore + 2);
  assert.equal(swapCount, inflightSwapBefore + 1);
  assert.equal(sync.getDigest(), 'digest-inflight');
  assert.deepEqual(fakeTbody.childNodes, ['row-inflight']);

  // observeQuickEditLifecycle() populates gutendocs_base_hash on editorRow even without inlineEditPost.edit
  // and defers external updates at baseIntervalMs (no 300ms poll storm) until Quick Edit closes.
  const submitCell = makeNoticeNode('div');
  let hashInput = null;
  inlineEditorOpen = true;
  observedEditorRow = {
    id: 'edit-42',
    querySelector: (sel) => {
      if (sel === 'input[name="gutendocs_base_hash"]') return hashInput;
      if (sel === '.submit') {
        return {
          appendChild(node) {
            if (node.name === 'gutendocs_base_hash') hashInput = node;
            return submitCell.appendChild(node);
          },
        };
      }
      return null;
    },
  };
  assert.equal(typeof mutationCallback, 'function');
  mutationCallback();
  assert.ok(hashInput);
  assert.equal(hashInput.type, 'hidden');
  assert.equal(hashInput.name, 'gutendocs_base_hash');
  assert.equal(hashInput.value, 'e'.repeat(64));

  seqVal += 1;
  nextDigest = 'digest-while-qe';
  nextHtmlRows = ['row-after-qe'];
  const delaysStart = timerDelays.length;
  const fetchStart = fetchCalls;
  const swapStart = swapCount;

  assert.equal(await sync.pollNow(), false);
  assert.equal(fetchCalls, fetchStart + 1);
  assert.equal(swapCount, swapStart);
  assert.equal(timerDelays.at(-1), 2000);

  // Repeated poll while Quick Edit stays open skips extra edit.php fetch and never drops below baseIntervalMs
  assert.equal(await sync.pollNow(), false);
  assert.equal(fetchCalls, fetchStart + 1);
  assert.equal(swapCount, swapStart);
  assert.equal(timerDelays.slice(delaysStart).every((d) => d >= 2000), true);

  // Closing Quick Edit flushes the deferred refresh immediately without manual pollNow()
  const swapDone = new Promise((resolve) => { onSwap = resolve; });
  inlineEditorOpen = false;
  observedEditorRow = null;
  mutationCallback();
  await swapDone;
  await new Promise((r) => setImmediate(r));
  assert.equal(fetchCalls, fetchStart + 2);
  assert.equal(swapCount, swapStart + 1);
  assert.equal(sync.getDigest(), 'digest-while-qe');
  assert.deepEqual(fakeTbody.childNodes, ['row-after-qe']);

  for (const fn of listeners.get('win:beforeunload') ?? []) fn();
  assert.equal(timers.size, 0);
});

test('page-ordering.js renders contextual buttons only, ignores interactive clicks, uses before/after zones only, marks cross-parent/circular drops invalid, and cancels drag on window blur', async () => {
  function makeClassList(initial = []) {
    const set = new Set(initial);
    return {
      add: (...names) => names.forEach((n) => set.add(n)),
      remove: (...names) => names.forEach((n) => set.delete(n)),
      contains: (n) => set.has(n),
      replaceFrom(value) {
        set.clear();
        for (const n of String(value || '').split(/\s+/).filter(Boolean)) set.add(n);
      },
      toString: () => [...set].join(' '),
      toggle(n, force) {
        if (force === undefined) {
          if (set.has(n)) { set.delete(n); return false; }
          set.add(n); return true;
        }
        if (force) set.add(n); else set.delete(n);
        return Boolean(force);
      },
    };
  }

  function makeEl(tagName, id = '', classes = [], textContent = '') {
    const listeners = new Map();
    const attrs = new Map();
    const classList = makeClassList(classes);
    const el = {
      tagName: String(tagName).toUpperCase(),
      id,
      classList,
      get className() { return classList.toString(); },
      set className(v) { classList.replaceFrom(v); },
      dataset: {},
      style: {},
      get textContent() { return textContent; },
      set textContent(v) {
        textContent = String(v ?? '');
        if (textContent === '') {
          for (const c of this.children) c.parentNode = null;
          this.children = [];
        }
      },
      disabled: false,
      title: '',
      children: [],
      parentNode: null,
      get firstChild() { return this.children[0] ?? null; },
      appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) { this.children.splice(idx, 1); child.parentNode = null; }
        return child;
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      removeAttribute(k) { attrs.delete(k); },
      addEventListener(type, fn) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      dispatch(type, evt = {}) {
        for (const fn of [...(listeners.get(type) ?? [])]) fn({ preventDefault() {}, stopPropagation() {}, ...evt });
      },
      contains(target) {
        if (target === this) return true;
        return this.children.some((c) => c.contains(target));
      },
      matches(single) {
        const s = single.trim();
        if (s === 'a' || s === 'button' || s === 'input' || s === 'select' || s === 'textarea' || s === 'label') {
          return this.tagName === s.toUpperCase();
        }
        if (s === '.wp-list-table' || s === '.row-actions' || s === '.inline-editor' || s === '.check-column' || s === '.toggle-row' || s === '.gutendocs-po-btn' || s === '.gutendocs-po-controls') {
          return this.classList.contains(s.slice(1));
        }
        if (s === 'tr.iedit[id^="post-"]') {
          return this.tagName === 'TR' && this.classList.contains('iedit') && this.id.startsWith('post-');
        }
        if (s === 'tr.inline-editor') {
          return this.tagName === 'TR' && this.classList.contains('inline-editor');
        }
        if (s.startsWith('.')) return this.classList.contains(s.slice(1));
        return false;
      },
      closest(sel) {
        const parts = sel.split(',').map((s) => s.trim());
        let cur = this;
        while (cur) {
          if (parts.some((p) => cur.matches(p))) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 600, bottom: 420, width: 600, height: 420 }),
      querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; },
      querySelectorAll(sel) {
        const parts = sel.split(',').map((s) => s.trim());
        const out = [];
        const matchSimple = (node, p) => {
          if (p.startsWith('#inline_') && p.includes(' ')) {
            const [inlineId, childSel] = p.slice(1).split(' ');
            return node.parentNode?.id === inlineId && matchSimple(node, childSel);
          }
          if (p.startsWith('#post-') && p.includes(' ')) {
            const [postId, childSel] = p.slice(1).split(' ');
            let anc = node.parentNode;
            while (anc) {
              if (anc.id === postId) return matchSimple(node, childSel);
              anc = anc.parentNode;
            }
            return false;
          }
          const attrMatch = /^\[data-gutendocs-po-action="([^"]+)"\]$/.exec(p);
          if (attrMatch) return node.dataset.gutendocsPoAction === attrMatch[1];
          if (p === '[data-gutendocs-drag-handle]') return node.getAttribute('data-gutendocs-drag-handle') !== null;
          return node.matches(p);
        };
        const walk = (node) => {
          for (const child of node.children) {
            if (parts.some((p) => matchSimple(child, p))) out.push(child);
            walk(child);
          }
        };
        walk(this);
        return out;
      },
      focus() { focusTarget = this; },
    };
    return el;
  }

  let focusTarget = null;
  const table = makeEl('table', '', ['wp-list-table']);
  const tbody = makeEl('tbody', 'the-list');
  table.appendChild(tbody);

  const rowRefs = new Map();
  const rowsSpec = [
    [1, 'First', 0],
    [5, 'Only Child', 1],
    [2, 'Second', 0],
    [6, 'Child A', 2],
    [7, 'Child B', 2],
    [3, 'Third', 0],
    [4, 'Fourth', 0],
  ];
  rowsSpec.forEach(([id, title, parentId], idx) => {
    const row = makeEl('tr', `post-${id}`, ['iedit']);
    row.getBoundingClientRect = () => ({ left: 0, top: idx * 60, right: 600, bottom: (idx + 1) * 60, width: 600, height: 60 });
    const checkCell = makeEl('th', '', ['check-column']);
    const checkbox = makeEl('input');
    checkCell.appendChild(checkbox);
    const cell = makeEl('th', '', ['title', 'column-title']);
    cell.setAttribute('scope', 'row');
    const titleLink = makeEl('a', '', ['row-title'], title);
    const rowActions = makeEl('div', '', ['row-actions']);
    const actionBtn = makeEl('button', '', ['editinline'], 'Quick Edit');
    rowActions.appendChild(actionBtn);
    const inline = makeEl('div', `inline_${id}`);
    inline.appendChild(makeEl('div', '', ['post_title'], title));
    inline.appendChild(makeEl('div', '', ['post_parent'], String(parentId)));
    cell.appendChild(titleLink);
    cell.appendChild(rowActions);
    cell.appendChild(inline);
    const dateCell = makeEl('td', '', ['column-date'], '2026/12/25');
    row.appendChild(checkCell);
    row.appendChild(cell);
    row.appendChild(dateCell);
    tbody.appendChild(row);
    rowRefs.set(id, { row, titleLink, checkbox, actionBtn, dateCell, cell });
  });

  const body = makeEl('body');
  body.appendChild(table);
  const byId = new Map([['the-list', tbody]]);

  const doc = {
    body,
    activeElement: null,
    getElementById: (id) => byId.get(id) ?? null,
    querySelector: (sel) => body.querySelector(sel),
    createElement: (tag) => makeEl(tag),
    createElementNS: (_ns, tag) => makeEl(tag),
  };

  const winListeners = new Map();
  const win = {
    addEventListener(type, fn) {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatch(type, evt = {}) {
      for (const fn of [...(winListeners.get(type) ?? [])]) fn({ preventDefault() {}, stopPropagation() {}, ...evt });
    },
    setTimeout: () => 1,
  };

  let beginCalls = 0;
  const endCalls = [];
  const showNoticeCalls = [];
  const clearNoticeCalls = [];
  let apiCalls = 0;
  win.gutendocsListSync = {
    getDigest: () => 'd1',
    beginReorder: () => { beginCalls += 1; },
    endReorder: (digest) => { endCalls.push(digest); return Promise.resolve(true); },
    showNotice: (message, opts) => { showNoticeCalls.push({ message, opts }); },
    clearNotice: (selector) => { clearNoticeCalls.push(selector); },
    onRefresh: () => () => {},
  };

  const sandbox = {
    window: win,
    document: doc,
    Math,
    Object,
    Array,
    String,
    Number,
    Boolean,
    parseInt,
    gutendocsPageOrderingState: { postType: 'page', reorderPath: '/gutendocs/v1/list/page/reorder', strings: {} },
    wp: {
      apiFetch: async () => { apiCalls += 1; return { status: 'ok', digest: 'd2' }; },
    },
  };

  vm.runInContext(PAGE_ORDERING_SOURCE, vm.createContext(sandbox), { filename: PAGE_ORDERING_JS });

  // Legacy chrome removed; zero disabled move buttons
  assert.equal(body.querySelector('.gutendocs-po-handle'), null);
  assert.equal(body.querySelector('[data-gutendocs-drag-handle]'), null);
  assert.equal(body.querySelector('.gutendocs-po-drag-badge'), null);
  assert.equal(tbody.querySelectorAll('.gutendocs-po-btn').some((b) => b.disabled), false);

  const actionsOf = (id) =>
    rowRefs.get(id).row.querySelectorAll('.gutendocs-po-btn').map((b) => b.dataset.gutendocsPoAction);
  assert.equal(rowRefs.get(5).row.querySelector('.gutendocs-po-controls'), null);
  assert.deepEqual(actionsOf(6), ['down']);
  assert.deepEqual(actionsOf(7), ['up']);
  assert.deepEqual(actionsOf(1), ['down', 'bottom']);
  assert.deepEqual(actionsOf(2), ['up', 'down', 'bottom']);
  assert.deepEqual(actionsOf(3), ['top', 'up', 'down']);
  assert.deepEqual(actionsOf(4), ['top', 'up']);

  // Interactive clicks never start row dragging
  const r1 = rowRefs.get(1);
  const r1Controls = r1.row.querySelector('.gutendocs-po-controls');
  const r1DownBtn = r1.row.querySelector('[data-gutendocs-po-action="down"]');
  for (const interactive of [r1.titleLink, r1.checkbox, r1.actionBtn, r1Controls, r1DownBtn]) {
    tbody.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 10, clientY: 10, target: interactive });
    win.dispatch('pointermove', { pointerId: 1, clientX: 30, clientY: 90 });
    win.dispatch('pointerup', { pointerId: 1, clientX: 30, clientY: 90 });
  }
  assert.equal(beginCalls, 0);
  assert.equal(tbody.classList.contains('gutendocs-po-dragging'), false);

  // Native row drag from non-interactive .column-date cell activates, uses before/after (never inside), and cancels on blur
  const r3 = rowRefs.get(3);
  tbody.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 400, clientY: 30, target: r1.dateCell });
  win.dispatch('pointermove', { pointerId: 1, clientX: 410, clientY: 310 });

  assert.equal(beginCalls, 1);
  assert.equal(tbody.classList.contains('gutendocs-po-dragging'), true);
  assert.equal(body.querySelector('.gutendocs-po-drag-badge'), null);
  assert.equal(r3.row.getAttribute('data-gutendocs-drop-position'), 'before');
  assert.equal(r3.row.getAttribute('data-gutendocs-drop-label'), null);
  assert.equal(r3.cell.tagName, 'TH');
  assert.equal(r3.cell.getAttribute('scope'), 'row');
  assert.equal(r3.cell.classList.contains('gutendocs-po-title-cell'), true);
  assert.equal(r3.cell.getAttribute('data-gutendocs-drop-label'), null);

  win.dispatch('pointermove', { pointerId: 1, clientX: 410, clientY: 330 });
  assert.equal(r3.row.getAttribute('data-gutendocs-drop-position'), 'after');
  assert.equal(r3.row.getAttribute('data-gutendocs-drop-label'), null);

  win.dispatch('blur');

  assert.equal(tbody.classList.contains('gutendocs-po-dragging'), false);
  assert.equal(r3.row.getAttribute('data-gutendocs-drop-position'), null);
  assert.equal(r3.row.getAttribute('data-gutendocs-drop-label'), null);
  assert.equal(r3.cell.getAttribute('data-gutendocs-drop-label'), null);
  assert.deepEqual(endCalls, [null]);
  assert.equal(focusTarget, r1.titleLink);
  assert.equal(apiCalls, 0);

  win.dispatch('pointerup', { pointerId: 1, clientX: 410, clientY: 330 });
  assert.deepEqual(endCalls, [null]);
  assert.equal(apiCalls, 0);

  // Invalid cross-parent (r1 onto r6) and circular (r1 onto descendant r5) drops mark target invalid and delegate alert without API call
  for (const [pointerId, targetId, clientY] of [
    [2, 6, 210],
    [3, 5, 90],
  ]) {
    const targetRef = rowRefs.get(targetId);
    tbody.dispatch('pointerdown', { button: 0, pointerId, clientX: 400, clientY: 30, target: r1.dateCell });
    win.dispatch('pointermove', { pointerId, clientX: 410, clientY });
    assert.equal(targetRef.row.getAttribute('data-gutendocs-drop-position'), 'invalid');
    win.dispatch('pointerup', { pointerId, clientX: 410, clientY });
  }
  assert.equal(showNoticeCalls.length, 2);
  assert.equal(showNoticeCalls[0].opts.className, 'gutendocs-po-notice');
  assert.equal(showNoticeCalls[0].opts.dataAttr, 'data-gutendocs-po-notice');
  assert.equal(body.querySelector('.gutendocs-po-notice'), null);
  assert.equal(apiCalls, 0);
  assert.deepEqual(endCalls, [null, null, null]);

  // Valid move clears notice via listSync.clearNotice and never adds .gutendocs-po-moved
  tbody.dispatch('click', { target: r1DownBtn });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(clearNoticeCalls.includes('.gutendocs-po-notice'), true);
  assert.equal(apiCalls, 1);
  assert.equal(endCalls.at(-1), 'd2');
  assert.equal(tbody.querySelectorAll('.gutendocs-po-moved').length, 0);
});
