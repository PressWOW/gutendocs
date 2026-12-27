---
# docs-goal: Organize sections, navigation order, content types, and unpublished statuses.
# docs-audience: Single reader
# docs-proficiency: Intermediate
title: Structure the site
order: 10
parent: run-your-site/index
seo:
  description: Organize a Gutendocs site using folders, index pages, parent and order frontmatter, custom post types, and drafts.
---

Gutendocs derives page URLs from folder structure and builds sidebar navigation from `parent` and `order` in frontmatter, with no separate menu file to maintain.

## Folders and section index pages

Place pages under `docs/pages/` and posts under `docs/posts/`. A file named `index.md` owns its folder's URL:

```text title="Section folder layout"
docs/pages/
  index.md              -> /
  quick-note.md         -> /quick-note/
  guides/
    index.md            -> /guides/
    install.md          -> /guides/install/
```

- Use lowercase slugs (letters, digits, and interior hyphens).
- Never create both `guides.md` and `guides/index.md` in the same folder; both claim `/guides/`.
- Avoid reserved names: `assets`, a top-level `pagefind` folder, `sitemap.xml`, `robots.txt`, `feed.xml`, and `<folder>/feed.xml`.

## Navigation hierarchy and order

Sidebar navigation and previous/next links follow `parent` and `order` in YAML frontmatter (or drag-and-drop ordering in WordPress **Pages**):

- Omitting `parent` nests a file under its folder's `index.md` (or root `docs/pages/index.md` for top-level siblings under `docs/pages/`).
- Set `parent: null` to place a page at the top level of the sidebar.
- Changing `parent` or `order` changes navigation only; it does not move the file on disk or change its URL.

For exact types and defaults, see [Page settings](../look-it-up/page-settings.md).

## Content types

- `docs/pages/`: built-in, no URL prefix (`/guide/`), feeds off by default.
- `docs/posts/`: built-in, `/posts/` URL prefix, feeds on by default.
- Custom types: register additional folders under `postTypes` in `gutendocs.json`, setting `"hierarchical": true` for types that use `parent` ordering. See [Configuration](../configuration/index.md#posttypes).

## Drafts and unpublished entries

A normal `gutendocs build` publishes only entries with `status: publish` (or omitted `status`), excluding `draft`, `pending`, `private`, `future`, and trashed entries from direct URLs, navigation, Pagefind search, `sitemap.xml`, feeds, aliases, and assets used only by excluded entries. Published pages cannot link to unpublished entries.

Inspect saved `draft`, `private`, `pending`, and `future` entries locally in `gutendocs preview` or WordPress **View** / Gutenberg **Preview** without building. For a local static export that includes drafts, see [CLI reference](../getting-started/cli-reference.md#build-drafts).

## Renaming or moving published pages

When you rename or move a published page, add its old route to `aliases` and run `gutendocs check` to find broken relative `.md` links or `parent` keys; see [Rename or move a page](../authoring/index.md#rename-or-move-a-page).
