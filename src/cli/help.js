export const ROOT_HELP_TEXT = `Usage: gutendocs <command> [options]

Commands:
  init [directory]                                                  Scaffold a minimal Gutendocs project
  edit [--host HOST] [--port N] [--no-open] [-q|--quiet]            Start the local Gutenberg editor
  check                                                             Validate config, frontmatter, links, and round-trip integrity
  build [--include-drafts] [-q|--quiet]                             Build the static site in dist/ by default
  preview [--host HOST] [--port N] [--no-open]                      Preview the built static site locally
  deploy [target] [--dry-run] [--skip-build] [--delete] [-q|--quiet] Deploy the built site to a target

Options:
  -h, --help      Show help
  -v, --version   Show version
`;

export const COMMAND_HELP_TEXT = Object.freeze({
  init: `Usage: gutendocs init [directory]

Scaffold a minimal Gutendocs project.

Options:
  -h, --help      Show help
`,
  edit: `Usage: gutendocs edit [--host HOST] [--port N] [--no-open] [-q|--quiet]

Start the local Gutenberg editor.

Options:
  --host HOST     Host interface to bind (default: 0.0.0.0)
  --port N        Port number between 1 and 65535 (default: random available port)
  --no-open       Do not open the browser automatically
  -q, --quiet     Suppress progress output on stderr
  -h, --help      Show help
`,
  check: `Usage: gutendocs check

Validate config, frontmatter, links, and round-trip integrity.

Options:
  -h, --help      Show help
`,
  build: `Usage: gutendocs build [--include-drafts] [-q|--quiet]

Build the static site in dist/ by default.

Options:
  --include-drafts  Include draft documents in the build output
  -q, --quiet       Suppress progress output on stderr
  -h, --help        Show help
`,
  preview: `Usage: gutendocs preview [--host HOST] [--port N] [--no-open]

Preview the built static site locally.

Options:
  --host HOST     Host interface to bind (default: 0.0.0.0)
  --port N        Port number between 1 and 65535 (default: random available port)
  --no-open       Do not open the browser automatically
  -h, --help      Show help
`,
  deploy: `Usage: gutendocs deploy [target] [--dry-run] [--skip-build] [--delete] [-q|--quiet]

Deploy the built site to a target.

Options:
  --dry-run       Show planned changes without modifying the destination
  --skip-build    Deploy existing built output without running a build
  --delete        Delete previously deployed files no longer in the build
  -q, --quiet     Suppress progress output on stderr
  -h, --help      Show help
`,
});

/**
 * Return true when `-h` or `--help` is passed in a command's argument list (before `--`).
 *
 * @param {readonly string[]} [args=[]]
 * @returns {boolean}
 */
export function hasHelpFlag(args = []) {
  for (const arg of args) {
    if (arg === '--') {
      return false;
    }
    if (arg === '-h' || arg === '--help') {
      return true;
    }
  }
  return false;
}
