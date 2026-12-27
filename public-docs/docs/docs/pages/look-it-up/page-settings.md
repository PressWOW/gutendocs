---
# docs-goal: Reference every YAML frontmatter field, default, inheritance rule, and Gutenberg sidebar control
# docs-audience: Writers and developers
# docs-proficiency: intermediate
title: Page settings
order: 30
parent: look-it-up/index
seo:
  description: Complete reference for Gutendocs YAML frontmatter fields, defaults, inheritance rules, and the Gutenberg document sidebar panel.
---

Every page, post, and custom post type entry starts with YAML frontmatter. `title` is the only required field. Every other field is optional.

## Frontmatter fields

| Field | Required | Type | Default / Inheritance | Meaning |
| --- | --- | --- | --- | --- |
| `title` | yes | string | None (must be non-blank) | Page title. Rendered as the page's single `<h1>` and used as the fallback `seo.title`. |
| `order` | no | integer | `0` | Sort position among siblings (signed integer). Lower numbers come first. |
| `parent` | no | string or `null` | Nearest enclosing `index` page | Path to the parent page stem without `.md` (for example, `parent: write-pages/index`). Set `parent: null` for a top-level page. Controls navigation only; never changes the page URL. |
| `status` | no | `"publish"` or `"draft"` | `"publish"` | A normal `gutendocs build` skips drafts. `gutendocs build --include-drafts` adds drafts to the local output only. Drafts stay out of `sitemap.xml` and RSS feeds in every build, including `--include-drafts` builds. |
| `date` | no | ISO-8601 date/time string | None (file `mtime` supplies WordPress `post_modified`) | Publish date synced bidirectionally with WordPress `post_date` / `post_date_gmt`. Last-modified dates are derived from the Markdown file's filesystem `mtime` and are never written into frontmatter. |
| `aliases` | no | string[] | `[]` | Old published routes for this entry as distinct site-root-relative paths with leading and trailing `/` (for example, `/getting-started/install/`). Independent of any `siteUrl` subpath. Validated on drafts too, published only when the entry is published. Rejects external URLs, query strings, fragments, dot segments, wildcards, cycles, chains, and collisions. |
| `seo.title` | no | string | Inherits from `defaults` or `title` | Title for `<title>`, search results, and social cards. |
| `seo.description` | no | string | Inherits from `defaults` or omitted | Plain-text description for `<meta name="description">` and social cards. |
| `seo.noindex` | no | boolean | Inherits from `defaults` or `false` | Set `true` to exclude the entry from search engines, `sitemap.xml`, and RSS feeds. |
| `seo.image` | no | string | Inherits from `featuredImage`, `defaults`, or omitted | Social card image path relative to this Markdown file. Takes priority over `featuredImage` for social cards. |
| `featuredImage` | no | string | None | Featured Image path relative to this Markdown file (for example, `./assets/install.jpg`). Used for social cards when `seo.image` is not set. Never stores a WordPress attachment ID. |
| `feed` | no | boolean | Inherits from `defaults` or built-in (`true` for `posts`, `false` otherwise) | Include this entry in `feed.xml` and `<folder>/feed.xml`, or exclude it. |

## Complete frontmatter example

```md title="docs/pages/guide/install.md"
---
title: Install
order: 10
parent: guide/index
status: publish
aliases:
  - /old-install/
seo:
  title: Install the client
  description: Set up your first project.
  noindex: false
featuredImage: ./assets/install.jpg
feed: false
---

## Requirements

Write the requirements for this page here.
```

For a top-level page directly under `docs/pages/` (or a top-level section landing page such as `docs/pages/guide/index.md`), set `parent: null` so it sits beside Home instead of nesting under `docs/pages/index.md`:

```md title="docs/pages/getting-started.md"
---
title: Getting started
parent: null
---
```

## Inheritance and byte-preserving saves

SEO and feed fields resolve independently from widest scope to narrowest:

```text title="resolution order"
built-in fallback -> defaults -> entry frontmatter
```

- Omitting a field means inherit.
- Setting `false` counts as an explicit override, so `feed: false` excludes one entry from a feed-enabled folder and `seo.noindex: false` indexes one entry in a `noindex` folder.
- Gutendocs writes only explicit overrides into the Markdown file. Inherited values never get copied into frontmatter.
- Hand-edited YAML stays intact on save: comments, unknown keys, quoting style, and LF or CRLF line endings are preserved byte for byte, and saving touches only changed fields.
- Gutendocs does not write values it inferred. A new page whose title matches its filename omits `title`. Setting `parent` to the parent inferred from the folder removes `parent`, and changing `status` back to `publish` or `order` back to `0` removes those fields. Keep `parent: null` only when you need to override a non-null inferred parent.

## Custom frontmatter and WordPress post meta

Any top-level frontmatter key outside the built-in fields above is projected straight into WordPress `wp_postmeta` on startup and on external file changes. When you save in Gutenberg, all non-internal post meta and any plugin meta registered via `register_post_meta()` (excluding WordPress and Gutendocs core noise such as `_edit_*`, `_wp_*`, `_oembed_*`, `_thumbnail_id`, `_gutendocs_*`, and `footnotes`) writes back to frontmatter automatically.

Because the SQLite database in `gutendocs edit` is a disposable projection of your Markdown files, plugins that store data in registered post meta keep their state in Git alongside your pages and posts.

Site-wide settings (`siteUrl`, `defaults`, `sitemap`, `robots`) belong in `gutendocs.json`, not in frontmatter. See [Configuration](../configuration/index.md).

## Editing page settings in Gutenberg

Open any page, post, or custom post type in `gutendocs edit`. The document sidebar has one **Gutendocs** panel for entry settings, plus WordPress's standard **Featured Image** control:

- **SEO fields** (`seo.title`, `seo.description`, `seo.noindex`, `seo.image`) show the effective value and mark inherited values with their source.
- **Aliases** lists old routes under `aliases`. Adding, editing, or removing routes updates frontmatter on save; choosing **Keep old URL as alias** during a move adds the old route automatically.
- **Feed** offers **Inherit**, **On**, and **Off**.
- **Reset** on any overridden field removes that override from frontmatter so inheritance applies again.
- **Featured Image** stores a relative path such as `./assets/install.jpg`. Clearing it removes `featuredImage` from frontmatter without deleting the image file from disk.

The regular Gutenberg **Save** button applies body content, **Gutendocs** panel fields, and **Featured Image** together. For visual editing steps, see [Edit in Gutenberg](../write-pages/edit-in-gutenberg.md).
