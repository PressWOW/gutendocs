---
# docs-goal: Organize sections, navigation hierarchy, content types, and unpublished statuses.
# docs-audience: Single reader
# docs-proficiency: Intermediate
title: Structure the site
order: 10
seo:
  description: Organize a Gutendocs site using folders, index pages, order frontmatter, custom post types, and drafts.
---

Page URLs come from your folder layout under `docs/`. Sidebar navigation follows the same folder layout, with `order` in frontmatter (or drag-and-drop ordering in WordPress **Pages**) sorting siblings. There is no separate menu file to maintain and no `parent` frontmatter field: a `parent` key in frontmatter fails validation.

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

## Nesting and order

The folder a file sits in defines its parent. For a page such as `docs/pages/sub1/page2.md`, the parent is the `sub1` section page, resolved in this order:

1. `sub1/index.md` when it exists.
2. `sub1.md` beside the `sub1/` folder when there is no `sub1/index.md`.
3. An empty placeholder `sub1/index.md`, which Gutendocs synthesizes when neither file exists. The placeholder appears in `gutendocs edit`, `gutendocs preview`, and the static build like a normal empty page, and saving it in Gutenberg writes a real `sub1/index.md` to disk.

The same rule applies recursively in deeper folders. A file that sits directly in `docs/pages/` is a top-level page. To nest a page under a different section, move its file into that section's folder. Reordering pages in WordPress admin sorts siblings within the same folder only; it never changes a page's parent.

Lower `order` numbers appear first among siblings (default `0`; ties sort alphabetically). Changing `order` updates sidebar navigation and previous/next links only; it does not move the file. Setting a folder `permalink` in `gutendocs.json` replaces the folder-based URL structure for that content type; see [Configuration](../look-it-up/configuration/index.md#permalink). For every frontmatter field, see [Page settings](../look-it-up/page-settings.md).

## Content types

- `docs/pages/`: built-in, no URL prefix (`/guide/`), feeds off by default.
- `docs/posts/`: built-in, `/posts/` URL prefix, feeds on by default.
- Custom types: register additional folders under `postTypes` in `gutendocs.json`, setting `"hierarchical": true` for types that nest by folder. The built-in `pages` and `posts` folders can also have a `postTypes` entry to set `label`, `permalink`, or `titlePattern`; their WordPress type and `hierarchical` value stay fixed. See [Configuration](../look-it-up/configuration/index.md#posttypes).

## Drafts and unpublished entries

A normal `gutendocs build` exports only published entries (`status: publish` or omitted `status`). Unpublished entries (`draft`, `pending`, `private`, `future`, or trashed) stay out of direct URLs, navigation, Pagefind search, `sitemap.xml`, feeds, aliases, and unused assets, and published pages cannot link to them.

Inspect saved unpublished entries locally in `gutendocs preview`, WordPress **View Page**, or Gutenberg **Preview** without building. For a local static copy that includes drafts, see [CLI reference](../look-it-up/cli-reference.md#build-drafts).

## Renaming or moving published pages

When you rename or move a published page, add its old route to `aliases` and run `gutendocs check` to catch broken relative `.md` links; see [Rename or move a page](../write-pages/authoring/index.md#rename-or-move-a-page).
