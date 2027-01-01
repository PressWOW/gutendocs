<?php
/**
 * Gutendocs Bridge - Write-Through Sync, Conflict Guard, Recovery, and Direct Uploads
 */

defined( 'ABSPATH' ) || exit;

function gutendocs_register_sync_hooks(): void {
	gutendocs_register_reconcile_hooks();
	add_action( 'rest_api_init', 'gutendocs_register_rest_routes' );
	add_action( 'enqueue_block_editor_assets', 'gutendocs_enqueue_editor_sync_assets' );
	add_action( 'init', 'gutendocs_register_rest_pre_insert_guards', 100 );
	add_action( 'add_inline_data', 'gutendocs_render_inline_base_hash', 10, 2 );
	add_action( 'wp_ajax_inline-save', 'gutendocs_guard_quick_edit_inline_save', 0 );
	add_action( 'post_updated', 'gutendocs_capture_prev_parent_on_post_updated', 10, 3 );
	add_action( 'save_post', 'gutendocs_on_save_post', 20, 3 );
	add_filter( 'pre_trash_post', 'gutendocs_on_pre_trash_or_delete', 10, 2 );
	add_filter( 'pre_delete_post', 'gutendocs_on_pre_trash_or_delete', 10, 2 );
	add_filter( 'rest_request_after_callbacks', 'gutendocs_propagate_rest_sync_error', 99, 3 );
	add_filter( 'wp_handle_upload', 'gutendocs_stage_uploaded_media', 20, 2 );
	add_filter( 'update_attached_file', 'gutendocs_attach_staged_media_meta', 10, 2 );
	add_filter( 'wp_generate_attachment_metadata', 'gutendocs_populate_staged_attachment_metadata', 10, 2 );
}

function gutendocs_sync_error( string $code, string $message, int $status, array $gutendocs = array() ): WP_Error {
	$data = array( 'status' => $status );
	if ( ! empty( $gutendocs ) ) {
		$data['gutendocs'] = $gutendocs;
	}
	return new WP_Error( $code, $message, $data );
}

/**
 * Shared IPC error-reply -> WP_Error mapper used across check, save, reload, reorder, and delete paths.
 */
function gutendocs_ipc_reply_to_wp_error(
	array $reply,
	string $key,
	?string $base_hash,
	string $fallback_code,
	string $fallback_msg
): WP_Error {
	$status   = (string) ( $reply['status'] ?? 'error' );
	$code_str = (string) ( $reply['code'] ?? '' );
	$reason   = is_string( $reply['reason'] ?? null ) ? trim( (string) $reply['reason'] ) : '';
	$raw_msg  = is_string( $reply['message'] ?? null ) ? trim( (string) $reply['message'] ) : '';
	$pick_msg = static fn( string $default ): string => '' !== $raw_msg ? $raw_msg : ( '' !== $reason && $reason !== $status ? $reason : $default );

	if ( 'missing' === $status || ! empty( $reply['retired'] ) || in_array( $code_str, array( 'DOCUMENT_RETIRED', 'DOCUMENT_MISSING' ), true ) ) {
		return gutendocs_sync_error(
			'gutendocs_document_retired',
			$pick_msg( 'File deleted or moved.' ),
			409,
			array( 'key' => $key, 'code' => $code_str, 'reason' => $reason, 'retired' => true, 'exists' => false )
		);
	}
	if ( 'invalid' === $status || in_array( $code_str, array( 'CYCLE', 'INVALID_MOVE', 'INVALID_DOCUMENT' ), true ) ) {
		return gutendocs_sync_error(
			'gutendocs_document_invalid',
			$pick_msg( 'Markdown file on disk is invalid.' ),
			422,
			array( 'key' => $key, 'code' => $code_str, 'reason' => $reason, 'diagnostics' => $reply['diagnostics'] ?? array() )
		);
	}
	if ( 'settling' === $status || 'timeout' === $status ) {
		return gutendocs_sync_error(
			'gutendocs_file_settling',
			$pick_msg( 'File is updating on disk.' ),
			503,
			array( 'key' => $key, 'code' => $code_str, 'reason' => $reason )
		);
	}
	$is_conflict = 'conflict' === $status || 'STALE_LIST' === $code_str;
	return gutendocs_sync_error(
		$is_conflict ? 'gutendocs_disk_conflict' : $fallback_code,
		$pick_msg( $fallback_msg ),
		$is_conflict ? 409 : 500,
		array(
			'key'         => $key,
			'code'        => $code_str,
			'reason'      => $reason,
			'baseHash'    => $base_hash,
			'currentHash' => $reply['currentHash'] ?? null,
			'exists'      => $reply['exists'] ?? true,
		)
	);
}

function gutendocs_is_autosave_or_importing(): bool {
	return gutendocs_is_importing() || ( defined( 'DOING_AUTOSAVE' ) && DOING_AUTOSAVE );
}

