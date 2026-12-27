---
# docs-goal: Show how to write a Group block (core/group) with the :::group Markdown directive and when Gutenberg block markup is used instead.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs layout blocks
title: Group
order: 140
parent: blocks/index
seo:
  description: Use the Group block (core/group) in Markdown with :::group or in Gutenberg to keep related blocks inside one layout container.
---

## What it is for

Use **Group** (`core/group`) to keep related blocks inside one container.

## Example

:::group
**Grouped section**

This lead-in and paragraph sit inside one Group container and remain plain Markdown.
:::

## In Gutenberg

1. Click `+`, insert **Group**, and choose the default **Group** layout.
2. Add blocks inside the container.
3. Click **Save** (`Ctrl+S` or `Cmd+S`).

![Gutenberg editor with a Group block selected containing text blocks, showing the block toolbar and layout controls in the Block settings sidebar.](group-editor.png)

[Open full-size Group editor screenshot](group-editor.png)

## In Markdown

Open with `:::group` and close with `:::` on their own lines. The example above comes from:

```md title="group.md"
:::group
**Grouped section**

This lead-in and paragraph sit inside one Group container and remain plain Markdown.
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

## Options

The `:::group` directive uses the default constrained Group layout and accepts no `[...]` title or `{...}` attributes. An empty `:::group` is valid.

## Limits

Row, Stack, or Grid layouts, semantic HTML tags (`section`, `aside`), padding, borders, or backgrounds save as Gutenberg block markup (`<!-- wp:group ... -->`) with wrapper tags on their own lines:

```md title="Styled group stays as block markup"
<!-- wp:group {"layout":{"type":"flex","flexWrap":"nowrap"}} -->
<div class="wp-block-group">

Markdown inside the group.

</div>
<!-- /wp:group -->
```
