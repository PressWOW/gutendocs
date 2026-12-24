<?php
/**
 * Gutendocs Bridge - Typed Document Metadata, Featured Image Sync, Deferred REST Writes,
 * and Standalone Gutenberg Document Sidebar Registration.
 *
 * License: GPL-2.0-or-later
 */

defined( 'ABSPATH' ) || exit;

/**
 * Register theme/post-type supports, REST post meta schema, deferred REST write-through,
 * and edit-mode Gutenberg Document Sidebar assets.
 */
function gutendocs_register_document_metadata_hooks(): void {
	add_action( 'after_setup_theme', 'gutendocs_enable_theme_thumbnail_support', 20 );

	// Run right after custom post type registration (init priority 99).
	add_action( 'init', 'gutendocs_enable_managed_post_type_supports', 100 );
	add_action( 'init', 'gutendocs_register_override_post_meta', 101 );

	if ( 'build' === gutendocs_bridge_mode() ) {
		add_filter( 'wp_get_attachment_url', 'gutendocs_filter_staged_attachment_url', 20, 2 );
	}

	if ( 'edit' === gutendocs_bridge_mode() ) {
		add_action( 'enqueue_block_editor_assets', 'gutendocs_enqueue_document_panel_assets' );
		add_action( 'init', 'gutendocs_register_rest_metadata_hooks', 101 );
	}
}

/**
 * Enable Featured Image support on the active theme inside Playground.
 */
function gutendocs_enable_theme_thumbnail_support(): void {
	add_theme_support( 'post-thumbnails' );
}

/**
 * Ensure every managed post type (page, post, and all configured custom postTypes)
 * exposes both custom-fields (for REST meta) and thumbnail (native Featured Image).
 */
function gutendocs_enable_managed_post_type_supports(): void {
	if ( ! current_theme_supports( 'post-thumbnails' ) ) {
		add_theme_support( 'post-thumbnails' );
	}

	foreach ( gutendocs_managed_post_types() as $post_type ) {
		if ( post_type_exists( $post_type ) ) {
			add_post_type_support( $post_type, 'custom-fields' );
			add_post_type_support( $post_type, 'thumbnail' );
		}
	}
}

/**
 * Return the list of override field descriptors from bridge-config.json.
 *
 * @return array<int, array<string, mixed>>
 */
function gutendocs_override_field_descriptors(): array {
	$config = gutendocs_bridge_config();
	$fields = isset( $config['metadataFields'] ) && is_array( $config['metadataFields'] )
		? $config['metadataFields']
		: array();

	$overrides = array();
	foreach ( $fields as $desc ) {
		if ( ! is_array( $desc ) || empty( $desc['path'] ) || ! is_string( $desc['path'] ) ) {
			continue;
		}
		$binding = isset( $desc['binding'] ) && is_array( $desc['binding'] ) ? $desc['binding'] : array();
		if ( ( $binding['kind'] ?? '' ) === 'override' ) {
			$overrides[] = $desc;
		}
	}

	return $overrides;
}

/**
 * Return dotted paths of override fields that represent JSON arrays (lists).
 *
 * @return array<int, string>
 */
function gutendocs_override_list_paths(): array {
	$paths = array();
	foreach ( gutendocs_override_field_descriptors() as $desc ) {
		if ( 'string[]' === ( $desc['type'] ?? '' ) ) {
			$paths[] = (string) $desc['path'];
		}
	}
	return empty( $paths ) ? array( 'aliases' ) : $paths;
}

/**
 * Build a strict WP REST JSON Schema for `_gutendocs_overrides` dynamically from
 * `bridgeConfig['metadataFields']` override descriptors.
 *
 * @return array<string, mixed>
 */
function gutendocs_build_overrides_rest_schema(): array {
	$descriptors = gutendocs_override_field_descriptors();

	if ( empty( $descriptors ) ) {
		return array(
			'type'                 => 'object',
			'additionalProperties' => false,
			'properties'           => array(
				'seo'     => array(
					'type'                 => 'object',
					'additionalProperties' => false,
					'properties'           => array(
						'title'       => array( 'type' => 'string' ),
						'description' => array( 'type' => 'string' ),
						'noindex'     => array( 'type' => 'boolean' ),
						'image'       => array( 'type' => 'string' ),
					),
				),
				'feed'    => array( 'type' => 'boolean' ),
				'aliases' => array(
					'type'  => 'array',
					'items' => array( 'type' => 'string' ),
				),
			),
		);
	}

	$schema = array(
		'type'                 => 'object',
		'additionalProperties' => false,
		'properties'           => array(),
	);

	foreach ( $descriptors as $desc ) {
		$path = (string) $desc['path'];
		$type = (string) ( $desc['type'] ?? 'string' );

		if ( 'boolean' === $type ) {
			$leaf_schema = array( 'type' => 'boolean' );
		} elseif ( 'integer' === $type ) {
			$leaf_schema = array( 'type' => 'integer' );
		} elseif ( 'string[]' === $type ) {
			$leaf_schema = array(
				'type'  => 'array',
				'items' => array( 'type' => 'string' ),
			);
		} else {
			$leaf_schema = array( 'type' => 'string' );
		}

		$segments = explode( '.', $path );
		$cursor   = &$schema;
		$last_idx = count( $segments ) - 1;

		for ( $i = 0; $i < $last_idx; $i++ ) {
			$seg = $segments[ $i ];
			if ( ! isset( $cursor['properties'][ $seg ] ) || ! is_array( $cursor['properties'][ $seg ] ) ) {
				$cursor['properties'][ $seg ] = array(
					'type'                 => 'object',
					'additionalProperties' => false,
					'properties'           => array(),
				);
			}
			$cursor = &$cursor['properties'][ $seg ];
		}

		$cursor['properties'][ $segments[ $last_idx ] ] = $leaf_schema;
		unset( $cursor );
	}

	return $schema;
}

/**
 * Recursively sanitize an overrides array for SQLite postmeta storage,
 * pruning empty nested containers while preserving explicit list arrays.
 *
 * @param mixed             $value      Incoming value.
 * @param array<int,string> $list_paths Dotted list field paths.
 * @param string            $prefix     Current dotted prefix.
 * @return array<string, mixed>
 */
function gutendocs_sanitize_overrides_meta( $value, ?array $list_paths = null, string $prefix = '' ): array {
	if ( is_object( $value ) ) {
		$decoded = json_decode( wp_json_encode( $value ), true );
		$value   = is_array( $decoded ) ? $decoded : array();
	}
	if ( ! is_array( $value ) ) {
		return array();
	}

	$lists  = null === $list_paths ? gutendocs_override_list_paths() : $list_paths;
	$result = array();

	foreach ( $value as $key => $item ) {
		if ( ! is_string( $key ) || '' === $key || null === $item ) {
			continue;
		}
		$field_path = '' === $prefix ? $key : $prefix . '.' . $key;
		if ( in_array( $field_path, $lists, true ) ) {
			if ( is_array( $item ) ) {
				$result[ $key ] = array_values( $item );
			}
			continue;
		}
		if ( is_array( $item ) || is_object( $item ) ) {
			$nested = gutendocs_sanitize_overrides_meta( $item, $lists, $field_path );
			if ( ! empty( $nested ) ) {
				$result[ $key ] = $nested;
			}
			continue;
		}
		$result[ $key ] = $item;
	}

	return $result;
}

