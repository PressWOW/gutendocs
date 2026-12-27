---
# docs-goal: Add custom blocks, themes, and WordPress plugins
# docs-audience: Developers
# docs-proficiency: advanced
title: Extending Gutendocs
order: 50
parent: customize/index
seo:
  description: Add custom blocks, themes, and WordPress plugins to a Gutendocs project, with the contract each one follows.
---

Gutendocs has three extension points. Project code is trusted code: Gutendocs runs what you put in these folders, so review extensions as you review your own application code.

| Folder | Extension point | Use it for |
| --- | --- | --- |
| `plugins/` | WordPress plugins | Anything that needs PHP, WordPress hooks, or server-side behavior during edit and build. |
| `themes/` | WordPress themes | Your own layout, typography, and styling instead of the bundled theme. Block, classic, hybrid, and child themes are supported. |
| `blocks/` | Custom WordPress blocks | A standard WordPress block with `block.json` as its only metadata file. Add an optional `gutendocs` object in `block.json` when the block needs a Markdown directive. |

If you moved the standard folders with `paths` in `gutendocs.json`, `plugins/`, `themes/`, and `blocks/` move with them.

## What runs where

Project extensions can use standard WordPress PHP. A block in `blocks/<slug>/`, a theme in `themes/<slug>/`, and a plugin in `plugins/<slug>/` can use PHP files such as `render.php`, `.asset.php`, templates, and hooks. That PHP runs inside WordPress during `gutendocs edit` and `gutendocs build`. The static site in `dist/` has no PHP runtime and no database, so a feature that needs a live backend when a reader opens a page needs a static alternative.

The examples on this page use WordPress 7.2.

## WordPress plugins

Folders in `plugins/` are discovered by their WordPress plugin headers, then installed and activated in dependency order for both `gutendocs edit` and `gutendocs build`. A plugin folder must contain a single top-level PHP file with a `Plugin Name:` header in the first 8192 UTF-8 bytes of the file. Loose PHP files in the root of `plugins/` are ignored. A `Requires Plugins:` header lists sibling plugin folder slugs that must load first.

Discovery failures happen before WordPress starts, and the error names the plugin. Discovery fails when a header is missing or ambiguous, when two folder slugs collide under case-insensitive comparison, when a `Requires Plugins:` dependency is missing, or when dependencies form a cycle. Activation failures happen later, when WordPress activates plugins during bootstrap. An activation that returns `WP_Error`, throws an uncaught `\Throwable`, causes a fatal error, or ends with `exit` or `die` stops bootstrap cleanly and names the plugin.

`Requires Plugins:` controls activation order only. Dependencies activate first, in a fixed topological order. On later requests WordPress sorts `active_plugins` alphabetically, so plugin file load order is not the dependency order. Coordinate between plugins with the standard `plugins_loaded` and `init` hooks instead of relying on file load order.

This minimal plugin needs no build step and adds a line at the end of every page:

```text title="plugins/demo-plugin/"
plugins/demo-plugin/
  demo-plugin.php
```

```php title="plugins/demo-plugin/demo-plugin.php"
<?php
/**
 * Plugin Name: Demo plugin
 * Description: Adds a documentation note at the end of each page.
 */

add_filter( 'the_content', function ( $content ) {
	return $content . '<p>Built with Gutendocs.</p>';
} );
```

You can use any WordPress hook that runs while a page renders, including `the_content` and `render_block` filters. Readers of the static site never run this code, so a feature that needs a live backend at read time needs a static fallback in the exported HTML.

### Which plugins work

Editor plugins work in `gutendocs edit`. Code on `enqueue_block_editor_assets` and wp-admin pages added with `add_menu_page` or `add_options_page` stay available in the editor. Gutendocs removes default admin screens that do not apply to a documentation project, and editor plugin output does not enter `dist/`.

Build plugins run while pages render at build time. Shortcodes added with `add_shortcode`, dynamic blocks registered with `register_block_type` and a `render_callback` or `render.php`, `the_content` and `render_block` filters, and enqueued local CSS and JavaScript all produce static output. Local assets bundle into `dist/assets/`, and relative `url()` references in CSS resolve to bundled files. Rendered plugin content gets heading IDs and a table of contents entry on the same rules as theme content, and Pagefind indexes it.

