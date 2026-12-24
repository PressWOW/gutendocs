<?php
/**
 * Gutendocs Bridge - Write-Through Sync, Conflict Guard, Rollback, and Media Staging
 *
 * License: GPL-2.0-or-later
 */

defined( 'ABSPATH' ) || exit;

require_once __DIR__ . '/reconcile.php';

/**
 * Register all edit-mode synchronization hooks, REST routes, and block editor assets.
 */
function gutendocs_register_sync_hooks(): void {
	gutendocs_register_reconcile_hooks();
	add_action( 'rest_api_init', 'gutendocs_register_rest_routes' );
	add_action( 'enqueue_block_editor_assets', 'gutendocs_enqueue_editor_sync_assets' );

	// Register REST pre-insert conflict guard and response sync metadata AFTER custom types are registered (init 99).
	add_action( 'init', 'gutendocs_register_rest_pre_insert_guards', 100 );

	// Write-through persistence, delete guards, REST error propagation, and adjacent media staging.
	add_action( 'save_post', 'gutendocs_on_save_post', 20, 3 );
	add_filter( 'pre_trash_post', 'gutendocs_on_pre_trash_or_delete', 10, 2 );
	add_filter( 'pre_delete_post', 'gutendocs_on_pre_delete_post', 10, 3 );
	add_filter( 'rest_request_after_callbacks', 'gutendocs_propagate_rest_sync_error', 99, 3 );
	add_filter( 'wp_handle_upload', 'gutendocs_stage_uploaded_media', 20, 2 );
	add_filter( 'update_attached_file', 'gutendocs_attach_staged_media_meta', 10, 2 );
	add_filter( 'wp_get_attachment_url', 'gutendocs_filter_staged_attachment_url', 20, 2 );
}

/**
 * Attach `rest_pre_insert_{$post_type}` guards and `rest_prepare_{$post_type}` sync headers for all managed types.
 */
function gutendocs_register_rest_pre_insert_guards(): void {
	foreach ( gutendocs_managed_post_types() as $post_type ) {
		add_filter( "rest_pre_insert_{$post_type}", 'gutendocs_rest_pre_insert_conflict_guard', 10, 2 );
		add_filter( "rest_prepare_{$post_type}", 'gutendocs_rest_attach_sync_metadata', 20, 3 );
	}
}

/**
 * Expose current Gutendocs key and baseHash directly on managed post REST responses
 * so Gutenberg updates its in-memory hash synchronously on save (eliminating post-save self-conflicts).
 *
 * @param WP_REST_Response     $response REST response.
 * @param WP_Post              $post     Post object.
 * @param WP_REST_Request|null $request  REST request.
 * @return WP_REST_Response
 */
function gutendocs_rest_attach_sync_metadata( WP_REST_Response $response, WP_Post $post, ?WP_REST_Request $request = null ): WP_REST_Response {
	$key        = (string) get_post_meta( $post->ID, '_gutendocs_key', true );
	$base_hash  = (string) get_post_meta( $post->ID, '_gutendocs_base_hash', true );
	$source_gen = (string) get_post_meta( $post->ID, '_gutendocs_source_generation', true );
	$proj_hash  = (string) get_post_meta( $post->ID, '_gutendocs_projection_hash', true );
	$revision   = (int) get_post_meta( $post->ID, '_gutendocs_revision', true );
	$retired    = function_exists( 'gutendocs_is_post_tombstoned' ) && gutendocs_is_post_tombstoned( (int) $post->ID );

	if ( '' !== $key ) {
		$response->header( 'X-Gutendocs-Key', $key );
	}
	if ( '' !== $base_hash ) {
		$response->header( 'X-Gutendocs-Base-Hash', $base_hash );
	}
	if ( '' !== $source_gen ) {
		$response->header( 'X-Gutendocs-Source-Generation', $source_gen );
	}
	$data = $response->get_data();
	if ( is_array( $data ) ) {
		$gutendocs_data = array(
			'key'              => $key,
			'baseHash'         => '' !== $base_hash ? $base_hash : null,
			'sourceGeneration' => '' !== $source_gen ? $source_gen : null,
			'projectionHash'   => '' !== $proj_hash ? $proj_hash : null,
			'revision'         => $revision,
			'retired'          => $retired,
		);
		if ( $request instanceof WP_REST_Request && function_exists( 'gutendocs_attach_edit_snapshot_to_rest_data' ) ) {
			$gutendocs_data = gutendocs_attach_edit_snapshot_to_rest_data( $gutendocs_data, (int) $post->ID, $request );
		}
		if ( $request instanceof WP_REST_Request && 'edit' === $request->get_param( 'context' ) && function_exists( 'gutendocs_get_pinned_post_state' ) ) {
			$pinned = gutendocs_get_pinned_post_state( (int) $post->ID );
			if ( is_array( $pinned ) && ! empty( $pinned['diagnostics'] ) ) {
				$gutendocs_data['diagnostics'] = array_values( (array) $pinned['diagnostics'] );
			}
		}
		$data['gutendocs'] = apply_filters( 'gutendocs_rest_sync_metadata', $gutendocs_data, $post );
		$response->set_data( $data );
	}
	return $response;
}

/**
 * Register Gutendocs REST endpoints for disk conflict polling and reload.
 */
function gutendocs_register_rest_routes(): void {
	register_rest_route(
		'gutendocs/v1',
		'/status/(?P<id>\d+)',
		array(
			'methods'             => 'GET',
			'callback'            => 'gutendocs_rest_get_document_status',
			'permission_callback' => static function ( WP_REST_Request $request ): bool {
				return current_user_can( 'edit_post', (int) $request['id'] );
			},
		)
	);

	register_rest_route(
		'gutendocs/v1',
		'/reload/(?P<id>\d+)',
		array(
			'methods'             => 'POST',
			'callback'            => 'gutendocs_rest_reload_document',
			'permission_callback' => static function ( WP_REST_Request $request ): bool {
				return current_user_can( 'edit_post', (int) $request['id'] );
			},
		)
	);
}

/**
 * Enqueue the native Gutenberg conflict-guard & polling script in the block editor.
 */
