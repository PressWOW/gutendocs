---
# docs-goal: Reference every YAML frontmatter field, default, inheritance rule, and Gutenberg sidebar control.
# docs-audience: Single reader
# docs-proficiency: Intermediate
title: Page settings
order: 30
seo:
  description: Complete reference for Gutendocs YAML frontmatter fields, optional titles, defaults, inheritance rules, and Gutenberg sidebar controls.
---

YAML frontmatter is optional. Plain Markdown files with no frontmatter are valid pages and posts. Set only the fields you want to override:

```md title="docs/pages/guide/install.md"
---
title: Install
order: 10
aliases:
  - /old-install/
seo:
  title: Install Gutendocs
  description: Set up your first project.
featuredImage: ./assets/install.png
feed: false
---

## Requirements

Start body headings at H2 when frontmatter sets title.
```

## Frontmatter fields

| Field | Type | Default / Inference | Meaning |
| --- | --- | --- | --- |
| `title` | string (nonblank) | First `#` H1, else filename (`Home` for `pages/index.md`, folder name for other `index.md`) | Effective page title, rendered once as `<h1>` and used as fallback `seo.title`. |
| `order` | integer (signed) | `0` | Sort position among siblings (lower numbers first; ties sort by stem). |
| `status` | `"publish"` \| `"draft"` \| `"private"` \| `"pending"` \| `"future"` | `"publish"` | Normal builds include only `publish`. Local preview shows all five non-trash statuses; `gutendocs build --include-drafts` includes them locally (still out of `sitemap.xml` and feeds). |
| `date` | ISO-8601 date/time | Omitted (file modification time populates WordPress last-modified date) | Publish date synced bidirectionally with WordPress. |
| `aliases` | string[] | `[]` | Site-root-relative old routes with leading and trailing `/` (such as `/old-guide/`). Emits HTML redirect stubs when published; rejects external URLs, queries, fragments, wildcards, cycles, chains, and collisions. |
| `seo.title` | string | Folder `titlePattern`, then `defaults.seo.title`, then `title`, then `siteTitle` | Title for `<title>`, `og:title`, `twitter:title`, search results, and social cards. An explicit `seo.title` always wins over the folder's `titlePattern`. See [Configuration](configuration/index.md#titlepattern). |
| `seo.description` | string (single-line) | `defaults.seo.description`, else omitted | Plain-text description for `<meta name="description">` and social cards. |
| `seo.noindex` | boolean | `defaults.seo.noindex`, then `false` | Emits `noindex,follow` and excludes the page from `sitemap.xml` and RSS feeds. |
| `seo.image` | string | `featuredImage`, then `defaults.seo.image` | Relative path to a regular image inside `docs/`. Overrides `featuredImage` for social cards. |
| `featuredImage` | string | Omitted | Relative path to a regular image inside `docs/` (`.png`, `.jpg`, `.jpeg`, `.webp`, `.avif`, `.gif`, `.svg`). |
| `feed` | boolean | `defaults.feed`, then `true` for `posts` / `false` elsewhere | Includes or excludes the entry from `feed.xml` and `<folder>/feed.xml`. |

The former `parent` field was removed: a `parent` key fails validation, because the folder structure defines the page hierarchy. See [Structure the site](../run-your-site/structure-the-site.md#nesting-and-order).

Duplicate keys, YAML tags, YAML anchors/aliases (`&name` / `*name`), database IDs, and `null` values fail validation.

## Omitted defaults and saves that change only what you edited

SEO and feed fields inherit independently (`built-in fallback -> defaults -> entry frontmatter`); omitting a field inherits, and `false` overrides `true`.

When saving from Gutenberg, untouched YAML keys, comments, quoting, and line endings stay unchanged. Inherited `gutendocs.json` defaults are never copied into frontmatter, and default values (`status: publish`, `order: 0`, and filename-matching `title` on create) are omitted.

## Custom frontmatter and WordPress post meta

Any non-reserved top-level YAML key syncs bidirectionally with WordPress `wp_postmeta` (all non-underscore keys plus registered plugin post meta, excluding internal WordPress and Gutendocs keys), so plugins can keep custom field data in your Markdown files.

## Editing page settings in Gutenberg

Switch the right sidebar to the **Page** tab for the **Gutendocs** panel and **Featured Image**:

- **SEO fields**: edit `seo.title`, `seo.description`, `seo.noindex`, and `seo.image`, or click **Reset** to clear an override and inherit again.
- **Aliases**: add or remove old site-root-relative routes under `aliases`.
- **Feed**: choose **Inherit**, **On**, or **Off**.
- **Featured Image**: sets `featuredImage` as a relative path; clearing it removes the field without deleting the file.

Clicking **Save** writes body edits, **Gutendocs** panel fields, and **Featured Image** together to the file. See [Edit in Gutenberg](../write-pages/edit-in-gutenberg.md) and [Configuration](configuration/index.md).
