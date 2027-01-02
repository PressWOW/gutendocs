<?php
/**
 * Gutendocs Bridge - Single Metadata Projection, Featured Images, and Deferred REST Write-Through
 */

defined( 'ABSPATH' ) || exit;

require_once __DIR__ . '/portable-refs.php';

function gutendocs_register_document_metadata_hooks(): void {
	add_action( 'after_setup_theme', static fn() => add_theme_support( 'post-thumbnails' ), 20 );
	add_action( 'init', 'gutendocs_enable_managed_post_type_supports', 100 );
	add_action( 'init', 'gutendocs_register_override_post_meta', 101 );
	add_action( 'init', 'gutendocs_register_footnotes_post_meta', 101 );
	add_filter( 'wp_get_attachment_url', 'gutendocs_filter_staged_attachment_url', 20, 2 );
	add_filter( 'attachment_link', 'gutendocs_filter_staged_attachment_url', 20, 2 );
	add_filter( 'get_pages', 'gutendocs_apply_nav_titles_to_pages', 20, 1 );
	if ( function_exists( 'gutendocs_register_runtime_block_guards' ) ) {
		gutendocs_register_runtime_block_guards();
	}

	if ( 'edit' === gutendocs_bridge_mode() ) {
		add_action( 'enqueue_block_editor_assets', 'gutendocs_enqueue_document_panel_assets' );
		add_action( 'init', 'gutendocs_register_rest_metadata_hooks', 101 );
		add_filter( 'intermediate_image_sizes_advanced', '__return_empty_array', 99 );
		add_filter( 'big_image_size_threshold', '__return_false', 99 );
	}
}

function gutendocs_enable_managed_post_type_supports(): void {
	if ( ! current_theme_supports( 'post-thumbnails' ) ) {
		add_theme_support( 'post-thumbnails' );
	}
	$public_types = gutendocs_public_post_types();
	foreach ( gutendocs_managed_post_types() as $post_type ) {
		if ( post_type_exists( $post_type ) ) {
			add_post_type_support( $post_type, 'custom-fields' );
			if ( in_array( $post_type, $public_types, true ) ) {
				add_post_type_support( $post_type, 'thumbnail' );
			}
		}
	}
}

function gutendocs_override_field_cache(): array {
	static $raw_fields = null;
	static $cached     = null;
	$fields            = (array) ( gutendocs_bridge_config()['metadataFields'] ?? array() );
	if ( null !== $cached && $raw_fields === $fields ) {
		return $cached;
	}
	$descriptors = array();
	$list_paths  = array();
	foreach ( $fields as $desc ) {
		if ( is_array( $desc ) && ! empty( $desc['path'] ) && 'override' === ( $desc['binding']['kind'] ?? '' ) ) {
			$descriptors[] = $desc;
			if ( 'string[]' === ( $desc['type'] ?? '' ) ) {
				$list_paths[] = (string) $desc['path'];
			}
		}
	}
	$raw_fields = $fields;
	$cached     = array(
		'descriptors' => $descriptors,
		'list_paths'  => empty( $list_paths ) ? array( 'aliases' ) : $list_paths,
	);
	return $cached;
}

function gutendocs_override_field_descriptors(): array {
	return gutendocs_override_field_cache()['descriptors'];
}

function gutendocs_override_list_paths(): array {
	return gutendocs_override_field_cache()['list_paths'];
}

function gutendocs_build_overrides_rest_schema(): array {
	$obj_schema = array( 'type' => 'object', 'additionalProperties' => false, 'properties' => array() );
	$schema     = $obj_schema;
	foreach ( gutendocs_override_field_descriptors() as $desc ) {
		$type = (string) ( $desc['type'] ?? 'string' );
		$leaf = 'string[]' === $type
			? array( 'type' => 'array', 'items' => array( 'type' => 'string' ) )
			: array( 'type' => in_array( $type, array( 'boolean', 'integer' ), true ) ? $type : 'string' );
		$segs = explode( '.', (string) $desc['path'] );
		$cur  = &$schema;
		$last = count( $segs ) - 1;
		for ( $i = 0; $i < $last; $i++ ) {
			$seg = $segs[ $i ];
			$cur['properties'][ $seg ] ??= $obj_schema;
			$cur = &$cur['properties'][ $seg ];
		}
		$cur['properties'][ $segs[ $last ] ] = $leaf;
		unset( $cur );
	}
	return $schema;
}

function gutendocs_walk_overrides_map( $value, array $lists, string $prefix, bool $for_json ) {
	if ( is_object( $value ) ) {
		$value = json_decode( wp_json_encode( $value ), true );
	}
	if ( ! is_array( $value ) || ( $for_json && empty( $value ) ) ) {
		return $for_json ? (object) array() : array();
	}
	$out = array();
	foreach ( $value as $key => $item ) {
		if ( ! is_string( $key ) || '' === $key || ( ! $for_json && null === $item ) ) {
			continue;
		}
		$path = '' === $prefix ? $key : $prefix . '.' . $key;
		if ( in_array( $path, $lists, true ) ) {
			if ( is_array( $item ) ) {
				$out[ $key ] = array_values( $item );
			} elseif ( $for_json ) {
				$out[ $key ] = array();
			}
		} elseif ( is_array( $item ) || is_object( $item ) ) {
			$nested = gutendocs_walk_overrides_map( $item, $lists, $path, $for_json );
			if ( $for_json || ! empty( $nested ) ) {
				$out[ $key ] = $nested;
			}
		} else {
			$out[ $key ] = $item;
		}
	}
	return $for_json && empty( $out ) ? (object) array() : $out;
}

function gutendocs_sanitize_overrides_meta( $value, ?array $list_paths = null ): array {
	return gutendocs_walk_overrides_map( $value, $list_paths ?? gutendocs_override_list_paths(), '', false );
}

function gutendocs_encode_map_for_json( $value, ?array $list_paths = null ) {
	return gutendocs_walk_overrides_map( $value, $list_paths ?? array(), '', true );
}

function gutendocs_register_override_post_meta(): void {
	$schema = gutendocs_build_overrides_rest_schema();
	foreach ( gutendocs_public_post_types() as $post_type ) {
		if ( ! post_type_exists( $post_type ) ) {
			continue;
		}
		register_post_meta(
			$post_type,
			'_gutendocs_overrides',
			array(
				'type'              => 'object',
				'single'            => true,
				'default'           => array(),
				'sanitize_callback' => static fn( $val ): array => gutendocs_sanitize_overrides_meta( $val ),
				'auth_callback'     => static fn( bool $a, string $k, int $id ): bool => current_user_can( 'edit_post', $id ),
				'show_in_rest'      => array(
					'schema'           => $schema,
					'prepare_callback' => static fn( $val ) => gutendocs_encode_map_for_json(
						gutendocs_sanitize_overrides_meta( $val ),
						gutendocs_override_list_paths()
					),
				),
			)
		);
	}
}

