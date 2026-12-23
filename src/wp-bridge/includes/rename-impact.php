<?php
/**
 * Gutendocs Bridge - Rename/Move Link Impact Endpoint & Confirmation Flow
 *
 * License: GPL-2.0-or-later
 */

defined( 'ABSPATH' ) || exit;

/**
 * Register all edit-mode hooks for rename/move impact scanning and confirmation.
 */
function gutendocs_register_rename_impact_hooks(): void {
	add_action( 'rest_api_init', 'gutendocs_register_impact_rest_routes' );
	add_action( 'enqueue_block_editor_assets', 'gutendocs_enqueue_rename_impact_assets' );
	add_action( 'init', 'gutendocs_register_rest_move_guards', 101 );

	add_filter( 'gutendocs_rest_sync_metadata', 'gutendocs_filter_rest_sync_metadata_for_move', 10, 2 );
	add_filter( 'gutendocs_save_ipc_payload', 'gutendocs_filter_save_ipc_payload_for_move', 10, 4 );
	add_filter( 'gutendocs_save_error_code', 'gutendocs_filter_save_error_code_for_move', 10, 2 );
	add_filter( 'gutendocs_save_error_data', 'gutendocs_filter_save_error_data_for_move', 10, 3 );
	add_action( 'gutendocs_after_save_ok', 'gutendocs_after_save_ok_sync_move_meta', 10, 3 );
}

/**
 * Split a Gutendocs key (`<folder>/<stem>`) into its folder and stem components.
 *
 * @param string $key Document key.
 * @return array{folder: string, stem: string}
 */
function gutendocs_split_key( string $key ): array {
	$slash = strpos( $key, '/' );
	if ( false === $slash ) {
		return array(
			'folder' => '',
			'stem'   => $key,
		);
	}
	return array(
		'folder' => substr( $key, 0, $slash ),
		'stem'   => substr( $key, $slash + 1 ),
	);
}

/**
 * Derive the WordPress leaf slug (`post_name`) for a Gutendocs stem.
 */
function gutendocs_stem_to_slug( string $stem ): string {
	$segments = explode( '/', $stem );
	$count    = count( $segments );
	if ( 1 === $count ) {
		return $segments[0];
	}
	if ( 'index' === $segments[ $count - 1 ] ) {
		return $segments[ $count - 2 ];
	}
	return $segments[ $count - 1 ];
}

/**
 * Compute the canonical Gutendocs public route for a key (`<folder>/<stem>`).
 */
function gutendocs_compute_route_from_key( string $key ): string {
	$parts    = gutendocs_split_key( $key );
	$folder   = $parts['folder'];
	$stem     = $parts['stem'];
	$segments = '' !== $stem ? explode( '/', $stem ) : array();
	$count    = count( $segments );

	if ( $count > 0 && 'index' === $segments[ $count - 1 ] ) {
		array_pop( $segments );
	}

	if ( 'pages' === $folder ) {
		return empty( $segments ) ? '/' : '/' . implode( '/', $segments ) . '/';
	}
	if ( '' === $folder ) {
		return '/';
	}
	return empty( $segments ) ? '/' . $folder . '/' : '/' . $folder . '/' . implode( '/', $segments ) . '/';
}

/**
 * Validate a proposed document key (`<folder>/<stem>`) for a same-type move.
 *
 * @param string $proposed_key    Candidate `<folder>/<stem>`.
 * @param string $expected_folder Required content type folder.
 * @return array{valid: bool, reason?: string, folder?: string, stem?: string, slug?: string}
 */
function gutendocs_validate_proposed_key( string $proposed_key, string $expected_folder ): array {
	$trimmed = trim( $proposed_key );
	if ( '' === $trimmed || false === strpos( $trimmed, '/' ) ) {
		return array(
			'valid'  => false,
			'reason' => 'Proposed key must be formatted as "<folder>/<stem>".',
		);
	}

	$parts  = gutendocs_split_key( $trimmed );
	$folder = $parts['folder'];
	$stem   = $parts['stem'];

	if ( $folder !== $expected_folder ) {
		return array(
			'valid'  => false,
			'reason' => sprintf(
				'Cannot move document across content types ("%s" -> "%s").',
				$expected_folder,
				$folder
			),
		);
	}

	if ( '' === $stem ) {
		return array(
			'valid'  => false,
			'reason' => 'Document stem must be non-empty.',
		);
	}

	$segments = explode( '/', $stem );
	foreach ( $segments as $seg ) {
		if ( ! preg_match( '/\A[a-z0-9]+(?:-[a-z0-9]+)*\z/', $seg ) ) {
			return array(
				'valid'  => false,
				'reason' => sprintf(
					'Invalid path segment "%s": use lowercase ASCII letters, digits, and interior hyphens.',
					$seg
				),
			);
		}
		if ( 'assets' === $seg ) {
			return array(
				'valid'  => false,
				'reason' => 'Reserved directory segment "assets" cannot be used in a document path.',
			);
		}
	}

	return array(
		'valid'  => true,
		'folder' => $folder,
		'stem'   => $stem,
		'slug'   => gutendocs_stem_to_slug( $stem ),
	);
}

