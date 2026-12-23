---
title: Extending Gutendocs
order: 50
seo:
  description: Add custom blocks, themes, WordPress plugins, and deploy adapters to a Gutendocs project, with the contract each one follows.
---

Gutendocs has four extension points. Project code is trusted code: Gutendocs runs what you put in these folders, so review extensions as you review your own application code.

| Folder | Extension point | Use it for |
| --- | --- | --- |
| `plugins/` | WordPress plugins | Anything that needs PHP, WordPress hooks, or server-side behavior during edit and build. |
| `deploy-plugins/` | Deploy adapters | Publishing somewhere the built-in `folder`, `rsync`, and `sftp` adapters do not reach. |
| `themes/` | Block themes | Your own layout, typography, and styling instead of the bundled theme. |
| `blocks/` | Lightweight Gutendocs block plugins | A custom block with its own editor and front-end assets. Add a `render` object to its `gutendocs.json` to control the static HTML. |

If you moved the standard folders with `paths` in `gutendocs.json`, `plugins/`, `themes/`, and `blocks/` move with them. `deploy-plugins/` always stays in the project root.

## WordPress plugins

Folders in `plugins/` are discovered by their WordPress plugin headers, then installed and activated in dependency order for both `gutendocs edit` and `gutendocs build`. Each plugin subfolder must contain exactly one top-level `.php` file with a `Plugin Name:` header. A `Requires Plugins:` header lists sibling plugin folder slugs that must load first. Missing dependencies and activation errors stop the run and report the plugin name.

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

## Deploy plugins

A deploy adapter is an ES module at `deploy-plugins/<slug>/index.mjs` with a default export:

```js title="deploy-plugins/<slug>/index.mjs"
export default {
  version: 1,
  validate(options) {
    // Throw an actionable error for options this adapter cannot use.
  },
  async deploy({ root, files, options, dryRun, signal, log }) {
    // Upload the listed files from root, or throw on failure.
  },
};
```

How the adapter contract works:

- `root` is an absolute, read-only snapshot of the finished build.
- `files` is a list of `{ path, size, sha256 }` entries sorted by relative POSIX path, with `size` in bytes and a SHA-256 digest.
- `dryRun` means report the planned changes and write nothing.
- `options.delete` is a boolean set only by the `--delete` command-line flag, never from committed config. It tells your adapter that deletion was requested. Unlike the built-in adapters, a custom adapter receives no list of files to delete, so it must work out which previously deployed files are in scope and delete them itself.
- Credentials come from the environment, SSH agent, or key files. Log through the provided `log` function; secrets are redacted for you, but never put a credential in `gutendocs.json`.

The default export can also have a `resolveDestinationKey(options, context)` method. Gutendocs uses its return value to track which deployed files belong to a target in `.gutendocs/deploy-state/`, which `--delete` uses to decide what to remove later. Without it, Gutendocs derives the key from the target options.

Custom adapter slugs cannot use the built-in names `folder`, `rsync`, or `sftp`. Symlinks inside a deploy plugin folder are rejected.

Select the adapter by slug in a deploy target, exactly like a built-in:

```json title="gutendocs.json"
{
  "version": 1,
  "title": "Docs",
  "deploy": {
    "staging": { "plugin": "my-cloud", "options": { "bucket": "docs-staging" } }
  }
}
```

Use deploy plugins for cloud targets. An adapter moves finished files and cannot change what the build produced.

## Themes

The active theme is the `theme` slug in `gutendocs.json`, resolved inside your themes folder. Use a pure block theme (zero PHP):

```text title="themes/mytheme"
themes/mytheme/
  style.css
  theme.json
  templates/
  parts/
```

Start from the bundled theme’s structure and change what readers see: layout, type, and color. Templates define fixed slots in the built pages. Add these attributes so Gutendocs can fill each slot:

| Slot | Markup |
| --- | --- |
| Sidebar | `data-gutendocs="sidebar"` on the container that holds the page navigation. |
| Sidebar toggle | `data-gutendocs-toggle="sidebar"` on the button that opens and closes the sidebar. |
| Table of contents | `data-gutendocs="toc"` on the container that holds the on-page contents list. |
| Previous and next links | `data-gutendocs="prev-next"` on the container that holds the previous and next page cards. |
| Search | `data-gutendocs="search"` on the search control. |
| Pagefind content | `data-pagefind-body` on the element that holds the page text Pagefind should index. |
| Pagefind exclusion | `data-pagefind-ignore` on elements Pagefind should skip, such as repeated headers and footers. |

A template that omits a slot does not get that control filled; nothing breaks.

## Lightweight block plugins

One folder per block under `blocks/<slug>/`. No plugin header, no PHP, and no build step. A block plugin contains:

| File | Required | Purpose |
| --- | --- | --- |
| `block.json` | yes | Block metadata with `apiVersion: 3`, a unique `namespace/name`, title, category, and attribute schemas. The namespace cannot be `core/*`. |
| `editor.js` | yes | Registers the block’s edit and save behavior with the editor’s `wp` globals. Reference it in `block.json` as the literal `"file:./editor.js"`. Node never executes this file; the editor does. |
| `style.css` | no | Reader-facing styles, referenced in `block.json` as the literal `"file:./style.css"`. |
| `view.js` | no | Front-end script, referenced in `block.json` as the literal `"file:./view.js"`. |
| `gutendocs.json` | no | Markdown mapping and static output, for example `{ "version": 1, "directive": "clue" }`. Omit it for a block you only insert from the editor. |

Attribute schemas in `block.json` validate what a directive receives. Duplicate block or directive names stop startup and name the offending folder. PHP files and render callbacks are not allowed in `blocks/`; symlinks are rejected. Put PHP in `plugins/` instead.

### A clue block

This block adds an aside with a title and a `tone` attribute. Readers see the title in bold, and the tone as a `data-level` attribute you can use for styling.

```text title="blocks/clue/"
blocks/clue/
  block.json
  editor.js
  style.css
  view.js
  gutendocs.json
```

```json title="blocks/clue/block.json"
{
  "apiVersion": 3,
  "name": "my-docs/clue",
  "title": "Clue",
  "category": "design",
  "attributes": {
    "title": { "type": "string", "default": "" },
    "tone": { "type": "string" }
  },
  "editorScript": "file:./editor.js",
  "style": "file:./style.css",
  "viewScript": "file:./view.js"
}
```

The `render` object in `gutendocs.json` tells `gutendocs build` what HTML to write. It only runs during the build. Node never executes `editor.js`, so the build cannot copy the wrapper from `save()`.

```json title="blocks/clue/gutendocs.json"
{
  "version": 1,
  "directive": "clue",
  "render": {
    "tag": "aside",
    "className": "my-clue",
    "text": { "tag": "strong", "attribute": "title" },
    "data": { "level": "tone" }
  }
}
```

In the editor, `edit()` previews the aside and provides the attribute controls. `save()` returns only the inner content, because WordPress stores the attributes in the block comment and `render` adds the wrapper again during the build.

```js title="blocks/clue/editor.js"
wp.blocks.registerBlockType('my-docs/clue', {
  edit: (props) => wp.element.createElement(
    'aside',
    wp.blockEditor.useBlockProps({ className: 'my-clue' }),
    wp.element.createElement('input', {
      'aria-label': 'Clue title',
      placeholder: 'Title',
      value: props.attributes.title || '',
      onChange: (event) => props.setAttributes({ title: event.target.value }),
    }),
    wp.element.createElement('input', {
      'aria-label': 'Clue tone',
      placeholder: 'Tone',
      value: props.attributes.tone || '',
      onChange: (event) => props.setAttributes({ tone: event.target.value || undefined }),
    }),
    wp.element.createElement('strong', null, props.attributes.title || ''),
    wp.element.createElement(wp.blockEditor.InnerBlocks)
  ),
  save: () => wp.element.createElement(wp.blockEditor.InnerBlocks.Content)
});
```

Write the block in a page with a directive. The short form puts the title in brackets:

```markdown
:::clue[Secret Hint]
This is inside the custom clue directive.
:::
```

Use JSON when you set more than one attribute:

```markdown
:::clue {"title": "Secret Hint", "tone": "important"}
This is inside the custom clue directive.
:::
```

The build writes this HTML and loads `style.css` and `view.js` for pages that use the block:

```html
<aside class="wp-block-my-docs-clue my-clue" data-level="important"><strong>Secret Hint</strong><p>This is inside the custom clue directive.</p></aside>
```

### The render object

All keys in `render` are optional.

- `tag` is the wrapper element: `div` (the default), `aside`, `section`, `article`, or `blockquote`.
- `className` adds your classes after the generated `wp-block-<namespace>-<name>` class. In the example, `wp-block-my-docs-clue` comes first, then `my-clue`.
- `text` writes one declared string attribute as plain text before the inner content. `tag` here can be `strong`, `span`, `em`, `small`, `p`, or `h2` to `h6`. The build omits the element when the attribute is empty.
- `data` maps attribute names to `data-*` names without the `data-` prefix. Above, `tone` becomes `data-level`. Any declared attribute that `text` or `data` does not use becomes a `data-<kebab-key>` attribute on its own, so `hintLevel` becomes `data-hint-level`. The suffixes `gd`, `gutendocs`, `wp`, and `pagefind`, and suffixes that start with one of those words followed by a hyphen, are reserved and rejected.

If you omit `render`, the build still writes a wrapper: a `div` with the generated `wp-block-<namespace>-<name>` class and the automatic `data-*` attributes. It also prints a warning that it used those defaults. Write `"render": {}` to accept the defaults without the warning.

Blocks without `gutendocs.json` keep their saved markup in the build, as before. Blocks that need PHP or server-side output still belong in `plugins/`.
