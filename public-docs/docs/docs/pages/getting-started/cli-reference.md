---
# docs-goal: Define every command and option
# docs-audience: All readers
# docs-proficiency: intermediate
title: CLI reference
order: 10
parent: look-it-up/index
seo:
  description: Command options for gutendocs init, edit, check, build, preview, and update-wordpress, plus static export and migration notes.
---

Use these options for custom server settings, draft builds, and publishing. For the first setup, edit, and preview path, see [Getting started](index.md) and [Your first build](first-build.md).

## Requirements

You need Node.js, npm, and Git. `package.json` declares Node.js `>=24.18.0` and npm `>=11.16.0`. Git must be on `PATH` with HTTPS support, and the global npm prefix must be user-writable and on `PATH`. You do not need PHP, a database, or a WordPress installation.

Use a compatible Node.js and npm pair. For example, npm 12.2.3 works with Node.js 24.18.0 and later in the 24 range and with Node.js 26 and later, and does not work with Node.js 25. Run `node -v` and `npm -v` to check the pair before you install. Pagefind ships prebuilt binaries for macOS, Linux, and Windows on `x64` and `arm64`, and for FreeBSD on `x64`.

If only Bun is installed, install Node.js first. Gutendocs uses WordPress Playground and PHP-WASM, which require Node.js `>=24.18.0`. Bun alone cannot run this install.

If the global npm prefix is not writable, use a user-local prefix in your home directory instead of `sudo`. The installer lists the proposed prefix, npm user config, and shell profile or user `Path` changes, explains how to undo them, and asks for your consent before changing them. After that setup, open a new terminal window and run `gutendocs --version` there.

### Windows

On Windows, install Node.js `>=24.18.0` and npm `>=11.16.0` as a compatible pair and Git for Windows manually. Add the global npm prefix to the user `Path`. Install with the direct npm command below, then open a new terminal window and check `node -v`, `npm -v`, `git --version`, and `gutendocs --version`. The default PowerShell execution policy may block local scripts. Do not change that policy to work around it.

## Install, upgrade, and source fallback

Gutendocs is not published as a stable npm package yet. All Gutendocs-owned work is dedicated to the public domain under CC0 1.0 Universal (`CC0-1.0`).

The website command downloads and runs a first-party install script. The script installs the current GitHub `main` snapshot. It does not install a stable npm release.

On macOS and Linux, in `bash` or `zsh` (the script runs Bash), run:

```sh title="install.sh"
curl -fsSL https://gutendocs.com/install.sh | bash
```

