<?php
/**
 * Gutendocs Bridge - Direct Hierarchical Page Ordering in WP Admin List
 */

defined( 'ABSPATH' ) || exit;

function gutendocs_register_page_ordering_hooks(): void {
	add_action( 'rest_api_init', 'gutendocs_register_page_ordering_rest_routes' );
	add_action( 'load-edit.php', 'gutendocs_on_load_edit_page_ordering', 5 );
}

function gutendocs_can_reorder_post_type( string $post_type ): bool {
	return null !== gutendocs_can_edit_managed_type( $post_type ) && is_post_type_hierarchical( $post_type );
}

function gutendocs_normalize_menu_order_request(): void {
	$orderby = isset( $_GET['orderby'] ) && is_string( $_GET['orderby'] )
		? strtolower( trim( (string) wp_unslash( $_GET['orderby'] ) ) )
		: '';
	$order   = isset( $_GET['order'] ) && is_string( $_GET['order'] )
		? strtolower( trim( (string) wp_unslash( $_GET['order'] ) ) )
		: '';
	if ( in_array( $orderby, array( 'menu_order', 'menu_order title' ), true ) && ( '' === $order || 'asc' === $order ) ) {
		unset( $_GET['orderby'], $_GET['order'], $_REQUEST['orderby'], $_REQUEST['order'] );
	}
}

function gutendocs_current_edit_post_type(): string {
	$screen = function_exists( 'get_current_screen' ) ? get_current_screen() : null;
	if ( is_object( $screen ) && ! empty( $screen->post_type ) && is_string( $screen->post_type ) ) {
		return sanitize_key( $screen->post_type );
	}
	$qv_type = function_exists( 'get_query_var' ) ? get_query_var( 'post_type' ) : '';
	if ( is_string( $qv_type ) && '' !== trim( $qv_type ) ) {
		return sanitize_key( $qv_type );
	}
	return ! empty( $_GET['post_type'] ) ? sanitize_key( (string) $_GET['post_type'] ) : 'post';
}

function gutendocs_is_order_all_requested(): bool {
	return isset( $_GET['gutendocs_order'] ) && '1' === (string) $_GET['gutendocs_order'];
}

function gutendocs_base_list_per_page( string $post_type ): int {
	$option   = 'edit_' . $post_type . '_per_page';
	$per_page = function_exists( 'get_user_option' ) ? (int) get_user_option( $option ) : 0;
	return $per_page > 0 ? $per_page : 20;
}

function gutendocs_resolve_list_per_page( string $post_type ): int {
	$option   = 'edit_' . $post_type . '_per_page';
	$per_page = gutendocs_base_list_per_page( $post_type );
	if ( gutendocs_can_apply_order_all_request() ) {
		$per_page = gutendocs_order_all_per_page( $per_page );
	}
	if ( function_exists( 'apply_filters' ) ) {
		$per_page = (int) apply_filters( $option, $per_page );
		$per_page = (int) apply_filters( 'edit_posts_per_page', $per_page, $post_type );
	}
	return max( 1, $per_page );
}

function gutendocs_order_all_pre_get_posts( $query ): void {
	if ( ! $query instanceof WP_Query || ! $query->is_main_query() ) {
		return;
	}
	$query->set( 'posts_per_page', -1 );
	$query->set( 'posts_per_archive_page', -1 );
}

function gutendocs_order_all_per_page( $per_page ): int {
	return max( 100000, (int) $per_page );
}

function gutendocs_has_active_list_filters( ?string $post_type = null ): bool {
	$has_nonzero = static function ( $val ): bool {
		if ( is_array( $val ) ) {
			return ! empty( $val );
		}
		if ( ! is_scalar( $val ) ) {
			return false;
		}
		$trimmed = trim( (string) $val );
		return '' !== $trimmed && '0' !== $trimmed;
	};

	$status = get_query_var( 'post_status' );
	if ( is_array( $status ) ? ! empty( $status ) : ( '' !== ( $s = strtolower( trim( (string) $status ) ) ) && 'all' !== $s ) ) {
		return true;
	}
	foreach ( array( 'm', 'year', 'monthnum', 'day', 'author', 'cat' ) as $num_var ) {
		if ( $has_nonzero( get_query_var( $num_var ) ) ) {
			return true;
		}
	}
	foreach ( array( 's', 'author_name', 'category_name', 'tag', 'meta_key' ) as $str_var ) {
		$val = get_query_var( $str_var );
		if ( is_scalar( $val ) && '' !== trim( (string) $val ) ) {
			return true;
		}
	}
	$tax_query = get_query_var( 'tax_query' );
	if ( is_array( $tax_query ) && ! empty( $tax_query ) ) {
		return true;
	}
	if ( null !== $post_type && '' !== $post_type && function_exists( 'get_object_taxonomies' ) ) {
		foreach ( (array) get_object_taxonomies( $post_type, 'objects' ) as $tax_obj ) {
			$qv_name = is_object( $tax_obj ) && ! empty( $tax_obj->query_var ) && is_string( $tax_obj->query_var )
				? $tax_obj->query_var
				: ( is_object( $tax_obj ) && ! empty( $tax_obj->name ) ? (string) $tax_obj->name : '' );
			if ( '' !== $qv_name && $has_nonzero( get_query_var( $qv_name ) ) ) {
				return true;
			}
		}
	}
	return false;
}

