<?php
/**
 * Gutendocs Bridge - Content Type Registration, Block Registration, and Deterministic SQLite Import
 *
 * License: GPL-2.0-or-later
 */

defined( 'ABSPATH' ) || exit;

/**
 * Register configured custom post types with REST and block editor support.
 */
function gutendocs_register_content_types(): void {
	$config = gutendocs_bridge_config();
	$types  = isset( $config['contentTypes'] ) && is_array( $config['contentTypes'] )
		? $config['contentTypes']
		: array();

	$GLOBALS['gutendocs_type_conflicts'] = array();

	foreach ( $types as $ct ) {
		if ( ! empty( $ct['builtin'] ) ) {
			continue;
		}
		$wp_type = isset( $ct['type'] ) ? (string) $ct['type'] : '';
		$folder  = isset( $ct['folder'] ) ? (string) $ct['folder'] : '';
		$label   = isset( $ct['label'] ) ? (string) $ct['label'] : $wp_type;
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
				'labels'        => array(
					'name'          => $label,
					'singular_name' => $label,
				),
				'public'        => true,
				'show_ui'       => true,
				'show_in_menu'  => true,
				'show_in_rest'  => true,
				'hierarchical'  => $hierarchical,
				'has_archive'   => false,
				'supports'      => $supports,
				'rewrite'       => array(
					'slug'       => $folder,
					'with_front' => false,
				),
				'menu_position' => 25,
				'menu_icon'     => 'dashicons-book-alt',
			)
		);
	}
}

/**
 * Return standard WordPress script dependencies for PHP-free lightweight Gutendocs blocks.
 *
 * @return array<int, string>
 */
function gutendocs_lightweight_block_script_deps(): array {
	return array(
		'wp-blocks',
		'wp-element',
		'wp-block-editor',
		'wp-components',
		'wp-i18n',
	);
}

/**
 * Resolve an origin-safe public URL for a staged lightweight block asset file.
 *
 * @param string $asset_file Absolute path to the asset file inside the staged blocks directory.
 * @param string $blocks_dir Absolute path to the staged blocks root directory.
 * @return string
 */
function gutendocs_resolve_block_asset_url( string $asset_file, string $blocks_dir ): string {
	$normalized_asset = function_exists( 'wp_normalize_path' )
		? wp_normalize_path( $asset_file )
		: str_replace( '\\', '/', $asset_file );

	$url = '';
	if ( function_exists( 'get_block_asset_url' ) ) {
		$resolved = get_block_asset_url( $normalized_asset );
		if ( is_string( $resolved ) && '' !== $resolved ) {
			$url = $resolved;
		}
	}

	if ( '' === $url ) {
		$real_root       = realpath( $blocks_dir );
		$normalized_root = rtrim(
			str_replace( '\\', '/', false !== $real_root ? $real_root : $blocks_dir ),
			'/'
		);
		$relative = 0 === strpos( $normalized_asset, $normalized_root . '/' )
			? substr( $normalized_asset, strlen( $normalized_root ) + 1 )
			: basename( $normalized_asset );

		if ( defined( 'WPMU_PLUGIN_URL' ) ) {
			$base = rtrim( (string) WPMU_PLUGIN_URL, '/' ) . '/gutendocs-blocks';
		} elseif ( function_exists( 'content_url' ) ) {
			$base = rtrim( (string) content_url( 'mu-plugins/gutendocs-blocks' ), '/' );
		} else {
			$base = '/wp-content/mu-plugins/gutendocs-blocks';
		}
		$url = '' !== $relative ? $base . '/' . ltrim( $relative, '/' ) : $base;
	}

	return function_exists( 'gutendocs_rewrite_origin_url' )
		? (string) gutendocs_rewrite_origin_url( $url )
		: $url;
}

/**
 * Pre-register editorScript handles for a PHP-free lightweight block before calling
 * register_block_type() so WordPress core reuses the registered handle with required WP
 * editor globals and footer loading instead of registering it in <head> without deps.
 *
 * @param string $block_path    Absolute path to the staged block directory.
 * @param string $blocks_dir    Absolute path to the staged blocks root directory.
 * @param string $fallback_name Fallback block name from bridge config if missing in metadata.
 */