function gutendocs_register_footnotes_post_meta(): void {
	foreach ( gutendocs_managed_post_types() as $post_type ) {
		if ( ! post_type_exists( $post_type ) || ( function_exists( 'registered_meta_key_exists' ) && registered_meta_key_exists( 'post', 'footnotes', $post_type ) ) ) {
			continue;
		}
		register_post_meta(
			$post_type,
			'footnotes',
			array(
				'show_in_rest'      => true,
				'single'            => true,
				'type'              => 'string',
				'revisions_enabled' => function_exists( 'post_type_supports' ) ? post_type_supports( $post_type, 'revisions' ) : true,
			)
		);
	}
}

function gutendocs_encode_media_relpath( string $rel_path ): string {
	$normalized = ltrim( str_replace( '\\', '/', $rel_path ), '/' );
	return implode( '/', array_map( 'rawurlencode', explode( '/', $normalized ) ) );
}

function gutendocs_normalize_safe_media_relpath( string $rel_path ): ?string {
	if (
		'' === $rel_path ||
		trim( $rel_path ) !== $rel_path ||
		false !== strpos( $rel_path, "\0" ) ||
		preg_match( '/^(?:[a-z][a-z0-9+.-]*:|[a-zA-Z]:)/i', $rel_path )
	) {
		return null;
	}
	$norm = ltrim( str_replace( '\\', '/', $rel_path ), '/' );
	if ( '' === $norm || false !== strpos( $norm, '//' ) ) {
		return null;
	}
	$segs = explode( '/', $norm );
	foreach ( $segs as $seg ) {
		if ( '' === $seg || '.' === $seg[0] ) {
			return null;
		}
	}
	$ext = strtolower( (string) pathinfo( $norm, PATHINFO_EXTENSION ) );
	return ( '' === $ext || 'php' === $ext || 'md' === $ext ) ? null : implode( '/', $segs );
}

function gutendocs_media_relpath_url( string $rel_path ): string {
	$base = rtrim( (string) ( gutendocs_bridge_config()['mediaBasePath'] ?? '/wp-content/gutendocs-media' ), '/' );
	return home_url( $base . '/' . gutendocs_encode_media_relpath( $rel_path ) );
}

function gutendocs_filter_staged_attachment_url( string $url, int $attachment_id ): string {
	$rel = (string) get_post_meta( $attachment_id, '_gutendocs_media_relpath', true );
	return '' === $rel ? $url : gutendocs_media_relpath_url( $rel );
}

function gutendocs_resolve_managed_image_attachment_relpath( int $attachment_id ): ?string {
	if ( $attachment_id <= 0 ) {
		return null;
	}
	$att      = get_post( $attachment_id );
	$is_image = $att instanceof WP_Post &&
		'attachment' === $att->post_type &&
		( ( function_exists( 'wp_attachment_is_image' ) && wp_attachment_is_image( $attachment_id ) )
			|| 0 === strpos( (string) $att->post_mime_type, 'image/' ) );
	return $is_image
		? gutendocs_normalize_safe_media_relpath( (string) get_post_meta( $attachment_id, '_gutendocs_media_relpath', true ) )
		: null;
}

function gutendocs_detect_media_mime_type( string $safe_rel ): string {
	$ext          = strtolower( (string) pathinfo( $safe_rel, PATHINFO_EXTENSION ) );
	static $extra = array(
		'png'   => 'image/png',
		'jpg'   => 'image/jpeg',
		'jpeg'  => 'image/jpeg',
		'gif'   => 'image/gif',
		'webp'  => 'image/webp',
		'avif'  => 'image/avif',
		'svg'   => 'image/svg+xml',
		'json'  => 'application/json',
		'xml'   => 'application/xml',
		'woff'  => 'font/woff',
		'woff2' => 'font/woff2',
	);
	if ( isset( $extra[ $ext ] ) ) {
		return $extra[ $ext ];
	}
	if ( function_exists( 'wp_check_filetype' ) ) {
		$mimes   = function_exists( 'wp_get_mime_types' ) ? wp_get_mime_types() : null;
		$checked = wp_check_filetype( basename( $safe_rel ), $mimes );
		if ( ! empty( $checked['type'] ) && is_string( $checked['type'] ) ) {
			return $checked['type'];
		}
	}
	return 'application/octet-stream';
}

function gutendocs_format_attachment_metadata( $current, string $rel, int $filesize = 0 ): array {
	$next          = is_array( $current ) ? $current : array();
	$next['file']  = $rel;
	$next['sizes'] = is_array( $next['sizes'] ?? null ) ? $next['sizes'] : array();
	if ( $filesize > 0 ) {
		$next['filesize'] = $filesize;
	}
	return $next;
}

function gutendocs_ensure_media_attachment( string $docs_rel_path, int $parent_post_id = 0, array $options = array() ): int {
	$safe_rel = gutendocs_normalize_safe_media_relpath( $docs_rel_path );
	if ( null === $safe_rel ) {
		return 0;
	}

	$mime = gutendocs_detect_media_mime_type( $safe_rel );
	if ( ! empty( $options['require_image'] ) && 0 !== strpos( $mime, 'image/' ) ) {
		return 0;
	}

	if ( empty( $options['skip_lookup'] ) ) {
		if ( ! isset( $GLOBALS['gutendocs_media_by_rel'] ) || ! is_array( $GLOBALS['gutendocs_media_by_rel'] ) ) {
			$GLOBALS['gutendocs_media_by_rel'] = array();
			$found                             = get_posts(
				array(
					'post_type'        => 'attachment',
					'post_status'      => 'any',
					'posts_per_page'   => -1,
					'fields'           => 'ids',
					'meta_key'         => '_gutendocs_media_relpath',
					'orderby'          => 'ID',
					'order'            => 'ASC',
					'suppress_filters' => true,
				)
			);
			$ids = array_values( array_filter( array_map( static fn( $item ): int => $item instanceof WP_Post ? (int) $item->ID : (int) $item, $found ) ) );
			if ( ! empty( $ids ) && function_exists( 'update_meta_cache' ) ) {
				update_meta_cache( 'post', $ids );
			}
			foreach ( $ids as $id ) {
				$stored_rel = (string) get_post_meta( $id, '_gutendocs_media_relpath', true );
				if ( '' !== $stored_rel ) {
					$GLOBALS['gutendocs_media_by_rel'][ $stored_rel ] ??= $id;
				}
			}
		}
		$cached_id = (int) ( $GLOBALS['gutendocs_media_by_rel'][ $safe_rel ] ?? 0 );
		if ( $cached_id > 0 ) {
			if ( ! function_exists( 'get_post' ) || get_post( $cached_id ) instanceof WP_Post ) {
				return $cached_id;
			}
			unset( $GLOBALS['gutendocs_media_by_rel'][ $safe_rel ] );
		}
	}

	$postarr = array(
		'post_mime_type' => $mime,
		'post_title'     => sanitize_text_field( (string) pathinfo( basename( $safe_rel ), PATHINFO_FILENAME ) ),
		'post_content'   => '',
		'post_status'    => 'inherit',
		'guid'           => gutendocs_media_relpath_url( $safe_rel ),
	);
	$author_id = function_exists( 'get_current_user_id' ) ? (int) get_current_user_id() : 0;
	if ( $author_id <= 0 && function_exists( 'gutendocs_find_local_admin_id' ) ) {
		$author_id = (int) gutendocs_find_local_admin_id();
	}
	if ( $author_id > 0 ) {
		$postarr['post_author'] = $author_id;
	}

	$att = wp_insert_attachment( $postarr, $safe_rel, $parent_post_id, true );
	if ( is_wp_error( $att ) || (int) $att <= 0 ) {
		return 0;
	}
	$att_id   = (int) $att;
	$filesize = isset( $options['filesize'] ) && is_numeric( $options['filesize'] ) ? (int) $options['filesize'] : 0;
	update_post_meta( $att_id, '_gutendocs_media_relpath', $safe_rel );
	wp_update_attachment_metadata( $att_id, gutendocs_format_attachment_metadata( null, $safe_rel, $filesize ) );
	if ( isset( $GLOBALS['gutendocs_media_by_rel'] ) && is_array( $GLOBALS['gutendocs_media_by_rel'] ) ) {
		$GLOBALS['gutendocs_media_by_rel'][ $safe_rel ] = $att_id;
	}
	return $att_id;
}

