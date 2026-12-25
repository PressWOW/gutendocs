---
# docs-goal: Show how to write and edit Table blocks (core/table) with column alignment in Gutenberg and Markdown.
# docs-audience: Writers and developers
# docs-proficiency: beginner
title: Table
order: 50
parent: blocks/index
seo:
  description: Use the Table block (core/table) in Gutenberg and Markdown pipe tables with optional column alignment.
---

## What it is for

Use the Table block (`core/table`) for structured reference data such as options, defaults, and command summaries. Do not use tables for page layout.

## Example

| Command | WordPress needed | Writes files |
| --- | :---: | ---: |
| `gutendocs check` | No | No |
| `gutendocs build` | Yes | Yes |

## In Gutenberg

Insert a **Table** block with `+`, choose the row and column counts, and toggle **Header section** in the Block settings sidebar so the first row is marked as table headers (`<th>`). Use the toolbar to insert or delete rows and columns and set column alignment.

## In Markdown

Tables round-trip losslessly as GitHub-style pipe tables:

```md title="table.md"
| Command | WordPress needed | Writes files |
| --- | :---: | ---: |
| `gutendocs check` | No | No |
| `gutendocs build` | Yes | Yes |
```

## Options

- Column alignment: default (`---`), left (`:---`), center (`:---:`), and right (`---:`).
- Inline formatting (bold, italic, inline code, links) inside cells. Escape literal pipe characters with `\|`.
- On narrow screens, the bundled theme scrolls wide tables horizontally inside the page container.

## Limits

- Markdown pipe tables require a header row and cannot merge cells (`colspan`/`rowspan`).
- Table captions, footer rows, or custom styles added in Gutenberg persist as `<!-- wp:table -->` block markup instead of a plain pipe table.
