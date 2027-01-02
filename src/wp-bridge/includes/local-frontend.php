<?php
/**
 * Gutendocs Bridge - Edit-Mode Local Frontend Navigation, Search, and Links
 */

defined( 'ABSPATH' ) || exit;

require_once __DIR__ . '/portable-refs.php';

function gutendocs_register_local_frontend_hooks(): void {
	add_action( 'pre_get_posts', 'gutendocs_local_frontend_pre_get_posts', 10 );
	add_action( 'wp_head', 'gutendocs_local_frontend_print_theme_init_script', 1 );
	add_action( 'wp_head', 'gutendocs_local_frontend_print_social_title_meta', 2 );
	add_action( 'wp_enqueue_scripts', 'gutendocs_local_frontend_enqueue_client', 20 );
	add_filter( 'wp_script_attributes', 'gutendocs_local_frontend_script_attributes', 10, 1 );
	add_filter( 'render_block_core/html', 'gutendocs_local_frontend_filter_html_block', 10, 1 );
	add_filter( 'render_block_core/heading', 'gutendocs_local_frontend_filter_search_heading', 10, 2 );
	add_filter( 'render_block_core/query-no-results', 'gutendocs_local_frontend_filter_search_no_results', 10, 1 );
	add_filter( 'register_block_type_args', 'gutendocs_local_frontend_wrap_page_list_block_args', 20, 2 );
	add_filter( 'render_block_core/post-content', 'gutendocs_local_frontend_rewrite_post_content_md_links', 10, 3 );
	add_filter( 'get_previous_post_where', 'gutendocs_local_frontend_adjacent_post_where', 10, 5 );
	add_filter( 'get_next_post_where', 'gutendocs_local_frontend_adjacent_post_where', 10, 5 );
}

function gutendocs_local_frontend_is_frontend_request(): bool {
	return ! is_admin() && ! ( defined( 'REST_REQUEST' ) && REST_REQUEST );
}

function gutendocs_local_frontend_append_managed_meta_query( $meta_query ): array {
	$clauses   = is_array( $meta_query ) ? $meta_query : array();
	$clauses[] = array(
		'key'     => '_gutendocs_key',
		'value'   => '',
		'compare' => '!=',
	);
	return $clauses;
}

function gutendocs_local_frontend_handle_parse_request( WP $wp ): bool {
	if ( ! gutendocs_is_reconcilable_frontend_request( $wp ) || ! isset( $wp->query_vars['s'] ) ) {
		return false;
	}
	if ( function_exists( 'gutendocs_reconcile_post_type_from_disk' ) ) {
		foreach ( gutendocs_public_post_types() as $post_type ) {
			gutendocs_reconcile_post_type_from_disk( $post_type );
		}
	}
	return true;
}

function gutendocs_local_frontend_pre_get_posts( WP_Query $query ): void {
	if ( is_admin() || ! $query->is_main_query() ) {
		return;
	}
	$query->set( 'post_status', gutendocs_valid_document_statuses() );
	if ( $query->is_search() ) {
		$query->set( 'post_type', gutendocs_public_post_types() );
		$query->set( 'meta_query', gutendocs_local_frontend_append_managed_meta_query( $query->get( 'meta_query' ) ) );
	}
}

function gutendocs_local_frontend_print_theme_init_script(): void {
	if ( ! gutendocs_local_frontend_is_frontend_request() || gutendocs_is_importing() ) {
		return;
	}
	if ( ! function_exists( 'get_template' ) || 'gutendocs' !== (string) get_template() ) {
		return;
	}
	$config = gutendocs_bridge_config();
	$script = isset( $config['localFrontend']['themeInitScript'] ) && is_string( $config['localFrontend']['themeInitScript'] ) && '' !== $config['localFrontend']['themeInitScript']
		? $config['localFrontend']['themeInitScript']
		: "(function(){var d=document.documentElement;d.setAttribute('data-gd-js','1');try{var t=localStorage.getItem('gutendocs.theme');if(t==='light'||t==='dark')d.setAttribute('data-gd-theme',t);}catch(e){}})();";
	echo "<script>{$script}</script>\n";
}

