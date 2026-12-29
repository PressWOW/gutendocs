<?php
defined( 'ABSPATH' ) || exit;

$title   = is_string( $attributes['title'] ?? null ) && '' !== trim( $attributes['title'] ) ? trim( $attributes['title'] ) : 'Terminal';
$raw     = is_string( $attributes['content'] ?? null ) ? trim( $attributes['content'], "\r\n" ) : '';
$lines   = array_values( array_filter( preg_split( '/\r?\n/', $raw ) ?: array(), static fn( string $l ): bool => '' !== trim( $l ) ) );
$is_demo = 3 === count( $lines );
$label   = 'Terminal' === $title ? 'Copy quick-start commands' : 'Copy commands from ' . $title;
$spans   = array_map(
	static function ( string $line ) use ( $is_demo ): string {
		$chars = ( function_exists( 'mb_strlen' ) ? mb_strlen( $line, 'UTF-8' ) : strlen( $line ) ) + 2;
		return '<span' . ( $is_demo ? ' style="--chars:' . (int) $chars . '"' : '' ) . '>' . esc_html( $line ) . '</span>';
	},
	$lines
);
?>
<div <?php echo get_block_wrapper_attributes( array( 'class' => 'gd-terminal-session' . ( $is_demo ? ' has-scroll-typing' : '' ) ) ); ?>>
	<div class="gd-terminal-session__header">
		<span class="gd-terminal-session__title"><?php echo esc_html( $title ); ?></span>
		<span class="gd-terminal-session__status" role="status" aria-live="polite"></span>
		<button type="button" class="gd-terminal-session__copy" aria-label="<?php echo esc_attr( $label ); ?>">Copy</button>
	</div>
	<code class="gd-terminal-session__code"><?php echo implode( "\n", $spans ); ?></code>
</div>