function gutendocs_enqueue_editor_sync_assets(): void {
	$post = get_post();
	if ( ! $post instanceof WP_Post || ! in_array( $post->post_type, gutendocs_managed_post_types(), true ) ) {
		return;
	}

	wp_enqueue_script(
		'gutendocs-editor-sync',
		gutendocs_bridge_url( 'assets/editor-sync.js' ),
		array( 'wp-api-fetch', 'wp-data', 'wp-notices', 'wp-element', 'wp-components', 'wp-plugins', 'wp-editor', 'wp-blocks' ),
		'1.1.0',
		true
	);

	$pinned      = function_exists( 'gutendocs_get_pinned_post_state' )
		? gutendocs_get_pinned_post_state( (int) $post->ID )
		: null;
	$rest_base   = function_exists( 'gutendocs_get_post_type_rest_route_base' )
		? ( gutendocs_get_post_type_rest_route_base( $post->post_type ) ?? ( '/wp/v2/' . $post->post_type ) )
		: ( '/wp/v2/' . $post->post_type );
	$retired     = ( function_exists( 'gutendocs_is_post_tombstoned' ) && gutendocs_is_post_tombstoned( (int) $post->ID ) )
		|| ( is_array( $pinned ) && ! empty( $pinned['retired'] ) );
	$diagnostics = is_array( $pinned ) && ! empty( $pinned['diagnostics'] ) && is_array( $pinned['diagnostics'] )
		? array_values( $pinned['diagnostics'] )
		: array();
	$init_status = is_array( $pinned ) && isset( $pinned['status'] ) ? (string) $pinned['status'] : 'ok';

	wp_localize_script(
		'gutendocs-editor-sync',
		'gutendocsEditorState',
		array(
			'postId'             => (int) $post->ID,
			'postType'           => (string) $post->post_type,
			'restBase'           => $rest_base,
			'hierarchical'       => is_post_type_hierarchical( $post->post_type ),
			'key'                => (string) get_post_meta( $post->ID, '_gutendocs_key', true ),
			'baseHash'           => (string) get_post_meta( $post->ID, '_gutendocs_base_hash', true ),
			'sourceGeneration'   => (string) get_post_meta( $post->ID, '_gutendocs_source_generation', true ),
			'projectionHash'     => (string) get_post_meta( $post->ID, '_gutendocs_projection_hash', true ),
			'revision'           => (int) get_post_meta( $post->ID, '_gutendocs_revision', true ),
			'retired'            => $retired,
			'initialStatus'      => $init_status,
			'initialDiagnostics' => $diagnostics,
			'initialMessage'     => is_array( $pinned ) && isset( $pinned['message'] ) ? (string) $pinned['message'] : '',
			'pollInterval'       => 750,
			'writeLocked'        => (bool) get_option( 'gutendocs_write_locked', false ),
		)
	);
}

/**
 * Check whether writes are locked after an unrecoverable rollback failure.
 */
function gutendocs_is_write_locked(): bool {
	return (bool) get_option( 'gutendocs_write_locked', false );
}

/**
 * Record an error to be propagated on the current REST request and/or classic admin screen.
 *
 * @param WP_Error $error Error instance.
 */
function gutendocs_record_sync_error( WP_Error $error ): void {
	$GLOBALS['gutendocs_last_sync_error'] = $error;
	$user_id                              = get_current_user_id();
	if ( $user_id > 0 ) {
		set_transient( 'gutendocs_sync_error_' . $user_id, $error->get_error_message(), 60 );
	}
}

/**
 * Compute sibling renamed key from an existing key (`folder/stem`) and a new WordPress slug.
 */
function gutendocs_compute_sibling_key( string $current_key, string $new_slug ): string {
	$slash = strpos( $current_key, '/' );
	if ( false === $slash ) {
		return $current_key;
	}
	$folder   = substr( $current_key, 0, $slash );
	$stem     = substr( $current_key, $slash + 1 );
	$segments = explode( '/', $stem );
	$count    = count( $segments );

	if ( $count > 0 && 'index' === $segments[ $count - 1 ] ) {
		if ( 1 === $count ) {
			return $folder . '/' . $new_slug;
		}
		$segments[ $count - 2 ] = $new_slug;
		return $folder . '/' . implode( '/', $segments );
	}

	$segments[ $count - 1 ] = $new_slug;
	return $folder . '/' . implode( '/', $segments );
}

/**
 * Extract an explicit 64-hex SHA-256 header from a REST request or PHP `$_SERVER`.
 */
function gutendocs_extract_hex64_header( string $header_name, ?WP_REST_Request $request = null ): ?string {
	$raw = null;
	if ( $request instanceof WP_REST_Request ) {
		$raw = $request->get_header( strtolower( $header_name ) );
	} else {
		$server_key = 'HTTP_' . strtoupper( str_replace( '-', '_', $header_name ) );
		if ( isset( $_SERVER[ $server_key ] ) ) {
			$raw = (string) $_SERVER[ $server_key ];
		}
	}
	if ( is_string( $raw ) && preg_match( '/\A[a-f0-9]{64}\z/i', trim( $raw ) ) ) {
		return strtolower( trim( $raw ) );
	}
	return null;
}

/**
 * Extract an explicit `sourceGeneration` header (`g1`, `g2`, ...) from a REST request or `$_SERVER`.
 */
function gutendocs_extract_generation_header( string $header_name, ?WP_REST_Request $request = null ): ?string {
	$raw = null;
	if ( $request instanceof WP_REST_Request ) {
		$raw = $request->get_header( strtolower( $header_name ) );
	} else {
		$server_key = 'HTTP_' . strtoupper( str_replace( '-', '_', $header_name ) );
		if ( isset( $_SERVER[ $server_key ] ) ) {
			$raw = (string) $_SERVER[ $server_key ];
		}
	}
	if ( is_string( $raw ) && preg_match( '/\Ag[1-9][0-9]{0,15}\z/', trim( $raw ) ) ) {
		return trim( $raw );
	}
	return null;
}

/**
 * Extract the effective baseHash submitted for a request (used for non-REST admin hooks and read checks).
 * Tracked REST mutations MUST use `gutendocs_extract_hex64_header()` directly with zero SQLite fallback.
 */
function gutendocs_request_base_hash( int $post_id, ?WP_REST_Request $request = null ): ?string {
	$header = gutendocs_extract_hex64_header( 'x-gutendocs-base-hash', $request );
	if ( null !== $header ) {
		return $header;
	}
	$stored = get_post_meta( $post_id, '_gutendocs_base_hash', true );
	return is_string( $stored ) && '' !== $stored ? $stored : null;
}

/**
 * REST pre-insert conflict guard: validates version tuple V = (key, sourceGeneration, baseHash),
 * enforces tombstones, handles one-shot explicit overwrites, and rejects stale/invalid saves
 * BEFORE WordPress mutates SQLite.
 *
 * @param stdClass        $prepared_post Prepared post object.
 * @param WP_REST_Request $request       REST request.
 * @return stdClass|WP_Error
 */
