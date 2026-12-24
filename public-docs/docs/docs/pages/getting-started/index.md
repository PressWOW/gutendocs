---
title: Getting started
order: 10
seo:
  description: Install Gutendocs from source, create your first project, edit it in Gutenberg or Markdown, build it, and deploy it.
---

Start from an empty folder with Node.js 24 or newer and Git. You don’t need PHP, a database, or a WordPress installation. Gutendocs fetches WordPress on demand when you edit or build, and it isn’t stored in your project.

If you already have a Gutendocs project, skip the install. For visual editing, run `gutendocs edit` in the project (see [Edit visually](#edit-visually)). For Markdown editing, see [Authoring](../authoring/index.md). For coding agents, see [Agent skill](../agent-skill/index.md).

## Install the CLI

Gutendocs isn’t published on npm yet. Install it from the public GitHub repository at [github.com/PressWOW/gutendocs](https://github.com/PressWOW/gutendocs):

```sh title="install.sh"
git clone https://github.com/PressWOW/gutendocs.git
cd gutendocs
npm ci
npm install --global .
cd ..
```

Keep the cloned `gutendocs` folder. The global install links to it, so deleting it breaks the `gutendocs` command.

The CLI has six commands: `init`, `edit`, `check`, `build`, `preview`, and `deploy`. Running `gutendocs` with no command prints the same help as `gutendocs --help`.

## Quick start

:::steps
1. Run `gutendocs init my-docs` to create a project in a new `my-docs` folder beside the `gutendocs` checkout, then run `cd my-docs`. Run `gutendocs init` with no argument to use the current folder.
2. Open `my-docs/docs/pages/index.md`. That file is your home page, and it already includes a sample callout you can edit.
3. Run `gutendocs edit` inside the project to open Gutenberg, or edit the Markdown directly.
4. Run `gutendocs check` to catch config, frontmatter, link, or asset errors, then run `gutendocs build` to write the static site to `dist/`.
5. Run `gutendocs preview` to check the built site in your browser, then add a deploy target to `gutendocs.json` and publish with a dry run first.
:::

## Create a project

What `init` writes:

| Path | Purpose |
| --- | --- |
| `gutendocs.json` | Project config. Starts with only `version` and `title`; everything else has defaults. |
| `docs/pages/index.md` | Starter home page with YAML frontmatter and a callout. |
| `docs/posts/` | Empty folder for dated posts. |
| `.agents/skills/gutendocs/SKILL.md` | Guide that teaches coding agents how to work in this project. See [Agent skill](../agent-skill/index.md). |
| `.gitignore` | Entries for `dist/` and `.gutendocs/` so build output stays out of Git. |

Re-running `init` in an existing project is safe. It adds anything missing, including the agent skill, and keeps files that already exist without overwriting your changes.

## Edit visually

```sh title="edit.sh"
gutendocs edit
```

`gutendocs edit` starts the local editor and opens it in your browser, with you already logged in. There’s no login screen: the editor address carries a single-use launch token. If you reopen a used link, the editor shows “Launch token has already been used”, so start `gutendocs edit` again for a fresh link. Saving a page in Gutenberg writes back to its Markdown file. Commit the file and the change is in Git like any other.

To bind the editor to a specific address without opening a browser:

```sh title="edit-server.sh"
gutendocs edit --host 0.0.0.0 --port 8080 --no-open
```

The document sidebar has a Gutendocs panel for SEO title, description, `noindex`, social image, and RSS feed inclusion, with the inherited value shown next to each override. The WordPress Featured Image control is available on pages, posts, and custom types. [Authoring](../authoring/index.md) shows how those fields map to frontmatter.

| Option | Effect |
| --- | --- |
| `--host HOST` | Interface to bind. Default `0.0.0.0`, so other devices on your network can reach the editor. |
| `--port N` | Port to listen on, 1 to 65535. Omit it to get a free port automatically. |
| `--no-open` | Print the editor address without opening a browser. |

Work on a page in one place at a time, because Gutendocs does not merge simultaneous edits. Save in Gutenberg, let the developer or coding agent finish editing the file, and wait for the updated page to appear before typing again. You do not need to restart `gutendocs edit` when a Markdown file changes or a new valid file is added: opening a page loads the latest file, an open page with no unsaved edits refreshes on its own, and admin lists show a notice with a refresh link when new files are available.

If a file changes while you have unsaved edits in Gutenberg, Gutendocs warns you instead of replacing either version. See [Authoring](../authoring/index.md#when-the-markdown-file-changes-on-disk) for how to handle conflicts, invalid files, and deleted files. Stop the editor with `Ctrl+C` when you are done, and see [Agent skill](../agent-skill/index.md) for the agent handoff workflow.

## Check the project

```sh title="check.sh"
gutendocs check
```

`gutendocs check` validates `gutendocs.json`, frontmatter, internal links and heading anchors, local images, aliases, local block configs, and Markdown round-tripping without starting WordPress, writing files, or using the network. It exits `0` on pass or warnings only and `1` on errors. See [Your first build](first-build.md) for a worked example.

## Build the static site

```sh title="build.sh"
gutendocs build
```

The first build fetches the current WordPress release, so it may run for a while with no output before it prints a line like `Built N pages, M assets, indexed N pages -> dist/`.

The build writes finished pages, resized images, and the Pagefind search index to the output folder, `dist/` by default. Pages with `status: draft` in their frontmatter are left out. The build never contacts a deploy target, so it’s safe to run in CI on every push.

The build writes search and social metadata for each page. Set `siteUrl` in `gutendocs.json` to add canonical URLs and, by default, a sitemap linked from `robots.txt`. Gutendocs writes RSS 2.0 feeds only when at least one eligible entry has feeds enabled. Feeds are on by default for posts and off for pages.

Drafts and entries with `seo.noindex: true` stay out of `sitemap.xml` and feeds even in an `--include-drafts` preview. Without `siteUrl`, the build skips canonical URLs, the sitemap, and feeds, omits the sitemap line in `robots.txt`, and prints a note explaining why. [Configuration](../configuration/index.md) covers each setting.

To preview draft pages as well:

```sh title="build-drafts.sh"
gutendocs build --include-drafts
```

## Preview the build locally

Serve `dist/` with `gutendocs preview`. Opening `dist/index.html` directly as a file breaks page links and search.

```sh title="preview.sh"
gutendocs preview
```

`gutendocs preview` serves your existing build output without starting WordPress, watching files, or rebuilding automatically. It prints `Local:` and `Network:` URLs on the default `0.0.0.0` bind, serves redirect stubs from `aliases`, and returns real HTTP `404` responses with your built `404.html`. Use `--port N`, `--host HOST`, and `--no-open` as in `gutendocs edit`, and press `Ctrl+C` to stop.

When you preview a draft build created with `gutendocs build --include-drafts`, `gutendocs preview` prints a draft warning. Bind loopback only with `gutendocs preview --host 127.0.0.1` so draft pages stay on your machine, and run a clean `gutendocs build` before sharing a preview URL or deploying.

## Deploy

Add a target to `gutendocs.json` first. Start with a local folder target so you can see exactly what a deploy copies before anything leaves your machine:

```json title="gutendocs.json"
{
  "version": 1,
  "title": "My docs",
  "deploy": {
    "local-copy": {
      "plugin": "folder",
      "options": { "path": "../site-output" }
    }
  }
}
```

Start with a dry run. It shows what would change without copying or uploading anything:

```sh title="deploy-dry-run.sh"
gutendocs deploy local-copy --dry-run
```

When the dry run looks right, deploy for real:

```sh title="deploy.sh"
gutendocs deploy local-copy
```

To publish existing output without rebuilding:

```sh title="deploy-skip-build.sh"
gutendocs deploy local-copy --skip-build
```

| Option | Effect |
| --- | --- |
| `[target]` | Target name from `gutendocs.json`. Defaults to a target named `default`. |
| `--dry-run` | Show what would change without uploading anything. |
| `--skip-build` | Deploy the existing output instead of building first. Gutendocs verifies the build manifest before uploading. |
| `--delete` | Remove previously deployed files that are no longer in the build. Gutendocs only removes files it deployed itself. |

Credentials never go in `gutendocs.json`. The `rsync` and `sftp` adapters use your SSH agent, your SSH keys, or environment variables, and deploy logs redact secrets. [Configuration](../configuration/index.md) documents every adapter and option.
