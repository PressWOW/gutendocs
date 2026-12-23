<?php
/**
 * Gutendocs Bridge - Internal Authentication, Origin Forwarding, and Health Probe
 *
 * License: GPL-2.0-or-later
 */

defined( 'ABSPATH' ) || exit;

/**
 * Verify the scoped per-run internal login secret (used ONLY for the one-time login handshake).
 */
function gutendocs_verify_login_secret(): bool {
	$config = gutendocs_bridge_config();
	if ( empty( $config['loginSecret'] ) || ! is_string( $config['loginSecret'] ) ) {
		return false;
	}
	$provided = isset( $_SERVER['HTTP_X_GUTENDOCS_LOGIN_SECRET'] )
		? (string) $_SERVER['HTTP_X_GUTENDOCS_LOGIN_SECRET']
		: '';
	if ( '' === $provided ) {
		return false;
	}
	return hash_equals( $config['loginSecret'], $provided );
}

/**
 * Verify the scoped per-run proxy secret (used for origin forwarding and health checks, never login).
 */
function gutendocs_verify_proxy_secret(): bool {
	$config = gutendocs_bridge_config();
	if ( empty( $config['proxySecret'] ) || ! is_string( $config['proxySecret'] ) ) {
		return false;
	}
	$provided = isset( $_SERVER['HTTP_X_GUTENDOCS_PROXY_SECRET'] )
		? (string) $_SERVER['HTTP_X_GUTENDOCS_PROXY_SECRET']
		: '';
	if ( '' === $provided ) {
		return false;
	}
	return hash_equals( $config['proxySecret'], $provided );
}

/**
 * Check whether the raw QUERY_STRING contains the exact canonical parameter key (rejecting PHP
 * parse_str mangled variants like `gutendocs.internal_login` or `gutendocs%20internal_login`).
 */
function gutendocs_has_exact_query_key( string $expected_key ): bool {
	$raw_qs = isset( $_SERVER['QUERY_STRING'] ) ? (string) $_SERVER['QUERY_STRING'] : '';
	if ( '' === $raw_qs ) {
		return false;
	}
	foreach ( explode( '&', $raw_qs ) as $pair ) {
		if ( '' === $pair ) {
			continue;
		}
		$eq  = strpos( $pair, '=' );
		$key = false === $eq ? $pair : substr( $pair, 0, $eq );
		if ( $key === $expected_key ) {
			return true;
		}
	}
	return false;
}

/**
 * Return the trusted forwarded gateway origin (e.g. "http://dev-1:4321") if and only if
 * the request carries a valid per-run proxy or login secret.
 */
function gutendocs_get_forwarded_origin(): ?string {
	if ( 'edit' !== gutendocs_bridge_mode() ) {
		return null;
	}
	if ( ! gutendocs_verify_proxy_secret() && ! gutendocs_verify_login_secret() ) {
		return null;
	}
	$raw = isset( $_SERVER['HTTP_X_GUTENDOCS_FORWARDED_ORIGIN'] )
		? trim( (string) $_SERVER['HTTP_X_GUTENDOCS_FORWARDED_ORIGIN'] )
		: '';
	if ( '' === $raw ) {
		return null;
	}
	if ( ! preg_match( '#^https?://[a-z0-9.\[\]:-]+$#i', $raw ) ) {
		return null;
	}
	return rtrim( $raw, '/' );
}

/**
 * Rewrite an internal WordPress URL's scheme+host+port to match the validated gateway origin.
 *
 * @param mixed $url Original WordPress URL.
 * @return mixed
 */
function gutendocs_rewrite_origin_url( $url ) {
	if ( ! is_string( $url ) || '' === $url ) {
		return $url;
	}
	$origin = gutendocs_get_forwarded_origin();
	if ( null === $origin ) {
		return $url;
	}
	$parts = wp_parse_url( $url );
	if ( ! is_array( $parts ) || empty( $parts['host'] ) ) {
		return $url;
	}
	// Rewrite only URLs pointing at the internal Playground host (127.0.0.1 / localhost).
	$host = strtolower( (string) $parts['host'] );
	if ( '127.0.0.1' !== $host && 'localhost' !== $host ) {
		return $url;
	}
	$path     = $parts['path'] ?? '';
	$query    = isset( $parts['query'] ) ? '?' . $parts['query'] : '';
	$fragment = isset( $parts['fragment'] ) ? '#' . $parts['fragment'] : '';
	return $origin . $path . $query . $fragment;
}

/**
 * Rewrite WordPress upload directory URLs so media requests never leak the private Playground origin.
 *
 * @param mixed $uploads Upload directory configuration array.
 * @return mixed
 */
function gutendocs_rewrite_upload_dir( $uploads ) {
	if ( ! is_array( $uploads ) ) {
		return $uploads;
	}
	if ( isset( $uploads['url'] ) && is_string( $uploads['url'] ) ) {
		$uploads['url'] = gutendocs_rewrite_origin_url( $uploads['url'] );
	}
	if ( isset( $uploads['baseurl'] ) && is_string( $uploads['baseurl'] ) ) {
		$uploads['baseurl'] = gutendocs_rewrite_origin_url( $uploads['baseurl'] );
	}
	return $uploads;
}

/**
 * Register health probe, dynamic gateway origin filters, and edit-only one-time internal login.
 */
