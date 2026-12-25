---
# docs-goal: Show how collapsible Details blocks (core/details) work in Gutenberg and block markup.
# docs-audience: Writers and developers
# docs-proficiency: beginner
title: Details
order: 170
parent: blocks/index
seo:
  description: Use the Details block (core/details) in Gutenberg and block markup for collapsible disclosure sections.
---

## What it is for

Use the Details block (`core/details`) for optional background notes, long outputs, or FAQ answers that readers can expand on demand without cluttering the page.

## Example

<!-- wp:details -->
<details class="wp-block-details"><summary>What files does gutendocs init create?</summary>

`gutendocs init` creates `gutendocs.json`, `docs/pages/index.md`, `docs/posts/`, `.agents/skills/gutendocs/SKILL.md`, and `.gitignore`.

</details>
<!-- /wp:details -->

## In Gutenberg

Insert a **Details** block with `+`, type the visible summary label on the top line, and add paragraphs, lists, or code blocks inside the expandable area below it.

## As block markup in the file

Markdown has no native disclosure syntax, so Gutendocs saves Details as balanced `<!-- wp:details -->` block markup using standard HTML `<details>` and `<summary>` elements. Plain Markdown works inside the body:

```md title="details.md"
<!-- wp:details -->
<details class="wp-block-details"><summary>Show example output</summary>

Checked 12 documents. 0 errors, 0 warnings.

</details>
<!-- /wp:details -->
```

## Options

- Toggle **Open by default** in Gutenberg's Block settings sidebar (adds `"showContent": true` and the `open` attribute on `<details>`).
- Works natively in browsers without JavaScript.

## Limits

- Do not hide required instructions or headings that need to appear in the page's table of contents inside a closed Details block.
- Keep the balanced block comments and `<details>`/`<summary>` tags intact when editing by hand.