function gutendocs_nested_get( array $data, string $dot_path ) {
	$cursor = $data;
	foreach ( explode( '.', $dot_path ) as $seg ) {
		if ( ! is_array( $cursor ) || ! array_key_exists( $seg, $cursor ) ) {
			return null;
		}
		$cursor = $cursor[ $seg ];
	}
	return $cursor;
}

function gutendocs_nested_set( array &$data, string $dot_path, $value ): void {
	$segments = explode( '.', $dot_path );
	$cursor   = &$data;
	$last     = count( $segments ) - 1;
	for ( $i = 0; $i < $last; $i++ ) {
		$seg = $segments[ $i ];
		if ( ! isset( $cursor[ $seg ] ) || ! is_array( $cursor[ $seg ] ) ) {
			$cursor[ $seg ] = array();
		}
		$cursor = &$cursor[ $seg ];
	}
	$cursor[ $segments[ $last ] ] = $value;
	unset( $cursor );
}

function gutendocs_split_key( string $key ): array {
	$slash = strpos( $key, '/' );
	if ( false === $slash ) {
		return array( 'folder' => '', 'stem' => $key );
	}
	return array(
		'folder' => substr( $key, 0, $slash ),
		'stem'   => substr( $key, $slash + 1 ),
	);
}

function gutendocs_content_type_by_folder( string $folder ): ?array {
	static $raw_types = null;
	static $by_folder = null;
	$types            = (array) ( gutendocs_bridge_config()['contentTypes'] ?? array() );
	if ( null === $by_folder || $raw_types !== $types ) {
		$raw_types = $types;
		$by_folder = array();
		foreach ( $types as $ct_def ) {
			if ( is_array( $ct_def ) && isset( $ct_def['folder'] ) && '' !== (string) $ct_def['folder'] ) {
				$by_folder[ (string) $ct_def['folder'] ] = $ct_def;
			}
		}
	}
	return $by_folder[ $folder ] ?? null;
}

function gutendocs_get_post_meta_if_set( int $post_id, string $meta_key ): ?string {
	if ( function_exists( 'metadata_exists' ) ) {
		return metadata_exists( 'post', $post_id, $meta_key )
			? (string) get_post_meta( $post_id, $meta_key, true )
			: null;
	}
	$value = get_post_meta( $post_id, $meta_key, true );
	return is_string( $value ) && '' !== $value ? $value : null;
}

function gutendocs_delete_post_meta_if_present( int $post_id, string $meta_key ): void {
	if ( function_exists( 'metadata_exists' ) ) {
		if ( metadata_exists( 'post', $post_id, $meta_key ) ) {
			delete_post_meta( $post_id, $meta_key );
		}
		return;
	}
	$existing = get_post_meta( $post_id, $meta_key, true );
	if ( '' !== $existing && array() !== $existing ) {
		delete_post_meta( $post_id, $meta_key );
	}
}

function gutendocs_get_confirmed_snapshot( int $post_id ): array {
	$post        = function_exists( 'get_post' ) ? get_post( $post_id ) : null;
	$entry_title = $post instanceof WP_Post ? (string) $post->post_title : '';
	$key_parts   = gutendocs_split_key( (string) get_post_meta( $post_id, '_gutendocs_key', true ) );
	$folder      = '' !== $key_parts['folder']
		? $key_parts['folder']
		: ( $post instanceof WP_Post && function_exists( 'gutendocs_folder_for_post_type' )
			? (string) ( gutendocs_folder_for_post_type( $post->post_type ) ?? '' )
			: '' );

	$overrides      = gutendocs_sanitize_overrides_meta( get_post_meta( $post_id, '_gutendocs_overrides', true ) );
	$config         = gutendocs_bridge_config();
	$defaults       = is_array( $config['defaults'] ?? null ) ? $config['defaults'] : array();
	$site_title     = is_string( $config['siteTitle'] ?? null ) ? $config['siteTitle'] : '';
	$pat_title_meta = gutendocs_get_post_meta_if_set( $post_id, '_gutendocs_pattern_title' );
	$ct_def         = '' !== $folder ? gutendocs_content_type_by_folder( $folder ) : null;
	$has_title_pat  = is_array( $ct_def ) && is_string( $ct_def['titlePattern'] ?? null ) && '' !== trim( $ct_def['titlePattern'] );
	$inherited      = array();
	$effective      = array();
	$provenance     = array();

	foreach ( gutendocs_override_field_descriptors() as $desc ) {
		$path          = (string) $desc['path'];
		$scopes        = is_array( $desc['scopes'] ?? null ) ? $desc['scopes'] : array();
		$entry_val     = gutendocs_nested_get( $overrides, $path );
		$inherited_val = null;
		$inherited_src = 'builtin';

		if ( 'seo.title' === $path ) {
			$inherited_src = $has_title_pat ? 'postType' : 'builtin';
			$inherited_val = null !== $pat_title_meta
				? $pat_title_meta
				: trim( (string) preg_replace( '/\s+/', ' ', $entry_title . ' | ' . $site_title ) );
		} elseif ( 'navTitle' === $path ) {
			$inherited_src = 'builtin';
			$inherited_val = $entry_title;
		} else {
			$inherited_val = in_array( 'defaults', $scopes, true ) ? gutendocs_nested_get( $defaults, $path ) : null;
			$inherited_src = null !== $inherited_val ? 'defaults' : 'builtin';
		}

		if ( null === $inherited_val ) {
			if ( 'posts' === ( $desc['fallback'] ?? '' ) ) {
				$inherited_val = ( 'posts' === $folder );
			} elseif ( array_key_exists( 'defaultValue', $desc ) ) {
				$inherited_val = $desc['defaultValue'];
			}
		}

		if ( null !== $inherited_val ) {
			gutendocs_nested_set( $inherited, $path, $inherited_val );
		}
		if ( null !== $entry_val ) {
			gutendocs_nested_set( $effective, $path, $entry_val );
			$provenance[ $path ] = 'entry';
		} elseif ( null !== $inherited_val ) {
			gutendocs_nested_set( $effective, $path, $inherited_val );
			$provenance[ $path ] = $inherited_src;
		}
	}

	$thumb_id       = function_exists( 'get_post_thumbnail_id' ) ? (int) get_post_thumbnail_id( $post_id ) : 0;
	$featured_image = $thumb_id > 0
		? gutendocs_normalize_safe_media_relpath( (string) get_post_meta( $thumb_id, '_gutendocs_media_relpath', true ) )
		: null;

	return array(
		'overrides'     => $overrides,
		'inherited'     => $inherited,
		'effective'     => $effective,
		'provenance'    => $provenance,
		'featuredImage' => $featured_image,
	);
}

