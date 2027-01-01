<?php
/**
 * Gutendocs Bridge - Native Site Editor Theme File Persistence
 *
 * Captures committed Site Editor saves (templates, template parts, navigation, and global styles)
 * into project-owned theme files via IPC, and clears stale DB overrides on startup so current
 * project theme files remain authoritative across rebuilds and clean checkouts.
 */

defined( 'ABSPATH' ) || exit;

require_once __DIR__ . '/portable-refs.php';

const GUTENDOCS_THEME_JSON_ORIGINS = array( 'default', 'blocks', 'theme', 'custom' );

const GUTENDOCS_THEME_JSON_PRESET_PATHS = array(
	array( 'color', 'palette' ),
	array( 'color', 'gradients' ),
	array( 'color', 'duotone' ),
	array( 'typography', 'fontSizes' ),
	array( 'typography', 'fontFamilies' ),
	array( 'spacing', 'spacingSizes' ),
	array( 'shadow', 'presets' ),
);

function gutendocs_register_site_editor_hooks(): void {
	add_action( 'save_post_wp_template', 'gutendocs_on_save_site_editor_template', 20, 3 );
	add_action( 'save_post_wp_template_part', 'gutendocs_on_save_site_editor_template_part', 20, 3 );
	add_action( 'save_post_wp_global_styles', 'gutendocs_on_save_site_editor_global_styles', 20, 3 );
	add_action( 'save_post_wp_navigation', 'gutendocs_on_save_site_editor_navigation', 20, 3 );
	add_filter( 'rest_prepare_wp_navigation', 'gutendocs_rest_attach_nav_updated_hosts', 20, 3 );
	add_filter( 'rest_dispatch_request', 'gutendocs_capture_site_settings_snapshot', 10, 4 );
	add_filter( 'rest_request_after_callbacks', 'gutendocs_persist_site_settings_after_rest', 50, 3 );
}

function gutendocs_is_active_block_theme(): bool {
	return function_exists( 'wp_is_block_theme' ) ? (bool) wp_is_block_theme() : true;
}

function gutendocs_post_belongs_to_active_theme( int $post_id ): bool {
	if ( ! function_exists( 'wp_get_post_terms' ) || ! function_exists( 'get_stylesheet' ) ) {
		return true;
	}
	$terms = wp_get_post_terms( $post_id, 'wp_theme', array( 'fields' => 'slugs' ) );
	if ( ( function_exists( 'is_wp_error' ) && is_wp_error( $terms ) ) || ! is_array( $terms ) || empty( $terms ) ) {
		return true;
	}
	return in_array( (string) get_stylesheet(), $terms, true );
}

/**
 * Check whether block markup contains any `core/navigation` block referencing the given `wp_navigation` post ID.
 */
function gutendocs_markup_references_navigation_ref( string $markup, int $nav_post_id ): bool {
	if ( $nav_post_id <= 0 || false === strpos( $markup, 'navigation' ) ) {
		return false;
	}
	if ( ! function_exists( 'parse_blocks' ) ) {
		return 1 === preg_match( '/"ref"\s*:\s*"?' . $nav_post_id . '"?(?=\s*[,}])/', $markup );
	}
	$walk = static function ( array $list ) use ( &$walk, $nav_post_id ): bool {
		foreach ( $list as $block ) {
			if ( ! is_array( $block ) ) {
				continue;
			}
			if ( 'core/navigation' === ( $block['blockName'] ?? '' ) && (int) ( $block['attrs']['ref'] ?? 0 ) === $nav_post_id ) {
				return true;
			}
			if ( ! empty( $block['innerBlocks'] ) && is_array( $block['innerBlocks'] ) && $walk( $block['innerBlocks'] ) ) {
				return true;
			}
		}
		return false;
	};
	return $walk( parse_blocks( $markup ) );
}

/**
 * Resolve `<!-- wp:navigation {"ref":ID} /-->` and pattern/navigation references to portable markup.
 */
function gutendocs_resolve_portable_navigation_blocks( string $markup ): string {
	return gutendocs_resolve_portable_blocks( $markup, false );
}

