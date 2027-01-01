<?php
/**
 * Gutendocs WordPress Bridge (Must-Use Plugin)
 *
 * License: MIT
 * SPDX-License-Identifier: MIT
 *
 * Isolated WordPress integration for Gutendocs. Communicates with the
 * Node.js Gutendocs runtime exclusively across the private mounted file IPC
 * directory outside the webroot.
 */

defined( 'ABSPATH' ) || exit;

define( 'GUTENDOCS_BRIDGE_DIR', __DIR__ );
if ( ! defined( 'GUTENDOCS_IPC_CONFIG_PATH' ) ) {
	define( 'GUTENDOCS_IPC_CONFIG_PATH', '/gutendocs-ipc/bridge-config.json' );
}

function gutendocs_bridge_url( string $path = '' ): string {
	return gutendocs_mu_plugin_url( 'gutendocs-bridge/' . ltrim( $path, '/' ) );
}

function gutendocs_bridge_config(): array {
	static $config = null;
	if ( is_array( $config ) ) {
		return $config;
	}
	if ( ! is_readable( GUTENDOCS_IPC_CONFIG_PATH ) ) {
		$config = array();
		return $config;
	}
	$raw     = file_get_contents( GUTENDOCS_IPC_CONFIG_PATH );
	$decoded = is_string( $raw ) ? json_decode( $raw, true ) : null;
	$config  = is_array( $decoded ) ? $decoded : array();
	return $config;
}

function gutendocs_bridge_mode(): string {
	$config = gutendocs_bridge_config();
	return isset( $config['mode'] ) && is_string( $config['mode'] ) ? $config['mode'] : 'build';
}

function gutendocs_is_importing(): bool {
	return ! empty( $GLOBALS['gutendocs_importing'] );
}

function gutendocs_valid_document_statuses(): array {
	return array( 'publish', 'draft', 'private', 'pending', 'future' );
}

function gutendocs_normalize_post_status( $raw ): string {
	$status = is_string( $raw ) ? trim( $raw ) : '';
	return in_array( $status, gutendocs_valid_document_statuses(), true ) ? $status : 'publish';
}

function gutendocs_is_future_mysql_date( string $date_gmt, string $date_local = '', ?int $threshold_ts = null ): bool {
	$cutoff = $threshold_ts ?? time();
	$gmt    = trim( $date_gmt );
	if ( '' !== $gmt && '0000-00-00 00:00:00' !== $gmt ) {
		$ts = strtotime( $gmt . ' UTC' );
		if ( false !== $ts ) {
			return $ts > $cutoff;
		}
	}
	$local = trim( $date_local );
	if ( '' !== $local && '0000-00-00 00:00:00' !== $local ) {
		$converted = get_gmt_from_date( $local );
		$ts        = '' !== $converted ? strtotime( $converted . ' UTC' ) : false;
		if ( false !== $ts ) {
			return $ts > $cutoff;
		}
	}
	return false;
}

function gutendocs_post_has_future_date( WP_Post $post ): bool {
	return 'future' === $post->post_status
		|| gutendocs_is_future_mysql_date( (string) $post->post_date_gmt, (string) $post->post_date );
}

function gutendocs_apply_status_date_fields(
	array &$postarr,
	string $post_status,
	?WP_Post $existing = null,
	?string $future_date_gmt = null,
	?string $explicit_date_gmt = null
): void {
	$authored_gmt = function_exists( 'gutendocs_normalize_mysql_datetime' )
		? gutendocs_normalize_mysql_datetime( $explicit_date_gmt )
		: ( is_string( $explicit_date_gmt ) && '' !== trim( $explicit_date_gmt ) && '0000-00-00 00:00:00' !== trim( $explicit_date_gmt ) ? trim( $explicit_date_gmt ) : null );
	if ( null !== $authored_gmt ) {
		$postarr['post_date']     = get_date_from_gmt( $authored_gmt );
		$postarr['post_date_gmt'] = $authored_gmt;
		$postarr['edit_date']     = true;
		return;
	}
	if ( 'future' === $post_status ) {
		$future_gmt               = $future_date_gmt ?? gmdate( 'Y-m-d H:i:s', time() + 31536000 );
		$postarr['post_date']     = get_date_from_gmt( $future_gmt );
		$postarr['post_date_gmt'] = $future_gmt;
		$postarr['edit_date']     = true;
		return;
	}
	if ( $existing instanceof WP_Post && gutendocs_post_has_future_date( $existing ) ) {
		$postarr['post_date']     = current_time( 'mysql' );
		$postarr['post_date_gmt'] = current_time( 'mysql', true );
		$postarr['edit_date']     = true;
	}
}

