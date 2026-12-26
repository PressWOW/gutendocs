---
# docs-goal: Define every gutendocs.json field with defaults and limits
# docs-audience: Site owners and developers
# docs-proficiency: intermediate
title: Configuration
order: 20
parent: look-it-up/index
seo:
  description: "Every gutendocs.json field: siteUrl, defaults, sitemap, robots, paths, post types, and themes."
---

One file configures a project: `gutendocs.json` in the project root. It is optional; create it only when overriding defaults. Every optional field has a default, and unknown keys are rejected with an error that names the key.

```json title="gutendocs.json"
{
  "version": 1,
  "title": "My docs",
  "paths": {
    "output": "../site-output"
  }
}
```

## Required fields

| Field | Type | Meaning |
| --- | --- | --- |
| `version` | number | Config format version. Must be `1`. |
| `title` | string | Site title. Must be non-blank. |

The config format is `version: 1` for these settings. Existing projects without any of the fields below build and edit as before.

## Optional fields

::::tabs
:::tab {"label":"wordpress"}
Set `wordpress` to `"latest"` (the default) to use the current stable WordPress release, or pin an exact release such as `"7.2"`. Apart from `"latest"`, only exact stable version numbers are accepted, never branch names like `nightly`. When set to `"latest"`, Gutendocs caches the resolved release for 24 hours and falls back to the cached release when offline; run `gutendocs update-wordpress` to check for a newer release immediately.

Set `wordpressStorage` to `"shared"` (the default) to reuse one read-only WordPress installation per version in your user cache (`~/.cache/gutendocs/wordpress/`), or set `"wordpressStorage": "project"` to keep a separate WordPress installation inside `.gutendocs/wordpress/` for that project. Stock WordPress core themes are part of the WordPress release, so pin `wordpress` when you select a stock theme by slug, or commit the theme under your themes folder.
:::
:::tab {"label":"theme"}
Set `theme` to a theme slug. `"gutendocs"` uses `themes/gutendocs/` when present and otherwise the bundled theme, which is a pure block theme with `style.css`, `theme.json`, `templates/`, and `parts/` and no PHP. Any other slug uses the folder with that name inside your themes folder when it has a valid `style.css`, and otherwise the stock WordPress core theme with that slug from the active WordPress release, for example `"twentytwentyfive"`. Your own theme can be a block, classic, hybrid, or child theme and can use PHP. Only the bundled theme must be PHP-free. A themes folder entry without a valid `style.css` fails at discovery, before WordPress starts. A missing stock theme slug and a child theme with a missing `Template:` parent fail during WordPress bootstrap preflight. See [Extending Gutendocs](../extending/index.md) for the full selection rules.
:::
:::tab {"label":"paths"}
Use `paths` to move the standard folders. Each key you omit keeps its default, so `{ "paths": { "docs": "content" } }` moves only the content folder.
:::
:::tab {"label":"buildWorkers"}
Set `buildWorkers` to an integer between `1` and `16` (default `4`) to control how many WordPress Playground workers render pages in parallel during `gutendocs build` on sites with 4 or more pages. Lower it on low-memory machines or raise it on large sites with many CPU cores.
:::
::::

### paths

| Key | Default | Holds |
| --- | --- | --- |
| `paths.docs` | `docs` | Markdown type folders (`pages/`, `posts/`) and their assets. |
| `paths.plugins` | `plugins` | WordPress plugins to install and activate for edit and build. |
| `paths.themes` | `themes` | WordPress themes. The active one is selected by `theme`. |
| `paths.blocks` | `blocks` | Lightweight Gutendocs block plugins. See [Extending Gutendocs](../extending/index.md). |
| `paths.output` | `dist` | Dedicated static build output folder for `gutendocs build`. |