function gutendocs_local_frontend_print_social_title_meta(): void {
	if ( ! gutendocs_local_frontend_is_frontend_request() || gutendocs_is_importing() ) {
		return;
	}
	$doc_title = function_exists( 'gutendocs_managed_singular_document_title' )
		? gutendocs_managed_singular_document_title()
		: null;
	if ( null === $doc_title ) {
		return;
	}
	$escaped = function_exists( 'esc_attr' ) ? esc_attr( $doc_title ) : htmlspecialchars( $doc_title, ENT_QUOTES, 'UTF-8' );
	echo '<meta property="og:title" content="' . $escaped . "\">\n";
	echo '<meta name="twitter:title" content="' . $escaped . "\">\n";
}

function gutendocs_local_frontend_enqueue_client(): void {
	if ( ! gutendocs_local_frontend_is_frontend_request() || gutendocs_is_importing() ) {
		return;
	}
	$config = gutendocs_bridge_config();
	$client = isset( $config['localFrontend']['client'] ) && is_string( $config['localFrontend']['client'] )
		? basename( $config['localFrontend']['client'] )
		: '';
	if ( '' === $client ) {
		return;
	}
	wp_enqueue_script(
		'gutendocs-local-frontend-client',
		content_url( 'gutendocs-client/' . $client ),
		array(),
		null,
		array(
			'in_footer' => true,
			'strategy'  => 'defer',
		)
	);
}

function gutendocs_local_frontend_script_attributes( array $attributes ): array {
	if ( 'gutendocs-local-frontend-client-js' === ( $attributes['id'] ?? '' ) ) {
		$attributes['data-gutendocs-local-frontend'] = '1';
	}
	return $attributes;
}

function gutendocs_local_frontend_fill_empty_slot( string $html, string $slot, string $inner_html, bool &$filled = false ): string {
	$filled = false;
	if ( '' === $inner_html ) {
		return $html;
	}
	$pattern = '/(<([a-z][a-z0-9-]*)\b[^>]*\bdata-gutendocs\s*=\s*(["\'])' . preg_quote( $slot, '/' ) . '\3[^>]*>)\s*(<\/\2>)/i';
	$updated = preg_replace_callback(
		$pattern,
		static function ( array $matches ) use ( $inner_html, &$filled ): string {
			$filled = true;
			return $matches[1] . $inner_html . $matches[4];
		},
		$html,
		1
	);
	return is_string( $updated ) ? $updated : $html;
}

function gutendocs_local_frontend_order_pages_hierarchically( array $pages ): array {
	$by_id = array();
	foreach ( $pages as $page ) {
		if ( ! $page instanceof WP_Post ) {
			continue;
		}
		$id = (int) $page->ID;
		if ( 'gutendocs_retired' === $page->post_status || '' === (string) get_post_meta( $id, '_gutendocs_key', true ) ) {
			continue;
		}
		$by_id[ $id ] = $page;
	}

	$children = array();
	foreach ( $by_id as $page ) {
		$parent_id              = (int) $page->post_parent;
		$bucket                 = ( $parent_id > 0 && isset( $by_id[ $parent_id ] ) ) ? $parent_id : 0;
		$children[ $bucket ][]  = $page;
	}

	$lower = static fn( string $text ): string => function_exists( 'mb_strtolower' ) ? mb_strtolower( $text, 'UTF-8' ) : strtolower( $text );

	foreach ( $children as &$siblings ) {
		usort(
			$siblings,
			static function ( WP_Post $a, WP_Post $b ) use ( $lower ): int {
				$title_a = '' !== (string) $a->post_title ? (string) $a->post_title : (string) ( $a->post_name ?? '' );
				$title_b = '' !== (string) $b->post_title ? (string) $b->post_title : (string) ( $b->post_name ?? '' );
				return ( (int) $a->menu_order <=> (int) $b->menu_order )
					?: strcmp( $lower( $title_a ), $lower( $title_b ) )
					?: ( (int) $a->ID <=> (int) $b->ID );
			}
		);
	}
	unset( $siblings );

	$ordered = array();
	$visited = array();
	$stack   = isset( $children[0] ) ? array_reverse( $children[0] ) : array();
	while ( ! empty( $stack ) ) {
		$current = array_pop( $stack );
		$cid     = (int) $current->ID;
		if ( isset( $visited[ $cid ] ) ) {
			continue;
		}
		$visited[ $cid ] = true;
		$ordered[]       = $current;
		foreach ( array_reverse( $children[ $cid ] ?? array() ) as $child ) {
			$stack[] = $child;
		}
	}

	return $ordered;
}

