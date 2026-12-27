---
# docs-goal: Show how collapsible Details blocks (core/details) work in Gutenberg and block markup.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: Details
order: 170
parent: blocks/index
seo:
  description: Use the Details block (core/details) in Gutenberg and block markup for collapsible disclosure sections.
---

## What it is for

Use **Details** (`core/details`) for optional background notes, long command output, or FAQ answers that readers expand on demand.

## Example

<!-- wp:details -->
<details class="wp-block-details"><summary>What files does gutendocs init create?</summary><!-- wp:paragraph -->
<p><code>gutendocs init</code> creates <code>docs/pages/index.md</code>, <code>docs/posts/</code>, and <code>.gitignore</code>.</p>
<!-- /wp:paragraph --></details>
<!-- /wp:details -->

## In Gutenberg

Click `+` to insert **Details**, type the summary line, add paragraphs or code blocks inside the expandable area below it, and optionally toggle **Open by default** in the **Block** sidebar before clicking **Save**.

![Gutenberg editor with a Details block selected showing the summary line, inner paragraph, and the Open by default toggle in the Block settings sidebar.](details-editor.png)

[Open full-size Details editor screenshot](details-editor.png)

## As block markup in the file

Gutendocs saves Details as `<!-- wp:details -->` block markup using standard HTML `<details>` and `<summary>` elements (no JavaScript required) with nested Gutenberg blocks inside:

```md title="details.md"
<!-- wp:details -->
<details class="wp-block-details"><summary>Show example output</summary><!-- wp:paragraph -->
<p>Checked 12 documents. 0 errors, 0 warnings.</p>
<!-- /wp:paragraph --></details>
<!-- /wp:details -->
```

## Options

Toggle **Open by default** in the **Block** sidebar (adds `"showContent": true` and `open` on `<details>`).

## Limits

Do not hide required instructions or headings that belong in the page's table of contents inside a closed Details block. Because Details uses `<details><summary>...</summary>`, write inner content as nested Gutenberg blocks (such as `<!-- wp:paragraph -->`) rather than raw Markdown.
