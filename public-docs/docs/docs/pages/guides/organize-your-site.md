---
# docs-prior-knowledge: Has a working project with at least one page.
# docs-task: Structure sections, control navigation order and menu labels, add blog posts or custom post types, and customize URLs and page titles.
# docs-goal: Build multi-level documentation trees with folders, sort sibling pages, set shorter automatic menu labels with navTitle, configure pages, posts, and custom postTypes, set custom permalink and titlePattern rules, and publish redirect aliases.
# docs-scope: Folder-based parent hierarchy, order sorting, setting shorter labels for automatic navigation menus with navTitle (and Navigation title in Gutenberg), brief WordPress orientation to post types (including built-in pages, posts, and non-public patterns), configuring pages, posts, patterns, and custom postTypes in gutendocs.json, permalink and titlePattern examples, draft and private statuses, and aliases redirects.
# docs-out-of-scope: Exhaustive gutendocs.json and frontmatter schemas (link to Reference).
title: Organize your site
order: 40
seo:
  description: Structure sections with folders, set navigation order and menu labels, add posts and custom post types, customize URLs and page titles with permalink and titlePattern, and redirect moved pages with aliases.
---

A page's folder sets its place in the site tree, and the `order` value in its frontmatter sets its place among the pages in the same folder. You build the tree by moving Markdown files, and you use `gutendocs.json` only when you need posts, a custom post type, or different URLs and page titles.

## Before you start

Open a Gutendocs project that already has at least one page, for example from [Getting started](../getting-started/index.md). You edit Markdown files and `gutendocs.json` for most of this guide, so if you are new to editing files directly, keep [Write in Markdown](./write-in-markdown.md) nearby. After each change, run `gutendocs check` to catch broken links, duplicate URLs, and invalid settings before you build.

## Build a section with folders

For pages, the folder structure is the page hierarchy. A file inside a folder is a child of that folder's page, and the sidebar navigation follows the same tree.

This layout creates a **Guides** section with two child pages:

```text
docs/pages/
├── index.md
└── guides/
    ├── index.md
    ├── install.md
    └── organize-your-site.md
```

- `docs/pages/index.md` is the page for `/`. URLs for files under `docs/pages/` do not include `pages/`, so `guides/install.md` has the URL `/guides/install/`.
- An `index.md` at the end of a path is the page for its folder route. `guides/index.md` is the page for `/guides/` and the parent of the other files in `guides/`.
- A nested file such as `guides/install.md` uses `guides/index.md` as its parent. If that file is missing, Gutendocs falls back to `guides.md`. If neither file exists, Gutendocs creates an empty placeholder page with a folder-derived title in the editor, the preview, and the build, so the child page still has a parent. When you are ready to give the section its own content and title, add a real `guides/index.md`.
- The same fallback applies at every level, so `guides/advanced/tuning.md` gets parents from `guides/advanced/index.md` (or `guides/advanced.md`, or a placeholder) and then from `guides/index.md`.

Use lowercase file and folder names inside content folders such as `docs/pages/`. Lowercase keeps paths portable. Gutendocs accepts uppercase ASCII letters in Markdown file names, subfolder names, and file extensions, including mixed-case `Index.md` files and `.MD` extensions. Parent matching ignores letter case: `Guides/Setup.md` uses `Guides/Index.md` or `Guides.md` as its parent, and Gutendocs creates an empty placeholder at `/guides/` when neither file exists. Final URLs and built output paths in `dist/` are always lowercase, so `Guides/Setup.md` publishes at `/guides/setup/`.

Do not create names that differ only by letter case. `About.md` next to `about.md`, or `Guides/` next to `guides/`, fails `gutendocs check` because both forms map to the same route or folder. Reserved paths fail in any letter case, so a folder named `Assets/` also fails `gutendocs check`. Folder keys for `postTypes` in `gutendocs.json` and their top-level content folders under `docs/`, such as `docs/pages/` or `docs/tutorials/`, remain lowercase slugs. Files and subfolders inside those folders accept uppercase ASCII letters.

Hierarchy comes from folders only. Do not set `parent:` in frontmatter, because `gutendocs check` rejects it. To change a page's parent, move its file into the new folder. Update any relative `.md` links and media paths that pointed to the old location. If you want the old URL to keep working, add an `aliases` entry (see [Redirect a moved page with aliases](#redirect-a-moved-page-with-aliases)).

