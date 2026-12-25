<?php
/**
 * Gutendocs WordPress Bridge - Minimal Zero-WordPress Readiness Probe
 *
 * License: CC0-1.0
 * SPDX-License-Identifier: CC0-1.0
 */

header( 'Content-Type: application/json; charset=utf-8' );
header( 'Cache-Control: no-store' );

( static function (): void {
	$config_path = '/gutendocs-ipc/bridge-config.json';
	$raw_config  = is_readable( $config_path ) ? file_get_contents( $config_path ) : false;
	$config      = is_string( $raw_config ) ? json_decode( $raw_config, true ) : null;
	if ( ! is_array( $config ) ) {
		http_response_code( 503 );
		echo json_encode(
			array(
				'ok'    => false,
				'ready' => false,
				'error' => 'Bridge config unavailable.',
			)
		);
		return;
	}

	$expected = isset( $config['healthChallenge'] ) && is_string( $config['healthChallenge'] )
		? $config['healthChallenge']
		: '';
	$provided = isset( $_SERVER['HTTP_X_GUTENDOCS_HEALTH_CHALLENGE'] )
		? (string) $_SERVER['HTTP_X_GUTENDOCS_HEALTH_CHALLENGE']
		: '';
	if ( '' === $expected || '' === $provided || ! hash_equals( $expected, $provided ) ) {
		http_response_code( 403 );
		echo json_encode(
			array(
				'ok'    => false,
				'error' => 'Forbidden',
			)
		);
		return;
	}

	$ipc_dir     = isset( $config['ipcDir'] ) && is_string( $config['ipcDir'] )
		? rtrim( $config['ipcDir'], '/' )
		: '/gutendocs-ipc';
	$status_path = $ipc_dir . '/bootstrap-status.json';
	$raw_status  = is_readable( $status_path ) ? file_get_contents( $status_path ) : false;
	$status      = is_string( $raw_status ) ? json_decode( $raw_status, true ) : null;
	if ( ! is_array( $status ) || empty( $status['ok'] ) ) {
		http_response_code( 503 );
		echo json_encode(
			array(
				'ok'    => false,
				'ready' => false,
			)
		);
		return;
	}

	$imported_count = isset( $status['importedCount'] ) && is_numeric( $status['importedCount'] )
		? (int) $status['importedCount']
		: -1;

	http_response_code( 200 );
	echo json_encode(
		array(
			'ok'               => true,
			'protocolVersion'  => (int) ( $config['protocolVersion'] ?? 1 ),
			'sessionId'        => (string) ( $config['sessionId'] ?? '' ),
			'challenge'        => $expected,
			'mode'             => (string) ( $config['mode'] ?? 'build' ),
			'wordpressVersion' => (string) ( $status['wordpressVersion'] ?? '' ),
			'theme'            => (string) ( $status['theme'] ?? '' ),
			'importedCount'    => $imported_count,
		),
		JSON_UNESCAPED_SLASHES
	);
} )();
