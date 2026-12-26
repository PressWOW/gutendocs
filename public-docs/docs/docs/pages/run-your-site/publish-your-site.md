---
# docs-goal: Export static HTML with gutendocs build, choose an output folder, and upload to any static host.
# docs-audience: Site maintainers and developers
# docs-proficiency: intermediate
title: Publish your site
order: 20
parent: run-your-site/index
seo:
  description: Export static HTML with gutendocs build, configure paths.output or --output, and transfer the built folder to your host.
---

Saving in Gutenberg updates the Markdown file on disk. `gutendocs build` is the single command that exports static HTML, CSS, JavaScript, images, and Pagefind search files. Upload that built folder to any static host with `rsync`, your host CLI, or your CI workflow.

## 1. Export the static site

Run `gutendocs build` from your project root:

```sh title="build.sh"
gutendocs build
```

Output destination priority is:

1. `--output <folder>` (or `--output=<folder>`) for a single run, without modifying `gutendocs.json` or touching `dist/` / `paths.output`.
2. `paths.output` in `gutendocs.json`.
3. `dist/` inside the project root (default).

Both `paths.output` and `--output <folder>` accept a project subdirectory or an external dedicated folder such as `../site-output` or an absolute path.

```sh title="build-custom-output.sh"
gutendocs build --output ../site-output
```

To make a custom output folder the default for the project, set `paths.output` in `gutendocs.json`:

```json title="gutendocs.json"
{
  "version": 1,
  "title": "My docs",
  "paths": {
    "output": "../site-output"
  }
}
```

Gutendocs protects project/home/filesystem roots, `.git/`, `.gutendocs/`, symlinks, source folders, and unrelated non-build files from cleanup.

## 2. Transfer the built folder to your host

Transfer the contents of the built folder with any external tool your host supports. For example, over SSH with `rsync`:

```sh title="upload-rsync.sh"
# Dry run first
rsync -a --delete --dry-run dist/ user@docs.example.com:/var/www/docs/

# Upload after checking the dry run
rsync -a --delete dist/ user@docs.example.com:/var/www/docs/
```

If your host stores server-only files such as `.htaccess` in the webroot, exclude them or omit `--delete`. After uploading, open your `siteUrl` in a browser and confirm the updated pages appear.

## Migrating from gutendocs deploy

`gutendocs deploy` and the `"deploy"` block in `gutendocs.json` have been removed. To migrate an existing project:

1. Remove `"deploy"` from `gutendocs.json`.
2. Optionally set `paths.output` in `gutendocs.json` (or pass `--output <folder>` to `gutendocs build`).
3. Transfer the exported folder with `rsync` or your host uploader.

For output path rules and build flags, see [Configuration](../configuration/index.md#paths) and [CLI reference](../getting-started/cli-reference.md#publish-a-site).