function gutendocs_rest_pre_insert_conflict_guard( $prepared_post, WP_REST_Request $request ) {
	if ( gutendocs_is_importing() ) {
		return $prepared_post;
	}

	// Ignore autosave routes and internal autosave execution completely.
	if (
		( defined( 'DOING_AUTOSAVE' ) && DOING_AUTOSAVE ) ||
		! empty( $GLOBALS['gutendocs_handling_autosave'] ) ||
		false !== strpos( $request->get_route(), '/autosaves' )
	) {
		return $prepared_post;
	}

	if ( gutendocs_is_write_locked() ) {
		return new WP_Error(
			'gutendocs_write_locked',
			'Gutendocs locked further writes after a reconciliation failure. Restart gutendocs edit to reimport from disk.',
			array( 'status' => 409 )
		);
	}

	if ( function_exists( 'gutendocs_validate_raw_overrides_request' ) ) {
		$overrides_err = gutendocs_validate_raw_overrides_request( $request );
		if ( $overrides_err instanceof WP_Error ) {
			return $overrides_err;
		}
	}

	$post_id        = isset( $prepared_post->ID ) ? (int) $prepared_post->ID : 0;
	$hook_name      = current_filter();
	$post_type      = 0 === strpos( $hook_name, 'rest_pre_insert_' )
		? substr( $hook_name, strlen( 'rest_pre_insert_' ) )
		: ( isset( $prepared_post->post_type ) ? (string) $prepared_post->post_type : '' );
	$req_slug       = $request->get_param( 'slug' );
	$requested_slug = null;
	if ( is_string( $req_slug ) && '' !== trim( $req_slug ) ) {
		$requested_slug                      = sanitize_title( $req_slug );
		$GLOBALS['gutendocs_requested_slug'] = $requested_slug;
	} else {
		unset( $GLOBALS['gutendocs_requested_slug'] );
	}

	// Check tombstone BEFORE auto-draft / create branch so a retired post can NEVER recreate a deleted file!
	if ( $post_id > 0 && function_exists( 'gutendocs_is_post_tombstoned' ) && gutendocs_is_post_tombstoned( $post_id ) ) {
		return new WP_Error(
			'gutendocs_document_retired',
			'File deleted or moved. Copy your edits to rescue them.',
			array(
				'status'    => 409,
				'gutendocs' => array(
					'key'     => (string) get_post_meta( $post_id, '_gutendocs_key', true ),
					'retired' => true,
					'exists'  => false,
				),
			)
		);
	}

	if ( $post_id <= 0 ) {
		// Genuinely new untracked item: create path (collision-safe exclusive write enforced on save).
		$GLOBALS['gutendocs_active_rest_base_hash'] = null;
		if ( function_exists( 'gutendocs_begin_pending_rest_write' ) ) {
			gutendocs_begin_pending_rest_write(
				array(
					'is_create'            => true,
					'post_id'              => 0,
					'post_type'            => $post_type,
					'base_hash'            => null,
					'source_generation'    => null,
					'explicit_parent_sent' => $request->has_param( 'parent' ),
					'requested_slug'       => $requested_slug,
				)
			);
		}
		return $prepared_post;
	}

	$key = (string) get_post_meta( $post_id, '_gutendocs_key', true );

	// Only genuinely never-keyed items (e.g. post-new.php auto-drafts) may take the create branch
	if ( '' === $key ) {
		$GLOBALS['gutendocs_active_rest_base_hash'] = null;
		if ( function_exists( 'gutendocs_begin_pending_rest_write' ) ) {
			gutendocs_begin_pending_rest_write(
				array(
					'is_create'            => true,
					'post_id'              => $post_id,
					'post_type'            => $post_type,
					'base_hash'            => null,
					'source_generation'    => null,
					'explicit_parent_sent' => $request->has_param( 'parent' ),
					'requested_slug'       => $requested_slug,
				)
			);
		}
		return $prepared_post;
	}

	// Tracked document update: strictly require tab's version tuple V = (key, sourceGeneration, baseHash) (NO SQLite fallback!)
	$stored_gen     = (string) get_post_meta( $post_id, '_gutendocs_source_generation', true );
	$stored_hash    = (string) get_post_meta( $post_id, '_gutendocs_base_hash', true );
	$stored_rev     = (int) get_post_meta( $post_id, '_gutendocs_revision', true );
	$tab_base_hash  = gutendocs_extract_hex64_header( 'x-gutendocs-base-hash', $request );
	$tab_gen        = gutendocs_extract_generation_header( 'x-gutendocs-source-generation', $request );
	$tab_key_raw    = $request->get_header( 'x-gutendocs-key' );
	$tab_key        = is_string( $tab_key_raw ) ? trim( $tab_key_raw ) : '';
	$overwrite_hash = gutendocs_extract_hex64_header( 'x-gutendocs-overwrite-hash', $request );
	$overwrite_gen  = gutendocs_extract_generation_header( 'x-gutendocs-overwrite-generation', $request );
	$is_overwrite   = ( null !== $overwrite_hash );

	if ( null === $tab_base_hash ) {
		return new WP_Error(
			'gutendocs_missing_version',
			'Missing or invalid X-Gutendocs-Base-Hash header for tracked document save. Reload the editor and try again.',
			array(
				'status'    => 409,
				'gutendocs' => array(
					'key'              => $key,
					'sourceGeneration' => $stored_gen,
					'currentHash'      => $stored_hash,
					'exists'           => true,
				),
			)
		);
	}

	if ( '' !== $stored_gen && null === $tab_gen ) {
		return new WP_Error(
			'gutendocs_missing_version',
			'Missing or invalid X-Gutendocs-Source-Generation header for tracked document save. Reload the editor and try again.',
			array(
				'status'    => 409,
				'gutendocs' => array(
					'key'              => $key,
					'sourceGeneration' => $stored_gen,
					'currentHash'      => $stored_hash,
					'exists'           => true,
				),
			)
		);
	}

	if ( '' === $tab_key || $tab_key !== $key ) {
		return new WP_Error(
			'' === $tab_key ? 'gutendocs_missing_version' : 'gutendocs_key_mismatch',
			'' === $tab_key
				? 'Missing X-Gutendocs-Key header for tracked document save. Reload the editor and try again.'
				: sprintf( 'Document identity changed from "%s" to "%s". Reload the editor.', $tab_key, $key ),
			array(
				'status'    => 409,
				'gutendocs' => array(
					'key'              => $key,
					'sourceGeneration' => $stored_gen,
					'currentHash'      => $stored_hash,
					'exists'           => true,
				),
			)
		);
	}

	if ( $is_overwrite && '' !== $stored_gen && null === $overwrite_gen ) {
		return new WP_Error(
			'gutendocs_missing_version',
			'Explicit overwrite requires X-Gutendocs-Overwrite-Generation matching the reviewed disk generation.',
			array(
				'status'    => 409,
				'gutendocs' => array(
					'key'              => $key,
					'sourceGeneration' => $stored_gen,
					'currentHash'      => $stored_hash,
					'exists'           => true,
				),
			)
		);
	}

	$expected_hash = $is_overwrite ? $overwrite_hash : $tab_base_hash;
	$expected_gen  = $is_overwrite
		? ( $overwrite_gen ?? $tab_gen ?? ( '' !== $stored_gen ? $stored_gen : null ) )
		: ( $tab_gen ?? ( '' !== $stored_gen ? $stored_gen : null ) );

	if ( '' !== $stored_gen && null !== $expected_gen && $expected_gen !== $stored_gen ) {
		return new WP_Error(
			'gutendocs_generation_mismatch',
			'This editor tab holds an outdated document generation. Reload or rescue your edits.',
			array(
				'status'    => 409,
				'gutendocs' => array(
					'key'              => $key,
					'sourceGeneration' => $stored_gen,
					'currentHash'      => $stored_hash,
					'exists'           => true,
				),
			)
		);
	}

	// Ordinary save (non-overwrite) must also match SQLite's confirmed baseHash so a partial REST update
	// from a stale tab never mixes in another tab's newer SQLite fields.
	if ( ! $is_overwrite && '' !== $stored_hash && $expected_hash !== $stored_hash ) {
		$live_check = gutendocs_ipc_request(
			'check',
			$key,
			$expected_hash,
			array(
				'includeDocument'  => false,
				'sourceGeneration' => $expected_gen,
			),
			10000
		);
		$is_retired = ! empty( $live_check['retired'] ) || 'missing' === ( $live_check['status'] ?? '' );
		if ( $is_retired && function_exists( 'gutendocs_quarantine_post' ) ) {
			gutendocs_quarantine_post( $post_id, 'deleted' );
		}
		return new WP_Error(
			$is_retired ? 'gutendocs_document_retired' : 'gutendocs_disk_conflict',
			(string) ( $live_check['message'] ?? 'This document changed since you opened it.' ),
			array(
				'status'    => 409,
				'gutendocs' => array(
					'key'              => $key,
					'baseHash'         => $expected_hash,
					'currentHash'      => $live_check['currentHash'] ?? $stored_hash,
					'sourceGeneration' => $live_check['sourceGeneration'] ?? $stored_gen,
					'projectionHash'   => $live_check['projectionHash'] ?? null,
					'exists'           => $live_check['exists'] ?? ! $is_retired,
					'retired'          => $is_retired,
				),
			)
		);
	}

	$GLOBALS['gutendocs_active_rest_base_hash'] = $expected_hash;

	$check = gutendocs_ipc_request(
		'check',
		$key,
		$expected_hash,
		array(
			'includeDocument'  => false,
			'sourceGeneration' => $expected_gen,
		),
		10000
	);

	$check_status = (string) ( $check['status'] ?? 'error' );
	if ( 'ok' !== $check_status ) {
		if ( 'missing' === $check_status || ! empty( $check['retired'] ) ) {
			if ( function_exists( 'gutendocs_quarantine_post' ) ) {
				gutendocs_quarantine_post( $post_id, 'deleted' );
			}
			return new WP_Error(
				'gutendocs_document_retired',
				(string) ( $check['message'] ?? 'File deleted or moved. Copy your edits to rescue them.' ),
				array(
					'status'    => 409,
					'gutendocs' => array(
						'key'              => $key,
						'baseHash'         => $expected_hash,
						'currentHash'      => null,
						'sourceGeneration' => null,
						'exists'           => false,
						'retired'          => true,
					),
				)
			);
		}
		if ( 'invalid' === $check_status ) {
			return new WP_Error(
				'gutendocs_document_invalid',
				(string) ( $check['message'] ?? 'Markdown file on disk has validation errors. Fix the file before saving.' ),
				array(
					'status'    => 422,
					'gutendocs' => array(
						'key'              => $key,
						'baseHash'         => $expected_hash,
						'currentHash'      => $check['currentHash'] ?? null,
						'sourceGeneration' => $check['sourceGeneration'] ?? $stored_gen,
						'exists'           => true,
						'diagnostics'      => $check['diagnostics'] ?? array(),
					),
				)
			);
		}
		if ( 'settling' === $check_status || 'timeout' === $check_status ) {
			return new WP_Error(
				'gutendocs_file_settling',
				(string) ( $check['message'] ?? 'Markdown file is currently being updated on disk. Retry in a moment.' ),
				array( 'status' => 503 )
			);
		}
		$status_code = 'conflict' === $check_status ? 409 : 500;
		return new WP_Error(
			'conflict' === $check_status ? 'gutendocs_disk_conflict' : 'gutendocs_check_failed',
			(string) ( $check['message'] ?? 'This document changed on disk since you opened it.' ),
			array(
				'status'    => $status_code,
				'gutendocs' => array(
					'key'              => $key,
					'baseHash'         => $expected_hash,
					'currentHash'      => $check['currentHash'] ?? null,
					'sourceGeneration' => $check['sourceGeneration'] ?? $stored_gen,
					'projectionHash'   => $check['projectionHash'] ?? null,
					'exists'           => $check['exists'] ?? true,
					'retired'          => false,
				),
			)
		);
	}

	if ( function_exists( 'gutendocs_begin_pending_rest_write' ) ) {
		gutendocs_begin_pending_rest_write(
			array(
				'is_create'            => false,
				'post_id'              => $post_id,
				'post_type'            => $post_type,
				'key'                  => $key,
				'base_hash'            => $expected_hash,
				'source_generation'    => $expected_gen,
				'pre_write_revision'   => $stored_rev,
				'pre_write_base_hash'  => $stored_hash,
				'is_overwrite'         => $is_overwrite,
				'explicit_parent_sent' => $request->has_param( 'parent' ),
				'requested_slug'       => $requested_slug,
			)
		);
	}

	return $prepared_post;
}

