---
# docs-prior-knowledge: Knows where gutendocs.json lives in a Gutendocs project.
# docs-task: Look up accepted keys, types, defaults, and validation rules for gutendocs.json.
# docs-goal: Write valid configuration overrides without trial and error.
# docs-scope: Minimal and full gutendocs.json examples, required keys (version, siteTitle), every optional key (siteTagline, logo, siteUrl, wordpress, theme, paths, postTypes, permalink, titlePattern, staticFiles, defaults, sitemap, robots), placeholder tables for permalink and titlePattern (including default %title% | %site-title% and empty-value rules), and validation rules (unknown keys and duplicate keys rejected).
# docs-out-of-scope: Conceptual guides for site structure or SEO (link to the corresponding Guides), frontmatter key reference (link to Frontmatter).
title: Configuration
order: 20
seo:
  description: Reference for every gutendocs.json key in Gutendocs, with types, defaults, permalink and titlePattern placeholders, and validation rules.
---

`gutendocs.json` is at the project root and overrides the Gutendocs defaults. The file is optional. Gutendocs uses its defaults when the file is absent, and a project needs the file only for the settings that differ from those defaults.

When the file exists, Gutendocs validates the whole file before it edits, previews, checks, or builds a site. An invalid key or value fails validation, and Gutendocs reports the key and the expected form. Run `gutendocs check` after each change to catch errors before a build.

## Minimal example

The smallest valid file sets the schema version and the site title. Add this file when you need one override, such as a different theme, and leave every other setting at its default.

```json
{
  "version": 1,
  "siteTitle": "My Docs",
  "theme": "my-theme"
}
```

Replace `My Docs` with your site title and `my-theme` with the slug of a theme in your themes folder, or remove the `theme` line to keep the bundled `gutendocs` theme.

## Full example

The following file sets every top-level key. Copy the keys you need into your own file and remove the rest, because Gutendocs rejects keys that it does not recognize.

```json
{
  "version": 1,
  "siteTitle": "My Docs",
  "siteTagline": "Product documentation",
  "logo": "assets/logo.png",
  "siteUrl": "https://example.org/",
  "wordpress": "latest",
  "theme": "gutendocs",
  "paths": {
    "docs": "docs",
    "plugins": "plugins",
    "themes": "themes",
    "blocks": "blocks",
    "output": "dist"
  },
  "staticFiles": ["install.sh"],
  "postTypes": {
    "pages": {
      "titlePattern": "%title% (| %parent%) | %site-title%"
    },
    "posts": {
      "label": "Blog",
      "permalink": "/blog/%year%/%monthnum%/%postname%/"
    },
    "guides": {
      "type": "guide",
      "label": "Guides",
      "hierarchical": true
    }
  },
  "defaults": {
    "seo": {
      "noindex": false,
      "image": "assets/social.png"
    },
    "feed": false
  },
  "sitemap": true,
  "robots": {
    "rules": ["User-agent: *", "Allow: /"]
  }
}
```

**Warning:** On each build, Gutendocs empties and refills the output folder. Point an external `paths.output`, such as `"../site"` beside the project or an absolute path, only at a dedicated folder that holds no files you need to keep.

See the `paths` rules for the folders that Gutendocs refuses.

## Required keys

Two keys are required whenever `gutendocs.json` exists.

| Key | Type | Rule |
| --- | --- | --- |
| `version` | number | Must be exactly `1`. A missing or different value fails validation. |
| `siteTitle` | string | Must be a nonblank string. Gutendocs trims surrounding whitespace and syncs the value with the WordPress Site Title. |

When the file is absent, Gutendocs derives `siteTitle` from the project folder name, so a starter project works without any configuration.

## Optional keys

Every other top-level key is optional. Omit a key to keep its default.