function gutendocs_preregister_lightweight_block_scripts( string $block_path, string $blocks_dir, string $fallback_name = '' ): void {
	$metadata_file = $block_path . '/block.json';
	if ( ! is_file( $metadata_file ) || ! is_readable( $metadata_file ) ) {
		return;
	}

	$raw_metadata = file_get_contents( $metadata_file );
	if ( ! is_string( $raw_metadata ) ) {
		return;
	}

	$metadata = json_decode( $raw_metadata, true );
	if ( ! is_array( $metadata ) ) {
		return;
	}

	$block_name = isset( $metadata['name'] ) && is_string( $metadata['name'] ) && '' !== $metadata['name']
		? $metadata['name']
		: $fallback_name;
	if ( '' === $block_name || ! isset( $metadata['editorScript'] ) ) {
		return;
	}

	$editor_scripts = is_array( $metadata['editorScript'] )
		? array_values( $metadata['editorScript'] )
		: array( $metadata['editorScript'] );

	$real_block_dir = realpath( $block_path );
	$deps           = gutendocs_lightweight_block_script_deps();

	foreach ( $editor_scripts as $index => $entry ) {
		if ( ! is_string( $entry ) || 0 !== strpos( $entry, 'file:' ) ) {
			continue;
		}

		$relative_path = function_exists( 'remove_block_asset_path_prefix' )
			? (string) remove_block_asset_path_prefix( $entry )
			: ltrim( (string) preg_replace( '#^file:(?:\./)?#', '', $entry ), '/' );
		if ( '' === $relative_path ) {
			continue;
		}

		$candidate_file = $block_path . '/' . ltrim( $relative_path, '/' );
		$real_file      = realpath( $candidate_file );
		if ( false === $real_file || ! is_file( $real_file ) ) {
			continue;
		}
		if ( false === $real_block_dir || 0 !== strpos( $real_file, $real_block_dir . DIRECTORY_SEPARATOR ) ) {
			continue;
		}

		// Respect a sibling .asset.php file if one exists (lightweight blocks stay PHP-free).
		$asset_file = preg_replace( '/\.js$/i', '.asset.php', $real_file );
		if ( is_string( $asset_file ) && $asset_file !== $real_file && is_file( $asset_file ) ) {
			continue;
		}

		$handle = function_exists( 'generate_block_asset_handle' )
			? generate_block_asset_handle( $block_name, 'editorScript', (int) $index )
			: str_replace( '/', '-', $block_name ) . '-editor-script' . ( $index > 0 ? '-' . ( $index + 1 ) : '' );

		if ( function_exists( 'wp_script_is' ) && wp_script_is( $handle, 'registered' ) ) {
			continue;
		}

		$mtime      = filemtime( $real_file );
		$version    = false !== $mtime ? (string) $mtime : '1.0.0';
		$script_url = gutendocs_resolve_block_asset_url( $real_file, $blocks_dir );

		wp_register_script( $handle, $script_url, $deps, $version, true );
	}
}

/**
 * Register lightweight Gutendocs blocks from the staged blocks directory.
 */
function gutendocs_register_blocks(): void {
	$config     = gutendocs_bridge_config();
	$blocks_dir = isset( $config['blocksDir'] ) ? rtrim( (string) $config['blocksDir'], '/' ) : '';
	$blocks     = isset( $config['blocks'] ) && is_array( $config['blocks'] ) ? $config['blocks'] : array();

	if ( '' === $blocks_dir || empty( $blocks ) ) {
		return;
	}

	foreach ( $blocks as $block ) {
		$slug = isset( $block['slug'] ) ? (string) $block['slug'] : '';
		if ( '' === $slug ) {
			continue;
		}
		$block_path = $blocks_dir . '/' . $slug;
		if ( is_file( $block_path . '/block.json' ) ) {
			$fallback_name = isset( $block['name'] ) ? (string) $block['name'] : '';
			gutendocs_preregister_lightweight_block_scripts( $block_path, $blocks_dir, $fallback_name );
			register_block_type( $block_path );
		}
	}
}

