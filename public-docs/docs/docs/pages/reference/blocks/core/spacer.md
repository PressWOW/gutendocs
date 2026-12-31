---
# docs-prior-knowledge: Knows how to insert blocks in Gutenberg or edit a Markdown file in a Gutendocs project.
# docs-task: Add controlled vertical space between blocks.
# docs-goal: Add controlled vertical space between blocks.
# docs-scope: Fixed 6-section template with live example and current editor screenshot. core/spacer block markup, matching height attribute and inline style, preferring theme spacing first.
# docs-out-of-scope: Installing Gutendocs, general Gutenberg basics, or unrelated blocks.
title: Spacer
order: 170
seo:
  description: Add controlled vertical space with the Spacer block (core/spacer). Set its height in Gutenberg or in block markup, and check theme spacing before you add a manual gap.
---

## What it does

The Spacer block (`core/spacer`) adds an empty block with a set height between other blocks. It holds no text, image, or link. Readers see only the gap, and assistive technology ignores the block because its markup contains `aria-hidden="true"`.

Use a Spacer for a one-off gap that the surrounding blocks and your theme do not already provide, for example before a closing section that needs more separation than a normal paragraph break. Check your theme spacing first, as [Customize themes](../../../guides/customize-themes.md) describes. Theme spacing keeps gaps consistent across the site and adapts with the design, whereas each Spacer sets one fixed gap on one page. Add a Spacer only for the exception.

## Example

The first labeled sentence, the live Spacer block, and the second labeled sentence show what the block adds:

Text above the spacer.

<!-- wp:spacer {"height":"64px"} -->
<div style="height:64px" aria-hidden="true" class="wp-block-spacer"></div>
<!-- /wp:spacer -->

Text below the spacer.

In the built page, the two sentences are 64 pixels apart with no visible content between them. The editor screenshot shows the same block in Gutenberg as a gray rectangle between text. The **Block** settings sidebar shows **Spacer**, the **HEIGHT** field under **Settings** shows 64 with px next to a slider, and the breadcrumb at the bottom shows **Page** and **Spacer**.

![Gutenberg editor showing a selected Spacer block as a gray rectangle between text, with the Block settings sidebar showing the HEIGHT field set to 64 px, and the Page and Spacer breadcrumb.](./assets/spacer-editor.png)

## In Gutenberg

To add a Spacer block:

1. Place the cursor between the two blocks that need more space.
2. Open the block inserter, search for **Spacer**, and select it.
3. Drag the resize handle at the bottom of the block, or under **Settings** in the **Block** settings sidebar, enter a height in the **HEIGHT** field.
4. If the gap looks too large or too small, adjust the height.
5. Select **Save** to write the block back to the Markdown file.

Whenever you need to change the height, select the block again. If the gap should apply across the site or across a template, change the theme spacing instead of adding more Spacer blocks.

## In block markup

The Spacer block has no Markdown or directive form, so write the original Gutenberg block markup in the Markdown file. The following markup creates the block from the Example section. Replace `64px` with the height that you need, in both places:

```markdown
<!-- wp:spacer {"height":"64px"} -->
<div style="height:64px" aria-hidden="true" class="wp-block-spacer"></div>
<!-- /wp:spacer -->
```

Keep `height` in the block comment matching the inline `style="height:..."` attribute on the `<div>` element. Gutenberg reads the block comment, and the built page uses the inline style, so the two values must agree or the editor and the built page may show different gaps. When you can, change the height in Gutenberg, so the editor updates both values together.

Keep `aria-hidden="true"` and `class="wp-block-spacer"` on the `<div>` element. The block has no inner content, so leave the element empty and write no text between the opening and closing block comments.

## Options

One setting controls the block.

| Option | In block markup | In Gutenberg | Values |
| --- | --- | --- | --- |
| Height | `"height"` in the block comment and `style="height:..."` on the `<div>` element | **HEIGHT** field and slider under **Settings** in the **Block** settings sidebar | A height value such as `64px`. The block comment and the inline style must use the same value. |

## Limits

The Spacer block has these limits:

- The block has no Markdown or directive shortcut, so it always uses Gutenberg block markup in the Markdown file.
- The block adds vertical space only. It holds no content, and readers cannot interact with it.
- A Spacer sets one fixed height at one place on a page. Gaps that should stay consistent or change with the theme belong in theme spacing, as [Customize themes](../../../guides/customize-themes.md) describes, and Spacer blocks belong in one-off exceptions.
- Stacked Spacer blocks add their heights together. One block with the full height is easier to find and adjust later than several small blocks in a row.
