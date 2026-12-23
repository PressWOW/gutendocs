---
title: Getting Started
order: 10
---

This page takes you from an empty folder to a deployed site. You need Node.js 24 or newer and Git. You do not need PHP, a database, or a WordPress installation, because Gutendocs fetches WordPress on demand when you edit or build and never bundles it into your project.

## Install the CLI

```sh title="install.sh"
npm install --global @presswow/gutendocs
gutendocs --help
```

The CLI has four commands: `init`, `edit`, `build`, and `deploy`. Running `gutendocs` with no command prints the same help as `--help`.

## Create a project

:::steps
1. Run `gutendocs init my-docs` to create a project in a new `my-docs` folder. Run it with no argument to use the current folder.
2. Open `my-docs/docs/pages/index.md`. That file is your home page, and the starter already shows a callout you can edit.
3. Run `gutendocs edit` inside the project to open Gutenberg, or edit the Markdown directly.
4. Run `gutendocs build` to write the static site to `dist/`.
5. Add a deploy target to `gutendocs.json`, then run `gutendocs deploy live` to publish it.
:::

What `init` writes:

| Path | Purpose |
| --- | --- |
| `gutendocs.json` | Project config. Starts with only `version` and `title`; everything else has defaults. |
| `docs/pages/index.md` | Starter home page with YAML frontmatter and a callout. |
| `docs/posts/` | Empty folder for dated posts, ready when you need it. |
| `.agents/skills/gutendocs/SKILL.md` | Guide that teaches coding agents how to work in this project. See [Agent Skill](../agent-skill/index.md). |
| `.gitignore` | Entries for `dist/` and `.gutendocs/` so build output stays out of Git. |

If a file already exists, `init` keeps it and reports it as preserved instead of overwriting your work.

## Edit visually

```sh title="edit.sh"
gutendocs edit
gutendocs edit --host 0.0.0.0 --port 8080 --no-open
```

`gutendocs edit` starts the local editor and prints the address. By default it picks a free port, binds to `0.0.0.0`, and opens your browser. You land in wp-admin already logged in, with the menus you do not need for documentation hidden. Saving a page writes back to its Markdown file, so commit the file and the change is in Git like any other.

| Option | Effect |
| --- | --- |
| `--host HOST` | Interface to bind. Default `0.0.0.0`, so other devices on your network can reach the editor. |
| `--port N` | Port to listen on, 1 to 65535. Omit it to get a free port automatically. |
| `--no-open` | Print the editor address without opening a browser. |

:::warning[Editors and Git]
While `gutendocs edit` is running, avoid editing the same Markdown file in another editor. Two writers on one file will fight, and Git will show you the conflict. Pick one place to edit at a time.
:::

## Build the static site

```sh title="build.sh"
gutendocs build
gutendocs build --include-drafts
```

The build writes finished pages, resized images, and the Pagefind search index to the output folder, `dist/` by default. Pages with `status: draft` in their frontmatter are left out unless you pass `--include-drafts`. The build never contacts a deploy target, so it is safe to run in CI on every push.

## Deploy

Add a target to `gutendocs.json` first. This site deploys over `rsync`:

```json title="gutendocs.json"
{
  "version": 1,
  "title": "Gutendocs Docs",
  "deploy": {
    "live": {
      "plugin": "rsync",
      "options": { "host": "hetzner", "path": "~/public_html/docs.gutendocs.com" }
    }
  }
}
```

```sh title="deploy.sh"
gutendocs deploy live
gutendocs deploy live --dry-run
gutendocs deploy live --skip-build
```

| Option | Effect |
| --- | --- |
| `[target]` | Target name from `gutendocs.json`. Defaults to a target named `default`. |
| `--dry-run` | Show what would change without uploading anything. |
| `--skip-build` | Deploy the existing output instead of building first. The build manifest is verified before anything uploads. |
| `--delete` | Also remove files that were deployed before and are no longer in the build. Only files Gutendocs deployed itself are ever removed. |

Credentials never go in `gutendocs.json`. The `rsync` and `sftp` adapters use your SSH agent, your SSH keys, or environment variables, and deploy logs redact secrets.

Next: your first real build, in [Your first build](first-build.md), then [Configuration](../configuration/index.md).
