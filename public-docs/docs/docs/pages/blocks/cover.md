---
# docs-goal: Show how to build a text-over-image banner with the Cover block (core/cover) in Gutenberg and block markup.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: Cover
order: 120
parent: blocks/index
seo:
  description: Use the Cover block (core/cover) for a background image or color banner with overlaid text, stored as Gutenberg block markup.
---

## What it is for

Use **Cover** (`core/cover`) for a banner that places short text over a local background image or dimmed overlay.

## Example

<!-- wp:cover {"url":"../getting-started/preview-before-you-begin.png","dimRatio":70,"isUserOverlayColor":true,"minHeight":200,"minHeightUnit":"px"} -->
<div class="wp-block-cover" style="min-height:200px"><span aria-hidden="true" class="wp-block-cover__background has-background-dim-70 has-background-dim"></span><img class="wp-block-cover__image-background" alt="Dimmed preview banner background" src="../getting-started/preview-before-you-begin.png" data-object-fit="cover"/><div class="wp-block-cover__inner-container"><!-- wp:paragraph -->
<p><strong>Section banner</strong></p>
<!-- /wp:paragraph -->

<!-- wp:paragraph -->
<p>Short text placed over a dimmed background image for clear contrast.</p>
<!-- /wp:paragraph --></div></div>
<!-- /wp:cover -->

## In Gutenberg

Click `+` to insert **Cover**, upload a local image or pick a solid color, type your overlaid text inside the banner, and adjust **Overlay** color, overlay opacity, and minimum height in the **Block** sidebar so text contrast stays legible before clicking **Save**.

![Gutenberg editor with a Cover block selected showing white text over a dark blue dimmed banner alongside Overlay and Typography controls in the Block settings sidebar.](cover-editor.png)

[Open full-size Cover editor screenshot](cover-editor.png)

## As block markup in the file

Gutendocs stores Cover and its inner blocks as Gutenberg block markup:

```md title="cover.md"
<!-- wp:cover {"url":"./assets/banner.png","dimRatio":70,"minHeight":200,"minHeightUnit":"px"} -->
<div class="wp-block-cover" style="min-height:200px"><span aria-hidden="true" class="wp-block-cover__background has-background-dim-70 has-background-dim"></span><img class="wp-block-cover__image-background" alt="Banner background" src="./assets/banner.png" data-object-fit="cover"/><div class="wp-block-cover__inner-container"><!-- wp:paragraph -->
<p><strong>Section banner</strong></p>
<!-- /wp:paragraph -->

<!-- wp:paragraph -->
<p>Short text placed over a dimmed background image.</p>
<!-- /wp:paragraph --></div></div>
<!-- /wp:cover -->
```

## Options

Adjust `dimRatio` (overlay opacity) and text color in Gutenberg to keep text contrast at least 4.5:1 against the background image. Keep `url` in the comment and `<img src>` pointing to the same relative path.

## Limits

Background images must exist locally inside `docs/` and use relative paths; remote image URLs fail builds. Because Cover uses compound wrapper HTML (`<div><span><img/><div>`), write inner text as nested Gutenberg blocks (such as `<!-- wp:paragraph -->`) rather than raw Markdown.
