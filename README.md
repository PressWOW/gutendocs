# Gutendocs

Gutendocs is a source-available static documentation generator built on Markdown, WordPress, and Gutenberg.

Humans write and design visually in the WordPress block editor without installing PHP or managing a database. Developers and coding agents edit git-tracked Markdown files in the repository, with Gutenberg block delimiters only where needed and byte-preserving diffs handled in Node.js. Builds produce static HTML, responsive images, and Pagefind search ready to host anywhere.

## Status

This repository is in initial architecture and bootstrap. The CLI commands and runtime packages are not implemented yet.

## Planned CLI commands

- `gutendocs init [directory]` - Scaffold a project configuration, content folders, and bundled agent skill.
- `gutendocs edit [--port N] [--no-open]` - Start WordPress locally via `@wp-playground/cli` (fetching current WordPress dynamically at runtime) and open wp-admin.
- `gutendocs build` - Render static HTML, generate responsive image sizes, and build the Pagefind search index into `dist/`.
- `gutendocs deploy [target] [--dry-run]` - Validate, build, and deploy output through a deployment adapter (v1: local folder, `rsync`, `sftp`).

## Repository layout

- `src/cli/` - CLI binary, commands, lifecycle, and diagnostics.
- `src/config/` - Project configuration validation and path resolution.
- `src/content/` - Node.js Markdown-to-Gutenberg converter and byte-preserving diff engine.
- `src/playground/` - Subprocess runner and message transport for `@wp-playground/cli`.
- `src/blocks/` - Gutendocs block-plugin discovery, Markdown mappings, and built-in documentation blocks.
- `src/build/` - Static rendering, navigation, responsive images, and Pagefind integration.
- `src/deploy/` - Deployment target resolution and adapters.
- `src/theme/` - Bundled minimal pure-block WordPress theme (zero PHP).
- `src/wp-bridge/` - Isolated PHP must-use plugin and WordPress hooks (`GPL-2.0-or-later`).
- `tests/` - Test suites.
- `skills/gutendocs/` - Bundled agent skill for authoring docs and running Gutendocs.
- `public-docs/marketing/` - Dogfooded `gutendocs.com` site.
- `public-docs/docs/` - Dogfooded `docs.gutendocs.com` documentation site.

## License

Gutendocs is **source-available** software, not OSI-approved open source.

- Root repository (all first-party code outside `src/wp-bridge/`): Business Source License 1.1 (`BSL 1.1`), free for individuals, non-profits, and commercial organizations with under EUR 1,000,000 annual revenue and fewer than 10 employees (excluding competing hosted or managed services). Each release converts to `Apache-2.0` three years after its first public release date. See [LICENSE](LICENSE).
- `src/wp-bridge/`: GNU General Public License version 2.0 or later (`GPL-2.0-or-later`). See [src/wp-bridge/LICENSE](src/wp-bridge/LICENSE).