function gutendocs_normalize_mysql_datetime( $raw ): ?string {
	if ( ! is_string( $raw ) ) {
		return null;
	}
	$trimmed = trim( $raw );
	if ( '' === $trimmed || '0000-00-00 00:00:00' === $trimmed ) {
		return null;
	}
	return 1 === preg_match( '/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/', $trimmed ) ? $trimmed : null;
}

function gutendocs_apply_post_modified_gmt( int $post_id, ?string $modified_gmt ): void {
	$clean_gmt = gutendocs_normalize_mysql_datetime( $modified_gmt );
	if ( $post_id <= 0 || null === $clean_gmt ) {
		return;
	}
	$local = function_exists( 'get_date_from_gmt' ) ? (string) get_date_from_gmt( $clean_gmt ) : $clean_gmt;
	global $wpdb;
	if ( isset( $wpdb ) && is_object( $wpdb ) && isset( $wpdb->posts ) && method_exists( $wpdb, 'update' ) ) {
		$wpdb->update(
			$wpdb->posts,
			array(
				'post_modified'     => $local,
				'post_modified_gmt' => $clean_gmt,
			),
			array( 'ID' => $post_id ),
			array( '%s', '%s' ),
			array( '%d' )
		);
		if ( function_exists( 'clean_post_cache' ) ) {
			clean_post_cache( $post_id );
		}
	}
}

function gutendocs_get_nav_title( int $post_id ): ?string {
	$overrides = $post_id > 0 ? get_post_meta( $post_id, '_gutendocs_overrides', true ) : null;
	$nav_title = is_array( $overrides ) ? ( $overrides['navTitle'] ?? null ) : null;
	return is_string( $nav_title ) && '' !== trim( $nav_title ) ? $nav_title : null;
}

function gutendocs_apply_nav_titles_to_pages( $pages ) {
	if (
		is_admin() ||
		( defined( 'REST_REQUEST' ) && REST_REQUEST ) ||
		( function_exists( 'gutendocs_is_importing' ) && gutendocs_is_importing() ) ||
		! is_array( $pages ) ||
		empty( $pages )
	) {
		return $pages;
	}
	$ids = array();
	foreach ( $pages as $page ) {
		if ( $page instanceof WP_Post && (int) $page->ID > 0 ) {
			$ids[] = (int) $page->ID;
		}
	}
	if ( ! empty( $ids ) && function_exists( 'update_meta_cache' ) ) {
		update_meta_cache( 'post', $ids );
	}
	foreach ( $pages as $key => $page ) {
		$nav_title = $page instanceof WP_Post ? gutendocs_get_nav_title( (int) $page->ID ) : null;
		if ( null !== $nav_title ) {
			$copy             = clone $page;
			$copy->post_title = $nav_title;
			$pages[ $key ]    = $copy;
		}
	}
	return $pages;
}

function gutendocs_is_blocked_custom_meta_key( string $key ): bool {
	if ( '' === $key || '' === trim( $key ) ) {
		return true;
	}
	static $reserved = array(
		'title'         => true,
		'navTitle'      => true,
		'order'         => true,
		'status'        => true,
		'parent'        => true,
		'featuredImage' => true,
		'date'          => true,
		'seo'           => true,
		'feed'          => true,
		'aliases'       => true,
		'footnotes'     => true,
		'_thumbnail_id' => true,
		'_pingme'       => true,
		'_encloseme'    => true,
		'_enclosure'    => true,
		'_trackbackme'  => true,
	);
	if ( isset( $reserved[ $key ] ) ) {
		return true;
	}
	foreach ( array( '_gutendocs_', '_edit_', '_wp_', '_oembed_' ) as $prefix ) {
		if ( 0 === strpos( $key, $prefix ) ) {
			return true;
		}
	}
	return false;
}

function gutendocs_registered_post_meta_schema( string $key, string $post_type = '' ): ?array {
	if ( ! function_exists( 'get_registered_meta_keys' ) ) {
		return null;
	}
	if ( '' !== $post_type ) {
		$typed = get_registered_meta_keys( 'post', $post_type );
		if ( is_array( $typed ) && isset( $typed[ $key ] ) && is_array( $typed[ $key ] ) ) {
			return $typed[ $key ];
		}
	}
	$global = get_registered_meta_keys( 'post', '' );
	if ( is_array( $global ) && isset( $global[ $key ] ) && is_array( $global[ $key ] ) ) {
		return $global[ $key ];
	}
	return null;
}

function gutendocs_is_syncable_custom_meta_key( string $key, string $post_type = '' ): bool {
	if ( gutendocs_is_blocked_custom_meta_key( $key ) ) {
		return false;
	}
	if ( '_' !== $key[0] ) {
		return true;
	}
	return null !== gutendocs_registered_post_meta_schema( $key, $post_type );
}

function gutendocs_maybe_unserialize( $value ) {
	if ( function_exists( 'maybe_unserialize' ) ) {
		return maybe_unserialize( $value );
	}
	if ( is_string( $value ) && '' !== $value ) {
		$trimmed = trim( $value );
		if ( 'b:0;' === $trimmed ) {
			return false;
		}
		if ( 1 === preg_match( '/^(?:a|O|s|i|d|b|N):/', $trimmed ) ) {
			$decoded = @unserialize( $trimmed, array( 'allowed_classes' => false ) );
			if ( false !== $decoded ) {
				return $decoded;
			}
		}
	}
	return $value;
}

function gutendocs_slash_meta_value( $value ) {
	if ( ! function_exists( 'wp_slash' ) ) {
		return $value;
	}
	if ( is_string( $value ) ) {
		return wp_slash( $value );
	}
	if ( is_array( $value ) ) {
		$slashed = array();
		foreach ( $value as $k => $v ) {
			$slashed[ $k ] = gutendocs_slash_meta_value( $v );
		}
		return $slashed;
	}
	return $value;
}

function gutendocs_cast_custom_meta_value( $value, ?array $schema, ?string $fallback_type = null ) {
	$type = ( is_array( $schema ) && isset( $schema['type'] ) && is_string( $schema['type'] ) )
		? $schema['type']
		: $fallback_type;
	if ( null === $type ) {
		return $value;
	}
	$strict_fallback = ( null === $schema );
	switch ( $type ) {
		case 'boolean':
			if ( is_bool( $value ) ) {
				return $value;
			}
			if ( is_string( $value ) ) {
				$lower = strtolower( trim( $value ) );
				if ( '' === $lower || '0' === $lower || 'false' === $lower ) {
					return false;
				}
				if ( '1' === $lower || 'true' === $lower ) {
					return true;
				}
			}
			return $strict_fallback ? $value : (bool) $value;
		case 'integer':
			if ( is_int( $value ) ) {
				return $value;
			}
			if ( $strict_fallback ) {
				return is_string( $value ) && 1 === preg_match( '/^-?\d+$/', trim( $value ) ) ? (int) trim( $value ) : $value;
			}
			return is_numeric( $value ) ? (int) $value : $value;
		case 'number':
			return is_numeric( $value ) ? (float) $value : $value;
		default:
			return $value;
	}
}