/**
 * Register the read-only rename/move impact endpoint: POST /gutendocs/v1/impact/{id}.
 */
function gutendocs_register_impact_rest_routes(): void {
	register_rest_route(
		'gutendocs/v1',
		'/impact/(?P<id>\d+)',
		array(
			'methods'             => 'POST',
			'callback'            => 'gutendocs_rest_compute_rename_impact',
			'permission_callback' => 'gutendocs_rest_impact_permission_check',
		)
	);
}

/**
 * Permission check for POST /gutendocs/v1/impact/{id}: requires edit_post capability and managed post type.
 */
function gutendocs_rest_impact_permission_check( WP_REST_Request $request ): bool {
	$post_id = (int) $request['id'];
	if ( $post_id <= 0 || ! current_user_can( 'edit_post', $post_id ) ) {
		return false;
	}
	$post = get_post( $post_id );
	return $post instanceof WP_Post && in_array( $post->post_type, gutendocs_managed_post_types(), true );
}

/**
 * REST handler: POST /gutendocs/v1/impact/{id}
 * Computes a read-only rename/move impact report from Node against live disk state.
 *
 * @param WP_REST_Request $request REST request.
 * @return WP_REST_Response|WP_Error
 */
function gutendocs_rest_compute_rename_impact( WP_REST_Request $request ) {
	$post_id = (int) $request['id'];
	$post    = get_post( $post_id );
	if ( ! $post instanceof WP_Post || ! in_array( $post->post_type, gutendocs_managed_post_types(), true ) ) {
		return new WP_Error(
			'gutendocs_not_found',
			'Managed document not found.',
			array( 'status' => 404 )
		);
	}

	// Derive oldKey strictly server-side from post meta.
	$old_key = (string) get_post_meta( $post_id, '_gutendocs_key', true );
	if ( '' === $old_key ) {
		return new WP_Error(
			'gutendocs_untracked',
			'Document is not mapped to a Markdown file yet.',
			array( 'status' => 400 )
		);
	}

	$proposed_key = $request->get_param( 'proposedKey' );
	if ( ! is_string( $proposed_key ) || '' === trim( $proposed_key ) ) {
		return new WP_Error(
			'gutendocs_invalid_proposed_key',
			'A non-empty proposedKey is required to compute rename impact.',
			array( 'status' => 400 )
		);
	}
	$proposed_key = trim( $proposed_key );
	if ( strlen( $proposed_key ) > 512 || preg_match( '/[\x00-\x1f\x7f]/', $proposed_key ) ) {
		return new WP_Error(
			'gutendocs_invalid_proposed_key',
			'proposedKey contains invalid characters or exceeds maximum path length.',
			array( 'status' => 422 )
		);
	}

	$req_base_hash = $request->get_param( 'baseHash' );
	if ( is_string( $req_base_hash ) && preg_match( '/\A[a-f0-9]{64}\z/i', trim( $req_base_hash ) ) ) {
		$base_hash = strtolower( trim( $req_base_hash ) );
	} else {
		$base_hash = gutendocs_request_base_hash( $post_id, $request );
	}

	$reply = gutendocs_ipc_request(
		'impact',
		$old_key,
		$base_hash,
		array( 'proposedKey' => $proposed_key ),
		10000
	);

	$status = (string) ( $reply['status'] ?? 'error' );

	if ( 'ok' === $status ) {
		return new WP_REST_Response(
			array(
				'status'      => 'ok',
				'currentHash' => $reply['currentHash'] ?? null,
				'report'      => $reply['report'] ?? null,
			),
			200
		);
	}

	if ( 'conflict' === $status ) {
		return new WP_Error(
			'gutendocs_disk_conflict',
			(string) ( $reply['message'] ?? 'This document changed on disk since you opened it.' ),
			array(
				'status'    => 409,
				'gutendocs' => array(
					'code'        => (string) ( $reply['code'] ?? 'BASE_HASH_CONFLICT' ),
					'key'         => $old_key,
					'baseHash'    => $base_hash,
					'currentHash' => $reply['currentHash'] ?? null,
					'report'      => $reply['report'] ?? null,
					'exists'      => $reply['exists'] ?? true,
				),
			)
		);
	}

	if ( 'invalid' === $status ) {
		return new WP_Error(
			'gutendocs_invalid_move',
			(string) ( $reply['message'] ?? 'Invalid destination path.' ),
			array(
				'status'    => 422,
				'gutendocs' => array(
					'code' => (string) ( $reply['code'] ?? 'INVALID_MOVE' ),
					'key'  => $old_key,
				),
			)
		);
	}

	return new WP_Error(
		'gutendocs_impact_failed',
		(string) ( $reply['message'] ?? 'Failed to compute rename impact.' ),
		array( 'status' => 500 )
	);
}

