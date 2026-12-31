---
# docs-prior-knowledge: Knows how to edit a page in Gutenberg or Markdown.
# docs-task: Add local images, audio, video, and downloadable files that validate and build cleanly.
# docs-goal: Store media next to Markdown files under docs/, upload media or reuse referenced local assets through the WordPress Media Library in Gutenberg, link media from Markdown, understand how Gutendocs generates responsive images on build, and write accessible alt text and captions.
# docs-scope: Local-media placement rule (no remote media URLs), uploading in Gutenberg with screenshots, using WordPress Media Library and Gutenberg's Media Library picker (referenced assets, page assignment, shared/config-only assets, automatic sync, session uploads, delete protection, clean saves), adding images, audio, video, and files in Markdown, responsive image generation (srcset), featured images, and practical accessibility basics.
# docs-out-of-scope: Block attribute tables for Image, Gallery, Audio, Video, Cover, or File (link to Reference > Blocks).
title: Images and media
order: 30
seo:
  description: Add local images, audio, video, and downloadable files to a Gutendocs page, upload media in Gutenberg, let the build generate responsive images, and write alt text and captions that help every reader.
---

Add images, audio, video, and downloadable files to a page so that they validate, build, and stay portable with your project. Gutendocs keeps media as local files inside your project, so the published site does not depend on another host for its media.

## Before you start

You need a Gutendocs project and a page that you can edit in Gutenberg or in Markdown. If you have not created a project yet, complete [Getting started](../getting-started/index.md) first.

Put each media file next to the content that uses it. The usual pattern is an `assets/` folder beside the Markdown file:

```text
docs/pages/guides/
├── images-and-media.md
└── assets/
    ├── editor.png
    ├── walkthrough.mp3
    ├── demo.mp4
    └── sample.pdf
```

Reference the file with a relative path from the Markdown file, such as `./assets/editor.png`. Gutendocs accepts only local media inside `docs/`. A remote media URL, such as an image hosted on another site, fails validation, and so does a path that points outside `docs/`. Ordinary links to other websites stay fine. The rule covers the media file itself, not pages that you link to.

Keep file names lowercase and free of spaces, and do not use a hidden dotfile as media. Gutendocs rejects downloadable files and other assets that could leak source or secrets, including `.php`, `.md`, `.pem`, and `.key` files. If you move a page to another folder, move its media with it and update the relative paths.

## Upload media in Gutenberg

Uploading in Gutenberg copies the file into your project for you. You do not need to place the file in a folder first.

1. Run `gutendocs edit`.
2. Open the page that uses the media.
3. Insert the block that matches the file: **Image**, **Audio**, **Video**, or **File**.
4. On the new block, select **Upload** and choose the file, or drag the file onto the block.
5. Wait for the upload to finish. Gutendocs stores the file in an `assets/` folder beside the page you are editing.
6. Enter the alt text, caption, or download label that the block asks for.
7. In the upper right, select **Save**. The saved Markdown file references the uploaded file with a relative path.

