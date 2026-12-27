# Gutendocs WordPress bridge (`src/wp-bridge/`)

This directory contains the isolated PHP must-use plugin and WordPress integration hooks used when Gutendocs runs WordPress via `@wp-playground/cli`. It communicates with the Node.js Gutendocs runtime exclusively across a private mounted process and file IPC boundary using Gutenberg block markup and JSON metadata.

WordPress Core is fetched dynamically at runtime and is never bundled into this repository.
