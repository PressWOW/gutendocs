<?php
/**
 * Gutendocs Bridge - WordPress Media Library Sync and Delete Protection (Edit Mode)
 */

defined( 'ABSPATH' ) || exit;

const GUTENDOCS_MEDIA_DELETE_BLOCKED_MSG = 'Cannot delete this media item because it is referenced in your project files (Markdown or gutendocs.json). Remove its references from your content or configuration instead.';

function gutendocs_register_media_library_hooks(): void {
	add_action( 'load-upload.php', 'gutendocs_on_load_upload_sync_media', 1 );
	add_action( 'wp_ajax_query-attachments', static fn() => current_user_can( 'upload_files' ) && gutendocs_sync_media_library_from_disk(), 0 );
	add_filter( 'pre_delete_attachment', 'gutendocs_on_pre_delete_attachment', 10, 3 );
	add_filter( 'media_view_strings', 'gutendocs_filter_media_view_strings', 20, 2 );
}

function gutendocs_sync_media_library_from_manifest(
	array $manifest,
	?array $key_to_id = null,
	array $missing_session_uploads = array()
): array {
	if ( ! empty( $GLOBALS['gutendocs_syncing_media'] ) ) {
		return array( 'status' => 'skipped' );
	}
	$GLOBALS['gutendocs_syncing_media'] = true;

	try {
		$items         = is_array( $manifest['items'] ?? null ) ? $manifest['items'] : array();
		$manifest_hash = is_string( $manifest['manifestHash'] ?? null ) ? $manifest['manifestHash'] : '';
		$map           = is_array( $key_to_id )
			? $key_to_id
			: ( function_exists( 'gutendocs_active_key_to_id_map' ) ? gutendocs_active_key_to_id_map() : array() );

		// Reconcile any post type with newly created disk pages before resolving attachment parents.
		if ( null === $key_to_id && function_exists( 'gutendocs_reconcile_post_type_from_disk' ) ) {
			$missing_types = array();
			foreach ( $items as $item ) {
				$pkey = is_array( $item ) && is_string( $item['parentKey'] ?? null ) ? $item['parentKey'] : '';
				if ( '' !== $pkey && ! isset( $map[ $pkey ] ) ) {
					$ct = gutendocs_content_type_by_folder( gutendocs_split_key( $pkey )['folder'] );
					if ( ! empty( $ct['type'] ) ) {
						$missing_types[ (string) $ct['type'] ] = true;
					}
				}
			}
			foreach ( array_keys( $missing_types ) as $wp_type ) {
				gutendocs_reconcile_post_type_from_disk( $wp_type );
			}
			if ( ! empty( $missing_types ) ) {
				$map = gutendocs_active_key_to_id_map();
			}
		}

		$posts = get_posts(
			array(
				'post_type'              => 'attachment',
				'post_status'            => 'any',
				'posts_per_page'         => -1,
				'meta_key'               => '_gutendocs_media_relpath',
				'orderby'                => 'ID',
				'order'                  => 'ASC',
				'update_post_term_cache' => false,
				'suppress_filters'       => true,
			)
		);

		$site_logo_id = function_exists( 'get_option' ) ? (int) get_option( 'site_logo', 0 ) : 0;
		$by_rel       = array();
		$to_prune     = array();
		foreach ( $posts as $post ) {
			if ( ! $post instanceof WP_Post ) {
				continue;
			}
			$id  = (int) $post->ID;
			$rel = gutendocs_normalize_safe_media_relpath( (string) get_post_meta( $id, '_gutendocs_media_relpath', true ) );
			if ( null === $rel ) {
				continue;
			}
			$entry = array( 'id' => $id, 'post' => $post, 'rel' => $rel, 'session' => (string) get_post_meta( $id, '_gutendocs_upload_session', true ) );
			if ( ! isset( $by_rel[ $rel ] ) ) {
				$by_rel[ $rel ] = $entry;
			} elseif ( $site_logo_id > 0 && $id === $site_logo_id ) {
				$to_prune[]     = $by_rel[ $rel ];
				$by_rel[ $rel ] = $entry;
			} else {
				$to_prune[] = $entry;
			}
		}

		$desired = array();
		foreach ( $items as $item ) {
			$rel = is_array( $item ) ? gutendocs_normalize_safe_media_relpath( (string) ( $item['relPath'] ?? '' ) ) : null;
			if ( null !== $rel ) {
				$desired[ $rel ] = $item;
			}
		}

		$session_id  = (string) ( gutendocs_bridge_config()['sessionId'] ?? '' );
		$missing_set = array_flip( array_filter( $missing_session_uploads, 'is_string' ) );
		foreach ( $by_rel as $rel => $att ) {
			if ( ! isset( $desired[ $rel ] ) && ( '' === $session_id || $att['session'] !== $session_id || isset( $missing_set[ $rel ] ) ) ) {
				$to_prune[] = $att;
			}
		}

		$tx_state  = function_exists( 'gutendocs_bootstrap_begin_sqlite_tx' ) ? gutendocs_bootstrap_begin_sqlite_tx() : array();
		$tx_commit = false;
		try {
			gutendocs_with_importing(
				static function () use ( $desired, $by_rel, $to_prune, $map ): void {
					foreach ( $desired as $rel => $item ) {
						$pkey     = is_string( $item['parentKey'] ?? null ) ? $item['parentKey'] : '';
						$parent   = ( '' !== $pkey && isset( $map[ $pkey ] ) ) ? (int) $map[ $pkey ] : 0;
						$filesize = isset( $item['filesize'] ) && is_numeric( $item['filesize'] ) ? (int) $item['filesize'] : 0;

						if ( ! isset( $by_rel[ $rel ] ) ) {
							gutendocs_ensure_media_attachment(
								$rel,
								$parent,
								array( 'skip_lookup' => true ) + ( $filesize > 0 ? array( 'filesize' => $filesize ) : array() )
							);
							continue;
						}

						$att    = $by_rel[ $rel ];
						$att_id = (int) $att['id'];
						$mime   = gutendocs_detect_media_mime_type( $rel );
						$upd    = array();
						if ( (int) $att['post']->post_parent !== $parent ) {
							$upd['post_parent'] = $parent;
						}
						if ( '' !== $mime && (string) $att['post']->post_mime_type !== $mime ) {
							$upd['post_mime_type'] = $mime;
						}
						if ( ! empty( $upd ) ) {
							wp_update_post( wp_slash( $upd + array( 'ID' => $att_id ) ) );
						}
						if ( (string) get_post_meta( $att_id, '_wp_attached_file', true ) !== $rel ) {
							update_post_meta( $att_id, '_wp_attached_file', $rel );
						}
						$cur_meta = function_exists( 'wp_get_attachment_metadata' ) ? wp_get_attachment_metadata( $att_id ) : null;
						if ( (string) ( $cur_meta['file'] ?? '' ) !== $rel || ( $filesize > 0 && (int) ( $cur_meta['filesize'] ?? 0 ) !== $filesize ) ) {
							wp_update_attachment_metadata( $att_id, gutendocs_format_attachment_metadata( $cur_meta, $rel, $filesize ) );
						}
						if ( '' !== $att['session'] ) {
							delete_post_meta( $att_id, '_gutendocs_upload_session' );
						}
						if ( isset( $GLOBALS['gutendocs_media_by_rel'] ) && is_array( $GLOBALS['gutendocs_media_by_rel'] ) ) {
							$GLOBALS['gutendocs_media_by_rel'][ $rel ] = $att_id;
						}
					}

					if ( ! empty( $to_prune ) ) {
						$block_disk_delete = static fn(): string => '';
						if ( function_exists( 'add_filter' ) ) {
							add_filter( 'wp_delete_file', $block_disk_delete, 999 );
						}
						try {
							foreach ( $to_prune as $target ) {
								$att_id = (int) $target['id'];
								wp_delete_attachment( $att_id, true );
								if ( isset( $GLOBALS['gutendocs_media_by_rel'][ $target['rel'] ] ) && $GLOBALS['gutendocs_media_by_rel'][ $target['rel'] ] === $att_id ) {
									unset( $GLOBALS['gutendocs_media_by_rel'][ $target['rel'] ] );
								}
							}
						} finally {
							if ( function_exists( 'remove_filter' ) ) {
								remove_filter( 'wp_delete_file', $block_disk_delete, 999 );
							}
						}
					}
				}
			);
			$tx_commit = true;
		} finally {
			if ( function_exists( 'gutendocs_bootstrap_end_sqlite_tx' ) && ( ! empty( $tx_state['active'] ) || ! empty( $tx_state['raw_pdo'] ) ) ) {
				gutendocs_bootstrap_end_sqlite_tx( $tx_state, $tx_commit );
			}
		}

		if ( '' !== $manifest_hash && function_exists( 'gutendocs_update_option_if_changed' ) ) {
			$token = '' !== $session_id ? ( $session_id . ':' . $manifest_hash ) : $manifest_hash;
			gutendocs_update_option_if_changed( 'gutendocs_media_manifest_hash', $token, false );
		}

		return array( 'status' => 'ok', 'manifestHash' => $manifest_hash );
	} finally {
		$GLOBALS['gutendocs_syncing_media'] = false;
	}
}

