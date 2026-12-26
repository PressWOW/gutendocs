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

function gutendocs_stable_json_value( $value ) {
	if ( ! is_array( $value ) ) {
		return $value;
	}
	if ( array_is_list( $value ) ) {
		return array_map( 'gutendocs_stable_json_value', $value );
	}
	ksort( $value, SORT_STRING );
	$sorted = array();
	foreach ( $value as $k => $v ) {
		$sorted[ $k ] = gutendocs_stable_json_value( $v );
	}
	return $sorted;
}

function gutendocs_filter_tabs_block_data( array $parsed_block ): array {
	if ( 'gutendocs/tabs' !== ( $parsed_block['blockName'] ?? '' ) ) {
		return $parsed_block;
	}
	if ( '' !== trim( (string) ( $parsed_block['innerHTML'] ?? '' ) ) ) {
		return $parsed_block;
	}

	static $group_counter = 0;
	$group                = $group_counter++;
	$tabs_meta            = array();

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

function gutendocs_render_bundled_block( string $block_name, array $attrs, string $content, $block ): string {
	if ( gutendocs_block_has_saved_wrapper( $block ) ) {
		return $content;
	}

	switch ( $block_name ) {
		case 'gutendocs/callout':
			$tone  = isset( $attrs['tone'] ) && is_string( $attrs['tone'] ) && '' !== $attrs['tone'] ? $attrs['tone'] : 'note';
			$title = isset( $attrs['title'] ) && is_string( $attrs['title'] ) && '' !== $attrs['title']
				? $attrs['title']
				: strtoupper( substr( $tone, 0, 1 ) ) . substr( $tone, 1 );
			return '<div class="wp-block-gutendocs-callout" role="note" data-tone="' . gutendocs_escape_attr( $tone ) . '">'
				. '<strong>' . gutendocs_escape_text( $title ) . '</strong>'
				. $content
				. '</div>';

		case 'gutendocs/cards':
			return '<div class="wp-block-gutendocs-cards">' . $content . '</div>';

		case 'gutendocs/steps':
			return '<div class="wp-block-gutendocs-steps">' . $content . '</div>';

		case 'gutendocs/card':
			return '<article class="wp-block-gutendocs-card">'
				. '<strong>' . gutendocs_render_card_title( $attrs ) . '</strong>'
				. $content
				. '</article>';

		case 'gutendocs/since':
			$version = isset( $attrs['version'] ) && is_string( $attrs['version'] ) ? $attrs['version'] : '';
			return '<span class="wp-block-gutendocs-since"><span>' . gutendocs_escape_text( $version ) . '</span></span>' . $content;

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
					'<div class="wp-block-gutendocs-code gd-code" data-gd-code' . $lang_attr . '>',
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
				return '<div class="wp-block-gutendocs-tab gd-tabs__panel">' . $content . '</div>';
			}
			$id          = $meta['group'] . '-' . $meta['index'];
			$key         = (string) ( $meta['key'] ?? '' );
			$label       = (string) ( $meta['label'] ?? '' );
			$key_attr    = '' !== $key ? ' data-gd-tab-key="' . gutendocs_escape_attr( $key ) . '"' : '';
			$data_attrs  = 'data-gd-tab-label="' . gutendocs_escape_attr( $label ) . '"' . $key_attr;
			$hidden_attr = ( (int) $meta['index'] ) > 0 ? ' hidden' : '';
			return '<div class="wp-block-gutendocs-tab gd-tabs__panel" role="tabpanel" id="gd-panel-' . gutendocs_escape_attr( $id ) . '" aria-labelledby="gd-tab-' . gutendocs_escape_attr( $id ) . '" tabindex="0" ' . $data_attrs . $hidden_attr . '>' . $content . '</div>';

		case 'gutendocs/tabs':
			$meta    = ( is_object( $block ) && isset( $block->parsed_block['gutendocsTabsMeta'] ) && is_array( $block->parsed_block['gutendocsTabsMeta'] ) )
				? $block->parsed_block['gutendocsTabsMeta']
				: null;
			$tabs    = is_array( $meta['tabs'] ?? null ) ? $meta['tabs'] : array();
			$buttons = array();
			foreach ( $tabs as $tab ) {
				$id         = $tab['group'] . '-' . $tab['index'];
				$key        = (string) ( $tab['key'] ?? '' );
				$label      = (string) ( $tab['label'] ?? '' );
				$key_attr   = '' !== $key ? ' data-gd-tab-key="' . gutendocs_escape_attr( $key ) . '"' : '';
				$data_attrs = 'data-gd-tab-label="' . gutendocs_escape_attr( $label ) . '"' . $key_attr;
				$selected   = 0 === (int) $tab['index'] ? 'true' : 'false';
				$tabindex   = 0 === (int) $tab['index'] ? '0' : '-1';
				$buttons[]  = '<button type="button" class="gd-tabs__tab" role="tab" id="gd-tab-' . gutendocs_escape_attr( $id ) . '" aria-selected="' . $selected . '" aria-controls="gd-panel-' . gutendocs_escape_attr( $id ) . '" tabindex="' . $tabindex . '" ' . $data_attrs . '>' . gutendocs_escape_text( $label ) . '</button>';
			}
			$list = ! empty( $buttons )
				? '<div class="gd-tabs__list" role="tablist" aria-label="Tabs">' . implode( '', $buttons ) . '</div>'
				: '';
			return '<div class="wp-block-gutendocs-tabs gd-tabs" data-gd-tabs>' . $list . $content . '</div>';
	}

	return $content;
}

