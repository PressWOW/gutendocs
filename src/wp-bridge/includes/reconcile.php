<?php
/**
 * Gutendocs Bridge - Single Disk-Refresh Path and List Reconciliation
 */

defined( 'ABSPATH' ) || exit;

require_once __DIR__ . '/portable-refs.php';

function gutendocs_register_reconcile_hooks(): void {
	add_action( 'init', 'gutendocs_register_retired_post_status', 98 );
	add_action( 'load-post.php', 'gutendocs_on_load_post_refresh', 1 );
	add_action( 'load-edit.php', 'gutendocs_on_load_edit_reconcile', 1 );
	add_action( 'admin_notices', 'gutendocs_render_list_diagnostics_notice' );
	add_action( 'manage_posts_extra_tablenav', 'gutendocs_render_list_digest_marker', 10, 1 );
	add_action( 'admin_enqueue_scripts', 'gutendocs_enqueue_list_sync_assets' );
	add_filter( 'rest_dispatch_request', 'gutendocs_on_rest_dispatch_request', 10, 4 );
	add_filter( 'rest_post_dispatch', 'gutendocs_add_no_store_headers', 20, 3 );
}

function gutendocs_register_retired_post_status(): void {
	register_post_status(
		'gutendocs_retired',
		array(
			'label'                     => 'Removed from disk',
			'public'                    => false,
			'internal'                  => true,
			'exclude_from_search'       => true,
			'show_in_admin_all_list'    => false,
			'show_in_admin_status_list' => false,
		)
	);
}

function gutendocs_add_no_store_headers( $result, $server, WP_REST_Request $request ) {
	unset( $server );
	if ( ! $result instanceof WP_HTTP_Response ) {
		return $result;
	}
	$route = (string) $request->get_route();
	if ( 0 === strpos( $route, '/gutendocs/v1/' ) || 'edit' === $request->get_param( 'context' ) ) {
		$result->header( 'Cache-Control', 'no-store' );
	}
	return $result;
}

function gutendocs_is_post_tombstoned( int $post_id ): bool {
	if ( $post_id <= 0 ) {
		return false;
	}
	$post = get_post( $post_id );
	return $post instanceof WP_Post && 'gutendocs_retired' === $post->post_status;
}

function gutendocs_quarantine_post( int $post_id ): void {
	$post = get_post( $post_id );
	if ( ! $post instanceof WP_Post ) {
		return;
	}
	$prev                           = ! empty( $GLOBALS['gutendocs_importing'] );
	$GLOBALS['gutendocs_importing'] = true;
	kses_remove_filters();
	try {
		$slug = 'gutendocs-retired-' . $post_id;
		if ( 'gutendocs_retired' !== $post->post_status || $slug !== $post->post_name ) {
			wp_update_post(
				wp_slash(
					array(
						'ID'          => $post_id,
						'post_status' => 'gutendocs_retired',
						'post_name'   => $slug,
					)
				)
			);
		}
	} finally {
		kses_init_filters();
		$GLOBALS['gutendocs_importing'] = $prev;
		gutendocs_reset_active_doc_lookup();
	}
}

function gutendocs_active_key_to_id_map( ?string $post_type = null ): array {
	$map = array();
	foreach ( gutendocs_active_doc_lookup()['key_to_info'] as $info ) {
		if ( null === $post_type || $info['type'] === $post_type ) {
			$map[ $info['key'] ] = (int) $info['id'];
		}
	}
	return $map;
}

