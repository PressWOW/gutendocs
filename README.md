# Gutendocs

Gutendocs is a static site generator that stores pages as local Markdown files and lets you edit them visually in Gutenberg.

Gutendocs keeps your documentation in local Markdown files that you and your agents can edit directly. When you want a visual editor, Gutendocs runs a local WordPress session so you can edit the same files in Gutenberg without importing or exporting. When you are ready to publish, Gutendocs exports static HTML and assets that run on any static host without WordPress or PHP.

- Website: [gutendocs.com](https://gutendocs.com)
- Documentation: [docs.gutendocs.com](https://docs.gutendocs.com)
- Changelog: [docs.gutendocs.com/help/changelog/](https://docs.gutendocs.com/help/changelog/)
- Source: [github.com/PressWOW/gutendocs](https://github.com/PressWOW/gutendocs)

## Install

You need Node.js and npm as a compatible pair:

- Node.js `>=24.18.0`
- npm `>=11.16.0`

Run these commands to check the versions on your system:

```sh
node --version
npm --version
```

If a version is missing or too old, install a supported Node.js release from [the Node.js downloads page](https://nodejs.org/en/download), which includes npm. You do not need Git, PHP, a database, or a WordPress installation, because Gutendocs runs a local WordPress session for editing and exports static files for publishing.

On macOS and Linux, in `bash` or `zsh`, run the installer:

```sh
curl -fsSL https://gutendocs.com/install.sh | bash
```

The command downloads and runs the installer script, which checks the prerequisites and installs the latest published `@presswow/gutendocs` release from npm.

On any platform, including Windows, you can install Gutendocs directly with npm:

```sh
npm install -g @presswow/gutendocs
```

Check the install with this command:

```sh
gutendocs --version
```

The command prints the installed Gutendocs version. For updating, uninstalling, and installing the development `main` branch, see the [CLI reference](https://docs.gutendocs.com/reference/cli/).

## Quick start

Create a starter project and enter it:

```sh
gutendocs init my-docs
cd my-docs
```

`gutendocs init my-docs` creates a starter project in `my-docs/`. The command creates a starter home page at `docs/pages/index.md`. Run all remaining commands in this section from inside `my-docs/`.

Start the local editor:

```sh
gutendocs edit
```

`gutendocs edit` starts a local WordPress session and opens the **Pages** list in your browser. If your browser does not open, copy the local URL printed in your terminal. Keep this terminal running while you edit.

Select the page title **My Docs** to open the starter home page in Gutenberg. Change the note titled `Next steps` so that the title reads `Before you begin` and the text reads `Create a project folder.`. Select **Save**, or press `Ctrl+S` on Windows and Linux or `Cmd+S` on macOS.

Saving in Gutenberg updates the Markdown file. Open `docs/pages/index.md` in a text editor to confirm that the note reads:

```md
:::note[Before you begin]
Create a project folder.
:::
```

Open a second terminal in `my-docs/` and validate the project:

```sh
gutendocs check
```

`gutendocs check` validates the configuration, frontmatter, links, heading anchors, and assets offline. Fix any errors that the command reports and run it again until it passes.

Export the static site to `dist/`:

```sh
gutendocs build
```

`gutendocs build` runs `gutendocs check` once and exports static HTML and assets to `dist/`. The files in `dist/` run on any static host without WordPress or PHP.

Start the local preview in the second terminal:

```sh
gutendocs preview
```

`gutendocs preview` opens the local site in your browser and reuses the running WordPress session from `gutendocs edit`. If your browser does not open, copy the local URL printed in your terminal. The preview shows the edit that you saved in Gutenberg. When you finish, return to the terminal that runs `gutendocs edit` and press `Ctrl+C` to stop the local session.

For the full first-run walkthrough, see [Getting started](https://docs.gutendocs.com/getting-started/).

## Commands

For complete syntax and options, see the [CLI reference](https://docs.gutendocs.com/reference/cli/).

| Command | What it does |
| --- | --- |
| `gutendocs init [directory]` | Creates a starter project. If you omit the directory, Gutendocs uses the current folder. |
| `gutendocs edit` | Starts or reuses the local WordPress session and opens the **Pages** list. |
| `gutendocs check` | Validates the configuration, frontmatter, links, heading anchors, and assets offline. |
| `gutendocs build` | Runs `gutendocs check` once and exports static HTML and assets to `dist/` by default. |
| `gutendocs serve` | Serves the built static site in `dist/` by default over local HTTP without starting WordPress or rebuilding. |
| `gutendocs preview` | Starts or reuses the local WordPress session and opens the local site. |
| `gutendocs scaffold block <slug>` | Creates a starter for a native WordPress block. |
| `gutendocs scaffold theme <slug> --type=TYPE` | Creates a starter for a classic or block theme. Replace `TYPE` with `classic` or `block`. |
| `gutendocs skill install --global` | Installs the Gutendocs skill for your agent in `~/.agents/skills/gutendocs/`. |

To work on the same files with an agent, see [Work with agents](https://docs.gutendocs.com/guides/work-with-agents/).

## Repository layout

The repository contains the following public directories:

- `src/cli/` - CLI binary, commands, lifecycle, and diagnostics.
- `src/config/` - Project configuration validation, discovery, and path resolution.
- `src/content/` - Markdown-to-Gutenberg converter and diff engine that updates only the parts that you edited.
- `src/playground/` - Local WordPress session runner and document sync.
- `src/blocks/` - Native WordPress block discovery, Markdown mappings, and built-in documentation blocks.
- `src/build/` - Static HTML rendering, responsive images, redirects, and search indexing.
- `src/theme/` - Bundled minimal block theme.
- `src/wp-bridge/` - PHP must-use plugin and WordPress hooks that communicate with Node.js through files.
- `tests/` - Test suites for Gutendocs product code.
- `skills/gutendocs/` - Bundled skill that teaches agents how to author documents and run Gutendocs.
- `public-docs/marketing/` - Source for `gutendocs.com`, built with Gutendocs.
- `public-docs/docs/` - Source for `docs.gutendocs.com`, built with Gutendocs.

## License

Gutendocs is licensed under the MIT License. See [LICENSE](LICENSE) and the [license page](https://docs.gutendocs.com/help/license/) for the full text and third-party license notices. WordPress Core, `@wp-playground/cli`, and other dependencies remain under their own licenses.
