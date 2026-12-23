<?php
/**
 * Gutendocs Bridge - Write-Through Sync, Conflict Guard, Rollback, and Media Staging
 *
 * License: GPL-2.0-or-later
 */

defined( 'ABSPATH' ) || exit;

/**
 * Register all edit-mode synchronization hooks, REST routes, and block editor assets.
 */
function gutendocs_register_sync_hooks(): void {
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
		add_filter( "rest_prepare_{$post_type}", 'gutendocs_rest_attach_sync_metadata', 20, 2 );
	}
}

/**
 * Expose current Gutendocs key and baseHash directly on managed post REST responses
 * so Gutenberg updates its in-memory hash synchronously on save (eliminating post-save self-conflicts).
 *
 * @param WP_REST_Response $response REST response.
 * @param WP_Post          $post     Post object.
 * @return WP_REST_Response
 */
function gutendocs_rest_attach_sync_metadata( WP_REST_Response $response, WP_Post $post ): WP_REST_Response {
	$key       = (string) get_post_meta( $post->ID, '_gutendocs_key', true );
	$base_hash = (string) get_post_meta( $post->ID, '_gutendocs_base_hash', true );
	if ( '' !== $key ) {
		$response->header( 'X-Gutendocs-Key', $key );
	}
	if ( '' !== $base_hash ) {
		$response->header( 'X-Gutendocs-Base-Hash', $base_hash );
	}
	$data = $response->get_data();
	if ( is_array( $data ) ) {
		$data['gutendocs'] = array(
			'key'      => $key,
			'baseHash' => '' !== $base_hash ? $base_hash : null,
		);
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
		GUTENDOCS_BRIDGE_URL . '/assets/editor-sync.js',
		array( 'wp-api-fetch', 'wp-data', 'wp-notices', 'wp-element', 'wp-components', 'wp-plugins', 'wp-editor', 'wp-blocks' ),
		'1.0.0',
		true
	);

	wp_localize_script(
		'gutendocs-editor-sync',
		'gutendocsEditorState',
		array(
			'postId'       => (int) $post->ID,
			'key'          => (string) get_post_meta( $post->ID, '_gutendocs_key', true ),
			'baseHash'     => (string) get_post_meta( $post->ID, '_gutendocs_base_hash', true ),
			'pollInterval' => 3000,
			'writeLocked'  => (bool) get_option( 'gutendocs_write_locked', false ),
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
 * Extract the effective baseHash submitted for a REST request (preferring the tab's own
 * X-Gutendocs-Base-Hash header, falling back to stored post meta).
 */
function gutendocs_request_base_hash( int $post_id, ?WP_REST_Request $request = null ): ?string {
	if ( $request instanceof WP_REST_Request ) {
		$header = $request->get_header( 'x-gutendocs-base-hash' );
		if ( is_string( $header ) && preg_match( '/^[a-f0-9]{64}$/i', trim( $header ) ) ) {
			return strtolower( trim( $header ) );
		}
	} elseif ( isset( $_SERVER['HTTP_X_GUTENDOCS_BASE_HASH'] ) ) {
		$header = trim( (string) $_SERVER['HTTP_X_GUTENDOCS_BASE_HASH'] );
		if ( preg_match( '/^[a-f0-9]{64}$/i', $header ) ) {
			return strtolower( $header );
		}
	}

	$stored = get_post_meta( $post_id, '_gutendocs_base_hash', true );
	return is_string( $stored ) && '' !== $stored ? $stored : null;
}

/**
 * REST pre-insert conflict guard: rejects stale saves with HTTP 409 BEFORE WordPress mutates SQLite.
 *
 * @param stdClass        $prepared_post Prepared post object.
 * @param WP_REST_Request $request       REST request.
 * @return stdClass|WP_Error
 */
function gutendocs_rest_pre_insert_conflict_guard( $prepared_post, WP_REST_Request $request ) {
	if ( gutendocs_is_importing() ) {
		return $prepared_post;
	}

	// Ignore autosave routes.
	if ( false !== strpos( $request->get_route(), '/autosaves' ) ) {
		return $prepared_post;
	}

	if ( gutendocs_is_write_locked() ) {
		return new WP_Error(
			'gutendocs_write_locked',
			'Gutendocs locked further writes after a reconciliation failure. Restart gutendocs edit to reimport from disk.',
			array( 'status' => 409 )
		);
	}

	$post_id = isset( $prepared_post->ID ) ? (int) $prepared_post->ID : 0;
	$req_slug = $request->get_param( 'slug' );
	if ( is_string( $req_slug ) && '' !== trim( $req_slug ) ) {
		$GLOBALS['gutendocs_requested_slug'] = sanitize_title( $req_slug );
	} else {
		unset( $GLOBALS['gutendocs_requested_slug'] );
	}

	if ( $post_id <= 0 ) {
		// Create path: nothing to conflict-check against an existing baseHash yet (free destination enforced on save_post).
		$GLOBALS['gutendocs_active_rest_base_hash'] = null;
		return $prepared_post;
	}

	$existing = get_post( $post_id );
	if ( ! $existing instanceof WP_Post || 'auto-draft' === $existing->post_status ) {
		$GLOBALS['gutendocs_active_rest_base_hash'] = null;
		return $prepared_post;
	}

	$key = (string) get_post_meta( $post_id, '_gutendocs_key', true );
	if ( '' === $key ) {
		$GLOBALS['gutendocs_active_rest_base_hash'] = null;
		return $prepared_post;
	}

	$base_hash = gutendocs_request_base_hash( $post_id, $request );
	$GLOBALS['gutendocs_active_rest_base_hash'] = $base_hash;

	$check = gutendocs_ipc_request( 'check', $key, $base_hash, array( 'includeDocument' => false ), 10000 );
	if ( 'ok' !== ( $check['status'] ?? '' ) ) {
		$status_code = 'conflict' === ( $check['status'] ?? '' ) ? 409 : 500;
		return new WP_Error(
			'conflict' === ( $check['status'] ?? '' ) ? 'gutendocs_disk_conflict' : 'gutendocs_check_failed',
			(string) ( $check['message'] ?? 'This document changed on disk since you opened it.' ),
			array(
				'status'    => $status_code,
				'gutendocs' => array(
					'key'         => $key,
					'baseHash'    => $base_hash,
					'currentHash' => $check['currentHash'] ?? null,
					'exists'      => $check['exists'] ?? true,
				),
			)
		);
	}

	return $prepared_post;
}

/**
 * Restore the last confirmed SQLite projection under the import guard when Node rejects a post-save write.
 */
function gutendocs_rollback_post( int $post_id ): bool {
	$raw_snapshot = get_post_meta( $post_id, '_gutendocs_last_confirmed', true );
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
		return true;
	} finally {
		kses_init_filters();
		$GLOBALS['gutendocs_importing'] = false;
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
	if ( gutendocs_is_importing() ) {
		return;
	}
	if ( wp_is_post_revision( $post_id ) || wp_is_post_autosave( $post_id ) ) {
		return;
	}
	if ( in_array( $post->post_status, array( 'auto-draft', 'inherit', 'trash' ), true ) ) {
		return;
	}
	if ( ! in_array( $post->post_type, gutendocs_managed_post_types(), true ) ) {
		return;
	}

	if ( gutendocs_is_write_locked() ) {
		gutendocs_rollback_post( $post_id );
		gutendocs_record_sync_error(
			new WP_Error(
				'gutendocs_write_locked',
				'Gutendocs locked further writes after a reconciliation failure. Restart gutendocs edit to reimport.',
				array( 'status' => 409 )
			)
		);
		return;
	}

	$folder = gutendocs_folder_for_post_type( $post->post_type );
	if ( null === $folder ) {
		return;
	}

	$existing_key = (string) get_post_meta( $post_id, '_gutendocs_key', true );
	$base_hash    = array_key_exists( 'gutendocs_active_rest_base_hash', $GLOBALS )
		? $GLOBALS['gutendocs_active_rest_base_hash']
		: gutendocs_request_base_hash( $post_id, null );
	$requested_slug = isset( $GLOBALS['gutendocs_requested_slug'] ) && is_string( $GLOBALS['gutendocs_requested_slug'] )
		? $GLOBALS['gutendocs_requested_slug']
		: null;
	unset( $GLOBALS['gutendocs_active_rest_base_hash'], $GLOBALS['gutendocs_requested_slug'] );

	$is_create = ( '' === $existing_key );
	$slug      = null !== $requested_slug && '' !== $requested_slug
		? $requested_slug
		: sanitize_title( '' !== $post->post_name ? $post->post_name : $post->post_title );
	if ( '' === $slug ) {
		$slug = 'untitled-' . $post_id;
	}

	$key     = $is_create ? ( $folder . '/' . $slug ) : $existing_key;
	$new_key = null;

	if ( ! $is_create ) {
		// Detect sibling rename if post_name changed relative to the existing key's slug.
		$raw_confirmed = get_post_meta( $post_id, '_gutendocs_last_confirmed', true );
		$confirmed     = is_string( $raw_confirmed ) ? json_decode( $raw_confirmed, true ) : null;
		$prev_slug     = is_array( $confirmed ) && isset( $confirmed['post_name'] )
			? (string) $confirmed['post_name']
			: '';
		if ( '' !== $prev_slug && $slug !== $prev_slug ) {
			$candidate_new_key = gutendocs_compute_sibling_key( $existing_key, $slug );
			if ( $candidate_new_key !== $existing_key ) {
				$new_key = $candidate_new_key;
			}
		}
	} else {
		$base_hash = null;
	}

	// Build managed metadata payload
	$metadata = array(
		'title'  => (string) $post->post_title,
		'status' => 'draft' === $post->post_status ? 'draft' : 'publish',
		'order'  => (int) $post->menu_order,
	);

	if ( is_post_type_hierarchical( $post->post_type ) ) {
		if ( (int) $post->post_parent > 0 ) {
			$parent_key = (string) get_post_meta( (int) $post->post_parent, '_gutendocs_key', true );
			if ( '' !== $parent_key && 0 === strpos( $parent_key, $folder . '/' ) ) {
				$metadata['parent'] = substr( $parent_key, strlen( $folder ) + 1 );
			}
		} else {
			$prev_meta_raw = get_post_meta( $post_id, '_gutendocs_metadata', true );
			$prev_meta     = is_string( $prev_meta_raw ) ? json_decode( $prev_meta_raw, true ) : null;
			if ( is_array( $prev_meta ) && array_key_exists( 'parent', $prev_meta ) && null !== $prev_meta['parent'] ) {
				// User explicitly cleared the parent in the editor.
				$metadata['parent'] = null;
			}
		}
	}

	$reply = gutendocs_ipc_request(
		'save',
		$key,
		$base_hash,
		array(
			'newKey'      => $new_key,
			'metadata'    => $metadata,
			'postContent' => (string) $post->post_content,
		),
		15000
	);

	if ( 'ok' === ( $reply['status'] ?? '' ) ) {
		$final_key  = (string) ( $reply['key'] ?? $key );
		$final_hash = (string) ( $reply['currentHash'] ?? '' );
		$final_slug = (string) ( $reply['slug'] ?? $slug );

		update_post_meta( $post_id, '_gutendocs_key', $final_key );
		update_post_meta( $post_id, '_gutendocs_base_hash', $final_hash );
		update_post_meta( $post_id, '_gutendocs_metadata', wp_json_encode( $metadata ) );
		update_post_meta(
			$post_id,
			'_gutendocs_last_confirmed',
			wp_json_encode(
				array(
					'key'          => $final_key,
					'baseHash'     => $final_hash,
					'post_title'   => (string) $post->post_title,
					'post_name'    => $final_slug,
					'post_content' => (string) $post->post_content,
					'post_status'  => (string) $post->post_status,
					'menu_order'   => (int) $post->menu_order,
					'post_parent'  => (int) $post->post_parent,
				)
			)
		);
		delete_post_meta( $post_id, '_gutendocs_deleted' );
		return;
	}

	// Negative acknowledgement or timeout: roll back SQLite to last confirmed projection!
	$rolled_back = gutendocs_rollback_post( $post_id );
	if ( ! $rolled_back ) {
		update_option( 'gutendocs_write_locked', 1 );
	}

	$status      = (string) ( $reply['status'] ?? 'error' );
	$http_status = 'conflict' === $status ? 409 : ( 'invalid' === $status ? 422 : 500 );
	$error_code  = 'conflict' === $status ? 'gutendocs_disk_conflict' : 'gutendocs_save_failed';
	$message     = (string) ( $reply['message'] ?? 'Failed to save document to disk.' );

	gutendocs_record_sync_error(
		new WP_Error(
			$error_code,
			$message,
			array(
				'status'    => $http_status,
				'gutendocs' => array(
					'key'                => $key,
					'baseHash'           => $base_hash,
					'currentHash'        => $reply['currentHash'] ?? null,
					'affectedReferences' => $reply['affectedReferences'] ?? null,
					'writeLocked'        => ! $rolled_back,
				),
			)
		)
	);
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

	$base_hash = gutendocs_request_base_hash( $post->ID, null );
	$reply     = gutendocs_ipc_request( 'delete', $key, $base_hash, array(), 15000 );

	if ( 'ok' === ( $reply['status'] ?? '' ) ) {
		update_post_meta( $post->ID, '_gutendocs_deleted', '1' );
		return $check;
	}

	$status      = (string) ( $reply['status'] ?? 'error' );
	$http_status = 'conflict' === $status ? 409 : 500;
	gutendocs_record_sync_error(
		new WP_Error(
			'conflict' === $status ? 'gutendocs_delete_conflict' : 'gutendocs_delete_failed',
			(string) ( $reply['message'] ?? 'Could not delete document on disk.' ),
			array(
				'status'    => $http_status,
				'gutendocs' => array(
					'key'                => $key,
					'currentHash'        => $reply['currentHash'] ?? null,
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
		$upload['url'] = home_url( $media_base . '/' . $docs_rel_path );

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
 * Rewrite attachment URLs (including REST `source_url`) for staged media to `/wp-content/gutendocs-media/...`.
 */
function gutendocs_filter_staged_attachment_url( string $url, int $attachment_id ): string {
	$rel_path = (string) get_post_meta( $attachment_id, '_gutendocs_media_relpath', true );
	if ( '' === $rel_path ) {
		return $url;
	}
	$config     = gutendocs_bridge_config();
	$media_base = rtrim( (string) ( $config['mediaBasePath'] ?? '/wp-content/gutendocs-media' ), '/' );
	return home_url( $media_base . '/' . ltrim( $rel_path, '/' ) );
}

/**
 * REST handler: GET /gutendocs/v1/status/{id}
 */
function gutendocs_rest_get_document_status( WP_REST_Request $request ): WP_REST_Response {
	$post_id = (int) $request['id'];
	$key     = (string) get_post_meta( $post_id, '_gutendocs_key', true );
	$header  = $request->get_header( 'x-gutendocs-base-hash' );
	$base    = is_string( $header ) && preg_match( '/^[a-f0-9]{64}$/i', trim( $header ) )
		? strtolower( trim( $header ) )
		: (string) get_post_meta( $post_id, '_gutendocs_base_hash', true );

	if ( '' === $key ) {
		return new WP_REST_Response(
			array(
				'status'      => 'untracked',
				'key'         => '',
				'baseHash'    => null,
				'currentHash' => null,
				'writeLocked' => gutendocs_is_write_locked(),
			),
			200
		);
	}

	$reply = gutendocs_ipc_request( 'check', $key, '' !== $base ? $base : null, array( 'includeDocument' => false ), 8000 );

	return new WP_REST_Response(
		array(
			'status'      => $reply['status'] ?? 'error',
			'key'         => $key,
			'baseHash'    => '' !== $base ? $base : null,
			'currentHash' => $reply['currentHash'] ?? null,
			'exists'      => $reply['exists'] ?? true,
			'message'     => $reply['message'] ?? null,
			'writeLocked' => gutendocs_is_write_locked(),
		),
		200
	);
}

/**
 * REST handler: POST /gutendocs/v1/reload/{id}
 * Reloads the latest document bytes from disk into SQLite under the import guard.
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

	$reply = gutendocs_ipc_request( 'check', $key, null, array( 'includeDocument' => true ), 10000 );
	if ( empty( $reply['exists'] ) || empty( $reply['document'] ) || ! is_array( $reply['document'] ) ) {
		return new WP_Error(
			'gutendocs_reload_failed',
			(string) ( $reply['message'] ?? 'Could not reload document from disk.' ),
			array( 'status' => 409 )
		);
	}

	$doc          = $reply['document'];
	$metadata     = isset( $doc['metadata'] ) && is_array( $doc['metadata'] ) ? $doc['metadata'] : array();
	$post_title   = isset( $metadata['title'] ) ? (string) $metadata['title'] : $post->post_title;
	$post_content = isset( $doc['postContent'] ) ? (string) $doc['postContent'] : '';
	$post_status  = isset( $metadata['status'] ) && 'draft' === $metadata['status'] ? 'draft' : 'publish';
	$menu_order   = isset( $metadata['order'] ) ? (int) $metadata['order'] : 0;
	$current_hash = (string) ( $reply['currentHash'] ?? '' );

	$GLOBALS['gutendocs_importing'] = true;
	kses_remove_filters();
	try {
		$updated = wp_update_post(
			wp_slash(
				array(
					'ID'           => $post_id,
					'post_title'   => $post_title,
					'post_content' => $post_content,
					'post_status'  => $post_status,
					'menu_order'   => $menu_order,
				)
			),
			true
		);
		if ( is_wp_error( $updated ) ) {
			return $updated;
		}
		update_post_meta( $post_id, '_gutendocs_base_hash', $current_hash );
		update_post_meta( $post_id, '_gutendocs_metadata', wp_json_encode( $metadata ) );
		update_post_meta(
			$post_id,
			'_gutendocs_last_confirmed',
			wp_json_encode(
				array(
					'key'          => $key,
					'baseHash'     => $current_hash,
					'post_title'   => $post_title,
					'post_name'    => $post->post_name,
					'post_content' => $post_content,
					'post_status'  => $post_status,
					'menu_order'   => $menu_order,
					'post_parent'  => (int) $post->post_parent,
				)
			)
		);
	} finally {
		kses_init_filters();
		$GLOBALS['gutendocs_importing'] = false;
	}

	return new WP_REST_Response(
		array(
			'ok'          => true,
			'key'         => $key,
			'baseHash'    => $current_hash,
			'title'       => $post_title,
			'content'     => $post_content,
			'status'      => $post_status,
			'menu_order'  => $menu_order,
		),
		200
	);
}
