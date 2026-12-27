---
# docs-goal: Show how to write and edit plain Code blocks (core/code) in Gutenberg and Markdown.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: Code
order: 60
parent: blocks/index
seo:
  description: Use the plain Code block (core/code) in Gutenberg and fenced Markdown code blocks.
---

## What it is for

Use **Code** (`core/code`) for commands or short snippets that do not need a filename header bar. If you want a filename bar above the snippet, use [Enhanced code](enhanced-code.md).

## Example

```sh
gutendocs check
gutendocs build
```

## In Gutenberg

Click `+` to insert **Code** (or type three backticks on an empty line), paste or type your snippet, and click **Save**.

![Gutenberg editor with a plain Code block selected showing shell commands inside the editor canvas.](code-editor.png)

[Open full-size Code editor screenshot](code-editor.png)

## In Markdown

Write a fenced code block without a `title="..."` attribute (adding both a language and `title="..."` switches the fence to [Enhanced code](enhanced-code.md)):

````md title="code.md"
```sh
gutendocs check
gutendocs build
```
````

## Options

Add a language token after the opening backticks (`sh`, `json`, `js`, `text`). Use four or more backticks when the snippet itself contains triple backticks. Readers can copy plain code blocks on built pages.

## Limits

Plain `core/code` has no filename header bar. For a titled header bar, use [Enhanced code](enhanced-code.md).
