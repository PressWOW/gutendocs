---
title: CLI reference
order: 20
parent: getting-started/index
seo:
  description: Command options for gutendocs edit, preview, build, and deploy, launch token recovery, and publishing a site.
---

Use these options for custom server settings, draft builds, and publishing. For the first setup, edit, and preview path, see [Getting started](index.md) and [Your first build](first-build.md).

## Requirements

You need Git, npm, and Node.js. `package.json` declares Node.js `>=24`. Gutendocs was tested on Node.js 26.15 with npm 12.2.

## What gutendocs init creates

`gutendocs init my-docs` creates a `my-docs` folder with these files:

| Path | Purpose |
| --- | --- |
| `gutendocs.json` | Project settings. A new project has `version` and `title`. |
| `docs/pages/index.md` | Home page. |
| `docs/posts/` | Folder for posts. A new project has no posts. |
| `.agents/skills/gutendocs/SKILL.md` | Instructions for coding agents that work in this project. |
| `.gitignore` | Excludes `dist/` and `.gutendocs/` from Git. |

Run `gutendocs init` with no folder name to create a project in the current folder. Run `gutendocs init` again in an existing project to add missing files. Existing files keep their content.

## Help and progress output

All six commands (`init`, `edit`, `check`, `build`, `preview`, and `deploy`) accept `-h` or `--help`. The command prints usage to `stdout` and makes no changes.

`gutendocs edit`, `gutendocs build`, and `gutendocs deploy` show live progress on `stderr`. The progress includes download progress when WordPress is not cached yet. In CI or a non-TTY pipe, the progress is plain, bounded milestone lines. An interactive `gutendocs build` also prints `Next: gutendocs preview` at the end.

`gutendocs edit`, `gutendocs build`, and `gutendocs deploy` accept `-q` or `--quiet` to suppress progress output on `stderr`. Warnings, errors, exit codes, and `stdout` output are unchanged. `gutendocs init`, `gutendocs check`, and `gutendocs preview` do not accept `-q` or `--quiet`.

## WordPress download and page addresses

Gutendocs downloads WordPress if it is not cached yet. `gutendocs edit` may already have downloaded and cached it, so `gutendocs build` after an edit session may not download it again. WordPress is not stored in your project.

The build writes the static site to `dist/` by default. In the built site, `docs/pages/index.md` is at `/`, `docs/pages/<slug>.md` is at `/<slug>/`, and `docs/posts/<slug>.md` is at `/posts/<slug>/`.

## Editor and preview server options

`gutendocs edit` and `gutendocs preview` accept these options:

| Option | Effect |
| --- | --- |
| `--host HOST` | Address to bind. The default is `0.0.0.0`. |
| `--port N` | Port to use, from 1 to 65535. Omit the option to use a free port. |
| `--no-open` | Print the address and do not open a browser. |

`gutendocs edit` also accepts `-q` or `--quiet` to suppress progress output on `stderr`. `gutendocs preview` does not accept `-q` or `--quiet`. See [Help and progress output](#help-and-progress-output).

With the default `--host 0.0.0.0`, the server prints a `Local:` address and a `Network:` address. Other devices on your network can open the `Network:` address while the server runs. With `--host 127.0.0.1`, the server prints only a `Local:` address and stays on your machine. Content is shared only while the server runs; stop it to close access.

Stop `gutendocs edit` or `gutendocs preview` with `Ctrl+C`.

## Launch token has already been used

The address that `gutendocs edit` opens contains a single-use launch token. If you open a used address again, the editor shows "Launch token has already been used". Run `gutendocs edit` again to get a new address.

## Build drafts

A normal `gutendocs build` does not include pages and posts with `status: draft`. To include drafts in a local build, run:

```sh title="build-drafts.sh"
gutendocs build --include-drafts
```

Preview a draft build on your machine only:

```sh title="preview-drafts.sh"
gutendocs preview --host 127.0.0.1
```

With `--host 127.0.0.1`, the preview prints only a `Local:` address, so other devices on your network cannot open the draft build. Run a normal `gutendocs build` again before you share or publish the site.

## Publish a site

Publishing is separate from saving and previewing. Saving in Gutenberg updates a Markdown file. `gutendocs preview` shows the current build on your machine. `gutendocs deploy` builds the site and copies or uploads the output to a target.

Add a target to `gutendocs.json`. A local folder target copies the build to a folder on your machine:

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

Run a dry run first. A dry run lists the changes and does not copy or upload files:

```sh title="deploy-dry-run.sh"
gutendocs deploy local-copy --dry-run
```

Publish after you check the dry run output:

```sh title="deploy.sh"
gutendocs deploy local-copy
```

| Option | Effect |
| --- | --- |
| `[target]` | Target name from `gutendocs.json`. If you omit the name, Gutendocs uses the target named `default`. |
| `--dry-run` | Lists the changes and does not copy or upload files. |
| `--skip-build` | Publishes the existing build output. Gutendocs checks the build before it copies or uploads files. |
| `--delete` | Removes files that Gutendocs published in an earlier deploy and that are no longer in the build. |
| `-q, --quiet` | Suppresses progress output on `stderr`. Warnings, errors, exit codes, and `stdout` output are unchanged. |

Do not put passwords or keys in `gutendocs.json`. The `rsync` and `sftp` targets read credentials from your SSH agent, SSH key files, or environment variables. [Configuration](../configuration/index.md) lists every deploy target and option.

## Troubleshooting

### Broken link in gutendocs check

If a link points to a file that does not exist, `gutendocs check` reports the file, line, and column. For example, a link to `missing.md` in a page reports:

```text title="check-error.txt"
docs/pages/guide.md:10:25: error [broken-link] target="missing.md" Broken internal link "missing.md": destination document does not exist. Fix: Update the link to an existing document route or relative Markdown file.
```

Fix the link to point to an existing file, or add the missing file. Run `gutendocs check` again.

`gutendocs check` exits with code `0` when there are no errors. Warnings do not fail the check and also exit with code `0`. Errors exit with code `1`. Run `gutendocs check` in CI to stop a job when a page has an error. `gutendocs check` validates structure, frontmatter, links, and assets; it does not verify that documented commands, flags, or outputs are factually accurate.

## Files to keep in Git

Keep `gutendocs.json` and the files under `docs/` in Git. Do not keep `dist/` and `.gutendocs/` in Git. Both folders contain build output. A new project excludes both folders in `.gitignore`.

## Site URL, metadata, sitemap, and feeds

Search metadata, `siteUrl`, `sitemap.xml`, `robots.txt`, and RSS feeds are site settings in `gutendocs.json`. They are not part of the first edit or first build. [Configuration](../configuration/index.md) describes each setting and the output the build writes.
