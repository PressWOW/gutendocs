---
# docs-goal: Organize sections, ordering, pages, posts, custom types, and drafts.
# docs-audience: Site maintainers and writers
# docs-proficiency: intermediate
title: Structure the site
order: 10
parent: run-your-site/index
seo:
  description: Organize a Gutendocs site with section index files, parent and order frontmatter, pages, posts, custom post types, and drafts.
---

Gutendocs builds your site's URLs from folder structure and builds sidebar navigation from frontmatter `parent` and `order`. There is no separate menu file to maintain.

## Folders and section index pages

Folders under `docs/` map to URLs, and a file named `index.md` owns its folder's URL:

```text title="section layout"
docs/pages/
  index.md              -> /
  quick-note.md         -> /quick-note/
  guides/
    index.md            -> /guides/
    install.md          -> /guides/install/
```

- Use lowercase slugs with letters, digits, and interior hyphens.
- Do not create both `guides.md` and `guides/index.md` in the same folder; both claim `/guides/`.
- Avoid reserved names: `assets`, a top-level `pagefind` folder, `sitemap.xml`, `robots.txt`, `feed.xml`, and `<folder>/feed.xml`.

## Control navigation with parent and order

Sidebar navigation and previous/next links follow `parent` and `order` in YAML frontmatter:

- `parent` sets which page owns this entry in navigation, using its path without `.md` (for example `parent: guides/index`).
- `parent: null` places a page at the top level of the sidebar. Set `parent: null` on top-level sibling pages under `docs/pages/`; omitting `parent` there nests the page under `docs/pages/index.md`.
- Changing `parent` changes navigation only. The page keeps its file path and URL.
- `order` is a signed integer (default `0`). Lower numbers appear first among siblings; ties sort by file stem.

See [Page settings](../look-it-up/page-settings.md) for all frontmatter fields.

## Pages, posts, and custom content types

The top folder under `docs/` sets the content type:

| Folder | Built-in | URL prefix | Feeds by default |
| --- | --- | --- | --- |
| `docs/pages/` | yes | None (`/guide/`) | Off |
| `docs/posts/` | yes | `/posts/` (`/posts/launch/`) | On |
| `docs/<folder>/` | configured in `postTypes` | `/<folder>/` | Off |

Register extra content folders under `postTypes` in `gutendocs.json`, setting `"hierarchical": true` when the type uses parent/child ordering. See [Configuration](../configuration/index.md#posttypes).

## Drafts

Set `status: draft` in frontmatter (or click **Save draft** in Gutenberg) to keep a page out of normal builds, `sitemap.xml`, and RSS feeds. Published pages cannot link to drafts during a normal build.

To inspect saved draft and private pages locally, open the local WordPress site with `gutendocs preview` or use WordPress **View** / Gutenberg **Preview** inside `gutendocs edit` (no static build needed).

If you need a local static export that includes drafts:

```sh title="build-drafts.sh"
gutendocs build --include-drafts
```

Run a normal `gutendocs build` again before uploading static output to your host.

## Moving pages without breaking links

When you rename or move a published page, add its old route to `aliases` so visitors and external bookmarks redirect to the new URL, then update any relative `.md` links and `parent` fields that pointed to the old file path. See [Moving or renaming a page](../authoring/index.md#moving-or-renaming-a-page).
