export const ROOT_HELP_TEXT = `Usage: gutendocs <command> [options]

Commands:
  init [directory]                                             Scaffold a minimal Gutendocs project
  edit [--host HOST] [--port N] [--no-open] [-q|--quiet]       Open WordPress admin (Pages) for the local site
  check                                                        Validate config, frontmatter, links, and round-trip integrity
  build [--output <folder>] [--include-drafts] [-q|--quiet]    Check once and export the static site (dist/ by default)
  preview [--host HOST] [--port N] [--no-open] [-q|--quiet]    Open the local WordPress site frontend (reuses edit session)
  update-wordpress [-q|--quiet]                                Check for and install the latest WordPress version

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

Open WordPress admin at Pages (/wp-admin/edit.php?post_type=page) for the local site.
Starts the local WordPress site if not running, or reuses the active session shared with preview.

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
  build: `Usage: gutendocs build [--output <folder>] [--include-drafts] [-q|--quiet]

Run check once and export the static site to --output <folder>, paths.output in gutendocs.json, or dist/ by default.

Options:
  --output <folder>  Export to this folder for one run without changing gutendocs.json (also --output=<folder>)
  --include-drafts   Include draft documents in the build output
  -q, --quiet        Suppress progress output on stderr
  -h, --help         Show help
`,
  preview: `Usage: gutendocs preview [--host HOST] [--port N] [--no-open] [-q|--quiet]

Open the frontend (/) of the same local WordPress site used by edit.
Starts the local WordPress site if not running, or reuses the active session.

Options:
  --host HOST     Host interface to bind (default: 127.0.0.1)
  --port N        Port number between 1 and 65535 (default: remembered or random available port)
  --no-open       Do not open the browser automatically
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
