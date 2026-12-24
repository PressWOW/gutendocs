<?php
/**
 * Gutendocs Bridge - Live Disk Refresh, List Reconciliation, Tombstoning, and Autosave Isolation
 *
 * License: GPL-2.0-or-later
 */

defined( 'ABSPATH' ) || exit;

/**
 * Register edit-mode-only reconciliation, first-open refresh, list polling, and autosave isolation hooks.
 * Invoked exclusively from `gutendocs_register_sync_hooks()` in edit mode.
 */
function gutendocs_register_reconcile_hooks(): void {
	add_action( 'init', 'gutendocs_register_retired_post_status', 98 );
	add_action( 'load-post.php', 'gutendocs_on_load_post_refresh', 1 );
	add_action( 'load-edit.php', 'gutendocs_on_load_edit_reconcile', 1 );
	add_action( 'admin_notices', 'gutendocs_render_reconcile_admin_notices' );
	add_action( 'admin_enqueue_scripts', 'gutendocs_enqueue_list_sync_assets' );
	add_action( 'rest_api_init', 'gutendocs_register_reconcile_rest_routes' );
	add_filter( 'rest_dispatch_request', 'gutendocs_on_rest_dispatch_request', 10, 4 );
	add_filter( 'rest_post_dispatch', 'gutendocs_add_nostore_header_for_managed_rest', 20, 3 );
}

/**
 * Register an internal non-public, non-list post status used to quarantine tombstoned WP IDs
 * when their backing Markdown file is confirmed deleted or externally moved.
 */
function gutendocs_register_retired_post_status(): void {
	register_post_status(
		'gutendocs_retired',
		array(
			'label'                     => 'Removed from disk',
			'public'                    => false,
			'internal'                  => true,
			'private'                   => false,
			'protected'                 => false,
			'exclude_from_search'       => true,
			'show_in_admin_all_list'    => false,
			'show_in_admin_status_list' => false,
		)
	);
}

/**
 * Return true when a post ID has been permanently tombstoned/quarantined for this session.
 */
function gutendocs_is_post_tombstoned( int $post_id ): bool {
	if ( $post_id <= 0 ) {
		return false;
	}
	if ( get_post_meta( $post_id, '_gutendocs_deleted', true ) ) {
		return true;
	}
	$post = get_post( $post_id );
	return $post instanceof WP_Post && 'gutendocs_retired' === $post->post_status;
}

/**
 * Quarantine a confirmed-missing or externally-moved managed post without deleting it or
 * firing write-through delete hooks. Preserves WP ID, key, generation, hash, and last_confirmed,
 * frees the slug, and removes the row from admin lists and public queries.
 */
function gutendocs_quarantine_post( int $post_id, string $reason = 'deleted' ): void {
	$post = get_post( $post_id );
	if ( ! $post instanceof WP_Post ) {
		return;
	}

	$prev_importing                 = ! empty( $GLOBALS['gutendocs_importing'] );
	$GLOBALS['gutendocs_importing'] = true;
	kses_remove_filters();

	try {
		update_post_meta( $post_id, '_gutendocs_deleted', '1' );
		update_post_meta( $post_id, '_gutendocs_retired_reason', $reason );

		$quarantined_slug = 'gutendocs-retired-' . $post_id;
		if ( 'gutendocs_retired' !== $post->post_status || $quarantined_slug !== $post->post_name ) {
			wp_update_post(
				wp_slash(
					array(
						'ID'          => $post_id,
						'post_status' => 'gutendocs_retired',
						'post_name'   => $quarantined_slug,
					)
				)
			);
		}
	} finally {
		kses_init_filters();
		$GLOBALS['gutendocs_importing'] = $prev_importing;
	}
}

/**
 * Return the active (non-tombstoned, non-retired) `_gutendocs_key => post_id` map from SQLite.
 *
 * @param string|null $post_type Optional post type filter.
 * @return array<string, int>
 */
function gutendocs_active_key_to_id_map( ?string $post_type = null ): array {
	$types = null !== $post_type ? array( $post_type ) : gutendocs_managed_post_types();
	$posts = get_posts(
		array(
			'post_type'      => $types,
			'post_status'    => array( 'publish', 'draft', 'pending', 'future', 'private' ),
			'posts_per_page' => -1,
			'meta_key'       => '_gutendocs_key',
			'orderby'        => 'ID',
			'order'          => 'ASC',
			'suppress_filters' => true,
		)
	);

	$map = array();
	foreach ( $posts as $p ) {
		if ( ! $p instanceof WP_Post ) {
			continue;
		}
		if ( get_post_meta( $p->ID, '_gutendocs_deleted', true ) ) {
			continue;
		}
		$k = (string) get_post_meta( $p->ID, '_gutendocs_key', true );
		if ( '' !== $k ) {
			$map[ $k ] = (int) $p->ID;
		}
	}
	return $map;
}

/**
 * Shared guarded upsert used by first-open refresh, admin list reconcile, and reload.
 * Never reruns bootstrap or switches users; validates before mutating; preserves importing & KSES
 * state in finally; allocates fresh WP IDs on new/recreated generations; rolls back on error.
 *
 * @param array<string, mixed> $doc            Projected document snapshot from Node.
 * @param array<string, int>   $key_to_id_map  Live active key => WP ID map (updated in place).
 * @param array<string, mixed> $options        Optional `target_post_id` (int) and `force` (bool).
 * @return array<string, mixed>
 */
