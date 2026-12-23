<?php
/**
 * Gutendocs Bridge - Mounted File IPC Client
 *
 * License: GPL-2.0-or-later
 */

defined( 'ABSPATH' ) || exit;

/**
 * Publish a JSON file atomically via temporary file + rename.
 *
 * @param string               $target_path Absolute VFS path.
 * @param array<string, mixed> $data        Payload to JSON-encode.
 * @return bool
 */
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
	$written  = file_put_contents( $tmp_path, $encoded );
	if ( false === $written ) {
		@unlink( $tmp_path );
		return false;
	}
	if ( ! rename( $tmp_path, $target_path ) ) {
		@unlink( $tmp_path );
		return false;
	}
	return true;
}

/**
 * Send a synchronous file-IPC request to Node and wait up to $timeout_ms for the matching reply.
 *
 * @param string               $operation  One of ping, check, save, delete, result, media.
 * @param string|null          $key        Document key (`folder/stem`) or null.
 * @param string|null          $base_hash  SHA-256 hex of loaded source bytes or null for create.
 * @param array<string, mixed> $payload    Operation-specific payload.
 * @param int                  $timeout_ms Bounded wait in milliseconds.
 * @param string|null          $request_id Optional explicit request ID for retries.
 * @return array<string, mixed>
 */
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
		return array(
			'status'  => 'error',
			'message' => 'Gutendocs IPC configuration is unavailable.',
		);
	}

	$ipc_dir    = rtrim( (string) $config['ipcDir'], '/' );
	$inbox_dir  = $ipc_dir . '/inbox';
	$outbox_dir = $ipc_dir . '/outbox';
	$req_id     = $request_id ?: ( 'req_' . bin2hex( random_bytes( 12 ) ) );

	$envelope = array(
		'version'   => 1,
		'session'   => (string) $config['sessionId'],
		'requestId' => $req_id,
		'operation' => $operation,
		'key'       => $key,
		'baseHash'  => $base_hash,
		'payload'   => $payload,
	);

	$inbox_file  = $inbox_dir . '/' . $req_id . '.json';
	$outbox_file = $outbox_dir . '/' . $req_id . '.json';

	if ( ! gutendocs_write_atomic_json( $inbox_file, $envelope ) ) {
		return array(
			'requestId' => $req_id,
			'status'    => 'error',
			'message'   => 'Failed to publish IPC request to exchange directory.',
		);
	}

	$deadline = microtime( true ) + ( max( 250, $timeout_ms ) / 1000.0 );
	while ( microtime( true ) < $deadline ) {
		clearstatcache( true, $outbox_file );
		if ( is_file( $outbox_file ) && is_readable( $outbox_file ) ) {
			$raw = file_get_contents( $outbox_file );
			@unlink( $outbox_file );
			if ( is_string( $raw ) ) {
				$decoded = json_decode( $raw, true );
				if ( is_array( $decoded ) ) {
					return $decoded;
				}
			}
			return array(
				'requestId' => $req_id,
				'status'    => 'error',
				'message'   => 'Received malformed JSON in IPC reply.',
			);
		}
		usleep( 15000 ); // 15 ms bounded poll
	}

	// Timeout is indeterminate: attempt one bounded outcome reconciliation via `result` operation.
	if ( 'result' !== $operation ) {
		$reconcile = gutendocs_ipc_request(
			'result',
			$key,
			$base_hash,
			array( 'targetRequestId' => $req_id ),
			3000
		);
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
