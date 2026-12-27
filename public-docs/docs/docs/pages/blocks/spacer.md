---
# docs-goal: Show how Spacer blocks (core/spacer) add vertical spacing in Gutenberg and block markup.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: Spacer
order: 180
parent: blocks/index
seo:
  description: Use the Spacer block (core/spacer) in Gutenberg and block markup to add vertical space between blocks.
---

## What it is for

Use **Spacer** (`core/spacer`) to add explicit vertical space between two blocks when default theme spacing is too tight, such as on a landing page.

## Example

Text above the spacer.

<!-- wp:spacer {"height":"32px"} -->
<div style="height:32px" aria-hidden="true" class="wp-block-spacer"></div>
<!-- /wp:spacer -->

Text below the spacer.

## In Gutenberg

Click `+` to insert **Spacer**, then drag its bottom handle or set an exact **Height** in the **Block** sidebar before clicking **Save**.

![Gutenberg editor with a Spacer block selected between two paragraphs, showing the draggable height handle and Height control in the Block settings sidebar.](spacer-editor.png)

[Open full-size Spacer editor screenshot](spacer-editor.png)

## As block markup in the file

```md title="spacer.md"
<!-- wp:spacer {"height":"32px"} -->
<div style="height:32px" aria-hidden="true" class="wp-block-spacer"></div>
<!-- /wp:spacer -->
```

## Options

Set height in `px`, `em`, `rem`, or viewport units in Gutenberg. The rendered element carries `aria-hidden="true"` so screen readers skip it.

## Limits

Avoid scattering Spacer blocks through regular documentation pages; adjust theme spacing in `theme.json` or CSS for consistent spacing across the site. Keep the height in the comment and inline `style` matching when editing by hand.