| Key | Type | Default | Rules and effect |
| --- | --- | --- | --- |
| `siteTagline` | string | `""` (empty) | Single-line plain text without control characters. An empty string clears the tagline. Gutendocs syncs the value with the WordPress Tagline. |
| `logo` | string | none | Relative path to a local image inside `paths.docs`, such as `"assets/logo.png"`. The extension must be `.png`, `.jpg`, `.jpeg`, `.webp`, `.avif`, `.gif`, or `.svg`. URLs, absolute paths, and paths that leave `paths.docs` fail validation. |
| `siteUrl` | string | none | Absolute `http://` or `https://` URL of the published site, such as `"https://example.org/"` or `"https://example.org/manual/"`. Gutendocs adds a trailing slash when one is missing. Credentials, query strings, fragments, and loopback hosts such as `localhost` fail validation. Canonical URLs, `sitemap.xml`, and feeds use this value. |
| `wordpress` | string | `"latest"` | Either `"latest"` or an exact stable release number such as `"6.8.1"` or `"6.8"`. Other values fail validation. |
| `theme` | string | `"gutendocs"` | Lowercase slug made of letters, digits, and interior hyphens. The slug names a theme in `paths.themes` or a stock WordPress theme. |
| `paths` | object | See the `paths` section | Sets the project folders. Only the keys `docs`, `plugins`, `themes`, `blocks`, and `output` are allowed. |
| `staticFiles` | array of strings | `[]` (empty) | Flat file names copied from `static/` at the project root to the site root on build. See the `staticFiles` section for the naming rules. |
| `postTypes` | object | Built-in `pages`, `posts`, and non-public `patterns` only | Maps a folder under `paths.docs` to a WordPress post type. See the `postTypes` section. |
| `permalink` | string | Folder-based URLs | Allowed only inside a `postTypes` entry. See the `permalink` section. |
| `titlePattern` | string | `%title% \| %site-title%` | Allowed only inside a `postTypes` entry. See the `titlePattern` section. |
| `defaults` | object | `{}` (empty) | Site-wide `seo` values and a site-wide `feed` switch. See the `defaults` section. |
| `sitemap` | boolean | `true` | Set to `false` to stop Gutendocs from writing `sitemap.xml`. |
| `robots` | boolean or object | `{ "rules": ["User-agent: *", "Allow: /"] }` | Set to `false` to disable `robots.txt`, or set `rules` to your own directive strings. See the `sitemap` and `robots` section. |

## `paths`

The `paths` object sets the folders that Gutendocs reads and writes. Each value names one folder, and you can set any subset of the five keys.

| Key | Default | Rule |
| --- | --- | --- |
| `paths.docs` | `"docs"` | Relative folder inside the project root that holds the Markdown files. |
| `paths.plugins` | `"plugins"` | Relative folder inside the project root that holds local WordPress plugins. |
| `paths.themes` | `"themes"` | Relative folder inside the project root that holds themes. |
| `paths.blocks` | `"blocks"` | Relative folder inside the project root that holds custom blocks. |
| `paths.output` | `"dist"` | Folder that receives the static build. A relative path, a path beside the project such as `"../site"`, or an absolute path in your operating system format, such as `/srv/site`. |

The four input folders (`docs`, `plugins`, `themes`, and `blocks`) must stay inside the project root. Their values must be relative paths with forward slashes, without `..` segments, and each folder must differ from the others. None of them may overlap `.git/` or `.gutendocs/`, and a path that escapes the project root through a symbolic link fails validation.

`paths.output` has stricter rules because a build replaces the folder content. Gutendocs refuses the file system root, the project root and its parent folders, your home folder and its parent folders, any folder that overlaps an input folder or `static/`, any path through `.git/` or `.gutendocs/`, and any path with a symbolic link in it. Choose a dedicated folder such as `dist/` or `../site` instead.

## `postTypes`

The `postTypes` object maps a folder slug under `paths.docs` to a WordPress post type. The folder key must be a lowercase slug, and the folder names `page`, `post`, and `pattern` are reserved and fail validation.

Each entry accepts only the fields `type`, `label`, `hierarchical`, `permalink`, and `titlePattern`.

| Field | Built-in `pages` | Built-in `posts` | Custom post type |
| --- | --- | --- | --- |
| `type` | Fixed to `"page"`. Omit it, or set that exact value. | Fixed to `"post"`. Omit it, or set that exact value. | Required. 1 to 20 lowercase letters, digits, underscores, or hyphens, starting with a letter or digit. Reserved WordPress types and a `type` that another custom entry already uses fail validation. |
| `label` | Optional. Defaults to `"Pages"`. | Optional. Defaults to `"Posts"`. | Required nonblank string, such as `"Guides"`. |
| `hierarchical` | Fixed to `true`. Omit it, or set that exact value. | Fixed to `false`. Omit it, or set that exact value. | Optional boolean. Defaults to `false`. |
| `permalink` | Optional string. | Optional string. | Optional string. |
| `titlePattern` | Optional string. Defaults to `%title% \| %site-title%` when omitted. | Optional string. Defaults to `%title% \| %site-title%` when omitted. | Optional string. Defaults to `%title% \| %site-title%` when omitted. |