function gutendocs_collect_custom_meta_scalar_types( array $custom_meta ): array {
	$types = array();
	foreach ( $custom_meta as $key => $val ) {
		if ( ! is_string( $key ) ) {
			continue;
		}
		if ( is_bool( $val ) ) {
			$types[ $key ] = 'boolean';
		} elseif ( is_int( $val ) ) {
			$types[ $key ] = 'integer';
		} elseif ( is_float( $val ) ) {
			$types[ $key ] = 'number';
		}
	}
	return $types;
}

function gutendocs_sync_custom_meta_tracking( int $post_id, array $written ): void {
	if ( empty( $written ) ) {
		gutendocs_delete_post_meta_if_present( $post_id, '_gutendocs_custom_meta_keys' );
		gutendocs_delete_post_meta_if_present( $post_id, '_gutendocs_custom_meta_types' );
		return;
	}
	update_post_meta( $post_id, '_gutendocs_custom_meta_keys', array_keys( $written ) );
	$scalar_types = gutendocs_collect_custom_meta_scalar_types( $written );
	if ( empty( $scalar_types ) ) {
		gutendocs_delete_post_meta_if_present( $post_id, '_gutendocs_custom_meta_types' );
	} else {
		update_post_meta( $post_id, '_gutendocs_custom_meta_types', $scalar_types );
	}
}

function gutendocs_apply_custom_meta_projection( int $post_id, array $doc_data ): void {
	if ( ! array_key_exists( 'customMeta', $doc_data ) ) {
		return;
	}
	$raw_prev  = get_post_meta( $post_id, '_gutendocs_custom_meta_keys', true );
	$prev_keys = is_array( $raw_prev ) ? array_values( array_filter( $raw_prev, 'is_string' ) ) : array();
	$incoming  = is_array( $doc_data['customMeta'] ) ? $doc_data['customMeta'] : array();

	$written = array();
	foreach ( $incoming as $key => $val ) {
		if ( ! is_string( $key ) || gutendocs_is_blocked_custom_meta_key( $key ) ) {
			continue;
		}
		if ( null === $val ) {
			delete_post_meta( $post_id, $key );
			continue;
		}
		update_post_meta( $post_id, $key, gutendocs_slash_meta_value( $val ) );
		$written[ $key ] = $val;
	}

	foreach ( $prev_keys as $old_key ) {
		if ( ! array_key_exists( $old_key, $written ) && ! gutendocs_is_blocked_custom_meta_key( $old_key ) ) {
			delete_post_meta( $post_id, $old_key );
		}
	}

	gutendocs_sync_custom_meta_tracking( $post_id, $written );
}

function gutendocs_collect_post_custom_meta( int $post_id, string $post_type ): ?array {
	if ( $post_id <= 0 || ! function_exists( 'get_post_meta' ) ) {
		return null;
	}
	$all_meta = get_post_meta( $post_id, '', false );
	if ( ! is_array( $all_meta ) ) {
		return null;
	}
	$raw_prev     = get_post_meta( $post_id, '_gutendocs_custom_meta_keys', true );
	$prev_keys    = is_array( $raw_prev ) ? array_values( array_filter( $raw_prev, 'is_string' ) ) : array();
	$prev_map     = array_flip( $prev_keys );
	$raw_types    = get_post_meta( $post_id, '_gutendocs_custom_meta_types', true );
	$origin_types = is_array( $raw_types ) ? $raw_types : array();

	$custom_meta = array();
	foreach ( $all_meta as $key => $raw_vals ) {
		if ( ! is_string( $key ) || gutendocs_is_blocked_custom_meta_key( $key ) ) {
			continue;
		}
		if ( ! isset( $prev_map[ $key ] ) && ! gutendocs_is_syncable_custom_meta_key( $key, $post_type ) ) {
			continue;
		}
		$schema        = gutendocs_registered_post_meta_schema( $key, $post_type );
		$fallback_type = isset( $origin_types[ $key ] ) && is_string( $origin_types[ $key ] ) ? $origin_types[ $key ] : null;
		$vals          = is_array( $raw_vals ) ? array_values( $raw_vals ) : array( $raw_vals );
		if ( empty( $vals ) ) {
			continue;
		}
		$is_multi = count( $vals ) > 1 || ( is_array( $schema ) && array_key_exists( 'single', $schema ) && false === $schema['single'] );
		if ( $is_multi ) {
			$custom_meta[ $key ] = array_map(
				static fn( $item ) => gutendocs_cast_custom_meta_value( gutendocs_maybe_unserialize( $item ), $schema, $fallback_type ),
				$vals
			);
		} else {
			$cast_val = gutendocs_cast_custom_meta_value( gutendocs_maybe_unserialize( $vals[0] ), $schema, $fallback_type );
			if ( 'wp_block' === $post_type && 'wp_pattern_sync_status' === $key && '' === $cast_val ) {
				continue;
			}
			$custom_meta[ $key ] = $cast_val;
		}
	}
	return $custom_meta;
}

/**
 * Single metadata projection path (Cut 5) shared by import, live refresh, and save ack.
 */
function gutendocs_apply_document_metadata_projection( int $post_id, array $doc_data ): array {
	$post_type = function_exists( 'get_post_type' ) ? (string) get_post_type( $post_id ) : '';
	$is_public = '' === $post_type || gutendocs_is_public_post_type( $post_type );
	if ( ! empty( $doc_data['key'] ) ) {
		update_post_meta( $post_id, '_gutendocs_key', (string) $doc_data['key'] );
	}
	if ( $is_public && ! empty( $doc_data['route'] ) ) {
		update_post_meta( $post_id, '_gutendocs_route', gutendocs_normalize_route( (string) $doc_data['route'] ) );
	} elseif ( ! $is_public ) {
		gutendocs_delete_post_meta_if_present( $post_id, '_gutendocs_route' );
	}
	if ( ! empty( $doc_data['baseHash'] ) ) {
		update_post_meta( $post_id, '_gutendocs_base_hash', (string) $doc_data['baseHash'] );
	}
	$slash = static fn( string $v ): string => function_exists( 'wp_slash' ) ? wp_slash( $v ) : $v;
	if ( array_key_exists( 'patternTitle', $doc_data ) ) {
		if ( is_string( $doc_data['patternTitle'] ) ) {
			update_post_meta( $post_id, '_gutendocs_pattern_title', $slash( $doc_data['patternTitle'] ) );
		} else {
			gutendocs_delete_post_meta_if_present( $post_id, '_gutendocs_pattern_title' );
		}
	}
	if ( is_array( $doc_data['metadata'] ?? null ) ) {
		if ( array_key_exists( 'footnotes', $doc_data['metadata'] ) && is_string( $doc_data['metadata']['footnotes'] ) ) {
			update_post_meta( $post_id, 'footnotes', $slash( $doc_data['metadata']['footnotes'] ) );
		} else {
			gutendocs_delete_post_meta_if_present( $post_id, 'footnotes' );
		}
	}

	gutendocs_apply_custom_meta_projection( $post_id, $doc_data );

	$overrides = ( $is_public && isset( $doc_data['overrides'] ) ) ? gutendocs_sanitize_overrides_meta( $doc_data['overrides'] ) : array();
	if ( empty( $overrides ) ) {
		gutendocs_delete_post_meta_if_present( $post_id, '_gutendocs_overrides' );
	} else {
		update_post_meta( $post_id, '_gutendocs_overrides', $overrides );
	}

	$featured = ( $is_public && is_string( $doc_data['featuredImage'] ?? null ) && '' !== $doc_data['featuredImage'] ) ? $doc_data['featuredImage'] : null;
	$thumb_id = 0;
	if ( $is_public ) {
		$thumb_id  = null !== $featured ? gutendocs_ensure_media_attachment( $featured, $post_id, array( 'require_image' => true ) ) : 0;
		$cur_thumb = (int) get_post_thumbnail_id( $post_id );
		if ( $thumb_id > 0 && $cur_thumb !== $thumb_id ) {
			set_post_thumbnail( $post_id, $thumb_id );
		} elseif ( 0 === $thumb_id && $cur_thumb > 0 ) {
			delete_post_thumbnail( $post_id );
		}
	}

	return array( 'overrides' => $overrides, 'featuredImage' => $featured, 'thumbnail_id' => $thumb_id );
}