function gutendocs_upsert_projected_document(
	array $doc,
	array &$key_to_id_map,
	array $options = array()
): array {
	$key        = isset( $doc['key'] ) && is_string( $doc['key'] ) ? trim( $doc['key'] ) : '';
	$wp_type    = isset( $doc['wpType'] ) && is_string( $doc['wpType'] ) ? trim( $doc['wpType'] ) : '';
	$metadata   = isset( $doc['metadata'] ) && is_array( $doc['metadata'] ) ? $doc['metadata'] : array();
	$post_title = isset( $metadata['title'] ) && is_string( $metadata['title'] ) ? $metadata['title'] : '';
	$base_hash  = isset( $doc['baseHash'] ) && is_string( $doc['baseHash'] ) ? $doc['baseHash'] : '';
	$source_gen = isset( $doc['sourceGeneration'] ) && is_string( $doc['sourceGeneration'] ) ? $doc['sourceGeneration'] : '';
	$proj_hash  = isset( $doc['projectionHash'] ) && is_string( $doc['projectionHash'] ) ? $doc['projectionHash'] : '';
	$revision   = isset( $doc['revision'] ) ? (int) $doc['revision'] : 0;

	if ( '' === $key || '' === $wp_type || '' === trim( $post_title ) || '' === $base_hash ) {
		return array(
			'ok'    => false,
			'error' => 'Invalid document projection payload from Node.',
		);
	}
	if ( ! in_array( $wp_type, gutendocs_managed_post_types(), true ) ) {
		return array(
			'ok'    => false,
			'error' => sprintf( 'Unmanaged post type "%s".', $wp_type ),
		);
	}

	$slug         = isset( $doc['slug'] ) && is_string( $doc['slug'] ) && '' !== $doc['slug']
		? sanitize_title( $doc['slug'] )
		: sanitize_title( $post_title );
	$post_status  = isset( $metadata['status'] ) && 'draft' === $metadata['status'] ? 'draft' : 'publish';
	$menu_order   = isset( $metadata['order'] ) ? (int) $metadata['order'] : 0;
	$post_content = isset( $doc['postContent'] ) ? (string) $doc['postContent'] : '';
	$parent_key   = isset( $doc['parentKey'] ) && is_string( $doc['parentKey'] ) && '' !== $doc['parentKey']
		? $doc['parentKey']
		: null;
	$hierarchical = ! empty( $doc['hierarchical'] ) || is_post_type_hierarchical( $wp_type );

	$post_parent = 0;
	if ( $hierarchical && null !== $parent_key && isset( $key_to_id_map[ $parent_key ] ) ) {
		$post_parent = (int) $key_to_id_map[ $parent_key ];
	}

	$target_id = isset( $options['target_post_id'] ) ? (int) $options['target_post_id'] : 0;
	$post_id   = 0;

	if ( $target_id > 0 && ! gutendocs_is_post_tombstoned( $target_id ) ) {
		$existing_gen = (string) get_post_meta( $target_id, '_gutendocs_source_generation', true );
		if ( '' === $existing_gen || '' === $source_gen || $existing_gen === $source_gen ) {
			$post_id = $target_id;
		}
	}

	if ( 0 === $post_id && isset( $key_to_id_map[ $key ] ) ) {
		$candidate_id = (int) $key_to_id_map[ $key ];
		if ( $candidate_id > 0 && ! gutendocs_is_post_tombstoned( $candidate_id ) ) {
			$existing_gen = (string) get_post_meta( $candidate_id, '_gutendocs_source_generation', true );
			if ( '' !== $existing_gen && '' !== $source_gen && $existing_gen !== $source_gen ) {
				// Previous generation at this path was retired/replaced: quarantine old WP ID and allocate a new one.
				gutendocs_quarantine_post( $candidate_id, 'replaced' );
				unset( $key_to_id_map[ $key ] );
			} else {
				$post_id = $candidate_id;
			}
		}
	}

	$force = ! empty( $options['force'] );
	if ( $post_id > 0 && ! $force ) {
		$existing_post = get_post( $post_id );
		$stored_proj   = (string) get_post_meta( $post_id, '_gutendocs_projection_hash', true );
		$stored_gen    = (string) get_post_meta( $post_id, '_gutendocs_source_generation', true );
		$stored_rev    = (int) get_post_meta( $post_id, '_gutendocs_revision', true );
		$stored_hash   = (string) get_post_meta( $post_id, '_gutendocs_base_hash', true );

		// Drop out-of-order stale projection replies for the same generation
		if (
			'' !== $source_gen &&
			$stored_gen === $source_gen &&
			$revision > 0 &&
			$stored_rev > $revision
		) {
			return array(
				'ok'         => true,
				'post_id'    => $post_id,
				'created'    => false,
				'updated'    => false,
				'skipped'    => true,
				'projection' => null,
			);
		}

		// Skip unchanged SQLite writes
		if (
			$existing_post instanceof WP_Post &&
			'' !== $proj_hash &&
			$stored_proj === $proj_hash &&
			$stored_gen === $source_gen &&
			$stored_hash === $base_hash &&
			(int) $existing_post->post_parent === $post_parent &&
			$existing_post->post_name === $slug &&
			$existing_post->post_status === $post_status &&
			(int) $existing_post->menu_order === $menu_order
		) {
			$key_to_id_map[ $key ] = $post_id;
			return array(
				'ok'         => true,
				'post_id'    => $post_id,
				'created'    => false,
				'updated'    => false,
				'skipped'    => true,
				'projection' => null,
			);
		}
	}

	$prev_importing                 = ! empty( $GLOBALS['gutendocs_importing'] );
	$GLOBALS['gutendocs_importing'] = true;
	kses_remove_filters();

	$created = ( 0 === $post_id );

	try {
		if ( $created ) {
			$author_id = get_current_user_id();
			if ( $author_id <= 0 ) {
				$admins    = get_users(
					array(
						'role'    => 'administrator',
						'number'  => 1,
						'orderby' => 'ID',
						'order'   => 'ASC',
					)
				);
				$author_id = ! empty( $admins ) ? (int) $admins[0]->ID : 1;
			}
			// Let WordPress allocate a fresh live auto-increment ID (avoiding auto-draft/attachment collisions).
			$result = wp_insert_post(
				wp_slash(
					array(
						'post_type'    => $wp_type,
						'post_title'   => $post_title,
						'post_name'    => $slug,
						'post_content' => $post_content,
						'post_status'  => $post_status,
						'menu_order'   => $menu_order,
						'post_parent'  => $post_parent,
						'post_author'  => $author_id,
					)
				),
				true
			);
		} else {
			$result = wp_update_post(
				wp_slash(
					array(
						'ID'           => $post_id,
						'post_title'   => $post_title,
						'post_name'    => $slug,
						'post_content' => $post_content,
						'post_status'  => $post_status,
						'menu_order'   => $menu_order,
						'post_parent'  => $post_parent,
					)
				),
				true
			);
		}

		if ( is_wp_error( $result ) ) {
			if ( ! $created && $post_id > 0 ) {
				$rolled = gutendocs_rollback_post( $post_id );
				if ( ! $rolled ) {
					update_option( 'gutendocs_write_locked', 1 );
				}
			}
			return array(
				'ok'    => false,
				'error' => $result->get_error_message(),
			);
		}

		$post_id = (int) $result;
		update_post_meta( $post_id, '_gutendocs_key', $key );
		update_post_meta( $post_id, '_gutendocs_base_hash', $base_hash );
		if ( '' !== $source_gen ) {
			update_post_meta( $post_id, '_gutendocs_source_generation', $source_gen );
		}
		if ( '' !== $proj_hash ) {
			update_post_meta( $post_id, '_gutendocs_projection_hash', $proj_hash );
		}
		if ( $revision > 0 ) {
			update_post_meta( $post_id, '_gutendocs_revision', $revision );
		}
		update_post_meta( $post_id, '_gutendocs_metadata', wp_json_encode( $metadata ) );

		$confirmed_post = array(
			'key'              => $key,
			'baseHash'         => $base_hash,
			'sourceGeneration' => $source_gen,
			'projectionHash'   => $proj_hash,
			'revision'         => $revision,
			'post_title'       => $post_title,
			'post_name'        => $slug,
			'post_content'     => $post_content,
			'post_status'      => $post_status,
			'menu_order'       => $menu_order,
			'post_parent'      => $post_parent,
			'metadata'         => $metadata,
		);

		$projection = null;
		if ( function_exists( 'gutendocs_apply_document_metadata_projection' ) ) {
			$projection = gutendocs_apply_document_metadata_projection( $post_id, $doc, $confirmed_post );
		} else {
			update_post_meta( $post_id, '_gutendocs_last_confirmed', wp_json_encode( $confirmed_post ) );
		}

		if ( 'pages/index' === $key ) {
			update_option( 'show_on_front', 'page' );
			update_option( 'page_on_front', $post_id );
			update_option( 'gutendocs_home_post_id', $post_id );
		}

		$key_to_id_map[ $key ] = $post_id;

		return array(
			'ok'         => true,
			'post_id'    => $post_id,
			'created'    => $created,
			'updated'    => true,
			'skipped'    => false,
			'projection' => $projection,
		);
	} finally {
		kses_init_filters();
		$GLOBALS['gutendocs_importing'] = $prev_importing;
	}
}