/**
 * Restore the last confirmed SQLite projection under the import guard when Node rejects a post-save write.
 */
function gutendocs_rollback_post( int $post_id ): bool {
	$raw_snapshot                   = get_post_meta( $post_id, '_gutendocs_last_confirmed', true );
	$prev_importing                 = ! empty( $GLOBALS['gutendocs_importing'] );
	$GLOBALS['gutendocs_importing'] = true;
	kses_remove_filters();

	try {
		if ( ! is_string( $raw_snapshot ) || '' === $raw_snapshot ) {
			// Failed create: remove the unconfirmed post from SQLite.
			$deleted = wp_delete_post( $post_id, true );
			return false !== $deleted;
		}

		$snapshot = json_decode( $raw_snapshot, true );
		if ( ! is_array( $snapshot ) ) {
			return false;
		}

		$result = wp_update_post(
			wp_slash(
				array(
					'ID'           => $post_id,
					'post_title'   => (string) ( $snapshot['post_title'] ?? '' ),
					'post_name'    => (string) ( $snapshot['post_name'] ?? '' ),
					'post_content' => (string) ( $snapshot['post_content'] ?? '' ),
					'post_status'  => (string) ( $snapshot['post_status'] ?? 'publish' ),
					'menu_order'   => (int) ( $snapshot['menu_order'] ?? 0 ),
					'post_parent'  => (int) ( $snapshot['post_parent'] ?? 0 ),
				)
			),
			true
		);
		if ( is_wp_error( $result ) ) {
			return false;
		}

		if ( isset( $snapshot['key'] ) ) {
			update_post_meta( $post_id, '_gutendocs_key', (string) $snapshot['key'] );
		}
		if ( isset( $snapshot['baseHash'] ) ) {
			update_post_meta( $post_id, '_gutendocs_base_hash', (string) $snapshot['baseHash'] );
		}
		if ( function_exists( 'gutendocs_restore_metadata_from_confirmed' ) ) {
			gutendocs_restore_metadata_from_confirmed( $post_id, $snapshot );
		}
		return true;
	} finally {
		if ( ! $prev_importing ) {
			kses_init_filters();
		}
		$GLOBALS['gutendocs_importing'] = $prev_importing;
	}
}

/**
 * Synchronously write through managed post saves (create, update, sibling rename) to Node.
 *
 * @param int     $post_id Post ID.
 * @param WP_Post $post    Post object.
 * @param bool    $update  Whether this is an update.
 */
function gutendocs_on_save_post( int $post_id, WP_Post $post, bool $update ): void {
	unset( $update );
	if ( gutendocs_is_importing() ) {
		return;
	}
	if (
		( defined( 'DOING_AUTOSAVE' ) && DOING_AUTOSAVE ) ||
		! empty( $GLOBALS['gutendocs_handling_autosave'] ) ||
		wp_is_post_revision( $post_id ) ||
		wp_is_post_autosave( $post_id )
	) {
		return;
	}
	if ( in_array( $post->post_status, array( 'auto-draft', 'inherit', 'trash', 'gutendocs_retired' ), true ) ) {
		return;
	}
	if ( ! in_array( $post->post_type, gutendocs_managed_post_types(), true ) ) {
		return;
	}

	// Defer managed REST writes until `rest_after_insert_{$post_type}` runs after meta and featured_media updates.
	if ( function_exists( 'gutendocs_defer_rest_save_post' ) && gutendocs_defer_rest_save_post( $post_id, $post ) ) {
		return;
	}

	if ( function_exists( 'gutendocs_persist_post_save' ) ) {
		gutendocs_persist_post_save( $post );
	}
}

