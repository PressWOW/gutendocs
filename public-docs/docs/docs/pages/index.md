---
title: Gutendocs documentation
order: 0
---

Gutendocs turns Markdown files in a Git repository into a static documentation site. Writers can edit the same files visually in Gutenberg, locally, and the build outputs plain HTML with responsive images and Pagefind search. This site is itself a Gutendocs project, so everything you read here runs on the tool it describes.

:::since {"version":"1.0"}
:::

![Diagram showing a Gutendocs project on the left, the gutendocs build step in the middle, and the dist output folder on the right.](architecture.svg)

## Start here

::::cards
:::card {"title":"Getting Started","href":"getting-started/index.md"}
Install the CLI, create a project with `gutendocs init`, edit it, build it, and deploy it.
:::
:::card {"title":"Configuration","href":"configuration/index.md"}
Every `gutendocs.json` option: title, WordPress version, theme, paths, post types, and deploy targets.
:::
:::card {"title":"Authoring","href":"authoring/index.md"}
Frontmatter, folder structure, Markdown, mixed Gutenberg blocks, and relative images.
:::
:::card {"title":"Built-in Blocks","href":"blocks/index.md"}
Callouts, tabs, enhanced code, steps, cards, and version badges, each shown live with its source.
:::
::::

## How the pieces fit

A Gutendocs project is a folder with a `gutendocs.json` file and a `docs/` folder. Pages live in `docs/pages/`, posts in `docs/posts/`, and images sit beside the Markdown files that use them. Four commands cover the whole workflow:

| Command | What it does |
| --- | --- |
| `gutendocs init [directory]` | Creates a new project with a starter home page and the agent skill. |
| `gutendocs edit` | Opens the local Gutenberg editor for the project. |
| `gutendocs build` | Writes the static site to the output folder (`dist/` by default). |
| `gutendocs deploy [target]` | Builds, then uploads the site to a target from `gutendocs.json`. |

:::tip[Read the source of this site]
This documentation ships as a working project in the Gutendocs repository under `public-docs/docs/`. Open any page file to see the exact frontmatter and block syntax that produced what you are reading.
:::

Next: [Getting Started](getting-started/index.md).
