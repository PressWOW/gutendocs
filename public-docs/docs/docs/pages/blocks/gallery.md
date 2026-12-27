---
# docs-goal: Show how to group related local images with the Gallery block (core/gallery) in Gutenberg and block markup.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: Gallery
order: 90
parent: blocks/index
seo:
  description: Use the Gallery block (core/gallery) to display related local images in a grid, stored as Gutenberg block markup.
---

## What it is for

Use **Gallery** (`core/gallery`) to show a small set of related screenshots or diagrams together in a grid.

## Example

<!-- wp:gallery {"columns":2,"linkTo":"none"} -->
<figure class="wp-block-gallery has-nested-images columns-2 is-cropped">
<!-- wp:image -->
<figure class="wp-block-image"><img src="../getting-started/editor-note-before-you-begin.png" alt="Gutenberg editor with My Docs open showing the Before you begin callout saved."/></figure>
<!-- /wp:image -->

<!-- wp:image -->
<figure class="wp-block-image"><img src="../getting-started/preview-before-you-begin.png" alt="Local WordPress frontend showing the My Docs home page with the Before you begin callout."/></figure>
<!-- /wp:image -->
</figure>
<!-- /wp:gallery -->

## In Gutenberg

Click `+` to insert **Gallery**, upload two or more local images, set **Columns** and **Crop images** in the **Block** sidebar, enter alt text on each inner image, and click **Save**.

![Gutenberg editor with a two-column Gallery block showing the editor and preview screenshots side by side alongside Columns controls in the Block settings sidebar.](gallery-editor.png)

[Open full-size Gallery editor screenshot](gallery-editor.png)

## As block markup in the file

Gutendocs saves Gallery as `<!-- wp:gallery -->` block markup containing inner `core/image` blocks:

```md title="gallery.md"
<!-- wp:gallery {"columns":2,"linkTo":"none"} -->
<figure class="wp-block-gallery has-nested-images columns-2 is-cropped">
<!-- wp:image -->
<figure class="wp-block-image"><img src="./assets/editor.png" alt="Gutenberg editor view"/></figure>
<!-- /wp:image -->

<!-- wp:image -->
<figure class="wp-block-image"><img src="./assets/preview.png" alt="Local preview view"/></figure>
<!-- /wp:image -->
</figure>
<!-- /wp:gallery -->
```

## Options

Set `columns` in the **Block** sidebar to choose how many images sit per row. Every inner image receives responsive `srcset` copies during `gutendocs build` just like [Image](image.md).

## Limits

Every image in the gallery must be a local file inside `docs/` referenced by a relative path; remote image URLs and missing files fail validation.
