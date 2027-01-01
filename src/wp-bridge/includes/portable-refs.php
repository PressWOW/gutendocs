<?php
/**
 * Gutendocs Bridge - Shared Portable Block Refs, Hydration, and Markdown Link Resolution
 */

defined( 'ABSPATH' ) || exit;

function gutendocs_public_post_types(): array {
	$config = function_exists( 'gutendocs_bridge_config' ) ? gutendocs_bridge_config() : array();
	$result = array();
	foreach ( (array) ( $config['contentTypes'] ?? array() ) as $ct ) {
		if ( ! empty( $ct['type'] ) && ( ! array_key_exists( 'public', $ct ) || false !== $ct['public'] ) ) {
			$result[] = (string) $ct['type'];
		}
	}
	if ( ! empty( $result ) ) {
		return array_values( array_unique( $result ) );
	}
	return function_exists( 'gutendocs_managed_post_types' )
		? array_values( array_diff( gutendocs_managed_post_types(), array( 'wp_block' ) ) )
		: array( 'page', 'post' );
}

function gutendocs_is_public_post_type( string $post_type ): bool {
	return in_array( $post_type, gutendocs_public_post_types(), true );
}

function gutendocs_normalize_origin_in_markup( string $markup, string $origin_regex, string $escaped_origin_regex ): string {
	$boundary  = '(?=[?\#"\'\s<>)\]}]|\\\\"|$)';
	$unescaped = preg_replace( '#' . $origin_regex . '(?:/|' . $boundary . ')#i', '/', $markup );
	$markup    = is_string( $unescaped ) ? $unescaped : $markup;
	$escaped   = preg_replace_callback(
		'#' . $escaped_origin_regex . '(?:\\\\/((?:[^"\'\s<>\\\\]|\\\\/)*)|' . $boundary . ')#i',
		static fn( array $m ): string => '/' . ( isset( $m[1] ) ? str_replace( '\\/', '/', $m[1] ) : '' ),
		$markup
	);
	return is_string( $escaped ) ? $escaped : $markup;
}

function gutendocs_normalize_portable_theme_markup( string $markup ): string {
	$home = function_exists( 'home_url' ) ? rtrim( (string) home_url(), '/' ) : '';
	if ( '' !== $home ) {
		$markup = gutendocs_normalize_origin_in_markup(
			$markup,
			preg_quote( $home, '#' ),
			preg_quote( str_replace( '/', '\\/', $home ), '#' )
		);
	}
	return gutendocs_normalize_origin_in_markup(
		$markup,
		'https?://(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?',
		'https?:\\\\/\\\\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?'
	);
}

function gutendocs_reset_active_doc_lookup(): void {
	$GLOBALS['gutendocs_active_doc_lookup_cache'] = null;
}

