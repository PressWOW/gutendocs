<?php
/**
 * Gutendocs Bridge - Edit-Mode Static Writer Preview Integration
 *
 * License: GPL-2.0-or-later
 *
 * Routes WordPress editor and admin View/Preview entry points to the authenticated
 * gateway static preview (`/_gutendocs/preview/view`) in edit mode only, handles
 * direct authenticated frontend requests for managed documents before canonical
 * redirects, and resolves safe Return-to-editor redirects via admin-post.php.
 */

defined( 'ABSPATH' ) || exit;

/**
 * Register edit-mode-only hooks for static writer preview.
 * Registers zero hooks when running in read-only `build` mode.
 */
function gutendocs_register_writer_preview_hooks(): void {
	if ( ! function_exists( 'gutendocs_bridge_mode' ) || 'edit' !== gutendocs_bridge_mode() ) {
		return;
	}

	// Register REST response link filters AFTER custom post types (99) and sync metadata (100).
	add_action( 'init', 'gutendocs_register_writer_preview_rest_filters', 101 );
	add_filter( 'preview_post_link', 'gutendocs_filter_preview_post_link', 20, 2 );
	add_filter( 'page_row_actions', 'gutendocs_filter_row_actions_view_link', 20, 2 );
	add_filter( 'post_row_actions', 'gutendocs_filter_row_actions_view_link', 20, 2 );

	// Intercept direct authenticated frontend GET/HEAD requests for managed documents BEFORE canonical redirects (10).
	add_action( 'template_redirect', 'gutendocs_intercept_managed_frontend_preview', 1 );

	// Authenticated return-to-editor endpoint (never register nopriv).
	add_action( 'admin_post_gutendocs_return_to_editor', 'gutendocs_handle_return_to_editor' );

	// Enqueue Gutenberg View/Preview integration on managed editor screens.
	add_action( 'enqueue_block_editor_assets', 'gutendocs_enqueue_writer_preview_assets', 20 );
}

/**
 * Attach `rest_prepare_{$post_type}` filters for every managed post type at priority 30
 * (after `gutendocs_rest_attach_sync_metadata` at priority 20).
 */
function gutendocs_register_writer_preview_rest_filters(): void {
	if ( ! function_exists( 'gutendocs_bridge_mode' ) || 'edit' !== gutendocs_bridge_mode() ) {
		return;
	}
	foreach ( gutendocs_writer_preview_managed_types() as $post_type ) {
		add_filter( "rest_prepare_{$post_type}", 'gutendocs_rest_filter_preview_link', 30, 3 );
	}
}

/**
 * Return managed WordPress post types with a safe default fallback.
 *
 * @return array<int, string>
 */
function gutendocs_writer_preview_managed_types(): array {
	if ( function_exists( 'gutendocs_managed_post_types' ) ) {
		$types = gutendocs_managed_post_types();
		if ( is_array( $types ) && ! empty( $types ) ) {
			return $types;
		}
	}
	return array( 'page', 'post' );
}

/**
 * Validate a canonical Gutendocs document key (`<folder>/<stem>`).
 */
function gutendocs_writer_preview_is_valid_key( string $key ): bool {
	$trimmed = trim( $key );
	if ( '' === $trimmed || strlen( $trimmed ) > 512 ) {
		return false;
	}
	return (bool) preg_match( '/\A[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)+\z/', $trimmed );
}

/**
 * Validate a Gutendocs source generation token (`g1`, `g2`, ...).
 */
function gutendocs_writer_preview_is_valid_generation( string $generation ): bool {
	return (bool) preg_match( '/\Ag[1-9][0-9]{0,15}\z/', trim( $generation ) );
}

/**
 * Check whether the active edit gateway advertised static writer preview support
 * via the trusted `X-Gutendocs-Writer-Preview: 1` header.
 */
function gutendocs_writer_preview_gateway_enabled(): bool {
	if ( ! function_exists( 'gutendocs_bridge_mode' ) || 'edit' !== gutendocs_bridge_mode() ) {
		return false;
	}
	if (
		function_exists( 'gutendocs_verify_proxy_secret' ) &&
		function_exists( 'gutendocs_verify_login_secret' ) &&
		! gutendocs_verify_proxy_secret() &&
		! gutendocs_verify_login_secret()
	) {
		return false;
	}
	return isset( $_SERVER['HTTP_X_GUTENDOCS_WRITER_PREVIEW'] )
		&& '1' === trim( (string) $_SERVER['HTTP_X_GUTENDOCS_WRITER_PREVIEW'] );
}

