---
# docs-goal: Show how Group layout blocks (core/group) wrap Markdown inside Gutenberg block markup.
# docs-audience: Writers and developers
# docs-proficiency: intermediate
title: Group
order: 140
parent: blocks/index
seo:
  description: Use the Group block (core/group) in Gutenberg and Markdown to group related blocks inside a layout container.
---

## What it is for

Use the Group block (`core/group`) to group several blocks into a shared container with common layout, padding, border, or background styling.

## Example

<!-- wp:group {"layout":{"type":"constrained"}} -->
<div class="wp-block-group">

### Grouped section

This heading and paragraph stay inside a single Group container while still being written as plain Markdown.

</div>
<!-- /wp:group -->

## In Gutenberg

Insert a **Group** block with `+`, choose a layout variation (Group, Row, Stack, or Grid), and add inner blocks inside it. Adjust spacing, border, or background in the Block settings sidebar.

## As block markup in the file

Markdown has no container syntax for groups, so the `.md` file keeps balanced Gutenberg block markup (`<!-- wp:group ... --> ... <!-- /wp:group -->`). Keep the wrapper tags on their own lines so plain Markdown can sit cleanly inside:

```md title="group.md"
<!-- wp:group {"layout":{"type":"constrained"}} -->
<div class="wp-block-group">

### Grouped section

This paragraph is edited as Markdown and stored as Markdown.

</div>
<!-- /wp:group -->
```

## Options

- Layout types (`constrained`, `flex` for Row/Stack, `grid`), padding, margin, borders, and semantic wrapper tag (`div`, `section`, `aside`, `article`) in Gutenberg's Block settings sidebar.

## Limits

- Keep opening and closing block comments balanced and leave wrapper tags on their own lines when mixing inner Markdown.
- Untouched Group blocks keep their exact source bytes on save.
