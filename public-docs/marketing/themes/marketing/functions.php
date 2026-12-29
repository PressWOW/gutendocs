<?php
/**
 * Gutendocs Marketing Theme (Concept 3 v7)
 *
 * Self-contained block theme integrating styles, silk background canvas,
 * curated SVG icon registry, Group bento block styles, Separator accent style,
 * and the Core Grid fractional row-column extension.
 */

defined( 'ABSPATH' ) || exit;

function marketing_stroke_icons(): array {
	return array(
		'callout'      => 'M3 3h18v14H9l-6 4z M12 7v4m0 2v1',
		'tabs'         => 'M2 6h8l2 3h10v11H2z M13 5h8',
		'steps'        => 'M8 5h13M8 12h13M8 19h13M2 5h3M2 12h3M2 19h3',
		'code'         => 'M8 6l-6 6 6 6m8-12 6 6-6 6M14 3l-4 18',
		'tooltip'      => 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v2m0 2v6',
		'columns'      => 'M2 4h20v16H2zM12 4v16',
		'cards'        => 'M2 4h8v16H2zM14 4h8v16h-8zM4 9h4m8 0h4',
		'custom-block' => 'M12 2l10 5v10l-10 5-10-5V7zM2 7l10 5 10-5M12 12v10',
		'core-blocks'  => 'M2 2h8v8H2zM14 2h8v8h-8zM2 14h8v8H2zM14 14h8v8h-8z',
		'check'        => 'M3 4h18v16H3zM7 12l4 4 6-8',
		'share'        => 'M9 5H3v16h16v-6M12 12L21 3M13 3h8v8',
		'theme'        => 'M2 3h20v18H2zM2 9h20M10 9v12',
		'preview'      => 'M1 12Q12-5 23 12Q12 29 1 12zM16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
	);
}

function marketing_icon_colors(): array {
	return array( 'ice' => '#9adfff', 'copper' => '#ffc397', 'mint' => '#acdfcc', 'text' => '#eff6fc', 'muted' => '#adbbc9' );
}

function marketing_icon_svg( string $icon ): string {
	$sheets  = '<path d="M0 0h168v112H0zM0 23h168M12 12h6m5 0h6"/>';
	$writing = '<path d="M18 44h75M18 61h130M18 74h100M18 87h115"/>';
	$panes   = '<path d="M16 40h53v55H16zM82 42h69M82 55h54M82 68h64M82 81h41"/>';

	if ( 'spotlight-editors' === $icon ) {
		return '<svg class="gd-icon-drawing" viewBox="0 0 450 180" aria-hidden="true">'
			. '<g><g transform="translate(12 36)">' . $sheets . $writing . '</g>'
			. '<g transform="translate(270 36)">' . $sheets . $panes . '</g></g>'
			. '<path d="M199 80h52l-9-9m9 34h-52l9 9"/></svg>';
	}
	if ( 'spotlight-search' === $icon ) {
		return '<svg class="gd-icon-drawing" viewBox="0 0 450 180" aria-hidden="true">'
			. '<g transform="translate(68 34)">' . $sheets . $writing . '</g>'
			. '<path d="M280 34h78v112h-78zM290 70h58m-58 13h45m-45 13h58m-58 13h32"/>'
			. '<g><circle cx="227" cy="84" r="55" fill="#281f1b"/>'
			. '<path d="M188 67h70m-70 17h50m-50 17h65m13 22 40 39"/></g></svg>';
	}
	if ( 'flow-arrow' === $icon ) {
		return '<svg class="gd-icon-flow" viewBox="0 0 32 66" aria-hidden="true"><path d="M16 1v61m-10-10 10 10 10-10"/></svg>';
	}
	$icons = marketing_stroke_icons();
	return '<svg class="gd-icon-stroke" viewBox="0 0 24 24" aria-hidden="true"><path d="' . esc_attr( $icons[ $icon ] ?? $icons['core-blocks'] ) . '"/></svg>';
}

function marketing_setup(): void {
	foreach ( array( 'wp-block-styles', 'responsive-embeds', 'editor-styles' ) as $feature ) {
		add_theme_support( $feature );
	}
	add_editor_style( 'style.css' );
}
add_action( 'after_setup_theme', 'marketing_setup' );