/**
 * Return the list of managed WordPress post types (page, post, plus configured custom types).
 *
 * @return array<int, string>
 */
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

/**
 * Map a WordPress post type key to its Gutendocs folder slug.
 */
function gutendocs_folder_for_post_type( string $post_type ): ?string {
	$config = gutendocs_bridge_config();
	foreach ( (array) ( $config['contentTypes'] ?? array() ) as $ct ) {
		if ( isset( $ct['type'], $ct['folder'] ) && (string) $ct['type'] === $post_type ) {
			return (string) $ct['folder'];
		}
	}
	return null;
}

/**
 * Normalize a canonical Gutendocs route to start and end with `/` (or `/` for root).
 */
function gutendocs_normalize_route( string $route ): string {
	$trimmed = trim( str_replace( '\\', '/', $route ), '/' );
	return '' === $trimmed ? '/' : '/' . $trimmed . '/';
}

/**
 * Resolve a managed post's canonical Gutendocs permalink when `_gutendocs_route` meta is set.
 *
 * @param string      $permalink Default WordPress permalink.
 * @param int|WP_Post $post      Post object or ID.
 * @return string
 */
function gutendocs_filter_canonical_permalink( string $permalink, $post ): string {
	$post_id = $post instanceof WP_Post ? (int) $post->ID : (int) $post;
	if ( $post_id <= 0 ) {
		return $permalink;
	}
	$route = get_post_meta( $post_id, '_gutendocs_route', true );
	if ( ! is_string( $route ) || '' === $route ) {
		return $permalink;
	}
	return home_url( gutendocs_normalize_route( $route ) );
}

/**
 * Return the configured private IPC directory path.
 */
function gutendocs_ipc_dir(): string {
	$config = gutendocs_bridge_config();
	return isset( $config['ipcDir'] ) ? rtrim( (string) $config['ipcDir'], '/' ) : '/gutendocs-ipc';
}

/**
 * Write a lightweight bootstrap phase marker atomically to `/gutendocs-ipc/bootstrap-phase.json`
 * so Node can report observable PHP bootstrap vs document import boundaries.
 *
 * @param string $phase Phase identifier ('bootstrap' or 'import').
 */
function gutendocs_write_bootstrap_phase( string $phase ): void {
	gutendocs_write_atomic_json(
		gutendocs_ipc_dir() . '/bootstrap-phase.json',
		array(
			'phase' => $phase,
		)
	);
}

/**
 * Write bootstrap status atomically to `/gutendocs-ipc/bootstrap-status.json`.
 *
 * @param array<string, mixed> $status Status payload.
 */
function gutendocs_write_bootstrap_status( array $status ): void {
	gutendocs_write_atomic_json( gutendocs_ipc_dir() . '/bootstrap-status.json', $status );
}

/**
 * Check whether a failure status has already been recorded in `/gutendocs-ipc/bootstrap-status.json`.
 */
function gutendocs_has_failed_bootstrap_status(): bool {
	$status_path = gutendocs_ipc_dir() . '/bootstrap-status.json';
	if ( ! is_file( $status_path ) || ! is_readable( $status_path ) ) {
		return false;
	}
	$raw = file_get_contents( $status_path );
	if ( ! is_string( $raw ) ) {
		return false;
	}
	$decoded = json_decode( $raw, true );
	return is_array( $decoded ) && isset( $decoded['ok'] ) && false === $decoded['ok'];
}

/**
 * Write a separate in-flight activation marker (`/gutendocs-ipc/bootstrap-activating.json`).
 * Never writes a provisional error to `bootstrap-status.json` while activation is running cleanly.
 *
 * @param string $stage  'plugins' or 'themes'.
 * @param string $target Plugin or theme slug currently being activated.
 */
function gutendocs_write_bootstrap_activating( string $stage, string $target ): void {
	gutendocs_write_atomic_json(
		gutendocs_ipc_dir() . '/bootstrap-activating.json',
		array(
			'stage'  => $stage,
			'target' => $target,
		)
	);
}

/**
 * Remove the in-flight activation marker once activation finishes or records a final failure.
 */
