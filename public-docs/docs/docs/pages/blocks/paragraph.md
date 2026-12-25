---
# docs-goal: Show how to write and edit Paragraph blocks (core/paragraph) in Gutenberg and Markdown.
# docs-audience: Writers and developers
# docs-proficiency: beginner
title: Paragraph
order: 10
parent: blocks/index
seo:
  description: Use the Paragraph block (core/paragraph) in Gutenberg and plain Markdown with inline bold, italic, code, and links.
---

## What it is for

Use the Paragraph block (`core/paragraph`) for standard body text, inline formatting, inline code, and links.

## Example

Gutendocs updates the **Markdown file** when you click **Save**. Run `gutendocs check` to verify links such as [Content blocks](index.md).

## In Gutenberg

Type directly in the editor canvas or press `Enter` after any block to start a new Paragraph block. Use the toolbar for **Bold**, *Italic*, `Inline code`, and links.

## In Markdown

Paragraphs round-trip losslessly as plain Markdown separated by a blank line:

```md title="paragraph.md"
Gutendocs updates the **Markdown file** when you click **Save**. Run `gutendocs check` to verify links such as [Content blocks](index.md).
```

## Options

- Inline formatting preserved in plain Markdown: `**bold**`, `*italic*`, `` `inline code` ``, `[links](target.md)`, inline images, and hard line breaks (`  ` at line end).
- Styling attributes set in Gutenberg (such as custom font size or color) have no plain Markdown equivalent, so Gutenberg saves that paragraph with `<!-- wp:paragraph ... -->` block markup instead.

## Limits

- A paragraph containing only a single image converts to a standalone [Image](image.md) block.
- Inline block components such as an inline [Version badge](since.md) require explicit `<!-- wp:paragraph -->` block comments so the badge does not split the paragraph.
