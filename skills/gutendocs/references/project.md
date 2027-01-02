# Gutendocs project setup, configuration, and frontmatter

## Contents

1. [Create a Gutendocs project without the CLI](#create-a-gutendocs-project-without-the-cli)
2. [Configuration (`gutendocs.json`)](#configuration-gutendocsjson)
3. [Post types, `permalink`, and `titlePattern`](#post-types-permalink-and-titlepattern)
4. [Folder hierarchy and frontmatter](#folder-hierarchy-and-frontmatter)
5. [Themes and plugins](#themes-and-plugins)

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

- Lowercase slugs (`[a-z0-9]` with single interior hyphens) are recommended for Markdown content files and subfolders inside content directories, though uppercase ASCII letters (including mixed-case `index.md` and `.md` extensions) are accepted on disk. Spaces, underscores, leading/trailing/double hyphens, and non-ASCII characters are rejected.
- Every generated URL and built output path in `dist/` is always lowercase (including canonical links, sitemaps, RSS feeds, search entries, and redirect stubs). Relative `.md` links and internal route links resolve case-insensitively and emit canonical lowercase URLs.
- Case-only file/folder collisions (such as `About.md` alongside `about.md`, or `Guides/a.md` alongside `guides/b.md`) and case-insensitive reserved path collisions fail `gutendocs check` and `gutendocs build`. Do not use `assets` (at any level, in any case) or top-level `pagefind`, and do not collide with `sitemap.xml`, `robots.txt`, `feed.xml`, or `<folder>/feed.xml`.
- Place `.md` files only under `docs/pages/`, `docs/posts/`, `docs/patterns/` (created on demand for reusable patterns), or folders declared in `postTypes`.

## Configuration (`gutendocs.json`)

Create `gutendocs.json` at the project root only when overriding defaults. `version` (`1`) and nonblank `siteTitle` are required whenever the file exists. Keys are case-sensitive; unknown keys (including legacy `title` and `tagline`) and duplicate keys fail validation.

Minimal example (selecting a theme):

```json
{
  "version": 1,
  "siteTitle": "My Docs",
  "theme": "my-theme"
}
```

Full example showing optional keys:

```json
{
  "version": 1,
  "siteTitle": "Docs",
  "siteTagline": "Product documentation",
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

- `siteTitle`, `siteTagline`, `logo`: `siteTitle` is required and syncs with WordPress Site Title; `siteTagline` (optional) syncs with WordPress Tagline; `logo` (optional) is a relative local image path inside `paths.docs`. There are no migrations or fallbacks for old `title` or `tagline` keys.
- `siteUrl`: public `http://` or `https://` URL (no credentials, query, fragment, or loopback host); enables canonical URLs, `sitemap.xml`, and RSS feeds.
- `wordpress`: `"latest"` (default) or an exact stable release such as `"6.8.1"`.
- `theme`: lowercase slug for a theme in `paths.themes/` or a stock WordPress theme (default `"gutendocs"`).
- `paths`: input dirs (`docs`, `plugins`, `themes`, `blocks`) must be relative non-overlapping dirs inside the project root; `output` also accepts external dedicated folders (such as `../site` or an absolute path) while protecting project/home/filesystem roots, `.git/`, `.gutendocs/`, and symlinks.
- `staticFiles`: array of flat portable filenames in project-root `static/` copied to the site root on build with their exact filename casing preserved (such as `CNAME`; no dotfiles, paths, `.md`, `.php`, or secrets).
- `defaults`: site-wide overrides for `seo` (`description`, `noindex`, `image` relative to `paths.docs`) and `feed` (boolean). Entry-only keys (including `navTitle`) and removed `defaults.seo.title` fail validation (use `postTypes.<folder>.titlePattern` instead).
- `sitemap` (default `true`) and `robots` (`false` or `{ "rules": [...] }` with no manual `Sitemap:` lines).

## Post types, `permalink`, and `titlePattern`

`postTypes` maps folder slugs under `paths.docs` to WordPress post types. Folder keys must be lowercase slugs; `"page"`, `"post"`, and `"pattern"` are reserved.

- Built-in `"pages"` (`type: "page"`, `hierarchical: true`, public) and `"posts"` (`type: "post"`, `hierarchical: false`, public): configure any combination of `label`, `permalink`, and `titlePattern`. Keep `type` and `hierarchical` omitted (changing them fails validation).
- Built-in `"patterns"` (`type: "wp_block"`, `hierarchical: false`, non-public): stored on demand under `docs/patterns/` (subfolders supported; not scaffolded by `gutendocs init`). Produces no public routes or `dist/` HTML and is excluded from `sitemap.xml`, RSS feeds, search, page lists, and `prev`/`next` navigation. Only `label` can be configured in `postTypes.patterns`; `permalink`, `titlePattern`, and changing `type`/`hierarchical` fail validation.
- Custom post types: require `type` (1-20 lowercase letters, digits, `_`, or `-`, not a reserved core WordPress type) and nonblank `label`; optional `hierarchical` (boolean, default `false`), `permalink`, and `titlePattern`.

### `permalink`

Optional per post type. When omitted, entries keep default folder URLs (`pages/` omitted, other folders kept, terminal `index.md` owns its folder route). When set, `permalink` replaces the default URL structure completely, including the folder segment, in both local preview and static build.

- Must start with `/` and use ASCII slug literal segments (`[A-Za-z0-9]` with single interior hyphens; lowercase recommended). Gutendocs normalizes final URLs and built output paths to lowercase with a trailing `/`.
- Placeholders: `%path%` (folder-relative path without terminal `index`), `%postname%` and `%slug%` (leaf slug without `index`), `%folder%` (content folder slug), `%type%` (WordPress post type), and date parts `%year%`, `%month%`, `%monthnum%`, `%day%`, `%hour%`, `%minute%`, `%second%` (`%month%` and `%monthnum%` are both two-digit month numbers).
- Using any date placeholder requires a valid ISO-8601 `date` frontmatter field on every document in that post type (missing `date` fails validation, including for missing parent index pages in hierarchical types).

### `titlePattern`

Optional per post type in `gutendocs.json` (the only place `titlePattern` can be defined). Single-line plain text (no HTML) that formats `<title>`, `og:title`, and `twitter:title` when `seo.title` is omitted.

- Precedence (two steps):
  1. Frontmatter `seo.title` sets the complete title when present (must be nonblank; omit it to use `titlePattern`).
  2. Otherwise, resolve the post type's `titlePattern` from `gutendocs.json`, defaulting to `%title% | %site-title%` when not defined.
- Empty page title: `%title%` uses the page title; when empty, `%title%` resolves to `""` and an empty resolved pattern stays `""` without falling back to `siteTitle`.
- Placeholders: `%title%`, `%parent%`, `%site-title%`, `%site-tagline%`, `%date%` (`YYYY-MM-DD`), `%year%`, `%month%`, `%monthnum%`, `%day%`, `%hour%`, `%minute%`, `%second%`.
- Repeating parent groups: wrap `%parent%` in parentheses, such as `"%title% (| %parent%) | %site-title%"`. The group repeats once per ancestor from nearest parent upward and excludes root `index.md`. When an entry has no parents, the group is omitted. Use `\(` and `\)` for literal parentheses inside a group; parenthesized text without `%parent%` stays literal.

## Folder hierarchy and frontmatter

### Folder-based parent hierarchy

The `parent:` frontmatter key is removed and rejected if present. For hierarchical content types (`pages`, or custom `postTypes` with `"hierarchical": true`), parent hierarchy is defined strictly by folder structure:

- Top-level files directly inside `docs/pages/` (such as `docs/pages/about.md`) and top-level folder indexes (`docs/pages/sub1/index.md`) have no parent.
- A nested file `sub1/page2.md` (or `sub1/sub2/index.md`) uses `sub1/index.md` as its parent.
- If `sub1/index.md` does not exist, Gutendocs falls back to `sub1.md`.
- If neither `sub1/index.md` nor `sub1.md` exists, Gutendocs synthesizes an empty placeholder `sub1/index.md` (with folder-derived title) in both preview/edit and static build. This applies recursively up nested folders.
- Folder and index matching is case-insensitive (for example `Guides/Setup.md` resolves `Guides/Index.md` or `Guides.md`, or synthesizes a placeholder at `/guides/`). Saving an existing mixed-case file in Gutenberg updates that exact file on disk without creating a lowercase duplicate, while newly created pages in Gutenberg continue to use lowercase filenames.

### Frontmatter reference

Write explicit overrides only; omit defaults (`status: publish`, `order: 0`, filename-matching `title` on create). Frontmatter keys are case-sensitive. Never add `parent:`, duplicate keys, YAML tags, YAML anchors/aliases, database IDs, or `null` values.

- `title`: nonblank string. When omitted, inferred from the first `# H1` then filename. When set, start body headings at `##`.
- `navTitle`: optional entry-only navigation label for public documents (nonblank single-line plain text; no HTML tags, newlines, or control characters). Omit it to use `title` (blank strings and `null` fail validation; in Gutenberg, clearing **Navigation title** or clicking **Reset** removes it). Replaces `title` in automatic menus (`core/page-list`, classic `wp_list_pages()`/`wp_page_menu()`, and `data-gutendocs="sidebar"` / `data-gutendocs="prev-next"` slots) in preview and build, while keeping `title` for the page `<h1>`, `<title>`/`og:title`/`twitter:title`/`titlePattern`, search, RSS feeds, admin lists, sibling sort order, and manual `core/navigation-link` / `core/navigation-submenu` labels.
- `order`: signed integer (default `0`); siblings sort by `order`, then `title` (never `navTitle`).
- `status`: `publish` (default), `draft`, `private`, `pending`, or `future`.
- `date`: ISO-8601 date or timestamp synced with WordPress `post_date` (required when the post type's `permalink` uses date placeholders).
- `seo`: overrides for `seo.title` (nonblank single-line plain text; sets the complete title; omit to use `titlePattern`), `seo.description` (single-line plain text, no HTML; `""` clears an inherited `defaults.seo.description`), `seo.noindex` (boolean), and `seo.image` (relative local image in `docs/`).
- `featuredImage`: relative path from the document to a local image inside `docs/`.
- `feed`: boolean override for RSS feed inclusion (default `true` for `posts`, `false` elsewhere).
- `aliases`: site-root-relative literal routes with leading and trailing `/` (for example `aliases: [/old-guide/]`). Uppercase ASCII letters in route segments are accepted and normalized to lowercase final URLs and output paths; collisions with live routes, other aliases, or reserved paths are checked case-insensitively. Emit portable HTML redirects when published.
- Custom keys: any non-reserved top-level frontmatter key syncs bidirectionally with WordPress post meta (for example `wp_pattern_sync_status: unsynced` on user-created unsynced patterns under `docs/patterns/`).
- Non-public patterns (`docs/patterns/*.md`): reject `navTitle` on validation, have no `navTitle`, SEO, `aliases`, or `featuredImage` sidebar settings in Gutenberg, and never emit public pages or redirects.

## Themes and plugins

- Themes: Almost any WordPress theme works (block/FSE, classic PHP, hybrid, child with `Template:`, or stock WordPress). Multiple themes coexist under `<paths.themes>/`, and a project theme overrides a bundled or stock theme with the same slug. Use `gutendocs scaffold theme <slug> --type=block` or `--type=classic` when the CLI is available, then activate via `"theme": "<slug>"` in `gutendocs.json`. Committed Site Editor saves persist back into `<paths.themes>/<slug>/`; templates and parts (`templates/*.html`, `parts/*.html`) persist synced patterns as `<!-- wp:block {"ref":"patterns/<slug>.md"} /-->` and navigation blocks inline without `ref`.
- Bundled `gutendocs` default theme: ships a neutral light/dark palette following OS preference with a header switcher (`localStorage['gutendocs.theme']`, applied pre-paint via `data-gd-theme` on `<html>`), collapsible nested sidebar sections (active branch expanded), and a mobile navigation drawer. Child themes (`Template: gutendocs`) can override palette colors, `settings.custom.dark` tokens, and fonts in `theme.json`.
- Optional template slots for custom themes: `data-gutendocs="toc"`, `data-gutendocs="search"`, and `data-gd-theme-switcher` with a child `<select data-gd-theme-select>` to opt into the built-in theme switcher script.
- Plugins: Place each plugin in `<paths.plugins>/<slug>/` with one top-level PHP file declaring `Plugin Name:` (and optional `Requires Plugins:` for activation order). Static output has no PHP runtime: links or forms targeting `/wp-admin/`, `admin-ajax.php`, `/wp-json/`, `?rest_route=`, `wp-login.php`, `xmlrpc.php`, `wp-comments-post.php`, or external `<form action>` fail `gutendocs build`.
