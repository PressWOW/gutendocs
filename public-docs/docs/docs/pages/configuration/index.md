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

`gutendocs.json` at the project root is optional. Add it only when overriding defaults. Unknown keys and duplicate keys at any depth fail validation.

```json title="gutendocs.json"
{
  "version": 1,
  "title": "My Docs",
  "siteUrl": "https://docs.example.org/",
  "theme": "gutendocs"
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
| `wordpress` | string | `"latest"` | `"latest"` (cached 24 hours with offline fallback) or an exact release such as `"6.8"` or `"6.8.1"`. |
| `theme` | string | `"gutendocs"` | Lowercase slug of a project theme under `paths.themes` or a stock WordPress theme (such as `"twentytwentyfive"`). See [Extending Gutendocs](../extending/index.md#themes). |
| `paths` | object | See below | Custom project folders (plus external dedicated folder support for `output`). |
| `staticFiles` | string[] | `[]` | Flat filenames in `static/` copied verbatim to the build root. |
| `postTypes` | object | `{}` | Additional content folders under `paths.docs`. |
| `defaults` | object | Built-in fallbacks | Site-wide `seo` and `feed` overrides. |
| `sitemap` | boolean | `true` | Writes `sitemap.xml` when `siteUrl` is set. |
| `robots` | boolean \| object | Allow-all | Writes `robots.txt` (`false` disables; `{ "rules": [...] }` sets custom lines). |

### `paths`

| Key | Default | Holds |
| --- | --- | --- |
| `paths.docs` | `docs` | Content folders (`pages/`, `posts/`, custom `postTypes`) and local media. |
| `paths.plugins` | `plugins` | WordPress plugins. |
| `paths.themes` | `themes` | Project WordPress themes. |
| `paths.blocks` | `blocks` | Custom WordPress blocks (`block.json`). |
| `paths.output` | `dist` | Default folder for `gutendocs build` (overridable per run with `--output <folder>`). |

Input paths (`docs`, `plugins`, `themes`, `blocks`) must stay inside the project root without `..`, `.`, symlinks, or overlaps with `.git/`, `.gutendocs/`, or `output`.

`paths.output` may point to a dedicated folder outside the project (such as `"../site-output"` or an absolute path). Because `gutendocs build` replaces previous build files inside `paths.output`, always point it at a dedicated build folder — Gutendocs refuses to clean roots, `.git/`, `.gutendocs/`, symlinks, source folders, or directories holding unrelated files.

### `staticFiles`

Flat portable filenames inside project-root `static/` copied byte-for-byte to the build root and excluded from Pagefind search. Rejects subdirectories, dotfiles, `.md`, `.php`, reserved outputs (`sitemap.xml`, `robots.txt`, `feed.xml`), and secret-like filenames.

### `postTypes`

Map custom folders under `paths.docs` to WordPress post types:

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
| `label` | string | Plural label shown in WordPress admin. |
| `hierarchical` | boolean | Optional (default `false`). Set `true` for page-like `parent` nesting. |

Folder keys must match `[a-z0-9-]` without leading, trailing, or consecutive hyphens. Built-in `pages`, `page`, `posts`, and `post` cannot be redefined.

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

Must be an absolute `http://` or `https://` URL (trailing `/` added if omitted). Subpaths such as `https://example.org/manual/` are supported. Credentials, query strings, fragments, backslashes, dot segments, and loopback hosts (`localhost`, `127.x`, `::1`, `0.0.0.0`) are rejected. Without `siteUrl`, builds skip canonical URLs, social image URLs, `sitemap.xml`, and RSS feeds.

### `defaults`

| Field | Type | Built-in fallback |
| --- | --- | --- |
| `defaults.seo.title` | string | Entry `title` |
| `defaults.seo.description` | string (single-line plain text) | Omitted |
| `defaults.seo.noindex` | boolean | `false` |
| `defaults.seo.image` | string (relative to `paths.docs`) | Absent |
| `defaults.feed` | boolean | `true` for `posts`, `false` elsewhere |

Entry-only fields (`title`, `order`, `parent`, `status`, `featuredImage`, `aliases`) are rejected under `defaults`. Each field inherits independently (`built-in fallback -> defaults -> entry frontmatter`); setting `false` overrides `true`. See [Page settings](../look-it-up/page-settings.md).

### `sitemap`, `robots`, and discovery outputs

- `sitemap` (default `true`): writes `sitemap.xml` for published indexable entries when `siteUrl` is set.
- `robots`: omitted writes `User-agent: *` and `Allow: /`; `false` skips `robots.txt`; `{ "rules": [...] }` sets custom lines (omit manual `Sitemap:`, which Gutendocs appends automatically when `sitemap.xml` exists).
- `feed.xml` and `<folder>/feed.xml`: RSS 2.0 feeds written when `siteUrl` is set and at least one published, indexable entry has effective `feed: true`. Social card images resolve in order: entry `seo.image`, then entry `featuredImage`, then `defaults.seo.image`.
