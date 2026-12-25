---
# docs-goal: Show how to use Gutendocs Enhanced code blocks (gutendocs/code) with filename headers and copy buttons.
# docs-audience: Writers and developers
# docs-proficiency: beginner
title: Enhanced code
order: 240
parent: blocks/index
seo:
  description: Use the Gutendocs Enhanced code block (gutendocs/code) with a language, filename header, and copy button in Gutenberg and Markdown.
---

## What it is for

Use the Enhanced code block (`gutendocs/code`) when a snippet needs a visible filename or label bar above the code alongside a copy button and horizontal scrolling. For snippets without a header bar, use plain [Code](code.md).

## Example

```sh title="scripts/release.sh"
gutendocs build
gutendocs deploy docs-server --dry-run
```

## In Gutenberg

Insert a **Code Block** (`gutendocs/code`) with `+`, enter the language, title (filename or label), and code content, then click **Save**.

## In Markdown

A fenced code block becomes `gutendocs/code` when its opening fence has a language identifier followed by an exact double-quoted `title="..."` and no other metadata:

````md title="code.md"
```sh title="scripts/release.sh"
gutendocs build
gutendocs deploy docs-server --dry-run
```
````

## Options

- `language` (required): language token after the opening backticks (for example `sh`, `json`, `md`, `js`, `php`, `text`).
- `title` (required): double-quoted header label shown above the snippet.
- Includes a built-in copy button whose label is excluded from Pagefind search results.

## Limits

- If either the language or `title="..."` is omitted, or if extra metadata appears on the opening fence line, Gutendocs keeps the block as a plain [Code](code.md) (`core/code`) block instead.
- Use four or more backticks when the code inside contains triple backticks.