function gutendocs_sync_media_library_from_disk( bool $force = false ): array {
	if ( ! $force && isset( $GLOBALS['gutendocs_request_pinned']['media_sync'] ) ) {
		return $GLOBALS['gutendocs_request_pinned']['media_sync'];
	}
	if ( ! empty( $GLOBALS['gutendocs_syncing_media'] ) ) {
		return array( 'status' => 'skipped' );
	}

	$session_id      = (string) ( gutendocs_bridge_config()['sessionId'] ?? '' );
	$session_uploads = array();
	if ( '' !== $session_id ) {
		$sess_ids = get_posts(
			array(
				'post_type'        => 'attachment',
				'post_status'      => 'any',
				'posts_per_page'   => -1,
				'fields'           => 'ids',
				'meta_key'         => '_gutendocs_upload_session',
				'meta_value'       => $session_id,
				'suppress_filters' => true,
			)
		);
		foreach ( $sess_ids as $sid ) {
			$rel = gutendocs_normalize_safe_media_relpath( (string) get_post_meta( $sid instanceof WP_Post ? (int) $sid->ID : (int) $sid, '_gutendocs_media_relpath', true ) );
			if ( null !== $rel ) {
				$session_uploads[ $rel ] = true;
			}
		}
	}

	$stored     = ( ! $force && function_exists( 'get_option' ) ) ? (string) get_option( 'gutendocs_media_manifest_hash', '' ) : '';
	$prefix     = '' !== $session_id ? ( $session_id . ':' ) : '';
	$known_hash = ( '' === $prefix || 0 === strpos( $stored, $prefix ) ) ? substr( $stored, strlen( $prefix ) ) : '';

	$reply = gutendocs_ipc_request(
		'sync-media',
		null,
		null,
		array( 'knownHash' => '' !== $known_hash ? $known_hash : null, 'sessionUploads' => array_keys( $session_uploads ) ),
		12000
	);
	if ( 'ok' !== ( $reply['status'] ?? '' ) ) {
		return $GLOBALS['gutendocs_request_pinned']['media_sync'] = array(
			'status'  => (string) ( $reply['status'] ?? 'error' ),
			'message' => (string) ( $reply['message'] ?? 'Could not synchronize media library from disk.' ),
		);
	}
	if ( ! empty( $reply['unchanged'] ) ) {
		return $GLOBALS['gutendocs_request_pinned']['media_sync'] = array(
			'status'       => 'ok',
			'unchanged'    => true,
			'manifestHash' => (string) ( $reply['manifestHash'] ?? $known_hash ),
		);
	}

	$missing_uploads = is_array( $reply['missingSessionUploads'] ?? null ) ? $reply['missingSessionUploads'] : array();
	return $GLOBALS['gutendocs_request_pinned']['media_sync'] = gutendocs_sync_media_library_from_manifest( $reply, null, $missing_uploads );
}

