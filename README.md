# Gutendocs

Gutendocs is a static documentation generator built on Markdown, WordPress, and Gutenberg, dedicated to the public domain under CC0 1.0 Universal (`CC0-1.0`).

Writers edit pages visually in Gutenberg, the WordPress block editor. Developers and coding agents edit the same Markdown files directly. When you save a page in Gutenberg, Gutendocs updates its Markdown file. Saving does not publish the page to your website. You publish the result as a searchable static site anywhere, without maintaining a WordPress server.

- Website: [gutendocs.com](https://gutendocs.com)
- Documentation: [docs.gutendocs.com](https://docs.gutendocs.com)
- [Changelog](https://docs.gutendocs.com/changelog/)
- Source: [github.com/PressWOW/gutendocs](https://github.com/PressWOW/gutendocs)

## Install

Gutendocs is not published as a stable npm package yet. You need Node.js `>=24.18.0`, npm `>=11.16.0` as a compatible pair, and Git. You do not need PHP, a database, or a WordPress installation.

On macOS and Linux, in `bash` or `zsh`, run:

```sh
curl -fsSL https://gutendocs.com/install.sh | bash
```

The installer checks the prerequisites, then runs npm directly to install the current GitHub `main` snapshot. If an install fails, it reports the error so you can run the same command again. The same source also installs directly with `npm install -g --allow-git=root github:PressWOW/gutendocs`.

Check the install with `gutendocs --version`. A standalone public install prints `0.0.0 (github PressWOW/gutendocs#<sha>)`. On Windows, install the prerequisites manually first, then use the direct npm install.

[Getting started](https://docs.gutendocs.com/getting-started/) has the full install guide and prerequisites. The [CLI reference](https://docs.gutendocs.com/getting-started/cli-reference/) has update and uninstall steps, and the source checkout install for contributors. To update, run the same install command again. Uninstall with `npm uninstall -g @presswow/gutendocs`.

## Quick start

Create a project:

```sh
gutendocs init my-docs
cd my-docs
```

`gutendocs init` scaffolds a starter page at `docs/pages/index.md`, an empty `docs/posts/` folder, and the agent guide at `.agents/skills/gutendocs/SKILL.md`. A `.gitignore` keeps `dist/` and `.gutendocs/` out of Git. `gutendocs.json` is optional; create it only when overriding defaults. If a file already exists, `init` keeps it and writes only the missing files. The [Agent skill guide](https://docs.gutendocs.com/agent-skill/) explains how to check that your agent loads the skill and how to update it without losing customizations.

Edit the starter page in WordPress:

```sh
gutendocs edit
```

`gutendocs edit` starts the local WordPress site and opens WordPress admin at Pages (`/wp-admin/edit.php?post_type=page`) signed in automatically. Save in Gutenberg to update the Markdown file on disk. WordPress **View** and Gutenberg **Preview** open the local site frontend, including saved draft and private pages.

View the local site frontend directly from the terminal:

```sh
gutendocs preview
```

`gutendocs preview` opens the frontend (`/`) of that same local WordPress site. If `gutendocs edit` is already running, `preview` reuses that active session without starting a second WordPress instance (and vice versa). Stop the local server with `Ctrl+C` when you are done.

Check the project before you build:

```sh
gutendocs check
```

`gutendocs check` reports errors in the config, frontmatter, and links. It does not start WordPress.

Export the static site:

```sh
gutendocs build
```

`gutendocs build` is the single export command. It runs `check` once and writes static HTML to `--output <folder>` for one run (without editing `gutendocs.json`), otherwise to `paths.output` when configured in `gutendocs.json`, otherwise to `dist/` (supporting external dedicated folders such as `../site`). Transfer the built folder to any static host with `rsync` or your host uploader. The [documentation](https://docs.gutendocs.com) covers configuration and hosting in full.

Upgrading from an older `gutendocs.json` with a `"deploy"` block? Remove `"deploy"` from `gutendocs.json`, optionally set `paths.output` (or pass `--output <folder>` to `gutendocs build`), and transfer the built folder with `rsync` or your host uploader.

## Commands

| Command | What it does |
| --- | --- |
| `gutendocs init [directory]` | Creates a project. With no argument, it uses the current folder. |
| `gutendocs edit` | Opens WordPress admin (Pages) for the local site, starting or reusing the local session. |
| `gutendocs check` | Checks config, frontmatter, links, heading anchors, and assets. It does not start WordPress. |
| `gutendocs build` | Runs `check` once and exports static HTML to `--output <folder>`, `paths.output`, or `dist/`. Drafts are left out of a normal build. |
| `gutendocs preview` | Opens the frontend (`/`) of the same local WordPress site, starting or reusing the local session. |
| `gutendocs update-wordpress` | Checks wordpress.org for the latest stable WordPress release and updates local storage. |

## Repository layout

- `src/cli/` - CLI binary, commands, lifecycle, and diagnostics.
- `src/config/` - Project configuration validation and path resolution.
- `src/content/` - Node.js Markdown-to-Gutenberg converter and byte-preserving diff engine.
- `src/playground/` - Subprocess runner and message transport for `@wp-playground/cli`.
- `src/blocks/` - Custom block discovery, Markdown mappings, and built-in documentation blocks.
- `src/build/` - Static rendering, navigation, responsive images, and Pagefind integration.
- `src/theme/` - Minimal WordPress block theme (zero PHP).
- `src/wp-bridge/` - Isolated PHP must-use plugin and WordPress hooks.
- `tests/` - Test suites.
- `skills/gutendocs/` - Bundled agent skill for authoring docs and running Gutendocs.
- `public-docs/marketing/` - `gutendocs.com` site, built with Gutendocs.
- `public-docs/docs/` - `docs.gutendocs.com` site, built with Gutendocs.

## License

All Gutendocs-owned code, WordPress bridge files, bundled theme and blocks, agent skill, documentation, and assets are dedicated to the public domain under **CC0 1.0 Universal (`CC0-1.0`)**. See [LICENSE](LICENSE).

Third-party npm dependencies, WordPress Core, and WordPress Playground are fetched separately and remain under their own licenses (including `GPL-2.0-or-later` for WordPress and WordPress Playground). CC0 1.0 does not apply to third-party software.
