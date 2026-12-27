---
# docs-goal: Build one custom block from block.json with native WordPress rendering, build from Markdown first, then edit and save in Gutenberg.
# docs-audience: Single reader
# docs-proficiency: Advanced; knows WordPress block basics
title: Create a custom block
order: 10
parent: customize/index
seo:
  description: Scaffold a dynamic WordPress custom block with gutendocs scaffold block, build from Markdown first, then edit and save it in Gutenberg.
---

Build a custom WordPress block with a title, inner blocks, and a Markdown directive in a starter project created in [Getting started](../getting-started/index.md) (`gutendocs init my-docs`). No build tool is required, and the block renders on your first `gutendocs build` before Gutenberg ever opens.

## 1. Scaffold the block

Run the scaffold command in `my-docs/`:

```sh title="Scaffold a block"
gutendocs scaffold block hint
```

The command creates 4 native files under `paths.blocks/<slug>/` (default `blocks/hint/`). It never edits `gutendocs.json` and never overwrites an existing folder. The generated files are:

```text title="blocks/hint/"
blocks/hint/
  block.json
  render.php
  editor.js
  style.css
```

`block.json` is the only metadata file. Gutendocs auto-discovers `render.php`, `editor.js`, and `style.css` in the same folder and leaves your source `block.json` untouched:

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

`render.php` renders the block in both `gutendocs edit` and `gutendocs build`. Use `get_block_wrapper_attributes()` for the block wrapper and `esc_html()` to escape plain-text attributes:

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

`editor.js` registers the Gutenberg editor view. Because `render.php` outputs the `<aside>` wrapper at render time, `save()` returns only `InnerBlocks.Content` with no wrapper element. Use a plain-text control (`<input type="text">` or `wp.components.TextControl`) instead of `RichText` for attributes escaped with `esc_html()` so characters such as `<`, `>`, `&`, and quotes stay identical across Gutenberg, local preview, and static HTML:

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

Without a sibling `.asset.php`, Gutendocs pre-registers `wp.blocks`, `wp.element`, `wp.blockEditor`, `wp.components`, and `wp.i18n`.

Add styling in `style.css`:

```css title="blocks/hint/style.css"
.wp-block-site-hint {
  margin: 1.5rem 0;
  padding: 1rem 1.25rem;
  border-left: 4px solid currentColor;
  background: rgba(127, 127, 127, 0.08);
}
.wp-block-site-hint > strong {
  display: block;
  margin-bottom: 0.5rem;
}
```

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

To inspect the exported static site in `dist/` (separate from `gutendocs preview`, which opens the local WordPress site), serve `dist/` over local HTTP in a second terminal (for example with Python 3, if available):

```sh title="Serve dist/ locally over HTTP"
python3 -m http.server 8000 --bind 127.0.0.1 --directory dist
```

Open the address the HTTP server prints in your browser (`8000` above; see [Host the built site](../run-your-site/host-the-built-site.md)). On the exported page, confirm the Hint block shows the bold title `Keep media nearby`, the paragraph below it, and the left border and shading from `style.css`. If you inspect the HTML source in `dist/index.html`, the wrapper is `<aside class="wp-block-site-hint">`.

## 4. Edit and save in Gutenberg

Open the local editor:

```sh title="Open WordPress admin"
gutendocs edit
```

Use the printed `Local:` address and open the WordPress Pages list (`/wp-admin/edit.php?post_type=page`).

1. Open **My Docs**. The Hint block loads in Gutenberg with no block recovery prompt.
2. Change the Hint title input from `Keep media nearby` to `Media & files`.
3. Click **Save**.

Open `docs/pages/index.md` on disk. The directive updates cleanly with no HTML entity drift:

```md title="docs/pages/index.md"
:::hint[Media & files]
Store images next to the page and link them with relative paths.
:::
```

## 5. Rebuild and verify

Run `gutendocs build` in your project terminal, then reload the page in your browser from the local HTTP server serving `dist/` to confirm the exported static page shows `Media & files` with the updated title and styling. You can also check the live local WordPress site separately with **View Page** in Gutenberg or `gutendocs preview`.

## Reproduce this block with a coding agent

With the global skill installed (`gutendocs skill install --global` to `~/.agents/skills/gutendocs/`), ask your coding agent to run `gutendocs scaffold block <slug>` for a new block, then verify it with `gutendocs check`, `gutendocs build`, and `gutendocs edit`.

For the full `block.json` auto-discovery table, `aliases`, `aliasAttribute`, `required`, and static `save()` blocks without `render.php`, see [Extending Gutendocs](../extending/index.md#custom-blocks).