function gutendocs_is_committable_site_editor_post( WP_Post $post ): bool {
	if ( ! gutendocs_is_active_block_theme() || 'publish' !== $post->post_status ) {
		return false;
	}
	if ( ( function_exists( 'gutendocs_is_importing' ) && gutendocs_is_importing() ) || ( defined( 'DOING_AUTOSAVE' ) && DOING_AUTOSAVE ) ) {
		return false;
	}
	return ! ( function_exists( 'wp_is_post_revision' ) && wp_is_post_revision( $post->ID ) )
		&& ! ( function_exists( 'wp_is_post_autosave' ) && wp_is_post_autosave( $post->ID ) );
}

function gutendocs_sanitize_theme_file_slug( string $slug ): ?string {
	$clean = strtolower( trim( $slug ) );
	return preg_match( '/^[a-z0-9][a-z0-9_-]*$/', $clean ) ? $clean : null;
}

function gutendocs_record_theme_or_settings_error( string $code, string $message, int $http_status, array $extra = array() ) {
	if ( function_exists( 'gutendocs_record_sync_error' ) && function_exists( 'gutendocs_sync_error' ) ) {
		$err = gutendocs_sync_error( $code, $message, $http_status, $extra );
		gutendocs_record_sync_error( $err );
		return $err;
	}
	if ( class_exists( 'WP_Error' ) ) {
		$data = array( 'status' => $http_status );
		if ( ! empty( $extra ) ) {
			$data['gutendocs'] = $extra;
		}
		$err                                  = new WP_Error( $code, $message, $data );
		$GLOBALS['gutendocs_last_sync_error'] = $err;
		return $err;
	}
	return null;
}

function gutendocs_persist_theme_files( array $files, array $settings = array() ): bool {
	if ( empty( $files ) && empty( $settings ) ) {
		return true;
	}
	$theme_slug = function_exists( 'get_stylesheet' ) ? (string) get_stylesheet() : 'gutendocs';
	$payload    = array( 'themeSlug' => $theme_slug, 'files' => $files );
	if ( ! empty( $settings ) ) {
		$payload['settings'] = $settings;
	}
	$reply  = gutendocs_ipc_request( 'save-theme', null, null, $payload, 15000 );
	$status = is_array( $reply ) ? (string) ( $reply['status'] ?? 'error' ) : 'error';
	if ( 'ok' === $status ) {
		if ( ! empty( $settings ) && empty( $reply['settingsSaved'] ) ) {
			gutendocs_record_theme_or_settings_error(
				'gutendocs_settings_save_failed',
				'Site settings could not be saved: runtime IPC did not confirm settings persistence.',
				500,
				array( 'themeSlug' => $theme_slug, 'status' => 'unconfirmed' )
			);
			return false;
		}
		return true;
	}

	$message     = is_array( $reply ) && ! empty( $reply['message'] )
		? (string) $reply['message']
		: ( ! empty( $settings )
			? 'Failed to save site settings to gutendocs.json.'
			: 'Failed to save theme files to the project directory.' );
	$http_status = 'invalid' === $status ? 422 : ( 'timeout' === $status ? 503 : 500 );
	$error_code  = ! empty( $settings ) ? 'gutendocs_settings_save_failed' : 'gutendocs_theme_save_failed';
	gutendocs_record_theme_or_settings_error(
		$error_code,
		$message,
		$http_status,
		array( 'themeSlug' => $theme_slug, 'status' => $status )
	);
	return false;
}

function gutendocs_decode_site_setting_text( string $value ): string {
	return function_exists( 'wp_specialchars_decode' )
		? wp_specialchars_decode( $value, ENT_QUOTES )
		: html_entity_decode( $value, ENT_QUOTES, 'UTF-8' );
}

function gutendocs_restore_site_settings_options( array $changed_options ): void {
	if ( isset( $changed_options['description'] ) ) {
		update_option( 'blogdescription', (string) $changed_options['description']['raw'] );
	}
	if ( isset( $changed_options['site_logo'] ) ) {
		if ( ! empty( $changed_options['site_logo']['exists'] ) ) {
			update_option( 'site_logo', (int) $changed_options['site_logo']['value'] );
		} else {
			delete_option( 'site_logo' );
		}
	}
}

