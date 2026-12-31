---
# docs-prior-knowledge: Knows how to insert blocks in Gutenberg or edit a Markdown file in a Gutendocs project.
# docs-task: Insert a horizontal rule between sections.
# docs-goal: Insert a horizontal rule between sections.
# docs-scope: Fixed 6-section template with live example and current editor screenshot. --- with blank lines above and below, frontmatter-delimiter collision limit, style options.
# docs-out-of-scope: Installing Gutendocs, general Gutenberg basics, or unrelated blocks.
title: Separator
order: 160
seo:
  description: Insert a horizontal rule with the Separator block (core/separator). Write --- in Markdown with blank lines around it, and use block markup for the Wide Line and Dots styles.
---

## What it does

The Separator block (`core/separator`) places a horizontal line between two parts of a page. It holds no text, image, or link. Readers see the line as a visual break, and the published page marks the break with an `<hr>` element.

Use a Separator for a shift inside one section, such as a change of scene or topic that does not need its own heading. When a new section starts, write a [Heading](./heading.md) instead. A heading names the section, appears in the "On this page" table of contents, and gives readers an anchor to link to. A Separator does none of those things, so a page built from lines alone is hard to scan and gives assistive technology no heading to announce.

## Example

This example places a live Separator block between two sentences:

Text before the separator.

<!-- wp:separator -->
<hr class="wp-block-separator has-alpha-channel-opacity"/>
<!-- /wp:separator -->

Text after the separator.

In the published page, a short horizontal line is between the two sentences. The editor screenshot shows the same block in Gutenberg. The Separator block is selected, the block toolbar is over the line, the text "Text after the separator." follows it, and the breadcrumb at the bottom reads **Page** and **Separator**. In the **Block** settings sidebar, the **Styles** section shows the three style choices **Default**, **Wide Line**, and **Dots**, with **Default** selected.

![Gutenberg editor with a Separator block selected. The page shows a horizontal line with the block toolbar over it and text after the separator, the Block settings sidebar shows the Styles choices Default, Wide Line, and Dots with Default selected, and the breadcrumb at the bottom reads Page and Separator.](./assets/separator-editor.png)

## In Gutenberg

Insert a Separator between two blocks:

1. Place the cursor between the two blocks where the break belongs.
2. Select **+** and insert the **Separator** block.
3. To change how the line looks, select the block and, under **Styles** in the **Block** settings sidebar, select **Default**, **Wide Line**, or **Dots**.
4. Select **Save**.

Gutendocs saves a plain Separator with the **Default** style back to your Markdown file as `---`, as [In Markdown](#in-markdown) describes. A Separator with the **Wide Line** or **Dots** style, or with any other Gutenberg-only setting, saves as Gutenberg block markup instead, as [Options](#options) describes.

## In Markdown

Write `---` on its own line, with a blank line above and below it:

```markdown
End of the first part.

---

Start of the next part.
```

Keep the blank lines in place. They define what `---` means, and two common mistakes come from leaving them out:

- Text directly above `---`, with no blank line between, turns that text into a level 2 heading. Markdown reads a line of text followed by `---` as a heading, not as a paragraph followed by a Separator. Gutendocs follows that rule, so `First part` on one line and `---` on the next produce a heading with the text "First part".
- A `---` line at the very start of a file opens the frontmatter. Gutendocs reads the first `---` line as the start of the YAML frontmatter and the next `---` line as its end. A file that opens with `---` and has no second `---` line fails `gutendocs check`, because the frontmatter never closes. Keep Separators in the body of the page, after the closing `---` of the frontmatter, and leave a blank line after that closing line before a Separator.

Gutendocs also reads `***`, `* * *`, and `___` on their own lines as Separators. When Gutenberg saves the page, Gutendocs writes the block back as `---` in each case, so `---` is the form to write in a Markdown file.

## Options

The **Default** style is the only style that Markdown covers. The other styles need Gutenberg block markup.

| Option | In Gutenberg | In Markdown | What it does |
| --- | --- | --- | --- |
| Style (`className`) | **Default**, **Wide Line**, or **Dots** under **Styles** in the **Block** settings sidebar | `---` for **Default**, block markup for the other styles | **Default** draws a short line, **Wide Line** draws a line across the full width of the text column, and **Dots** replaces the line with a row of dots. |

The following block markup creates a **Wide Line** Separator:

```markdown
<!-- wp:separator {"className":"is-style-wide"} -->
<hr class="wp-block-separator has-alpha-channel-opacity is-style-wide"/>
<!-- /wp:separator -->
```

For the **Dots** style, write `is-style-dots` in both places instead:

```markdown
<!-- wp:separator {"className":"is-style-dots"} -->
<hr class="wp-block-separator has-alpha-channel-opacity is-style-dots"/>
<!-- /wp:separator -->
```

Keep the style name in the block comment the same as the class on the `<hr>` element. Gutenberg reads the block comment, and the published page reads the class, so the two values must match. When you can, change the style in Gutenberg, so the editor updates both values together.

## Limits

When you place a Separator, keep these limits in mind:

- A Separator marks a visual break only. It adds no heading, no table of contents entry, and no anchor. Give a real section a [Heading](./heading.md) so readers can find and link to the section.
- The block holds no content. For empty vertical space without a line, use a [Spacer](./spacer.md) block instead.
- Only the **Default** style has a Markdown form. **Wide Line** and **Dots** stay in the file as block markup, and a plain `---` always renders with the **Default** style.
- A `---` line needs a blank line above and below it, as [In Markdown](#in-markdown) describes. Without the blank line above, the text before it becomes a heading, and a `---` line at the start of a file opens the frontmatter instead of placing a Separator.
