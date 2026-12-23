---
title: Your first build
order: 10
parent: getting-started/index
seo:
  description: Add a second page, link it to the home page, run gutendocs build, and read the output in dist/ before you preview it.
---

Before starting, finish [Getting started](index.md) so you have a project with a home page. Here you add a second page, link the two pages together, and read the build output.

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

Every page needs YAML frontmatter with at least a `title`. The `order` field controls where the page sits among its siblings in the sidebar. Link to other pages with relative `.md` links, the same paths you see in your file tree. Gutendocs rewrites them to the final URLs and fails the build if a target doesn’t exist, so you can’t publish a broken link.

## Build and look at the output

```sh title="first-build.sh"
gutendocs build
```

The first build fetches the current WordPress release, so it may run for a while with no output before it prints a line like `Built N pages, M assets, indexed N pages -> dist/`.

Open `dist/`. Each page becomes a folder with an `index.html`, so `guide.md` is served at `/guide/`. The home page `docs/pages/index.md` is served at `/`. Images get resized copies with a `srcset`, and the search index is written to the same folder.

Each page’s `<head>` includes a title and social card tags. A description appears only if you set one for the page or in `gutendocs.json`. When you publish, set `siteUrl` in `gutendocs.json` to add canonical URLs and, by default, a link to `sitemap.xml` in `robots.txt`. To include the Guide page in RSS feeds, also add `feed: true` to its frontmatter. See [Configuration](../configuration/index.md).

Preview the build over HTTP:

```sh title="preview.sh"
python3 -m http.server -d dist
```

Open the `/guide/` page at the local URL printed in your terminal (port 8000 by default for Python), follow the link back to the home page, and try the search. On a machine without Python, `npx serve dist` does the same job.

:::note[Excluding drafts]
Set `status: draft` in a page’s frontmatter to keep it out of the build. `gutendocs build --include-drafts` builds drafts too, which is handy for a preview, not for production.
:::

## What to commit

Commit `gutendocs.json` and everything under `docs/`. Leave `dist/` and `.gutendocs/` out of Git, since `init` already added both to `.gitignore`. Your repository then holds the full source of the site, and anyone can rebuild it from scratch with `gutendocs build`.
