---
# docs-prior-knowledge: Knows how to insert blocks in Gutenberg or edit a Markdown file in a Gutendocs project.
# docs-task: Add one or more styled link buttons.
# docs-goal: Add one or more styled link buttons.
# docs-scope: Fixed 6-section template with live example and current editor screenshot. ::button standalone, :::buttons group, relative .md links, when styles switch to block markup.
# docs-out-of-scope: Installing Gutendocs, general Gutenberg basics, or unrelated blocks.
title: Buttons
order: 20
seo:
  description: Add one or more styled link buttons with the Buttons block. Write a standalone button or a button group as a directive, and use block markup for custom styles.
---

## What it does

Buttons (`core/buttons`) holds one or more Button blocks (`core/button`). Each button shows a short label and opens a link when a reader selects it.

When a page needs one clear next step, such as starting a guide or opening a reference page, use a button. Use a normal text link inside a sentence instead, because a button draws attention away from the text around it.

A single button is still inside a Buttons parent block. Gutendocs handles that parent for you in Markdown, so you write one line for a single button and a small group only when you need more than one button side by side.

## Example

This standalone button links to Getting started:

::button [Get started](../../../getting-started/index.md)

This group links to two sections of the documentation:

:::buttons
::button [Get started](../../../getting-started/index.md)
::button [Read the guides](../../../guides/index.md)
:::

The editor screenshot shows the same kind of group in Gutenberg. The Buttons parent block is selected, and the **Block** settings sidebar lists its two buttons.

![Gutenberg editor with a selected Buttons block that holds two blue buttons labeled Get started and Authoring guide. The Block settings sidebar lists both buttons, and the breadcrumb at the bottom reads Page and Buttons.](./assets/buttons-editor.png)

## In Gutenberg

Follow these steps to add buttons in Gutenberg:

1. Place the cursor where the buttons belong.
2. Open the block inserter, search for **Buttons**, and select it. One empty button appears.
3. Enter the label for the button.
4. Select the button, then, in the block toolbar, select **Link** and enter the destination. For a page in your project, select the page instead of entering a path.
5. To add another button, select the **Buttons** parent block, then, inside the group, select the add (+) button and enter the label and link for the new button. The breadcrumb at the bottom of the editor reads **Page / Buttons** when the parent is selected and **Page / Buttons / Button** when a single button is selected.

When you finish, select **Save**.

With default settings, Gutendocs saves a single button as one `::button` line and a group as a `:::buttons` group. If you change a style setting, such as the Outline style, a color, or a fixed width, Gutendocs saves that button as Gutenberg block markup instead, as [In directive](#in-directive) describes.

## In directive

Write a single button as `::button`, one space, and one Markdown link on its own line:

```markdown
::button [Get started](../../../getting-started/index.md)
```

Write two or more buttons as a group. Open the group with `:::buttons`, add one `::button` line for each button, and close the group with `:::`:

```markdown
:::buttons
::button [Get started](../../../getting-started/index.md)
::button [Read the guides](../../../guides/index.md)
:::
```

Start every directive at the beginning of a line. A standalone `::button` needs no closing line, and it works on its own or directly inside a `:::group` or `:::column` container.

The label is the link text, and the URL is the link destination. You can format the label with bold, italic, or inline code, and you can add an optional link title after the URL:

```markdown
::button [**Get** started](../../../getting-started/index.md "Start here")
::button [Spaced URL](<./my docs/intro.md>)
```

Write a destination for a page in your project as a relative `.md` path from the current file, as in the examples here. `gutendocs check` reports a path that does not resolve, a link to an unpublished page, and an anchor that does not exist. Gutendocs rewrites a valid relative `.md` link to the page URL when you preview or build the site. An absolute URL, such as `https://example.com/docs`, and a same-page anchor, such as `#example`, pass through unchanged.

When a button needs a setting that the directive cannot express, use Gutenberg block markup. The most common reasons are an Outline style, a text or background color, a fixed width, opening the link in a new tab, a `rel` value, a custom CSS class, a line break in the label, or a button with no link. An unlinked button and a button that runs an action instead of opening a link (`"tagName": "button"`) also need block markup.

For example, the following block markup creates a button with the Outline style. Replace `Read the guides` and `../../../guides/index.md` with your label and destination:

```markdown
<!-- wp:buttons -->
<div class="wp-block-buttons"><!-- wp:button {"className":"is-style-outline"} -->
<div class="wp-block-button is-style-outline"><a class="wp-block-button__link wp-element-button" href="../../../guides/index.md">Read the guides</a></div>
<!-- /wp:button --></div>
<!-- /wp:buttons -->
```

A styled button can be in a `:::buttons` group next to plain `::button` lines. When the whole group needs a layout setting, such as centered alignment stored on the parent, write the full `<!-- wp:buttons -->` group as block markup.

## Options

A plain button has a label and a destination. Every other setting needs block markup.

| Option | In a directive | In Gutenberg | Values |
| --- | --- | --- | --- |
| Label | Link text in `::button [Label](url)` | Text inside the button | Short plain text. Bold, italic, and inline code are allowed. |
| URL | Link destination in `[Label](url)` | **Link** in the block toolbar | A relative `.md` path, an absolute URL, or a `#anchor`. The URL must not be empty. |
| Link title | Optional `"Title"` after the URL | No field in the link control | Text for the link `title` attribute. Most buttons do not need one. |
| Style, color, and width | Not available | **Styles** and color controls in the **Block** settings sidebar, and the width control on the button | Outline style, text and background colors, and fixed widths save as Gutenberg block markup. |
| Link behavior | Not available | **Open in new tab** in the link control | Opening in a new tab, a `rel` value, a custom CSS class, an unlinked button, and `"tagName": "button"` save as Gutenberg block markup. |

## Limits

- Never write `:::button`. A button is a single-line directive, so it always takes two colons. Three or more colons on a button fails validation and reports the `::button` form.
- One `::button` line holds exactly one inline link. An empty label, an empty URL, a reference-style link, a second link, and text after the link all fail `gutendocs check`.
- Do not put a `:tooltip[...]` span inside a button label or link. You can put a `:comment[...]` span inside the label, and Gutendocs keeps it in the source without publishing the note.
- `:::buttons` accepts only buttons. Put text and other blocks before or after the group, and give the group no `[Title]` or `{...}` attributes.
- A directive button always opens a link. For a button that runs an action, use block markup with `"tagName": "button"` and add the behavior outside the Markdown file.