function gutendocs_clear_bootstrap_activating(): void {
	$path = gutendocs_ipc_dir() . '/bootstrap-activating.json';
	if ( is_file( $path ) ) {
		@unlink( $path );
	}
}

/**
 * Persist bootstrap failure state in WordPress options and publish a structured failure status
 * so subsequent bootstrap/import steps cannot overwrite the error.
 *
 * @param string      $stage  Failure stage ('plugins', 'themes', 'postTypes', 'import').
 * @param string      $error  Human-readable failure message.
 * @param string      $hint   Actionable remedy.
 * @param string|null $target Optional failing plugin or theme slug.
 */
function gutendocs_fail_bootstrap( string $stage, string $error, string $hint = '', ?string $target = null ): void {
	$GLOBALS['gutendocs_activating_target'] = null;
	try {
		if ( function_exists( 'update_option' ) ) {
			update_option( 'gutendocs_bootstrap_failed', 1 );
		}
	} catch ( \Throwable $ignored ) {
		// Best-effort DB flag; bootstrap-status.json remains authoritative.
	}

	$payload = array(
		'ok'    => false,
		'stage' => $stage,
		'error' => $error,
	);
	if ( '' !== $hint ) {
		$payload['hint'] = $hint;
	}
	if ( null !== $target && '' !== $target ) {
		$payload['target'] = $target;
	}

	gutendocs_write_bootstrap_status( $payload );
	gutendocs_clear_bootstrap_activating();
}

/**
 * Register a scoped shutdown guard once per PHP request so uncatchable fatal errors or abrupt
 * `exit`/`die`/`wp_die()` calls during plugin or theme activation publish a structured failure
 * naming the active target rather than failing silently.
 */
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

			$last_error  = error_get_last();
			$fatal_types = array( E_ERROR, E_PARSE, E_CORE_ERROR, E_COMPILE_ERROR, E_USER_ERROR, E_RECOVERABLE_ERROR );
			if ( is_array( $last_error ) && isset( $last_error['type'] ) && in_array( (int) $last_error['type'], $fatal_types, true ) ) {
				$message = sprintf(
					'Fatal error while activating %s "%s": %s in %s on line %d',
					$label,
					$target,
					(string) ( $last_error['message'] ?? 'Unknown fatal error' ),
					basename( (string) ( $last_error['file'] ?? '' ) ),
					(int) ( $last_error['line'] ?? 0 )
				);
			} else {
				$message = sprintf(
					'Failed to activate %s "%s": PHP terminated abruptly during activation (exit/die).',
					$label,
					$target
				);
			}

			gutendocs_fail_bootstrap(
				$stage,
				$message,
				sprintf( 'Inspect %s "%s" for fatal errors, wp_die(), or abrupt exit calls during activation.', $label, $target ),
				$target
			);
		}
	);
}

/**
 * Preflight a theme slug before calling `switch_theme()` (which can `wp_die()`).
 * Verifies existence, `WP_Theme::errors()` (including missing child-theme parent `Template`),
 * and `validate_theme_requirements()` when available.
 *
 * @param string $target_theme Theme directory slug.
 * @return array{error: string, hint: string}|null Null when valid, or structured error/hint pair.
 */