If that `assets/` folder already contains a file with the same name, Gutendocs keeps both files and gives the new one a numbered name. To reuse a file that another page or `gutendocs.json` already references, select it from **Media Library** instead of uploading a duplicate copy. See [Use the WordPress Media Library](#use-the-wordpress-media-library) for which files appear there. If you placed an unreferenced file under `docs/`, link it by its relative path in Markdown first. If the file is outside `docs/`, move or copy it next to the page under `docs/`, or upload it in Gutenberg.

![Gutenberg editor with an Image block selected showing an oak tree in a sunny meadow. The Block tab shows tree.jpg under Media and Oak tree in a sunny meadow under Alternative Text, with the Mark as decorative checkbox below. Replace is on the block toolbar and Save is in the upper right.](./assets/image-upload-editor.png)

The screenshot shows the **Block** tab for a selected **Image** block with an oak tree in a sunny meadow. Under **Media**, `tree.jpg` is the stored file name. Under **Alternative Text**, "Oak tree in a sunny meadow" is the description that screen readers read aloud. Leave **Mark as decorative** clear for a meaningful image. When you want a different file for the same block, on the floating toolbar, select **Replace**.

## Use the WordPress Media Library

While you edit with `gutendocs edit`, Gutendocs mirrors the local files that your content already references in the WordPress Media Library. You can browse those files in **Media** > **Library**, or select them from the **Media Library** picker while you edit a block in Gutenberg. The library shows the existing local file, so reusing a file does not create a duplicate copy in your project.

### What appears in the library

The library includes every valid local asset that your project references in one of these places:

- Media in page or post content, including images, SVG files, audio, video, and downloadable files such as PDF files. References in galleries, covers, and media-and-text blocks count, as do `featuredImage` and `seo.image` on a page.
- The `logo` and `defaults.seo.image` values in `gutendocs.json`.

Each referenced file appears once, with a working preview or link. A file under `docs/` that nothing references does not appear. Add a reference in Markdown or in `gutendocs.json` first, and Gutendocs adds the file to the library the next time it syncs.

### Reuse a file from the library

You can insert a file that another page already uses, or that the current page already references, without uploading it again:

1. Insert or select the block that matches the file, such as **Image**, **Audio**, **Video**, or **File**.
2. In the block, select **Media Library** and choose the file.
3. Add the alt text, caption, or label that the block asks for.
4. In the upper right, select **Save**.

Gutendocs saves a clean relative path for the file, so the saved page passes validation and builds like a page that linked the file in Markdown. A plain image saves as plain Markdown. An image with a caption, a display size, alignment, or a link, and other media blocks such as audio, video, or a downloadable file, save as Gutenberg block markup. In both cases the media path stays relative and local.

### Which page a file belongs to

WordPress assigns each library item to one page, and Gutendocs picks that page from your references:

- A file that only one page references shows that page under **Uploaded to** in **Media** > **Library**. While you edit that page, the same file also appears under **Uploaded to this page** in the **Media Library** picker.
- A file that several pages reference still appears once. Gutendocs assigns it to one primary page: a page that uses the file as its `featuredImage` comes first, then a page in the same folder as the file, then the first page that references it. You can still select the file while you edit any page.
- A file that only `gutendocs.json` references, through `logo` or `defaults.seo.image`, appears unattached. If a page also references that file, Gutendocs assigns it to that page instead.

### How the library stays current

Your Markdown files and `gutendocs.json` stay the source of truth, and the library follows them:

- When you add, move, or remove a reference in Markdown or in `gutendocs.json`, or reassign a file to another page, Gutendocs updates the library to match. Gutendocs removes an item that nothing references any more from the library.
- A file that you upload in WordPress during an edit session stays in the library for that session, so you can insert it and save the page. Once the saved page references the file, Gutendocs assigns the file to that page.
- You cannot permanently delete a referenced file in **Media** > **Library**. WordPress blocks the delete and shows an error, and the local file and its references stay unchanged. To remove the file from the library, remove its references from your Markdown files or from `gutendocs.json` instead.

## Add media in Markdown

In Markdown, an image uses the standard image syntax. Put the alt text between the square brackets and the relative path between the parentheses:

```markdown
![Editor with an Image block selected and the Alternative Text field visible](./assets/image-upload-editor.png)
```

That single line becomes an Image block in Gutenberg. If you add a caption, change the display size, or change the alignment, Gutenberg converts the line to block markup when you save. Make those changes in Gutenberg instead of writing the markup yourself.

Audio, video, downloadable files, and galleries have no plain Markdown syntax in Gutendocs. Write their Gutenberg block markup directly in the Markdown file and keep every media path relative and local. The following example embeds a local audio clip with a player:

```markdown
<!-- wp:audio -->
<figure class="wp-block-audio"><audio controls src="./assets/walkthrough.mp3"></audio></figure>
<!-- /wp:audio -->
```

For video, a download, a gallery, or a cover image, follow the same pattern with the block for that job. See [Blocks](../reference/blocks/index.md) for the exact markup and every option for the Image, Gallery, Audio, Video, Cover, and File blocks.

## Responsive images

You do not create resized copies yourself. During `gutendocs build`, Gutendocs copies the original image into `dist/` and, for a raster image such as JPEG, PNG, WebP, or AVIF, adds resized variants at 480, 960, and 1440 pixels wide when those widths are smaller than the original. The exported HTML lists each file in a `srcset` attribute, adds a matching `sizes` value, and sets the image width and height so the page layout stays stable while the image loads. The browser then picks the smallest file that fits the space on screen.

![Diagram with three boxes in a row. A Markdown file references a local image, the build copies the original and adds resized variants, and the static HTML carries a srcset that lists each width.](./assets/assets-flow.svg)

Two kinds of image pass through the build unchanged. SVG files stay as SVG, so they stay sharp at any size, and animated images keep their animation. Gutendocs adds no larger variants for a small image, because it never enlarges an image past its original width. Upload or store the best quality original that you have. The build creates the smaller copies.

## Set a featured image

A featured image is the preview image for the page wherever your theme shows a preview, separate from any image inside the body text. Set it in the frontmatter with a path that is relative to the Markdown file:

```markdown
---
title: Images and media
featuredImage: ./assets/editor.png
---
```

Use a local image inside `docs/`, just as you do for an image in the body. In Gutenberg, you set the same value through the featured image control for the page, and saving writes it back to the frontmatter. Gutendocs also uses a page image for social sharing when you set `seo.image`, which follows the same local path rule. See [SEO, sitemaps, and feeds](./seo-sitemaps-and-feeds.md) for how sharing images fit into your site metadata.

## Make media accessible

Good alt text and captions help readers who cannot see an image, hear a clip, or watch a video. They also help anyone who scans the page quickly.

- Write alt text that states what the image shows and why it matters on this page. Keep it to the information a reader needs and skip phrases such as "image of".
- Leave the alt text empty for a purely decorative image, so screen readers skip it instead of reading a file name aloud.
- Add a caption when readers need context that belongs with the image itself, such as what to notice in a screenshot. A caption does not replace alt text: readers see the caption on the page, and screen readers read the alt text aloud.
- Give audio and video a transcript or a short written summary of the spoken content next to the player, so the information does not exist only as sound or moving pictures.
- Keep your heading order in sequence. Start body headings at `##` when the frontmatter sets the page title, and do not skip a level to make text look bigger.
- Write link and download labels that name the destination or the file, such as "Download the sample PDF", instead of a vague label that could point anywhere.

## Check your work

Run the validator from your project root after you add or move media:

```bash
gutendocs check
```

Fix any error that names a missing or unsafe asset by checking the relative path, confirming that the file is inside `docs/`, and removing remote media URLs. Then run `gutendocs build` and open a built page to confirm that each image, player, and download works in the static output.

## Next steps

Continue with one of these guides:

- Look up exact options for one media block in [Blocks](../reference/blocks/index.md).
- Edit the same page visually with [Edit in Gutenberg](./edit-in-gutenberg.md).
- Publish the finished site with [Build and host](./build-and-host.md).
