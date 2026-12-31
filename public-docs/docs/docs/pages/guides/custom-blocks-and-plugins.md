---
# docs-prior-knowledge: Has a working project; comfortable reading HTML, CSS, JavaScript, or PHP as needed for WordPress extensions.
# docs-task: Add custom Gutenberg blocks and local WordPress plugins to a Gutendocs project.
# docs-goal: Scaffold and register a custom block under blocks/, choose between static save() blocks and dynamic render.php blocks, use the block in Gutenberg and Markdown, and install local WordPress plugins under plugins/ without breaking static export.
# docs-scope: gutendocs scaffold block walkthrough with editor screenshot, block.json, render.php, Markdown directive mapping, installing plugins under paths.plugins, plugin activation order, and static-build limits.
# docs-out-of-scope: Comprehensive WordPress Block API reference or theme styling.
title: Custom blocks and plugins
order: 60
seo:
  description: Scaffold a custom Gutenberg block with block.json and render.php or a static save() function, use it in Gutenberg and Markdown, and install local WordPress plugins that still build to static HTML.
---

Add a custom Gutenberg block when the built-in blocks do not cover a pattern that your site repeats. Add a local WordPress plugin when you need WordPress behavior during editing that a block or theme does not provide. Both are plain files in your project, and both must still produce pages that Gutendocs can export as static HTML.

## Before you start

Open a working Gutendocs project in your terminal. You need a text editor for the block and plugin files, and you need to read HTML, CSS, JavaScript, or PHP when the extension you add uses them.

If you have not created a project yet, complete [Getting started](../getting-started/index.md) first. For every `gutendocs.json` key that this guide mentions, see [Configuration](../reference/configuration.md).

## Choose a block type

Gutendocs custom blocks use the standard WordPress block model, so the first choice is how WordPress produces the block markup.

| Type | How it renders | Use it when |
| --- | --- | --- |
| Dynamic | `render.php` runs in WordPress each time the page renders | The output depends on attributes or inner blocks at render time |
| Static | `save()` in `editor.js` stores the final markup when you save | The markup is fixed once the editor has set it |

The scaffold creates a dynamic block. That is the right starting point for most documentation blocks because `render.php` prints the wrapper markup, and Gutenberg only stores the inner content. Switch to a static block only when you do not need PHP at render time and you do not need a Markdown directive.

