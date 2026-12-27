---
# docs-goal: List user-visible changes by release.
# docs-audience: Single reader
# docs-proficiency: Beginner to Gutendocs
title: Changelog
order: 65
parent: help/index
seo:
  description: Changes to editing, checking, previewing and publishing sites with Gutendocs.
feed: false
---

## Unreleased

These changes are available from the [source repository](https://github.com/PressWOW/gutendocs). See [Getting started](../getting-started/index.md) for installation instructions.

### Added

- Install the coding agent skill once for your user account with `gutendocs skill install --global`. It writes `SKILL.md` and the `references/` files (`blocks.md`, `project.md`, and `custom-blocks.md`) to `~/.agents/skills/gutendocs/`, works outside any project, and keeps custom files you add there on later runs. See [Agent skill](../agent-skill/index.md).
- Scaffold a native block with `gutendocs scaffold block <slug>` (4 files under `paths.blocks/<slug>/`) and a theme with `gutendocs scaffold theme <slug> --type=classic|block` (3 files for a classic PHP theme, 6 PHP-free files for `block`, under `paths.themes/<slug>/`). Multiple themes can coexist; select one with `"theme"` in `gutendocs.json`. Scaffolding does not edit `gutendocs.json`. See [Create a custom block](../customize/create-a-custom-block.md) and [CLI reference](../getting-started/cli-reference.md).
- Write WordPress layout blocks in plain Markdown: group blocks with `:::group`, columns with `::::columns` and `:::column`, and linked buttons with `::button [Label](url)` on its own or inside `:::buttons`. Groups, columns, and buttons with set widths, colors, or other Gutenberg settings keep their block markup on save so no styling is lost. See [Group](../blocks/group.md), [Columns](../blocks/columns.md), and [Buttons](../blocks/buttons.md).
- Set `date` in frontmatter to control WordPress publish dates (`post_date` / `post_date_gmt`), and edit publish dates in Gutenberg to save them back to frontmatter.
- Each Markdown file's modification time now populates WordPress `post_modified` / `post_modified_gmt` during editing and static builds.
- Custom frontmatter keys sync bidirectionally with WordPress post meta (including registered plugin post meta), letting WordPress plugins read frontmatter values and write custom fields back to Markdown on save.
- Reorganized the documentation into Getting started, Write pages, Run your site, Customize, Look it up, and Help, with one page per content block and a standalone [Create a custom block](../customize/create-a-custom-block.md) guide.
- Install Gutendocs from the website on macOS and Linux with one command for the current public source from GitHub, without keeping a source checkout. Windows uses manual prerequisite steps and the direct npm install. Check the installed revision with `gutendocs --version`, then start with `gutendocs init my-docs`.
- Link directly to page sections and copy complete commands from plain code blocks.
- Edit in the WordPress block editor or edit the same Markdown files directly.
- Use [callouts, tabs, code examples, steps, cards, and version badges](../blocks/index.md) in Markdown and Gutenberg.
- Insert, edit, and remove inline tooltips in Markdown with `:tooltip[Plain text]` or `:tooltip[Plain text]{icon=help}`, or in Gutenberg with the **Tooltip** toolbar button. On the published site, readers open the tooltip in place to read the text.
- Leave an internal note on body text with `:comment[Note]marked text:comment[]` in Markdown or the **Comment** toolbar button in Gutenberg. The note appears on hover or focus in Gutenberg, WordPress **View**, and `gutendocs preview`. `gutendocs build` removes the note and keeps the underlying text, formatting, and public tooltips. Sharing the Markdown files or local preview access shares the notes.
- Run `gutendocs check` offline to catch broken links and missing assets before building, and run `gutendocs preview` to inspect your local WordPress site without building first.
- After saving a page in Gutenberg, open the local WordPress frontend preview directly from **View** or **Preview** without building or publishing the site.
- Keep old links working when a page moves by adding its former address to `aliases`. `gutendocs check` reports relative links that still point to the old file.
- Set search titles, descriptions, and featured images in the editor, and configure social previews, sitemaps, and RSS feeds for your site.
- Export searchable static HTML to `dist/`, `paths.output`, or `--output <folder>` and transfer it to any static host.
- `gutendocs edit`, `gutendocs build`, and `gutendocs preview` show live terminal progress (suppressible with `-q` / `--quiet`), and every subcommand accepts `--help` / `-h`.
- Select a stock WordPress core theme directly with the `theme` slug in `gutendocs.json`, for example `"twentytwentyfive"`, or override it with a project copy in your themes folder. Pin the `wordpress` version or commit the theme for a reproducible build.
- Build pages with classic PHP, hybrid, and child themes as well as block themes. WordPress import map and module preload assets bundle into the static output, the build strips the pingback link, and the XFN profile link is kept.
- [Extending Gutendocs](../extending/index.md) documents which themes and plugins work in static builds, what persists across sessions, and static alternatives for search, forms, comments, and login pages.
- Static builds reject local links, forms, and assets that point to WordPress backend endpoints (`wp-comments-post.php`, `admin-ajax.php`, `?rest_route=`, and `formaction` targets) instead of publishing pages that fail on a static host.
- Create a custom block in `blocks/<slug>/` with standard WordPress `block.json` as the only metadata file. Render it with native WordPress `render.php` or a static `save()` in `editor.js`, and add a `gutendocs` object in `block.json` when the block needs a Markdown directive. See [Create a custom block](../customize/create-a-custom-block.md).
- The [coding-agent skill](../agent-skill/index.md) is a short task guide. Agents read `references/blocks.md`, `references/project.md`, or `references/custom-blocks.md` only when a task needs that reference.

### Changed

- `gutendocs init`, `gutendocs edit`, and `gutendocs preview` no longer create `.agents/skills/gutendocs/` or `.gutendocs/skill-state.json` in a project. Install the skill globally instead. An existing project-local `.agents/skills/gutendocs/` stays in place and takes precedence over the global copy; the CLI prints a note and does not delete it.
- Installing and updating Gutendocs no longer requires Git. The website installer and the direct npm install now fetch the public archive with `--allow-remote=root`, so Node.js and npm are the only prerequisites. See [CLI reference](../getting-started/cli-reference.md#install-update-and-uninstall).
- Rewrote the documentation, README, and marketing home page for one person working on local files with coding agents. [Getting started](../getting-started/index.md) runs on one page from an empty folder through a starter edit, check, build, and local preview, and [Create a custom block](../customize/create-a-custom-block.md) gives a standalone `block.json` walkthrough.
- Retired the Try Gutendocs, Your first build, and Work as a team pages with redirect aliases to their surviving pages, and aligned reference pages with optional configuration and frontmatter, inline tooltips and internal comments, output selection, and **Save my copy** conflict recovery.
- The installer runs npm directly for first and repeat installs. Run the same command again to update, or uninstall and reinstall. If an install fails, it reports the error so you can run the same command again. Updates change only the CLI and leave project files and a customized agent skill untouched.
- `gutendocs edit` and `gutendocs preview` share one local WordPress site. `gutendocs edit` opens WordPress admin at Pages (`/wp-admin/edit.php?post_type=page`), and `gutendocs preview` opens the frontend (`/`) of that same site without starting a second WordPress instance or requiring a static build. WordPress **View** and Gutenberg **Preview** open that local frontend and show saved draft and private pages immediately after saving.
- `gutendocs build` is the only static export command. It runs `check` once and writes static HTML to `--output <folder>` (also `--output=<folder>`) for one run without changing `gutendocs.json`, otherwise to `paths.output` in `gutendocs.json`, otherwise to `dist/`. Both `paths.output` and `--output` accept an external dedicated folder (such as `../site` or an absolute path) while protecting source directories and unrelated files from cleanup.
- Local editing starts without the Hello Dolly and Akismet plugins that come with WordPress, and without the stock WordPress themes. Project plugins and themes are unchanged. A stock theme selected in `gutendocs.json`, or used as a project child theme's parent, still works.
- In `gutendocs edit`, the WordPress admin sidebar hides Users, Tools, Comments, and Settings. Pages, Posts, Media, Appearance, and Plugins stay in place. If a project plugin adds a screen under a hidden menu, that menu stays visible so you can open the plugin screen.
- Lists for pages, posts, configured post types, media, and plugins show 200 items per page until you change the number in Screen Options. WordPress keeps your choice across reloads and restarts.
- Each project keeps one disposable database at `.gutendocs/wordpress/db/site.sqlite`, shared by `gutendocs edit` and `gutendocs preview`, and rebuilt from your files if missing, corrupt, or after a WordPress version change. A build running while the editor is open renders from a temporary copy, leaving unsaved editor changes untouched and out of the output. WordPress core files install once per version in your shared user cache (`~/.cache/gutendocs/wordpress/`) and are reused read-only across projects, and `"wordpress": "latest"` caches the resolved release for 24 hours with offline fallback.
- `gutendocs edit` starts faster, refreshes open pages faster after external Markdown edits, and uses less idle CPU; `gutendocs build` finishes faster and ships a smaller client script on exported pages.
- All Gutendocs-owned code, WordPress bridge files, bundled theme and blocks, agent skill, documentation, and assets are dedicated to the public domain under CC0 1.0 Universal (`CC0-1.0`), replacing Business Source License 1.1 and the separate GPL-2.0-or-later designation on the WordPress bridge. WordPress, WordPress Playground, and other third-party packages remain under their respective licenses (including `GPL-2.0-or-later`).
- Undeclared `editor.js`, `style.css`, `view.js`, and `render.php` files inside `blocks/<slug>/` load automatically. Add `"editorScript": []`, `"style": []`, or `"viewScript": []` to that block's `block.json` to disable a present script or stylesheet.
- Creating, editing, and reordering pages no longer writes inferred default values into frontmatter. A new page whose title matches its filename omits `title`, a folder-inferred `parent` is omitted, and `status: publish` and `order: 0` are removed when changed back to those defaults. Unrelated frontmatter keeps its original bytes.

### Removed

- Removed `gutendocs update-wordpress`, and `"wordpressStorage"`, `"buildWorkers"`, and `"contentTypes"` from `gutendocs.json`. Delete those keys if your project has them. The shared user cache (`~/.cache/gutendocs/wordpress/`) is now the only WordPress core storage layout, and a pinned version installs on the next `gutendocs edit` or `gutendocs build`. Move shared SEO and feed values from `contentTypes` to `defaults`, or set them in frontmatter on the entries that need them.
- Removed block-local `gutendocs.json` sidecar files, the `gutendocs.render` setting, and `block.schema.json`. A block folder with a `gutendocs.json` file is rejected. Put the directive mapping in `block.json` under `gutendocs` (`directive`, plus optional `aliases`, `aliasAttribute`, and `required`) and render with WordPress `render.php` or `save()`. The project `gutendocs.json` in the project root is unchanged.
- Removed `gutendocs deploy` and the `"deploy"` configuration block in `gutendocs.json`. Remove `"deploy"` from `gutendocs.json`, optionally set `paths.output` or pass `--output <folder>` to `gutendocs build`, and transfer the built folder with `rsync` or your host uploader.
- Removed the legacy hash table that upgraded a project agent skill at `.agents/skills/gutendocs/SKILL.md` when `.gutendocs/skill-state.json` was missing.
- Removed the legacy WordPress archive names `wordpress-<version>.zip` and `wp-<version>.zip` from the Playground cache. Gutendocs uses only `<version>.zip`.

### Fixed

- Terminal startup progress no longer prints a duplicate `Starting WordPress` line.
- On phones, wide tables scroll within the page and the navigation drawer has a Close button. Keyboard focus stays visible below the header.
- Opening a page in Gutenberg loads the latest Markdown file without restarting `gutendocs edit`. Clean open pages refresh automatically after external file edits. If you have unsaved edits, choose **Save my copy** to save them to `.gutendocs/recovery/` or **Reload from disk** to load the file from disk, and admin lists update in place for new files.
- The editor recognizes the built-in documentation blocks and warns about conflicting edits during network sessions.
- Custom block output appears on the built page.
- Theme and plugin problems report earlier and name the cause. A themes folder entry without a valid `style.css`, a missing theme or parent theme, a missing plugin dependency, and a plugin that fails during activation all stop the run before rendering starts.
- Search results exclude matches from code copy buttons and redirect pages. You can close search and return to your place with the keyboard.