/**
 * Return the trusted gateway origin (forwarded origin from auth.php, falling back to site origin).
 */
function gutendocs_writer_preview_origin(): string {
	if ( function_exists( 'gutendocs_get_forwarded_origin' ) ) {
		$forwarded = gutendocs_get_forwarded_origin();
		if ( is_string( $forwarded ) && '' !== $forwarded ) {
			return rtrim( $forwarded, '/' );
		}
	}
	if ( function_exists( 'home_url' ) ) {
		$home  = (string) home_url( '/' );
		$parts = function_exists( 'wp_parse_url' ) ? wp_parse_url( $home ) : parse_url( $home );
		if ( is_array( $parts ) && ! empty( $parts['scheme'] ) && ! empty( $parts['host'] ) ) {
			$origin = strtolower( (string) $parts['scheme'] ) . '://' . (string) $parts['host'];
			if ( isset( $parts['port'] ) && '' !== (string) $parts['port'] ) {
				$origin .= ':' . (string) $parts['port'];
			}
			return rtrim( $origin, '/' );
		}
	}
	return '';
}

/**
 * Build the gateway `P/view` URL for an accepted `(key, sourceGeneration)` tuple.
 */
function gutendocs_build_writer_preview_url( string $key, string $source_generation, bool $relative = false ): string {
	$path = '/_gutendocs/preview/view?key=' . rawurlencode( $key )
		. '&sourceGeneration=' . rawurlencode( $source_generation );
	if ( $relative ) {
		return $path;
	}
	$origin = gutendocs_writer_preview_origin();
	return '' !== $origin ? $origin . $path : $path;
}

/**
 * Check whether a post has been tombstoned/retired or otherwise excluded from preview identity resolution.
 */
function gutendocs_writer_preview_is_tombstoned( int $post_id, ?WP_Post $post = null ): bool {
	if ( $post_id <= 0 ) {
		return true;
	}
	if ( function_exists( 'gutendocs_is_post_tombstoned' ) && gutendocs_is_post_tombstoned( $post_id ) ) {
		return true;
	}
	if ( get_post_meta( $post_id, '_gutendocs_deleted', true ) ) {
		return true;
	}
	$resolved = $post instanceof WP_Post ? $post : get_post( $post_id );
	if ( $resolved instanceof WP_Post && in_array( $resolved->post_status, array( 'gutendocs_retired', 'trash' ), true ) ) {
		return true;
	}
	return false;
}

/**
 * Resolve the accepted `(key, sourceGeneration)` preview identity for a managed, non-tombstoned post.
 *
 * @param int|WP_Post|null $post Post object or ID.
 * @return array{postId: int, postType: string, key: string, sourceGeneration: string}|null
 */
function gutendocs_get_managed_post_preview_identity( $post ): ?array {
	$post_obj = $post instanceof WP_Post ? $post : ( is_numeric( $post ) ? get_post( (int) $post ) : null );
	if ( ! $post_obj instanceof WP_Post ) {
		return null;
	}
	$post_id = (int) $post_obj->ID;
	if ( $post_id <= 0 ) {
		return null;
	}
	if ( ! in_array( (string) $post_obj->post_type, gutendocs_writer_preview_managed_types(), true ) ) {
		return null;
	}
	if ( in_array( (string) $post_obj->post_status, array( 'auto-draft', 'inherit', 'trash', 'gutendocs_retired' ), true ) ) {
		return null;
	}
	if ( gutendocs_writer_preview_is_tombstoned( $post_id, $post_obj ) ) {
		return null;
	}

	$key        = trim( (string) get_post_meta( $post_id, '_gutendocs_key', true ) );
	$source_gen = trim( (string) get_post_meta( $post_id, '_gutendocs_source_generation', true ) );

	if ( ! gutendocs_writer_preview_is_valid_key( $key ) || ! gutendocs_writer_preview_is_valid_generation( $source_gen ) ) {
		return null;
	}

	return array(
		'postId'           => $post_id,
		'postType'         => (string) $post_obj->post_type,
		'key'              => $key,
		'sourceGeneration' => $source_gen,
	);
}

/**
 * Return the active (non-tombstoned) `key => post_id` map across managed post types.
 *
 * @return array<string, int>
 */
