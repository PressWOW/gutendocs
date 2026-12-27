---
# docs-goal: Store, upload, reference, and troubleshoot local images so builds pass.
# docs-audience: Single reader
# docs-proficiency: Beginner to Gutendocs
title: Images and assets
order: 10
parent: authoring/index
seo:
  description: Store images beside the Markdown page that uses them, upload in Gutenberg, and check what gutendocs build generates.
---

Store each image in the same folder as the Markdown file that uses it, or in a subfolder of that folder, and reference it with a relative path. `gutendocs edit` serves local images directly, and `gutendocs build` copies and resizes them into the output folder.

## Store images beside the page

Download the sample [tree.jpg](tree.jpg) image (or use any image you have) and place it in the same folder as your page:

```text title="Image beside a page"
docs/pages/
  guide.md
  tree.jpg
```

Reference the image on its own line with descriptive alt text in square brackets and the relative path in parentheses:

```md title="docs/pages/guide.md"
![Oak tree with green leaves on a grassy meadow under a clear blue sky](tree.jpg)
```

![Oak tree with green leaves on a grassy meadow under a clear blue sky](tree.jpg)

If your browser saves a downloaded copy with a hash in the filename (such as `tree-1a2b3c4d5e6f.jpg`), rename it to `tree.jpg` before referencing it.

## Upload an image in Gutenberg

1. Open the page in Gutenberg and insert an **Image** block.
2. Click **Upload** and choose your image file.
3. Add **Alternative text** in the **Block** settings sidebar.
4. Click **Save**.

Uploading through Gutenberg writes the file to `./assets/<filename>` beside the Markdown file and writes a relative `./assets/...` reference in the page. Commit that file alongside the page change; if it is missing, `gutendocs check` and `gutendocs build` fail.

Replacing an image file on disk updates in Gutenberg without restarting `gutendocs edit`.

## What gutendocs build writes

The build never modifies source files under `docs/`. Identical source images used on multiple pages produce one shared set of output files.

| Input | Output in build folder |
| --- | --- |
| PNG, JPG or JPEG, WebP, or AVIF | Original file plus resized variants at 480, 960, and 1,440 pixels (for widths smaller than the original) in the same format, with `srcset`. |
| Static GIF or TIFF | Original file plus resized PNG variants at 480, 960, and 1,440 pixels (for widths smaller than the original), with `srcset`. |
| Animated GIF, animated WebP, or APNG | Original file only (no resized variants). |
| SVG | Original file only (no resized variants). |

Start from the largest source image you have. Use SVG for diagrams and PNG for screenshots.

![Diagram with three boxes: page.md and photo.jpg stored side by side, gutendocs build generating 480, 960, and 1440 pixel widths, and an img tag with srcset including the original.](assets-flow.svg)

## Featured and social card images

Set `featuredImage` (via WordPress **Featured Image** or frontmatter) and `seo.image` (via the **Gutendocs** sidebar panel or frontmatter) as relative paths to regular image files inside `docs/`. Gutendocs never stores database attachment IDs. Clearing **Featured Image** in Gutenberg removes `featuredImage` from frontmatter without deleting the file on disk.

For social card fallback order (`seo.image`, then `featuredImage`, then `defaults.seo.image`), see [Page settings](../look-it-up/page-settings.md) and [Configuration](../configuration/index.md).

## References that fail check and build

- A relative path with no matching file on disk.
- An external `http://` or `https://` image URL (save the image locally under `docs/` instead).
- An absolute filesystem path, symlink outside `docs/`, or local editor URL.

The error names the Markdown file and the failing reference. Fix the path or add the file before building.
