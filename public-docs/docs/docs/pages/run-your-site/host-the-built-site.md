---
# docs-goal: Serve dist/ on any static host, configure siteUrl subpaths, and choose redirect formats
# docs-audience: Site owners and developers
# docs-proficiency: intermediate
title: Host the built site
order: 30
parent: run-your-site/index
seo:
  description: Serve the dist/ folder on any static web host, configure siteUrl for root or subpath hosting, and pick HTML redirect stubs, .htaccess, or _redirects.
---

`gutendocs build` writes plain HTML, CSS, JavaScript, images, and Pagefind search files into `dist/` (or `paths.output` / `--output <folder>`). No PHP runtime, database, or Node.js process is needed on the host.

## Any static host works

Upload the contents of `dist/` to any web server or static hosting service that serves `index.html` inside directories (such as Apache, Nginx, Caddy, Cloudflare Pages, Netlify, GitHub Pages, or object storage behind a CDN).

- Serve over HTTP or HTTPS rather than opening `dist/index.html` directly from disk, because page links and Pagefind search expect a web root.
- Keep directory-index behavior enabled so `/getting-started/` serves `getting-started/index.html`.
- If you host with a custom WordPress theme or plugin, verify that no client-side JavaScript calls `/wp-json/` or `/wp-admin/admin-ajax.php`, because those endpoints do not exist on a static host. See [Extending Gutendocs](../extending/index.md#static-alternatives).

## Set siteUrl for root or subpath hosting

Set `siteUrl` in `gutendocs.json` to the public address where visitors read the site:

```json title="gutendocs.json (subpath example)"
{
  "version": 1,
  "title": "Product manual",
  "siteUrl": "https://example.org/manual/"
}
```

- For a site at a domain root, set `"siteUrl": "https://docs.example.org/"`.
- For a site hosted under a subpath, include the path prefix, such as `"https://example.org/manual/"`. Gutendocs appends page routes once, prefixes canonical links, `sitemap.xml`, and RSS feeds with that subpath, and keeps Pagefind search scoped to the subpath.
- Do not put `localhost`, loopback addresses, credentials, query strings, or fragments in `siteUrl`.

See [Configuration](../configuration/index.md#siteurl) for exact `siteUrl` rules.

## Redirects

When a page declares old routes under `aliases` in frontmatter, `gutendocs build` generates a portable static HTML redirect stub at each old route. That stub redirects browsers automatically on any static host and carries `data-pagefind-ignore` so old routes stay out of search, `sitemap.xml`, and feeds.

If your host needs server-level 301 rules (such as Apache `.htaccess` or `_redirects`), manage that host file directly on your server or host platform alongside the exported output. See [Moving or renaming a page](../authoring/index.md#moving-or-renaming-a-page).