function gutendocs_compute_route_from_key( string $key ): string {
	$parts = gutendocs_split_key( strtolower( $key ) );
	$segs  = '' !== $parts['stem'] ? explode( '/', $parts['stem'] ) : array();
	if ( ! empty( $segs ) && 'index' === $segs[ count( $segs ) - 1 ] ) {
		array_pop( $segs );
	}
	if ( 'pages' === $parts['folder'] || '' === $parts['folder'] ) {
		return empty( $segs ) ? '/' : '/' . implode( '/', $segs ) . '/';
	}
	return empty( $segs )
		? '/' . $parts['folder'] . '/'
		: '/' . $parts['folder'] . '/' . implode( '/', $segs ) . '/';
}

function gutendocs_compute_sibling_key( string $current_key, string $new_slug ): string {
	$parts = gutendocs_split_key( strtolower( $current_key ) );
	if ( '' === $parts['folder'] ) {
		return strtolower( $current_key );
	}
	$segs  = explode( '/', $parts['stem'] );
	$count = count( $segs );
	$idx   = ( $count > 1 && 'index' === $segs[ $count - 1 ] ) ? $count - 2 : $count - 1;
	$segs[ $idx ] = strtolower( $new_slug );
	return $parts['folder'] . '/' . implode( '/', $segs );
}

function gutendocs_register_rest_pre_insert_guards(): void {
	foreach ( gutendocs_managed_post_types() as $post_type ) {
		add_filter( "rest_pre_insert_{$post_type}", 'gutendocs_rest_pre_insert_conflict_guard', 10, 2 );
		add_filter( "rest_prepare_{$post_type}", 'gutendocs_rest_attach_sync_metadata', 20, 3 );
	}
}

function gutendocs_rest_attach_sync_metadata(
	WP_REST_Response $response,
	WP_Post $post,
	?WP_REST_Request $request = null
): WP_REST_Response {
	$key  = (string) get_post_meta( $post->ID, '_gutendocs_key', true );
	$hash = (string) get_post_meta( $post->ID, '_gutendocs_base_hash', true );
	if ( '' !== $hash ) {
		$response->header( 'X-Gutendocs-Base-Hash', $hash );
	}

	$data = $response->get_data();
	if ( ! is_array( $data ) ) {
		return $response;
	}

	$is_public    = ! function_exists( 'gutendocs_is_public_post_type' ) || gutendocs_is_public_post_type( $post->post_type );
	$stored_route = $is_public ? (string) get_post_meta( $post->ID, '_gutendocs_route', true ) : '';
	$parts        = gutendocs_split_key( $key );
	$gd           = array(
		'key'      => $key,
		'folder'   => $parts['folder'],
		'stem'     => $parts['stem'],
		'route'    => $is_public ? ( '' !== $stored_route ? $stored_route : ( '' !== $key ? gutendocs_compute_route_from_key( $key ) : '' ) ) : '',
		'baseHash' => '' !== $hash ? $hash : null,
		'retired'  => 'gutendocs_retired' === $post->post_status,
	);

	if ( $request instanceof WP_REST_Request ) {
		$gd = gutendocs_attach_edit_snapshot_to_rest_data( $gd, (int) $post->ID, $request );
		if ( 'edit' === $request->get_param( 'context' ) ) {
			$pinned = gutendocs_get_pinned_post_state( (int) $post->ID );
			if ( is_array( $pinned ) && ! empty( $pinned['diagnostics'] ) ) {
				$gd['diagnostics'] = array_values( (array) $pinned['diagnostics'] );
			}
		}
	}

	if (
		function_exists( 'gutendocs_bridge_mode' ) &&
		'edit' === gutendocs_bridge_mode() &&
		( ! function_exists( 'gutendocs_direct_request_origin' ) || null !== gutendocs_direct_request_origin() ) &&
		is_array( $data['content'] ?? null ) &&
		is_string( $data['content']['raw'] ?? null ) &&
		'' !== $data['content']['raw'] &&
		function_exists( 'gutendocs_hydrate_block_refs' )
	) {
		$data['content']['raw'] = gutendocs_hydrate_block_refs( $data['content']['raw'], null, true, true );
	}

	$data['gutendocs'] = $gd;
	$response->set_data( $data );
	return $response;
}

function gutendocs_register_rest_routes(): void {
	$perm   = static fn( WP_REST_Request $r ): bool => current_user_can( 'edit_post', (int) $r['id'] );
	$routes = array(
		array( '/status/(?P<id>\d+)', 'GET', 'gutendocs_rest_get_document_status' ),
		array( '/recover/(?P<id>\d+)', 'POST', 'gutendocs_rest_recover_document' ),
	);
	foreach ( $routes as $route ) {
		register_rest_route(
			'gutendocs/v1',
			$route[0],
			array( 'methods' => $route[1], 'callback' => $route[2], 'permission_callback' => $perm )
		);
	}
}

