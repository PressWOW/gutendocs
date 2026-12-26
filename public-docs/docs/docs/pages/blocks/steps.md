---
# docs-goal: Show how to use Gutendocs Steps blocks (steps) for numbered procedures in Gutenberg and directives.
# docs-audience: Writers and developers
# docs-proficiency: beginner
title: Steps
order: 220
parent: blocks/index
seo:
  description: Use the Gutendocs Steps block (gutendocs/steps) to format ordered procedures in Gutenberg and Markdown directives.
---

## What it is for

Use the Steps block (`gutendocs/steps`) when readers must follow a sequence of actions in order. The built page keeps standard ordered-list numbering and semantics for screen readers.

## Example

:::steps
1. Create the project with `gutendocs init mysite`.
2. Write your first page in `docs/pages/index.md`.
3. Edit it with `gutendocs edit`.
4. Export static HTML with `gutendocs build` (or `gutendocs build --output <folder>`) and transfer the built folder to your host.
:::

## In Gutenberg

Insert a **Steps** block with `+` and edit the ordered list inside it. Press `Enter` to add the next step.

## In Markdown

Wrap a single ordered Markdown list in `:::steps`:

```md title="steps.md"
:::steps
1. Create the project with `gutendocs init mysite`.
2. Write your first page in `docs/pages/index.md`.
:::
```

## Options

- Standard inline formatting, code spans, and links work inside each step item.
- No block attributes are required on `steps`.

## Limits

- `steps` accepts only a single ordered list (`core/list`) inside it. For free-form numbered sections with large code blocks or screenshots between steps, use numbered `##` headings instead.
