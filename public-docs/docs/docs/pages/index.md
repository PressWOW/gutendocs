---
# docs-goal: Route a reader to the right task first, then summarize the editing model.
# docs-audience: Single reader, first visit
# docs-proficiency: Terminal and file basics; new to Gutendocs
title: Gutendocs documentation
order: 0
aliases:
  - /try-gutendocs/
  - /try-gutendocs/how-it-works/
seo:
  description: Start a Gutendocs project, edit pages in Gutenberg or Markdown, build a searchable static site, extend with custom blocks or themes, or look up exact options.
---

Start a project, edit pages in Gutenberg or Markdown, and publish a searchable static site.

## Choose a task

::::cards
:::card {"title":"Getting started","href":"getting-started/index.md"}
Install Gutendocs, create a starter project, make your first edit, check, build, and preview locally.
:::
:::card {"title":"Write pages","href":"write-pages/index.md"}
Edit in Gutenberg or Markdown, use content blocks, manage images, and work with a coding agent.
:::
:::card {"title":"Run your site","href":"run-your-site/index.md"}
Organize sections, build and inspect static HTML, host the output, and configure SEO, sitemaps, and feeds.
:::
:::card {"title":"Customize","href":"customize/index.md"}
Select or scaffold a WordPress theme, build a custom block, or add project plugins.
:::
::::

Also in these docs:

- [Look it up](look-it-up/index.md): [CLI reference](getting-started/cli-reference.md), [Configuration](configuration/index.md), and [Page settings](look-it-up/page-settings.md).
- [Help](help/index.md): [Troubleshooting](help/troubleshooting.md) and [Changelog](changelog/index.md).

## How Gutendocs works

Your Markdown files under `docs/` are the single copy of your site. `gutendocs edit` starts a local WordPress server and prints a `Local:` link to the list of pages, `gutendocs preview` opens the same local site, and `gutendocs build` writes static HTML, images, and Pagefind search to `dist/` with no WordPress server to host.

This documentation is built with Gutendocs from [github.com/PressWOW/gutendocs](https://github.com/PressWOW/gutendocs) (product overview at [gutendocs.com](https://gutendocs.com)).

Gutendocs is [CC0](https://github.com/PressWOW/gutendocs/blob/main/LICENSE). Third-party licenses apply.