/**
 * Return the pinned per-request refresh state for a post ID, if already refreshed during this request.
 *
 * @return array<string, mixed>|null
 */
function gutendocs_get_pinned_post_state( int $post_id ): ?array {
	if ( isset( $GLOBALS['gutendocs_request_pinned']['posts'][ $post_id ] ) && is_array( $GLOBALS['gutendocs_request_pinned']['posts'][ $post_id ] ) ) {
		return $GLOBALS['gutendocs_request_pinned']['posts'][ $post_id ];
	}
	return null;
}

/**
 * Refresh a single managed post from disk and pin the settled outcome for the remainder of the PHP request.
 *
 * @param int  $post_id Managed post ID.
 * @param bool $force   Bypass per-request deduplication (used by explicit POST /reload).
 * @return array<string, mixed>
 */
function gutendocs_refresh_single_post_from_disk( int $post_id, bool $force = false ): array {
	if ( ! $force ) {
		$pinned = gutendocs_get_pinned_post_state( $post_id );
		if ( null !== $pinned ) {
			return $pinned;
		}
	}

	if ( ! isset( $GLOBALS['gutendocs_request_pinned'] ) || ! is_array( $GLOBALS['gutendocs_request_pinned'] ) ) {
		$GLOBALS['gutendocs_request_pinned'] = array(
			'posts' => array(),
			'types' => array(),
		);
	}

	$post = get_post( $post_id );
	if ( ! $post instanceof WP_Post || ! in_array( $post->post_type, gutendocs_managed_post_types(), true ) ) {
		$res = array( 'status' => 'unmanaged', 'post_id' => $post_id );
		$GLOBALS['gutendocs_request_pinned']['posts'][ $post_id ] = $res;
		return $res;
	}

	$key        = (string) get_post_meta( $post_id, '_gutendocs_key', true );
	$stored_gen = (string) get_post_meta( $post_id, '_gutendocs_source_generation', true );

	if ( gutendocs_is_post_tombstoned( $post_id ) ) {
		$res = array(
			'status'           => 'missing',
			'reason'           => 'retired',
			'retired'          => true,
			'exists'           => false,
			'key'              => $key,
			'sourceGeneration' => $stored_gen,
			'baseHash'         => (string) get_post_meta( $post_id, '_gutendocs_base_hash', true ),
			'projectionHash'   => (string) get_post_meta( $post_id, '_gutendocs_projection_hash', true ),
			'revision'         => (int) get_post_meta( $post_id, '_gutendocs_revision', true ),
			'diagnostics'      => array(),
			'message'          => 'File deleted or moved. Copy your edits to rescue them.',
		);
		$GLOBALS['gutendocs_request_pinned']['posts'][ $post_id ] = $res;
		return $res;
	}

	if ( '' === $key || 'auto-draft' === $post->post_status ) {
		$res = array(
			'status'  => 'untracked',
			'post_id' => $post_id,
			'key'     => '',
		);
		$GLOBALS['gutendocs_request_pinned']['posts'][ $post_id ] = $res;
		return $res;
	}

	$reply = gutendocs_ipc_request(
		'check',
		$key,
		null,
		array(
			'includeDocument'  => true,
			'includeAncestors' => true,
			'sourceGeneration' => '' !== $stored_gen ? $stored_gen : null,
		),
		12000
	);

	$status = (string) ( $reply['status'] ?? 'error' );

	if ( 'missing' === $status || ! empty( $reply['retired'] ) ) {
		gutendocs_quarantine_post( $post_id, (string) ( $reply['reason'] ?? 'deleted' ) );
		$res = array(
			'status'           => 'missing',
			'reason'           => (string) ( $reply['reason'] ?? 'deleted' ),
			'retired'          => true,
			'exists'           => false,
			'key'              => $key,
			'sourceGeneration' => $stored_gen,
			'baseHash'         => (string) get_post_meta( $post_id, '_gutendocs_base_hash', true ),
			'projectionHash'   => (string) get_post_meta( $post_id, '_gutendocs_projection_hash', true ),
			'revision'         => (int) get_post_meta( $post_id, '_gutendocs_revision', true ),
			'diagnostics'      => array(),
			'message'          => (string) ( $reply['message'] ?? 'File deleted or moved. Copy your edits to rescue them.' ),
		);
		$GLOBALS['gutendocs_request_pinned']['posts'][ $post_id ] = $res;
		return $res;
	}

	if ( 'invalid' === $status ) {
		// Retain last-valid SQLite row and pin explicit diagnostics for the editor
		$res = array(
			'status'           => 'invalid',
			'reason'           => 'invalid',
			'retired'          => false,
			'exists'           => true,
			'key'              => $key,
			'sourceGeneration' => (string) ( $reply['sourceGeneration'] ?? $stored_gen ),
			'baseHash'         => (string) get_post_meta( $post_id, '_gutendocs_base_hash', true ),
			'projectionHash'   => (string) get_post_meta( $post_id, '_gutendocs_projection_hash', true ),
			'revision'         => (int) get_post_meta( $post_id, '_gutendocs_revision', true ),
			'diagnostics'      => isset( $reply['diagnostics'] ) && is_array( $reply['diagnostics'] ) ? $reply['diagnostics'] : array(),
			'message'          => (string) ( $reply['message'] ?? 'Markdown file has validation errors. Showing last valid content.' ),
		);
		$GLOBALS['gutendocs_request_pinned']['posts'][ $post_id ] = $res;
		return $res;
	}

	if ( 'ok' !== $status || empty( $reply['document'] ) || ! is_array( $reply['document'] ) ) {
		$res = array(
			'status'      => in_array( $status, array( 'settling', 'timeout' ), true ) ? $status : 'error',
			'reason'      => $status,
			'retired'     => false,
			'exists'      => true,
			'key'         => $key,
			'diagnostics' => array(),
			'message'     => (string) ( $reply['message'] ?? 'Could not load the latest Markdown file from disk. Retry in a moment.' ),
		);
		$GLOBALS['gutendocs_request_pinned']['posts'][ $post_id ] = $res;
		return $res;
	}

	$key_to_id_map = gutendocs_active_key_to_id_map( $post->post_type );

	// Upsert any newly added/changed ancestor documents parents-first so post_parent resolves accurately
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
			'force'          => $force,
		)
	);

	if ( empty( $upsert['ok'] ) ) {
		$res = array(
			'status'      => 'error',
			'reason'      => 'upsert-failed',
			'retired'     => false,
			'exists'      => true,
			'key'         => $key,
			'diagnostics' => array(),
			'message'     => (string) ( $upsert['error'] ?? 'Failed to refresh document projection.' ),
		);
		$GLOBALS['gutendocs_request_pinned']['posts'][ $post_id ] = $res;
		return $res;
	}

	$res = array(
		'status'                   => 'ok',
		'reason'                   => 'ok',
		'retired'                  => false,
		'exists'                   => true,
		'post_id'                  => (int) $upsert['post_id'],
		'key'                      => $key,
		'sourceGeneration'         => (string) ( $reply['sourceGeneration'] ?? '' ),
		'baseHash'                 => (string) ( $reply['currentHash'] ?? '' ),
		'projectionHash'           => (string) ( $reply['projectionHash'] ?? '' ),
		'revision'                 => (int) ( $reply['revision'] ?? 0 ),
		'diagnostics'              => array(),
		'document'                 => $reply['document'],
		'projection'               => $upsert['projection'] ?? null,
		'thumbnail_digest_changed' => ! empty( $upsert['projection']['thumbnail_digest_changed'] ),
	);
	$GLOBALS['gutendocs_request_pinned']['posts'][ $post_id ] = $res;
	return $res;
}