function gutendocs_local_frontend_nav_label( WP_Post $post ): string {
	$overrides = get_post_meta( (int) $post->ID, '_gutendocs_overrides', true );
	if ( is_array( $overrides ) && is_string( $overrides['navTitle'] ?? null ) && '' !== trim( $overrides['navTitle'] ) ) {
		return $overrides['navTitle'];
	}
	return '' !== trim( (string) $post->post_title )
		? (string) $post->post_title
		: (string) get_post_meta( (int) $post->ID, '_gutendocs_route', true );
}

function gutendocs_local_frontend_get_ordered_nav_posts( string $post_type = 'page' ): array {
	if ( function_exists( 'get_posts' ) ) {
		$posts = get_posts(
			array(
				'post_type'              => $post_type,
				'post_status'            => gutendocs_valid_document_statuses(),
				'posts_per_page'         => -1,
				'meta_key'               => '_gutendocs_key',
				'update_post_term_cache' => false,
				'suppress_filters'       => true,
			)
		);
	} elseif ( function_exists( 'get_pages' ) ) {
		$posts = get_pages(
			array(
				'post_type'    => $post_type,
				'post_status'  => gutendocs_valid_document_statuses(),
				'hierarchical' => false,
				'meta_key'     => '_gutendocs_key',
			)
		);
	} else {
		return array();
	}
	return is_array( $posts ) && ! empty( $posts ) ? gutendocs_local_frontend_order_pages_hierarchically( $posts ) : array();
}

function gutendocs_local_frontend_render_nav_sidebar( int $current_post_id, array $ordered ): string {
	$items = array();
	foreach ( $ordered as $entry ) {
		$href = get_permalink( $entry );
		if ( is_string( $href ) && '' !== $href ) {
			$current = ( $current_post_id > 0 && (int) $entry->ID === $current_post_id ) ? ' aria-current="page"' : '';
			$items[] = '<li><a href="' . esc_url( $href ) . '"' . $current . '>' . esc_html( gutendocs_local_frontend_nav_label( $entry ) ) . '</a></li>';
		}
	}
	return ! empty( $items ) ? '<ul>' . implode( '', $items ) . '</ul>' : '';
}

function gutendocs_local_frontend_render_page_prev_next( int $current_post_id, ?array $ordered = null ): string {
	if ( $current_post_id <= 0 ) {
		return '';
	}
	$ordered ??= gutendocs_local_frontend_get_ordered_nav_posts( 'page' );
	$index     = -1;
	foreach ( $ordered as $i => $page ) {
		if ( (int) $page->ID === $current_post_id ) {
			$index = $i;
			break;
		}
	}
	if ( $index < 0 ) {
		return '';
	}

	$neighbors = array();
	foreach ( array( array( $index - 1, 'prev' ), array( $index + 1, 'next' ) ) as $pair ) {
		$neighbor = $ordered[ $pair[0] ] ?? null;
		$href     = $neighbor ? get_permalink( $neighbor ) : '';
		if ( is_string( $href ) && '' !== $href ) {
			$neighbors[] = '<a rel="' . $pair[1] . '" href="' . esc_url( $href ) . '">' . esc_html( gutendocs_local_frontend_nav_label( $neighbor ) ) . '</a>';
		}
	}

	return implode( '', $neighbors );
}

