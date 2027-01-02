<?php
defined( 'ABSPATH' ) || exit;
?>
<div <?php echo get_block_wrapper_attributes( array( 'class' => 'gd-install' ) ); ?>>
	<p class="gd-install__prompt">Install Gutendocs in one line:</p>
	<button type="button" class="gd-install__command" aria-label="Copy npm install command">
		<code>npm install -g @presswow/gutendocs</code>
		<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="13" height="13" rx="2"/><path d="M15 5V4q0-1-2-1H5Q3 3 3 5v8q0 2 2 2"/></svg>
	</button>
	<small class="gd-install__note">Requires Node.js ≥24.18.0 and npm ≥11.16.0.</small>
	<div class="gd-install__status" role="status" aria-live="polite"></div>
</div>
