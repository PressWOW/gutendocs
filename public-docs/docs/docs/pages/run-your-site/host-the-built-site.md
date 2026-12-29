---
# docs-goal: Serve the built static folder over HTTP, configure subpath URLs, and handle redirects and host files.
# docs-audience: Single reader
# docs-proficiency: Intermediate
title: Host the built site
order: 30
seo:
  description: Serve a Gutendocs static build on any HTTP host, configure siteUrl for subpath hosting, and handle portable HTML redirects.
---

Exported builds contain static HTML, CSS, JavaScript, images, and Pagefind search files, with no PHP, database, or Node.js runtime on the server.

## Server requirements

Upload your build folder (`dist/` by default) to any static web server or static hosting service that serves `index.html` inside directories:

- Serve over HTTP or HTTPS rather than opening `dist/index.html` over `file://`, because relative routes and Pagefind search expect a web root.
- Enable directory indexes so `/getting-started/` resolves to `getting-started/index.html`.
- Keep host-specific files (such as `.htaccess`) excluded when cleaning or pruning a remote webroot.
- If you added custom plugins or themes, check that no client-side JavaScript requests `/wp-json/` or `/wp-admin/admin-ajax.php`; see [Extending Gutendocs](../customize/extending/index.md#security-persistence-and-static-output-limits).

## Host under a root domain or subpath

Set `siteUrl` in `gutendocs.json` to match where the site is served:

- Root domain: `"siteUrl": "https://docs.example.org/"`
- Subpath: `"siteUrl": "https://example.org/manual/"`

When `siteUrl` includes a subpath, Gutendocs prefixes canonical links, `sitemap.xml`, RSS feeds, and Pagefind search under that path. See [Configuration](../look-it-up/configuration/index.md#siteurl).

## Redirects

Published routes listed in frontmatter `aliases` generate a portable static HTML redirect page at each old path (for example `/old-guide/index.html`):

```html title="Generated redirect stub"
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="0;url=../new-guide/">
<link rel="canonical" href="https://docs.example.org/new-guide/">
```

Redirect stubs work on any static host and carry `data-pagefind-ignore` so obsolete URLs stay out of search, `sitemap.xml`, and RSS feeds. If you prefer server-level HTTP 301 rules, configure them directly on your host. See [Rename or move a page](../write-pages/authoring/index.md#rename-or-move-a-page).
