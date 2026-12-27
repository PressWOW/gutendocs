---
# docs-goal: Show how to select and build themes, custom blocks, and WordPress plugins within static build limits.
# docs-audience: Single reader
# docs-proficiency: Advanced
title: Extending Gutendocs
order: 20
parent: customize/index
seo:
  description: Select or scaffold WordPress themes, build custom blocks with block.json, and add WordPress plugins to a Gutendocs project.
---

Extend a Gutendocs project with standard WordPress themes (`themes/`), custom blocks (`blocks/`), and plugins (`plugins/`).

## Themes

Set `"theme"` in `gutendocs.json` to switch from the bundled `gutendocs` theme to a project theme under `themes/<slug>/` or a stock WordPress theme (such as `"twentytwentyfive"`):

```json title="gutendocs.json"
{
  "version": 1,
  "title": "My Docs",
  "theme": "guide-block"
}
```

To start a new project theme, run `gutendocs scaffold theme <slug> --type=block` (6 PHP-free files: `style.css`, `theme.json`, `parts/header.html`, `parts/footer.html`, `templates/singular.html`, `templates/index.html`) or `--type=classic` (3 starter files: `style.css`, `functions.php`, `index.php`). Multiple themes can sit side by side under `themes/`; scaffolding never edits `gutendocs.json`, and the slug `gutendocs` is rejected.

### How theme selection works

1. `"gutendocs"` uses `themes/gutendocs/` if present and valid, otherwise the bundled theme.
2. Any other slug uses `<paths.themes>/<slug>/` if present (a folder missing a valid `style.css` fails before WordPress starts; project themes always take precedence over stock themes with the same slug).
3. If no project folder matches, Gutendocs mounts the matching stock WordPress theme from the active WordPress release. Missing themes or missing child `Template:` parents fail cleanly with no fallback.

Pin `"wordpress"` in `gutendocs.json` or commit the theme under `themes/<slug>/` if you want reproducible builds across WordPress releases.

### Theme types and Site Editor saves

- **Block themes** (project, stock, and child): local fonts, styles, and Interactivity API import maps bundle into `dist/assets/`. Committed **Site Editor** saves in `gutendocs edit` write back into `themes/<slug>/` (copying `gutendocs` or a selected stock block theme on first save) with portable navigation markup. Unmodified stock `single.html` templates often emit author or comment links that fail static build checks; override `single.html` in a project copy or child theme.
- **Classic PHP and hybrid themes**: `wp_head()`, `wp_footer()`, `title-tag`, `post-thumbnails`, `wp_list_pages()`, and `wp_nav_menu()` all work. The build strips `<link rel="pingback">` and keeps `<link rel="profile" href="https://gmpg.org/xfn/11">`. `get_search_form()` and `comment_form()` emit backend forms that fail static validation.
- **Child themes**: set `Template:` to a sibling folder in `themes/` or an installed stock parent slug.

### Optional template slots

Add these attributes to theme templates to wire Gutendocs navigation and Pagefind search:

| Attribute | Purpose |
| --- | --- |
| `data-gutendocs="sidebar"` | Hierarchical page navigation container. |
| `data-gutendocs-toggle="sidebar"` | Mobile sidebar toggle button. |
| `data-gutendocs="toc"` | On-page table of contents container. |
| `data-gutendocs="prev-next"` | Previous and next page links. |
| `data-gutendocs="search"` | Pagefind search trigger and dialog slot. |
| `data-pagefind-body` | Element whose text Pagefind indexes. |
| `data-pagefind-ignore` | Elements Pagefind skips (headers, nav chrome, copy buttons). |

Heading IDs and the table of contents inspect the first match of `.gd-prose`, `.wp-block-post-content`, `.entry-content`, `<article>`, or `<main>`. Pagefind indexes `data-pagefind-body`, `article.gd-article`, a non-nested `<article>`, or `<main>`, skipping `<header>`, `<nav>`, `<aside>`, `<footer>`, and `data-pagefind-ignore`.

## Custom blocks

Place each custom block in `blocks/<slug>/` with `block.json` as the sole metadata file (a stray `gutendocs.json` inside a block folder fails validation). WordPress registers and renders each block via `register_block_type()` across `edit`, `preview`, and `build`.