function gutendocs_active_doc_lookup( bool $reset = false ): array {
	if ( $reset ) {
		$GLOBALS['gutendocs_active_doc_lookup_cache'] = null;
	}
	if ( is_array( $GLOBALS['gutendocs_active_doc_lookup_cache'] ?? null ) ) {
		return $GLOBALS['gutendocs_active_doc_lookup_cache'];
	}

	$key_to_info   = array();
	$route_to_info = array();
	$types         = function_exists( 'gutendocs_managed_post_types' ) ? gutendocs_managed_post_types() : array( 'page', 'post', 'wp_block' );
	$statuses      = function_exists( 'gutendocs_valid_document_statuses' ) ? gutendocs_valid_document_statuses() : array( 'publish', 'draft', 'private', 'pending', 'future' );
	$public_set    = array_flip( gutendocs_public_post_types() );
	$rows          = array();

	global $wpdb;
	if ( is_object( $wpdb ) && ! empty( $wpdb->posts ) && ! empty( $wpdb->postmeta ) && method_exists( $wpdb, 'get_results' ) && method_exists( $wpdb, 'prepare' ) && $types && $statuses ) {
		$t_ph = implode( ', ', array_fill( 0, count( $types ), '%s' ) );
		$s_ph = implode( ', ', array_fill( 0, count( $statuses ), '%s' ) );
		$sql  = $wpdb->prepare(
			"SELECT p.ID, p.post_type, mk.meta_value AS doc_key, mr.meta_value AS doc_route
			 FROM {$wpdb->posts} p
			 INNER JOIN {$wpdb->postmeta} mk ON mk.post_id = p.ID AND mk.meta_key = '_gutendocs_key' AND mk.meta_value != ''
			 LEFT JOIN {$wpdb->postmeta} mr ON mr.post_id = p.ID AND mr.meta_key = '_gutendocs_route'
			 WHERE p.post_type IN ($t_ph) AND p.post_status IN ($s_ph) ORDER BY p.ID ASC",
			...array_merge( $types, $statuses )
		);
		foreach ( (array) $wpdb->get_results( $sql ) as $row ) {
			if ( is_object( $row ) ) {
				$rows[] = array( (int) ( $row->ID ?? 0 ), (string) ( $row->post_type ?? '' ), (string) ( $row->doc_key ?? '' ), (string) ( $row->doc_route ?? '' ) );
			}
		}
	} elseif ( function_exists( 'get_posts' ) && function_exists( 'get_post_meta' ) ) {
		$posts = get_posts(
			array( 'post_type' => $types, 'post_status' => $statuses, 'posts_per_page' => -1, 'meta_key' => '_gutendocs_key', 'orderby' => 'ID', 'order' => 'ASC', 'update_post_term_cache' => false, 'suppress_filters' => true )
		);
		$ids = array_values( array_filter( array_map( static fn( $p ): int => $p instanceof WP_Post ? (int) $p->ID : 0, (array) $posts ) ) );
		if ( $ids && function_exists( 'update_meta_cache' ) ) {
			update_meta_cache( 'post', $ids );
		}
		foreach ( (array) $posts as $item ) {
			if ( $item instanceof WP_Post ) {
				$id     = (int) $item->ID;
				$rows[] = array( $id, (string) $item->post_type, (string) get_post_meta( $id, '_gutendocs_key', true ), (string) get_post_meta( $id, '_gutendocs_route', true ) );
			}
		}
	}

	foreach ( $rows as list( $id, $type, $key, $raw_route ) ) {
		if ( $id <= 0 || '' === $key ) {
			continue;
		}
		$is_public = isset( $public_set[ $type ] );
		$norm      = function_exists( 'gutendocs_normalize_route' )
			? ( '' !== $raw_route ? gutendocs_normalize_route( $raw_route ) : '' )
			: ( '' !== trim( str_replace( '\\', '/', $raw_route ), '/' ) ? '/' . strtolower( trim( str_replace( '\\', '/', $raw_route ), '/' ) ) . '/' : ( '' !== $raw_route ? '/' : '' ) );
		$route     = $is_public ? $norm : '';
		$info      = array( 'id' => $id, 'type' => $type, 'route' => $route, 'public' => $is_public, 'key' => $key );
		$key_to_info[ strtolower( $key ) ] = $info;
		if ( $is_public && '' !== $route ) {
			$route_to_info[ strtolower( $route ) ] = $info;
		}
	}

	return $GLOBALS['gutendocs_active_doc_lookup_cache'] = array( 'key_to_info' => $key_to_info, 'route_to_info' => $route_to_info );
}

function gutendocs_strip_doc_ref_key( string $raw, bool $allow_plain_rel = false ): ?array {
	$trimmed = trim( $raw );
	if ( '' === $trimmed ) {
		return null;
	}
	if ( str_starts_with( $trimmed, 'gutendocs-doc:' ) ) {
		$rest = substr( $trimmed, 14 );
	} elseif ( $allow_plain_rel && '/' !== $trimmed[0] && 1 !== preg_match( '/^[a-z][a-z0-9+.-]*:/i', $trimmed ) ) {
		$rest = $trimmed;
	} else {
		return null;
	}
	$pos  = strcspn( $rest, '?#' );
	$path = substr( $rest, 0, $pos );
	if ( strlen( $path ) <= 3 || ! str_ends_with( strtolower( $path ), '.md' ) ) {
		return null;
	}
	$norm = trim( str_replace( '\\', '/', $path ), '/' );
	if ( '' === $norm || str_contains( $norm, '..' ) || str_contains( $norm, "\0" ) ) {
		return null;
	}
	return array( 'key' => strtolower( substr( $norm, 0, -3 ) ), 'suffix' => substr( $rest, $pos ) );
}