function gutendocs_writer_preview_active_key_map(): array {
	if ( function_exists( 'gutendocs_active_key_to_id_map' ) ) {
		$map = gutendocs_active_key_to_id_map();
		if ( is_array( $map ) ) {
			return $map;
		}
	}

	if ( ! function_exists( 'get_posts' ) ) {
		return array();
	}

	$posts = get_posts(
		array(
			'post_type'        => gutendocs_writer_preview_managed_types(),
			'post_status'      => array( 'publish', 'draft', 'pending', 'future', 'private' ),
			'posts_per_page'   => -1,
			'meta_key'         => '_gutendocs_key',
			'orderby'          => 'ID',
			'order'            => 'ASC',
			'suppress_filters' => true,
		)
	);
	$map = array();
	foreach ( (array) $posts as $item ) {
		if ( ! $item instanceof WP_Post || gutendocs_writer_preview_is_tombstoned( (int) $item->ID, $item ) ) {
			continue;
		}
		$k = trim( (string) get_post_meta( (int) $item->ID, '_gutendocs_key', true ) );
		if ( '' !== $k ) {
			$map[ $k ] = (int) $item->ID;
		}
	}
	return $map;
}

/**
 * Map a Gutendocs folder name (e.g. `pages`, `posts`, custom folder) to its managed WordPress post type.
 */
function gutendocs_writer_preview_post_type_for_folder( string $folder ): string {
	$normalized = trim( $folder );
	if ( '' !== $normalized && function_exists( 'gutendocs_bridge_config' ) ) {
		$config = gutendocs_bridge_config();
		foreach ( (array) ( $config['contentTypes'] ?? array() ) as $ct ) {
			if ( isset( $ct['folder'], $ct['type'] ) && (string) $ct['folder'] === $normalized ) {
				return (string) $ct['type'];
			}
		}
	}
	if ( 'posts' === $normalized ) {
		return 'post';
	}
	if ( 'pages' === $normalized ) {
		return 'page';
	}
	$managed = gutendocs_writer_preview_managed_types();
	if ( '' !== $normalized && in_array( $normalized, $managed, true ) ) {
		return $normalized;
	}
	return 'page';
}

/**
 * Build the safe wp-admin managed list URL for a post type.
 */
function gutendocs_writer_preview_list_url( string $post_type = 'page' ): string {
	$managed = gutendocs_writer_preview_managed_types();
	$target  = in_array( $post_type, $managed, true ) ? $post_type : 'page';
	$path    = 'edit.php?post_type=' . rawurlencode( $target );
	return function_exists( 'admin_url' ) ? (string) admin_url( $path ) : '/wp-admin/' . $path;
}

/**
 * Filter `rest_prepare_{$post_type}` (priority 30, after sync metadata) to set managed `link`
 * to `P/view?key=...&sourceGeneration=...` using the forwarded gateway origin.
 * Preserves `permalink_template`, slug editing, unmanaged types, and build-mode permalinks,
 * and excludes tombstones.
 *
 * @param WP_REST_Response     $response REST response.
 * @param WP_Post              $post     Post object.
 * @param WP_REST_Request|null $request  REST request.
 * @return WP_REST_Response
 */
function gutendocs_rest_filter_preview_link( $response, $post, $request = null ) {
	unset( $request );
	if ( ! gutendocs_writer_preview_gateway_enabled() ) {
		return $response;
	}
	if ( ! $response instanceof WP_REST_Response || ! $post instanceof WP_Post ) {
		return $response;
	}

	$data = $response->get_data();
	if ( ! is_array( $data ) ) {
		return $response;
	}

	if ( isset( $data['gutendocs'] ) && is_array( $data['gutendocs'] ) && ! empty( $data['gutendocs']['retired'] ) ) {
		return $response;
	}

	$identity = gutendocs_get_managed_post_preview_identity( $post );
	if ( null === $identity ) {
		return $response;
	}

	// Prefer sync metadata attached at priority 20 when valid, otherwise use post meta identity.
	$key        = $identity['key'];
	$source_gen = $identity['sourceGeneration'];
	if ( isset( $data['gutendocs'] ) && is_array( $data['gutendocs'] ) ) {
		$sync_key = isset( $data['gutendocs']['key'] ) && is_string( $data['gutendocs']['key'] )
			? trim( $data['gutendocs']['key'] )
			: '';
		$sync_gen = isset( $data['gutendocs']['sourceGeneration'] ) && is_string( $data['gutendocs']['sourceGeneration'] )
			? trim( $data['gutendocs']['sourceGeneration'] )
			: '';
		if ( gutendocs_writer_preview_is_valid_key( $sync_key ) && gutendocs_writer_preview_is_valid_generation( $sync_gen ) ) {
			$key        = $sync_key;
			$source_gen = $sync_gen;
		}
	}

	$data['link'] = gutendocs_build_writer_preview_url( $key, $source_gen );
	$response->set_data( $data );
	return $response;
}