/**
 * Reconcile a managed post type against live disk files and pin the result for this PHP request.
 *
 * @param string $post_type Managed post type (`page`, `post`, or custom type).
 * @param bool   $force     Bypass per-request deduplication.
 * @return array<string, mixed>
 */
function gutendocs_reconcile_post_type_from_disk( string $post_type, bool $force = false ): array {
	if ( ! $force && isset( $GLOBALS['gutendocs_request_pinned']['types'][ $post_type ] ) ) {
		return $GLOBALS['gutendocs_request_pinned']['types'][ $post_type ];
	}

	if ( ! isset( $GLOBALS['gutendocs_request_pinned'] ) || ! is_array( $GLOBALS['gutendocs_request_pinned'] ) ) {
		$GLOBALS['gutendocs_request_pinned'] = array(
			'posts' => array(),
			'types' => array(),
		);
	}

	if ( ! in_array( $post_type, gutendocs_managed_post_types(), true ) ) {
		$res = array( 'status' => 'unmanaged', 'postType' => $post_type );
		$GLOBALS['gutendocs_request_pinned']['types'][ $post_type ] = $res;
		return $res;
	}

	$key_to_id_map     = gutendocs_active_key_to_id_map( $post_type );
	$known             = array();
	$known_generations = array();

	foreach ( $key_to_id_map as $k => $pid ) {
		$known[ $k ]             = (string) get_post_meta( $pid, '_gutendocs_projection_hash', true );
		$known_generations[ $k ] = (string) get_post_meta( $pid, '_gutendocs_source_generation', true );
	}

	$reply = gutendocs_ipc_request(
		'reconcile',
		null,
		null,
		array(
			'type'             => $post_type,
			'known'            => $known,
			'knownGenerations' => $known_generations,
		),
		15000
	);

	$status = (string) ( $reply['status'] ?? 'error' );
	if ( 'ok' !== $status || empty( $reply['complete'] ) ) {
		// Never infer deletion from an incomplete scan, settling state, or IPC failure.
		$res = array(
			'status'      => in_array( $status, array( 'settling', 'timeout' ), true ) ? $status : 'error',
			'postType'    => $post_type,
			'imported'    => array(),
			'retired'     => array(),
			'diagnostics' => (array) get_option( 'gutendocs_list_diagnostics_' . $post_type, array() ),
			'message'     => (string) ( $reply['message'] ?? 'Could not reconcile files from disk; showing last known list.' ),
		);
		$GLOBALS['gutendocs_request_pinned']['types'][ $post_type ] = $res;
		return $res;
	}

	$present_keys = array_flip( is_array( $reply['presentKeys'] ?? null ) ? $reply['presentKeys'] : array() );
	$retired_list = is_array( $reply['retiredKeys'] ?? null ) ? $reply['retiredKeys'] : array();
	$retired_set  = array_flip( $retired_list );
	$retired_ids  = array();

	// Quarantine confirmed absent/retired keys (never touch keys present on disk, even if invalid!)
	foreach ( $key_to_id_map as $k => $pid ) {
		if ( isset( $retired_set[ $k ] ) || ! isset( $present_keys[ $k ] ) ) {
			gutendocs_quarantine_post( $pid, 'deleted' );
			$retired_ids[] = $pid;
			unset( $key_to_id_map[ $k ] );
		}
	}

	$imported = array();
	$changed  = is_array( $reply['changedDocuments'] ?? null ) ? $reply['changedDocuments'] : array();
	foreach ( $changed as $doc ) {
		if ( ! is_array( $doc ) ) {
			continue;
		}
		$up = gutendocs_upsert_projected_document( $doc, $key_to_id_map );
		if ( ! empty( $up['ok'] ) && ! empty( $up['created'] ) ) {
			$imported[] = array(
				'id'    => (int) $up['post_id'],
				'key'   => (string) ( $doc['key'] ?? '' ),
				'title' => (string) ( $doc['metadata']['title'] ?? ( $doc['slug'] ?? '' ) ),
			);
		}
	}

	$diagnostics = is_array( $reply['diagnostics'] ?? null ) ? $reply['diagnostics'] : array();
	update_option( 'gutendocs_list_diagnostics_' . $post_type, $diagnostics, false );

	$res = array(
		'status'      => 'ok',
		'postType'    => $post_type,
		'imported'    => $imported,
		'retired'     => $retired_ids,
		'diagnostics' => $diagnostics,
		'message'     => null,
	);
	$GLOBALS['gutendocs_request_pinned']['types'][ $post_type ] = $res;
	return $res;
}

