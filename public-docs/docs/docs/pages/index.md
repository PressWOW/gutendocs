---
title: Gutendocs documentation
order: 0
---

Gutendocs turns Markdown files in a Git repository into a static documentation site. Writers can edit the same files visually in a local Gutenberg editor, and the build outputs HTML with responsive images and Pagefind search. This site is built with Gutendocs. The marketing site is at [gutendocs.com](https://gutendocs.com), and the source is at [github.com/PressWOW/gutendocs](https://github.com/PressWOW/gutendocs).

![Diagram with three boxes connected by arrows: your project with gutendocs.json and docs on the left, gutendocs build in the middle, and the dist output folder on the right.](architecture.svg)

## Start here

::::cards
:::card {"title":"Getting started","href":"getting-started/index.md"}
Install the CLI, create a project with `gutendocs init`, then edit, build, and deploy it.
:::
:::card {"title":"Configuration","href":"configuration/index.md"}
Every `gutendocs.json` option: title, WordPress version, theme, paths, post types, and deploy targets.
:::
:::card {"title":"Authoring","href":"authoring/index.md"}
Frontmatter, folder structure, Markdown mixed with Gutenberg blocks, and relative images.
:::
:::card {"title":"Built-in blocks","href":"blocks/index.md"}
Callouts, tabs, enhanced code blocks, steps, cards, and version badges, each shown live with its Markdown syntax.
:::
::::

## How the pieces fit together

A Gutendocs project contains a `gutendocs.json` file and a `docs/` folder. Pages live in `docs/pages/`, posts in `docs/posts/`, and images sit beside the Markdown files that use them. Four commands cover the whole workflow:

| Command | What it does |
| --- | --- |
| `gutendocs init [directory]` | Creates a new project with a starter home page and a skill file for coding agents. |
| `gutendocs edit` | Opens the local Gutenberg editor for the project. |
| `gutendocs build` | Writes the static site to the output folder (`dist/` by default). |
| `gutendocs deploy [target]` | Builds and uploads the site to a target from `gutendocs.json`. |

:::tip[Read the source of this site]
This documentation ships as a working project in the Gutendocs repository under `public-docs/docs/`. Open any page to see the exact frontmatter and block syntax that produced what you’re reading.
:::
