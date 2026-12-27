---
# docs-goal: Show how to write and edit Heading blocks (core/heading) and keep page heading order valid.
# docs-audience: Single reader
# docs-proficiency: beginner
title: Heading
order: 20
parent: blocks/index
seo:
  description: Use the Heading block (core/heading) in Gutenberg and Markdown, starting at level 2 for page structure and anchor links.
---

## What it is for

Use the Heading block (`core/heading`) to break a page into sections. Headings at levels H2, H3, and H4 appear in the on-page table of contents. Headings get linkable `#heading-id` anchors.

## Example

### Section heading example

Body sections start at level 2 (`##`) and nest subsections at level 3 (`###`) or deeper.

## In Gutenberg

Insert a **Heading** block with `+` or type `## ` followed by a space at the start of an empty line. Choose the heading level (**H2** through **H6**) in the block toolbar.

## In Markdown

Write headings as Markdown headings with `#` marks:

```md title="heading.md"
## Main section

### Subsection
```

## Options

- Levels `##` (H2) through `######` (H6) are supported.
- Inline bold, italic, code, and links work inside headings.
- Duplicate heading text on the same page automatically receives numbered anchor IDs (`-2`, `-3`, and so on).

## Limits

- Do not use `#` (H1) in the page body when `title` is set in frontmatter. The theme renders the page's effective title as the single `<h1>`. See [Accessible pages](../authoring/accessible-pages.md#keep-headings-in-order).
- Custom Gutenberg heading attributes (such as text alignment or color) fall back to `<!-- wp:heading ... -->` block markup when saved.
