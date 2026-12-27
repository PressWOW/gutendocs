---
# docs-goal: Show how to write and edit Table blocks (core/table) with column alignment in Gutenberg and Markdown.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: Table
order: 50
parent: blocks/index
seo:
  description: Use the Table block (core/table) in Gutenberg and Markdown pipe tables with optional column alignment.
---

## What it is for

Use **Table** (`core/table`) for structured lookup data such as options, defaults, and command summaries. Use [Columns](columns.md) instead of tables for page layout.

## Example

| Command | WordPress needed | Writes files |
| --- | :---: | ---: |
| `gutendocs check` | No | No |
| `gutendocs build` | Yes | Yes |

## In Gutenberg

Click `+` to insert **Table**, choose row and column counts, and turn on **Header section** in the **Block** sidebar so the first row renders as headers (`<th>`). Use the toolbar to add or remove rows and columns and align columns, then click **Save**.

![Gutenberg editor with a Table block selected, showing the table toolbar and the Header section toggle enabled in the Block settings sidebar.](table-editor.png)

[Open full-size Table editor screenshot](table-editor.png)

## In Markdown

```md title="table.md"
| Command | WordPress needed | Writes files |
| --- | :---: | ---: |
| `gutendocs check` | No | No |
| `gutendocs build` | Yes | Yes |
```

## Options

Pipe tables support default (`---`), left (`:---`), center (`:---:`), and right (`---:`) alignment plus inline bold, italic, code, and links (escape literal pipes as `\|`). On narrow screens, the bundled theme scrolls wide tables horizontally inside the page container.

## Limits

Markdown pipe tables require a header row and cannot merge cells (`colspan` / `rowspan`). Table captions, footer rows, or custom styles added in Gutenberg save as `<!-- wp:table -->` block markup.