Input paths (`docs`, `plugins`, `themes`, `blocks`) must be relative and stay inside the project root. `paths.output` also accepts parent traversal (such as `../site`) or an absolute path to an external dedicated folder, and can be overridden for a single run with `gutendocs build --output <folder>`. No path may use symlinks, overlap `.git/` or `.gutendocs/`, or target the filesystem root, home directory, or project root. `paths.output` must stay separate from every input folder (`docs`, `plugins`, `themes`, `blocks`, and `static`), and Gutendocs refuses to overwrite directories containing unrelated non-build files.

### postTypes

Folders under `docs/` map to content types. `pages` and `posts` are built in. Add your own under `postTypes`, keyed by folder name:

```json title="gutendocs.json"
{
  "version": 1,
  "title": "Docs",
  "postTypes": {
    "guides": { "type": "guide", "label": "Guides", "hierarchical": true }
  }
}
```

| Field | Meaning |
| --- | --- |
| `type` | WordPress post type key: lowercase letters, digits, underscores, or hyphens, at most 20 characters, and unique across your types. WordPress core post type names cannot be reused. |
| `label` | Plural display label, for example in wp-admin. |
| `hierarchical` | Optional boolean, default `false`. Set to `true` for page-like types that use `parent` ordering. |

Folder keys must use lowercase ASCII letters, digits, and hyphens (`[a-z0-9-]`), with no leading, trailing, or consecutive hyphens. The folder names `pages`, `page`, `posts`, and `post` are reserved and cannot be redefined.

### Migrating from deploy

`gutendocs deploy` and the `"deploy"` block in `gutendocs.json` have been removed, so `"deploy"` is rejected as an unknown key. Remove `"deploy"` from `gutendocs.json`, set `paths.output` (or pass `--output <folder>` to `gutendocs build`), and transfer the built folder with `rsync` or your host uploader. See [Publish your site](../run-your-site/publish-your-site.md).

## Site URL, SEO defaults, sitemap, and feeds

Search and social metadata, `sitemap.xml`, `robots.txt`, and RSS feeds share one set of settings. Set site-wide values in `gutendocs.json`, narrow them per content type, and override a single entry in its frontmatter. [Authoring](../authoring/index.md) covers the frontmatter fields and the Gutenberg sidebar.

```json title="gutendocs.json"
{
  "version": 1,
  "title": "Handbook",
  "siteUrl": "https://example.org/manual/",
  "defaults": {
    "seo": { "description": "Product handbook", "image": "assets/social.jpg" },
    "feed": false
  },
  "contentTypes": {
    "pages": { "seo": { "description": "Product handbook" } },
    "posts": { "feed": true },
    "guides": { "feed": true }
  },
  "sitemap": true,
  "robots": { "rules": ["User-agent: *", "Allow: /"] }
}
```

In this example `guides` is a folder registered under `postTypes`. `contentTypes` uses folder names as keys, so it covers `pages`, `posts`, and each custom folder. `postTypes` still registers custom types only. Unknown keys, unknown folders, and values in the wrong place are rejected with an error that names the field.

### siteUrl

`siteUrl` is the public address where the built site will be served. It is optional.

| Aspect | Rule |
| --- | --- |
| Form | Absolute `http://` or `https://` URL. A trailing slash is added if you leave it out. |
| Subpath | A path prefix is allowed, as in `https://example.org/manual/`. Page URLs are appended to that prefix once. |
| Rejected | Credentials, query strings, fragments, and loopback hosts such as `localhost`. |

Set `siteUrl` before you rely on canonical URLs, social card images, `sitemap.xml`, or RSS. Without it the build still writes portable HTML, and it prints one note that explains which outputs were skipped. Gutendocs does not use the editor address or `localhost` when `siteUrl` is missing.

### defaults and contentTypes

`defaults` applies to every entry. `contentTypes[folder]` applies to one content folder. Both accept the same fields:

| Field | Value | Built-in fallback |
| --- | --- | --- |
| `seo.title` | Nonblank text | The entry `title` |
| `seo.description` | Nonblank plain text | Omitted if no layer sets it |
| `seo.noindex` | Boolean | `false` |
| `seo.image` | Local image path | Absent |
| `feed` | Boolean | `true` for `posts`, `false` for other folders |

