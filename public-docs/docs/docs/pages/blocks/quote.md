---
# docs-goal: Show how to write and edit Quote blocks (core/quote) in Gutenberg and Markdown.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: Quote
order: 40
parent: blocks/index
seo:
  description: Use the Quote block (core/quote) in Gutenberg and Markdown blockquotes.
---

## What it is for

Use **Quote** (`core/quote`) for quoted text or highlighted remarks. For structured notes, tips, and warnings, use [Callout](callout.md) instead.

## Example

> Saving a page in Gutenberg updates its Markdown file on disk. Publishing to your website is a separate step.

## In Gutenberg

Click `+` to insert **Quote** (or type `> ` on an empty line). Press `Enter` inside the quote for another paragraph, or fill in the optional **Add citation** field below the quote text (adding a citation saves the block as `<!-- wp:quote -->` markup instead of plain `>`).

![Gutenberg editor with a Quote block selected, showing the quoted paragraph and citation field in context.](quote-editor.png)

[Open full-size Quote editor screenshot](quote-editor.png)

## In Markdown

```md title="quote.md"
> Saving a page in Gutenberg updates its Markdown file on disk. Publishing to your website is a separate step.
```

## Options

Plain Markdown blockquotes support multiple paragraphs and nested blocks.

## Limits

Adding a Gutenberg citation (`<cite>`) or custom visual style saves the block as `<!-- wp:quote -->` block markup so the citation or styling is preserved.
