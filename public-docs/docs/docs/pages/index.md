---
title: Gutendocs documentation
order: 0
seo:
  description: Start with Gutendocs, write in Gutenberg or Markdown, build a static site, and find the guide for each part of the workflow.
---

Writers edit pages visually in Gutenberg, the WordPress block editor. Developers and coding agents edit the same Markdown files directly. Gutendocs builds those files into a searchable static site.

When you save a page in Gutenberg, Gutendocs updates its Markdown file. Saving does not publish the page to your website.

## Find your task

- [Someone sent me an editor link (browser only)](getting-started/index.md#if-you-only-have-a-browser)
- [I have a project and want to edit a page](getting-started/index.md#edit-visually)
- [I want to set up a new project](getting-started/index.md)
- [I want to edit Markdown in a text editor](authoring/index.md)
- [I want to use a coding agent](agent-skill/index.md)
- [I want to publish a site](getting-started/cli-reference.md#publish-a-site)
- [I need a command option](getting-started/cli-reference.md)
- [I need a project setting](configuration/index.md)

## The first edit

In [Getting started](getting-started/index.md#edit-visually), you change the starter note title from `Next steps` to `Before you begin` in Gutenberg, check the Markdown after saving, and preview the page. A second change with a text editor or a coding agent is an optional follow-up on the same page.

## Commands

| Command | What it does |
| --- | --- |
| `gutendocs init [directory]` | Creates a new project. |
| `gutendocs edit` | Opens the project in Gutenberg. |
| `gutendocs check` | Checks configuration, frontmatter, links, and images. |
| `gutendocs build` | Writes the static site to `dist/` by default. |
| `gutendocs preview` | Shows the built site in a browser. |
| `gutendocs deploy [target]` | Builds the site and copies or uploads it to a target in `gutendocs.json`. |

For command options, see [CLI reference](getting-started/cli-reference.md). For `gutendocs.json` settings, see [Configuration](configuration/index.md). For callouts, tabs, code, steps, cards, and version badges, see [Built-in blocks](blocks/index.md).

## Project files

A Gutendocs project has a `gutendocs.json` file and a `docs/` folder. Pages are in `docs/pages/`, posts are in `docs/posts/`, and images are beside the Markdown files that use them.

![Diagram with three boxes connected by arrows: your project with gutendocs.json and docs on the left, gutendocs build in the middle, and the dist output folder on the right.](architecture.svg)

This site is built with Gutendocs. The marketing site is at [gutendocs.com](https://gutendocs.com), and the source is at [github.com/PressWOW/gutendocs](https://github.com/PressWOW/gutendocs). Gutendocs is source-available, not OSI-approved open source. See [Licensing](licensing/index.md) for the license terms.

[Changelog](changelog/index.md) lists recent additions and fixes.

:::tip[Read the source of this site]
This documentation is a Gutendocs project in the Gutendocs repository under `public-docs/docs/`. Open a page file to see the frontmatter and Markdown that produced the page.
:::
