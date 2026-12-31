---
# docs-prior-knowledge: Knows how to insert blocks in Gutenberg or edit a Markdown file in a Gutendocs project.
# docs-task: Format a block quotation with optional citation.
# docs-goal: Format a block quotation with optional citation.
# docs-scope: Fixed 6-section template with live example and current editor screenshot. Markdown > syntax, when adding a citation switches storage to block markup.
# docs-out-of-scope: Installing Gutendocs, general Gutenberg basics, or unrelated blocks.
title: Quote
order: 150
seo:
  description: Format a block quotation with the Quote block (core/quote). Use Markdown blockquote syntax for plain quotes, and switch to block markup when you add a citation or styling.
---

## What it does

The Quote block (`core/quote`) formats a block quotation, a passage that you quote from a source. An optional citation names that source under the quoted text.

When the words belong to a source and readers need to see them as a quotation, use a Quote block. For your own body text, use a [Paragraph](./paragraph.md). For a note that needs to stand out, use a [Callout](../gutendocs/callout.md).

## Example

The following quotation renders live on this page:

> Saving a page in Gutenberg updates its Markdown file. Publishing to your website is a separate step.

The editor screenshot shows a Quote block selected in Gutenberg. The quoted text is inside the block outline, the citation "Gutendocs authoring guide" is under the quoted text, and the breadcrumb at the bottom reads **Page** and **Quote**. The block toolbar is over the text before the quote.

![Gutenberg editor with a Quote block selected. The block shows quoted text with the citation Gutendocs authoring guide under it, the block toolbar is over the block, and the breadcrumb at the bottom reads Page and Quote.](./assets/quote-editor.png)

## In Gutenberg

Insert the block and enter the quotation:

1. Select **+** and insert the **Quote** block.
2. Enter the quoted text.
3. Optional: To add another paragraph inside the same quote, press Enter.
4. To add a citation, enter the source name in the citation field under the quoted text.
5. Select **Save**.

A plain quote with no citation and default styling saves back to your Markdown file with the `>` syntax, as [In Markdown](#in-markdown) describes. If you add a citation or change the styling, Gutendocs saves the quote as Gutenberg block markup instead, as [Options](#options) describes.

## In Markdown

Start each line of the quotation with `>` and one space. The following lines produce the example quote:

```markdown
> Saving a page in Gutenberg updates its Markdown file. Publishing to your website is a separate step.
```

Put a line that contains only `>` between paragraphs to keep two paragraphs in one quote:

```markdown
> First quoted paragraph.
>
> Second quoted paragraph.
```

The quoted text accepts inline bold, italic, code, and links, as the [Paragraph](./paragraph.md) page describes.

Markdown blockquote syntax has no citation field. When a quote needs a citation, write Gutenberg block markup instead. The following markup creates a quote with a citation. Replace the quoted text and the source name with your own:

```markdown
<!-- wp:quote -->
<blockquote class="wp-block-quote"><!-- wp:paragraph -->
<p>Quoted text.</p>
<!-- /wp:paragraph --><cite>Source name</cite></blockquote>
<!-- /wp:quote -->
```

Keep the quoted text inside the `<!-- wp:paragraph -->` markers and the citation inside `<cite>` after those markers. When you change the citation directly in the file, change only the text between `<cite>` and `</cite>`, or change it in Gutenberg so the editor updates the block for you.

## Options

The quoted text is the same in Gutenberg and in Markdown. In Markdown, the citation and styling need Gutenberg block markup.

| Option | In Gutenberg | In Markdown | What it does |
| --- | --- | --- | --- |
| Quoted text | Text inside the Quote block | Lines that start with `>` | Shows the quoted passage. The text can hold more than one paragraph and inline formatting. |
| Citation (`citation`) | Citation field under the quoted text | Block markup only, in `<cite>` after the quoted paragraphs | Names the source of the quotation under the quoted text. A citation switches storage to block markup. |
| Text alignment (`textAlign`) | Alignment controls in the block toolbar | Block markup only, as `"textAlign"` with the matching class on `<blockquote>` | Aligns the quote to the left, center, or right. Alignment other than the default switches storage to block markup. |
| Style (`className`) | Style controls in the **Block** settings sidebar | Block markup only, such as `"className":"is-style-plain"` with the matching class on `<blockquote>` | Picks the **Default** style or the **Plain** style without the quote border. A non-default style switches storage to block markup. |
| Text and background color, font size | Color and typography controls in the **Block** settings sidebar | Block markup only | Sets the color or font size for the whole quote. Custom colors and font sizes switch storage to block markup. |

That switch is exact: a plain quote stays in `>` syntax, and a quote with a citation, non-default alignment, a non-default style, or custom colors or font size is stored as `<!-- wp:quote -->` block markup. You can edit that markup as text, and Gutenberg opens it as a Quote block again.

## Limits

When you format a quotation, keep these limits in mind:

- Markdown `>` syntax covers only the quoted text. It has no place for a citation, so a quote with a citation is always stored as `<!-- wp:quote -->` block markup.
- Plain Markdown has no quote styling. Alignment, the **Plain** style, colors, and font sizes have no `>` form, so Gutendocs stores a styled quote as block markup.
- A Quote block is for words from a source. Highlighted text of your own belongs in a [Paragraph](./paragraph.md) or a [Callout](../gutendocs/callout.md), so readers do not read your words as a quotation.
- A citation holds only the name of the source. A longer explanation belongs in a paragraph after the quote, where readers can follow links and formatting in full.