function gutendocs_capture_site_settings_snapshot( $dispatch_result, WP_REST_Request $request, string $route = '', array $handler = array() ) {
	unset( $route, $handler );
	if (
		null !== $dispatch_result ||
		! gutendocs_is_active_block_theme() ||
		( function_exists( 'gutendocs_is_importing' ) && gutendocs_is_importing() )
	) {
		return $dispatch_result;
	}
	if ( '/wp/v2/settings' !== rtrim( (string) $request->get_route(), '/' ) ) {
		return $dispatch_result;
	}
	if ( ! in_array( strtoupper( (string) $request->get_method() ), array( 'POST', 'PUT', 'PATCH' ), true ) ) {
		return $dispatch_result;
	}
	$has_desc = $request->has_param( 'description' );
	$has_logo = $request->has_param( 'site_logo' );
	if ( ! $has_desc && ! $has_logo ) {
		return $dispatch_result;
	}

	$snapshot = array();
	if ( $has_desc ) {
		$raw_desc                = (string) get_option( 'blogdescription', '' );
		$snapshot['description'] = array(
			'raw'     => $raw_desc,
			'decoded' => gutendocs_decode_site_setting_text( $raw_desc ),
		);
	}
	if ( $has_logo ) {
		$raw_logo              = get_option( 'site_logo', false );
		$snapshot['site_logo'] = array(
			'exists' => false !== $raw_logo,
			'value'  => false !== $raw_logo ? (int) $raw_logo : 0,
		);
	}
	$GLOBALS['gutendocs_site_settings_snapshots'][ spl_object_id( $request ) ] = $snapshot;
	return $dispatch_result;
}

function gutendocs_persist_site_settings_after_rest( $response, array $handler, WP_REST_Request $request ) {
	unset( $handler );
	$req_id = spl_object_id( $request );
	if ( ! isset( $GLOBALS['gutendocs_site_settings_snapshots'][ $req_id ] ) ) {
		return $response;
	}
	$snapshot = $GLOBALS['gutendocs_site_settings_snapshots'][ $req_id ];
	unset( $GLOBALS['gutendocs_site_settings_snapshots'][ $req_id ] );

	$is_err = ( function_exists( 'is_wp_error' ) && is_wp_error( $response ) )
		|| ( is_object( $response ) && method_exists( $response, 'is_error' ) && $response->is_error() )
		|| ( is_object( $response ) && method_exists( $response, 'get_status' ) && (int) $response->get_status() >= 400 );
	if ( $is_err ) {
		return $response;
	}

	$settings_patch  = array();
	$changed_options = array();

	if ( isset( $snapshot['description'] ) ) {
		$after_raw     = (string) get_option( 'blogdescription', '' );
		$after_decoded = gutendocs_decode_site_setting_text( $after_raw );
		if ( $after_decoded !== $snapshot['description']['decoded'] ) {
			$changed_options['description'] = $snapshot['description'];
			$settings_patch['siteTagline']  = '' === trim( $after_decoded ) ? null : $after_decoded;
		}
	}

	if ( isset( $snapshot['site_logo'] ) ) {
		$after_logo = (int) get_option( 'site_logo', 0 );
		if ( $after_logo !== (int) $snapshot['site_logo']['value'] ) {
			$changed_options['site_logo'] = $snapshot['site_logo'];
			if ( $after_logo <= 0 ) {
				$settings_patch['logo'] = null;
			} else {
				$logo_rel = function_exists( 'gutendocs_resolve_managed_image_attachment_relpath' )
					? gutendocs_resolve_managed_image_attachment_relpath( $after_logo )
					: null;
				if ( null === $logo_rel ) {
					gutendocs_restore_site_settings_options( $changed_options );
					$err = gutendocs_record_theme_or_settings_error(
						'gutendocs_invalid_site_logo',
						'Site logo must be a local image file managed by Gutendocs.',
						400
					);
					return null !== $err ? $err : $response;
				}
				$settings_patch['logo'] = $logo_rel;
			}
		}
	}

	if ( empty( $settings_patch ) ) {
		return $response;
	}

	if ( ! gutendocs_persist_theme_files( array(), $settings_patch ) ) {
		gutendocs_restore_site_settings_options( $changed_options );
		if ( ! empty( $GLOBALS['gutendocs_last_sync_error'] ) && $GLOBALS['gutendocs_last_sync_error'] instanceof WP_Error ) {
			return $GLOBALS['gutendocs_last_sync_error'];
		}
	}
	return $response;
}

