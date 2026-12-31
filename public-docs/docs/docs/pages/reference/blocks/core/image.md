---
# docs-prior-knowledge: Knows how to insert blocks in Gutenberg or edit a Markdown file in a Gutendocs project.
# docs-task: Insert a local image with alt text and optional caption.
# docs-goal: Insert a local image with alt text and optional caption.
# docs-scope: Fixed 6-section template with live example and current editor screenshot. Markdown image syntax, local path rule, responsive srcset output, when sizing or captions use block markup.
# docs-out-of-scope: Installing Gutendocs, general Gutenberg basics, or unrelated blocks.
title: Image
order: 110
seo:
  description: Insert a local image with the Image block (core/image). Use Markdown image syntax, write alt text, add captions in block markup, and let the build add responsive srcset variants.
---

## What it does

The Image block (`core/image`) shows one local image on a page, with alt text and an optional caption. Alt text describes the image for readers who cannot see it, and the caption adds a visible note for every reader.

Use Image for a single image that belongs on its own, such as a screenshot that supports a step. For several related images in one grid, use [Gallery](./gallery.md). For text over a background image, use [Cover](./cover.md). For the full media workflow, see [Images and media](../../../guides/images-and-media.md).

## Example

The demo poster image is a live example on this page. It shows a dark card that reads "GUTENDOCS DEMO" and "One Markdown file.", with three numbered points about editing in Gutenberg, saving Markdown, and building static HTML.

![Dark card that reads GUTENDOCS DEMO and One Markdown file, with three numbered points about editing in Gutenberg, saving clean Markdown, and building static HTML.](./assets/demo-poster.png)

The editor screenshot shows an Image block selected in Gutenberg. The block toolbar shows **Replace**, and the **Block** settings sidebar shows the file `preview.png` under **Media** and the alt text under **Alternative text**. The breadcrumb at the bottom reads **Page** and **Image**.

![Gutenberg editor with an Image block selected. The block toolbar shows Replace, and the Block settings sidebar shows preview.png under Media and the alt text under Alternative text.](./assets/image-editor.png)

## In Gutenberg

Insert the image and describe it:

1. Select **+** and insert the **Image** block.
2. Select **Upload** and choose a local image file, or select a file that is already in the project.
3. In the **Alternative text** field in the **Block** settings sidebar, enter a description of the image. When the image adds no information, leave the field empty.
4. If the image needs a visible note, select **Add caption** and enter the caption text.
5. Select **Save**.

Gutendocs saves a plain image with only a file and alt text back to your Markdown file as one Markdown image line, as [In Markdown](#in-markdown) describes. If you add a caption, change the display size, change the alignment, or link the image, Gutendocs saves the block as Gutenberg block markup instead, as [In Markdown](#in-markdown) and [Options](#options) describe.

To swap the image later, select the block, and on the block toolbar, select **Replace**, then choose the new file. The block keeps its place on the page.

## In Markdown

Write the alt text between square brackets and the relative path between parentheses:

```markdown
![Dark card that reads GUTENDOCS DEMO and One Markdown file.](./assets/demo-poster.png)
```

When an image is alone in a paragraph, Gutendocs treats that paragraph as one Image block. An image inside a sentence stays inline in a [Paragraph](./paragraph.md) block, and it does not become a separate Image block.

Keep every image path relative and local, such as `./assets/demo-poster.png`, with the file under `docs/` next to the page that uses it. A remote image URL fails `gutendocs check`, and so does a path that points outside `docs/`. A normal link to another website is fine, because the rule covers the image file itself.

When the block needs a caption, a display size, alignment, or a link, write Gutenberg block markup instead. The following markup shows an image at large size with a caption:

```markdown
<!-- wp:image {"sizeSlug":"large","linkDestination":"none"} -->
<figure class="wp-block-image size-large"><img src="./assets/demo-poster.png" alt="Dark card that reads GUTENDOCS DEMO and One Markdown file."/><figcaption class="wp-element-caption">One Markdown file, from edit to build.</figcaption></figure>
<!-- /wp:image -->
```

Keep the settings in the opening comment matching the markup. With `"sizeSlug":"large"`, the figure has the `size-large` class, and the caption is in `<figcaption class="wp-element-caption">`. When you change a value directly in the file, change the matching class as well, or change the setting in Gutenberg so the editor updates both parts together.

On build, you write no resized copies yourself. Gutendocs copies the original image into `dist/` and, for raster images such as JPEG, PNG, WebP, and AVIF, adds resized variants at 480, 960, and 1440 pixels wide for each width smaller than the original image width. The exported HTML contains the original and the variants in a `srcset` attribute, with a `sizes` value and the image width and height. The browser then picks the smallest file that fits the space on screen.

## Options

You set the file and alt text the same way in both editors. Captions, size, alignment, and links need block markup.

| Option | In Gutenberg | In Markdown | What it does |
| --- | --- | --- | --- |
| Image file | **Upload**, **Replace**, or the media library | Path in `![Alt](./path.png)` or `src` on `<img>` in block markup | Sets the image. Use a local file under `docs/` only, such as `./assets/demo-poster.png`. |
| Alt text | **Alternative text** field in the **Block** settings sidebar | Text between `[]` or the `alt` attribute on `<img>` | Describes the image for screen readers and search tools. For a decorative image, leave it empty. |
| Caption | **Add caption** on the block | Block markup only, in `<figcaption class="wp-element-caption">` | Shows a visible note under the image for every reader. A caption switches storage to block markup. |
| Display size (`sizeSlug`) | Image size control in the **Block** settings sidebar | Block markup only, as `"sizeSlug"` and the matching `size-*` class on `<figure>` | Sets the display size, such as `large`. A non-default size switches storage to block markup. |
| Alignment (`align`) | Alignment controls on the block toolbar | Block markup only, as `"align"` and the matching alignment class on `<figure>` | Aligns the image to the left, center, or right, or sets wide or full width. Alignment other than the default switches storage to block markup. |
| Link | Link control on the block toolbar | Block markup only, with the link around `<img>` | Links the image to a file or page. A linked image switches storage to block markup. When the link points to a media file, keep that target local. |

## Limits

Keep these limits in mind when you add an image:

- Every image file must be local and under `docs/`. A remote image URL fails `gutendocs check`, and a path outside `docs/` does the same.
- Plain Markdown covers only the file and its alt text. A caption, a display size, alignment, or a link has no Markdown form, so Gutendocs stores that block as Gutenberg block markup.
- SVG images pass through the build unchanged, with no resized variants, because an SVG file stays sharp at any size. Animated images also pass through unchanged, so the animation keeps playing.
- The build never enlarges an image. An original that is 480 pixels wide or narrower gets no variants at 480, 960, or 1440 pixels, and a 1000-pixel original gets only the 480 and 960 variants.
- Alt text is not a caption. Alt text serves readers who cannot see the image, and the caption adds context that every reader sees. Write both when the image needs both.
