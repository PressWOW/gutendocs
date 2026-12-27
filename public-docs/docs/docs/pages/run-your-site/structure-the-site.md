---
# docs-goal: Organize sections, navigation hierarchy, content types, and unpublished statuses.
# docs-audience: Single reader
# docs-proficiency: Intermediate
title: Structure the site
order: 10
parent: run-your-site/index
seo:
  description: Organize a Gutendocs site using folders, index pages, parent and order frontmatter, custom post types, and drafts.
---

Page URLs come from your folder layout under `docs/`. Sidebar navigation comes from `parent` and `order` in frontmatter (or drag-and-drop ordering in WordPress **Pages**), with no separate menu file to maintain.

## Folders and URLs

Place pages in `docs/pages/` (no `/pages/` prefix in URLs) and posts in `docs/posts/` (`/posts/` prefix). `index.md` owns its folder's URL:

```text title="Section folder layout"
docs/pages/
  index.md              -> /
  quick-note.md         -> /quick-note/
  guides/
    index.md            -> /guides/
    install.md          -> /guides/install/
```

Do not put both `guides.md` and `guides/index.md` in the same folder; both claim `/guides/` and fail `gutendocs check`. Use lowercase slugs (`a-z`, `0-9`, interior hyphens), and avoid reserved names (`assets`, top-level `pagefind`, `sitemap.xml`, `robots.txt`, `feed.xml`, `<folder>/feed.xml`).

## Top-level pages, nesting, and order

A file without `parent` nests under its folder's `index.md` — including siblings directly beside `docs/pages/index.md`. To place a page at the top level of the sidebar instead of under the home page, set `parent: null`:

```md title="Top-level sibling page"
---
title: Guides
order: 20
parent: null
---
```

Lower `order` numbers appear first (default `0`; ties sort alphabetically). Changing `parent` or `order` updates sidebar navigation and previous/next links only; it does not move the file or change its URL. See [Page settings](../look-it-up/page-settings.md).

## Content types

- `docs/pages/`: built-in, no URL prefix (`/guide/`), feeds off by default.
- `docs/posts/`: built-in, `/posts/` URL prefix, feeds on by default.
- Custom types: register additional folders under `postTypes` in `gutendocs.json`, setting `"hierarchical": true` for types that use `parent` nesting. See [Configuration](../configuration/index.md#posttypes).

## Drafts and unpublished entries

A normal `gutendocs build` exports only published entries (`status: publish` or omitted `status`). Unpublished entries (`draft`, `pending`, `private`, `future`, or trashed) stay out of direct URLs, navigation, Pagefind search, `sitemap.xml`, feeds, aliases, and unused assets, and published pages cannot link to them.

Inspect saved unpublished entries locally in `gutendocs preview`, WordPress **View Page**, or Gutenberg **Preview** without building. For a local static copy that includes drafts, see [CLI reference](../getting-started/cli-reference.md#build-drafts).

## Renaming or moving published pages

When you rename or move a published page, add its old route to `aliases` and run `gutendocs check` to catch broken relative `.md` links or `parent` references; see [Rename or move a page](../authoring/index.md#rename-or-move-a-page).