function gutendocs_register_auth_hooks(): void {
	// Dynamic origin rewriting for trusted gateway requests in edit mode so both localhost
	// and Tailscale/network hosts work seamlessly within the same running session.
	$origin = 'edit' === gutendocs_bridge_mode() ? gutendocs_get_forwarded_origin() : null;
	if ( null !== $origin ) {
		$parts = wp_parse_url( $origin );
		if ( is_array( $parts ) && ! empty( $parts['host'] ) ) {
			$_SERVER['HTTP_HOST']   = $parts['host'] . ( isset( $parts['port'] ) ? ':' . $parts['port'] : '' );
			$_SERVER['SERVER_NAME'] = (string) $parts['host'];
			$_SERVER['SERVER_PORT'] = isset( $parts['port'] )
				? (string) $parts['port']
				: ( 'https' === strtolower( (string) ( $parts['scheme'] ?? '' ) ) ? '443' : '80' );
		}
		add_filter( 'option_home', static fn() => $origin, 999 );
		add_filter( 'option_siteurl', static fn() => $origin, 999 );
		add_filter( 'home_url', 'gutendocs_rewrite_origin_url', 999 );
		add_filter( 'site_url', 'gutendocs_rewrite_origin_url', 999 );
		add_filter( 'admin_url', 'gutendocs_rewrite_origin_url', 999 );
		add_filter( 'content_url', 'gutendocs_rewrite_origin_url', 999 );
		add_filter( 'plugins_url', 'gutendocs_rewrite_origin_url', 999 );
		add_filter( 'rest_url', 'gutendocs_rewrite_origin_url', 999 );
		add_filter( 'includes_url', 'gutendocs_rewrite_origin_url', 999 );
		add_filter( 'script_loader_src', 'gutendocs_rewrite_origin_url', 999 );
		add_filter( 'style_loader_src', 'gutendocs_rewrite_origin_url', 999 );
		add_filter( 'script_module_loader_src', 'gutendocs_rewrite_origin_url', 999 );
		add_filter( 'wp_get_attachment_url', 'gutendocs_rewrite_origin_url', 999 );
		add_filter( 'theme_root_uri', 'gutendocs_rewrite_origin_url', 999 );
		add_filter( 'stylesheet_directory_uri', 'gutendocs_rewrite_origin_url', 999 );
		add_filter( 'template_directory_uri', 'gutendocs_rewrite_origin_url', 999 );
		add_filter( 'upload_dir', 'gutendocs_rewrite_upload_dir', 999 );
	}

	// Internal health check and edit-only one-time login on init.
	add_action( 'init', 'gutendocs_handle_internal_routes', 1 );
}

/**
 * Handle internal loopback health probe and edit-only one-time login.
 */
function gutendocs_handle_internal_routes(): void {
	if ( isset( $_GET['gutendocs_health'] ) ) {
		$mode = gutendocs_bridge_mode();
		if (
			'1' !== (string) $_GET['gutendocs_health'] ||
			! gutendocs_has_exact_query_key( 'gutendocs_health' ) ||
			( 'edit' === $mode && ! gutendocs_verify_proxy_secret() )
		) {
			status_header( 403 );
			header( 'Content-Type: application/json; charset=utf-8' );
			header( 'Cache-Control: no-store' );
			echo wp_json_encode( array( 'ok' => false, 'error' => 'Forbidden' ) );
			exit;
		}
		$config = gutendocs_bridge_config();
		status_header( 200 );
		header( 'Content-Type: application/json; charset=utf-8' );
		header( 'Cache-Control: no-store' );
		echo wp_json_encode(
			array(
				'ok'               => true,
				'protocolVersion'  => (int) ( $config['protocolVersion'] ?? 1 ),
				'mode'             => $mode,
				'wordpressVersion' => get_bloginfo( 'version' ),
				'theme'            => get_stylesheet(),
			)
		);
		exit;
	}

	if ( isset( $_GET['gutendocs_internal_login'] ) ) {
		header( 'Content-Type: application/json; charset=utf-8' );
		header( 'Cache-Control: no-store' );

		// Never allow login in build mode, on non-POST, on parse_str-mangled keys, or without exact scoped loginSecret.
		if (
			'edit' !== gutendocs_bridge_mode() ||
			'1' !== (string) $_GET['gutendocs_internal_login'] ||
			! gutendocs_has_exact_query_key( 'gutendocs_internal_login' ) ||
			'POST' !== strtoupper( (string) ( $_SERVER['REQUEST_METHOD'] ?? 'GET' ) ) ||
			! gutendocs_verify_login_secret()
		) {
			status_header( 403 );
			echo wp_json_encode( array( 'ok' => false, 'error' => 'Unauthorized internal login attempt.' ) );
			exit;
		}

		$admins = get_users(
			array(
				'role'    => 'administrator',
				'number'  => 1,
				'orderby' => 'ID',
				'order'   => 'ASC',
			)
		);
		$admin = ! empty( $admins ) ? $admins[0] : get_user_by( 'id', 1 );
		if ( ! $admin instanceof WP_User ) {
			status_header( 500 );
			echo wp_json_encode( array( 'ok' => false, 'error' => 'Local administrator user not found.' ) );
			exit;
		}

		wp_set_current_user( $admin->ID, $admin->user_login );
		wp_set_auth_cookie( $admin->ID, false, false );

		$home_post_id = (int) get_option( 'gutendocs_home_post_id', 0 );
		$edit_url     = $home_post_id > 0
			? '/wp-admin/post.php?post=' . $home_post_id . '&action=edit'
			: '/wp-admin/edit.php?post_type=page';

		status_header( 200 );
		echo wp_json_encode(
			array(
				'ok'         => true,
				'userId'     => $admin->ID,
				'homePostId' => $home_post_id,
				'editUrl'    => $edit_url,
			)
		);
		exit;
	}
}