For the full WordPress rules behind these choices, see the [WordPress Block Editor Handbook](https://developer.wordpress.org/block-editor/).

## Scaffold a block

From your project root, run this command. Replace `hint` with your block slug.

```sh
gutendocs scaffold block hint
```

The slug must start with a lowercase letter and contain only lowercase letters, digits, and interior hyphens. The command stops with an error if the folder already exists, so pick a new slug or remove the old folder first.

Gutendocs creates four files under `blocks/hint/`, or under the folder that `paths.blocks` sets in `gutendocs.json`:

| File | Job |
| --- | --- |
| `block.json` | Declares the block name, title, attributes, and Markdown directive |
| `render.php` | Prints the frontend markup for the dynamic block |
| `editor.js` | Registers the block in Gutenberg without a build step |
| `style.css` | Styles the block in the editor and on the published page |

You do not run a separate build tool for these files. Gutendocs finds `editor.js`, `style.css`, and `render.php` next to `block.json` automatically. Run `gutendocs check` after you scaffold, and fix any error that names the new folder before you edit the files.

## Read block.json

The scaffold writes this `block.json` for the `hint` example:

```json
{
  "apiVersion": 3,
  "name": "site/hint",
  "title": "Hint",
  "category": "text",
  "attributes": {
    "title": { "type": "string", "default": "" }
  },
  "gutendocs": {
    "directive": "hint"
  }
}
```

Three parts matter when you adapt the scaffold:

- `name` is `site/hint`. Every custom block needs a unique lowercase `namespace/name` pair, and you cannot use the `core/` or `core-embed/` namespaces.
- `attributes.title` holds the text that you set in the title field. Declare every attribute that `editor.js` or `render.php` uses, because Gutendocs rejects attributes that `block.json` does not declare on a directive-mapped block.
- `gutendocs.directive` is `hint`, so Markdown can use the block as `:::hint`. Gutendocs removes the `gutendocs` object before it gives `block.json` to WordPress. Your source file keeps the `gutendocs` object.

Keep `block.json` as the only metadata file in the block folder. A block-local `gutendocs.json` file or extra mapping keys in `block.json` fail validation. If you rename the directive, keep it a lowercase slug and make sure no other block or built-in directive already uses it.

## Use the block in Gutenberg

Start the editor and insert the new block on a page:

1. Run `gutendocs edit` and open a page.
2. In the top bar, select `+`, or on an empty line, enter `/`.
3. Search for **Hint** and select it.
4. In the title field, enter a title.
5. Inside the block, add the body content.
6. Select **Save** and wait until **Save** clears.

The screenshot shows the scaffolded **Hint** block after a save. Its title field is above the body text inside the block, and the breadcrumb at the bottom reads **Page** / **Hint**, so you can see which block you selected.

![Gutenberg editor with a Hint block selected. Its title field is above body text inside the block, the breadcrumb at the bottom reads Page and Hint, and a Page updated notice confirms the save.](./assets/custom-block-editor.png)

If Gutenberg reports an invalid block or a recovery prompt after you change `editor.js` or `render.php`, undo your last change to the block files and save again. A mismatch between the markup that `save()` stores and the markup that WordPress expects causes that prompt.

## Use the block in Markdown

Because `block.json` sets `gutendocs.directive`, you can write the same block directly in a Markdown file:

```markdown
:::hint[Keep media nearby]
Store images next to the page and link them with relative paths.
:::
```

The text in brackets maps to `attributes.title`. Write the body between the opening and closing fences as ordinary Markdown, and Gutendocs stores it as the block inner content. To set more than one attribute, use the JSON form that the [Markdown, directives, and markup](../reference/markdown-and-directives.md) reference describes.

Save in one place at a time. If Gutenberg has the page open with unsaved edits, save there before you edit the Markdown file, as [Edit in Gutenberg](./edit-in-gutenberg.md) describes.

## Make the block static

When you want `save()` to store the final markup and the block does not need a directive, convert the scaffold to a static block:

1. Delete `render.php` from the block folder.
2. Remove the `gutendocs` object from `block.json`.
3. In `editor.js`, change `save()` so it returns the wrapper markup with `useBlockProps.save()` instead of `h(InnerBlocks.Content)`.

A static `save()` looks like this in outline:

```js
save: ({ attributes }) =>
  h('aside', useBlockProps.save(), attributes.title),
```

Without a directive, you author a static block in Markdown with its Gutenberg block markup:

```markdown
<!-- wp:site/hint {"title":"Keep media nearby"} -->
<aside class="wp-block-site-hint">Keep media nearby</aside>
<!-- /wp:site/hint -->
```

Keep the dynamic form when you want the `:::hint` directive or when PHP should build the wrapper. In a dynamic block, `save()` must return `h(InnerBlocks.Content)` for a block with inner blocks, or `null` when it has none. Do not wrap that return value in `useBlockProps.save()`, because `render.php` already prints the wrapper through `get_block_wrapper_attributes()`.

One editing rule keeps dynamic blocks consistent across the editor, the preview, and the static output. When `render.php` escapes an attribute with `esc_html()`, edit that attribute with a plain text field such as an `<input type="text">` or a `TextControl` component. A rich-text field can store markup that PHP escapes on output, so the published text can differ from what the editor shows.

## Install a local plugin

Place each WordPress plugin in its own folder under `plugins/`, or under the folder that `paths.plugins` sets. A minimal plugin needs one top-level PHP file with a `Plugin Name:` header:

```text
plugins/
└── my-plugin/
    └── my-plugin.php
```

```php
<?php
/**
 * Plugin Name: My Plugin
 */
```

Gutendocs activates every plugin it finds this way during `gutendocs edit`, `gutendocs preview`, and `gutendocs build`. Keep exactly one file with a `Plugin Name:` header in each plugin folder. Gutendocs stops with an error that names the folder when a plugin folder has no such file, or has two of them.

Order matters when one plugin depends on another. Add a `Requires Plugins:` header that lists the folder slugs of the plugins that must load first:

```php
<?php
/**
 * Plugin Name: My Plugin Extension
 * Requires Plugins: my-plugin
 */
```

Gutendocs reads those headers and activates the required plugins before the plugins that depend on them. Gutendocs stops when a requirement is missing or circular, so install every required plugin in the same `plugins/` folder and resolve any circular dependency before you run the command again.

## Keep plugins inside static limits

The published site has no WordPress or PHP runtime. A plugin can register blocks, settings, or editor behavior for the local session, but the pages it affects must still export cleanly.

`gutendocs build` fails when the exported HTML depends on a live WordPress endpoint. That includes links or forms that point to `/wp-admin/`, `admin-ajax.php`, `/wp-json/`, `?rest_route=`, `wp-login.php`, `xmlrpc.php`, or `wp-comments-post.php`, and forms that submit to an external address. Replace those controls before you build:

- Swap a live form for a link to a published contact page or an external service page.
- Swap a dynamic endpoint call for content that Gutendocs can render into the page at build time, such as a block with `render.php`.
- Keep administration links out of page content, because readers of the static site have no admin session to open.

Run `gutendocs check`, then `gutendocs build`, after you add a plugin. Open the output in `dist/` through the local preview flow in [Build and host](./build-and-host.md) and confirm that the pages your plugin affects still render without WordPress.

## Next steps

- Look up every `paths` and plugin-related key in [Configuration](../reference/configuration.md).
- Read the [WordPress Block Editor Handbook](https://developer.wordpress.org/block-editor/) when you need the full block API.
- Change the site design instead of adding a block when the need is visual only, with [Customize themes](./customize-themes.md).