require_once GUTENDOCS_BRIDGE_DIR . '/includes/ipc.php';
require_once GUTENDOCS_BRIDGE_DIR . '/includes/auth.php';
require_once GUTENDOCS_BRIDGE_DIR . '/includes/portable-refs.php';
require_once GUTENDOCS_BRIDGE_DIR . '/includes/import.php';
require_once GUTENDOCS_BRIDGE_DIR . '/includes/document-metadata.php';

add_action( 'init', 'gutendocs_register_content_types', 99 );
add_action( 'init', 'gutendocs_register_blocks', 20 );
add_filter( 'wp_revisions_to_keep', '__return_zero', 999 );
add_filter( 'do_redirect_guess_404_permalink', '__return_false' );
add_filter( 'page_link', 'gutendocs_filter_canonical_permalink', 20, 2 );
add_filter( 'post_link', 'gutendocs_filter_canonical_permalink', 20, 2 );
add_filter( 'post_type_link', 'gutendocs_filter_canonical_permalink', 20, 2 );
add_filter( 'document_title', 'gutendocs_filter_document_title', 20 );

function gutendocs_managed_singular_document_title(): ?string {
	if ( is_admin() || ! function_exists( 'is_singular' ) || ! is_singular() ) {
		return null;
	}
	$post_id = function_exists( 'get_queried_object_id' ) ? (int) get_queried_object_id() : 0;
	if ( $post_id <= 0 ) {
		return null;
	}
	$overrides = get_post_meta( $post_id, '_gutendocs_overrides', true );
	if ( is_array( $overrides ) && is_string( $overrides['seo']['title'] ?? null ) && '' !== trim( $overrides['seo']['title'] ) ) {
		return $overrides['seo']['title'];
	}
	return function_exists( 'gutendocs_get_post_meta_if_set' )
		? gutendocs_get_post_meta_if_set( $post_id, '_gutendocs_pattern_title' )
		: null;
}

function gutendocs_filter_document_title( string $title ): string {
	$doc_title = gutendocs_managed_singular_document_title();
	if ( null === $doc_title ) {
		return $title;
	}
	return function_exists( 'esc_html' ) ? esc_html( $doc_title ) : htmlspecialchars( $doc_title, ENT_QUOTES, 'UTF-8' );
}

function gutendocs_find_active_edit_post_by_route( string $request_route ): ?WP_Post {
	$found = get_posts(
		array(
			'post_type'              => gutendocs_public_post_types(),
			'post_status'            => gutendocs_valid_document_statuses(),
			'meta_key'               => '_gutendocs_route',
			'meta_value'             => $request_route,
			'posts_per_page'         => 1,
			'update_post_term_cache' => false,
			'suppress_filters'       => true,
		)
	);
	if ( ! empty( $found ) && $found[0] instanceof WP_Post ) {
		return $found[0];
	}
	return null;
}

function gutendocs_guess_post_type_for_route( string $request_route ): string {
	$trimmed = trim( $request_route, '/' );
	$first   = '' !== $trimmed ? explode( '/', $trimmed )[0] : '';
	$config  = gutendocs_bridge_config();
	foreach ( (array) ( $config['contentTypes'] ?? array() ) as $ct ) {
		$folder = isset( $ct['folder'] ) ? trim( (string) $ct['folder'], '/' ) : '';
		$type   = isset( $ct['type'] ) ? (string) $ct['type'] : '';
		if ( '' !== $first && '' !== $folder && '' !== $type && $first === $folder ) {
			return $type;
		}
	}
	return 'page';
}

function gutendocs_is_reconcilable_frontend_request( WP $wp ): bool {
	if ( is_admin() || ( defined( 'REST_REQUEST' ) && REST_REQUEST ) || wp_doing_ajax() || wp_doing_cron() ) {
		return false;
	}
	$method = strtoupper( (string) ( $_SERVER['REQUEST_METHOD'] ?? 'GET' ) );
	if ( 'GET' !== $method && 'HEAD' !== $method ) {
		return false;
	}
	if ( ! empty( $wp->query_vars['rest_route'] ) || ! empty( $wp->query_vars['feed'] ) ) {
		return false;
	}
	$req = ltrim( (string) $wp->request, '/' );
	if ( 'wp-json' === $req || 0 === strpos( $req, 'wp-json/' ) ) {
		return false;
	}
	if ( '' !== $req && preg_match( '/\.[a-z0-9]{1,8}$/i', $req ) ) {
		return false;
	}
	return true;
}