/**
 * Enqueue the Gutenberg rename/move impact confirmation script on managed post edit screens.
 */
function gutendocs_enqueue_rename_impact_assets(): void {
	if ( 'edit' !== gutendocs_bridge_mode() ) {
		return;
	}
	$post = get_post();
	if ( ! $post instanceof WP_Post || ! in_array( $post->post_type, gutendocs_managed_post_types(), true ) ) {
		return;
	}

	$key       = (string) get_post_meta( $post->ID, '_gutendocs_key', true );
	$parts     = gutendocs_split_key( $key );
	$folder    = '' !== $parts['folder'] ? $parts['folder'] : (string) ( gutendocs_folder_for_post_type( $post->post_type ) ?? '' );
	$stem      = $parts['stem'];
	$route     = '' !== $key ? gutendocs_compute_route_from_key( $key ) : '';
	$base_hash = (string) get_post_meta( $post->ID, '_gutendocs_base_hash', true );
	$meta_raw  = get_post_meta( $post->ID, '_gutendocs_metadata', true );
	$meta      = is_string( $meta_raw ) ? json_decode( $meta_raw, true ) : array();
	$aliases   = is_array( $meta ) && isset( $meta['aliases'] ) && is_array( $meta['aliases'] )
		? array_values( $meta['aliases'] )
		: array();

	wp_enqueue_script(
		'gutendocs-rename-impact',
		gutendocs_bridge_url( 'assets/rename-impact.js' ),
		array(
			'gutendocs-editor-sync',
			'wp-api-fetch',
			'wp-data',
			'wp-notices',
			'wp-element',
			'wp-components',
			'wp-plugins',
			'wp-editor',
		),
		'1.1.0',
		true
	);

	wp_localize_script(
		'gutendocs-rename-impact',
		'gutendocsRenameImpactState',
		array(
			'postId'   => (int) $post->ID,
			'postType' => (string) $post->post_type,
			'key'      => $key,
			'folder'   => $folder,
			'stem'     => $stem,
			'route'    => $route,
			'baseHash' => $base_hash,
			'aliases'  => $aliases,
		)
	);
}

/**
 * Attach `rest_pre_insert_{$post_type}` move capture filters for every managed post type.
 */
function gutendocs_register_rest_move_guards(): void {
	foreach ( gutendocs_managed_post_types() as $post_type ) {
		add_filter( "rest_pre_insert_{$post_type}", 'gutendocs_rest_pre_insert_move_guard', 15, 2 );
	}
}

/**
 * Capture and validate optional `gutendocs_move` payload on core REST post update requests.
 * Runs at priority 15 (right after the baseHash conflict guard at priority 10).
 *
 * @param stdClass|WP_Error $prepared_post Prepared post object.
 * @param WP_REST_Request   $request       REST request.
 * @return stdClass|WP_Error
 */