function gutendocs_local_frontend_filter_html_block( string $block_content ): string {
	if (
		! gutendocs_local_frontend_is_frontend_request() ||
		'' === $block_content ||
		false === strpos( $block_content, 'data-gutendocs' )
	) {
		return $block_content;
	}

	if ( empty( $GLOBALS['gutendocs_local_frontend_search_filled'] ) ) {
		$config      = gutendocs_bridge_config();
		$search_html = isset( $config['localFrontend']['searchHtml'] ) && is_string( $config['localFrontend']['searchHtml'] )
			? $config['localFrontend']['searchHtml']
			: '';
		if ( '' !== $search_html ) {
			$filled        = false;
			$block_content = gutendocs_local_frontend_fill_empty_slot( $block_content, 'search', $search_html, $filled );
			if ( $filled ) {
				$GLOBALS['gutendocs_local_frontend_search_filled'] = true;
			}
		}
	}

	$has_sidebar   = 1 === preg_match( '/\bdata-gutendocs\s*=\s*(["\'])sidebar\1/i', $block_content );
	$has_prev_next = 1 === preg_match( '/\bdata-gutendocs\s*=\s*(["\'])prev-next\1/i', $block_content );
	if ( ( $has_sidebar || $has_prev_next ) && function_exists( 'is_singular' ) && is_singular() ) {
		$post_id   = function_exists( 'get_queried_object_id' ) ? (int) get_queried_object_id() : 0;
		$post_type = $post_id > 0 && function_exists( 'get_post_type' ) ? (string) get_post_type( $post_id ) : '';
		if (
			$post_id > 0 &&
			'' !== $post_type &&
			gutendocs_is_public_post_type( $post_type ) &&
			'' !== (string) get_post_meta( $post_id, '_gutendocs_key', true )
		) {
			$ordered = gutendocs_local_frontend_get_ordered_nav_posts( $post_type );
			if ( ! empty( $ordered ) ) {
				if ( $has_sidebar ) {
					$block_content = gutendocs_local_frontend_fill_empty_slot( $block_content, 'sidebar', gutendocs_local_frontend_render_nav_sidebar( $post_id, $ordered ) );
				}
				if ( $has_prev_next ) {
					$block_content = gutendocs_local_frontend_fill_empty_slot( $block_content, 'prev-next', gutendocs_local_frontend_render_page_prev_next( $post_id, $ordered ) );
				}
			}
		}
	}

	return $block_content;
}

function gutendocs_local_frontend_filter_search_heading( string $block_content, array $parsed_block ): string {
	if ( is_admin() || ! function_exists( 'is_search' ) || ! is_search() || '' === $block_content ) {
		return $block_content;
	}
	$attrs      = is_array( $parsed_block['attrs'] ?? null ) ? $parsed_block['attrs'] : array();
	$class_name = isset( $attrs['className'] ) && is_string( $attrs['className'] ) ? trim( $attrs['className'] ) : '';
	$classes    = '' !== $class_name ? preg_split( '/\s+/', $class_name ) : array();
	if ( 1 !== (int) ( $attrs['level'] ?? 0 ) || ! is_array( $classes ) || ! in_array( 'gd-archive-title', $classes, true ) ) {
		return $block_content;
	}
	$query   = function_exists( 'get_search_query' ) ? trim( (string) get_search_query( false ) ) : '';
	$heading = '' !== $query ? 'Search results for “' . esc_html( $query ) . '”' : 'Search';
	$updated = preg_replace_callback(
		'/(<h1\b[^>]*>)([\s\S]*?)(<\/h1>)/i',
		static fn( array $m ): string => $m[1] . $heading . $m[3],
		$block_content,
		1
	);
	return is_string( $updated ) ? $updated : $block_content;
}

function gutendocs_local_frontend_filter_search_no_results( string $block_content ): string {
	if ( is_admin() || ! function_exists( 'is_search' ) || ! is_search() || '' === $block_content ) {
		return $block_content;
	}
	return str_replace( 'No documents published yet.', 'No matching documents found.', $block_content );
}