/**
 * Convert an associative nested map so empty objects serialize as JSON `{}` instead of `[]`,
 * while list paths (like `aliases`) remain JSON arrays `[]`.
 *
 * @param mixed             $value      Associative array or object.
 * @param array<int,string> $list_paths Dotted paths that are JSON arrays.
 * @param string            $prefix     Current dotted path prefix.
 * @return array<string, mixed>|object
 */
function gutendocs_encode_nested_map_for_json( $value, ?array $list_paths = null, string $prefix = '' ) {
	if ( is_object( $value ) ) {
		$decoded = json_decode( wp_json_encode( $value ), true );
		$value   = is_array( $decoded ) ? $decoded : array();
	}
	if ( ! is_array( $value ) || empty( $value ) ) {
		return (object) array();
	}

	$lists  = null === $list_paths ? gutendocs_override_list_paths() : $list_paths;
	$output = array();

	foreach ( $value as $key => $item ) {
		if ( ! is_string( $key ) ) {
			continue;
		}
		$field_path = '' === $prefix ? $key : $prefix . '.' . $key;
		if ( in_array( $field_path, $lists, true ) ) {
			$output[ $key ] = is_array( $item ) ? array_values( $item ) : array();
		} elseif ( is_array( $item ) || is_object( $item ) ) {
			$output[ $key ] = gutendocs_encode_nested_map_for_json( $item, $lists, $field_path );
		} else {
			$output[ $key ] = $item;
		}
	}

	return empty( $output ) ? (object) array() : $output;
}

/**
 * Convert a flat associative map (e.g. `provenance`) so an empty map serializes as `{}`.
 *
 * @param mixed $value Map value.
 * @return array<string, mixed>|object
 */
function gutendocs_encode_flat_map_for_json( $value ) {
	if ( is_object( $value ) ) {
		$decoded = json_decode( wp_json_encode( $value ), true );
		$value   = is_array( $decoded ) ? $decoded : array();
	}
	if ( ! is_array( $value ) || empty( $value ) ) {
		return (object) array();
	}
	return $value;
}

/**
 * REST prepare_callback for `_gutendocs_overrides`: always serializes empty map as `{}`.
 *
 * @param mixed           $value   Stored post meta value.
 * @param WP_REST_Request $request REST request.
 * @param array           $args    Meta registration args.
 * @return array<string, mixed>|object
 */
function gutendocs_prepare_overrides_meta_for_rest( $value, WP_REST_Request $request, array $args ) {
	unset( $request, $args );
	$sanitized = gutendocs_sanitize_overrides_meta( $value );
	return gutendocs_encode_nested_map_for_json( $sanitized, gutendocs_override_list_paths() );
}

/**
 * Register the single protected REST-typed `_gutendocs_overrides` post meta object
 * on every managed post type. Keeps `_gutendocs_metadata` strictly private.
 */
function gutendocs_register_override_post_meta(): void {
	$schema = gutendocs_build_overrides_rest_schema();

	foreach ( gutendocs_managed_post_types() as $post_type ) {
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
				'sanitize_callback' => static function ( $value ): array {
					return gutendocs_sanitize_overrides_meta( $value );
				},
				'auth_callback'     => static function ( bool $allowed, string $meta_key, int $object_id ): bool {
					unset( $allowed, $meta_key );
					return current_user_can( 'edit_post', $object_id );
				},
				'show_in_rest'      => array(
					'schema'           => $schema,
					'prepare_callback' => 'gutendocs_prepare_overrides_meta_for_rest',
				),
			)
		);
	}
}

/**
 * URL-encode each path segment of a docs-relative media path while preserving `/` separators.
 */
function gutendocs_encode_media_relpath( string $rel_path ): string {
	$trimmed  = ltrim( str_replace( '\\', '/', $rel_path ), '/' );
	$segments = explode( '/', $trimmed );
	return implode( '/', array_map( 'rawurlencode', $segments ) );
}

/**
 * Strictly validate an overrides value against the generated JSON Schema without WordPress's
 * permissive string-to-boolean or string-to-array coercions.
 *
 * @param mixed                $value           Raw decoded value.
 * @param array<string, mixed> $schema          Schema node from `gutendocs_build_overrides_rest_schema()`.
 * @param bool                 $strict_stdclass True when decoded via `json_decode( ..., false )`.
 * @param string               $path            Field path for error reporting.
 * @return WP_Error|null
 */
function gutendocs_validate_strict_overrides_value(
	$value,
	array $schema,
	bool $strict_stdclass = true,
	string $path = '_gutendocs_overrides'
): ?WP_Error {
	if ( null === $value ) {
		return new WP_Error(
			'gutendocs_invalid_overrides',
			sprintf( 'Invalid value for "%s": null is not allowed.', $path ),
			array( 'status' => 400 )
		);
	}

	$type = (string) ( $schema['type'] ?? '' );

	if ( 'object' === $type ) {
		if ( $strict_stdclass ) {
			if ( ! is_object( $value ) ) {
				return new WP_Error(
					'gutendocs_invalid_overrides',
					sprintf( 'Invalid value for "%s": expected a JSON object.', $path ),
					array( 'status' => 400 )
				);
			}
			$vars = get_object_vars( $value );
		} else {
			if ( is_object( $value ) ) {
				$vars = get_object_vars( $value );
			} elseif ( is_array( $value ) && ( empty( $value ) || ! array_is_list( $value ) ) ) {
				$vars = $value;
			} else {
				return new WP_Error(
					'gutendocs_invalid_overrides',
					sprintf( 'Invalid value for "%s": expected a JSON object.', $path ),
					array( 'status' => 400 )
				);
			}
		}

		$properties = isset( $schema['properties'] ) && is_array( $schema['properties'] )
			? $schema['properties']
			: array();

		foreach ( $vars as $key => $child_val ) {
			if ( ! is_string( $key ) || ! array_key_exists( $key, $properties ) ) {
				return new WP_Error(
					'gutendocs_invalid_overrides',
					sprintf( 'Unknown override field "%s.%s".', $path, (string) $key ),
					array( 'status' => 400 )
				);
			}
			$err = gutendocs_validate_strict_overrides_value(
				$child_val,
				(array) $properties[ $key ],
				$strict_stdclass,
				$path . '.' . $key
			);
			if ( $err instanceof WP_Error ) {
				return $err;
			}
		}
		return null;
	}

	if ( 'boolean' === $type ) {
		if ( ! is_bool( $value ) ) {
			return new WP_Error(
				'gutendocs_invalid_overrides',
				sprintf( 'Invalid value for "%s": expected a boolean.', $path ),
				array( 'status' => 400 )
			);
		}
		return null;
	}

	if ( 'integer' === $type ) {
		if ( ! is_int( $value ) ) {
			return new WP_Error(
				'gutendocs_invalid_overrides',
				sprintf( 'Invalid value for "%s": expected an integer.', $path ),
				array( 'status' => 400 )
			);
		}
		return null;
	}

	if ( 'string' === $type ) {
		if ( ! is_string( $value ) ) {
			return new WP_Error(
				'gutendocs_invalid_overrides',
				sprintf( 'Invalid value for "%s": expected a string.', $path ),
				array( 'status' => 400 )
			);
		}
		return null;
	}

	if ( 'array' === $type ) {
		if ( ! is_array( $value ) || ! array_is_list( $value ) ) {
			return new WP_Error(
				'gutendocs_invalid_overrides',
				sprintf( 'Invalid value for "%s": expected an array.', $path ),
				array( 'status' => 400 )
			);
		}
		$item_schema = isset( $schema['items'] ) && is_array( $schema['items'] )
			? $schema['items']
			: array( 'type' => 'string' );
		foreach ( $value as $idx => $item ) {
			$err = gutendocs_validate_strict_overrides_value(
				$item,
				$item_schema,
				$strict_stdclass,
				$path . '[' . (int) $idx . ']'
			);
			if ( $err instanceof WP_Error ) {
				return $err;
			}
		}
		return null;
	}

	return null;
}

