---
# docs-goal: Document the Image core block, relative paths, and alt text
# docs-audience: Writers and developers
# docs-proficiency: beginner
title: Image
order: 80
parent: blocks/index
seo:
  description: Use the Image block (core/image) with local relative paths, alt text, and automatic responsive image builds.
---

## What it is for

Use Image (`core/image`) to show diagrams, screenshots, and illustrations stored alongside your Markdown files.

## Example

![Oak tree with green leaves on a grassy meadow under a clear blue sky](../authoring/tree.jpg)

## In Gutenberg

Click `+`, choose **Image**, click **Upload** to select a local image file, and enter alt text in the Block settings sidebar. When you click **Save**, Gutendocs saves the uploaded file to `./assets/<filename>` beside the page and writes a relative reference into the Markdown file.

## In Markdown

Put the image on its own line with descriptive alt text and a relative path from the Markdown file:

```md title="image.md"
![Oak tree with green leaves on a grassy meadow under a clear blue sky](../authoring/tree.jpg)
```

## Options

- Raster formats (PNG, JPG, WebP, AVIF, static GIF, static TIFF) get resized copies during `gutendocs build` at 480, 960, and 1,440 pixels, but only for widths smaller than the original file. The built page gets a `srcset` attribute with the original and those copies.
- SVG and animated images are copied as-is without resizing.
- See [Images and assets](../authoring/images.md) for full format and placement rules.

## Limits

Remote `http://` or `https://` image URLs, missing files, and temporary editor session URLs fail the build. Image blocks with Gutenberg captions, widths, or alignment attributes save as `<!-- wp:image -->` block markup instead of plain Markdown.
