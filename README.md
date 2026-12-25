# Gutendocs

Gutendocs is a source-available static documentation generator built on Markdown, WordPress, and Gutenberg.

Writers edit pages visually in Gutenberg, the WordPress block editor. Developers and coding agents edit the same Markdown files directly. When you save a page in Gutenberg, Gutendocs updates its Markdown file. Saving does not publish the page to your website. You publish the result as a searchable static site anywhere, without maintaining a WordPress server.

- Website: [gutendocs.com](https://gutendocs.com)
- Documentation: [docs.gutendocs.com](https://docs.gutendocs.com)
- [Changelog](https://docs.gutendocs.com/changelog/)
- Source: [github.com/PressWOW/gutendocs](https://github.com/PressWOW/gutendocs)

## Install

Gutendocs is source-available. It is not published as a stable npm package yet.

### macOS and Linux

The website installer downloads and runs a first-party install script. The script installs the current GitHub `main` snapshot. It does not install a stable npm release. Read that before you run the command, because the command executes downloaded code.

In `bash` or `zsh` (the script runs Bash), run:

```sh
curl -fsSL https://gutendocs.com/install.sh | bash
```

[View script](https://gutendocs.com/install.sh)

To inspect the script before you run it, download it once in an empty directory and run that same file. Do not fetch it again between review and execution:

```sh
curl -fsS -o install.sh https://gutendocs.com/install.sh
less install.sh
bash ./install.sh
```

The direct npm fallback installs the same public source without the website script, and you do not need to keep a source checkout:

```sh
npm install -g --allow-git=root github:PressWOW/gutendocs
```

### Windows

**Verification pending**

Native Windows verification is still pending, so there is no copyable Windows one-liner yet. Install Node.js `>=24.18.0`, npm `>=11.16.0` as a compatible pair, and Git for Windows manually. Add the global npm prefix to the user `Path`, then check `node -v`, `npm -v`, `git --version`, and `gutendocs --version` in a fresh terminal. The default PowerShell execution policy may block local scripts. Do not change that policy to work around it.

### Prerequisites and limits

You need Node.js, npm, and Git. `package.json` declares Node.js `>=24.18.0` and npm `>=11.16.0`. Use a compatible pair: for example, npm 12.2.x excludes Node.js 25. Git must be on `PATH` with HTTPS support. If the install fails, check whether a Git `url.*.insteadOf` setting rewrites HTTPS addresses to SSH. The global npm prefix must be user-writable and on `PATH`. You do not need PHP, a database, or a WordPress installation.

If the prefix is not writable, use a user-local prefix in your home directory. The installer explains the proposed npm and shell profile changes and asks for your explicit consent before changing them. Open a fresh terminal afterward and run `gutendocs --version` there.

If only Bun is installed, install Node.js first. WordPress Playground and PHP-WASM require Node.js `>=24.18.0`. Bun alone cannot run this install.

The declared versions are the minimum. Verified configurations:

- Linux x64: Ubuntu 24.04.5 LTS (glibc 2.39), bash 5.2.21, Node.js 26.15.1, npm 12.2.3, Git 2.43.0.
- macOS arm64 (Apple Silicon): macOS 26.6.2, stock /bin/bash 3.2.57 and /bin/zsh 5.9, Node.js 24.20.0, npm 11.19.0, Git 2.54.0.

macOS x64 (Intel), Linux arm64, Linux musl, and Windows x64/arm64 remain unverified.

`--allow-git=root` applies only to this invocation. npm 12 needs it for a direct Git install and otherwise fails with `EALLOWGIT`. npm 11.16.0 and later accept the flag. Do not change the global npm `allow-git` or `allow-scripts` settings, and do not use `sudo`. On npm 12, the install blocks install scripts for `ssh2` and the optional `cpu-features` and `fs-ext-extra-prebuilt` packages, and it may warn about the deprecated `@octokit/webhooks-types` package. SFTP deploys, builds, and search work with the scripts blocked.

Check the install:

```sh
gutendocs --version
gutendocs --help
```

A standalone public GitHub install prints `0.0.0 (github PressWOW/gutendocs#<sha>)` for `gutendocs --version`. A CLI installed from a local checkout prints `0.0.0 (checkout <sha>)`. A packaged release prints its version. The next step is `gutendocs init my-docs`.

To pin or roll back, export `GUTENDOCS_COMMIT=<40-hex-sha>` with a recorded full SHA before you run the website installer, or use `npm install -g --allow-git=root "github:PressWOW/gutendocs#<sha>"` for the direct install. Running the installer again for the same SHA verifies the install and leaves it in place. For a different SHA in an unattended run, also export `GUTENDOCS_REPLACE_SHA=<old-40-hex-sha>`. Uninstall with `npm uninstall -g @presswow/gutendocs`, then reinstall for a clean install. Upgrading, rolling back, and uninstalling do not modify project files or a customized `.agents/skills/gutendocs/SKILL.md`.

### Source checkout for contributors

Contributors who work on Gutendocs itself can install from a kept source checkout instead. Run `npm uninstall -g @presswow/gutendocs` before you switch between the checkout install and the standalone command:

```sh
git clone https://github.com/PressWOW/gutendocs.git
cd gutendocs
npm ci
npm install --global .
cd ..
```

Keep the cloned `gutendocs` folder. The global install uses that folder, so deleting it breaks the `gutendocs` command.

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
