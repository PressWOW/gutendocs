---
# docs-goal: Show how to use Gutendocs Steps blocks (steps) for numbered procedures in Gutenberg and directives.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: Steps
order: 220
parent: blocks/index
seo:
  description: Use the Gutendocs Steps block (gutendocs/steps) to format ordered procedures in Gutenberg and Markdown directives.
---

## What it is for

Use **Steps** (`gutendocs/steps`) for a short sequence of actions that run in order. Built pages keep semantic ordered-list numbering for screen readers.

## Example

:::steps
1. Create the starter project with `gutendocs init my-docs`.
2. Open the local editor with `gutendocs edit`.
3. Export static HTML with `gutendocs build` and upload `dist/` to your host.
:::

## In Gutenberg

Click `+` to insert **Steps**, type the first item in the numbered list, press `Enter` for each next step, and click **Save**.

![Gutenberg editor with a Steps block selected showing a three-step my-docs workflow and block toolbar.](steps-editor.png)

[Open full-size Steps editor screenshot](steps-editor.png)

## In Markdown

Wrap a single ordered Markdown list in `:::steps`:

```md title="steps.md"
:::steps
1. Create the starter project with `gutendocs init my-docs`.
2. Open the local editor with `gutendocs edit`.
3. Export static HTML with `gutendocs build` and upload `dist/` to your host.
:::
```

## Options

Inline formatting, code spans, and links work inside each step. No attributes are required on `:::steps`.

## Limits

`:::steps` accepts only one ordered list inside it. For longer procedures with code blocks or screenshots between steps, use numbered `##` headings instead.
