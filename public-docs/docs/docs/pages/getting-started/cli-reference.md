---
# docs-goal: Reference every CLI command, flag, exit code, installation variant, and CI check.
# docs-audience: Single reader
# docs-proficiency: Intermediate
title: CLI reference
order: 10
parent: look-it-up/index
seo:
  description: Complete reference for gutendocs init, edit, preview, check, build, scaffold, and skill, including install variants, flags, exit codes, and CI checks.
---

Exact syntax, installation variants, flags, and exit codes for all seven Gutendocs commands. For a hands-on walkthrough from an empty folder, see [Getting started](index.md).

## Commands

| Command | Purpose |
| --- | --- |
| `gutendocs init [directory]` | Creates a starter project (uses the current folder when omitted). |
| `gutendocs edit [--host HOST] [--port N] [--no-open] [-q\|--quiet]` | Starts or reuses the local WordPress server and prints a `Local:` link to the list of pages. |
| `gutendocs preview [--host HOST] [--port N] [--no-open] [-q\|--quiet]` | Starts or reuses the same local WordPress server and prints a `Local:` link to `/`. |
| `gutendocs check` | Validates config, frontmatter, links, heading anchors, images, blocks, and round-trip integrity offline. |
| `gutendocs build [--output <folder>] [--include-drafts] [-q\|--quiet]` | Runs `check` once and exports static HTML, assets, and Pagefind search. |
| `gutendocs scaffold block <slug>` | Creates a native block starter under `paths.blocks/<slug>/`. |
| `gutendocs scaffold theme <slug> --type=classic\|block` | Creates a theme starter under `paths.themes/<slug>/`. |
| `gutendocs skill install --global` | Installs the agent skill to `~/.agents/skills/gutendocs/`. |

Global flags: `-h` or `--help` (prints usage on `gutendocs` and every subcommand) and `-v` or `--version` (prints one version line).

## Install, update, and uninstall

You need Node.js `>=24.18.0` and npm `>=11.16.0` as a compatible pair (npm 12.2.x excludes Node.js 25; Bun alone cannot run Gutendocs), with a user-writable global npm prefix on `PATH` (do not use `sudo`). You do not need Git, PHP, a database, or a WordPress installation. Pagefind ships prebuilt binaries for macOS, Linux, and Windows (`x64`/`arm64`) and FreeBSD (`x64`).

Gutendocs is not published as a stable npm package yet; both commands below install the current public GitHub `main` snapshot with no source checkout needed.

### macOS and Linux

In `bash` or `zsh`:

```sh title="Install with website script"
curl -fsSL https://gutendocs.com/install.sh | bash
```

The installer verifies prerequisites and prefix permissions, then runs npm directly. If your global npm prefix is not writable, follow the manual user-prefix steps it prints.

### Direct npm install

```sh title="Install directly with npm"
npm install -g --allow-remote=root https://codeload.github.com/PressWOW/gutendocs/tar.gz/refs/heads/main
```

`--allow-remote=root` applies only to this command and permits the remote tarball for the top-level package (required on npm 12, supported on npm `>=11.15.0`). Never weaken global npm `allow-remote` or `allow-scripts` settings, and do not use `sudo`. On npm 12, blocked optional install-script warnings (such as `fs-ext-extra-prebuilt`) are expected and harmless.

### Windows

Install Node.js `>=24.18.0` and a compatible npm `>=11.16.0` manually, ensure your global npm prefix is on your Windows user `Path`, and run the direct npm install command above. You do not need Git, and you do not need to weaken PowerShell execution policy. Open a fresh terminal and check `node -v`, `npm -v`, and `gutendocs --version`.

### Check installed version, update, or uninstall

```sh title="Print installed version"
gutendocs --version
```

- Public GitHub install: `0.0.0 (github PressWOW/gutendocs#<sha>)`
- Local checkout install: `0.0.0 (checkout <sha>)`

