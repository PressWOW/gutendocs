<?php
/**
 * Gutendocs Bridge - Content Types, Native Blocks, Theme/Plugin Activation, and Reconciling Import
 *
 * License: CC0-1.0
 * SPDX-License-Identifier: CC0-1.0
 */

defined( 'ABSPATH' ) || exit;

function gutendocs_register_content_types(): void {
	$config                              = gutendocs_bridge_config();
	$types                               = isset( $config['contentTypes'] ) && is_array( $config['contentTypes'] ) ? $config['contentTypes'] : array();
	$GLOBALS['gutendocs_type_conflicts'] = array();

	foreach ( $types as $ct ) {
		if ( ! empty( $ct['builtin'] ) ) {
			continue;
		}
		$wp_type = (string) ( $ct['type'] ?? '' );
		$folder  = (string) ( $ct['folder'] ?? '' );
		$label   = (string) ( $ct['label'] ?? $wp_type );
		if ( '' === $wp_type || '' === $folder ) {
			continue;
		}
		if ( post_type_exists( $wp_type ) ) {
			$GLOBALS['gutendocs_type_conflicts'][] = $wp_type;
			continue;
		}
		$hierarchical = ! empty( $ct['hierarchical'] );
		$supports     = array( 'title', 'editor', 'revisions', 'custom-fields', 'thumbnail' );
		if ( $hierarchical ) {
			$supports[] = 'page-attributes';
		}
		register_post_type(
			$wp_type,
			array(
				'label'         => $label,
				'labels'        => array( 'name' => $label, 'singular_name' => $label ),
				'public'        => true,
				'show_ui'       => true,
				'show_in_menu'  => true,
				'show_in_rest'  => true,
				'hierarchical'  => $hierarchical,
				'has_archive'   => false,
				'supports'      => $supports,
				'rewrite'       => array( 'slug' => $folder, 'with_front' => false ),
				'menu_position' => 25,
				'menu_icon'     => 'dashicons-book-alt',
			)
		);
	}
}

function gutendocs_preregister_lightweight_block_scripts( string $block_path, string $blocks_dir, string $fallback_name = '' ): void {
	$metadata_file = $block_path . '/block.json';
	if ( ! is_file( $metadata_file ) || ! is_readable( $metadata_file ) ) {
		return;
	}
	$metadata = json_decode( (string) file_get_contents( $metadata_file ), true );
	if ( ! is_array( $metadata ) || ! isset( $metadata['editorScript'] ) ) {
		return;
	}
	$block_name = isset( $metadata['name'] ) && is_string( $metadata['name'] ) && '' !== $metadata['name']
		? $metadata['name']
		: $fallback_name;
	if ( '' === $block_name ) {
		return;
	}

	$scripts        = is_array( $metadata['editorScript'] ) ? array_values( $metadata['editorScript'] ) : array( $metadata['editorScript'] );
	$real_block_dir = realpath( $block_path );
	$real_root      = realpath( $blocks_dir );
	$norm_root      = rtrim( str_replace( '\\', '/', false !== $real_root ? $real_root : $blocks_dir ), '/' );
	$base_url       = defined( 'WPMU_PLUGIN_URL' )
		? rtrim( (string) WPMU_PLUGIN_URL, '/' ) . '/gutendocs-blocks'
		: '/wp-content/mu-plugins/gutendocs-blocks';
	$deps           = array( 'wp-blocks', 'wp-element', 'wp-block-editor', 'wp-components', 'wp-i18n' );

	foreach ( $scripts as $index => $entry ) {
		if ( ! is_string( $entry ) || 0 !== strpos( $entry, 'file:' ) ) {
			continue;
		}
		$rel = function_exists( 'remove_block_asset_path_prefix' )
			? (string) remove_block_asset_path_prefix( $entry )
			: ltrim( (string) preg_replace( '#^file:(?:\./)?#', '', $entry ), '/' );
		if ( '' === $rel ) {
			continue;
		}
		$real_file = realpath( $block_path . '/' . ltrim( $rel, '/' ) );
		if ( false === $real_file || ! is_file( $real_file ) || false === $real_block_dir || 0 !== strpos( $real_file, $real_block_dir . DIRECTORY_SEPARATOR ) ) {
			continue;
		}
		$asset_php = preg_replace( '/\.js$/i', '.asset.php', $real_file );
		if ( is_string( $asset_php ) && $asset_php !== $real_file && is_file( $asset_php ) ) {
			continue;
		}
		$handle = function_exists( 'generate_block_asset_handle' )
			? generate_block_asset_handle( $block_name, 'editorScript', (int) $index )
			: str_replace( '/', '-', $block_name ) . '-editor-script' . ( $index > 0 ? '-' . ( $index + 1 ) : '' );
		if ( function_exists( 'wp_script_is' ) && wp_script_is( $handle, 'registered' ) ) {
			continue;
		}
		$norm_file = str_replace( '\\', '/', $real_file );
		$sub_path  = 0 === strpos( $norm_file, $norm_root . '/' ) ? substr( $norm_file, strlen( $norm_root ) + 1 ) : basename( $norm_file );
		$url       = $base_url . '/' . ltrim( $sub_path, '/' );
		wp_register_script( $handle, $url, $deps, (string) ( filemtime( $real_file ) ?: '1.0.0' ), true );
	}
}

