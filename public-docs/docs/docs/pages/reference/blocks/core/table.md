---
# docs-prior-knowledge: Knows how to insert blocks in Gutenberg or edit a Markdown file in a Gutendocs project.
# docs-task: Present structured reference data in rows and columns.
# docs-goal: Present structured reference data in rows and columns.
# docs-scope: Fixed 6-section template with live example and current editor screenshot. Markdown pipe tables, header/footer toggles in Gutenberg, no merged cells limit.
# docs-out-of-scope: Installing Gutendocs, general Gutenberg basics, or unrelated blocks.
title: Table
order: 180
seo:
  description: Present structured data in rows and columns with the Table block (core/table). Write Markdown pipe tables, align columns, escape literal pipes, and use block markup for footers, captions, and styles.
---

## What it does

The Table block (`core/table`) presents structured data in rows and columns. Each row holds one record, and each column holds the same kind of value for every record.

When readers need to look up a value by row and column, such as a command beside its result, use a Table block. For a sequence of steps, use a [List](./list.md). For body text, use a [Paragraph](./paragraph.md).

## Example

The following table renders live on this page:

| Command | WordPress needed | Writes files |
| :--- | :---: | ---: |
| `gutendocs check` | No | No |
| `gutendocs build` | Yes | Yes |

The editor screenshot shows the same table selected in Gutenberg. The first column aligns left, the middle column aligns center, and the last column aligns right. In the **Block** settings sidebar, **Fixed width table cells** and **Header section** are on, and **Footer section** is off. The breadcrumb at the bottom shows **Page** and **Table**.

![Gutenberg editor with a Table block selected. The table lists gutendocs check and gutendocs build with WordPress needed and Writes files columns, the Block settings sidebar shows Fixed width table cells and Header section on and Footer section off, and the breadcrumb at the bottom reads Page and Table.](./assets/table-editor.png)

## In Gutenberg

Insert a Table block and fill in the cells:

1. Select **+** and insert the **Table** block.
2. Enter the column count and row count, then select **Create Table**.
3. Enter the header text in the first row and the record text in the rows under it.
4. Optional: To align a column, select a cell in that column, and in the block toolbar, select the column alignment control and select left, center, or right.
5. Select **Save**.

A plain table saves back to your Markdown file as a Markdown pipe table, as [In Markdown](#in-markdown) describes. A table with a footer, a caption, a non-default style, or custom colors saves as Gutenberg block markup instead, as [Options](#options) describes.

## In Markdown

Write a header row, a delimiter row, and one row for each record. Start and end each row with `|`:

```markdown
| Command | WordPress needed | Writes files |
| :--- | :---: | ---: |
| `gutendocs check` | No | No |
| `gutendocs build` | Yes | Yes |
```

The first row is the header row. The delimiter row sets the alignment for each column:

- `---` leaves the column at the default alignment.
- `:---` aligns the column left.
- `:---:` aligns the column center.
- `---:` aligns the column right.

Cell text accepts inline bold, italic, code, links, `:tooltip[...]`, and `:comment[...]marked text:comment[]`, as the [Paragraph](./paragraph.md) page describes.

Escape a literal pipe inside a cell as `\|`, because an unescaped `|` ends the cell:

```markdown
| Term | Meaning |
| --- | --- |
| `a \| b` | Either `a` or `b` |
```

Use the same escape inside a tooltip or comment in a cell. Write `:tooltip[a \| b]` for a tooltip whose text contains a pipe, and write `\|` for a pipe in the note of a `:comment[a \| b]` marker.

Markdown pipe tables have no footer row, caption, style, or color syntax. When a table needs one of those settings, write Gutenberg block markup instead. The following markup creates a table with a footer row. Replace the header, record, and footer text with your own:

```markdown
<!-- wp:table {"hasFooterSection":true} -->
<figure class="wp-block-table"><table class="has-fixed-layout"><thead><tr><th>Command</th><th>Count</th></tr></thead><tbody><tr><td>gutendocs check</td><td>1</td></tr></tbody><tfoot><tr><td>Total</td><td>1</td></tr></tfoot></table></figure>
<!-- /wp:table -->
```

Keep the header cells in `<thead>`, the record cells in `<tbody>`, and the footer cells in `<tfoot>`. When you change a footer by hand, change only the cell text, or change it in Gutenberg so the editor updates the block for you.

## Options

You set the cell text and the column alignment in both editors. The header, footer, and fixed-width settings work in both forms only at their default values.

| Option | In Gutenberg | In Markdown | What it does |
| --- | --- | --- | --- |
| Header section (`hasHeaderSection`) | **Header section** in the **Block** settings sidebar, on by default | First row of the pipe table, always present | Shows the first row as header cells. Turning **Header section** off switches storage to block markup, because a pipe table always has a header row. |
| Footer section (`hasFooterSection`) | **Footer section** in the **Block** settings sidebar, off by default | Block markup only, in `<tfoot>` | Adds a footer row after the record rows, for a total or summary. Turning **Footer section** on switches storage to block markup. |
| Fixed width table cells (`hasFixedLayout`) | **Fixed width table cells** in the **Block** settings sidebar, on by default | Always on in a pipe table | Gives every column the same width. Turning the setting off switches storage to block markup. |
| Column alignment | Column alignment control in the block toolbar | Delimiter row: `---`, `:---`, `:---:`, or `---:` | Aligns the text in one column left, center, or right. |
| Caption | Caption field under the table | Block markup only, in `<figcaption>` after `<table>` | Shows a caption under the table. A caption switches storage to block markup. |
| Style (`className`) | **Default** or **Stripes** under **Styles** in the **Block** settings sidebar | Block markup only, such as `"className":"is-style-stripes"` | **Stripes** shades alternate rows. A non-default style switches storage to block markup. |
| Text and background color, font size | Color and typography controls in the **Block** settings sidebar | Block markup only | Sets the color or font size for the table. Custom colors and font sizes switch storage to block markup. |

That switch is exact: a pipe table with a header row, fixed-width cells, and column alignment stays in Markdown, and a table with **Header section** off, **Footer section** on, **Fixed width table cells** off, a caption, a non-default style, or custom colors or font size is stored as `<!-- wp:table -->` block markup. You can edit that markup as text, and Gutenberg opens it as a Table block again.

## Limits

When you present data in a table, keep these limits in mind:

- A table has no merged cells. Neither Markdown pipe syntax nor Gutenberg has a control that spans one cell across columns or rows, so keep one value in each cell.
- A Markdown pipe table always has a header row and fixed-width cells. A table without a header row, or with columns that size to their content, is stored as `<!-- wp:table -->` block markup.
- Markdown has no footer, caption, style, or color syntax for a table. A footer row, a caption, the **Stripes** style, and custom colors or font sizes have no pipe-table form, so Gutendocs stores a table with any of those settings as block markup.
- An unescaped `|` inside a cell ends that cell and shifts the rest of the row into the next columns. Escape each literal pipe as `\|`, including inside `:tooltip[...]` and `:comment[...]` in a cell.
- Each cell should stay short. For a long explanation, put a short value in the cell and write the explanation in a [Paragraph](./paragraph.md) after the table, where readers can follow links and formatting in full.
