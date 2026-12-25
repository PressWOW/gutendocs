---
# docs-goal: Show how Columns layout blocks (core/columns) arrange side-by-side content in Gutenberg and block markup.
# docs-audience: Writers and developers
# docs-proficiency: intermediate
title: Columns
order: 150
parent: blocks/index
seo:
  description: Use the Columns block (core/columns) in Gutenberg and block markup to arrange content side by side.
---

## What it is for

Use the Columns block (`core/columns`) to place two or more short blocks side by side, such as comparing two options or pairing a summary with a list.

## Example

<!-- wp:columns -->
<div class="wp-block-columns"><!-- wp:column -->
<div class="wp-block-column">

### Writers

Edit pages visually in Gutenberg and preview the built result in one click.

</div>
<!-- /wp:column -->

<!-- wp:column -->
<div class="wp-block-column">

### Developers

Edit the same Markdown files in Git and validate them with `gutendocs check`.

</div>
<!-- /wp:column --></div>
<!-- /wp:columns -->

## In Gutenberg

Insert a **Columns** block with `+`, pick a column split (for example 50/50 or 33/66), and add blocks inside each **Column** (`core/column`). Adjust column widths and mobile stacking in the Block settings sidebar.

## As block markup in the file

Markdown has no multi-column syntax, so Gutendocs saves Columns as balanced `<!-- wp:columns -->` and nested `<!-- wp:column -->` block markup. Plain Markdown works inside each column wrapper:

```md title="columns.md"
<!-- wp:columns -->
<div class="wp-block-columns"><!-- wp:column -->
<div class="wp-block-column">

First column text.

</div>
<!-- /wp:column -->

<!-- wp:column -->
<div class="wp-block-column">

Second column text.

</div>
<!-- /wp:column --></div>
<!-- /wp:columns -->
```

## Options

- Column count, per-column percentage widths, vertical alignment, and **Stack on mobile** in Gutenberg.

## Limits

- Wide code blocks or large tables inside narrow columns become hard to read; use [Tabs](tabs.md) or full-width blocks for code comparisons instead.
- Keep all opening and closing `wp:columns` and `wp:column` comments balanced when editing by hand.