function gutendocs_rest_pre_insert_move_guard( $prepared_post, WP_REST_Request $request ) {
	if ( is_wp_error( $prepared_post ) || gutendocs_is_importing() ) {
		return $prepared_post;
	}
	if ( false !== strpos( $request->get_route(), '/autosaves' ) ) {
		return $prepared_post;
	}

	unset( $GLOBALS['gutendocs_pending_move'] );

	$move = $request->get_param( 'gutendocs_move' );
	if ( null === $move ) {
		return $prepared_post;
	}

	if ( ! is_array( $move ) ) {
		return new WP_Error(
			'gutendocs_invalid_move',
			'gutendocs_move must be an object containing proposedKey and snapshotDigest.',
			array( 'status' => 422 )
		);
	}

	$post_id = isset( $prepared_post->ID ) ? (int) $prepared_post->ID : 0;
	if ( $post_id <= 0 ) {
		return new WP_Error(
			'gutendocs_invalid_move',
			'Cannot apply gutendocs_move when creating a new document.',
			array( 'status' => 422 )
		);
	}

	$existing_key = (string) get_post_meta( $post_id, '_gutendocs_key', true );
	if ( '' === $existing_key ) {
		return new WP_Error(
			'gutendocs_untracked',
			'Cannot move an untracked document.',
			array( 'status' => 422 )
		);
	}

	$existing_parts = gutendocs_split_key( $existing_key );
	$proposed_key   = isset( $move['proposedKey'] ) && is_string( $move['proposedKey'] )
		? trim( $move['proposedKey'] )
		: '';
	$snapshot_digest = isset( $move['snapshotDigest'] ) && is_string( $move['snapshotDigest'] )
		? strtolower( trim( $move['snapshotDigest'] ) )
		: '';
	$keep_alias = ! empty( $move['keepOldUrlAsAlias'] );

	if ( '' === $proposed_key ) {
		return new WP_Error(
			'gutendocs_invalid_move',
			'gutendocs_move.proposedKey must be a non-empty string.',
			array( 'status' => 422 )
		);
	}

	if ( ! preg_match( '/\A[a-f0-9]{64}\z/', $snapshot_digest ) ) {
		return new WP_Error(
			'gutendocs_invalid_move',
			'gutendocs_move.snapshotDigest must be a valid SHA-256 hex digest.',
			array( 'status' => 422 )
		);
	}

	$validated = gutendocs_validate_proposed_key( $proposed_key, $existing_parts['folder'] );
	if ( empty( $validated['valid'] ) ) {
		return new WP_Error(
			'gutendocs_invalid_move',
			(string) ( $validated['reason'] ?? 'Invalid destination path.' ),
			array( 'status' => 422 )
		);
	}

	// Ensure explicit `slug` param (if submitted) matches the destination stem's leaf slug.
	$req_slug = $request->get_param( 'slug' );
	if ( is_string( $req_slug ) && '' !== trim( $req_slug ) ) {
		$sanitized_slug = sanitize_title( $req_slug );
		if ( $sanitized_slug !== $validated['slug'] ) {
			return new WP_Error(
				'gutendocs_move_slug_mismatch',
				sprintf(
					'Requested slug "%s" does not match proposed path "%s" (expected slug "%s").',
					$sanitized_slug,
					$proposed_key,
					$validated['slug']
				),
				array( 'status' => 422 )
			);
		}
	} elseif ( $proposed_key !== $existing_key ) {
		// Within-type folder move without explicit `slug`: align prepared post_name with destination slug.
		$prepared_post->post_name             = $validated['slug'];
		$GLOBALS['gutendocs_requested_slug'] = $validated['slug'];
		if ( isset( $GLOBALS['gutendocs_pending_rest_write'] ) && is_array( $GLOBALS['gutendocs_pending_rest_write'] ) ) {
			$GLOBALS['gutendocs_pending_rest_write']['requested_slug'] = $validated['slug'];
		}
	}

	$GLOBALS['gutendocs_pending_move'] = array(
		'postId'            => $post_id,
		'oldKey'            => $existing_key,
		'proposedKey'       => $proposed_key,
		'snapshotDigest'    => $snapshot_digest,
		'keepOldUrlAsAlias' => $keep_alias,
	);

	return $prepared_post;
}

/**
 * Forward validated pending move fields (`newKey`, `snapshotDigest`, `keepOldUrlAsAlias`)
 * into the Node `save` IPC payload.
 *
 * @param array<string, mixed> $payload      IPC save payload.
 * @param WP_Post              $post         Post being saved.
 * @param string               $existing_key Existing `_gutendocs_key` meta.
 * @param bool                 $is_create    Whether creating a new post.
 * @return array<string, mixed>
 */