/**
 * Validate raw REST request `_gutendocs_overrides` types BEFORE WordPress coerces values
 * or mutates SQLite.
 */
function gutendocs_validate_raw_overrides_request( WP_REST_Request $request ): ?WP_Error {
	$schema = gutendocs_build_overrides_rest_schema();
	$body   = $request->get_body();

	if ( is_string( $body ) && '' !== trim( $body ) ) {
		$decoded = json_decode( $body, false );
		if ( JSON_ERROR_NONE === json_last_error() && is_object( $decoded ) ) {
			if ( ! property_exists( $decoded, 'meta' ) ) {
				return null;
			}
			if ( ! is_object( $decoded->meta ) ) {
				return null;
			}
			if ( ! property_exists( $decoded->meta, '_gutendocs_overrides' ) ) {
				return null;
			}
			return gutendocs_validate_strict_overrides_value(
				$decoded->meta->_gutendocs_overrides,
				$schema,
				true
			);
		}
	}

	$meta_param = $request->get_param( 'meta' );
	if ( ! is_array( $meta_param ) || ! array_key_exists( '_gutendocs_overrides', $meta_param ) ) {
		return null;
	}

	return gutendocs_validate_strict_overrides_value(
		$meta_param['_gutendocs_overrides'],
		$schema,
		false
	);
}

/**
 * Validate and normalize a docs-relative POSIX media path.
 */
function gutendocs_normalize_safe_media_relpath( string $rel_path ): ?string {
	if ( '' === $rel_path || trim( $rel_path ) !== $rel_path || false !== strpos( $rel_path, "\0" ) ) {
		return null;
	}
	if ( preg_match( '/^[a-z][a-z0-9+.-]*:/i', $rel_path ) || preg_match( '/^[a-zA-Z]:/', $rel_path ) ) {
		return null;
	}
	$normalized = ltrim( str_replace( '\\', '/', $rel_path ), '/' );
	if ( '' === $normalized || false !== strpos( $normalized, '//' ) ) {
		return null;
	}
	$segments = explode( '/', $normalized );
	foreach ( $segments as $seg ) {
		if ( '' === $seg || '.' === $seg || '..' === $seg ) {
			return null;
		}
	}
	$ext = strtolower( (string) pathinfo( $normalized, PATHINFO_EXTENSION ) );
	if ( '' === $ext || 'php' === $ext ) {
		return null;
	}
	return implode( '/', $segments );
}

/**
 * Resolve an image MIME type for a staged media file.
 */
function gutendocs_detect_image_mime_type( string $file_path ): ?string {
	$check = wp_check_filetype( basename( $file_path ) );
	$mime  = is_array( $check ) && ! empty( $check['type'] ) ? (string) $check['type'] : '';

	if ( '' === $mime ) {
		$ext = strtolower( (string) pathinfo( $file_path, PATHINFO_EXTENSION ) );
		$map = array(
			'png'  => 'image/png',
			'jpg'  => 'image/jpeg',
			'jpeg' => 'image/jpeg',
			'gif'  => 'image/gif',
			'webp' => 'image/webp',
			'avif' => 'image/avif',
			'svg'  => 'image/svg+xml',
		);
		$mime = $map[ $ext ] ?? '';
	}

	if ( '' === $mime || 0 !== strpos( $mime, 'image/' ) ) {
		return null;
	}
	return $mime;
}

/**
 * Ensure or reuse a WordPress attachment post for a docs-relative staged media image.
 * Refreshes attachment metadata and versioned digest token when same-name file bytes change.
 * Returns the attachment ID or 0 if the file is missing/invalid.
 */
function gutendocs_ensure_featured_media_attachment(
	string $docs_rel_path,
	int $parent_post_id = 0,
	?string $digest = null,
	bool &$digest_changed = false
): int {
	$digest_changed = false;
	$safe_rel       = gutendocs_normalize_safe_media_relpath( $docs_rel_path );
	if ( null === $safe_rel ) {
		return 0;
	}

	$staged_root = '/wordpress/wp-content/gutendocs-media';
	$staged_file = $staged_root . '/' . $safe_rel;

	// Reuse existing attachment by normalized `_gutendocs_media_relpath`.
	$existing = get_posts(
		array(
			'post_type'      => 'attachment',
			'post_status'    => 'any',
			'posts_per_page' => 1,
			'fields'         => 'ids',
			'meta_key'       => '_gutendocs_media_relpath',
			'meta_value'     => $safe_rel,
			'orderby'        => 'ID',
			'order'          => 'ASC',
		)
	);
	if ( ! empty( $existing ) ) {
		$att_id = (int) $existing[0];
		if ( null !== $digest && '' !== $digest ) {
			$prev_digest = (string) get_post_meta( $att_id, '_gutendocs_media_digest', true );
			if ( '' !== $prev_digest && $prev_digest !== $digest ) {
				$digest_changed = true;
				$token          = substr( $digest, 0, 12 );
				update_post_meta( $att_id, '_gutendocs_media_digest', $digest );
				update_post_meta( $att_id, '_gutendocs_media_digest_versioned', $token );
				if ( is_file( $staged_file ) && is_readable( $staged_file ) ) {
					$att_meta   = array(
						'file'  => $safe_rel,
						'sizes' => array(),
					);
					$dimensions = @getimagesize( $staged_file );
					if ( is_array( $dimensions ) && ! empty( $dimensions[0] ) && ! empty( $dimensions[1] ) ) {
						$att_meta['width']  = (int) $dimensions[0];
						$att_meta['height'] = (int) $dimensions[1];
					}
					wp_update_attachment_metadata( $att_id, $att_meta );
				}
			} elseif ( '' === $prev_digest ) {
				update_post_meta( $att_id, '_gutendocs_media_digest', $digest );
			}
		}
		return $att_id;
	}

	if ( ! is_file( $staged_file ) || ! is_readable( $staged_file ) ) {
		return 0;
	}

	$real_root = realpath( $staged_root );
	$real_file = realpath( $staged_file );
	if ( false !== $real_root && false !== $real_file ) {
		$root_prefix = rtrim( $real_root, '/' ) . '/';
		if ( 0 !== strpos( $real_file, $root_prefix ) ) {
			return 0;
		}
	}

	$mime_type = gutendocs_detect_image_mime_type( $staged_file );
	if ( null === $mime_type ) {
		return 0;
	}

	$config     = gutendocs_bridge_config();
	$media_base = rtrim( (string) ( $config['mediaBasePath'] ?? '/wp-content/gutendocs-media' ), '/' );
	$guid       = home_url( $media_base . '/' . gutendocs_encode_media_relpath( $safe_rel ) );
	$title      = pathinfo( basename( $safe_rel ), PATHINFO_FILENAME );

	$att_id = wp_insert_attachment(
		array(
			'post_mime_type' => $mime_type,
			'post_title'     => sanitize_text_field( (string) $title ),
			'post_content'   => '',
			'post_status'    => 'inherit',
			'guid'           => $guid,
		),
		$staged_file,
		$parent_post_id,
		true
	);

	if ( is_wp_error( $att_id ) || (int) $att_id <= 0 ) {
		return 0;
	}

	$att_id = (int) $att_id;
	update_post_meta( $att_id, '_gutendocs_media_relpath', $safe_rel );
	if ( null !== $digest && '' !== $digest ) {
		update_post_meta( $att_id, '_gutendocs_media_digest', $digest );
	}

	$att_meta = array(
		'file'  => $safe_rel,
		'sizes' => array(),
	);
	$dimensions = @getimagesize( $staged_file );
	if ( is_array( $dimensions ) && ! empty( $dimensions[0] ) && ! empty( $dimensions[1] ) ) {
		$att_meta['width']  = (int) $dimensions[0];
		$att_meta['height'] = (int) $dimensions[1];
	}
	wp_update_attachment_metadata( $att_id, $att_meta );

	return $att_id;
}