An image in `defaults` or `contentTypes` is a path inside your content folder (`docs/` by default), for example `assets/social.jpg`. An image set on an entry is relative to that entry file. The file must exist inside the content tree.

### How inheritance resolves

Each field resolves on its own, from the widest layer to the narrowest:

```text title="resolution order"
built-in fallback -> defaults -> contentTypes[folder] -> entry frontmatter
```

A value in a narrower layer replaces the same field from a wider layer, and other fields still inherit. `false` replaces `true`, so a type with feeds on can have a single entry with `feed: false`, and a `noindex: true` default can be lifted for one entry with `seo.noindex: false`. Omitting a field means inherit. Gutendocs writes only values you set on an entry into its Markdown file. Inherited values are shown in the editor, but they are never copied into frontmatter.

### sitemap

`sitemap` is a boolean and defaults to `true`. With `siteUrl` set, the build writes `sitemap.xml` at the site root. Set `"sitemap": false` to skip that file. The RSS settings below work independently of `sitemap`.

### robots

`robots` controls `robots.txt`:

| Value | Result |
| --- | --- |
| Omitted | Allow-all file with `User-agent: *` and `Allow: /` |
| `false` | No `robots.txt` |
| `{ "rules": [...] }` | Your rules, one single-line string per rule |

Write each rule as one line and leave out any `Sitemap:` line. When the build writes `sitemap.xml`, Gutendocs appends the absolute `Sitemap:` address for you. Without `siteUrl`, `robots.txt` is still written unless you disable it, and it has no `Sitemap:` line.

## What the build writes in the head and beside your pages

`gutendocs build` adds this output after rendering. The bundled theme has no PHP, and no SEO plugin is required.

Every page gets one `<title>`, an optional `<meta name="description">` when a description resolves, and a robots policy of `index,follow` or `noindex,follow`. Open Graph and Twitter tags contain the same title and description. With `siteUrl`, pages also get an absolute canonical link and `og:url`. Posts use `og:type` `article`; other entries use `website`.

### Social card image

The build uses the first image that is set, in this order:

1. Entry `seo.image`
2. Entry `featuredImage`
3. `contentTypes[folder].seo.image`
4. `defaults.seo.image`

The chosen file is copied to the output and referenced with an absolute URL when `siteUrl` is set. With `siteUrl` set, a page with a resolved social image uses the Twitter card type `summary_large_image`; otherwise it uses `summary`. See [Images and assets](../authoring/images.md) for how Featured Images are stored.

### sitemap.xml and RSS feeds

With `siteUrl` set, the build writes:

| Output | When it appears |
| --- | --- |
| `sitemap.xml` | `sitemap` is not `false` |
| `robots.txt` | `robots` is not `false`, with a `Sitemap:` line when `sitemap.xml` was written |
| `feed.xml` | At least one entry has an effective `feed` value of `true` |
| `<folder>/feed.xml` | The same, per content folder with such entries, for example `posts/feed.xml` |

Feeds are RSS 2.0. Each item links to the entry with its absolute address, which is also the item GUID, and items appear in route order. A feed has no publication date for an entry that does not supply one.

Only published entries with `noindex: false` and a canonical route enter `sitemap.xml` and the feeds. Drafts stay out even in a `gutendocs build --include-drafts` preview.

A page contains an RSS discovery tag, `<link rel="alternate" type="application/rss+xml">`, only for feeds the build actually wrote: the site-wide feed, and its own folder feed when that feed exists. Without `siteUrl`, the build omits canonical and social image URLs, `sitemap.xml`, RSS feeds, and discovery tags, and prints one note that says so.

To turn feeds off for a section, set `feed: false` in `defaults` or in that folder under `contentTypes`. To include a section that is off by default, set `feed: true` there. A single entry can override either choice with `feed` in its frontmatter, and in Gutenberg with the feed control described in [Authoring](../authoring/index.md).
