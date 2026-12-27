---
# docs-goal: Show how to use Gutendocs Callout blocks (note, tip, warning, danger) in Gutenberg and Markdown directives.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: Callout
order: 200
parent: blocks/index
seo:
  description: Use the Gutendocs Callout block (gutendocs/callout) with note, tip, warning, and danger tones in Gutenberg and Markdown directives.
---

## What it is for

Use **Callout** (`gutendocs/callout`) to highlight notes, tips, warnings, or danger notices that readers should see before running a command or changing a setting.

## Example

:::note[Before you start]
Back up your `gutendocs.json` before you change `paths.output` or custom post types.
:::

:::tip[Keyboard shortcut]
Press `Ctrl+K` or `Cmd+K` on any built page to open search.
:::

:::warning[Drafts and production]
Building with `--include-drafts` adds draft pages to the output. Do not upload that build to production.
:::

:::danger[Replacing files on your host]
Running `rsync --delete` removes files on your server that are not in the built folder. Run it with `--dry-run` first and check the list.
:::

## In Gutenberg

Click `+` to insert **Callout**, open the tone dropdown in the block toolbar to choose **Note**, **Tip**, **Warning**, or **Danger**, type the optional title and body text, and click **Save**.

![Gutenberg editor with Callout blocks open and the toolbar tone menu showing Note, Tip, Warning, and Danger.](callout-editor.png)

[Open full-size Callout editor screenshot](callout-editor.png)

## In Markdown

Use the tone name (`note`, `tip`, `warning`, or `danger`) as the directive slug with an optional title in square brackets — this is the shortest form and sets `tone` automatically:

```md title="callouts.md"
:::note[Before you start]
Back up your `gutendocs.json` before you change `paths.output` or custom post types.
:::

:::tip[Keyboard shortcut]
Press `Ctrl+K` or `Cmd+K` on any built page to open search.
:::
```

## Options

- `tone`: `note`, `tip`, `warning`, or `danger` (prefer the matching slug shorthand over JSON attributes).
- `title` (optional): short heading at the top of the callout. Escape a literal closing bracket inside `[...]` as `\]`.

## Limits

Directive slugs must be lowercase (`:::note`, not `:::NOTE` or `:::info`); unknown slugs render as plain text. Directives must start at column 0 and close with the same colon count they opened with.
