# Gutendocs

Gutendocs is a source-available static documentation generator built on Markdown, WordPress, and Gutenberg.

Writers use the WordPress block editor. Developers and AI agents edit Markdown. With Gutendocs, both edit the same files. Saving in Gutenberg updates the Markdown file on disk, and people and agents take turns editing it, one at a time. You publish the result as a searchable static site anywhere, without maintaining a WordPress server.

- Website: [gutendocs.com](https://gutendocs.com)
- Documentation: [docs.gutendocs.com](https://docs.gutendocs.com)
- Source: [github.com/PressWOW/gutendocs](https://github.com/PressWOW/gutendocs)

## Install

Gutendocs isn’t published on npm yet, so install it from the public GitHub repository. You need Node.js 24 or later and Git.

```sh
git clone https://github.com/PressWOW/gutendocs.git
cd gutendocs
npm ci
npm install --global .
cd ..
```

Keep the cloned `gutendocs` folder. The global install links to it, so deleting it breaks the `gutendocs` command.

Check the install:

```sh
gutendocs --help
```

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

The command opens the editor in your browser and signs you in automatically. Save to update the Markdown file.

Check the project before you build:

```sh
gutendocs check
```

`gutendocs check` reports errors in the config, frontmatter, and links without starting WordPress, so it is quick to run after each edit.

Build the site:

```sh
gutendocs build
```

The first build fetches the current WordPress release, so it may run for a while without printing output until it finishes. Output goes to `dist/`.

Preview the build over HTTP. Opening `dist/index.html` as a file breaks page links and search, so serve the folder instead:

```sh
gutendocs preview
```

Open the local URL printed in your terminal in your browser. The preview binds `0.0.0.0` by default and also prints a network URL. When you preview a draft build made with `gutendocs build --include-drafts`, keep it on your own machine with `gutendocs preview --host 127.0.0.1`.

To publish, add a deploy target in `gutendocs.json`. Start with a local folder target or a dry run before you upload to a server. The [documentation](https://docs.gutendocs.com) covers configuration and deployment in full.

## Commands

| Command | What it does |
| --- | --- |
| `gutendocs init [directory]` | Creates a project. With no argument, it uses the current folder. |
| `gutendocs edit` | Opens the local Gutenberg editor for the project. |
| `gutendocs edit --host 0.0.0.0 --port 8080 --no-open` | Binds the editor to a host and port without opening a browser. |
| `gutendocs check` | Validates config, frontmatter, links, heading anchors, assets, aliases, and round-trip integrity without WordPress, writes, or network access. |
| `gutendocs build` | Writes the static site to `dist/`. Draft pages are left out. |
| `gutendocs build --include-drafts` | Builds draft pages as well. Use it for previews, not for production. |
| `gutendocs preview` | Serves built static output locally without WordPress; binds `0.0.0.0` by default. |
| `gutendocs preview --host 127.0.0.1 --port 8080 --no-open` | Binds preview locally without advertising a network URL or opening a browser. Recommended when previewing `--include-drafts` builds. |
| `gutendocs deploy [target]` | Builds and publishes to the named target (or `default` if omitted). |
| `gutendocs deploy <target> --dry-run` | Shows what would change without uploading anything. Run this before a real deploy. |
| `gutendocs deploy <target> --skip-build` | Publishes the existing `dist/` output without building again. |
| `gutendocs deploy <target> --delete` | Also removes previously deployed files that are no longer in the build. |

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
