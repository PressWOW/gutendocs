---
title: Authoring
order: 30
---

Pages are Markdown files with YAML frontmatter. A writer can edit a page visually with `gutendocs edit` in Gutenberg. A developer or coding agent can edit the same file in a text editor. Take turns on a page rather than editing it in two places at once, and stop `gutendocs edit` before a file edit. Saving in Gutenberg updates the Markdown file, and sections that were not changed keep their exact text.

## Folder structure

The folder under `docs/` sets the content type. `pages` never appears in the URL, while other types keep their folder, so a post stays under `/posts/`. A file named `index.md` owns its folder’s URL. File and folder names use lowercase slug segments: letters, digits, and interior hyphens. Two names are reserved and cannot be used as folders or routes: `assets` and a top-level `pagefind` folder.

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

Every file starts with YAML frontmatter. Only four fields exist:

| Field | Required | Meaning |
| --- | --- | --- |
| `title` | yes | Page title; can’t be blank. |
| `order` | no | Sort position among siblings, a signed integer (defaults to `0`). Lower numbers come first. |
| `parent` | no | Path to the parent page without `.md` (for example, `parent: getting-started/index`). Omit it to place the page under the nearest enclosing `index` page, or set `parent: null` for a top-level page. `parent` controls navigation only; it doesn’t change the page URL. |
| `status` | no | `publish` (default) or `draft`. Drafts are skipped by `gutendocs build` unless you pass `--include-drafts`. |

```md title="docs/pages/guide/install.md"
---
title: Install
order: 10
parent: guide/index
status: publish
---

## Requirements

You need Node.js 24 or newer.
```

The theme renders frontmatter `title` as the page’s `<h1>`, so start section headings in the Markdown body at `##`.

Navigation comes from this tree, not from a separate menu file. The sidebar follows `parent` and `order`. Previous and next links use the same order, and each page gets an on-page table of contents from its own headings.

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
