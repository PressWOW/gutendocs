---
# docs-prior-knowledge: Knows how to insert blocks in Gutenberg or edit a Markdown file in a Gutendocs project.
# docs-task: Create a banner with text over a local background image.
# docs-goal: Create a banner with text over a local background image.
# docs-scope: Fixed 6-section template with live example and current editor screenshot. core/cover block markup, local image sync (url and src), dimRatio/minHeight, nested wp:paragraph rule, contrast check.
# docs-out-of-scope: Installing Gutendocs, general Gutenberg basics, or unrelated blocks.
title: Cover
order: 50
seo:
  description: Create a banner with the Cover block. Place text over a local background image with Gutenberg block markup, keep url and src in sync, and set dimRatio and minHeight.
---

## What it does

The Cover block (`core/cover`) shows text over a background image. The image fills the block, Gutenberg crops it to fit, and a dimmed overlay is between the image and the text so the words stay readable.

Use Cover for a short banner at the top of a page or before a new topic. Keep the text brief, such as a title and one sentence. For a picture that readers need to study, use the [Image](image.md) block instead, and put the explanation beside or under it.

The background image is decoration behind real text. Write the message as text inside the block, and never bake the only copy of the words into the image itself.

## Example

This banner renders live on this page.

<!-- wp:cover {"url":"./assets/cover-banner.png","dimRatio":50,"minHeight":220,"minHeightUnit":"px"} -->
<div class="wp-block-cover" style="min-height:220px"><span aria-hidden="true" class="wp-block-cover__background has-background-dim"></span><img class="wp-block-cover__image-background" alt="" src="./assets/cover-banner.png" data-object-fit="cover"/><div class="wp-block-cover__inner-container"><!-- wp:paragraph -->
<p>Short text placed over a dimmed background image.</p>
<!-- /wp:paragraph --></div></div>
<!-- /wp:cover -->

The editor screenshot shows a Cover block selected in Gutenberg. The banner shows a heading and a short sentence over a blue background image, the toolbar shows **Replace**, the **Block** settings sidebar shows **Typography** and **Color** with **Overlay**, and the breadcrumb at the bottom reads **Page** and **Cover**.

![Gutenberg editor with a Cover block selected. The banner shows Section banner and Short text placed over a dimmed background image over a blue background, the toolbar shows Replace, the Block settings sidebar shows Typography and Color with Overlay, and the breadcrumb at the bottom reads Page and Cover.](./assets/cover-editor.png)

## In Gutenberg

Create the banner in the editor when you want to pick the image and place the text visually.

1. Place the cursor where the banner belongs.
2. Open the block inserter, search for **Cover**, and select it.
3. Upload an image or select one from the media library. The image must be a local file under `docs/`.
4. Select the inside of the Cover block and add a paragraph with the banner text.
5. Select the Cover parent block and, in the **Block** settings sidebar, adjust the overlay and height until the text reads clearly over the image.
6. Select **Save**.

On the block toolbar, select **Replace** to swap the background image for another local image.

To select the Cover block itself instead of the text inside it, use the breadcrumb at the bottom of the editor. It reads **Page** and **Cover** when the parent block is selected. That selection gives you the controls for the background, the overlay, and the height. A selection inside the banner gives you the controls for the paragraph text.

Check the contrast before you save. Read the banner text over the brightest part of the image. If any word is hard to read, raise the overlay dimming or pick a calmer area of the image.

## In block markup

Cover has no Markdown or directive form in Gutendocs, so you write Gutenberg block markup (`core/cover`) directly in the Markdown file. The example on this page uses this form:

```markdown
<!-- wp:cover {"url":"./assets/cover-banner.png","dimRatio":50,"minHeight":220,"minHeightUnit":"px"} -->
<div class="wp-block-cover" style="min-height:220px"><span aria-hidden="true" class="wp-block-cover__background has-background-dim"></span><img class="wp-block-cover__image-background" alt="" src="./assets/cover-banner.png" data-object-fit="cover"/><div class="wp-block-cover__inner-container"><!-- wp:paragraph -->
<p>Short text placed over a dimmed background image.</p>
<!-- /wp:paragraph --></div></div>
<!-- /wp:cover -->
```

Keep the background path in two places. The `url` value in the opening comment and the `src` value on the `<img>` tag must name the same local image. When you change the image, change both and keep the path relative, such as `./assets/cover-banner.png`. Remote image URLs fail `gutendocs check`.

Write the banner text as nested blocks inside the inner container. This page wraps its sentence in `<!-- wp:paragraph -->` with a `<p>` tag inside it. A nested `<!-- wp:heading -->` block works the same way when the banner needs a heading. Do not write raw Markdown such as `**bold**` or a plain Markdown paragraph directly inside the `core/cover` wrapper, because Gutenberg then cannot load the inner content as blocks and may offer block recovery when you open the page.

Set the overlay with `dimRatio` and the height with `minHeight` and `minHeightUnit` in the opening comment. Keep the `min-height` value in the `style` attribute on the outer `<div>` in sync with `minHeight`, as the example shows with `220` and `220px`.

The background in this example has an empty `alt=""` because the blue image adds no information beyond the banner text. If your background image has meaning that the text does not repeat, describe it in the `alt` value on the `<img>` tag.

## Options

You set the banner text inside the block in both editors. You set the background and its presentation on the Cover parent block.

| Option | In Gutenberg | In block markup | Values |
| --- | --- | --- | --- |
| Background image | Upload control when you insert the block, then **Replace** on the block toolbar | `url` in the opening comment and `src` on the `<img>` tag, kept in sync | One local image file under `docs/`, such as `./assets/cover-banner.png`. Remote URLs fail validation. |
| Banner text | Paragraph and heading blocks inside the Cover block | Nested `<!-- wp:paragraph -->` or `<!-- wp:heading -->` blocks inside the inner container | Short text that stays readable over the image. Write real text here, not words baked into the image. |
| Overlay dimming | Overlay controls in the **Block** settings sidebar for the Cover block | `dimRatio` in the opening comment | `0` leaves the image undimmed and `100` dims it fully. The example uses `50`. When the text lacks contrast, raise the value. |
| Minimum height | Height controls in the **Block** settings sidebar for the Cover block | `minHeight` with `minHeightUnit` in the opening comment, and the matching `min-height` in the `style` attribute | A number with a unit, such as `220` with `"px"`. Keep the comment values and the inline style in sync. |
| Overlay and text color | **Color** controls, including **Overlay**, in the **Block** settings sidebar | Color values that Gutenberg writes into the block markup when you save | Pick colors that keep the text readable over the image at the chosen `dimRatio`. |

## Limits

Keep these limits in mind when you choose this block:

- The background image must be a local file under `docs/`. A remote image URL fails `gutendocs check`, and a path outside `docs/` does the same.
- The `url` in the comment and the `src` on the `<img>` tag must name the same file. If the two values differ, the editor and the published page can show different images.
- Inner content must use nested Gutenberg blocks. Raw Markdown text placed directly inside the `core/cover` wrapper, outside a nested `<!-- wp:paragraph -->` or `<!-- wp:heading -->` block, does not load cleanly in Gutenberg.
- Gutenberg crops the background image to fill the block. Put the important part of the image near its center, and check the banner at a narrow width because the crop changes there.
- Text over an image fails readers when the contrast is too low. Increase `dimRatio`, change the overlay or text color, or choose a simpler image, then read the text again over the brightest area.
- Keep banner text short. Long paragraphs over an image are hard to scan and can overflow the block on small screens, so move longer explanations into normal paragraphs under the banner.
