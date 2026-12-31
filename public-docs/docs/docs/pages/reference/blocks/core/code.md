---
# docs-prior-knowledge: Knows how to insert blocks in Gutenberg or edit a Markdown file in a Gutendocs project.
# docs-task: Show a plain code snippet without a filename bar.
# docs-goal: Show a plain code snippet without a filename bar.
# docs-scope: Fixed 6-section template with live example and current editor screenshot. Fenced Markdown code block, language tag, when title="..." switches to Enhanced code.
# docs-out-of-scope: Installing Gutendocs, general Gutenberg basics, or unrelated blocks.
title: Code
order: 30
seo:
  description: Use the Code block to show a plain code snippet without a filename bar, with an optional language identifier in Markdown and the exact rule that switches to Enhanced code.
---

## What it does

The Code block (`core/code`) shows a short code snippet as plain text in a bordered box. It has no filename bar and no language label, so readers see only the code itself.

Use this block for a short command or snippet that needs no filename. When the filename matters and readers should see it in a bar with a **Copy** button, use the [Enhanced code](../gutendocs/enhanced-code.md) block instead.

On the published site, a **Copy** button sits beside the code so readers can copy the snippet without selecting it by hand. The button then shows "Copied!" for two seconds. The editor shows no **Copy** button, because you edit the code there instead of copying it.

## Example

This example shows two commands with no filename bar. The block renders live on this page, so you can select its **Copy** button to copy the code.

```sh
gutendocs check
gutendocs build
```

The screenshot shows the same block selected in Gutenberg. The code area shows the two `gutendocs` commands with no bar at the top, and the breadcrumb at the bottom shows **Page** and **Code**.

![Gutenberg editor with a Code block selected. The code area shows gutendocs check and gutendocs build with no filename bar, and the breadcrumb at the bottom shows Page and Code.](./assets/code-editor.png)

## In Gutenberg

Insert the block and type the code directly in it. The block has no filename or language field.

1. Select **+** and insert the **Code** block.
2. In the code area, enter or paste your code.
3. Select **Save**.

Gutenberg writes the block to your Markdown file as a plain fenced code block. If the block already has a language identifier in Markdown, saving keeps that identifier on the opening fence. A block that you create in Gutenberg has no language identifier until you add one in Markdown.

## In Markdown

Write a fenced code block. Put an optional language identifier after the opening fence to name the language, such as `sh` or `js`. The following fence produces the example block:

````markdown
```sh
gutendocs check
gutendocs build
```
````

The language identifier is a single word. It stays on the fence in your Markdown file, but Gutendocs does not show it on the page and does not use it to highlight the code. You can also leave the identifier out and write a fence with no language.

Adding a filename switches the block type. This rule is exact:

| Fence opening | Block you get |
| --- | --- |
| ` ```sh ` | Code (`core/code`) |
| ` ```sh title="scripts/release.sh" ` | [Enhanced code](../gutendocs/enhanced-code.md) (`gutendocs/code`) |
| ` ``` title="scripts/release.sh" ` | Code (`core/code`) |
| ` ```sh title='scripts/release.sh' ` | Code (`core/code`) |
| ` ```sh title="scripts/release.sh" extra ` | Code (`core/code`) |

Gutendocs switches to Enhanced code only when the fence has both a language and an exact `title="..."` value, in that order, with double quotes and no other metadata. Single quotes do not count, and neither does an empty title (`title=""`). If you write one of the other forms by mistake, the page still shows your code as a plain Code block without the filename bar. To add the bar on purpose, follow [Enhanced code](../gutendocs/enhanced-code.md).

## Options

You set the code itself in both editors. You set the language identifier in Markdown only.

| Value | In Gutenberg | In Markdown | What it does |
| --- | --- | --- | --- |
| Code (`content`) | Code area in the block | Lines between the opening and closing fences | Shows the code itself, with its line breaks kept. |
| Language (`language`) | No field | First word after the opening fence, such as `sh` | Names the language on the fence. Gutendocs keeps it in the file but does not show it or highlight the code. |

This block has no filename value. A `title="..."` value on the fence does not add a filename to this block. With a language in front of it, the value switches the block to [Enhanced code](../gutendocs/enhanced-code.md) instead.

## Limits

Keep these limits in mind when you choose this block:

- This block never shows a filename bar or a language label. When readers need to see the filename, use [Enhanced code](../gutendocs/enhanced-code.md) with both a language and an exact `title="..."` value.
- Gutendocs does not highlight the syntax. The language identifier labels the fence in your file, but the code itself renders as plain text.
- Long code lines do not wrap. The code area scrolls sideways instead.
- The **Copy** button appears only on the preview and the published site. It does not appear in the editor.