function gutendocs_local_frontend_filter_page_list_query_args( array $query_args, array $parsed_args ): array {
	unset( $parsed_args );
	$query_args['post_status'] = gutendocs_valid_document_statuses();
	$query_args['meta_query']  = gutendocs_local_frontend_append_managed_meta_query( $query_args['meta_query'] ?? null );
	if ( is_array( $query_args['orderby'] ?? null ) && ! empty( $query_args['orderby'] ) ) {
		$query_args['orderby']['ID'] ??= 'ASC';
	} elseif ( empty( $query_args['orderby'] ) ) {
		$query_args['orderby'] = array(
			'menu_order' => 'ASC',
			'post_title' => 'ASC',
			'ID'         => 'ASC',
		);
	}
	return $query_args;
}

function gutendocs_local_frontend_wrap_page_list_block_args( array $args, string $block_type ): array {
	if ( 'core/page-list' !== $block_type || empty( $args['render_callback'] ) || ! is_callable( $args['render_callback'] ) ) {
		return $args;
	}
	$original_callback       = $args['render_callback'];
	$args['render_callback'] = static function ( $attributes, string $content = '', $block = null ) use ( $original_callback ) {
		if ( ! gutendocs_local_frontend_is_frontend_request() ) {
			return $original_callback( $attributes, $content, $block );
		}
		$depth                                      = (int) ( $GLOBALS['gutendocs_page_list_scope_depth'] ?? 0 );
		$GLOBALS['gutendocs_page_list_scope_depth'] = $depth + 1;
		if ( 0 === $depth ) {
			add_filter( 'get_pages_query_args', 'gutendocs_local_frontend_filter_page_list_query_args', 10, 2 );
		}
		try {
			return $original_callback( $attributes, $content, $block );
		} finally {
			$remaining                                  = max( 0, (int) ( $GLOBALS['gutendocs_page_list_scope_depth'] ?? 1 ) - 1 );
			$GLOBALS['gutendocs_page_list_scope_depth'] = $remaining;
			if ( 0 === $remaining ) {
				remove_filter( 'get_pages_query_args', 'gutendocs_local_frontend_filter_page_list_query_args', 10 );
			}
		}
	};
	return $args;
}

function gutendocs_local_frontend_key_to_id_map( bool $reset = false ): array {
	static $map = null;
	if ( $reset ) {
		$map = null;
	}
	if ( null === $map ) {
		$raw = function_exists( 'gutendocs_active_key_to_id_map' )
			? gutendocs_active_key_to_id_map()
			: array();
		$map = array_change_key_case( $raw, CASE_LOWER );
	}
	return $map;
}

function gutendocs_local_frontend_normalize_route( string $route ): string {
	$trimmed = trim( str_replace( '\\', '/', $route ), '/' );
	return '' === $trimmed ? '/' : '/' . strtolower( $trimmed ) . '/';
}

function gutendocs_local_frontend_route_map( bool $reset = false ): array {
	static $map = null;
	if ( $reset ) {
		$map = null;
	}
	if ( null !== $map ) {
		return $map;
	}
	$map          = array();
	$aliases      = array();
	$public_types = gutendocs_public_post_types();
	foreach ( gutendocs_local_frontend_key_to_id_map( $reset ) as $key => $post_id ) {
		$pid = (int) $post_id;
		if ( function_exists( 'get_post_type' ) ) {
			$ptype = get_post_type( $pid );
			if ( is_string( $ptype ) && '' !== $ptype && ! in_array( $ptype, $public_types, true ) ) {
				continue;
			}
		}
		$route = (string) get_post_meta( $pid, '_gutendocs_route', true );
		if ( '' === $route && function_exists( 'gutendocs_compute_route_from_key' ) ) {
			$route = gutendocs_compute_route_from_key( (string) $key );
		}
		if ( '' === $route ) {
			continue;
		}
		$norm         = gutendocs_local_frontend_normalize_route( $route );
		$map[ $norm ] = $norm;
		$overrides    = get_post_meta( $pid, '_gutendocs_overrides', true );
		foreach ( is_array( $overrides['aliases'] ?? null ) ? $overrides['aliases'] : array() as $alias ) {
			if ( is_string( $alias ) && '/' === ( trim( $alias )[0] ?? '' ) ) {
				$aliases[ gutendocs_local_frontend_normalize_route( $alias ) ] = $norm;
			}
		}
	}
	return $map += $aliases;
}