function gutendocs_doc_info_route( array $info ): string {
	$route = (string) ( $info['route'] ?? '' );
	if ( '' !== $route ) {
		return function_exists( 'gutendocs_normalize_route' ) ? gutendocs_normalize_route( $route ) : $route;
	}
	$link = ( ! empty( $info['id'] ) && function_exists( 'get_permalink' ) ) ? get_permalink( (int) $info['id'] ) : '';
	return is_string( $link ) && '' !== $link ? gutendocs_normalize_portable_theme_markup( $link ) : '';
}

function gutendocs_doc_info_permalink( array $info, bool $with_origin = true ): string {
	$route = gutendocs_doc_info_route( $info );
	if ( '' === $route ) {
		return '';
	}
	if ( ! $with_origin || '/' !== $route[0] ) {
		return $route;
	}
	return function_exists( 'home_url' ) ? home_url( $route ) : $route;
}

function gutendocs_resolve_path_segments( array $stack, string $path ): ?array {
	foreach ( explode( '/', $path ) as $segment ) {
		if ( '' === $segment || '.' === $segment ) {
			continue;
		}
		if ( '..' === $segment ) {
			if ( empty( $stack ) ) {
				return null;
			}
			array_pop( $stack );
			continue;
		}
		$stack[] = $segment;
	}
	return $stack;
}

function gutendocs_resolve_md_href( string $raw_href, string $source_key, ?array $key_to_id = null ): ?string {
	$trimmed = trim( $raw_href );
	if ( '' === $trimmed || '#' === $trimmed[0] ) {
		return null;
	}
	[$before_hash, $frag] = array_pad( explode( '#', $trimmed, 2 ), 2, null );
	$fragment             = null !== $frag ? '#' . $frag : '';
	$stripped             = '' !== $before_hash ? preg_replace( '/[\x00-\x20]+/', '', $before_hash ) : '';
	if ( ! is_string( $stripped ) || '' === $stripped || '/' === $before_hash[0] || '/' === $stripped[0] || 1 === preg_match( '/^[a-z][a-z0-9+.-]*:/i', $stripped ) ) {
		return null;
	}
	$decoded = rawurldecode( explode( '?', $before_hash, 2 )[0] );
	if ( '' === $decoded || '/' === $decoded[0] || str_contains( $decoded, "\0" ) || str_contains( $decoded, '\\' ) || strlen( $decoded ) <= 3 || ! str_ends_with( strtolower( $decoded ), '.md' ) ) {
		return null;
	}

	$source_norm = trim( str_replace( '\\', '/', $source_key ), '/' );
	$slash_pos   = strrpos( $source_norm, '/' );
	$stack       = gutendocs_resolve_path_segments( false === $slash_pos ? array() : explode( '/', substr( $source_norm, 0, $slash_pos ) ), $decoded );
	if ( null === $stack || count( $stack ) < 2 ) {
		return null;
	}

	$target_key = strtolower( substr( implode( '/', $stack ), 0, -3 ) );
	if ( null !== $key_to_id ) {
		$lower_map = array_change_key_case( $key_to_id, CASE_LOWER );
		if ( ! isset( $lower_map[ $target_key ] ) ) {
			return null;
		}
		$target_id = (int) $lower_map[ $target_key ];
		$type      = function_exists( 'get_post_type' ) ? get_post_type( $target_id ) : '';
		if ( is_string( $type ) && '' !== $type && ! gutendocs_is_public_post_type( $type ) ) {
			return null;
		}
		$permalink = get_permalink( $target_id );
		return is_string( $permalink ) && '' !== $permalink ? $permalink . $fragment : null;
	}

	$info = gutendocs_active_doc_lookup()['key_to_info'][ $target_key ] ?? null;
	if ( ! is_array( $info ) || empty( $info['public'] ) ) {
		return null;
	}
	$permalink = gutendocs_doc_info_permalink( $info );
	return '' !== $permalink ? $permalink . $fragment : null;
}

