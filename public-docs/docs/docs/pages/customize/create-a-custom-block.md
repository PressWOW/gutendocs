---
# docs-goal: Scaffold one custom block from block.json, render it from Markdown on first build, then edit and save it in Gutenberg.
# docs-audience: Single reader
# docs-proficiency: Advanced; knows WordPress block basics
title: Create a custom block
order: 10
parent: customize/index
seo:
  description: Scaffold a dynamic WordPress custom block with gutendocs scaffold block, check and build from Markdown first, then edit and save it in Gutenberg.
---

Create a custom WordPress block with a title, inner blocks, and a Markdown directive inside a starter project (`gutendocs init my-docs`). No JavaScript bundler is required, and the block renders on your first `gutendocs build` before Gutenberg ever opens.

## 1. Scaffold the block

From inside `my-docs/`, run:

```sh title="Scaffold a block"
gutendocs scaffold block hint
```

This creates four native auto-discovered files under `blocks/hint/` (`block.json`, `render.php`, `editor.js`, and `style.css`) for the block `site/hint`, without editing `gutendocs.json`.

## 2. Use the directive in Markdown

Add the `:::hint` directive to `docs/pages/index.md` (`[...]` maps to `attributes.title`):

```md title="docs/pages/index.md"
:::hint[Keep media nearby]
Store images next to the page and link them with relative paths.
:::
```

## 3. Check and build from Markdown first

Validate offline, then build the static site before opening Gutenberg:

```sh title="Check custom block"
gutendocs check
```

```sh title="Build static site"
gutendocs build
```

Serve `dist/` over local HTTP in a second terminal to inspect the exported static page (separate from `gutendocs preview`, which opens the local WordPress site):

```sh title="Serve dist/ locally over HTTP"
python3 -m http.server 8000 --bind 127.0.0.1 --directory dist
```

Open the address printed by the server. The exported page shows the Hint block with the bold title `Keep media nearby`, the paragraph below it, and the left border and shading from `style.css` (`<aside class="wp-block-site-hint">` in `dist/index.html`).

## 4. Edit and save in Gutenberg

Start the local editor:

```sh title="Start the local editor"
gutendocs edit
```

Open the printed `Local:` link to the list of pages (**Pages** in the WordPress sidebar).

1. Click the page title **My Docs**. The Hint block loads in Gutenberg with no block recovery prompt.
2. Change the Hint title input from `Keep media nearby` to `Media & files`.
3. Click **Save** (`Ctrl+S` or `Cmd+S`).

![Gutenberg editor on My Docs with the custom Hint block edited to Media & files and saved, showing the Page updated notice and Page / Hint breadcrumb.](custom-block-editor.png)

[Open full-size custom block editor screenshot](custom-block-editor.png)

Open `docs/pages/index.md` on disk. The directive updates cleanly with no HTML entity drift:

```md title="docs/pages/index.md"
:::hint[Media & files]
Store images next to the page and link them with relative paths.
:::
```

Run `gutendocs build` again and reload your local HTTP server serving `dist/` to see `Media & files` on the exported page.

## 5. Customize the generated files

`block.json` is the sole metadata file; Gutendocs auto-discovers `render.php`, `editor.js`, and `style.css` in the same folder:

```json title="blocks/hint/block.json"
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

`render.php` renders the block in `edit`, `preview`, and `build` using `get_block_wrapper_attributes()` and `esc_html()`:

```php title="blocks/hint/render.php"
<?php
$title = isset( $attributes['title'] ) ? (string) $attributes['title'] : '';
?>
<aside <?php echo get_block_wrapper_attributes(); ?>>
<?php if ( $title !== '' ) : ?>
  <strong><?php echo esc_html( $title ); ?></strong>
<?php endif; ?>
<?php echo $content; ?>
</aside>
```

`editor.js` registers the Gutenberg view (`save()` returns only `InnerBlocks.Content` because `render.php` outputs the `<aside>` wrapper; without `.asset.php`, Gutendocs pre-registers `wp.blocks`, `wp.element`, `wp.blockEditor`, `wp.components`, and `wp.i18n`):

```js title="blocks/hint/editor.js"
(() => {
  const { createElement: h } = wp.element;
  const { InnerBlocks, useBlockProps } = wp.blockEditor;
  wp.blocks.registerBlockType('site/hint', {
    edit: ({ attributes, setAttributes }) =>
      h('aside', useBlockProps(),
        h('input', {
          type: 'text',
          'aria-label': 'Hint title',
          placeholder: 'Hint title',
          value: attributes.title || '',
          onChange: (event) => setAttributes({ title: event.target.value }),
        }),
        h(InnerBlocks),
      ),
    save: () => h(InnerBlocks.Content),
  });
})();
```

Edit `blocks/hint/style.css` to adjust spacing, borders, or colors. With the global agent skill installed (`gutendocs skill install --global`), you can also ask your coding agent to run `gutendocs scaffold block <slug>` and customize the four files.

For the full `block.json` auto-discovery table, `aliases`, `aliasAttribute`, `required`, and static `save()` blocks without `render.php`, see [Extending Gutendocs](../extending/index.md#custom-blocks).