function gutendocs_is_list_paginated( string $post_type ): bool {
	global $wp_query, $per_page;

	if ( (int) get_query_var( 'paged' ) > 1 ) {
		return true;
	}
	if ( isset( $_GET['paged'] ) && (int) $_GET['paged'] > 1 ) {
		return true;
	}
	if ( is_object( $wp_query ) ) {
		if ( isset( $wp_query->max_num_pages ) && (int) $wp_query->max_num_pages > 1 ) {
			return true;
		}
		$total = max(
			isset( $wp_query->found_posts ) ? (int) $wp_query->found_posts : 0,
			isset( $wp_query->post_count ) ? (int) $wp_query->post_count : 0
		);
		$effective_per_page = ( isset( $per_page ) && (int) $per_page > 0 )
			? (int) $per_page
			: gutendocs_resolve_list_per_page( $post_type );
		if ( $total > $effective_per_page ) {
			return true;
		}
	}
	return false;
}

/**
 * Checks that the resolved edit query is the complete unfiltered hierarchy
 * sorted by menu_order ASC with no hidden siblings and no pagination.
 */
function gutendocs_is_orderable_list_view( ?string $post_type = null ): bool {
	if ( null !== $post_type && '' !== $post_type && ! gutendocs_can_reorder_post_type( $post_type ) ) {
		return false;
	}

	$resolved_type = ( null !== $post_type && '' !== $post_type ) ? $post_type : gutendocs_current_edit_post_type();

	if ( gutendocs_has_active_list_filters( $resolved_type ) ) {
		return false;
	}
	if ( gutendocs_is_list_paginated( $resolved_type ) ) {
		return false;
	}

	$orderby = get_query_var( 'orderby' );
	$order   = strtolower( trim( (string) get_query_var( 'order' ) ) );
	if ( is_array( $orderby ) && ! empty( $orderby ) ) {
		return 'menu_order' === strtolower( (string) array_key_first( $orderby ) )
			&& 'asc' === strtolower( (string) reset( $orderby ) );
	}

	$normalized = strtolower( trim( (string) $orderby ) );
	return ( 'menu_order' === $normalized || 0 === strpos( $normalized, 'menu_order ' ) )
		&& 'asc' === $order;
}

function gutendocs_needs_order_all_param( string $post_type ): bool {
	global $wp_query;

	if ( gutendocs_is_list_paginated( $post_type ) ) {
		return true;
	}

	$base_per_page = gutendocs_base_list_per_page( $post_type );
	$total_active  = 0;

	if ( function_exists( 'wp_count_posts' ) ) {
		$counts = (array) wp_count_posts( $post_type, 'readable' );
		foreach ( gutendocs_valid_document_statuses() as $status ) {
			$total_active += isset( $counts[ $status ] ) ? (int) $counts[ $status ] : 0;
		}
	} elseif ( is_object( $wp_query ) ) {
		$total_active = max(
			isset( $wp_query->found_posts ) ? (int) $wp_query->found_posts : 0,
			isset( $wp_query->post_count ) ? (int) $wp_query->post_count : 0
		);
	}

	return $total_active > $base_per_page;
}