function gutendocs_hydrate_parsed_block_ref( array &$block, ?array &$lookup = null, bool $resolve_routes = false, bool $with_origin = true ): bool {
	$name = (string) ( $block['blockName'] ?? '' );
	if ( 'core/block' === $name && is_string( $block['attrs']['ref'] ?? null ) ) {
		$parsed = gutendocs_strip_doc_ref_key( $block['attrs']['ref'], true );
		if ( null === $parsed ) {
			return false;
		}
		$lookup ??= gutendocs_active_doc_lookup();
		$info     = $lookup['key_to_info'][ $parsed['key'] ] ?? null;
		if ( is_array( $info ) && 'wp_block' === (string) ( $info['type'] ?? '' ) && (int) ( $info['id'] ?? 0 ) > 0 ) {
			$block['attrs']['ref'] = (int) $info['id'];
			return true;
		}
		return false;
	}

	if ( ! in_array( $name, array( 'core/navigation-link', 'core/navigation-submenu' ), true ) ) {
		return false;
	}
	$url = is_string( $block['attrs']['url'] ?? null ) ? trim( $block['attrs']['url'] ) : '';
	if ( '' === $url ) {
		return false;
	}

	if ( str_starts_with( $url, 'gutendocs-doc:' ) ) {
		$parsed = gutendocs_strip_doc_ref_key( $url, false );
		if ( null === $parsed ) {
			return false;
		}
		$lookup ??= gutendocs_active_doc_lookup();
		$info     = $lookup['key_to_info'][ $parsed['key'] ] ?? null;
		if ( is_array( $info ) && ! empty( $info['public'] ) && (int) ( $info['id'] ?? 0 ) > 0 ) {
			$block['attrs']['id']   = (int) $info['id'];
			$block['attrs']['type'] = (string) ( $info['type'] ?? 'page' );
			$block['attrs']['kind'] = 'post-type';
			$block['attrs']['url']  = gutendocs_doc_info_permalink( $info, $with_origin ) . $parsed['suffix'];
			return true;
		}
		return false;
	}

	if ( ! $resolve_routes ) {
		return false;
	}

	$existing_id = isset( $block['attrs']['id'] ) && is_numeric( $block['attrs']['id'] ) ? (int) $block['attrs']['id'] : 0;
	$has_live_id = $existing_id > 0 && function_exists( 'get_post' ) && get_post( $existing_id ) instanceof WP_Post;
	$changed     = false;
	if ( $existing_id > 0 && ! $has_live_id ) {
		unset( $block['attrs']['id'] );
		$changed = true;
	}

	$norm_url = gutendocs_normalize_portable_theme_markup( $url );
	$is_root  = '/' === ( $norm_url[0] ?? '' ) && '/' !== ( $norm_url[1] ?? '' );
	if ( ! $has_live_id && $is_root ) {
		$url_path   = (string) parse_url( $norm_url, PHP_URL_PATH );
		$lookup   ??= gutendocs_active_doc_lookup();
		$norm_route = strtolower( function_exists( 'gutendocs_normalize_route' ) ? gutendocs_normalize_route( $url_path ) : $url_path );
		if ( isset( $lookup['route_to_info'][ $norm_route ] ) ) {
			$info                   = $lookup['route_to_info'][ $norm_route ];
			$block['attrs']['id']   = (int) $info['id'];
			$block['attrs']['type'] = (string) $info['type'];
			$block['attrs']['kind'] = 'post-type';
			$changed                = true;
		}
	}

	if ( $is_root ) {
		$projected = ( $with_origin && function_exists( 'home_url' ) ) ? home_url( $norm_url ) : $norm_url;
		if ( $projected !== $url ) {
			$block['attrs']['url'] = $projected;
			$changed               = true;
		}
	}
	return $changed;
}

