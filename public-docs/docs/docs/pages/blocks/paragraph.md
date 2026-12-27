---
# docs-goal: Show how to write and edit Paragraph blocks (core/paragraph) in Gutenberg and Markdown.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: Paragraph
order: 10
parent: blocks/index
seo:
  description: Use the Paragraph block (core/paragraph) in Gutenberg and plain Markdown with inline bold, italic, code, and links.
---

## What it is for

Use **Paragraph** (`core/paragraph`) for body text, inline formatting, inline code, and links.

## Example

Gutendocs updates the **Markdown file** when you click **Save**. Run `gutendocs check` to verify links such as [Content blocks](index.md).

## In Gutenberg

Type directly in the canvas or press `Enter` after any block to start a new **Paragraph**. Select text to use **Bold**, **Italic**, **Link**, or **Inline code** in the block toolbar, then click **Save**.

![Gutenberg editor with a Paragraph block selected, showing inline bold, italic, code, and link formatting alongside the floating formatting toolbar.](paragraph-editor.png)

[Open full-size Paragraph editor screenshot](paragraph-editor.png)

## In Markdown

Paragraphs save as plain Markdown separated by a blank line:

```md title="paragraph.md"
Gutendocs updates the **Markdown file** when you click **Save**. Run `gutendocs check` to verify links such as [Content blocks](index.md).
```

## Options

Plain Markdown keeps `**bold**`, `*italic*`, `` `inline code` ``, `[links](target.md)`, inline images, and hard line breaks (`  ` at line end). Custom Gutenberg typography or color settings save as `<!-- wp:paragraph ... -->` block markup so those styles are kept.

## Limits

A paragraph containing only a single image converts to an [Image](image.md) block on save. To place an inline [Version badge](since.md) inside a paragraph without splitting it, wrap the paragraph in `<!-- wp:paragraph -->` comments.