function gutendocs_register_blocks(): void {
	$config     = gutendocs_bridge_config();
	$blocks_dir = isset( $config['blocksDir'] ) ? rtrim( (string) $config['blocksDir'], '/' ) : '';
	$blocks     = isset( $config['blocks'] ) && is_array( $config['blocks'] ) ? $config['blocks'] : array();
	if ( '' === $blocks_dir || empty( $blocks ) ) {
		return;
	}
	foreach ( $blocks as $block ) {
		$slug = (string) ( $block['slug'] ?? '' );
		if ( '' === $slug ) {
			continue;
		}
		$block_path = $blocks_dir . '/' . $slug;
		if ( is_file( $block_path . '/block.json' ) ) {
			gutendocs_preregister_lightweight_block_scripts( $block_path, $blocks_dir, (string) ( $block['name'] ?? '' ) );
			register_block_type( $block_path );
		}
	}
}

function gutendocs_managed_post_types(): array {
	$config = gutendocs_bridge_config();
	$result = array();
	foreach ( (array) ( $config['contentTypes'] ?? array() ) as $ct ) {
		if ( ! empty( $ct['type'] ) ) {
			$result[] = (string) $ct['type'];
		}
	}
	return empty( $result ) ? array( 'page', 'post' ) : array_values( array_unique( $result ) );
}

function gutendocs_folder_for_post_type( string $post_type ): ?string {
	$config = gutendocs_bridge_config();
	foreach ( (array) ( $config['contentTypes'] ?? array() ) as $ct ) {
		if ( isset( $ct['type'], $ct['folder'] ) && (string) $ct['type'] === $post_type ) {
			return (string) $ct['folder'];
		}
	}
	return null;
}

function gutendocs_normalize_route( string $route ): string {
	$trimmed = trim( str_replace( '\\', '/', $route ), '/' );
	return '' === $trimmed ? '/' : '/' . $trimmed . '/';
}

function gutendocs_filter_canonical_permalink( string $permalink, $post ): string {
	$post_id = $post instanceof WP_Post ? (int) $post->ID : (int) $post;
	if ( $post_id <= 0 ) {
		return $permalink;
	}
	$route = get_post_meta( $post_id, '_gutendocs_route', true );
	return is_string( $route ) && '' !== $route ? home_url( gutendocs_normalize_route( $route ) ) : $permalink;
}

function gutendocs_ipc_dir(): string {
	$config = gutendocs_bridge_config();
	return isset( $config['ipcDir'] ) ? rtrim( (string) $config['ipcDir'], '/' ) : '/gutendocs-ipc';
}

function gutendocs_write_bootstrap_status( array $status ): void {
	gutendocs_write_atomic_json( gutendocs_ipc_dir() . '/bootstrap-status.json', $status );
}

function gutendocs_has_failed_bootstrap_status(): bool {
	$path = gutendocs_ipc_dir() . '/bootstrap-status.json';
	if ( ! is_file( $path ) || ! is_readable( $path ) ) {
		return false;
	}
	$decoded = json_decode( (string) file_get_contents( $path ), true );
	return is_array( $decoded ) && isset( $decoded['ok'] ) && false === $decoded['ok'];
}

