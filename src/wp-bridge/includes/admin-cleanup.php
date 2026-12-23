<?php
/**
 * Gutendocs Bridge - wp-admin Decluttering and Session Ephemerality Notice
 *
 * License: GPL-2.0-or-later
 *
 * Removes core CMS clutter (Comments, irrelevant Settings, Tools, Users, update prompts,
 * unused dashboard widgets) on late admin_menu and admin_bar_menu hooks while preserving
 * Pages, Posts, configured postTypes, Media, Appearance/Site Editor, and all third-party
 * plugin menus (both top-level and nested submenus under otherwise-hidden parents).
 */

defined( 'ABSPATH' ) || exit;

/**
 * Return known core submenu slugs for core parents that Gutendocs hides when no plugin children exist.
 *
 * @return array<string, array<int, string>>
 */
function gutendocs_hidden_core_parents(): array {
	return array(
		'edit-comments.php'   => array(
			'edit-comments.php',
		),
		'tools.php'           => array(
			'tools.php',
			'import.php',
			'export.php',
			'site-health.php',
			'export-personal-data.php',
			'erase-personal-data.php',
			'theme-editor.php',
			'plugin-editor.php',
		),
		'users.php'           => array(
			'users.php',
			'user-new.php',
			'profile.php',
		),
		'options-general.php' => array(
			'options-general.php',
			'options-writing.php',
			'options-reading.php',
			'options-discussion.php',
			'options-media.php',
			'options-permalink.php',
			'options-privacy.php',
		),
	);
}

/**
 * Register all edit-mode wp-admin decluttering hooks.
 */
function gutendocs_register_admin_cleanup_hooks(): void {
	// Late priority so every plugin has already registered its top-level and nested menus.
	add_action( 'admin_menu', 'gutendocs_cleanup_admin_menu', 999 );
	add_action( 'admin_bar_menu', 'gutendocs_cleanup_admin_bar', 999 );
	add_action( 'wp_dashboard_setup', 'gutendocs_cleanup_dashboard_widgets', 999 );
	add_action( 'admin_init', 'gutendocs_suppress_update_prompts', 999 );
	add_action( 'admin_notices', 'gutendocs_render_ephemeral_session_notice', 5 );
	add_action( 'admin_notices', 'gutendocs_render_classic_sync_notice', 6 );

	// Suppress core/plugin/theme update checks & nags in ephemeral local sessions.
	add_filter( 'pre_site_transient_update_core', 'gutendocs_empty_update_transient' );
	add_filter( 'pre_site_transient_update_plugins', 'gutendocs_empty_update_transient' );
	add_filter( 'pre_site_transient_update_themes', 'gutendocs_empty_update_transient' );
}

/**
 * Return an empty update object so WordPress never displays update nags or phones home.
 */
function gutendocs_empty_update_transient(): object {
	return (object) array(
		'last_checked'    => time(),
		'version_checked' => get_bloginfo( 'version' ),
		'updates'         => array(),
		'response'        => array(),
	);
}

/**
 * Remove core update nags from admin notices and footer.
 */
function gutendocs_suppress_update_prompts(): void {
	remove_action( 'admin_notices', 'update_nag', 3 );
	remove_action( 'network_admin_notices', 'update_nag', 3 );
	remove_action( 'admin_notices', 'maintenance_nag', 10 );
	remove_filter( 'update_footer', 'core_update_footer' );
}

/**
 * Remove clutter from wp-admin sidebar while preserving all third-party plugin entries
 * (including plugin submenus attached under core parents like Settings or Tools).
 */
