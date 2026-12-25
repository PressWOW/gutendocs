---
title: Getting started
order: 10
seo:
  description: Install Gutendocs in one command, create a project, make a first edit in Gutenberg and preview it.
---

If you only have a browser and someone else runs the project, go to [If you only have a browser](#if-you-only-have-a-browser). If you already have a Gutendocs project, go to [Edit visually](#edit-visually). If you want to edit Markdown in a text editor, see [Authoring](../authoring/index.md). If you want to use a coding agent, see [Agent skill](../agent-skill/index.md).

## Install the CLI

Gutendocs is source-available. It is not published as a stable npm package yet, and it is not OSI-approved open source.

### macOS and Linux

The website installer downloads and runs a first-party install script. The script installs the current GitHub `main` snapshot from [github.com/PressWOW/gutendocs](https://github.com/PressWOW/gutendocs). Read that statement before you run the command, because the command executes downloaded code.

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

### Prerequisites

You need Node.js `>=24.18.0`, npm `>=11.16.0`, and Git. You do not need PHP, a database, or a WordPress installation.

- Use a Node.js version that the chosen npm supports. The versions must form a compatible pair. For example, npm 12.2.x supports Node.js 24 and 26 in part, and excludes Node.js 25. Check `node -v` and `npm -v` before you install.
- Git must be on `PATH` with HTTPS support. If the install fails, check whether a Git `url.*.insteadOf` setting rewrites HTTPS addresses to SSH. The public install must work without GitHub credentials.
- The global npm prefix must be user-writable, and its executable directory must be on `PATH`. If the prefix is not writable, the installer can propose a user-local prefix in your home directory. It explains the proposed npm and shell profile changes and asks for your explicit consent before changing them. Open a fresh terminal afterward and run `gutendocs --version` there. A version that works only in the install terminal does not prove the fresh-terminal setup.
- If only Bun is installed, install Node.js first. Gutendocs uses WordPress Playground and PHP-WASM, which require Node.js `>=24.18.0`. Bun alone cannot run this install.

Verified configurations:

- Linux x64: Ubuntu 24.04.5 LTS (glibc 2.39), bash 5.2.21, Node.js 26.15.1, npm 12.2.3, Git 2.43.0.
- macOS arm64 (Apple Silicon): macOS 26.6.2, stock /bin/bash 3.2.57 and /bin/zsh 5.9, Node.js 24.20.0, npm 11.19.0, Git 2.54.0.

macOS x64 (Intel), Linux arm64, Linux musl, and Windows x64/arm64 remain unverified. [CLI reference](cli-reference.md#requirements) lists the platform limits.

### Windows

**Verification pending**

Native Windows verification is still pending, so there is no copyable Windows one-liner yet. Install the prerequisites manually first: Node.js `>=24.18.0`, npm `>=11.16.0` as a compatible pair, and Git for Windows. Add the global npm prefix to the user `Path`, then open a fresh terminal and check `node -v`, `npm -v`, `git --version`, and `gutendocs --version`. The default PowerShell execution policy may block local scripts. Do not change that policy to work around it. Use the direct npm install above from a terminal where the prerequisites are on `Path` only after you accept that Windows is unverified.

### Check the install

```sh title="check-install.sh"
gutendocs --version
gutendocs --help
```

A website or direct install prints `0.0.0 (github PressWOW/gutendocs#<sha>)`. The `<sha>` part is the installed public commit. Record it before you update or roll back. The next step is `gutendocs init my-docs` under [Create a project](#create-a-project).

### Pin, update, rerun, and remove

To install a recorded commit, export its full 40-character SHA before the installer runs:

```sh title="pin-install.sh"
export GUTENDOCS_COMMIT=<40-hex-sha>
curl -fsSL https://gutendocs.com/install.sh | bash
```

Replace `<40-hex-sha>` with the full SHA from `gutendocs --version`. Running the installer again for the same SHA verifies the install and leaves the working CLI in place. For a different SHA, the installer shows the old and new SHA and asks before it replaces the install. For an unattended replacement, also export `GUTENDOCS_REPLACE_SHA=<old-40-hex-sha>` with the currently installed SHA. Roll back by exporting the saved SHA as `GUTENDOCS_COMMIT` and running the installer again.

To update to the current `main` snapshot, run the website installer or the direct npm install again, then run `gutendocs --version` in a fresh terminal. To remove Gutendocs, run:

```sh title="uninstall.sh"
npm uninstall -g @presswow/gutendocs
```

Update, rollback, rerun, and removal change only the CLI installation. They leave your projects and a customized `.agents/skills/gutendocs/SKILL.md` untouched. [CLI reference](cli-reference.md#install-upgrade-and-source-fallback) has the recovery steps for failed or interrupted installs.

## Create a project

```sh title="create-project.sh"
gutendocs init my-docs && cd my-docs
```

Run `gutendocs init` with no folder name to use the current folder.

[CLI reference](cli-reference.md#what-gutendocs-init-creates) lists the files `gutendocs init` creates.

## Edit visually

Open a terminal in the project folder and run:

```sh title="edit.sh"
gutendocs edit
```

Gutendocs starts the editor and opens it in your browser. You are already signed in. Keep the terminal window open while you edit.

If the project has `docs/pages/index.md`, `gutendocs edit` opens that home page in Gutenberg. If the project has no `docs/pages/index.md`, `gutendocs edit` opens the Pages list. Select a page to edit it.

From an open page, click the WordPress icon at the top left to open the Pages or Posts list. Select any page or post in the list to edit it.

If you have an existing project, your page may have different text and no starter note. Open your page, make a small change, and click **Save**. After clicking **Save**, you can inspect the static result directly from Gutenberg's **View** controls without stopping `gutendocs edit`. Then stop the editor with `Ctrl+C` in the terminal and use [Your first build](first-build.md) to check, build, and preview your page with `gutendocs check`, `gutendocs build`, and `gutendocs preview`.

### If you only have a browser

You do not need a terminal or the project files on your computer.

1. The person who has the project opens a terminal in the project folder and runs `gutendocs edit --no-open`.
2. Your computer must be on the same network while the editor runs. That person sends you the unused `Network:` launch link printed in the terminal - not `Local:` (which works only on their computer) and not a link copied from an already-open browser address bar (each launch link works once).
3. Open the link. If the WordPress Welcome Guide opens on your first visit, close it. Open your page, make a change, and click **Save**.
4. Use Gutenberg's **View** controls to open the static preview in a new tab: choose **View** in the top bar, or choose **View Page** or **View Post** in the notice after you save. The preview uses the site's theme and includes navigation, the table of contents, rewritten links, images, and Pagefind search. No one with the project needs to run another command or send you a second link.

After **Save**, the editor shows **Saved to Markdown**: the Markdown file on disk has your change. In the preview, **Previewed locally** means you are viewing a local static build of the saved files. Neither state publishes the page. Publishing is separate: **Deploy separately with gutendocs deploy**.

The preview has a status bar. While the preview builds, the bar shows progress. If you save again, or a developer or coding agent edits the Markdown file, the bar marks the open preview **Preview outdated**. Click **Refresh** in the bar to rebuild it from the saved files. If a build fails, the bar shows the error and a **Retry** button. Fix the problem, save, and retry. If an older preview exists, the bar and the preview keep it marked **Previous preview · outdated**. Gutendocs does not mark an older preview as current.

Click **Return to editor** in the status bar to go back to Gutenberg. Your editor tab stays open, so you do not lose work. If that tab has unsaved edits, the preview warns that it shows the last saved version. Gutendocs does not discard the unsaved edits and does not save them for you. Save in Gutenberg, then refresh the preview to see them.

A draft opens in an isolated **Draft preview**, separate from published previews. Drafts stay out of published builds and out of `dist/`.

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

Gutendocs does not merge simultaneous edits. Save in Gutenberg before a developer or coding agent edits the same file, and wait for the updated page to appear before typing again. You do not need to restart `gutendocs edit` when a Markdown file changes or a new valid file is added: opening a page loads the latest file, an open page with no unsaved edits refreshes automatically, and admin lists show a notice with a refresh link when new files are available.

If a file changes while you have unsaved edits in Gutenberg, Gutendocs warns you instead of replacing either version. See [Authoring](../authoring/index.md#when-the-markdown-file-changes-on-disk) for how to handle conflicts, invalid files, and deleted files, and see [Agent skill](../agent-skill/index.md) for the agent handoff workflow.

## Create a page or post

1. If the editor fills the screen, click the WordPress icon at the top left to return to the sidebar.
2. Select **Pages -> Add Page** for a page or **Posts -> Add Post** for a post.
3. Add a title and content.
4. Select **Save draft** to save a draft, or **Publish** to save a published page or post. On a new entry, clicking **Publish** opens a confirmation step. Click **Publish** again to confirm.

**Save draft** writes `status: draft` in the file. A normal `gutendocs build` does not include drafts. **Publish** saves the page or post as published (the default, so `status` is omitted or set to `publish`), making it eligible to be included in a build. **Publish** does not deploy the page or post to your live website. Publishing to a website is a separate step with `gutendocs deploy`. See [CLI reference](cli-reference.md#publish-a-site).

The file is in `docs/pages/<slug>.md` for a page or `docs/posts/<slug>.md` for a post. Gutendocs creates `<slug>` from the title. For example, a page titled "Install guide" is `docs/pages/install-guide.md`.

## Server options and publishing

Server options for `gutendocs edit` and `gutendocs preview`, the "Launch token has already been used" message, and publishing with `gutendocs deploy` are in [CLI reference](cli-reference.md). Site settings such as `siteUrl` and search metadata are in [Configuration](../configuration/index.md).
