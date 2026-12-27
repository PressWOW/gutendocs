---
# docs-goal: Document the extension contract for custom blocks, themes, and WordPress plugins.
# docs-audience: Single reader
# docs-proficiency: Advanced
title: Extending Gutendocs
order: 20
parent: customize/index
seo:
  description: Extension contract for WordPress plugins, themes, and custom blocks in a Gutendocs project, including persistence and static output limits.
---

Gutendocs supports three project extension folders. Project blocks, themes, and plugins execute PHP and JavaScript on your machine during `gutendocs edit` and `gutendocs build`, so install only code you trust and review changes before running them.

| Folder | Extension point | Use it for |
| --- | --- | --- |
| `blocks/` | Custom WordPress blocks | Standard `block.json` blocks rendered with `render.php` or static `save()`, with an optional `gutendocs` directive mapping. |
| `themes/` | WordPress themes | Custom layout, typography, and styles (block, classic PHP, hybrid, or child themes). |
| `plugins/` | WordPress plugins | Shortcodes, hooks, content/block filters, custom post meta, or wp-admin authoring screens. |

If you override `paths.blocks`, `paths.themes`, or `paths.plugins` in `gutendocs.json`, discovery follows those paths.

## What runs where

Project blocks, themes, and plugins may use standard WordPress PHP (`render.php`, `.asset.php`, templates, hooks) during `gutendocs edit`, `gutendocs preview`, and `gutendocs build`. Exported static sites have no PHP runtime and no database, so reader-facing features that require a live server need a static alternative.

## Custom blocks

Place each custom block in its own lowercase slug folder under `blocks/<slug>/`. `block.json` is the only block metadata file; a stray `gutendocs.json` file inside a block folder fails validation (project-root `gutendocs.json` is separate).

WordPress registers and renders each block with `register_block_type()` across `edit`, `preview`, and `build`, and Gutendocs leaves your source `block.json` untouched.

Run `gutendocs scaffold block <slug>` to create a native starter with 4 auto-discovered files (`block.json`, `render.php`, `editor.js`, `style.css`) under `paths.blocks/<slug>/`. The block name is `site/<slug>`. Scaffolding rejects reserved and existing slugs and never edits `gutendocs.json`. For a step-by-step example, see [Create a custom block](../customize/create-a-custom-block.md).

For a **static `save()` block** that needs no server rendering, omit `"gutendocs"` and `render.php`, return static wrapper markup via `useBlockProps.save()` in `editor.js`, and store the block in Markdown as Gutenberg block markup.

### Auto-discovered files and resource fields

When omitted from `block.json`, Gutendocs auto-discovers these files if present in the block folder:

| `block.json` field | Auto-discovered file | Opt out with `[]` |
| --- | --- | --- |
| `editorScript` | `editor.js` | Yes |
| `style` | `style.css` | Yes |
| `viewScript` | `view.js` | Yes |
| `render` | `render.php` | No |

An explicit field in `block.json` overrides auto-discovery for that field. Standard WordPress resource fields (`render`, `editorScript`, `script`, `viewScript`, `style`, `editorStyle`, `viewStyle`, `viewScriptModule`, plus sibling `.asset.php`) accept `file:./...` paths inside the block folder. Paths escaping the block folder, missing declared files, and symlinks are rejected. Without `.asset.php`, Gutendocs pre-registers `wp.blocks`, `wp.element`, `wp.blockEditor`, `wp.components`, and `wp.i18n`.

### The `gutendocs` object in `block.json`

Add `"gutendocs"` to `block.json` only when the block needs a Markdown directive. Mapped blocks must use a unique custom `namespace/name` (not `core/*` or `core-embed/*`) and must not declare `"source"` attributes. Only four keys are allowed (no `null` values, no unknown keys):

| Key | Required | Value |
| --- | --- | --- |
| `directive` | Yes | Unique lowercase directive slug, such as `"hint"` for `:::hint`. |
| `aliases` | No | Array of additional unique lowercase slugs for the same block. |
| `aliasAttribute` | No | Declared attribute name that accepts every slug (`directive` and `aliases`). |
| `required` | No | Array of declared attribute names that a directive must supply. |

The bracket shorthand `:::hint[Title]` maps to `attributes.title`. Multi-attribute directives use a single-line JSON object of declared attributes: `:::hint {"title": "Title", "tone": "important"}`.

## Themes

Select the active theme with `"theme"` in `gutendocs.json` (default: `"gutendocs"`). Only the bundled `gutendocs` theme is PHP-free; project and stock themes may include PHP.

Run `gutendocs scaffold theme <slug> --type=classic|block` to create a starter under `paths.themes/<slug>/`. `--type=classic` writes 3 starter files (`style.css`, `functions.php`, `index.php`). `--type=block` writes 6 PHP-free files (`style.css`, `theme.json`, `parts/header.html`, `parts/footer.html`, `templates/singular.html`, `templates/index.html`). Multiple themes can coexist in the `paths.themes` folder (default `themes/`). Scaffolding never edits `gutendocs.json` or switches the active theme; set `"theme": "<slug>"` yourself to select a new theme. The slug `gutendocs` is rejected.

### How Gutendocs selects a theme

1. `"gutendocs"` uses `themes/gutendocs/` if present and valid, otherwise the bundled theme.
2. Any other slug uses `<paths.themes>/<slug>/` if present. A project folder without a valid `style.css` fails before WordPress starts. Project themes always take precedence over stock themes with the same slug.
3. If no project folder matches, Gutendocs mounts the matching stock WordPress core theme from the active WordPress release (for example `"twentytwentyfive"`). Missing themes or missing child `Template:` parents fail at preflight with no silent fallback.

