---
# docs-goal: Show how to insert a thematic Separator block (core/separator) in Gutenberg and Markdown.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: Separator
order: 70
parent: blocks/index
seo:
  description: Use the Separator block (core/separator) in Gutenberg and Markdown thematic breaks.
---

## What it is for

Use **Separator** (`core/separator`) for an explicit visual divider between distinct parts of a page. Prefer headings (`##`) for normal section breaks.

## Example

Text before the separator.

---

Text after the separator.

## In Gutenberg

Click `+` to insert **Separator** (or type `---` on a new line). Use the **Block** sidebar to pick styles (such as Default, Wide Line, or Dots) or colors, then click **Save**.

![Gutenberg editor with a Separator block selected between two paragraphs, showing visual style controls in the Block settings sidebar.](separator-editor.png)

[Open full-size Separator editor screenshot](separator-editor.png)

## In Markdown

Write `---` with a blank line above and below it (keeping a blank line above prevents Markdown from reading `---` as a heading underline, and keeps it distinct from YAML frontmatter at the top of the file):

```md title="separator.md"
Text before the separator.

---

Text after the separator.
```

## Options

A plain default separator saves as `---`.

## Limits

Choosing a non-default style or color in Gutenberg saves the block as `<!-- wp:separator ... -->` markup so that style is preserved.