function gutendocs_fail_bootstrap( string $stage, string $error, string $hint = '', ?string $target = null ): void {
	$GLOBALS['gutendocs_activating_target'] = null;
	@unlink( gutendocs_ipc_dir() . '/bootstrap-activating.json' );
	$payload = array( 'ok' => false, 'stage' => $stage, 'error' => $error );
	if ( '' !== $hint ) {
		$payload['hint'] = $hint;
	}
	if ( null !== $target && '' !== $target ) {
		$payload['target'] = $target;
	}
	gutendocs_write_bootstrap_status( $payload );
}

function gutendocs_register_bootstrap_shutdown_guard(): void {
	static $registered = false;
	if ( $registered ) {
		return;
	}
	$registered = true;
	register_shutdown_function(
		static function (): void {
			$active = $GLOBALS['gutendocs_activating_target'] ?? null;
			if ( ! is_array( $active ) || empty( $active['stage'] ) || empty( $active['target'] ) ) {
				return;
			}
			$GLOBALS['gutendocs_activating_target'] = null;
			$stage  = (string) $active['stage'];
			$target = (string) $active['target'];
			$label  = 'themes' === $stage ? 'theme' : 'plugin';
			$last   = error_get_last();
			$fatals = array( E_ERROR, E_PARSE, E_CORE_ERROR, E_COMPILE_ERROR, E_USER_ERROR, E_RECOVERABLE_ERROR );
			$msg    = ( is_array( $last ) && in_array( (int) ( $last['type'] ?? 0 ), $fatals, true ) )
				? sprintf( 'Fatal error while activating %s "%s": %s in %s on line %d', $label, $target, (string) ( $last['message'] ?? '' ), basename( (string) ( $last['file'] ?? '' ) ), (int) ( $last['line'] ?? 0 ) )
				: sprintf( 'Failed to activate %s "%s": PHP terminated abruptly during activation.', $label, $target );
			gutendocs_fail_bootstrap( $stage, $msg, sprintf( 'Inspect %s "%s" for fatal errors or abrupt exit calls.', $label, $target ), $target );
		}
	);
}

function gutendocs_preflight_theme( string $target_theme ): ?array {
	$theme  = wp_get_theme( $target_theme );
	$errors = $theme->errors();
	if ( is_wp_error( $errors ) ) {
		$codes    = $errors->get_error_codes();
		$messages = implode( ' ', array_map( 'wp_strip_all_tags', $errors->get_error_messages() ) );
		if ( in_array( 'theme_parent_invalid', $codes, true ) ) {
			$parent = trim( (string) ( $theme->get( 'Template' ) ?: $theme->get_template() ) );
			return array(
				'error' => sprintf( 'Child theme "%s" requires missing parent theme "%s": %s', $target_theme, $parent, $messages ),
				'hint'  => sprintf( 'Add parent theme "%s" to your themes directory or use a WordPress version that includes it.', $parent ),
			);
		}
		return array(
			'error' => sprintf( 'Theme "%s" is invalid or not found: %s', $target_theme, $messages ),
			'hint'  => sprintf( 'Add "%s/style.css" in your themes directory or select an installed theme.', $target_theme ),
		);
	}
	if ( ! $theme->exists() ) {
		return array(
			'error' => sprintf( 'Theme "%s" was not found in your project themes directory or WordPress installation.', $target_theme ),
			'hint'  => sprintf( 'Add "%s/style.css" inside your themes directory or set "theme" to "gutendocs".', $target_theme ),
		);
	}
	if ( ! function_exists( 'validate_theme_requirements' ) && file_exists( ABSPATH . 'wp-admin/includes/theme.php' ) ) {
		require_once ABSPATH . 'wp-admin/includes/theme.php';
	}
	if ( function_exists( 'validate_theme_requirements' ) ) {
		$req = validate_theme_requirements( $target_theme );
		if ( is_wp_error( $req ) ) {
			return array(
				'error' => sprintf( 'Theme "%s" does not meet WordPress/PHP requirements: %s', $target_theme, implode( ' ', array_map( 'wp_strip_all_tags', $req->get_error_messages() ) ) ),
				'hint'  => sprintf( 'Update "wordpress" in gutendocs.json or update theme "%s" compatibility headers.', $target_theme ),
			);
		}
	}
	return null;
}

