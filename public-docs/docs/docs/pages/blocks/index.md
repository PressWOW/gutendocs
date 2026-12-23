---
title: Built-in Blocks
order: 40
---

Six blocks ship with Gutendocs for patterns documentation needs constantly: callouts, tabs, enhanced code, steps, cards, and version badges. Each one below is live on this page, followed by the exact source that produced it. Directives open with at least three colons plus the block name and close with the same number of colons. Nested directives use more colons on the outside than on the inside.

## Callouts

Four tones share one block. Write `note`, `tip`, `warning`, or `danger`, with an optional title in brackets:

:::note[Before you start]
Back up your `gutendocs.json` before you restructure deploy targets.
:::

:::tip[Keyboard shortcut]
Press Ctrl+K or Cmd+K on any built page to open search.
:::

:::warning[Drafts and production]
A build with `--include-drafts` includes draft pages. Do not deploy that output as your production site.
:::

:::danger[Deleting deployed files]
`gutendocs deploy --delete` removes previously deployed files that left the build. Run it with `--dry-run` first and read the list.
:::

```md title="callouts.md"
:::note[Before you start]
Back up your `gutendocs.json` before you restructure deploy targets.
:::

:::tip[Keyboard shortcut]
Press Ctrl+K or Cmd+K on any built page to open search.
:::
```

Escape a closing bracket inside a title with a backslash, as in `:::note[Setup\] guide]`. Attributes can also be written as JSON, for example `:::note {"tone":"warning"}`.

## Tabs

A `tabs` block holds `tab` children. Each tab needs a `label`, and an optional per-choice `key` identifies that choice so matching tabs stay in sync across tab groups even when their visible labels differ:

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

Tabs render with proper tab semantics: arrow keys move between tabs, Home and End jump to the ends, and the reader's choice is remembered where the browser allows it.

## Enhanced code

A fenced code block with a language and a `title="..."` becomes the enhanced code block, with a filename header and a copy button. Without the title, the same fence stays a plain code block:

```sh title="scripts/release.sh"
gutendocs build
gutendocs deploy live --dry-run
gutendocs deploy live
```

````md title="code.md"
```sh title="scripts/release.sh"
gutendocs build
gutendocs deploy live
```
````

## Steps

Wrap an ordered list in `steps` when the reader must do things in sequence. The list keeps its numbering and list semantics for screen readers:

:::steps
1. Create the project with `gutendocs init mysite`.
2. Write your first page in `docs/pages/index.md`.
3. Preview it with `gutendocs edit`.
4. Publish it with `gutendocs build` and `gutendocs deploy live`.
:::

```md title="steps.md"
:::steps
1. Create the project with `gutendocs init mysite`.
2. Write your first page in `docs/pages/index.md`.
:::
```

## Cards

A `cards` block holds `card` children. Each card needs a `title` and takes an optional `href`. Relative `.md` links are validated during the build, like any other page link:

::::cards
:::card {"title":"Getting Started","href":"../getting-started/index.md"}
Install, create, edit, build, deploy. The whole loop on one page.
:::
:::card {"title":"Configuration","href":"../configuration/index.md"}
Every field in `gutendocs.json`, with defaults and limits.
:::
:::card {"title":"Authoring","href":"../authoring/index.md"}
Frontmatter, folders, links, and images.
:::
:::card {"title":"Extending Gutendocs","href":"../extending/index.md"}
Your own blocks, themes, plugins, and deploy adapters.
:::
::::

````md title="cards.md"
::::cards
:::card {"title":"Getting Started","href":"../getting-started/index.md"}
Install, create, edit, build, deploy.
:::
::::
````

## Version badges

The `since` block marks the version that introduced a feature. It works as its own block, as here, and inline inside a paragraph written with block markup:

:::since {"version":"1.0"}
:::

```md title="since.md"
:::since {"version":"1.0"}
:::
```

Use the badge at the point where a reader decides whether a feature applies to their install, not as decoration at the top of every page.

Next: [Extending Gutendocs](../extending/index.md).
