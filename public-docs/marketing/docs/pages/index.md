---
title: Edit in Gutenberg or Markdown, publish a static site
order: 0
seo:
  title: "Gutendocs: Edit in Gutenberg or Markdown, publish a static site"
  description: Edit pages in Gutenberg or as Markdown files on your own disk, then publish a searchable static site with no WordPress server to run.
---

Edit a page in Gutenberg and click **Save**. Gutendocs updates the Markdown file on your disk. You or a coding agent can edit that same file directly. Run `gutendocs build` to create a searchable static site you can host without running WordPress.

[Get started](https://docs.gutendocs.com/getting-started/)

## Why keep both editors

Whichever editor you used last, you keep one copy of the content in the Markdown files in your project folder.

Save in Gutenberg before you edit the same file elsewhere. Gutendocs does not merge changes made at the same time in two places.

## Edit one note in Gutenberg

In [Getting started](https://docs.gutendocs.com/getting-started/), you change the starter home page note titled `Next steps` to `Before you begin` and click **Save** in Gutenberg.

The saved note in `docs/pages/index.md` is:

```md title="docs/pages/index.md"
:::note[Before you begin]
Create a project folder.
:::
```

## Install

Gutendocs is not a stable npm release yet. The installer installs the current public Gutendocs CLI from GitHub `main`; verify it with `gutendocs --version`.

```sh title="install.sh"
curl -fsSL https://gutendocs.com/install.sh | bash
```

[Getting started](https://docs.gutendocs.com/getting-started/) has the prerequisites. The [CLI reference](https://docs.gutendocs.com/getting-started/cli-reference/) has the Windows setup, the direct npm install, and update and uninstall steps.

## Read the documentation as an example

The [documentation](https://docs.gutendocs.com) runs on Gutendocs. You can read a page there and open its Markdown source in the [repository](https://github.com/PressWOW/gutendocs) to see what produced it.

See [what changed in Gutendocs](https://docs.gutendocs.com/changelog/).

## Public domain (CC0 1.0)

Gutendocs-owned code, the bundled theme and blocks, the agent skill, documentation and assets are dedicated to the public domain under **CC0 1.0 Universal (`CC0-1.0`)**. You can use and change Gutendocs for personal, non-profit or commercial projects with no fees or commercial license terms.

Third-party software keeps its own licenses. That includes WordPress Core and WordPress Playground, which Gutendocs does not bundle.

See the [Licensing](licensing.md) page for what CC0 covers and what stays separate.
