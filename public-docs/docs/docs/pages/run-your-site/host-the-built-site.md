---
# docs-goal: Serve the built static folder over HTTP, configure subpath URLs, and manage redirects and host files.
# docs-audience: Single reader
# docs-proficiency: Intermediate
title: Host the built site
order: 30
parent: run-your-site/index
seo:
  description: Serve a Gutendocs static build on any HTTP host, configure siteUrl for subpath hosting, and handle HTML redirects and host-specific files.
---

Exported builds contain static HTML, CSS, JavaScript, images, and Pagefind files with no PHP, database, or Node.js runtime on the server.

## Server requirements

Upload the contents of your build folder to any HTTP or HTTPS host that serves `index.html` inside directories (such as Apache, Nginx, Caddy, Cloudflare Pages, Netlify, GitHub Pages, or CDN-backed object storage):

- Serve over HTTP or HTTPS rather than opening `dist/index.html` via `file://`, because relative routes and Pagefind search expect a web root.
- Enable directory indexes so `/getting-started/` resolves to `getting-started/index.html`.
- Keep host-specific files such as `.htaccess` out of your `dist/` cleanup (exclude them in your upload tool if they live on the server).
- If you added custom plugins or themes, check that no client-side JavaScript calls `/wp-json/` or `/wp-admin/admin-ajax.php`; see [Extending Gutendocs](../extending/index.md#static-output-limits-and-alternatives).

## Host under a root domain or subpath

Set `siteUrl` in `gutendocs.json` to match where the site is served:

- Root domain: `"siteUrl": "https://docs.example.org/"`
- Subpath: `"siteUrl": "https://example.org/manual/"`

When `siteUrl` includes a subpath, Gutendocs prefixes canonical links, `sitemap.xml`, RSS feeds, and Pagefind search cleanly under that path. For exact `siteUrl` validation rules, see [Configuration](../configuration/index.md#siteurl).

## Redirects

Published routes listed in frontmatter `aliases` emit portable static HTML redirect stubs at each old path. Those stubs work on any static host and carry `data-pagefind-ignore` so old URLs stay out of Pagefind search, `sitemap.xml`, and RSS feeds.

If you need HTTP 301 redirects at the server layer (such as Apache `.htaccess` or host `_redirects` rules), manage those rules directly on your host alongside the exported files. See [Rename or move a page](../authoring/index.md#rename-or-move-a-page).
