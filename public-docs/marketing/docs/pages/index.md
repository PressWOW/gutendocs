---
title: Write documentation visually or in Markdown
order: 0
seo:
  title: "Gutendocs: Write documentation visually or in Markdown"
  description: Writers edit in Gutenberg and developers and agents edit Markdown. Both edit the same files and publish a searchable static site.
---

Writers edit pages in Gutenberg, the WordPress block editor. Developers and coding agents edit the same local Markdown files directly. The team publishes the result as searchable static HTML anywhere, without a running WordPress server.

[Get started](https://docs.gutendocs.com/getting-started/) [Install](#install)

## One page, changed in both editors

A starter home page has a note titled `Next steps`. A writer changes the title to `Before you begin` and the text to `Create a project folder.` in Gutenberg and clicks **Save**. The Markdown file then has:

```md title="docs/pages/index.md"
:::note[Before you begin]
Create a project folder.
:::
```

A developer or coding agent changes one line in the same file to `Create an empty project folder.` `gutendocs preview` shows both changes on the local site, and `gutendocs build` exports them to static HTML.

[Getting started](https://docs.gutendocs.com/getting-started/) gives the steps for the first change in Gutenberg. [Your first build](https://docs.gutendocs.com/getting-started/first-build/) gives the check, build, and local preview steps, including the second change in a text editor or with a coding agent.

![Diagram with three stacked boxes: a writer in the Gutenberg editor at the top, the shared Markdown file in the middle, and a developer or AI agent in a text editor at the bottom. Both sides edit the same file.](workflow.svg)

## Install

The install command downloads and runs a first-party script that installs the current public source from GitHub `main` (not a stable npm release yet).

:::install-option {"slug":"macos","title":"macOS"}
Requires Node.js `>=24.18.0`, npm `>=11.16.0`, and Git.

```sh title="bash / zsh"
curl -fsSL https://gutendocs.com/install.sh | bash
```

[View script](https://gutendocs.com/install.sh) or [inspect before running](https://docs.gutendocs.com/getting-started/#macos-and-linux).
:::

:::install-option {"slug":"linux","title":"Linux"}
Requires Node.js `>=24.18.0`, npm `>=11.16.0`, and Git.

```sh title="bash / zsh"
curl -fsSL https://gutendocs.com/install.sh | bash
```

[View script](https://gutendocs.com/install.sh) or [inspect before running](https://docs.gutendocs.com/getting-started/#macos-and-linux).
:::

:::install-option {"slug":"windows","title":"Windows"}
On Windows, install Node.js, npm, and Git for Windows first, then install with the direct npm command.

See [Windows steps](https://docs.gutendocs.com/getting-started/#windows) for the manual setup steps.
:::

Need direct npm install, inspection steps, or full compatibility details? See [Getting started](https://docs.gutendocs.com/getting-started/) and the [CLI reference](https://docs.gutendocs.com/getting-started/cli-reference/).

If you already have an editor link, you do not need to install anything; see [Edit in Gutenberg](https://docs.gutendocs.com/write-pages/edit-in-gutenberg/#if-you-only-have-a-browser).

## See it in use

Read the [live documentation](https://docs.gutendocs.com) and the [Content blocks guide](https://docs.gutendocs.com/blocks/), then read the guide's [source file](https://github.com/PressWOW/gutendocs/blob/main/public-docs/docs/docs/pages/blocks/index.md) to see the Markdown behind a live Gutendocs page. Get the source and file issues at [github.com/PressWOW/gutendocs](https://github.com/PressWOW/gutendocs).

See [what changed in Gutendocs](https://docs.gutendocs.com/changelog/).

## Public domain (CC0 1.0)

All Gutendocs-owned code, WordPress bridge files, bundled theme and blocks, agent skill, documentation, and assets are dedicated to the public domain under **CC0 1.0 Universal (`CC0-1.0`)**.

Use, modify, and distribute Gutendocs for personal, non-profit, or commercial projects without fees, thresholds, or commercial license terms. Third-party dependencies, WordPress Core, and WordPress Playground remain under their own licenses (including `GPL-2.0-or-later`).

See the [Licensing](licensing.md) page for scope and third-party boundaries.
