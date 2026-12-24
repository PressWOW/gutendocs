---
title: Built-in blocks
order: 40
seo:
  description: Callouts, tabs, enhanced code, steps, cards, and version badges, each shown live with the Markdown syntax that creates it.
---

Gutendocs ships with six blocks for common documentation patterns: callouts, tabs, enhanced code, steps, cards, and version badges. Each block below renders live, paired with the Markdown syntax that creates it. Directives open with at least three colons plus the block name and close with the same number of colons. Nested directives use more colons on the outside than on the inside.

## Callouts

Four tones share one block. Write `note`, `tip`, `warning`, or `danger`, with an optional title in brackets:

:::note[Before you start]
Back up your `gutendocs.json` before you restructure deploy targets.
:::

:::tip[Keyboard shortcut]
Press Ctrl+K or Cmd+K on any built page to open search.
:::

:::warning[Drafts and production]
Building with `--include-drafts` adds draft pages to the output. Don’t deploy that build to production.
:::

:::danger[Deleting deployed files]
`gutendocs deploy --delete` removes previously deployed files that are no longer in the build. Run it with `--dry-run` first and read the list.
:::

```md title="callouts.md"
:::note[Before you start]
Back up your `gutendocs.json` before you restructure deploy targets.
:::

:::tip[Keyboard shortcut]
Press Ctrl+K or Cmd+K on any built page to open search.
:::
```

Escape a closing bracket inside a title with a backslash, as in `:::note[Setup\] guide]`. You can also write attributes as JSON, as in `:::note {"tone":"warning"}`.

## Tabs

A `tabs` block holds `tab` children. Each tab needs a label. Add an optional `key` to keep matching tabs in sync across groups, even when their visible labels differ:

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

Tabs use tab semantics: arrow keys move between them, Home and End jump to the first and last tab, and the reader’s choice is remembered where the browser allows it.

## Enhanced code

A fenced code block becomes the enhanced code block, with a filename header and a copy button, only when its opening line has a language identifier, a double-quoted `title="..."`, and nothing else. Otherwise, it stays a plain `core/code` block:

```sh title="scripts/release.sh"
gutendocs build
gutendocs deploy docs-server --dry-run
```

````md title="code.md"
```sh title="scripts/release.sh"
gutendocs build
gutendocs deploy docs-server --dry-run
```
````

Always check a remote target with `--dry-run` before deploying. [CLI reference](../getting-started/cli-reference.md#publish-a-site) shows the commands for a dry run and for publishing.

## Steps

Use an ordered list in `steps` when readers must follow actions in order. The built page keeps the numbering and list structure for screen readers:

:::steps
1. Create the project with `gutendocs init mysite`.
2. Write your first page in `docs/pages/index.md`.
3. Edit it with `gutendocs edit`.
4. Publish it with `gutendocs build` and a deploy target you’ve checked with `--dry-run`.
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
:::card {"title":"Getting started","href":"../getting-started/index.md"}
Install, create a project, and make your first edit.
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
:::card {"title":"Getting started","href":"../getting-started/index.md"}
Install, create a project, and make your first edit.
:::
::::
````

## Version badges

The `since` block marks the version that introduced a feature. Use it as a standalone block:

:::since {"version":"1.0"}
:::

```md title="since.md"
:::since {"version":"1.0"}
:::
```

To place a badge inside a paragraph, write the paragraph with explicit block markup. Putting the block comment directly in plain Markdown splits the paragraph:

```md title="since-inline.md"
<!-- wp:paragraph -->
<p>Available since <!-- wp:gutendocs/since {"version":"1.0"} /--> in every project.</p>
<!-- /wp:paragraph -->
```

Use the badge where a reader decides whether a feature applies to their installation, not as decoration at the top of every page.