function marketing_register_block_styles(): void {
	$styles = array(
		array( 'core/group', 'bento-tile', __( 'Bento Tile', 'gutendocs-marketing' ) ),
		array( 'core/group', 'bento-spotlight-cool', __( 'Cool Spotlight', 'gutendocs-marketing' ) ),
		array( 'core/group', 'bento-spotlight-warm', __( 'Warm Spotlight', 'gutendocs-marketing' ) ),
		array( 'core/separator', 'accent', __( 'Accent Gradient', 'gutendocs-marketing' ) ),
	);
	foreach ( $styles as [$block, $name, $label] ) {
		register_block_style( $block, array( 'name' => $name, 'label' => $label ) );
	}
}
add_action( 'init', 'marketing_register_block_styles' );

function marketing_register_grid_attribute( array $args, string $block_type ): array {
	if ( 'core/group' === $block_type ) {
		$args['attributes']               = is_array( $args['attributes'] ?? null ) ? $args['attributes'] : array();
		$args['attributes']['rowColumns'] = array( 'type' => 'string', 'default' => '' );
	}
	return $args;
}
add_filter( 'register_block_type_args', 'marketing_register_grid_attribute', 10, 2 );

function marketing_parse_row_columns( string $spec ): array {
	$rows = array();
	foreach ( explode( ',', $spec ) as $raw_row ) {
		$raw_row = trim( $raw_row );
		if ( '' === $raw_row ) {
			continue;
		}
		$row = array();
		foreach ( preg_split( '/\s+/', $raw_row ) ?: array() as $token ) {
			if ( 1 !== preg_match( '/^[1-9][0-9]*$/', $token ) || (int) $token > 12 ) {
				return array();
			}
			$row[] = (int) $token;
		}
		if ( $row ) {
			$rows[] = $row;
		}
	}
	return $rows;
}

function marketing_lcm( int $a, int $b ): int {
	if ( $a <= 0 || $b <= 0 ) {
		return 1;
	}
	for ( $x = $a, $y = $b; 0 !== $y; ) {
		[$x, $y] = array( $y, $x % $y );
	}
	return (int) ( ( $a / ( $x ?: 1 ) ) * $b );
}

function marketing_build_grid_css( string $class_name, array $rows ): string {
	$row_sums = array_map( 'array_sum', $rows );
	$tracks   = 1;
	foreach ( $row_sums as $sum ) {
		$tracks = marketing_lcm( $tracks, $sum );
		if ( $tracks > 60 ) {
			return '';
		}
	}

	$desktop_spans = array();
	$tablet_full   = array();
	foreach ( $rows as $idx => $row ) {
		$sum = $row_sums[ $idx ];
		foreach ( $row as $weight ) {
			$desktop_spans[] = (int) ( $weight * ( $tracks / $sum ) );
			$tablet_full[]   = ( $weight * 2 ) > $sum;
		}
	}
	$total = count( $desktop_spans );
	if ( 0 === $total ) {
		return '';
	}

	$tablet_spans = array_fill( 0, $total, 1 );
	$run_start    = null;
	for ( $i = 0; $i <= $total; $i++ ) {
		if ( $i < $total && ! $tablet_full[ $i ] ) {
			$run_start ??= $i;
			continue;
		}
		if ( null !== $run_start && 1 === ( ( $i - $run_start ) % 2 ) ) {
			$tablet_spans[ $i - 1 ] = 2;
		}
		$run_start = null;
		if ( $i < $total ) {
			$tablet_spans[ $i ] = 2;
		}
	}

	$sel        = '.wp-block-group.gd-bento-grid.' . $class_name;
	$emit_rules = static function ( int $cols, array $spans ) use ( $sel, $total ): string {
		$out = sprintf( '%s{grid-template-columns:repeat(%d,minmax(0,1fr));}', $sel, $cols );
		foreach ( $spans as $index => $span ) {
			$out .= sprintf( '%s>:nth-child(%dn+%d){grid-column:span %d;}', $sel, $total, $index + 1, $span );
		}
		return $out;
	};

	return sprintf(
		'%s{display:grid;grid-template-columns:minmax(0,1fr);}%s>:nth-child(n){grid-column:auto/span 1;}@media(min-width:761px) and (max-width:960px){%s}@media(min-width:961px){%s}',
		$sel,
		$sel,
		$emit_rules( 2, $tablet_spans ),
		$emit_rules( $tracks, $desktop_spans )
	);
}

