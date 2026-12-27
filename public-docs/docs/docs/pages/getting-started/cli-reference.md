---
# docs-goal: Reference every CLI command, flag, exit code, installation variant, and CI check.
# docs-audience: Single reader
# docs-proficiency: Intermediate
title: CLI reference
order: 10
parent: look-it-up/index
seo:
  description: Complete reference for gutendocs init, edit, check, build, preview, scaffold, and skill, including flags, exit codes, installation variants, and CI checks.
---

Exact syntax, flags, exit codes, and installation options for the Gutendocs commands. For a hands-on walkthrough from an empty folder, see [Getting started](index.md).

## Commands

| Command | Purpose |
| --- | --- |
| `gutendocs init [directory]` | Scaffolds a starter project (uses the current folder when omitted). |
| `gutendocs edit [--host HOST] [--port N] [--no-open] [-q\|--quiet]` | Opens the WordPress Pages list (`/wp-admin/edit.php?post_type=page`) for the local site. |
| `gutendocs check` | Validates config, frontmatter, links, heading anchors, images, blocks, and round-trip integrity offline. |
| `gutendocs build [--output <folder>] [--include-drafts] [-q\|--quiet]` | Runs `check` once and exports static HTML, assets, and Pagefind search. |
| `gutendocs preview [--host HOST] [--port N] [--no-open] [-q\|--quiet]` | Opens the frontend (`/`) of the same local WordPress site used by `edit`. |
| `gutendocs scaffold block <slug>` | Creates a native block starter under `paths.blocks/<slug>/`. |
| `gutendocs scaffold theme <slug> --type=classic\|block` | Creates a theme starter under `paths.themes/<slug>/`. |
| `gutendocs skill install --global` | Installs the agent skill to `~/.agents/skills/gutendocs/`. |

Global flags: `-h` or `--help` (prints usage to `stdout` with no side effects, supported on `gutendocs` and every subcommand), and `-v` or `--version` (prints one version line).

## Requirements

| Requirement | Detail |
| --- | --- |
| Node.js | `>=24.18.0` (required by WordPress Playground and PHP-WASM; Bun alone cannot run Gutendocs). |
| npm | `>=11.16.0`, paired compatibly with Node.js (for example, npm 12.2.x works with Node.js 24 and 26, not Node.js 25). |
| Global npm prefix | User-writable and on `PATH` (do not use `sudo`). |
| PHP / database / WordPress | Not required. WordPress runs through WordPress Playground inside Node.js. |

Pagefind ships prebuilt binaries for macOS, Linux, and Windows on `x64` and `arm64`, and for FreeBSD on `x64`.

## Install, update, and uninstall

Gutendocs is not published as a stable npm package yet. Both commands below install the current public snapshot from GitHub `main` (`PressWOW/gutendocs`), with no kept source checkout needed.

### macOS and Linux

In `bash` or `zsh`:

```sh title="Install with website script"
curl -fsSL https://gutendocs.com/install.sh | bash
```

The installer checks prerequisites and npm prefix permissions, leaves unrelated launchers untouched, and runs npm directly. If the global npm prefix is not writable, it prints manual steps for a user-local prefix without modifying your npm or shell configuration itself.

### Direct npm install

```sh title="Install directly with npm"
npm install -g --allow-remote=root https://codeload.github.com/PressWOW/gutendocs/tar.gz/refs/heads/main
```

`--allow-remote=root` applies only to this command. It permits the remote tarball for the top-level package only. npm 12 defaults `allow-remote` to `none` and fails with `EALLOWREMOTE` without the flag; npm `>=11.15.0` accepts the flag, which covers the `>=11.16.0` minimum above. Do not change global npm `allow-remote` or `allow-scripts` settings, and do not use `sudo`. On npm 12, blocked install-script warnings for optional packages such as `fs-ext-extra-prebuilt` are expected; builds and search work without approving them.

### Windows

Install Node.js `>=24.18.0` and a compatible npm `>=11.16.0` manually, and add your global npm prefix to your Windows user `Path`. You do not need Git. Then run the direct npm install command above. Open a fresh terminal and verify `node -v`, `npm -v`, and `gutendocs --version`. Do not weaken PowerShell execution policy to work around local script restrictions.

