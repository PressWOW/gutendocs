---
# docs-goal: Show how Spacer blocks (core/spacer) add vertical spacing in Gutenberg and block markup.
# docs-audience: Writers and developers
# docs-proficiency: intermediate
title: Spacer
order: 180
parent: blocks/index
seo:
  description: Use the Spacer block (core/spacer) in Gutenberg and block markup to add vertical space between blocks.
---

## What it is for

Use the Spacer block (`core/spacer`) to add explicit empty vertical space between two blocks when default theme spacing is too tight, such as on a landing page.

## Example

Text above the spacer.

<!-- wp:spacer {"height":"32px"} -->
<div style="height:32px" aria-hidden="true" class="wp-block-spacer"></div>
<!-- /wp:spacer -->

Text below the spacer.

## In Gutenberg

Insert a **Spacer** block with `+` and drag its bottom handle or set an exact height in the Block settings sidebar.

## As block markup in the file

Markdown has no spacing element, so Gutendocs saves Spacer as balanced `<!-- wp:spacer ... --> ... <!-- /wp:spacer -->` block markup:

```md title="spacer.md"
<!-- wp:spacer {"height":"32px"} -->
<div style="height:32px" aria-hidden="true" class="wp-block-spacer"></div>
<!-- /wp:spacer -->
```

## Options

- Exact height in `px`, `em`, `rem`, or viewport units configured in Gutenberg.
- Renders with `aria-hidden="true"` so screen readers ignore it.

## Limits

- Avoid scattering Spacer blocks through ordinary documentation articles; adjust theme spacing in `theme.json` or CSS if you want consistent spacing across all pages.
- Keep the height attribute in the comment and the inline `style` matching when editing by hand.