function marketing_collect_grid_css( ?string $hash = null, ?string $css = null ): array {
	static $rules = array();
	if ( null !== $hash && null !== $css && '' !== $css && ! isset( $rules[ $hash ] ) ) {
		$rules[ $hash ] = $css;
		if ( did_action( 'wp_enqueue_scripts' ) && wp_style_is( 'marketing-style', 'registered' ) ) {
			wp_add_inline_style( 'marketing-style', $css );
		}
	}
	return $rules;
}

function marketing_render_core_grid( string $block_content, array $block ): string {
	$attrs = $block['attrs'] ?? array();
	$spec  = is_string( $attrs['rowColumns'] ?? null ) ? trim( $attrs['rowColumns'] ) : '';
	if ( 'grid' !== ( $attrs['layout']['type'] ?? '' ) || '' === $spec ) {
		return $block_content;
	}
	$rows = marketing_parse_row_columns( $spec );
	if ( ! $rows ) {
		return $block_content;
	}

	$hash       = substr( md5( implode( ',', array_map( static fn( array $r ): string => implode( ' ', $r ), $rows ) ) ), 0, 8 );
	$class_name = 'gd-bento-grid-' . $hash;
	$css        = marketing_build_grid_css( $class_name, $rows );
	if ( '' === $css ) {
		return $block_content;
	}
	marketing_collect_grid_css( $hash, $css );

	if ( class_exists( 'WP_HTML_Tag_Processor' ) ) {
		$tags = new WP_HTML_Tag_Processor( $block_content );
		if ( $tags->next_tag() ) {
			$tags->add_class( 'gd-bento-grid' );
			$tags->add_class( $class_name );
			return $tags->get_updated_html();
		}
	}
	return $block_content;
}
add_filter( 'render_block_core/group', 'marketing_render_core_grid', 10, 2 );

function marketing_enqueue_assets(): void {
	$ver = wp_get_theme()->get( 'Version' ) ?: '1.0.0';
	wp_enqueue_style( 'marketing-style', get_stylesheet_uri(), array(), $ver );
	foreach ( marketing_collect_grid_css() as $css ) {
		wp_add_inline_style( 'marketing-style', $css );
	}
	wp_enqueue_script( 'marketing-silk', get_theme_file_uri( 'assets/silk.js' ), array(), $ver, array( 'in_footer' => true, 'strategy' => 'defer' ) );
}
add_action( 'wp_enqueue_scripts', 'marketing_enqueue_assets', 20 );

function marketing_enqueue_editor_assets(): void {
	$ver = wp_get_theme()->get( 'Version' ) ?: '1.0.0';
	wp_enqueue_script(
		'marketing-editor-grid',
		get_theme_file_uri( 'assets/editor-grid.js' ),
		array( 'wp-blocks', 'wp-compose', 'wp-element', 'wp-block-editor', 'wp-components', 'wp-hooks' ),
		$ver,
		true
	);
	$icon_data = array(
		'paths'   => marketing_stroke_icons(),
		'colors'  => marketing_icon_colors(),
		'special' => array(
			'spotlight-editors' => marketing_icon_svg( 'spotlight-editors' ),
			'spotlight-search'  => marketing_icon_svg( 'spotlight-search' ),
			'flow-arrow'        => marketing_icon_svg( 'flow-arrow' ),
		),
	);
	wp_add_inline_script( 'wp-blocks', 'window.marketingIconData=' . wp_json_encode( $icon_data ) . ';', 'after' );
}
add_action( 'enqueue_block_editor_assets', 'marketing_enqueue_editor_assets' );

add_action( 'wp_head', static function (): void {
	printf( '<link rel="icon" type="image/svg+xml" href="%s">' . "\n", esc_url( get_theme_file_uri( 'assets/favicon.svg' ) ) );
}, 5 );

add_action( 'wp_body_open', static function (): void {
	if ( ! is_admin() ) {
		echo '<canvas class="gd-silk" aria-hidden="true"></canvas>' . "\n";
	}
}, 1 );
