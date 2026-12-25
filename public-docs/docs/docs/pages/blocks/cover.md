---
# docs-goal: Document the Cover core block and background image rules
# docs-audience: Writers and developers
# docs-proficiency: intermediate
title: Cover
order: 120
parent: blocks/index
seo:
  description: Use the Cover block (core/cover) for a background image or color banner with overlaid text, stored as Gutenberg block markup.
---

## What it is for

Use Cover (`core/cover`) for a visual banner that places text over a local background image or solid color overlay.

## Example

<!-- wp:cover {"url":"../authoring/tree.jpg","dimRatio":50,"isUserOverlayColor":true,"minHeight":220,"minHeightUnit":"px"} -->
<div class="wp-block-cover" style="min-height:220px"><span aria-hidden="true" class="wp-block-cover__background has-background-dim"></span><img class="wp-block-cover__image-background" alt="Oak tree with green leaves on a grassy meadow under a clear blue sky" src="../authoring/tree.jpg" data-object-fit="cover"/><div class="wp-block-cover__inner-container">

### Section banner

Short text placed over a dimmed background image.

</div></div>
<!-- /wp:cover -->

## In Gutenberg

Click `+`, choose **Cover**, upload a local image or pick a solid background color, and type text inside the cover container. Adjust overlay opacity and minimum height in the Block settings sidebar so text contrast stays readable.

## As block markup in the file

Plain Markdown has no cover syntax, so Gutendocs stores the wrapper as balanced Gutenberg block markup (`<!-- wp:cover --> ... <!-- /wp:cover -->`) while allowing Markdown inside the inner container:

```md title="cover.md"
<!-- wp:cover {"url":"./assets/banner.jpg","dimRatio":50,"minHeight":220,"minHeightUnit":"px"} -->
<div class="wp-block-cover" style="min-height:220px"><span aria-hidden="true" class="wp-block-cover__background has-background-dim"></span><img class="wp-block-cover__image-background" alt="Banner description" src="./assets/banner.jpg" data-object-fit="cover"/><div class="wp-block-cover__inner-container">

### Section banner

Short text placed over a dimmed background image.

</div></div>
<!-- /wp:cover -->
```

## Options

- Set `dimRatio` (overlay opacity) and text color in Gutenberg so overlaid text maintains clear contrast against the background image.
- Keep the background `url` and `<img src>` pointing to the same relative local image file.

## Limits

Background images must exist locally under `docs/` and use relative paths; remote image URLs fail the build.