function gutendocs_local_frontend_resolve_md_href( string $raw_href, string $source_key, ?array $key_to_id = null ): ?string {
	$map = null !== $key_to_id
		? $key_to_id
		: ( function_exists( 'get_posts' ) ? null : gutendocs_local_frontend_key_to_id_map() );
	return gutendocs_resolve_md_href( $raw_href, $source_key, $map );
}

function gutendocs_local_frontend_resolve_route_href( string $raw_href, string $source_route, ?array $route_map = null ): ?string {
	$trimmed = trim( $raw_href );
	if ( '' === $trimmed || '#' === $trimmed[0] || str_starts_with( $trimmed, '//' ) || 1 === preg_match( '/[\x00-\x1f]/', $trimmed ) ) {
		return null;
	}

	$is_same_origin = false;
	if ( 1 === preg_match( '/^https?:/i', $trimmed ) ) {
		$home   = function_exists( 'home_url' ) ? rtrim( (string) home_url( '/' ), '/' ) : '';
		$hp     = '' !== $home ? parse_url( $home ) : false;
		$up     = parse_url( $trimmed );
		$origin = static fn( array $p ): string => strtolower( ( $p['scheme'] ?? '' ) . '://' . ( $p['host'] ?? '' ) ) . ':'
			. (int) ( $p['port'] ?? ( 'https' === strtolower( (string) ( $p['scheme'] ?? '' ) ) ? 443 : 80 ) );
		if ( ! is_array( $hp ) || ! is_array( $up ) || $origin( $hp ) !== $origin( $up ) ) {
			return null;
		}
		$is_same_origin = true;
		$path_part      = (string) ( $up['path'] ?? '/' );
		$suffix         = ( isset( $up['query'] ) ? '?' . $up['query'] : '' ) . ( isset( $up['fragment'] ) ? '#' . $up['fragment'] : '' );
	} elseif ( 1 === preg_match( '/^[a-z][a-z0-9+.-]*:/i', $trimmed ) ) {
		return null;
	} else {
		[$before_hash, $frag] = array_pad( explode( '#', $trimmed, 2 ), 2, null );
		[$path_part, $query]  = array_pad( explode( '?', $before_hash, 2 ), 2, null );
		$suffix               = ( null !== $query ? '?' . $query : '' ) . ( null !== $frag ? '#' . $frag : '' );
	}

	if ( '' === $path_part || 1 === preg_match( '/%2f|%5c/i', $path_part ) ) {
		return null;
	}
	$decoded = rawurldecode( $path_part );
	if ( '' === $decoded || str_contains( $decoded, "\0" ) || str_contains( $decoded, '\\' ) || str_ends_with( strtolower( $decoded ), '.md' ) ) {
		return null;
	}

	$base  = '/' === $decoded[0] ? array() : array_values( array_filter( explode( '/', trim( $source_route, '/' ) ), 'strlen' ) );
	$stack = gutendocs_resolve_path_segments( $base, ltrim( $decoded, '/' ) );
	if ( null === $stack ) {
		return null;
	}
	if ( ! empty( $stack ) && 'index.html' === strtolower( (string) end( $stack ) ) ) {
		array_pop( $stack );
	}

	$candidate = empty( $stack ) ? '/' : '/' . strtolower( implode( '/', $stack ) ) . '/';
	$target    = ( $route_map ?? gutendocs_local_frontend_route_map() )[ $candidate ] ?? null;
	if ( ! is_string( $target ) ) {
		return null;
	}
	return ( $is_same_origin && function_exists( 'home_url' ) ? home_url( $target ) : $target ) . $suffix;
}

