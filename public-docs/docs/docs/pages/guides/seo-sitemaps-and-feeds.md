---
# docs-prior-knowledge: Has a working project and knows how to edit gutendocs.json and frontmatter.
# docs-task: Configure search engine metadata, social sharing cards, sitemap.xml, robots.txt, and RSS feeds.
# docs-goal: Set siteUrl, configure site-wide SEO defaults and per-page overrides, control noindex, customize robots.txt, and enable or disable RSS feeds.
# docs-scope: Why Gutendocs requires siteUrl for canonical URLs, sitemaps, and feeds; defaults.seo (description, noindex, image) vs page seo fields; two-step page title precedence (seo.title over titlePattern, defaulting to %title% | %site-title%); social sharing images; sitemap and robots configuration; and feed defaults for posts vs pages.
# docs-out-of-scope: General SEO strategy, analytics integration, or full gutendocs.json key tables (link to Reference > Configuration).
title: SEO, sitemaps, and feeds
order: 90
seo:
  description: Set siteUrl in gutendocs.json, configure defaults.seo and per-page seo overrides, control noindex, customize robots.txt, and enable or disable RSS feeds in Gutendocs.
---

Each built page has a title, an optional description, and a robots meta tag in its `<head>`. With a public address, Gutendocs also writes canonical URLs, social sharing cards, `sitemap.xml`, `robots.txt`, and RSS feeds. You set most of this once in `gutendocs.json` and override it for individual pages in frontmatter only where a page needs different values.

## Set siteUrl

Canonical URLs, `sitemap.xml`, and feeds need absolute URLs, so Gutendocs needs the public address of your site. Set `siteUrl` in `gutendocs.json` to your public address. Replace `https://example.org/` with your address:

```json
{
  "version": 1,
  "siteTitle": "My Docs",
  "siteUrl": "https://example.org/"
}
```

Use an absolute `http://` or `https://` URL. You can use a subpath, for example `https://example.org/manual/`. Credentials, query strings, fragments, and loopback hosts such as `localhost` fail validation.

Without `siteUrl`, the build still writes each page with its title, description, robots policy, and Open Graph and Twitter titles. It omits the parts that need an absolute address: the canonical link, `og:url`, absolute social image URLs, `sitemap.xml`, all RSS feeds, and the feed discovery links in `<head>`. It still writes `robots.txt`, but without a `Sitemap:` line. Gutendocs never substitutes the local editor address for a missing `siteUrl`.

Set `siteUrl` to the address where you will publish the site, even if you still write and preview locally. For every configuration key, see [Configuration](../reference/configuration.md).

## Set site-wide defaults

Put the values that most pages share under `defaults` in `gutendocs.json`:

```json
{
  "version": 1,
  "siteTitle": "My Docs",
  "siteUrl": "https://example.org/",
  "defaults": {
    "seo": {
      "description": "Guides and reference for My Docs.",
      "image": "assets/social.png"
    },
    "feed": false
  }
}
```

`defaults.seo` accepts `description`, `noindex`, and `image`. Write `description` as a single line of plain text. Give `image` as a path relative to your `docs/` folder, as in the example. `defaults.feed` accepts `true` or `false` and sets the feed default for the whole site.

Then override single fields in the frontmatter of one page:

```yaml
---
title: Install
seo:
  description: Install My Docs locally and run your first build.
  noindex: false
feed: true
---
```

A page value replaces the matching site-wide value, and fields that you leave out keep their default. The merge works field by field, so a page that sets only `seo.description` still inherits `seo.image` from `defaults.seo`. A page value of `false` also replaces the site-wide value, so `noindex: false` on one page overrides `noindex: true` in `defaults.seo`. For every frontmatter field, see [Frontmatter](../reference/frontmatter.md).

## Page title precedence

Gutendocs resolves the `<title>` element and the `og:title` and `twitter:title` values in two steps:

1. If you set `seo.title` in the page frontmatter, Gutendocs uses that value as the complete title. When you include it, `seo.title` must be nonblank. When you want the pattern to apply, omit the field.
2. Otherwise, Gutendocs resolves the `titlePattern` for the page's post type. You define `titlePattern` only under `postTypes` in `gutendocs.json`. When a post type has no `titlePattern`, Gutendocs uses `%title% | %site-title%`.

In the pattern, `%title%` is the page title. If the page title is empty, `%title%` resolves to an empty string, and Gutendocs does not substitute `siteTitle` for the empty title. Set `seo.title` only on pages that need a title outside the post type's pattern.

