---
# docs-prior-knowledge: Knows how to insert blocks in Gutenberg or edit a Markdown file in a Gutendocs project.
# docs-task: Offer a local file download with a download button.
# docs-goal: Offer a local file download with a download button.
# docs-scope: Fixed 6-section template with live example and current editor screenshot. core/file block markup, aligned href values, forbidden extensions (.php, .md, .pem, .key) and dotfiles.
# docs-out-of-scope: Installing Gutendocs, general Gutenberg basics, or unrelated blocks.
title: File
order: 70
seo:
  description: Offer a local file download with the File block (core/file). Keep the href values aligned in Gutenberg block markup and avoid forbidden extensions and dotfiles.
---

## What it does

The File block (`core/file`) offers a local file as a download. Readers see a link with the file name and a **Download** button, and they select either one to save the file.

Use the block for a PDF checklist, a printable form, a data file, or another file that readers need as a file, not as page content. For text that readers should read on the page, write the text on the page and link to it instead.

Gutendocs stores the block as Gutenberg block markup in the Markdown file. The file itself stays a separate local file next to the page, and Gutendocs copies it to the built site so the download works in the static output.

## Example

The following block offers the sample PDF on this page. Select **Download** to save it:

<!-- wp:file {"href":"./assets/sample.pdf"} -->
<div class="wp-block-file"><a href="./assets/sample.pdf">sample.pdf</a><a href="./assets/sample.pdf" class="wp-block-file__button wp-element-button" download>Download</a></div>
<!-- /wp:file -->

In Gutenberg, the selected block shows the `sample.pdf` link and the blue **Download** button. The block toolbar shows **Replace** and **Copy URL**, and the **Block** settings sidebar shows **PDF settings** with **Show inline embed** and a **Settings** section with **LINK TO**:

![Gutenberg editor with a File block selected. The page shows the sample.pdf link and a blue Download button, the block toolbar shows Replace and Copy URL, the Block settings sidebar shows File with PDF settings and Show inline embed turned off and a Settings section with LINK TO, and the breadcrumb at the bottom reads Page and File.](./assets/file-editor.png)

## In Gutenberg

Follow these steps to offer a file for download in Gutenberg:

1. Place the cursor where the download belongs.
2. Open the block inserter, search for **File**, and select it.
3. Upload a file, or select a file that is already in the project. Gutendocs stores the uploaded file next to the page and writes a relative path into the block.
4. When the file name alone does not tell readers what they get, edit the file name link text.
5. When you need to offer a different file, in the block toolbar, select **Replace**.
6. Select **Save** to write the block back to the Markdown file.

Select the block to see its settings in the **Block** settings sidebar. For a PDF, **PDF settings** contains **Show inline embed**, which shows a preview of the PDF in the page when it is on. The **Settings** section contains **LINK TO**, which controls where the file name link points. Leave the download button in place for a download. It gives readers a clear action, and it still works when a reader does not recognize the file name as a link.

## In block markup

The File block has no Markdown or directive form, so write the original Gutenberg block markup in the Markdown file. The following markup creates the download from the Example section:

```markdown
<!-- wp:file {"href":"./assets/sample.pdf"} -->
<div class="wp-block-file"><a href="./assets/sample.pdf">sample.pdf</a><a href="./assets/sample.pdf" class="wp-block-file__button wp-element-button" download>Download</a></div>
<!-- /wp:file -->
```

Keep the path in three places, and keep all three values the same. The `href` value in the block comment, the `href` on the file name link, and the `href` on the **Download** button must all point to the same local file, such as `./assets/sample.pdf`. The path is relative to the Markdown file, so moving the page means moving the file or updating all three values.

Start the path with `./` and point it at a file next to the page. Edit the link text between the `<a>` tags to name the download for readers, and keep the `download` attribute on the button link so the browser saves the file instead of opening it. When you set options in Gutenberg, the editor writes them into the block comment, for example a file name or a setting that hides the download button. Change file paths and link text directly in the markup, and change the other options in Gutenberg so the comment and the HTML stay in sync.

## Options

You choose the file, the link text, and whether readers see a button and a preview:

| Option | In block markup | In Gutenberg | Values |
| --- | --- | --- | --- |
| File | `href` in the block comment and on both `<a>` elements | Upload, or **Replace** in the block toolbar | A relative path that starts with `./`, such as `./assets/sample.pdf` |
| Link text | Text inside the first `<a>` element | File name link in the block | Short text that names the file, such as a document title with its format |
| Download button | Second `<a>` element with the `wp-block-file__button` class and the `download` attribute | Download button next to the link | Present in the example. Gutenberg can hide it, and the file name link is then the only download |
| PDF preview | Setting in the block comment for PDF files | **Show inline embed** under **PDF settings** | Off in the screenshot. On shows an embedded preview of a PDF in the page |
| Link target | Setting in the block comment and the link `href` values | **LINK TO** under **Settings** | Controls where the file name link points. Keep it on the local file for a download |

Write link text that tells readers what they get and in which format, such as "Sample checklist (PDF)". A bare file name helps readers who know the file, but a descriptive title helps everyone else decide whether to download it.

## Limits

The File block has the following limits:

- The file must be a local file inside `docs/`, and every `href` path must be a relative path to it. A remote `http://` or `https://` file URL fails `gutendocs check`, and a path to a missing file fails validation too.
- Gutendocs rejects files with the extensions `.php`, `.md`, `.pem`, and `.key`, and it rejects dotfiles and files inside dot folders. Rename or convert such a file before you offer it, and never offer a private key or a source Markdown file as a download.
- The three `href` values must match. If the block comment and the links do not match, Gutenberg and the published page can point to different files, so update all three values together.
- The block has no Markdown or directive shortcut. Plain Markdown cannot express the download button, so the block always uses Gutenberg block markup in the Markdown file.
- The download depends on the file staying next to the page. When you move or rename the file, update the paths in the block, or `gutendocs check` reports the missing file.
