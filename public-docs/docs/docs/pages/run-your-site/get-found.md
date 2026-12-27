---
# docs-goal: Configure siteUrl, SEO metadata, social images, sitemaps, robots.txt, and RSS feeds.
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

Add `siteUrl` (and optional `defaults`) to `gutendocs.json` so builds generate absolute canonical URLs, social card URLs, `sitemap.xml`, and RSS feeds:

```json title="gutendocs.json"
{
  "version": 1,
  "title": "My Docs",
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

Without `siteUrl`, `gutendocs build` still writes portable HTML, but skips `rel="canonical"`, `og:url`, absolute social image URLs, `sitemap.xml`, and RSS feeds (and prints one summary note explaining what was skipped).

## 2. Override metadata and social images per page

Override `seo.title`, `seo.description`, `seo.noindex`, `seo.image`, `featuredImage`, or `feed` in frontmatter or in Gutenberg's **Gutendocs** sidebar panel and **Featured Image** control. Social cards pick the first available image in this order:

1. Entry `seo.image`
2. Entry `featuredImage`
3. `defaults.seo.image` in `gutendocs.json`

Gutendocs saves only explicit overrides and never copies inherited `gutendocs.json` defaults into Markdown files. See [Page settings](../look-it-up/page-settings.md) and [Configuration](../configuration/index.md#site-url-seo-defaults-sitemap-and-feeds).

## 3. Check generated discovery files

After `gutendocs build` (with `siteUrl` set), check these files in `dist/`:

- `sitemap.xml`: lists published entries with `seo.noindex: false` (unless `"sitemap": false`).
- `robots.txt`: allows indexing and appends a `Sitemap:` line when `sitemap.xml` exists (unless `"robots": false`).
- `feed.xml` and `<folder>/feed.xml`: RSS 2.0 feeds for published, indexable entries with effective `feed: true`, plus matching `<link rel="alternate" type="application/rss+xml">` tags on pages.

Unpublished entries stay out of `sitemap.xml` and RSS feeds even when building locally with `--include-drafts`.