function gutendocs_persist_template_post( int $post_id, WP_Post $post, string $dir ): void {
	if ( ! gutendocs_is_committable_site_editor_post( $post ) || ! gutendocs_post_belongs_to_active_theme( $post_id ) ) {
		return;
	}
	$slug = gutendocs_sanitize_theme_file_slug( (string) $post->post_name );
	if ( null === $slug ) {
		return;
	}
	gutendocs_persist_theme_files(
		array(
			array(
				'path'    => $dir . '/' . $slug . '.html',
				'content' => gutendocs_resolve_portable_navigation_blocks( (string) $post->post_content ),
			),
		)
	);
}

function gutendocs_on_save_site_editor_template( int $post_id, WP_Post $post, bool $update ): void {
	unset( $update );
	gutendocs_persist_template_post( $post_id, $post, 'templates' );
}

function gutendocs_on_save_site_editor_template_part( int $post_id, WP_Post $post, bool $update ): void {
	unset( $update );
	gutendocs_persist_template_post( $post_id, $post, 'parts' );
}

function gutendocs_is_origin_keyed_preset_map( $value ): bool {
	if ( ! is_array( $value ) || empty( $value ) || array_is_list( $value ) ) {
		return false;
	}
	foreach ( $value as $key => $entries ) {
		if ( ! in_array( (string) $key, GUTENDOCS_THEME_JSON_ORIGINS, true ) || ! is_array( $entries ) ) {
			return false;
		}
	}
	return true;
}

function gutendocs_flatten_preset_items( $value ): array {
	if ( ! is_array( $value ) ) {
		return array();
	}
	if ( array_is_list( $value ) ) {
		return $value;
	}
	if ( ! gutendocs_is_origin_keyed_preset_map( $value ) ) {
		return array();
	}
	$items = array();
	foreach ( GUTENDOCS_THEME_JSON_ORIGINS as $origin ) {
		foreach ( (array) ( $value[ $origin ] ?? array() ) as $item ) {
			if ( is_array( $item ) ) {
				$items[] = $item;
			}
		}
	}
	return $items;
}

function gutendocs_merge_preset_collection( $base_value, $override_value ): array {
	$result      = array();
	$slug_to_idx = array();
	foreach ( array_merge( gutendocs_flatten_preset_items( $base_value ), gutendocs_flatten_preset_items( $override_value ) ) as $item ) {
		if ( ! is_array( $item ) ) {
			continue;
		}
		$slug = is_string( $item['slug'] ?? null ) && '' !== $item['slug'] ? $item['slug'] : null;
		if ( null !== $slug && isset( $slug_to_idx[ $slug ] ) ) {
			$result[ $slug_to_idx[ $slug ] ] = array_merge( $result[ $slug_to_idx[ $slug ] ], $item );
			continue;
		}
		if ( null !== $slug ) {
			$slug_to_idx[ $slug ] = count( $result );
		}
		$result[] = $item;
	}
	return $result;
}

function gutendocs_merge_settings_presets_node( array $base_node, array $override_node, array &$merged_node ): void {
	foreach ( GUTENDOCS_THEME_JSON_PRESET_PATHS as list( $group, $key ) ) {
		$b_val = $base_node[ $group ][ $key ] ?? null;
		$o_val = $override_node[ $group ][ $key ] ?? null;
		if ( gutendocs_is_origin_keyed_preset_map( $o_val ) ) {
			$merged_node[ $group ][ $key ] = gutendocs_merge_preset_collection( $b_val, $o_val );
		} elseif ( ( is_array( $o_val ) && empty( $o_val ) && is_array( $b_val ) && ! empty( $b_val ) )
			|| ( null === $o_val && gutendocs_is_origin_keyed_preset_map( $b_val ) ) ) {
			$merged_node[ $group ][ $key ] = gutendocs_flatten_preset_items( $b_val );
		}
	}
}