function gutendocs_filter_save_ipc_payload_for_move(
	array $payload,
	WP_Post $post,
	string $existing_key,
	bool $is_create
): array {
	$pending = isset( $GLOBALS['gutendocs_pending_move'] ) && is_array( $GLOBALS['gutendocs_pending_move'] )
		? $GLOBALS['gutendocs_pending_move']
		: null;
	unset( $GLOBALS['gutendocs_pending_move'] );

	if ( $is_create || null === $pending ) {
		return $payload;
	}

	if ( (int) ( $pending['postId'] ?? 0 ) !== (int) $post->ID || (string) ( $pending['oldKey'] ?? '' ) !== $existing_key ) {
		return $payload;
	}

	$proposed_key = (string) ( $pending['proposedKey'] ?? '' );
	if ( '' !== $proposed_key && $proposed_key !== $existing_key ) {
		$payload['newKey']            = $proposed_key;
		$payload['snapshotDigest']    = (string) ( $pending['snapshotDigest'] ?? '' );
		$payload['keepOldUrlAsAlias'] = ! empty( $pending['keepOldUrlAsAlias'] );
	}

	return $payload;
}

/**
 * Map Node rename/move conflict codes to descriptive WP_Error codes.
 *
 * @param string               $default_code Default WP_Error code.
 * @param array<string, mixed> $reply        IPC reply from Node.
 * @return string
 */
function gutendocs_filter_save_error_code_for_move( string $default_code, array $reply ): string {
	$code = isset( $reply['code'] ) && is_string( $reply['code'] ) ? $reply['code'] : '';
	if ( 'IMPACT_STALE' === $code ) {
		return 'gutendocs_impact_stale';
	}
	if ( 'RENAME_BLOCKED' === $code ) {
		return 'gutendocs_rename_blocked';
	}
	if ( 'ALIAS_INVALID' === $code || 'ALIAS_NOT_ALLOWED' === $code ) {
		return 'gutendocs_alias_invalid';
	}
	return $default_code;
}

/**
 * Propagate Node `code`, `report`, and `diagnostics` on `WP_Error` `data.gutendocs`
 * so Gutenberg can reopen the impact modal cleanly on `IMPACT_STALE` or `RENAME_BLOCKED`.
 *
 * @param array<string, mixed> $error_data Default `data.gutendocs` payload.
 * @param array<string, mixed> $reply      IPC reply from Node.
 * @param WP_Post              $post       Post being saved.
 * @return array<string, mixed>
 */
function gutendocs_filter_save_error_data_for_move( array $error_data, array $reply, WP_Post $post ): array {
	unset( $post );
	if ( isset( $reply['code'] ) && is_string( $reply['code'] ) ) {
		$error_data['code'] = $reply['code'];
	}
	if ( array_key_exists( 'report', $reply ) && null !== $reply['report'] ) {
		$error_data['report'] = $reply['report'];
	}
	if ( isset( $reply['diagnostics'] ) && is_array( $reply['diagnostics'] ) ) {
		$error_data['diagnostics'] = $reply['diagnostics'];
	}
	return $error_data;
}

/**
 * Sync updated metadata (including newly added aliases from keepOldUrlAsAlias), route,
 * and post_name after Node confirms a save or move.
 *
 * @param int                  $post_id Post ID.
 * @param WP_Post              $post    Saved post object.
 * @param array<string, mixed> $reply   Confirmed IPC reply from Node.
 */
