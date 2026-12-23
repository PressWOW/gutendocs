---
title: Extending Gutendocs
order: 50
---

There are four extension points, ordered by how much machinery each one carries. Start with the lightest one that does the job. Project code is trusted code: Gutendocs runs what you put in these folders, so review extensions like you review your own application code.

| Folder | Extension point | Use it for |
| --- | --- | --- |
| `blocks/` | Lightweight Gutendocs block plugins | A custom block with a Markdown shortcut, without writing a WordPress plugin. |
| `themes/` | Block themes | Your own reading experience instead of the bundled theme. |
| `plugins/` | WordPress plugins | Anything that needs PHP, WordPress hooks, or server-side behavior during edit and build. |
| `deploy-plugins/` | Deploy adapters | Publishing somewhere the built-in `folder`, `rsync`, and `sftp` adapters do not reach. |

If you moved the standard folders with `paths` in `gutendocs.json`, these folders move with them. `deploy-plugins/` always sits in the project root.

## Lightweight block plugins

One folder per block under `blocks/<slug>/`. No plugin header, no PHP, and no build step. A block plugin contains:

| File | Required | Purpose |
| --- | --- | --- |
| `block.json` | yes | Block metadata with `apiVersion: 3`, a unique `namespace/name`, title, category, attribute schemas, and `editorScript` pointing at `file:./editor.js`. |
| `editor.js` | yes | Registers the block's edit and save behavior with the editor's `wp` globals. Node never executes this file; the editor does. |
| `style.css` | no | Reader-facing styles, referenced as `style` in `block.json`. |
| `view.js` | no | Front-end script, referenced as `viewScript` in `block.json`. |
| `gutendocs.json` | no | Markdown mapping, for example `{ "version": 1, "directive": "clue" }`. Omit it for a block you only insert from the editor. |

With a directive mapping, authors write `:::clue` in Markdown and get your block. Attribute schemas in `block.json` validate what the directive receives. Duplicate block names or directive names fail startup with the offending folder named. Put PHP in `plugins/` instead; PHP files inside `blocks/` are rejected.

## Themes

The active theme is the `theme` slug in `gutendocs.json`, resolved inside your themes folder. A Gutendocs theme is a pure block theme with no PHP:

```text title="themes/mytheme"
themes/mytheme/
  style.css
  theme.json
  templates/
  parts/
```

Start from the bundled theme's structure and change what readers see: layout, type, color, and which slots the templates offer for the sidebar, table of contents, previous/next links, and search. A template that omits a slot simply does not get that control filled; nothing breaks.

## WordPress plugins

Folders in `plugins/` are discovered by their WordPress plugin headers, then installed and activated in dependency order for both `gutendocs edit` and `gutendocs build`. Missing dependencies and activation errors fail with the plugin name. Use a real plugin when you need WordPress hooks, custom post behavior, or server-side rendering during editing and building. Readers of the static site never run this code, so a feature that needs a live backend at read time needs a static fallback in the exported HTML.

## Deploy plugins

A deploy adapter is a folder `deploy-plugins/<slug>/index.mjs` with a default export:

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

The contract every adapter receives:

- `root` is an absolute, read-only snapshot of the finished build.
- `files` is a sorted list of relative POSIX paths, each with its size in bytes and SHA-256 digest.
- `dryRun` means report the planned changes and write nothing.
- Deletion intent arrives only from the `--delete` command-line flag, never from committed config.
- Credentials come from the environment, SSH agent, or key files. Log through the provided logger; secrets are redacted for you, but never put a credential in `gutendocs.json` in the first place.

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

Cloud targets are the expected use for deploy plugins. The adapter contract keeps them out of rendering: an adapter moves finished files and cannot change what the build produced.

Next: [Agent Skill](../agent-skill/index.md).