function gutendocs_apply_css_merge( array $override_styles, array &$merged_styles ): void {
	if ( ! array_key_exists( 'css', $override_styles ) ) {
		return;
	}
	$incoming = is_string( $override_styles['css'] ?? null )
		? trim( str_replace( "\r\n", "\n", $override_styles['css'] ) )
		: '';
	if ( '' === $incoming ) {
		unset( $merged_styles['css'] );
	} else {
		$merged_styles['css'] = $incoming;
	}
}

function gutendocs_merge_arrays_deep( array $base, array $override ): array {
	foreach ( $override as $k => $v ) {
		if ( is_array( $v ) ) {
			if ( empty( $v ) ) {
				if ( ! isset( $base[ $k ] ) || ( is_array( $base[ $k ] ) && ! array_is_list( $base[ $k ] ) ) ) {
					continue;
				}
			} elseif ( ! array_is_list( $v ) ) {
				if ( isset( $base[ $k ] ) && is_array( $base[ $k ] ) && ! array_is_list( $base[ $k ] ) ) {
					$base[ $k ] = gutendocs_merge_arrays_deep( $base[ $k ], $v );
					continue;
				}
				if ( ! isset( $base[ $k ] ) ) {
					$pruned = gutendocs_merge_arrays_deep( array(), $v );
					if ( ! empty( $pruned ) ) {
						$base[ $k ] = $pruned;
					}
					continue;
				}
			}
		}
		$base[ $k ] = $v;
	}
	return $base;
}

/**
 * Merge user global styles into disk `theme.json` while keeping file-schema validity:
 * leaves base CSS untouched when omitted, clears it when explicitly set to empty, stores non-empty
 * user CSS directly (matching WP 7.2's pre-filled Additional CSS), and flattens origin-keyed presets.
 */
function gutendocs_merge_theme_json_recursive( array $base, array $override ): array {
	unset( $base['isGlobalStylesUserThemeJSON'], $override['isGlobalStylesUserThemeJSON'] );
	$merged = gutendocs_merge_arrays_deep( $base, $override );

	if ( isset( $merged['settings'] ) && is_array( $merged['settings'] ) ) {
		$base_settings     = is_array( $base['settings'] ?? null ) ? $base['settings'] : array();
		$override_settings = is_array( $override['settings'] ?? null ) ? $override['settings'] : array();
		gutendocs_merge_settings_presets_node( $base_settings, $override_settings, $merged['settings'] );

		if ( isset( $merged['settings']['blocks'] ) && is_array( $merged['settings']['blocks'] ) ) {
			foreach ( $merged['settings']['blocks'] as $block_name => &$merged_block_settings ) {
				if ( is_array( $merged_block_settings ) ) {
					gutendocs_merge_settings_presets_node(
						is_array( $base_settings['blocks'][ $block_name ] ?? null ) ? $base_settings['blocks'][ $block_name ] : array(),
						is_array( $override_settings['blocks'][ $block_name ] ?? null ) ? $override_settings['blocks'][ $block_name ] : array(),
						$merged_block_settings
					);
				}
			}
			unset( $merged_block_settings );
		}
	}

	if ( isset( $override['styles'] ) && is_array( $override['styles'] ) ) {
		if ( ! isset( $merged['styles'] ) || ! is_array( $merged['styles'] ) ) {
			$merged['styles'] = array();
		}
		gutendocs_apply_css_merge( $override['styles'], $merged['styles'] );

		if ( isset( $override['styles']['blocks'] ) && is_array( $override['styles']['blocks'] ) ) {
			foreach ( $override['styles']['blocks'] as $block_name => $block_styles ) {
				if ( ! is_array( $block_styles ) || ! array_key_exists( 'css', $block_styles ) ) {
					continue;
				}
				if ( ! isset( $merged['styles']['blocks'][ $block_name ] ) || ! is_array( $merged['styles']['blocks'][ $block_name ] ) ) {
					$merged['styles']['blocks'][ $block_name ] = array();
				}
				gutendocs_apply_css_merge( $block_styles, $merged['styles']['blocks'][ $block_name ] );
				if ( empty( $merged['styles']['blocks'][ $block_name ] ) ) {
					unset( $merged['styles']['blocks'][ $block_name ] );
				}
			}
		}
	}

	if ( isset( $merged['styles']['blocks'] ) && empty( $merged['styles']['blocks'] ) ) {
		unset( $merged['styles']['blocks'] );
	}
	if ( isset( $merged['styles'] ) && empty( $merged['styles'] ) ) {
		unset( $merged['styles'] );
	}
	if ( isset( $merged['settings'] ) && empty( $merged['settings'] ) ) {
		unset( $merged['settings'] );
	}
	if ( is_string( $base['$schema'] ?? null ) && '' !== $base['$schema'] ) {
		$merged['$schema'] = $base['$schema'];
	}
	$merged['version'] = max( 3, (int) ( $base['version'] ?? 0 ), (int) ( $override['version'] ?? 0 ) );
	return $merged;
}

