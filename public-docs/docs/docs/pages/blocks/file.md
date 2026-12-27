---
# docs-goal: Show how to offer a local downloadable document with the File block (core/file) in Gutenberg and block markup.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: File
order: 130
parent: blocks/index
seo:
  description: Use the File block (core/file) to offer a local downloadable file with an optional download button.
---

## What it is for

Use **File** (`core/file`) to offer a local downloadable document (such as a PDF, CSV, or archive) with an optional **Download** button.

## Example

<!-- wp:file {"href":"./assets/sample.pdf"} -->
<div class="wp-block-file"><a href="./assets/sample.pdf">sample.pdf</a><a href="./assets/sample.pdf" class="wp-block-file__button wp-element-button" download>Download</a></div>
<!-- /wp:file -->

## In Gutenberg

Click `+` to insert **File**, upload a local file (forbidden extensions such as `.php`, `.md`, `.pem`, `.key`, and hidden dotfiles are rejected), edit the link label inline, adjust **PDF settings** or **Show download button** in the **Block** sidebar, and click **Save**.

![Gutenberg editor with a File block selected showing sample.pdf and a blue Download button alongside PDF settings and Settings in the Block sidebar.](file-editor.png)

[Open full-size File editor screenshot](file-editor.png)

## As block markup in the file

For a plain text download link, use a normal Markdown link (`[Download sample.pdf](./assets/sample.pdf)`). The WordPress File block saves as `<!-- wp:file -->` block markup:

```md title="file.md"
<!-- wp:file {"href":"./assets/sample.pdf"} -->
<div class="wp-block-file"><a href="./assets/sample.pdf">sample.pdf</a><a href="./assets/sample.pdf" class="wp-block-file__button wp-element-button" download>Download</a></div>
<!-- /wp:file -->
```

## Options

`gutendocs build` copies the local file into `dist/assets/` and rewrites the relative `href`. Keep `href` in the block comment and the `<a>` tags pointing to the same relative path.

## Limits

The file must exist locally inside `docs/`. Executable, source, and secret file extensions (`.php`, `.md`, `.pem`, `.key`) and dotfiles fail validation.
