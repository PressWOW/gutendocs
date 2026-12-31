---
# docs-prior-knowledge: Knows how to insert blocks in Gutenberg or edit a Markdown file in a Gutendocs project.
# docs-task: Hide optional detail inside a collapsible disclosure block.
# docs-goal: Hide optional detail inside a collapsible disclosure block.
# docs-scope: Fixed 6-section template with live example and current editor screenshot. core/details block markup, showContent/open, nested wp:paragraph rule, avoiding hidden required steps or ToC headings.
# docs-out-of-scope: Installing Gutendocs, general Gutenberg basics, or unrelated blocks.
title: Details
order: 60
seo:
  description: Hide optional detail in a collapsible Details block (core/details). Write the summary and inner blocks as Gutenberg block markup, and open the block by default when readers need the content.
---

## What it does

The Details block (`core/details`) hides content behind a summary line. Readers see the summary at all times, and they select the summary to show or hide the content inside.

Use the block for detail that helps some readers but interrupts the main text, such as a long example output, background on a side point, or an answer to a question that only some readers ask. The block uses the browser disclosure control, so readers can open and close each block on a page independently. The page needs no extra script.

Keep required instructions visible outside the block. A reader who never opens the block must still be able to finish the task on the page.

## Example

The following block hides sample check output behind its summary. Select the summary to show the output:

<!-- wp:details -->
<details class="wp-block-details"><summary>Show example output</summary><!-- wp:paragraph -->
<p>Checked 12 documents. 0 errors, 0 warnings.</p>
<!-- /wp:paragraph --></details>
<!-- /wp:details -->

The screenshot shows a Details block in Gutenberg. The summary reads "What files does gutendocs init create?", the **Block** settings sidebar shows **Open by default** turned off, and the breadcrumb at the bottom reads **Page** and **Details**.

![Gutenberg editor showing the Details block toolbar, the Block settings sidebar with Open by default turned off, and the Page and Details breadcrumb.](./assets/details-editor.png)

## In Gutenberg

To add a Details block:

1. Place the cursor where the block belongs.
2. Open the block inserter, search for **Details**, and select it.
3. Enter a summary that names the content inside, so readers can decide whether to open the block.
4. Add inner blocks inside the block, in the same way as on the page itself.
5. Select **Save** to write the block back to the Markdown file.

Select the block to see its settings in the **Block** settings sidebar. Under **Settings**, **Open by default** controls whether the content starts open or closed. It is off by default, so the content starts hidden. When readers need the content as part of the main text but you still want them to be able to close it, turn on **Open by default**. When **Open by default** is on, Gutenberg writes the open state into the block markup, as [In block markup](#in-block-markup) describes.

## In block markup

The Details block has no Markdown or directive form, so write the original Gutenberg block markup in the Markdown file. The following markup creates the block from the Example section:

```markdown
<!-- wp:details -->
<details class="wp-block-details"><summary>Show example output</summary><!-- wp:paragraph -->
<p>Checked 12 documents. 0 errors, 0 warnings.</p>
<!-- /wp:paragraph --></details>
<!-- /wp:details -->
```

The text inside `<summary>` is the line that readers select. It stays visible whether the block is open or closed.

Details is a compound wrapper, a block with more than one HTML tag around its inner blocks, so its inner content must use nested Gutenberg block comments. Write each inner block with its own `<!-- wp:... -->` comments and HTML, as the `<!-- wp:paragraph -->` block in this example does. Do not write raw Markdown inside the `<details>` element, such as a plain paragraph, bold text with `**`, or inline code with backticks. Gutenberg then has no inner block boundaries to load, and the block can fail to open or open in block recovery. When you need bold, italic, or code inside the block, put that formatting inside the HTML of a nested block, for example inside the `<p>` element of a nested paragraph block.

You can place more than one inner block inside the block. Wrap each paragraph, heading, list, or other inner block in its own block comments, and keep the closing `</details>` tag after the last inner block.

To open the block by default, add `"showContent": true` to the block comment and add the `open` attribute to the `<details>` element:

```markdown
<!-- wp:details {"showContent":true} -->
<details class="wp-block-details" open><summary>Show example output</summary><!-- wp:paragraph -->
<p>Checked 12 documents. 0 errors, 0 warnings.</p>
<!-- /wp:paragraph --></details>
<!-- /wp:details -->
```

When you edit the file by hand, keep the two parts in sync. The block comment and the `<details>` element must agree, or Gutenberg and the published page can show different states. When you can, change the setting in Gutenberg, so the editor updates both parts together.

## Options

You write the summary and the inner content in Gutenberg and in block markup. One setting controls the starting state.

| Option | In block markup | In Gutenberg | Values |
| --- | --- | --- | --- |
| Summary | Text inside `<summary>` | Summary in the block | Short plain text that names the hidden content. It stays visible at all times. |
| Inner content | Nested blocks inside `<details>`, each in its own `<!-- wp:... -->` comments | Inner blocks inside the Details block | Paragraphs and other blocks. Each inner block needs its own block comments in the file. |
| Open by default | `"showContent": true` in the block comment and `open` on `<details>` | **Open by default** under **Settings** in the **Block** settings sidebar | Off shows only the summary at first. On shows the content at first, and readers can close it. |

## Limits

- The block has no Markdown or directive shortcut. Plain Markdown cannot express the summary and the hidden content, so the block always uses Gutenberg block markup in the Markdown file.
- Inner content must use nested block comments. Raw Markdown inside `<details>` gives Gutenberg no block boundaries, so keep every inner paragraph, heading, or list in its own `<!-- wp:paragraph -->`, `<!-- wp:heading -->`, or other block comments.
- Required instructions must stay outside a closed block. Readers can miss a step, a warning, or a value that they need when the block stays closed.
- Headings that readers need in the table of contents must stay outside the block. A heading inside a closed Details block is easy to miss, and readers who scan the table of contents or the page outline can pass over the section entirely. Only optional detail belongs inside, and the section heading stays visible on the page.
- Each Details block opens and closes independently. Opening one block does not close another block on the same page.