function gutendocs_managed_rest_bases(): array {
	$bases = array();
	foreach ( gutendocs_managed_post_types() as $type ) {
		$base = gutendocs_get_post_type_rest_route_base( $type );
		if ( null !== $base ) {
			$bases[ $type ] = $base;
		}
	}
	return $bases;
}

function gutendocs_enqueue_editor_sync_assets(): void {
	if ( function_exists( 'gutendocs_register_admin_common_script' ) ) {
		gutendocs_register_admin_common_script();
	}
	wp_enqueue_script( 'gutendocs-admin-common' );
	wp_localize_script(
		'gutendocs-admin-common',
		'gutendocsEntitySyncConfig',
		array(
			'managedRestBases' => gutendocs_managed_rest_bases(),
			'navigationBase'   => gutendocs_get_post_type_rest_route_base( 'wp_navigation' ) ?? '/wp/v2/navigation',
		)
	);

	$post = get_post();
	if ( ! $post instanceof WP_Post || ! in_array( $post->post_type, gutendocs_managed_post_types(), true ) ) {
		return;
	}
	wp_enqueue_script(
		'gutendocs-editor-sync',
		gutendocs_bridge_url( 'assets/editor-sync.js' ),
		array( 'gutendocs-admin-common', 'wp-api-fetch', 'wp-data', 'wp-notices', 'wp-editor' ),
		'2.0.0',
		true
	);
	wp_enqueue_script(
		'gutendocs-inline-editor',
		gutendocs_bridge_url( 'assets/inline-editor.js' ),
		array( 'wp-rich-text', 'wp-block-editor', 'wp-components', 'wp-element', 'wp-i18n' ),
		'1.0.0',
		true
	);

	$pinned = gutendocs_get_pinned_post_state( (int) $post->ID );
	$key    = (string) get_post_meta( $post->ID, '_gutendocs_key', true );
	wp_localize_script(
		'gutendocs-editor-sync',
		'gutendocsEditorState',
		array(
			'postId'             => (int) $post->ID,
			'postType'           => (string) $post->post_type,
			'restBase'           => gutendocs_get_post_type_rest_route_base( $post->post_type ) ?? ( '/wp/v2/' . $post->post_type ),
			'key'                => $key,
			'slug'               => (string) $post->post_name,
			'baseHash'           => (string) get_post_meta( $post->ID, '_gutendocs_base_hash', true ),
			'initialMediaStamp'  => is_array( $pinned ) && is_string( $pinned['mediaStamp'] ?? null ) ? $pinned['mediaStamp'] : null,
			'retired'            => 'gutendocs_retired' === $post->post_status || ( is_array( $pinned ) && ! empty( $pinned['retired'] ) ),
			'initialStatus'      => is_array( $pinned ) && isset( $pinned['status'] ) ? (string) $pinned['status'] : 'ok',
			'initialDiagnostics' => is_array( $pinned['diagnostics'] ?? null ) ? array_values( $pinned['diagnostics'] ) : array(),
			'initialMessage'     => is_array( $pinned ) && isset( $pinned['message'] ) ? (string) $pinned['message'] : '',
			'fsSeqUrl'           => '/_gutendocs/fs-seq',
			'pollInterval'       => 1000,
		)
	);
}

function gutendocs_record_sync_error( WP_Error $error ): void {
	$GLOBALS['gutendocs_last_sync_error'] = $error;
}

function gutendocs_extract_hex64_header( string $name, ?WP_REST_Request $request = null ): ?string {
	$raw = $request instanceof WP_REST_Request
		? $request->get_header( strtolower( $name ) )
		: ( $_SERVER[ 'HTTP_' . strtoupper( str_replace( '-', '_', $name ) ) ] ?? null );
	if ( ! is_string( $raw ) ) {
		return null;
	}
	$trimmed = trim( $raw );
	return preg_match( '/\A[a-f0-9]{64}\z/i', $trimmed ) ? strtolower( $trimmed ) : null;
}

function gutendocs_request_base_hash( int $post_id, ?WP_REST_Request $request = null ): ?string {
	$header_hash = gutendocs_extract_hex64_header( 'x-gutendocs-base-hash', $request );
	if ( null !== $header_hash ) {
		return $header_hash;
	}
	$stored = get_post_meta( $post_id, '_gutendocs_base_hash', true );
	return is_string( $stored ) && '' !== $stored ? $stored : null;
}

