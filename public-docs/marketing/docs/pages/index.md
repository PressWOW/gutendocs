---
title: Write documentation visually or in Markdown
order: 0
seo:
  title: "Gutendocs: Write documentation visually or in Markdown"
  description: Writers edit in Gutenberg and developers and agents edit Markdown. Both edit the same files and publish a searchable static site.
---

Writers edit pages in Gutenberg, the WordPress block editor. Developers and coding agents edit the same local Markdown files directly. The team publishes the result as searchable static HTML anywhere, without a running WordPress server.

[Get started](https://docs.gutendocs.com/getting-started/)

## One page, changed in both editors

A starter home page has a note titled `Next steps`. A writer changes the title to `Before you begin` and the text to `Create a project folder.` in Gutenberg and clicks **Save**. The Markdown file then has:

```md title="docs/pages/index.md"
:::note[Before you begin]
Create a project folder.
:::
```

A developer or coding agent changes one line in the same file to `Create an empty project folder.` After a check and a build, the preview shows both changes on the same page.

The [Getting started tutorial](https://docs.gutendocs.com/getting-started/) gives the full steps for this change.

![Diagram with three boxes: a writer in the Gutenberg editor on the left, the shared Markdown file in the middle, and a developer or AI agent in a text editor on the right. Both sides edit the same file.](workflow.svg)

## See it in use

Read the [live documentation](https://docs.gutendocs.com) and the [Built-in blocks guide](https://docs.gutendocs.com/blocks/), then read the guide's [source file](https://github.com/PressWOW/gutendocs/blob/main/public-docs/docs/docs/pages/blocks/index.md) to see the Markdown behind a live Gutendocs page. Get the source and file issues at [github.com/PressWOW/gutendocs](https://github.com/PressWOW/gutendocs).

See [what changed in Gutendocs](https://docs.gutendocs.com/changelog/).

## Source-available

Gutendocs is source-available, not OSI-approved open source. Use is free for some teams and commercial for others, subject to the license terms. The [Licensing](licensing.md) page states who can use Gutendocs for free, who needs a commercial license, and when each release converts to Apache-2.0.