/**
 * Compute a stable digest representing the current active admin list state for a managed post type.
 */
function gutendocs_compute_admin_list_digest( string $post_type ): string {
	$posts = get_posts(
		array(
			'post_type'        => $post_type,
			'post_status'      => array( 'publish', 'draft', 'pending', 'future', 'private' ),
			'posts_per_page'   => -1,
			'orderby'          => 'ID',
			'order'            => 'ASC',
			'suppress_filters' => true,
		)
	);

	$rows = array();
	foreach ( $posts as $p ) {
		if ( ! $p instanceof WP_Post || get_post_meta( $p->ID, '_gutendocs_deleted', true ) ) {
			continue;
		}
		$rows[] = implode(
			'|',
			array(
				(string) $p->ID,
				(string) get_post_meta( $p->ID, '_gutendocs_key', true ),
				(string) get_post_meta( $p->ID, '_gutendocs_source_generation', true ),
				(string) get_post_meta( $p->ID, '_gutendocs_projection_hash', true ),
				(string) $p->post_title,
				(string) $p->post_status,
				(string) $p->menu_order,
				(string) $p->post_parent,
				(string) $p->post_name,
			)
		);
	}
	sort( $rows, SORT_STRING );
	return hash( 'sha256', implode( "\n", $rows ) );
}

/**
 * Hook: `load-post.php` priority 1.
 * Refreshes an existing managed post from disk BEFORE `post.php` loads `$post` into globals/editor.
 */