### Check installed version

```sh title="Print installed version"
gutendocs --version
```

- Public GitHub install: `0.0.0 (github PressWOW/gutendocs#<sha>)`
- Local checkout install: `0.0.0 (checkout <sha>)`

### Update and uninstall

To update, stop active sessions and run the same install command again. If an install fails, it reports the error with no rollback; fix the cause and rerun the command. Updates change only the CLI and leave project files untouched. See [Install the agent skill](#install-the-agent-skill) to update the global skill.

```sh title="Uninstall Gutendocs"
npm uninstall -g @presswow/gutendocs
```

### Contributor checkout install

```sh title="Install from local checkout"
git clone https://github.com/PressWOW/gutendocs.git
cd gutendocs
npm ci
npm install --global .
```

Keep the cloned directory while using this global install. Run `npm uninstall -g @presswow/gutendocs` before switching back to a standalone install.

## What `gutendocs init` creates

| Path | Purpose |
| --- | --- |
| `docs/pages/index.md` | Starter home page. |
| `docs/posts/` | Empty posts folder. |
| `.gitignore` | Ignores `dist/` and `.gutendocs/`. |

`gutendocs init` does not create `gutendocs.json`; defaults apply until you add one. It does not create `.agents/skills/gutendocs/`. Running `gutendocs init` in an existing project adds missing files and preserves existing files. If the project has `.agents/skills/gutendocs/`, the command prints a note that the project copy takes precedence over the global skill. It leaves that folder unchanged.

## Install the agent skill

Rerunning the command replaces any edits you made to the bundled files (`SKILL.md` and the bundled `references/` files), keeps any extra files you added in `~/.agents/skills/gutendocs/`, and leaves project-local `.agents/skills/gutendocs/` copies alone:

```sh title="Install the skill globally"
gutendocs skill install --global
```

The command works outside any project. It installs `SKILL.md` and the `references/` files (`blocks.md`, `project.md`, and `custom-blocks.md`) to `~/.agents/skills/gutendocs/`. Without `--global`, the command exits `1` and prints a usage hint.

On later runs, files that match the bundled copies are skipped and changed bundled files are updated. Custom files and subfolders in `~/.agents/skills/gutendocs/` stay in place. If the target has a symlink or a file and directory collision, the command stops before writing.

If the current folder (other than your home folder) has `.agents/skills/gutendocs/`, the command prints a note that the project copy takes precedence over the global copy. It leaves the project copy unchanged.

## Scaffold a block or theme

```sh title="Scaffold a block"
gutendocs scaffold block hint
```

```sh title="Scaffold themes"
gutendocs scaffold theme guide-classic --type=classic
gutendocs scaffold theme guide-block --type=block
```

`paths.blocks` and `paths.themes` in `gutendocs.json` set the parent folders. The defaults are `blocks/` and `themes/`. Scaffolding never creates or edits `gutendocs.json`, never overwrites an existing target, and never changes the active theme.

A block starter has 4 files in `paths.blocks/<slug>/`: `block.json`, `render.php`, `editor.js`, and `style.css`. The block name is `site/<slug>`, and the files are auto-discovered. Write it in Markdown as `:::<slug>[Title]` and run `gutendocs build`. The block builds before you open Gutenberg and saves there without a recovery prompt. A block slug starts with a lowercase letter, and a theme slug starts with a lowercase letter or a digit. Both use lowercase alphanumeric segments separated by single hyphens and reject Windows reserved names. Reserved, built-in, and existing block slugs are rejected.

A theme starter goes in `paths.themes/<slug>/`. `--type=classic` writes 3 starter files: `style.css`, `functions.php`, and `index.php`. `--type=block` writes 6 PHP-free files: `style.css`, `theme.json`, `parts/header.html`, `parts/footer.html`, `templates/singular.html`, and `templates/index.html`. `--type` is required once. It accepts `--type=<value>` or `--type <value>` and can come before or after `<slug>`. The slug `gutendocs` is rejected.

Multiple themes can sit side by side. Select one by name in `gutendocs.json`:

```json title="gutendocs.json"
{
  "version": 1,
  "title": "My Docs",
  "theme": "guide-block"
}
```

## Help and progress output

`gutendocs edit`, `gutendocs build`, and `gutendocs preview` write progress milestones to `stderr` and keep summaries on `stdout`. Pass `-q` or `--quiet` to suppress progress output on `stderr` while keeping warnings, errors, exit codes, and `stdout` unchanged. `init` and `check` do not accept `-q`/`--quiet`.

## Editor and preview options

`gutendocs edit` (opens the WordPress Pages list at `/wp-admin/edit.php?post_type=page`) and `gutendocs preview` (opens `/`) share one local WordPress site and project database. Use the printed `Local:` address to open the site; the port is chosen at startup and is not a fixed URL. Either command can start first (auto-initializing an empty folder) and the other reuses the running session without starting a second WordPress instance. Neither command reads or builds `dist/`.

| Option | Effect |
| --- | --- |
| `--host HOST` | Interface to bind (default: `127.0.0.1`). Pass a private address (such as Tailscale) or `0.0.0.0` to also print a `Network:` URL for direct private-network browser access with no login screen. |
| `--port N` | Port from 1 to 65535 (default: last remembered available port from `.gutendocs/edit-address.json`, or a free port). |
| `--no-open` | Print the URL(s) without opening a browser. |
| `-q, --quiet` | Suppress progress output on `stderr`. |

Stop the local server with `Ctrl+C`.

## Build options

`gutendocs build` validates the project once (stopping before WordPress on errors) and writes static HTML, processed assets, and a Pagefind index to the first matching target: `--output <folder>`, then `paths.output` in `gutendocs.json`, then `dist/`.

| Option | Effect |
| --- | --- |
| `--output <folder>` | Export to `<folder>` for one run without changing `gutendocs.json` or touching `dist/` / `paths.output` (also `--output=<folder>`). |
| `--include-drafts` | Include non-trash `draft`, `pending`, `private`, and `future` entries in static HTML for local inspection only (never publish). Drafts stay out of `sitemap.xml` and RSS feeds, and `:comment[...]` notes are still stripped. |
| `-q, --quiet` | Suppress progress output on `stderr`. |

### Build drafts

To inspect saved `draft`, `private`, `pending`, and `future` pages without building static output, use `gutendocs preview` or WordPress **View** / Gutenberg **Preview**. To export a local static copy including drafts:

```sh title="Build local draft copy"
gutendocs build --include-drafts
```

Run a normal `gutendocs build` again before uploading output to a host.

## Exit codes and running `gutendocs check` in CI

`gutendocs check` runs offline without starting WordPress, making it suitable for CI checks on every commit or pull request:

```sh title="Run offline check in CI"
gutendocs check
```

| Exit code | Meaning |
| --- | --- |
| `0` | Passed with zero errors (warnings still exit `0`). |
| `1` | One or more errors in config, frontmatter, links, heading anchors, images, blocks, or round-trip integrity. |

Errors report exact file, line, column, code, and fix hint:

```text title="Sample check error"
docs/pages/guide.md:10:25: error [broken-link] target="missing.md" Broken internal link "missing.md": destination document does not exist. Fix: Update the link to an existing document route or relative Markdown file.
```

If your project uses dynamic WordPress blocks (`render.php`) or shortcodes that generate headings at render time, run `gutendocs build` in CI too so dynamic anchors are verified against rendered HTML.

## WordPress cache and project database

- **Shared WordPress core cache**: `~/.cache/gutendocs/wordpress/<version>/` (overridable via `GUTENDOCS_WP_CACHE_DIR` or `XDG_CACHE_HOME`), reused read-only across projects. `"latest"` caches the resolved release for 24 hours with offline fallback; pinned versions install on demand.
- **Project database**: `.gutendocs/wordpress/db/site.sqlite` (gitignored and disposable), shared by `edit` and `preview` and rebuilt from files if missing, corrupt, or when the WordPress version changes. Running `gutendocs build` while `edit` is open uses a temporary copy so unsaved editor changes never enter static output.