/**
 * Sync a post's native Featured Image (`_thumbnail_id`) to match a docs-relative image path or null.
 * Returns the resulting attachment ID (or 0 when cleared).
 */
function gutendocs_sync_post_thumbnail_from_relpath(
	int $post_id,
	?string $docs_rel_path,
	?string $digest = null,
	bool &$digest_changed = false
): int {
	$digest_changed = false;
	if ( null !== $docs_rel_path && '' !== $docs_rel_path ) {
		$att_id = gutendocs_ensure_featured_media_attachment( $docs_rel_path, $post_id, $digest, $digest_changed );
		if ( $att_id > 0 ) {
			if ( (int) get_post_thumbnail_id( $post_id ) !== $att_id ) {
				set_post_thumbnail( $post_id, $att_id );
			}
			return $att_id;
		}
	}

	if ( (int) get_post_thumbnail_id( $post_id ) > 0 ) {
		delete_post_thumbnail( $post_id );
	}
	return 0;
}

/**
 * Extract normalized document metadata snapshot fields from a bridge-config or IPC document object.
 *
 * @param array<string, mixed> $doc Document object.
 * @return array<string, mixed>
 */
function gutendocs_extract_snapshot_from_doc( array $doc ): array {
	$overrides = isset( $doc['overrides'] ) ? gutendocs_sanitize_overrides_meta( $doc['overrides'] ) : array();
	$inherited = isset( $doc['inherited'] ) && is_array( $doc['inherited'] ) ? $doc['inherited'] : array();
	$effective = isset( $doc['effective'] ) && is_array( $doc['effective'] ) ? $doc['effective'] : array();
	$provenance = isset( $doc['provenance'] ) && is_array( $doc['provenance'] ) ? $doc['provenance'] : array();
	$featured_image = isset( $doc['featuredImage'] ) && is_string( $doc['featuredImage'] ) && '' !== $doc['featuredImage']
		? $doc['featuredImage']
		: null;

	return array(
		'overrides'     => $overrides,
		'inherited'     => $inherited,
		'effective'     => $effective,
		'provenance'    => $provenance,
		'featuredImage' => $featured_image,
	);
}

/**
 * Read the confirmed private snapshot for a managed post.
 *
 * @return array<string, mixed>
 */
function gutendocs_get_confirmed_snapshot( int $post_id ): array {
	$raw = get_post_meta( $post_id, '_gutendocs_snapshot', true );
	if ( is_string( $raw ) && '' !== $raw ) {
		$decoded = json_decode( $raw, true );
		if ( is_array( $decoded ) ) {
			return gutendocs_extract_snapshot_from_doc( $decoded );
		}
	}

	$stored_overrides = get_post_meta( $post_id, '_gutendocs_overrides', true );
	return array(
		'overrides'     => gutendocs_sanitize_overrides_meta( $stored_overrides ),
		'inherited'     => array(),
		'effective'     => array(),
		'provenance'    => array(),
		'featuredImage' => null,
	);
}

/**
 * Project ONLY authored overrides into `_gutendocs_overrides`, sync Featured Image thumbnail,
 * and persist `_gutendocs_snapshot` and `_gutendocs_last_confirmed` atomically.
 *
 * Must be called under `$GLOBALS['gutendocs_importing'] = true` (or inside import/reload/save ack).
 *
 * @param int                  $post_id        Post ID.
 * @param array<string, mixed> $doc_data       Document data containing overrides/inherited/effective/provenance/featuredImage.
 * @param array<string, mixed> $confirmed_post Native confirmed post fields (`key`, `baseHash`, `post_title`, etc.).
 * @return array{snapshot: array<string, mixed>, thumbnail_id: int}
 */
function gutendocs_apply_document_metadata_projection(
	int $post_id,
	array $doc_data,
	array $confirmed_post
): array {
	$snapshot = gutendocs_extract_snapshot_from_doc( $doc_data );

	if ( empty( $snapshot['overrides'] ) ) {
		delete_post_meta( $post_id, '_gutendocs_overrides' );
	} else {
		update_post_meta( $post_id, '_gutendocs_overrides', $snapshot['overrides'] );
	}

	$feat_digest    = isset( $doc_data['featuredImageDigest'] ) && is_string( $doc_data['featuredImageDigest'] )
		? $doc_data['featuredImageDigest']
		: null;
	$digest_changed = false;
	$thumbnail_id   = gutendocs_sync_post_thumbnail_from_relpath(
		$post_id,
		$snapshot['featuredImage'],
		$feat_digest,
		$digest_changed
	);

	update_post_meta( $post_id, '_gutendocs_snapshot', wp_json_encode( $snapshot ) );

	$confirmed_record = array_merge(
		$confirmed_post,
		array(
			'overrides'    => $snapshot['overrides'],
			'snapshot'     => $snapshot,
			'thumbnail_id' => $thumbnail_id,
		)
	);
	update_post_meta( $post_id, '_gutendocs_last_confirmed', wp_json_encode( $confirmed_record ) );

	return array(
		'snapshot'                 => $snapshot,
		'thumbnail_id'             => $thumbnail_id,
		'thumbnail_digest_changed' => $digest_changed,
	);
}

/**
 * Restore `_gutendocs_metadata`, `_gutendocs_overrides`, `_gutendocs_snapshot`, version meta, and `_thumbnail_id`
 * from `_gutendocs_last_confirmed` during a SQLite rollback.
 *
 * @param int                  $post_id   Post ID.
 * @param array<string, mixed> $confirmed Decoded `_gutendocs_last_confirmed` record.
 */