function gutendocs_on_load_post_refresh(): void {
	if ( 'GET' !== strtoupper( (string) ( $_SERVER['REQUEST_METHOD'] ?? 'GET' ) ) ) {
		return;
	}
	$action = isset( $_GET['action'] ) ? sanitize_key( (string) $_GET['action'] ) : '';
	if ( 'edit' !== $action ) {
		return;
	}
	$post_id = isset( $_GET['post'] ) ? (int) $_GET['post'] : 0;
	if ( $post_id <= 0 ) {
		return;
	}
	$post = get_post( $post_id );
	if ( ! $post instanceof WP_Post || 'auto-draft' === $post->post_status ) {
		return;
	}
	if ( ! in_array( $post->post_type, gutendocs_managed_post_types(), true ) ) {
		return;
	}
	$key = (string) get_post_meta( $post_id, '_gutendocs_key', true );
	if ( '' === $key ) {
		return;
	}
	if ( ! current_user_can( 'edit_post', $post_id ) ) {
		return;
	}

	$result = gutendocs_refresh_single_post_from_disk( $post_id );

	// A transient transport/settling failure MUST NOT expose a stale editable first view.
	if ( in_array( $result['status'] ?? '', array( 'settling', 'timeout', 'error' ), true ) ) {
		$retry_url = esc_url( admin_url( 'post.php?post=' . $post_id . '&action=edit' ) );
		$list_url  = esc_url( admin_url( 'edit.php?post_type=' . rawurlencode( $post->post_type ) ) );
		$message   = esc_html(
			(string) ( $result['message'] ?? 'Could not load the latest Markdown file from disk.' )
		);
		header( 'Cache-Control: no-store' );
		wp_die(
			'<p>' . $message . '</p><p><a class="button button-primary" href="' . $retry_url . '">Retry loading from disk</a> <a class="button" href="' . $list_url . '">Back to list</a></p>',
			'Unable to load latest Markdown file',
			array(
				'response'  => 503,
				'back_link' => false,
			)
		);
	}
}

/**
 * Hook: `load-edit.php` priority 1.
 * Reconciles managed admin list screens against live Markdown files BEFORE WP runs its list query.
 */
function gutendocs_on_load_edit_reconcile(): void {
	if ( 'GET' !== strtoupper( (string) ( $_SERVER['REQUEST_METHOD'] ?? 'GET' ) ) ) {
		return;
	}
	// Do not interfere with bulk/single action handlers (e.g. trash/untrash/delete requests)
	if (
		( isset( $_GET['action'] ) && '-1' !== (string) $_GET['action'] && '' !== (string) $_GET['action'] ) ||
		( isset( $_GET['action2'] ) && '-1' !== (string) $_GET['action2'] && '' !== (string) $_GET['action2'] )
	) {
		return;
	}

	$post_type = isset( $_GET['post_type'] ) && '' !== (string) $_GET['post_type']
		? sanitize_key( (string) $_GET['post_type'] )
		: 'post';
	if ( ! in_array( $post_type, gutendocs_managed_post_types(), true ) ) {
		return;
	}

	$type_obj = get_post_type_object( $post_type );
	if ( ! $type_obj || empty( $type_obj->cap->edit_posts ) || ! current_user_can( $type_obj->cap->edit_posts ) ) {
		return;
	}

	gutendocs_reconcile_post_type_from_disk( $post_type );
}

/**
 * Render escaped per-path diagnostics and newly-imported valid file notices on admin list screens.
 */
function gutendocs_render_reconcile_admin_notices(): void {
	if ( ! function_exists( 'get_current_screen' ) ) {
		return;
	}
	$screen = get_current_screen();
	if ( ! $screen || 'edit' !== $screen->base ) {
		return;
	}
	$post_type = (string) ( $screen->post_type ?: 'post' );
	if ( ! in_array( $post_type, gutendocs_managed_post_types(), true ) ) {
		return;
	}

	$pinned = $GLOBALS['gutendocs_request_pinned']['types'][ $post_type ] ?? null;
	if ( ! is_array( $pinned ) ) {
		return;
	}

	// 1. Newly imported valid files notice
	if ( ! empty( $pinned['imported'] ) && is_array( $pinned['imported'] ) ) {
		$count  = count( $pinned['imported'] );
		$titles = array();
		foreach ( array_slice( $pinned['imported'], 0, 5 ) as $item ) {
			$titles[] = (string) ( $item['title'] ?? $item['key'] ?? '' );
		}
		$suffix = $count > 5 ? sprintf( ' (+%d more)', $count - 5 ) : '';
		echo '<div class="notice notice-success is-dismissible gutendocs-list-imported-notice"><p>';
		echo esc_html(
			sprintf(
				'Imported %d new Markdown %s from disk: %s%s.',
				$count,
				1 === $count ? 'document' : 'documents',
				implode( ', ', $titles ),
				$suffix
			)
		);
		echo '</p></div>';
	}

	// 2. Transient reconcile error/settling warning
	if ( in_array( $pinned['status'] ?? '', array( 'settling', 'timeout', 'error' ), true ) && ! empty( $pinned['message'] ) ) {
		echo '<div class="notice notice-warning gutendocs-list-reconcile-warning"><p>';
		echo esc_html( (string) $pinned['message'] );
		echo '</p></div>';
	}

	// 3. Persistent per-path validation diagnostics (rendered on EVERY load until fixed on disk)
	$diagnostics = isset( $pinned['diagnostics'] ) && is_array( $pinned['diagnostics'] ) ? $pinned['diagnostics'] : array();
	if ( ! empty( $diagnostics ) ) {
		echo '<div class="notice notice-error gutendocs-list-diagnostics-notice" data-gutendocs-diagnostics="1">';
		echo '<p><strong>' . esc_html( 'Markdown validation errors on disk (fix these files to publish or edit updates):' ) . '</strong></p>';
		echo '<ul style="list-style: disc; margin-left: 1.5em;">';
		foreach ( $diagnostics as $diag ) {
			if ( ! is_array( $diag ) ) {
				continue;
			}
			$file = (string) ( $diag['relativeFile'] ?? $diag['file'] ?? '' );
			$line = isset( $diag['line'] ) ? (int) $diag['line'] : 1;
			$col  = isset( $diag['column'] ) ? (int) $diag['column'] : 1;
			$msg  = (string) ( $diag['message'] ?? 'Validation error.' );
			echo '<li><code>' . esc_html( sprintf( '%s:%d:%d', $file, $line, $col ) ) . '</code> - ' . esc_html( $msg ) . '</li>';
		}
		echo '</ul></div>';
	}
}

/**
 * Enqueue `assets/list-sync.js` on managed `edit.php` list screens to poll for disk changes
 * without interrupting bulk or quick edits.
 */
