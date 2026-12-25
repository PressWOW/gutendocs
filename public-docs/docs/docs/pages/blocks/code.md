---
# docs-goal: Show how to write and edit plain Code blocks (core/code) in Gutenberg and Markdown.
# docs-audience: Writers and developers
# docs-proficiency: beginner
title: Code
order: 60
parent: blocks/index
seo:
  description: Use the plain Code block (core/code) in Gutenberg and fenced Markdown code blocks.
---

## What it is for

Use the plain Code block (`core/code`) for commands, short snippets, or terminal output that do not need a filename header. When you want a filename bar and styled header, use [Enhanced code](enhanced-code.md) instead.

## Example

```sh
gutendocs check
gutendocs build
```

## In Gutenberg

Insert a **Code** block with `+` or type three backticks (` ``` `) at the start of an empty line. Paste or type code inside the block.

## In Markdown

Plain code blocks round-trip losslessly as fenced code blocks without a `title="..."` attribute:

````md title="code.md"
```sh
gutendocs check
gutendocs build
```
````

## Options

- Language identifier after the opening backticks (for example `sh`, `json`, `js`, `text`).
- Longer backtick fences (four or more backticks) when the snippet itself contains triple backticks.
- Readers can copy complete snippets from plain code blocks in the bundled theme.

## Limits

- Adding both a language identifier and an exact `title="..."` (with no extra metadata) switches the fence to the Gutendocs [Enhanced code](enhanced-code.md) block instead of `core/code`.
- If a snippet needs a filename header, use [Enhanced code](enhanced-code.md).
