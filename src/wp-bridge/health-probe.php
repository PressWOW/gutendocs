<?php
/**
 * Gutendocs WordPress Bridge - Minimal Zero-WordPress Readiness Probe
 *
 * License: GPL-2.0-or-later
 * License URI: https://www.gnu.org/licenses/gpl-2.0.html
 *
 * Verifies that the Playground HTTP server and PHP worker are live and that
 * bootstrap-status.json completed cleanly WITHOUT booting wp-load.php.
 * External access is blocked by the Node edit gateway; direct calls require the
 * per-run health challenge header (and proxy secret in edit mode).
 */

header( 'Content-Type: application/json; charset=utf-8' );
header( 'Cache-Control: no-store' );

( static function (): void {
	$config_path = '/gutendocs-ipc/bridge-config.json';
	if ( ! is_readable( $config_path ) ) {
		http_response_code( 503 );
		echo json_encode( array( 'ok' => false, 'ready' => false, 'error' => 'Bridge config unavailable.' ) );
		return;
	}

	$raw_config = file_get_contents( $config_path );
	$config     = is_string( $raw_config ) ? json_decode( $raw_config, true ) : null;
	if ( ! is_array( $config ) ) {
		http_response_code( 503 );
		echo json_encode( array( 'ok' => false, 'ready' => false, 'error' => 'Invalid bridge config.' ) );
		return;
	}

	$mode = isset( $config['mode'] ) && is_string( $config['mode'] ) ? $config['mode'] : 'build';

	// Require scoped proxy secret in edit mode.
	if ( 'edit' === $mode ) {
		$expected_proxy = isset( $config['proxySecret'] ) && is_string( $config['proxySecret'] )
			? $config['proxySecret']
			: '';
		$provided_proxy = isset( $_SERVER['HTTP_X_GUTENDOCS_PROXY_SECRET'] )
			? (string) $_SERVER['HTTP_X_GUTENDOCS_PROXY_SECRET']
			: '';
		if ( '' === $expected_proxy || '' === $provided_proxy || ! hash_equals( $expected_proxy, $provided_proxy ) ) {
			http_response_code( 403 );
			echo json_encode( array( 'ok' => false, 'error' => 'Forbidden' ) );
			return;
		}
	}

	// Require fresh per-run health challenge header when configured.
	$expected_challenge = isset( $config['healthChallenge'] ) && is_string( $config['healthChallenge'] )
		? $config['healthChallenge']
		: '';
	$provided_challenge = isset( $_SERVER['HTTP_X_GUTENDOCS_HEALTH_CHALLENGE'] )
		? (string) $_SERVER['HTTP_X_GUTENDOCS_HEALTH_CHALLENGE']
		: '';
	if ( '' === $expected_challenge || '' === $provided_challenge || ! hash_equals( $expected_challenge, $provided_challenge ) ) {
		http_response_code( 403 );
		echo json_encode( array( 'ok' => false, 'error' => 'Forbidden' ) );
		return;
	}

	$ipc_dir     = isset( $config['ipcDir'] ) && is_string( $config['ipcDir'] )
		? rtrim( $config['ipcDir'], '/' )
		: '/gutendocs-ipc';
	$status_path = $ipc_dir . '/bootstrap-status.json';

	if ( ! is_readable( $status_path ) ) {
		http_response_code( 503 );
		echo json_encode( array( 'ok' => false, 'ready' => false ) );
		return;
	}

	$raw_status = file_get_contents( $status_path );
	$status     = is_string( $raw_status ) ? json_decode( $raw_status, true ) : null;
	if ( ! is_array( $status ) || empty( $status['ok'] ) ) {
		http_response_code( 503 );
		echo json_encode( array( 'ok' => false, 'ready' => false ) );
		return;
	}

	$expected_protocol = (int) ( $config['protocolVersion'] ?? 1 );
	$status_protocol   = (int) ( $status['protocolVersion'] ?? 0 );
	if ( $status_protocol !== $expected_protocol ) {
		http_response_code( 503 );
		echo json_encode( array( 'ok' => false, 'error' => 'Protocol version mismatch.' ) );
		return;
	}

	http_response_code( 200 );
	echo json_encode(
		array(
			'ok'               => true,
			'protocolVersion'  => $expected_protocol,
			'sessionId'        => isset( $config['sessionId'] ) ? (string) $config['sessionId'] : '',
			'challenge'        => $expected_challenge,
			'mode'             => $mode,
			'wordpressVersion' => isset( $status['wordpressVersion'] ) ? (string) $status['wordpressVersion'] : '',
			'theme'            => isset( $status['theme'] ) ? (string) $status['theme'] : '',
			'importedCount'    => isset( $status['importedCount'] ) && is_numeric( $status['importedCount'] )
				? (int) $status['importedCount']
				: -1,
		),
		JSON_UNESCAPED_SLASHES
	);
} )();
