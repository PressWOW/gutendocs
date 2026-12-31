---
# docs-prior-knowledge: Knows how to insert blocks in Gutenberg or edit a Markdown file in a Gutendocs project.
# docs-task: Show a code block with a filename bar and copy button.
# docs-goal: Show a code block with a filename bar and copy button.
# docs-scope: Fixed 6-section template with live example and current editor screenshot. Fenced code with both language and exact title="...", switch condition vs core/code.
# docs-out-of-scope: Installing Gutendocs, general Gutenberg basics, or unrelated blocks.
title: Enhanced code
order: 30
seo:
  description: Use the Enhanced code block to show code with a filename bar, language label, and copy button, and learn the exact fence rule that selects it.
---

## What it does

The Enhanced code block (`gutendocs/code`) shows a code snippet with a bar at the top. The bar gives the filename, the language, and a **Copy** button, so readers can see which file the code belongs to and copy the snippet without selecting it by hand.

Use this block when the filename matters, such as a configuration file or a release script. For a short snippet that needs no filename, use the plain [Code](../core/code.md) block instead.

On the published site, you select **Copy** to copy the code. The button then shows "Copied!" for two seconds. The editor shows no copy button, because you edit the code there instead of copying it.

## Example

This example shows a shell script with its filename in the bar. The block renders live on this page, so you can select its **Copy** button to copy the code.

```sh title="scripts/release.sh"
gutendocs check
gutendocs build --output ../site
```

The screenshot shows the same block selected in Gutenberg. The filename field holds `scripts/release.sh`, the language field at the right of the bar holds `sh`, and the code area under the bar shows the two gutendocs commands.

![Gutenberg editor with a Code Block selected. The filename field in the bar shows scripts/release.sh, the language field at the right shows sh, and the code area under the bar shows the two gutendocs commands.](./assets/enhanced-code-editor.png)

## In Gutenberg

Insert the block and fill in its three fields directly in the block. The block has no settings in the sidebar.

1. Select **+** and insert the **Code Block** block.
2. In the filename field at the left of the bar, enter the filename, such as `scripts/release.sh`.
3. In the language field at the right of the bar, enter the language, such as `sh`.
4. In the code area under the bar, enter or paste your code.
5. Select **Save**.

Gutenberg writes the block to your Markdown file as a fenced code block with a language and a `title="..."` value. It writes the filename and language on one line each, so pressing Enter in those fields has no effect.

## In Markdown

Write a fenced code block and put both a language and an exact `title="..."` value after the opening fence. The following fence produces the example block:

````markdown
```sh title="scripts/release.sh"
gutendocs check
gutendocs build --output ../site
```
````

Both parts must be present, and the fence must contain no other metadata. This rule is exact:

| Fence opening | Block you get |
| --- | --- |
| ` ```sh title="scripts/release.sh" ` | Enhanced code (`gutendocs/code`) |
| ` ```sh ` | [Code](../core/code.md) (`core/code`) |
| ` ``` title="scripts/release.sh" ` | [Code](../core/code.md) (`core/code`) |
| ` ```sh title='scripts/release.sh' ` | [Code](../core/code.md) (`core/code`) |
| ` ```sh title="scripts/release.sh" extra ` | [Code](../core/code.md) (`core/code`) |

Single quotes do not count, and neither does an empty title (`title=""`). If you write one of the other forms by mistake, the page still shows your code. It shows the code as a plain Code block without the filename bar.

## Options

The block stores three values. You set the same values in Gutenberg and in Markdown.

| Value | In Gutenberg | In Markdown | What it does |
| --- | --- | --- | --- |
| Filename (`title`) | Filename field at the left of the bar | `title="..."` after the language | Shows the filename in the bar. The published **Copy** button also uses it in its label, such as "Copy code from scripts/release.sh". |
| Language (`language`) | Language field at the right of the bar | First word after the opening fence, such as `sh` | Shows the language at the right of the bar. |
| Code (`content`) | Code area under the bar | Lines between the opening and closing fences | Shows the code itself, with its line breaks kept. |

The filename can be a plain name such as `app.js` or a path such as `src/app.js`. Gutendocs shows the text as you wrote it and does not check that the file exists.

## Limits

Keep these limits in mind when you choose this block:

- You must give both a language and a `title="..."` value, in that order, with double quotes and no other fence metadata. Without that exact form, Gutendocs uses the [Code](../core/code.md) block instead.
- The title must contain at least one character and cannot contain a double quote or a line break. The language is a single token, such as `sh` or `js`.
- Gutendocs does not highlight the syntax. The language value labels the block, but the code itself renders as plain text.
- Long code lines do not wrap. The code area scrolls sideways instead, and the bar cuts off a long filename with an ellipsis.
- The **Copy** button appears only on the preview and the published site. It does not appear in the editor.
