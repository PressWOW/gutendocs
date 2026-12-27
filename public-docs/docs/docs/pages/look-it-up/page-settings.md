---
# docs-goal: Reference every YAML frontmatter field, default, inheritance rule, and Gutenberg sidebar control.
# docs-audience: Single reader
# docs-proficiency: Intermediate
title: Page settings
order: 30
parent: look-it-up/index
seo:
  description: Complete reference for Gutendocs YAML frontmatter fields, optional titles, defaults, inheritance rules, and Gutenberg sidebar controls.
---

YAML frontmatter is optional. Plain Markdown files with no frontmatter (or with only custom YAML keys) are valid pages and posts. Every built-in frontmatter field below is optional.

## Frontmatter fields

| Field | Type | Default / Inference | Meaning |
| --- | --- | --- | --- |
| `title` | string (nonblank) | First top-level `#` H1, then filename (`Home` for `docs/pages/index.md`, folder name for other `index.md`, filename stem otherwise) | Effective page title. Rendered once as `<h1>` and used as fallback `seo.title`. |
| `order` | integer (signed) | `0` | Sort position among siblings; lower numbers appear first, ties sort by stem. |
| `parent` | string \| `null` | Nearest enclosing `<folder>/index` (or root `index` for top-level siblings under `docs/pages/`) | Same-type parent stem without `.md` (include `/index` for folder index pages, such as `guides/index`). Use `parent: null` to override a non-null inferred parent for a top-level entry. Controls navigation only; never changes URLs. |
| `status` | `"publish"` \| `"draft"` \| `"private"` \| `"pending"` \| `"future"` | `"publish"` | Normal `gutendocs build` includes only `publish` entries. Local WordPress **View**, Gutenberg **Preview**, and `gutendocs preview` show all five non-trash statuses without building. `gutendocs build --include-drafts` includes non-trash entries locally (still excluded from `sitemap.xml` and feeds). |
| `date` | ISO-8601 date/time string | Omitted (file `mtime` populates WordPress `post_modified`) | Publish date synced bidirectionally with WordPress `post_date` / `post_date_gmt`. |
| `aliases` | string[] | `[]` | Distinct site-root-relative old routes with leading and trailing `/` (for example `/old-guide/`), independent of `siteUrl` subpath. Validated on all entries, emitted as HTML redirect stubs only when published. Rejects external URLs, queries, fragments, dot segments, wildcards, cycles, chains, and collisions. |
| `seo.title` | string | Inherits from `defaults.seo.title`, then `title` | Title for `<title>`, search results, and social cards. |
| `seo.description` | string (single-line plain text) | Inherits from `defaults.seo.description`, or omitted | Plain-text description for `<meta name="description">` and social cards. |
| `seo.noindex` | boolean | Inherits from `defaults.seo.noindex`, then `false` | When `true`, emits `noindex,follow` and excludes the entry from `sitemap.xml` and RSS feeds. |
| `seo.image` | string | Inherits from `featuredImage`, then `defaults.seo.image` | Relative path from this Markdown file to a regular image inside `docs/`. Takes precedence over `featuredImage` for social cards. |
| `featuredImage` | string | Omitted | Relative path from this Markdown file to a regular image inside `docs/` (`.png`, `.jpg`, `.jpeg`, `.webp`, `.avif`, `.gif`, `.svg`). Never stores a database attachment ID. |
| `feed` | boolean | Inherits from `defaults.feed`, then `true` for `posts` / `false` elsewhere | Includes or excludes the entry from `feed.xml` and `<folder>/feed.xml`. |

Never put duplicate keys, YAML tags, YAML anchors/aliases (`&name` / `*name`), database IDs, or `null` values (except `parent: null`) in frontmatter.

## Example frontmatter

```md title="docs/pages/guide/install.md"
---
title: Install
order: 10
aliases:
  - /old-install/
seo:
  title: Install Gutendocs
  description: Set up your first project.
featuredImage: ./assets/install.jpg
feed: false
---

## Requirements

Write page sections starting at H2 when title is set in frontmatter.
```

## Omitted defaults and byte-preserving saves

SEO and feed fields inherit independently (`built-in fallback -> defaults -> entry frontmatter`); omitting a field inherits, and `false` overrides `true`.

When saving from Gutenberg:

- Untouched YAML keys, comments, quoting style, and LF/CRLF line endings stay byte-identical.
- Inherited `gutendocs.json` defaults are never copied into frontmatter.
- Inferred and default values stay out of the file: on create, a filename-matching `title` is omitted (along with frontmatter delimiters if nothing else is set and the body does not start with `#` H1); a folder-inferred `parent`, `status: publish`, and `order: 0` are omitted or removed when reverted back to those defaults.

## Custom frontmatter and WordPress post meta

Any non-reserved top-level frontmatter key syncs bidirectionally with WordPress `wp_postmeta` (all non-underscore meta keys plus registered plugin post meta, excluding internal WordPress/Gutendocs keys such as `_edit_*`, `_wp_*`, `_oembed_*`, `_thumbnail_id`, `_gutendocs_*`, and `footnotes`). Plugins that store data in registered post meta keep their values in Git inside your Markdown files.

## Editing page settings in Gutenberg

In `gutendocs edit`, the document sidebar provides one **Gutendocs** panel alongside WordPress's native **Featured Image** control:

- **SEO fields** (`seo.title`, `seo.description`, `seo.noindex`, `seo.image`): display effective values and indicate inherited sources.
- **Aliases**: add, edit, or remove old site-root-relative routes under `aliases`.
- **Feed**: choose **Inherit**, **On**, or **Off**.
- **Reset**: removes an explicit override from frontmatter so inheritance applies again.
- **Featured Image**: sets `featuredImage` as a relative path; clearing it removes `featuredImage` without deleting the image file on disk.

Clicking **Save** writes body changes, **Gutendocs** panel changes, and **Featured Image** together to the Markdown file. See [Edit in Gutenberg](../write-pages/edit-in-gutenberg.md) and [Configuration](../configuration/index.md).
