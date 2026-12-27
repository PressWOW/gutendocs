# Creating custom blocks in Gutendocs

## Contents

1. [With the CLI (default)](#with-the-cli-default)
2. [Without the CLI: dynamic block (`render.php`)](#without-the-cli-dynamic-block-renderphp)
3. [Static `save()` blocks without a directive](#static-save-blocks-without-a-directive)
4. [`block.json` rules and asset auto-discovery](#blockjson-rules-and-asset-auto-discovery)

## With the CLI (default)

When the `gutendocs` CLI is available, run:

```sh
gutendocs scaffold block <slug>
```

`<slug>` must be lowercase, start with a letter (`[a-z][a-z0-9-]*`), and not collide with existing blocks or reserved directive slugs. The CLI creates `block.json`, `render.php`, zero-build `editor.js`, and `style.css` under `<paths.blocks>/<slug>/`, ready to use in Markdown as `:::<slug>[Title]` and edit in Gutenberg without a build step.

Verify after editing: run `gutendocs check`, `gutendocs build`, and open/edit/save/reopen the page in Gutenberg (`gutendocs edit`) to confirm zero block recovery.

## Without the CLI: dynamic block (`render.php`)

When creating a custom block manually without the CLI, put four files in `blocks/<slug>/` (or `<paths.blocks>/<slug>/`). No build tool is required, and the block builds cleanly on the first `gutendocs build` before Gutenberg ever opens.

`blocks/hint/block.json` (`$schema` and auto-discovered asset fields are omitted):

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

`blocks/hint/render.php`:

```php
<?php
defined( 'ABSPATH' ) || exit;
$title = isset( $attributes['title'] ) ? (string) $attributes['title'] : '';
?>
<aside <?php echo get_block_wrapper_attributes(); ?>>
<?php if ( $title !== '' ) : ?>
  <strong><?php echo esc_html( $title ); ?></strong>
<?php endif; ?>
<?php echo $content; ?>
</aside>
```

`blocks/hint/editor.js` (zero-build; without a sibling `.asset.php`, Gutendocs pre-registers `wp.blocks`, `wp.element`, `wp.blockEditor`, `wp.components`, and `wp.i18n`):

```js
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

`blocks/hint/style.css`:

```css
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

Use it in Markdown (`[Title]` maps to `attributes.title`; multiple attributes use JSON like `:::hint {"title": "..."}`):

```markdown
:::hint[Keep media nearby]
Store images next to the page and link them with relative paths.
:::
```

Key dynamic-block rules:
- Return `h(InnerBlocks.Content)` in `save()` for blocks with inner blocks, or `save: () => null` when there are no inner blocks (never wrap with `useBlockProps.save()` when `render.php` outputs the wrapper).
- For plain-text attributes escaped with `esc_html()` in `render.php`, use a plain-text control in `editor.js` (`<input type="text">` or `wp.components.TextControl`, not `RichText`) so `<`, `>`, `&`, and quotes stay identical across Gutenberg, preview, and static HTML.

## Static `save()` blocks without a directive

If a custom block does not need `render.php` or a Markdown directive:
1. Omit `"gutendocs"` and `render.php`.
2. Return static wrapper markup using `useBlockProps.save()` from `save()` in `editor.js`.
3. Author the block in Markdown using its original Gutenberg block markup (`<!-- wp:site/my-block --> ... <!-- /wp:site/my-block -->`).

## `block.json` rules and asset auto-discovery

- `block.json` is the only block metadata file. Block-local `gutendocs.json` files and root-level mapping keys in `block.json` fail validation.
- Use a unique lowercase `namespace/name` (never `core/*` or `core-embed/*`). No symlinks and no paths escaping the block folder.
- Auto-discovered files when omitted in `block.json`:
  - `editor.js` -> `editorScript` (disable with `[]`)
  - `style.css` -> `style` (disable with `[]`)
  - `view.js` -> `viewScript` (disable with `[]`)
  - `render.php` -> `render` (no `[]` opt-out)
- Explicit `file:./...` paths work for standard WordPress resource fields (`render`, `editorScript`, `script`, `viewScript`, `style`, `editorStyle`, `viewStyle`, `viewScriptModule`, plus sibling `.asset.php`).
- Optional `"gutendocs"` object allows only four keys (no `null` values, no unknown keys, no `"source"` attributes on mapped blocks, no duplicate or reserved directive slugs):
  - `directive` (required lowercase slug)
  - `aliases` (optional array of lowercase slugs)
  - `aliasAttribute` (optional declared attribute accepting every slug)
  - `required` (optional array of declared attribute names)
- Gutendocs strips `"gutendocs"` and `"$schema"` when staging `block.json` for WordPress without modifying your source file.
