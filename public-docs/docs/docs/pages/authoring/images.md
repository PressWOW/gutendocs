---
title: Images and assets
order: 10
parent: authoring/index
seo:
  description: Store images beside the page that uses them, write relative references, and let the build resize rasters and copy assets.
---

Store each image beside the Markdown file that uses it, and reference it with a relative path. Gutendocs resolves the reference against the file’s own folder, copies the image into the build output, and rewrites the URL for the finished page.

## What the build does with an image

| Input | Build behavior |
| --- | --- |
| PNG, JPG or JPEG, WebP, or AVIF | Copies the full-size original unchanged. Adds resized variants at 480, 960, and 1,440 pixels for widths smaller than the original, in the same format as the source, and emits a `srcset` that includes the original. |
| GIF or TIFF (static) | Copies the full-size original unchanged. Adds resized variants at 480, 960, and 1,440 pixels for widths smaller than the original as PNG files, and emits a `srcset` that includes the original. |
| Animated GIF, animated WebP, or APNG | Passes through unchanged. No resized variants. |
| SVG | Passes through unchanged, with no resized variants. SVG scales on its own. |

The source files under `docs/` are never modified. Resized variants are generated into the output folder only, and identical source images are deduplicated, so using the same image on five pages produces only one set of variants.

## Writing the reference

Add an image in Markdown with the alt text in square brackets and the relative path in parentheses, on its own line in the page file. Keep the image file in the same folder as the page, as this page does:

![Diagram with three boxes: page.md and photo.jpg stored side by side, gutendocs build generating 480, 960, and 1440 pixel widths, and an img tag with srcset including the original.](assets-flow.svg)

This 1,600-by-1,000-pixel PNG screenshot shows the “Images and assets” page in the WordPress Gutenberg editor:

![The WordPress Gutenberg editor showing the Images and assets page, with the Gutendocs Docs top bar, the page content in the editor canvas, and the Page settings in the right sidebar.](editor-session.png)

Rules that keep assets working:

1. Keep the image in the same folder as the page, or in a subfolder of it, and use a relative path.
2. Write alt text that describes what the image shows. It ends up in the HTML for every reader.
3. Prefer SVG for diagrams and vector schematics. Text in an SVG stays sharp at every size and remains readable in Git diffs. Screenshots are raster images, so keep them as PNG.
4. Use the largest screenshot you have. The build only shrinks images; it can’t add pixels the original doesn’t have.

:::note[Both behaviors on this page]
The flow diagram above is an SVG, so the build passes it through as-is. The editor screenshot below it is a 1,600-pixel PNG, so the build emits 480-, 960-, and 1,440-pixel variants alongside the original in `srcset`.
:::

## Uploading an image in Gutenberg

When you upload an image while editing a page in Gutenberg, Gutendocs saves the file to `./assets/<filename>` beside the page and writes a relative `./assets/...` reference into the Markdown file. Commit the new file under `assets/` together with the page change, or the next build will fail on the missing image.

## Featured and social card images

Two frontmatter fields point at an image beside the entry:

| Field | Use |
| --- | --- |
| `featuredImage` | The entry Featured Image, set with the WordPress Featured Image control or by hand. |
| `seo.image` | A dedicated social card image. It wins over `featuredImage` when both are set. |

Store the file beside the entry, or in a subfolder of it, and write the path relative to the entry file, for example `featuredImage: ./assets/install.jpg`. The frontmatter holds that relative path only. It holds no attachment ID, so the reference survives a move to another machine.

During the build, the social card for an entry uses the first image set in this order: entry `seo.image`, entry `featuredImage`, `contentTypes[folder].seo.image`, then `defaults.seo.image`. The chosen file is copied into the output like any other asset. [Configuration](../configuration/index.md) covers the config layers and the card output.

Clearing the Featured Image in Gutenberg removes `featuredImage` from the frontmatter and leaves the image file in place.

## Image references that fail the build

Use relative paths for images. These references fail `gutendocs build`:

- A relative path that does not exist on disk.
- An external URL starting with `https://` or `http://`. Download the image, store it beside the page, and reference it with a relative path.
- A hardcoded local editor URL from your editing session.

Broken asset references fail the build and name the source file and missing target, just like broken page links. Fix the path or add the file; by design, there’s no setting to silence the error.
