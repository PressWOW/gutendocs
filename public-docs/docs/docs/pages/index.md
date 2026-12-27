---
# docs-goal: Orient the reader in a few lines and route by job.
# docs-audience: Single reader, first visit
# docs-proficiency: Knows WordPress, Markdown, and a terminal; new to Gutendocs
title: Gutendocs documentation
order: 0
aliases:
  - /try-gutendocs/
  - /try-gutendocs/how-it-works/
seo:
  description: Start a Gutendocs project, edit pages in Gutenberg or Markdown, build a searchable static site, extend with custom blocks, or look up exact options.
---

Markdown files hold your documentation. Gutenberg edits those same files, and `gutendocs build` writes a searchable static site you can put on any static host.

When you save a page in Gutenberg, Gutendocs updates the Markdown file on disk. Saving does not publish the site.

## Choose a task

::::cards
:::card {"title":"Getting started","href":"getting-started/index.md"}
Install Gutendocs, create a starter project, make your first edit, check, build, and preview locally.
:::
:::card {"title":"Write pages","href":"write-pages/index.md"}
Edit in Gutenberg or Markdown, add tooltips and internal comments, use blocks, manage images, and work with the agent skill.
:::
:::card {"title":"Run your site","href":"run-your-site/index.md"}
Structure sections, export static HTML, host the built folder, and configure SEO metadata, sitemaps, and feeds.
:::
:::card {"title":"Customize","href":"customize/index.md"}
Create a custom block from `block.json`, or add WordPress themes and plugins to your project.
:::
::::

Also in these docs:

- [Look it up](look-it-up/index.md): [CLI reference](getting-started/cli-reference.md), [Configuration](configuration/index.md), and [Page settings](look-it-up/page-settings.md).
- [Help](help/index.md): [Troubleshooting](help/troubleshooting.md), [Changelog](changelog/index.md), and [Licensing](licensing/index.md).

## Project files

A project stores pages in `docs/pages/`, posts in `docs/posts/`, and images beside the Markdown files that use them. Add `gutendocs.json` at the project root only when you override defaults.

![Three stacked boxes connected by arrows: Your project (docs/, optional gutendocs.json), gutendocs build (HTML, images, search), and dist/ (or --output).](architecture.svg)

This documentation is built with Gutendocs from `public-docs/docs/` in [github.com/PressWOW/gutendocs](https://github.com/PressWOW/gutendocs). The product overview is at [gutendocs.com](https://gutendocs.com), and [Changelog](changelog/index.md) lists recent changes. Gutendocs-owned work is dedicated to the public domain under CC0 1.0 Universal (`CC0-1.0`); see [Licensing](licensing/index.md) for third-party notices.