Plugins that need a live backend at read time do not work on the static site. The build rejects local and site URLs that point to a WordPress backend in HTML forms, links, buttons, and `formaction` targets, and in `src`, `poster`, and `data` attributes. The rejected endpoints are `/wp-admin/`, `admin-ajax.php`, `/wp-json/`, `?rest_route=`, `wp-login.php`, `xmlrpc.php`, and `wp-comments-post.php`. A hyperlink to the same path on an external site, such as `https://example.com/wp-json/`, is allowed. The build also rejects a form with an external action such as `<form action="https://...">`, because the static site must not depend on an external runtime. Client-side JavaScript that calls `fetch('/wp-json/...')` or `fetch('/wp-admin/admin-ajax.php')` passes the build, because the build does not run that code, and then returns HTTP 404 on a static host. Check plugin JavaScript for backend calls before you publish.

### What persists between sessions

Gutendocs uses an ephemeral SQLite database that resets at the start of every session. Committed files persist: `docs/`, `gutendocs.json`, `themes/`, `plugins/`, `blocks/`, and media saved in `docs/`. Database state does not persist: `wp_options`, Customizer `theme_mods`, Site Editor database overrides stored as `wp_template` and `wp_global_styles`, WordPress nav menus, widgets, and edits made to staged copies inside a session. Put settings, menus, and widget content in committed files instead, for example in `theme.json`, PHP templates, `functions.php`, plugin code, or `gutendocs.json`.

### Static alternatives

| Server feature | Static alternative |
| --- | --- |
| Site search | Pagefind with `data-gutendocs="search"` |
| Contact or signup form | A link to a hosted form, for example `<a href="https://...">`. An external `<form action="https://...">` is rejected by design. |
| Comments | A link to an external discussion space, for example GitHub Discussions or a forum |
| Login or restricted pages | Access control at the static host or edge, for example Cloudflare Access, an SSO proxy, or Basic Auth |
| Database settings, menus, and widgets | The same content in committed files: `theme.json`, PHP templates, `functions.php`, plugin code, `gutendocs.json`, or `docs/` |

## Themes

The active theme is the `theme` slug in `gutendocs.json`. The bundled theme is a pure block theme with no PHP. A project theme can use PHP, and that PHP runs during `gutendocs edit` and `gutendocs build`. The static site in `dist/` has no PHP runtime.

The optional `data-gutendocs` and `data-pagefind-*` slots below work with the themes described here.

### How Gutendocs selects a theme

Gutendocs resolves the `"theme"` value in this order:

1. `"gutendocs"` uses `themes/gutendocs/` when that folder is present. When it is absent, Gutendocs uses the bundled theme.
2. Any other slug uses `<paths.themes>/<slug>/` when that folder has a valid `style.css`. The project copy always wins over a stock theme with the same slug. A folder at `<paths.themes>/<slug>` without a valid `style.css` fails before WordPress starts, with an error that names the folder.
3. When no project folder matches, Gutendocs activates the stock WordPress core theme with that slug when the active WordPress release installs it, for example `"twentytwentyfive"`. Gutendocs downloads nothing and does not fall back silently. A missing theme fails at preflight. A child theme whose `Template:` parent is missing also fails at preflight.

Stock core themes depend on the WordPress release, so a stock slug that exists in one release may not exist in another. Pin `"wordpress"` in `gutendocs.json` for a reproducible build, or commit the theme under `themes/<slug>/`. See [Configuration](../configuration/index.md).

```text title="themes/mytheme"
themes/mytheme/
  style.css
  theme.json
  templates/
  parts/
```

### Which themes work

Stock and custom block themes work in edit and build for pages. Local `.woff2` fonts and small stylesheets inlined with `wp_style_add_data(..., 'path', ...)` bundle into `dist/assets/`. WordPress writes Interactivity API modules as `<script type="importmap">` with `<link rel="modulepreload">`, and Gutendocs bundles that output into `dist/assets/` through its static asset pipeline.