/**
 * Filter `preview_post_link` in edit mode so WordPress preview URLs target `P/view`.
 *
 * @param string           $preview_link Default preview link.
 * @param int|WP_Post|null $post         Post object or ID.
 * @return string
 */
function gutendocs_filter_preview_post_link( string $preview_link, $post = null ): string {
	if ( ! gutendocs_writer_preview_gateway_enabled() ) {
		return $preview_link;
	}
	if ( null === $post && function_exists( 'get_post' ) ) {
		$post = get_post();
	}
	$identity = gutendocs_get_managed_post_preview_identity( $post );
	if ( null === $identity ) {
		return $preview_link;
	}
	return gutendocs_build_writer_preview_url( $identity['key'], $identity['sourceGeneration'] );
}

/**
 * Filter `page_row_actions` and `post_row_actions` so admin list View/Preview actions
 * target `P/view` with each row's accepted identity in a new tab.
 *
 * @param array<string, string> $actions Existing row actions.
 * @param WP_Post|mixed         $post    Row post object.
 * @return array<string, string>
 */
function gutendocs_filter_row_actions_view_link( array $actions, $post ): array {
	if ( ! gutendocs_writer_preview_gateway_enabled() ) {
		return $actions;
	}
	$identity = gutendocs_get_managed_post_preview_identity( $post );
	if ( null === $identity || ! $post instanceof WP_Post ) {
		return $actions;
	}

	$is_draft = in_array( (string) $post->post_status, array( 'draft', 'pending', 'future' ), true );
	$label    = $is_draft ? 'Preview' : 'View';
	if ( isset( $actions['view'] ) && is_string( $actions['view'] ) ) {
		$existing_text = trim( strip_tags( $actions['view'] ) );
		if ( '' !== $existing_text ) {
			$label = $existing_text;
		}
	}

	$preview_url = gutendocs_build_writer_preview_url( $identity['key'], $identity['sourceGeneration'] );
	$title       = '' !== trim( (string) $post->post_title ) ? (string) $post->post_title : $identity['key'];
	$aria_label  = sprintf( '%s &#8220;%s&#8221;', $label, $title );

	$href_escaped = function_exists( 'esc_url' ) ? esc_url( $preview_url ) : htmlspecialchars( $preview_url, ENT_QUOTES, 'UTF-8' );
	$aria_escaped = function_exists( 'esc_attr' ) ? esc_attr( strip_tags( $aria_label ) ) : htmlspecialchars( strip_tags( $aria_label ), ENT_QUOTES, 'UTF-8' );
	$key_escaped  = function_exists( 'esc_attr' ) ? esc_attr( $identity['key'] ) : htmlspecialchars( $identity['key'], ENT_QUOTES, 'UTF-8' );
	$gen_escaped  = function_exists( 'esc_attr' ) ? esc_attr( $identity['sourceGeneration'] ) : htmlspecialchars( $identity['sourceGeneration'], ENT_QUOTES, 'UTF-8' );
	$text_escaped = function_exists( 'esc_html' ) ? esc_html( $label ) : htmlspecialchars( $label, ENT_QUOTES, 'UTF-8' );

	$actions['view'] = sprintf(
		'<a href="%s" target="_blank" rel="noopener noreferrer" aria-label="%s" data-gutendocs-preview-key="%s" data-gutendocs-preview-generation="%s">%s</a>',
		$href_escaped,
		$aria_escaped,
		$key_escaped,
		$gen_escaped,
		$text_escaped
	);

	return $actions;
}

/**
 * Determine whether a request URI targets an admin, API, static asset, or internal path
 * that must never be intercepted by the frontend preview redirect.
 */
function gutendocs_writer_preview_is_excluded_request_path( string $request_uri ): bool {
	$path = (string) ( function_exists( 'wp_parse_url' )
		? wp_parse_url( $request_uri, PHP_URL_PATH )
		: parse_url( $request_uri, PHP_URL_PATH ) );
	$lower = strtolower( $path );

	$excluded_prefixes = array(
		'/wp-admin',
		'/wp-json',
		'/wp-includes',
		'/wp-content',
		'/_gutendocs',
		'/wp-login.php',
		'/wp-cron.php',
		'/xmlrpc.php',
	);
	foreach ( $excluded_prefixes as $prefix ) {
		if ( $lower === $prefix || 0 === strpos( $lower, $prefix . '/' ) ) {
			return true;
		}
	}

	return false;
}

