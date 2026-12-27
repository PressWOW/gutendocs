---
# docs-goal: Show how to use Gutendocs Tabs blocks (tabs and tab) with synchronized keys in Gutenberg and directives.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: Tabs
order: 210
parent: blocks/index
seo:
  description: Use the Gutendocs Tabs block (gutendocs/tabs and gutendocs/tab) for tabbed content with optional synchronized selection keys.
---

## What it is for

Use **Tabs** (`gutendocs/tabs`) with nested **Tab** panels (`gutendocs/tab`) when readers pick one option from parallel alternatives, such as operating systems or package managers.

## Example

::::tabs
:::tab {"label":"macOS","key":"macos"}
Run `gutendocs edit` in Terminal. Open the printed `Local:` link if your browser does not open automatically.
:::
:::tab {"label":"Windows","key":"windows"}
Run `gutendocs edit` in PowerShell. Open the printed `Local:` link if your browser does not open automatically.
:::
:::tab {"label":"Linux","key":"linux"}
Run `gutendocs edit` in your shell. Pass `--no-open` on headless machines.
:::
::::

## In Gutenberg

Click `+` to insert **Tabs**, use `+` inside the block to add **Tab** panels, enter each tab's label and content, and optionally set **Sync key** in the **Block** sidebar so selecting a tab updates other tab groups with the same key across the site. Click **Save** when done.

![Gutenberg editor with a Tabs block showing macOS, Windows, and Linux tabs, the add-tab button, and Tab settings with SYNC KEY set to macos in the Block sidebar.](tabs-editor.png)

[Open full-size Tabs editor screenshot](tabs-editor.png)

## In Markdown

Open `tabs` with four colons (`::::tabs`) so three-colon `:::tab` blocks nest inside it:

````md title="tabs.md"
::::tabs
:::tab {"label":"macOS","key":"macos"}
Run `gutendocs edit` in Terminal.
:::
:::tab {"label":"Windows","key":"windows"}
Run `gutendocs edit` in PowerShell.
:::
:::tab {"label":"Linux","key":"linux"}
Run `gutendocs edit` in your shell.
:::
::::
````

## Options

- `label` (required on each `tab`): visible tab button text.
- `key` (optional on each `tab`): syncs selection across all tab groups sharing that key (even when labels differ) and remembers the reader's choice where browser storage is available.
- Keyboard support: arrow keys switch tabs; `Home` and `End` jump to the first and last tab.

## Limits

`::::tabs` accepts only `:::tab` blocks directly inside it, and the outer `tabs` directive must always use more colons than the inner `tab` directives.
