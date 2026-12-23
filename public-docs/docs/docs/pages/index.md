---
title: Gutendocs documentation
order: 0
seo:
  description: Start with Gutendocs, write in Gutenberg or Markdown, build a static site, and find the guide for each part of the workflow.
---

Gutendocs is a static documentation generator that lets you write visually in the WordPress block editor (Gutenberg) or directly in Markdown.

Saving in Gutenberg updates the Markdown file on disk. People and AI agents can then edit the same files in Markdown, one at a time.

## Choose how to work

- [Create your first project](getting-started/index.md)
- [Edit a page in Gutenberg](getting-started/index.md#edit-visually)
- [Write in Markdown](authoring/index.md)
- [Work with a coding agent](agent-skill/index.md)

## Try the handoff on one page

Create `docs/pages/install.md` in your starter project with this content. The shortcode is a fictional plugin example:

```md title="docs/pages/install.md (before)"
---
title: Install
order: 10
---

1. Add the form to the page: [plugin_demo id="old-form"]
2. Create the form in the plugin settings.
```

:::steps
1. Run `gutendocs edit`, open Install in Gutenberg, and move the “Create the form” block above the “Add the form to the page” block. Readers need the form to exist first. Save, then stop the editor with `Ctrl+C`. The saved Markdown now has the two steps in the new order.
2. In the Markdown file, change `[plugin_demo id="old-form"]` to `[plugin_demo id="signup-form"]` so the example points at the form the reader just created. A coding agent can make the same edit.
3. Run `gutendocs build` and preview the page. Check that “Create the form” comes first and that the example shows `signup-form`.
4. Run `gutendocs edit` again and reopen Install. Check both changes in Gutenberg before the next visual edit.
:::

The file now reads:

```md title="docs/pages/install.md (after)"
---
title: Install
order: 10
---

1. Create the form in the plugin settings.
2. Add the form to the page: [plugin_demo id="signup-form"]
```

[Agent skill](agent-skill/index.md) covers the conflict prompt shown when a file changes while it is open in Gutenberg.

## How the pieces fit together

A Gutendocs project contains a `gutendocs.json` file and a `docs/` folder. Pages live in `docs/pages/`, posts in `docs/posts/`, and images sit beside the Markdown files that use them. Four commands cover the whole workflow:

| Command | What it does |
| --- | --- |
| `gutendocs init [directory]` | Creates a new project with a starter home page and a skill file for coding agents. |
| `gutendocs edit` | Opens the local Gutenberg editor for the project. |
| `gutendocs build` | Writes the static site to the output folder (`dist/` by default). |
| `gutendocs deploy [target]` | Builds and uploads the site to a target from `gutendocs.json`. |

For every option, see [Configuration](configuration/index.md). For callouts, tabs, code, steps, cards, and version badges, see [Built-in blocks](blocks/index.md).

![Diagram with three boxes connected by arrows: your project with gutendocs.json and docs on the left, gutendocs build in the middle, and the dist output folder on the right.](architecture.svg)

This site is built with Gutendocs. The marketing site is at [gutendocs.com](https://gutendocs.com), and the source is at [github.com/PressWOW/gutendocs](https://github.com/PressWOW/gutendocs).

:::tip[Read the source of this site]
This documentation ships as a working project in the Gutendocs repository under `public-docs/docs/`. Open any page to see the exact frontmatter and block syntax that produced what you’re reading.
:::