function gutendocs_enqueue_list_sync_assets( string $hook_suffix ): void {
	if ( 'edit.php' !== $hook_suffix ) {
		return;
	}
	$post_type = isset( $_GET['post_type'] ) && '' !== (string) $_GET['post_type']
		? sanitize_key( (string) $_GET['post_type'] )
		: 'post';
	if ( ! in_array( $post_type, gutendocs_managed_post_types(), true ) ) {
		return;
	}
	$type_obj = get_post_type_object( $post_type );
	if ( ! $type_obj || empty( $type_obj->cap->edit_posts ) || ! current_user_can( $type_obj->cap->edit_posts ) ) {
		return;
	}

	wp_enqueue_script(
		'gutendocs-list-sync',
		gutendocs_bridge_url( 'assets/list-sync.js' ),
		array( 'wp-api-fetch' ),
		'1.0.0',
		true
	);

	$pinned      = $GLOBALS['gutendocs_request_pinned']['types'][ $post_type ] ?? array();
	$diagnostics = isset( $pinned['diagnostics'] ) && is_array( $pinned['diagnostics'] )
		? $pinned['diagnostics']
		: (array) get_option( 'gutendocs_list_diagnostics_' . $post_type, array() );

	wp_localize_script(
		'gutendocs-list-sync',
		'gutendocsListSyncState',
		array(
			'postType'           => $post_type,
			'typeLabel'          => (string) ( $type_obj->labels->name ?? $post_type ),
			'initialDigest'      => gutendocs_compute_admin_list_digest( $post_type ),
			'initialDiagnostics' => array_values( $diagnostics ),
			'pollInterval'       => 3000,
		)
	);
}

/**
 * Register edit-only REST endpoint `GET /gutendocs/v1/list/{type}` for open admin list polling.
 */
function gutendocs_register_reconcile_rest_routes(): void {
	register_rest_route(
		'gutendocs/v1',
		'/list/(?P<type>[a-z0-9_-]+)',
		array(
			'methods'             => 'GET',
			'callback'            => 'gutendocs_rest_reconcile_list',
			'permission_callback' => static function ( WP_REST_Request $request ): bool {
				$post_type = sanitize_key( (string) $request['type'] );
				if ( ! in_array( $post_type, gutendocs_managed_post_types(), true ) ) {
					return false;
				}
				$type_obj = get_post_type_object( $post_type );
				return (bool) ( $type_obj && ! empty( $type_obj->cap->edit_posts ) && current_user_can( $type_obj->cap->edit_posts ) );
			},
		)
	);
}

/**
 * REST handler: GET /gutendocs/v1/list/{type}
 */
function gutendocs_rest_reconcile_list( WP_REST_Request $request ): WP_REST_Response {
	$post_type = sanitize_key( (string) $request['type'] );
	$result    = gutendocs_reconcile_post_type_from_disk( $post_type, true );
	$digest    = gutendocs_compute_admin_list_digest( $post_type );

	$response = new WP_REST_Response(
		array(
			'status'      => (string) ( $result['status'] ?? 'error' ),
			'postType'    => $post_type,
			'digest'      => $digest,
			'imported'    => array_values( (array) ( $result['imported'] ?? array() ) ),
			'retired'     => array_values( (array) ( $result['retired'] ?? array() ) ),
			'diagnostics' => array_values( (array) ( $result['diagnostics'] ?? array() ) ),
			'message'     => $result['message'] ?? null,
		),
		200
	);
	$response->header( 'Cache-Control', 'no-store' );
	return $response;
}

/**
 * Resolve exact REST base route for a managed post type (e.g. `/wp/v2/pages`, `/wp/v2/posts`, `/wp/v2/guide`).
 */
function gutendocs_get_post_type_rest_route_base( string $post_type ): ?string {
	if ( function_exists( 'rest_get_route_for_post_type_items' ) ) {
		$base = rest_get_route_for_post_type_items( $post_type );
		if ( is_string( $base ) && '' !== $base ) {
			return rtrim( $base, '/' );
		}
	}
	$type_obj = get_post_type_object( $post_type );
	if ( ! $type_obj || empty( $type_obj->show_in_rest ) ) {
		return null;
	}
	$ns   = ! empty( $type_obj->rest_namespace ) ? trim( (string) $type_obj->rest_namespace, '/' ) : 'wp/v2';
	$rest = ! empty( $type_obj->rest_base ) ? trim( (string) $type_obj->rest_base, '/' ) : $post_type;
	return '/' . $ns . '/' . $rest;
}

/**
 * Hook: `rest_dispatch_request` (4 args, runs AFTER WordPress core permission checks).
 * 1. Enforces revision-only autosaves on managed `POST /autosaves` (both drafts and published posts)
 *    so WP never overwrites same-author draft parents and Gutenberg never clears local edits.
 * 2. Refreshes/reconciles exact managed `GET context=edit` item & collection routes BEFORE controller queries.
 *
 * @param mixed           $dispatch_result Existing dispatch result (preserved if non-null).
 * @param WP_REST_Request $request         REST request.
 * @param string          $route           Matched route regex.
 * @param array           $handler         Matched route handler.
 * @return mixed
 */
