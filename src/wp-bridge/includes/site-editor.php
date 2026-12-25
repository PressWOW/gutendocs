<?php
/**
 * Gutendocs Bridge - Native Site Editor Theme File Persistence
 *
 * License: CC0-1.0
 * SPDX-License-Identifier: CC0-1.0
 *
 * Captures committed Site Editor saves (templates, template parts, navigation, and global styles)
 * into project-owned theme files via IPC, and clears stale DB overrides on startup so current
 * project theme files remain authoritative across rebuilds and clean checkouts.
 */

defined( 'ABSPATH' ) || exit;

function gutendocs_register_site_editor_hooks(): void {
	add_action( 'save_post_wp_template', 'gutendocs_on_save_site_editor_template', 20, 3 );
	add_action( 'save_post_wp_template_part', 'gutendocs_on_save_site_editor_template_part', 20, 3 );
	add_action( 'save_post_wp_global_styles', 'gutendocs_on_save_site_editor_global_styles', 20, 3 );
	add_action( 'save_post_wp_navigation', 'gutendocs_on_save_site_editor_navigation', 20, 3 );
}

/**
 * Strip local editor origins (e.g. http://127.0.0.1:4123/about/) to portable site-root paths.
 */
function gutendocs_normalize_portable_theme_markup( string $markup ): string {
	$home = rtrim( (string) home_url(), '/' );
	if ( '' !== $home ) {
		$markup = str_replace( $home . '/', '/', $markup );
		$markup = str_replace( $home, '/', $markup );
	}
	$markup = preg_replace( '#https?://(?:127\.0\.0\.1|localhost)(?::\d+)?/#i', '/', $markup );
	return is_string( $markup ) ? $markup : '';
}

/**
 * Resolve `<!-- wp:navigation {"ref":ID} /-->` references to portable inline block markup
 * so exported themes and fresh WordPress installs do not depend on SQLite post IDs.
 */
function gutendocs_resolve_portable_navigation_blocks( string $markup ): string {
	if ( ! function_exists( 'parse_blocks' ) || ! function_exists( 'serialize_blocks' ) ) {
		return gutendocs_normalize_portable_theme_markup( $markup );
	}
	$blocks = parse_blocks( $markup );
	$walk   = static function ( array $list ) use ( &$walk ): array {
		foreach ( $list as &$block ) {
			if ( ! is_array( $block ) ) {
				continue;
			}
			if ( ( $block['blockName'] ?? '' ) === 'core/navigation' && ! empty( $block['attrs']['ref'] ) ) {
				$nav_post = get_post( (int) $block['attrs']['ref'] );
				unset( $block['attrs']['ref'] );
				if ( $nav_post instanceof WP_Post && 'wp_navigation' === $nav_post->post_type ) {
					$inner = parse_blocks( (string) $nav_post->post_content );
					$inner = $walk( $inner );
					$block['innerBlocks']  = $inner;
					$block['innerContent'] = array_fill( 0, count( $inner ), null );
					$block['innerHTML']    = '';
				}
			} elseif ( ! empty( $block['innerBlocks'] ) && is_array( $block['innerBlocks'] ) ) {
				$block['innerBlocks'] = $walk( $block['innerBlocks'] );
			}
		}
		unset( $block );
		return $list;
	};
	$resolved = serialize_blocks( $walk( $blocks ) );
	return gutendocs_normalize_portable_theme_markup( $resolved );
}

function gutendocs_is_committable_site_editor_post( WP_Post $post ): bool {
	if ( gutendocs_is_importing() || ( defined( 'DOING_AUTOSAVE' ) && DOING_AUTOSAVE ) ) {
		return false;
	}
	if ( wp_is_post_revision( $post->ID ) || wp_is_post_autosave( $post->ID ) ) {
		return false;
	}
	return 'publish' === $post->post_status;
}

function gutendocs_sanitize_theme_file_slug( string $slug ): ?string {
	$clean = strtolower( trim( $slug ) );
	return preg_match( '/^[a-z0-9][a-z0-9_-]*$/', $clean ) ? $clean : null;
}

function gutendocs_persist_theme_files( array $files ): void {
	if ( empty( $files ) ) {
		return;
	}
	gutendocs_ipc_request(
		'save-theme',
		null,
		null,
		array(
			'themeSlug' => get_stylesheet(),
			'files'     => $files,
		),
		15000
	);
}