function gutendocs_adjust_rest_prepared_post_dates( $prepared_post, WP_REST_Request $request, ?WP_Post $existing ): void {
	if ( ! is_object( $prepared_post ) || ! isset( $prepared_post->post_status ) ) {
		return;
	}
	$requested_status = (string) $prepared_post->post_status;
	$wp_future_cutoff = strtotime( gmdate( 'Y-m-d H:i:59' ) . ' UTC' );
	$cutoff           = false !== $wp_future_cutoff ? $wp_future_cutoff : null;
	$has_explicit_future_date = gutendocs_is_future_mysql_date(
		isset( $prepared_post->post_date_gmt ) ? (string) $prepared_post->post_date_gmt : '',
		isset( $prepared_post->post_date ) ? (string) $prepared_post->post_date : '',
		$cutoff
	);

	$raw_date       = $request->has_param( 'date' ) ? $request->get_param( 'date' ) : null;
	$raw_date_gmt   = $request->has_param( 'date_gmt' ) ? $request->get_param( 'date_gmt' ) : null;
	$has_date_param = ( is_string( $raw_date ) && '' !== trim( $raw_date ) )
		|| ( is_string( $raw_date_gmt ) && '' !== trim( $raw_date_gmt ) );

	if ( 'future' === $requested_status ) {
		$existing_has_future_date = $existing instanceof WP_Post && gutendocs_is_future_mysql_date(
			(string) $existing->post_date_gmt,
			(string) $existing->post_date,
			$cutoff
		);
		if ( ! $has_date_param && ! $existing_has_future_date ) {
			$future_gmt                   = gmdate( 'Y-m-d H:i:s', time() + 31536000 );
			$prepared_post->post_date     = get_date_from_gmt( $future_gmt );
			$prepared_post->post_date_gmt = $future_gmt;
			$prepared_post->edit_date     = true;
			if ( isset( $GLOBALS['gutendocs_pending_rest_write'] ) && is_array( $GLOBALS['gutendocs_pending_rest_write'] ) ) {
				$GLOBALS['gutendocs_pending_rest_write']['auto_date_adjusted'] = true;
			}
		}
		return;
	}

	if (
		in_array( $requested_status, array( 'publish', 'draft', 'pending', 'private' ), true ) &&
		! $has_explicit_future_date &&
		! $has_date_param &&
		$existing instanceof WP_Post &&
		gutendocs_post_has_future_date( $existing )
	) {
		$prepared_post->post_date     = current_time( 'mysql' );
		$prepared_post->post_date_gmt = current_time( 'mysql', true );
		$prepared_post->edit_date     = true;
		if ( isset( $GLOBALS['gutendocs_pending_rest_write'] ) && is_array( $GLOBALS['gutendocs_pending_rest_write'] ) ) {
			$GLOBALS['gutendocs_pending_rest_write']['auto_date_adjusted'] = true;
		}
	}
}

function gutendocs_rest_pre_insert_conflict_guard( $prepared_post, WP_REST_Request $request ) {
	if ( gutendocs_is_autosave_or_importing() || false !== strpos( $request->get_route(), '/autosaves' ) ) {
		return $prepared_post;
	}

	$post_id        = (int) ( $prepared_post->ID ?? 0 );
	$hook           = current_filter();
	$post_type      = 0 === strpos( $hook, 'rest_pre_insert_' )
		? substr( $hook, 16 )
		: (string) ( $prepared_post->post_type ?? '' );
	$req_slug       = $request->get_param( 'slug' );
	$requested_slug = ( is_string( $req_slug ) && '' !== trim( $req_slug ) ) ? sanitize_title( $req_slug ) : null;
	$GLOBALS['gutendocs_requested_slug'] = $requested_slug;

	$existing = $post_id > 0 ? get_post( $post_id ) : null;
	if ( $existing instanceof WP_Post && 'gutendocs_retired' === $existing->post_status ) {
		return gutendocs_sync_error(
			'gutendocs_document_retired',
			'File deleted or moved. Save your copy to rescue edits.',
			409,
			array( 'retired' => true, 'exists' => false )
		);
	}

	if ( $post_id > 0 && is_post_type_hierarchical( $post_type ) && ( $request->has_param( 'parent' ) || isset( $prepared_post->post_parent ) ) ) {
		$requested_parent = $request->has_param( 'parent' )
			? (int) $request->get_param( 'parent' )
			: (int) $prepared_post->post_parent;
		if ( $requested_parent > 0 && gutendocs_would_create_parent_cycle( $post_id, $requested_parent ) ) {
			return gutendocs_sync_error(
				'gutendocs_circular_parent',
				'A page cannot be its own parent or placed under one of its descendants.',
				422,
				array( 'code' => 'CYCLE' )
			);
		}
	}

	$key = $post_id > 0 ? (string) get_post_meta( $post_id, '_gutendocs_key', true ) : '';
	if ( $post_id <= 0 || '' === $key ) {
		$GLOBALS['gutendocs_active_rest_base_hash'] = null;
		gutendocs_begin_pending_rest_write(
			array(
				'is_create'      => true,
				'post_id'        => $post_id,
				'post_type'      => $post_type,
				'requested_slug' => $requested_slug,
			)
		);
		gutendocs_adjust_rest_prepared_post_dates( $prepared_post, $request, $existing );
		return $prepared_post;
	}

	$tab_hash = gutendocs_extract_hex64_header( 'x-gutendocs-base-hash', $request );
	if ( null === $tab_hash ) {
		return gutendocs_sync_error(
			'gutendocs_missing_version',
			'Missing X-Gutendocs-Base-Hash header.',
			409,
			array(
				'key'         => $key,
				'currentHash' => (string) get_post_meta( $post_id, '_gutendocs_base_hash', true ),
				'exists'      => true,
			)
		);
	}

	// Forward tab baseHash to gutendocs_persist_post_save() so Node enforces conflict/retire atomically in one save IPC round-trip.
	$GLOBALS['gutendocs_active_rest_base_hash'] = $tab_hash;
	gutendocs_begin_pending_rest_write(
		array(
			'is_create'      => false,
			'post_id'        => $post_id,
			'post_type'      => $post_type,
			'key'            => $key,
			'base_hash'      => $tab_hash,
			'prev_slug'      => $existing instanceof WP_Post ? (string) $existing->post_name : '',
			'prev_parent'    => $existing instanceof WP_Post ? (int) $existing->post_parent : null,
			'prev_date_gmt'  => $existing instanceof WP_Post ? (string) $existing->post_date_gmt : null,
			'requested_slug' => $requested_slug,
		)
	);
	gutendocs_adjust_rest_prepared_post_dates( $prepared_post, $request, $existing );
	return $prepared_post;
}