One restriction applies to stock post templates. The unmodified Twenty Twenty-Five `single.html` writes author and category archive links and comments markup, and those links fail static build validation. Override `single.html` in a thin child theme or in a project copy of the theme, remove the archive and comment patterns, and add Gutendocs slots only if you want them.

Classic PHP themes work in edit and build. A classic theme has `style.css`, `index.php`, `header.php`, `footer.php`, `page.php`, `single.php`, and `functions.php`. `wp_head()` and `wp_footer()` run, `add_theme_support('title-tag')` produces one managed `<title>`, and `the_post_thumbnail()` produces responsive `srcset` output. Gutendocs enables `post-thumbnails` even when the theme omits that support. Enqueued CSS, JavaScript, and sub-assets bundle, and links from `wp_list_pages()` and `wp_nav_menu()` point to managed routes. `wp_nav_menu()` falls back to page links when no database menu is assigned, because database nav menus reset at the start of every session. The build strips `<link rel="pingback">` and keeps `<link rel="profile" href="https://gmpg.org/xfn/11">`. WordPress forms from `get_search_form()` and `comment_form()` fail static build validation. Note that `comment_form()` renders on posts, where comments default to open, and not on pages, where they default to closed. Use the static alternatives in the plugin section for search and comments.

Hybrid themes work in edit and build. A hybrid theme combines `theme.json`, PHP templates, and block template parts in `block-template-parts` or `parts/*.html`. `theme.json` global styles and enqueued PHP assets bundle together, and `data-gutendocs` slots work inside `parts/*.html`.

Child themes work with both kinds of parent. Put the parent beside the child in `themes/<parent>/`, or name an installed stock parent such as `twentytwentyfive` in the `Template:` header. Parent and child assets load in edit and bundle in build, and child template overrides win over parent templates.

### Reuse an existing website theme

1. Copy the theme into `themes/<slug>/`, or create a thin child theme there with the existing theme as its `Template:` parent. Set `"theme"` to that slug in `gutendocs.json`.
2. Run `gutendocs build`. The build reports static incompatibilities in templates and enqueued assets.
3. Remove archive, author, and category links, WordPress search and comment forms, and external CDN assets from the theme templates and functions. Replace search with Pagefind and forms or comments with links to external services, as described in the static alternatives table.
4. Add semantic wrappers and, only where you want the matching control, the `data-gutendocs` slots below. Wrap the article content in `<article>` or `<main>` so heading IDs, the table of contents, and Pagefind all target the page text. The two mechanisms use different wrappers, as the next section explains, so a `<div>` with only an `.entry-content` class still needs an explicit `data-pagefind-body` for Pagefind.
5. Keep changes in the committed theme files. Customizer settings, Site Editor database edits, menus, and widgets reset between sessions, so move that configuration into `theme.json`, templates, `parts/*.html`, or `functions.php`.

### Slots and content wrappers

Templates define fixed slots in the built pages. Add these attributes so Gutendocs can fill each slot:

| Slot | Markup |
| --- | --- |
| Sidebar | `data-gutendocs="sidebar"` on the container that holds the page navigation. |
| Sidebar toggle | `data-gutendocs-toggle="sidebar"` on the button that opens and closes the sidebar. |
| Table of contents | `data-gutendocs="toc"` on the container that holds the on-page contents list. |
| Previous and next links | `data-gutendocs="prev-next"` on the container that holds the previous and next page cards. |
| Search | `data-gutendocs="search"` on the search control. |
| Pagefind content | `data-pagefind-body` on the element that holds the page text Pagefind should index. |
| Pagefind exclusion | `data-pagefind-ignore` on elements Pagefind should skip, such as repeated headers and footers. |

A template that omits a slot does not get that control filled; nothing breaks. The `sidebar`, `toc`, `prev-next`, and `search` slots are all optional.

Heading IDs and the table of contents are separate from Pagefind content scoping, and they look for different wrappers. Heading IDs and the table of contents target the first matching wrapper: `.gd-prose`, `.wp-block-post-content`, `.entry-content`, `<article>`, or `<main>`. They do not use `data-pagefind-body`. Pagefind scopes indexed content to the first match in this order: an explicit `data-pagefind-body`, `article.gd-article`, a non-nested `<article>`, or `<main>`. Pagefind does not use `.entry-content`, `.wp-block-post-content`, or `.gd-prose`. Outside the article or body target, Pagefind also skips `<header>`, `<nav>`, `<aside>`, and `<footer>`, and it skips any element with `data-pagefind-ignore`.

