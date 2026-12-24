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
| `blocks/` | Lightweight Gutendocs block plugins | A custom block with its own editor and front-end assets. Put the Markdown mapping and static HTML settings in `block.json` under `gutendocs`, or use a block-local `gutendocs.json` sidecar instead. |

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
| `block.json` | yes | Block metadata with `apiVersion: 3`, a unique `namespace/name`, title, category, and optional attribute schemas. The namespace cannot be `core/*` or `core-embed/*`. An optional `gutendocs` object in this file holds the Markdown mapping and static output settings. |
| `editor.js` | yes | Registers the block’s edit and save behavior with the editor’s `wp` globals. Gutendocs finds `editor.js` in the block folder automatically, so this file is required by default. It is not required when `editorScript` in `block.json` points to another editor script. Node never executes this file; the editor does. |
| `style.css` | no | Reader-facing styles. Gutendocs loads `style.css` automatically when the file is present and `style` is not declared in `block.json`. |
| `view.js` | no | Front-end script. Gutendocs loads `view.js` automatically when the file is present and `viewScript` is not declared in `block.json`. |
| `gutendocs.json` | no | Block-local sidecar with the Markdown mapping and static output settings, for example `{ "version": 1, "directive": "clue" }`. Use either this file or the `gutendocs` object in `block.json`, not both. Omit both for a block you only insert from the editor. |

Attribute schemas in `block.json` validate what a directive receives. Duplicate block or directive names stop startup and name the offending folder. PHP files and render callbacks are not allowed in `blocks/`; symlinks are rejected. Put PHP in `plugins/` instead.

### Minimal block

Two files make a working mapped block. No `$schema` line, source checkout, or extra setup is required, including for a global Gutendocs install.

```text title="blocks/hint/"
blocks/hint/
  block.json
  editor.js
```

```json title="blocks/hint/block.json"
{
  "apiVersion": 3,
  "name": "demo/hint",
  "title": "Hint",
  "category": "text",
  "gutendocs": { "version": 1, "directive": "hint", "render": {} }
}
```

```js title="blocks/hint/editor.js"
wp.blocks.registerBlockType('demo/hint', {
  edit: () => wp.element.createElement(
    'div',
    wp.blockEditor.useBlockProps(),
    wp.element.createElement(wp.blockEditor.InnerBlocks)
  ),
  save: () => wp.element.createElement(wp.blockEditor.InnerBlocks.Content)
});
```

Write the block in a page with its directive:

```markdown
:::hint
Keep this paragraph.
:::
```

`editor.js` needs no declaration in `block.json`. Add `style.css` or `view.js` to the same folder when you need them. Gutendocs loads each file automatically when it is present and the corresponding field is not declared in `block.json`.

### A clue block

This block adds an aside with a title and a `tone` attribute. Readers see the title in bold, and the tone as a `data-level` attribute you can use for styling. The mapping is in `block.json`, so the block needs no sidecar file.

```text title="blocks/clue/"
blocks/clue/
  block.json
  editor.js
  style.css
  view.js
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
  "gutendocs": {
    "version": 1,
    "directive": "clue",
    "render": {
      "tag": "aside",
      "className": "my-clue",
      "text": { "tag": "strong", "attribute": "title" },
      "data": { "level": "tone" }
    }
  }
}
```

The `render` object in the `gutendocs` section tells `gutendocs build` what HTML to write. It only runs during the build. Node never executes `editor.js`, so the build cannot copy the wrapper from `save()`.

`style.css` and `view.js` need no declarations in `block.json`. Gutendocs loads both files because they are in the block folder.

```css title="blocks/clue/style.css"
.wp-block-my-docs-clue {
  border-left: 3px solid currentColor;
  padding-left: 1rem;
}

.wp-block-my-docs-clue.is-active {
  outline: 2px solid currentColor;
}
```

```js title="blocks/clue/view.js"
document.querySelectorAll('.wp-block-my-docs-clue').forEach((node) => {
  node.addEventListener('click', () => node.classList.toggle('is-active'));
});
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

### Asset overrides and opt-outs

A declared field replaces automatic discovery for that field. Use a single in-folder relative path as a string, or use an array to load files in a set order:

```json
{
  "editorScript": "file:./js/edit.js",
  "style": ["file:./css/base.css", "file:./css/hint.css"]
}
```

With this declaration, Gutendocs loads `js/edit.js` instead of `editor.js`, and it loads `css/base.css` before `css/hint.css`. A field you do not declare still uses automatic discovery, so an undeclared `viewScript` still loads `view.js` when that file is present.

Set an optional field to an empty array to keep a present conventional file from loading:

```json
{
  "style": [],
  "viewScript": []
}
```

`"style": []` suppresses `style.css`, and `"viewScript": []` suppresses `view.js`. `"editorScript": []` is not allowed, because a lightweight block needs an editor entry. Declare `editorScript` with at least one `.js` file, or keep `editor.js` in the block folder and omit the field.

Declared asset paths must stay inside the block folder and start with `file:./`. Gutendocs stops with an error that names the field and path when a declared file is missing or a path points outside the folder.

### Migrate from a sidecar file to block.json

Existing blocks with two files keep working unchanged:

```json title="blocks/clue/block.json (before)"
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

