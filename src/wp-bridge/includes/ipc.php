<?php
/**
 * Gutendocs Bridge - Mounted File IPC Client
 *
 * License: CC0-1.0
 * SPDX-License-Identifier: CC0-1.0
 */

defined( 'ABSPATH' ) || exit;

function gutendocs_write_atomic_json( string $target_path, array $data ): bool {
	$dir = dirname( $target_path );
	if ( ! is_dir( $dir ) && ! mkdir( $dir, 0700, true ) && ! is_dir( $dir ) ) {
		return false;
	}
	$encoded = wp_json_encode( $data );
	if ( ! is_string( $encoded ) ) {
		return false;
	}
	$tmp_path = $dir . '/.tmp-' . bin2hex( random_bytes( 6 ) ) . '.json';
	if ( false === file_put_contents( $tmp_path, $encoded ) || ! rename( $tmp_path, $target_path ) ) {
		@unlink( $tmp_path );
		return false;
	}
	return true;
}

function gutendocs_ipc_request(
	string $operation,
	?string $key = null,
	?string $base_hash = null,
	array $payload = array(),
	int $timeout_ms = 15000,
	?string $request_id = null
): array {
	$config = gutendocs_bridge_config();
	if ( empty( $config['ipcDir'] ) || empty( $config['sessionId'] ) ) {
		return array( 'status' => 'error', 'message' => 'Gutendocs IPC configuration is unavailable.' );
	}

	$ipc_dir     = rtrim( (string) $config['ipcDir'], '/' );
	$req_id      = $request_id ?: ( 'req_' . bin2hex( random_bytes( 12 ) ) );
	$inbox_file  = $ipc_dir . '/inbox/' . $req_id . '.json';
	$outbox_file = $ipc_dir . '/outbox/' . $req_id . '.json';

	$envelope = array(
		'version'   => 1,
		'session'   => (string) $config['sessionId'],
		'requestId' => $req_id,
		'operation' => $operation,
		'key'       => $key,
		'baseHash'  => $base_hash,
		'payload'   => $payload,
	);

	if ( ! gutendocs_write_atomic_json( $inbox_file, $envelope ) ) {
		return array( 'requestId' => $req_id, 'status' => 'error', 'message' => 'Failed to publish IPC request.' );
	}

	$deadline = microtime( true ) + ( max( 250, $timeout_ms ) / 1000.0 );
	while ( microtime( true ) < $deadline ) {
		clearstatcache( true, $outbox_file );
		if ( is_file( $outbox_file ) && is_readable( $outbox_file ) ) {
			$raw = file_get_contents( $outbox_file );
			@unlink( $outbox_file );
			$decoded = is_string( $raw ) ? json_decode( $raw, true ) : null;
			return is_array( $decoded )
				? $decoded
				: array( 'requestId' => $req_id, 'status' => 'error', 'message' => 'Malformed JSON in IPC reply.' );
		}
		usleep( 5000 );
	}

	if ( 'result' !== $operation ) {
		$reconcile = gutendocs_ipc_request( 'result', $key, $base_hash, array( 'targetRequestId' => $req_id ), 3000 );
		if ( isset( $reconcile['status'] ) && ! in_array( $reconcile['status'], array( 'timeout', 'unknown' ), true ) ) {
			return $reconcile;
		}
	}

	return array(
		'requestId' => $req_id,
		'status'    => 'timeout',
		'message'   => sprintf( 'Timed out waiting for Node IPC reply for operation "%s".', $operation ),
	);
}
