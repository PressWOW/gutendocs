---
# docs-prior-knowledge: None about Gutendocs.
# docs-task: Install Gutendocs, create a starter project, make a first edit in Gutenberg, preview the site, and run a static build.
# docs-goal: Have a working local starter project in my-docs/, see a Gutenberg edit reflected in docs/pages/index.md, view the local preview, and produce static output in dist/.
# docs-scope: Node.js and npm prerequisites, installing the latest published release with npm install -g @presswow/gutendocs as the primary command on all platforms plus the optional macOS/Linux installer script (with a link to the CLI reference for updating, uninstalling, and development builds), gutendocs init my-docs, opening and editing the starter page in Gutenberg with screenshots, running gutendocs check, gutendocs build, and gutendocs preview, and next-step links.
# docs-out-of-scope: Optional gutendocs.json configuration, agent skill installation, alternative install methods, hosting details, or explaining internal file-derivation mechanics.
title: Getting started
order: 10
seo:
  description: Install Gutendocs, create a starter project, make a first edit in Gutenberg, preview the site, and build static HTML.
---

Gutendocs is a static site generator that stores pages as local Markdown files and lets you edit them visually in Gutenberg.

## Before you begin

You need Node.js and npm as a compatible pair:

- Node.js `>=24.18.0`
- npm `>=11.16.0`

Run these commands to check the versions on your system:

```sh
node --version
npm --version
```

If a version is missing or too old, install a supported Node.js release from [the Node.js downloads page](https://nodejs.org/en/download). The release includes npm. You do not need Git, PHP, a database, or a WordPress installation, because Gutendocs runs a local WordPress session for editing and exports static files for publishing.

## Install Gutendocs

On macOS, Linux, or Windows, install Gutendocs with npm:

```sh
npm install -g @presswow/gutendocs
```

This command installs the latest published `@presswow/gutendocs` release from npm.

On macOS and Linux, you can use the installer script instead. In `bash` or `zsh`, run this command:

```sh
curl -fsSL https://gutendocs.com/install.sh | bash
```

The installer checks the prerequisites and your `PATH` before it installs the same release.

Check the install with this command:

```sh
gutendocs --version
```

The command prints the installed Gutendocs version. For updating, uninstalling, or installing the development `main` branch, see the [CLI reference](../reference/cli.md).

## Create a starter project

From the folder where you want to keep your project, create a starter project and enter it:

```sh
gutendocs init my-docs
cd my-docs
```

`gutendocs init my-docs` creates a starter project in `my-docs/`. The command creates a starter home page at `docs/pages/index.md`. Run all remaining commands on this page from inside `my-docs/`.

## Edit the starter page in Gutenberg

Start the local editor from inside `my-docs/`:

```sh
gutendocs edit
```

`gutendocs edit` starts a local WordPress session and opens the **Pages** list in your browser. If your browser does not open, copy the local URL printed in your terminal. Keep this terminal running while you edit.

![WordPress Pages list for the starter project, showing the My Docs home page](pages-list-my-docs.png)

The Pages list shows one page, My Docs, which is the starter home page. Select the page title **My Docs** to open the page in Gutenberg.

In the editor, change the starter note:

1. Select the note block titled `Next steps`.
2. Enter `Before you begin` as the note title.
3. Enter `Create a project folder.` as the note text.
4. Select **Save**, or press `Ctrl+S` on Windows and Linux or `Cmd+S` on macOS.

![Gutenberg editor for the starter home page after changing the note to Before you begin, with the Page updated confirmation](editor-note-before-you-begin.png)

Saving in Gutenberg updates the Markdown file. Open `docs/pages/index.md` in a text editor to confirm that the note reads:

```md
:::note[Before you begin]
Create a project folder.
:::
```

For a fuller tour of the editor, see [Edit in Gutenberg](../guides/edit-in-gutenberg.md). To edit the same files as text instead, see [Write in Markdown](../guides/write-in-markdown.md).

## Check and build the site

Open a second terminal in `my-docs/` and validate the project:

```sh
gutendocs check
```

`gutendocs check` validates the configuration, frontmatter, links, heading anchors, and assets offline. Fix any errors the command reports and run it again until it passes.

Export the static site to `dist/`:

```sh
gutendocs build
```

`gutendocs build` runs `gutendocs check` once and exports static HTML and assets to `dist/`. The files in `dist/` run on any static host without WordPress or PHP.

## Preview the site

In the second terminal, start the local preview:

```sh
gutendocs preview
```

`gutendocs preview` opens the local site in your browser and reuses the running WordPress session from `gutendocs edit`. If your browser does not open, copy the local URL printed in your terminal.

![Local preview of the starter home page, showing the My Docs heading and the Before you begin note](preview-before-you-begin.png)

The preview shows the edit you saved in Gutenberg. When you finish, return to the terminal that runs `gutendocs edit` and press `Ctrl+C` to stop the local session.

## Next steps

Use these guides to continue working with your site:

- Edit pages visually with [Edit in Gutenberg](../guides/edit-in-gutenberg.md) or as text with [Write in Markdown](../guides/write-in-markdown.md).
- Publish the output in `dist/` with [Build and host](../guides/build-and-host.md).
- Look up exact commands and options in the [CLI reference](../reference/cli.md).