function gutendocs_upsert_projected_document( array $doc, array &$key_to_id_map, array $options = array() ): array {
	$key        = trim( (string) ( $doc['key'] ?? '' ) );
	$wp_type    = trim( (string) ( $doc['wpType'] ?? '' ) );
	$metadata   = is_array( $doc['metadata'] ?? null ) ? $doc['metadata'] : array();
	$post_title = (string) ( $metadata['title'] ?? '' );
	$base_hash  = (string) ( $doc['baseHash'] ?? '' );

	if ( '' === $key || '' === $wp_type || '' === trim( $post_title ) || '' === $base_hash || ! in_array( $wp_type, gutendocs_managed_post_types(), true ) ) {
		return array( 'ok' => false, 'error' => 'Invalid document projection payload from Node.' );
	}

	$slug         = ! empty( $doc['slug'] ) ? sanitize_title( (string) $doc['slug'] ) : sanitize_title( $post_title );
	$post_status  = gutendocs_normalize_post_status( $metadata['status'] ?? 'publish' );
	$menu_order   = (int) ( $metadata['order'] ?? 0 );
	$raw_content  = (string) ( $doc['postContent'] ?? '' );
	$post_content = gutendocs_hydrate_block_refs( $raw_content, null, false );
	$parent_key   = is_string( $doc['parentKey'] ?? null ) && '' !== $doc['parentKey'] ? $doc['parentKey'] : null;
	$hierarchical = ! empty( $doc['hierarchical'] ) || is_post_type_hierarchical( $wp_type );
	$post_parent  = ( $hierarchical && null !== $parent_key && isset( $key_to_id_map[ $parent_key ] ) )
		? (int) $key_to_id_map[ $parent_key ]
		: 0;

	$target_id = (int) ( $options['target_post_id'] ?? 0 );
	$post_id   = 0;
	if ( $target_id > 0 && ! gutendocs_is_post_tombstoned( $target_id ) ) {
		$post_id = $target_id;
	} elseif ( isset( $key_to_id_map[ $key ] ) && ! gutendocs_is_post_tombstoned( (int) $key_to_id_map[ $key ] ) ) {
		$post_id = (int) $key_to_id_map[ $key ];
	}

	$doc_date_gmt = function_exists( 'gutendocs_normalize_mysql_datetime' )
		? gutendocs_normalize_mysql_datetime( $doc['dateGmt'] ?? null )
		: null;
	$doc_mod_gmt  = function_exists( 'gutendocs_normalize_mysql_datetime' )
		? gutendocs_normalize_mysql_datetime( $doc['modifiedGmt'] ?? null )
		: null;
	$existing     = $post_id > 0 ? get_post( $post_id ) : null;
	if (
		$existing instanceof WP_Post &&
		empty( $options['force'] ) &&
		function_exists( 'gutendocs_projected_post_matches' ) &&
		gutendocs_projected_post_matches(
			$existing,
			$doc,
			$post_parent,
			array(
				'post_title'   => $post_title,
				'post_status'  => $post_status,
				'slug'         => $slug,
				'menu_order'   => $menu_order,
				'post_content' => $post_content,
			)
		)
	) {
		$key_to_id_map[ $key ] = $post_id;
		return array( 'ok' => true, 'post_id' => $post_id, 'created' => false, 'skipped' => true, 'projection' => null );
	}

	$prev                           = ! empty( $GLOBALS['gutendocs_importing'] );
	$GLOBALS['gutendocs_importing'] = true;
	kses_remove_filters();
	$created = ( 0 === $post_id );
	try {
		$postarr = array(
			'post_type'    => $wp_type,
			'post_title'   => $post_title,
			'post_name'    => $slug,
			'post_content' => $post_content,
			'post_status'  => $post_status,
			'menu_order'   => $menu_order,
			'post_parent'  => $post_parent,
		);
		gutendocs_apply_status_date_fields( $postarr, $post_status, $existing, null, $doc_date_gmt );
		if ( $created ) {
			$postarr['post_author'] = get_current_user_id() ?: gutendocs_find_local_admin_id();
			$result                 = wp_insert_post( wp_slash( $postarr ), true );
		} else {
			$postarr['ID'] = $post_id;
			$result        = wp_update_post( wp_slash( $postarr ), true );
		}
		if ( is_wp_error( $result ) ) {
			return array( 'ok' => false, 'error' => $result->get_error_message() );
		}
		$post_id = (int) $result;
		if ( null !== $doc_mod_gmt && function_exists( 'gutendocs_apply_post_modified_gmt' ) ) {
			gutendocs_apply_post_modified_gmt( $post_id, $doc_mod_gmt );
		}
		$projection = gutendocs_apply_document_metadata_projection( $post_id, $doc );
		$doc_route  = ! empty( $doc['route'] ) ? gutendocs_normalize_route( (string) $doc['route'] ) : '';
		if ( '/' === $doc_route && 'page' === $wp_type ) {
			update_option( 'show_on_front', 'page' );
			update_option( 'page_on_front', $post_id );
		}
		$key_to_id_map[ $key ] = $post_id;
		return array( 'ok' => true, 'post_id' => $post_id, 'created' => $created, 'skipped' => false, 'projection' => $projection );
	} finally {
		kses_init_filters();
		$GLOBALS['gutendocs_importing'] = $prev;
		gutendocs_reset_active_doc_lookup();
	}
}