/**
 * Resolve what early `template_redirect` should do for a direct authenticated frontend GET/HEAD request.
 * Returns null when the request should pass through untouched.
 *
 * @return array{action: string, url?: string, postId?: int, postType?: string, message?: string}|null
 */
function gutendocs_resolve_frontend_preview_intercept(): ?array {
	if ( ! gutendocs_writer_preview_gateway_enabled() ) {
		return null;
	}

	// Only intercept GET/HEAD frontend document requests.
	$method = strtoupper( (string) ( $_SERVER['REQUEST_METHOD'] ?? 'GET' ) );
	if ( 'GET' !== $method && 'HEAD' !== $method ) {
		return null;
	}

	// Leave admin, REST, AJAX, cron, XML-RPC, feeds, embeds, robots, favicons, and internal probes untouched.
	if (
		( function_exists( 'is_admin' ) && is_admin() ) ||
		( defined( 'WP_ADMIN' ) && WP_ADMIN ) ||
		( defined( 'REST_REQUEST' ) && REST_REQUEST ) ||
		( function_exists( 'wp_doing_ajax' ) && wp_doing_ajax() ) ||
		( defined( 'DOING_AJAX' ) && DOING_AJAX ) ||
		( function_exists( 'wp_doing_cron' ) && wp_doing_cron() ) ||
		( defined( 'DOING_CRON' ) && DOING_CRON ) ||
		( defined( 'XMLRPC_REQUEST' ) && XMLRPC_REQUEST ) ||
		( function_exists( 'is_feed' ) && is_feed() ) ||
		( function_exists( 'is_robots' ) && is_robots() ) ||
		( function_exists( 'is_favicon' ) && is_favicon() ) ||
		( function_exists( 'is_trackback' ) && is_trackback() ) ||
		( function_exists( 'is_embed' ) && is_embed() ) ||
		isset( $_GET['gutendocs_health'] ) ||
		isset( $_GET['gutendocs_internal_login'] ) ||
		isset( $_GET['rest_route'] )
	) {
		return null;
	}

	$request_uri = isset( $_SERVER['REQUEST_URI'] ) ? (string) $_SERVER['REQUEST_URI'] : '';
	if ( '' !== $request_uri && gutendocs_writer_preview_is_excluded_request_path( $request_uri ) ) {
		return null;
	}

	// Only intercept authenticated edit-session users.
	if ( ! function_exists( 'is_user_logged_in' ) || ! is_user_logged_in() ) {
		return null;
	}

	$managed_types = gutendocs_writer_preview_managed_types();
	$post          = null;
	$matched_doc   = false;

	if ( function_exists( 'is_singular' ) && is_singular( $managed_types ) ) {
		$matched_doc = true;
		$queried     = function_exists( 'get_queried_object' ) ? get_queried_object() : null;
		if ( $queried instanceof WP_Post ) {
			$post = $queried;
		} elseif ( function_exists( 'get_queried_object_id' ) ) {
			$qid = (int) get_queried_object_id();
			if ( $qid > 0 ) {
				$post = get_post( $qid );
			}
		}
	} elseif ( ( function_exists( 'is_front_page' ) && is_front_page() ) || ( function_exists( 'is_home' ) && is_home() ) ) {
		$matched_doc = true;
		$queried     = function_exists( 'get_queried_object' ) ? get_queried_object() : null;
		if ( $queried instanceof WP_Post && in_array( (string) $queried->post_type, $managed_types, true ) ) {
			$post = $queried;
		} else {
			$front_id = (int) get_option( 'page_on_front', 0 );
			if ( $front_id <= 0 ) {
				$front_id = (int) get_option( 'gutendocs_home_post_id', 0 );
			}
			if ( $front_id > 0 ) {
				$candidate = get_post( $front_id );
				if ( $candidate instanceof WP_Post && in_array( (string) $candidate->post_type, $managed_types, true ) ) {
					$post = $candidate;
				}
			}
		}
	} elseif ( function_exists( 'is_preview' ) && is_preview() ) {
		$queried = function_exists( 'get_queried_object' ) ? get_queried_object() : null;
		if ( $queried instanceof WP_Post && in_array( (string) $queried->post_type, $managed_types, true ) ) {
			$matched_doc = true;
			$post        = $queried;
		}
	}

	// Handle direct preview/singular query parameters (?p=ID or ?page_id=ID) for managed posts even if WordPress marked them 404/unresolved (e.g. retired or unsaved draft).
	if ( ! $matched_doc ) {
		$query_post_id = 0;
		if ( isset( $_GET['page_id'] ) && is_numeric( $_GET['page_id'] ) ) {
			$query_post_id = (int) $_GET['page_id'];
		} elseif ( isset( $_GET['p'] ) && is_numeric( $_GET['p'] ) ) {
			$query_post_id = (int) $_GET['p'];
		}
		if ( $query_post_id > 0 ) {
			$candidate = get_post( $query_post_id );
			if ( $candidate instanceof WP_Post && in_array( (string) $candidate->post_type, $managed_types, true ) ) {
				$matched_doc = true;
				$post        = $candidate;
			}
		}
	}

	if ( ! $matched_doc ) {
		return null;
	}

	if ( $post instanceof WP_Post ) {
		$identity = gutendocs_get_managed_post_preview_identity( $post );
		if ( null !== $identity ) {
			// Verify the post matches the active key-to-ID map when available.
			$active_map = gutendocs_writer_preview_active_key_map();
			if ( empty( $active_map ) || ( isset( $active_map[ $identity['key'] ] ) && (int) $active_map[ $identity['key'] ] === (int) $identity['postId'] ) ) {
				return array(
					'action'   => 'redirect',
					'url'      => gutendocs_build_writer_preview_url( $identity['key'], $identity['sourceGeneration'] ),
					'postId'   => $identity['postId'],
					'postType' => $identity['postType'],
				);
			}
		}

		return array(
			'action'   => 'unresolved',
			'postId'   => (int) $post->ID,
			'postType' => (string) $post->post_type,
			'message'  => gutendocs_writer_preview_is_tombstoned( (int) $post->ID, $post )
				? 'This document was removed or moved on disk and can no longer be previewed.'
				: 'Save this page first to preview the static result.',
		);
	}

	return array(
		'action'   => 'unresolved',
		'postId'   => 0,
		'postType' => 'page',
		'message'  => 'No saved document is mapped to this route yet.',
	);
}