function gutendocs_restore_metadata_from_confirmed( int $post_id, array $confirmed ): void {
	if ( isset( $confirmed['sourceGeneration'] ) && is_string( $confirmed['sourceGeneration'] ) && '' !== $confirmed['sourceGeneration'] ) {
		update_post_meta( $post_id, '_gutendocs_source_generation', $confirmed['sourceGeneration'] );
	}
	if ( isset( $confirmed['projectionHash'] ) && is_string( $confirmed['projectionHash'] ) && '' !== $confirmed['projectionHash'] ) {
		update_post_meta( $post_id, '_gutendocs_projection_hash', $confirmed['projectionHash'] );
	}
	if ( isset( $confirmed['revision'] ) && (int) $confirmed['revision'] > 0 ) {
		update_post_meta( $post_id, '_gutendocs_revision', (int) $confirmed['revision'] );
	}
	if ( isset( $confirmed['metadata'] ) && is_array( $confirmed['metadata'] ) ) {
		update_post_meta( $post_id, '_gutendocs_metadata', wp_json_encode( $confirmed['metadata'] ) );
	}

	if ( array_key_exists( 'overrides', $confirmed ) ) {
		$prior_overrides = gutendocs_sanitize_overrides_meta( $confirmed['overrides'] );
		if ( empty( $prior_overrides ) ) {
			delete_post_meta( $post_id, '_gutendocs_overrides' );
		} else {
			update_post_meta( $post_id, '_gutendocs_overrides', $prior_overrides );
		}
	} else {
		delete_post_meta( $post_id, '_gutendocs_overrides' );
	}

	if ( isset( $confirmed['snapshot'] ) && is_array( $confirmed['snapshot'] ) ) {
		update_post_meta( $post_id, '_gutendocs_snapshot', wp_json_encode( $confirmed['snapshot'] ) );
	}

	$prior_thumb = isset( $confirmed['thumbnail_id'] ) ? (int) $confirmed['thumbnail_id'] : 0;
	if ( $prior_thumb > 0 ) {
		set_post_thumbnail( $post_id, $prior_thumb );
	} else {
		delete_post_thumbnail( $post_id );
	}
}

/**
 * Append confirmed `overrides`, `inherited`, `effective`, `provenance`, and `featuredImage`
 * onto REST `gutendocs` response payload in `edit` context for authorized editors.
 *
 * @param array<string, mixed> $gutendocs_data Base `{ key, baseHash }` payload.
 * @param int                  $post_id        Post ID.
 * @param WP_REST_Request      $request        REST request.
 * @return array<string, mixed>
 */
function gutendocs_attach_edit_snapshot_to_rest_data(
	array $gutendocs_data,
	int $post_id,
	WP_REST_Request $request
): array {
	if ( 'edit' !== $request->get_param( 'context' ) || ! current_user_can( 'edit_post', $post_id ) ) {
		return $gutendocs_data;
	}

	$snapshot   = gutendocs_get_confirmed_snapshot( $post_id );
	$list_paths = gutendocs_override_list_paths();

	$gutendocs_data['overrides']     = gutendocs_encode_nested_map_for_json( $snapshot['overrides'], $list_paths );
	$gutendocs_data['inherited']     = gutendocs_encode_nested_map_for_json( $snapshot['inherited'], $list_paths );
	$gutendocs_data['effective']     = gutendocs_encode_nested_map_for_json( $snapshot['effective'], $list_paths );
	$gutendocs_data['provenance']    = gutendocs_encode_flat_map_for_json( $snapshot['provenance'] );
	$gutendocs_data['featuredImage'] = $snapshot['featuredImage'];

	return $gutendocs_data;
}

/**
 * Register `rest_after_insert_{$post_type}` hooks for all managed post types so REST saves
 * execute one combined atomic write-through AFTER post fields, featured_media, and meta update.
 */
function gutendocs_register_rest_metadata_hooks(): void {
	foreach ( gutendocs_managed_post_types() as $post_type ) {
		add_action( "rest_after_insert_{$post_type}", 'gutendocs_on_rest_after_insert', 20, 3 );
	}
}

/**
 * Mark the current REST request as a managed write whose IPC persistence should defer
 * from `save_post` until `rest_after_insert_{$post_type}`.
 *
 * @param array<string, mixed> $context Pending write context.
 */
function gutendocs_begin_pending_rest_write( array $context ): void {
	$GLOBALS['gutendocs_pending_rest_write'] = array_merge(
		array(
			'active'               => true,
			'resolved'             => false,
			'is_create'            => false,
			'post_id'              => 0,
			'post_type'            => '',
			'key'                  => '',
			'base_hash'            => null,
			'source_generation'    => null,
			'pre_write_revision'   => 0,
			'pre_write_base_hash'  => '',
			'is_overwrite'         => false,
			'explicit_parent_sent' => false,
			'requested_slug'       => null,
		),
		$context
	);
}

/**
 * Check whether `gutendocs_on_save_post` should defer IPC for the active managed REST write.
 * Records the created post ID when handling REST `create_item`.
 */
function gutendocs_defer_rest_save_post( int $post_id, WP_Post $post ): bool {
	if ( empty( $GLOBALS['gutendocs_pending_rest_write'] ) || ! is_array( $GLOBALS['gutendocs_pending_rest_write'] ) ) {
		return false;
	}
	$pending = $GLOBALS['gutendocs_pending_rest_write'];
	if ( empty( $pending['active'] ) || ! empty( $pending['resolved'] ) ) {
		return false;
	}
	if ( '' !== (string) $pending['post_type'] && $post->post_type !== (string) $pending['post_type'] ) {
		return false;
	}
	$pending_id = (int) ( $pending['post_id'] ?? 0 );
	if ( $pending_id > 0 && $pending_id !== $post_id ) {
		return false;
	}
	if ( 0 === $pending_id ) {
		$GLOBALS['gutendocs_pending_rest_write']['post_id'] = $post_id;
	}
	return true;
}

/**
 * Reconcile any unresolved pending REST write (e.g. WordPress core failed in `handle_featured_media`
 * or `meta->update_value` AFTER `wp_update_post`/`wp_insert_post` mutated SQLite, so
 * `rest_after_insert_{$post_type}` never fired). Always clears pending globals.
 */
function gutendocs_reconcile_pending_rest_write(): void {
	$pending = isset( $GLOBALS['gutendocs_pending_rest_write'] ) && is_array( $GLOBALS['gutendocs_pending_rest_write'] )
		? $GLOBALS['gutendocs_pending_rest_write']
		: null;

	unset(
		$GLOBALS['gutendocs_pending_rest_write'],
		$GLOBALS['gutendocs_active_rest_base_hash'],
		$GLOBALS['gutendocs_requested_slug'],
		$GLOBALS['gutendocs_pending_move']
	);

	if ( null === $pending || empty( $pending['active'] ) || ! empty( $pending['resolved'] ) ) {
		return;
	}

	$post_id = (int) ( $pending['post_id'] ?? 0 );
	if ( $post_id <= 0 ) {
		return;
	}

	$post = get_post( $post_id );
	if ( $post instanceof WP_Post && 'auto-draft' === $post->post_status ) {
		return;
	}

	$rolled_back = gutendocs_rollback_post( $post_id );
	if ( ! $rolled_back ) {
		update_option( 'gutendocs_write_locked', 1 );
	}
}

