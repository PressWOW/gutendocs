---
# docs-goal: Configure siteUrl, SEO metadata, social images, sitemap.xml, robots.txt, and RSS feeds
# docs-audience: Site owners and writers
# docs-proficiency: intermediate
title: Get found
order: 40
parent: run-your-site/index
seo:
  description: Set siteUrl, configure SEO titles, descriptions, and social images, and verify sitemap.xml, robots.txt, and RSS feeds in a Gutendocs build.
---

Gutendocs writes `<title>`, meta descriptions, Open Graph and Twitter card tags, canonical links, `sitemap.xml`, `robots.txt`, and RSS 2.0 feeds directly during `gutendocs build`. You do not need an SEO plugin.

## 1. Set siteUrl in gutendocs.json

Add your public `siteUrl` so the build can emit absolute canonical URLs, social image URLs, `sitemap.xml`, and RSS feeds:

```json title="gutendocs.json"
{
  "version": 1,
  "title": "My docs",
  "siteUrl": "https://docs.example.org/",
  "defaults": {
    "seo": {
      "description": "Documentation for My Product.",
      "image": "assets/social.png"
    }
  },
  "contentTypes": {
    "posts": { "feed": true }
  }
}
```

Without `siteUrl`, `gutendocs build` still writes portable HTML, omits canonical URLs, social image URLs, `sitemap.xml`, and RSS feeds, and prints one note explaining what was skipped.

## 2. Set defaults and per-page SEO fields

Set site-wide fallbacks under `defaults` and per-folder settings under `contentTypes` in `gutendocs.json`. Override individual entries in frontmatter or in Gutenberg's **Gutendocs** sidebar panel:

- `seo.title`: overrides the `<title>` and social card title (defaults to frontmatter `title`).
- `seo.description`: plain-text description for search results and social previews. Give every public page its own description.
- `seo.noindex`: set to `true` on pages you want search engines, `sitemap.xml`, and RSS feeds to skip.
- `seo.image` and `featuredImage`: local image paths relative to the entry file. For the social card image, the build uses the first value set in this order: entry `seo.image`, entry `featuredImage`, `contentTypes[folder].seo.image`, then `defaults.seo.image`.
- `feed`: boolean controlling whether the entry appears in `feed.xml` and `<folder>/feed.xml`.

Gutendocs saves only explicit overrides on each entry; inherited values stay out of the Markdown file. See [Page settings](../look-it-up/page-settings.md) and [Configuration](../configuration/index.md#site-url-seo-defaults-sitemap-and-feeds).

## 3. Verify generated discovery files

After running `gutendocs build`, check the generated files in `dist/`:

- `dist/sitemap.xml`: lists every published canonical route where `seo.noindex` is `false` (unless `"sitemap": false` is set in `gutendocs.json`).
- `dist/robots.txt`: defaults to `User-agent: *` and `Allow: /`, with an appended `Sitemap:` line when `sitemap.xml` was written (unless `"robots": false` is set).
- `dist/feed.xml` and `dist/<folder>/feed.xml`: RSS 2.0 feeds written when at least one published entry with `seo.noindex: false` has an effective `feed` value of `true`. Pages include `<link rel="alternate" type="application/rss+xml">` only for feeds that actually exist.

Drafts stay out of `sitemap.xml` and RSS feeds even when you build locally with `--include-drafts`. For full field rules, see [Configuration](../configuration/index.md#what-the-build-writes-in-the-head-and-beside-your-pages) and [Authoring](../authoring/index.md#seo-feeds-aliases-and-featured-images-in-gutenberg).
