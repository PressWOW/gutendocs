---
title: Your first build
order: 10
parent: getting-started/index
seo:
  description: Add a second page, run gutendocs check, build the site with gutendocs build, and preview the result with gutendocs preview.
---

Before starting, finish [Getting started](index.md) so you have a project with a home page. Here you add a second page, check it, build the site, and open the result locally.

## Add a page

Create `docs/pages/guide.md` next to `index.md`:

```md title="docs/pages/guide.md"
---
title: Guide
order: 10
---

## Overview

Back to the [home page](index.md).
```

Every page needs YAML frontmatter with at least a `title`. The `order` field controls where the page sits among its siblings in the sidebar. Link to other pages with relative `.md` links, the same paths you see in your file tree. Gutendocs rewrites them to the final URLs and fails the build if a target does not exist, so you can't publish a broken link.

## Check before you build

Run `gutendocs check` before you build:

```sh title="check.sh"
gutendocs check
```

The check reads `gutendocs.json` and the frontmatter in your pages. It also checks internal links and heading anchors, local images and assets, aliases, round-trip integrity, and local block configs. It does not start WordPress, write files, or use the network, and it usually finishes in under a second.

Suppose the link back to the home page in `guide.md` points to a file that does not exist:

```md title="docs/pages/guide.md"
---
title: Guide
order: 10
---

## Overview

This page links back to the start of the site.

Back to the [home page](missing.md).
```

The check reports the file, line, and column that need attention:

```text title="check-error.txt"
docs/pages/guide.md:10:25: error [broken-link] target="missing.md" Broken internal link "missing.md": destination document does not exist. Fix: Update the link to an existing document route or relative Markdown file.
Checked 2 documents. 1 error, 0 warnings.
```

The home page is `index.md` in the same folder, so change the link to `[home page](index.md)`. Run the check again:

```text title="check-clean.txt"
Checked 2 documents. 0 errors, 0 warnings.
```

A clean check returns exit code `0`. Warnings also return `0`, and errors return `1`, so you can run `gutendocs check` in CI and stop the job before a broken page reaches a build.

## Build and preview

Build the site:

```sh title="build.sh"
gutendocs build
```

The first build fetches the current WordPress release, so it may run for a while with no output before it prints a line like `Built N pages, M assets, indexed N pages -> dist/`.

Open `dist/`. Each page becomes a folder with an `index.html`, so `guide.md` is served at `/guide/`. The home page `docs/pages/index.md` is served at `/`. Images get resized copies with a `srcset`, and the search index is written to the same folder.

Each page’s `<head>` includes a title and social card tags. A description appears only if you set one for the page or in `gutendocs.json`. When you publish, set `siteUrl` in `gutendocs.json` to add canonical URLs and, by default, a link to `sitemap.xml` in `robots.txt`. To include the Guide page in RSS feeds, also add `feed: true` to its frontmatter. See [Configuration](../configuration/index.md).

Preview the build:

```sh title="preview.sh"
gutendocs preview
```

`gutendocs preview` serves the files in `dist/` directly, or the folder set in `paths.output` if you changed it in `gutendocs.json`. It does not start WordPress. It prints a local URL and opens it in your browser:

```text title="preview-output.txt"
Gutendocs preview ready (serving dist/)
Local:   http://127.0.0.1:<port>/
Network: http://<host>:<port>/
```

The default host is `0.0.0.0`, so the preview also prints a `Network:` URL. Other devices on your local network or Tailscale tailnet can open that URL while the preview runs. Use `--port N` to pick a port, `--host HOST` to bind a different address, and `--no-open` if you do not want a browser window to open. Stop the preview with `Ctrl+C`.

Open the `/guide/` page, follow the link back to the home page, and try the search. The preview also serves the built redirect stubs as they were generated, so an old URL kept in `aliases` still lands on its new page. A missing path returns a real HTTP `404` response, with your built `404.html` when you have one. It does not fall back to the home page.

## When you need to rebuild

`gutendocs preview` serves the static files that are already in `dist/`. It does not watch `docs/` and it does not rebuild the site for you.

If `dist/` does not exist, or it has no built files yet, the preview stops with an error that tells you to run `gutendocs build` first.

After you edit a Markdown file, an image, or `gutendocs.json`, the preview keeps showing the previous build. Run `gutendocs build` again and refresh your browser to see the change.

## Keep drafts private

Set `status: draft` in a page's frontmatter to keep it out of a normal build. `gutendocs build --include-drafts` builds drafts too. That is useful when you want to read a draft locally, and it needs care before you share a preview.

Because the preview binds `0.0.0.0` by default, anyone who can reach the `Network:` URL can read every page in the build, including drafts. When the build used `--include-drafts`, the preview reads `.gutendocs/build-manifest.json`, prints this warning, and adds `includes drafts` to its ready line:

```text title="preview-draft-warning.txt"
Warning: Previewing a draft build (--include-drafts). Draft pages are included and must not be deployed.
Gutendocs preview ready (serving dist/, includes drafts)
```

To read a draft build on your own machine only, bind the preview to loopback:

```sh title="preview-private.sh"
gutendocs preview --host 127.0.0.1
```

With `--host 127.0.0.1`, the preview prints only the `Local:` URL and does not advertise a `Network:` URL. Before you share a preview URL or deploy the site, run a clean `gutendocs build` without `--include-drafts` and check that the draft warning is gone.

## What to commit

Commit `gutendocs.json` and everything under `docs/`. Leave `dist/` and `.gutendocs/` out of Git, since `init` already added both to `.gitignore`. Your repository then holds the full source of the site, and anyone can rebuild it from scratch with `gutendocs build`.