/**
 * Cut 4: Single disk-refresh application path shared by reconcile.php and sync.php.
 */
function gutendocs_apply_disk_documents(
	string $post_type,
	array $document,
	array $ancestors = array(),
	int $target_post_id = 0,
	bool $force = false,
	array $referenced_docs = array()
): array {
	$map = gutendocs_active_key_to_id_map( empty( $referenced_docs ) ? $post_type : null );
	foreach ( array_merge( $referenced_docs, $ancestors ) as $dep_doc ) {
		if ( is_array( $dep_doc ) ) {
			gutendocs_upsert_projected_document( $dep_doc, $map );
		}
	}
	return gutendocs_upsert_projected_document(
		$document,
		$map,
		array( 'target_post_id' => $target_post_id, 'force' => $force )
	);
}

function gutendocs_get_pinned_post_state( int $post_id ): ?array {
	$pinned = $GLOBALS['gutendocs_request_pinned']['posts'][ $post_id ] ?? null;
	return is_array( $pinned ) ? $pinned : null;
}

function gutendocs_pin_state( string $bucket, $key, array $value ): array {
	$GLOBALS['gutendocs_request_pinned'][ $bucket ][ $key ] = $value;
	return $value;
}

function gutendocs_refresh_single_post_from_disk( int $post_id, bool $force = false ): array {
	if ( ! $force && null !== ( $pinned = gutendocs_get_pinned_post_state( $post_id ) ) ) {
		return $pinned;
	}
	$post = get_post( $post_id );
	if ( ! $post instanceof WP_Post || ! in_array( $post->post_type, gutendocs_managed_post_types(), true ) ) {
		return gutendocs_pin_state( 'posts', $post_id, array( 'status' => 'unmanaged', 'post_id' => $post_id ) );
	}

	$key  = (string) get_post_meta( $post_id, '_gutendocs_key', true );
	$base = array( 'retired' => false, 'exists' => true, 'key' => $key, 'diagnostics' => array() );
	$pin = static fn( array $extra ): array => gutendocs_pin_state( 'posts', $post_id, array_merge( $base, $extra ) );

	if ( 'gutendocs_retired' === $post->post_status ) {
		return $pin( array( 'status' => 'missing', 'retired' => true, 'exists' => false, 'message' => 'File deleted or moved.' ) );
	}
	if ( '' === $key || 'auto-draft' === $post->post_status ) {
		return gutendocs_pin_state( 'posts', $post_id, array( 'status' => 'untracked', 'post_id' => $post_id, 'key' => '' ) );
	}

	$stored_hash = (string) get_post_meta( $post_id, '_gutendocs_base_hash', true );
	$fast_check  = ! $force && '' !== $stored_hash;
	$ipc_options = $fast_check
		? array( 'includeDocument' => false, 'includeDocumentOnChange' => true, 'includeAncestors' => true )
		: array( 'includeDocument' => true, 'includeAncestors' => true );
	$reply       = gutendocs_ipc_request( 'check', $key, $fast_check ? $stored_hash : null, $ipc_options, 12000 );
	$status      = (string) ( $reply['status'] ?? 'error' );
	$media_stamp = is_string( $reply['mediaStamp'] ?? null ) ? $reply['mediaStamp'] : null;

	if ( 'missing' === $status || ! empty( $reply['retired'] ) ) {
		gutendocs_quarantine_post( $post_id );
		return $pin( array( 'status' => 'missing', 'retired' => true, 'exists' => false, 'message' => (string) ( $reply['message'] ?? 'File deleted or moved.' ) ) );
	}
	if ( 'invalid' === $status ) {
		return $pin( array( 'status' => 'invalid', 'diagnostics' => (array) ( $reply['diagnostics'] ?? array() ), 'message' => (string) ( $reply['message'] ?? 'Markdown file has validation errors.' ) ) );
	}
	if ( $fast_check && 'ok' === $status && ! isset( $reply['document'] ) ) {
		return $pin( array( 'status' => 'ok', 'post_id' => $post_id, 'baseHash' => (string) ( $reply['currentHash'] ?? $stored_hash ), 'mediaStamp' => $media_stamp, 'document' => null, 'projection' => null ) );
	}
	if ( ! in_array( $status, array( 'ok', 'conflict' ), true ) || ! is_array( $reply['document'] ?? null ) ) {
		$mapped = in_array( $status, array( 'settling', 'timeout' ), true ) ? $status : 'error';
		return $pin( array( 'status' => $mapped, 'message' => (string) ( $reply['message'] ?? 'Could not load file from disk.' ) ) );
	}

	$upsert = gutendocs_apply_disk_documents(
		$post->post_type,
		$reply['document'],
		(array) ( $reply['ancestors'] ?? array() ),
		$post_id,
		$force,
		(array) ( $reply['referencedDocuments'] ?? array() )
	);
	if ( empty( $upsert['ok'] ) ) {
		return $pin( array( 'status' => 'error', 'message' => (string) ( $upsert['error'] ?? 'Failed to refresh document.' ) ) );
	}

	return $pin(
		array(
			'status'     => 'ok',
			'post_id'    => (int) $upsert['post_id'],
			'baseHash'   => (string) ( $reply['currentHash'] ?? '' ),
			'mediaStamp' => $media_stamp,
			'document'   => $reply['document'],
			'projection' => $upsert['projection'] ?? null,
		)
	);
}

