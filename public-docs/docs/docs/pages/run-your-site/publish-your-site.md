---
# docs-goal: Configure a deploy target, run dry runs, publish safely, and use --delete carefully.
# docs-audience: Site maintainers and developers
# docs-proficiency: intermediate
title: Publish your site
order: 20
parent: run-your-site/index
seo:
  description: Configure folder, rsync, or sftp deploy targets in gutendocs.json, check changes with --dry-run, and publish safely with gutendocs deploy.
---

Saving in Gutenberg updates the Markdown file on disk. `gutendocs build` writes static files to `dist/`. `gutendocs deploy` copies or uploads those files to a target. That deploy step is what puts the site on a host.

## 1. Start with a local folder target

Add a deploy target under `deploy` in `gutendocs.json`. A local `folder` target copies the static site to a directory outside your project so you can test the full deploy flow safely:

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

If you name a target `default`, running `gutendocs deploy` with no target argument uses it automatically.

## 2. Run a dry run first

Check what will be copied or uploaded before writing anything:

```sh title="deploy-dry-run.sh"
gutendocs deploy local-copy --dry-run
```

If you already ran `gutendocs build` and want to preview that exact build without rebuilding, pass `--skip-build`:

```sh title="deploy-skip-build.sh"
gutendocs deploy local-copy --dry-run --skip-build
```

`--skip-build` verifies `.gutendocs/build-manifest.json` and rejects builds created with `--include-drafts`.

## 3. Publish the site

After checking the dry run output, run the live deploy:

```sh title="deploy.sh"
gutendocs deploy local-copy
```

## Removing stale files with --delete

By default, deploys add and update files without deleting old ones. Pass `--delete` on the command line to remove files that Gutendocs published to that target in an earlier deploy and that are no longer in the build.

:::danger[Check --dry-run before using --delete]
Run `gutendocs deploy <target> --delete --dry-run` first and inspect the removal list. `--delete` requires prior tracked deploy state in `.gutendocs/deploy-state/<target>.json` and fails on a first deploy or after changing target destination or plugin. Never put `"delete"` inside `gutendocs.json`.
:::

## Remote servers: rsync and sftp

Gutendocs includes two SSH-based adapters for publishing directly to a server:

| Adapter | When to use it | Required options |
| --- | --- | --- |
| `rsync` | Fast incremental transfers when `rsync` and SSH are installed locally. | `host`, `path` (plus optional `user`, `port`, `exclude`) |
| `sftp` | Pure Node.js SSH uploads when `rsync` is not available. | `host`, `path` (plus optional `user`, `port`, `concurrency`, `exclude`) |

Both verify server host keys against `known_hosts` and reject plaintext passwords, keys, or tokens in `gutendocs.json`. Supply credentials through your SSH agent, SSH key files, or environment variables.

### Example: publish over sftp

Add an `sftp` target with the server host, the remote path, and the SSH user. Keep passwords and keys out of this file:

```json title="gutendocs.json"
{
  "deploy": {
    "production": {
      "plugin": "sftp",
      "options": { "host": "docs.example.com", "path": "/var/www/docs", "user": "deploy" }
    }
  }
}
```

Run the dry run, check the file list, then deploy:

```sh title="deploy-production.sh"
gutendocs deploy production --dry-run
gutendocs deploy production
```

After the deploy, open the address in `siteUrl` in a browser and check that the changed pages show the new content.

For every deploy option, environment variable, and redirect setting, see [Configuration](../configuration/index.md#deploy) and [CLI reference](../getting-started/cli-reference.md#publish-a-site). To publish to a destination not covered by the built-in adapters, see [Deploy plugins](../extending/index.md#deploy-plugins).
