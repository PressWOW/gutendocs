---
# docs-goal: Route readers to the right section by situation and show the project layout.
# docs-audience: All readers
# docs-proficiency: beginner
title: Gutendocs documentation
order: 0
seo:
  description: Start with Gutendocs, write in Gutenberg or Markdown, run and publish a static site, customize extensions, or look up exact reference options.
---

Writers edit pages visually in Gutenberg, the WordPress block editor. Developers and coding agents edit the same Markdown files directly. Gutendocs builds those files into a searchable static site.

When you save a page in Gutenberg, Gutendocs updates its Markdown file. Saving does not publish the page to your website.

## Choose your starting point

::::cards
:::card {"title":"Someone sent me an editor link","href":"write-pages/edit-in-gutenberg.md#if-you-only-have-a-browser"}
Edit and preview pages in your browser with no terminal, install, or local project files.
:::
:::card {"title":"Try Gutendocs","href":"try-gutendocs/index.md"}
Understand how Gutendocs works, install the CLI, create a starter project, or bring existing Markdown.
:::
:::card {"title":"Run your site","href":"run-your-site/index.md"}
Structure sections, publish with dry runs, host on any static server, set up SEO and feeds, and work in Git.
:::
:::card {"title":"Customize","href":"customize/index.md"}
Build custom blocks, themes, WordPress plugins, and deploy adapters inside your project.
:::
::::

Also in this site:

- [Write pages](write-pages/index.md): visual editing in [Edit in Gutenberg](write-pages/edit-in-gutenberg.md), direct editing in [Authoring in Markdown](authoring/index.md), [Content blocks](blocks/index.md), and the [Agent skill](agent-skill/index.md).
- [Look it up](look-it-up/index.md): [Configuration](configuration/index.md) for `gutendocs.json`, [CLI reference](getting-started/cli-reference.md) for `init`, `edit`, `check`, `build`, `preview`, and `deploy`, and [Page settings](look-it-up/page-settings.md) for YAML frontmatter.
- [Help](help/index.md): [Troubleshooting](help/troubleshooting.md), [Changelog](changelog/index.md), and [Licensing](licensing/index.md).

## The first edit

In [Getting started](getting-started/index.md#edit-visually), you change the starter note title from `Next steps` to `Before you begin` in Gutenberg, inspect the Markdown after saving, and preview the page. A second change with a text editor or a coding agent is an optional follow-up on the same page.

## Project files

A Gutendocs project has a `gutendocs.json` file and a `docs/` folder. Pages are in `docs/pages/`, posts are in `docs/posts/`, and images are beside the Markdown files that use them.

![Diagram with three boxes connected by arrows: your project with gutendocs.json and docs on the left, gutendocs build in the middle, and the dist output folder on the right.](architecture.svg)

This site is built with Gutendocs. The marketing site is at [gutendocs.com](https://gutendocs.com), and the source is at [github.com/PressWOW/gutendocs](https://github.com/PressWOW/gutendocs). Gutendocs-owned work is dedicated to the public domain under CC0 1.0 Universal (`CC0-1.0`). See [Licensing](licensing/index.md) for scope and third-party notices.

[Changelog](changelog/index.md) lists recent additions and fixes.

:::tip[Read the source of this site]
This documentation is a Gutendocs project in the Gutendocs repository under `public-docs/docs/`. Open a page file to see the frontmatter and Markdown that produced the page.
:::