function gutendocs_reconcile_post_type_from_disk( string $post_type, bool $force = false ): array {
	if ( ! $force && isset( $GLOBALS['gutendocs_request_pinned']['types'][ $post_type ] ) ) {
		return $GLOBALS['gutendocs_request_pinned']['types'][ $post_type ];
	}
	if ( ! in_array( $post_type, gutendocs_managed_post_types(), true ) ) {
		return gutendocs_pin_state( 'types', $post_type, array( 'status' => 'unmanaged', 'postType' => $post_type ) );
	}

	$map   = gutendocs_active_key_to_id_map( $post_type );
	$known = array();
	foreach ( $map as $key => $pid ) {
		$known[ $key ] = (string) get_post_meta( $pid, '_gutendocs_base_hash', true );
	}

	$reply  = gutendocs_ipc_request( 'reconcile', null, null, array( 'type' => $post_type, 'known' => $known ), 15000 );
	$status = (string) ( $reply['status'] ?? 'error' );
	if ( 'ok' !== $status || empty( $reply['complete'] ) ) {
		return gutendocs_pin_state(
			'types',
			$post_type,
			array(
				'status'      => in_array( $status, array( 'settling', 'timeout' ), true ) ? $status : 'error',
				'postType'    => $post_type,
				'imported'    => array(),
				'retired'     => array(),
				'diagnostics' => array(),
				'message'     => (string) ( $reply['message'] ?? 'Could not reconcile files from disk.' ),
			)
		);
	}

	$present = array_flip( (array) ( $reply['presentKeys'] ?? array() ) );
	$retired = array();
	foreach ( $map as $key => $pid ) {
		if ( ! isset( $present[ $key ] ) ) {
			gutendocs_quarantine_post( $pid );
			$retired[] = $pid;
			unset( $map[ $key ] );
		}
	}

	$changed_docs = (array) ( $reply['changedDocuments'] ?? array() );
	if ( 'wp_block' !== $post_type && in_array( 'wp_block', gutendocs_managed_post_types(), true ) ) {
		foreach ( $changed_docs as $cd ) {
			if ( is_array( $cd ) && false !== strpos( (string) ( $cd['postContent'] ?? '' ), 'wp:block' ) ) {
				gutendocs_reconcile_post_type_from_disk( 'wp_block' );
				break;
			}
		}
	}

	$imported = array();
	foreach ( $changed_docs as $doc ) {
		if ( ! is_array( $doc ) ) {
			continue;
		}
		$upsert = gutendocs_upsert_projected_document( $doc, $map );
		if ( ! empty( $upsert['ok'] ) && ! empty( $upsert['created'] ) ) {
			$imported[] = array(
				'id'    => (int) $upsert['post_id'],
				'key'   => (string) ( $doc['key'] ?? '' ),
				'title' => (string) ( $doc['metadata']['title'] ?? '' ),
			);
		}
	}

	$diagnostics = (array) ( $reply['diagnostics'] ?? array() );
	return gutendocs_pin_state(
		'types',
		$post_type,
		array(
			'status'      => 'ok',
			'postType'    => $post_type,
			'imported'    => $imported,
			'retired'     => $retired,
			'diagnostics' => $diagnostics,
			'message'     => null,
		)
	);
}