function gutendocs_activate_target_theme( string $target_theme ): bool {
	$err = gutendocs_preflight_theme( $target_theme );
	if ( null !== $err ) {
		gutendocs_fail_bootstrap( 'themes', $err['error'], $err['hint'], $target_theme );
		return false;
	}
	gutendocs_register_bootstrap_shutdown_guard();
	$GLOBALS['gutendocs_activating_target'] = array( 'stage' => 'themes', 'target' => $target_theme );
	gutendocs_write_atomic_json( gutendocs_ipc_dir() . '/bootstrap-activating.json', $GLOBALS['gutendocs_activating_target'] );
	try {
		switch_theme( $target_theme );
	} catch ( \Throwable $e ) {
		gutendocs_fail_bootstrap( 'themes', sprintf( 'Failed to activate theme "%s": %s', $target_theme, $e->getMessage() ), '', $target_theme );
		return false;
	} finally {
		$GLOBALS['gutendocs_activating_target'] = null;
		@unlink( gutendocs_ipc_dir() . '/bootstrap-activating.json' );
	}
	if ( get_stylesheet() !== $target_theme ) {
		gutendocs_fail_bootstrap( 'themes', sprintf( 'Failed to activate theme "%s" (active is "%s").', $target_theme, get_stylesheet() ), '', $target_theme );
		return false;
	}
	return true;
}

function gutendocs_bootstrap_activate(): void {
	if ( gutendocs_has_failed_bootstrap_status() ) {
		return;
	}
	$config                         = gutendocs_bridge_config();
	$GLOBALS['gutendocs_importing'] = true;
	gutendocs_register_bootstrap_shutdown_guard();

	try {
		require_once ABSPATH . 'wp-admin/includes/plugin.php';

		$desired_files = array();
		foreach ( (array) ( $config['plugins'] ?? array() ) as $plugin ) {
			$pf = (string) ( $plugin['pluginFile'] ?? '' );
			if ( '' !== $pf ) {
				$desired_files[] = $pf;
			}
		}

		// Deactivate plugins removed from project config when reusing persistent SQLite DB
		$currently_active = (array) get_option( 'active_plugins', array() );
		$to_deactivate    = array_values(
			array_filter(
				$currently_active,
				static fn( $pf ) => is_string( $pf ) && ! in_array( $pf, $desired_files, true ) && 0 !== strpos( $pf, 'sqlite-database-integration/' )
			)
		);
		if ( ! empty( $to_deactivate ) ) {
			deactivate_plugins( $to_deactivate, true );
		}

		$activated = array();
		foreach ( (array) ( $config['plugins'] ?? array() ) as $plugin ) {
			$plugin_file = (string) ( $plugin['pluginFile'] ?? '' );
			$plugin_slug = (string) ( $plugin['slug'] ?? $plugin_file );
			if ( '' === $plugin_file ) {
				continue;
			}
			$GLOBALS['gutendocs_activating_target'] = array( 'stage' => 'plugins', 'target' => $plugin_slug );
			gutendocs_write_atomic_json( gutendocs_ipc_dir() . '/bootstrap-activating.json', $GLOBALS['gutendocs_activating_target'] );
			try {
				$res = activate_plugin( $plugin_file, '', false, false );
			} catch ( \Throwable $e ) {
				gutendocs_fail_bootstrap( 'plugins', sprintf( 'Failed to activate plugin "%s": %s', $plugin_slug, $e->getMessage() ), '', $plugin_slug );
				return;
			} finally {
				$GLOBALS['gutendocs_activating_target'] = null;
				@unlink( gutendocs_ipc_dir() . '/bootstrap-activating.json' );
			}
			if ( is_wp_error( $res ) ) {
				gutendocs_fail_bootstrap( 'plugins', sprintf( 'Failed to activate plugin "%s": %s', $plugin_slug, $res->get_error_message() ), '', $plugin_slug );
				return;
			}
			$activated[] = $plugin_slug;
		}
		update_option( 'gutendocs_activated_plugins', $activated );

		$target_theme = (string) ( $config['theme'] ?? 'gutendocs' );
		if ( ! gutendocs_activate_target_theme( $target_theme ) ) {
			return;
		}
	} finally {
		$GLOBALS['gutendocs_activating_target'] = null;
		@unlink( gutendocs_ipc_dir() . '/bootstrap-activating.json' );
		$GLOBALS['gutendocs_importing'] = false;
	}
}