/**
 * Shared pre-trash / pre-delete conflict check and once-per-source deletion dispatch.
 *
 * @param mixed   $check Short-circuit value (null to proceed, false to veto).
 * @param WP_Post $post  Post being trashed or deleted.
 * @return mixed
 */
function gutendocs_on_pre_trash_or_delete( $check, WP_Post $post ) {
	if ( null !== $check || gutendocs_is_importing() ) {
		return $check;
	}
	if ( ! in_array( $post->post_type, gutendocs_managed_post_types(), true ) ) {
		return $check;
	}

	$key = (string) get_post_meta( $post->ID, '_gutendocs_key', true );
	if ( '' === $key ) {
		return $check;
	}

	// Reject deleting/trashing a post quarantined/retired by an external deletion or move
	if ( 'gutendocs_retired' === $post->post_status ) {
		gutendocs_record_sync_error(
			new WP_Error(
				'gutendocs_document_retired',
				'File was already deleted or moved on disk.',
				array(
					'status'    => 409,
					'gutendocs' => array(
						'key'     => $key,
						'retired' => true,
						'exists'  => false,
					),
				)
			)
		);
		return false;
	}

	// Dispatch deletion at most once per source file (e.g. trash followed by empty trash).
	if ( get_post_meta( $post->ID, '_gutendocs_deleted', true ) ) {
		return $check;
	}

	if ( gutendocs_is_write_locked() ) {
		gutendocs_record_sync_error(
			new WP_Error(
				'gutendocs_write_locked',
				'Gutendocs locked writes after a reconciliation failure. Restart gutendocs edit to reimport.',
				array( 'status' => 409 )
			)
		);
		return false;
	}

	$base_hash  = gutendocs_request_base_hash( $post->ID, null );
	$source_gen = gutendocs_extract_generation_header( 'x-gutendocs-source-generation', null )
		?? (string) get_post_meta( $post->ID, '_gutendocs_source_generation', true );
	$payload    = '' !== $source_gen ? array( 'sourceGeneration' => $source_gen ) : array();
	$reply      = gutendocs_ipc_request( 'delete', $key, $base_hash, $payload, 15000 );

	if ( 'ok' === ( $reply['status'] ?? '' ) ) {
		update_post_meta( $post->ID, '_gutendocs_deleted', '1' );
		return $check;
	}

	$status      = (string) ( $reply['status'] ?? 'error' );
	$http_status = 'conflict' === $status ? 409 : 500;
	$is_retired  = ! empty( $reply['retired'] );
	if ( $is_retired && function_exists( 'gutendocs_quarantine_post' ) ) {
		gutendocs_quarantine_post( $post->ID, 'deleted' );
	}
	gutendocs_record_sync_error(
		new WP_Error(
			$is_retired ? 'gutendocs_document_retired' : ( 'conflict' === $status ? 'gutendocs_delete_conflict' : 'gutendocs_delete_failed' ),
			(string) ( $reply['message'] ?? 'Could not delete document on disk.' ),
			array(
				'status'    => $http_status,
				'gutendocs' => array(
					'key'                => $key,
					'currentHash'        => $reply['currentHash'] ?? null,
					'sourceGeneration'   => $reply['sourceGeneration'] ?? null,
					'retired'            => $is_retired,
					'exists'             => $reply['exists'] ?? ! $is_retired,
					'affectedReferences' => $reply['affectedReferences'] ?? null,
				),
			)
		)
	);

	// Veto the SQLite trash/delete mutation before it happens!
	return false;
}

/**
 * Wrapper for pre_delete_post which passes ($delete, $post, $force_delete).
 *
 * @param mixed   $delete       Short-circuit value.
 * @param WP_Post $post         Post being deleted.
 * @param bool    $force_delete Whether bypassing trash.
 * @return mixed
 */
function gutendocs_on_pre_delete_post( $delete, WP_Post $post, bool $force_delete ) {
	unset( $force_delete );
	return gutendocs_on_pre_trash_or_delete( $delete, $post );
}

/**
 * Replace a REST API success response with any recorded write-through WP_Error so Gutenberg
 * never sees a false positive after a post-save or pre-delete rejection.
 *
 * @param WP_REST_Response|WP_HTTP_Response|WP_Error|mixed $response Response.
 * @param array<string, mixed>                             $handler  Route handler.
 * @param WP_REST_Request                                  $request  Request.
 * @return mixed
 */
function gutendocs_propagate_rest_sync_error( $response, array $handler, WP_REST_Request $request ) {
	unset( $handler, $request );
	if ( function_exists( 'gutendocs_reconcile_pending_rest_write' ) ) {
		gutendocs_reconcile_pending_rest_write();
	}
	if ( ! empty( $GLOBALS['gutendocs_last_sync_error'] ) && $GLOBALS['gutendocs_last_sync_error'] instanceof WP_Error ) {
		$error = $GLOBALS['gutendocs_last_sync_error'];
		unset( $GLOBALS['gutendocs_last_sync_error'] );
		return $error;
	}
	return $response;
}

/**
 * Stage uploaded media files into the owning document's adjacent `assets/` directory via IPC
 * before WordPress acknowledges the upload.
 *
 * @param array<string, mixed> $upload Upload array (`file`, `url`, `type`).
 * @param string               $context Upload context.
 * @return array<string, mixed>
 */
function gutendocs_stage_uploaded_media( array $upload, string $context ): array {
	unset( $context );
	if ( empty( $upload['file'] ) || ! is_readable( (string) $upload['file'] ) ) {
		return $upload;
	}

	$owner_key = null;
	$post_id   = isset( $_REQUEST['post_id'] ) ? (int) $_REQUEST['post_id'] : ( isset( $_REQUEST['post'] ) ? (int) $_REQUEST['post'] : 0 );
	if ( $post_id > 0 ) {
		$maybe_key = (string) get_post_meta( $post_id, '_gutendocs_key', true );
		if ( '' !== $maybe_key ) {
			$owner_key = $maybe_key;
		}
	}

	$bytes = file_get_contents( (string) $upload['file'] );
	if ( ! is_string( $bytes ) ) {
		return $upload;
	}

	$reply = gutendocs_ipc_request(
		'media',
		$owner_key,
		null,
		array(
			'filename'   => basename( (string) $upload['file'] ),
			'base64Data' => base64_encode( $bytes ),
		),
		15000
	);

	if ( 'ok' !== ( $reply['status'] ?? '' ) ) {
		return array(
			'error' => (string) ( $reply['message'] ?? 'Failed to stage media into document assets directory.' ),
		);
	}

	if ( ! empty( $reply['docsRelativePath'] ) ) {
		$docs_rel_path = ltrim( (string) $reply['docsRelativePath'], '/' );
		$config        = gutendocs_bridge_config();
		$media_base    = rtrim( (string) ( $config['mediaBasePath'] ?? '/wp-content/gutendocs-media' ), '/' );
		$encoded_rel   = function_exists( 'gutendocs_encode_media_relpath' )
			? gutendocs_encode_media_relpath( $docs_rel_path )
			: implode( '/', array_map( 'rawurlencode', explode( '/', $docs_rel_path ) ) );
		$upload['url'] = home_url( $media_base . '/' . $encoded_rel );

		if ( ! isset( $GLOBALS['gutendocs_staged_uploads'] ) || ! is_array( $GLOBALS['gutendocs_staged_uploads'] ) ) {
			$GLOBALS['gutendocs_staged_uploads'] = array();
		}
		$GLOBALS['gutendocs_staged_uploads'][ (string) $upload['file'] ] = array(
			'docsRelativePath' => $docs_rel_path,
			'ownerKey'         => $owner_key,
		);
	}

	return $upload;
}