/**
 * Shared write-through persistence helper used by both `rest_after_insert_{$post_type}`
 * (combined REST save) and `gutendocs_on_save_post` (non-REST saves).
 *
 * @param WP_Post              $post    Saved post object.
 * @param array<string, mixed> $options Optional overrides/featuredImage/baseHash/requestedSlug data.
 */
function gutendocs_persist_post_save( WP_Post $post, array $options = array() ): void {
	$post_id = (int) $post->ID;

	if ( ( defined( 'DOING_AUTOSAVE' ) && DOING_AUTOSAVE ) || ! empty( $GLOBALS['gutendocs_handling_autosave'] ) ) {
		return;
	}

	if ( function_exists( 'gutendocs_is_post_tombstoned' ) && gutendocs_is_post_tombstoned( $post_id ) ) {
		gutendocs_rollback_post( $post_id );
		gutendocs_record_sync_error(
			new WP_Error(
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
			)
		);
		return;
	}

	if ( gutendocs_is_write_locked() ) {
		gutendocs_rollback_post( $post_id );
		gutendocs_record_sync_error(
			new WP_Error(
				'gutendocs_write_locked',
				'Gutendocs locked further writes after a reconciliation failure. Restart gutendocs edit to reimport.',
				array( 'status' => 409 )
			)
		);
		return;
	}

	$folder = gutendocs_folder_for_post_type( $post->post_type );
	if ( null === $folder ) {
		return;
	}

	$existing_key = (string) get_post_meta( $post_id, '_gutendocs_key', true );
	if ( array_key_exists( 'base_hash', $options ) ) {
		$base_hash = $options['base_hash'];
	} elseif ( array_key_exists( 'gutendocs_active_rest_base_hash', $GLOBALS ) ) {
		$base_hash = $GLOBALS['gutendocs_active_rest_base_hash'];
	} else {
		$base_hash = gutendocs_request_base_hash( $post_id, null );
	}

	$source_gen = array_key_exists( 'source_generation', $options )
		? $options['source_generation']
		: (string) get_post_meta( $post_id, '_gutendocs_source_generation', true );
	$is_overwrite         = ! empty( $options['is_overwrite'] );
	$explicit_parent_sent = ! empty( $options['explicit_parent_sent'] );
	$pre_write_rev        = isset( $options['pre_write_revision'] ) ? (int) $options['pre_write_revision'] : (int) get_post_meta( $post_id, '_gutendocs_revision', true );
	$pre_write_hash       = isset( $options['pre_write_base_hash'] ) ? (string) $options['pre_write_base_hash'] : (string) get_post_meta( $post_id, '_gutendocs_base_hash', true );

	if ( array_key_exists( 'requested_slug', $options ) ) {
		$requested_slug = is_string( $options['requested_slug'] ) ? $options['requested_slug'] : null;
	} elseif ( isset( $GLOBALS['gutendocs_requested_slug'] ) && is_string( $GLOBALS['gutendocs_requested_slug'] ) ) {
		$requested_slug = $GLOBALS['gutendocs_requested_slug'];
	} else {
		$requested_slug = null;
	}
	unset( $GLOBALS['gutendocs_active_rest_base_hash'], $GLOBALS['gutendocs_requested_slug'] );

	$is_create = ( '' === $existing_key );
	$slug      = null !== $requested_slug && '' !== $requested_slug
		? $requested_slug
		: sanitize_title( '' !== $post->post_name ? $post->post_name : $post->post_title );
	if ( '' === $slug ) {
		$slug = 'untitled-' . $post_id;
	}

	$key     = $is_create ? ( $folder . '/' . $slug ) : $existing_key;
	$new_key = null;

	$raw_confirmed = get_post_meta( $post_id, '_gutendocs_last_confirmed', true );
	$confirmed     = is_string( $raw_confirmed ) ? json_decode( $raw_confirmed, true ) : null;

	if ( ! $is_create ) {
		$prev_slug = is_array( $confirmed ) && isset( $confirmed['post_name'] )
			? (string) $confirmed['post_name']
			: '';
		if ( '' !== $prev_slug && $slug !== $prev_slug ) {
			$candidate_new_key = gutendocs_compute_sibling_key( $existing_key, $slug );
			if ( $candidate_new_key !== $existing_key ) {
				$new_key = $candidate_new_key;
			}
		}
	} else {
		$base_hash  = null;
		$source_gen = null;
	}

	$metadata = array(
		'title'  => (string) $post->post_title,
		'status' => 'draft' === $post->post_status ? 'draft' : 'publish',
		'order'  => (int) $post->menu_order,
	);

	if ( is_post_type_hierarchical( $post->post_type ) ) {
		$confirmed_parent = is_array( $confirmed ) && array_key_exists( 'post_parent', $confirmed )
			? (int) $confirmed['post_parent']
			: null;
		$prev_meta_raw    = get_post_meta( $post_id, '_gutendocs_metadata', true );
		$prev_meta        = is_string( $prev_meta_raw ) ? json_decode( $prev_meta_raw, true ) : null;
		$had_explicit     = is_array( $prev_meta ) && array_key_exists( 'parent', $prev_meta );
		$current_parent   = (int) $post->post_parent;

		if ( $is_overwrite || $explicit_parent_sent ) {
			// Honor explicit parent changes/clears even on overwrite, but do not materialize
			// an unchanged inferred parent into frontmatter when `parent` was never authored.
			if ( $current_parent > 0 ) {
				if ( ! $is_create && ! $had_explicit && null !== $confirmed_parent && $current_parent === $confirmed_parent ) {
					// Keep inferred parent omitted unless parent was previously explicit or changed.
				} else {
					$parent_key = (string) get_post_meta( $current_parent, '_gutendocs_key', true );
					if ( '' !== $parent_key && 0 === strpos( $parent_key, $folder . '/' ) ) {
						$metadata['parent'] = substr( $parent_key, strlen( $folder ) + 1 );
					}
				}
			} elseif (
				$had_explicit ||
				( null !== $confirmed_parent && $confirmed_parent > 0 ) ||
				( '' !== $existing_key && $existing_key !== ( $folder . '/index' ) )
			) {
				$metadata['parent'] = null;
			}
		} elseif ( ! $is_create && null !== $confirmed_parent && $current_parent === $confirmed_parent ) {
			// Parent did not change in the editor: only include `parent` if it was already explicitly authored.
			if ( $had_explicit ) {
				$metadata['parent'] = $prev_meta['parent'];
			}
		} elseif ( $current_parent > 0 ) {
			$parent_key = (string) get_post_meta( $current_parent, '_gutendocs_key', true );
			if ( '' !== $parent_key && 0 === strpos( $parent_key, $folder . '/' ) ) {
				$metadata['parent'] = substr( $parent_key, strlen( $folder ) + 1 );
			}
		} elseif (
			( ! $is_create && null !== $confirmed_parent && $confirmed_parent > 0 ) ||
			( $had_explicit && null !== $prev_meta['parent'] )
		) {
			// User explicitly cleared a previously set or inferred parent.
			$metadata['parent'] = null;
		}
	}

	$ipc_payload = array(
		'newKey'      => $new_key,
		'metadata'    => $metadata,
		'postContent' => (string) $post->post_content,
	);
	if ( is_string( $source_gen ) && '' !== $source_gen ) {
		$ipc_payload['sourceGeneration'] = $source_gen;
	}

	if ( ! empty( $options['has_overrides'] ) ) {
		$ipc_payload['overrides'] = $options['overrides'];
	}
	if ( ! empty( $options['has_featured_image'] ) ) {
		$ipc_payload['featuredImage'] = $options['featured_image'];
	}

	$ipc_payload = apply_filters(
		'gutendocs_save_ipc_payload',
		$ipc_payload,
		$post,
		$existing_key,
		$is_create
	);

	$reply = gutendocs_ipc_request( 'save', $key, $base_hash, $ipc_payload, 15000 );

	if ( 'ok' === ( $reply['status'] ?? '' ) ) {
		$final_key       = (string) ( $reply['key'] ?? $key );
		$final_hash      = (string) ( $reply['currentHash'] ?? '' );
		$final_gen       = (string) ( $reply['sourceGeneration'] ?? $source_gen );
		$final_proj_hash = (string) ( $reply['projectionHash'] ?? '' );
		$final_rev       = isset( $reply['revision'] ) ? (int) $reply['revision'] : 0;
		$final_slug      = (string) ( $reply['slug'] ?? $slug );
		$doc_reply       = isset( $reply['document'] ) && is_array( $reply['document'] ) ? $reply['document'] : array();
		$final_content   = isset( $doc_reply['postContent'] ) && is_string( $doc_reply['postContent'] )
			? $doc_reply['postContent']
			: (string) $post->post_content;

		$final_metadata = isset( $doc_reply['metadata'] ) && is_array( $doc_reply['metadata'] )
			? $doc_reply['metadata']
			: ( isset( $reply['metadata'] ) && is_array( $reply['metadata'] ) ? $reply['metadata'] : $metadata );

		$prev_importing                 = ! empty( $GLOBALS['gutendocs_importing'] );
		$GLOBALS['gutendocs_importing'] = true;
		kses_remove_filters();
		try {
			// If Node projected editor media URLs on save ack, keep SQLite post_content aligned
			if ( $final_content !== (string) $post->post_content ) {
				wp_update_post(
					wp_slash(
						array(
							'ID'           => $post_id,
							'post_content' => $final_content,
						)
					)
				);
			}

			update_post_meta( $post_id, '_gutendocs_key', $final_key );
			update_post_meta( $post_id, '_gutendocs_base_hash', $final_hash );
			if ( '' !== $final_gen ) {
				update_post_meta( $post_id, '_gutendocs_source_generation', $final_gen );
			}
			if ( '' !== $final_proj_hash ) {
				update_post_meta( $post_id, '_gutendocs_projection_hash', $final_proj_hash );
			}
			if ( $final_rev > 0 ) {
				update_post_meta( $post_id, '_gutendocs_revision', $final_rev );
			}
			update_post_meta( $post_id, '_gutendocs_metadata', wp_json_encode( $final_metadata ) );

			$confirmed_post = array(
				'key'              => $final_key,
				'baseHash'         => $final_hash,
				'sourceGeneration' => $final_gen,
				'projectionHash'   => $final_proj_hash,
				'revision'         => $final_rev,
				'post_title'       => (string) $post->post_title,
				'post_name'        => $final_slug,
				'post_content'     => $final_content,
				'post_status'      => (string) $post->post_status,
				'menu_order'       => (int) $post->menu_order,
				'post_parent'      => (int) $post->post_parent,
				'metadata'         => $final_metadata,
			);

			// Always sync `_gutendocs_overrides`, `_gutendocs_snapshot`, `_gutendocs_last_confirmed`,
			// and thumbnail from Node's acknowledgement BEFORE `rest_prepare_{$post_type}` runs.
			gutendocs_apply_document_metadata_projection( $post_id, $doc_reply, $confirmed_post );
		} finally {
			kses_init_filters();
			$GLOBALS['gutendocs_importing'] = $prev_importing;
		}
		do_action( 'gutendocs_after_save_ok', $post_id, $post, $reply );
		return;
	}

	// Negative acknowledgement or timeout: quarantine if retired, else roll back SQLite ONLY if SQLite hasn't advanced.
	$is_retired = ! empty( $reply['retired'] )
		|| in_array( (string) ( $reply['code'] ?? '' ), array( 'DOCUMENT_RETIRED', 'DOCUMENT_MISSING' ), true );

	$rolled_back = true;
	if ( $is_retired && ! $is_create && function_exists( 'gutendocs_quarantine_post' ) ) {
		gutendocs_rollback_post( $post_id );
		gutendocs_quarantine_post( $post_id, 'deleted' );
	} else {
		$current_rev  = (int) get_post_meta( $post_id, '_gutendocs_revision', true );
		$current_hash = (string) get_post_meta( $post_id, '_gutendocs_base_hash', true );
		$sqlite_advanced = ( ! $is_create ) && (
			( $pre_write_rev > 0 && $current_rev > $pre_write_rev ) ||
			( '' !== $pre_write_hash && '' !== $current_hash && $current_hash !== $pre_write_hash )
		);
		if ( ! $sqlite_advanced ) {
			$rolled_back = gutendocs_rollback_post( $post_id );
			if ( ! $rolled_back ) {
				update_option( 'gutendocs_write_locked', 1 );
			}
		}
	}

	$status      = (string) ( $reply['status'] ?? 'error' );
	$http_status = 'conflict' === $status ? 409 : ( 'invalid' === $status ? 422 : 500 );
	$default_code = $is_retired
		? 'gutendocs_document_retired'
		: ( 'conflict' === $status ? 'gutendocs_disk_conflict' : 'gutendocs_save_failed' );
	$error_code  = apply_filters( 'gutendocs_save_error_code', $default_code, $reply );
	$message     = (string) ( $reply['message'] ?? 'Failed to save document to disk.' );
	$error_data  = apply_filters(
		'gutendocs_save_error_data',
		array(
			'key'                => $key,
			'baseHash'           => $base_hash,
			'currentHash'        => $reply['currentHash'] ?? null,
			'sourceGeneration'   => $reply['sourceGeneration'] ?? null,
			'projectionHash'     => $reply['projectionHash'] ?? null,
			'exists'             => $reply['exists'] ?? ! $is_retired,
			'retired'            => $is_retired,
			'diagnostics'        => $reply['diagnostics'] ?? null,
			'affectedReferences' => $reply['affectedReferences'] ?? null,
			'writeLocked'        => ! $rolled_back,
		),
		$reply,
		$post
	);

	gutendocs_record_sync_error(
		new WP_Error(
			$error_code,
			$message,
			array(
				'status'    => $http_status,
				'gutendocs' => $error_data,
			)
		)
	);
}

