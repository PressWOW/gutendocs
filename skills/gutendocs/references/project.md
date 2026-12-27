# Gutendocs project setup, configuration, and frontmatter

## Contents

1. [Create a Gutendocs project without the CLI](#create-a-gutendocs-project-without-the-cli)
2. [Configuration (`gutendocs.json`)](#configuration-gutendocsjson)
3. [Frontmatter reference](#frontmatter-reference)
4. [Themes and plugins](#themes-and-plugins)

## Create a Gutendocs project without the CLI

When the `gutendocs` CLI is not installed in your environment, create the minimal project layout directly on disk:

```text
docs/
├── pages/
│   └── index.md
└── posts/
.gitignore
```

- `gutendocs.json` is optional; omit it unless you need to override defaults.
- Add `dist/` (or your custom `paths.output`) and `.gutendocs/` to `.gitignore`.
- Starter `docs/pages/index.md` (use the project title or omit `title` to infer it from the first `# H1` or filename):

```markdown
---
title: "My Docs"
---

Welcome to My Docs. Edit this page in WordPress with `gutendocs edit` or edit the Markdown file directly.

:::note[Next steps]
Run `gutendocs edit` to open WordPress admin Pages, `gutendocs preview` to view the local site, or `gutendocs build` to export static HTML to `dist/`.
:::
```

- File and folder names must be lowercase slugs (`[a-z0-9]` with interior hyphens). Do not use `assets` or `pagefind` as top-level slugs, or collide with `sitemap.xml`, `robots.txt`, `feed.xml`, or `<folder>/feed.xml`.
- Place `.md` files only under `docs/pages/`, `docs/posts/`, or folders declared in `postTypes`.

## Configuration (`gutendocs.json`)

Create `gutendocs.json` at the project root only when overriding defaults. `version` (`1`) and nonblank `title` are required whenever the file exists. Unknown keys and duplicate keys fail validation.

Minimal example (selecting a theme):

```json
{
  "version": 1,
  "title": "My Docs",
  "theme": "my-theme"
}
```

Full example showing optional keys:

```json
{
  "version": 1,
  "title": "Docs",
  "siteUrl": "https://docs.example.org/",
  "wordpress": "latest",
  "theme": "gutendocs",
  "paths": {
    "docs": "docs",
    "plugins": "plugins",
    "themes": "themes",
    "blocks": "blocks",
    "output": "dist"
  },
  "postTypes": {
    "guides": { "type": "guide", "label": "Guides", "hierarchical": true }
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

- `tagline`, `logo`: optional site tagline and relative local image path inside `paths.docs`.
- `siteUrl`: public `http://` or `https://` URL (no credentials, query, fragment, or loopback host); enables canonical URLs, `sitemap.xml`, and RSS feeds.
- `wordpress`: `"latest"` (default) or an exact stable release such as `"6.8.1"`.
- `theme`: lowercase slug for a theme in `paths.themes/` or a stock WordPress theme (default `"gutendocs"`).
- `paths`: input dirs (`docs`, `plugins`, `themes`, `blocks`) must be relative non-overlapping dirs inside the project root; `output` also accepts external dedicated folders (such as `../site` or an absolute path) while protecting project/home/filesystem roots, `.git/`, `.gutendocs/`, and symlinks.
- `staticFiles`: array of flat portable filenames in project-root `static/` copied to the site root on build (no dotfiles, paths, `.md`, `.php`, or secrets).
- `postTypes`: maps folder slugs to `{ "type", "label", "hierarchical" }` (`type` 1-20 lowercase letters/digits/`_`/`-`, not a reserved core type).
- `defaults`: site-wide overrides for `seo` (`title`, `description`, `noindex`, `image` relative to `paths.docs`) and `feed` (boolean). Entry-only keys are rejected here.
- `sitemap` (default `true`) and `robots` (`false` or `{ "rules": [...] }` with no manual `Sitemap:` lines).

## Frontmatter reference

Write explicit overrides only; omit defaults (`status: publish`, `order: 0`, directory-inferred `parent`, filename-matching `title` on create). Never add duplicate keys, YAML tags, YAML anchors/aliases, database IDs, or `null` except `parent: null`.

- `title`: nonblank string. When omitted, inferred from the first `# H1` then filename. When set, start body headings at `##`.
- `parent`: same-type stem without `.md` (include `/index` for folder index pages). Pages infer the nearest ancestor `<folder>/index` (or root `index` for siblings of `docs/pages/index.md`); use `parent: null` only to override a non-null inferred parent. Affects navigation only, never URLs.
- `order`: signed integer (default `0`); siblings sort by `order`, then stem.
- `status`: `publish` (default), `draft`, `private`, `pending`, or `future`.
- `date`: ISO-8601 date or timestamp synced with WordPress `post_date`.
- `seo`: overrides for `seo.title`, `seo.description` (single-line plain text, no HTML), `seo.noindex` (boolean), and `seo.image` (relative local image in `docs/`).
- `featuredImage`: relative path from the document to a local image inside `docs/`.
- `feed`: boolean override for RSS feed inclusion (default `true` for `posts`, `false` elsewhere).
- `aliases`: site-root-relative literal routes with leading and trailing `/` (for example `aliases: [/old-guide/]`); emit portable HTML redirects when published.
- Custom keys: any non-reserved top-level frontmatter key syncs bidirectionally with WordPress post meta.

## Themes and plugins

- **Themes**: Almost any WordPress theme works (block/FSE, classic PHP, hybrid, child with `Template:`, or stock WordPress). Multiple themes coexist under `<paths.themes>/`, and a project theme overrides a bundled or stock theme with the same slug. Use `gutendocs scaffold theme <slug> --type=block` or `--type=classic` when the CLI is available, then activate via `"theme": "<slug>"` in `gutendocs.json`. Optional template slots: `data-gutendocs="toc"` and `data-gutendocs="search"`. Committed Site Editor saves persist back into `<paths.themes>/<slug>/`.
- **Plugins**: Place each plugin in `<paths.plugins>/<slug>/` with one top-level PHP file declaring `Plugin Name:` (and optional `Requires Plugins:` for activation order). Static output has no PHP runtime: links or forms targeting `/wp-admin/`, `admin-ajax.php`, `/wp-json/`, `?rest_route=`, `wp-login.php`, `xmlrpc.php`, `wp-comments-post.php`, or external `<form action>` fail `gutendocs build`.