Do not give two files the same route. `guides.md` and `guides/index.md` both map to `/guides/`, and `gutendocs check` reports the conflict.

## Set the order of sibling pages

Sibling pages sort by the `order` integer in frontmatter, then by title. The default is `0`, so pages without an `order` value sort by title among themselves. This frontmatter puts `Install` at position `10` among its siblings. Replace `Install` and `10` with your title and position:

```yaml
---
title: Install
order: 10
---
```

Use gaps such as `10`, `20`, and `30` so you can insert a page later without renumbering the whole section. The order applies inside one folder (or one flat post type), and the bundled theme uses it for the sidebar order. The `order` value does not affect pages under different parents.

## Set a shorter navigation label with navTitle

When a page's `title` is too long for a menu, add `navTitle` to frontmatter. This example shows `Home` in menus and keeps `Gutendocs documentation` as the page heading and `<title>`. Replace both values with your own:

```yaml
---
title: Gutendocs documentation
navTitle: Home
---
```

Gutendocs uses `navTitle` in local preview and the static build for automatic page lists: the bundled theme sidebar, classic WordPress page lists, and the `sidebar` and `prev-next` theme slots.

If you omit `navTitle`, menus fall back to `title`. Gutendocs still uses `title` for the page heading, `<title>` and `titlePattern`, search results, RSS feeds, and sibling sort order (which sorts by `order`, then `title`). Labels that you enter manually in a Navigation block also stay unchanged, because `navTitle` replaces only automatically generated labels.

You can also edit `navTitle` in Gutenberg:

1. In the right sidebar, open the **Gutendocs** document settings panel.
2. Under **Navigation**, enter a shorter label in **Navigation title**. To return to `title`, clear the field or select **Reset**.
3. Select **Save**. Gutendocs updates or removes `navTitle` in frontmatter.

For full validation rules, see [Frontmatter](../reference/frontmatter.md).

## Add posts or a custom post type

WordPress groups content into *post types*. Gutendocs has two public built-in post types: `pages` for hierarchical pages under `docs/pages/`, and `posts` for flat, date-oriented entries under `docs/posts/`. It also has one non-public built-in post type, `patterns` under `docs/patterns/`. Gutendocs creates `docs/patterns/` on demand when you save a synced or unsynced user pattern. A custom post type adds a folder for content that fits none of these types, such as tutorials or release notes.

