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

`gutendocs build` writes plain HTML, CSS, JavaScript, images, and Pagefind search files into `dist/`. No PHP runtime, database, or Node.js process is needed on the host.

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
- For a site hosted under a subpath, include the path prefix, such as `"https://example.org/manual/"`. Gutendocs appends page routes once, prefixes canonical links, `sitemap.xml`, RSS feeds, and native redirect rules with that subpath, and keeps Pagefind search scoped to the subpath.
- Do not put `localhost`, loopback addresses, credentials, query strings, or fragments in `siteUrl`.

See [Configuration](../configuration/index.md#siteurl) for exact `siteUrl` rules.

## Redirects: HTML stubs vs .htaccess vs _redirects

When a page declares old routes under `aliases` in frontmatter, `gutendocs build` always generates a static HTML redirect stub at each old route. That stub redirects browsers automatically and carries `data-pagefind-ignore` so old routes stay out of search, `sitemap.xml`, and feeds.

On hosts that support server-level 301 redirects, you can configure `redirects` on a deploy target in `gutendocs.json`:

| Target `redirects` value | Output shipped | Best for |
| --- | --- | --- |
| `"auto"` (default) or `"html"` | Static HTML redirect stubs in `dist/`. | Any static host without server-specific config. |
| `"htaccess"` | Exact Apache 301 rules staged into `.htaccess` at deploy time. | Apache and compatible shared hosts. |
| `"_redirects"` | Exact source, destination, and `301` lines staged into `_redirects` at deploy time. | Static hosts that read `_redirects` (such as Netlify or Cloudflare Pages). |

Native rules are staged in a temporary deploy copy so `dist/` stays unchanged and reusable for other targets. Gutendocs never overwrites an unmanaged `.htaccess` or `_redirects` file; switching away from native rules requires `--delete`. See [Configuration](../configuration/index.md#deploy) and [Moving or renaming a page](../authoring/index.md#moving-or-renaming-a-page).