/**
 * Deferred combined REST write-through handler (`rest_after_insert_{$post_type}`).
 * Runs AFTER WP_REST_Posts_Controller finishes `wp_update_post`/`wp_insert_post`,
 * `handle_featured_media`, and `meta->update_value`.
 *
 * @param WP_Post         $post     Saved post object.
 * @param WP_REST_Request $request  REST request.
 * @param bool            $creating True when creating, false when updating.
 */
function gutendocs_on_rest_after_insert( WP_Post $post, WP_REST_Request $request, bool $creating ): void {
	unset( $creating );
	if ( gutendocs_is_importing() ) {
		return;
	}
	if (
		( defined( 'DOING_AUTOSAVE' ) && DOING_AUTOSAVE ) ||
		! empty( $GLOBALS['gutendocs_handling_autosave'] ) ||
		false !== strpos( (string) $request->get_route(), '/autosaves' )
	) {
		return;
	}

	$pending = isset( $GLOBALS['gutendocs_pending_rest_write'] ) && is_array( $GLOBALS['gutendocs_pending_rest_write'] )
		? $GLOBALS['gutendocs_pending_rest_write']
		: null;
	if ( null === $pending || empty( $pending['active'] ) || ! empty( $pending['resolved'] ) ) {
		return;
	}

	$pending_id = (int) ( $pending['post_id'] ?? 0 );
	if ( $pending_id > 0 && $pending_id !== (int) $post->ID ) {
		return;
	}

	$GLOBALS['gutendocs_pending_rest_write']['post_id']  = (int) $post->ID;
	$GLOBALS['gutendocs_pending_rest_write']['resolved'] = true;

	$fresh_post = get_post( (int) $post->ID );
	if ( ! $fresh_post instanceof WP_Post ) {
		return;
	}
	if ( wp_is_post_revision( $fresh_post->ID ) || wp_is_post_autosave( $fresh_post->ID ) ) {
		return;
	}
	if ( in_array( $fresh_post->post_status, array( 'auto-draft', 'inherit', 'trash', 'gutendocs_retired' ), true ) ) {
		return;
	}
	if ( ! in_array( $fresh_post->post_type, gutendocs_managed_post_types(), true ) ) {
		return;
	}

	$options = array(
		'base_hash'            => $pending['base_hash'] ?? null,
		'source_generation'    => $pending['source_generation'] ?? null,
		'pre_write_revision'   => (int) ( $pending['pre_write_revision'] ?? 0 ),
		'pre_write_base_hash'  => (string) ( $pending['pre_write_base_hash'] ?? '' ),
		'is_overwrite'         => ! empty( $pending['is_overwrite'] ),
		'explicit_parent_sent' => ! empty( $pending['explicit_parent_sent'] ),
		'requested_slug'       => $pending['requested_slug'] ?? null,
		'has_overrides'        => false,
		'has_featured_image'   => false,
	);

	// Only include `overrides` when the REST request explicitly submitted `meta._gutendocs_overrides`.
	$meta_param = $request->get_param( 'meta' );
	if ( is_array( $meta_param ) && array_key_exists( '_gutendocs_overrides', $meta_param ) ) {
		$stored_overrides          = get_post_meta( $fresh_post->ID, '_gutendocs_overrides', true );
		$sanitized_overrides       = gutendocs_sanitize_overrides_meta( $stored_overrides );
		$options['has_overrides']  = true;
		$options['overrides']      = gutendocs_encode_nested_map_for_json(
			$sanitized_overrides,
			gutendocs_override_list_paths()
		);
	}

	// Only include `featuredImage` when the REST request explicitly submitted `featured_media`.
	if ( $request->has_param( 'featured_media' ) ) {
		$featured_media_id = (int) $request->get_param( 'featured_media' );
		if ( $featured_media_id <= 0 ) {
			$options['has_featured_image'] = true;
			$options['featured_image']     = null;
		} else {
			$att          = get_post( $featured_media_id );
			$is_valid_att = $att instanceof WP_Post
				&& 'attachment' === $att->post_type
				&& ( wp_attachment_is_image( $featured_media_id ) || 0 === strpos( (string) $att->post_mime_type, 'image/' ) );
			$raw_rel      = $is_valid_att ? (string) get_post_meta( $featured_media_id, '_gutendocs_media_relpath', true ) : '';
			$safe_rel     = '' !== $raw_rel ? gutendocs_normalize_safe_media_relpath( $raw_rel ) : null;

			if ( ! $is_valid_att || null === $safe_rel ) {
				$rolled_back = gutendocs_rollback_post( $fresh_post->ID );
				if ( ! $rolled_back ) {
					update_option( 'gutendocs_write_locked', 1 );
				}
				gutendocs_record_sync_error(
					new WP_Error(
						'gutendocs_invalid_featured_media',
						'Featured image must be a local image file managed by Gutendocs.',
						array(
							'status'    => 400,
							'gutendocs' => array(
								'writeLocked' => ! $rolled_back,
							),
						)
					)
				);
				return;
			}

			$options['has_featured_image'] = true;
			$options['featured_image']     = $safe_rel;
		}
	}

	gutendocs_persist_post_save( $fresh_post, $options );
}

