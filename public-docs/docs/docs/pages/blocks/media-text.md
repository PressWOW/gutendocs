---
# docs-goal: Show how Media and text blocks (core/media-text) pair an image with text in Gutenberg and block markup.
# docs-audience: Writers and developers
# docs-proficiency: intermediate
title: Media and text
order: 190
parent: blocks/index
seo:
  description: Use the Media and text block (core/media-text) in Gutenberg and block markup to place a local image beside explanatory text.
---

## What it is for

Use the Media and text block (`core/media-text`) to place a screenshot or diagram directly beside a short explanation in a two-column layout that stacks on narrow screens.

## Example

<!-- wp:media-text {"mediaLink":"../authoring/tree.jpg","mediaType":"image"} -->
<div class="wp-block-media-text is-stacked-on-mobile"><figure class="wp-block-media-text__media"><img src="../authoring/tree.jpg" alt="Oak tree with green leaves on a grassy meadow under a clear blue sky"/></figure><div class="wp-block-media-text__content">

### Local image beside text

Images stay beside the Markdown file that references them and receive responsive build copies.

</div></div>
<!-- /wp:media-text -->

## In Gutenberg

Insert a **Media & Text** block with `+`, upload a local image into the media side, add alt text in the Block settings sidebar, and write headings, paragraphs, or buttons in the content side. Use the toolbar to swap media left or right.

## As block markup in the file

Markdown has no side-by-side media layout syntax, so Gutendocs saves Media and text as balanced `<!-- wp:media-text ... --> ... <!-- /wp:media-text -->` block markup with plain Markdown inside the content container:

```md title="media-text.md"
<!-- wp:media-text {"mediaLink":"./assets/diagram.png","mediaType":"image"} -->
<div class="wp-block-media-text is-stacked-on-mobile"><figure class="wp-block-media-text__media"><img src="./assets/diagram.png" alt="Architecture diagram"/></figure><div class="wp-block-media-text__content">

### Side-by-side layout

Explanatory text goes here.

</div></div>
<!-- /wp:media-text -->
```

## Options

- Media position (left or right), vertical alignment, media width percentage, image cropping, and **Stack on mobile** in Gutenberg.

## Limits

- The image must be a local file inside `docs/` referenced by a relative path; remote URLs and missing files fail validation.
- Keep the balanced block comments and wrapper markup intact when editing by hand.