function gutendocs_hydrate_block_refs( string $content, ?array $key_to_info = null, bool $with_origin = true, bool $resolve_routes = false ): string {
	if (
		'' === $content ||
		( null !== $key_to_info && empty( $key_to_info ) ) ||
		! function_exists( 'parse_blocks' ) ||
		! function_exists( 'serialize_blocks' ) ||
		( false === strpos( $content, 'wp:block' ) && false === strpos( $content, 'wp:navigation-link' ) && false === strpos( $content, 'wp:navigation-submenu' ) )
	) {
		return $content;
	}
	$use_origin = $with_origin && ! ( function_exists( 'gutendocs_is_importing' ) && gutendocs_is_importing() );
	$lookup     = null !== $key_to_info ? array( 'key_to_info' => $key_to_info, 'route_to_info' => array() ) : null;
	$changed    = false;
	$walk       = static function ( array $list ) use ( &$walk, &$lookup, &$changed, $resolve_routes, $use_origin ): array {
		foreach ( $list as &$block ) {
			if ( ! is_array( $block ) ) {
				continue;
			}
			if ( gutendocs_hydrate_parsed_block_ref( $block, $lookup, $resolve_routes, $use_origin ) ) {
				$changed = true;
			}
			if ( ! empty( $block['innerBlocks'] ) && is_array( $block['innerBlocks'] ) ) {
				$block['innerBlocks'] = $walk( $block['innerBlocks'] );
			}
		}
		unset( $block );
		return $list;
	};
	$hydrated = $walk( parse_blocks( $content ) );
	return $changed ? serialize_blocks( $hydrated ) : $content;
}