To update, stop active sessions and run the same install command again (project files stay untouched; see [Install the agent skill](#install-the-agent-skill) to update the global skill). To uninstall:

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

Keep the cloned directory while using this install; run `npm uninstall -g @presswow/gutendocs` before switching back to a standalone install.

## What `gutendocs init` creates

| Path | Purpose |
| --- | --- |
| `docs/pages/index.md` | Starter home page (title derived from folder name). |
| `docs/posts/` | Empty posts folder. |
| `.gitignore` | Ignores `dist/` and `.gutendocs/`. |

`gutendocs init` does not create `gutendocs.json` or `.agents/skills/gutendocs/`. Running it in an existing project adds missing files and preserves existing ones.

## Editor and preview options

`gutendocs edit` (list of pages at `/wp-admin/edit.php?post_type=page`) and `gutendocs preview` (site frontend `/`) share one local WordPress server and project database. Either can start first (auto-initializing an empty folder) and the other reuses the running session. Both print a `Local:` link with a port chosen at startup and try to open your browser (best effort). Neither reads or builds `dist/`.

| Option | Effect |
| --- | --- |
| `--host HOST` | Interface to bind (default: `127.0.0.1`). Pass a private IP (such as Tailscale) or `0.0.0.0` to also print a `Network:` link for private-network access with no login screen. |
| `--port N` | Port from `1` to `65535` (default: last remembered available port, or a free port). |
| `--no-open` | Print URLs without trying to open a browser. |
| `-q, --quiet` | Suppress progress output on `stderr` (keeps warnings, errors, exit codes, and `stdout`). |

Stop the local server with `Ctrl+C` in the terminal that started it.

## Build options

`gutendocs build` runs `check` once and writes static HTML, processed assets, and Pagefind search to `--output <folder>`, then `paths.output` in `gutendocs.json`, then `dist/`.

| Option | Effect |
| --- | --- |
| `--output <folder>` | Export to `<folder>` for one run without modifying `gutendocs.json` or touching `dist/` / `paths.output` (also `--output=<folder>`). |
| `--include-drafts` | Include non-trash unpublished entries locally (never publish). Excluded from `sitemap.xml` and feeds; `:comment[...]` notes stay stripped. |
| `-q, --quiet` | Suppress progress output on `stderr`. |

### Build drafts

Use `gutendocs preview`, WordPress **View Page**, or Gutenberg **Preview** to inspect saved drafts without building. For a local static copy including drafts:

```sh title="Build local draft copy"
gutendocs build --include-drafts
```

Run a plain `gutendocs build` again before uploading to a host.

## Scaffold a block or theme

```sh title="Scaffold a block"
gutendocs scaffold block hint
```

```sh title="Scaffold themes"
gutendocs scaffold theme guide-classic --type=classic
gutendocs scaffold theme guide-block --type=block
```

Scaffolding writes into `paths.blocks/<slug>/` or `paths.themes/<slug>/` (defaults `blocks/` and `themes/`), never edits `gutendocs.json`, and never overwrites an existing target.

- **Block starter** (`site/<slug>`): 4 auto-discovered files (`block.json`, `render.php`, `editor.js`, `style.css`), usable as `:::<slug>[Title]` in Markdown. Rejects reserved, built-in, and existing slugs.
- **Theme starter**: `--type=classic` writes 3 files (`style.css`, `functions.php`, `index.php`); `--type=block` writes 6 PHP-free files (`style.css`, `theme.json`, `parts/header.html`, `parts/footer.html`, `templates/singular.html`, `templates/index.html`). Select any theme by setting `"theme": "<slug>"` in `gutendocs.json`. Rejects the slug `gutendocs`.

## Install the agent skill

Reinstalling replaces edits to bundled files (`SKILL.md` and the three `references/` files) while leaving extra custom files in `~/.agents/skills/gutendocs/` and project-local `.agents/skills/gutendocs/` copies untouched:

```sh title="Install or update the global skill"
gutendocs skill install --global
```

Works outside any project and writes into `~/.agents/skills/gutendocs/`. Without `--global`, exits `1` with a usage hint. If a project still has `.agents/skills/gutendocs/`, Gutendocs prints a precedence notice and leaves that folder untouched.

## Exit codes and running `gutendocs check` in CI

`gutendocs check` runs offline without starting WordPress:

```sh title="Run offline check in CI"
gutendocs check
```

| Exit code | Meaning |
| --- | --- |
| `0` | Zero errors (warnings still exit `0`). |
| `1` | One or more errors in config, frontmatter, links, heading anchors, images, blocks, or round-trip integrity. |

Errors print file, line, column, code, and fix hint. If your project uses dynamic PHP blocks (`render.php`) or shortcodes that generate headings at render time, run `gutendocs build` in CI too.

## WordPress cache and project database

- **Shared WordPress core cache**: `~/.cache/gutendocs/wordpress/<version>/` (overridable via `GUTENDOCS_WP_CACHE_DIR` or `XDG_CACHE_HOME`), shared read-only across projects (`"latest"` caches for 24 hours with offline fallback).
- **Project database**: `.gutendocs/wordpress/db/site.sqlite` (gitignored and disposable), shared by `edit` and `preview` and rebuilt automatically if missing, corrupt, or after a WordPress version change. Builds running while `edit` is open use an isolated temporary copy.