function gutendocs_on_save_site_editor_template( int $post_id, WP_Post $post, bool $update ): void {
	unset( $post_id, $update );
	if ( ! gutendocs_is_committable_site_editor_post( $post ) ) {
		return;
	}
	$slug = gutendocs_sanitize_theme_file_slug( (string) $post->post_name );
	if ( null === $slug ) {
		return;
	}
	$content = gutendocs_resolve_portable_navigation_blocks( (string) $post->post_content );
	gutendocs_persist_theme_files(
		array(
			array( 'path' => 'templates/' . $slug . '.html', 'content' => $content ),
		)
	);
}

function gutendocs_on_save_site_editor_template_part( int $post_id, WP_Post $post, bool $update ): void {
	unset( $post_id, $update );
	if ( ! gutendocs_is_committable_site_editor_post( $post ) ) {
		return;
	}
	$slug = gutendocs_sanitize_theme_file_slug( (string) $post->post_name );
	if ( null === $slug ) {
		return;
	}
	$content = gutendocs_resolve_portable_navigation_blocks( (string) $post->post_content );
	gutendocs_persist_theme_files(
		array(
			array( 'path' => 'parts/' . $slug . '.html', 'content' => $content ),
		)
	);
}

function gutendocs_merge_theme_json_recursive( array $base, array $override ): array {
	foreach ( $override as $k => $v ) {
		if ( is_array( $v ) && isset( $base[ $k ] ) && is_array( $base[ $k ] ) && ! array_is_list( $v ) && ! array_is_list( $base[ $k ] ) ) {
			$base[ $k ] = gutendocs_merge_theme_json_recursive( $base[ $k ], $v );
		} else {
			$base[ $k ] = $v;
		}
	}
	return $base;
}

function gutendocs_on_save_site_editor_global_styles( int $post_id, WP_Post $post, bool $update ): void {
	unset( $post_id, $update );
	if ( ! gutendocs_is_committable_site_editor_post( $post ) ) {
		return;
	}
	$user_styles = json_decode( (string) $post->post_content, true );
	if ( ! is_array( $user_styles ) ) {
		return;
	}
	unset( $user_styles['isGlobalStylesUserThemeJSON'] );

	$theme_json_path = get_stylesheet_directory() . '/theme.json';
	$base            = array( '$schema' => 'https://schemas.wp.org/trunk/theme.json', 'version' => 3 );
	if ( is_file( $theme_json_path ) && is_readable( $theme_json_path ) ) {
		$decoded = json_decode( (string) file_get_contents( $theme_json_path ), true );
		if ( is_array( $decoded ) ) {
			$base = $decoded;
		}
	}
	$merged  = gutendocs_merge_theme_json_recursive( $base, $user_styles );
	$encoded = wp_json_encode( $merged, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES );
	if ( ! is_string( $encoded ) ) {
		return;
	}
	gutendocs_persist_theme_files(
		array(
			array( 'path' => 'theme.json', 'content' => $encoded . "\n" ),
		)
	);
}

/**
 * When a `wp_navigation` post is updated, re-persist any templates/parts referencing it
 * so their portable inline navigation markup stays up to date on disk.
 */
function gutendocs_on_save_site_editor_navigation( int $post_id, WP_Post $post, bool $update ): void {
	unset( $update );
	if ( ! gutendocs_is_committable_site_editor_post( $post ) ) {
		return;
	}
	$files = array();
	foreach ( array( 'wp_template' => 'templates', 'wp_template_part' => 'parts' ) as $type => $dir ) {
		$items = get_posts(
			array(
				'post_type'      => $type,
				'post_status'    => 'publish',
				'posts_per_page' => -1,
			)
		);
		foreach ( $items as $item ) {
			if ( ! $item instanceof WP_Post ) {
				continue;
			}
			if ( false === strpos( (string) $item->post_content, '"ref":' . $post_id ) ) {
				continue;
			}
			$slug = gutendocs_sanitize_theme_file_slug( (string) $item->post_name );
			if ( null !== $slug ) {
				$files[] = array(
					'path'    => $dir . '/' . $slug . '.html',
					'content' => gutendocs_resolve_portable_navigation_blocks( (string) $item->post_content ),
				);
			}
		}
	}
	if ( ! empty( $files ) ) {
		gutendocs_persist_theme_files( $files );
	}
}
