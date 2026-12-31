---
# docs-prior-knowledge: Knows how to insert blocks in Gutenberg or edit a Markdown file in a Gutendocs project.
# docs-task: Create unordered, ordered, and nested lists.
# docs-goal: Create unordered, ordered, and nested lists.
# docs-scope: Fixed 6-section template with live example and current editor screenshot. Markdown bullet and numbered lists, nesting, start number and reversed options in Gutenberg.
# docs-out-of-scope: Installing Gutendocs, general Gutenberg basics, or unrelated blocks.
title: List
order: 120
seo:
  description: Create unordered, ordered, and nested lists with the List block. Use Markdown bullets and numbers, set a start number, and use block markup for reversed order.
---

## What it does

The List block (`core/list`) groups related items in one list. An unordered list shows a bullet before each item. An ordered list numbers each item in sequence. A nested list is inside one item and adds a sublevel under that item.

When items belong together and readers should read them as one group, use a List block. For a procedure that readers follow step by step and that needs step styling, use [Steps](../gutendocs/steps.md) instead. For a single statement, use a [Paragraph](./paragraph.md).

## Example

The unordered list groups three ways to work on a Gutendocs page:

- Edit a page in Gutenberg.
- Edit the Markdown file in a text editor.
- Let an agent edit the Markdown file.

The ordered list numbers the commands for a first build in the order readers run them:

1. Run `gutendocs check`.
2. Run `gutendocs build`.
3. Open the files in `dist/`.

The nested list puts two commands under one item:

- Edit Markdown files directly:
  1. Run `gutendocs check`.
  2. Run `gutendocs build`.
- Review the change before you publish.

In Gutenberg, the List block shows the items in the editor. The selected ordered sublist shows the list controls in the block toolbar, and the **Block** settings sidebar shows **LIST STYLE** set to **Numbers** and **START VALUE** set to 1:

![Gutenberg editor with a List block selected. The page shows two bullet items with a nested numbered list that runs gutendocs check and gutendocs build, the block toolbar shows the list controls above the nested list, and the Block settings sidebar shows List with LIST STYLE set to Numbers and START VALUE set to 1. The breadcrumb at the bottom reads Page and List.](./assets/list-editor.png)

## In Gutenberg

Insert a list and add the items:

1. Select **+** and insert the **List** block.
2. Enter the first item, then press **Enter** to add the next item.
3. To nest an item, select the item, and in the block toolbar, select the indent control. To move a nested item back to the parent level, select the item, and in the block toolbar, select the outdent control.
4. To switch between bullets and numbers, in the block toolbar, select the bullet or numbered list control, or in the **Block** settings sidebar, set **LIST STYLE**.
5. Select **Save**.

A plain list with default settings saves back to your Markdown file as a Markdown list, as [In Markdown](#in-markdown) describes. A reversed list or a list with a custom color saves as Gutenberg block markup instead, as [Options](#options) describes.

## In Markdown

Start each unordered item with `-` and one space. Start each ordered item with a number, a period, and one space:

```markdown
- Edit a page in Gutenberg.
- Edit the Markdown file in a text editor.

1. Run `gutendocs check`.
2. Run `gutendocs build`.
```

Indent an item to nest it under the item before it. Put the nested marker under the text of the parent item: two spaces for a `-` parent item and three spaces for a `1.` parent item:

```markdown
- Edit Markdown files directly:
  1. Run `gutendocs check`.
  2. Run `gutendocs build`.
- Review the change before you publish.
```

You can mix the two forms. A numbered list can contain a nested bullet list, and a bullet list can contain a nested numbered list. Item text accepts inline bold, italic, code, and links, as the [Paragraph](./paragraph.md) page describes.

Only the first number of an ordered list sets the sequence. A list that starts with `5.` counts 5, 6, 7, no matter which numbers follow in the file. When Gutenberg saves the list, it writes the items with sequential numbers that start at that first number.

## Options

You set the list type, the items, and the nesting level in both editors. The start number and reversed order need the ordered form.

| Value | In Gutenberg | In Markdown | What it does |
| --- | --- | --- | --- |
| Unordered or ordered (`ordered`) | Bullet or numbered list control in the block toolbar, or **LIST STYLE** in the **Block** settings sidebar | `-` for unordered items, `1.` for ordered items | Shows a bullet before each item, or numbers the items in sequence. |
| Item text | Text in each list item | Text after the `-` or number marker | Is the text of one item. Inline bold, italic, code, and links work in the text. |
| Nesting level | Indent and outdent controls in the block toolbar | Spaces before the item marker | Puts an item in a sublist under the item before it, or moves the item back to the parent level. |
| Start number (`start`) | **START VALUE** in the **Block** settings sidebar | First number of the ordered list | Sets the number of the first item. A list that starts at `5.` counts 5, 6, 7. The default start is 1, and Markdown omits the value at the default. |
| Reversed order (`reversed`) | **Reverse order** in the **Block** settings sidebar | Block markup only | Counts the numbers down instead of up. The first item has the highest number. |
| Text and background color | Color controls in the **Block** settings sidebar | Block markup only | Sets the text or background color of the list. A custom color saves as block markup. |

Markdown has no syntax for reversed order, so a reversed list saves as Gutenberg block markup. The following block markup creates an ordered list that counts down from 2. Replace the item text with your items:

```markdown
<!-- wp:list {"ordered":true,"reversed":true} -->
<ol reversed class="wp-block-list"><!-- wp:list-item -->
<li>First item shown</li>
<!-- /wp:list-item -->

<!-- wp:list-item -->
<li>Second item shown</li>
<!-- /wp:list-item --></ol>
<!-- /wp:list -->
```

The same rule applies to the other block markup rows in the table. When a list uses a non-default attribute that Markdown cannot express, such as a reversed order or a custom color, Gutendocs stores the whole list as `<!-- wp:list -->` block markup in the Markdown file. You can edit that markup as text, and Gutenberg opens it as a List block again.

## Limits

Keep these limits in mind when you build a list:

- Markdown cannot express reversed order or custom colors for a list. A list with either setting saves as `<!-- wp:list -->` block markup, as [Options](#options) describes.
- Only the first number of an ordered Markdown list sets the count. If you renumber later items by hand, the rendered list still counts in sequence from the first number, and the next save in Gutenberg rewrites the numbers in sequence.
- Gutendocs writes bullet items with `-` and numbered items with `1.` for a plain list it creates from Gutenberg. Use those two markers in Markdown so a file stays the same before and after a save in Gutenberg.
- A list item contains its text and an optional nested list. For a procedure that needs an explanation under each step, use [Steps](../gutendocs/steps.md) or split the content into a heading and paragraphs.
- A closed [Details](./details.md) block can contain a list, but readers may miss items inside closed content. Keep items that readers must act on outside closed content.
