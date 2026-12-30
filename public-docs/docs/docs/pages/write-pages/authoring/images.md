---
# docs-goal: Store, upload, reference, and troubleshoot local images so builds pass.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: Images and assets
order: 10
seo:
  description: Store local images beside the Markdown page that uses them, upload in Gutenberg, and check what gutendocs build generates.
---

Store each image beside the Markdown file that uses it (or in a subfolder such as `./assets/`) and reference it with a relative path. `gutendocs edit` serves local images directly, and `gutendocs build` copies and resizes them into `dist/assets/`.

## Store images beside the page

Place the image in the same folder as your page (or in `./assets/` beside it):

```text title="Image beside a page"
docs/pages/
  guide.md
  assets/
    before-you-begin.png
```

Reference it on its own line with descriptive alt text and the relative path:

```md title="docs/pages/guide.md"
![Local WordPress preview showing the My Docs home page with the Before you begin callout.(./assets/before-you-begin.png)
```

## Upload an image in Gutenberg

1. Open the page in Gutenberg and insert an **Image** block.
2. Click **Upload** and choose your local image file.
3. Fill in **Alternative text** in the **Block** sidebar.
4. Click **Save** (`Ctrl+S` or `Cmd+S`).

![Gutenberg editor with an Image block selected showing before-you-begin.png in the canvas, the Replace toolbar button, and Media plus Alternative text in the Block settings sidebar.](image-upload-editor.png)

[Open full-size Image upload screenshot](image-upload-editor.png)

Uploading writes the image to `./assets/<filename>` beside the Markdown file and saves a relative `./assets/...` reference in the page. Commit that file with your Markdown change. If you replace an image with a new file of the same name, Gutenberg shows the new image without restarting `gutendocs edit`.

## What `gutendocs build` writes

Builds never modify source files under `docs/`. Identical images used on multiple pages produce one shared set of output files.

| Input | Output in build folder |
| --- | --- |
| PNG, JPG or JPEG, WebP, or AVIF | Original plus resized copies at 480, 960, and 1,440 pixels (smaller than the original) with `srcset`. |
| Static GIF or TIFF | Original plus resized PNG copies at 480, 960, and 1,440 pixels (smaller than the original) with `srcset`. |
| Animated GIF, animated WebP, APNG, or SVG | Original file only (no resized copies). |

Start from the largest source image you have. Use SVG for diagrams and PNG for screenshots.

![Diagram with three boxes: page.md and photo.jpg stored side by side, gutendocs build generating 480, 960, and 1440 pixel widths, and an img tag with srcset including the original.](assets-flow.svg)

## Featured and social card images

Set `featuredImage` (via **Featured Image** in the **Page** sidebar or frontmatter) and `seo.image` (via the **Gutendocs** panel or frontmatter) as relative paths inside `docs/`. Clearing **Featured Image** removes the frontmatter key without deleting the file. See [Page settings](../../look-it-up/page-settings.md) for the social card fallback order.

## References that fail check and build

- A relative path that does not point to a file in the project.
- An external `http://` or `https://` image URL (save the image locally under `docs/` instead).
- An absolute filesystem path, symlink outside `docs/`, or local editor session URL.

Fix the file path reported by `gutendocs check` or `gutendocs build` before publishing.
