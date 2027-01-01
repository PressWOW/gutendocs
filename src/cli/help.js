export const ROOT_HELP_TEXT = `Usage: gutendocs <command> [options]

Commands:
  init [directory]                                                Scaffold a minimal Gutendocs project
  edit [--host HOST] [--port N] [--no-open] [-q|--quiet]          Open WordPress admin Pages list for the local site
  preview [--host HOST] [--port N] [--no-open] [-q|--quiet]       Open the local WordPress site frontend (reuses edit session)
  check                                                           Validate config, frontmatter, links, and round-trip integrity
  build [--output <folder>] [--include-drafts] [-q|--quiet]       Check once and export the static site (dist/ by default)
  serve [--output <folder>] [--host HOST] [--port N] [--no-open]  Serve the built static site over local HTTP
  scaffold block <slug> | theme <slug> --type=classic|block       Scaffold a native WordPress block or theme starter
  skill install --global                                          Install the Gutendocs agent skill in ~/.agents/skills/gutendocs/

Options:
  -h, --help      Show help
  -v, --version   Show version
`;

const INTERACTIVE_OPTIONS = `Options:
  --host HOST     Host interface to bind (default: 127.0.0.1)
  --port N        Port number between 1 and 65535 (default: remembered or random available port)
  --no-open       Do not open the browser automatically
  -q, --quiet     Suppress progress output on stderr
  -h, --help      Show help
`;

export const COMMAND_HELP_TEXT = Object.freeze({
  init: `Usage: gutendocs init [directory]

Scaffold a minimal Gutendocs project (docs/pages/index.md, docs/posts/, and .gitignore).

Options:
  -h, --help      Show help
`,
  edit: `Usage: gutendocs edit [--host HOST] [--port N] [--no-open] [-q|--quiet]

Open WordPress admin at the Pages list (/wp-admin/edit.php?post_type=page) using the printed Local: address.
Starts the local WordPress site if not running, or reuses the active session shared with preview.

${INTERACTIVE_OPTIONS}`,
  preview: `Usage: gutendocs preview [--host HOST] [--port N] [--no-open] [-q|--quiet]

Open the site frontend (/) using the printed Local: address for the same local WordPress site used by edit.
Starts the local WordPress site if not running, or reuses the active session.

${INTERACTIVE_OPTIONS}`,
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
  serve: `Usage: gutendocs serve [--output <folder>] [--host HOST] [--port N] [--no-open]

Serve an already-built static site folder over local HTTP without starting WordPress or rebuilding.
Defaults to --output <folder>, paths.output in gutendocs.json, or dist/ in the current directory.

Options:
  --output <folder>  Folder to serve without changing gutendocs.json (also --output=<folder>)
  --host HOST        Host interface to bind (default: 127.0.0.1; also --host=HOST)
  --port N           Port number between 1 and 65535 (default: 8000, or another free port; also --port=N)
  --no-open          Do not open the browser automatically
  -h, --help         Show help
`,
  scaffold: `Usage:
  gutendocs scaffold block <slug>
  gutendocs scaffold theme <slug> --type=classic|block

Scaffold a native WordPress custom block under paths.blocks/<slug>/ (default: blocks/<slug>/)
or a classic PHP or block (FSE) theme under paths.themes/<slug>/ (default: themes/<slug>/).
Does not create or modify gutendocs.json.

Options:
  --type=classic|block  Theme starter type (required for "scaffold theme"; also --type classic|block)
  -h, --help            Show help
`,
  skill: `Usage: gutendocs skill install --global

Install or update the bundled Gutendocs coding agent skill into ~/.agents/skills/gutendocs/ for the current user.
Works outside any project without gutendocs.json and preserves custom files in ~/.agents/skills/gutendocs/.

Options:
  --global        Install into the current user's ~/.agents/skills/gutendocs/ directory (required)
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