function gutendocs_has_non_empty_value( $data ): bool {
	if ( ! is_array( $data ) ) {
		return null !== $data;
	}
	foreach ( $data as $value ) {
		if ( gutendocs_has_non_empty_value( $value ) ) {
			return true;
		}
	}
	return false;
}

function gutendocs_on_save_site_editor_global_styles( int $post_id, WP_Post $post, bool $update ): void {
	unset( $update );
	if ( ! gutendocs_is_committable_site_editor_post( $post ) || ! gutendocs_post_belongs_to_active_theme( $post_id ) ) {
		return;
	}
	$user_styles = json_decode( (string) $post->post_content, true );
	if ( ! is_array( $user_styles ) ) {
		return;
	}
	unset( $user_styles['isGlobalStylesUserThemeJSON'] );

	if ( ! gutendocs_has_non_empty_value( array_diff_key( $user_styles, array( 'version' => true, '$schema' => true ) ) ) ) {
		return;
	}

	$theme_json_path = get_stylesheet_directory() . '/theme.json';
	$base            = array( '$schema' => 'https://schemas.wp.org/trunk/theme.json', 'version' => 3 );
	if ( is_file( $theme_json_path ) && is_readable( $theme_json_path ) ) {
		$decoded = json_decode( (string) file_get_contents( $theme_json_path ), true );
		if ( is_array( $decoded ) ) {
			$base = $decoded;
		}
	}
	$merged = gutendocs_merge_theme_json_recursive( $base, $user_styles );
	if ( empty( $merged['$schema'] ) || ! is_string( $merged['$schema'] ) ) {
		$merged = array( '$schema' => 'https://schemas.wp.org/trunk/theme.json' ) + $merged;
	}

	$flags   = JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE;
	$encoded = function_exists( 'wp_json_encode' ) ? wp_json_encode( $merged, $flags ) : json_encode( $merged, $flags );
	if ( ! is_string( $encoded ) ) {
		return;
	}
	gutendocs_persist_theme_files( array( array( 'path' => 'theme.json', 'content' => $encoded . "\n" ) ) );
}

/**
 * When a `wp_navigation` post is updated, re-persist any active-theme templates/parts
 * AND any managed Markdown documents (pages, posts, patterns, custom types) referencing it.
 */
