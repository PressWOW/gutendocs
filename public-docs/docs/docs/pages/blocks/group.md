---
# docs-goal: Show how to write a Group block (core/group) with the :::group Markdown directive and when to use Gutenberg block markup instead.
# docs-audience: Writers and developers
# docs-proficiency: intermediate
title: Group
order: 140
parent: blocks/index
seo:
  description: Use the Group block (core/group) in Markdown with :::group or in Gutenberg to group related blocks inside a layout container.
---

## What it is for

Use the Group block (`core/group`) to keep several blocks in one container. In Markdown, write the group with `:::group` when the blocks need to stay together without extra styling.

## Example

:::group
### Grouped section

This heading and paragraph sit inside one Group container and are still plain Markdown.
:::

## In Gutenberg

Insert a **Group** block with `+` and add blocks inside it. A plain group with the default layout saves back to Markdown as `:::group`.

## In Markdown

Open with `:::group` on its own line and close with `:::` on its own line. Write normal Markdown between the two lines:

```md title="group.md"
:::group
### Grouped section

This heading and paragraph sit inside one Group container and are still plain Markdown.
:::
```

Nest groups by giving the outer group more colons than the inner group:

```md title="Nested groups"
::::group
Outer text.

:::group
Inner text.
:::
::::
```

The example at the top of this page is a live `:::group`, so you can see the rendered container.

## Options

- The Markdown form always uses the default Group layout (`constrained`). It has no title or attribute tail: write `:::group`, not `:::group[Title]` or `:::group {...}`.

## Limits

- Use Gutenberg block markup instead of the directive when you need a Row, Stack, or Grid layout, a semantic tag such as `section` or `aside`, custom padding, margin, borders, background, or any other non-default setting. Keep that markup balanced and leave the wrapper tags on their own lines:

```md title="Styled group stays as block markup"
<!-- wp:group {"layout":{"type":"flex","flexWrap":"nowrap"}} -->
<div class="wp-block-group">
Markdown inside the group.
</div>
<!-- /wp:group -->
```

- An empty `:::group` is valid and round-trips as an empty container.
- Untouched Group blocks keep their exact source bytes on save, whether they use the directive or block markup.