/**
 * Persist staged media metadata when WordPress attaches the uploaded file so
 * wp_get_attachment_url() and REST `source_url` point to `/wp-content/gutendocs-media/...`.
 */
function gutendocs_attach_staged_media_meta( string $file, int $attachment_id ): string {
	if ( empty( $GLOBALS['gutendocs_staged_uploads'] ) || ! is_array( $GLOBALS['gutendocs_staged_uploads'] ) ) {
		return $file;
	}
	$candidates = array( $file );
	$uploads    = wp_get_upload_dir();
	if ( ! empty( $uploads['basedir'] ) && 0 !== strpos( $file, '/' ) ) {
		$candidates[] = rtrim( (string) $uploads['basedir'], '/' ) . '/' . ltrim( $file, '/' );
	}
	foreach ( $candidates as $candidate ) {
		if ( isset( $GLOBALS['gutendocs_staged_uploads'][ $candidate ] ) ) {
			$info = $GLOBALS['gutendocs_staged_uploads'][ $candidate ];
			update_post_meta( $attachment_id, '_gutendocs_media_relpath', (string) $info['docsRelativePath'] );
			if ( ! empty( $info['ownerKey'] ) ) {
				update_post_meta( $attachment_id, '_gutendocs_media_owner_key', (string) $info['ownerKey'] );
			}
			unset( $GLOBALS['gutendocs_staged_uploads'][ $candidate ] );
			break;
		}
	}
	return $file;
}

/**
 * Rewrite attachment URLs (including REST `source_url`) for staged media to `/wp-content/gutendocs-media/...`,
 * appending `?gd=<token>` when same-name image bytes were replaced on disk.
 */
function gutendocs_filter_staged_attachment_url( string $url, int $attachment_id ): string {
	$rel_path = (string) get_post_meta( $attachment_id, '_gutendocs_media_relpath', true );
	if ( '' === $rel_path ) {
		return $url;
	}
	$config      = gutendocs_bridge_config();
	$media_base  = rtrim( (string) ( $config['mediaBasePath'] ?? '/wp-content/gutendocs-media' ), '/' );
	$trimmed     = ltrim( $rel_path, '/' );
	$encoded_rel = function_exists( 'gutendocs_encode_media_relpath' )
		? gutendocs_encode_media_relpath( $trimmed )
		: implode( '/', array_map( 'rawurlencode', explode( '/', $trimmed ) ) );
	$resolved    = home_url( $media_base . '/' . $encoded_rel );
	$ver_token   = (string) get_post_meta( $attachment_id, '_gutendocs_media_digest_versioned', true );
	if ( '' !== $ver_token ) {
		$resolved .= '?gd=' . rawurlencode( $ver_token );
	}
	return $resolved;
}

/**
 * Prepare complete REST `record`, optional refreshed `mediaRecord`, and Gutendocs snapshot
 * fields for a refreshed managed post without recursing into `rest_dispatch_request`.
 *
 * @param int                       $post_id                  Managed post ID.
 * @param string                    $key                      Document key.
 * @param array<string, mixed>|null $projection               Optional projection returned from upsert.
 * @param bool                      $thumbnail_digest_changed Whether featured attachment bytes changed.
 * @return array<string, mixed>
 */
function gutendocs_prepare_refreshed_record_fields(
	int $post_id,
	string $key,
	?array $projection = null,
	bool $thumbnail_digest_changed = false
): array {
	// Always prepare mediaRecord when a thumbnail exists so other tabs also receive versioned URLs.
	unset( $thumbnail_digest_changed );
	$fresh_post = get_post( $post_id );
	if ( ! $fresh_post instanceof WP_Post ) {
		return array();
	}

	$record       = null;
	$media_record = null;
	$thumb_id     = (int) get_post_thumbnail_id( $post_id );

	$GLOBALS['gutendocs_in_internal_prepare'] = true;
	try {
		$type_obj   = get_post_type_object( $fresh_post->post_type );
		$controller = ( $type_obj && method_exists( $type_obj, 'get_rest_controller' ) && $type_obj->get_rest_controller() )
			? $type_obj->get_rest_controller()
			: new WP_REST_Posts_Controller( $fresh_post->post_type );
		$rest_route = function_exists( 'rest_get_route_for_post' )
			? rest_get_route_for_post( $fresh_post )
			: ( ( function_exists( 'gutendocs_get_post_type_rest_route_base' ) ? gutendocs_get_post_type_rest_route_base( $fresh_post->post_type ) : '/wp/v2/' . $fresh_post->post_type ) . '/' . $post_id );
		$prep_req   = new WP_REST_Request( 'GET', (string) $rest_route );
		$prep_req->set_param( 'context', 'edit' );
		$prep_resp = $controller->prepare_item_for_response( $fresh_post, $prep_req );
		if ( $prep_resp instanceof WP_REST_Response ) {
			$record = $prep_resp->get_data();
		}

		if ( $thumb_id > 0 ) {
			$att_post = get_post( $thumb_id );
			if ( $att_post instanceof WP_Post ) {
				$att_controller = new WP_REST_Attachments_Controller( 'attachment' );
				$att_req        = new WP_REST_Request( 'GET', '/wp/v2/media/' . $thumb_id );
				$att_req->set_param( 'context', 'edit' );
				$att_resp = $att_controller->prepare_item_for_response( $att_post, $att_req );
				if ( $att_resp instanceof WP_REST_Response ) {
					$media_record = $att_resp->get_data();
				}
			}
		}
	} finally {
		$GLOBALS['gutendocs_in_internal_prepare'] = false;
	}

	$parts = function_exists( 'gutendocs_split_key' ) ? gutendocs_split_key( $key ) : array( 'folder' => '', 'stem' => '' );
	$route = function_exists( 'gutendocs_compute_route_from_key' ) ? gutendocs_compute_route_from_key( $key ) : '';

	$fields = array(
		'folder'         => $parts['folder'],
		'stem'           => $parts['stem'],
		'route'          => $route,
		'title'          => (string) $fresh_post->post_title,
		'content'        => (string) $fresh_post->post_content,
		'slug'           => (string) $fresh_post->post_name,
		'status_post'    => (string) $fresh_post->post_status,
		'menu_order'     => (int) $fresh_post->menu_order,
		'parent'         => (int) $fresh_post->post_parent,
		'featured_media' => $thumb_id,
		'record'         => $record,
		'mediaRecord'    => $media_record,
	);

	$snap = null;
	if ( is_array( $projection ) && isset( $projection['snapshot'] ) ) {
		$snap = $projection['snapshot'];
	} elseif ( function_exists( 'gutendocs_get_confirmed_snapshot' ) ) {
		$snap = gutendocs_get_confirmed_snapshot( $post_id );
	}
	if ( is_array( $snap ) && function_exists( 'gutendocs_encode_nested_map_for_json' ) ) {
		$list_paths              = gutendocs_override_list_paths();
		$fields['overrides']     = gutendocs_encode_nested_map_for_json( $snap['overrides'], $list_paths );
		$fields['inherited']     = gutendocs_encode_nested_map_for_json( $snap['inherited'], $list_paths );
		$fields['effective']     = gutendocs_encode_nested_map_for_json( $snap['effective'], $list_paths );
		$fields['provenance']    = gutendocs_encode_flat_map_for_json( $snap['provenance'] );
		$fields['featuredImage'] = $snap['featuredImage'];
		$fields['aliases']       = isset( $snap['overrides']['aliases'] ) && is_array( $snap['overrides']['aliases'] )
			? array_values( $snap['overrides']['aliases'] )
			: array();
	}

	return $fields;
}

