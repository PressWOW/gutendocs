---
title: Authoring
order: 30
---

Pages are Markdown files with YAML frontmatter. You can write them in any editor, let a coding agent write them, or edit them visually with `gutendocs edit`. All three write the same files, and saving in Gutenberg writes back to Markdown without mangling the parts you did not touch.

## Folder structure

```text title="project layout"
my-docs/
  gutendocs.json
  docs/
    pages/
      index.md          -> /
      guide.md          -> /guide/
      guide/
        index.md        -> /guide/ (use this form once a section grows)
        install.md      -> /guide/install/
    posts/
      launch.md         -> /posts/launch/
```

The folder under `docs/` sets the content type. `pages` never appears in the URL, while other types keep their folder, so a post stays under `/posts/`. A file named `index.md` owns its folder's URL. File and folder names use lowercase slug segments: letters, digits, and interior hyphens.

## Frontmatter

Every file starts with YAML frontmatter. Only four fields exist:

| Field | Required | Meaning |
| --- | --- | --- |
| `title` | yes | Page title, a nonblank string. |
| `order` | no | Sort position among siblings, a signed integer. Default `0`. Lower numbers come first. |
| `parent` | no | Stem of the parent page, without extension, for example `parent: getting-started/index`. Omit it to place the page under the nearest enclosing `index` page, or set `parent: null` for a top-level page. |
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

The theme renders frontmatter `title` as the page's `<h1>`, so start section headings in the Markdown body at `##`.

Navigation comes from this tree, not from a separate menu file. The sidebar follows parent and order, the previous and next links walk the same order, and each page gets an on-page table of contents from its own headings. Write headings for the reader, and the navigation takes care of itself.

## Markdown and Gutenberg blocks together

Plain Markdown covers paragraphs, headings, lists, quotes, tables, separators, and plain code fences. When a page needs a real Gutenberg block, write the block delimiters directly in the Markdown file and put Markdown inside the block:

```md title="mixed-content.md"
<!-- wp:group {"layout":{"type":"constrained"}} -->
<div class="wp-block-group">

## Inside the group

This paragraph is Markdown, edited as Markdown, stored as Markdown.

</div>
<!-- /wp:group -->
```

Gutendocs keeps untouched source byte for byte when it saves, so hand-written files stay clean in Git diffs. Documentation-specific patterns such as callouts and tabs use the shorter directive syntax instead of block comments. [Built-in Blocks](../blocks/index.md) covers each one.

## Links and images

Link between pages with relative `.md` paths, exactly as the files sit on disk:

```md title="links.md"
See [Configuration](../configuration/index.md) and the [home page](../index.md).
```

Put images beside the page that uses them and reference them by relative path. During the build, raster images (PNG and JPG) are resized at 480, 960, and 1440 pixels wide where the original is large enough, and the page emits a `srcset` with the original included. SVG files pass through unchanged. The full-size original is always copied, never recompressed in place, and files under `docs/` are never modified by the build.

![Diagram with three boxes: page.md and photo.jpg stored side by side, gutendocs build generating 480, 960, and 1440 pixel widths, and an img tag with srcset including the original.](assets-flow.svg)

:::tip[Alt text is not optional decoration]
Write alt text that says what the image shows, as in the diagram above. The editor, the build, and screen readers all carry it through, and a page with a missing description reads as unfinished.
:::

How images behave in detail, including which files land in the output, is in [Images and assets](images.md).

Next: [Built-in Blocks](../blocks/index.md).
