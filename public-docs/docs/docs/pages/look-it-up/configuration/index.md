---
# docs-goal: Reference every gutendocs.json field, default, inheritance rule, and generated discovery output.
# docs-audience: Single reader
# docs-proficiency: Intermediate
title: Configuration
order: 20
seo:
  description: "Complete reference for every gutendocs.json field: siteTitle, siteTagline, siteUrl, wordpress, theme, paths, staticFiles, postTypes, defaults, sitemap, and robots."
---

`gutendocs.json` at the project root is optional. Add it only when overriding defaults. Unknown keys and duplicate keys at any depth fail validation.

```json title="gutendocs.json"
{
  "version": 1,
  "siteTitle": "My Docs",
  "siteTagline": "Guides and reference",
  "siteUrl": "https://docs.example.org/",
  "theme": "gutendocs"
}
```

## Required fields (when `gutendocs.json` exists)

| Field | Type | Rule |
| --- | --- | --- |
| `version` | number | Must be `1`. |
| `siteTitle` | string | Nonblank site title. This field replaces the former `title` field. Gutendocs has no migration or fallback for `title`, so rename the key in existing files. |

## Top-level options

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `siteTitle` | string | Folder name | Site title. Syncs to WordPress **Settings -> General -> Site Title**. The former `title` key is rejected as an unknown key. |
| `siteTagline` | string | Omitted | Site tagline. Syncs to WordPress **Settings -> General -> Tagline**. This field replaces the former `tagline` field, with no migration or fallback. |
| `siteUrl` | string | Omitted | Public `http://` or `https://` site URL (normalized with trailing `/`). |
| `wordpress` | string | `"latest"` | `"latest"` (cached 24 hours with offline fallback) or an exact release such as `"6.8"` or `"6.8.1"`. |
| `theme` | string | `"gutendocs"` | Lowercase slug of a project theme under `paths.themes` or a stock WordPress theme (such as `"twentytwentyfive"`). See [Extending Gutendocs](../../customize/extending/index.md#themes). |
| `paths` | object | See below | Custom project folders (plus external dedicated folder support for `output`). |
| `staticFiles` | string[] | `[]` | Flat filenames in `static/` copied verbatim to the build root. |
| `postTypes` | object | `{}` | Content folders under `paths.docs`. Custom folders are defined here, and the built-in `pages` and `posts` folders can be configured here as well. |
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

Map folders under `paths.docs` to WordPress post types. The built-in `pages` and `posts` folders can have an entry here alongside custom folders:

```json title="gutendocs.json"
{
  "version": 1,
  "siteTitle": "Docs",
  "postTypes": {
    "pages": { "titlePattern": "%title% (| %parent%) | %site-title%" },
    "posts": { "permalink": "/blog/%year%/%monthnum%/%postname%/" },
    "guides": { "type": "guide", "label": "Guides", "hierarchical": true }
  }
}
```

| Field | Type | Rule |
| --- | --- | --- |
| `type` | string | Custom types: 1 to 20 lowercase letters, digits, `_`, or `-`; cannot reuse reserved WordPress core types. Built-in `pages` and `posts` keep their fixed WordPress type, so omit this field for them (setting it to a different value fails validation). |
| `label` | string | Plural label shown in WordPress admin. Required for custom types; optional for `pages` and `posts`. |
| `hierarchical` | boolean | Optional (default `false` for custom types). Set `true` for page-like folder nesting. Built-in `pages` and `posts` keep their fixed value, so omit this field for them. |
| `permalink` | string | Optional URL pattern for every entry in the folder. See below. |
| `titlePattern` | string | Optional pattern for the document `<title>` of every entry in the folder. See below. |

Folder keys must use only lowercase ASCII letters, digits, and single interior hyphens, with no leading, trailing, or consecutive hyphens.

#### Built-in `pages` and `posts`

A `pages` or `posts` entry configures the built-in folder of the same name. Only `label`, `permalink`, and `titlePattern` can change. The WordPress `type` and the `hierarchical` setting stay fixed (`pages` is hierarchical, `posts` is not), and validation fails if an entry tries to change either one.

#### `permalink`

When `permalink` is omitted, entries keep the default URL structure (folder layout, with the `pages` folder omitted from URLs). When it is set, the pattern replaces the default structure completely, including the folder segment, in both the local preview and the static build. Gutendocs normalizes the pattern with a leading and trailing `/`.

The pattern can use these placeholders:

| Placeholder | Value |
| --- | --- |
| `%path%` | Full path of the entry inside its folder, without the `index` leaf (for example `guides/install`). |
| `%postname%` | Leaf slug of the entry (the file or folder name, without `index`). |
| `%slug%` | Same value as `%postname%`. |
| `%folder%` | Content folder name, such as `pages` or `posts`. |
| `%type%` | WordPress post type, such as `page` or `post`. |
| `%year%`, `%month%`, `%monthnum%`, `%day%`, `%hour%`, `%minute%`, `%second%` | Parts of the entry's `date` frontmatter. `%month%` and `%monthnum%` both give the two-digit month number. |

A pattern that uses a date placeholder requires a valid `date` in the frontmatter of every entry it applies to; entries without one fail validation. Literal segments must be lowercase slugs. For example, `"permalink": "/blog/%year%/%monthnum%/%postname%/"` publishes a post dated `2026-12-29` at `/blog/2026/12/<slug>/` instead of `/posts/<slug>/`.

#### `titlePattern`

When an entry has no explicit `seo.title`, Gutendocs formats its `<title>`, `og:title`, and `twitter:title` from the folder's `titlePattern`. The precedence is: explicit `seo.title`, then `titlePattern`, then `defaults.seo.title`, then the entry `title`, then `siteTitle`.

The pattern can use these placeholders:

| Placeholder | Value |
| --- | --- |
| `%title%` | Entry title. |
| `%parent%` | Title of a parent page. Use it inside a repeating group, as below. |
| `%site-title%` | `siteTitle` from `gutendocs.json`. |
| `%site-tagline%` | `siteTagline` from `gutendocs.json`. |
| `%date%` | Entry date as `YYYY-MM-DD`, from `date` frontmatter. |
| `%year%`, `%month%`, `%monthnum%`, `%day%`, `%hour%`, `%minute%`, `%second%` | Parts of the entry's `date` frontmatter. |

A parenthesized group that contains `%parent%` repeats once per parent, starting with the nearest parent and moving upward, and it leaves out the root `index.md` page (`docs/pages/index.md`). The whole group is omitted when the entry has no parents. Parentheses without `%parent%` stay literal, and `\(` and `\)` escape literal parentheses inside a group. For example, `"%title% (| %parent%) | %site-title%"` gives `Install | Guides | My Docs` for a page titled Install under a Guides section on a site titled My Docs, and `Install | My Docs` for a top-level page.

## Site URL, SEO defaults, sitemap, and feeds

```json title="gutendocs.json"
{
  "version": 1,
  "siteTitle": "Handbook",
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
| `defaults.seo.title` | string | Formatted `titlePattern` when set, else entry `title` (see `titlePattern` above) |
| `defaults.seo.description` | string (single-line plain text) | Omitted |
| `defaults.seo.noindex` | boolean | `false` |
| `defaults.seo.image` | string (relative to `paths.docs`) | Absent |
| `defaults.feed` | boolean | `true` for `posts`, `false` elsewhere |

Entry-only fields (`title`, `order`, `status`, `featuredImage`, `aliases`) are rejected under `defaults`. Each field inherits independently (`built-in fallback -> defaults -> entry frontmatter`); setting `false` overrides `true`. See [Page settings](../page-settings.md).

### `sitemap`, `robots`, and discovery outputs

- `sitemap` (default `true`): writes `sitemap.xml` for published indexable entries when `siteUrl` is set.
- `robots`: omitted writes `User-agent: *` and `Allow: /`; `false` skips `robots.txt`; `{ "rules": [...] }` sets custom lines (omit manual `Sitemap:`, which Gutendocs appends automatically when `sitemap.xml` exists).
- `feed.xml` and `<folder>/feed.xml`: RSS 2.0 feeds written when `siteUrl` is set and at least one published, indexable entry has effective `feed: true`. Social card images resolve in order: entry `seo.image`, then entry `featuredImage`, then `defaults.seo.image`.