In Gutenberg, the **SEO title** field in the **Gutendocs** document settings panel shows the resolved pattern title until you enter a page override there. For the `titlePattern` placeholders and validation rules, see [Configuration](../reference/configuration.md). For the `seo` frontmatter rules, see [Frontmatter](../reference/frontmatter.md).

## Set the social sharing image

When someone shares a link, services such as chat apps and social networks read `og:image` and `twitter:image` to build a preview card. Gutendocs picks the image in this order:

1. `seo.image` in the page frontmatter.
2. `featuredImage` in the page frontmatter.
3. `defaults.seo.image` in `gutendocs.json`.

Resolve the first two paths relative to the page and the third relative to the `docs/` folder. For example, a page at `docs/pages/guides/install.md` with `seo.image: ./social.png` uses `docs/pages/guides/social.png`, whereas `defaults.seo.image: assets/social.png` uses `docs/assets/social.png`.

With an image, the build writes `twitter:card` as `summary_large_image`. Without an image, it writes `summary` and omits both image tags. Social image URLs are absolute, so they appear only when you set `siteUrl`.

## Keep a page out of search results

When a published page should stay reachable by link but out of search indexes, set `noindex`. You can set it for one page:

```yaml
---
title: Internal checklist
seo:
  noindex: true
---
```

Or you can set it for the whole site in `defaults.seo` and clear it on single pages with `noindex: false`.

A `noindex` page gets `<meta name="robots" content="noindex,follow">` instead of `index,follow`. Gutendocs also leaves `noindex` pages out of `sitemap.xml` and out of every RSS feed. The page still builds and its links still work.

If a page should not be public at all, use a status such as `draft` instead. Drafts and other unpublished entries never appear in a normal build.

## Control sitemap.xml and robots.txt

Gutendocs writes `sitemap.xml` by default when you set `siteUrl`. The file lists the absolute URL of each published, indexable page. Set `"sitemap": false` in `gutendocs.json` to turn the sitemap off. Gutendocs still writes RSS feeds in that case, because the sitemap switch controls only the sitemap.

Gutendocs writes `robots.txt` unless you turn it off. By default the file allows all crawlers:

```text
User-agent: *
Allow: /
```

To write your own rules, list one directive per entry:

```json
{
  "version": 1,
  "siteTitle": "My Docs",
  "siteUrl": "https://example.org/",
  "robots": {
    "rules": ["User-agent: *", "Disallow: /private/"]
  }
}
```

Set `"robots": false` to omit `robots.txt` entirely. Do not add a `Sitemap:` line to `robots.rules`. Validation rejects it, because Gutendocs appends `Sitemap: https://example.org/sitemap.xml` itself when it writes both files.

`robots.txt` appears even without `siteUrl`, without the `Sitemap:` line. The `noindex` setting on a page controls that page's own robots meta tag and sitemap entry, so you do not need a matching `Disallow` rule for that page.

## Enable or disable RSS feeds

By default, the feeds include entries under `posts/` and exclude pages elsewhere. Two settings change that default:

- `defaults.feed` in `gutendocs.json` sets the site-wide default. `"feed": true` includes pages and posts, unless a page sets `feed: false`. `"feed": false` excludes posts, unless a post sets `feed: true`.
- `feed` in frontmatter sets one entry. `feed: true` includes it, and `feed: false` excludes it, whatever the site-wide or built-in default is.

When at least one published, indexable entry has feeds on and you set `siteUrl`, the build writes an RSS 2.0 feed for the whole site at `https://example.org/feed.xml`. It also writes one feed for each content folder that has entries in the feed, for example `https://example.org/posts/feed.xml` for posts and `https://example.org/pages/feed.xml` for pages. Each feed lists the matching entries with their titles, absolute links, and descriptions where a page sets `seo.description`.

Built pages in a generated feed include a `<link rel="alternate" type="application/rss+xml">` tag that points feed readers to the site-wide feed and to the folder feed for that page. Without `siteUrl`, Gutendocs writes no feed files and no discovery links.

## Confirm the result

To confirm the result, check the build output:

1. Run `gutendocs build`.
2. Inspect the root of `dist/`.

Check that the root contains `sitemap.xml`, `robots.txt`, and `feed.xml` as your settings require. Then open one built HTML file and check its `<head>` for the `<title>`, the description, the canonical link, and the Open Graph tags. If a file or tag is missing, check first whether you set `siteUrl` and whether the page is published and indexable. For the rest of the publishing flow, see [Build and host](./build-and-host.md).
