<?php
/**
 * Gutendocs WordPress Bridge (Must-Use Plugin)
 *
 * License: GPL-2.0-or-later
 * License URI: https://www.gnu.org/licenses/gpl-2.0.html
 *
 * Isolated GPL WordPress integration for Gutendocs. Communicates with the
 * Node.js Gutendocs runtime exclusively across the private mounted file IPC
 * directory outside the webroot.
 */

defined( 'ABSPATH' ) || exit;

define( 'GUTENDOCS_BRIDGE_DIR', __DIR__ );
define( 'GUTENDOCS_BRIDGE_URL', WPMU_PLUGIN_URL . '/gutendocs-bridge' );
if ( ! defined( 'GUTENDOCS_IPC_CONFIG_PATH' ) ) {
	define( 'GUTENDOCS_IPC_CONFIG_PATH', '/gutendocs-ipc/bridge-config.json' );
}

/**
 * Return an origin-safe URL for a bridge asset, resolved dynamically at call time so
 * forwarded local and network gateway origins are always respected.
 *
 * @param string $path Optional relative path inside the bridge directory.
 * @return string
 */
function gutendocs_bridge_url( string $path = '' ): string {
	$trimmed = ltrim( $path, '/' );
	if ( defined( 'WPMU_PLUGIN_URL' ) ) {
		$base = rtrim( (string) WPMU_PLUGIN_URL, '/' ) . '/gutendocs-bridge';
	} elseif ( function_exists( 'content_url' ) ) {
		$base = rtrim( (string) content_url( 'mu-plugins/gutendocs-bridge' ), '/' );
	} else {
		$base = '/wp-content/mu-plugins/gutendocs-bridge';
	}

	$url = '' !== $trimmed ? $base . '/' . $trimmed : $base;
	return function_exists( 'gutendocs_rewrite_origin_url' )
		? (string) gutendocs_rewrite_origin_url( $url )
		: $url;
}

/**
 * Load and cache the per-run bridge configuration written by Node outside the webroot.
 *
 * @return array<string, mixed>
 */
function gutendocs_bridge_config(): array {
	static $config = null;
	if ( is_array( $config ) ) {
		return $config;
	}
	if ( ! is_readable( GUTENDOCS_IPC_CONFIG_PATH ) ) {
		$config = array();
		return $config;
	}
	$raw = file_get_contents( GUTENDOCS_IPC_CONFIG_PATH );
	if ( ! is_string( $raw ) ) {
		$config = array();
		return $config;
	}
	$decoded = json_decode( $raw, true );
	$config  = is_array( $decoded ) ? $decoded : array();
	return $config;
}

/**
 * Return the active Gutendocs session mode ('edit' or 'build').
 */
function gutendocs_bridge_mode(): string {
	$config = gutendocs_bridge_config();
	return isset( $config['mode'] ) && is_string( $config['mode'] ) ? $config['mode'] : 'build';
}

/**
 * Check whether the bridge is currently importing or rolling back content under the import guard.
 */
function gutendocs_is_importing(): bool {
	return ! empty( $GLOBALS['gutendocs_importing'] );
}

require_once GUTENDOCS_BRIDGE_DIR . '/includes/ipc.php';
require_once GUTENDOCS_BRIDGE_DIR . '/includes/auth.php';
require_once GUTENDOCS_BRIDGE_DIR . '/includes/import.php';
require_once GUTENDOCS_BRIDGE_DIR . '/includes/document-metadata.php';
require_once GUTENDOCS_BRIDGE_DIR . '/includes/admin-cleanup.php';
require_once GUTENDOCS_BRIDGE_DIR . '/includes/sync.php';
require_once GUTENDOCS_BRIDGE_DIR . '/includes/rename-impact.php';

// Register custom post types AFTER third-party plugins (default priority 10) so CPT conflicts are caught cleanly.
add_action( 'init', 'gutendocs_register_content_types', 99 );
add_action( 'init', 'gutendocs_register_blocks', 20 );

// Disable WordPress fuzzy 404-to-301 permalink guessing so missing routes return a real 404.
add_filter( 'do_redirect_guess_404_permalink', '__return_false' );

// Return a real 404 when a non-empty frontend path matches no WordPress rewrite rule;
// in read-only build mode, resolve frozen canonical Gutendocs routes directly regardless of post_parent hierarchy.
if ( 'build' === gutendocs_bridge_mode() ) {
	add_filter( 'page_link', 'gutendocs_filter_canonical_permalink', 20, 2 );
	add_filter( 'post_link', 'gutendocs_filter_canonical_permalink', 20, 2 );
	add_filter( 'post_type_link', 'gutendocs_filter_canonical_permalink', 20, 2 );

	add_action(
		'parse_request',
		static function ( WP $wp ): void {
			if ( is_admin() || '' === $wp->request ) {
				return;
			}
			$route_map     = get_option( 'gutendocs_route_map', array() );
			$request_route = gutendocs_normalize_route( (string) $wp->request );
			if ( is_array( $route_map ) && isset( $route_map[ $request_route ] ) ) {
				$entry     = $route_map[ $request_route ];
				$post_id   = isset( $entry['id'] ) ? (int) $entry['id'] : 0;
				$post_type = isset( $entry['type'] ) ? (string) $entry['type'] : 'page';
				if ( $post_id > 0 ) {
					$wp->query_vars = 'page' === $post_type
						? array( 'page_id' => $post_id )
						: array( 'p' => $post_id, 'post_type' => $post_type );
					$wp->matched_rule = 'gutendocs_canonical_route';
					$GLOBALS['gutendocs_matched_canonical_route'] = $request_route;
					return;
				}
			}
			if ( '' === $wp->matched_rule ) {
				$wp->query_vars = array( 'error' => '404' );
			}
		},
		1
	);

	add_filter(
		'redirect_canonical',
		static function ( $redirect_url ) {
			if ( ! empty( $GLOBALS['gutendocs_matched_canonical_route'] ) ) {
				return false;
			}
			return $redirect_url;
		},
		10,
		1
	);
} else {
	add_action(
		'parse_request',
		static function ( WP $wp ): void {
			if ( ! is_admin() && '' !== $wp->request && '' === $wp->matched_rule ) {
				$wp->query_vars = array( 'error' => '404' );
			}
		},
		1
	);
}

// Register internal health probe and (in edit mode only) one-time internal login & origin forwarding.
gutendocs_register_auth_hooks();
gutendocs_register_document_metadata_hooks();

// Edit-mode-only hooks: admin decluttering, write-through sync/conflict guards, and static writer preview.
if ( 'edit' === gutendocs_bridge_mode() ) {
	require_once GUTENDOCS_BRIDGE_DIR . '/includes/writer-preview.php';
	gutendocs_register_admin_cleanup_hooks();
	gutendocs_register_sync_hooks();
	gutendocs_register_rename_impact_hooks();
	gutendocs_register_writer_preview_hooks();
}