function gutendocs_bootstrap_import(): void {
	if ( gutendocs_has_failed_bootstrap_status() ) {
		return;
	}
	$config                         = gutendocs_bridge_config();
	$GLOBALS['gutendocs_importing'] = true;

	$admin_id = gutendocs_find_local_admin_id();
	$prev_uid = get_current_user_id();
	wp_set_current_user( $admin_id );
	kses_remove_filters();

	try {
		$activated_plugins = (array) get_option( 'gutendocs_activated_plugins', array() );
		$type_conflicts    = array_values( array_unique( (array) ( $GLOBALS['gutendocs_type_conflicts'] ?? array() ) ) );
		if ( ! empty( $type_conflicts ) ) {
			gutendocs_fail_bootstrap(
				'postTypes',
				sprintf( 'Configured custom post type(s) conflict with an already-registered type: %s', implode( ', ', $type_conflicts ) ),
				'Choose a different "type" key in gutendocs.json postTypes.'
			);
			return;
		}

		$target_theme = (string) ( $config['theme'] ?? 'gutendocs' );
		if ( get_stylesheet() !== $target_theme && ! gutendocs_activate_target_theme( $target_theme ) ) {
			return;
		}

		// Sync site URL, title, and permalinks
		if ( ! empty( $config['siteUrl'] ) && is_string( $config['siteUrl'] ) ) {
			update_option( 'home', rtrim( $config['siteUrl'], '/' ) );
			update_option( 'siteurl', rtrim( $config['siteUrl'], '/' ) );
		}
		if ( ! empty( $config['title'] ) ) {
			update_option( 'blogname', (string) $config['title'] );
		}
		update_option( 'blogdescription', '' );
		global $wp_rewrite;
		$wp_rewrite->set_permalink_structure( '/posts/%postname%/' );

		// Prefer current project theme files on disk over stale Site Editor DB overrides
		$stale_theme_posts = get_posts(
			array(
				'post_type'        => array( 'wp_template', 'wp_template_part', 'wp_global_styles' ),
				'post_status'      => 'any',
				'posts_per_page'   => -1,
				'fields'           => 'ids',
				'suppress_filters' => true,
			)
		);
		foreach ( $stale_theme_posts as $stale_id ) {
			wp_delete_post( (int) $stale_id, true );
		}

		// Build expected ID/type set from canonical Node snapshot so deleted, unpublished, or
		// type-changed rows from earlier runs can NEVER resurrect from reused SQLite state.
		$documents       = (array) ( $config['documents'] ?? array() );
		$expected_by_id  = array();
		foreach ( $documents as $doc ) {
			$expected_by_id[ (int) $doc['postId'] ] = array(
				'key'  => (string) $doc['key'],
				'type' => (string) $doc['wpType'],
			);
		}

		$existing_posts = get_posts(
			array(
				'post_type'        => array_values( array_unique( array_merge( array( 'post', 'page' ), gutendocs_managed_post_types() ) ) ),
				'post_status'      => 'any',
				'posts_per_page'   => -1,
				'suppress_filters' => true,
			)
		);
		foreach ( $existing_posts as $existing ) {
			if ( ! $existing instanceof WP_Post ) {
				continue;
			}
			$eid  = (int) $existing->ID;
			$keep = isset( $expected_by_id[ $eid ] ) && $expected_by_id[ $eid ]['type'] === $existing->post_type;
			if ( ! $keep ) {
				wp_delete_post( $eid, true );
			}
		}

		$key_to_id      = array();
		$route_to_post  = array();
		$home_post_id   = 0;
		$is_build_mode  = 'build' === gutendocs_bridge_mode();
		$publish_drafts = $is_build_mode && ! empty( $config['includeDrafts'] );
		$future_date    = gmdate( 'Y-m-d H:i:s', time() + 31536000 );

		foreach ( $documents as $doc ) {
			$key        = (string) $doc['key'];
			$wp_type    = (string) $doc['wpType'];
			$post_id    = (int) $doc['postId'];
			$slug       = (string) $doc['slug'];
			$route      = gutendocs_normalize_route( (string) ( $doc['route'] ?? '/' ) );
			$metadata   = isset( $doc['metadata'] ) && is_array( $doc['metadata'] ) ? $doc['metadata'] : array();
			$parent_key = isset( $doc['parentKey'] ) && is_string( $doc['parentKey'] ) ? $doc['parentKey'] : null;

			$post_parent = ( ! empty( $doc['hierarchical'] ) && null !== $parent_key && isset( $key_to_id[ $parent_key ] ) )
				? (int) $key_to_id[ $parent_key ]
				: 0;

			$post_title    = isset( $metadata['title'] ) && '' !== (string) $metadata['title'] ? (string) $metadata['title'] : $slug;
			$source_status = gutendocs_normalize_post_status( $metadata['status'] ?? 'publish' );
			$post_status   = $publish_drafts ? 'publish' : $source_status;
			$menu_order    = isset( $metadata['order'] ) ? (int) $metadata['order'] : 0;
			$post_content  = isset( $doc['postContent'] ) ? (string) $doc['postContent'] : '';

			$postarr = array(
				'post_type'    => $wp_type,
				'post_title'   => $post_title,
				'post_name'    => $slug,
				'post_content' => $post_content,
				'post_status'  => $post_status,
				'menu_order'   => $menu_order,
				'post_parent'  => $post_parent,
				'post_author'  => $admin_id,
			);

			$existing = get_post( $post_id );
			if ( $existing instanceof WP_Post && $existing->post_type === $wp_type ) {
				gutendocs_apply_status_date_fields( $postarr, $post_status, $existing, $future_date );
				$postarr['ID'] = $post_id;
				$written_id    = wp_update_post( wp_slash( $postarr ), true );
			} else {
				if ( $existing instanceof WP_Post ) {
					wp_delete_post( $post_id, true );
				}
				gutendocs_apply_status_date_fields( $postarr, $post_status, null, $future_date );
				$postarr['import_id'] = $post_id;
				$written_id           = wp_insert_post( wp_slash( $postarr ), true );
			}

			if ( is_wp_error( $written_id ) || (int) $written_id !== $post_id ) {
				$err_msg = is_wp_error( $written_id )
					? $written_id->get_error_message()
					: sprintf( 'Deterministic post ID mismatch: expected %d, got %d.', $post_id, (int) $written_id );
				gutendocs_fail_bootstrap( 'import', sprintf( 'Failed to import "%s": %s', $key, $err_msg ) );
				return;
			}

			delete_post_meta( $post_id, '_gutendocs_deleted' );
			delete_post_meta( $post_id, '_gutendocs_retired_reason' );
			gutendocs_apply_document_metadata_projection( $post_id, $doc );

			$key_to_id[ $key ] = $post_id;
			$route_to_post[ $route ] = array( 'id' => $post_id, 'type' => $wp_type );
			if ( 'pages/index' === $key ) {
				$home_post_id = $post_id;
			}
		}

		update_option( 'gutendocs_route_map', $route_to_post, false );
		if ( $home_post_id > 0 ) {
			update_option( 'show_on_front', 'page' );
			update_option( 'page_on_front', $home_post_id );
			update_option( 'gutendocs_home_post_id', $home_post_id );
		} elseif ( ! empty( $key_to_id ) ) {
			update_option( 'gutendocs_home_post_id', (int) reset( $key_to_id ) );
		}

		$wp_rewrite->flush_rules( false );

		gutendocs_write_bootstrap_status(
			array(
				'ok'               => true,
				'protocolVersion'  => 1,
				'wordpressVersion' => get_bloginfo( 'version' ),
				'theme'            => get_stylesheet(),
				'template'         => get_template(),
				'activatedPlugins' => $activated_plugins,
				'importedCount'    => count( $key_to_id ),
				'homePostId'       => (int) get_option( 'gutendocs_home_post_id', 0 ),
				'keyToPostId'      => $key_to_id,
			)
		);
	} finally {
		kses_init_filters();
		wp_set_current_user( $prev_uid );
		$GLOBALS['gutendocs_importing'] = false;
	}
}