function gutendocs_can_apply_order_all_request(): bool {
	if ( ! gutendocs_is_order_all_requested() ) {
		return false;
	}
	if ( ! empty( $_GET['orderby'] ) ) {
		return false;
	}
	if ( ! empty( $_GET['order'] ) && 'asc' !== strtolower( trim( (string) wp_unslash( $_GET['order'] ) ) ) ) {
		return false;
	}
	foreach ( array( 's', 'm', 'year', 'monthnum', 'day', 'author', 'author_name', 'cat', 'category_name', 'tag', 'meta_key' ) as $param ) {
		if ( ! empty( $_GET[ $param ] ) ) {
			return false;
		}
	}
	if ( ! empty( $_GET['post_status'] ) && 'all' !== strtolower( sanitize_key( (string) $_GET['post_status'] ) ) ) {
		return false;
	}
	if ( isset( $_GET['paged'] ) && (int) $_GET['paged'] > 1 ) {
		return false;
	}
	return true;
}

function gutendocs_on_load_edit_page_ordering(): void {
	$screen    = function_exists( 'get_current_screen' ) ? get_current_screen() : null;
	$post_type = gutendocs_current_edit_post_type();

	if ( ! gutendocs_can_reorder_post_type( $post_type ) ) {
		return;
	}

	gutendocs_normalize_menu_order_request();

	if ( gutendocs_can_apply_order_all_request() ) {
		add_action( 'pre_get_posts', 'gutendocs_order_all_pre_get_posts', 20 );
		add_filter( 'edit_' . $post_type . '_per_page', 'gutendocs_order_all_per_page', 999 );
	}

	$screen_id = ( $screen && ! empty( $screen->id ) ) ? (string) $screen->id : ( 'edit-' . $post_type );
	add_filter( 'views_' . $screen_id, 'gutendocs_filter_sort_by_order_view' );
	add_action( 'admin_enqueue_scripts', 'gutendocs_enqueue_page_ordering_assets', 20 );
}

function gutendocs_filter_sort_by_order_view( $views ) {
	if ( ! is_array( $views ) ) {
		return $views;
	}
	$post_type = gutendocs_current_edit_post_type();
	$obj       = function_exists( 'get_post_type_object' ) ? get_post_type_object( $post_type ) : null;
	$plural    = ( is_object( $obj ) && isset( $obj->labels->name ) && is_string( $obj->labels->name ) && '' !== trim( $obj->labels->name ) )
		? strtolower( trim( $obj->labels->name ) )
		: ( 'page' === $post_type ? 'pages' : strtolower( $post_type ) );
	$label     = 'Order all ' . $plural;

	$base_url = function_exists( 'admin_url' ) ? admin_url( 'edit.php' ) : 'edit.php';
	$args     = array( 'post_type' => $post_type );
	if ( gutendocs_needs_order_all_param( $post_type ) ) {
		$args['gutendocs_order'] = '1';
	}
	$url        = add_query_arg( $args, $base_url );
	$is_current = gutendocs_is_orderable_list_view( $post_type );

	$views['gutendocs_byorder'] = sprintf(
		'<a href="%s"%s data-gutendocs-sort-by-order="1">%s</a>',
		esc_url( $url ),
		$is_current ? ' class="current" aria-current="page"' : '',
		esc_html( $label )
	);
	return $views;
}

function gutendocs_enqueue_page_ordering_assets( string $hook_suffix ): void {
	if ( 'edit.php' !== $hook_suffix ) {
		return;
	}
	$post_type = gutendocs_current_edit_post_type();
	if ( ! gutendocs_is_orderable_list_view( $post_type ) ) {
		return;
	}

	wp_enqueue_style(
		'gutendocs-page-ordering',
		gutendocs_bridge_url( 'assets/page-ordering.css' ),
		array( 'dashicons' ),
		'1.0.0'
	);

	wp_enqueue_script(
		'gutendocs-page-ordering',
		gutendocs_bridge_url( 'assets/page-ordering.js' ),
		array( 'gutendocs-list-sync', 'wp-api-fetch' ),
		'1.0.0',
		true
	);

	wp_localize_script(
		'gutendocs-page-ordering',
		'gutendocsPageOrderingState',
		array(
			'postType'    => $post_type,
			'reorderPath' => '/gutendocs/v1/list/' . rawurlencode( $post_type ) . '/reorder',
			'strings'     => array(
				'moveTop'       => 'Move %s to top',
				'moveUp'        => 'Move %s up',
				'moveDown'      => 'Move %s down',
				'moveBottom'    => 'Move %s to bottom',
				'invalidTarget' => 'Cannot move %s under itself or one of its descendants.',
				'errorGeneric'  => 'Could not save the new page order.',
				'dismiss'       => 'Dismiss this notice.',
			),
		)
	);
}

