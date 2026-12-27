---
# docs-goal: Show how to write Columns and Column blocks (core/columns, core/column) with ::::columns and :::column Markdown directives and when to use Gutenberg block markup instead.
# docs-audience: Writers and developers
# docs-proficiency: intermediate
title: Columns
order: 150
parent: blocks/index
seo:
  description: Use Columns and Column blocks (core/columns, core/column) in Markdown with ::::columns and :::column or in Gutenberg to arrange content side by side.
---

## What it is for

Use Columns (`core/columns`) with one Column (`core/column`) per column to place short blocks side by side, such as a comparison or a summary next to a list. In Markdown, write plain columns with `::::columns` and `:::column` when you do not need set widths or other styling.

## Example

::::columns
:::column
### Writers

Edit pages visually in Gutenberg and preview the built result in one click.
:::

:::column
### Developers

Edit the same Markdown files in Git and validate them with `gutendocs check`.
:::
::::

## In Gutenberg

Insert a **Columns** block with `+`, pick a split such as 50/50, and add blocks inside each **Column**. Plain columns with default settings save back to Markdown as `::::columns` and `:::column`.

## In Markdown

Open the set with `::::columns`, write each column as `:::column` ... `:::`, and close the set with `::::`. The outer directive needs four colons so the three-colon column directives stay inside it:

```md title="columns.md"
::::columns
:::column
### Writers

Edit visually in Gutenberg.
:::

:::column
### Developers

Edit the same Markdown files directly.
:::
::::
```

Write normal Markdown inside each column. A `:::column` is only valid directly inside `::::columns` or a `<!-- wp:columns -->` block, and `::::columns` accepts only `:::column` children directly inside it. The example at the top of this page is live, so you can see the two rendered columns.

## Options

- The Markdown form uses equal, default columns. It has no title or attribute tail: write `::::columns` and `:::column` without `[...]` or `{...}` after them.

## Limits

- Use Gutenberg block markup instead of the directives when you need set column widths (such as 33.33%), vertical alignment, **Stack on mobile** turned off, colors, borders, or spacing. Keep that markup balanced with the wrapper tags on their own lines:

```md title="Sized columns stay as block markup"
<!-- wp:columns -->
<div class="wp-block-columns">
<!-- wp:column {"width":"66.66%"} -->
<div class="wp-block-column" style="flex-basis:66.66%">

First column text.

</div>
<!-- /wp:column -->
</div>
<!-- /wp:columns -->
```

- Wide code blocks or large tables inside narrow columns are hard to read. Use [Tabs](tabs.md) or full-width blocks for code comparisons instead.
- Empty `::::columns` and `:::column` containers are valid and round-trip as empty blocks.