function gutendocs_compute_admin_list_digest( string $post_type, ?array $posts = null ): string {
	if ( null === $posts ) {
		$posts = get_posts(
			array(
				'post_type'              => $post_type,
				'post_status'            => gutendocs_valid_document_statuses(),
				'posts_per_page'         => -1,
				'orderby'                => 'ID',
				'order'                  => 'ASC',
				'update_post_term_cache' => false,
				'suppress_filters'       => true,
			)
		);
	}
	$rows  = array();
	foreach ( $posts as $post ) {
		if ( ! $post instanceof WP_Post ) {
			continue;
		}
		$rows[] = implode(
			'|',
			array(
				$post->ID,
				get_post_meta( $post->ID, '_gutendocs_key', true ),
				get_post_meta( $post->ID, '_gutendocs_base_hash', true ),
				$post->post_title,
				$post->post_status,
				$post->menu_order,
				$post->post_parent,
				$post->post_name,
			)
		);
	}
	sort( $rows, SORT_STRING );
	return hash( 'sha256', implode( "\n", $rows ) );
}

function gutendocs_can_edit_managed_type( string $post_type ): ?WP_Post_Type {
	if ( ! in_array( $post_type, gutendocs_managed_post_types(), true ) ) {
		return null;
	}
	$obj = get_post_type_object( $post_type );
	return ( $obj && ! empty( $obj->cap->edit_posts ) && current_user_can( $obj->cap->edit_posts ) ) ? $obj : null;
}

