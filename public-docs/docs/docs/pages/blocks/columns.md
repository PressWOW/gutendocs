---
# docs-goal: Show how to place short blocks side by side with Columns in Gutenberg and with ::::columns / :::column in Markdown.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs layout blocks
title: Columns
order: 150
parent: blocks/index
seo:
  description: Arrange short blocks side by side with Columns in Gutenberg or ::::columns and :::column in Markdown, including when custom settings save as block markup.
---

## What it is for

Use **Columns** (`core/columns`) with **Column** (`core/column`) blocks inside to place short blocks side by side, such as a comparison or a summary beside a list.

## Example

::::columns
:::column
**Writers**

Edit visually in Gutenberg.
:::

:::column
**Developers**

Edit the same Markdown files directly.
:::
::::

## In Gutenberg

1. Click `+`, insert **Columns**, and pick `50 / 50`.
2. In the first **Column**, type `Writers`, select it, and click **Bold** in the toolbar. Press `Enter` and type `Edit visually in Gutenberg.`
3. In the second **Column**, type `Developers`, select it, and click **Bold** in the toolbar. Press `Enter` and type `Edit the same Markdown files directly.`
4. Select **Columns** to change alignment in the floating toolbar or toggle **Stack on mobile** in the **Block** sidebar (on by default). To set a fixed width on one column, select that **Column** and set **Width** in its **Block** sidebar.
5. Click **Save** (`Ctrl+S` or `Cmd+S`).

![Gutenberg editor with a two-column Columns block selected, showing Writers and Developers side by side, the floating block toolbar above it, and the Stack on mobile toggle in the Block settings sidebar.](columns-editor.png)

[Open full-size Columns editor screenshot](columns-editor.png)

## In Markdown

Open the container with four colons (`::::columns`), wrap each column in three colons (`:::column` ... `:::`), and close the set with `::::`. This Markdown produces the example above:

```md title="columns.md"
::::columns
:::column
**Writers**

Edit visually in Gutenberg.
:::

:::column
**Developers**

Edit the same Markdown files directly.
:::
::::
```

Write Markdown or directives inside each column. Put `:::column` only directly inside `::::columns`, and put only `:::column` blocks inside `::::columns`.

## Options

The `::::columns` and `:::column` directives create equal-width columns with WordPress defaults and accept no `[...]` title or `{...}` attributes.

## Limits

Custom widths (such as `66.66%`), vertical alignment, disabling **Stack on mobile**, or custom block styles (colors, borders, or spacing) save as Gutenberg block markup (`<!-- wp:columns -->` and `<!-- wp:column -->`, which also accept `:::column` inside) with wrapper tags on their own lines:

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

Wide code blocks or large tables are cramped inside narrow columns. Use [Tabs](tabs.md) or full-width blocks instead. For an image beside text, see [Media and text](media-text.md); to group blocks vertically, see [Group](group.md).