// Resolve canonical Gutendocs routes directly in both build (published-only) and edit (active-theme View) modes.
add_action(
	'parse_request',
	static function ( WP $wp ): void {
		if ( is_admin() || ! empty( $wp->query_vars['rest_route'] ) ) {
			return;
		}
		$is_edit = 'edit' === gutendocs_bridge_mode();

		if (
			$is_edit &&
			function_exists( 'gutendocs_local_frontend_handle_parse_request' ) &&
			gutendocs_local_frontend_handle_parse_request( $wp )
		) {
			return;
		}

		if ( '' === $wp->request ) {
			$requested_id = (int) ( $wp->query_vars['page_id'] ?? $wp->query_vars['p'] ?? $wp->query_vars['preview_id'] ?? 0 );
			if ( $requested_id > 0 ) {
				if ( $is_edit && gutendocs_is_reconcilable_frontend_request( $wp ) && function_exists( 'gutendocs_refresh_single_post_from_disk' ) ) {
					gutendocs_refresh_single_post_from_disk( $requested_id );
				}
				return;
			}
			$home_id = (int) get_option( 'page_on_front', 0 );
			if ( $home_id > 0 ) {
				if ( $is_edit && gutendocs_is_reconcilable_frontend_request( $wp ) && function_exists( 'gutendocs_refresh_single_post_from_disk' ) ) {
					$ref = gutendocs_refresh_single_post_from_disk( $home_id );
					if ( 'missing' === ( $ref['status'] ?? '' ) && function_exists( 'gutendocs_reconcile_post_type_from_disk' ) ) {
						gutendocs_reconcile_post_type_from_disk( 'page' );
					}
				}
				return;
			}
			$request_route = '/';
		} else {
			$request_route = gutendocs_normalize_route( (string) $wp->request );
		}

		$post_id   = 0;
		$post_type = 'page';

		if ( ! $is_edit ) {
			$route_map = get_option( 'gutendocs_route_map', array() );
			if ( is_array( $route_map ) && isset( $route_map[ $request_route ] ) ) {
				$entry     = $route_map[ $request_route ];
				$post_id   = isset( $entry['id'] ) ? (int) $entry['id'] : 0;
				$post_type = isset( $entry['type'] ) ? (string) $entry['type'] : 'page';
			}
		} else {
			$can_reconcile = gutendocs_is_reconcilable_frontend_request( $wp );
			$matched       = gutendocs_find_active_edit_post_by_route( $request_route );
			if ( $can_reconcile && $matched instanceof WP_Post && function_exists( 'gutendocs_refresh_single_post_from_disk' ) ) {
				$ref = gutendocs_refresh_single_post_from_disk( (int) $matched->ID );
				if ( 'missing' === ( $ref['status'] ?? '' ) ) {
					$matched = null;
				}
			}
			if ( $can_reconcile && null === $matched && function_exists( 'gutendocs_reconcile_post_type_from_disk' ) ) {
				$types_to_reconcile = array_values(
					array_unique(
						array_merge(
							array( gutendocs_guess_post_type_for_route( $request_route ) ),
							gutendocs_public_post_types()
						)
					)
				);
				foreach ( $types_to_reconcile as $managed_type ) {
					gutendocs_reconcile_post_type_from_disk( $managed_type );
					$matched = gutendocs_find_active_edit_post_by_route( $request_route );
					if ( $matched instanceof WP_Post ) {
						break;
					}
				}
			}
			if ( $matched instanceof WP_Post ) {
				$post_id   = (int) $matched->ID;
				$post_type = (string) $matched->post_type;
			}
		}

		if ( $post_id > 0 ) {
			$resolved_vars = 'page' === $post_type
				? array( 'page_id' => $post_id )
				: array( 'p' => $post_id, 'post_type' => $post_type );
			if ( $is_edit ) {
				foreach ( array( 'preview', 'preview_id', 'preview_nonce' ) as $preview_key ) {
					if ( isset( $wp->query_vars[ $preview_key ] ) && '' !== (string) $wp->query_vars[ $preview_key ] ) {
						$resolved_vars[ $preview_key ] = $wp->query_vars[ $preview_key ];
					}
				}
			}
			$wp->query_vars                               = $resolved_vars;
			$wp->matched_rule                             = 'gutendocs_canonical_route';
			$GLOBALS['gutendocs_matched_canonical_route'] = $request_route;
			return;
		}
		if ( '/' !== $request_route && '' === $wp->matched_rule ) {
			$wp->query_vars = array( 'error' => '404' );
		}
	},
	1
);

