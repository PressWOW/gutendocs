<?php
/**
 * Gutendocs Bridge - Edit-Mode Local Frontend Navigation, Search, and Links
 */

defined( 'ABSPATH' ) || exit;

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
		foreach ( gutendocs_managed_post_types() as $post_type ) {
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
		$query->set( 'post_type', gutendocs_managed_post_types() );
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

function gutendocs_local_frontend_render_page_prev_next( int $current_post_id ): string {
	if ( $current_post_id <= 0 ) {
		return '';
	}
	$pages = get_pages(
		array(
			'post_type'    => 'page',
			'post_status'  => gutendocs_valid_document_statuses(),
			'sort_column'  => 'menu_order,post_title',
			'sort_order'   => 'ASC',
			'hierarchical' => false,
			'meta_key'     => '_gutendocs_key',
		)
	);
	if ( ! is_array( $pages ) || empty( $pages ) ) {
		return '';
	}

	$ordered = gutendocs_local_frontend_order_pages_hierarchically( $pages );
	$index   = -1;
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
		if ( ! $neighbor ) {
			continue;
		}
		$href  = get_permalink( $neighbor );
		$label = '' !== trim( (string) $neighbor->post_title )
			? (string) $neighbor->post_title
			: (string) get_post_meta( (int) $neighbor->ID, '_gutendocs_route', true );
		if ( is_string( $href ) && '' !== $href ) {
			$neighbors[] = '<a rel="' . $pair[1] . '" href="' . esc_url( $href ) . '">' . esc_html( $label ) . '</a>';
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

	if (
		false !== strpos( $block_content, 'prev-next' ) &&
		function_exists( 'is_singular' ) &&
		is_singular( 'page' )
	) {
		$post_id = function_exists( 'get_queried_object_id' ) ? (int) get_queried_object_id() : 0;
		if ( $post_id > 0 && '' !== (string) get_post_meta( $post_id, '_gutendocs_key', true ) ) {
			$prev_next_html = gutendocs_local_frontend_render_page_prev_next( $post_id );
			if ( '' !== $prev_next_html ) {
				$block_content = gutendocs_local_frontend_fill_empty_slot( $block_content, 'prev-next', $prev_next_html );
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
		$map = function_exists( 'gutendocs_active_key_to_id_map' )
			? gutendocs_active_key_to_id_map()
			: array();
	}
	return $map;
}

function gutendocs_local_frontend_resolve_md_href( string $raw_href, string $source_key, ?array $key_to_id = null ): ?string {
	$trimmed = trim( $raw_href );
	if ( '' === $trimmed || '#' === $trimmed[0] ) {
		return null;
	}

	$hash_pos    = strpos( $trimmed, '#' );
	$before_hash = false === $hash_pos ? $trimmed : substr( $trimmed, 0, $hash_pos );
	$fragment    = false === $hash_pos ? '' : substr( $trimmed, $hash_pos );
	if ( '' === $before_hash || '/' === $before_hash[0] ) {
		return null;
	}

	$stripped_ctrl = preg_replace( '/[\x00-\x20]+/', '', $before_hash );
	if ( ! is_string( $stripped_ctrl ) || '' === $stripped_ctrl || '/' === $stripped_ctrl[0] || 1 === preg_match( '/^[a-z][a-z0-9+.-]*:/i', $stripped_ctrl ) ) {
		return null;
	}

	$query_pos = strpos( $before_hash, '?' );
	$path_part = false === $query_pos ? $before_hash : substr( $before_hash, 0, $query_pos );
	$decoded   = '' !== $path_part ? rawurldecode( $path_part ) : '';
	if (
		'' === $decoded ||
		'/' === $decoded[0] ||
		false !== strpos( $decoded, "\0" ) ||
		false !== strpos( $decoded, '\\' ) ||
		strlen( $decoded ) <= 3 ||
		'.md' !== strtolower( substr( $decoded, -3 ) )
	) {
		return null;
	}

	$source_norm = trim( str_replace( '\\', '/', $source_key ), '/' );
	$slash_pos   = strrpos( $source_norm, '/' );
	$stack       = false === $slash_pos ? array() : explode( '/', substr( $source_norm, 0, $slash_pos ) );
	foreach ( explode( '/', $decoded ) as $segment ) {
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
	if ( count( $stack ) < 2 ) {
		return null;
	}

	$target_key = substr( implode( '/', $stack ), 0, -3 );
	$map        = $key_to_id ?? gutendocs_local_frontend_key_to_id_map();
	if ( ! isset( $map[ $target_key ] ) ) {
		return null;
	}
	$permalink = get_permalink( (int) $map[ $target_key ] );
	return is_string( $permalink ) && '' !== $permalink ? $permalink . $fragment : null;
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
	if ( ! is_string( $post_type ) || ! in_array( $post_type, gutendocs_managed_post_types(), true ) ) {
		return $block_content;
	}
	$source_key = (string) get_post_meta( $post_id, '_gutendocs_key', true );
	if ( '' === $source_key ) {
		return $block_content;
	}

	$processor = new WP_HTML_Tag_Processor( $block_content );
	while ( $processor->next_tag( 'A' ) ) {
		$href = $processor->get_attribute( 'href' );
		if ( ! is_string( $href ) || '' === trim( $href ) ) {
			continue;
		}
		$rewritten = gutendocs_local_frontend_resolve_md_href( $href, $source_key );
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
		! in_array( $target_post->post_type, gutendocs_managed_post_types(), true ) ||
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
