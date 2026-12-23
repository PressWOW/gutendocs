---
title: Images and assets
order: 10
parent: authoring/index
---

Store each image beside the Markdown file that uses it, and reference it with a relative path. Gutendocs resolves the reference against the file's own folder, copies the image into the build output, and rewrites the address for the finished page.

## What the build does with an image

| Input | Build behavior |
| --- | --- |
| PNG or JPG | Copies the full-size original unchanged. Adds resized variants at 480, 960, and 1440 pixels wide for widths below the original, and emits a `srcset` that includes the original. |
| SVG | Passes through unchanged, with no resized variants. SVG scales on its own. |
| Animated image | Passes through unchanged, so the animation survives. |

The source files under `docs/` are never modified. Variants are generated into the output folder only, and identical source images are deduplicated, so using the same diagram on five pages costs one set of variants.

## Writing the reference

Write an image as Markdown with the alt text in brackets and the relative path in parentheses, on its own line in the page file. Keep the image file in the same folder as the page, as this page does:

![Diagram with three boxes: page.md and photo.jpg stored side by side, gutendocs build generating 480, 960, and 1440 pixel widths, and an img tag with srcset including the original.](assets-flow.svg)

Raster screenshots sit beside their page the same way. This one shows the local editor session for a documentation project:

![Screenshot-style raster image of a Gutendocs editor session, stored beside this file as a PNG so the build generates its resized variants.](editor-session.png)

Rules that keep assets working:

1. Keep the image in the same folder as the page, or in a subfolder of it, and link relatively.
2. Write alt text that describes what the image shows. It ends up in the HTML for every reader.
3. Prefer SVG for diagrams and screenshots that are mostly text and shapes. Text in an SVG stays sharp at every size and survives in Git diffs as readable markup.
4. Use the largest screenshot you have. The build only shrinks images; it cannot invent pixels the original does not have.

:::note[Both paths live on this page]
The flow diagram above is an SVG, so the build passes it through as-is. The editor screenshot below it is a 1600-pixel PNG, so the same build emits 480, 960, and 1440 pixel variants alongside the untouched original in `srcset`.
:::

Broken asset references fail the build with the source file and the missing target named, the same as broken page links. Fix the path or add the file; there is no setting that silences it, by design.

Back to [Authoring](index.md).