Run `gutendocs scaffold block <slug>` to create 4 auto-discovered files (`block.json`, `render.php`, `editor.js`, `style.css`) for `site/<slug>`. For a full walkthrough, see [Create a custom block](../customize/create-a-custom-block.md). For a static `save()` block without PHP rendering, omit `"gutendocs"` and `render.php` and store it as Gutenberg block markup.

### Auto-discovered files

When omitted from `block.json`, Gutendocs auto-discovers these files in the block folder:

| `block.json` field | Auto-discovered file | Opt out with `[]` |
| --- | --- | --- |
| `editorScript` | `editor.js` | Yes |
| `style` | `style.css` | Yes |
| `viewScript` | `view.js` | Yes |
| `render` | `render.php` | No |

Explicit `file:./...` fields override auto-discovery; missing files, symlinks, and paths escaping the block folder fail. Without a sibling `.asset.php`, Gutendocs pre-registers `wp.blocks`, `wp.element`, `wp.blockEditor`, `wp.components`, and `wp.i18n`.

### The `gutendocs` object in `block.json`

Add `"gutendocs"` only when the block needs a Markdown directive. Mapped blocks must use a unique custom `namespace/name` (not `core/*` or `core-embed/*`) and no `"source"` attributes:

| Key | Required | Value |
| --- | --- | --- |
| `directive` | Yes | Unique lowercase directive slug, such as `"hint"` for `:::hint`. |
| `aliases` | No | Additional unique lowercase slugs for the same block. |
| `aliasAttribute` | No | Declared attribute name receiving the matched slug. |
| `required` | No | Declared attribute names that a directive must supply. |

`:::hint[Title]` maps to `attributes.title`. Multi-attribute directives use a single-line JSON object: `:::hint {"title": "Title", "tone": "important"}`.

## WordPress plugins

Place each plugin in `plugins/<slug>/` with one top-level PHP file declaring `Plugin Name:` within the first 8,192 bytes (loose PHP files directly in `plugins/` are ignored). WordPress omits Hello Dolly and Akismet and loads only project plugins under `paths.plugins`.

Use `Requires Plugins:` for sibling dependency order and hook initialization to `plugins_loaded` / `init`. Missing headers, slug collisions, missing dependencies, cycles, and activation errors fail before rendering starts.

- **Editor plugins**: `enqueue_block_editor_assets` and admin menus work in `gutendocs edit` without entering `dist/`.
- **Build-time plugins**: shortcodes, dynamic blocks, `the_content` / `render_block` filters, and local CSS/JS render into `dist/`.
- **Frontmatter post meta**: non-reserved top-level frontmatter keys sync bidirectionally with `wp_postmeta` (all non-underscore keys plus registered plugin post meta).

## Security, persistence, and static output limits

Project blocks, themes, and plugins execute PHP and JavaScript on your machine during `edit`, `preview`, and `build`; install only code you trust. Commit `docs/`, `gutendocs.json`, `blocks/`, `themes/` (including Site Editor saves), `plugins/`, and `static/`. Local database state (`.gutendocs/wordpress/db/site.sqlite`) is disposable and gitignored, so keep durable settings in committed files instead of `wp_options` or Customizer mods.

Exported static sites have no PHP runtime or database. `gutendocs build` rejects local links, forms, `formaction` targets, and assets pointing to WordPress backend endpoints (`/wp-admin/`, `admin-ajax.php`, `/wp-json/`, `?rest_route=`, `wp-login.php`, `xmlrpc.php`, `wp-comments-post.php`) and forms with external actions (`<form action="https://...">`). Check plugin JavaScript manually for client-side `fetch()` calls to backend endpoints.

| Server feature | Static alternative |
| --- | --- |
| Site search | Pagefind via `data-gutendocs="search"` |
| Contact or signup form | Link to a hosted form (`<a href="https://...">`) |
| Comments | Link to an external forum or issue tracker |
| Login or private docs | Access control at your static host or edge proxy |
| Database options, menus, widgets | Committed files (`theme.json`, templates, `parts/*.html`, `functions.php`, plugin code, `gutendocs.json`) |
