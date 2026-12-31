---
# docs-prior-knowledge: Knows how to insert blocks in Gutenberg or edit a Markdown file in a Gutendocs project.
# docs-task: Wrap related blocks in one layout container.
# docs-goal: Wrap related blocks in one layout container.
# docs-scope: Fixed 6-section template with live example and current editor screenshot. :::group for default constrained group, nested colon counts, when Row/Stack/Grid or styles use block markup.
# docs-out-of-scope: Installing Gutendocs, general Gutenberg basics, or unrelated blocks.
title: Group
order: 90
seo:
  description: Wrap related blocks in one layout container with the Group block. Write a default group as a :::group directive, nest groups with extra colons, and use block markup for Row, Stack, Grid, or styled layouts.
---

## What it does

Group (`core/group`) wraps related blocks in one container. The blocks inside keep their own content and settings, and Gutenberg treats the container as a single block that you can select, move, and style as a unit.

Use a Group when several blocks belong together as one section, such as a short introduction with its first paragraph or a set of blocks that need shared spacing or a shared background. Use a normal sequence of blocks when the grouping adds nothing, because readers see the same content either way.

With default settings, the Group uses a constrained layout. The content inside follows the width that the theme sets for page content.

## Example

This example renders live on this page. A bold label and a paragraph are inside one Group container:

:::group
**Grouped section**

These blocks are inside one Group container and are still plain Markdown.
:::

The editor screenshot shows the same kind of group in Gutenberg. The Group block is selected, the **Block** settings sidebar shows the Group layout controls, and the breadcrumb at the bottom reads **Page / Group**.

![Gutenberg editor with a Group block selected. The group contains a Grouped section heading and a paragraph about plain Markdown, the Block settings sidebar shows the Group layout controls and Typography, and the breadcrumb at the bottom reads Page and Group.](./assets/group-editor.png)

## In Gutenberg

Add a Group and fill it with blocks:

1. Place the cursor where the group belongs.
2. Open the block inserter, search for **Group**, and select it.
3. Add the paragraphs, headings, lists, images, or other blocks that belong inside the group.
4. When you need to move the whole container or change its settings, select the Group parent block. The breadcrumb at the bottom of the editor reads **Page / Group** when you select the parent.
5. Select **Save**.

Select a block inside the group to edit that block on its own. Select the parent Group to work with the container.

With default settings, Gutendocs saves the container as a `:::group` directive in your Markdown file. If you select a Row, Stack, or Grid layout, change the HTML element, or set a color, border, spacing, or custom class, Gutendocs saves the Group as Gutenberg block markup instead, as [In directive](#in-directive) describes.

## In directive

Write `:::group` on its own line, add the blocks that belong inside, and close the container with `:::` on its own line. The example on this page uses this form:

```markdown
:::group
**Grouped section**

These blocks are inside one Group container and are still plain Markdown.
:::
```

Start every directive at the beginning of a line. The closing line uses the same number of colons as the line that opened the container.

Put normal Markdown blocks inside a `:::group`. Leave a blank line between blocks inside the group, as you would elsewhere on a page. An empty group also saves and loads as an empty container.

Nest a group inside another group by giving the outer container more colons than the inner one. The outer container uses four colons and the inner container uses three:

```markdown
::::group
:::group
Inner group text.
:::
::::
```

A standalone `::button` inside a group keeps two colons. It does not change the colon count for the group around it:

```markdown
:::group
Grouped text.

::button [Get started](../../../getting-started/index.md)
:::
```

The directive has no title and no attributes. Write `:::group` on its own, with no `[Title]` and no `{...}` after it. Adding either fails validation, and Gutendocs reports that attributes and titles are not allowed on `:::group`.

When the Group needs a setting that the directive cannot express, use Gutenberg block markup. Row, Stack, and Grid flex layouts, a semantic HTML element such as `section` or `aside`, colors, borders, spacing, and custom CSS classes all need block markup:

```markdown
<!-- wp:group {"layout":{"type":"flex","flexWrap":"nowrap"}} -->
<div class="wp-block-group">

Grouped text.

Run `gutendocs build`.

</div>
<!-- /wp:group -->
```

In this form, the `<div class="wp-block-group">` wrapper is on its own line, and the blocks between the wrapper tags stay as inner Markdown. When you edit the file by hand, keep the layout value in the block comment and the wrapper markup together, so Gutenberg loads the Group without block recovery.

For a semantic element, Gutenberg stores the element name in the block comment and uses that element as the wrapper. This example stores a `section` element:

```markdown
<!-- wp:group {"tagName":"section","layout":{"type":"constrained"}} -->
<section class="wp-block-group">

Grouped text.

</section>
<!-- /wp:group -->
```

## Options

You set the blocks inside the group in both editors. The directive covers the default constrained layout only, and every other layout or style setting needs block markup.

| Option | In a directive | In Gutenberg | Values |
| --- | --- | --- | --- |
| Group content | Markdown blocks inside `:::group` | Blocks inside a Group block | Paragraphs, headings, lists, images, buttons, and other blocks. |
| Layout | Constrained only | Layout controls in the **Block** settings sidebar for the Group block | Constrained is the directive default (`"layout": {"type": "constrained"}`). Row, Stack, and Grid flex layouts save as block markup. |
| HTML element | Default element only | HTML element control in the **Block** settings sidebar | A semantic element such as `section` or `aside` saves as block markup with a `tagName` value, for example `"tagName": "section"`. |
| Colors, borders, spacing, and custom classes | Not available | Color, border, spacing, and class controls in the **Block** settings sidebar | Any non-default value saves the Group as block markup and keeps the setting in the block comment and wrapper markup. |

## Limits

Keep these limits in mind when you use a Group:

- `:::group` covers only the default constrained `core/group`. For Row, Stack, or Grid layouts, a semantic element, or any color, border, spacing, or custom class, use block markup and keep its settings when you edit the file by hand.
- Neither `:::group` nor a nested group takes a `[Title]` or a `{...}` attribute tail. Adding one fails `gutendocs check`.
- A nested group needs more colons on the outer container than on the inner one, such as `::::group` around `:::group`. A closing line must use the same number of colons as its opening line.
- A Group adds structure but no visible separation on its own. Add content that belongs together, and avoid wrapping a single block or a whole page in a group that changes nothing for readers.