function gutendocs_preflight_theme( string $target_theme ): ?array {
	$theme  = wp_get_theme( $target_theme );
	$errors = $theme->errors();

	if ( is_wp_error( $errors ) ) {
		$codes    = $errors->get_error_codes();
		$messages = implode( ' ', array_map( 'wp_strip_all_tags', $errors->get_error_messages() ) );

		if ( in_array( 'theme_parent_invalid', $codes, true ) ) {
			$parent_template = trim( (string) $theme->get( 'Template' ) );
			if ( '' === $parent_template ) {
				$parent_template = trim( (string) $theme->get_template() );
			}
			if ( '' !== $parent_template && $parent_template !== $target_theme ) {
				return array(
					'error' => sprintf(
						'Child theme "%s" requires missing parent theme "%s" (Template: %s): %s',
						$target_theme,
						$parent_template,
						$parent_template,
						$messages
					),
					'hint'  => sprintf(
						'Add parent theme "%s" (with a valid style.css) to your configured themes directory, or use a WordPress version that includes "%s".',
						$parent_template,
						$parent_template
					),
				);
			}
			return array(
				'error' => sprintf( 'Theme "%s" has an invalid or missing parent Template: %s', $target_theme, $messages ),
				'hint'  => sprintf( 'Check the "Template:" header in "%s/style.css" and ensure the parent theme is installed.', $target_theme ),
			);
		}

		if ( in_array( 'theme_not_found', $codes, true ) || ! $theme->exists() ) {
			return array(
				'error' => sprintf(
					'Theme "%s" was not found in your project themes directory or in the active WordPress installation.',
					$target_theme
				),
				'hint'  => sprintf(
					'Add "%s/style.css" inside your configured themes directory, or set "theme" in gutendocs.json to "gutendocs" or an available WordPress theme slug.',
					$target_theme
				),
			);
		}

		return array(
			'error' => sprintf( 'Theme "%s" is invalid: %s', $target_theme, $messages ),
			'hint'  => sprintf( 'Fix the reported theme error in "%s" (for example, ensure style.css and required templates are valid).', $target_theme ),
		);
	}

	if ( ! $theme->exists() ) {
		return array(
			'error' => sprintf(
				'Theme "%s" was not found in your project themes directory or in the active WordPress installation.',
				$target_theme
			),
			'hint'  => sprintf(
				'Add "%s/style.css" inside your configured themes directory, or set "theme" in gutendocs.json to "gutendocs" or an available WordPress theme slug.',
				$target_theme
			),
		);
	}

	if ( ! function_exists( 'validate_theme_requirements' ) && file_exists( ABSPATH . 'wp-admin/includes/theme.php' ) ) {
		require_once ABSPATH . 'wp-admin/includes/theme.php';
	}
	if ( function_exists( 'validate_theme_requirements' ) ) {
		$requirements = validate_theme_requirements( $target_theme );
		if ( is_wp_error( $requirements ) ) {
			$req_messages = implode( ' ', array_map( 'wp_strip_all_tags', $requirements->get_error_messages() ) );
			return array(
				'error' => sprintf(
					'Theme "%s" does not meet WordPress or PHP requirements: %s',
					$target_theme,
					$req_messages
				),
				'hint'  => sprintf(
					'Update "wordpress" in gutendocs.json or update the compatibility headers in theme "%s".',
					$target_theme
				),
			);
		}
	}

	return null;
}

/**
 * Preflight and activate the target theme with failure reporting (no silent fallback).
 *
 * @param string $target_theme Theme slug to activate.
 * @return bool True if theme is active, false if failure was recorded.
 */
function gutendocs_activate_target_theme( string $target_theme ): bool {
	$preflight_error = gutendocs_preflight_theme( $target_theme );
	if ( null !== $preflight_error ) {
		gutendocs_fail_bootstrap(
			'themes',
			$preflight_error['error'],
			$preflight_error['hint'],
			$target_theme
		);
		return false;
	}

	gutendocs_register_bootstrap_shutdown_guard();
	$GLOBALS['gutendocs_activating_target'] = array(
		'stage'  => 'themes',
		'target' => $target_theme,
	);
	gutendocs_write_bootstrap_activating( 'themes', $target_theme );

	try {
		switch_theme( $target_theme );
	} catch ( \Throwable $e ) {
		gutendocs_fail_bootstrap(
			'themes',
			sprintf( 'Failed to activate theme "%s": %s', $target_theme, $e->getMessage() ),
			sprintf( 'Inspect theme "%s" for activation errors.', $target_theme ),
			$target_theme
		);
		return false;
	}

	$GLOBALS['gutendocs_activating_target'] = null;
	gutendocs_clear_bootstrap_activating();

	if ( get_stylesheet() !== $target_theme ) {
		gutendocs_fail_bootstrap(
			'themes',
			sprintf(
				'Failed to activate theme "%s" (active theme is "%s").',
				$target_theme,
				get_stylesheet()
			),
			sprintf( 'Ensure theme "%s" is installed with a valid style.css and meets WordPress requirements.', $target_theme ),
			$target_theme
		);
		return false;
	}

	return true;
}

