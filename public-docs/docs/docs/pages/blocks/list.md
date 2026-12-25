---
# docs-goal: Show how to write and edit ordered and unordered List blocks (core/list) in Gutenberg and Markdown.
# docs-audience: Writers and developers
# docs-proficiency: beginner
title: List
order: 30
parent: blocks/index
seo:
  description: Use unordered and ordered List blocks (core/list) in Gutenberg and plain Markdown, including nested items and custom start numbers.
---

## What it is for

Use the List block (`core/list`) for unordered bullet points or ordered numbered items. For styled step-by-step procedures, see [Steps](steps.md).

## Example

- Edit pages visually in Gutenberg.
- Edit Markdown files directly:
  - Keep changes small for clean Git diffs.
  - Run `gutendocs check` before building.

1. Run `gutendocs check`.
2. Run `gutendocs build`.

## In Gutenberg

Insert a **List** block with `+`, or start a line with `- ` for bullets or `1. ` for numbers. Use the toolbar to switch between unordered and ordered lists or to indent and outdent nested items.

## In Markdown

Lists round-trip losslessly as standard Markdown lists:

```md title="list.md"
- Edit pages visually in Gutenberg.
- Edit Markdown files directly:
  - Keep changes small for clean Git diffs.
  - Run `gutendocs check` before building.

1. Run `gutendocs check`.
2. Run `gutendocs build`.
```

## Options

- Unordered lists (`-`) and ordered lists (`1.`).
- Custom starting numbers on ordered lists (for example starting at `3.`).
- Nested sub-lists and inline formatting inside list items.

## Limits

- Custom styling attributes set on a List block in Gutenberg (such as colors or typography overrides) persist as `<!-- wp:list ... -->` block markup instead of plain Markdown.
