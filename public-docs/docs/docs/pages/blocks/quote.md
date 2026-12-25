---
# docs-goal: Show how to write and edit Quote blocks (core/quote) in Gutenberg and Markdown.
# docs-audience: Writers and developers
# docs-proficiency: beginner
title: Quote
order: 40
parent: blocks/index
seo:
  description: Use the Quote block (core/quote) in Gutenberg and Markdown blockquotes.
---

## What it is for

Use the Quote block (`core/quote`) for quoted text or short highlighted remarks. For structured documentation notes, warnings, and tips, use [Callout](callout.md) instead.

## Example

> Saving a page in Gutenberg updates its Markdown file on disk. Publishing to your website is a separate step.

## In Gutenberg

Insert a **Quote** block with `+`, or type `> ` at the start of an empty line. Press `Enter` inside the quote to add another paragraph.

## In Markdown

Quotes round-trip losslessly as Markdown blockquotes:

```md title="quote.md"
> Saving a page in Gutenberg updates its Markdown file on disk. Publishing to your website is a separate step.
```

## Options

- Multiple paragraphs and nested blocks inside a quote are supported.
- In Gutenberg, the optional citation field (`<cite>`) can be filled below the quoted text.

## Limits

- Adding a Gutenberg citation (`<cite>`) or custom visual style has no plain Markdown syntax, so Gutendocs saves that block with `<!-- wp:quote -->` markup to preserve it.
