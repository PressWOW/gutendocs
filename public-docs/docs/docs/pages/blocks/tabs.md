---
# docs-goal: Show how to use Gutendocs Tabs blocks (tabs and tab) with synchronized keys in Gutenberg and directives.
# docs-audience: Writers and developers
# docs-proficiency: beginner
title: Tabs
order: 210
parent: blocks/index
seo:
  description: Use the Gutendocs Tabs block (gutendocs/tabs and gutendocs/tab) for tabbed content with optional synchronized selection keys.
---

## What it is for

Use the Tabs block (`gutendocs/tabs`) with nested Tab panels (`gutendocs/tab`) when readers need to pick one alternative from a parallel set, such as operating systems or package managers.

## Example

::::tabs
:::tab {"label":"macOS","key":"macos"}
Run `gutendocs edit` in Terminal. Your browser opens on its own.
:::
:::tab {"label":"Windows","key":"windows"}
Run `gutendocs edit` in PowerShell. If no browser opens, use the printed address.
:::
:::tab {"label":"Linux","key":"linux"}
Run `gutendocs edit` in your shell. Pass `--no-open` on headless machines.
:::
::::

## In Gutenberg

Insert a **Tabs** block with `+`, add **Tab** items inside it, set each tab's **Label** and optional sync **Key**, and add body blocks inside each panel.

## In Markdown

Open `tabs` with four colons (`::::tabs`) so nested three-colon `:::tab` directives stay cleanly inside it:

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
- `key` (optional on each `tab`): syncs selection across tab groups on the site, even when visible labels differ, and remembers the reader's choice where the browser allows storage.
- Built-in keyboard support: arrow keys move between tabs, and `Home` and `End` jump to the first and last tab.

## Limits

- `tabs` allows only `tab` children directly inside it.
- Always use more colons on the outer `tabs` directive than on the inner `tab` directives.