/**
 * Early `template_redirect` handler (priority 1, before canonical redirects).
 * Sends direct authenticated frontend GET/HEAD requests for managed singular/home pages
 * to `P/view`, or displays a clear editor/list link when unresolved.
 */
function gutendocs_intercept_managed_frontend_preview(): void {
	$decision = gutendocs_resolve_frontend_preview_intercept();
	if ( null === $decision ) {
		return;
	}

	if ( ! headers_sent() ) {
		header( 'Cache-Control: private, no-store' );
		header( 'Vary: Cookie' );
		header( 'X-Content-Type-Options: nosniff' );
		header( 'Referrer-Policy: no-referrer' );
	}

	if ( 'redirect' === $decision['action'] && ! empty( $decision['url'] ) ) {
		$url = (string) $decision['url'];
		if ( function_exists( 'wp_safe_redirect' ) ) {
			wp_safe_redirect( $url, 302 );
		} elseif ( function_exists( 'wp_redirect' ) ) {
			wp_redirect( $url, 302 );
		}
		if ( ! defined( 'GUTENDOCS_BRIDGE_TESTING' ) ) {
			exit;
		}
		return;
	}

	// Render a clear, safe editor/list fallback page for unresolved managed documents.
	$post_id   = (int) ( $decision['postId'] ?? 0 );
	$post_type = (string) ( $decision['postType'] ?? 'page' );
	$message   = (string) ( $decision['message'] ?? 'This document cannot be previewed yet.' );
	$list_url  = gutendocs_writer_preview_list_url( $post_type );

	$links_html = '';
	if ( $post_id > 0 && ! gutendocs_writer_preview_is_tombstoned( $post_id ) && function_exists( 'current_user_can' ) && current_user_can( 'edit_post', $post_id ) ) {
		$edit_url = function_exists( 'get_edit_post_link' ) ? (string) get_edit_post_link( $post_id, 'raw' ) : '';
		if ( '' === $edit_url ) {
			$edit_url = function_exists( 'admin_url' )
				? (string) admin_url( 'post.php?post=' . $post_id . '&action=edit' )
				: '/wp-admin/post.php?post=' . $post_id . '&action=edit';
		}
		$edit_href   = function_exists( 'esc_url' ) ? esc_url( $edit_url ) : htmlspecialchars( $edit_url, ENT_QUOTES, 'UTF-8' );
		$links_html .= '<a class="button button-primary" href="' . $edit_href . '">Return to editor</a> ';
	}
	$list_href   = function_exists( 'esc_url' ) ? esc_url( $list_url ) : htmlspecialchars( $list_url, ENT_QUOTES, 'UTF-8' );
	$links_html .= '<a class="button" href="' . $list_href . '">Open documents list</a>';

	$msg_escaped = function_exists( 'esc_html' ) ? esc_html( $message ) : htmlspecialchars( $message, ENT_QUOTES, 'UTF-8' );
	$body        = '<p>' . $msg_escaped . '</p><p>' . $links_html . '</p>';

	if ( function_exists( 'wp_die' ) ) {
		wp_die(
			$body,
			'Static preview unavailable',
			array(
				'response'  => 404,
				'back_link' => false,
			)
		);
		return;
	}

	http_response_code( 404 );
	echo $body;
	if ( ! defined( 'GUTENDOCS_BRIDGE_TESTING' ) ) {
		exit;
	}
}