/**
 * REST handler: GET /gutendocs/v1/status/{id}
 * When `includeRecord=1` is passed by a clean tab and disk has a newer valid projection,
 * upserts the disposable SQLite projection and returns `record` + `mediaRecord` inline in
 * one single PHP/WASM + IPC round-trip (zero writes to disk).
 */
function gutendocs_rest_get_document_status( WP_REST_Request $request ): WP_REST_Response {
	$post_id        = (int) $request['id'];
	$key            = (string) get_post_meta( $post_id, '_gutendocs_key', true );
	$stored_gen     = (string) get_post_meta( $post_id, '_gutendocs_source_generation', true );
	$include_record = '1' === (string) $request->get_param( 'includeRecord' ) || true === $request->get_param( 'includeRecord' );
	$base           = gutendocs_extract_hex64_header( 'x-gutendocs-base-hash', $request )
		?? (string) get_post_meta( $post_id, '_gutendocs_base_hash', true );
	$req_gen        = gutendocs_extract_generation_header( 'x-gutendocs-source-generation', $request );
	if ( null === $req_gen ) {
		$param_gen = $request->get_param( 'sourceGeneration' );
		if ( is_string( $param_gen ) && preg_match( '/\Ag[1-9][0-9]{0,15}\z/', trim( $param_gen ) ) ) {
			$req_gen = trim( $param_gen );
		}
	}
	$eff_gen        = null !== $req_gen && '' !== $req_gen ? $req_gen : $stored_gen;
	$proj_hash      = gutendocs_extract_hex64_header( 'x-gutendocs-projection-hash', $request );
	if ( null === $proj_hash ) {
		$param_proj = $request->get_param( 'projectionHash' );
		if ( is_string( $param_proj ) && preg_match( '/\A[a-f0-9]{64}\z/i', trim( $param_proj ) ) ) {
			$proj_hash = strtolower( trim( $param_proj ) );
		}
	}

	if ( function_exists( 'gutendocs_is_post_tombstoned' ) && gutendocs_is_post_tombstoned( $post_id ) ) {
		$resp = new WP_REST_Response(
			array(
				'status'           => 'missing',
				'reason'           => 'retired',
				'exists'           => false,
				'retired'          => true,
				'key'              => $key,
				'sourceGeneration' => null,
				'baseHash'         => '' !== $base ? $base : null,
				'currentHash'      => null,
				'projectionHash'   => null,
				'revision'         => (int) get_post_meta( $post_id, '_gutendocs_revision', true ),
				'diagnostics'      => array(),
				'message'          => 'File deleted or moved. Copy your edits to rescue them.',
				'writeLocked'      => gutendocs_is_write_locked(),
			),
			200
		);
		$resp->header( 'Cache-Control', 'no-store' );
		return $resp;
	}

	if ( '' === $key ) {
		$resp = new WP_REST_Response(
			array(
				'status'           => 'untracked',
				'reason'           => 'untracked',
				'exists'           => false,
				'retired'          => false,
				'key'              => '',
				'sourceGeneration' => null,
				'baseHash'         => null,
				'currentHash'      => null,
				'projectionHash'   => null,
				'revision'         => 0,
				'diagnostics'      => array(),
				'writeLocked'      => gutendocs_is_write_locked(),
			),
			200
		);
		$resp->header( 'Cache-Control', 'no-store' );
		return $resp;
	}

	$reply = gutendocs_ipc_request(
		'check',
		$key,
		'' !== $base ? $base : null,
		array(
			'includeDocument'         => false,
			'includeDocumentOnChange' => $include_record,
			'includeAncestors'        => $include_record,
			'sourceGeneration'        => '' !== $eff_gen ? $eff_gen : null,
			'projectionHash'          => $proj_hash,
		),
		8000
	);

	$reply_status = (string) ( $reply['status'] ?? 'error' );
	$is_retired   = ! empty( $reply['retired'] ) || 'missing' === $reply_status;
	if ( $is_retired && function_exists( 'gutendocs_quarantine_post' ) ) {
		gutendocs_quarantine_post( $post_id, (string) ( $reply['reason'] ?? 'deleted' ) );
	}

	$payload = array(
		'status'           => $reply_status,
		'reason'           => (string) ( $reply['reason'] ?? $reply_status ),
		'key'              => $key,
		'sourceGeneration' => $reply['sourceGeneration'] ?? null,
		'baseHash'         => '' !== $base ? $base : null,
		'currentHash'      => $reply['currentHash'] ?? null,
		'projectionHash'   => $reply['projectionHash'] ?? null,
		'revision'         => isset( $reply['revision'] ) ? (int) $reply['revision'] : 0,
		'exists'           => $reply['exists'] ?? ! $is_retired,
		'retired'          => $is_retired,
		'diagnostics'      => isset( $reply['diagnostics'] ) && is_array( $reply['diagnostics'] ) ? $reply['diagnostics'] : array(),
		'message'          => $reply['message'] ?? null,
		'writeLocked'      => gutendocs_is_write_locked(),
	);

	// Single-round-trip clean refresh: upsert disposable SQLite projection and return full REST record inline!
	if (
		$include_record &&
		'conflict' === $reply_status &&
		! empty( $reply['document'] ) &&
		is_array( $reply['document'] ) &&
		function_exists( 'gutendocs_upsert_projected_document' )
	) {
		$post = get_post( $post_id );
		if ( $post instanceof WP_Post ) {
			$key_to_id_map = gutendocs_active_key_to_id_map( $post->post_type );
			if ( ! empty( $reply['ancestors'] ) && is_array( $reply['ancestors'] ) ) {
				foreach ( $reply['ancestors'] as $anc_doc ) {
					if ( is_array( $anc_doc ) ) {
						gutendocs_upsert_projected_document( $anc_doc, $key_to_id_map );
					}
				}
			}
			$upsert = gutendocs_upsert_projected_document(
				$reply['document'],
				$key_to_id_map,
				array(
					'target_post_id' => $post_id,
					'force'          => false,
				)
			);
			if ( ! empty( $upsert['ok'] ) && (int) ( $upsert['post_id'] ?? 0 ) === $post_id ) {
				$projection  = is_array( $upsert['projection'] ?? null ) ? $upsert['projection'] : null;
				$thumb_dirty = ! empty( $projection['thumbnail_digest_changed'] );
				$refreshed   = gutendocs_prepare_refreshed_record_fields( $post_id, $key, $projection, $thumb_dirty );
				if ( ! empty( $refreshed['record'] ) ) {
					$payload['refreshed']      = true;
					$payload['folder']         = $refreshed['folder'];
					$payload['stem']           = $refreshed['stem'];
					$payload['route']          = $refreshed['route'];
					$payload['title']          = $refreshed['title'];
					$payload['content']        = $refreshed['content'];
					$payload['slug']           = $refreshed['slug'];
					$payload['menu_order']     = $refreshed['menu_order'];
					$payload['parent']         = $refreshed['parent'];
					$payload['featured_media'] = $refreshed['featured_media'];
					$payload['record']         = $refreshed['record'];
					$payload['mediaRecord']    = $refreshed['mediaRecord'];
					if ( isset( $refreshed['overrides'] ) ) {
						$payload['overrides']     = $refreshed['overrides'];
						$payload['inherited']     = $refreshed['inherited'];
						$payload['effective']     = $refreshed['effective'];
						$payload['provenance']    = $refreshed['provenance'];
						$payload['featuredImage'] = $refreshed['featuredImage'];
						$payload['aliases']       = $refreshed['aliases'];
					}
				}
			}
		}
	}

	$resp = new WP_REST_Response( $payload, 200 );
	$resp->header( 'Cache-Control', 'no-store' );
	return $resp;
}

