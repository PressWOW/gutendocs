<?php
/**
 * Gutendocs Bridge - Content Types, Native Blocks, Theme/Plugin Activation, and Reconciling Import
 */

defined( 'ABSPATH' ) || exit;

require_once __DIR__ . '/portable-refs.php';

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

function gutendocs_mu_plugin_url( string $subpath = '' ): string {
	$trimmed = trim( $subpath, '/' );
	$suffix  = '' !== $trimmed ? '/' . $trimmed : '';
	return function_exists( 'content_url' )
		? rtrim( (string) content_url( 'mu-plugins' . $suffix ), '/' )
		: ( defined( 'WPMU_PLUGIN_URL' ) ? rtrim( (string) WPMU_PLUGIN_URL, '/' ) : '/wp-content/mu-plugins' ) . $suffix;
}

function gutendocs_preregister_lightweight_block_scripts( string $block_path, string $blocks_dir, string $fallback_name = '', string $base_url = '' ): void {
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

	static $cached_root_key = null;
	static $norm_root       = '';
	if ( $cached_root_key !== $blocks_dir ) {
		$cached_root_key = $blocks_dir;
		$real_root       = realpath( $blocks_dir );
		$norm_root       = rtrim( str_replace( '\\', '/', false !== $real_root ? $real_root : $blocks_dir ), '/' );
	}
	$scripts        = is_array( $metadata['editorScript'] ) ? array_values( $metadata['editorScript'] ) : array( $metadata['editorScript'] );
	$real_block_dir = realpath( $block_path );
	$base_url       = '' !== $base_url ? $base_url : gutendocs_mu_plugin_url( 'gutendocs-blocks' );
	$deps           = array( 'wp-blocks', 'wp-element', 'wp-block-editor', 'wp-components', 'wp-data', 'wp-rich-text', 'wp-i18n' );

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

function gutendocs_bundled_block_names(): array {
	return array(
		'gutendocs/callout',
		'gutendocs/tabs',
		'gutendocs/tab',
		'gutendocs/code',
		'gutendocs/steps',
		'gutendocs/cards',
		'gutendocs/card',
		'gutendocs/since',
	);
}

function gutendocs_escape_text( string $text ): string {
	return htmlspecialchars( $text, ENT_NOQUOTES | ENT_SUBSTITUTE, 'UTF-8', true );
}

function gutendocs_escape_attr( string $text ): string {
	return htmlspecialchars( $text, ENT_COMPAT | ENT_SUBSTITUTE, 'UTF-8', true );
}

function gutendocs_block_has_saved_wrapper( $block ): bool {
	if ( ! is_object( $block ) || ! isset( $block->parsed_block ) || ! is_array( $block->parsed_block ) ) {
		return false;
	}
	return '' !== trim( (string) ( $block->parsed_block['innerHTML'] ?? '' ) );
}

function gutendocs_reset_tabs_group_counter(): void {
	$GLOBALS['gutendocs_tabs_group_counter'] = 0;
	$GLOBALS['gutendocs_tabs_group_post_id'] = null;
}

function gutendocs_filter_tabs_block_data( array $parsed_block ): array {
	if ( 'gutendocs/tabs' !== ( $parsed_block['blockName'] ?? '' ) ) {
		return $parsed_block;
	}
	if ( '' !== trim( (string) ( $parsed_block['innerHTML'] ?? '' ) ) ) {
		return $parsed_block;
	}

	$post_id = function_exists( 'get_the_ID' ) ? ( get_the_ID() ?: 0 ) : 0;
	if ( ( $GLOBALS['gutendocs_tabs_group_post_id'] ?? null ) !== $post_id ) {
		$GLOBALS['gutendocs_tabs_group_post_id'] = $post_id;
		$GLOBALS['gutendocs_tabs_group_counter'] = 0;
	}
	$group                                   = (int) ( $GLOBALS['gutendocs_tabs_group_counter'] ?? 0 );
	$GLOBALS['gutendocs_tabs_group_counter'] = $group + 1;
	$tabs_meta                               = array();

	if ( isset( $parsed_block['innerBlocks'] ) && is_array( $parsed_block['innerBlocks'] ) ) {
		foreach ( $parsed_block['innerBlocks'] as $idx => $child ) {
			if ( ! is_array( $child ) || 'gutendocs/tab' !== ( $child['blockName'] ?? '' ) ) {
				continue;
			}
			if ( '' !== trim( (string) ( $child['innerHTML'] ?? '' ) ) ) {
				continue;
			}
			$child_attrs = isset( $child['attrs'] ) && is_array( $child['attrs'] ) ? $child['attrs'] : array();
			$tab_index   = count( $tabs_meta );
			$key         = isset( $child_attrs['key'] ) && is_string( $child_attrs['key'] ) ? trim( $child_attrs['key'] ) : '';
			$raw_label   = isset( $child_attrs['label'] ) && is_string( $child_attrs['label'] ) ? trim( $child_attrs['label'] ) : '';
			$label       = '' !== $raw_label ? $raw_label : ( '' !== $key ? $key : 'Tab ' . ( $tab_index + 1 ) );
			$tab_meta    = array(
				'group' => $group,
				'index' => $tab_index,
				'key'   => $key,
				'label' => $label,
			);
			$parsed_block['innerBlocks'][ $idx ]['gutendocsTabMeta'] = $tab_meta;
			$tabs_meta[] = $tab_meta;
		}
	}

	$parsed_block['gutendocsTabsMeta'] = array(
		'group' => $group,
		'tabs'  => $tabs_meta,
	);
	return $parsed_block;
}

function gutendocs_render_card_title( array $attrs ): string {
	$href      = isset( $attrs['href'] ) && is_string( $attrs['href'] ) ? trim( $attrs['href'] ) : '';
	$raw_title = isset( $attrs['title'] ) && is_string( $attrs['title'] ) && '' !== $attrs['title'] ? $attrs['title'] : $href;
	$escaped   = gutendocs_escape_text( $raw_title );
	if ( '' === $href ) {
		return $escaped;
	}
	$cleaned   = preg_replace( '/[\x00-\x20]+/', '', $href );
	$has_proto = is_string( $cleaned ) && 1 === preg_match( '/^([a-z][a-z0-9+.-]*:)/i', $cleaned, $matches );
	if ( $has_proto && 1 !== preg_match( '/^(?:https?|mailto|tel):$/i', $matches[1] ) ) {
		return $escaped;
	}
	return '<a href="' . gutendocs_escape_attr( $href ) . '">' . $escaped . '</a>';
}

function gutendocs_tab_data_attrs( array $tab ): string {
	$key      = (string) ( $tab['key'] ?? '' );
	$label    = (string) ( $tab['label'] ?? '' );
	$key_attr = '' !== $key ? ' data-gd-tab-key="' . gutendocs_escape_attr( $key ) . '"' : '';
	return 'data-gd-tab-label="' . gutendocs_escape_attr( $label ) . '"' . $key_attr;
}

function gutendocs_render_bundled_block( string $block_name, array $attrs, string $content, $block ): string {
	if ( gutendocs_block_has_saved_wrapper( $block ) ) {
		return $content;
	}

	$extra       = isset( $attrs['className'] ) && is_string( $attrs['className'] ) && '' !== $attrs['className']
		? trim( (string) preg_replace( '/\s+/', ' ', $attrs['className'] ) )
		: '';
	$extra_class = '' !== $extra ? ' ' . gutendocs_escape_attr( $extra ) : '';

	switch ( $block_name ) {
		case 'gutendocs/callout':
			$tone  = isset( $attrs['tone'] ) && is_string( $attrs['tone'] ) && '' !== $attrs['tone'] ? $attrs['tone'] : 'note';
			$title = isset( $attrs['title'] ) && is_string( $attrs['title'] ) && '' !== $attrs['title']
				? $attrs['title']
				: ucfirst( $tone );
			return '<div class="wp-block-gutendocs-callout' . $extra_class . '" role="note" data-tone="' . gutendocs_escape_attr( $tone ) . '">'
				. '<strong>' . gutendocs_escape_text( $title ) . '</strong>'
				. $content
				. '</div>';

		case 'gutendocs/cards':
			return '<div class="wp-block-gutendocs-cards' . $extra_class . '">' . $content . '</div>';

		case 'gutendocs/steps':
			return '<div class="wp-block-gutendocs-steps' . $extra_class . '">' . $content . '</div>';

		case 'gutendocs/card':
			return '<article class="wp-block-gutendocs-card' . $extra_class . '">'
				. '<strong>' . gutendocs_render_card_title( $attrs ) . '</strong>'
				. $content
				. '</article>';

		case 'gutendocs/since':
			$version = isset( $attrs['version'] ) && is_string( $attrs['version'] ) ? $attrs['version'] : '';
			return '<span class="wp-block-gutendocs-since' . $extra_class . '"><span>' . gutendocs_escape_text( $version ) . '</span></span>' . $content;

		case 'gutendocs/code':
			$language   = isset( $attrs['language'] ) && is_string( $attrs['language'] ) ? trim( $attrs['language'] ) : '';
			$title      = isset( $attrs['title'] ) && is_string( $attrs['title'] ) ? trim( $attrs['title'] ) : '';
			$code_text  = isset( $attrs['content'] ) && is_string( $attrs['content'] ) ? $attrs['content'] : '';
			$token      = preg_replace( '/[^a-z0-9_-]+/', '', strtolower( $language ) );
			$token      = is_string( $token ) ? $token : '';
			$label      = '' !== $title ? 'Copy code from ' . $title : 'Copy code';
			$lang_attr  = '' !== $language ? ' data-language="' . gutendocs_escape_attr( $language ) . '"' : '';
			$title_html = '' !== $title ? '<span class="gd-code__title">' . gutendocs_escape_text( $title ) . '</span>' : '';
			$lang_html  = '' !== $language ? '<span class="gd-code__lang">' . gutendocs_escape_text( $language ) . '</span>' : '';
			$body_class = 'gd-code__body' . ( '' !== $token ? ' language-' . $token : '' );

			return implode(
				"\n",
				array(
					'<div class="wp-block-gutendocs-code gd-code' . $extra_class . '" data-gd-code' . $lang_attr . '>',
					'<div class="gd-code__header">',
					$title_html,
					'<div class="gd-code__actions" data-pagefind-ignore="">',
					$lang_html,
					'<button type="button" class="gd-code__copy" data-gd-copy aria-label="' . gutendocs_escape_attr( $label ) . '" data-pagefind-ignore="">Copy</button>',
					'</div>',
					'<span class="gd-code__status gd-sr-only" role="status" aria-live="polite" aria-atomic="true" data-pagefind-ignore=""></span>',
					'</div>',
					'<pre class="gd-code__pre" tabindex="0"><code class="' . $body_class . '">' . gutendocs_escape_text( $code_text ) . '</code></pre>',
					'</div>',
				)
			);

		case 'gutendocs/tab':
			$meta = ( is_object( $block ) && isset( $block->parsed_block['gutendocsTabMeta'] ) && is_array( $block->parsed_block['gutendocsTabMeta'] ) )
				? $block->parsed_block['gutendocsTabMeta']
				: null;
			if ( null === $meta ) {
				return '<div class="wp-block-gutendocs-tab gd-tabs__panel' . $extra_class . '">' . $content . '</div>';
			}
			$id          = gutendocs_escape_attr( $meta['group'] . '-' . $meta['index'] );
			$hidden_attr = ( (int) $meta['index'] ) > 0 ? ' hidden' : '';
			return '<div class="wp-block-gutendocs-tab gd-tabs__panel' . $extra_class . '" role="tabpanel" id="gd-panel-' . $id . '" aria-labelledby="gd-tab-' . $id . '" tabindex="0" ' . gutendocs_tab_data_attrs( $meta ) . $hidden_attr . '>' . $content . '</div>';

		case 'gutendocs/tabs':
			$meta    = ( is_object( $block ) && isset( $block->parsed_block['gutendocsTabsMeta'] ) && is_array( $block->parsed_block['gutendocsTabsMeta'] ) )
				? $block->parsed_block['gutendocsTabsMeta']
				: null;
			$tabs    = is_array( $meta['tabs'] ?? null ) ? $meta['tabs'] : array();
			$buttons = array();
			foreach ( $tabs as $tab ) {
				$id        = gutendocs_escape_attr( $tab['group'] . '-' . $tab['index'] );
				$is_first  = 0 === (int) $tab['index'];
				$buttons[] = '<button type="button" class="gd-tabs__tab" role="tab" id="gd-tab-' . $id . '" aria-selected="' . ( $is_first ? 'true' : 'false' ) . '" aria-controls="gd-panel-' . $id . '" tabindex="' . ( $is_first ? '0' : '-1' ) . '" ' . gutendocs_tab_data_attrs( $tab ) . '>' . gutendocs_escape_text( (string) ( $tab['label'] ?? '' ) ) . '</button>';
			}
			$list = ! empty( $buttons )
				? '<div class="gd-tabs__list" role="tablist" aria-label="Tabs">' . implode( '', $buttons ) . '</div>'
				: '';
			return '<div class="wp-block-gutendocs-tabs gd-tabs' . $extra_class . '" data-gd-tabs>' . $list . $content . '</div>';
	}

	return $content;
}

function gutendocs_extract_projected_media_relpath_from_html( string $html ): ?string {
	if ( '' === $html ) {
		return null;
	}
	$base = rtrim( (string) ( gutendocs_bridge_config()['mediaBasePath'] ?? '/wp-content/gutendocs-media' ), '/' );
	if ( '' === $base ) {
		return null;
	}
	if ( ! preg_match( '/<img\b[^>]*[\s]src\s*=\s*(?:"([^"]+)"|\'([^\']+)\'|([^\s"\'=<>`]+))/i', $html, $m ) ) {
		return null;
	}
	$raw_src = '' !== (string) ( $m[1] ?? '' ) ? $m[1] : ( '' !== (string) ( $m[2] ?? '' ) ? $m[2] : ( $m[3] ?? '' ) );
	$src     = html_entity_decode( (string) $raw_src, ENT_QUOTES, 'UTF-8' );
	$path    = parse_url( $src, PHP_URL_PATH );
	if ( ! is_string( $path ) || 0 !== strpos( $path, $base . '/' ) ) {
		return null;
	}
	$encoded_rel = substr( $path, strlen( $base ) + 1 );
	$decoded_rel = implode( '/', array_map( 'rawurldecode', explode( '/', $encoded_rel ) ) );
	return function_exists( 'gutendocs_normalize_safe_media_relpath' )
		? gutendocs_normalize_safe_media_relpath( $decoded_rel )
		: $decoded_rel;
}

/**
 * Unset stale or colliding SQLite attachment IDs on core/image render copies so core's lightbox
 * retains uploadedSrc from the rendered <img> src across fresh checkouts and builds.
 */
function gutendocs_filter_image_lightbox_block_data( array $parsed_block ): array {
	if ( 'core/image' !== ( $parsed_block['blockName'] ?? '' ) ) {
		return $parsed_block;
	}
	$attrs = $parsed_block['attrs'] ?? null;
	if ( ! is_array( $attrs ) || ! isset( $attrs['id'] ) || ! is_numeric( $attrs['id'] ) ) {
		return $parsed_block;
	}
	$att_id = (int) $attrs['id'];
	if ( $att_id <= 0 ) {
		return $parsed_block;
	}
	$att_url = function_exists( 'wp_get_attachment_url' ) ? wp_get_attachment_url( $att_id ) : false;
	if ( ! $att_url ) {
		unset( $parsed_block['attrs']['id'] );
		return $parsed_block;
	}
	$att_rel = function_exists( 'get_post_meta' ) ? (string) get_post_meta( $att_id, '_gutendocs_media_relpath', true ) : '';
	if ( '' !== $att_rel ) {
		$html     = (string) ( $parsed_block['innerHTML'] ?? '' );
		$img_rel  = gutendocs_extract_projected_media_relpath_from_html( $html );
		$norm_att = function_exists( 'gutendocs_normalize_safe_media_relpath' )
			? gutendocs_normalize_safe_media_relpath( $att_rel )
			: $att_rel;
		if ( null !== $img_rel && null !== $norm_att && $img_rel !== $norm_att ) {
			unset( $parsed_block['attrs']['id'] );
		}
	}
	return $parsed_block;
}

function gutendocs_guard_build_pre_oembed_result( $result, string $url = '', array $args = array() ) {
	unset( $url, $args );
	return 'build' === gutendocs_bridge_mode() ? false : $result;
}

function gutendocs_guard_build_pre_http_request( $preempt, array $parsed_args = array(), string $url = '' ) {
	unset( $parsed_args );
	if ( 'build' !== gutendocs_bridge_mode() || false !== $preempt ) {
		return $preempt;
	}
	$home_parts  = parse_url( function_exists( 'home_url' ) ? (string) home_url() : '' );
	$url_parts   = parse_url( $url );
	$home_scheme = is_array( $home_parts ) ? strtolower( (string) ( $home_parts['scheme'] ?? '' ) ) : '';
	$url_scheme  = is_array( $url_parts ) ? strtolower( (string) ( $url_parts['scheme'] ?? '' ) ) : '';
	$home_host   = is_array( $home_parts ) ? ( $home_parts['host'] ?? null ) : null;
	$url_host    = is_array( $url_parts ) ? ( $url_parts['host'] ?? null ) : null;
	$norm_port   = static fn( string $scheme, array $parts ): ?int => isset( $parts['port'] )
		? (int) $parts['port']
		: ( 'https' === $scheme ? 443 : ( 'http' === $scheme ? 80 : null ) );
	if (
		'' !== $home_scheme &&
		$url_scheme === $home_scheme &&
		is_string( $home_host ) &&
		is_string( $url_host ) &&
		strtolower( $home_host ) === strtolower( $url_host ) &&
		$norm_port( $home_scheme, $home_parts ) === $norm_port( $url_scheme, $url_parts )
	) {
		return $preempt;
	}
	return new WP_Error(
		'gutendocs_build_offline',
		sprintf( 'External HTTP requests are disabled during Gutendocs static builds (%s).', $url )
	);
}

function gutendocs_guard_build_pre_render_rss_block( $pre_render, array $parsed_block ) {
	if ( 'build' !== gutendocs_bridge_mode() || null !== $pre_render ) {
		return $pre_render;
	}
	if ( 'core/rss' !== ( $parsed_block['blockName'] ?? '' ) ) {
		return $pre_render;
	}
	$feed_url = isset( $parsed_block['attrs']['feedURL'] ) && is_string( $parsed_block['attrs']['feedURL'] )
		? trim( $parsed_block['attrs']['feedURL'] )
		: '';
	if ( '' === $feed_url ) {
		return $pre_render;
	}
	return '<div data-gutendocs-blocked-rss="' . gutendocs_escape_attr( $feed_url ) . '"></div>';
}

function gutendocs_hydrate_block_template_object( $template ) {
	if ( ! is_object( $template ) || ! is_string( $template->content ?? null ) || '' === $template->content ) {
		return $template;
	}
	$live_edit         = function_exists( 'gutendocs_bridge_mode' )
		&& 'edit' === gutendocs_bridge_mode()
		&& function_exists( 'gutendocs_direct_request_origin' )
		&& null !== gutendocs_direct_request_origin();
	$template->content = gutendocs_hydrate_block_refs( $template->content, null, $live_edit, $live_edit );
	return $template;
}

function gutendocs_hydrate_block_templates_list( $templates ) {
	if ( ! is_array( $templates ) ) {
		return $templates;
	}
	foreach ( $templates as $template ) {
		gutendocs_hydrate_block_template_object( $template );
	}
	return $templates;
}

function gutendocs_filter_runtime_block_refs( array $parsed_block ): array {
	$lookup = null;
	gutendocs_hydrate_parsed_block_ref( $parsed_block, $lookup, true, false );
	return $parsed_block;
}

function gutendocs_filter_navigation_link_allowed_post_status( $statuses ): array {
	$config = gutendocs_bridge_config();
	if ( 'edit' === gutendocs_bridge_mode() || ! empty( $config['includeDrafts'] ) ) {
		return gutendocs_valid_document_statuses();
	}
	return is_array( $statuses ) ? $statuses : array( 'publish' );
}

function gutendocs_rewrite_pattern_block_md_links( string $block_content, array $parsed_block = array() ): string {
	if (
		( is_admin() && ! ( defined( 'REST_REQUEST' ) && REST_REQUEST ) ) ||
		'' === $block_content ||
		false === stripos( $block_content, '<a' ) ||
		false === stripos( $block_content, '.md' ) ||
		! class_exists( 'WP_HTML_Tag_Processor' )
	) {
		return $block_content;
	}
	$ref_id     = (int) ( $parsed_block['attrs']['ref'] ?? 0 );
	$source_key = $ref_id > 0 ? (string) get_post_meta( $ref_id, '_gutendocs_key', true ) : '';
	if ( '' === $source_key ) {
		return $block_content;
	}

	// Preserve host-page override URLs so they resolve against the host page directory instead of the pattern.
	$override_urls = array();
	foreach ( is_array( $parsed_block['attrs']['content'] ?? null ) ? $parsed_block['attrs']['content'] : array() as $slot ) {
		if ( is_array( $slot ) && is_string( $slot['url'] ?? null ) && '' !== trim( $slot['url'] ) ) {
			$override_urls[ trim( $slot['url'] ) ] = true;
		}
	}

	$processor = new WP_HTML_Tag_Processor( $block_content );
	while ( $processor->next_tag( 'A' ) ) {
		$href = $processor->get_attribute( 'href' );
		if ( ! is_string( $href ) || '' === trim( $href ) || isset( $override_urls[ trim( $href ) ] ) ) {
			continue;
		}
		$rewritten = gutendocs_resolve_md_href( $href, $source_key );
		if ( null !== $rewritten && $rewritten !== $href ) {
			$processor->set_attribute( 'href', $rewritten );
		}
	}
	return $processor->get_updated_html();
}

function gutendocs_register_runtime_block_guards(): void {
	static $registered = false;
	if ( $registered || ! function_exists( 'add_filter' ) ) {
		return;
	}
	$registered = true;
	add_filter( 'render_block_data', 'gutendocs_filter_image_lightbox_block_data', 10, 1 );
	add_filter( 'render_block_data', 'gutendocs_filter_runtime_block_refs', 9, 1 );
	add_filter( 'get_block_templates', 'gutendocs_hydrate_block_templates_list', 20, 1 );
	add_filter( 'get_block_template', 'gutendocs_hydrate_block_template_object', 20, 1 );
	add_filter( 'get_block_file_template', 'gutendocs_hydrate_block_template_object', 20, 1 );
	add_filter( 'render_block_core/block', 'gutendocs_rewrite_pattern_block_md_links', 10, 2 );
	add_filter( 'render_block_core_navigation_link_allowed_post_status', 'gutendocs_filter_navigation_link_allowed_post_status', 10, 1 );
	add_filter( 'pre_oembed_result', 'gutendocs_guard_build_pre_oembed_result', 10, 3 );
	add_filter( 'pre_http_request', 'gutendocs_guard_build_pre_http_request', 10, 3 );
	add_filter( 'pre_render_block', 'gutendocs_guard_build_pre_render_rss_block', 10, 2 );
}

function gutendocs_enqueue_inline_since_styles( string $block_content ): string {
	if ( false === strpos( $block_content, 'gd-since-inline' ) ) {
		return $block_content;
	}
	if ( class_exists( 'WP_Block_Type_Registry' ) && function_exists( 'wp_enqueue_style' ) ) {
		$since_type = WP_Block_Type_Registry::get_instance()->get_registered( 'gutendocs/since' );
		if ( is_object( $since_type ) && ! empty( $since_type->style_handles ) && is_array( $since_type->style_handles ) ) {
			foreach ( $since_type->style_handles as $handle ) {
				if ( is_string( $handle ) && '' !== $handle ) {
					wp_enqueue_style( $handle );
				}
			}
		}
	}
	return $block_content;
}

function gutendocs_register_blocks(): void {
	$config     = gutendocs_bridge_config();
	$blocks_dir = isset( $config['blocksDir'] ) ? rtrim( (string) $config['blocksDir'], '/' ) : '';
	$blocks     = isset( $config['blocks'] ) && is_array( $config['blocks'] ) ? $config['blocks'] : array();
	$is_edit    = 'edit' === ( $config['mode'] ?? 'build' );
	if ( '' === $blocks_dir || empty( $blocks ) ) {
		return;
	}

	if ( function_exists( 'add_filter' ) ) {
		static $block_filters_added = false;
		if ( ! $block_filters_added ) {
			$block_filters_added = true;
			add_filter( 'render_block_core/paragraph', 'gutendocs_enqueue_inline_since_styles', 10, 1 );
			add_filter( 'render_block_data', 'gutendocs_filter_tabs_block_data', 10, 1 );
		}
	}
	if ( function_exists( 'add_action' ) ) {
		static $block_actions_added = false;
		if ( ! $block_actions_added ) {
			$block_actions_added = true;
			add_action( 'template_redirect', 'gutendocs_reset_tabs_group_counter', 1 );
		}
	}

	$bundled_lookup = array_flip( gutendocs_bundled_block_names() );
	if ( $is_edit && function_exists( 'add_filter' ) ) {
		static $edit_filters_added = false;
		if ( ! $edit_filters_added ) {
			$edit_filters_added = true;
			add_filter(
				'render_block_core/code',
				static function ( string $block_content ): string {
					if ( ! is_admin() && function_exists( 'wp_script_is' ) && wp_script_is( 'gutendocs-code-view-script', 'registered' ) ) {
						wp_enqueue_script( 'gutendocs-code-view-script' );
					}
					return $block_content;
				},
				10,
				1
			);
		}
	}

	$blocks_base_url = gutendocs_mu_plugin_url( 'gutendocs-blocks' );
	foreach ( $blocks as $block ) {
		$slug = (string) ( $block['slug'] ?? '' );
		if ( '' === $slug ) {
			continue;
		}
		$block_path = $blocks_dir . '/' . $slug;
		if ( ! is_file( $block_path . '/block.json' ) ) {
			continue;
		}
		$block_name = (string) ( $block['name'] ?? '' );
		gutendocs_preregister_lightweight_block_scripts( $block_path, $blocks_dir, $block_name, $blocks_base_url );

		if ( isset( $bundled_lookup[ $block_name ] ) ) {
			register_block_type(
				$block_path,
				array(
					'render_callback' => static function ( $attrs, $content = '', $wp_block = null ) use ( $block_name ): string {
						return gutendocs_render_bundled_block(
							$block_name,
							is_array( $attrs ) ? $attrs : array(),
							(string) $content,
							$wp_block
						);
					},
				)
			);
		} else {
			register_block_type( $block_path );
		}
	}
}

function gutendocs_managed_post_types(): array {
	$config = function_exists( 'gutendocs_bridge_config' ) ? gutendocs_bridge_config() : array();
	$result = array();
	foreach ( (array) ( $config['contentTypes'] ?? array() ) as $ct ) {
		if ( ! empty( $ct['type'] ) ) {
			$result[] = (string) $ct['type'];
		}
	}
	return empty( $result ) ? array( 'page', 'post' ) : array_values( array_unique( $result ) );
}

function gutendocs_default_admin_per_page_options(): array {
	$options = array( 'upload_per_page', 'plugins_per_page' );
	foreach ( gutendocs_managed_post_types() as $type ) {
		$options[] = 'edit_' . $type . '_per_page';
	}
	return $options;
}

function gutendocs_init_default_admin_per_page( int $admin_id ): void {
	if ( $admin_id <= 0 || ! function_exists( 'get_user_option' ) || ! function_exists( 'update_user_meta' ) ) {
		return;
	}
	foreach ( gutendocs_default_admin_per_page_options() as $option ) {
		if ( false === get_user_option( $option, $admin_id ) ) {
			update_user_meta( $admin_id, $option, 200 );
		}
	}
}

function gutendocs_init_default_editor_preferences( int $admin_id ): void {
	if ( $admin_id <= 0 || ! function_exists( 'get_user_option' ) || ! function_exists( 'update_user_option' ) ) {
		return;
	}
	$existing = get_user_option( 'persisted_preferences', $admin_id );
	$prefs    = array_replace_recursive(
		is_array( $existing ) ? $existing : array(),
		array(
			'core/edit-post' => array_fill_keys( array( 'welcomeGuide', 'welcomeGuideTemplate' ), false ),
			'core/edit-site' => array_fill_keys( array( 'welcomeGuide', 'welcomeGuidePage', 'welcomeGuideStyles', 'welcomeGuideTemplate' ), false ),
		)
	);
	// Stamp _modified so preloaded serverData wins over stale browser localStorage on remembered ports.
	$prefs['_modified'] = ( new DateTimeImmutable( 'now', new DateTimeZone( 'UTC' ) ) )->format( 'Y-m-d\TH:i:s.v\Z' );
	update_user_option( $admin_id, 'persisted_preferences', $prefs );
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
	return '' === $trimmed ? '/' : '/' . strtolower( $trimmed ) . '/';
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

function gutendocs_json_encode( $value ): string {
	return (string) ( function_exists( 'wp_json_encode' ) ? wp_json_encode( $value ) : json_encode( $value ) );
}

function gutendocs_bootstrap_documents(): array {
	$path = gutendocs_ipc_dir() . '/bootstrap-documents.json';
	if ( is_file( $path ) && is_readable( $path ) ) {
		$decoded = json_decode( (string) file_get_contents( $path ), true );
		if ( is_array( $decoded ) ) {
			return $decoded;
		}
	}
	return array();
}

function gutendocs_with_activation_marker( string $stage, string $target, callable $fn ) {
	$marker_path                            = gutendocs_ipc_dir() . '/bootstrap-activating.json';
	$GLOBALS['gutendocs_activating_target'] = array( 'stage' => $stage, 'target' => $target );
	gutendocs_write_atomic_json( $marker_path, $GLOBALS['gutendocs_activating_target'] );
	try {
		return $fn();
	} finally {
		$GLOBALS['gutendocs_activating_target'] = null;
		@unlink( $marker_path );
	}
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
	if ( get_stylesheet() === $target_theme ) {
		return true;
	}
	gutendocs_register_bootstrap_shutdown_guard();
	try {
		gutendocs_with_activation_marker( 'themes', $target_theme, static fn() => switch_theme( $target_theme ) );
	} catch ( \Throwable $e ) {
		gutendocs_fail_bootstrap( 'themes', sprintf( 'Failed to activate theme "%s": %s', $target_theme, $e->getMessage() ), '', $target_theme );
		return false;
	}
	if ( get_stylesheet() !== $target_theme ) {
		gutendocs_fail_bootstrap( 'themes', sprintf( 'Failed to activate theme "%s" (active is "%s").', $target_theme, get_stylesheet() ), '', $target_theme );
		return false;
	}
	return true;
}

function gutendocs_update_option_if_changed( string $option, $value, $autoload = null ): bool {
	if ( get_option( $option, null ) === $value ) {
		return false;
	}
	null === $autoload ? update_option( $option, $value ) : update_option( $option, $value, $autoload );
	return true;
}

function gutendocs_get_raw_sqlite_pdo(): ?\PDO {
	global $wpdb;
	if ( ! isset( $wpdb->dbh ) || ! is_object( $wpdb->dbh ) ) {
		return null;
	}
	foreach ( array( 'get_sqlite_pdo', 'get_pdo' ) as $method ) {
		if ( ! method_exists( $wpdb->dbh, $method ) ) {
			continue;
		}
		try {
			$candidate = $wpdb->dbh->$method();
			if ( $candidate instanceof \PDO ) {
				return $candidate;
			}
		} catch ( \Throwable $ignored ) {
			return null;
		}
	}
	return null;
}

function gutendocs_bootstrap_raw_pdo_upsert_batch(
	\PDO $raw_pdo,
	array $pending_writes,
	int $admin_id,
	string $future_date
): bool {
	global $wpdb;
	if ( empty( $pending_writes ) || ! isset( $wpdb->posts, $wpdb->postmeta ) ) {
		return false;
	}
	$posts_table    = (string) $wpdb->posts;
	$postmeta_table = (string) $wpdb->postmeta;
	$term_rel_table = isset( $wpdb->term_relationships ) ? (string) $wpdb->term_relationships : '';
	$term_tax_table = isset( $wpdb->term_taxonomy ) ? (string) $wpdb->term_taxonomy : '';
	if ( ! preg_match( '/^[A-Za-z0-9_]+$/', $posts_table ) || ! preg_match( '/^[A-Za-z0-9_]+$/', $postmeta_table ) ) {
		return false;
	}
	$default_cat_tt_id = 0;
	if ( preg_match( '/^[A-Za-z0-9_]+$/', $term_rel_table ) && preg_match( '/^[A-Za-z0-9_]+$/', $term_tax_table ) ) {
		$default_cat_id = (int) get_option( 'default_category', 1 );
		if ( $default_cat_id > 0 ) {
			$tt_stmt = $raw_pdo->prepare( "SELECT term_taxonomy_id FROM {$term_tax_table} WHERE taxonomy = 'category' AND term_id = ? LIMIT 1" );
			$tt_stmt->execute( array( $default_cat_id ) );
			$default_cat_tt_id = (int) $tt_stmt->fetchColumn();
		}
	}

	$now          = current_time( 'mysql' );
	$now_gmt      = current_time( 'mysql', true );
	$future_local = get_date_from_gmt( $future_date );
	$started_tx   = false;

	try {
		$raw_pdo->exec( 'PRAGMA synchronous = OFF;' );
		if ( ! $raw_pdo->inTransaction() ) {
			$raw_pdo->exec( 'BEGIN IMMEDIATE;' );
			$started_tx = true;
		}

		$post_stmt = $raw_pdo->prepare(
			"INSERT OR REPLACE INTO {$posts_table} "
			. '(ID, post_author, post_date, post_date_gmt, post_content, post_title, post_excerpt, '
			. 'post_status, comment_status, ping_status, post_password, post_name, to_ping, pinged, '
			. 'post_modified, post_modified_gmt, post_content_filtered, post_parent, guid, menu_order, '
			. 'post_type, post_mime_type, comment_count) '
			. "VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, '', ?, '', '', ?, ?, '', ?, ?, ?, ?, '', 0)"
		);
		$sel_prev_custom_stmt = $raw_pdo->prepare(
			"SELECT meta_value FROM {$postmeta_table} WHERE post_id = ? AND meta_key = '_gutendocs_custom_meta_keys' LIMIT 1"
		);
		$del_meta_stmt        = $raw_pdo->prepare(
			"DELETE FROM {$postmeta_table} WHERE post_id = ? AND meta_key IN ("
			. "'_gutendocs_key','_gutendocs_route','_gutendocs_base_hash','_gutendocs_pattern_title','footnotes',"
			. "'_gutendocs_overrides','_gutendocs_custom_meta_keys','_gutendocs_custom_meta_types')"
		);
		$del_single_meta_stmt = $raw_pdo->prepare(
			"DELETE FROM {$postmeta_table} WHERE post_id = ? AND meta_key = ?"
		);
		$ins_meta_stmt        = $raw_pdo->prepare(
			"INSERT INTO {$postmeta_table} (post_id, meta_key, meta_value) VALUES (?, ?, ?)"
		);
		$ins_cat_stmt         = $default_cat_tt_id > 0
			? $raw_pdo->prepare( "INSERT OR IGNORE INTO {$term_rel_table} (object_id, term_taxonomy_id, term_order) VALUES (?, ?, 0)" )
			: null;
		$wrote_post_type_post = false;
		$has_default_comments = function_exists( 'get_default_comment_status' );

		foreach ( $pending_writes as $item ) {
			$post_id      = (int) $item['post_id'];
			$wp_type      = (string) $item['wp_type'];
			$post_status  = (string) $item['post_status'];
			$existing     = $item['existing'];
			$same_type    = $existing instanceof WP_Post && $existing->post_type === $wp_type;
			$doc          = $item['doc'];
			$doc_date_gmt = function_exists( 'gutendocs_normalize_mysql_datetime' )
				? gutendocs_normalize_mysql_datetime( $doc['dateGmt'] ?? null )
				: null;
			$doc_mod_gmt  = function_exists( 'gutendocs_normalize_mysql_datetime' )
				? gutendocs_normalize_mysql_datetime( $doc['modifiedGmt'] ?? null )
				: null;

			if ( null !== $doc_date_gmt ) {
				$post_date     = function_exists( 'get_date_from_gmt' ) ? (string) get_date_from_gmt( $doc_date_gmt ) : $doc_date_gmt;
				$post_date_gmt = $doc_date_gmt;
			} elseif ( 'future' === $post_status ) {
				$post_date     = $future_local;
				$post_date_gmt = $future_date;
			} elseif ( $same_type && ! gutendocs_post_has_future_date( $existing ) && ! empty( $existing->post_date ) && '0000-00-00 00:00:00' !== $existing->post_date ) {
				$post_date     = (string) $existing->post_date;
				$post_date_gmt = ! empty( $existing->post_date_gmt ) && '0000-00-00 00:00:00' !== $existing->post_date_gmt ? (string) $existing->post_date_gmt : $now_gmt;
			} else {
				$post_date     = $now;
				$post_date_gmt = $now_gmt;
			}

			if ( null !== $doc_mod_gmt ) {
				$post_modified     = function_exists( 'get_date_from_gmt' ) ? (string) get_date_from_gmt( $doc_mod_gmt ) : $doc_mod_gmt;
				$post_modified_gmt = $doc_mod_gmt;
			} else {
				$post_modified     = $now;
				$post_modified_gmt = $now_gmt;
			}

			$fallback_open  = 'post' === $wp_type ? 'open' : 'closed';
			$comment_status = ( $same_type && ! empty( $existing->comment_status ) )
				? (string) $existing->comment_status
				: ( $has_default_comments ? (string) get_default_comment_status( $wp_type ) : $fallback_open );
			$ping_status    = ( $same_type && ! empty( $existing->ping_status ) )
				? (string) $existing->ping_status
				: ( $has_default_comments ? (string) get_default_comment_status( $wp_type, 'pingback' ) : $fallback_open );
			$guid           = ( $existing instanceof WP_Post && ! empty( $existing->guid ) )
				? (string) $existing->guid
				: home_url( '/?p=' . $post_id );

			$post_stmt->execute(
				array(
					$post_id, $admin_id, $post_date, $post_date_gmt, (string) $item['post_content'],
					(string) $item['post_title'], $post_status, $comment_status, $ping_status,
					(string) $item['slug'], $post_modified, $post_modified_gmt, (int) $item['post_parent'], $guid,
					(int) $item['menu_order'], $wp_type,
				)
			);

			$sel_prev_custom_stmt->execute( array( $post_id ) );
			$raw_prev_custom  = $sel_prev_custom_stmt->fetchColumn();
			$prev_custom      = is_string( $raw_prev_custom ) && '' !== $raw_prev_custom
				? ( function_exists( 'gutendocs_maybe_unserialize' ) ? gutendocs_maybe_unserialize( $raw_prev_custom ) : ( function_exists( 'maybe_unserialize' ) ? maybe_unserialize( $raw_prev_custom ) : array() ) )
				: array();
			$prev_custom_keys = is_array( $prev_custom ) ? array_values( array_filter( $prev_custom, 'is_string' ) ) : array();

			$del_meta_stmt->execute( array( $post_id ) );
			if ( ! is_string( $doc['featuredImage'] ?? null ) || '' === $doc['featuredImage'] ) {
				$del_single_meta_stmt->execute( array( $post_id, '_thumbnail_id' ) );
			}

			$overrides = isset( $doc['overrides'] ) ? gutendocs_sanitize_overrides_meta( $doc['overrides'] ) : array();
			$meta_rows = array();
			if ( ! empty( $doc['key'] ) ) {
				$meta_rows[] = array( '_gutendocs_key', (string) $doc['key'] );
			}
			if ( ! empty( $doc['route'] ) ) {
				$meta_rows[] = array( '_gutendocs_route', gutendocs_normalize_route( (string) $doc['route'] ) );
			}
			if ( ! empty( $doc['baseHash'] ) ) {
				$meta_rows[] = array( '_gutendocs_base_hash', (string) $doc['baseHash'] );
			}
			if ( isset( $doc['patternTitle'] ) && is_string( $doc['patternTitle'] ) ) {
				$meta_rows[] = array( '_gutendocs_pattern_title', $doc['patternTitle'] );
			}
			if ( is_array( $doc['metadata'] ?? null ) && array_key_exists( 'footnotes', $doc['metadata'] ) && is_string( $doc['metadata']['footnotes'] ) ) {
				$meta_rows[] = array( 'footnotes', $doc['metadata']['footnotes'] );
			}
			if ( ! empty( $overrides ) ) {
				$meta_rows[] = array(
					'_gutendocs_overrides',
					function_exists( 'maybe_serialize' ) ? maybe_serialize( $overrides ) : serialize( $overrides ),
				);
			}
			if ( array_key_exists( 'customMeta', $doc ) ) {
				$incoming_custom = is_array( $doc['customMeta'] ) ? $doc['customMeta'] : array();
				$written_custom  = array();
				$is_blocked      = static fn( string $k ): bool => function_exists( 'gutendocs_is_blocked_custom_meta_key' )
					? gutendocs_is_blocked_custom_meta_key( $k )
					: ( '' === $k || 0 === strpos( $k, '_gutendocs_' ) );
				foreach ( $incoming_custom as $ck => $cv ) {
					if ( ! is_string( $ck ) || $is_blocked( $ck ) ) {
						continue;
					}
					$del_single_meta_stmt->execute( array( $post_id, $ck ) );
					if ( null === $cv ) {
						continue;
					}
					$serialized = function_exists( 'maybe_serialize' )
						? maybe_serialize( $cv )
						: ( ( is_array( $cv ) || is_object( $cv ) ) ? serialize( $cv ) : $cv );
					$meta_rows[]           = array( $ck, is_bool( $serialized ) ? ( $serialized ? '1' : '' ) : (string) $serialized );
					$written_custom[ $ck ] = $cv;
				}
				foreach ( $prev_custom_keys as $old_ck ) {
					if ( ! array_key_exists( $old_ck, $written_custom ) && ! $is_blocked( $old_ck ) ) {
						$del_single_meta_stmt->execute( array( $post_id, $old_ck ) );
					}
				}
				if ( ! empty( $written_custom ) ) {
					$keys_list   = array_keys( $written_custom );
					$meta_rows[] = array(
						'_gutendocs_custom_meta_keys',
						function_exists( 'maybe_serialize' ) ? maybe_serialize( $keys_list ) : serialize( $keys_list ),
					);
					$scalar_types = function_exists( 'gutendocs_collect_custom_meta_scalar_types' )
						? gutendocs_collect_custom_meta_scalar_types( $written_custom )
						: array();
					if ( ! empty( $scalar_types ) ) {
						$meta_rows[] = array(
							'_gutendocs_custom_meta_types',
							function_exists( 'maybe_serialize' ) ? maybe_serialize( $scalar_types ) : serialize( $scalar_types ),
						);
					}
				}
			}
			foreach ( $meta_rows as $row ) {
				$ins_meta_stmt->execute( array( $post_id, $row[0], $row[1] ) );
			}

			if ( 'post' === $wp_type && null !== $ins_cat_stmt ) {
				$ins_cat_stmt->execute( array( $post_id, $default_cat_tt_id ) );
				$wrote_post_type_post = true;
			}
		}

		if ( $wrote_post_type_post && $default_cat_tt_id > 0 ) {
			$raw_pdo->prepare(
				"UPDATE {$term_tax_table} SET count = ("
				. "SELECT COUNT(*) FROM {$term_rel_table} r INNER JOIN {$posts_table} p ON p.ID = r.object_id "
				. "WHERE r.term_taxonomy_id = ? AND p.post_status = 'publish') WHERE term_taxonomy_id = ?"
			)->execute( array( $default_cat_tt_id, $default_cat_tt_id ) );
		}

		if ( $started_tx ) {
			$raw_pdo->exec( 'COMMIT;' );
		}
		$raw_pdo->exec( 'PRAGMA synchronous = NORMAL;' );
		if ( function_exists( 'wp_cache_flush' ) ) {
			wp_cache_flush();
		}
		return true;
	} catch ( \Throwable $ignored ) {
		if ( $started_tx ) {
			try { $raw_pdo->exec( 'ROLLBACK;' ); } catch ( \Throwable $rb_ignored ) {}
		}
		try { $raw_pdo->exec( 'PRAGMA synchronous = NORMAL;' ); } catch ( \Throwable $p_ignored ) {}
		return false;
	}
}

function gutendocs_bootstrap_begin_sqlite_tx(): array {
	$state = array( 'active' => false );
	global $wpdb;
	if ( ! isset( $wpdb ) || ! is_object( $wpdb ) ) {
		return $state;
	}
	$raw_pdo = gutendocs_get_raw_sqlite_pdo();
	if ( $raw_pdo instanceof \PDO ) {
		try {
			$raw_pdo->exec( 'PRAGMA synchronous = OFF;' );
			$state['raw_pdo'] = $raw_pdo;
		} catch ( \Throwable $ignored ) {}
	}
	if ( isset( $wpdb->dbh ) && is_object( $wpdb->dbh ) && method_exists( $wpdb->dbh, 'beginTransaction' ) && method_exists( $wpdb->dbh, 'inTransaction' ) ) {
		try {
			if ( ! $wpdb->dbh->inTransaction() && $wpdb->dbh->beginTransaction() ) {
				$state['active'] = true;
				$state['dbh']    = $wpdb->dbh;
			}
		} catch ( \Throwable $ignored ) {}
		return $state;
	}
	if ( method_exists( $wpdb, 'query' ) ) {
		try {
			if ( false !== $wpdb->query( 'BEGIN' ) ) {
				$state['active'] = true;
				$state['wpdb']   = $wpdb;
			}
		} catch ( \Throwable $ignored ) {}
	}
	return $state;
}

function gutendocs_bootstrap_end_sqlite_tx( array $state, bool $commit ): void {
	try {
		if ( ! empty( $state['active'] ) && ! empty( $state['dbh'] ) && method_exists( $state['dbh'], 'inTransaction' ) && $state['dbh']->inTransaction() ) {
			$commit ? $state['dbh']->commit() : $state['dbh']->rollBack();
		} elseif ( ! empty( $state['active'] ) && ! empty( $state['wpdb'] ) ) {
			$state['wpdb']->query( $commit ? 'COMMIT' : 'ROLLBACK' );
		}
	} catch ( \Throwable $ignored ) {}
	if ( ! empty( $state['raw_pdo'] ) && $state['raw_pdo'] instanceof \PDO ) {
		try { $state['raw_pdo']->exec( 'PRAGMA synchronous = NORMAL;' ); } catch ( \Throwable $ignored ) {}
	}
}

function gutendocs_projected_post_matches(
	WP_Post $post,
	array $doc,
	int $parent_id,
	array $expected = array()
): bool {
	if ( ! function_exists( 'get_post_meta' ) ) {
		return false;
	}
	$base_hash = (string) ( $doc['baseHash'] ?? '' );
	if ( '' === $base_hash ) {
		return false;
	}
	$metadata     = is_array( $doc['metadata'] ?? null ) ? $doc['metadata'] : array();
	$post_title   = array_key_exists( 'post_title', $expected )
		? (string) $expected['post_title']
		: ( isset( $metadata['title'] ) && '' !== (string) $metadata['title'] ? (string) $metadata['title'] : (string) ( $doc['slug'] ?? '' ) );
	$post_status  = array_key_exists( 'post_status', $expected )
		? (string) $expected['post_status']
		: gutendocs_normalize_post_status( $metadata['status'] ?? 'publish' );
	$slug         = array_key_exists( 'slug', $expected )
		? (string) $expected['slug']
		: ( ! empty( $doc['slug'] ) ? (string) $doc['slug'] : ( function_exists( 'sanitize_title' ) ? sanitize_title( $post_title ) : '' ) );
	$menu_order   = array_key_exists( 'menu_order', $expected ) ? (int) $expected['menu_order'] : (int) ( $metadata['order'] ?? 0 );
	$post_content = array_key_exists( 'post_content', $expected ) ? (string) $expected['post_content'] : (string) ( $doc['postContent'] ?? '' );

	if (
		$post->post_type !== (string) ( $doc['wpType'] ?? '' ) ||
		$post->post_status !== $post_status ||
		$post->post_name !== $slug ||
		$post->post_title !== $post_title ||
		(int) $post->menu_order !== $menu_order ||
		(int) $post->post_parent !== $parent_id ||
		(string) $post->post_content !== $post_content
	) {
		return false;
	}

	$norm_route           = ! empty( $doc['route'] ) ? gutendocs_normalize_route( (string) $doc['route'] ) : '';
	$pattern_title        = is_string( $doc['patternTitle'] ?? null ) ? $doc['patternTitle'] : null;
	$actual_pattern_title = function_exists( 'gutendocs_get_post_meta_if_set' )
		? gutendocs_get_post_meta_if_set( $post->ID, '_gutendocs_pattern_title' )
		: ( '' !== ( $raw_pat = (string) get_post_meta( $post->ID, '_gutendocs_pattern_title', true ) ) ? $raw_pat : null );
	$footnotes            = ( array_key_exists( 'footnotes', $metadata ) && is_string( $metadata['footnotes'] ) )
		? $metadata['footnotes']
		: '';
	if (
		(string) get_post_meta( $post->ID, '_gutendocs_base_hash', true ) !== $base_hash ||
		(string) get_post_meta( $post->ID, '_gutendocs_key', true ) !== (string) ( $doc['key'] ?? '' ) ||
		( '' !== $norm_route && (string) get_post_meta( $post->ID, '_gutendocs_route', true ) !== $norm_route ) ||
		$actual_pattern_title !== $pattern_title ||
		(string) get_post_meta( $post->ID, 'footnotes', true ) !== $footnotes
	) {
		return false;
	}
	if ( array_key_exists( 'overrides', $doc ) && function_exists( 'gutendocs_sanitize_overrides_meta' ) ) {
		$is_public_doc      = ! array_key_exists( 'public', $doc ) || false !== $doc['public'];
		$expected_overrides = $is_public_doc ? gutendocs_sanitize_overrides_meta( $doc['overrides'] ) : array();
		$actual_overrides   = gutendocs_sanitize_overrides_meta( get_post_meta( $post->ID, '_gutendocs_overrides', true ) );
		if ( $actual_overrides !== $expected_overrides ) {
			return false;
		}
	}
	if ( 'future' === $post_status && function_exists( 'gutendocs_post_has_future_date' ) && ! gutendocs_post_has_future_date( $post ) ) {
		return false;
	}
	$doc_date_gmt = function_exists( 'gutendocs_normalize_mysql_datetime' )
		? gutendocs_normalize_mysql_datetime( $doc['dateGmt'] ?? null )
		: null;
	if ( null !== $doc_date_gmt && (string) ( $post->post_date_gmt ?? '' ) !== $doc_date_gmt ) {
		return false;
	}
	$doc_mod_gmt = function_exists( 'gutendocs_normalize_mysql_datetime' )
		? gutendocs_normalize_mysql_datetime( $doc['modifiedGmt'] ?? null )
		: null;
	if ( null !== $doc_mod_gmt && (string) ( $post->post_modified_gmt ?? '' ) !== $doc_mod_gmt ) {
		return false;
	}
	if ( function_exists( 'get_post_thumbnail_id' ) ) {
		$featured = isset( $doc['featuredImage'] ) && is_string( $doc['featuredImage'] ) ? trim( $doc['featuredImage'] ) : '';
		$thumb_id = (int) get_post_thumbnail_id( $post->ID );
		if ( '' === $featured ) {
			return 0 === $thumb_id;
		}
		$expected_rel = ltrim( str_replace( '\\', '/', $featured ), '/' );
		return $thumb_id > 0 && (string) get_post_meta( $thumb_id, '_gutendocs_media_relpath', true ) === $expected_rel;
	}
	return true;
}

function gutendocs_bootstrap_post_matches_current(
	WP_Post $existing,
	array $doc,
	string $post_title,
	string $post_status,
	int $menu_order,
	int $post_parent,
	string $post_content
): bool {
	return gutendocs_projected_post_matches(
		$existing,
		$doc,
		$post_parent,
		array(
			'post_title'   => $post_title,
			'post_status'  => $post_status,
			'slug'         => (string) ( $doc['slug'] ?? '' ),
			'menu_order'   => $menu_order,
			'post_content' => $post_content,
		)
	);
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

		foreach ( (array) ( $config['plugins'] ?? array() ) as $plugin ) {
			$plugin_file = (string) ( $plugin['pluginFile'] ?? '' );
			$plugin_slug = (string) ( $plugin['slug'] ?? $plugin_file );
			if ( '' === $plugin_file || in_array( $plugin_file, $currently_active, true ) ) {
				continue;
			}
			try {
				$res = gutendocs_with_activation_marker( 'plugins', $plugin_slug, static fn() => activate_plugin( $plugin_file, '', false, false ) );
			} catch ( \Throwable $e ) {
				gutendocs_fail_bootstrap( 'plugins', sprintf( 'Failed to activate plugin "%s": %s', $plugin_slug, $e->getMessage() ), '', $plugin_slug );
				return;
			}
			if ( is_wp_error( $res ) ) {
				gutendocs_fail_bootstrap( 'plugins', sprintf( 'Failed to activate plugin "%s": %s', $plugin_slug, $res->get_error_message() ), '', $plugin_slug );
				return;
			}
		}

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

	$revisions_removed = false;
	if ( function_exists( 'remove_action' ) ) {
		$revisions_removed = remove_action( 'post_updated', 'wp_save_post_revision', 10 );
	}
	if ( function_exists( 'wp_defer_term_counting' ) ) {
		wp_defer_term_counting( true );
	}
	if ( function_exists( 'wp_defer_comment_counting' ) ) {
		wp_defer_comment_counting( true );
	}

	$tx_state  = array( 'active' => false );
	$tx_commit = false;

	try {
		$active_plugin_files = (array) get_option( 'active_plugins', array() );
		$activated_plugins   = array();
		foreach ( (array) ( $config['plugins'] ?? array() ) as $plugin ) {
			$pf = (string) ( $plugin['pluginFile'] ?? '' );
			if ( '' !== $pf && in_array( $pf, $active_plugin_files, true ) ) {
				$activated_plugins[] = (string) ( $plugin['slug'] ?? $pf );
			}
		}
		$raw_pdo           = empty( $activated_plugins ) ? gutendocs_get_raw_sqlite_pdo() : null;
		$use_raw_pdo_batch = $raw_pdo instanceof \PDO && function_exists( 'gutendocs_sanitize_overrides_meta' );
		if ( ! $use_raw_pdo_batch ) {
			$tx_state = gutendocs_bootstrap_begin_sqlite_tx();
		}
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

		// Sync site URL, title, and permalinks only when changed to avoid redundant SQLite writes
		if ( ! empty( $config['siteUrl'] ) && is_string( $config['siteUrl'] ) ) {
			$clean_site_url = rtrim( $config['siteUrl'], '/' );
			gutendocs_update_option_if_changed( 'home', $clean_site_url );
			gutendocs_update_option_if_changed( 'siteurl', $clean_site_url );
		}
		if ( ! empty( $config['siteTitle'] ) ) {
			gutendocs_update_option_if_changed( 'blogname', (string) $config['siteTitle'] );
		}
		$site_tagline = isset( $config['siteTagline'] ) && is_string( $config['siteTagline'] ) ? $config['siteTagline'] : '';
		gutendocs_update_option_if_changed( 'blogdescription', $site_tagline );

		global $wp_rewrite;
		$desired_permalink = '/posts/%postname%/';
		$permalink_changed = get_option( 'permalink_structure', '' ) !== $desired_permalink;
		if ( $permalink_changed ) {
			$wp_rewrite->set_permalink_structure( $desired_permalink );
		}

		// Prefer current project theme files on disk over stale Site Editor DB overrides
		$stale_theme_posts = get_posts(
			array(
				'post_type'        => array( 'wp_template', 'wp_template_part', 'wp_global_styles', 'wp_navigation' ),
				'post_status'      => 'any',
				'posts_per_page'   => -1,
				'fields'           => 'ids',
				'suppress_filters' => true,
			)
		);
		foreach ( $stale_theme_posts as $stale_id ) {
			wp_delete_post( (int) $stale_id, true );
		}

		// Build expected ID/type set and full lookup table from canonical Node snapshot so deleted,
		// unpublished, or type-changed rows can NEVER resurrect and refs hydrate in any document order.
		$documents      = gutendocs_bootstrap_documents();
		$expected_by_id = array();
		$key_to_info    = array();
		foreach ( $documents as $doc ) {
			$doc_id     = (int) $doc['postId'];
			$doc_key    = (string) $doc['key'];
			$doc_type   = (string) $doc['wpType'];
			$doc_public = ( ! array_key_exists( 'public', $doc ) || false !== $doc['public'] ) && gutendocs_is_public_post_type( $doc_type );
			$doc_route  = ( $doc_public && ! empty( $doc['route'] ) ) ? gutendocs_normalize_route( (string) $doc['route'] ) : '';
			$expected_by_id[ $doc_id ] = array(
				'key'  => $doc_key,
				'type' => $doc_type,
			);
			$key_to_info[ strtolower( $doc_key ) ] = array(
				'id'     => $doc_id,
				'type'   => $doc_type,
				'route'  => $doc_route,
				'public' => $doc_public,
				'key'    => $doc_key,
			);
		}

		$existing_posts = get_posts(
			array(
				'post_type'              => array_values( array_unique( array_merge( array( 'post', 'page' ), gutendocs_managed_post_types() ) ) ),
				'post_status'            => array_merge( gutendocs_valid_document_statuses(), array( 'trash', 'auto-draft', 'gutendocs_retired' ) ),
				'posts_per_page'         => -1,
				'update_post_term_cache' => false,
				'suppress_filters'       => true,
			)
		);
		$existing_by_id = array();
		foreach ( $existing_posts as $existing ) {
			if ( ! $existing instanceof WP_Post ) {
				continue;
			}
			$eid  = (int) $existing->ID;
			$keep = isset( $expected_by_id[ $eid ] ) && $expected_by_id[ $eid ]['type'] === $existing->post_type;
			if ( ! $keep ) {
				wp_delete_post( $eid, true );
			} else {
				$existing_by_id[ $eid ] = $existing;
			}
		}

		$key_to_id      = array();
		$route_to_post  = array();
		$home_post_id   = 0;
		$is_build_mode  = 'build' === gutendocs_bridge_mode();
		$publish_drafts = $is_build_mode && ! empty( $config['includeDrafts'] );
		$future_date    = gmdate( 'Y-m-d H:i:s', time() + 31536000 );
		$pending_writes = array();

		foreach ( $documents as $doc ) {
			$key        = (string) $doc['key'];
			$wp_type    = (string) $doc['wpType'];
			$is_public  = ( ! array_key_exists( 'public', $doc ) || false !== $doc['public'] ) && gutendocs_is_public_post_type( $wp_type );
			$post_id    = (int) $doc['postId'];
			$slug       = (string) $doc['slug'];
			$route      = ( $is_public && ! empty( $doc['route'] ) ) ? gutendocs_normalize_route( (string) $doc['route'] ) : '';
			$metadata   = isset( $doc['metadata'] ) && is_array( $doc['metadata'] ) ? $doc['metadata'] : array();
			$parent_key = isset( $doc['parentKey'] ) && is_string( $doc['parentKey'] ) ? $doc['parentKey'] : null;

			$post_parent = ( ! empty( $doc['hierarchical'] ) && null !== $parent_key && isset( $key_to_id[ $parent_key ] ) )
				? (int) $key_to_id[ $parent_key ]
				: 0;

			$post_title    = isset( $metadata['title'] ) && '' !== (string) $metadata['title'] ? (string) $metadata['title'] : $slug;
			$source_status = gutendocs_normalize_post_status( $metadata['status'] ?? 'publish' );
			$post_status   = $publish_drafts ? 'publish' : $source_status;
			$menu_order    = isset( $metadata['order'] ) ? (int) $metadata['order'] : 0;
			$post_content  = gutendocs_hydrate_block_refs( isset( $doc['postContent'] ) ? (string) $doc['postContent'] : '', $key_to_info, false );

			$existing  = $existing_by_id[ $post_id ] ?? ( ! empty( $existing_posts ) && function_exists( 'get_post' ) ? get_post( $post_id ) : null );
			$unchanged = $existing instanceof WP_Post
				&& gutendocs_projected_post_matches(
					$existing,
					$doc,
					$post_parent,
					array(
						'post_title'   => $post_title,
						'post_status'  => $post_status,
						'slug'         => $slug,
						'menu_order'   => $menu_order,
						'post_content' => $post_content,
					)
				);

			if ( ! $unchanged ) {
				$pending_writes[] = array(
					'key'          => $key,
					'wp_type'      => $wp_type,
					'post_id'      => $post_id,
					'slug'         => $slug,
					'post_title'   => $post_title,
					'post_status'  => $post_status,
					'menu_order'   => $menu_order,
					'post_parent'  => $post_parent,
					'post_content' => $post_content,
					'existing'     => $existing,
					'doc'          => $doc,
				);
			}

			$key_to_id[ $key ] = $post_id;
			if ( $is_public && '' !== $route ) {
				$route_to_post[ $route ] = array( 'id' => $post_id, 'type' => $wp_type );
				if ( '/' === $route && 'page' === $wp_type ) {
					$home_post_id = $post_id;
				}
			}
		}

		if ( ! empty( $pending_writes ) ) {
			$did_raw_batch = $use_raw_pdo_batch
				&& gutendocs_bootstrap_raw_pdo_upsert_batch( $raw_pdo, $pending_writes, $admin_id, $future_date );

			if ( $did_raw_batch ) {
				// Empty featured images are already cleared inside the raw-PDO transaction; only process posts that set one.
				$featured_items = array_values(
					array_filter(
						$pending_writes,
						static fn( array $item ): bool => is_string( $item['doc']['featuredImage'] ?? null ) && '' !== $item['doc']['featuredImage']
					)
				);
				if ( ! empty( $featured_items ) ) {
					if ( function_exists( 'update_meta_cache' ) ) {
						update_meta_cache( 'post', array_column( $featured_items, 'post_id' ) );
					}
					foreach ( $featured_items as $item ) {
						$pid      = (int) $item['post_id'];
						$thumb_id = gutendocs_ensure_media_attachment( (string) $item['doc']['featuredImage'], $pid, array( 'require_image' => true ) );
						$cur      = (int) get_post_thumbnail_id( $pid );
						if ( $thumb_id > 0 && $cur !== $thumb_id ) {
							set_post_thumbnail( $pid, $thumb_id );
						} elseif ( 0 === $thumb_id && $cur > 0 ) {
							delete_post_thumbnail( $pid );
						}
					}
				}
			} else {
				foreach ( $pending_writes as $item ) {
					$post_id      = (int) $item['post_id'];
					$wp_type      = (string) $item['wp_type'];
					$post_status  = (string) $item['post_status'];
					$existing     = $item['existing'];
					$doc_date_gmt = function_exists( 'gutendocs_normalize_mysql_datetime' )
						? gutendocs_normalize_mysql_datetime( $item['doc']['dateGmt'] ?? null )
						: null;
					$doc_mod_gmt  = function_exists( 'gutendocs_normalize_mysql_datetime' )
						? gutendocs_normalize_mysql_datetime( $item['doc']['modifiedGmt'] ?? null )
						: null;
					$postarr      = array(
						'post_type'    => $wp_type,
						'post_title'   => (string) $item['post_title'],
						'post_name'    => (string) $item['slug'],
						'post_content' => (string) $item['post_content'],
						'post_status'  => $post_status,
						'menu_order'   => (int) $item['menu_order'],
						'post_parent'  => (int) $item['post_parent'],
						'post_author'  => $admin_id,
					);

					if ( $existing instanceof WP_Post && $existing->post_type === $wp_type ) {
						gutendocs_apply_status_date_fields( $postarr, $post_status, $existing, $future_date, $doc_date_gmt );
						$postarr['ID'] = $post_id;
						$written_id    = wp_update_post( wp_slash( $postarr ), true );
					} else {
						if ( $existing instanceof WP_Post ) {
							wp_delete_post( $post_id, true );
						}
						gutendocs_apply_status_date_fields( $postarr, $post_status, null, $future_date, $doc_date_gmt );
						$postarr['import_id'] = $post_id;
						$written_id           = wp_insert_post( wp_slash( $postarr ), true );
					}

					if ( is_wp_error( $written_id ) || (int) $written_id !== $post_id ) {
						$err_msg = is_wp_error( $written_id )
							? $written_id->get_error_message()
							: sprintf( 'Deterministic post ID mismatch: expected %d, got %d.', $post_id, (int) $written_id );
						gutendocs_fail_bootstrap( 'import', sprintf( 'Failed to import "%s": %s', $item['key'], $err_msg ) );
						return;
					}

					if ( null !== $doc_mod_gmt && function_exists( 'gutendocs_apply_post_modified_gmt' ) ) {
						gutendocs_apply_post_modified_gmt( $post_id, $doc_mod_gmt );
					}
					gutendocs_apply_document_metadata_projection( $post_id, $item['doc'] );
				}
			}
		}

		gutendocs_update_option_if_changed( 'gutendocs_route_map', $route_to_post, false );
		if ( $home_post_id > 0 ) {
			gutendocs_update_option_if_changed( 'show_on_front', 'page' );
			gutendocs_update_option_if_changed( 'page_on_front', $home_post_id );
		} else {
			gutendocs_update_option_if_changed( 'show_on_front', 'posts' );
			gutendocs_update_option_if_changed( 'page_on_front', 0 );
		}

		$logo_rel = isset( $config['logo'] ) && is_string( $config['logo'] ) ? trim( $config['logo'] ) : '';
		if ( '' !== $logo_rel ) {
			$logo_att_id = gutendocs_ensure_media_attachment( $logo_rel, 0, array( 'require_image' => true ) );
			if ( $logo_att_id <= 0 ) {
				gutendocs_fail_bootstrap(
					'import',
					sprintf( 'Configured site logo "%s" could not be resolved as a local image attachment.', $logo_rel ),
					'Ensure "logo" in gutendocs.json points to a valid local image under your docs directory.',
					$logo_rel
				);
				return;
			}
			gutendocs_update_option_if_changed( 'site_logo', $logo_att_id );
		} elseif ( false !== get_option( 'site_logo', false ) ) {
			delete_option( 'site_logo' );
		}

		if ( 'edit' === gutendocs_bridge_mode() ) {
			gutendocs_init_default_admin_per_page( $admin_id );
			gutendocs_init_default_editor_preferences( $admin_id );
		}

		$rewrite_sig = hash(
			'sha256',
			gutendocs_json_encode(
				array(
					'permalink'    => $desired_permalink,
					'theme'        => $target_theme,
					'plugins'      => $activated_plugins,
					'contentTypes' => $config['contentTypes'] ?? array(),
				)
			)
		);
		if ( $permalink_changed || empty( get_option( 'rewrite_rules' ) ) || get_option( 'gutendocs_rewrite_sig' ) !== $rewrite_sig ) {
			$wp_rewrite->flush_rules( false );
			update_option( 'gutendocs_rewrite_sig', $rewrite_sig, false );
		}

		$tx_commit = true;
		gutendocs_bootstrap_end_sqlite_tx( $tx_state, true );
		$tx_state['active'] = false;
		gutendocs_reset_active_doc_lookup();

		gutendocs_write_bootstrap_status(
			array(
				'ok'               => true,
				'protocolVersion'  => 1,
				'wordpressVersion' => get_bloginfo( 'version' ),
				'theme'            => get_stylesheet(),
				'template'         => get_template(),
				'activatedPlugins' => $activated_plugins,
				'importedCount'    => count( $key_to_id ),
				'homePostId'       => $home_post_id > 0 ? $home_post_id : ( ! empty( $key_to_id ) ? (int) reset( $key_to_id ) : (int) get_option( 'page_on_front', 0 ) ),
				'keyToPostId'      => $key_to_id,
			)
		);
	} finally {
		if ( ! empty( $tx_state['active'] ) || ! empty( $tx_state['raw_pdo'] ) ) {
			gutendocs_bootstrap_end_sqlite_tx( $tx_state, $tx_commit );
		}
		if ( function_exists( 'wp_defer_comment_counting' ) ) {
			wp_defer_comment_counting( false );
		}
		if ( function_exists( 'wp_defer_term_counting' ) ) {
			wp_defer_term_counting( false );
		}
		if ( $revisions_removed && function_exists( 'add_action' ) ) {
			add_action( 'post_updated', 'wp_save_post_revision', 10, 1 );
		}
		kses_init_filters();
		wp_set_current_user( $prev_uid );
		$GLOBALS['gutendocs_importing'] = false;
	}
}
