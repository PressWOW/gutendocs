---
# docs-goal: Show how to use Gutendocs Callout blocks (note, tip, warning, danger) in Gutenberg and Markdown directives.
# docs-audience: Writers and developers
# docs-proficiency: beginner
title: Callout
order: 200
parent: blocks/index
seo:
  description: Use the Gutendocs Callout block (gutendocs/callout) with note, tip, warning, and danger tones in Gutenberg and Markdown directives.
---

## What it is for

Use the Callout block (`gutendocs/callout`) to highlight notes, tips, warnings, or danger notices that readers should notice before running a command or changing a setting.

## Example

:::note[Before you start]
Back up your `gutendocs.json` before you change `paths.output` or custom post types.
:::

:::tip[Keyboard shortcut]
Press Ctrl+K or Cmd+K on any built page to open search.
:::

:::warning[Drafts and production]
Building with `--include-drafts` adds draft pages to the output. Do not upload that build to production.
:::

:::danger[Replacing files on your host]
Running `rsync --delete` removes files on your server that are not in the built folder. Run it with `--dry-run` first and read the list.
:::

## In Gutenberg

Insert a **Callout** block with `+`, choose the tone (`note`, `tip`, `warning`, or `danger`) and optional title in the block controls, and add paragraphs, lists, or code inside the body.

## In Markdown

Write a directive using `note`, `tip`, `warning`, or `danger` as the slug, with an optional title in brackets:

```md title="callouts.md"
:::note[Before you start]
Back up your `gutendocs.json` before you change `paths.output` or custom post types.
:::

:::tip[Keyboard shortcut]
Press Ctrl+K or Cmd+K on any built page to open search.
:::
```

You can also pass attributes as a single-line JSON object, such as `:::note {"tone":"warning","title":"Drafts and production"}`.

## Options

- `tone`: `note`, `tip`, `warning`, or `danger`. Using the tone name as the directive slug sets `tone` automatically.
- `title` (optional): short heading displayed at the top of the callout. Escape a literal closing bracket inside `[...]` with a backslash, as in `:::note[Setup\] guide]`.

## Limits

- Directive slugs are case-sensitive and must be lowercase (`:::note`, not `:::NOTE` or `:::info`). Unregistered or uppercase slugs render as plain text instead of a callout.
- Directives must start at column 0 and close with the same number of colons they opened with.
