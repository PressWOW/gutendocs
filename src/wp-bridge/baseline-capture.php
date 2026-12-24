<?php
/**
 * Gutendocs WordPress Bridge - Single-Startup Clean Baseline Capture Handshake
 *
 * License: GPL-2.0-or-later
 * License URI: https://www.gnu.org/licenses/gpl-2.0.html
 *
 * Executed from a private control mount outside /wordpress during Blueprint Step 1
 * on a cold baseline capture. Intentionally does NOT load wp-load.php or open SQLite,
 * keeping the freshly installed database quiescent while Node captures, sanitizes, and
 * atomically publishes the reusable clean baseline cache before preparing the live
 * per-run private environment.
 */

( static function (): void {
	$control_dir  = '/gutendocs-capture';
	$request_path = $control_dir . '/capture-request.json';
	$ready_tmp    = $control_dir . '/capture-ready.json.tmp';
	$ready_path   = $control_dir . '/capture-ready.json';
	$ack_path     = $control_dir . '/capture-ack.json';

	if ( ! is_readable( $request_path ) ) {
		throw new RuntimeException( 'Missing baseline capture request file.' );
	}
	$raw_request = file_get_contents( $request_path );
	$request     = is_string( $raw_request ) ? json_decode( $raw_request, true ) : null;
	if ( ! is_array( $request ) || empty( $request['nonce'] ) || ! is_string( $request['nonce'] ) ) {
		throw new RuntimeException( 'Invalid baseline capture request payload.' );
	}

	$nonce      = $request['nonce'];
	$timeout_ms = isset( $request['timeoutMs'] ) && is_numeric( $request['timeoutMs'] )
		? max( 5000, min( 120000, (int) $request['timeoutMs'] ) )
		: 60000;

	// Read $wp_version directly from version.php without loading WordPress or SQLite.
	$wp_version   = null;
	$version_file = '/wordpress/wp-includes/version.php';
	if ( is_readable( $version_file ) ) {
		$version_contents = file_get_contents( $version_file );
		if ( is_string( $version_contents ) && preg_match( '/\$wp_version\s*=\s*[\'"]([^\'"]+)[\'"]/', $version_contents, $matches ) ) {
			$wp_version = $matches[1];
		}
	}

	$ready_payload = array(
		'ok'        => true,
		'nonce'     => $nonce,
		'wpVersion' => $wp_version,
		'dbPath'    => defined( 'DB_PATH' ) ? (string) DB_PATH : ( defined( 'FQDB' ) ? (string) FQDB : null ),
		'dbEngine'  => defined( 'DB_ENGINE' ) ? (string) DB_ENGINE : null,
	);

	$encoded = json_encode( $ready_payload, JSON_UNESCAPED_SLASHES );
	if ( ! is_string( $encoded ) || false === file_put_contents( $ready_tmp, $encoded ) ) {
		throw new RuntimeException( 'Failed to write baseline capture readiness marker.' );
	}
	if ( ! rename( $ready_tmp, $ready_path ) ) {
		@unlink( $ready_tmp );
		throw new RuntimeException( 'Failed to atomically publish baseline capture readiness marker.' );
	}

	$deadline = microtime( true ) + ( $timeout_ms / 1000.0 );
	while ( microtime( true ) < $deadline ) {
		clearstatcache( true, $ack_path );
		if ( is_readable( $ack_path ) ) {
			$raw_ack = file_get_contents( $ack_path );
			$ack     = is_string( $raw_ack ) ? json_decode( $raw_ack, true ) : null;
			if ( is_array( $ack ) && isset( $ack['nonce'] ) && is_string( $ack['nonce'] ) && hash_equals( $nonce, $ack['nonce'] ) ) {
				if ( empty( $ack['ok'] ) ) {
					$reason = isset( $ack['error'] ) && is_string( $ack['error'] )
						? $ack['error']
						: 'Baseline capture aborted by host.';
					throw new RuntimeException( $reason );
				}
				return;
			}
		}
		usleep( 20000 );
	}

	throw new RuntimeException( 'Timed out waiting for host baseline capture acknowledgement.' );
} )();