function gutendocs_encoded_edit_snapshot( int $post_id ): array {
	$snap  = gutendocs_get_confirmed_snapshot( $post_id );
	$lists = gutendocs_override_list_paths();
	return array(
		'overrides'     => gutendocs_encode_map_for_json( $snap['overrides'], $lists ),
		'inherited'     => gutendocs_encode_map_for_json( $snap['inherited'], $lists ),
		'effective'     => gutendocs_encode_map_for_json( $snap['effective'], $lists ),
		'provenance'    => gutendocs_encode_map_for_json( $snap['provenance'] ),
		'featuredImage' => $snap['featuredImage'],
	);
}

function gutendocs_attach_edit_snapshot_to_rest_data( array $gd, int $post_id, WP_REST_Request $request ): array {
	if ( 'edit' !== $request->get_param( 'context' ) || ! current_user_can( 'edit_post', $post_id ) ) {
		return $gd;
	}
	return array_merge( $gd, gutendocs_encoded_edit_snapshot( $post_id ) );
}

function gutendocs_register_rest_metadata_hooks(): void {
	foreach ( gutendocs_managed_post_types() as $post_type ) {
		add_action( "rest_after_insert_{$post_type}", 'gutendocs_on_rest_after_insert', 20, 3 );
	}
}

function gutendocs_begin_pending_rest_write( array $context ): void {
	$GLOBALS['gutendocs_pending_rest_write'] = array_merge(
		array( 'active' => true, 'resolved' => false, 'is_create' => false, 'post_id' => 0, 'post_type' => '' ),
		$context
	);
}

function gutendocs_active_pending_rest_write( int $post_id = 0, string $post_type = '' ): ?array {
	$pending = $GLOBALS['gutendocs_pending_rest_write'] ?? null;
	if ( ! is_array( $pending ) || empty( $pending['active'] ) || ! empty( $pending['resolved'] ) ) {
		return null;
	}
	if ( '' !== $post_type && '' !== (string) ( $pending['post_type'] ?? '' ) && $post_type !== (string) $pending['post_type'] ) {
		return null;
	}
	$pid = (int) ( $pending['post_id'] ?? 0 );
	return ( $post_id > 0 && $pid > 0 && $pid !== $post_id ) ? null : $pending;
}

function gutendocs_defer_rest_save_post( int $post_id, WP_Post $post ): bool {
	$pending = gutendocs_active_pending_rest_write( $post_id, $post->post_type );
	if ( null === $pending ) {
		return false;
	}
	if ( 0 === (int) ( $pending['post_id'] ?? 0 ) ) {
		$GLOBALS['gutendocs_pending_rest_write']['post_id'] = $post_id;
	}
	return true;
}

/**
 * Walk ancestors with a visited set to detect self-parenting or descendant cycles.
 */
function gutendocs_would_create_parent_cycle( int $post_id, int $new_parent_id, ?array $posts_by_id = null ): bool {
	if ( $post_id <= 0 || $new_parent_id <= 0 ) {
		return false;
	}
	$visited = array( $post_id => true );
	$cursor  = $new_parent_id;
	while ( $cursor > 0 ) {
		if ( isset( $visited[ $cursor ] ) ) {
			return true;
		}
		$visited[ $cursor ] = true;
		$parent_post        = is_array( $posts_by_id ) ? ( $posts_by_id[ $cursor ] ?? null ) : get_post( $cursor );
		if ( ! $parent_post instanceof WP_Post ) {
			break;
		}
		$cursor = (int) $parent_post->post_parent;
	}
	return false;
}

function gutendocs_with_importing( callable $fn, bool $strip_kses = false ): void {
	$prev                           = ! empty( $GLOBALS['gutendocs_importing'] );
	$GLOBALS['gutendocs_importing'] = true;
	if ( $strip_kses ) {
		kses_remove_filters();
	}
	try {
		$fn();
	} finally {
		if ( $strip_kses ) {
			kses_init_filters();
		}
		$GLOBALS['gutendocs_importing'] = $prev;
	}
}

/**
 * Cut 2: Failed creates remove the orphan row; rejected updates force disk reimport.
 */
function gutendocs_restore_post_from_disk_after_failure(
	int $post_id,
	bool $is_create,
	?array $disk_doc = null,
	array $ancestors = array()
): void {
	if ( $is_create ) {
		gutendocs_with_importing( static fn() => wp_delete_post( $post_id, true ) );
		return;
	}
	if ( is_array( $disk_doc ) && function_exists( 'gutendocs_apply_disk_documents' ) ) {
		$post = get_post( $post_id );
		if ( $post instanceof WP_Post ) {
			gutendocs_apply_disk_documents( $post->post_type, $disk_doc, $ancestors, $post_id, true );
			return;
		}
	}
	if ( function_exists( 'gutendocs_refresh_single_post_from_disk' ) ) {
		gutendocs_refresh_single_post_from_disk( $post_id, true );
	}
}

function gutendocs_reconcile_pending_rest_write(): void {
	$pending = gutendocs_active_pending_rest_write();
	unset(
		$GLOBALS['gutendocs_pending_rest_write'],
		$GLOBALS['gutendocs_active_rest_base_hash'],
		$GLOBALS['gutendocs_requested_slug']
	);
	if ( null === $pending ) {
		return;
	}
	$post_id = (int) ( $pending['post_id'] ?? 0 );
	$post    = $post_id > 0 ? get_post( $post_id ) : null;
	if ( $post_id > 0 && ( ! $post instanceof WP_Post || 'auto-draft' !== $post->post_status ) ) {
		gutendocs_restore_post_from_disk_after_failure( $post_id, ! empty( $pending['is_create'] ) );
	}
}