add_filter(
	'redirect_canonical',
	static function ( $redirect_url ) {
		return ! empty( $GLOBALS['gutendocs_matched_canonical_route'] ) ? false : $redirect_url;
	},
	10,
	1
);

function gutendocs_enqueue_inline_assets(): void {
	if ( gutendocs_is_importing() ) {
		return;
	}
	$is_edit     = 'edit' === gutendocs_bridge_mode();
	$in_admin    = is_admin();
	$has_tooltip = false;
	$has_comment = false;
	if ( $in_admin ) {
		$screen = function_exists( 'get_current_screen' ) ? get_current_screen() : null;
		if ( $screen && ! $screen->is_block_editor() ) {
			return;
		}
		$has_comment = $is_edit;
	} else {
		global $wp_query;
		$queue = array_merge( array( get_queried_object() ), is_array( $wp_query->posts ?? null ) ? $wp_query->posts : array() );
		$seen  = array();
		for ( $i = 0; $i < count( $queue ); $i++ ) {
			$post = $queue[ $i ];
			if ( ! $post instanceof WP_Post || isset( $seen[ (int) $post->ID ] ) ) {
				continue;
			}
			$seen[ (int) $post->ID ] = true;
			$content                 = (string) $post->post_content;
			$has_tooltip             = $has_tooltip || false !== strpos( $content, 'gd-tooltip' );
			$has_comment             = $has_comment || ( $is_edit && false !== strpos( $content, 'gd-comment' ) );
			if ( $has_tooltip && ( $has_comment || ! $is_edit ) ) {
				break;
			}
			if ( false !== strpos( $content, 'wp:block' ) && preg_match_all( '/<!--\s*wp:(?:core\/)?block\s+\{[^}]*"ref"\s*:\s*(\d+)/', $content, $m ) ) {
				foreach ( $m[1] as $ref_id ) {
					$ref_post = get_post( (int) $ref_id );
					if ( $ref_post instanceof WP_Post && 'wp_block' === $ref_post->post_type ) {
						$queue[] = $ref_post;
					}
				}
			}
		}
		if ( ! $has_tooltip && ! $has_comment ) {
			return;
		}
	}
	$defer = array( 'in_footer' => true, 'strategy' => 'defer' );
	wp_enqueue_style( 'gutendocs-inline', gutendocs_bridge_url( 'assets/inline.css' ), array(), '1.0.0' );
	if ( ! $in_admin && ( $has_tooltip || $has_comment ) ) {
		wp_enqueue_script( 'gutendocs-tooltip-view', gutendocs_bridge_url( 'assets/tooltip-view.js' ), array(), '1.0.0', $defer );
	}
	if ( $has_comment ) {
		$comment_css = 'span.gd-comment[data-gd-comment]{background-color:rgba(250,204,21,.28);border-bottom:2px solid #d97706;border-radius:2px;padding:0 .12em;cursor:help;}'
			. 'span.gd-comment[data-gd-comment]:is(:hover,:focus-visible,[data-gd-open="true"]),.editor-styles-wrapper span.gd-comment[data-rich-text-format-boundary="true"]{background-color:rgba(250,204,21,.48);outline:2px solid #d97706;outline-offset:1px;}';
		wp_add_inline_style( 'gutendocs-inline', $comment_css );
		if ( ! $in_admin ) {
			$comment_js = <<<'JS'
(() => {
  let seq = 0;
  const wire = () => {
    const frag = document.createDocumentFragment();
    for (const el of document.querySelectorAll('span.gd-comment[data-gd-comment]:not([data-gd-trigger])')) {
      let text = '';
      try { text = decodeURIComponent(el.getAttribute('data-gd-comment') || ''); } catch { continue; }
      if (/[\r\n]/.test(text) || !text.trim()) continue;
      let id;
      do id = `gd-comment-${++seq}`;
      while (document.getElementById(id));
      if (!el.closest('a,button,input,textarea,select,summary,[contenteditable]') && !el.hasAttribute('tabindex')) el.setAttribute('tabindex', '0');
      el.setAttribute('aria-describedby', id);
      el.setAttribute('data-gd-trigger', 'hover');
      const bubble = Object.assign(document.createElement('span'), { id, className: 'gd-tooltip-bubble', hidden: true, textContent: text });
      bubble.setAttribute('role', 'tooltip');
      bubble.setAttribute('data-pagefind-ignore', '');
      frag.appendChild(bubble);
    }
    if (frag.childNodes.length) document.body.appendChild(frag);
  };
  wire();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire, { once: true });
})();
JS;
			wp_add_inline_script( 'gutendocs-tooltip-view', $comment_js, 'before' );
		}
	}
}

