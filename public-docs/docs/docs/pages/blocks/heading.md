---
# docs-goal: Show how to write and edit Heading blocks (core/heading) and keep page heading order valid.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: Heading
order: 20
parent: blocks/index
seo:
  description: Use the Heading block (core/heading) in Gutenberg and Markdown, starting at level 2 for page structure and anchor links.
---

## What it is for

Use **Heading** (`core/heading`) to divide a page into sections. Levels H2 through H4 populate the on-page table of contents and receive `#heading-id` anchor links.

## Example

The section headings on this page (**What it is for**, **Example**, **In Gutenberg**, **In Markdown**, **Options**, and **Limits**) are all `##` (H2) Heading blocks. Each one appears in the **On this page** sidebar and links to its `#heading-id` anchor.

## In Gutenberg

Click `+` to insert **Heading** (or type `## ` at the start of an empty line), pick **H2** through **H6** in the block toolbar, and click **Save**.

![Gutenberg editor with an H2 Heading block selected, showing the heading-level selector in the floating block toolbar.](heading-editor.png)

[Open full-size Heading editor screenshot](heading-editor.png)

## In Markdown

Write body headings starting at `##` (H2). Do not use `#` (H1) in the body when frontmatter sets `title`, because the theme renders the page title as the single `<h1>`:

```md title="heading.md"
## Main section

### Subsection
```

## Options

Levels `##` (H2) through `######` (H6) support inline bold, italic, code, and links. Duplicate headings on the same page automatically receive `-2`, `-3`, and so on for their `#heading-id` anchors.

## Limits

Custom Gutenberg heading attributes (such as text alignment or color) save as `<!-- wp:heading ... -->` block markup so those settings are kept. Keep heading levels sequential without skipping levels; see [Accessible pages](../authoring/accessible-pages.md#keep-headings-in-order).
