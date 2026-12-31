---
# docs-prior-knowledge: Knows how to insert blocks in Gutenberg or edit a Markdown file in a Gutendocs project.
# docs-task: Display a grid of related local images.
# docs-goal: Display a grid of related local images.
# docs-scope: Fixed 6-section template with live example and current editor screenshot. core/gallery block markup, nested local core/image blocks, columns and crop settings.
# docs-out-of-scope: Installing Gutendocs, general Gutenberg basics, or unrelated blocks.
title: Gallery
order: 80
seo:
  description: Display a grid of related local images with the Gallery block (core/gallery). Nest local Image blocks, set columns and imageCrop, and control where image links go with linkTo.
---

## What it does

The Gallery block (`core/gallery`) shows several related images in a grid. Each image in the grid is a nested Image block (`core/image`), and the Gallery block controls the layout for the group.

Use Gallery when the images belong together and readers can take them in at a glance, such as a set of screenshots from one workflow or a group of product photos. For a single image, use the [Image](image.md) block instead. For text over one background image, use the [Cover](cover.md) block.

Give each image its own alt text. Readers who cannot see the grid read the images one by one, so alt text that only repeats the page topic leaves them without the detail that the grid shows.

## Example

The following gallery shows two landscape photos in a two-column grid. The first photo shows an oak tree in a sunny meadow, and the second shows a mountain lake surrounded by pine trees. The gallery renders live on this page.

<!-- wp:gallery {"columns":2,"imageCrop":true,"linkTo":"none"} -->
<figure class="wp-block-gallery has-nested-images columns-2 is-cropped"><!-- wp:image -->
<figure class="wp-block-image"><img src="./assets/tree.jpg" alt="Oak tree in a sunny meadow"/></figure>
<!-- /wp:image -->

<!-- wp:image -->
<figure class="wp-block-image"><img src="./assets/lake.jpg" alt="Mountain lake surrounded by pine trees"/></figure>
<!-- /wp:image -->
</figure>
<!-- /wp:gallery -->

The editor screenshot shows a Gallery block selected in Gutenberg. Two landscape photos are in a two-column grid under the block toolbar with **Add**. The photo on the left shows an oak tree in a sunny meadow, and the photo on the right shows a mountain lake surrounded by pine trees. The **Block** settings sidebar shows **Settings** with **Columns** set to 2, **Order by** set to **Custom**, and **Aspect ratio** set to **Original**. The breadcrumb at the bottom reads **Page / Gallery**.

![Gutenberg editor with a Gallery block selected. Two landscape photos in a two-column grid show an oak tree in a sunny meadow and a mountain lake surrounded by pine trees. The block toolbar shows Add, and the Block settings sidebar shows Settings with Columns set to 2, Order by set to Custom, and Aspect ratio set to Original. The breadcrumb at the bottom reads Page and Gallery.](./assets/gallery-editor.png)

## In Gutenberg

Create the gallery in the editor when you want to pick the images and see the grid while you work.

1. Place the cursor where the gallery belongs.
2. Open the block inserter, search for **Gallery**, and select it.
3. Upload images or select images from the media library. Each image must be a local file under `docs/`.
4. Select an image in the grid. In the **Block** settings sidebar, enter its alt text. Repeat this step for each image.
5. Select the Gallery parent block. To reach it, select an image and then use the breadcrumb at the bottom of the editor, which reads **Page / Gallery** after you select the parent block.
6. Under **Settings** in the **Block** settings sidebar, set **Columns** and **Crop images to fit**.
7. Select **Save**.

On the block toolbar, select **Add** to add another local image to the grid. Drag an image inside the grid to change its position, or use the move controls on the toolbar of the nested Image block.

Check each alt text before you save. Select each image on its own, because the Gallery parent block has no shared alt text field for the group.

## In block markup

Gallery has no Markdown or directive form in Gutendocs, so you write Gutenberg block markup (`core/gallery`) directly in the Markdown file. The example on this page uses this form:

```markdown
<!-- wp:gallery {"columns":2,"imageCrop":true,"linkTo":"none"} -->
<figure class="wp-block-gallery has-nested-images columns-2 is-cropped"><!-- wp:image -->
<figure class="wp-block-image"><img src="./assets/tree.jpg" alt="Oak tree in a sunny meadow"/></figure>
<!-- /wp:image -->

<!-- wp:image -->
<figure class="wp-block-image"><img src="./assets/lake.jpg" alt="Mountain lake surrounded by pine trees"/></figure>
<!-- /wp:image -->
</figure>
<!-- /wp:gallery -->
```

The Gallery block accepts only nested Image blocks. Write each image as a `<!-- wp:image -->` block with a `<figure class="wp-block-image">` element and one `<img>` tag inside it. Keep the `src` path relative, such as `./assets/tree.jpg`, and write the alt text in the `alt` attribute of that image. A gallery with one image still needs the same nested structure.

Keep the gallery settings in the opening comment consistent with the classes on the `<figure>` element. With `"columns":2`, the figure has `columns-2`. With `"imageCrop":true`, the figure has `is-cropped`. When you change a value in the comment by hand, change the matching class as well, or change the setting in Gutenberg so the editor updates both parts together.

When the images have different shapes and you want each image to keep its own shape, set `"imageCrop":false` and remove `is-cropped`. The grid then shows the full images, and the rows may have uneven heights.

The `"linkTo":"none"` value in the example leaves the images unlinked. When readers should open the full image file from the grid, set `"linkTo":"media"`. Gutenberg then writes a link around each `<img>` tag to the same local image file. Keep that link target local as well, because it follows the same validation as the image path itself.

## Options

You set the images and their alt text on the nested Image blocks. You set the grid on the Gallery parent block.

| Option | In Gutenberg | In block markup | Values |
| --- | --- | --- | --- |
| Images | **Add** on the block toolbar, upload control, or media library | One nested `<!-- wp:image -->` block for each image, each with one `<img>` tag | Local image files under `docs/` only, such as `./assets/tree.jpg`. Remote URLs fail validation. |
| Alt text | **Alternative text** field for the selected nested Image block | `alt` attribute on the `<img>` tag | Text that states what that one image shows. Leave it empty only for an image that adds no information. |
| Columns | **Columns** slider under **Settings** for the Gallery block | `"columns"` in the opening comment and the matching `columns-N` class on `<figure>` | From 1 to 8. The example uses 2. On narrow screens the grid uses fewer columns so the images stay readable. |
| Crop images to fit | **Crop images to fit** toggle under **Settings** for the Gallery block | `"imageCrop"` in the opening comment and `is-cropped` on `<figure>` when it is on | On crops the images to a shared shape and gives even rows. Off keeps the shape of each image. The setting is on by default. |
| Link to | Link control for the gallery images | `"linkTo"` in the opening comment | `"none"` leaves images unlinked. `"media"` links each image to its own local image file. |
| Image order | Drag an image in the grid, or **Order by** under **Settings** | Order of the nested `<!-- wp:image -->` blocks inside `<figure>` | The order of the nested blocks is the order in the grid. |

## Limits

The Gallery block has these limits.

- Every image must be a local file under `docs/`. A remote image URL in a nested Image block fails `gutendocs check`, and a path outside `docs/` does the same.
- The Gallery block accepts only nested Image blocks. Keep text, headings, and other blocks outside `<figure class="wp-block-gallery">`. Put explanation in paragraphs outside the gallery.
- Gallery has no Markdown shortcut for the group. A Markdown image on its own becomes a single Image block, so use block markup when you need several images in one grid.
- Cropping cuts the edges of images that do not match the shared shape. When the edge of an image has detail that readers need, such as labels at the side of a screenshot, turn **Crop images to fit** off.
- A large grid slows scanning. Keep a gallery to images that readers compare or take in together, and move an image that needs its own explanation out of the grid into an Image block with a caption.
- Readers open linked images only when `linkTo` is `"media"`. With `"linkTo":"none"`, the images are not links.
