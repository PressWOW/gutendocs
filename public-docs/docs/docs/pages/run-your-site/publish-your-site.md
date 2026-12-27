---
# docs-goal: Build dist/, inspect the exported site locally, upload safely to a host, and use custom output folders when needed.
# docs-audience: Single reader
# docs-proficiency: Intermediate
title: Publish your site
order: 20
parent: run-your-site/index
seo:
  description: Export static HTML to dist/ with gutendocs build, inspect the built site locally, upload safely with rsync, or choose a custom output folder.
---

Saving in Gutenberg updates the Markdown file on disk; it does not update static output. Run `gutendocs build` to validate your project and export a static site ready for any host.

## 1. Build `dist/`

From the project root, run:

```sh title="Build static site"
gutendocs build
```

Gutendocs validates the project once and writes static HTML, CSS, JavaScript, resized images, and the Pagefind search index into `dist/`:

```text title="Typical dist/ output"
dist/
  index.html
  assets/
  pagefind/
  robots.txt
  sitemap.xml        (when siteUrl is set)
```

## 2. Inspect `dist/` locally

Serve `dist/` over local HTTP to check built links and Pagefind search before uploading (opening `dist/index.html` over `file://` breaks relative routes and search, and `gutendocs preview` shows the local WordPress site rather than `dist/`):

```sh title="Inspect dist/ over local HTTP"
python3 -m http.server 8000 --bind 127.0.0.1 --directory dist
```

Open the address printed by the server, test navigation and search, then stop the server with `Ctrl+C`.

## 3. Dry-run and upload `dist/`

:::warning[Before you upload]
- Never upload output built with `gutendocs build --include-drafts`. Run a plain `gutendocs build` first so unpublished pages stay out of production.
- Do not pass `--delete` until you review a dry run and exclude host-only files such as `.htaccess`.
:::

Start with a dry run to see what will transfer:

```sh title="Dry-run upload with rsync"
rsync -a --dry-run dist/ user@docs.example.com:/var/www/docs/
```

When the file list looks right, upload without `--delete`:

```sh title="Upload built site with rsync"
rsync -a dist/ user@docs.example.com:/var/www/docs/
```

To prune removed files from the host, check deletions in a dry run first with host-only files excluded, then remove `--dry-run`:

```sh title="Dry-run pruning upload with exclusions"
rsync -a --delete --exclude=/.htaccess --dry-run dist/ user@docs.example.com:/var/www/docs/
```

## Export to a custom folder

To write somewhere other than `dist/`, Gutendocs checks output targets in this order:

1. `--output <folder>` (or `--output=<folder>`) for a single run, without changing `gutendocs.json` or touching `dist/`:

```sh title="Export to a custom folder"
gutendocs build --output ../site-output
```

2. `paths.output` in `gutendocs.json` for a project default; see [Configuration](../configuration/index.md#paths).
3. `dist/` inside the project root.

Both `--output` and `paths.output` accept a project subfolder or a dedicated external folder, while refusing to clean roots, `.git/`, `.gutendocs/`, symlinks, source folders, or directories holding unrelated files. Upload the same folder you exported.

For hosting requirements and subpaths, see [Host the built site](host-the-built-site.md). For all `build` flags, see [CLI reference](../getting-started/cli-reference.md#build-options).
