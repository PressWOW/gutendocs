---
# docs-prior-knowledge: Knows how to insert blocks in Gutenberg or edit a Markdown file in a Gutendocs project.
# docs-task: Place a local image beside explanatory text.
# docs-goal: Place a local image beside explanatory text.
# docs-scope: Fixed 6-section template with live example and current editor screenshot. core/media-text block markup, media width and mobile stacking, nested wp:paragraph/wp:heading rule.
# docs-out-of-scope: Installing Gutendocs, general Gutenberg basics, or unrelated blocks.
title: Media and text
order: 130
seo:
  description: Place a local image beside text with the Media and text block (core/media-text). Write the block markup, set media width and position, and control stacking on mobile.
---

## What it does

The Media and text block (`core/media-text`) places an image beside text in two columns. The image fills one column, and the text is in the other column.

When an image and a short explanation belong together, such as a product image beside its description, use the block. For a single image on its own, use [Image](./image.md). For text over a background image, use [Cover](./cover.md). For the full media workflow, see [Images and media](../../../guides/images-and-media.md).

## Example

The following block renders live on this page, with a local image beside two paragraphs:

<!-- wp:media-text {"mediaLink":"./assets/tree.jpg","mediaType":"image"} -->
<div class="wp-block-media-text is-stacked-on-mobile"><figure class="wp-block-media-text__media"><img src="./assets/tree.jpg" alt="Oak tree in a sunny meadow"/></figure><div class="wp-block-media-text__content"><!-- wp:paragraph -->
<p>One Markdown file holds the page.</p>
<!-- /wp:paragraph -->

<!-- wp:paragraph -->
<p>Edit the file in Gutenberg, save it as Markdown, and build static HTML when you publish.</p>
<!-- /wp:paragraph --></div></div>
<!-- /wp:media-text -->

The editor screenshot shows a Media and text block selected in Gutenberg. An oak tree photo is on the left beside "Local image beside text" and a short paragraph. The block toolbar shows **Replace**, and the **Block** settings sidebar shows **Settings** with **MEDIA WIDTH** set to `50`, **Stack on mobile** turned on, and **Crop image to fill** turned off. The **ALTERNATIVE TEXT** field shows `Oak tree in a sunny meadow`, and the breadcrumb at the bottom reads **Page** and **Media & Text**.

![Gutenberg editor with a Media and text block selected. An oak tree photo is on the left beside Local image beside text and a short paragraph. The block toolbar shows Replace, and the Block settings sidebar shows Settings with MEDIA WIDTH set to 50, Stack on mobile turned on, and Crop image to fill turned off. The ALTERNATIVE TEXT field shows Oak tree in a sunny meadow, and the breadcrumb at the bottom reads Page and Media & Text.](./assets/media-text-editor.png)

## In Gutenberg

Place an image beside text in the editor:

1. Place the cursor where the block belongs.
2. Select **+** and insert the **Media & Text** block.
3. Select **Upload** and choose a local image file, or select a file that is already in the project.
4. In the text area beside the image, enter the explanatory text.
5. Enter a description of the image in the **Alternative text** field. Leave the field empty only when the image adds no information.
6. Select **Save**.

Select the Media and text parent block to change the layout for the whole block. The breadcrumb at the bottom of the editor reads **Page** and **Media & Text** when you select the parent. That selection gives you the controls for the image, its width, and its position. A selection inside the text area gives you the controls for the text itself.

In the **Block** settings sidebar, use the **MEDIA WIDTH** slider to set how much of the row the image takes. Turn **Stack on mobile** on to place the image and the text in one column on narrow screens, or turn it off to keep the two columns side by side. On the block toolbar, select **Replace** to swap the image for another local image.

## In block markup

Media and text has no Markdown or directive form in Gutendocs, so you write Gutenberg block markup (`core/media-text`) directly in the Markdown file. The example on this page uses this form. Replace the image path, alt text, and inner paragraphs with your own content:

```markdown
<!-- wp:media-text {"mediaLink":"./assets/tree.jpg","mediaType":"image"} -->
<div class="wp-block-media-text is-stacked-on-mobile"><figure class="wp-block-media-text__media"><img src="./assets/tree.jpg" alt="Oak tree in a sunny meadow"/></figure><div class="wp-block-media-text__content"><!-- wp:paragraph -->
<p>One Markdown file holds the page.</p>
<!-- /wp:paragraph -->

<!-- wp:paragraph -->
<p>Edit the file in Gutenberg and save it as Markdown.</p>
<!-- /wp:paragraph --></div></div>
<!-- /wp:media-text -->
```

Keep the image path in two places. The `mediaLink` value in the opening comment and the `src` value on the `<img>` tag must name the same local image. When you change the image, change both and keep the path relative, such as `./assets/tree.jpg`. Remote image URLs fail `gutendocs check`.

Media and text is a compound wrapper, a block with more than one HTML tag around its inner blocks, so its inner content must use nested Gutenberg block comments. Write each inner block with its own `<!-- wp:... -->` comments and HTML, as the two `<!-- wp:paragraph -->` blocks in this example do. A nested `<!-- wp:heading -->` block works the same way when the text needs a heading. Do not write raw Markdown directly inside the `core/media-text` wrapper, such as a plain Markdown paragraph or bold text with `**`. Gutenberg then has no inner block boundaries to load, and the block may fail to open or open in block recovery. When you need bold, italic, or code in the text, put that formatting inside the HTML of a nested block, for example inside the `<p>` element of a nested paragraph block.

Describe the image in the `alt` attribute on the `<img>` tag. Leave `alt` empty only when the image adds no information beyond the text beside it.

## Options

You write the text inside the block in both editors. You set the image and its layout on the Media and text parent block.

| Option | In Gutenberg | In block markup | What it does |
| --- | --- | --- | --- |
| Image file | **Upload** when you insert the block, then **Replace** on the block toolbar | `mediaLink` in the opening comment and `src` on the `<img>` tag, kept in sync | Sets the picture. Use a local file under `docs/` only, such as `./assets/tree.jpg`. Remote URLs fail validation. |
| Alt text | **Alternative text** field in the **Block** settings sidebar | `alt` attribute on the `<img>` tag | Describes the image for readers who cannot see it. Leave it empty only for a decorative image. |
| Text beside the image | Paragraph and heading blocks in the text area | Nested `<!-- wp:paragraph -->` or `<!-- wp:heading -->` blocks inside the content `<div>` | Holds the explanation beside the image. Each inner block needs its own block comments in the file. |
| Media position | Position controls on the block toolbar for the parent block | `mediaPosition` in the opening comment, as Gutenberg writes it on save | Places the image on the left or the right of the text. The default places the image on the left. |
| Media width | **MEDIA WIDTH** slider in the **Block** settings sidebar | `mediaWidth` in the opening comment, as Gutenberg writes it on save | Sets the share of the row that the image column takes, and the text takes the rest. |
| Stack on mobile | **Stack on mobile** in the **Block** settings sidebar | `is-stacked-on-mobile` class on the outer `<div>`, with the matching value that Gutenberg writes on save | When on, the block stacks the image and the text in one column on narrow screens. When off, the block keeps the two columns side by side at every width. |

When you can, change width, position, or stacking in Gutenberg, so the editor updates the comment and the markup together.

## Limits

The Media and text block has the following limits:

- The image must be a local file under `docs/`. A remote image URL fails `gutendocs check`, and a path outside `docs/` does the same.
- The `mediaLink` in the comment and the `src` on the `<img>` tag must name the same file. If the two values differ, the editor and the published page may show different images.
- Inner content must use nested block comments. Raw Markdown placed directly inside the `core/media-text` wrapper, outside a nested `<!-- wp:paragraph -->` or `<!-- wp:heading -->` block, does not load cleanly in Gutenberg.
- The block has no Markdown or directive shortcut. Plain Markdown cannot express an image column beside a text column, so the block always uses Gutenberg block markup in the Markdown file.
- The text beside an image should stay short. Long text beside an image is hard to scan and pushes the image far from the start of the explanation, so move longer explanations into normal paragraphs under the block.
- With **Stack on mobile** off, the two columns stay side by side on narrow screens, and both columns may become too narrow to read. Before you turn the setting off, check the page at a narrow width.
