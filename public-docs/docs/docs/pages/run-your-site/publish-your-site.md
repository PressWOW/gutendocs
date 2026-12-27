---
# docs-goal: Export static HTML with gutendocs build, pick the output folder, run a safe dry run, and upload to a host.
# docs-audience: Single reader
# docs-proficiency: Intermediate
title: Publish your site
order: 20
parent: run-your-site/index
seo:
  description: Export static HTML with gutendocs build, choose an output folder via --output or paths.output, dry-run uploads safely, and transfer files to your host.
---

Saving in Gutenberg updates the Markdown file on disk. `gutendocs build` is the single command that validates the project and exports static HTML, CSS, JavaScript, responsive images, and a Pagefind search index.

## 1. Export the static site

Run `gutendocs build` from the project root:

```sh title="Build static site"
gutendocs build
```

Gutendocs chooses the output folder in this order:

1. `--output <folder>` (or `--output=<folder>`) for a single run, without modifying `gutendocs.json` or touching `dist/` or `paths.output`.
2. `paths.output` in `gutendocs.json`.
3. `dist/` inside the project root (default).

Both `--output` and `paths.output` accept a project subdirectory or an external dedicated folder (such as `../site-output` or an absolute path). Gutendocs refuses to clean project, home, or filesystem roots, `.git/`, `.gutendocs/`, symlinks, input folders, or directories holding unrelated non-build files.

To set a custom default output folder in `gutendocs.json`, see [Configuration](../configuration/index.md#paths).

## 2. Dry-run and upload to your host

:::warning[Before you upload]
- Never upload output built with `gutendocs build --include-drafts`. Run a plain `gutendocs build` first so unpublished pages stay out of production.
- Do not pass `--delete` until you have checked a dry run and excluded any host-only files (such as `.htaccess`) that live in the remote webroot.
:::

Upload the exact folder you exported in step 1. The commands below upload the default `dist/` folder.

Start with a safe dry run to verify which files will transfer:

```sh title="Dry-run upload with rsync"
rsync -a --dry-run dist/ user@docs.example.com:/var/www/docs/
```

Once the dry run looks right, upload without `--delete`:

```sh title="Upload built site with rsync"
rsync -a dist/ user@docs.example.com:/var/www/docs/
```

### Optional: export to another folder or prune removed files

If you exported to a custom folder with `--output ../site-output`, point `rsync` at that same folder (`../site-output/`):

```sh title="Export to a custom folder"
gutendocs build --output ../site-output
```

```sh title="Dry-run upload of the custom folder"
rsync -a --dry-run ../site-output/ user@docs.example.com:/var/www/docs/
```

To remove files from the host that no longer exist in your build, verify the deletions in a dry run first and exclude any host-only files such as `.htaccess`:

```sh title="Dry-run pruning upload with exclusions"
rsync -a --delete --exclude=/.htaccess --dry-run dist/ user@docs.example.com:/var/www/docs/
```

Remove `--dry-run` only after checking the list of files to be deleted.

For serving requirements, subpaths, and redirect handling, see [Host the built site](host-the-built-site.md). For all `build` flags, see [CLI reference](../getting-started/cli-reference.md#build-options).
