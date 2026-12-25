---
# docs-goal: Show how to insert a thematic Separator block (core/separator) in Gutenberg and Markdown.
# docs-audience: Writers and developers
# docs-proficiency: beginner
title: Separator
order: 70
parent: blocks/index
seo:
  description: Use the Separator block (core/separator) in Gutenberg and Markdown thematic breaks.
---

## What it is for

Use the Separator block (`core/separator`) when you need an explicit visual break between distinct parts of a page. Prefer headings (`##`) over separators for normal section breaks.

## Example

Text before the separator.

<!-- wp:separator -->
<hr class="wp-block-separator has-alpha-channel-opacity"/>
<!-- /wp:separator -->

Text after the separator.

## In Gutenberg

Insert a **Separator** block with `+` or type `---` on a new line.

## In Markdown

A plain separator round-trips losslessly as a Markdown thematic break (`---`) with blank lines around it:

```md title="separator.md"
Text before the separator.

---

Text after the separator.
```

## Options

- In Gutenberg, the Block settings sidebar offers visual styles (such as Default, Wide Line, or Dots) and color controls.

## Limits

- Plain `---` is also the YAML frontmatter delimiter at the very top of a file. Always keep a blank line above and below a body separator so it is never confused with a setext heading underline.
- Choosing a non-default separator style or color in Gutenberg persists the block as `<!-- wp:separator ... -->` markup instead of plain `---`.
