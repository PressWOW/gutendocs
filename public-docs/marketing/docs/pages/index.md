---
title: Edit in Gutenberg or Markdown, publish a static site
order: 0
seo:
  title: "Gutendocs: Edit in Gutenberg or Markdown, publish a static site"
  description: Edit pages in Gutenberg or as Markdown files on your own disk, then publish a searchable static site with no WordPress server to run.
---

Documentation lives in Markdown files on your disk. You can edit those files in Gutenberg, in a text editor, or with a coding agent, then build a searchable static site that needs no WordPress server to host.

[Get started](https://docs.gutendocs.com/getting-started/)

## One change, three places

A new starter project opens as **My Docs**. Its home page has a note titled `Next steps` below the opening paragraph, before you have changed anything.

Edit the `Next steps` note in Gutenberg and click **Save**.

![Gutenberg editor with My Docs open, the Callout block showing Before you begin and Create a project folder, and the Page updated notice at the bottom.](assets/editor-note-before-you-begin.png)

[Open full-size Gutenberg editor screenshot](assets/editor-note-before-you-begin.png)

Gutendocs writes that change to `docs/pages/index.md`:

```md title="docs/pages/index.md"
:::note[Before you begin]
Create a project folder.
:::
```

`gutendocs build` puts the same note on the exported site:

![Exported My Docs home page showing the Before you begin note with Create a project folder.](assets/preview-before-you-begin.png)

[Open full-size exported site screenshot](assets/preview-before-you-begin.png)

You keep one copy of the content. Use Gutenberg when you want to place blocks and see the page take shape. Edit the file when that is faster, or hand it to a coding agent. The next build uses whatever you saved last.

## Install

You need Node.js >=24.18.0 and npm >=11.16.0. No Git, PHP, database, or WordPress install is needed.

On macOS and Linux, run:

```sh title="Install Gutendocs"
curl -fsSL https://gutendocs.com/install.sh | bash
```

Open a fresh terminal and check the install with `gutendocs --version`. [Getting started](https://docs.gutendocs.com/getting-started/) takes you from an empty folder to your first edit. The [CLI reference](https://docs.gutendocs.com/getting-started/cli-reference/#install-update-and-uninstall) has the Windows setup and the direct npm install.

## See it on a real site

The [documentation](https://docs.gutendocs.com/) runs on Gutendocs. Read a page there, then open its Markdown source in the [repository](https://github.com/PressWOW/gutendocs) to see what produced it.

See [what changed in Gutendocs](https://docs.gutendocs.com/changelog/).
