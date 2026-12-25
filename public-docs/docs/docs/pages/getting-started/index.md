---
# docs-goal: Install the CLI, create a starter project, and make a first visual edit in Gutenberg.
# docs-audience: First-time users setting up a project
# docs-proficiency: beginner
title: Getting started
order: 20
parent: try-gutendocs/index
seo:
  description: Install Gutendocs in one command, create a project, make a first edit in Gutenberg, and preview it.
---

If you only have a browser and someone else runs the project, go to [Edit in Gutenberg](../write-pages/edit-in-gutenberg.md#if-you-only-have-a-browser). If you already have a Gutendocs project, go to [Edit visually](#edit-visually). If you want to edit Markdown in a text editor, see [Authoring in Markdown](../authoring/index.md). If you want to use a coding agent, see [Agent skill](../agent-skill/index.md).

## Install the CLI

Gutendocs is not published as a stable npm package yet. All Gutendocs-owned work is dedicated to the public domain under CC0 1.0 Universal (`CC0-1.0`).

### Prerequisites

You need Node.js `>=24.18.0` and npm `>=11.16.0` as a compatible pair (for example, npm 12.2.x works with Node.js 24 and 26, and does not work with Node.js 25), plus Git on `PATH` with HTTPS support. The global npm prefix must be user-writable and its bin folder must be on `PATH`. You do not need PHP, a database, or a WordPress installation. If only Bun is installed, install Node.js first, because WordPress Playground and PHP-WASM need Node.js. Run `node -v`, `npm -v`, and `git --version` to check the tools before you install.

### macOS and Linux

The website installer downloads a first-party install script and runs it. The script installs the current GitHub `main` snapshot from [github.com/PressWOW/gutendocs](https://github.com/PressWOW/gutendocs). The command downloads and runs code from that address, so open the script first if you want to read it before running it.

In `bash` or `zsh` (the script runs Bash), run:

```sh title="install.sh"
curl -fsSL https://gutendocs.com/install.sh | bash
```

[View script](https://gutendocs.com/install.sh)

To inspect the script before you run it, use one download in an empty directory. Do not download it again between reading and running it:

```sh title="inspect-install.sh"
curl -fsS -o install.sh https://gutendocs.com/install.sh
less install.sh
bash ./install.sh
```

### Direct npm install

If you prefer not to run the website script, install the same public source directly:

```sh title="install-direct.sh"
npm install -g --allow-git=root github:PressWOW/gutendocs
```

`--allow-git=root` applies only to this invocation. Do not change the global npm `allow-git` or `allow-scripts` settings, and do not use `sudo`. On npm 12, blocked-script warnings during the install are expected and you do not need to approve the scripts. See [CLI reference](cli-reference.md#install-upgrade-and-source-fallback) for the warning details.

### Windows

On Windows, install the prerequisites first: Node.js `>=24.18.0` and npm `>=11.16.0` as a compatible pair, and Git for Windows. Add the global npm prefix to the user `Path`. Then install with the direct npm command above. After the install, open a new terminal window and check `node -v`, `npm -v`, `git --version`, and `gutendocs --version`. Do not change the default PowerShell execution policy to work around local script restrictions.

### Check the install

```sh title="check-install.sh"
gutendocs --version
gutendocs --help
```

A website or direct install prints `0.0.0 (github PressWOW/gutendocs#<sha>)`. Record `<sha>` before updating or rolling back. For pinning a commit, unattended replacement, rollback, uninstall, or recovering an interrupted install, see [CLI reference](cli-reference.md#pin-rerun-update-and-rollback).

## Create a project

```sh title="create-project.sh"
gutendocs init my-docs && cd my-docs
```

Run `gutendocs init` with no folder name to use the current folder. [CLI reference](cli-reference.md#what-gutendocs-init-creates) lists every file `gutendocs init` creates.

## Edit visually

Open a terminal in the project folder and run:

```sh title="edit.sh"
gutendocs edit
```

Gutendocs starts the editor and opens it in your browser. You are already signed in. Keep the terminal window open while you edit.

If someone else runs the project and sent you a browser-only editor link, you do not need a terminal or local files; see [Edit in Gutenberg](../write-pages/edit-in-gutenberg.md#if-you-only-have-a-browser).

If the project has `docs/pages/index.md`, `gutendocs edit` opens that home page in Gutenberg. Otherwise it opens the Pages list. From an open page, click the WordPress icon at the top left to switch between pages and posts.

If you have an existing project, open your page, make a small change, and click **Save**. You can inspect the static result directly from Gutenberg's **View** controls without stopping `gutendocs edit`. See [Edit in Gutenberg](../write-pages/edit-in-gutenberg.md) for the full visual editing and in-editor preview guide.

### First edit in a starter project

Do this edit in a project created with `gutendocs init my-docs`. The home page opens in Gutenberg.

1. Select the note with the title `Next steps`.
2. Change the note title to `Before you begin`.
3. Change the note text to `Create a project folder.`
4. Click **Save**.

When you save a page in Gutenberg, Gutendocs updates its Markdown file. Saving does not publish the page to your website.

![Gutenberg editor with the My Docs home page open. The note block is selected and shows the title Before you begin and the text Create a project folder.](editor-note-before-you-begin.png)

After you save, open `docs/pages/index.md` in a text editor or file viewer. The note is:

```md title="docs/pages/index.md (note after saving)"
:::note[Before you begin]
Create a project folder.
:::
```

The rest of the page keeps its text.

Stop the editor before the next command. In the terminal that runs `gutendocs edit`, press `Ctrl+C`. Or open a second terminal in the project folder and run the next commands there.

Go to [Your first build](first-build.md) to run `gutendocs check`, `gutendocs build`, and `gutendocs preview`. In the preview, the home page shows the note title `Before you begin` and the note text `Create a project folder.`

Gutendocs does not merge simultaneous edits. Save in Gutenberg before a developer or coding agent edits the same file. See [Authoring in Markdown](../authoring/index.md#when-the-markdown-file-changes-on-disk) for how Gutenberg handles disk changes and conflicts, and [Agent skill](../agent-skill/index.md) for the agent handoff workflow.

## Create a page or post

To add a page or post, use **Pages -> Add Page** or **Posts -> Add Post** in Gutenberg, add a title and content, then **Save draft** or **Publish**. The full steps, including what **Publish** writes to the file, are in [Edit in Gutenberg](../write-pages/edit-in-gutenberg.md#create-a-page-or-post). To put the site on a host, see [Publish your site](../run-your-site/publish-your-site.md).

## Next steps

- Check, build, and preview the starter project in [Your first build](first-build.md).
- Learn the visual editor and browser-only link workflow in [Edit in Gutenberg](../write-pages/edit-in-gutenberg.md).
- Look up server flags, draft builds, and install recovery in [CLI reference](cli-reference.md) and site settings in [Configuration](../configuration/index.md).
