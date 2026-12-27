---
# docs-goal: Show how to insert and reference local images with the Image block (core/image) and what gutendocs build generates.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: Image
order: 80
parent: blocks/index
seo:
  description: Use the Image block (core/image) with local relative paths, alt text, and automatic responsive image builds.
---

## What it is for

Use **Image** (`core/image`) to show screenshots, diagrams, and illustrations stored alongside your Markdown files.

## Example

![Local WordPress frontend showing the My Docs home page with the Before you begin callout and Create a project folder.](../getting-started/preview-before-you-begin.png)

## In Gutenberg

Click `+` to insert **Image**, click **Upload** to choose a local file, fill in **Alternative text** in the **Block** sidebar, and click **Save**. Gutendocs writes uploaded images into `./assets/<filename>` beside the page and writes a relative path into the Markdown file.

![Gutenberg editor with an Image block selected showing preview.png and the Alternative text field filled in the Block settings sidebar.](image-editor.png)

[Open full-size Image editor screenshot](image-editor.png)

## In Markdown

Place the image on its own line with descriptive alt text and a relative path:

```md title="image.md"
![Local WordPress frontend showing the My Docs home page with the Before you begin callout and Create a project folder.](./assets/preview.png)
```

## Options

During `gutendocs build`, raster formats (PNG, JPG, WebP, AVIF, static GIF, static TIFF) get resized copies at 480, 960, and 1,440 pixels (for widths smaller than the original) plus a `srcset` attribute in the built HTML (`dist/assets/preview-<hash>-480w.png`, `...-960w.png`, and the original). SVG and animated images copy without resizing. See [Images and assets](../authoring/images.md).

## Limits

Remote `http://` or `https://` image URLs, missing files, and temporary editor URLs fail validation. Image blocks with Gutenberg captions, custom widths, or alignment save as `<!-- wp:image -->` block markup instead of plain Markdown.