function gutendocs_is_quick_edit_ajax(): bool {
	return wp_doing_ajax() && 'inline-save' === sanitize_key( (string) ( $_POST['action'] ?? '' ) );
}

function gutendocs_render_inline_base_hash( WP_Post $post, $post_type_object = null ): void {
	unset( $post_type_object );
	if ( ! in_array( $post->post_type, gutendocs_managed_post_types(), true ) ) {
		return;
	}
	$hash = (string) get_post_meta( $post->ID, '_gutendocs_base_hash', true );
	echo '<div class="gutendocs_base_hash">' . esc_html( $hash ) . '</div>';
}

function gutendocs_guard_quick_edit_inline_save(): void {
	$post_id = isset( $_POST['post_ID'] ) ? (int) $_POST['post_ID'] : 0;
	$post    = $post_id > 0 ? get_post( $post_id ) : null;
	if ( ! $post instanceof WP_Post || ! in_array( $post->post_type, gutendocs_managed_post_types(), true ) ) {
		return;
	}

	check_ajax_referer( 'inlineeditnonce', '_inline_edit' );
	if ( ! current_user_can( 'edit_post', $post_id ) ) {
		return;
	}

	if ( 'gutendocs_retired' === $post->post_status ) {
		wp_die( esc_html( 'File deleted or moved. Reload the list and try again.' ) );
	}

	// Guard circular parent before WordPress core's wp_check_post_hierarchy_for_loops() silently normalizes it.
	if ( is_post_type_hierarchical( $post->post_type ) && isset( $_POST['post_parent'] ) ) {
		$requested_parent = (int) $_POST['post_parent'];
		if ( $requested_parent > 0 && gutendocs_would_create_parent_cycle( $post_id, $requested_parent ) ) {
			wp_die( esc_html( 'A page cannot be its own parent or placed under one of its descendants.' ) );
		}
	}

	// Forward rendered row hash to gutendocs_persist_post_save() so Node rejects stale Quick Edit saves in one IPC round-trip.
	if ( array_key_exists( 'gutendocs_base_hash', $_POST ) && '' !== (string) get_post_meta( $post_id, '_gutendocs_key', true ) ) {
		$raw_hash    = is_string( $_POST['gutendocs_base_hash'] ) ? trim( (string) wp_unslash( $_POST['gutendocs_base_hash'] ) ) : '';
		$posted_hash = preg_match( '/\A[a-f0-9]{64}\z/i', $raw_hash ) ? strtolower( $raw_hash ) : null;
		if ( null === $posted_hash ) {
			wp_die( esc_html( 'Missing or invalid document version hash. Reload the list and try again.' ) );
		}
		$GLOBALS['gutendocs_quick_edit_base_hash'][ $post_id ] = $posted_hash;
	}
}

function gutendocs_capture_prev_parent_on_post_updated( int $post_id, WP_Post $post_after, WP_Post $post_before ): void {
	if ( gutendocs_is_autosave_or_importing() || wp_is_post_revision( $post_id ) || wp_is_post_autosave( $post_id ) ) {
		return;
	}
	if ( ! in_array( $post_after->post_type, gutendocs_managed_post_types(), true ) ) {
		return;
	}
	$GLOBALS['gutendocs_prev_post_state'][ $post_id ] = array(
		'parent'   => (int) $post_before->post_parent,
		'date_gmt' => (string) $post_before->post_date_gmt,
	);
}

