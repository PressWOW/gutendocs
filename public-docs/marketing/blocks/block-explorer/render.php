<?php
defined( 'ABSPATH' ) || exit;

$icons   = marketing_stroke_icons();
$choices = array(
	'Callout'               => 'callout',
	'Tabs'                  => 'tabs',
	'Steps'                 => 'steps',
	'Code'                  => 'code',
	'Tooltip'               => 'tooltip',
	'Columns'               => 'columns',
	'Cards'                 => 'cards',
	'Custom block'          => 'custom-block',
	'WordPress core blocks' => 'core-blocks',
);
?>
<div <?php echo get_block_wrapper_attributes( array( 'class' => 'gd-explorer-studio gd-frame' ) ); ?>>
	<div class="gd-explorer__choices" role="group" aria-label="Explore a block">
		<?php
		$i = 0;
		foreach ( $choices as $label => $slug ) :
			printf(
				'<button type="button" aria-pressed="%s" data-gd-example="%s"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="%s"/></svg>%s</button>',
				0 === $i++ ? 'true' : 'false',
				esc_attr( $label ),
				esc_attr( $icons[ $slug ] ),
				esc_html( $label )
			);
		endforeach;
		?>
	</div>
	<div class="gd-explorer__split">
		<div class="gd-explorer__raw">
			<div class="gd-pane-label">Markdown (.md)</div>
			<pre class="gd-explorer__syntax"><b>:::tip</b><i>[Start here]</i>
This page takes about five minutes.
<b>:::</b></pre>
		</div>
		<div class="gd-explorer__paper">
			<div class="gd-pane-label">In Gutenberg &amp; on your site</div>
			<div class="gd-explorer__render"><div class="gd-explorer__callout" role="note"><strong>Start here</strong>This page takes about five minutes.</div></div>
		</div>
	</div>
	<p class="gd-explorer__core" hidden>Every standard WordPress core block works out of the box and saves cleanly inside your <code>.md</code> file alongside Gutendocs directives.</p>
	<a class="gd-explorer__custom" hidden href="https://docs.gutendocs.com/guides/custom-blocks-and-plugins/">Create a custom block</a>
</div>
