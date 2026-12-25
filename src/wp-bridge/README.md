# Gutendocs WordPress bridge (`src/wp-bridge/`)

All Gutendocs-authored files in this directory are dedicated to the public domain under CC0 1.0 Universal (`CC0-1.0`). See the repository root [LICENSE](../../LICENSE) for the full dedication.

This directory contains the isolated PHP must-use plugin and WordPress integration hooks used when Gutendocs runs WordPress via `@wp-playground/cli`. It communicates with the Node.js Gutendocs runtime exclusively across a private mounted process and file IPC boundary using Gutenberg block markup and JSON metadata.

WordPress Core and `@wp-playground/cli` are third-party software under their own licenses (including `GPL-2.0-or-later`). They are fetched dynamically at runtime and are never bundled into this repository.