[View script](https://gutendocs.com/install.sh)

To inspect the script before you run it, download it once in an empty directory and run that same file. Do not fetch it again between review and execution:

```sh title="inspect-install.sh"
curl -fsS -o install.sh https://gutendocs.com/install.sh
less install.sh
bash ./install.sh
```

The direct npm fallback installs the same public source without the website script:

```sh title="install-direct.sh"
npm install -g --allow-git=root github:PressWOW/gutendocs
```

You do not need to keep a source checkout for either install.

`--allow-git=root` applies only to this invocation. npm 12 needs it for a direct Git install and otherwise fails with `EALLOWGIT`. npm 11.16.0 and later accept the flag. Do not change the global npm `allow-git` or `allow-scripts` settings. Do not use `sudo`.

On npm 12, the install blocks install scripts for `ssh2` and the optional `cpu-features` and `fs-ext-extra-prebuilt` packages, and it may warn about the deprecated `@octokit/webhooks-types` package. SFTP deploys, builds, and search work with the scripts blocked. You do not need to approve the scripts.

If your Git config rewrites HTTPS URLs to SSH, the anonymous HTTPS install can fail. For the fix steps, see [Troubleshooting](../help/troubleshooting.md).

Record the installed version before you upgrade or roll back:

```sh title="version.sh"
gutendocs --version
```

`gutendocs --version` and `gutendocs -v` print one line. A standalone public GitHub install prints `0.0.0 (github PressWOW/gutendocs#<sha>)` with the installed public commit. A CLI linked to a local checkout prints `0.0.0 (checkout <sha>)`. A packaged release prints its version, for example `1.0.0`.

### Pin, rerun, update, and rollback

To pin the website installer to a recorded public commit, export the full 40-character SHA before you run it:

```sh title="pin-install.sh"
export GUTENDOCS_COMMIT=<40-hex-sha>
curl -fsSL https://gutendocs.com/install.sh | bash
```

For the direct npm fallback, add the same SHA to the source:

```sh title="pin-or-rollback.sh"
npm install -g --allow-git=root "github:PressWOW/gutendocs#<sha>"
```

Replace `<sha>` and `<40-hex-sha>` with the full SHA that `gutendocs --version` printed for the install you want. The installer rejects a value that is not a full 40-character SHA.

Running the installer again for the same SHA is a safe rerun. It verifies the installed CLI and leaves the working install in place. If the SHA differs, stop any running Gutendocs session first. The installer shows the old and new SHA and asks for explicit consent before it replaces the install, and it keeps the previous working version until the new install verifies. For an unattended replacement, export `GUTENDOCS_REPLACE_SHA=<old-40-hex-sha>` with the verified old SHA. Without that match, the unattended run stops.

Upgrade to the current `main` snapshot by running the website installer or the direct npm install again, then check the version in a new terminal window:

```sh title="upgrade.sh"
npm install -g --allow-git=root github:PressWOW/gutendocs
gutendocs --version
```

Roll back by exporting the saved public SHA as `GUTENDOCS_COMMIT` and running the website installer again, or by running the pinned direct npm command above. After any install, update, or rollback, the verified receipt is `0.0.0 (github PressWOW/gutendocs#<sha>)` and the next step is `gutendocs init my-docs`.

If a download or install is interrupted, do not assume the install succeeded. Run `gutendocs --version` in a new terminal window. If it prints the previous SHA, the previous install still works and you can retry. If the command is missing or prints a different SHA, reinstall the recorded SHA with the pin commands above before you continue.

Uninstall Gutendocs with:

```sh title="uninstall.sh"
npm uninstall -g @presswow/gutendocs
```

For a clean reinstall, uninstall first and then run the install command again. Upgrading, rolling back, uninstalling, and reinstalling change only the CLI installation. They do not modify project files or a customized `.agents/skills/gutendocs/SKILL.md`.

### Source checkout fallback for contributors

Contributors who work on Gutendocs itself can install from a kept source checkout instead:

```sh title="install-from-checkout.sh"
git clone https://github.com/PressWOW/gutendocs.git
cd gutendocs
npm ci
npm install --global .
cd ..
```

Keep the cloned `gutendocs` folder. The global install uses that folder, so deleting it breaks the `gutendocs` command. Run `npm uninstall -g @presswow/gutendocs` before you switch from a checkout install to the standalone command.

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

All six commands (`init`, `edit`, `check`, `build`, `preview`, and `update-wordpress`) accept `-h` or `--help`. The command prints usage to `stdout` and makes no changes.

`gutendocs edit`, `gutendocs build`, `gutendocs preview`, and `gutendocs update-wordpress` show live progress on `stderr`. The progress includes download progress when WordPress is not cached yet. In CI or a non-TTY pipe, the progress is plain, bounded milestone lines.

`gutendocs edit`, `gutendocs build`, `gutendocs preview`, and `gutendocs update-wordpress` accept `-q` or `--quiet` to suppress progress output on `stderr`. Warnings, errors, exit codes, and `stdout` output are unchanged. `gutendocs init` and `gutendocs check` do not accept `-q` or `--quiet`.

## WordPress caching, updates, and page addresses

Gutendocs installs each WordPress release once into your shared user cache (`~/.cache/gutendocs/wordpress/`) and reuses it across projects by default. Each project stores only its small local SQLite databases in `.gutendocs/`. Set `"wordpressStorage": "project"` in `gutendocs.json` to keep a separate WordPress installation inside `.gutendocs/wordpress/` instead.

When `wordpress` is `"latest"`, Gutendocs caches the resolved version for 24 hours and falls back to the cached version when offline. Run `gutendocs update-wordpress` to check wordpress.org right away and install any newer stable release.

`gutendocs build` writes the static site to `dist/` by default, `paths.output` when configured in `gutendocs.json`, or `--output <folder>` for a single run. In the built site, `docs/pages/index.md` is at `/`, `docs/pages/<slug>.md` is at `/<slug>/`, and `docs/posts/<slug>.md` is at `/posts/<slug>/`.

## Editor and preview server options

`gutendocs edit` and `gutendocs preview` share one local WordPress site:

- `gutendocs edit` opens WordPress admin at Pages (`/wp-admin/edit.php?post_type=page`).
- `gutendocs preview` opens the frontend (`/`) of that same local WordPress site.

Either command can run first. When a local session is already running for the project, running the other command reuses that active session without starting a second WordPress instance and opens the requested URL. Neither command reads or builds `dist/`.

Both commands accept these options:

| Option | Effect |
| --- | --- |
| `--host HOST` | Address to bind. Defaults to `127.0.0.1` (loopback). Pass an explicit private address only when you want private network access. |
| `--port N` | Port to use, from 1 to 65535. Omit the option to reuse the remembered port or pick a free port. |
| `--no-open` | Print the address and do not open a browser. |
| `-q, --quiet` | Suppress progress output on `stderr`. |

Stop the local WordPress server with `Ctrl+C`.

WordPress **View** and Gutenberg **Preview** inside `gutendocs edit` open the same local WordPress frontend. Saved `draft`, `private`, `pending`, `future`, and `publish` entries are visible to the local author immediately after saving, without running `gutendocs build`.

## Launch token has already been used

The address that `gutendocs edit` opens contains a single-use launch token. If you open a used address again, the editor shows "Launch token has already been used". Run `gutendocs edit` again to get a new address.

## Build drafts

To inspect saved draft and private pages locally without building static output, run `gutendocs preview` or use WordPress **View** / Gutenberg **Preview** in `gutendocs edit`.

A normal `gutendocs build` excludes `draft`, `pending`, `private`, `future`, and trashed entries from direct URLs, navigation, Pagefind search, `sitemap.xml`, RSS feeds, aliases, and unique linked assets. To include non-trash drafts in a static build for local inspection, run:

```sh title="build-drafts.sh"
gutendocs build --include-drafts
```

Run a normal `gutendocs build` again before you upload or share the static output.

## Publish a site

`gutendocs build` is the single static export command. Destination priority is:

1. `--output <folder>` (or `--output=<folder>`) for one run, without modifying `gutendocs.json` or touching `dist/` / `paths.output`.
2. `paths.output` in `gutendocs.json`.
3. `dist/` inside the project root (default).

Both `paths.output` and `--output <folder>` accept a project subdirectory or an external dedicated folder (such as `../site` or an absolute path). Gutendocs protects project/home/filesystem roots, `.git/`, `.gutendocs/`, symlinks, source folders, and unrelated files from cleanup.

```sh title="export-and-upload.sh"
gutendocs build --output ../site-output
rsync -a --delete ../site-output/ user@docs.example.com:/var/www/docs/
```

| Option | Effect |
| --- | --- |
| `--output <folder>` | Export to `<folder>` for one run without editing `gutendocs.json` (also `--output=<folder>`). |
| `--include-drafts` | Include draft documents in the static build output (do not publish). |
| `-q, --quiet` | Suppress progress output on `stderr`. Warnings, errors, exit codes, and `stdout` output are unchanged. |

### Migrating from gutendocs deploy

`gutendocs deploy` and `"deploy"` in `gutendocs.json` have been removed. Remove `"deploy"` from `gutendocs.json`, set `paths.output` (or pass `--output <folder>` to `gutendocs build`), and transfer the built folder with `rsync` or your host uploader. See [Publish your site](../run-your-site/publish-your-site.md).

## Troubleshooting

### Broken link in gutendocs check

If a link points to a file that does not exist, `gutendocs check` reports the file, line, and column. For example, a link to `missing.md` in a page reports:

```text title="check-error.txt"
docs/pages/guide.md:10:25: error [broken-link] target="missing.md" Broken internal link "missing.md": destination document does not exist. Fix: Update the link to an existing document route or relative Markdown file.
```

For the fix steps by symptom, see [Troubleshooting](../help/troubleshooting.md).

`gutendocs check` exits with code `0` when there are no errors. Warnings also exit with code `0`. Errors exit with code `1`.

## Files to keep in Git

Keep `gutendocs.json` and the files under `docs/` in Git. Do not keep `dist/` and `.gutendocs/` in Git. Both folders hold build output, and a new project excludes them in `.gitignore`. For review and CI guidance, see [Work as a team](../run-your-site/work-as-a-team.md).

## Site URL, metadata, sitemap, and feeds

Search metadata, `siteUrl`, `sitemap.xml`, `robots.txt`, and RSS feeds are site settings in `gutendocs.json`. They are not part of the first edit or first build. [Configuration](../configuration/index.md) describes each setting and the output the build writes.