function gutendocs_on_load_post_refresh(): void {
	if ( 'GET' !== strtoupper( (string) ( $_SERVER['REQUEST_METHOD'] ?? 'GET' ) ) || 'edit' !== sanitize_key( (string) ( $_GET['action'] ?? '' ) ) ) {
		return;
	}
	$pid  = (int) ( $_GET['post'] ?? 0 );
	$post = $pid > 0 ? get_post( $pid ) : null;
	if (
		! $post instanceof WP_Post ||
		'auto-draft' === $post->post_status ||
		! in_array( $post->post_type, gutendocs_managed_post_types(), true ) ||
		'' === (string) get_post_meta( $pid, '_gutendocs_key', true ) ||
		! current_user_can( 'edit_post', $pid )
	) {
		return;
	}
	$res = gutendocs_refresh_single_post_from_disk( $pid );
	if ( in_array( $res['status'] ?? '', array( 'settling', 'timeout', 'error' ), true ) ) {
		header( 'Cache-Control: no-store' );
		wp_die(
			'<p>' . esc_html( (string) ( $res['message'] ?? 'Could not load the latest Markdown file from disk.' ) ) . '</p>',
			'Unable to load latest Markdown file',
			array( 'response' => 503, 'back_link' => true )
		);
	}
}

function gutendocs_requested_edit_post_type(): string {
	return ! empty( $_GET['post_type'] ) ? sanitize_key( (string) $_GET['post_type'] ) : 'post';
}

function gutendocs_on_load_edit_reconcile(): void {
	if ( 'GET' !== strtoupper( (string) ( $_SERVER['REQUEST_METHOD'] ?? 'GET' ) ) ) {
		return;
	}
	if ( '1' === (string) ( $_SERVER['HTTP_X_GUTENDOCS_SKIP_RECONCILE'] ?? '' ) ) {
		return;
	}
	foreach ( array( 'action', 'action2' ) as $param ) {
		if ( isset( $_GET[ $param ] ) && '-1' !== (string) $_GET[ $param ] && '' !== (string) $_GET[ $param ] ) {
			return;
		}
	}
	$post_type = gutendocs_requested_edit_post_type();
	if ( null !== gutendocs_can_edit_managed_type( $post_type ) ) {
		gutendocs_reconcile_post_type_from_disk( $post_type );
	}
}

function gutendocs_render_list_diagnostics_notice(): void {
	global $pagenow;
	if ( 'edit.php' !== $pagenow ) {
		return;
	}
	$post_type   = gutendocs_requested_edit_post_type();
	$pinned      = $GLOBALS['gutendocs_request_pinned']['types'][ $post_type ] ?? null;
	$diagnostics = is_array( $pinned['diagnostics'] ?? null ) ? $pinned['diagnostics'] : array();
	if ( empty( $diagnostics ) ) {
		return;
	}
	echo '<div class="notice notice-error gutendocs-list-diagnostics-notice" data-gutendocs-diagnostics="1">';
	echo '<p><strong>Markdown validation errors on disk (fix these files to publish or edit updates):</strong></p>';
	echo '<ul style="list-style:disc;margin-left:1.5em;">';
	foreach ( $diagnostics as $d ) {
		if ( ! is_array( $d ) ) {
			continue;
		}
		$loc = (string) ( $d['relativeFile'] ?? $d['file'] ?? '' ) . ':' . (int) ( $d['line'] ?? 1 ) . ':' . (int) ( $d['column'] ?? 1 );
		$msg = (string) ( $d['message'] ?? 'Validation error.' );
		echo '<li><code>' . esc_html( $loc ) . '</code> - ' . esc_html( $msg ) . '</li>';
	}
	echo '</ul></div>';
}

function gutendocs_render_list_digest_marker( string $which ): void {
	if ( 'top' !== $which ) {
		return;
	}
	$post_type = gutendocs_requested_edit_post_type();
	if ( null === gutendocs_can_edit_managed_type( $post_type ) ) {
		return;
	}
	$digest = $GLOBALS['gutendocs_request_pinned']['list_digest'][ $post_type ]
		?? gutendocs_compute_admin_list_digest( $post_type );
	echo '<span class="gutendocs-list-digest" data-gutendocs-list-digest="' . esc_attr( $digest ) . '" hidden></span>';
}

