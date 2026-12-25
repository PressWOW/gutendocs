---
# docs-goal: Store and reference images so builds pass
# docs-audience: Writers and developers
# docs-proficiency: beginner
title: Images and assets
order: 10
parent: authoring/index
seo:
  description: Store images beside the page that uses them, write relative references, and let the build resize rasters and copy assets.
---

## Image file locations

Store each image in the same folder as the Markdown file that uses it, or in a subfolder of that folder. Write the reference with a relative path from the page file to the image file. Gutendocs reads the reference from the folder of the Markdown file, copies the image to the build output, and writes the final image address in the built page.

Save `tree.jpg` in the same folder as the page.

```text title="files beside a page"
docs/pages/
  guide.md
  tree.jpg
```

## Add an image to a page

Write the alt text in square brackets and the relative path in parentheses. Put the image on its own line. The alt text is in the built page, so write alt text that states what the image shows.

```md title="docs/pages/guide.md"
![Oak tree with green leaves on a grassy meadow under a clear blue sky](tree.jpg)
```

![Oak tree with green leaves on a grassy meadow under a clear blue sky](tree.jpg)

[Download tree.jpg](tree.jpg)

Save the downloaded file as `tree.jpg` in the same folder as your page. Rename the file if your browser saves it with a hash in the name, such as `tree-1a2b3c4d5e6f.jpg`.

## Upload an image in Gutenberg

1. Open the page in Gutenberg and click `+` where you want the image.
2. Insert an **Image** block.
3. Select **Upload** and choose `tree.jpg`.
4. Add alt text in the Block settings sidebar on the right.
5. Click **Save**.

When you upload an image in Gutenberg, Gutendocs writes the file to `./assets/<filename>` beside the page. It writes a relative `./assets/...` reference in the Markdown file.

Keep the new file under `assets/` with the page change. If the image file is missing, the next build stops with an error.

## What the build writes

The build does not change files under `docs/`. It writes copies to the output folder. If five pages use the same image file, the build writes one set of copies.

| Input | Output |
| --- | --- |
| PNG, JPG or JPEG, WebP, or AVIF | The original file and resized copies at 480, 960, and 1,440 pixels, for widths smaller than the original. The copies use the format of the source file. The built page has a `srcset` with the original and the copies. |
| GIF or TIFF (static) | The original file and resized copies at 480, 960, and 1,440 pixels, for widths smaller than the original. The copies are PNG files. The built page has a `srcset` with the original and the copies. |
| Animated GIF, animated WebP, or APNG | The original file. No resized copies. |
| SVG | The original file. No resized copies. |

Use the largest image file you have. The build writes smaller copies and does not add detail to the original.

Use SVG for diagrams. Use PNG for screenshots.

The diagram below shows a page file and an image file in one folder, and the resized copies in the output folder.

![Diagram with three boxes: page.md and photo.jpg stored side by side, gutendocs build generating 480, 960, and 1440 pixel widths, and an img tag with srcset including the original.](assets-flow.svg)

## Featured and social card images

Two frontmatter fields point to an image for a page or post:

| Field | Use |
| --- | --- |
| `featuredImage` | Featured Image. You can set the field with the WordPress Featured Image control or in the frontmatter. |
| `seo.image` | Social card image. If both fields are set, the build uses `seo.image`. |

Write the path relative to the page or post file:

```yaml title="frontmatter"
featuredImage: ./assets/install.jpg
```

The frontmatter has the relative path. It has no attachment ID.

The build selects the first image in this order: entry `seo.image`, entry `featuredImage`, `contentTypes[folder].seo.image`, then `defaults.seo.image`. It copies the selected file to the output. [Configuration](../configuration/index.md) describes the settings.

If you clear the Featured Image in Gutenberg, Gutendocs removes `featuredImage` from the frontmatter. The image file stays in its folder.

## Image references that fail the build

Use a relative path for each image. These references stop the build with an error:

- A relative path that has no file on disk.
- An address that starts with `https://` or `http://`. Save the image beside the page and write a relative path.
- A local editor address from an editing session.

The error names the Markdown file and the missing or invalid reference. Fix the path or add the file. No setting turns this error off.