const GUTENDOCS_HIDDEN_ADMIN_MENUS = array(
	'plugins.php'         => array(),
	'users.php'           => array(),
	'tools.php'           => array( 'theme-editor.php', 'plugin-editor.php' ),
	'edit-comments.php'   => array(),
	'options-general.php' => array(),
);

function gutendocs_capture_core_admin_submenus(): void {
	global $submenu;
	$captured = array();
	foreach ( array_keys( GUTENDOCS_HIDDEN_ADMIN_MENUS ) as $parent ) {
		$items               = ( is_array( $submenu ) && is_array( $submenu[ $parent ] ?? null ) )
			? $submenu[ $parent ]
			: array();
		$captured[ $parent ] = array_values( array_filter( array_column( $items, 2 ), 'is_string' ) );
	}
	$GLOBALS['gutendocs_core_admin_submenus'] = $captured;
}

function gutendocs_cleanup_admin_menu(): void {
	global $submenu;
	$captured = is_array( $GLOBALS['gutendocs_core_admin_submenus'] ?? null )
		? $GLOBALS['gutendocs_core_admin_submenus']
		: array();

	foreach ( GUTENDOCS_HIDDEN_ADMIN_MENUS as $parent => $extra_slugs ) {
		$parent_captured = is_array( $captured[ $parent ] ?? null ) ? $captured[ $parent ] : array();
		foreach ( array_unique( array_merge( $parent_captured, $extra_slugs ) ) as $slug ) {
			if ( is_string( $slug ) && '' !== $slug ) {
				remove_submenu_page( $parent, $slug );
			}
		}
		if ( empty( $submenu[ $parent ] ) ) {
			remove_menu_page( $parent );
		}
	}
}

function gutendocs_cleanup_dashboard(): void {
	remove_action( 'welcome_panel', 'wp_welcome_panel' );
	remove_action( 'admin_print_scripts-index.php', 'wp_localize_community_events' );
	remove_meta_box( 'dashboard_site_health', 'dashboard', 'normal' );
	remove_meta_box( 'dashboard_activity', 'dashboard', 'normal' );
	remove_meta_box( 'dashboard_primary', 'dashboard', 'side' );
	wp_dequeue_script( 'site-health' );
	wp_dequeue_style( 'site-health' );
}

gutendocs_register_auth_hooks();
gutendocs_register_document_metadata_hooks();
add_action( 'enqueue_block_assets', 'gutendocs_enqueue_inline_assets', 20 );

if ( 'edit' === gutendocs_bridge_mode() ) {
	add_action( 'admin_menu', 'gutendocs_capture_core_admin_submenus', PHP_INT_MIN );
	add_action( 'admin_menu', 'gutendocs_cleanup_admin_menu', PHP_INT_MAX );
	add_action( 'admin_bar_menu', static fn( $bar ) => $bar->remove_node( 'my-account' ), PHP_INT_MAX );
	add_action( 'admin_init', static fn() => remove_action( 'admin_notices', 'update_nag', 3 ) );
	add_action( 'wp_dashboard_setup', 'gutendocs_cleanup_dashboard', PHP_INT_MAX );

	// Never let WP cron promote a scheduled (future) Markdown entry automatically.
	remove_action( 'publish_future_post', 'check_and_publish_future_post' );
	add_filter(
		'pre_schedule_event',
		static function ( $pre, $event ) {
			if ( is_object( $event ) && isset( $event->hook ) && 'publish_future_post' === $event->hook ) {
				return false;
			}
			return $pre;
		},
		10,
		2
	);

	require_once GUTENDOCS_BRIDGE_DIR . '/includes/reconcile.php';
	require_once GUTENDOCS_BRIDGE_DIR . '/includes/sync.php';
	require_once GUTENDOCS_BRIDGE_DIR . '/includes/media-library.php';
	require_once GUTENDOCS_BRIDGE_DIR . '/includes/page-ordering.php';
	require_once GUTENDOCS_BRIDGE_DIR . '/includes/site-editor.php';
	require_once GUTENDOCS_BRIDGE_DIR . '/includes/local-frontend.php';
	gutendocs_register_sync_hooks();
	gutendocs_register_media_library_hooks();
	gutendocs_register_page_ordering_hooks();
	gutendocs_register_site_editor_hooks();
	gutendocs_register_local_frontend_hooks();
}
