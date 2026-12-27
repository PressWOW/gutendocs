---
# docs-goal: Show how to write Buttons and Button blocks (core/buttons, core/button) with ::button and :::buttons Markdown directives and when to use Gutenberg block markup instead.
# docs-audience: Writers and developers
# docs-proficiency: intermediate
title: Buttons
order: 160
parent: blocks/index
seo:
  description: Use Buttons and Button blocks (core/buttons, core/button) in Markdown with ::button and :::buttons or in Gutenberg for prominent action links.
---

## What it is for

Use a button for a prominent navigation link, such as the next step on a landing page. In Markdown, write one linked button as `::button [Label](url)` with no wrapper. Write several buttons together inside `:::buttons`.

Buttons are for navigation links, not form submissions.

## Example

::button [Get started](../getting-started/index.md)

:::buttons
::button [Get started](../getting-started/index.md)
::button [Authoring guide](../authoring/index.md)
:::

Both examples on this page are live. The first line renders as one button in its own Buttons row, and the second renders as two buttons in one row.

## In Gutenberg

Insert a **Buttons** block with `+`, type the label inside the button, and set the link with the link icon in the toolbar. Click `+` beside a button to add another button to the row.

A plain linked button saves back to Markdown: one button on its own saves as `::button [Label](url)`, and a set you wrote as `:::buttons` keeps that form. Adding a second button to a standalone `::button` in Gutenberg upgrades it to `:::buttons` on save.

## In Markdown

Write the label and destination as one inline Markdown link after `::button` and a space:

```md title="One button"
::button [Get started](../getting-started/index.md)
```

Group several buttons by placing one `::button` line per button inside `:::buttons`:

```md title="Two buttons"
:::buttons
::button [Get started](../getting-started/index.md)
::button [Authoring guide](../authoring/index.md)
:::
```

Inside `:::group` or `:::column`, a standalone `::button [Label](url)` still uses two colons and does not change the colon count of the container around it.

The label can use inline formatting such as `**bold**`, `*italic*`, or `` `code` ``, and the link can carry a title, as in `[Label](url "Title")`. Destinations with spaces use the `<url>` form. Relative `.md` links are checked by `gutendocs check` and rewritten to final page URLs by `gutendocs build`, on the same terms as plain Markdown links.

Write `::button`, not `:::button`. The longer form is an error, and the message points you to `::button [Label](url)`.

## Options

- `:::buttons` has no title or attribute tail: write it without `[...]` or `{...}` after it.
- `:::buttons` accepts only `::button` lines (and styled `<!-- wp:button -->` blocks) directly inside it. Put other content outside the container.

## Limits

- The directive covers linked buttons with default styling only. Use Gutenberg block markup instead when the button has no link, or needs `target` or `rel`, a `button` tag instead of a link, the **Outline** style, colors, a set width, a line break in the label, or a custom class. A styled `<!-- wp:button -->` block can sit inside `:::buttons`, and `::button` lines can sit inside a styled `<!-- wp:buttons -->` wrapper.
- Empty labels, empty URLs, reference-style links, more than one link on the line, and text after the link are errors. Fix the line to one `[Label](url)` link.
- Do not point buttons at `/wp-admin/` or other WordPress backend endpoints. The build rejects those URLs.
- Keep any block markup you use balanced and leave its wrapper tags on their own lines.
