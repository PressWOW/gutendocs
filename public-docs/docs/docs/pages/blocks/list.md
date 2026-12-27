---
# docs-goal: Show how to write and edit ordered and unordered List blocks (core/list) in Gutenberg and Markdown.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: List
order: 30
parent: blocks/index
seo:
  description: Use unordered and ordered List blocks (core/list) in Gutenberg and plain Markdown, including nested items and custom start numbers.
---

## What it is for

Use **List** (`core/list`) for bulleted or numbered items. For styled step-by-step procedures, see [Steps](steps.md).

## Example

- Edit pages visually in Gutenberg.
- Edit Markdown files directly:
  - Keep changes small for clean Git diffs.
  - Run `gutendocs check` before building.

1. Run `gutendocs check`.
2. Run `gutendocs build`.

## In Gutenberg

Click `+` to insert **List** (or type `- ` for bullets or `1. ` for numbers). Use the block toolbar to switch between unordered and ordered lists or to **Indent** and **Outdent** nested items. For numbered lists, set **Start value** in the **Block** sidebar.

![Gutenberg editor with a nested List block selected, showing bullet, numbered, indent, and outdent controls in the floating toolbar.](list-editor.png)

[Open full-size List editor screenshot](list-editor.png)

## In Markdown

```md title="list.md"
- Edit pages visually in Gutenberg.
- Edit Markdown files directly:
  - Keep changes small for clean Git diffs.
  - Run `gutendocs check` before building.

1. Run `gutendocs check`.
2. Run `gutendocs build`.
```

## Options

Plain Markdown supports unordered lists (`-`), ordered lists (`1.`), custom start numbers (such as `3.`), nested sub-lists, and inline formatting.

## Limits

Custom Gutenberg list styling (colors or typography overrides) saves as `<!-- wp:list ... -->` block markup so those settings are kept.