/**
 * Resolve the safe redirect target for `admin_post_gutendocs_return_to_editor`.
 * Completely ignores any client-supplied redirect destination.
 *
 * @param string $raw_key        Query `key` parameter.
 * @param string $raw_generation Query `sourceGeneration` parameter.
 * @return array{allowed: bool, status: int, resolved: bool, url: string, reason: string}
 */
function gutendocs_resolve_return_to_editor_target( string $raw_key, string $raw_generation ): array {
	if ( ! function_exists( 'gutendocs_bridge_mode' ) || 'edit' !== gutendocs_bridge_mode() ) {
		return array(
			'allowed'  => false,
			'status'   => 403,
			'resolved' => false,
			'url'      => '',
			'reason'   => 'not-edit-mode',
		);
	}

	if ( ! function_exists( 'is_user_logged_in' ) || ! is_user_logged_in() ) {
		return array(
			'allowed'  => false,
			'status'   => 403,
			'resolved' => false,
			'url'      => '',
			'reason'   => 'not-logged-in',
		);
	}

	$key        = trim( $raw_key );
	$generation = trim( $raw_generation );

	// Derive the managed list fallback post type from the key's folder prefix when valid.
	$fallback_type = 'page';
	if ( '' !== $key && false !== strpos( $key, '/' ) ) {
		$folder        = substr( $key, 0, strpos( $key, '/' ) );
		$fallback_type = gutendocs_writer_preview_post_type_for_folder( $folder );
	}
	$fallback_url = gutendocs_writer_preview_list_url( $fallback_type );

	if ( ! gutendocs_writer_preview_is_valid_key( $key ) || ! gutendocs_writer_preview_is_valid_generation( $generation ) ) {
		return array(
			'allowed'  => true,
			'status'   => 302,
			'resolved' => false,
			'url'      => $fallback_url,
			'reason'   => 'invalid-target',
		);
	}

	$active_map = gutendocs_writer_preview_active_key_map();
	if ( ! isset( $active_map[ $key ] ) ) {
		return array(
			'allowed'  => true,
			'status'   => 302,
			'resolved' => false,
			'url'      => $fallback_url,
			'reason'   => 'not-in-active-map',
		);
	}

	$post_id = (int) $active_map[ $key ];
	$post    = $post_id > 0 ? get_post( $post_id ) : null;
	if (
		! $post instanceof WP_Post ||
		! in_array( (string) $post->post_type, gutendocs_writer_preview_managed_types(), true ) ||
		gutendocs_writer_preview_is_tombstoned( $post_id, $post )
	) {
		return array(
			'allowed'  => true,
			'status'   => 302,
			'resolved' => false,
			'url'      => $fallback_url,
			'reason'   => 'tombstoned-or-unmanaged',
		);
	}

	$stored_gen = trim( (string) get_post_meta( $post_id, '_gutendocs_source_generation', true ) );
	if ( '' === $stored_gen || ! hash_equals( $stored_gen, $generation ) ) {
		return array(
			'allowed'  => true,
			'status'   => 302,
			'resolved' => false,
			'url'      => gutendocs_writer_preview_list_url( (string) $post->post_type ),
			'reason'   => 'generation-mismatch',
		);
	}

	if ( ! function_exists( 'current_user_can' ) || ! current_user_can( 'edit_post', $post_id ) ) {
		return array(
			'allowed'  => true,
			'status'   => 302,
			'resolved' => false,
			'url'      => gutendocs_writer_preview_list_url( (string) $post->post_type ),
			'reason'   => 'missing-edit-capability',
		);
	}

	$edit_url = function_exists( 'get_edit_post_link' ) ? (string) get_edit_post_link( $post_id, 'raw' ) : '';
	if ( '' === $edit_url ) {
		$edit_url = function_exists( 'admin_url' )
			? (string) admin_url( 'post.php?post=' . $post_id . '&action=edit' )
			: '/wp-admin/post.php?post=' . $post_id . '&action=edit';
	}

	return array(
		'allowed'  => true,
		'status'   => 302,
		'resolved' => true,
		'url'      => $edit_url,
		'reason'   => 'ok',
	);
}

