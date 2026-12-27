---
# docs-goal: Show how Media and text blocks (core/media-text) pair a local image with text in Gutenberg and block markup.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: Media and text
order: 190
parent: blocks/index
seo:
  description: Use the Media and text block (core/media-text) in Gutenberg and block markup to place a local image beside explanatory text.
---

## What it is for

Use **Media & Text** (`core/media-text`) to place a screenshot or diagram directly beside a short explanation in a two-column block that stacks on narrow screens.

## Example

<!-- wp:media-text {"mediaLink":"../getting-started/preview-before-you-begin.png","mediaType":"image"} -->
<div class="wp-block-media-text is-stacked-on-mobile"><figure class="wp-block-media-text__media"><img src="../getting-started/preview-before-you-begin.png" alt="Local WordPress frontend showing the My Docs home page with the Before you begin callout and Create a project folder."/></figure><div class="wp-block-media-text__content"><!-- wp:paragraph -->
<p><strong>Local image beside text</strong></p>
<!-- /wp:paragraph -->

<!-- wp:paragraph -->
<p>Images stay beside the Markdown file that references them and receive responsive build copies.</p>
<!-- /wp:paragraph --></div></div>
<!-- /wp:media-text -->

## In Gutenberg

Click `+` to insert **Media & Text**, upload a local image into the media column, fill in **Alternative text**, and add text or buttons in the content column. Use the toolbar to swap media left or right, and adjust **Media width** or **Stack on mobile** in the **Block** sidebar before clicking **Save**.

![Gutenberg editor with a Media and Text block selected, showing a documentation screenshot beside text, left/right alignment controls in the toolbar, and Stack on mobile and Media width controls in the Block settings sidebar.](media-text-editor.png)

[Open full-size Media and text editor screenshot](media-text-editor.png)

## As block markup in the file

Gutendocs saves Media and text and its inner content as Gutenberg block markup:

```md title="media-text.md"
<!-- wp:media-text {"mediaLink":"./assets/preview.png","mediaType":"image"} -->
<div class="wp-block-media-text is-stacked-on-mobile"><figure class="wp-block-media-text__media"><img src="./assets/preview.png" alt="Edited My Docs page"/></figure><div class="wp-block-media-text__content"><!-- wp:paragraph -->
<p><strong>Side-by-side layout</strong></p>
<!-- /wp:paragraph -->

<!-- wp:paragraph -->
<p>Explanatory text goes here.</p>
<!-- /wp:paragraph --></div></div>
<!-- /wp:media-text -->
```

## Options

Set media position (left or right), vertical alignment, **Media width** percentage, image cropping, and **Stack on mobile** in Gutenberg.

## Limits

The image must be a local file inside `docs/` referenced by a relative path; remote URLs and missing files fail validation. Because Media and text uses compound wrapper HTML (`<div><figure>...</figure><div>`), write inner text as nested Gutenberg blocks (such as `<!-- wp:paragraph -->`) rather than raw Markdown.