/**
 * Blueprint step 1: activate user plugins in deterministic dependency order and switch theme.
 * Running activation in its own PHP request ensures the subsequent import request boots with
 * every active plugin loaded through plugins_loaded and init, catching any CPT conflicts accurately.
 */
function gutendocs_bootstrap_activate(): void {
	if ( get_option( 'gutendocs_bootstrap_failed', 0 ) || gutendocs_has_failed_bootstrap_status() ) {
		return;
	}

	$config = gutendocs_bridge_config();
	$GLOBALS['gutendocs_importing'] = true;
	gutendocs_write_bootstrap_phase( 'bootstrap' );
	gutendocs_register_bootstrap_shutdown_guard();

	try {
		require_once ABSPATH . 'wp-admin/includes/plugin.php';

		$activated_plugins = array();
		foreach ( (array) ( $config['plugins'] ?? array() ) as $plugin ) {
			$plugin_file = (string) ( $plugin['pluginFile'] ?? '' );
			$plugin_slug = (string) ( $plugin['slug'] ?? $plugin_file );
			if ( '' === $plugin_file ) {
				continue;
			}

			$GLOBALS['gutendocs_activating_target'] = array(
				'stage'  => 'plugins',
				'target' => $plugin_slug,
			);
			gutendocs_write_bootstrap_activating( 'plugins', $plugin_slug );

			try {
				$activation = activate_plugin( $plugin_file, '', false, false );
			} catch ( \Throwable $e ) {
				gutendocs_fail_bootstrap(
					'plugins',
					sprintf(
						'Failed to activate plugin "%s": %s',
						$plugin_slug,
						$e->getMessage()
					),
					sprintf( 'Inspect plugin "%s" for activation errors or missing dependencies.', $plugin_slug ),
					$plugin_slug
				);
				return;
			}

			$GLOBALS['gutendocs_activating_target'] = null;
			gutendocs_clear_bootstrap_activating();

			if ( is_wp_error( $activation ) ) {
				gutendocs_fail_bootstrap(
					'plugins',
					sprintf(
						'Failed to activate plugin "%s": %s',
						$plugin_slug,
						$activation->get_error_message()
					),
					sprintf( 'Inspect plugin "%s" for activation errors or missing dependencies.', $plugin_slug ),
					$plugin_slug
				);
				return;
			}
			$activated_plugins[] = $plugin_slug;
		}

		update_option( 'gutendocs_activated_plugins', $activated_plugins );

		$target_theme = (string) ( $config['theme'] ?? 'gutendocs' );
		if ( ! gutendocs_activate_target_theme( $target_theme ) ) {
			return;
		}
	} finally {
		$GLOBALS['gutendocs_activating_target'] = null;
		gutendocs_clear_bootstrap_activating();
		$GLOBALS['gutendocs_importing'] = false;
	}
}

/**
 * Blueprint step 2: runs in a fresh PHP lifecycle after plugins & theme are active.
 * 1. Verifies no custom post type conflicts with active plugins or core.
 * 2. Configures site title and permalinks (`/posts/%postname%/` so pages omit folder while posts & CPTs keep it).
 * 3. Removes WordPress default sample posts/pages.
 * 4. Imports project documents parents-first under local admin context with KSES suspended so
 *    valid Gutenberg markup/attributes are never stripped.
 * 5. Publishes verified bootstrap status to Node.
 */