The built-in `patterns` post type maps the `patterns` folder to the WordPress type `"wp_block"`. Its `type` is fixed to `"wp_block"`, its `label` defaults to `"Patterns"`, and its `hierarchical` value is fixed to `false`. Because `patterns` is non-public, files under `docs/patterns/` produce no public routes or standalone HTML files. For that reason, `permalink` and `titlePattern` are not allowed on `patterns` and fail validation when set. To learn how to reference patterns in content, see [Synced patterns and navigation blocks](./markdown-and-directives.md#synced-patterns-and-navigation-blocks).

For example, the `guides` entry in the full example creates a hierarchical post type for a `guides/` folder inside `paths.docs`. For the task behind these settings, see [Organize your site](../guides/organize-your-site.md).

### `permalink`

A `permalink` value in a `postTypes` entry replaces the default folder-based URL for every entry of that post type, in the local preview and in the static build. When a post type has no `permalink`, `pages` entries omit the `pages/` segment, other folders keep their folder segment, and a terminal `index.md` owns its folder route.

A pattern must start with `/`, and Gutendocs adds a trailing slash when one is missing. Literal segments accept ASCII letters (uppercase or lowercase), digits, and single interior hyphens. Use lowercase for literal segments. Gutendocs normalizes the final URLs and the built output paths in `dist/` to lowercase with a trailing slash. Whitespace, backslashes, `?`, `#`, `*`, empty segments (`//`), encoded separators (`%2F` or `%5C`), and dot segments fail validation. An unknown placeholder also fails validation.

The pattern accepts the following placeholders.

| Placeholder | Value |
| --- | --- |
| `%path%` | Folder-relative path of the entry without a terminal `index`, such as `sub1/page2`. |
| `%postname%` | Leaf slug of the entry without a terminal `index`. |
| `%slug%` | Same value as `%postname%`. |
| `%folder%` | Content folder slug, such as `posts`. |
| `%type%` | WordPress post type, such as `post`. |
| `%year%` | Four-digit year from the entry `date`. |
| `%month%` | Two-digit month from the entry `date`. |
| `%monthnum%` | Two-digit month from the entry `date`. Same value as `%month%`. |
| `%day%` | Two-digit day from the entry `date`. |
| `%hour%` | Two-digit hour from the entry `date`. |
| `%minute%` | Two-digit minute from the entry `date`. |
| `%second%` | Two-digit second from the entry `date`. |

A pattern that uses any date placeholder requires a valid ISO 8601 `date` in the frontmatter of every entry of that post type. A missing `date` fails validation. The rule also applies to parent index files that Gutendocs synthesises for missing folders in a hierarchical post type, so give those parent files a real `date` or avoid date placeholders for that type.

### `titlePattern`

A `titlePattern` value in a `postTypes` entry formats the `<title>` element and the `og:title` and `twitter:title` values for entries of that post type. Gutendocs sets those values in two steps. An explicit `seo.title` in an entry's frontmatter sets the complete title. When an entry has no `seo.title`, Gutendocs resolves the `titlePattern` for that entry's post type. You define `titlePattern` only in `gutendocs.json`, inside a `postTypes` entry. When that entry omits `titlePattern`, Gutendocs uses `"%title% | %site-title%"`.

The pattern is single-line plain text. HTML tags, control characters, and unknown placeholders fail validation. The pattern accepts the following placeholders.

| Placeholder | Value |
| --- | --- |
| `%title%` | Page title of the entry. When the page title is empty, this placeholder expands to empty text and Gutendocs does not substitute `siteTitle`. |
| `%parent%` | Title of the nearest parent entry, or the repeated parent titles inside a parent group. |
| `%site-title%` | Value of `siteTitle`. |
| `%site-tagline%` | Value of `siteTagline`. |
| `%date%` | Entry `date` as `YYYY-MM-DD`. |
| `%year%` | Four-digit year from the entry `date`. |
| `%month%` | Two-digit month from the entry `date`. |
| `%monthnum%` | Two-digit month from the entry `date`. Same value as `%month%`. |
| `%day%` | Two-digit day from the entry `date`. |
| `%hour%` | Two-digit hour from the entry `date`. |
| `%minute%` | Two-digit minute from the entry `date`. |
| `%second%` | Two-digit second from the entry `date`. |

Both `%title%` and `%parent%` use the `title` of each entry rather than `navTitle`. Wrap `%parent%` in parentheses to repeat that part once for each ancestor, nearest parent first, as in `"%title% (| %parent%) | %site-title%"`. The root `index.md` never counts as a parent, and Gutendocs omits the whole group for an entry without parents. Parenthesised text without `%parent%` stays literal text. Write `\(` and `\)` for literal parentheses inside a group, because a nested unescaped `(` inside a group and an unclosed `(` fail validation.

Date placeholders in a `titlePattern` use the entry `date`. For an entry without a valid `date`, those placeholders expand to empty text. Gutendocs collapses extra whitespace and trims the resolved pattern. When the resolved pattern is empty, the title stays empty (`""`), and Gutendocs does not fall back to the page title or `siteTitle`.

For theme settings that use these keys, see [Customize themes](../guides/customize-themes.md).

## `staticFiles`

`staticFiles` lists files that Gutendocs copies from `static/` at the project root to the site root on build, such as an install script that readers download from your site root. Gutendocs copies each listed file to the site root with its exact filename casing preserved, such as `CNAME`. Content URLs follow a different rule and are always lowercase.

Each entry must be a flat file name in `static/`, and the named file must exist there as a regular file. Entries fail validation when they contain a path separator, point at a dotfile, use spaces or a trailing dot, repeat another entry with different letter case, use a reserved output name such as `index.html`, `sitemap.xml`, `robots.txt`, `feed.xml`, `assets`, or `pagefind`, or use a forbidden extension such as `.md`, `.php`, `.pem`, or `.key`.

## `defaults`

The `defaults` object sets site-wide values that an entry can override in its frontmatter. It accepts only the `seo` object and the `feed` switch.

| Key | Type | Rule |
| --- | --- | --- |
| `defaults.seo.description` | string | Single-line plain text without HTML. |
| `defaults.seo.noindex` | boolean | Set to `true` to keep entries out of search indexes unless an entry overrides the value. |
| `defaults.seo.image` | string | Relative path to a local image inside `paths.docs`, with the same rules as `logo`. |
| `defaults.feed` | boolean | Set to `false` to exclude entries from RSS feeds unless an entry sets `feed: true`. |

Gutendocs rejects keys in `defaults` that belong to a single entry, such as `title`, `navTitle`, `order`, `status`, `featuredImage`, and `aliases`. Set those keys in frontmatter instead. Unknown keys inside `defaults` and inside `defaults.seo` also fail validation.

For the full list of frontmatter keys, see [Frontmatter](./frontmatter.md).

## `sitemap` and `robots`

`sitemap` is a boolean that defaults to `true`. With `siteUrl` set, Gutendocs writes `sitemap.xml` for the published site. Set `"sitemap": false` to skip that file.

`robots` controls `robots.txt`. It defaults to `{ "rules": ["User-agent: *", "Allow: /"] }`. Set `"robots": false` to write no `robots.txt`, or set `rules` to a non-empty array of single-line directive strings. A manual `Sitemap:` line inside `rules` fails validation, because Gutendocs appends that line itself when `siteUrl` is set and `sitemap` is enabled.

For the workflow behind these settings, see [SEO, sitemaps, and feeds](../guides/seo-sitemaps-and-feeds.md).

## Validation rules

Gutendocs applies the following rules to the whole file, in addition to the rules for each key in the tables.

- The file must contain one JSON object. Invalid JSON fails with the position of the syntax error.
- Duplicate keys fail validation. Gutendocs parses the file strictly and reports the repeated key instead of keeping the last value.
- Unknown keys fail validation at every level: at the top level, inside `paths`, inside `robots`, inside each `postTypes` entry, and inside `defaults` and `defaults.seo`. The error names the allowed keys for that level. For example, `title` and `tagline` are unknown keys at the top level; use `siteTitle` and `siteTagline`.
- A value with the wrong type fails validation, such as a string where a boolean or an object belongs.
- Keys in `gutendocs.json` are case-sensitive. A key with different casing, such as `SiteTitle`, fails validation as an unknown key.
- `theme` slugs and `postTypes` folder keys must match the lowercase slug form. A value with uppercase letters or other characters fails validation.
- Markdown files and subfolders inside a content folder accept uppercase ASCII letters. Gutendocs normalizes their final URLs to lowercase.
- `permalink` and `titlePattern` appear only inside a `postTypes` entry. A top-level `permalink` or `titlePattern` key fails validation as an unknown key.

Run `gutendocs check` in the project root after you edit `gutendocs.json`. The command reports each invalid key with the expected form, so you can fix the file before you edit, preview, or build the site.