function gutendocs_cleanup_admin_menu(): void {
	global $submenu;

	// Remove Dashboard -> Updates submenu.
	remove_submenu_page( 'index.php', 'update-core.php' );

	$hidden_parents = gutendocs_hidden_core_parents();

	foreach ( $hidden_parents as $parent_slug => $core_children ) {
		$children        = isset( $submenu[ $parent_slug ] ) && is_array( $submenu[ $parent_slug ] )
			? $submenu[ $parent_slug ]
			: array();
		$plugin_children = array();

		foreach ( $children as $item ) {
			$child_slug = isset( $item[2] ) ? (string) $item[2] : '';
			if ( '' !== $child_slug && ! in_array( $child_slug, $core_children, true ) ) {
				$plugin_children[] = $item;
			}
		}

		if ( empty( $plugin_children ) ) {
			// No plugin children under this parent: remove the entire parent menu cleanly.
			remove_menu_page( $parent_slug );
			continue;
		}

		// Retain the parent menu with a usable plugin landing page; remove only core clutter children.
		foreach ( $core_children as $core_child_slug ) {
			remove_submenu_page( $parent_slug, $core_child_slug );
		}

		// Reindex surviving plugin submenu items so WordPress core routes parent clicks to the first plugin page.
		if ( isset( $submenu[ $parent_slug ] ) && is_array( $submenu[ $parent_slug ] ) ) {
			$submenu[ $parent_slug ] = array_values( $submenu[ $parent_slug ] );
		}
	}
}

/**
 * Remove core clutter from the admin bar while keeping site links and content creation.
 *
 * @param WP_Admin_Bar $wp_admin_bar Admin bar instance.
 */
function gutendocs_cleanup_admin_bar( WP_Admin_Bar $wp_admin_bar ): void {
	$remove_nodes = array(
		'wp-logo',
		'about',
		'wporg',
		'documentation',
		'learn',
		'support-forums',
		'feedback',
		'comments',
		'updates',
		'new-user',
		'customize',
	);
	foreach ( $remove_nodes as $node_id ) {
		$wp_admin_bar->remove_node( $node_id );
	}
}

/**
 * Remove unused core dashboard widgets and welcome panel.
 */
function gutendocs_cleanup_dashboard_widgets(): void {
	remove_action( 'welcome_panel', 'wp_welcome_panel' );
	remove_meta_box( 'dashboard_quick_press', 'dashboard', 'side' );
	remove_meta_box( 'dashboard_primary', 'dashboard', 'side' );
	remove_meta_box( 'dashboard_secondary', 'dashboard', 'side' );
	remove_meta_box( 'dashboard_activity', 'dashboard', 'normal' );
	remove_meta_box( 'dashboard_right_now', 'dashboard', 'normal' );
	remove_meta_box( 'dashboard_site_health', 'dashboard', 'normal' );
	remove_meta_box( 'dashboard_incoming_links', 'dashboard', 'normal' );
}

/**
 * Display a concise notice explaining that database-only site or plugin settings expire with the session.
 */
function gutendocs_render_ephemeral_session_notice(): void {
	if ( ! current_user_can( 'edit_posts' ) ) {
		return;
	}
	$screen = function_exists( 'get_current_screen' ) ? get_current_screen() : null;
	// Do not clutter the full-screen block editor canvas; show on wp-admin management/settings screens.
	if ( $screen && method_exists( $screen, 'is_block_editor' ) && $screen->is_block_editor() ) {
		return;
	}
	echo '<div class="notice notice-info gutendocs-ephemeral-notice"><p>';
	echo esc_html__(
		'Gutendocs session: Markdown and repository files save directly to disk. Database-only site or plugin settings expire when this edit session ends.',
		'gutendocs'
	);
	echo '</p></div>';
}

/**
 * Display any classic-action write-through error stored in a short-lived transient.
 */
function gutendocs_render_classic_sync_notice(): void {
	if ( ! current_user_can( 'edit_posts' ) ) {
		return;
	}
	$user_id = get_current_user_id();
	$key     = 'gutendocs_sync_error_' . $user_id;
	$message = get_transient( $key );
	if ( is_string( $message ) && '' !== $message ) {
		delete_transient( $key );
		echo '<div class="notice notice-error gutendocs-sync-error"><p>';
		echo esc_html( $message );
		echo '</p></div>';
	}
}