Wrap article content in `<article>` or `<main>` when you want both mechanisms to work without extra markers. Use `.entry-content` for heading IDs and the table of contents plus an explicit `data-pagefind-body` for Pagefind when the template has no `<article>` or `<main>`.

A template with only `<div>` wrappers and none of the wrappers above gets no automatic heading IDs and no table of contents extraction, and Pagefind indexes the full `<body>` apart from landmarks outside the target. Add a semantic `<main>` or `<article>`, or add `.entry-content` plus an explicit `data-pagefind-body`, to fix that.

## Custom blocks

Put one block in `blocks/<slug>/`. The folder holds a standard WordPress `block.json` and the files WordPress needs to register and render the block. `block.json` is the only block metadata file. A `gutendocs.json` file inside a block folder is rejected. The project `gutendocs.json` in the project root is separate and holds project settings.

WordPress registers each block with `register_block_type()`. WordPress also renders it, in `gutendocs edit` and in `gutendocs build`. Gutendocs converts between Markdown and Gutenberg block markup, and it stages blocks for WordPress. When Gutendocs stages a block, it removes the `gutendocs` object and any `$schema` key from the staged `block.json`. Your source file stays as written.

### Dynamic block with a Markdown directive

This `demo/hint` block has a title and inner blocks. WordPress renders it with `render.php`, so the block needs no saved wrapper markup.

```text title="blocks/hint/"
blocks/hint/
  block.json
  render.php
  editor.js
  style.css
```

```json title="blocks/hint/block.json"
{
  "apiVersion": 3,
  "name": "demo/hint",
  "title": "Hint",
  "category": "text",
  "attributes": {
    "title": { "type": "string", "default": "" }
  },
  "gutendocs": { "directive": "hint" }
}
```

`render.php` receives `$attributes`, `$content`, and `$block`. Use `get_block_wrapper_attributes()` for the wrapper, and escape plain text with `esc_html()`.

```php title="blocks/hint/render.php"
<?php
$title = $attributes['title'] ?? '';
?>
<aside <?php echo get_block_wrapper_attributes(); ?>>
<?php if ( '' !== $title ) : ?>
<strong><?php echo esc_html( $title ); ?></strong>
<?php endif; ?>
<?php echo $content; ?>
</aside>
```

In `editor.js`, edit the title with a plain-text control. `wp.components.TextControl` stores the raw text, so characters such as `<`, `>`, `&`, and quotes stay the same in the editor, the local frontend, and the static HTML. Do not use `RichText` for this attribute, because `RichText` stores HTML and can change those characters before `esc_html()` runs. `save` returns only the inner blocks, because `render.php` adds the wrapper.

```js title="blocks/hint/editor.js"
wp.blocks.registerBlockType('demo/hint', {
  edit: (props) => wp.element.createElement(
    'aside',
    wp.blockEditor.useBlockProps(),
    wp.element.createElement(wp.components.TextControl, {
      label: 'Title',
      value: props.attributes.title || '',
      onChange: (value) => props.setAttributes({ title: value })
    }),
    wp.element.createElement(wp.blockEditor.InnerBlocks)
  ),
  save: () => wp.element.createElement(wp.blockEditor.InnerBlocks.Content)
});
```

WordPress merges `title`, `category`, and `attributes` from `block.json` into this registration, so `editor.js` only supplies `edit` and `save`. Without a sibling `.asset.php`, Gutendocs pre-registers the standard editor globals this file uses: `wp.blocks`, `wp.element`, `wp.blockEditor`, `wp.components`, and `wp.i18n`.

```css title="blocks/hint/style.css"
.wp-block-demo-hint {
  border-left: 3px solid currentColor;
  padding-left: 1rem;
}

.wp-block-demo-hint strong {
  display: block;
  margin-bottom: 0.5rem;
}
```

Write the block in Markdown with its directive:

```markdown
:::hint[Title]
Keep this paragraph.
:::
```

