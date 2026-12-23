---
title: Authoring
order: 30
seo:
  description: Write pages as Markdown files with frontmatter, edit them in Gutenberg, and set SEO, Featured Image, and feed fields.
---

Pages are Markdown files with YAML frontmatter. A writer can edit a page visually with `gutendocs edit` in Gutenberg. A developer or coding agent can edit the same file in a text editor. Take turns on a page rather than editing it in two places at once, and stop `gutendocs edit` before a file edit. Saving in Gutenberg updates the Markdown file, and sections that were not changed keep their exact text.

## Folder structure

The folder under `docs/` sets the content type. `pages` never appears in the URL, while other types keep their folder, so a post stays under `/posts/`. A file named `index.md` owns its folder’s URL. File and folder names use lowercase slug segments: letters, digits, and interior hyphens. The names `assets` and a top-level `pagefind` folder are reserved, along with generated output paths (`sitemap.xml`, `robots.txt`, `feed.xml`, and `<folder>/feed.xml`).

A page file and a folder with the same name cannot both own the same URL:

```text title="project layout"
my-docs/
  gutendocs.json
  docs/
    pages/
      index.md          -> /
      guide.md          -> /guide/ (a single page at this URL)
      section/
        index.md        -> /section/ (a section home page at this URL)
        install.md      -> /section/install/
    posts/
      launch.md         -> /posts/launch/
```

Don’t create both `guide.md` and `guide/index.md`. Both claim `/guide/`. Use `guide.md` for a single page, or `guide/index.md` when the section needs child pages such as `guide/install.md`.

## Frontmatter

Every file starts with YAML frontmatter. `title` is the only required field. The rest set position and status, or override the SEO and feed values the entry inherits from `gutendocs.json`.

| Field | Required | Meaning |
| --- | --- | --- |
| `title` | yes | Page title; can’t be blank. |
| `order` | no | Sort position among siblings, a signed integer (defaults to `0`). Lower numbers come first. |
| `parent` | no | Path to the parent page without `.md` (for example, `parent: getting-started/index`). Omit it to place the page under the nearest enclosing `index` page, or set `parent: null` for a top-level page. `parent` controls navigation only; it doesn’t change the page URL. |
| `status` | no | `publish` (default) or `draft`. Drafts are skipped by `gutendocs build` unless you pass `--include-drafts`. |
| `seo.title` | no | Title for search results and social cards. Falls back to `title` when no layer sets it. |
| `seo.description` | no | Plain-text description for search results and social cards. Omitted from the page when no layer sets it. |
| `seo.noindex` | no | Boolean. Set `true` to keep the entry out of search indexes, `sitemap.xml`, and RSS feeds. Default `false`. |
| `seo.image` | no | Social card image, as a path relative to this file. Takes priority over `featuredImage` for social cards. |
| `featuredImage` | no | Featured Image for the entry, as a path relative to this file. Used for social cards when `seo.image` is not set. |
| `feed` | no | Boolean. Include this entry in RSS feeds, or keep it out. Inherits from config when omitted. |

```md title="docs/pages/guide/install.md"
---
title: Install
order: 10
parent: guide/index
status: publish
seo:
  title: Install the client
  description: Set up your first project.
featuredImage: ./assets/install.jpg
feed: false
---

## Requirements

You need Node.js 24 or newer.
```

All SEO and feed fields are optional. Leave a field out to inherit the value from `contentTypes` for the folder, from `defaults`, or from the built-in fallback, in that order. Set a field to override only that field. `false` counts as a value, so `feed: false` on an entry in a feed-enabled section keeps that entry out, and `seo.noindex: false` indexes an entry in a section that defaults to `noindex`. [Configuration](../configuration/index.md) lists each fallback.

Gutendocs saves only the values you set on the entry. Inherited values never appear in the file. If you hand-edit YAML, Gutendocs keeps the parts you did not touch as they are: comments, unknown keys, quoting, and LF or CRLF line endings stay in place, and a change touches only the field range it needs to.

