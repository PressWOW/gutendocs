<?php
/**
 * Gutendocs Bridge - Edit-Mode Direct Local Administrator & Origin Resolution
 *
 * In edit mode only, supplies the local default administrator via `determine_current_user`
 * when no user is authenticated, mirroring native WordPress auth cookies on the first browser
 * request so wp-admin (`auth_redirect()`) and REST nonces (`rest_cookie_check_errors()`) work
 * natively without login screens or custom gateways. Never elevates build/public requests.
 */

defined( 'ABSPATH' ) || exit;

function gutendocs_find_local_admin_id(): int {
	static $admin_id = null;
	if ( is_int( $admin_id ) && $admin_id > 0 ) {
		return $admin_id;
	}
	$admins = get_users(
		array(
			'role'    => 'administrator',
			'number'  => 1,
			'orderby' => 'ID',
			'order'   => 'ASC',
			'fields'  => 'ID',
		)
	);
	$admin_id = ! empty( $admins ) ? (int) $admins[0] : 1;
	return $admin_id;
}

function gutendocs_direct_request_origin(): ?string {
	$host = isset( $_SERVER['HTTP_HOST'] ) ? trim( (string) $_SERVER['HTTP_HOST'] ) : '';
	if ( '' === $host || ! preg_match( '/^[a-z0-9.\[\]:-]+$/i', $host ) ) {
		return null;
	}
	$scheme = ( ! empty( $_SERVER['HTTPS'] ) && 'off' !== strtolower( (string) $_SERVER['HTTPS'] ) ) ? 'https' : 'http';
	return $scheme . '://' . $host;
}

function gutendocs_determine_edit_user( $user_id ) {
	if ( ! empty( $user_id ) || 'edit' !== gutendocs_bridge_mode() || gutendocs_is_importing() ) {
		return $user_id;
	}
	if ( empty( $_SERVER['REQUEST_METHOD'] ) || empty( $_SERVER['REQUEST_URI'] ) ) {
		return $user_id;
	}

	$admin_id = gutendocs_find_local_admin_id();
	if ( $admin_id <= 0 ) {
		return $user_id;
	}

	// On REST requests without a real cookie, flag `$wp_rest_auth_cookie = true` so WordPress core's
	// native `rest_cookie_check_errors()` still enforces valid `X-WP-Nonce` / `_wpnonce` verification.
	$req_uri = (string) ( $_SERVER['REQUEST_URI'] ?? '' );
	$is_rest = ( defined( 'REST_REQUEST' ) && REST_REQUEST )
		|| false !== strpos( $req_uri, '/wp-json/' )
		|| isset( $_GET['rest_route'] )
		|| false !== strpos( $req_uri, 'rest_route=' );
	if ( $is_rest ) {
		$GLOBALS['wp_rest_auth_cookie'] = true;
		return $admin_id;
	}

	// On normal browser requests without auth cookies, issue genuine WordPress auth cookies and mirror
	// them into `$_COOKIE` for the current request so `auth_redirect()` and `wp_create_nonce()` succeed
	// natively on the very first visit with zero redirects.
	$script = (string) ( $_SERVER['SCRIPT_NAME'] ?? '' );
	if (
		empty( $GLOBALS['gutendocs_auto_cookie_issued'] ) &&
		! headers_sent() &&
		false === strpos( $script, 'wp-login.php' ) &&
		function_exists( 'wp_set_auth_cookie' ) &&
		defined( 'AUTH_COOKIE' ) &&
		defined( 'LOGGED_IN_COOKIE' ) &&
		( empty( $_COOKIE[ AUTH_COOKIE ] ) || empty( $_COOKIE[ LOGGED_IN_COOKIE ] ) )
	) {
		$GLOBALS['gutendocs_auto_cookie_issued'] = true;
		$mirror_auth = static function ( string $cookie ) use ( &$mirror_auth ): void {
			$_COOKIE[ AUTH_COOKIE ] = $cookie;
			if ( defined( 'SECURE_AUTH_COOKIE' ) ) {
				$_COOKIE[ SECURE_AUTH_COOKIE ] = $cookie;
			}
		};
		$mirror_logged_in = static function ( string $cookie ) use ( &$mirror_logged_in ): void {
			$_COOKIE[ LOGGED_IN_COOKIE ] = $cookie;
		};
		add_action( 'set_auth_cookie', $mirror_auth, 1, 1 );
		add_action( 'set_logged_in_cookie', $mirror_logged_in, 1, 1 );
		try {
			wp_set_auth_cookie( $admin_id, false, false );
		} finally {
			remove_action( 'set_auth_cookie', $mirror_auth, 1 );
			remove_action( 'set_logged_in_cookie', $mirror_logged_in, 1 );
		}
	}

	return $admin_id;
}

function gutendocs_register_auth_hooks(): void {
	if ( 'edit' !== gutendocs_bridge_mode() ) {
		return;
	}

	// Match WordPress URLs to the validated direct request Host (e.g. 127.0.0.1:<port> or dev-1:<port>).
	$origin = gutendocs_direct_request_origin();
	if ( null !== $origin ) {
		$origin_prefix   = $origin . '/';
		$rewrite_url     = static fn( $url ) => is_string( $url ) && ! str_starts_with( $url, $origin_prefix ) && $url !== $origin
			? ( preg_replace( '#^https?://[^/?\#]+#i', $origin, $url, 1 ) ?? $url )
			: $url;
		$rewrite_uploads = static function ( $uploads ) use ( $rewrite_url ) {
			if ( is_array( $uploads ) ) {
				foreach ( array( 'url', 'baseurl' ) as $key ) {
					if ( isset( $uploads[ $key ] ) ) {
						$uploads[ $key ] = $rewrite_url( $uploads[ $key ] );
					}
				}
			}
			return $uploads;
		};
		$rewrite_assets  = static function ( $deps ) use ( $rewrite_url ): void {
			if ( is_object( $deps ) && ! empty( $deps->content_url ) ) {
				$deps->content_url = $rewrite_url( $deps->content_url );
			}
		};
		add_filter( 'option_home', static fn() => $origin, 20 );
		add_filter( 'option_siteurl', static fn() => $origin, 20 );
		add_filter( 'content_url', $rewrite_url, 20 );
		add_filter( 'plugins_url', $rewrite_url, 20 );
		add_filter( 'upload_dir', $rewrite_uploads, 20 );
		add_action( 'wp_default_scripts', $rewrite_assets, 20 );
		add_action( 'wp_default_styles', $rewrite_assets, 20 );
	}

	add_filter( 'determine_current_user', 'gutendocs_determine_edit_user', 99 );
}