/**
 * REST handler: POST /gutendocs/v1/reload/{id}
 * Reloads the latest settled document from disk into SQLite via the shared guarded upsert
 * and returns complete REST `record` (plus optional refreshed `mediaRecord`) so Gutenberg can
 * apply the update via `receiveEntityRecords` while staying clean (`isEditedPostDirty() === false`).
 */
function gutendocs_rest_reload_document( WP_REST_Request $request ) {
	$post_id = (int) $request['id'];
	$post    = get_post( $post_id );
	if ( ! $post instanceof WP_Post ) {
		return new WP_Error( 'gutendocs_not_found', 'Document not found.', array( 'status' => 404 ) );
	}

	$key = (string) get_post_meta( $post_id, '_gutendocs_key', true );
	if ( '' === $key ) {
		return new WP_Error( 'gutendocs_untracked', 'Document is not mapped to a Markdown file.', array( 'status' => 400 ) );
	}

	if ( function_exists( 'gutendocs_is_post_tombstoned' ) && gutendocs_is_post_tombstoned( $post_id ) ) {
		return new WP_Error(
			'gutendocs_document_retired',
			'File deleted or moved. Copy your edits to rescue them.',
			array(
				'status'    => 409,
				'gutendocs' => array(
					'key'     => $key,
					'retired' => true,
					'exists'  => false,
				),
			)
		);
	}

	$req_gen    = gutendocs_extract_generation_header( 'x-gutendocs-source-generation', $request );
	$stored_gen = (string) get_post_meta( $post_id, '_gutendocs_source_generation', true );
	if ( null !== $req_gen && '' !== $stored_gen && $req_gen !== $stored_gen ) {
		return new WP_Error(
			'gutendocs_document_retired',
			'This editor tab holds an outdated document generation.',
			array(
				'status'    => 409,
				'gutendocs' => array(
					'key'     => $key,
					'retired' => true,
					'exists'  => false,
				),
			)
		);
	}

	$refresh = gutendocs_refresh_single_post_from_disk( $post_id, true );
	$status  = (string) ( $refresh['status'] ?? 'error' );

	if ( 'missing' === $status || ! empty( $refresh['retired'] ) ) {
		return new WP_Error(
			'gutendocs_document_retired',
			(string) ( $refresh['message'] ?? 'File deleted or moved. Copy your edits to rescue them.' ),
			array(
				'status'    => 409,
				'gutendocs' => array(
					'key'     => $key,
					'retired' => true,
					'exists'  => false,
				),
			)
		);
	}

	if ( 'invalid' === $status ) {
		return new WP_Error(
			'gutendocs_document_invalid',
			(string) ( $refresh['message'] ?? 'Markdown file has validation errors on disk.' ),
			array(
				'status'    => 422,
				'gutendocs' => array(
					'key'         => $key,
					'exists'      => true,
					'diagnostics' => $refresh['diagnostics'] ?? array(),
				),
			)
		);
	}

	if ( 'ok' !== $status ) {
		return new WP_Error(
			'gutendocs_reload_failed',
			(string) ( $refresh['message'] ?? 'Could not reload document from disk.' ),
			array( 'status' => in_array( $status, array( 'settling', 'timeout' ), true ) ? 503 : 500 )
		);
	}

	$fresh_post = get_post( $post_id );
	if ( ! $fresh_post instanceof WP_Post ) {
		return new WP_Error( 'gutendocs_not_found', 'Document not found after reload.', array( 'status' => 404 ) );
	}

	$projection  = is_array( $refresh['projection'] ?? null ) ? $refresh['projection'] : null;
	$thumb_dirty = ! empty( $refresh['thumbnail_digest_changed'] );
	$refreshed   = gutendocs_prepare_refreshed_record_fields( $post_id, $key, $projection, $thumb_dirty );

	$response_data = array(
		'ok'               => true,
		'key'              => $key,
		'folder'           => $refreshed['folder'],
		'stem'             => $refreshed['stem'],
		'route'            => $refreshed['route'],
		'baseHash'         => (string) ( $refresh['baseHash'] ?? get_post_meta( $post_id, '_gutendocs_base_hash', true ) ),
		'sourceGeneration' => (string) ( $refresh['sourceGeneration'] ?? get_post_meta( $post_id, '_gutendocs_source_generation', true ) ),
		'projectionHash'   => (string) ( $refresh['projectionHash'] ?? get_post_meta( $post_id, '_gutendocs_projection_hash', true ) ),
		'revision'         => (int) ( $refresh['revision'] ?? get_post_meta( $post_id, '_gutendocs_revision', true ) ),
		'title'            => $refreshed['title'],
		'content'          => $refreshed['content'],
		'slug'             => $refreshed['slug'],
		'status'           => $refreshed['status_post'],
		'menu_order'       => $refreshed['menu_order'],
		'parent'           => $refreshed['parent'],
		'featured_media'   => $refreshed['featured_media'],
		'record'           => $refreshed['record'],
		'mediaRecord'      => $refreshed['mediaRecord'],
	);

	if ( isset( $refreshed['overrides'] ) ) {
		$response_data['overrides']     = $refreshed['overrides'];
		$response_data['inherited']     = $refreshed['inherited'];
		$response_data['effective']     = $refreshed['effective'];
		$response_data['provenance']    = $refreshed['provenance'];
		$response_data['featuredImage'] = $refreshed['featuredImage'];
		$response_data['aliases']       = $refreshed['aliases'];
	}

	$resp = new WP_REST_Response( $response_data, 200 );
	$resp->header( 'Cache-Control', 'no-store' );
	return $resp;
}
