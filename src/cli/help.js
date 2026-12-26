export const ROOT_HELP_TEXT = `Usage: gutendocs <command> [options]

Commands:
  init [directory]                                                            Scaffold a minimal Gutendocs project
  edit [--host HOST] [--port N] [--no-open] [-q|--quiet]                      Start the local Gutenberg editor
  check                                                                       Validate config, frontmatter, links, and round-trip integrity
  build [--include-drafts] [-q|--quiet]                                       Build the static site in dist/ by default
  preview [--host HOST] [--port N] [--no-open] [--include-drafts] [-q|--quiet] Preview the static site locally (builds if needed)
  deploy [target|path] [--dry-run] [--skip-build] [--no-delete] [-q|--quiet]  Deploy the built site to a target or folder path
  update-wordpress [-q|--quiet]                                               Check for and install the latest WordPress version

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
  --host HOST     Host interface to bind (default: 127.0.0.1)
  --port N        Port number between 1 and 65535 (default: remembered or random available port)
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
  preview: `Usage: gutendocs preview [--host HOST] [--port N] [--no-open] [--include-drafts] [-q|--quiet]

Build if needed and preview the static site locally.

Options:
  --host HOST       Host interface to bind (default: 0.0.0.0)
  --port N          Port number between 1 and 65535 (default: random available port)
  --no-open         Do not open the browser automatically
  --include-drafts  Preview static output including drafts
  -q, --quiet       Suppress progress output on stderr
  -h, --help        Show help
`,
  deploy: `Usage: gutendocs deploy [target|path] [--dry-run] [--skip-build] [--no-delete] [-q|--quiet]

Deploy the built site to a configured target or folder path (full replacement by default).

Options:
  --dry-run       Show planned changes without modifying the destination
  --skip-build    Deploy existing built output without running a build
  --no-delete     Overwrite matching files and retain destination-only files (folder/rsync only)
  -q, --quiet     Suppress progress output on stderr
  -h, --help      Show help
`,
  'update-wordpress': `Usage: gutendocs update-wordpress [-q|--quiet]

Check wordpress.org for the latest stable WordPress release and install it into your local WordPress cache (or project-local storage when configured).

Options:
  -q, --quiet     Suppress progress output on stderr
  -h, --help      Show help
`,
});

export function hasHelpFlag(args = []) {
  for (const arg of args) {
    if (arg === '--') return false;
    if (arg === '-h' || arg === '--help') return true;
  }
  return false;
}