function gutendocs_prepare_post_content_for_save( string $content, ?bool &$inlined_nav = null ): string {
	return gutendocs_resolve_portable_blocks( $content, true, $inlined_nav );
}

function gutendocs_persist_post_save( WP_Post $post, array $options = array() ): void {
	$post_id = (int) $post->ID;
	if ( defined( 'DOING_AUTOSAVE' ) && DOING_AUTOSAVE ) {
		return;
	}
	if ( 'gutendocs_retired' === $post->post_status ) {
		gutendocs_record_sync_error(
			gutendocs_sync_error(
				'gutendocs_document_retired',
				'File deleted or moved.',
				409,
				array( 'retired' => true, 'exists' => false )
			)
		);
		return;
	}

	$folder = gutendocs_folder_for_post_type( $post->post_type );
	if ( null === $folder ) {
		return;
	}

	$existing_key = (string) get_post_meta( $post_id, '_gutendocs_key', true );
	$is_create    = ( '' === $existing_key );
	$base_hash    = $is_create
		? null
		: ( $options['base_hash'] ?? ( $GLOBALS['gutendocs_active_rest_base_hash'] ?? gutendocs_request_base_hash( $post_id, null ) ) );
	$req_slug     = $options['requested_slug'] ?? ( $GLOBALS['gutendocs_requested_slug'] ?? null );
	unset( $GLOBALS['gutendocs_active_rest_base_hash'], $GLOBALS['gutendocs_requested_slug'] );

	$slug    = ( is_string( $req_slug ) && '' !== $req_slug ) ? $req_slug : sanitize_title( $post->post_name ?: $post->post_title );
	$slug    = '' !== $slug ? $slug : 'untitled-' . $post_id;
	$key     = $is_create ? ( $folder . '/' . $slug ) : $existing_key;
	$new_key = null;
	if ( ! $is_create && ! empty( $options['prev_slug'] ) && $slug !== (string) $options['prev_slug'] ) {
		$candidate = gutendocs_compute_sibling_key( $existing_key, $slug );
		if ( $candidate !== $existing_key ) {
			$new_key = $candidate;
		}
	}

	if ( is_post_type_hierarchical( $post->post_type ) ) {
		$prev_parent = $options['prev_parent'] ?? null;
		$cur_parent  = (int) $post->post_parent;
		if ( $is_create && $cur_parent > 0 ) {
			$parent_parts = gutendocs_split_key( (string) get_post_meta( $cur_parent, '_gutendocs_key', true ) );
			if ( $parent_parts['folder'] === $folder && 'index' !== $parent_parts['stem'] ) {
				$parent_dir = '/index' === strtolower( substr( $parent_parts['stem'], -6 ) )
					? substr( $parent_parts['stem'], 0, -6 )
					: $parent_parts['stem'];
				if ( '' !== $parent_dir ) {
					$key = $folder . '/' . $parent_dir . '/' . $slug;
				}
			}
		} elseif ( ! $is_create && null !== $prev_parent && $cur_parent !== (int) $prev_parent ) {
			gutendocs_restore_post_from_disk_after_failure( $post_id, false );
			gutendocs_record_sync_error(
				gutendocs_sync_error(
					'gutendocs_parent_folder_managed',
					'Page hierarchy is defined by folder structure. Move the Markdown file to change its parent.',
					422,
					array( 'key' => $existing_key, 'code' => 'INVALID_PARENT_CHANGE' )
				)
			);
			return;
		}
	}

	$metadata = array(
		'title'  => (string) $post->post_title,
		'status' => gutendocs_normalize_post_status( $post->post_status ),
		'order'  => (int) $post->menu_order,
	);

	if ( ! empty( $options['has_footnotes'] ) ) {
		$metadata['footnotes'] = is_string( $options['footnotes'] ?? null ) ? $options['footnotes'] : '';
	}

	$cur_date_gmt  = gutendocs_normalize_mysql_datetime( isset( $post->post_date_gmt ) ? $post->post_date_gmt : null );
	$prev_date_gmt = gutendocs_normalize_mysql_datetime( $options['prev_date_gmt'] ?? null );
	$date_changed  = false;
	if ( null !== $cur_date_gmt && empty( $options['auto_date_adjusted'] ) ) {
		if ( ! empty( $options['has_explicit_date'] ) ) {
			$date_changed = ( null === $prev_date_gmt || $cur_date_gmt !== $prev_date_gmt );
		} elseif ( ! $is_create && null !== $prev_date_gmt && $cur_date_gmt !== $prev_date_gmt ) {
			$date_changed = true;
		}
	}
	if ( $date_changed ) {
		$ts = strtotime( $cur_date_gmt . ' UTC' );
		if ( false !== $ts ) {
			$metadata['date'] = gmdate( 'Y-m-d\TH:i:s\Z', $ts );
		}
	}

	$has_nav_ref      = false;
	$prepared_content = gutendocs_prepare_post_content_for_save( (string) $post->post_content, $has_nav_ref );
	$custom_meta      = gutendocs_collect_post_custom_meta( $post_id, $post->post_type );
	$payload          = array(
		'newKey'      => $new_key,
		'metadata'    => $metadata,
		'postContent' => $prepared_content,
	);
	if ( is_array( $custom_meta ) ) {
		$payload['customMeta'] = empty( $custom_meta ) ? (object) array() : $custom_meta;
	}
	if ( ! empty( $options['has_overrides'] ) ) {
		$payload['overrides'] = $options['overrides'];
	}
	if ( ! empty( $options['has_featured_image'] ) ) {
		$payload['featuredImage'] = $options['featured_image'];
	}

	$reply = gutendocs_ipc_request( 'save', $key, $base_hash, $payload, 15000 );
	if ( 'ok' === ( $reply['status'] ?? '' ) ) {
		gutendocs_reset_active_doc_lookup();
		$is_public     = gutendocs_is_public_post_type( $post->post_type );
		$doc_reply     = is_array( $reply['document'] ?? null ) ? $reply['document'] : array();
		$final_key     = (string) ( $reply['key'] ?? $key );
		$final_slug    = (string) ( $reply['slug'] ?? $slug );
		$raw_final     = is_string( $doc_reply['postContent'] ?? null )
			? $doc_reply['postContent']
			: ( is_string( $reply['postContent'] ?? null ) ? $reply['postContent'] : (string) $post->post_content );
		$final_content = ! $has_nav_ref ? gutendocs_hydrate_block_refs( $raw_final, null, false ) : $raw_final;
		$proj_doc      = array_merge(
			$doc_reply,
			array(
				'key'      => $final_key,
				'baseHash' => (string) ( $reply['currentHash'] ?? '' ),
				'metadata' => is_array( $doc_reply['metadata'] ?? null ) ? $doc_reply['metadata'] : $metadata,
				'route'    => $is_public
					? (string) ( $reply['route'] ?? ( $doc_reply['route'] ?? gutendocs_compute_route_from_key( $final_key ) ) )
					: '',
			)
		);

		gutendocs_with_importing(
			static function () use ( $post, $post_id, $has_nav_ref, $final_content, $final_slug, $proj_doc, $custom_meta ): void {
				$upd = array();
				if ( ! $has_nav_ref && $final_content !== (string) $post->post_content ) {
					$upd['post_content'] = $final_content;
				}
				if ( '' !== $final_slug && $final_slug !== $post->post_name ) {
					$upd['post_name'] = $final_slug;
				}
				if ( ! empty( $upd ) ) {
					$upd['ID'] = $post_id;
					wp_update_post( wp_slash( $upd ) );
				}
				gutendocs_apply_document_metadata_projection( $post_id, $proj_doc );
				if ( isset( $proj_doc['modifiedGmt'] ) && is_string( $proj_doc['modifiedGmt'] ) ) {
					gutendocs_apply_post_modified_gmt( $post_id, $proj_doc['modifiedGmt'] );
				}
				if ( ! array_key_exists( 'customMeta', $proj_doc ) && is_array( $custom_meta ) ) {
					gutendocs_sync_custom_meta_tracking( $post_id, $custom_meta );
				}
				gutendocs_reset_active_doc_lookup();
			},
			true
		);
		return;
	}

	$is_retired = ! empty( $reply['retired'] ) || in_array( (string) ( $reply['code'] ?? '' ), array( 'DOCUMENT_RETIRED', 'DOCUMENT_MISSING' ), true );
	if ( $is_retired && ! $is_create && function_exists( 'gutendocs_quarantine_post' ) ) {
		gutendocs_quarantine_post( $post_id );
	} else {
		gutendocs_restore_post_from_disk_after_failure(
			$post_id,
			$is_create,
			is_array( $reply['document'] ?? null ) ? $reply['document'] : null,
			is_array( $reply['ancestors'] ?? null ) ? $reply['ancestors'] : array()
		);
	}
	gutendocs_record_sync_error(
		gutendocs_ipc_reply_to_wp_error( $reply, $key, $base_hash, 'gutendocs_save_failed', 'Failed to save document to disk.' )
	);
}

