# Gutendocs

Gutendocs is a static documentation generator built on Markdown, WordPress, and Gutenberg.

Edit pages visually in Gutenberg or edit the same local Markdown files directly with your editor and coding agents. When you save in Gutenberg, Gutendocs updates the Markdown file on disk without publishing. Run `gutendocs build` to export a searchable static site for any static host, with no WordPress server, PHP, or database in production.

- Website: [gutendocs.com](https://gutendocs.com)
- Documentation: [docs.gutendocs.com](https://docs.gutendocs.com)
- [Changelog](https://docs.gutendocs.com/changelog/)
- Source: [github.com/PressWOW/gutendocs](https://github.com/PressWOW/gutendocs)

## Install

Gutendocs is not published as a stable npm package yet. You need Node.js `>=24.18.0` and npm `>=11.16.0` as a compatible pair. You do not need Git, PHP, a database, or a WordPress installation.

On macOS and Linux (in `bash` or `zsh`), run:

```sh
curl -fsSL https://gutendocs.com/install.sh | bash
```

The installer checks prerequisites and runs npm directly to install the current public GitHub `main` snapshot. Check the install with `gutendocs --version`, which prints `0.0.0 (github PressWOW/gutendocs#<sha>)`.

For Windows setup, direct npm install (`npm install -g --allow-remote=root https://codeload.github.com/PressWOW/gutendocs/tar.gz/refs/heads/main`), updates, uninstall steps (`npm uninstall -g @presswow/gutendocs`), and contributor checkout installs, see [Getting started](https://docs.gutendocs.com/getting-started/) and the [CLI reference](https://docs.gutendocs.com/getting-started/cli-reference/#install-update-and-uninstall).

## Quick start

From the folder where you want to keep your project, create a starter project and enter it:

```sh
gutendocs init my-docs && cd my-docs
```

`gutendocs init` creates `docs/pages/index.md` (with the title **My Docs** derived from `my-docs`), `docs/posts/`, and `.gitignore`. Add `gutendocs.json` only when overriding defaults.

Start the local editor from inside `my-docs`:

```sh
gutendocs edit
```

`gutendocs edit` starts the local WordPress server, prints a `Local:` link to the list of pages (**Pages** in the WordPress sidebar) signed in automatically, and tries to open your browser. Keep this terminal running while you edit.

Click the page title **My Docs**, change the `Next steps` note title to `Before you begin` and its text to `Create a project folder.`, and click **Save** (`Ctrl+S` or `Cmd+S`). `docs/pages/index.md` updates on disk:

```md
:::note[Before you begin]
Create a project folder.
:::
```

Open a second terminal in `my-docs` to validate offline, build static HTML to `dist/`, and preview the local WordPress site:

```sh
gutendocs check
gutendocs build
gutendocs preview
```

`gutendocs preview` reuses the running local server and prints a `Local:` link for `/`. When you are done, return to the terminal running `gutendocs edit` and press `Ctrl+C` to stop the server.

To install the coding agent skill once for your user account (outside any project), run:

```sh
gutendocs skill install --global
```

That writes `SKILL.md` and `references/` (`blocks.md`, `project.md`, and `custom-blocks.md`) to `~/.agents/skills/gutendocs/` and keeps any custom files you add there on updates.

## Commands

| Command | What it does |
| --- | --- |
| `gutendocs init [directory]` | Creates a starter project (uses the current folder when omitted). |
| `gutendocs edit` | Opens the list of pages in WordPress admin for the local site, starting or reusing the local session. |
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
