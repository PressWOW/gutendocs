---
title: Your first build
order: 10
parent: getting-started/index
---

This page assumes you ran the steps in [Getting Started](index.md) and have a project with a home page. Here you add a second page, link the two pages together, and read the build output.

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

Every page needs YAML frontmatter with at least a `title`. The `order` field controls where the page sits among its siblings in the sidebar. Link to other pages with relative `.md` links, the same paths you see in your file tree. Gutendocs rewrites them to the final URLs during the build and fails the build if a target does not exist, so a broken link cannot ship quietly.

## Build and look at the output

```sh title="first-build.sh"
gutendocs build
```

Open the output folder. Each page becomes a folder with an `index.html`, so `guide.md` is served at `/guide/`. The home page `docs/pages/index.md` owns `/`. Images get resized copies with a `srcset`, and the search index lands in the same output, ready to serve with the rest.

:::note[Drafts stay home]
Set `status: draft` in a page's frontmatter to keep it out of the build. `gutendocs build --include-drafts` builds drafts too, which is handy for a preview and wrong for production.
:::

## What to commit

Commit `gutendocs.json` and everything under `docs/`. Leave `dist/` and `.gutendocs/` out of Git, since `init` already added both to `.gitignore`. Your repository then holds the full source of the site, and anyone can rebuild it with two commands.

Back to [Getting Started](index.md), or on to [Configuration](../configuration/index.md).
