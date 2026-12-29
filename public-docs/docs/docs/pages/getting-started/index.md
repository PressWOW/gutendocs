---
# docs-goal: Take a new reader from an empty folder to a visible edit in Gutenberg, saved Markdown, static build, and local preview without guessing.
# docs-audience: Single reader, first run
# docs-proficiency: Terminal and file basics; new to Gutendocs
title: Getting started
order: 10
aliases:
  - /getting-started/first-build/
seo:
  description: Install Gutendocs, create a starter project, edit the My Docs home page in Gutenberg, inspect the saved Markdown, check, build, and preview locally.
---

## Install Gutendocs

You need Node.js `>=24.18.0` and npm `>=11.16.0`. No Git, PHP, database, or WordPress install is required. For Windows setup or a direct npm install, see [CLI reference](../look-it-up/cli-reference.md#install-update-and-uninstall).

On macOS and Linux (in `bash` or `zsh`), run:

```sh title="Install Gutendocs"
curl -fsSL https://gutendocs.com/install.sh | bash
```

Open a fresh terminal and check the install:

```sh title="Check installed version"
gutendocs --version
```

The command prints `0.0.0 (github PressWOW/gutendocs#<sha>)`, where `<sha>` is the installed commit.

## Create a starter project

From the folder where you want to keep your project, run both commands. The first creates `my-docs` and the second opens it in your terminal (do not create the folder first):

```sh title="Create starter project"
gutendocs init my-docs && cd my-docs
```

`gutendocs init` prints `Created: docs/pages/index.md, .gitignore` and sets up an empty `docs/posts/` folder. The folder name `my-docs` sets the starter home page title to **My Docs** (`title: "My Docs"` in `docs/pages/index.md`).

## Open the editor and edit My Docs

From inside `my-docs`, start the local WordPress server:

```sh title="Start the local editor"
gutendocs edit
```

`gutendocs edit` starts the local server, prints a `Local:` link in your terminal (with a port chosen at startup), and tries to open your browser. If no tab opens, open the `Local:` link printed in your terminal. Keep this terminal running while you edit.

That `Local:` link opens the list of pages (**Pages** in the WordPress sidebar), already signed in. Your starter home page appears as **My Docs — Front Page**.

![WordPress Pages list showing a single row titled My Docs — Front Page.](pages-list-my-docs.png)

[Open full-size Pages screenshot](pages-list-my-docs.png)

1. Click the page title **My Docs** to open it in Gutenberg.
2. Below the opening paragraph, click the blue **Callout** note block titled `Next steps`.
3. Change its title to `Before you begin` and its text to `Create a project folder.`
4. Click **Save** in the top right (or press `Ctrl+S` on Linux and Windows, `Cmd+S` on macOS).

Gutenberg shows `Page updated.` at the bottom and writes your change to `docs/pages/index.md` without publishing.

![Gutenberg editor with My Docs open, the Callout block showing Before you begin and Create a project folder, and the Page updated notice at the bottom.](editor-note-before-you-begin.png)

[Open full-size Gutenberg editor screenshot](editor-note-before-you-begin.png)

## Inspect the saved Markdown

Open `docs/pages/index.md` in your editor. The updated note reads:

```md title="docs/pages/index.md"
:::note[Before you begin]
Create a project folder.
:::
```

If you or a coding agent edit `docs/pages/index.md` directly later, click **Save** in Gutenberg first.

## Check, build, and preview

Open a second terminal in `my-docs` while `gutendocs edit` keeps running in the first.

Validate the project offline:

```sh title="Validate project offline"
gutendocs check
```

A passing run prints `Checked 1 document. 0 errors, 0 warnings.`

Export the static site to `dist/`:

```sh title="Build static site"
gutendocs build
```

`gutendocs build` prints a normal `No siteUrl configured...` notice (sitemap and RSS stay skipped until you set `siteUrl` in `gutendocs.json`), followed by `Built 1 page, 1 asset, indexed 1 page -> dist/`. To inspect the exported `dist/` folder over local HTTP before uploading, see [Inspect `dist/` locally](../run-your-site/publish-your-site.md#2-inspect-dist-locally).

Preview the live local WordPress site (this shows saved files from disk directly, not `dist/`):

```sh title="Open local WordPress preview"
gutendocs preview
```

`gutendocs preview` reuses the running server and prints a `Local:` link for `/` in your terminal. Open that printed link if your browser does not open it. You see **My Docs** with `Before you begin` and `Create a project folder.`

![Local WordPress frontend showing the My Docs home page with the Before you begin callout and Create a project folder.](preview-before-you-begin.png)

[Open full-size preview screenshot](preview-before-you-begin.png)

When you are done, return to the terminal running `gutendocs edit` and press `Ctrl+C` to stop the local server.

## Next steps

- Insert and edit blocks in [Edit in Gutenberg](../write-pages/edit-in-gutenberg.md).
- Edit Markdown files directly or bring an existing file in [Authoring in Markdown](../write-pages/authoring/index.md).
- Upload `dist/` to a static host in [Publish your site](../run-your-site/publish-your-site.md).
- Install the global coding agent skill in [Agent skill](../write-pages/agent-skill/index.md).
- Add an optional `gutendocs.json` in [Configuration](../look-it-up/configuration/index.md) or look up all flags in [CLI reference](../look-it-up/cli-reference.md).
