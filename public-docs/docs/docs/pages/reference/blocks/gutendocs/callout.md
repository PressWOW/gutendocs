---
# docs-prior-knowledge: Knows how to insert blocks in Gutenberg or edit a Markdown file in a Gutendocs project.
# docs-task: Highlight a note, tip, warning, or danger message in Gutenberg or Markdown.
# docs-goal: Highlight a note, tip, warning, or danger message in Gutenberg or Markdown.
# docs-scope: Fixed 6-section template with live example and current editor screenshot. note, tip, warning, danger tones, optional [Title], JSON vs bracket syntax.
# docs-out-of-scope: Installing Gutendocs, general Gutenberg basics, or unrelated blocks.
title: Callout
order: 10
seo:
  description: Highlight a note, tip, warning, or danger message with the Gutendocs Callout block, using four tones, an optional title, and the bracket or JSON directive form.
---

## What it does

The Callout block (`gutendocs/callout`) sets a short message apart from the body text so readers see it before they act on the surrounding steps. A colored bar and background mark the message, and a bold title line states what kind of message it is.

Pick the tone that matches the message:

- **Note** for context that helps readers understand a step but does not change what they do.
- **Tip** for a shortcut or a practice that gives a better result.
- **Warning** for an action that can go wrong, such as a setting that can break a build.
- **Danger** for an action that can destroy work, such as deleting files or publishing the wrong output.

The tone alone does not explain the risk. Write the body so readers know what can happen and what to do instead.

## Example

:::note[Before you start]
Run `gutendocs check` before you build. The check reports broken links and invalid directives while you can still fix them in the source file.
:::

:::tip[Keyboard shortcut]
To open search on any built page, press **Ctrl+K** or **Cmd+K**.
:::

:::warning[Drafts and production builds]
Building with `--include-drafts` adds draft pages to the output. Do not upload that build to production.
:::

:::danger[Deleting the output folder]
Delete only the generated `dist/` folder. Deleting the project folder removes your Markdown files and media with it.
:::

In Gutenberg, the tone menu in the block toolbar switches a callout between the four tones:

![Gutenberg editor with a Tip callout titled Keyboard shortcut followed by a Warning callout. The tone menu is open and lists Note, Tip, Warning, and Danger, with Warning highlighted, and the breadcrumb at the bottom reads Page and Callout.](./assets/callout-editor.png)

## In Gutenberg

To insert and configure a callout in the Gutenberg editor:

1. Place the cursor where the callout belongs.
2. Open the block inserter, search for **Callout**, and select it. A **Note** callout appears with one empty paragraph.
3. Optional: On the bold title line, enter a title, or leave the placeholder text.
4. In the callout body, enter the message.
5. Optional: To add another block, such as a list, select the plus button inside the callout.
6. Optional: To change the tone, select the callout. In the block toolbar, open **Callout tone: Note**, and select **Note**, **Tip**, **Warning**, or **Danger**.

The title field takes plain text on one line. The editor strips formatting from the title, so put links and emphasis in the body instead.

The tone menu is only in the block toolbar. This block adds no tone control to the **Block** settings sidebar.

When you save, Gutendocs writes the callout back as `:::note`, `:::tip`, `:::warning`, or `:::danger`, according to its tone.

## In directive

Write the tone as the directive slug at the start of a line, write the body as Markdown, and close with the same number of colons:

```markdown
:::warning
Back up your config before changing `paths.output`.
:::
```

Add a title in brackets directly after the slug, with no space:

```markdown
:::note[Requirements]
Install **Node.js** first.
:::
```

The bracket form sets the `title` attribute. Escape a literal closing bracket inside a title as `\]`, as in `:::note[Setup\] guide]`. Without a bracket title or a JSON `title`, the published callout uses the tone word as its title, so `:::warning` renders with the heading **Warning**.

When you need to write attributes as an object, such as when a callout has a custom CSS class from the **Advanced** section in Gutenberg, add a JSON object after one space:

```markdown
:::danger {"title": "Delete with care", "className": "is-style-highlight"}
Delete only the generated output folder.
:::
```

Prefer the bracket form for a title on its own, because the slug already sets the tone. Prefer the JSON form when you set more than the title or when you inspect the exact attributes that Gutenberg saved. In the JSON form, the slug still sets the tone, so pick the slug for the tone you want. Use double quotes and keep the object on one line. A malformed JSON object fails `gutendocs check`.

The body can hold paragraphs, lists, and other normal Markdown blocks. To nest a callout inside another container directive, give the outer directive more colons than the callout, as the directive rules in [Markdown, directives, and markup](../../markdown-and-directives.md) describe.

## Options

Tone and title are the two settings you choose for every callout:

| Option | In a directive | In Gutenberg | Values |
| --- | --- | --- | --- |
| Tone | The slug: `:::note`, `:::tip`, `:::warning`, or `:::danger` | **Callout tone** menu in the block toolbar | `note` (default), `tip`, `warning`, or `danger` |
| Title | `[Title]` after the slug, or `"title"` in a JSON object | Bold title line at the top of the block | Plain text on one line. Without a title, the published heading is the tone word, such as **Warning** |
| Custom CSS class | `"className"` in a JSON object | Additional CSS class field under **Advanced** in the **Block** settings sidebar | One or more class names. Gutenberg writes this attribute in JSON form when it saves |

The body is not an option. It holds the message itself, and it can contain several blocks.

## Limits

The Callout block has the following limits:

- Gutendocs has exactly four tones. An unknown or uppercase slug, such as `:::info` or `:::NOTE`, stays literal text instead of becoming a callout. If a callout does not appear on the rendered page, check the directive slug for typos or uppercase letters.
- The title is a single line of plain text. It takes no bold, links, or line breaks, and it replaces the tone word in the published heading. If readers must know the urgency from the heading alone, state it in the title, as in `[Warning: check first]`, and do not rely on color alone.
- You cannot pick a custom color or icon for a tone. Each tone keeps its fixed color in the editor and in the built site.
- A callout does not hide its content. For detail that readers can open on demand, use the [Details](../core/details.md) block instead.