function gutendocs_on_save_post( int $post_id, WP_Post $post, bool $update ): void {
	unset( $update );
	$prev_state = null;
	if ( isset( $GLOBALS['gutendocs_prev_post_state'][ $post_id ] ) ) {
		$prev_state = $GLOBALS['gutendocs_prev_post_state'][ $post_id ];
		unset( $GLOBALS['gutendocs_prev_post_state'][ $post_id ] );
	}
	$quick_edit_hash = null;
	if ( isset( $GLOBALS['gutendocs_quick_edit_base_hash'][ $post_id ] ) ) {
		$quick_edit_hash = (string) $GLOBALS['gutendocs_quick_edit_base_hash'][ $post_id ];
		unset( $GLOBALS['gutendocs_quick_edit_base_hash'][ $post_id ] );
	}
	if ( gutendocs_is_autosave_or_importing() || wp_is_post_revision( $post_id ) || wp_is_post_autosave( $post_id ) ) {
		return;
	}
	if ( in_array( $post->post_status, array( 'auto-draft', 'inherit', 'trash', 'gutendocs_retired' ), true ) ) {
		return;
	}
	if ( ! in_array( $post->post_type, gutendocs_managed_post_types(), true ) ) {
		return;
	}
	if ( ! gutendocs_defer_rest_save_post( $post_id, $post ) ) {
		$options = array();
		if ( is_array( $prev_state ) ) {
			$options['prev_parent']   = (int) $prev_state['parent'];
			$options['prev_date_gmt'] = (string) $prev_state['date_gmt'];
		}
		if ( null !== $quick_edit_hash ) {
			$options['base_hash'] = $quick_edit_hash;
		}
		gutendocs_persist_post_save( $post, $options );
		if (
			gutendocs_is_quick_edit_ajax() &&
			! empty( $GLOBALS['gutendocs_last_sync_error'] ) &&
			$GLOBALS['gutendocs_last_sync_error'] instanceof WP_Error
		) {
			$err = $GLOBALS['gutendocs_last_sync_error'];
			unset( $GLOBALS['gutendocs_last_sync_error'] );
			wp_die( esc_html( $err->get_error_message() ) );
		}
	}
}

function gutendocs_on_pre_trash_or_delete( $check, WP_Post $post ) {
	if ( null !== $check || gutendocs_is_importing() || ! in_array( $post->post_type, gutendocs_managed_post_types(), true ) ) {
		return $check;
	}
	$key = (string) get_post_meta( $post->ID, '_gutendocs_key', true );
	if ( '' === $key ) {
		return $check;
	}
	if ( 'gutendocs_retired' === $post->post_status ) {
		gutendocs_record_sync_error(
			gutendocs_sync_error(
				'gutendocs_document_retired',
				'File was already deleted on disk.',
				409,
				array( 'key' => $key, 'retired' => true, 'exists' => false )
			)
		);
		return false;
	}

	$base_hash = gutendocs_request_base_hash( $post->ID, null );
	$reply     = gutendocs_ipc_request( 'delete', $key, $base_hash, array(), 15000 );
	if ( 'ok' === ( $reply['status'] ?? '' ) ) {
		delete_post_meta( $post->ID, '_gutendocs_key' );
		return $check;
	}
	if ( ! empty( $reply['retired'] ) ) {
		gutendocs_quarantine_post( $post->ID );
	}
	gutendocs_record_sync_error(
		gutendocs_ipc_reply_to_wp_error( $reply, $key, $base_hash, 'gutendocs_delete_failed', 'Could not delete file.' )
	);
	return false;
}

function gutendocs_propagate_rest_sync_error( $response, array $handler, WP_REST_Request $request ) {
	unset( $handler, $request );
	gutendocs_reconcile_pending_rest_write();
	if ( ! empty( $GLOBALS['gutendocs_last_sync_error'] ) && $GLOBALS['gutendocs_last_sync_error'] instanceof WP_Error ) {
		$err = $GLOBALS['gutendocs_last_sync_error'];
		unset( $GLOBALS['gutendocs_last_sync_error'] );
		return $err;
	}
	return $response;
}

function gutendocs_stage_uploaded_media( array $upload, string $context ): array {
	unset( $context );
	if ( empty( $upload['file'] ) || ! is_readable( (string) $upload['file'] ) ) {
		return $upload;
	}
	$pid       = (int) ( $_REQUEST['post_id'] ?? $_REQUEST['post'] ?? 0 );
	$owner_key = $pid > 0 ? ( (string) get_post_meta( $pid, '_gutendocs_key', true ) ?: null ) : null;
	$bytes     = file_get_contents( (string) $upload['file'] );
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
	if ( 'ok' !== ( $reply['status'] ?? '' ) || empty( $reply['docsRelativePath'] ) ) {
		return array( 'error' => (string) ( $reply['message'] ?? 'Failed to save uploaded media into project directory.' ) );
	}

	$rel           = ltrim( (string) $reply['docsRelativePath'], '/' );
	$upload['url'] = gutendocs_media_relpath_url( $rel );
	@unlink( (string) $upload['file'] );
	$GLOBALS['gutendocs_staged_uploads'][ (string) $upload['file'] ] = array(
		'rel'      => $rel,
		'filesize' => strlen( $bytes ),
	);
	return $upload;
}

