---
# docs-goal: Define every gutendocs.json field with defaults and limits
# docs-audience: Site owners and developers
# docs-proficiency: intermediate
title: Configuration
order: 20
parent: look-it-up/index
seo:
  description: "Every gutendocs.json field: siteUrl, defaults, contentTypes, sitemap, robots, paths, post types, themes, and deploy targets."
---

One file configures a project: `gutendocs.json` in the project root. `gutendocs init` writes only the two required fields. Add other fields as you need them; every optional field has a default. Unknown keys are rejected with an error that names the key.

```json title="gutendocs.json"
{
  "version": 1,
  "title": "My docs",
  "deploy": {
    "local-copy": {
      "plugin": "folder",
      "options": { "path": "../site-output" }
    }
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
| `paths.output` | `dist` | Static build output and the input for `gutendocs deploy`. |

All paths must be relative and stay inside the project. Absolute paths and `..` segments are rejected before anything runs. No path may overlap `.git/` or `.gutendocs/`, and configured folders must be distinct from each other. Input folders may be nested inside each other. Only the output folder must stay separate from every input folder, including `deploy-plugins/`.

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

### deploy

`deploy` maps target names to adapters. Each target needs a `plugin` slug and an `options` object, and the adapter validates those options before any build or upload starts. A target can also set `redirects` beside `plugin` and `options`. Target names must use lowercase ASCII letters, digits, and hyphens (`[a-z0-9-]`), with no leading, trailing, or consecutive hyphens. Running `gutendocs deploy` with no target name uses the target named `default`.

`redirects` takes `"auto"` (the default), `"html"`, `"htaccess"`, or `"_redirects"`. The `folder`, `rsync`, and `sftp` adapters work with any static host, so under `"auto"` they default to `"html"` and include the HTML redirect stubs that `gutendocs build` writes for each alias. Set `"htaccess"` for exact Apache 301 rules, or `"_redirects"` for exact source, destination, and `301` lines; both respect the `siteUrl` subpath. Native rules are staged in a temporary copy made for that target at deploy time, so `paths.output` and its build manifest stay unchanged and can be reused for other targets. Gutendocs never overwrites an unmanaged `.htaccess` or `_redirects` file. Removing native rules or switching away from them needs explicit managed cleanup with `--delete`; without it, deploy stops and gives instructions.

All three built-in adapters accept an optional `exclude` option: an array of POSIX globs matched against files in the build output. Exclude patterns that would drop active redirect stubs, their destinations, or generated native rules are rejected.

| Adapter | Required options | Notes |
| --- | --- | --- |
| `folder` | `path` | Copies the build to a local folder. |
| `rsync` | `host`, `path` | Uploads over SSH with an installed `rsync`. Optional `user` and `port`. |
| `sftp` | `host`, `path` | Uploads with a built-in SSH client; no `rsync` installation needed. Optional `user`, `port`, and `concurrency` (1 to 16, default 4). |

The `folder` adapter needs a `path` outside the project root. The path must not overlap any `paths.*` folder and cannot be the filesystem root.

For `rsync`, `host` accepts a hostname, an IP address, or an alias from your SSH config. Its `path` must start with `/` or `~/` and cannot be `/`, `~`, or `~/` on its own. It reads these environment variables when set: `SSH_AUTH_SOCK`, `GUTENDOCS_SSH_CONFIG`, `GUTENDOCS_SSH_KNOWN_HOSTS`, `GUTENDOCS_SSH_KEY_FILE`, `GUTENDOCS_RSYNC_BIN`, and `GUTENDOCS_SSH_BIN`. The adapter connects with `BatchMode=yes` and `StrictHostKeyChecking=yes`, so the server host key must be in your `known_hosts` file.

`sftp` follows the same `host` and `path` rules as `rsync`. It reads these environment variables when set: `SSH_AUTH_SOCK`, `GUTENDOCS_SSH_CONFIG`, `GUTENDOCS_SSH_KNOWN_HOSTS`, `GUTENDOCS_SSH_USER`, `GUTENDOCS_SSH_KEY_FILE`, `GUTENDOCS_SSH_PRIVATE_KEY`, and `GUTENDOCS_SSH_PASSPHRASE`. It verifies the server host key against `known_hosts` and rejects unknown hosts.

```json title="gutendocs.json"
{
  "version": 1,
  "title": "Docs",
  "deploy": {
    "default": { "plugin": "folder", "options": { "path": "../site-output" } },
    "docs-server": {
      "plugin": "sftp",
      "redirects": "htaccess",
      "options": { "host": "docs.example.com", "path": "/var/www/docs", "user": "deploy" }
    }
  }
}
```

Don’t set `options.delete` in `gutendocs.json`; Gutendocs rejects it. Pass `--delete` on the command line instead. It removes only files recorded in `.gutendocs/deploy-state/<target>.json` from earlier deploys.

:::danger[Never put credentials in gutendocs.json]
Passwords and keys in config get committed to Git. The deploy adapters read credentials from your SSH agent, SSH key files, or environment variables instead, and Gutendocs rejects plaintext passwords, keys, and tokens in deploy options.
:::

Project-specific adapters live in `deploy-plugins/<slug>/index.mjs` and implement the same contract as the built-ins. See [Extending Gutendocs](../extending/index.md). A custom adapter can declare optional `capabilities.redirects`, for example `{ "formats": ["html", "htaccess"], "default": "html" }`. If it omits `capabilities.redirects`, the target ships HTML redirect stubs only.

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
