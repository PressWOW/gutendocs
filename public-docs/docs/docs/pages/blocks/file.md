---
# docs-goal: Document the File core block for local downloadable assets
# docs-audience: Writers and developers
# docs-proficiency: intermediate
title: File
order: 130
parent: blocks/index
seo:
  description: Use the File block (core/file) to offer a local downloadable file with an optional download button.
---

## What it is for

Use File (`core/file`) to link a local downloadable asset (such as a sample image, PDF, CSV, or archive) with an optional Download button.

## Example

<!-- wp:file {"href":"../authoring/tree.jpg"} -->
<div class="wp-block-file"><a href="../authoring/tree.jpg">tree.jpg</a><a href="../authoring/tree.jpg" class="wp-block-file__button wp-element-button" download>Download</a></div>
<!-- /wp:file -->

## In Gutenberg

Click `+`, choose **File**, and upload a local file. Edit the link label inline, toggle **Show download button** in the Block settings sidebar if needed, and click **Save**.

## As block markup in the file

For a simple text download link, use a standard Markdown link (`[Download tree.jpg](../authoring/tree.jpg)`). When you use the WordPress File block, Gutendocs stores it as balanced Gutenberg block markup (`<!-- wp:file --> ... <!-- /wp:file -->`):

```md title="file.md"
<!-- wp:file {"href":"./assets/sample.pdf"} -->
<div class="wp-block-file"><a href="./assets/sample.pdf">sample.pdf</a><a href="./assets/sample.pdf" class="wp-block-file__button wp-element-button" download>Download</a></div>
<!-- /wp:file -->
```

## Options

- `gutendocs build` copies the referenced local file into the static output and rewrites the relative `href` to the built asset path.
- Keep the `href` in the block comment and the `<a>` tags pointing to the same relative file path.

## Limits

The file must exist locally inside `docs/`. Forbidden extensions (such as `.php`, `.md`, `.pem`, `.key`) and hidden dotfiles are rejected by `gutendocs check` and `gutendocs build`.