function gutendocs_resolve_portable_blocks( string $markup, bool $for_markdown = false, ?bool &$inlined_nav = null ): string {
	$inlined_nav = false;
	if ( $for_markdown && ( '' === $markup || ( false === strpos( $markup, 'wp:block' ) && false === strpos( $markup, 'wp:navigation' ) && false === strpos( $markup, 'wp:home-link' ) ) ) ) {
		return $markup;
	}
	if ( ! function_exists( 'parse_blocks' ) || ! function_exists( 'serialize_blocks' ) ) {
		return $for_markdown ? $markup : gutendocs_normalize_portable_theme_markup( $markup );
	}

	$media_base = rtrim( (string) ( ( function_exists( 'gutendocs_bridge_config' ) ? gutendocs_bridge_config() : array() )['mediaBasePath'] ?? '/wp-content/gutendocs-media' ), '/' );
	$changed    = false;
	$norm_attr  = static function ( array &$attrs, string $key ) use ( &$changed ): void {
		if ( ! is_string( $attrs[ $key ] ?? null ) ) {
			return;
		}
		$norm = gutendocs_normalize_portable_theme_markup( $attrs[ $key ] );
		if ( $norm !== $attrs[ $key ] ) {
			$attrs[ $key ] = $norm;
			$changed       = true;
		}
	};

	$walk = static function ( array $list, array $seen_nav = array() ) use ( &$walk, $for_markdown, $media_base, &$changed, &$inlined_nav, $norm_attr ): array {
		foreach ( $list as &$block ) {
			if ( ! is_array( $block ) ) {
				continue;
			}
			$name = (string) ( $block['blockName'] ?? '' );

			if ( 'core/navigation' === $name && ! empty( $block['attrs']['ref'] ) ) {
				$ref_id      = (int) $block['attrs']['ref'];
				$inlined_nav = true;
				$changed     = true;
				unset( $block['attrs']['ref'] );
				$nav_post = ( $ref_id > 0 && ! isset( $seen_nav[ $ref_id ] ) && function_exists( 'get_post' ) ) ? get_post( $ref_id ) : null;
				if ( $nav_post instanceof WP_Post && 'wp_navigation' === $nav_post->post_type && 'trash' !== $nav_post->post_status ) {
					$inner = array_values(
						array_filter(
							parse_blocks( (string) $nav_post->post_content ),
							static fn( $c ): bool => is_array( $c ) && ( null !== ( $c['blockName'] ?? null ) || '' !== trim( (string) ( $c['innerHTML'] ?? '' ) ) )
						)
					);
					$inner                 = $walk( $inner, $seen_nav + array( $ref_id => true ) );
					$block['innerBlocks']  = $inner;
					$block['innerContent'] = array_fill( 0, count( $inner ), null );
					$block['innerHTML']    = '';
					continue;
				}
			} elseif ( 'core/block' === $name ) {
				if ( ! empty( $block['attrs']['ref'] ) && is_numeric( $block['attrs']['ref'] ) && function_exists( 'get_post' ) && function_exists( 'get_post_meta' ) ) {
					$ref_id   = (int) $block['attrs']['ref'];
					$ref_post = $ref_id > 0 ? get_post( $ref_id ) : null;
					$ref_key  = ( $ref_post instanceof WP_Post && 'wp_block' === $ref_post->post_type ) ? (string) get_post_meta( $ref_id, '_gutendocs_key', true ) : '';
					if ( '' !== $ref_key ) {
						$block['attrs']['ref'] = ( $for_markdown ? 'gutendocs-doc:' : '' ) . $ref_key . '.md';
						$changed               = true;
					}
				}
				if ( is_array( $block['attrs']['content'] ?? null ) ) {
					foreach ( $block['attrs']['content'] as &$slot ) {
						if ( ! is_array( $slot ) || ! is_string( $slot['url'] ?? null ) ) {
							continue;
						}
						if ( ! $for_markdown ) {
							$norm_attr( $slot, 'url' );
						}
						if ( isset( $slot['id'] ) && is_numeric( $slot['id'] ) && str_contains( $slot['url'], $media_base . '/' ) ) {
							unset( $slot['id'] );
							$changed = true;
						}
					}
					unset( $slot );
				}
			} elseif ( in_array( $name, array( 'core/navigation-link', 'core/navigation-submenu' ), true ) ) {
				$link_id = isset( $block['attrs']['id'] ) && is_numeric( $block['attrs']['id'] ) ? (int) $block['attrs']['id'] : 0;
				$mapped  = false;
				if ( $for_markdown && $link_id > 0 && function_exists( 'get_post' ) && function_exists( 'get_post_meta' ) ) {
					$target_post = get_post( $link_id );
					$target_key  = ( $target_post instanceof WP_Post && gutendocs_is_public_post_type( $target_post->post_type ) )
						? (string) get_post_meta( $link_id, '_gutendocs_key', true )
						: '';
					if ( '' !== $target_key ) {
						$raw_url               = is_string( $block['attrs']['url'] ?? null ) ? $block['attrs']['url'] : '';
						$pos                   = strcspn( $raw_url, '?#' );
						$block['attrs']['url'] = 'gutendocs-doc:' . $target_key . '.md' . ( $pos < strlen( $raw_url ) ? substr( $raw_url, $pos ) : '' );
						unset( $block['attrs']['id'], $block['attrs']['type'], $block['attrs']['kind'] );
						$changed = true;
						$mapped  = true;
					}
				}
				if ( ! $mapped ) {
					$norm_attr( $block['attrs'], 'url' );
					if ( $link_id > 0 ) {
						$strip_id = $for_markdown
							? ( ! function_exists( 'get_post' ) || ! ( get_post( $link_id ) instanceof WP_Post ) )
							: ( 'post-type' === (string) ( $block['attrs']['kind'] ?? '' ) || in_array( (string) ( $block['attrs']['type'] ?? '' ), gutendocs_public_post_types(), true ) );
						if ( $strip_id ) {
							unset( $block['attrs']['id'] );
							$changed = true;
						}
					}
				}
			} elseif ( 'core/home-link' === $name ) {
				$norm_attr( $block['attrs'], 'url' );
			}

			if ( ! empty( $block['innerBlocks'] ) && is_array( $block['innerBlocks'] ) ) {
				$block['innerBlocks'] = $walk( $block['innerBlocks'], $seen_nav );
			}
		}
		unset( $block );
		return $list;
	};

	$resolved = $walk( parse_blocks( $markup ) );
	return $for_markdown
		? ( $changed ? serialize_blocks( $resolved ) : $markup )
		: gutendocs_normalize_portable_theme_markup( serialize_blocks( $resolved ) );
}