function gutendocs_attach_staged_media_meta( string $file, int $attachment_id ): string {
	if ( empty( $GLOBALS['gutendocs_staged_uploads'] ) ) {
		return $file;
	}
	$uploads = wp_get_upload_dir();
	$cands   = array( $file );
	if ( ! empty( $uploads['basedir'] ) && 0 !== strpos( $file, '/' ) ) {
		$cands[] = rtrim( (string) $uploads['basedir'], '/' ) . '/' . ltrim( $file, '/' );
	}
	foreach ( $cands as $candidate ) {
		if ( isset( $GLOBALS['gutendocs_staged_uploads'][ $candidate ] ) ) {
			$entry = $GLOBALS['gutendocs_staged_uploads'][ $candidate ];
			$rel   = is_array( $entry ) ? (string) ( $entry['rel'] ?? '' ) : (string) $entry;
			$size  = is_array( $entry ) ? (int) ( $entry['filesize'] ?? 0 ) : 0;
			update_post_meta( $attachment_id, '_gutendocs_media_relpath', $rel );
			if ( $size > 0 ) {
				$GLOBALS['gutendocs_staged_upload_sizes'][ $attachment_id ] = $size;
			}
			$session_id = (string) ( gutendocs_bridge_config()['sessionId'] ?? '' );
			if ( '' !== $session_id ) {
				update_post_meta( $attachment_id, '_gutendocs_upload_session', $session_id );
			}
			if ( isset( $GLOBALS['gutendocs_media_by_rel'] ) && is_array( $GLOBALS['gutendocs_media_by_rel'] ) ) {
				$GLOBALS['gutendocs_media_by_rel'][ $rel ] = $attachment_id;
			}
			unset( $GLOBALS['gutendocs_staged_uploads'][ $candidate ] );
			return $rel;
		}
	}
	return $file;
}

function gutendocs_populate_staged_attachment_metadata( $metadata, int $attachment_id ) {
	$rel = (string) get_post_meta( $attachment_id, '_gutendocs_media_relpath', true );
	if ( '' === $rel ) {
		return $metadata;
	}
	$size = (int) ( $GLOBALS['gutendocs_staged_upload_sizes'][ $attachment_id ] ?? 0 );
	unset( $GLOBALS['gutendocs_staged_upload_sizes'][ $attachment_id ] );
	return gutendocs_format_attachment_metadata( $metadata, $rel, $size );
}

function gutendocs_prepare_refreshed_record_fields( int $post_id ): array {
	$post = get_post( $post_id );
	if ( ! $post instanceof WP_Post ) {
		return array();
	}
	$record       = null;
	$media_record = null;
	$thumb_id     = (int) get_post_thumbnail_id( $post_id );
	$GLOBALS['gutendocs_in_internal_prepare'] = true;
	try {
		$obj  = get_post_type_object( $post->post_type );
		$ctrl = ( $obj && method_exists( $obj, 'get_rest_controller' ) && $obj->get_rest_controller() )
			? $obj->get_rest_controller()
			: new WP_REST_Posts_Controller( $post->post_type );
		$req  = new WP_REST_Request( 'GET', (string) ( gutendocs_get_post_type_rest_route_base( $post->post_type ) . '/' . $post_id ) );
		$req->set_param( 'context', 'edit' );
		$resp = $ctrl->prepare_item_for_response( $post, $req );
		if ( $resp instanceof WP_REST_Response ) {
			$record = $resp->get_data();
		}
		if ( $thumb_id > 0 && ( $att = get_post( $thumb_id ) ) instanceof WP_Post ) {
			$att_req  = new WP_REST_Request( 'GET', '/wp/v2/media/' . $thumb_id );
			$att_req->set_param( 'context', 'edit' );
			$att_resp = ( new WP_REST_Attachments_Controller( 'attachment' ) )->prepare_item_for_response( $att, $att_req );
			if ( $att_resp instanceof WP_REST_Response ) {
				$media_record = $att_resp->get_data();
			}
		}
	} finally {
		$GLOBALS['gutendocs_in_internal_prepare'] = false;
	}
	return array(
		'slug'        => (string) $post->post_name,
		'record'      => $record,
		'mediaRecord' => $media_record,
	);
}

