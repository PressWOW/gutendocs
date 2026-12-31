---
# docs-prior-knowledge: Knows how to insert blocks in Gutenberg or edit a Markdown file in a Gutendocs project.
# docs-task: Write standard body text and inline formatting.
# docs-goal: Write standard body text and inline formatting.
# docs-scope: Fixed 6-section template with live example and current editor screenshot. Plain Markdown text, bold/italic/code/links/:tooltip/:comment, single-image-to-Image conversion limit.
# docs-out-of-scope: Installing Gutendocs, general Gutenberg basics, or unrelated blocks.
title: Paragraph
order: 140
seo:
  description: Write body text with the Paragraph block (core/paragraph). Use plain Markdown paragraphs, bold, italic, code, links, tooltips, and comments, and switch to block markup for styled text.
---

## What it does

The Paragraph block (`core/paragraph`) holds standard body text, one paragraph at a time. Most of the text on a page is in Paragraph blocks, between headings, lists, and other blocks.

Use a paragraph for sentences and short passages. Use a [Heading](./heading.md) for a section title and a [List](./list.md) for items that belong in a list.

## Example

This paragraph uses **bold** for a key term, *italic* for emphasis, and `gutendocs check` for a command. It links to the [Heading](./heading.md) page, and it adds a short note:tooltip[A tooltip adds a short explanation without breaking the sentence.] to the word note.

The editor screenshot shows a Paragraph block selected in Gutenberg, with the text "Gutendocs updates the Markdown file when you click Save." The block toolbar shows the alignment controls and the **B**, italic, and link controls. The breadcrumb at the bottom reads **Page** and **Paragraph**. The paragraph includes bold text, the inline code `gutendocs check`, and a link labeled "Content blocks".

![Gutenberg editor with a Paragraph block selected. The block toolbar shows alignment, bold, italic, and link controls, the paragraph text includes bold words, inline code, and a link, and the breadcrumb at the bottom reads Page and Paragraph.](./assets/paragraph-editor.png)

## In Gutenberg

Write body text in a Paragraph block:

1. Select **+** and insert the **Paragraph** block.
2. Enter the paragraph text.
3. Press Enter to start the next paragraph as its own block.
4. Select the words that need formatting. In the block toolbar, select **B** for bold, the italic control for italic, or the link control to add a link.
5. Select **Save**.

Gutendocs saves a plain paragraph back to your Markdown file as plain Markdown text, as [In Markdown](#in-markdown) describes. If you set the alignment, a drop cap, colors, or a font size, Gutendocs saves the paragraph as Gutenberg block markup instead, as [Options](#options) describes.

## In Markdown

Write one paragraph as plain text, with a blank line before and after it. Each paragraph becomes one Paragraph block:

```markdown
Run `gutendocs check` before you build the site. The command reports broken links and other problems in your files.
```

Within a paragraph, use these inline formats:

| Format | Markdown | Result |
| --- | --- | --- |
| Bold | `**bold**` | Marks a key term or important word. |
| Italic | `*italic*` | Adds light emphasis to a word or phrase. |
| Inline code | `` `gutendocs check` `` | Shows a command, file name, or value in code font. |
| Link | `[Heading](./heading.md)` | Links to another page with a relative `.md` path, or to an external page with its full URL. |
| Tooltip | `note:tooltip[Short explanation.]` | Adds a short explanation to the word before `:tooltip`. |
| Comment | `:comment[Note for reviewers]marked text:comment[]` | Marks text with a note that stays out of the built site. |

For a tooltip, write the word, then `:tooltip[...]`, with a single line of plain text between the brackets. Add `{icon=help}` directly after the closing bracket to change the icon. The accepted icon values are `info` (the default), `help`, `warning`, and `tip`. Escape a closing bracket inside the text as `\]`. For the full syntax and escaping rules, see [Markdown, directives, and markup](../../markdown-and-directives.md).

For a comment, write `:comment[note]`, the marked text, and `:comment[]`. The note and the marked text appear in Gutenberg and in `gutendocs preview`, and `gutendocs build` removes the note and keeps the marked text. Comments keep their inner bold, italic, code, links, and tooltips. A nested, overlapping, empty, or unmatched comment fails `gutendocs check`.

## Options

You write the text and its inline formatting the same way in both editors. Alignment, a drop cap, colors, and font size need Gutenberg block markup.

| Option | In Gutenberg | In Markdown | What it does |
| --- | --- | --- | --- |
| Alignment (`align`) | Alignment controls in the block toolbar | Block markup only | Aligns the paragraph to the left, center, or right. |
| Drop cap (`dropCap`) | **Drop cap** toggle under **Typography** in the **Block** settings sidebar | Block markup only | Shows the first letter large, at the start of the paragraph. |
| Text and background color | Color controls in the **Block** settings sidebar | Block markup only | Sets the color of the text or the background behind it. |
| Font size (`fontSize`) | Font size control under **Typography** in the **Block** settings sidebar | Block markup only | Sets the text size for the whole paragraph. |

The following block markup creates a centered paragraph with a drop cap. Replace the sentence with your paragraph text:

```markdown
<!-- wp:paragraph {"align":"center","dropCap":true} -->
<p class="has-text-align-center has-drop-cap">Write the paragraph text here.</p>
<!-- /wp:paragraph -->
```

Keep the values in the opening comment matching the classes on the `<p>` element. When you change a value manually, change the matching class as well, or change the setting in Gutenberg so the editor updates both parts together.

## Limits

When you write body text, keep these limits in mind:

- One paragraph holds one passage. Start a new paragraph for a new passage, and put section titles in a Heading block instead of making a paragraph bold.
- An image alone in a paragraph becomes an [Image](./image.md) block, not a Paragraph block. An image inside a sentence stays inline in the paragraph, as [Image](./image.md) describes.
- Plain Markdown covers only the text and its inline formatting. Alignment, a drop cap, colors, and a font size have no Markdown form, so Gutendocs stores that paragraph as Gutenberg block markup.
- A tooltip holds a single line of plain text. Put longer explanations in the paragraph itself. When the text needs to stand out, use a [Callout](../gutendocs/callout.md) instead.
- Comments are visible to anyone who can read the Markdown file or open the editor. Keep secrets out of comments in a shared repository.
