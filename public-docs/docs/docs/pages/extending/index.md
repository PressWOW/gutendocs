---
title: Extending Gutendocs
order: 50
---

Gutendocs has four extension points. Project code is trusted code: Gutendocs runs what you put in these folders, so review extensions as you review your own application code.

| Folder | Extension point | Use it for |
| --- | --- | --- |
| `plugins/` | WordPress plugins | Anything that needs PHP, WordPress hooks, or server-side behavior during edit and build. |
| `deploy-plugins/` | Deploy adapters | Publishing somewhere the built-in `folder`, `rsync`, and `sftp` adapters do not reach. |
| `themes/` | Block themes | Your own layout, typography, and styling instead of the bundled theme. |
| `blocks/` | Lightweight Gutendocs block plugins | A custom block with its own editor and front-end assets. Read the v1 limit below before you rely on one in a static build. |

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
| `gutendocs.json` | no | Markdown mapping, for example `{ "version": 1, "directive": "clue" }`. Omit it for a block you only insert from the editor. |

Attribute schemas in `block.json` validate what a directive receives. Duplicate block or directive names stop startup and name the offending folder. PHP files and `render` callbacks are not allowed in `blocks/`; symlinks are rejected. Put PHP in `plugins/` instead.

### Current v1 limit

In v1, a custom block in `blocks/` renders in a static build only when the page already contains its explicit block markup, for example `<!-- wp:your-namespace/your-block -->...<!-- /wp:your-namespace/your-block -->`. Even so, the build enqueues `style.css` and `view.js` for blocks in use.

A Markdown directive mapping in `gutendocs.json` doesn’t render your block’s wrapper HTML or directive attributes during `gutendocs build`. Writing `:::clue` outputs only the directive’s inner paragraphs. If you need a wrapper, attributes, or server-side output in the static site, write explicit block markup in the page, or add a small WordPress plugin in `plugins/` with a `render_block` filter that adds the wrapper during build. Don’t rely on `:::clue` alone for a published page until this limit is lifted.
