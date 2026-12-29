<?php
defined( 'ABSPATH' ) || exit;
?>
<div <?php echo get_block_wrapper_attributes( array( 'class' => 'gd-install' ) ); ?>>
	<div class="gd-install__platforms" role="group" aria-label="Operating system">
		<button type="button" aria-pressed="true" data-gd-os="macOS">macOS</button>
		<button type="button" aria-pressed="false" data-gd-os="Windows">Windows</button>
		<button type="button" aria-pressed="false" data-gd-os="Linux">Linux</button>
	</div>
	<button type="button" class="gd-install__command" aria-label="Copy install command for macOS">
		<code>curl -fsSL https://gutendocs.com/<wbr>install.sh | bash</code>
		<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="13" height="13" rx="2"/><path d="M15 5V4q0-1-2-1H5Q3 3 3 5v8q0 2 2 2"/></svg>
	</button>
	<small class="gd-install__note">Requires Node.js ≥24.18.0 and npm ≥11.16.0 - that's all.</small>
	<div class="gd-install__status" role="status" aria-live="polite"></div>
</div>
