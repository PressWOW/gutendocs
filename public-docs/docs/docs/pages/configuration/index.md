---
title: Configuration
order: 20
---

One file configures a project: `gutendocs.json` in the project root. `gutendocs init` writes only the two required fields. Add the rest as you need them, because every other field has a default and unknown keys are rejected with an error that names the key.

```json title="gutendocs.json"
{
  "version": 1,
  "title": "Gutendocs Docs",
  "deploy": {
    "live": {
      "plugin": "rsync",
      "options": { "host": "hetzner", "path": "~/public_html/docs.gutendocs.com" }
    }
  }
}
```

## Required fields

| Field | Type | Meaning |
| --- | --- | --- |
| `version` | number | Config format version. Must be `1`. |
| `title` | string | Site title. Must be a nonblank string. |

## Optional fields

::::tabs
:::tab {"label":"wordpress"}
Set `wordpress` to `"latest"` (the default) to use the current stable WordPress, or pin an exact release such as `"6.8.1"`. Only exact stable version numbers are accepted, never branch names like `nightly`. WordPress is fetched when you edit or build; it is never stored in your project.
:::
:::tab {"label":"theme"}
Set `theme` to the slug of a folder inside your themes directory (default `themes/`). The default is `"gutendocs"`, the bundled theme. A custom theme is a pure block theme: `style.css`, `theme.json`, `templates/`, and `parts/`, with no PHP.
:::
:::tab {"label":"paths"}
Use `paths` to move the standard folders. Each key you omit keeps its default, so `{ "paths": { "docs": "content" } }` moves only the content folder.
:::
::::

### paths

| Key | Default | Holds |
| --- | --- | --- |
| `paths.docs` | `docs` | Markdown type folders (`pages/`, `posts/`) and their assets. |
| `paths.plugins` | `plugins` | WordPress plugins to install and activate for edit and build. |
| `paths.themes` | `themes` | Block themes. The active one is selected by `theme`. |
| `paths.blocks` | `blocks` | Lightweight Gutendocs block plugins. See [Extending Gutendocs](../extending/index.md). |
| `paths.output` | `dist` | Static build output and the input for `gutendocs deploy`. |

Paths must be relative folders inside the project. Absolute paths, `..` segments, and an output folder that overlaps any input folder are rejected before anything runs.

### postTypes

Folders under `docs/` map to content types. `pages` and `posts` are built in. Add your own under `postTypes`, keyed by folder name:

```json title="gutendocs.json"
{
  "version": 1,
  "title": "Docs",
  "postTypes": {
    "guides": { "type": "guide", "label": "Guides", "hierarchical": true }
  }
}
```

| Field | Meaning |
| --- | --- |
| `type` | WordPress post type key: lowercase letters, digits, underscores, or hyphens, at most 20 characters, and unique across your types. |
| `label` | Plural display label, for example in wp-admin. |
| `hierarchical` | Optional boolean, default `false`. Set `true` for page-like types that use `parent` ordering. |

The folder names `pages` and `posts` are reserved and cannot be redefined.

### deploy

`deploy` maps target names to adapters. Each target needs a `plugin` slug and an `options` object, and the adapter validates those options before any build or upload starts.

| Adapter | Required options | Notes |
| --- | --- | --- |
| `folder` | `path` | Copies the build to a local folder that resolves outside the project root (relative or absolute). Optional `exclude`. |
| `rsync` | `host`, `path` | Uploads over SSH with an installed `rsync`. Optional `user`, `port`, and `exclude`. |
| `sftp` | `host`, `path` | Uploads with a built-in SSH client, no `rsync` install needed. Optional `user`, `port`, `concurrency` (1–16, default 4), and `exclude`. |

```json title="gutendocs.json"
{
  "version": 1,
  "title": "Docs",
  "deploy": {
    "default": { "plugin": "folder", "options": { "path": "../site" } },
    "live": { "plugin": "sftp", "options": { "host": "example.com", "path": "/var/www/docs", "user": "deploy" } }
  }
}
```

:::danger[Never put credentials in gutendocs.json]
Passwords and keys in config get committed to Git. The deploy adapters read credentials from your SSH agent, SSH key files, or environment variables instead, and Gutendocs refuses plaintext secrets in deploy options.
:::

Project-specific adapters live in `deploy-plugins/<slug>/index.mjs` and receive the same contract as the built-ins. See [Extending Gutendocs](../extending/index.md).

Next: [Authoring](../authoring/index.md).
