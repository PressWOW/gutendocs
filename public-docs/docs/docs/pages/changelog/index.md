---
# docs-goal: List user-visible changes by release.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: Changelog
order: 65
parent: help/index
seo:
  description: User-visible changes to editing, checking, previewing, building, and customizing sites with Gutendocs.
feed: false
---

## Unreleased

These changes are available from the [source repository](https://github.com/PressWOW/gutendocs). See [Getting started](../getting-started/index.md) to install.

### Added

- Built-in Gutendocs blocks (`callout`, `tabs`, `tab`, `code`, `steps`, `cards`, `card`, and `since`) now support custom CSS classes and WordPress block styles (`is-style-*`), preserving `className` across Gutenberg saves, Markdown round-trips, local previews, and static builds.
- Install the coding agent skill once for your user account with `gutendocs skill install --global` (`~/.agents/skills/gutendocs/`), keeping custom files you add there on updates. See [Agent skill](../agent-skill/index.md).
- Scaffold a custom block with `gutendocs scaffold block <slug>` (`paths.blocks/<slug>/`) and a classic or block theme with `gutendocs scaffold theme <slug> --type=classic|block` (`paths.themes/<slug>/`), without modifying `gutendocs.json`. See [Create a custom block](../customize/create-a-custom-block.md) and [CLI reference](../getting-started/cli-reference.md).
- Write WordPress layout blocks in Markdown: `:::group`, `::::columns` with `:::column`, and `::button [Label](url)` standalone or inside `:::buttons`. Styled or custom-width blocks keep their block markup on save. See [Group](../blocks/group.md), [Columns](../blocks/columns.md), and [Buttons](../blocks/buttons.md).
- Set `date` in frontmatter to control WordPress publish dates, and sync custom frontmatter keys bidirectionally with WordPress post meta for plugins. File modification times populate WordPress last-modified dates during editing and builds.
- Insert public inline tooltips (`:tooltip[Plain text]` or **Tooltip** in Gutenberg) and internal review comments (`:comment[Note]marked text:comment[]` or **Comment** in Gutenberg, visible in local preview and stripped from `gutendocs build` output).
- Use [callouts, tabs, enhanced code blocks, steps, cards, and version badges](../blocks/index.md) in Markdown and Gutenberg, plus standard WordPress `block.json` custom blocks with `render.php` or static `save()`.
- Select stock WordPress themes (such as `"twentytwentyfive"`) or project block, classic PHP, hybrid, and child themes via `"theme"` in `gutendocs.json`, and run project WordPress plugins during editing and builds.
- Configure `siteUrl`, SEO metadata, featured images, social cards, `aliases` redirects, `sitemap.xml`, `robots.txt`, and RSS feeds without an SEO plugin.
- Run `gutendocs check` offline to catch broken links, anchors, and missing assets, and `gutendocs build` to export searchable static HTML to `dist/`, `paths.output`, or `--output <folder>`.

### Changed

- Rebuilt the documentation and marketing site around visible results, step-by-step Gutenberg and Markdown tasks, current block screenshots, and direct conflict and theme paths.
- Installing and updating Gutendocs no longer requires Git: both the website installer and direct npm install fetch the public archive with `--allow-remote=root`, requiring only Node.js and npm. See [CLI reference](../getting-started/cli-reference.md#install-update-and-uninstall).
- `gutendocs init`, `gutendocs edit`, and `gutendocs preview` no longer copy the agent skill into project folders. Existing project-local `.agents/skills/gutendocs/` folders stay untouched and take precedence for that project.
- `gutendocs edit` (opening the list of pages) and `gutendocs preview` (opening `/`) share one local WordPress site and disposable project database (`.gutendocs/wordpress/db/site.sqlite`) backed by a shared user-level WordPress cache (`~/.cache/gutendocs/wordpress/`).
- `gutendocs build` is the single static export command, running `check` once and supporting project or external dedicated output folders while protecting source directories and unrelated files.
- Saving or creating pages omits default frontmatter values (`status: publish`, `order: 0`, folder-inferred `parent`, and filename-matching `title` on create) while keeping untouched Markdown and YAML bytes unchanged.

### Removed

- Removed `gutendocs deploy`, `gutendocs update-wordpress`, and the `"deploy"`, `"wordpressStorage"`, `"buildWorkers"`, and `"contentTypes"` keys from `gutendocs.json`. Remove those keys if present; export with `gutendocs build` and transfer the output folder with `rsync` or your host uploader.
- Removed block-local `gutendocs.json` sidecars; put optional directive mappings directly under `"gutendocs"` in `block.json` and render with `render.php` or `save()`.
- Retired the Try Gutendocs, Your first build, and Work as a team pages with redirect aliases to their surviving pages.

### Fixed

- Accessing `gutendocs preview --host 0.0.0.0` or `gutendocs edit --host 0.0.0.0` from another host on the network now serves theme stylesheets, fonts, plugins, and block assets from the incoming request origin instead of `127.0.0.1`.
- Opening a page in Gutenberg loads the latest Markdown file without restarting `gutendocs edit`. Unmodified open pages refresh automatically; unsaved edits offer **Save my copy** (to `.gutendocs/recovery/`) and **Reload from disk** instead of overwriting changes.
- Static builds reject local links, forms, and assets targeting WordPress backend endpoints, keep code copy buttons and redirect stubs out of Pagefind search, and report missing themes, invalid `style.css`, or failing plugins before rendering starts.
- On mobile screens, wide tables scroll within the page, the navigation drawer includes a Close button, and keyboard focus stays visible below the header.