By default, WordPress exposes only `gutendocs` and valid project themes; stock themes stay in the shared cache and mount only when selected via `"theme"` or referenced by a child theme's `Template:` header. Because stock themes vary by WordPress release, pin `"wordpress"` in `gutendocs.json` or commit the theme under `themes/<slug>/` for reproducible builds.

### Supported theme types and Site Editor persistence

- **Block themes** (including stock and child block themes): work across `edit`, `preview`, and `build`. Local fonts, inlined styles, and Interactivity API import maps bundle into `dist/assets/`. Committed **Site Editor** saves in `gutendocs edit` persist automatically into `themes/<slug>/` (copying `gutendocs` or an explicitly selected stock block theme into the project on first customization) with portable navigation markup and normalized local URLs. Unmodified stock `single.html` templates often emit author, category, or comment links that fail static build validation; override `single.html` in a child theme or project copy.
- **Classic PHP and hybrid themes**: work across `edit`, `preview`, and `build`. `wp_head()`, `wp_footer()`, `title-tag`, `post-thumbnails` (enabled automatically), `wp_list_pages()`, and `wp_nav_menu()` are supported. The build strips `<link rel="pingback">` and preserves `<link rel="profile" href="https://gmpg.org/xfn/11">`. WordPress `get_search_form()` and `comment_form()` emit backend forms that fail static validation.
- **Child themes**: set `Template:` to a sibling folder in `themes/` or an installed stock parent slug.

### Slots and content wrappers

Add these optional attributes to theme templates to opt in to Gutendocs controls and indexing:

| Attribute | Purpose |
| --- | --- |
| `data-gutendocs="sidebar"` | Container for hierarchical page navigation. |
| `data-gutendocs-toggle="sidebar"` | Button that opens and closes the mobile sidebar drawer. |
| `data-gutendocs="toc"` | Container for the on-page table of contents. |
| `data-gutendocs="prev-next"` | Container for previous and next page links. |
| `data-gutendocs="search"` | Search trigger and dialog slot for Pagefind. |
| `data-pagefind-body` | Explicit element whose text Pagefind indexes. |
| `data-pagefind-ignore` | Elements Pagefind skips (headers, nav chrome, copy buttons). |

All `data-gutendocs` slots are optional. Heading IDs and ToC inspect the first matching wrapper in order: `.gd-prose`, `.wp-block-post-content`, `.entry-content`, `<article>`, or `<main>`. Pagefind scopes indexing separately in order: `data-pagefind-body`, `article.gd-article`, a non-nested `<article>`, or `<main>`, skipping `<header>`, `<nav>`, `<aside>`, `<footer>`, and `data-pagefind-ignore`. Wrap article content in `<article>` or `<main>` so both match cleanly without extra attributes.

## WordPress plugins

Place each plugin in `plugins/<slug>/` with one top-level PHP file declaring `Plugin Name:` within the first 8,192 bytes. Loose PHP files directly inside `plugins/` are ignored. WordPress omits bundled Hello Dolly and Akismet and exposes only project plugins under `paths.plugins`.

Use `Requires Plugins:` to declare sibling plugin dependencies for topological activation order. Because WordPress sorts `active_plugins` alphabetically on later requests, coordinate plugin initialization with `plugins_loaded` and `init` hooks rather than file order. Missing headers, case-insensitive slug collisions, missing dependencies, dependency cycles, and activation errors stop startup cleanly and name the plugin.

- **Editor plugins**: `enqueue_block_editor_assets` and top-level menus (`add_menu_page`) stay available in `gutendocs edit` without leaking into `dist/`. Adding a submenu via `add_options_page`, `add_management_page`, `add_users_page`, or `add_comments_page` keeps that hidden parent menu visible with only the plugin submenu.
- **Build-time plugins**: shortcodes, dynamic blocks, `the_content` / `render_block` filters, and enqueued local CSS/JS render into static output and bundle into `dist/assets/`.
- **Frontmatter post meta**: any non-reserved top-level YAML frontmatter key syncs bidirectionally with `wp_postmeta` (all non-underscore keys plus registered plugin post meta), so plugins can read frontmatter and save custom fields back to Markdown.

## What persists across sessions

Commit project files as your source of truth: `docs/`, `gutendocs.json`, `blocks/`, `themes/` (including Site Editor saves), `plugins/`, and `static/`.

Each project keeps one disposable SQLite database at `.gutendocs/wordpress/db/site.sqlite` (gitignored and rebuilt from files if missing, corrupt, or after a WordPress version change). Database-only state (`wp_options`, Customizer `theme_mods`, classic nav menus, widgets) stays local to `.gutendocs/` and does not travel with Git; put durable settings in committed files instead.

## Static output limits and alternatives

`gutendocs build` rejects local links, forms, `formaction` targets, and media attributes pointing to WordPress backend endpoints (`/wp-admin/`, `admin-ajax.php`, `/wp-json/`, `?rest_route=`, `wp-login.php`, `xmlrpc.php`, `wp-comments-post.php`), as well as forms with external actions (`<form action="https://...">`). Check plugin JavaScript manually for client-side `fetch()` calls to backend endpoints, which would return HTTP 404 on a static host.

| Server feature | Static alternative |
| --- | --- |
| Site search | Pagefind via `data-gutendocs="search"` |
| Contact or signup form | Link to a hosted form (`<a href="https://...">`) |
| Comments | Link to an external discussion forum or issue tracker |
| Login or private docs | Access control at your static host or edge (SSO proxy, Cloudflare Access, Basic Auth) |
| Database options, menus, widgets | Committed files (`theme.json`, templates, `parts/*.html`, `functions.php`, plugin code, `gutendocs.json`) |