function gutendocs_after_save_ok_sync_move_meta( int $post_id, WP_Post $post, array $reply ): void {
	if ( isset( $reply['metadata'] ) && is_array( $reply['metadata'] ) ) {
		$encoded_meta = wp_json_encode( $reply['metadata'] );
		if ( is_string( $encoded_meta ) ) {
			update_post_meta( $post_id, '_gutendocs_metadata', $encoded_meta );
		}
	}

	// If `reply['document']` was not provided (e.g. direct unit calls), keep `_gutendocs_overrides.aliases` in sync too.
	if (
		( ! isset( $reply['document'] ) || ! is_array( $reply['document'] ) ) &&
		isset( $reply['metadata']['aliases'] ) &&
		is_array( $reply['metadata']['aliases'] )
	) {
		$stored_overrides = get_post_meta( $post_id, '_gutendocs_overrides', true );
		$overrides        = is_array( $stored_overrides ) ? $stored_overrides : array();
		$overrides['aliases'] = array_values( $reply['metadata']['aliases'] );
		update_post_meta( $post_id, '_gutendocs_overrides', $overrides );
	}

	if ( isset( $reply['route'] ) && is_string( $reply['route'] ) && '' !== $reply['route'] ) {
		if ( '' !== (string) get_post_meta( $post_id, '_gutendocs_route', true ) ) {
			update_post_meta( $post_id, '_gutendocs_route', gutendocs_normalize_route( $reply['route'] ) );
		}
	}

	$update_fields   = array();
	$final_slug      = isset( $reply['slug'] ) && is_string( $reply['slug'] ) ? $reply['slug'] : '';
	$content_rebased = ! empty( $reply['contentRebased'] ) && isset( $reply['postContent'] ) && is_string( $reply['postContent'] );

	if ( '' !== $final_slug && $final_slug !== $post->post_name ) {
		$update_fields['post_name'] = $final_slug;
	}
	if ( $content_rebased ) {
		$update_fields['post_content'] = $reply['postContent'];
		if ( ! isset( $GLOBALS['gutendocs_rebased_post_content'] ) || ! is_array( $GLOBALS['gutendocs_rebased_post_content'] ) ) {
			$GLOBALS['gutendocs_rebased_post_content'] = array();
		}
		$GLOBALS['gutendocs_rebased_post_content'][ $post_id ] = $reply['postContent'];

		$confirmed_raw = get_post_meta( $post_id, '_gutendocs_last_confirmed', true );
		$confirmed     = is_string( $confirmed_raw ) ? json_decode( $confirmed_raw, true ) : null;
		if ( is_array( $confirmed ) ) {
			$confirmed['post_content'] = $reply['postContent'];
			$encoded_confirmed         = wp_json_encode( $confirmed );
			if ( is_string( $encoded_confirmed ) ) {
				update_post_meta( $post_id, '_gutendocs_last_confirmed', $encoded_confirmed );
			}
		}
	}

	if ( ! empty( $update_fields ) ) {
		$update_fields['ID']             = $post_id;
		$GLOBALS['gutendocs_importing'] = true;
		kses_remove_filters();
		try {
			wp_update_post( wp_slash( $update_fields ) );
		} finally {
			kses_init_filters();
			$GLOBALS['gutendocs_importing'] = false;
		}
	}
}

/**
 * Enrich `response.gutendocs` on `rest_prepare_{$post_type}` with `folder`, `stem`, `route`,
 * and current `aliases` so the block editor stays in sync after moves and alias additions.
 *
 * @param array<string, mixed> $gd_data Base `gutendocs` REST payload.
 * @param WP_Post              $post    Post object.
 * @return array<string, mixed>
 */
function gutendocs_filter_rest_sync_metadata_for_move( array $gd_data, WP_Post $post ): array {
	$key      = isset( $gd_data['key'] ) && is_string( $gd_data['key'] ) ? $gd_data['key'] : '';
	$parts    = gutendocs_split_key( $key );
	$aliases  = array();
	if (
		isset( $gd_data['overrides'] ) &&
		is_array( $gd_data['overrides'] ) &&
		isset( $gd_data['overrides']['aliases'] ) &&
		is_array( $gd_data['overrides']['aliases'] )
	) {
		$aliases = array_values( $gd_data['overrides']['aliases'] );
	} else {
		$meta_raw = get_post_meta( $post->ID, '_gutendocs_metadata', true );
		$meta     = is_string( $meta_raw ) ? json_decode( $meta_raw, true ) : array();
		if ( is_array( $meta ) && isset( $meta['aliases'] ) && is_array( $meta['aliases'] ) ) {
			$aliases = array_values( $meta['aliases'] );
		}
	}

	$gd_data['folder']  = $parts['folder'];
	$gd_data['stem']    = $parts['stem'];
	$gd_data['route']   = '' !== $key ? gutendocs_compute_route_from_key( $key ) : '';
	$gd_data['aliases'] = $aliases;

	if (
		isset( $GLOBALS['gutendocs_rebased_post_content'] ) &&
		is_array( $GLOBALS['gutendocs_rebased_post_content'] ) &&
		array_key_exists( $post->ID, $GLOBALS['gutendocs_rebased_post_content'] )
	) {
		$gd_data['contentRebased']     = true;
		$gd_data['rebasedPostContent'] = $GLOBALS['gutendocs_rebased_post_content'][ $post->ID ];
		unset( $GLOBALS['gutendocs_rebased_post_content'][ $post->ID ] );
	}

	return $gd_data;
}