function gutendocs_on_rest_dispatch_request( $dispatch_result, WP_REST_Request $request, string $route, array $handler ) {
	unset( $route, $handler );

	if ( null !== $dispatch_result ) {
		return $dispatch_result;
	}
	if ( ! empty( $GLOBALS['gutendocs_in_internal_prepare'] ) || gutendocs_is_importing() ) {
		return $dispatch_result;
	}

	$req_route = rtrim( (string) $request->get_route(), '/' );
	$method    = strtoupper( (string) $request->get_method() );

	foreach ( gutendocs_managed_post_types() as $post_type ) {
		$base = gutendocs_get_post_type_rest_route_base( $post_type );
		if ( null === $base ) {
			continue;
		}
		$quoted_base = preg_quote( $base, '#' );

		// 1. Revision-only autosave interception on managed POST /<base>/<id>/autosaves
		if ( 'POST' === $method && preg_match( '#^' . $quoted_base . '/(\d+)/autosaves$#', $req_route, $m ) ) {
			$post_id = (int) $m[1];
			return gutendocs_handle_managed_rest_autosave( $post_id, $post_type, $request );
		}

		// 2. Exact managed GET context=edit item route
		if (
			'GET' === $method &&
			'edit' === $request->get_param( 'context' ) &&
			preg_match( '#^' . $quoted_base . '/(\d+)$#', $req_route, $m )
		) {
			$post_id = (int) $m[1];
			if ( $post_id > 0 && current_user_can( 'edit_post', $post_id ) ) {
				$refresh = gutendocs_refresh_single_post_from_disk( $post_id );
				if ( in_array( $refresh['status'] ?? '', array( 'settling', 'timeout', 'error' ), true ) ) {
					return new WP_Error(
						'gutendocs_refresh_unavailable',
						(string) ( $refresh['message'] ?? 'Could not load the latest Markdown file from disk.' ),
						array( 'status' => 503 )
					);
				}
			}
			return null;
		}

		// 3. Exact managed GET context=edit collection route
		if (
			'GET' === $method &&
			'edit' === $request->get_param( 'context' ) &&
			$req_route === $base
		) {
			$type_obj = get_post_type_object( $post_type );
			if ( $type_obj && ! empty( $type_obj->cap->edit_posts ) && current_user_can( $type_obj->cap->edit_posts ) ) {
				gutendocs_reconcile_post_type_from_disk( $post_type );
			}
			return null;
		}
	}

	return $dispatch_result;
}

/**
 * Handle managed `POST /autosaves` strictly as a revision-only autosave (NEVER mutating the parent
 * draft/published row, NEVER firing write-through disk writes, NEVER advancing version tuple V).
 * Leaves `auto-draft` posts to WordPress core so `post-new.php` continues working cleanly.
 *
 * @return WP_REST_Response|WP_Error|null
 */
function gutendocs_handle_managed_rest_autosave( int $post_id, string $post_type, WP_REST_Request $request ) {
	if ( $post_id <= 0 || ! current_user_can( 'edit_post', $post_id ) ) {
		return null;
	}
	$post = get_post( $post_id );
	if ( ! $post instanceof WP_Post || $post->post_type !== $post_type ) {
		return null;
	}

	// Block autosave on tombstoned/retired posts
	if ( gutendocs_is_post_tombstoned( $post_id ) ) {
		return new WP_Error(
			'gutendocs_document_retired',
			'File deleted or moved. Copy your edits to rescue them.',
			array(
				'status'    => 409,
				'gutendocs' => array(
					'retired' => true,
					'exists'  => false,
					'key'     => (string) get_post_meta( $post_id, '_gutendocs_key', true ),
				),
			)
		);
	}

	// Allow brand-new post-new.php auto-drafts to behave natively
	if ( 'auto-draft' === $post->post_status ) {
		return null;
	}

	$GLOBALS['gutendocs_handling_autosave'] = true;
	try {
		$autosave_data = array(
			'post_ID'      => $post_id,
			'ID'           => $post_id,
			'post_type'    => $post->post_type,
			'post_title'   => $post->post_title,
			'post_content' => $post->post_content,
			'post_excerpt' => $post->post_excerpt,
		);

		$title_param = $request->get_param( 'title' );
		if ( is_string( $title_param ) ) {
			$autosave_data['post_title'] = $title_param;
		} elseif ( is_array( $title_param ) && isset( $title_param['raw'] ) && is_string( $title_param['raw'] ) ) {
			$autosave_data['post_title'] = $title_param['raw'];
		}

		$content_param = $request->get_param( 'content' );
		if ( is_string( $content_param ) ) {
			$autosave_data['post_content'] = $content_param;
		} elseif ( is_array( $content_param ) && isset( $content_param['raw'] ) && is_string( $content_param['raw'] ) ) {
			$autosave_data['post_content'] = $content_param['raw'];
		}

		$excerpt_param = $request->get_param( 'excerpt' );
		if ( is_string( $excerpt_param ) ) {
			$autosave_data['post_excerpt'] = $excerpt_param;
		} elseif ( is_array( $excerpt_param ) && isset( $excerpt_param['raw'] ) && is_string( $excerpt_param['raw'] ) ) {
			$autosave_data['post_excerpt'] = $excerpt_param['raw'];
		}

		$autosaves_controller = new WP_REST_Autosaves_Controller( $post_type );
		$autosave_id          = $autosaves_controller->create_post_autosave( $autosave_data );
		if ( is_wp_error( $autosave_id ) ) {
			return $autosave_id;
		}

		$revision = get_post( (int) $autosave_id );
		if ( ! $revision instanceof WP_Post ) {
			return new WP_Error(
				'gutendocs_autosave_failed',
				'Could not load created autosave revision.',
				array( 'status' => 500 )
			);
		}

		$prep_request = clone $request;
		$prep_request->set_param( 'context', 'edit' );
		$response = $autosaves_controller->prepare_item_for_response( $revision, $prep_request );
		if ( $response instanceof WP_REST_Response ) {
			$response->header( 'Cache-Control', 'no-store' );
		}
		return $response;
	} finally {
		unset( $GLOBALS['gutendocs_handling_autosave'] );
	}
}

/**
 * Ensure managed REST edit responses and `/gutendocs/v1/*` responses carry `Cache-Control: no-store`.
 *
 * @param WP_HTTP_Response $result  Result to send to the client.
 * @param WP_REST_Server   $server  Server instance.
 * @param WP_REST_Request  $request Request used to generate the response.
 * @return WP_HTTP_Response
 */
function gutendocs_add_nostore_header_for_managed_rest( $result, $server, WP_REST_Request $request ) {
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