function gutendocs_on_rest_after_insert( WP_Post $post, WP_REST_Request $request, bool $creating ): void {
	unset( $creating );
	if ( gutendocs_is_autosave_or_importing() || false !== strpos( (string) $request->get_route(), '/autosaves' ) ) {
		return;
	}
	$pending = gutendocs_active_pending_rest_write( (int) $post->ID );
	if ( null === $pending ) {
		return;
	}
	$GLOBALS['gutendocs_pending_rest_write']['post_id']  = (int) $post->ID;
	$GLOBALS['gutendocs_pending_rest_write']['resolved'] = true;

	$fresh = get_post( (int) $post->ID );
	if (
		! $fresh instanceof WP_Post ||
		wp_is_post_revision( $fresh->ID ) ||
		wp_is_post_autosave( $fresh->ID ) ||
		in_array( $fresh->post_status, array( 'auto-draft', 'inherit', 'trash', 'gutendocs_retired' ), true ) ||
		! in_array( $fresh->post_type, gutendocs_managed_post_types(), true )
	) {
		return;
	}

	$raw_date     = $request->has_param( 'date' ) ? $request->get_param( 'date' ) : null;
	$raw_date_gmt = $request->has_param( 'date_gmt' ) ? $request->get_param( 'date_gmt' ) : null;
	$has_date     = ( is_string( $raw_date ) && '' !== trim( $raw_date ) )
		|| ( is_string( $raw_date_gmt ) && '' !== trim( $raw_date_gmt ) );
	$options      = array(
		'base_hash'          => $pending['base_hash'] ?? null,
		'prev_slug'          => (string) ( $pending['prev_slug'] ?? '' ),
		'prev_parent'        => $pending['prev_parent'] ?? null,
		'prev_date_gmt'      => $pending['prev_date_gmt'] ?? null,
		'requested_slug'     => $pending['requested_slug'] ?? null,
		'has_explicit_date'  => $has_date,
		'auto_date_adjusted' => ! empty( $pending['auto_date_adjusted'] ),
	);

	$meta = $request->get_param( 'meta' );
	if ( is_array( $meta ) && array_key_exists( '_gutendocs_overrides', $meta ) ) {
		$clean                    = gutendocs_sanitize_overrides_meta( get_post_meta( $fresh->ID, '_gutendocs_overrides', true ) );
		$options['has_overrides'] = true;
		$options['overrides']     = gutendocs_encode_map_for_json( $clean, gutendocs_override_list_paths() );
	}
	if ( is_array( $meta ) && array_key_exists( 'footnotes', $meta ) ) {
		$stored_footnotes         = get_post_meta( $fresh->ID, 'footnotes', true );
		$options['has_footnotes'] = true;
		$options['footnotes']     = is_string( $stored_footnotes ) ? $stored_footnotes : '';
	}

	if ( $request->has_param( 'featured_media' ) ) {
		$att_id   = (int) $request->get_param( 'featured_media' );
		$safe_rel = $att_id > 0 ? gutendocs_resolve_managed_image_attachment_relpath( $att_id ) : null;
		if ( $att_id > 0 && null === $safe_rel ) {
			gutendocs_restore_post_from_disk_after_failure( $fresh->ID, ! empty( $pending['is_create'] ) );
			gutendocs_record_sync_error(
				gutendocs_sync_error( 'gutendocs_invalid_featured_media', 'Featured image must be a local image file managed by Gutendocs.', 400 )
			);
			return;
		}
		$options['has_featured_image'] = true;
		$options['featured_image']     = $safe_rel;
	}
	gutendocs_persist_post_save( $fresh, $options );
}

function gutendocs_register_admin_common_script(): void {
	if ( function_exists( 'wp_register_script' ) ) {
		$screen = function_exists( 'get_current_screen' ) ? get_current_screen() : null;
		$deps   = ( is_object( $screen ) && method_exists( $screen, 'is_block_editor' ) && $screen->is_block_editor() )
			? array( 'wp-api-fetch', 'wp-data' )
			: array();
		wp_register_script( 'gutendocs-admin-common', gutendocs_bridge_url( 'assets/admin-common.js' ), $deps, '1.1.0', true );
	}
}

function gutendocs_enqueue_document_panel_assets(): void {
	$post = get_post();
	if ( ! $post instanceof WP_Post || ! in_array( $post->post_type, gutendocs_public_post_types(), true ) ) {
		return;
	}
	gutendocs_register_admin_common_script();
	wp_enqueue_script(
		'gutendocs-document-panel',
		gutendocs_bridge_url( 'assets/document-panel.js' ),
		array( 'gutendocs-admin-common', 'wp-plugins', 'wp-editor', 'wp-edit-post', 'wp-components', 'wp-data', 'wp-element', 'wp-i18n' ),
		'2.0.0',
		true
	);
	wp_localize_script(
		'gutendocs-document-panel',
		'gutendocsDocumentPanelState',
		array_merge(
			array(
				'postId'         => (int) $post->ID,
				'metadataFields' => array_values( (array) ( gutendocs_bridge_config()['metadataFields'] ?? array() ) ),
			),
			gutendocs_encoded_edit_snapshot( (int) $post->ID )
		)
	);
}