/**
 * Enqueue the standalone Gutenberg Document Sidebar script (`assets/document-panel.js`)
 * strictly for managed post types, with explicit WordPress script dependencies and zero
 * hardcoded loopback/localhost URLs.
 */
function gutendocs_enqueue_document_panel_assets(): void {
	$post = get_post();
	if ( ! $post instanceof WP_Post || ! in_array( $post->post_type, gutendocs_managed_post_types(), true ) ) {
		return;
	}

	$panel_url = function_exists( 'gutendocs_bridge_url' )
		? gutendocs_bridge_url( 'assets/document-panel.js' )
		: ( function_exists( 'gutendocs_rewrite_origin_url' )
			? gutendocs_rewrite_origin_url( GUTENDOCS_BRIDGE_URL . '/assets/document-panel.js' )
			: GUTENDOCS_BRIDGE_URL . '/assets/document-panel.js' );

	wp_enqueue_script(
		'gutendocs-document-panel',
		$panel_url,
		array( 'wp-plugins', 'wp-editor', 'wp-components', 'wp-data', 'wp-element', 'wp-i18n' ),
		'1.1.0',
		true
	);

	$config     = gutendocs_bridge_config();
	$snapshot   = gutendocs_get_confirmed_snapshot( (int) $post->ID );
	$list_paths = gutendocs_override_list_paths();

	$panel_state = array(
		'postId'         => (int) $post->ID,
		'postType'       => (string) $post->post_type,
		'folder'         => (string) ( gutendocs_folder_for_post_type( $post->post_type ) ?? '' ),
		'metadataFields' => array_values( (array) ( $config['metadataFields'] ?? array() ) ),
		'overrides'      => gutendocs_encode_nested_map_for_json( $snapshot['overrides'], $list_paths ),
		'inherited'      => gutendocs_encode_nested_map_for_json( $snapshot['inherited'], $list_paths ),
		'effective'      => gutendocs_encode_nested_map_for_json( $snapshot['effective'], $list_paths ),
		'provenance'     => gutendocs_encode_flat_map_for_json( $snapshot['provenance'] ),
		'featuredImage'  => $snapshot['featuredImage'],
	);

	if ( function_exists( 'wp_add_inline_script' ) ) {
		wp_add_inline_script(
			'gutendocs-document-panel',
			'window.gutendocsDocumentPanelState = ' . wp_json_encode( $panel_state ) . ';',
			'before'
		);
	} elseif ( function_exists( 'wp_localize_script' ) ) {
		wp_localize_script(
			'gutendocs-document-panel',
			'gutendocsDocumentPanelState',
			$panel_state
		);
	}
}
