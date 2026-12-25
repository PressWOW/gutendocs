---
# docs-goal: Show how Buttons blocks (core/buttons) render link buttons in Gutenberg and block markup.
# docs-audience: Writers and developers
# docs-proficiency: intermediate
title: Buttons
order: 160
parent: blocks/index
seo:
  description: Use the Buttons block (core/buttons) in Gutenberg and block markup for prominent action links.
---

## What it is for

Use the Buttons block (`core/buttons`) with nested Button items (`core/button`) for prominent navigation actions, such as a primary next step on a landing page.

## Example

<!-- wp:buttons -->
<div class="wp-block-buttons"><!-- wp:button -->
<div class="wp-block-button"><a class="wp-block-button__link wp-element-button" href="../getting-started/index.md">Get started</a></div>
<!-- /wp:button --></div>
<!-- /wp:buttons -->

## In Gutenberg

Insert a **Buttons** block with `+`, type the button label directly inside the button, and click the link icon in the toolbar to set the destination URL or page link. Click `+` beside the button to add another button to the row.

## As block markup in the file

Markdown has no syntax for styled buttons, so Gutendocs saves them as balanced `<!-- wp:buttons -->` and `<!-- wp:button -->` block markup:

```md title="buttons.md"
<!-- wp:buttons -->
<div class="wp-block-buttons"><!-- wp:button -->
<div class="wp-block-button"><a class="wp-block-button__link wp-element-button" href="../getting-started/index.md">Get started</a></div>
<!-- /wp:button --></div>
<!-- /wp:buttons -->
```

## Options

- Multiple buttons in one row, horizontal justification, wrap behavior, and Fill or Outline styles in Gutenberg.
- Relative `.md` links in `href` are validated by `gutendocs check` and rewritten to final page URLs during `gutendocs build`.

## Limits

- Use Buttons for navigation links, not for form submissions. Do not point buttons at `/wp-admin/` or other WordPress backend endpoints; the build rejects those URLs.
- Keep the balanced block comments and wrapper markup intact when editing by hand.
