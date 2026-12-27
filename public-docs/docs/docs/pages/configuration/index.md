---
# docs-goal: Reference every gutendocs.json field, default, inheritance rule, and generated discovery output.
# docs-audience: Single reader
# docs-proficiency: Intermediate
title: Configuration
order: 20
parent: look-it-up/index
seo:
  description: "Complete reference for every gutendocs.json field: siteUrl, wordpress, theme, paths, staticFiles, postTypes, defaults, sitemap, and robots."
---

`gutendocs.json` at the project root is optional. Create it only when overriding defaults. Unknown keys and duplicate keys at any depth are rejected with an error naming the key.

```json title="gutendocs.json"
{
  "version": 1,
  "title": "My docs",
  "paths": {
    "output": "../site-output"
  }
}
```

## Required fields (when `gutendocs.json` exists)

| Field | Type | Rule |
| --- | --- | --- |
| `version` | number | Must be `1`. |
| `title` | string | Nonblank site title. |

## Top-level options

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `siteUrl` | string | Omitted | Public `http://` or `https://` site URL (normalized with trailing `/`). |
| `wordpress` | string | `"latest"` | `"latest"` (cached 24 hours with offline fallback) or an exact stable release such as `"6.8"` or `"6.8.1"`. |
| `theme` | string | `"gutendocs"` | Lowercase slug of a project theme under `paths.themes` or an installed stock WordPress theme (such as `"twentytwentyfive"`). See [Extending Gutendocs](../extending/index.md#themes). |
| `paths` | object | See below | Custom folder paths relative to project root (plus external dedicated folder support for `output`). |
| `staticFiles` | string[] | `[]` | Flat filenames in project-root `static/` copied verbatim to the build root. |
| `postTypes` | object | `{}` | Additional content folders under `paths.docs`. |
| `defaults` | object | Built-in fallbacks | Site-wide `seo` and `feed` overrides. |
| `sitemap` | boolean | `true` | Controls `sitemap.xml` generation when `siteUrl` is set. |
| `robots` | boolean \| object | Allow-all | Controls `robots.txt` (`false` disables; `{ "rules": [...] }` sets custom single-line rules). |

### `paths`

| Key | Default | Holds |
| --- | --- | --- |
| `paths.docs` | `docs` | Content folders (`pages/`, `posts/`, custom `postTypes`) and local media. |
| `paths.plugins` | `plugins` | WordPress plugin folders. |
| `paths.themes` | `themes` | Project WordPress themes. |
| `paths.blocks` | `blocks` | Custom WordPress blocks (`block.json`). |
| `paths.output` | `dist` | Default output folder for `gutendocs build` (overridable per run with `--output <folder>`). |

Input paths (`docs`, `plugins`, `themes`, `blocks`) must stay relative inside the project root without `..`, `.`, symlinks, collisions, or overlaps with `.git/`, `.gutendocs/`, or `output`. `paths.output` also accepts parent traversal (such as `../site`) or an absolute path to an external dedicated folder, while rejecting symlinks, filesystem/home/project roots, `.git/`, `.gutendocs/`, input folders, and directories containing unrelated non-build files.

### `staticFiles`

An array of flat portable filenames inside project-root `static/` copied byte-for-byte to the root of the build output (excluded from Pagefind indexing). Rejects subdirectories, dotfiles, `.md`, `.php`, reserved outputs (`sitemap.xml`, `robots.txt`, `feed.xml`), and secret-like filenames.

### `postTypes`

Map custom folder slugs under `paths.docs` to WordPress post types:

```json title="gutendocs.json"
{
  "version": 1,
  "title": "Docs",
  "postTypes": {
    "guides": { "type": "guide", "label": "Guides", "hierarchical": true }
  }
}
```

| Field | Type | Rule |
| --- | --- | --- |
| `type` | string | 1 to 20 lowercase letters, digits, `_`, or `-`; cannot reuse reserved WordPress core types. |
| `label` | string | Plural display label used in wp-admin. |
| `hierarchical` | boolean | Optional (default `false`). Set `true` for page-like types that use `parent` ordering. |

Folder keys must match `[a-z0-9-]` with no leading, trailing, or consecutive hyphens. Built-in `pages`, `page`, `posts`, and `post` cannot be redefined.

## Site URL, SEO defaults, sitemap, and feeds

```json title="gutendocs.json"
{
  "version": 1,
  "title": "Handbook",
  "siteUrl": "https://example.org/manual/",
  "defaults": {
    "seo": { "description": "Product handbook", "image": "assets/social.png" },
    "feed": false
  },
  "sitemap": true,
  "robots": { "rules": ["User-agent: *", "Allow: /"] }
}
```

### `siteUrl`

| Aspect | Rule |
| --- | --- |
| Form | Absolute `http://` or `https://` URL (trailing `/` added if omitted). |
| Subpath | Allowed (for example `https://example.org/manual/`); routes append once. |
| Rejected | Credentials, query strings, fragments, backslashes, dot segments, and loopback hosts (`localhost`, `127.x`, `::1`, `0.0.0.0`). |

Without `siteUrl`, `gutendocs build` writes portable HTML, skips canonical URLs, social image URLs, `sitemap.xml`, and RSS feeds, and prints one summary note.

### `defaults`

| Field | Type | Built-in fallback |
| --- | --- | --- |
| `defaults.seo.title` | string | Entry `title` |
| `defaults.seo.description` | string (single-line plain text) | Omitted |
| `defaults.seo.noindex` | boolean | `false` |
| `defaults.seo.image` | string (path relative to `paths.docs`) | Absent |
| `defaults.feed` | boolean | `true` for `posts`, `false` for other folders |

Entry-only fields (`title`, `order`, `parent`, `status`, `featuredImage`, `aliases`) are rejected under `defaults`.

### How inheritance resolves

Each field resolves independently:

```text title="Inheritance order"
built-in fallback -> defaults -> entry frontmatter
```

Omitting a field inherits from the broader layer. Setting `false` overrides `true`. Gutendocs writes only explicit entry overrides to Markdown frontmatter; see [Page settings](../look-it-up/page-settings.md).

### `sitemap` and `robots`

- `sitemap` (default `true`): writes `sitemap.xml` when `siteUrl` is set.
- `robots`: omitted writes `User-agent: *` and `Allow: /`; `false` skips `robots.txt`; `{ "rules": [...] }` writes custom single-line rules (omit manual `Sitemap:` lines, because Gutendocs appends `Sitemap:` automatically whenever `sitemap.xml` is written).

## What the build writes in `<head>` and discovery files

Every built page includes `<title>`, optional `<meta name="description">`, `robots` (`index,follow` or `noindex,follow`), Open Graph tags (`og:type` is `article` for `posts` and `website` elsewhere), and Twitter card tags. Social image priority is:

1. Entry `seo.image`
2. Entry `featuredImage`
3. `defaults.seo.image`

With `siteUrl` set, pages also emit `rel="canonical"`, `og:url`, absolute `og:image`/`twitter:image` (`summary_large_image` when an image resolves, `summary` otherwise), plus discovery files:

| Output | When written (with `siteUrl`) |
| --- | --- |
| `sitemap.xml` | `sitemap` is not `false` (published entries with `seo.noindex: false`). |
| `robots.txt` | `robots` is not `false` (with appended `Sitemap:` line when `sitemap.xml` exists). |
| `feed.xml` | At least one published, indexable entry has effective `feed: true`. |
| `<folder>/feed.xml` | Per content folder containing at least one published, indexable entry with effective `feed: true`. |

Feeds are RSS 2.0 in route order and include `<link rel="alternate" type="application/rss+xml">` discovery tags only for feeds actually written. Unpublished entries never enter `sitemap.xml` or feeds, even with `--include-drafts`.