function gutendocs_on_save_site_editor_navigation( int $post_id, WP_Post $post, bool $update ): void {
	unset( $update );
	if ( ! gutendocs_is_committable_site_editor_post( $post ) ) {
		return;
	}
	if ( function_exists( 'get_block_templates' ) ) {
		$active_theme = function_exists( 'get_stylesheet' ) ? (string) get_stylesheet() : '';
		$files        = array();
		foreach ( array( 'wp_template' => 'templates', 'wp_template_part' => 'parts' ) as $type => $dir ) {
			foreach ( get_block_templates( array(), $type ) as $template ) {
				if ( ! is_object( $template ) || 'plugin' === (string) ( $template->source ?? '' ) ) {
					continue;
				}
				if ( '' !== $active_theme && ! empty( $template->theme ) && (string) $template->theme !== $active_theme ) {
					continue;
				}
				$slug    = gutendocs_sanitize_theme_file_slug( (string) ( $template->slug ?? '' ) );
				$content = (string) ( $template->content ?? '' );
				if ( null !== $slug && gutendocs_markup_references_navigation_ref( $content, $post_id ) ) {
					$files[] = array(
						'path'    => $dir . '/' . $slug . '.html',
						'content' => gutendocs_resolve_portable_navigation_blocks( $content ),
					);
				}
			}
		}
		gutendocs_persist_theme_files( $files );
	}

	if (
		function_exists( 'gutendocs_managed_post_types' ) &&
		function_exists( 'gutendocs_valid_document_statuses' ) &&
		function_exists( 'gutendocs_persist_post_save' )
	) {
		$types    = gutendocs_managed_post_types();
		$statuses = gutendocs_valid_document_statuses();
		$hosts    = array();
		global $wpdb;
		if ( is_object( $wpdb ) && ! empty( $wpdb->posts ) && ! empty( $wpdb->postmeta ) && method_exists( $wpdb, 'get_col' ) && method_exists( $wpdb, 'prepare' ) && function_exists( 'get_post' ) ) {
			$t_ph = implode( ', ', array_fill( 0, count( $types ), '%s' ) );
			$s_ph = implode( ', ', array_fill( 0, count( $statuses ), '%s' ) );
			$ids  = $wpdb->get_col(
				$wpdb->prepare(
					"SELECT p.ID FROM {$wpdb->posts} p INNER JOIN {$wpdb->postmeta} mk ON mk.post_id = p.ID AND mk.meta_key = '_gutendocs_key' AND mk.meta_value != '' WHERE p.post_type IN ($t_ph) AND p.post_status IN ($s_ph) AND p.post_content LIKE %s ORDER BY p.ID ASC",
					...array_merge( $types, $statuses, array( '%wp:navigation%' ) )
				)
			);
			$hosts = array_filter( array_map( static fn( $id ) => get_post( (int) $id ), (array) $ids ), static fn( $p ): bool => $p instanceof WP_Post );
		} elseif ( function_exists( 'get_posts' ) ) {
			$hosts = get_posts(
				array( 'post_type' => $types, 'post_status' => $statuses, 'posts_per_page' => -1, 'meta_key' => '_gutendocs_key', 'orderby' => 'ID', 'order' => 'ASC', 'update_post_term_cache' => false, 'suppress_filters' => true )
			);
		}
		$updated_hosts = array();
		foreach ( (array) $hosts as $host ) {
			if ( ! $host instanceof WP_Post ) {
				continue;
			}
			if ( ! gutendocs_markup_references_navigation_ref( (string) $host->post_content, $post_id ) ) {
				continue;
			}
			$host_hash = (string) get_post_meta( (int) $host->ID, '_gutendocs_base_hash', true );
			gutendocs_persist_post_save(
				$host,
				'' !== $host_hash ? array( 'base_hash' => $host_hash ) : array()
			);
			$next_hash = (string) get_post_meta( (int) $host->ID, '_gutendocs_base_hash', true );
			if ( '' !== $next_hash ) {
				$updated_hosts[] = array(
					'id'       => (int) $host->ID,
					'postType' => (string) $host->post_type,
					'baseHash' => $next_hash,
				);
			}
		}
		if ( ! empty( $updated_hosts ) ) {
			$GLOBALS['gutendocs_nav_updated_hosts'] = $updated_hosts;
		}
	}
}

function gutendocs_rest_attach_nav_updated_hosts( WP_REST_Response $response, WP_Post $post, ?WP_REST_Request $request = null ): WP_REST_Response {
	unset( $post, $request );
	if ( empty( $GLOBALS['gutendocs_nav_updated_hosts'] ) || ! is_array( $GLOBALS['gutendocs_nav_updated_hosts'] ) ) {
		return $response;
	}
	$updated_hosts = $GLOBALS['gutendocs_nav_updated_hosts'];
	unset( $GLOBALS['gutendocs_nav_updated_hosts'] );
	$data = $response->get_data();
	if ( is_array( $data ) ) {
		$data['gutendocs'] = array_merge(
			is_array( $data['gutendocs'] ?? null ) ? $data['gutendocs'] : array(),
			array( 'updatedHosts' => $updated_hosts )
		);
		$response->set_data( $data );
	}
	return $response;
}
