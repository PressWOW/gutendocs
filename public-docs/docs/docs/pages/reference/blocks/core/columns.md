---
# docs-prior-knowledge: Knows how to insert blocks in Gutenberg or edit a Markdown file in a Gutendocs project.
# docs-task: Place short content blocks side by side.
# docs-goal: Place short content blocks side by side.
# docs-scope: Fixed 6-section template with live example and current editor screenshot. ::::columns + :::column, width and stack-on-mobile settings in Gutenberg, when custom settings use block markup.
# docs-out-of-scope: Installing Gutendocs, general Gutenberg basics, or unrelated blocks.
title: Columns
order: 40
seo:
  description: Place short content side by side with the Columns block. Write equal columns as a ::::columns directive, set widths and mobile stacking in Gutenberg, and use block markup for custom settings.
---

## What it does

Columns (`core/columns`) places content in two or more side-by-side columns. Each column is a Column block (`core/column`) that contains its own paragraphs, headings, lists, images, or other blocks.

Use Columns for short pieces of content that belong together and read well next to each other, such as two audience notes or a pair of short feature summaries. On narrow screens, the columns stack on top of each other by default, so readers see one column at a time.

Keep the content in each column short. Long text in narrow columns is hard to scan, and a table or a normal sequence of paragraphs often reads better for longer material.

## Example

This example renders live on this page, and the columns stack on a narrow screen.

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

The editor screenshot shows the same two columns in Gutenberg. The Columns block is selected, the **Block** settings sidebar shows **Stack on mobile** turned on, and the breadcrumb at the bottom reads **Page / Columns**.

![Gutenberg editor with a Columns block selected. Two columns show Writers with Edit visually in Gutenberg and Developers with Edit the same Markdown files directly. The Block settings sidebar shows Stack on mobile turned on, and the breadcrumb at the bottom reads Page and Columns.](./assets/columns-editor.png)

## In Gutenberg

Add a Columns block and fill each column:

1. Place the cursor where the columns belong.
2. Open the block inserter, search for **Columns**, and select it.
3. Select a column layout, or keep the equal columns that Gutenberg offers first.
4. Select a column and add the blocks that belong in that column.
5. Repeat for each column, then select **Save**.

Select the Columns parent block to change the layout for the whole group. The breadcrumb at the bottom of the editor reads **Page / Columns** when you select the parent. In the **Block** settings sidebar, **Stack on mobile** controls whether the columns stack on top of each other on narrow screens. It is on by default.

Select a single Column block to set its width. The breadcrumb then reads **Page / Columns / Column**, and the sidebar shows a width field as a percentage. Gutenberg adjusts the other columns when you change one width.

With default settings, Gutendocs saves the layout as a `::::columns` directive in your Markdown file. If you set an explicit width, turn off **Stack on mobile**, or change another setting in the sidebar, Gutendocs saves that layout as Gutenberg block markup instead, as [In directive](#in-directive) describes.

## In directive

Write the outer container with four colons and each column with three colons. The example on this page uses this form:

```markdown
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

Start every directive at the beginning of a line. The outer `::::columns` line opens the group and a matching `::::` line closes it. Each `:::column` block opens with `:::column` and closes with `:::`. The closing line uses the same number of colons as the line that opened it.

Put any normal Markdown blocks inside a `:::column`. Leave a blank line between blocks inside a column, as you would elsewhere on a page.

The directive has no title and no attributes. Write `::::columns` on its own, with no `[Title]` and no `{...}` after it, and write `:::column` the same way.

When the layout needs a setting that the directive cannot express, use Gutenberg block markup. Explicit column widths, a vertical alignment, keeping the columns side by side on narrow screens (`"isStackedOnMobile": false`), and colors, borders, or spacing all need block markup:

```markdown
<!-- wp:columns {"isStackedOnMobile":false} -->
<div class="wp-block-columns is-not-stacked-on-mobile"><!-- wp:column {"width":"66.66%"} -->
<div class="wp-block-column" style="flex-basis:66.66%">
Main column text.
</div>
<!-- /wp:column -->

<!-- wp:column {"width":"33.33%"} -->
<div class="wp-block-column" style="flex-basis:33.33%">
Side column text.
</div>
<!-- /wp:column --></div>
<!-- /wp:columns -->
```

You can mix the two forms. A plain `:::column` can be inside a `<!-- wp:columns -->` group that has custom settings, and a sized `<!-- wp:column -->` block can be inside a `::::columns` group. Gutendocs keeps the custom settings in block markup and keeps the plain parts as directives when it saves.

## Options

You set the text and blocks inside each column in both editors. Layout settings are on the parent and on each column.

| Option | In a directive | In Gutenberg | Values |
| --- | --- | --- | --- |
| Column content | Markdown blocks inside `:::column` | Blocks inside a Column block | Paragraphs, headings, lists, images, and other blocks. Keep each column short. |
| Number of columns | One `:::column` block for each column | Column layout picker and the add (+) control on the Columns block | Two or more columns. Add or remove Column blocks to change the count. |
| Stack on mobile | On, with no way to change it | **Stack on mobile** in the **Block** settings sidebar for the Columns block | On stacks the columns on narrow screens. Turning it off saves the layout as block markup with `"isStackedOnMobile": false`. |
| Column width | Equal widths, with no way to change them | Width field in the **Block** settings sidebar for a single Column block | A percentage width for that column. An explicit width saves that column, or the group, as block markup with a `width` value and a matching `flex-basis` style. |
| Vertical alignment, colors, borders, and spacing | Not available | Alignment and style controls in the **Block** settings sidebar | Any non-default value saves the layout as block markup, for example `"verticalAlignment": "center"`. |

## Limits

Keep these limits in mind when you use Columns:

- `::::columns` accepts only `:::column` blocks directly inside it. Put paragraphs, headings, and other blocks inside a column, not directly between `::::columns` and `::::`.
- `:::column` is valid only directly inside `::::columns` or `<!-- wp:columns -->`. A column on its own or inside another container fails `gutendocs check`.
- The directive form gives you equal columns that stack on narrow screens. For any other layout, use block markup and keep its settings when you edit the file by hand.
- Neither `::::columns` nor `:::column` takes a `[Title]` or a `{...}` attribute tail. Adding one fails validation.
- Do not use Columns for long reading text or for data that belongs in a table. Narrow columns make long paragraphs hard to follow, and stacked columns on narrow screens can separate content that readers need to compare.