function gutendocs_enqueue_list_sync_assets( string $hook_suffix ): void {
	if ( 'edit.php' !== $hook_suffix ) {
		return;
	}
	$post_type = gutendocs_requested_edit_post_type();
	$obj       = gutendocs_can_edit_managed_type( $post_type );
	if ( null === $obj ) {
		return;
	}
	if ( function_exists( 'gutendocs_register_admin_common_script' ) ) {
		gutendocs_register_admin_common_script();
	}
	wp_enqueue_script(
		'gutendocs-list-sync',
		gutendocs_bridge_url( 'assets/list-sync.js' ),
		array( 'gutendocs-admin-common' ),
		'2.0.0',
		true
	);
	$digest = gutendocs_compute_admin_list_digest( $post_type );
	$GLOBALS['gutendocs_request_pinned']['list_digest'][ $post_type ] = $digest;
	wp_localize_script(
		'gutendocs-list-sync',
		'gutendocsListSyncState',
		array(
			'postType'      => $post_type,
			'typeLabel'     => (string) ( $obj->labels->name ?? $post_type ),
			'initialDigest' => $digest,
			'fsSeqUrl'      => '/_gutendocs/fs-seq',
			'pollInterval'  => 1000,
		)
	);
}

function gutendocs_get_post_type_rest_route_base( string $post_type ): ?string {
	if ( function_exists( 'rest_get_route_for_post_type_items' ) ) {
		$base = rest_get_route_for_post_type_items( $post_type );
		if ( is_string( $base ) && '' !== $base ) {
			return rtrim( $base, '/' );
		}
	}
	$obj = get_post_type_object( $post_type );
	if ( ! $obj || empty( $obj->show_in_rest ) ) {
		return null;
	}
	return '/' . trim( (string) ( $obj->rest_namespace ?: 'wp/v2' ), '/' ) . '/' . trim( (string) ( $obj->rest_base ?: $post_type ), '/' );
}

function gutendocs_on_rest_dispatch_request( $dispatch_result, WP_REST_Request $request, string $route, array $handler ) {
	unset( $route, $handler );
	if ( null !== $dispatch_result || ! empty( $GLOBALS['gutendocs_in_internal_prepare'] ) || gutendocs_is_importing() ) {
		return $dispatch_result;
	}
	if ( 'GET' !== strtoupper( (string) $request->get_method() ) ) {
		return $dispatch_result;
	}
	$is_edit_context = 'edit' === $request->get_param( 'context' );

	$req_route = rtrim( (string) $request->get_route(), '/' );
	if (
		preg_match( '#^/wp/v2/media(?:/\d+)?$#', $req_route ) &&
		current_user_can( 'upload_files' ) &&
		function_exists( 'gutendocs_sync_media_library_from_disk' )
	) {
		gutendocs_sync_media_library_from_disk();
		return null;
	}

	foreach ( gutendocs_managed_post_types() as $post_type ) {
		if ( ! $is_edit_context && 'wp_block' !== $post_type ) {
			continue;
		}
		$base = gutendocs_get_post_type_rest_route_base( $post_type );
		if ( null === $base ) {
			continue;
		}
		if ( preg_match( '#^' . preg_quote( $base, '#' ) . '/(\d+)$#', $req_route, $matches ) ) {
			$pid = (int) $matches[1];
			if ( $pid > 0 && current_user_can( 'edit_post', $pid ) ) {
				$ref = gutendocs_refresh_single_post_from_disk( $pid );
				if ( in_array( $ref['status'] ?? '', array( 'settling', 'timeout', 'error' ), true ) ) {
					return new WP_Error(
						'gutendocs_refresh_unavailable',
						(string) ( $ref['message'] ?? 'Could not load file from disk.' ),
						array( 'status' => 503 )
					);
				}
				return null;
			}
		}
		if ( $req_route === $base && null !== gutendocs_can_edit_managed_type( $post_type ) ) {
			gutendocs_reconcile_post_type_from_disk( $post_type );
			return null;
		}
	}
	return $dispatch_result;
}