Site-wide settings have no frontmatter form. `siteUrl`, `defaults`, `contentTypes`, `sitemap`, and `robots` live in `gutendocs.json` only.

The theme renders frontmatter `title` as the page’s `<h1>`, so start section headings in the Markdown body at `##`.

Navigation comes from this tree, not from a separate menu file. The sidebar follows `parent` and `order`. Previous and next links use the same order, and each page gets an on-page table of contents from its own headings.

## SEO, feeds, and Featured Images in Gutenberg

Run `gutendocs edit` and open a page, post, or custom type entry. The document sidebar has one panel named Gutendocs. It holds the SEO fields for the entry and the feed control, and nothing else. There is no score, no extra metabox, and no separate save control. The regular editor save applies content, sidebar fields, and Featured Image together.

Inside the panel:

- SEO title, description, `noindex`, and social image show the value the entry will use. A field you have not set on this entry is marked as inherited and shows where it comes from.
- The feed control has three states: Inherit, On, and Off. Inherit follows `contentTypes` and `defaults`. On and Off set `feed` on this entry.
- Each field you override has a Reset action. Reset removes that override from the frontmatter, so the inherited value applies again. It writes no replacement value into the file.
- Set a field, save, and the file gains only that field. Clear it with Reset, save, and the field leaves the file.

Use the Featured Image control that WordPress itself provides. It is enabled for `page`, `post`, and every custom post type you register. Pick an image and Gutendocs stores a portable path relative to the entry file in `featuredImage`, for example `./assets/install.jpg`. It never stores a database attachment ID or a temporary editor address, so the file stays valid when the repository moves to another machine.

Clear the Featured Image in the editor to remove `featuredImage` from the frontmatter. The image file stays on disk, so other entries can still use it and you can set it again later.

## Markdown and Gutenberg blocks together

Markdown covers paragraphs, headings, lists, quotes, tables, separators, and code fences. When a page needs a Gutenberg block, write the block delimiters directly in the Markdown file and put Markdown inside the block:

```md title="mixed-content.md"
<!-- wp:group {"layout":{"type":"constrained"}} -->
<div class="wp-block-group">

## Inside the group

This paragraph is Markdown, edited as Markdown, stored as Markdown.

</div>
<!-- /wp:group -->
```

Gutendocs keeps untouched source byte for byte when it saves, so handwritten files stay clean in Git diffs. Documentation patterns such as callouts and tabs use a shorter directive syntax instead of block comments. [Built-in blocks](../blocks/index.md) covers each one.

A synced pattern (`core/block`) with a `ref` and a navigation block (`core/navigation`) with a `ref` aren’t supported when Gutendocs saves a page from Gutenberg, because both point to content stored outside the Markdown file. Remove the `ref` or replace the block before you save.

## Links and images

Link between pages with relative `.md` paths, exactly as the files sit on disk:

```md title="links.md"
See [Configuration](../configuration/index.md) and the [home page](../index.md).
```

Put images beside the page that uses them and reference them by relative path. During the build, static raster images (PNG, JPG and JPEG, WebP, AVIF, GIF, and TIFF) are resized to 480, 960, and 1,440 pixels wide, skipping any width larger than the original. Resized images keep the source format, except static GIF and TIFF, which convert to PNG. Animated GIF, animated WebP, APNG, and SVG files pass through unchanged. The full-size original is always copied, and files under `docs/` are never modified by the build. [Images and assets](images.md) covers uploads, external URLs, and build errors in detail.

![Diagram with three boxes: page.md and photo.jpg stored side by side, gutendocs build generating 480, 960, and 1440 pixel widths, and an img tag with srcset including the original.](assets-flow.svg)

:::tip[Alt text isn’t optional]
Write alt text that says what the image shows, as in the diagram above. The editor and the build preserve it for screen readers, and a page without a description reads as unfinished.
:::
