---
# docs-goal: Configure siteUrl, SEO overrides, social images, sitemaps, robots.txt, and RSS feeds.
# docs-audience: Single reader
# docs-proficiency: Intermediate
title: Get found
order: 40
parent: run-your-site/index
seo:
  description: Set siteUrl, configure site-wide and per-page SEO metadata and social images, and verify sitemap.xml, robots.txt, and RSS feeds.
---

`gutendocs build` writes `<title>`, meta descriptions, Open Graph and Twitter card tags, canonical links, `sitemap.xml`, `robots.txt`, and RSS 2.0 feeds directly without an SEO plugin.

## 1. Set `siteUrl` and site defaults

Add `siteUrl` (and optional `defaults`) to `gutendocs.json` so the build emits absolute canonical URLs, social image URLs, `sitemap.xml`, and RSS feeds:

```json title="gutendocs.json"
{
  "version": 1,
  "title": "My docs",
  "siteUrl": "https://docs.example.org/",
  "defaults": {
    "seo": {
      "description": "Documentation for My Product.",
      "image": "assets/social.png"
    },
    "feed": true
  }
}
```

Without `siteUrl`, `gutendocs build` writes portable HTML, omits URL-dependent outputs (`rel="canonical"`, `og:url`, absolute social image URLs, `sitemap.xml`, and RSS feeds), and prints one note stating what was skipped.

## 2. Override metadata per page

Override `seo.title`, `seo.description`, `seo.noindex`, `seo.image`, `featuredImage`, or `feed` in an entry's frontmatter or in Gutenberg's **Gutendocs** sidebar panel and **Featured Image** control. Gutendocs saves only explicit overrides and never copies inherited `gutendocs.json` defaults into Markdown files.

For exact field definitions, inheritance order, and social image fallback order, see [Page settings](../look-it-up/page-settings.md) and [Configuration](../configuration/index.md#site-url-seo-defaults-sitemap-and-feeds).

## 3. Check generated discovery files

After `gutendocs build` (with `siteUrl` set), verify the generated files in your output folder:

- `sitemap.xml`: lists published entries where `seo.noindex` is `false` (unless `"sitemap": false`).
- `robots.txt`: defaults to `User-agent: *` and `Allow: /`, with an appended `Sitemap:` line when `sitemap.xml` exists (unless `"robots": false`).
- `feed.xml` and `<folder>/feed.xml`: RSS 2.0 feeds written for non-empty sets of published, indexable entries with effective `feed: true`, with matching `<link rel="alternate" type="application/rss+xml">` tags on pages.

Unpublished entries stay out of `sitemap.xml` and RSS feeds even when building locally with `--include-drafts`.
