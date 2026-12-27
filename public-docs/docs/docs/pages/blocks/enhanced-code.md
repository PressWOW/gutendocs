---
# docs-goal: Show how to use Gutendocs Enhanced code blocks (gutendocs/code) with filename headers and copy buttons.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: Enhanced code
order: 240
parent: blocks/index
seo:
  description: Use the Gutendocs Enhanced code block (gutendocs/code) with a language, filename header, and copy button in Gutenberg and Markdown.
---

## What it is for

Use **Enhanced code** (**Code Block**, `gutendocs/code`) when a snippet needs a visible filename or label bar above the code alongside a copy button. For snippets without a header bar, use plain [Code](code.md).

## Example

```sh title="scripts/release.sh"
gutendocs check
gutendocs build --output ../site
```

## In Gutenberg

Click `+` and insert **Code Block** (under **Text**), enter the filename or label in the title field, set the language token (such as `sh`), type or paste the code, and click **Save**.

![Gutenberg editor with a Code Block selected showing the scripts/release.sh title bar, sh language field, and shell commands.](enhanced-code-editor.png)

[Open full-size Enhanced code editor screenshot](enhanced-code-editor.png)

## In Markdown

Include both a language identifier and an exact double-quoted `title="..."` (with no extra fence metadata) on the opening fence:

````md title="code.md"
```sh title="scripts/release.sh"
gutendocs check
gutendocs build --output ../site
```
````

## Options

- `language` (required): language token after the opening backticks (`sh`, `json`, `md`, `js`, `php`, `text`).
- `title` (required): double-quoted header label shown above the snippet.
- Includes a copy button whose label stays excluded from Pagefind search results.

## Limits

Omitting either the language or `title="..."`, or adding extra metadata to the fence line, saves the snippet as a plain [Code](code.md) block instead. Use four or more backticks when the code inside contains triple backticks.
