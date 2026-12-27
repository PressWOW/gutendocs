---
# docs-goal: Take you from an empty folder to an edited starter site, static build, and local preview.
# docs-audience: Single reader, first run
# docs-proficiency: Knows WordPress, Markdown, and a terminal; new to Gutendocs
title: Getting started
order: 10
parent: null
aliases:
  - /getting-started/first-build/
seo:
  description: Install Gutendocs, create a starter project, edit a page in Gutenberg, inspect the saved Markdown, check, build, and preview locally.
---

Go from an empty folder to an edited starter site, a static export, and a local WordPress preview.

## Install Gutendocs

You need Node.js `>=24.18.0` and npm `>=11.16.0`. You do not need Git, PHP, a database, or a WordPress installation.

For Windows setup, direct npm install, updates, uninstall steps, or Node/npm compatibility notes, see [CLI reference](cli-reference.md#install-update-and-uninstall) before installing.

On macOS and Linux (in `bash` or `zsh`), install the current public GitHub `main` snapshot:

```sh title="Install Gutendocs"
curl -fsSL https://gutendocs.com/install.sh | bash
```

Check the install in a fresh terminal:

```sh title="Check installed version"
gutendocs --version
```

A standalone install prints `0.0.0 (github PressWOW/gutendocs#<sha>)`.

## Create a starter project

Create a new project folder and enter it:

```sh title="Create starter project"
gutendocs init my-docs && cd my-docs
```

This creates the starter home page at `docs/pages/index.md`, `docs/posts/`, and `.gitignore` (see [CLI reference](cli-reference.md#what-gutendocs-init-creates) for the full list). Defaults apply until you add an optional `gutendocs.json`. The command does not copy the agent skill into the project. Install the skill once with `gutendocs skill install --global`; see [Agent skill](../agent-skill/index.md).

If you are already inside an empty folder, running `gutendocs edit` sets up the same starter automatically.

## Edit the starter page in Gutenberg

Start the local editor:

```sh title="Open WordPress admin"
gutendocs edit
```

`gutendocs edit` opens the WordPress Pages list (`/wp-admin/edit.php?post_type=page`) in your browser signed in automatically. Use the printed `Local:` address in the terminal if you need to open it again; the port is not fixed. Keep this terminal window open while you edit.

1. Open **My Docs**.
2. Select the note block titled `Next steps`.
3. Change the note title to `Before you begin`.
4. Change the note text to `Create a project folder.`
5. Click **Save**.

Saving updates the Markdown file on disk. It does not publish the site.

![Gutenberg editor with the My Docs home page open. The Callout block is selected and shows the title Before you begin and the text Create a project folder, with the Page updated notice at the bottom.](editor-note-before-you-begin.png)

## Inspect the saved Markdown

Open `docs/pages/index.md` in your editor. The note now reads:

```md title="docs/pages/index.md"
:::note[Before you begin]
Create a project folder.
:::
```

The rest of the page stays unchanged. You can edit this same file directly in a text editor or with a coding agent. Always click **Save** in Gutenberg before editing the file elsewhere; see [Authoring in Markdown](../authoring/index.md#when-the-file-changes-on-disk) for disk changes and conflicts.

## Check, build, and preview

Open a second terminal in `my-docs` (leave `gutendocs edit` running in the first terminal, or stop it with `Ctrl+C` first).

Validate the project offline:

```sh title="Validate project offline"
gutendocs check
```

A passing run prints `Checked 1 document. 0 errors, 0 warnings.`

Export the searchable static site to `dist/`:

```sh title="Build static site"
gutendocs build
```

`gutendocs build` writes static HTML, processed assets, and a Pagefind search index into `dist/`. To export to a different folder or upload the site to a host, see [Publish your site](../run-your-site/publish-your-site.md).

Open the local WordPress site frontend directly to inspect your edited page:

```sh title="Open local WordPress preview"
gutendocs preview
```

`gutendocs preview` opens the site frontend (`/`) on the same local WordPress site at the printed `Local:` address (separate from `dist/`), showing `Before you begin` and `Create a project folder.`

![Local WordPress frontend showing the My Docs home page with the Before you begin callout and text Create a project folder.](preview-before-you-begin.png)

Press `Ctrl+C` in the terminal running the local server when you are done.

## Next steps

- Learn visual editing controls and drafts in [Edit in Gutenberg](../write-pages/edit-in-gutenberg.md).
- Edit Markdown directly, add tooltips and internal comments, or bring an existing Markdown file in [Authoring in Markdown](../authoring/index.md).
- Give bounded tasks to a coding agent with [Agent skill](../agent-skill/index.md).
- Look up every command flag in [CLI reference](cli-reference.md) and optional settings in [Configuration](../configuration/index.md).