```json title="blocks/clue/gutendocs.json (before)"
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

Migrate in one change:

1. Copy the full object from the block-local `gutendocs.json` into `block.json` under the key `"gutendocs"`.
2. Delete the block-local `gutendocs.json` in the same change.
3. Delete `editorScript`, `style`, and `viewScript` declarations that only repeat `editor.js`, `style.css`, and `view.js`. Keep custom paths, ordered arrays, and empty-array opt-outs.
4. Leave the project-level `gutendocs.json` in the project root unchanged. That file holds project settings, not block mappings.

```json title="blocks/clue/block.json (after)"
{
  "apiVersion": 3,
  "name": "my-docs/clue",
  "title": "Clue",
  "category": "design",
  "attributes": {
    "title": { "type": "string", "default": "" },
    "tone": { "type": "string" }
  },
  "gutendocs": {
    "version": 1,
    "directive": "clue",
    "render": {
      "tag": "aside",
      "className": "my-clue",
      "text": { "tag": "strong", "attribute": "title" },
      "data": { "level": "tone" }
    }
  }
}
```

A block must have one mapping source. If `block.json` has a `gutendocs` object and the same block folder still has a `gutendocs.json` file, Gutendocs stops and names both files. Remove the inline object or the block-local sidecar to fix the conflict.

Blocks with no mapping keep working as markup-only blocks. A block with `block.json` and `editor.js` but no `gutendocs` object and no block-local `gutendocs.json` has no directive, and the build keeps its saved markup.

Upgrade note: `style.css` and `view.js` files that sat undeclared in `blocks/<slug>/` were ignored before automatic discovery. Those files now load when `style` or `viewScript` is omitted. Add `"style": []` or `"viewScript": []` to `block.json` to keep a present file disabled.

### Gutendocs conventions and WordPress metadata

These conventions are Gutendocs-only:

- The `gutendocs` object in `block.json`, with `version`, `directive`, and the optional `render` object.
- Automatic discovery of `editor.js`, `style.css`, and `view.js` when the corresponding field is omitted.
- The optional authoring schema at `src/blocks/block.schema.json` in the Gutendocs package, for editor validation of the `gutendocs` object and the asset rules on this page.

The rest of `block.json` is standard WordPress block metadata. When Gutendocs registers the block in WordPress, it removes the `gutendocs` object and any `$schema` key, writes resolved `file:./...` asset paths for discovered and declared files, and keeps the other WordPress fields as written. Gutendocs writes this standard metadata to its staged copy and does not change your source `block.json`.

Two top-level WordPress keys need care. Root `"render"` is reserved by WordPress for a PHP template path, so Gutendocs rejects it in `blocks/`. Use `gutendocs.render` in `block.json`, or `render` in a block-local sidecar, for the static HTML wrapper. Root `"version"` is the WordPress block version string. It stays separate from `gutendocs.version`, which is the Gutendocs mapping version and is currently `1`.

The authoring schema is optional. With a project-local install, a block at `blocks/hint/block.json` can point an editor at it by adding `"$schema": "../../node_modules/@presswow/gutendocs/src/blocks/block.schema.json"` as a top-level key in `block.json`. Adjust the relative path when the block folder is not two levels below the project root. A global install needs no `$schema` line at all, and the minimal example on this page works without one.

### The render object

The render object has the same keys in both mapping forms. In `block.json` it is `gutendocs.render`; in a block-local sidecar it is `render` in `gutendocs.json`. All keys in the render object are optional.

- `tag` is the wrapper element: `div` (the default), `aside`, `section`, `article`, or `blockquote`.
- `className` adds your classes after the generated `wp-block-<namespace>-<name>` class. In the example, `wp-block-my-docs-clue` comes first, then `my-clue`.
- `text` writes one declared string attribute as plain text before the inner content. `tag` here can be `strong`, `span`, `em`, `small`, `p`, or `h2` to `h6`. The build omits the element when the attribute is empty.
- `data` maps attribute names to `data-*` names without the `data-` prefix. Above, `tone` becomes `data-level`. Any declared attribute that `text` or `data` does not use becomes a `data-<kebab-key>` attribute on its own, so `hintLevel` becomes `data-hint-level`. The suffixes `gd`, `gutendocs`, `wp`, and `pagefind`, and suffixes that start with one of those words followed by a hyphen, are reserved and rejected.

If you omit the render object, the build still writes a wrapper: a `div` with the generated `wp-block-<namespace>-<name>` class and the automatic `data-*` attributes. It also prints a warning that it used those defaults. Write `"render": {}` in a sidecar, or `"gutendocs": { "version": 1, "directive": "hint", "render": {} }` in `block.json`, to accept the defaults without the warning.

Blocks with no mapping, meaning no `gutendocs` object in `block.json` and no block-local `gutendocs.json`, keep their saved markup in the build, as before. Blocks that need PHP or server-side output still belong in `plugins/`.
