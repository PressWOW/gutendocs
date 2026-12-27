---
# docs-goal: Show how to write Buttons and Button blocks (core/buttons, core/button) with ::button and :::buttons Markdown directives and when block markup is used instead.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs layout blocks
title: Buttons
order: 160
parent: blocks/index
seo:
  description: Use Buttons and Button blocks (core/buttons, core/button) in Markdown with ::button and :::buttons or in Gutenberg for prominent action links.
---

## What it is for

Use **Buttons** (`core/buttons`) and **Button** (`core/button`) for prominent navigation links, such as a primary action on a landing page. Buttons link to pages; they are not form submissions.

## Example

A standalone button (`::button`) sits on its own row, and a button group (`:::buttons`) places multiple buttons side by side:

::button [Get started](../getting-started/index.md)

:::buttons
::button [Get started](../getting-started/index.md)
::button [Authoring guide](../authoring/index.md)
:::

## In Gutenberg

1. Click `+` and insert **Buttons**.
2. Type the button label and click the **Link** icon in the block toolbar to set the URL.
3. Click `+` beside a button to add another button to the row.
4. Click **Save** (`Ctrl+S` or `Cmd+S`).

![Gutenberg editor with a Buttons block containing Get started and Authoring guide side by side, showing the button toolbar and Block settings sidebar.](buttons-editor.png)

[Open full-size Buttons editor screenshot](buttons-editor.png)

One default linked button saves as `::button [Label](url)`. Adding a second button in Gutenberg upgrades it to `:::buttons` on save.

## In Markdown

Write a single linked button with two colons (`::button`, not `:::button`):

```md title="One button"
::button [Get started](../getting-started/index.md)
```

Place several buttons in one row inside `:::buttons`:

```md title="Two buttons"
:::buttons
::button [Get started](../getting-started/index.md)
::button [Authoring guide](../authoring/index.md)
:::
```

Inside `:::group` or `:::column`, a standalone `::button [Label](url)` keeps two colons. Relative `.md` links are validated by `gutendocs check` and rewritten by `gutendocs build`.

## Options

The button label supports inline formatting (`**bold**`, `*italic*`, `` `code` ``) and optional link titles (`[Label](url "Title")`). `:::buttons` accepts no `[...]` title or `{...}` attributes and holds only `::button` lines (or styled `<!-- wp:button -->` blocks).

## Limits

Buttons without a link, or buttons with `target`/`rel`, the **Outline** style, custom colors, widths, line breaks, or custom classes save as Gutenberg block markup (`<!-- wp:button -->` / `<!-- wp:buttons -->`) with wrapper tags on their own lines. Empty labels, empty URLs, reference links, extra text after the link, and WordPress backend URLs (such as `/wp-admin/`) fail validation.
