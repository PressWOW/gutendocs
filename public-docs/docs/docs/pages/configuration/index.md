---
title: Configuration
order: 20
---

One file configures a project: `gutendocs.json` in the project root. `gutendocs init` writes only the two required fields. Add other fields as you need them; every optional field has a default. Unknown keys are rejected with an error that names the key.

```json title="gutendocs.json"
{
  "version": 1,
  "title": "My docs",
  "deploy": {
    "local-copy": {
      "plugin": "folder",
      "options": { "path": "../site-output" }
    }
  }
}
```

## Required fields

| Field | Type | Meaning |
| --- | --- | --- |
| `version` | number | Config format version. Must be `1`. |
| `title` | string | Site title. Must be non-blank. |

## Optional fields

::::tabs
:::tab {"label":"wordpress"}
Set `wordpress` to `"latest"` (the default) to use the current stable WordPress release, or pin an exact release such as `"6.8.1"`. Apart from `"latest"`, only exact stable version numbers are accepted, never branch names like `nightly`. WordPress is fetched when you edit or build; it isn’t stored in your project.
:::
:::tab {"label":"theme"}
Set `theme` to the slug of a folder inside your themes folder. The slug `"gutendocs"` selects the bundled theme, a pure block theme: `style.css`, `theme.json`, `templates/`, and `parts/`, with no PHP.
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

All paths must be relative and stay inside the project. Absolute paths and `..` segments are rejected before anything runs. No path may overlap `.git/` or `.gutendocs/`, and configured folders must be distinct from each other. Input folders may be nested inside each other. Only the output folder must stay separate from every input folder, including `deploy-plugins/`.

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
| `type` | WordPress post type key: lowercase letters, digits, underscores, or hyphens, at most 20 characters, and unique across your types. WordPress core post type names cannot be reused. |
| `label` | Plural display label, for example in wp-admin. |
| `hierarchical` | Optional boolean, default `false`. Set to `true` for page-like types that use `parent` ordering. |

Folder keys must use lowercase ASCII letters, digits, and hyphens (`[a-z0-9-]`), with no leading, trailing, or consecutive hyphens. The folder names `pages`, `page`, `posts`, and `post` are reserved and cannot be redefined.

### deploy

`deploy` maps target names to adapters. Each target needs a `plugin` slug and an `options` object, and the adapter validates those options before any build or upload starts. Target names must use lowercase ASCII letters, digits, and hyphens (`[a-z0-9-]`), with no leading, trailing, or consecutive hyphens. Running `gutendocs deploy` with no target name uses the target named `default`.

All three built-in adapters accept an optional `exclude` option: an array of POSIX globs matched against files in the build output.

| Adapter | Required options | Notes |
| --- | --- | --- |
| `folder` | `path` | Copies the build to a local folder. |
| `rsync` | `host`, `path` | Uploads over SSH with an installed `rsync`. Optional `user` and `port`. |
| `sftp` | `host`, `path` | Uploads with a built-in SSH client; no `rsync` installation needed. Optional `user`, `port`, and `concurrency` (1 to 16, default 4). |

The `folder` adapter needs a `path` outside the project root. The path must not overlap any `paths.*` folder and cannot be the filesystem root.

For `rsync`, `host` accepts a hostname, an IP address, or an alias from your SSH config. Its `path` must start with `/` or `~/` and cannot be `/`, `~`, or `~/` on its own. It reads these environment variables when set: `SSH_AUTH_SOCK`, `GUTENDOCS_SSH_CONFIG`, `GUTENDOCS_SSH_KNOWN_HOSTS`, `GUTENDOCS_SSH_KEY_FILE`, `GUTENDOCS_RSYNC_BIN`, and `GUTENDOCS_SSH_BIN`. The adapter connects with `BatchMode=yes` and `StrictHostKeyChecking=yes`, so the server host key must be in your `known_hosts` file.

`sftp` follows the same `host` and `path` rules as `rsync`. It reads these environment variables when set: `SSH_AUTH_SOCK`, `GUTENDOCS_SSH_CONFIG`, `GUTENDOCS_SSH_KNOWN_HOSTS`, `GUTENDOCS_SSH_USER`, `GUTENDOCS_SSH_KEY_FILE`, `GUTENDOCS_SSH_PRIVATE_KEY`, and `GUTENDOCS_SSH_PASSPHRASE`. It verifies the server host key against `known_hosts` and rejects unknown hosts.

```json title="gutendocs.json"
{
  "version": 1,
  "title": "Docs",
  "deploy": {
    "default": { "plugin": "folder", "options": { "path": "../site-output" } },
    "docs-server": { "plugin": "sftp", "options": { "host": "docs.example.com", "path": "/var/www/docs", "user": "deploy" } }
  }
}
```

Don’t set `options.delete` in `gutendocs.json`; Gutendocs rejects it. Pass `--delete` on the command line instead. It removes only files recorded in `.gutendocs/deploy-state/<target>.json` from earlier deploys.

:::danger[Never put credentials in gutendocs.json]
Passwords and keys in config get committed to Git. The deploy adapters read credentials from your SSH agent, SSH key files, or environment variables instead, and Gutendocs rejects plaintext passwords, keys, and tokens in deploy options.
:::

Project-specific adapters live in `deploy-plugins/<slug>/index.mjs` and implement the same contract as the built-ins. See [Extending Gutendocs](../extending/index.md).