function gutendocs_on_load_upload_sync_media(): void {
	if ( 'GET' !== strtoupper( (string) ( $_SERVER['REQUEST_METHOD'] ?? 'GET' ) ) ) {
		return;
	}
	foreach ( array( 'action', 'action2' ) as $param ) {
		if ( isset( $_GET[ $param ] ) && '-1' !== (string) $_GET[ $param ] && '' !== (string) $_GET[ $param ] ) {
			return;
		}
	}
	if ( current_user_can( 'upload_files' ) ) {
		gutendocs_sync_media_library_from_disk();
	}
}

function gutendocs_filter_media_view_strings( array $strings, $post = null ): array {
	unset( $post );
	$strings['errorDeleting'] = GUTENDOCS_MEDIA_DELETE_BLOCKED_MSG;
	return $strings;
}

function gutendocs_on_pre_delete_attachment( $delete, WP_Post $post, bool $force_delete ) {
	unset( $force_delete );
	if ( null !== $delete || gutendocs_is_importing() || 'attachment' !== $post->post_type ) {
		return $delete;
	}
	$rel = gutendocs_normalize_safe_media_relpath( (string) get_post_meta( (int) $post->ID, '_gutendocs_media_relpath', true ) );
	if ( null === $rel ) {
		return $delete;
	}

	$reply = gutendocs_ipc_request( 'sync-media', null, null, array( 'checkRelPath' => $rel ), 8000 );
	if ( 'ok' === ( $reply['status'] ?? '' ) && empty( $reply['referenced'] ) ) {
		if ( isset( $GLOBALS['gutendocs_media_by_rel'][ $rel ] ) && $GLOBALS['gutendocs_media_by_rel'][ $rel ] === (int) $post->ID ) {
			unset( $GLOBALS['gutendocs_media_by_rel'][ $rel ] );
		}
		return $delete;
	}

	$msg = GUTENDOCS_MEDIA_DELETE_BLOCKED_MSG;
	if ( function_exists( 'gutendocs_record_sync_error' ) && function_exists( 'gutendocs_sync_error' ) ) {
		gutendocs_record_sync_error( gutendocs_sync_error( 'gutendocs_media_referenced', $msg, 409, array( 'relPath' => $rel ) ) );
	}
	if (
		function_exists( 'is_admin' ) &&
		is_admin() &&
		( ! function_exists( 'wp_doing_ajax' ) || ! wp_doing_ajax() ) &&
		! ( defined( 'REST_REQUEST' ) && REST_REQUEST ) &&
		in_array( (string) ( $GLOBALS['pagenow'] ?? '' ), array( 'post.php', 'upload.php' ), true ) &&
		function_exists( 'wp_die' )
	) {
		wp_die( '<p>' . esc_html( $msg ) . '</p>', 'Cannot delete referenced media', array( 'response' => 409, 'back_link' => true ) );
	}
	return false;
}