/**
 * Handler for `/wp-admin/admin-post.php?action=gutendocs_return_to_editor&key=...&sourceGeneration=...`.
 */
function gutendocs_handle_return_to_editor(): void {
	if ( ! headers_sent() ) {
		header( 'Cache-Control: private, no-store' );
		header( 'Vary: Cookie' );
		header( 'X-Content-Type-Options: nosniff' );
		header( 'Referrer-Policy: no-referrer' );
	}

	$raw_key = isset( $_GET['key'] ) && is_string( $_GET['key'] )
		? ( function_exists( 'wp_unslash' ) ? (string) wp_unslash( $_GET['key'] ) : $_GET['key'] )
		: '';
	$raw_gen = isset( $_GET['sourceGeneration'] ) && is_string( $_GET['sourceGeneration'] )
		? ( function_exists( 'wp_unslash' ) ? (string) wp_unslash( $_GET['sourceGeneration'] ) : $_GET['sourceGeneration'] )
		: '';

	$resolution = gutendocs_resolve_return_to_editor_target( $raw_key, $raw_gen );

	if ( empty( $resolution['allowed'] ) ) {
		if ( function_exists( 'wp_die' ) ) {
			wp_die(
				'Return to editor requires an authenticated Gutendocs edit session.',
				'Forbidden',
				array(
					'response'  => 403,
					'back_link' => false,
				)
			);
			return;
		}
		http_response_code( 403 );
		if ( ! defined( 'GUTENDOCS_BRIDGE_TESTING' ) ) {
			exit;
		}
		return;
	}

	$target_url = (string) $resolution['url'];
	if ( function_exists( 'wp_safe_redirect' ) ) {
		wp_safe_redirect( $target_url, 302 );
	} elseif ( function_exists( 'wp_redirect' ) ) {
		wp_redirect( $target_url, 302 );
	}
	if ( ! defined( 'GUTENDOCS_BRIDGE_TESTING' ) ) {
		exit;
	}
}

/**
 * Enqueue `assets/writer-preview.js` on managed block editor screens in edit mode.
 */
function gutendocs_enqueue_writer_preview_assets(): void {
	if ( ! function_exists( 'gutendocs_bridge_mode' ) || 'edit' !== gutendocs_bridge_mode() ) {
		return;
	}
	$post = function_exists( 'get_post' ) ? get_post() : null;
	if ( ! $post instanceof WP_Post || ! in_array( (string) $post->post_type, gutendocs_writer_preview_managed_types(), true ) ) {
		return;
	}

	$post_id    = (int) $post->ID;
	$key        = trim( (string) get_post_meta( $post_id, '_gutendocs_key', true ) );
	$source_gen = trim( (string) get_post_meta( $post_id, '_gutendocs_source_generation', true ) );
	$retired    = gutendocs_writer_preview_is_tombstoned( $post_id, $post );

	wp_enqueue_script(
		'gutendocs-writer-preview',
		gutendocs_bridge_url( 'assets/writer-preview.js' ),
		array(
			'gutendocs-editor-sync',
			'wp-data',
			'wp-notices',
			'wp-element',
			'wp-components',
			'wp-plugins',
			'wp-editor',
			'wp-i18n',
		),
		'1.0.0',
		true
	);

	wp_localize_script(
		'gutendocs-writer-preview',
		'gutendocsWriterPreviewState',
		array(
			'postId'           => $post_id,
			'postType'         => (string) $post->post_type,
			'key'              => $key,
			'sourceGeneration' => $source_gen,
			'retired'          => $retired,
			'previewEnabled'   => gutendocs_writer_preview_gateway_enabled(),
			'previewBasePath'  => '/_gutendocs/preview',
			'returnPostAction' => 'gutendocs_return_to_editor',
			'pollIntervalMs'   => 1000,
			'listUrl'          => gutendocs_writer_preview_list_url( (string) $post->post_type ),
		)
	);
}
