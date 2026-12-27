---
# docs-goal: List user-visible changes by release
# docs-audience: All readers
# docs-proficiency: beginner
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

- Set `date` in frontmatter to control WordPress publish dates (`post_date` / `post_date_gmt`), and edit publish dates in Gutenberg to save them back to frontmatter.
- Each Markdown file's modification time now populates WordPress `post_modified` / `post_modified_gmt` during editing and static builds.
- Custom frontmatter keys sync bidirectionally with WordPress post meta (including registered plugin post meta), letting WordPress plugins read frontmatter values and write custom fields back to Markdown on save.
- The documentation is reorganized by reader situation: Try Gutendocs, Write pages, Run your site, Customize, Look it up, and Help. New pages cover how Gutendocs works, moving existing Markdown into a project, editing in Gutenberg, accessible pages, site structure, publishing, hosting, search visibility, team workflows, troubleshooting, and page settings. Content blocks now have one page per block.
- Install Gutendocs from the website on macOS and Linux with one command for the current public source from GitHub, without keeping a source checkout. Windows uses manual prerequisite steps and the direct npm install. Check the installed revision with `gutendocs --version`, then start with `gutendocs init my-docs`.
- Readers can link directly to a section and copy complete commands from plain code blocks.
- Write in the WordPress block editor or edit the same Markdown files directly. New projects include a [guide for coding agents](../agent-skill/index.md).
- Use [callouts, tabs, code examples, steps, cards and version badges](../blocks/index.md) in a guide.
- Insert, edit, and remove inline tooltips in Markdown with `:tooltip[Plain text]` or `:tooltip[Plain text]{icon=help}`, or in Gutenberg with the **Tooltip** toolbar button. On the published site, readers open the tooltip in place to read the text.
- Leave an internal note on body text with `:comment[Note]marked text:comment[]` in Markdown or the **Comment** toolbar button in Gutenberg. The note appears on hover or focus in Gutenberg, WordPress View, and `gutendocs preview`. `gutendocs build` removes the note and keeps the underlying text, formatting, and public tooltips. Sharing the Markdown files or local preview access shares the notes.
- Run `gutendocs check` to catch broken links and missing assets before a build. Run `gutendocs preview` after building to test navigation and search in a browser.
- After you save a page in Gutenberg, open the static preview directly from the editor's **View** controls. The preview shows the saved page with the site theme, navigation, and search, and it does not publish the page.
- Keep old links working when a page moves by adding its former address to `aliases`. Gutendocs reports links that still point to the old address.
- Set search titles, descriptions and featured images in the editor. Configure social previews, sitemaps and RSS feeds for your site.
- Publish searchable static HTML to a local folder or transfer it to your host with rsync or SFTP.
- `gutendocs edit`, `gutendocs build`, and `gutendocs preview` show live terminal progress (suppressible with `-q` / `--quiet`), and every subcommand accepts `--help` / `-h`.
- After the first run, `gutendocs edit` and `gutendocs build` reuse a clean WordPress installation from the local cache, and each run starts with fresh isolated state and reads your current Markdown files. Set `GUTENDOCS_DISABLE_WP_BASELINE=1` to skip the cached copy.
- Select a stock WordPress core theme directly with the `theme` slug in `gutendocs.json`, for example `"twentytwentyfive"`, or override it with a project copy in your themes folder. Pin the `wordpress` version or commit the theme for a reproducible build.
- Build pages with classic PHP, hybrid, and child themes as well as block themes. WordPress 7.2 import map and module preload assets bundle into the static output, the build strips the pingback link, and the XFN profile link is kept.
- The extension and configuration guides now describe which themes and plugins work in the static build, what resets between sessions, and which static alternatives replace search, forms, comments, and login pages.
- The build now rejects local links, forms, and assets that point to WordPress backend endpoints, including `wp-comments-post.php`, `admin-ajax.php`, `?rest_route=`, and `formaction` targets, instead of publishing pages that fail on a static host.
- Create a custom block in `blocks/<slug>/` with standard WordPress `block.json` as the only metadata file. Render it with native WordPress `render.php` or a static `save()` in `editor.js`, and add a `gutendocs` object in `block.json` when the block needs a Markdown directive. See [Extending Gutendocs](../extending/index.md#custom-blocks).
- The bundled coding-agent skill now includes a working custom block example with an editable title, child blocks, styling, and Gutenberg/build verification, and explicitly permits editing extension files when requested.

### Changed

- The installer now runs npm directly for first and repeat installs. Run the same command again to update, or uninstall and reinstall. If an install fails, it reports the error so you can run the same command again. Updates change only the CLI and leave project files and a customized agent skill untouched.
- `gutendocs edit` and `gutendocs preview` now share one local WordPress site. `gutendocs edit` opens WordPress admin at Pages (`/wp-admin/edit.php?post_type=page`), and `gutendocs preview` opens the frontend (`/`) of that same site without starting a second WordPress instance or requiring a static build. WordPress **View** and Gutenberg **Preview** open that local frontend and show saved draft and private pages immediately after saving.
- `gutendocs build` is now the only static export command. It runs `check` once and writes static HTML to `--output <folder>` (also `--output=<folder>`) for one run without changing `gutendocs.json`, otherwise to `paths.output` in `gutendocs.json`, otherwise to `dist/`. Both `paths.output` and `--output` accept an external dedicated folder (such as `../site` or an absolute path) while protecting source directories and unrelated files from cleanup.
- Local editing now starts without the Hello Dolly and Akismet plugins that come with WordPress, and without the stock WordPress themes. Your project plugins and themes are unchanged. A stock theme you select in `gutendocs.json`, and a stock theme that a project child theme uses as its parent, still work.
- In `gutendocs edit`, the WordPress admin sidebar no longer shows Users, Tools, Comments, or Settings. Pages, Posts, Media, Appearance, and Plugins stay in place. If a project plugin adds a screen under one of the hidden menus, that menu stays visible so you can still open the plugin screen.
- Lists for pages, posts, your configured post types, media, and plugins now show 200 items per page until you change the number in Screen Options. WordPress keeps the number you choose when you reload the page or restart the editor.
- Each project now has one disposable database at `.gutendocs/wordpress/db/site.sqlite`. It replaces the separate editor and build databases, is shared by `gutendocs edit` and `gutendocs preview`, and is rebuilt from your files if it is missing or corrupt, or after a WordPress version change. A build that runs while the editor is open renders from a temporary copy, so it leaves unsaved editor changes untouched and out of the output. WordPress core files still install once per version in your shared user cache (`~/.cache/gutendocs/wordpress/`) and are reused read-only across projects, and `"wordpress": "latest"` caches the resolved release for 24 hours and falls back to the cached version when offline.
- `gutendocs edit` and `gutendocs build` now start faster because they skip unchanged documents on restart.
- All Gutendocs-owned code, WordPress bridge files, bundled theme and blocks, agent skill, documentation, and assets are now dedicated to the public domain under CC0 1.0 Universal (`CC0-1.0`), replacing Business Source License 1.1 and the separate GPL-2.0-or-later designation on the WordPress bridge. WordPress, WordPress Playground, and other third-party packages remain under their respective licenses (including `GPL-2.0-or-later`).
- Undeclared `editor.js`, `style.css`, `view.js`, and `render.php` files inside `blocks/<slug>/` now load automatically. Add `"editorScript": []`, `"style": []`, or `"viewScript": []` to that block's `block.json` to keep a present `editor.js`, `style.css`, or `view.js` file disabled.
- Static builds now render pages in parallel with the worker count chosen automatically, pipeline HTML/asset processing with rendering, index pages in Pagefind directly from memory, decode each responsive image once, skip redundant Markdown re-parses, and ship a ~42% smaller client script by omitting edit-only code.
- `gutendocs edit` now watches Markdown files directly for near-zero idle CPU and faster live refresh, updates single saved documents incrementally instead of rescanning the entire project, and splits bootstrap documents out of `bridge-config.json`.
- Static builds run faster by encoding responsive image sizes in parallel, lowering lossless PNG compression to level 6, and rendering pages concurrently on sites with 12 or more pages.
- Creating, editing, and reordering pages no longer writes values Gutendocs inferred into frontmatter. A new page whose title matches its filename omits `title`, a `parent` that matches the folder is omitted, and `status: publish` and `order: 0` are removed when you change a page back to those defaults. Unrelated frontmatter keeps its original bytes.

### Removed

- Removed `gutendocs update-wordpress`, and `"wordpressStorage"`, `"buildWorkers"`, and `"contentTypes"` from `gutendocs.json`. Delete those keys if your project has them. With `wordpressStorage` gone, the shared user cache (`~/.cache/gutendocs/wordpress/`) is the only WordPress core storage layout, and a pinned version installs on the next `gutendocs edit` or `gutendocs build`. Move shared SEO and feed values from `contentTypes` to `defaults`, or set them in frontmatter on the entries that need them.
- Removed block-local `gutendocs.json` sidecar files, the `gutendocs.render` setting, and the `block.schema.json` authoring schema. A block folder with a `gutendocs.json` file is now rejected. Put the directive mapping in `block.json` under `gutendocs` (`directive`, plus optional `aliases`, `aliasAttribute`, and `required`) and render with WordPress `render.php` or `save()`. The project `gutendocs.json` in the project root is unchanged.
- Removed `gutendocs deploy` and the `"deploy"` configuration block in `gutendocs.json`. To upgrade, remove `"deploy"` from `gutendocs.json`, optionally set `paths.output` or pass `--output <folder>` to `gutendocs build`, and transfer the built folder with `rsync` or your host uploader.
- Removed the legacy hash table that upgraded a project agent skill at `.agents/skills/gutendocs/SKILL.md` when `.gutendocs/skill-state.json` was missing. Existing untracked or customized project skill files are now left untouched. Unmodified tracked skills still refresh automatically.
- Removed the legacy WordPress archive names `wordpress-<version>.zip` and `wp-<version>.zip` from the Playground cache. Gutendocs now uses only `<version>.zip`.

### Fixed

- Terminal startup progress no longer prints a duplicate `Starting WordPress` line.
- On phones, wide tables scroll within the page and the navigation drawer has a Close button. Keyboard focus stays visible below the header.
- Opening a page in Gutenberg loads the latest Markdown file without restarting `gutendocs edit`. Clean open pages refresh automatically after external file edits. If you have unsaved edits, you can choose **Save my copy** to save them to `.gutendocs/recovery/` or **Reload from disk** to load the file from disk, and admin lists show a refresh notice for new files.
- The editor recognizes the built-in documentation blocks and warns about conflicting edits during network sessions.
- Custom block output appears on the built page.
- Theme and plugin problems report earlier and name the cause. A themes folder entry without a valid `style.css`, a missing theme or parent theme, a missing plugin dependency, and a plugin that fails during activation all stop the run before rendering starts.
- Search results exclude matches from code copy buttons and redirect pages. You can close search and return to your place with the keyboard.