The block builds on the first `gutendocs build`, before you open Gutenberg. Open the page in Gutenberg after that build, edit and save it, and the block loads without a block recovery prompt. Build again to write the updated static HTML.

### Static blocks with save()

Use a static block when the saved markup is the final markup and the block needs no server rendering. This `demo/label` block has only `block.json` and `editor.js`, with no `gutendocs` object and no `render.php`.

```text title="blocks/label/"
blocks/label/
  block.json
  editor.js
```

```json title="blocks/label/block.json"
{
  "apiVersion": 3,
  "name": "demo/label",
  "title": "Label",
  "category": "text",
  "attributes": {
    "text": { "type": "string", "default": "" }
  }
}
```

```js title="blocks/label/editor.js"
wp.blocks.registerBlockType('demo/label', {
  edit: (props) => wp.element.createElement(
    'div',
    wp.blockEditor.useBlockProps(),
    wp.element.createElement(wp.components.TextControl, {
      label: 'Text',
      value: props.attributes.text || '',
      onChange: (value) => props.setAttributes({ text: value })
    })
  ),
  save: (props) => wp.element.createElement(
    'p',
    wp.blockEditor.useBlockProps.save(),
    props.attributes.text || ''
  )
});
```

Insert Label from Gutenberg and save. Gutendocs stores it in Markdown as block comments, and WordPress renders the saved markup in the editor, the local frontend, and the static build.

```markdown
<!-- wp:demo/label {"text":"New"} -->
<p class="wp-block-demo-label">New</p>
<!-- /wp:demo/label -->
```

### Files Gutendocs finds in the block folder

When a field is missing from `block.json` and the file is in the block folder, Gutendocs adds it:

| `block.json` field | File | Disable with `[]` |
| --- | --- | --- |
| `editorScript` | `editor.js` | Yes |
| `style` | `style.css` | Yes |
| `viewScript` | `view.js` | Yes |
| `render` | `render.php` | No |

An explicit field in `block.json` replaces the file in this table for that field. `"editorScript": []`, `"style": []`, and `"viewScript": []` each turn off the matching file. `render` has no empty-array opt-out. Remove `render.php`, or point `render` at another file, when the block should not use it.

Blocks can also use these standard WordPress resource fields, each under the WordPress rules for that field: `script`, `editorStyle`, `viewStyle`, and `viewScriptModule`. Gutendocs also loads a sibling `.asset.php` file for a script when WordPress expects one, for example `editor.asset.php` beside `editor.js`.

Asset paths with `file:./` must point to a file inside the block folder. Gutendocs rejects a path that leaves the folder, a declared file that does not exist, and symlinks. Keep shared PHP, hooks, and post types in a plugin under `plugins/`. Put block-specific server rendering in the block's `render.php`.

### The gutendocs object

Add `gutendocs` to `block.json` only when the block needs a Markdown directive. It can hold these keys, and no others:

| Key | Required | Value |
| --- | --- | --- |
| `directive` | Yes | Lowercase directive slug, such as `"hint"` for `:::hint`. |
| `aliases` | No | Array of other lowercase slugs for the same block. |
| `aliasAttribute` | No | Name of a declared attribute that accepts every slug. |
| `required` | No | Array of declared attribute names that a directive must set. |

Values cannot be `null`, and Gutendocs rejects unknown keys in this object. Directive slugs must be unique across blocks.

The bracket form sets `attributes.title`, so `:::hint[Title]` gives the hint block the title `Title`. The JSON form sets named declared attributes:

```markdown
:::hint {"title": "Title", "tone": "important"}
Keep this paragraph.
:::
```

Use the JSON form only with attributes declared in `block.json`, so add `tone` to `attributes` before using it in this form.

`aliases`, `aliasAttribute`, and `required` shape the same mapping. Declare the attributes they name in `block.json`:

```json
"gutendocs": {
  "directive": "hint",
  "aliases": ["tip-note"],
  "aliasAttribute": "kind",
  "required": ["title"]
}
```

Here `:::tip-note` also creates this block and writes the slug used (`hint` or `tip-note`) into `attributes.kind`. `required` lists attributes a directive must set.

A block with no `gutendocs` object has no directive. Gutendocs keeps its Gutenberg block markup in the Markdown file.