function gutendocs_register_page_ordering_rest_routes(): void {
	register_rest_route(
		'gutendocs/v1',
		'/list/(?P<type>[a-z0-9_-]+)/reorder',
		array(
			'methods'             => 'POST',
			'callback'            => 'gutendocs_rest_reorder_list',
			'permission_callback' => static fn( WP_REST_Request $r ): bool => gutendocs_can_reorder_post_type( sanitize_key( (string) $r['type'] ) ),
		)
	);
}

function gutendocs_validate_positive_int( $raw ): ?int {
	if ( is_bool( $raw ) || null === $raw || '' === $raw ) {
		return null;
	}
	$validated = filter_var( $raw, FILTER_VALIDATE_INT, array( 'options' => array( 'min_range' => 1 ) ) );
	return false === $validated ? null : (int) $validated;
}

function gutendocs_rest_reorder_list( WP_REST_Request $request ) {
	$invalid   = static fn( string $msg ): WP_Error => gutendocs_sync_error( 'gutendocs_invalid_move', $msg, 422, array( 'code' => 'INVALID_MOVE' ) );
	$forbidden = static fn( string $msg ): WP_Error => gutendocs_sync_error( 'gutendocs_forbidden', $msg, 403 );

	$type = sanitize_key( (string) $request['type'] );
	if ( ! gutendocs_can_reorder_post_type( $type ) ) {
		return $forbidden( 'This post type cannot be reordered.' );
	}

	$id = gutendocs_validate_positive_int( $request->get_param( 'id' ) );
	if ( null === $id ) {
		return $invalid( 'A valid positive page id is required.' );
	}

	$position       = is_string( $request->get_param( 'position' ) ) ? trim( (string) $request->get_param( 'position' ) ) : '';
	$is_target_pos  = in_array( $position, array( 'before', 'after', 'inside' ), true );
	$is_sibling_pos = in_array( $position, array( 'top', 'up', 'down', 'bottom' ), true );
	if ( ! $is_target_pos && ! $is_sibling_pos ) {
		return $invalid( 'Invalid reorder position.' );
	}

	$raw_target = $request->get_param( 'targetId' );
	$target_id  = null;
	if ( $is_target_pos ) {
		$target_id = gutendocs_validate_positive_int( $raw_target );
		if ( null === $target_id ) {
			return $invalid( 'A valid positive targetId is required.' );
		}
	} elseif ( null !== $raw_target && '' !== $raw_target ) {
		return $invalid( 'targetId must be null for sibling moves.' );
	}

	$raw_digest = $request->get_param( 'baseDigest' );
	if ( ! is_string( $raw_digest ) || '' === trim( $raw_digest ) ) {
		return $invalid( 'baseDigest is required.' );
	}
	$base_digest = trim( $raw_digest );

	// Fetch active posts once and reuse for digest, key/hash lookup, cycle checks, and sibling permissions.
	$active_posts   = get_posts(
		array(
			'post_type'              => $type,
			'post_status'            => gutendocs_valid_document_statuses(),
			'posts_per_page'         => -1,
			'orderby'                => 'ID',
			'order'                  => 'ASC',
			'update_post_term_cache' => false,
			'suppress_filters'       => true,
		)
	);
	$current_digest = gutendocs_compute_admin_list_digest( $type, $active_posts );
	if ( ! hash_equals( $current_digest, $base_digest ) ) {
		return gutendocs_sync_error(
			'gutendocs_stale_list',
			'The page list changed on disk. Refreshing to the latest state.',
			409,
			array( 'code' => 'STALE_LIST', 'currentDigest' => $current_digest )
		);
	}

	$posts_by_id = array();
	$key_to_id   = array();
	$known       = array();
	foreach ( $active_posts as $post ) {
		if ( ! $post instanceof WP_Post || 'gutendocs_retired' === $post->post_status ) {
			continue;
		}
		$pid                 = (int) $post->ID;
		$posts_by_id[ $pid ] = $post;
		$doc_key             = (string) get_post_meta( $pid, '_gutendocs_key', true );
		if ( '' !== $doc_key ) {
			$key_to_id[ $doc_key ] = $pid;
			$known[ $doc_key ]     = (string) get_post_meta( $pid, '_gutendocs_base_hash', true );
		}
	}
	$id_to_key = array_flip( $key_to_id );

	$resolve_post = static function ( int $pid, string $wrong_type_msg, string $missing_msg ) use ( $id_to_key, $posts_by_id, $type, $invalid ) {
		if ( isset( $id_to_key[ $pid ], $posts_by_id[ $pid ] ) ) {
			return $posts_by_id[ $pid ];
		}
		$raw = get_post( $pid );
		return $raw instanceof WP_Post && $raw->post_type !== $type
			? $invalid( $wrong_type_msg )
			: gutendocs_sync_error( 'gutendocs_document_missing', $missing_msg, 409, array( 'code' => 'DOCUMENT_MISSING' ) );
	};

	$mover_post = $resolve_post( $id, 'Page does not belong to this post type.', 'The moved page no longer exists in this list.' );
	if ( $mover_post instanceof WP_Error ) {
		return $mover_post;
	}

	$mover_key      = (string) $id_to_key[ $id ];
	$target_key     = null;
	$dest_parent_id = (int) $mover_post->post_parent;

	if ( $is_target_pos ) {
		$target_post = $resolve_post( $target_id, 'Target page does not belong to this post type.', 'The target page no longer exists in this list.' );
		if ( $target_post instanceof WP_Error ) {
			return $target_post;
		}
		if ( $id === $target_id ) {
			return $invalid( 'Cannot move a page relative to itself.' );
		}
		$target_key     = (string) $id_to_key[ $target_id ];
		$dest_parent_id = ( 'inside' === $position ) ? $target_id : (int) $target_post->post_parent;
		if ( gutendocs_would_create_parent_cycle( $id, $dest_parent_id, $posts_by_id ) ) {
			return gutendocs_sync_error(
				'gutendocs_circular_move',
				'Cannot move a page under itself or one of its descendants.',
				422,
				array( 'code' => 'CYCLE' )
			);
		}
		if ( 'inside' === $position || $dest_parent_id !== (int) $mover_post->post_parent ) {
			return $invalid( 'Page hierarchy is defined by folder structure. Move the Markdown file to change its parent.' );
		}
	}

	if ( ! current_user_can( 'edit_post', $id ) ) {
		return $forbidden( 'You do not have permission to edit this page.' );
	}
	if ( null !== $target_id && ! current_user_can( 'edit_post', $target_id ) ) {
		return $forbidden( 'You do not have permission to reorder relative to the target page.' );
	}
	foreach ( $posts_by_id as $sib_id => $sib_post ) {
		if ( isset( $id_to_key[ $sib_id ] ) && (int) $sib_post->post_parent === $dest_parent_id && ! current_user_can( 'edit_post', (int) $sib_id ) ) {
			return $forbidden( 'You do not have permission to reorder all pages in this destination group.' );
		}
	}

	$reply = gutendocs_ipc_request(
		'reorder',
		$mover_key,
		$known[ $mover_key ],
		array( 'type' => $type, 'position' => $position, 'targetKey' => $target_key, 'known' => $known ),
		15000
	);

	if ( 'ok' === ( $reply['status'] ?? '' ) ) {
		if ( is_array( $reply['changedDocuments'] ?? null ) ) {
			foreach ( $reply['changedDocuments'] as $doc ) {
				if ( ! is_array( $doc ) ) {
					continue;
				}
				$upsert = gutendocs_upsert_projected_document( $doc, $key_to_id );
				if ( empty( $upsert['ok'] ) ) {
					return gutendocs_sync_error(
						'gutendocs_reconcile_failed',
						(string) ( $upsert['error'] ?? 'Order saved on disk, but failed to update WordPress list.' ),
						500
					);
				}
			}
		} else {
			$reconcile = gutendocs_reconcile_post_type_from_disk( $type, true );
			if ( 'ok' !== ( $reconcile['status'] ?? '' ) ) {
				return gutendocs_ipc_reply_to_wp_error(
					$reconcile,
					$mover_key,
					$known[ $mover_key ],
					'gutendocs_reconcile_failed',
					'Order saved on disk, but failed to refresh WordPress list.'
				);
			}
		}
		return new WP_REST_Response(
			array(
				'status'      => 'ok',
				'digest'      => gutendocs_compute_admin_list_digest( $type ),
				'changedKeys' => array_values( (array) ( $reply['changedKeys'] ?? array() ) ),
			),
			200
		);
	}

	// Never replay; reconcile SQLite from disk so uncertain or rejected outcomes match disk state.
	gutendocs_reconcile_post_type_from_disk( $type, true );
	return gutendocs_ipc_reply_to_wp_error(
		$reply,
		$mover_key,
		$known[ $mover_key ],
		'gutendocs_reorder_failed',
		'Could not save the new page order.'
	);
}