Files under `docs/patterns/` support subfolders. They produce no public URLs or HTML pages, and they do not appear in sitemaps, feeds, search results, or page lists. See [Synced patterns and navigation blocks](../reference/markdown-and-directives.md#synced-patterns-and-navigation-blocks) for pattern syntax.

You already have the public built-in types, with no configuration. Create `docs/posts/` and add a Markdown file to publish your first post at `/posts/<slug>/`, where `<slug>` is the file name without the extension. To change a label, a URL pattern, or a title pattern, or to declare a custom type, add a `postTypes` entry in `gutendocs.json`. This example renames `posts` to `Blog` and declares a hierarchical `tutorials` type. Keep your `version` and `siteTitle`, and replace the labels and type names with your own:

```json
{
  "version": 1,
  "siteTitle": "My Docs",
  "postTypes": {
    "posts": {
      "label": "Blog"
    },
    "tutorials": {
      "type": "tutorial",
      "label": "Tutorials",
      "hierarchical": true
    }
  }
}
```

For a public built-in type (`pages` or `posts`), you can set `label`, `permalink`, or `titlePattern`. For `patterns`, you can set only `label`, because `permalink` and `titlePattern` fail validation on non-public types. The WordPress `type` and `hierarchical` values are fixed for built-in types, and changing them fails validation. For a custom type, `type` and `label` are required. `type` is the WordPress post type name: use lowercase letters, digits, `_`, or `-`, up to 20 characters, and avoid reserved WordPress types. The folder key (`tutorials` in this example) is the folder you create under `docs/`. If the type needs folder-based parent pages like `pages`, set `"hierarchical": true`. For a flat list like `posts`, leave it out. The folder keys `page`, `post`, and `pattern` are reserved and cannot be used.

See [Configuration](../reference/configuration.md) for every accepted key.

## Change URLs with permalink

Without configuration, URLs for `pages` files do not include the `pages/` segment, and every other type includes its folder: a post has the URL `/posts/hello/`, a tutorial `/tutorials/getting-started/`. A `permalink` value in `gutendocs.json` replaces that structure completely for one post type, including the folder segment.

To give posts dated blog URLs, set a `permalink` pattern for `posts`. This pattern puts posts under `/blog/` with the year and month. Keep your `version` and `siteTitle`, and copy only the `permalink` value:

```json
{
  "version": 1,
  "siteTitle": "My Docs",
  "postTypes": {
    "posts": {
      "permalink": "/blog/%year%/%monthnum%/%postname%/"
    }
  }
}
```

A post with `date: 2026-05-01` in frontmatter and the file name `hello.md` gets the URL `/blog/2026/05/hello/` instead of `/posts/hello/`. The pattern must start with `/`. Literal segments accept ASCII letters in uppercase or lowercase, digits, and single interior hyphens. Use lowercase for literal segments. Gutendocs converts the final URL and the built path in `dist/` to lowercase. Supported placeholders are `%path%` (the folder-relative path without a trailing `index`), `%postname%` and `%slug%` (the file slug), `%folder%`, `%type%`, and the date parts `%year%`, `%month%`, `%monthnum%`, `%day%`, `%hour%`, `%minute%`, and `%second%`. If a pattern uses any date placeholder, every file in that post type needs a valid `date` in frontmatter, including parent `index.md` files in hierarchical types. A missing `date` fails `gutendocs check`.

## Format page titles with titlePattern

Every post type uses `%title% | %site-title%` by default when you do not set `titlePattern`. A page titled `Install` on a site titled `Gutendocs Docs` gets the title `Install | Gutendocs Docs` in the browser tab and in the social sharing titles (`<title>`, `og:title`, and `twitter:title`). You only add `titlePattern` under `postTypes` in `gutendocs.json` when you want a different format for that post type.

This documentation site adds the parent section to page titles. Keep your `version` and `siteTitle`, and copy only the `titlePattern` value:

```json
{
  "version": 1,
  "siteTitle": "Gutendocs Docs",
  "postTypes": {
    "pages": {
      "titlePattern": "%title% (| %parent%) | %site-title%"
    }
  }
}
```

With this pattern, a page titled `Install` inside a `Guides` section gets the title `Install | Guides | Gutendocs Docs`. The parent group `(| %parent%)` repeats once for each ancestor, nearest parent first, and drops out entirely for top-level pages.

An explicit `seo.title` in a page's frontmatter sets the complete title for that page instead of the pattern. See [Frontmatter](../reference/frontmatter.md) for page-level fields, [Configuration](../reference/configuration.md) for all `titlePattern` placeholders and rules, and [SEO, sitemaps, and feeds](./seo-sitemaps-and-feeds.md) for SEO metadata.

## Keep a page unpublished

The `status` frontmatter field controls whether Gutendocs publishes a page. The default is `publish`, so you only set `status` to keep a page unpublished:

```yaml
---
title: Draft notes
status: draft
---
```

- With `draft`, the page is excluded from the normal build. Run `gutendocs build --include-drafts` to preview drafts locally, and never publish output built that way.
- With `private`, the page is also excluded from the normal build. Use it for content that should stay visible only in the local WordPress session.
- `pending` and `future` exist for WordPress parity; treat them like `draft` and do not link to them from published pages, because `gutendocs check` rejects links to unpublished entries.

When the page is ready, remove the `status` line (or set it back to `publish`).

## Redirect a moved page with aliases

When you move or rename a published page, add its old route to `aliases` on the page at its new location. This frontmatter redirects `/guides/site-structure/` to the current page. Replace that route with your old route:

```yaml
---
title: Organize your site
aliases: [/guides/site-structure/]
---
```

Each alias is a site-root-relative route with a leading and trailing `/`. Alias segments accept uppercase ASCII letters, and Gutendocs converts the final URL and the redirect output path in `dist/` to lowercase. On build, Gutendocs writes a portable HTML redirect from the old route to the page's current route, with no server configuration. Aliases must be unique across the whole site, must not match a live page route, and must point straight at the final page: chains and cycles fail `gutendocs check`. Gutendocs applies these collision checks to live routes, other aliases, and reserved paths regardless of letter case. Only published pages emit redirects, so an alias on a draft takes effect when you publish that page.

Run `gutendocs check` and then `gutendocs build`. Then run `gutendocs serve` to serve `dist/` over local HTTP as described in [Build and host](./build-and-host.md), and open the old URL at the local address it prints to confirm that it redirects to the new page.