function gutendocs_rest_get_document_status( WP_REST_Request $request ): WP_REST_Response {
	$post_id = (int) $request['id'];
	$key     = (string) get_post_meta( $post_id, '_gutendocs_key', true );
	$inc     = '1' === (string) $request->get_param( 'includeRecord' ) || true === $request->get_param( 'includeRecord' );
	$force   = '1' === (string) $request->get_param( 'force' ) || true === $request->get_param( 'force' );
	$base    = $force ? '' : ( gutendocs_request_base_hash( $post_id, $request ) ?? '' );

	if ( gutendocs_is_post_tombstoned( $post_id ) ) {
		return new WP_REST_Response(
			array(
				'status'      => 'missing',
				'exists'      => false,
				'retired'     => true,
				'key'         => $key,
				'baseHash'    => $base ?: null,
				'diagnostics' => array(),
				'message'     => 'File deleted or moved.',
			),
			200
		);
	}
	if ( '' === $key ) {
		return new WP_REST_Response(
			array( 'status' => 'untracked', 'exists' => false, 'retired' => false, 'key' => '', 'diagnostics' => array() ),
			200
		);
	}

	$reply      = gutendocs_ipc_request(
		'check',
		$key,
		$base ?: null,
		array(
			'includeDocument'         => $force,
			'includeDocumentOnChange' => $inc,
			'includeAncestors'        => $force || $inc,
		),
		$force ? 12000 : 8000
	);
	$status     = (string) ( $reply['status'] ?? 'error' );
	$is_retired = ! empty( $reply['retired'] ) || 'missing' === $status;
	if ( $is_retired ) {
		gutendocs_quarantine_post( $post_id );
	}

	$payload = array(
		'status'      => $status,
		'reason'      => (string) ( $reply['reason'] ?? $status ),
		'key'         => $key,
		'baseHash'    => $base ?: null,
		'currentHash' => $reply['currentHash'] ?? null,
		'mediaStamp'  => is_string( $reply['mediaStamp'] ?? null ) ? $reply['mediaStamp'] : '',
		'exists'      => $reply['exists'] ?? ! $is_retired,
		'retired'     => $is_retired,
		'diagnostics' => (array) ( $reply['diagnostics'] ?? array() ),
		'message'     => $reply['message'] ?? null,
	);

	$should_apply = ( $force && in_array( $status, array( 'ok', 'conflict' ), true ) )
		|| ( $inc && 'conflict' === $status );
	if ( $should_apply && is_array( $reply['document'] ?? null ) && ( $post = get_post( $post_id ) ) instanceof WP_Post ) {
		$upsert = gutendocs_apply_disk_documents(
			$post->post_type,
			$reply['document'],
			(array) ( $reply['ancestors'] ?? array() ),
			$post_id,
			$force,
			(array) ( $reply['referencedDocuments'] ?? array() )
		);
		if ( ! empty( $upsert['ok'] ) && (int) ( $upsert['post_id'] ?? 0 ) === $post_id ) {
			if ( ! empty( $reply['currentHash'] ) ) {
				$payload['baseHash'] = (string) $reply['currentHash'];
			}
			if ( $inc ) {
				$refreshed = gutendocs_prepare_refreshed_record_fields( $post_id );
				if ( ! empty( $refreshed['record'] ) ) {
					$payload              = array_merge( $payload, $refreshed );
					$payload['refreshed'] = true;
				}
			}
		}
	}
	return new WP_REST_Response( $payload, 200 );
}

function gutendocs_rest_recover_document( WP_REST_Request $request ) {
	$post_id = (int) $request['id'];
	$post    = get_post( $post_id );
	if ( ! $post instanceof WP_Post || ! in_array( $post->post_type, gutendocs_managed_post_types(), true ) ) {
		return gutendocs_sync_error( 'gutendocs_not_found', 'Managed document not found.', 404 );
	}

	$metadata = array(
		'title'  => (string) ( $request->get_param( 'title' ) ?? $post->post_title ),
		'status' => 'draft',
		'order'  => (int) ( $request->get_param( 'menu_order' ) ?? $post->menu_order ),
	);
	$overrides = $request->get_param( 'overrides' );
	if ( is_array( $overrides ) ) {
		$metadata = array_merge( $metadata, gutendocs_sanitize_overrides_meta( $overrides ) );
	}
	$req_meta = $request->get_param( 'meta' );
	if ( is_array( $req_meta ) && array_key_exists( 'footnotes', $req_meta ) && is_string( $req_meta['footnotes'] ) ) {
		$metadata['footnotes'] = $req_meta['footnotes'];
	}
	$content = $request->get_param( 'content' );
	$key     = (string) get_post_meta( $post_id, '_gutendocs_key', true );

	$reply = gutendocs_ipc_request(
		'recover',
		'' !== $key ? $key : null,
		gutendocs_request_base_hash( $post_id, $request ),
		array(
			'metadata'    => $metadata,
			'postContent' => is_string( $content ) ? $content : (string) $post->post_content,
		),
		15000
	);
	if ( 'ok' !== ( $reply['status'] ?? '' ) ) {
		return gutendocs_sync_error(
			'gutendocs_recover_failed',
			(string) ( $reply['message'] ?? 'Failed to save recovery copy.' ),
			500
		);
	}
	return new WP_REST_Response(
		array(
			'ok'           => true,
			'recoveryPath' => (string) ( $reply['recoveryPath'] ?? '' ),
			'relativePath' => (string) ( $reply['relativePath'] ?? '' ),
		),
		200
	);
}
