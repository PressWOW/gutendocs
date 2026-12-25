# Gutendocs

Gutendocs is a source-available static documentation generator built on Markdown, WordPress, and Gutenberg.

Writers edit pages visually in Gutenberg, the WordPress block editor. Developers and coding agents edit the same Markdown files directly. When you save a page in Gutenberg, Gutendocs updates its Markdown file. Saving does not publish the page to your website. You publish the result as a searchable static site anywhere, without maintaining a WordPress server.

- Website: [gutendocs.com](https://gutendocs.com)
- Documentation: [docs.gutendocs.com](https://docs.gutendocs.com)
- [Changelog](https://docs.gutendocs.com/changelog/)
- Source: [github.com/PressWOW/gutendocs](https://github.com/PressWOW/gutendocs)

## Install

Gutendocs is source-available. It is not published as a stable npm package yet. You need Node.js `>=24.18.0`, npm `>=11.16.0` as a compatible pair, and Git. You do not need PHP, a database, or a WordPress installation.

On macOS and Linux, in `bash` or `zsh`, run:

```sh
curl -fsSL https://gutendocs.com/install.sh | bash
```

The command downloads and runs a first-party install script for the current GitHub `main` snapshot. [View the script](https://gutendocs.com/install.sh) before you run it. If you do not want to run the script, the same source installs with `npm install -g --allow-git=root github:PressWOW/gutendocs`.

Check the install with `gutendocs --version`. A standalone public install prints `0.0.0 (github PressWOW/gutendocs#<sha>)`. On Windows, install the prerequisites manually first, then use the direct npm install.

[Getting started](https://docs.gutendocs.com/getting-started/) has the full install guide and prerequisites. The [CLI reference](https://docs.gutendocs.com/getting-started/cli-reference/) has inspect-before-run, pin, rollback, update, and removal steps, and the source checkout install for contributors.

## Quick start

Create a project:

```sh
gutendocs init my-docs
cd my-docs
```

`gutendocs init` creates the project config and content folders. It writes `gutendocs.json` and a starter page at `docs/pages/index.md`. It also adds an empty `docs/posts/` folder and the agent guide at `.agents/skills/gutendocs/SKILL.md`. A `.gitignore` keeps `dist/` and `.gutendocs/` out of Git. If a file already exists, `init` keeps it and writes only the missing files. The [Agent skill guide](https://docs.gutendocs.com/agent-skill/) explains how to check that your agent loads the skill and how to update it without losing customizations.

Edit the starter page in Gutenberg:

```sh
gutendocs edit
```

The command opens the editor in your browser and signs you in automatically. Save to update the Markdown file. After saving, you can open the static preview directly from Gutenberg's **View** controls without leaving the editor. Stop the editor with `Ctrl+C` in the terminal before the next command, or open a second terminal in the project folder.

Check the project before you build:

```sh
gutendocs check
```

`gutendocs check` reports errors in the config, frontmatter, and links. It does not start WordPress.

Build the site:

```sh
gutendocs build
```

Gutendocs downloads WordPress if it is not cached yet. `gutendocs edit` may already have downloaded and cached it. Output goes to `dist/`.

Preview the build over HTTP. Opening `dist/index.html` as a file breaks page links and search, so serve the folder instead:

```sh
gutendocs preview
```

Open the local URL printed in your terminal in your browser. Stop the preview with `Ctrl+C` when you are done.

To publish, add a deploy target in `gutendocs.json`. Start with a local folder target or a dry run before you upload to a server. The [documentation](https://docs.gutendocs.com) covers configuration and deployment in full.

## Commands

| Command | What it does |
| --- | --- |
| `gutendocs init [directory]` | Creates a project. With no argument, it uses the current folder. |
| `gutendocs edit` | Opens the local Gutenberg editor for the project. |
| `gutendocs check` | Checks config, frontmatter, links, heading anchors, and assets. It does not start WordPress. |
| `gutendocs build` | Writes the static site to `dist/`. Draft pages are left out of a normal build. |
| `gutendocs preview` | Shows the built static output in a browser. |
| `gutendocs deploy [target]` | Builds and publishes to the named target (or `default` if omitted). |

## Repository layout

- `src/cli/` - CLI binary, commands, lifecycle, and diagnostics.
- `src/config/` - Project configuration validation and path resolution.
- `src/content/` - Node.js Markdown-to-Gutenberg converter and byte-preserving diff engine.
- `src/playground/` - Subprocess runner and message transport for `@wp-playground/cli`.
- `src/blocks/` - Block-plugin discovery, Markdown mappings, and built-in documentation blocks.
- `src/build/` - Static rendering, navigation, responsive images, and Pagefind integration.
- `src/deploy/` - Deployment target resolution and adapters.
- `src/theme/` - Minimal WordPress block theme (zero PHP).
- `src/wp-bridge/` - Isolated PHP must-use plugin and WordPress hooks (`GPL-2.0-or-later`).
- `tests/` - Test suites.
- `skills/gutendocs/` - Bundled agent skill for authoring docs and running Gutendocs.
- `public-docs/marketing/` - `gutendocs.com` site, built with Gutendocs.
- `public-docs/docs/` - `docs.gutendocs.com` site, built with Gutendocs.

## License

Gutendocs is source-available software, not OSI-approved open source.

The licensor is EVERYWOW AG (operating under the PressWOW brand), Albulastrasse 57, 8048 Zurich, Switzerland.

All first-party code outside `src/wp-bridge/` is under the Business Source License 1.1 (BSL 1.1). See [LICENSE](LICENSE).

Free use covers individuals using Gutendocs for personal or non-commercial projects and registered non-profit organizations. It also covers commercial organizations that, together with their affiliates under common control, have less than EUR 1,000,000 in annual revenue and fewer than 10 employees.

Free use excludes offering Gutendocs to third parties as a hosted or managed documentation service competing with EVERYWOW AG’s products or services. All other production use needs a commercial license.

Each release converts to Apache-2.0 three years after its first public release date, or on the fourth anniversary of its first publicly available distribution, whichever comes first.

`src/wp-bridge/` is under the GNU General Public License version 2.0 or later (GPL-2.0-or-later). See [src/wp-bridge/LICENSE](src/wp-bridge/LICENSE).

For a commercial Gutendocs license, contact [EVERYWOW AG](https://www.everywow.ch/en/contact-us/) (PressWOW).
