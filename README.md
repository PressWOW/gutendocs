# Gutendocs

Gutendocs is a static documentation generator built on Markdown, WordPress, and Gutenberg.

Edit pages visually in Gutenberg or edit the same local Markdown files directly with your editor and coding agents. When you save in Gutenberg, Gutendocs updates the Markdown file on disk. Saving does not publish the site. Run `gutendocs build` to export a searchable static site for any static host, with no WordPress server, PHP, or database in production.

- Website: [gutendocs.com](https://gutendocs.com)
- Documentation: [docs.gutendocs.com](https://docs.gutendocs.com)
- [Changelog](https://docs.gutendocs.com/changelog/)
- Source: [github.com/PressWOW/gutendocs](https://github.com/PressWOW/gutendocs)

## Install

Gutendocs is not published as a stable npm package yet. You need Node.js `>=24.18.0`, npm `>=11.16.0` as a compatible pair. You do not need Git, PHP, a database, or a WordPress installation.

On macOS and Linux (in `bash` or `zsh`), run:

```sh
curl -fsSL https://gutendocs.com/install.sh | bash
```

The installer checks prerequisites and runs npm directly to install the current public GitHub `main` snapshot. Check the install with `gutendocs --version`, which prints `0.0.0 (github PressWOW/gutendocs#<sha>)`.

For Windows setup, direct npm install (`npm install -g --allow-remote=root https://codeload.github.com/PressWOW/gutendocs/tar.gz/refs/heads/main`), updates, uninstall steps (`npm uninstall -g @presswow/gutendocs`), and contributor checkout installs, see [Getting started](https://docs.gutendocs.com/getting-started/) and the [CLI reference](https://docs.gutendocs.com/getting-started/cli-reference/).

## Quick start

Create a starter project:

```sh
gutendocs init my-docs
cd my-docs
```

`gutendocs init` creates `docs/pages/index.md`, `docs/posts/`, and `.gitignore` (see [CLI reference](https://docs.gutendocs.com/getting-started/cli-reference/#what-gutendocs-init-creates) for the complete file list). It does not create `gutendocs.json`; add one only when overriding defaults. Running `gutendocs edit` in an empty folder sets up the same starter automatically.

Install the coding agent skill once for your user account (it works outside any project and is not copied into projects):

```sh
gutendocs skill install --global
```

That installs `SKILL.md` and the `references/` files (`blocks.md`, `project.md`, and `custom-blocks.md`) to `~/.agents/skills/gutendocs/`. Re-running it updates bundled files and keeps any custom files you added there. If a project still has `.agents/skills/gutendocs/`, that copy takes precedence for that project; Gutendocs warns about it and leaves it in place.

Open the starter page in Gutenberg:

```sh
gutendocs edit
```

`gutendocs edit` starts the local WordPress site and opens the WordPress Pages list (`/wp-admin/edit.php?post_type=page`) signed in automatically. Use the printed `Local:` address in the terminal to reach it; the port is not fixed. Open **My Docs**, change the `Next steps` note title to `Before you begin` and its text to `Create a project folder.`, then click **Save**. `docs/pages/index.md` updates on disk:

```md
:::note[Before you begin]
Create a project folder.
:::
```

Validate the project offline (no WordPress started):

```sh
gutendocs check
```

Export the static site:

```sh
gutendocs build
```

`gutendocs build` runs `check` once and writes static HTML, processed assets, and Pagefind search to `--output <folder>` for one run, `paths.output` when configured in `gutendocs.json`, or `dist/` by default. Transfer the built folder to any static host with `rsync` or your host uploader.

Open the local WordPress site frontend directly:

```sh
gutendocs preview
```

`gutendocs preview` opens `/` on the same local WordPress site and reuses an active `gutendocs edit` session without starting a second WordPress instance. Stop the local server with `Ctrl+C` when done.

## Commands

| Command | What it does |
| --- | --- |
| `gutendocs init [directory]` | Creates a starter project (uses the current folder when omitted). |
| `gutendocs edit` | Opens WordPress admin Pages for the local site, starting or reusing the local session. |
| `gutendocs check` | Validates config, frontmatter, links, heading anchors, and assets offline. |
| `gutendocs build` | Runs `check` once and exports static HTML to `--output <folder>`, `paths.output`, or `dist/`. |
| `gutendocs preview` | Opens `/` on the same local WordPress site, starting or reusing the local session. |
| `gutendocs scaffold block <slug>` | Creates a native block starter (4 files) under `paths.blocks/<slug>/`. |
| `gutendocs scaffold theme <slug> --type=classic\|block` | Creates a theme starter under `paths.themes/<slug>/` (3 files for `classic`, 6 for `block`). |
| `gutendocs skill install --global` | Installs the agent skill to `~/.agents/skills/gutendocs/`. |

## Repository layout

- `src/cli/` - CLI binary, commands, lifecycle, and diagnostics.
- `src/config/` - Project configuration validation and path resolution.
- `src/content/` - Markdown-to-Gutenberg converter and byte-preserving diff engine.
- `src/playground/` - Subprocess runner, shared WordPress core cache, project database, and document sync.
- `src/blocks/` - Custom block discovery, Markdown mappings, and built-in documentation blocks.
- `src/build/` - Static HTML rendering, responsive images, portable HTML redirects, and Pagefind search.
- `src/theme/` - Minimal pure-block WordPress theme (zero PHP).
- `src/wp-bridge/` - Isolated PHP must-use plugin and WordPress hooks.
- `tests/` - Test suites.
- `skills/gutendocs/` - Bundled coding-agent skill.
- `public-docs/marketing/` - `gutendocs.com` site, built with Gutendocs.
- `public-docs/docs/` - `docs.gutendocs.com` site, built with Gutendocs.

## License

All Gutendocs-owned code, WordPress bridge files, bundled theme and blocks, agent skill, documentation, and assets are dedicated to the public domain under **CC0 1.0 Universal (`CC0-1.0`)**. See [LICENSE](LICENSE).

Third-party npm dependencies, WordPress Core, and WordPress Playground are fetched separately and remain under their own licenses (including `GPL-2.0-or-later` for WordPress and WordPress Playground). CC0 1.0 does not apply to third-party software.
