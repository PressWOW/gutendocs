<?php
defined( 'ABSPATH' ) || exit;

$icon      = is_string( $attributes['icon'] ?? null ) ? $attributes['icon'] : 'core-blocks';
$size      = is_string( $attributes['size'] ?? null ) ? $attributes['size'] : 'md';
$size      = in_array( $size, array( 'sm', 'md', 'lg', 'drawing', 'flow' ), true ) ? $size : 'md';
$raw_color = is_string( $attributes['color'] ?? null ) ? trim( $attributes['color'] ) : 'ice';
$tokens    = marketing_icon_colors();
$color_css = $tokens[ $raw_color ]
	?? ( 1 === preg_match( '/^#[0-9a-f]{3,8}$/i', $raw_color ) ? $raw_color : '#9adfff' );

$wrapper_attrs = get_block_wrapper_attributes(
	array(
		'class' => 'gd-icon is-size-' . $size,
		'style' => 'color:' . $color_css . ';',
	)
);
echo '<div ' . $wrapper_attrs . '>' . marketing_icon_svg( $icon ) . '</div>';