function gutendocs_bootstrap_import(): void {
	if ( get_option( 'gutendocs_bootstrap_failed', 0 ) || gutendocs_has_failed_bootstrap_status() ) {
		return;
	}

	$config = gutendocs_bridge_config();
	$GLOBALS['gutendocs_importing'] = true;
	gutendocs_write_bootstrap_phase( 'import' );

	// Run import under local administrator user context and suspend KSES so valid Gutenberg block HTML is preserved.
	$admins = get_users(
		array(
			'role'    => 'administrator',
			'number'  => 1,
			'orderby' => 'ID',
			'order'   => 'ASC',
		)
	);
	$admin_id = ! empty( $admins ) ? (int) $admins[0]->ID : 1;
	$prev_uid = get_current_user_id();
	wp_set_current_user( $admin_id );
	kses_remove_filters();

	try {
		$activated_plugins = (array) get_option( 'gutendocs_activated_plugins', array() );

		// 1. Check custom post type conflicts recorded during init priority 99 (after active plugins registered theirs)
		$type_conflicts = array_values( array_unique( (array) ( $GLOBALS['gutendocs_type_conflicts'] ?? array() ) ) );
		if ( ! empty( $type_conflicts ) ) {
			gutendocs_write_bootstrap_status(
				array(
					'ok'    => false,
					'stage' => 'postTypes',
					'error' => sprintf(
						'Configured custom post type(s) conflict with an already-registered type: %s',
						implode( ', ', $type_conflicts )
					),
					'hint'  => 'Choose a different "type" key in gutendocs.json postTypes.',
				)
			);
			return;
		}

		// 2. Verify active theme
		$target_theme = (string) ( $config['theme'] ?? 'gutendocs' );
		if ( get_stylesheet() !== $target_theme ) {
			if ( ! gutendocs_activate_target_theme( $target_theme ) ) {
				return;
			}
		}

		// 3. Configure site title and canonical permalinks:
		//    Pages omit the type folder (`/` and `/<slug>/`), posts keep `/posts/<slug>/`,
		//    and custom post types use `/<folder>/<slug>/` (`with_front => false`).
		if ( ! empty( $config['title'] ) ) {
			update_option( 'blogname', (string) $config['title'] );
		}
		update_option( 'blogdescription', '' );
		global $wp_rewrite;
		$wp_rewrite->set_permalink_structure( '/posts/%postname%/' );

		// 4. Remove WordPress default bootstrap content so it never pollutes managed routes
		$default_posts = get_posts(
			array(
				'post_type'      => array( 'post', 'page' ),
				'post_status'    => 'any',
				'posts_per_page' => -1,
				'fields'         => 'ids',
			)
		);
		foreach ( $default_posts as $default_id ) {
			wp_delete_post( (int) $default_id, true );
		}

		// 5. Import documents parents-first with deterministic post IDs
		$documents       = (array) ( $config['documents'] ?? array() );
		$key_to_id       = array();
		$route_to_post   = array();
		$home_post_id    = 0;
		$is_build_mode   = 'build' === gutendocs_bridge_mode();
		$publish_drafts  = $is_build_mode && ! empty( $config['includeDrafts'] );

		foreach ( $documents as $doc ) {
			$key        = (string) $doc['key'];
			$wp_type    = (string) $doc['wpType'];
			$post_id    = (int) $doc['postId'];
			$slug       = (string) $doc['slug'];
			$route      = gutendocs_normalize_route( (string) ( $doc['route'] ?? '/' ) );
			$metadata   = isset( $doc['metadata'] ) && is_array( $doc['metadata'] ) ? $doc['metadata'] : array();
			$parent_key = isset( $doc['parentKey'] ) && is_string( $doc['parentKey'] ) ? $doc['parentKey'] : null;

			$post_parent = 0;
			if ( ! empty( $doc['hierarchical'] ) && null !== $parent_key && isset( $key_to_id[ $parent_key ] ) ) {
				$post_parent = (int) $key_to_id[ $parent_key ];
			}

			$post_title    = isset( $metadata['title'] ) ? (string) $metadata['title'] : $slug;
			$source_status = isset( $metadata['status'] ) && 'draft' === $metadata['status'] ? 'draft' : 'publish';
			// In read-only ephemeral build mode with explicit --include-drafts, import preview drafts
			// as published so anonymous HTTP requests render them cleanly while preserving source metadata.
			$post_status  = $publish_drafts ? 'publish' : $source_status;
			$menu_order   = isset( $metadata['order'] ) ? (int) $metadata['order'] : 0;
			$post_content = isset( $doc['postContent'] ) ? (string) $doc['postContent'] : '';

			$postarr = array(
				'import_id'    => $post_id,
				'post_type'    => $wp_type,
				'post_title'   => $post_title,
				'post_name'    => $slug,
				'post_content' => $post_content,
				'post_status'  => $post_status,
				'menu_order'   => $menu_order,
				'post_parent'  => $post_parent,
				'post_author'  => $admin_id,
			);

			$inserted_id = wp_insert_post( wp_slash( $postarr ), true );
			if ( is_wp_error( $inserted_id ) ) {
				gutendocs_write_bootstrap_status(
					array(
						'ok'    => false,
						'stage' => 'import',
						'error' => sprintf(
							'Failed to import "%s": %s',
							$key,
							$inserted_id->get_error_message()
						),
					)
				);
				return;
			}

			if ( (int) $inserted_id !== $post_id ) {
				gutendocs_write_bootstrap_status(
					array(
						'ok'    => false,
						'stage' => 'import',
						'error' => sprintf(
							'Deterministic post ID mismatch for "%s": expected %d, got %d.',
							$key,
							$post_id,
							(int) $inserted_id
						),
					)
				);
				return;
			}

			$inserted_post = get_post( $inserted_id );
			if ( $inserted_post instanceof WP_Post && 'publish' === $post_status && $inserted_post->post_name !== $slug ) {
				gutendocs_write_bootstrap_status(
					array(
						'ok'    => false,
						'stage' => 'import',
						'error' => sprintf(
							'Unexpected slug rewriting for "%s": expected "%s", got "%s".',
							$key,
							$slug,
							$inserted_post->post_name
						),
						'hint'  => 'Ensure sibling documents do not share conflicting slugs.',
					)
				);
				return;
			}

			$base_hash        = (string) ( $doc['baseHash'] ?? '' );
			$source_gen       = (string) ( $doc['sourceGeneration'] ?? '' );
			$projection_hash  = (string) ( $doc['projectionHash'] ?? '' );
			$doc_revision     = isset( $doc['revision'] ) ? (int) $doc['revision'] : 1;
			update_post_meta( $inserted_id, '_gutendocs_key', $key );
			if ( $is_build_mode ) {
				update_post_meta( $inserted_id, '_gutendocs_route', $route );
			}
			update_post_meta( $inserted_id, '_gutendocs_base_hash', $base_hash );
			if ( '' !== $source_gen ) {
				update_post_meta( $inserted_id, '_gutendocs_source_generation', $source_gen );
			}
			if ( '' !== $projection_hash ) {
				update_post_meta( $inserted_id, '_gutendocs_projection_hash', $projection_hash );
			}
			update_post_meta( $inserted_id, '_gutendocs_revision', $doc_revision );
			update_post_meta( $inserted_id, '_gutendocs_metadata', wp_json_encode( $metadata ) );

			$confirmed_post = array(
				'key'              => $key,
				'baseHash'         => $base_hash,
				'sourceGeneration' => $source_gen,
				'projectionHash'   => $projection_hash,
				'revision'         => $doc_revision,
				'post_title'       => $post_title,
				'post_name'        => $slug,
				'post_content'     => $post_content,
				'post_status'      => $post_status,
				'menu_order'       => $menu_order,
				'post_parent'      => $post_parent,
				'metadata'         => $metadata,
			);
			if ( function_exists( 'gutendocs_apply_document_metadata_projection' ) ) {
				gutendocs_apply_document_metadata_projection( (int) $inserted_id, $doc, $confirmed_post );
			} else {
				update_post_meta( $inserted_id, '_gutendocs_last_confirmed', wp_json_encode( $confirmed_post ) );
			}

			$key_to_id[ $key ] = $inserted_id;
			if ( $is_build_mode ) {
				$route_to_post[ $route ] = array(
					'id'   => (int) $inserted_id,
					'type' => $wp_type,
				);
			}
			if ( 'pages/index' === $key ) {
				$home_post_id = $inserted_id;
			}
		}

		if ( $is_build_mode ) {
			update_option( 'gutendocs_route_map', $route_to_post, false );
		}

		// 6. Configure static front page for pages/index
		if ( $home_post_id > 0 ) {
			update_option( 'show_on_front', 'page' );
			update_option( 'page_on_front', $home_post_id );
			update_option( 'gutendocs_home_post_id', $home_post_id );
		} elseif ( ! empty( $key_to_id ) ) {
			$first_id = (int) reset( $key_to_id );
			update_option( 'gutendocs_home_post_id', $first_id );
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
