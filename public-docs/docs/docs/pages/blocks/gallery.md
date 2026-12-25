---
# docs-goal: Document the Gallery core block and its Gutenberg block markup
# docs-audience: Writers and developers
# docs-proficiency: intermediate
title: Gallery
order: 90
parent: blocks/index
seo:
  description: Use the Gallery block (core/gallery) to display multiple local images side by side, stored as Gutenberg block markup.
---

## What it is for

Use Gallery (`core/gallery`) to show a small set of related screenshots or diagrams together in a grid.

## Example

<!-- wp:gallery {"columns":2,"linkTo":"none"} -->
<figure class="wp-block-gallery has-nested-images columns-2 is-cropped">
<!-- wp:image -->
<figure class="wp-block-image"><img src="../authoring/tree.jpg" alt="Oak tree with green leaves on a grassy meadow under a clear blue sky"/></figure>
<!-- /wp:image -->

<!-- wp:image -->
<figure class="wp-block-image"><img src="../authoring/assets-flow.svg" alt="Diagram showing a Markdown file and image beside it, resized copies during build, and responsive img srcset output."/></figure>
<!-- /wp:image -->
</figure>
<!-- /wp:gallery -->

## In Gutenberg

Click `+`, choose **Gallery**, and upload two or more images. Set the column count and cropping option in the Block settings sidebar, and enter alt text on each image block inside the gallery.

## As block markup in the file

Plain Markdown has no gallery syntax, so Gutendocs keeps the block as balanced Gutenberg block markup (`<!-- wp:gallery --> ... <!-- /wp:gallery -->`) containing inner `core/image` blocks:

```md title="gallery.md"
<!-- wp:gallery {"columns":2,"linkTo":"none"} -->
<figure class="wp-block-gallery has-nested-images columns-2 is-cropped">
<!-- wp:image -->
<figure class="wp-block-image"><img src="./assets/first.png" alt="First screenshot description"/></figure>
<!-- /wp:image -->

<!-- wp:image -->
<figure class="wp-block-image"><img src="./assets/second.png" alt="Second screenshot description"/></figure>
<!-- /wp:image -->
</figure>
<!-- /wp:gallery -->
```

## Options

- Set `columns` in the Gutenberg sidebar or block attributes to control how many images appear per row.
- Each inner image follows the same local relative path and responsive `srcset` build rules as [Image](image.md).

## Limits

Every image in the gallery must exist as a local file under `docs/` referenced by a relative path. Remote image URLs fail `gutendocs check` and `gutendocs build`.