function gutendocs_render_local_plan_block( array $plan, array $attrs, string $content, $block ): string {
	if ( gutendocs_block_has_saved_wrapper( $block ) ) {
		return $content;
	}

	$allowed_tags      = array( 'div', 'aside', 'section', 'article', 'blockquote' );
	$allowed_text_tags = array( 'strong', 'span', 'em', 'small', 'p', 'h2', 'h3', 'h4', 'h5', 'h6' );
	$tag               = isset( $plan['tag'] ) && is_string( $plan['tag'] ) && in_array( $plan['tag'], $allowed_tags, true )
		? $plan['tag']
		: 'div';
	$class_attr        = isset( $plan['classAttr'] ) && is_string( $plan['classAttr'] ) ? $plan['classAttr'] : '';
	$open              = ' class="' . gutendocs_escape_attr( $class_attr ) . '"';
	$attr_schemas      = ( is_object( $block ) && isset( $block->block_type ) && is_object( $block->block_type ) && is_array( $block->block_type->attributes ?? null ) )
		? $block->block_type->attributes
		: array();

	$data_entries = isset( $plan['data'] ) && is_array( $plan['data'] ) ? $plan['data'] : array();
	foreach ( $data_entries as $entry ) {
		if ( ! is_array( $entry ) ) {
			continue;
		}
		$attr   = isset( $entry['attr'] ) && is_string( $entry['attr'] ) ? $entry['attr'] : '';
		$suffix = isset( $entry['suffix'] ) && is_string( $entry['suffix'] ) ? $entry['suffix'] : '';
		if ( '' === $attr || '' === $suffix || 1 !== preg_match( '/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/', $suffix ) ) {
			continue;
		}
		if ( array_key_exists( $attr, $attrs ) ) {
			$val = $attrs[ $attr ];
		} elseif ( isset( $attr_schemas[ $attr ] ) && is_array( $attr_schemas[ $attr ] ) && array_key_exists( 'default', $attr_schemas[ $attr ] ) ) {
			$val = $attr_schemas[ $attr ]['default'];
		} else {
			continue;
		}
		if ( is_string( $val ) ) {
			$raw_value = $val;
		} elseif ( is_array( $val ) && empty( $val ) && 'object' === ( $attr_schemas[ $attr ]['type'] ?? '' ) ) {
			$raw_value = '{}';
		} else {
			$encoded   = json_encode( gutendocs_stable_json_value( $val ), JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE );
			$raw_value = is_string( $encoded ) ? $encoded : '';
		}
		$open .= ' data-' . $suffix . '="' . gutendocs_escape_attr( $raw_value ) . '"';
	}

	$text_html = '';
	if ( isset( $plan['text'] ) && is_array( $plan['text'] ) ) {
		$text_tag  = isset( $plan['text']['tag'] ) && is_string( $plan['text']['tag'] ) ? $plan['text']['tag'] : '';
		$text_attr = isset( $plan['text']['attribute'] ) && is_string( $plan['text']['attribute'] ) ? $plan['text']['attribute'] : '';
		if ( in_array( $text_tag, $allowed_text_tags, true ) && '' !== $text_attr && array_key_exists( $text_attr, $attrs ) ) {
			$text_val = $attrs[ $text_attr ];
			if ( is_string( $text_val ) && '' !== $text_val ) {
				$text_html = '<' . $text_tag . '>' . gutendocs_escape_text( $text_val ) . '</' . $text_tag . '>';
			}
		}
	}

	return '<' . $tag . $open . '>' . $text_html . $content . '</' . $tag . '>';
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

function gutendocs_register_runtime_block_guards(): void {
	static $registered = false;
	if ( $registered || ! function_exists( 'add_filter' ) ) {
		return;
	}
	$registered = true;
	add_filter( 'render_block_data', 'gutendocs_filter_image_lightbox_block_data', 10, 1 );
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
		static $paragraph_filter_added = false;
		if ( ! $paragraph_filter_added ) {
			$paragraph_filter_added = true;
			add_filter( 'render_block_core/paragraph', 'gutendocs_enqueue_inline_since_styles', 10, 1 );
		}
	}

	$bundled_names = gutendocs_bundled_block_names();
	if ( $is_edit && function_exists( 'add_filter' ) ) {
		static $edit_filters_added = false;
		if ( ! $edit_filters_added ) {
			$edit_filters_added = true;
			add_filter( 'render_block_data', 'gutendocs_filter_tabs_block_data', 10, 1 );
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
		gutendocs_preregister_lightweight_block_scripts( $block_path, $blocks_dir, $block_name );

		if ( $is_edit && in_array( $block_name, $bundled_names, true ) ) {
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
		} elseif ( $is_edit && isset( $block['renderPlan'] ) && is_array( $block['renderPlan'] ) ) {
			$plan = $block['renderPlan'];
			register_block_type(
				$block_path,
				array(
					'render_callback' => static function ( $attrs, $content = '', $wp_block = null ) use ( $plan ): string {
						return gutendocs_render_local_plan_block(
							$plan,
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
	$config = gutendocs_bridge_config();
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

function gutendocs_json_encode( $value ): string {
	return (string) ( function_exists( 'wp_json_encode' ) ? wp_json_encode( $value ) : json_encode( $value ) );
}

function gutendocs_bootstrap_documents( array $config ): array {
	$path = gutendocs_ipc_dir() . '/bootstrap-documents.json';
	if ( is_file( $path ) && is_readable( $path ) ) {
		$decoded = json_decode( (string) file_get_contents( $path ), true );
		if ( is_array( $decoded ) ) {
			return $decoded;
		}
	}
	return (array) ( $config['documents'] ?? array() );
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
			. "'_gutendocs_deleted','_gutendocs_retired_reason','_gutendocs_key','_gutendocs_route',"
			. "'_gutendocs_base_hash','_gutendocs_metadata','footnotes','_gutendocs_overrides',"
			. "'_gutendocs_snapshot','_gutendocs_bootstrap_digest','_gutendocs_date_gmt',"
			. "'_gutendocs_custom_meta_keys','_gutendocs_custom_meta_types')"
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

			$snapshot  = gutendocs_extract_snapshot_from_doc( $doc );
			$meta_rows = array(
				array( '_gutendocs_snapshot', gutendocs_json_encode( $snapshot ) ),
				array( '_gutendocs_bootstrap_digest', (string) $item['digest'] ),
				array( '_gutendocs_date_gmt', $post_date_gmt ),
			);
			if ( ! empty( $doc['key'] ) ) {
				$meta_rows[] = array( '_gutendocs_key', (string) $doc['key'] );
			}
			if ( ! empty( $doc['route'] ) ) {
				$meta_rows[] = array( '_gutendocs_route', gutendocs_normalize_route( (string) $doc['route'] ) );
			}
			if ( ! empty( $doc['baseHash'] ) ) {
				$meta_rows[] = array( '_gutendocs_base_hash', (string) $doc['baseHash'] );
			}
			if ( is_array( $doc['metadata'] ?? null ) ) {
				$meta_rows[] = array( '_gutendocs_metadata', gutendocs_json_encode( $doc['metadata'] ) );
				if ( array_key_exists( 'footnotes', $doc['metadata'] ) && is_string( $doc['metadata']['footnotes'] ) ) {
					$meta_rows[] = array( 'footnotes', $doc['metadata']['footnotes'] );
				}
			}
			if ( ! empty( $snapshot['overrides'] ) ) {
				$meta_rows[] = array(
					'_gutendocs_overrides',
					function_exists( 'maybe_serialize' ) ? maybe_serialize( $snapshot['overrides'] ) : serialize( $snapshot['overrides'] ),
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

function gutendocs_bootstrap_doc_digest(
	array $doc,
	string $post_title,
	string $post_status,
	int $menu_order,
	int $post_parent,
	string $post_content,
	bool $is_build_mode,
	bool $publish_drafts
): string {
	return hash(
		'sha256',
		gutendocs_json_encode(
			array(
				'schema'        => 2,
				'key'           => (string) ( $doc['key'] ?? '' ),
				'wpType'        => (string) ( $doc['wpType'] ?? '' ),
				'postId'        => (int) ( $doc['postId'] ?? 0 ),
				'slug'          => (string) ( $doc['slug'] ?? '' ),
				'route'         => gutendocs_normalize_route( (string) ( $doc['route'] ?? '/' ) ),
				'postTitle'     => $post_title,
				'postStatus'    => $post_status,
				'menuOrder'     => $menu_order,
				'postParent'    => $post_parent,
				'postContent'   => $post_content,
				'baseHash'      => (string) ( $doc['baseHash'] ?? '' ),
				'dateGmt'       => isset( $doc['dateGmt'] ) && is_string( $doc['dateGmt'] ) ? $doc['dateGmt'] : null,
				'modifiedGmt'   => isset( $doc['modifiedGmt'] ) && is_string( $doc['modifiedGmt'] ) ? $doc['modifiedGmt'] : null,
				'metadata'      => is_array( $doc['metadata'] ?? null ) ? $doc['metadata'] : array(),
				'customMeta'    => is_array( $doc['customMeta'] ?? null ) ? $doc['customMeta'] : array(),
				'overrides'     => is_array( $doc['overrides'] ?? null ) ? $doc['overrides'] : array(),
				'inherited'     => is_array( $doc['inherited'] ?? null ) ? $doc['inherited'] : array(),
				'effective'     => is_array( $doc['effective'] ?? null ) ? $doc['effective'] : array(),
				'provenance'    => is_array( $doc['provenance'] ?? null ) ? $doc['provenance'] : array(),
				'featuredImage' => isset( $doc['featuredImage'] ) ? (string) $doc['featuredImage'] : '',
				'isBuildMode'   => $is_build_mode,
				'publishDrafts' => $publish_drafts,
			)
		)
	);
}

function gutendocs_bootstrap_post_matches_digest(
	WP_Post $existing,
	array $doc,
	string $digest,
	string $post_title,
	string $post_status,
	int $menu_order,
	int $post_parent,
	string $post_content
): bool {
	if ( ! function_exists( 'get_post_meta' ) ) {
		return false;
	}
	if (
		$existing->post_type !== (string) ( $doc['wpType'] ?? '' ) ||
		$existing->post_status !== $post_status ||
		$existing->post_name !== (string) ( $doc['slug'] ?? '' ) ||
		$existing->post_title !== $post_title ||
		(int) $existing->menu_order !== $menu_order ||
		(int) $existing->post_parent !== $post_parent ||
		(string) $existing->post_content !== $post_content
	) {
		return false;
	}
	if ( get_post_meta( $existing->ID, '_gutendocs_deleted', true ) ) {
		return false;
	}
	if ( (string) get_post_meta( $existing->ID, '_gutendocs_bootstrap_digest', true ) !== $digest ) {
		return false;
	}
	if ( 'future' === $post_status && function_exists( 'gutendocs_post_has_future_date' ) && ! gutendocs_post_has_future_date( $existing ) ) {
		return false;
	}
	$doc_date_gmt = function_exists( 'gutendocs_normalize_mysql_datetime' )
		? gutendocs_normalize_mysql_datetime( $doc['dateGmt'] ?? null )
		: null;
	if ( null !== $doc_date_gmt && (string) ( $existing->post_date_gmt ?? '' ) !== $doc_date_gmt ) {
		return false;
	}
	$doc_mod_gmt = function_exists( 'gutendocs_normalize_mysql_datetime' )
		? gutendocs_normalize_mysql_datetime( $doc['modifiedGmt'] ?? null )
		: null;
	if ( null !== $doc_mod_gmt && isset( $existing->post_modified_gmt ) && (string) $existing->post_modified_gmt !== $doc_mod_gmt ) {
		return false;
	}
	$featured = isset( $doc['featuredImage'] ) && is_string( $doc['featuredImage'] ) ? trim( $doc['featuredImage'] ) : '';
	if ( function_exists( 'get_post_thumbnail_id' ) ) {
		$thumb_id = (int) get_post_thumbnail_id( $existing->ID );
		if ( '' === $featured ) {
			if ( $thumb_id > 0 ) {
				return false;
			}
		} else {
			if ( $thumb_id <= 0 ) {
				return false;
			}
			$expected_rel = ltrim( str_replace( '\\', '/', $featured ), '/' );
			if ( (string) get_post_meta( $thumb_id, '_gutendocs_media_relpath', true ) !== $expected_rel ) {
				return false;
			}
		}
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
			if ( in_array( $plugin_file, $currently_active, true ) ) {
				$activated[] = $plugin_slug;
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
			$activated[] = $plugin_slug;
		}
		gutendocs_update_option_if_changed( 'gutendocs_activated_plugins', $activated );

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
		$activated_plugins = (array) get_option( 'gutendocs_activated_plugins', array() );
		$raw_pdo           = empty( $activated_plugins ) ? gutendocs_get_raw_sqlite_pdo() : null;
		$use_raw_pdo_batch = $raw_pdo instanceof \PDO && function_exists( 'gutendocs_extract_snapshot_from_doc' );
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
		if ( ! empty( $config['title'] ) ) {
			gutendocs_update_option_if_changed( 'blogname', (string) $config['title'] );
		}
		$tagline = isset( $config['tagline'] ) && is_string( $config['tagline'] ) ? $config['tagline'] : '';
		gutendocs_update_option_if_changed( 'blogdescription', $tagline );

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

		// Build expected ID/type set from canonical Node snapshot so deleted, unpublished, or
		// type-changed rows from earlier runs can NEVER resurrect from reused SQLite state.
		$documents      = gutendocs_bootstrap_documents( $config );
		$expected_by_id = array();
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
			$digest        = gutendocs_bootstrap_doc_digest(
				$doc,
				$post_title,
				$post_status,
				$menu_order,
				$post_parent,
				$post_content,
				$is_build_mode,
				$publish_drafts
			);

			$existing  = $existing_by_id[ $post_id ] ?? ( function_exists( 'get_post' ) ? get_post( $post_id ) : null );
			$unchanged = $existing instanceof WP_Post
				&& gutendocs_bootstrap_post_matches_digest(
					$existing,
					$doc,
					$digest,
					$post_title,
					$post_status,
					$menu_order,
					$post_parent,
					$post_content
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
					'digest'       => $digest,
				);
			}

			$key_to_id[ $key ]       = $post_id;
			$route_to_post[ $route ] = array( 'id' => $post_id, 'type' => $wp_type );
			if ( 'pages/index' === $key ) {
				$home_post_id = $post_id;
			}
		}

		if ( ! empty( $pending_writes ) ) {
			$did_raw_batch = $use_raw_pdo_batch
				&& gutendocs_bootstrap_raw_pdo_upsert_batch( $raw_pdo, $pending_writes, $admin_id, $future_date );

			if ( $did_raw_batch ) {
				// Apply featured image attachments only for documents that specify or clear one
				foreach ( $pending_writes as $item ) {
					$pid      = (int) $item['post_id'];
					$featured = is_string( $item['doc']['featuredImage'] ?? null ) && '' !== $item['doc']['featuredImage']
						? (string) $item['doc']['featuredImage']
						: null;
					$thumb_id = null !== $featured
						? gutendocs_ensure_featured_media_attachment( $featured, $pid )
						: 0;
					if ( $thumb_id > 0 ) {
						if ( (int) get_post_thumbnail_id( $pid ) !== $thumb_id ) {
							set_post_thumbnail( $pid, $thumb_id );
						}
					} elseif ( (int) get_post_thumbnail_id( $pid ) > 0 ) {
						delete_post_thumbnail( $pid );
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
					delete_post_meta( $post_id, '_gutendocs_deleted' );
					delete_post_meta( $post_id, '_gutendocs_retired_reason' );
					gutendocs_apply_document_metadata_projection( $post_id, $item['doc'] );
					update_post_meta( $post_id, '_gutendocs_bootstrap_digest', (string) $item['digest'] );
				}
			}
		}

		gutendocs_update_option_if_changed( 'gutendocs_route_map', $route_to_post, false );
		if ( $home_post_id > 0 ) {
			gutendocs_update_option_if_changed( 'show_on_front', 'page' );
			gutendocs_update_option_if_changed( 'page_on_front', $home_post_id );
			gutendocs_update_option_if_changed( 'gutendocs_home_post_id', $home_post_id );
		} elseif ( ! empty( $key_to_id ) ) {
			gutendocs_update_option_if_changed( 'gutendocs_home_post_id', (int) reset( $key_to_id ) );
		}

		$logo_rel = isset( $config['logo'] ) && is_string( $config['logo'] ) ? trim( $config['logo'] ) : '';
		if ( '' !== $logo_rel ) {
			$logo_att_id = function_exists( 'gutendocs_ensure_media_attachment' )
				? gutendocs_ensure_media_attachment( $logo_rel, 0 )
				: gutendocs_ensure_featured_media_attachment( $logo_rel, 0 );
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
