---
title: Write documentation visually or in Markdown
order: 0
seo:
  title: "Gutendocs: Write documentation visually or in Markdown"
  description: Writers edit in Gutenberg and developers and agents edit Markdown. Both edit the same files and publish a searchable static site.
---

Writers use the WordPress block editor. Developers and AI agents edit Markdown. With Gutendocs, both edit the same files.

You publish the result as a searchable static site anywhere, without maintaining a WordPress server.

[Get started](https://docs.gutendocs.com/getting-started/)

## How a writer and a developer update one guide

A team is updating its plugin guide. Readers kept adding the signup form to a page before creating it, so the writer opens `docs/pages/install.md` in the local Gutenberg editor and moves the “Create the form” step before the “Add the form to the page” step. The writer saves, and Gutendocs updates the Markdown file.

The writer stops the editor. A developer opens the same file and points the example at the form the reader has just created. The shortcode in this fictional plugin example changes from `[plugin_demo id="old-form"]` to:

```md title="docs/pages/install.md"
[plugin_demo id="signup-form"]
```

A coding agent could make that same one-line edit. The team then builds and publishes the page as static HTML on its own hosting.

![Diagram with three boxes: a writer in the Gutenberg editor on the left, the shared Markdown file in the middle, and a developer or AI agent in a text editor on the right. Both sides edit the same file, one at a time.](workflow.svg)

Both tools work on the shared Markdown file in the middle. A save in Gutenberg updates that file, and a later Markdown edit works on the saved text.

## See it in use

Read the [live documentation](https://docs.gutendocs.com) and the [Built-in blocks guide](https://docs.gutendocs.com/blocks/), then read the guide’s [source file](https://github.com/PressWOW/gutendocs/blob/main/public-docs/docs/docs/pages/blocks/index.md) to see the Markdown behind a live Gutendocs page. Get the source and file issues at [github.com/PressWOW/gutendocs](https://github.com/PressWOW/gutendocs).

## Source-available

Gutendocs is source-available, not OSI-approved open source. Use is free for some teams and commercial for others, subject to the license terms. The [Licensing](licensing.md) page states who can use Gutendocs for free, who needs a commercial license, and when each release converts to Apache-2.0.
