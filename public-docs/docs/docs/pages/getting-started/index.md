---
title: Getting started
order: 10
seo:
  description: Install Gutendocs in one command, create a project, make a first edit in Gutenberg and preview it.
---

If you only have a browser and someone else runs the project, go to [If you only have a browser](#if-you-only-have-a-browser). If you already have a Gutendocs project, go to [Edit visually](#edit-visually). If you want to edit Markdown in a text editor, see [Authoring](../authoring/index.md). If you want to use a coding agent, see [Agent skill](../agent-skill/index.md).

## Install the CLI

Gutendocs is not published on npm yet. Install the current public source from [github.com/PressWOW/gutendocs](https://github.com/PressWOW/gutendocs) in one command:

```sh title="install.sh"
npm install -g --allow-git=root github:PressWOW/gutendocs
```

The command installs the moving `main` branch. It is not a stable release, and you do not need to keep a source checkout.

You need Node.js, npm, and Git. `package.json` declares Node.js `>= 24.18.0` and npm `>= 11.16.0`. Git must be on `PATH` with HTTPS access, and the global npm prefix must be user-writable and on `PATH`. You do not need PHP, a database, or a WordPress installation.

The declared versions are the minimum. Gutendocs was tested on Linux x64 (glibc 2.39, Git 2.43.0) with Node.js 24.18.0 and npm 11.16.0, Node.js 26.15.1 and npm 11.21.3, and Node.js 26.15.1 and npm 12.2.3. macOS, Windows, and Linux musl have not been tested yet. [CLI reference](cli-reference.md#requirements) lists the platform limits and the npm and Node.js pairing.

`--allow-git=root` applies only to this command, so you do not need to change any global npm settings. On npm 12, blocked-script warnings during the install are expected and you do not need to approve the scripts. See [CLI reference](cli-reference.md#install-upgrade-and-source-fallback) for the full warning details, `url.*.insteadOf` troubleshooting, platform limits, version output, upgrade, rollback, uninstall, and the contributor checkout fallback.

Check the install and record the installed commit:

```sh title="check-install.sh"
gutendocs --version
gutendocs --help
```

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