function gutendocs_local_frontend_rewrite_post_content_md_links( string $block_content, array $parsed_block = array(), $block = null ): string {
	unset( $parsed_block );
	if (
		! gutendocs_local_frontend_is_frontend_request() ||
		! function_exists( 'is_singular' ) ||
		! is_singular() ||
		'' === $block_content ||
		false === stripos( $block_content, '<a' ) ||
		! class_exists( 'WP_HTML_Tag_Processor' )
	) {
		return $block_content;
	}

	$post_id = ( is_object( $block ) && isset( $block->context['postId'] ) ) ? (int) $block->context['postId'] : 0;
	if ( $post_id <= 0 ) {
		return $block_content;
	}
	$post_type = get_post_type( $post_id );
	if ( ! is_string( $post_type ) || ! gutendocs_is_public_post_type( $post_type ) ) {
		return $block_content;
	}
	$source_key = (string) get_post_meta( $post_id, '_gutendocs_key', true );
	if ( '' === $source_key ) {
		return $block_content;
	}

	$source_route = null;
	$processor    = new WP_HTML_Tag_Processor( $block_content );
	while ( $processor->next_tag( 'A' ) ) {
		$href = $processor->get_attribute( 'href' );
		if ( ! is_string( $href ) ) {
			continue;
		}
		$trimmed = trim( $href );
		if ( '' === $trimmed || '#' === $trimmed[0] ) {
			continue;
		}
		$rewritten = gutendocs_local_frontend_resolve_md_href( $href, $source_key );
		if ( null === $rewritten ) {
			if ( null === $source_route ) {
				$stored_route = (string) get_post_meta( $post_id, '_gutendocs_route', true );
				$source_route = '' !== $stored_route
					? gutendocs_local_frontend_normalize_route( $stored_route )
					: ( function_exists( 'gutendocs_compute_route_from_key' ) ? gutendocs_compute_route_from_key( $source_key ) : '/' );
			}
			$rewritten = gutendocs_local_frontend_resolve_route_href( $href, $source_route );
		}
		if ( null !== $rewritten && $rewritten !== $href ) {
			$processor->set_attribute( 'href', $rewritten );
		}
	}

	return $processor->get_updated_html();
}

function gutendocs_local_frontend_adjacent_post_where(
	string $where,
	$in_same_term = false,
	$excluded_terms = '',
	$taxonomy = 'category',
	$post = null
): string {
	unset( $in_same_term, $excluded_terms, $taxonomy );
	if ( is_admin() || ! function_exists( 'is_singular' ) || ! is_singular() ) {
		return $where;
	}
	$target_post = $post instanceof WP_Post ? $post : ( function_exists( 'get_post' ) ? get_post() : null );
	if (
		! $target_post instanceof WP_Post ||
		! gutendocs_is_public_post_type( $target_post->post_type ) ||
		'' === (string) get_post_meta( (int) $target_post->ID, '_gutendocs_key', true )
	) {
		return $where;
	}
	$statuses = gutendocs_valid_document_statuses();
	if ( empty( $statuses ) ) {
		return $where;
	}

	global $wpdb;
	$placeholders = implode( ', ', array_fill( 0, count( $statuses ), '%s' ) );
	if ( is_object( $wpdb ) && method_exists( $wpdb, 'prepare' ) ) {
		$clause = $wpdb->prepare( "p.post_status IN ($placeholders)", ...$statuses );
	} else {
		$escaped = array_map( static fn( string $s ): string => "'" . addslashes( $s ) . "'", $statuses );
		$clause  = 'p.post_status IN (' . implode( ', ', $escaped ) . ')';
	}

	$updated = preg_replace_callback(
		"/\(\s*p\.post_status\s*=\s*'publish'(?:\s+OR\s+(?:p\.post_author\s*=\s*\d+\s+AND\s+)?p\.post_status\s*=\s*'[^']*')*\s*\)|\bp\.post_status\s*=\s*'publish'/",
		static fn(): string => $clause,
		$where,
		1
	);
	return is_string( $updated ) ? $updated : $where;
}
