---
# docs-prior-knowledge: Familiar with running commands in a terminal.
# docs-task: Look up installation methods, command syntax, flags, and exit behavior.
# docs-goal: Install, update, uninstall, or invoke any gutendocs command with the exact flags needed.
# docs-scope: Prerequisites, install/update/uninstall instructions for macOS, Linux, and Windows (published npm releases by default, plus opt-in main development branch and contributor checkout), version output formats, and complete flag/option tables for init, edit, preview, check, build, serve, scaffold, and skill install --global.
# docs-out-of-scope: First-time walkthroughs or troubleshooting errors.
title: CLI
order: 10
seo:
  description: Install, update, and uninstall Gutendocs, and look up exact syntax, flags, defaults, and exit behavior for every gutendocs command.
---

This page lists the exact syntax for every `gutendocs` command. For a first project from an empty folder, follow [Getting started](../getting-started/index.md). If a command reports an error, see [Troubleshooting](../help/troubleshooting.md).

## Prerequisites

You need Node.js and npm as a compatible pair:

- Node.js `>=24.18.0`
- npm `>=11.16.0`

Check the installed versions with these commands:

```sh
node --version
npm --version
```

If a version is missing or too old, install a supported release from the [Node.js downloads page](https://nodejs.org/en/download), which includes npm. Do not combine Node.js 25.x with npm 12.x, because that pair does not work together. Use Node.js 24 or Node.js 26 or later with its bundled npm instead.

You do not need Git, PHP, a database, or a WordPress installation for a normal install. Gutendocs runs a local WordPress session for editing and preview, and it exports static files for publishing. Install Gutendocs as your normal user. Do not use `sudo` or an elevated terminal, and use a global npm prefix that your user can write to.

## Install, update, and uninstall

Gutendocs publishes versioned releases to npm as `@presswow/gutendocs`. The installer and the direct npm command both install the latest published release by default. You need no source checkout and no Git for either method. If you want a snapshot of the development `main` branch instead of a published release, use the `main` branch method.

### macOS and Linux

In `bash` or `zsh`, run the installer:

```sh
curl -fsSL https://gutendocs.com/install.sh | bash
```

The installer checks Node.js, npm, and the writable global npm prefix before it changes anything. It then installs `@presswow/gutendocs@latest` from npm and prints the installed version and the path of the installed `gutendocs` command. Run the installer as your normal user, because it refuses to run as root. If the prefix is not writable, the installer prints the steps for a user-local prefix.

### Windows

Install Node.js and npm manually, open a fresh terminal, and then run the direct npm command:

```sh
npm install -g @presswow/gutendocs
```

You do not need Git, and you do not need to change the PowerShell execution policy. After the install, run `gutendocs --version` in the fresh terminal to confirm that the command works.

### Direct npm install on any platform

You can skip the installer script and run the npm command yourself on macOS, Linux, or Windows:

```sh
npm install -g @presswow/gutendocs
```

This command installs the latest published release from npm.

### Install the development `main` branch

If you want the newest snapshot of the `main` branch rather than a published release, use this method.

On macOS and Linux, pass `--main` to the installer:

```sh
curl -fsSL https://gutendocs.com/install.sh | bash -s -- --main
```

The installer supports only `--main`. An unsupported flag fails with a usage message.

On any platform, you can install the `main` branch archive directly with npm:

```sh
npm install -g --allow-remote=root https://codeload.github.com/PressWOW/gutendocs/tar.gz/refs/heads/main
```

The `--allow-remote=root` flag applies only to this command. It allows the remote archive for the top-level package. Do not weaken the global npm `allow-remote` or `allow-scripts` settings to install Gutendocs.

### Contributor checkout install

If you work on Gutendocs itself and want the `gutendocs` command to run your local checkout, use this method:

```sh
git clone https://github.com/PressWOW/gutendocs.git
cd gutendocs
npm ci
npm install --global .
```

Keep the cloned folder in place while you use this install, because the global command runs the code in that folder. To switch back to a standalone install, run `npm uninstall -g @presswow/gutendocs` first, and then run one of the install methods in this section.

### Check the installed version

Run this command to print the installed version:

```sh
gutendocs --version
```

The command prints one line. The format shows how you installed Gutendocs:

- Published npm release: `<version>`
- `main` branch archive: `<version> (github PressWOW/gutendocs#<sha>)`
- Contributor checkout: `<version> (checkout <sha>)`, or `<version> (checkout revision unknown)` if the checkout revision cannot be read

### Update

Stop any running `gutendocs edit` or `gutendocs preview` session first. Then update with the method that matches your install:

- Published release on macOS and Linux: run `curl -fsSL https://gutendocs.com/install.sh | bash` again, or run `npm install -g @presswow/gutendocs@latest`.
- Published release on Windows, or on any platform through npm: run `npm install -g @presswow/gutendocs@latest`. The explicit `@latest` tag makes npm upgrade to the newest published release.
- Development `main` branch: run the installer command with `--main` again, or repeat the npm command that installs the archive from the `main` branch.

Updating replaces the installed program and leaves your project files untouched. It does not update the agent skill. To update the skill, run `gutendocs skill install --global`.

### Uninstall

Run this command to remove Gutendocs:

```sh
npm uninstall -g @presswow/gutendocs
```

Uninstalling removes the program only. It leaves your project folders, and it leaves the agent skill in `~/.agents/skills/gutendocs/` in place. If you no longer want it, delete that skill folder yourself.

## Global options

Run these options on their own, without a command name:

The following table lists the global options.

| Option | What it does |
| --- | --- |
| `-h`, `--help` | Prints the command list and global options, and exits with code `0`. |
| `-v`, `--version` | Prints the installed version on one line, and exits with code `0`. |

The word `help` works like `--help`. Every command in this reference also accepts `-h` and `--help`, prints its own usage, and exits with code `0`. For example, `gutendocs build --help` prints the `build` options without running a build.

## Commands at a glance

The following table summarizes every command. The sections after the table give the full syntax and flags for each command.

| Command | What it does |
| --- | --- |
| `gutendocs init [directory]` | Creates a starter project. It uses the current folder when you omit the directory. |
| `gutendocs edit` | Starts or reuses the local WordPress session, and opens the **Pages** list in your browser. |
| `gutendocs preview` | Starts or reuses the same local WordPress session, and opens the home page of your site in your browser. |
| `gutendocs check` | Validates configuration, frontmatter, links, and round-trip integrity without starting WordPress. |
| `gutendocs build` | Runs `check` once, and then exports the static site. |
| `gutendocs serve` | Serves the built static site over local HTTP without starting WordPress or rebuilding. |
| `gutendocs scaffold block <slug>` | Creates a starter for a custom block. |
| `gutendocs scaffold theme <slug>` | Creates a starter for a classic or block theme. The theme type option is required. |
| `gutendocs skill install --global` | Installs or updates the bundled agent skill for your user account. |

## `init`

Run this command to create a starter project:

```sh
gutendocs init [directory]
```

The command creates `docs/pages/index.md` as the starter home page, an empty `docs/posts/` folder, and a `.gitignore` file that ignores `dist/` and `.gutendocs/`. It does not create `gutendocs.json`. If a file already exists, the command keeps the existing file and creates only the missing pieces. It also adds any missing ignore rules to an existing `.gitignore` file.

The following table lists the `init` options.

| Argument or option | Required | Default | What it does |
| --- | --- | --- | --- |
| `[directory]` | No | Current folder | Names the folder for the new project, such as `my-docs` in `gutendocs init my-docs`. |
| `-h`, `--help` | No | - | Prints the `init` usage and exits with code `0`. |

The command takes no other flags. An unknown option or a second directory argument exits with code `1`.

## `edit`

Run this command inside a project to edit pages visually:

```sh
gutendocs edit [--host HOST] [--port N] [--no-open] [-q|--quiet]
```

The command starts a local WordPress session for the project and opens the **Pages** list in your browser, where you can select a page and edit it in Gutenberg. If a session for the project already runs, `edit` reuses that session instead of starting a second one. If your browser does not open, copy the local URL that the command prints in your terminal. Keep the terminal open while you edit, and press `Ctrl+C` in that terminal to stop the session when you finish.

In an empty folder, `edit` first creates a starter project there, and then starts the session.

The following table lists the `edit` options.

| Option | Required | Default | What it does |
| --- | --- | --- | --- |
| `--host HOST` | No | `127.0.0.1` | Sets the network interface that the local session binds to. If you want to open the editor from another device on that network, pass a private network address. You can also write `--host=HOST`. |
| `--port N` | No | Last remembered port for the project, or a free port | Sets the port, from `1` to `65535`. You can also write `--port=N`. |
| `--no-open` | No | Browser opens automatically | Prints the local URL without opening a browser. In a headless shell, use this option. |
| `-q`, `--quiet` | No | Progress output shown | Suppresses progress output on stderr. Results and errors still print. |
| `-h`, `--help` | No | - | Prints the `edit` usage and exits with code `0`. |

If a session already runs with a different port or host than the one you request, the command exits with code `1` and tells you how to reuse the running session.

## `preview`

Run this command inside a project to view the site as your readers see it:

```sh
gutendocs preview [--host HOST] [--port N] [--no-open] [-q|--quiet]
```

The command opens the home page of your local site in your browser. It shares the local WordPress session with `edit`, so it shows your saved pages without a static build. If no session runs yet, `preview` starts one. If your browser does not open, copy the local URL that the command prints in your terminal. Keep the terminal open while you view the site, and press `Ctrl+C` in that terminal to stop a session that `preview` started.

The `preview` command accepts the same options as `edit`, with the same defaults. See the `edit` option table for `--host`, `--port`, `--no-open`, `-q`/`--quiet`, and `-h`/`--help`.

## `check`

Run this command inside a project to validate the project without starting WordPress:

```sh
gutendocs check
```

The command validates configuration, frontmatter, links, and round-trip integrity. It prints a summary line with the document count and the number of errors, warnings, and information messages. It prints each diagnostic with its file and position so that you can find the problem.

The following table lists the `check` options.

| Option | Required | Default | What it does |
| --- | --- | --- | --- |
| `-h`, `--help` | No | - | Prints the `check` usage and exits with code `0`. |

The command takes no other arguments. Any other argument exits with code `1`. For the exit codes, see the exit behavior section of this page.

## `build`

Run this command inside a project to export the static site:

```sh
gutendocs build [--output <folder>] [--include-drafts] [-q|--quiet]
```

The command runs `check` once first, and it stops without exporting if the check finds errors. It then writes static HTML and assets to the output folder. A normal build exports published documents only. You can run `build` while `edit` is open, because the build reads your saved files and ignores unsaved changes in the editor.

The following table lists the `build` options.

| Option | Required | Default | What it does |
| --- | --- | --- | --- |
| `--output <folder>` | No | `paths.output` in `gutendocs.json`, or `dist/` | Exports to `<folder>` for this run only, without changing `gutendocs.json`. You can also write `--output=<folder>`. Pass the option only once. |
| `--include-drafts` | No | Drafts excluded | Includes draft documents in the output. Use this option only for a local copy, and never publish that output. Before you upload, run a normal build again. |
| `-q`, `--quiet` | No | Progress output shown | Suppresses progress output on stderr. Results and errors still print. |
| `-h`, `--help` | No | - | Prints the `build` usage and exits with code `0`. |

An unknown option, a repeated `--output` option, or an empty `--output` value exits with code `1`.

## `serve`

Run this command to view the built static site in your browser:

```sh
gutendocs serve [--output <folder>] [--host HOST] [--port N] [--no-open]
```

The command serves an already-built static output folder over local HTTP. It does not start WordPress and it does not rebuild the site, so if you have changed pages since your last build, run `gutendocs build` first. The command opens the home page of the built site in your browser. If your browser does not open, copy the local URL that the command prints in your terminal. Keep the terminal open while you view the site, and press `Ctrl+C` in that terminal to stop the server when you finish. A `SIGTERM` signal also stops the server.

The server is read-only. It answers `GET` and `HEAD` requests and returns `405` for other methods. A folder URL serves the `index.html` file in that folder, and a folder URL without a trailing slash redirects to the same URL with a trailing slash. For a missing path, the server serves `404.html` from the output folder with HTTP status `404`, or a plain `404` response when the output folder has no `404.html`. The server serves only files inside the resolved output folder. It shows no directory listings and blocks paths and symbolic links that escape the output folder. Page assets, Pagefind search, files from `static/` at the site root, feeds, and portable HTML redirects work as they do on a static host. You can run `serve` while an `edit` or `preview` session is active.

The following table lists the `serve` options.

| Option | Required | Default | What it does |
| --- | --- | --- | --- |
| `--output <folder>` | No | `paths.output` in `gutendocs.json`, or `dist/` | Serves `<folder>` for this run only, without changing `gutendocs.json`. You can also write `--output=<folder>`. The option takes precedence over `paths.output`, which takes precedence over `dist/` in the current folder. The option also works outside a project. Pass the option only once. |
| `--host HOST` | No | `127.0.0.1` | Sets the network interface that the server binds to. You can also write `--host=HOST`. The value accepts loopback addresses and explicit network interfaces, such as `0.0.0.0`, `::`, or a specific local or Tailscale IP address or hostname. When the server binds to `0.0.0.0` or `::` and a network interface is available, it also prints a network URL that other devices can open. When it binds to a specific non-loopback IP address or hostname, it prints that address directly as the single URL. |
| `--port N` | No | `8000`, or another free port | Sets the port, from `1` to `65535`. You can also write `--port=N`. The server uses port `8000` when it is free and picks another free port automatically when it is not. If a port that you requested explicitly is already in use, the command exits with code `1`. |
| `--no-open` | No | Browser opens automatically | Prints the local URL without opening a browser. In a headless shell, use this option. |
| `-h`, `--help` | No | - | Prints the `serve` usage and exits with code `0`. |

A missing, non-directory, or empty output folder exits with code `1` and tells you to run `gutendocs build` first. An unknown option, a repeated `--output` option, an invalid option value, or an unavailable explicit port or host also exits with code `1`.

## `scaffold`

Run one of these commands inside a project to create a starter for a custom block or a theme:

```sh
gutendocs scaffold block <slug>
gutendocs scaffold theme <slug> --type=classic|block
```

A block starter goes into `paths.blocks/<slug>/`, or `blocks/<slug>/` by default. A theme starter goes into `paths.themes/<slug>/`, or `themes/<slug>/` by default. The command never overwrites an existing folder, and it never creates or changes `gutendocs.json`. To use a scaffolded theme, set `"theme": "<slug>"` in `gutendocs.json` yourself.

The following table lists the `scaffold` arguments and options.

| Argument or option | Applies to | Required | What it does |
| --- | --- | --- | --- |
| `block` | - | Yes, as first argument | Creates a block starter. In Markdown, use the block as `:::<slug>[Title]`. |
| `theme` | - | Yes, as first argument | Creates a theme starter of the type that `--type` names. |
| `<slug>` | `block` and `theme` | Yes | Names the new block or theme folder. A block slug must start with a lowercase letter and can contain lowercase letters, digits, and hyphens. A theme slug can contain lowercase letters, digits, and hyphens, and the slug `gutendocs` is reserved for the bundled theme. |
| `--type` | `theme` | Yes for `theme` | Selects a classic PHP theme starter with `--type=classic`, or a block theme starter with `--type=block`. You can also write `--type classic` or `--type block`. |
| `-h`, `--help` | `block` and `theme` | No | Prints the `scaffold` usage and exits with code `0`. |

A missing slug, a missing `--type` for a theme, an invalid `--type` value, or an unknown option exits with code `1`.

## `skill install --global`

The bundled skill teaches your agent how to work on a Gutendocs project. Install it once for your user account with this command. You can run the command anywhere, because it works outside any project and needs no `gutendocs.json`.

Before you run the command, note what a reinstall does. Reinstalling overwrites the bundled files in `~/.agents/skills/gutendocs/` with the installed version, so it discards any edits that you made to those bundled files. It keeps extra custom files that you added to that folder, and it leaves a project-local `.agents/skills/gutendocs/` folder untouched.

```sh
gutendocs skill install --global
```

The command copies the bundled skill into `~/.agents/skills/gutendocs/` and reports which files it created, updated, or left unchanged. If a project contains a project-local skill, the command prints a note that the project-local copy takes precedence in that project.

The following table lists the `skill install` options.

| Option | Required | What it does |
| --- | --- | --- |
| `--global` | Yes | Installs the skill into `~/.agents/skills/gutendocs/` for your user account. |
| `-h`, `--help` | No | Prints the `skill` usage and exits with code `0`. |

Without `--global`, or with any other option, the command exits with code `1` and prints the correct usage.

## Exit behavior

The following table lists the exit codes that the CLI returns.

| Exit code | Meaning |
| --- | --- |
| `0` | The command finishes successfully. For `check`, this code means that validation finds no errors. Warnings still exit with code `0`. Stopping a running `serve` command with `Ctrl+C` (SIGINT) or SIGTERM also exits with code `0`. |
| `1` | The command fails, for example with an unknown command or option, an invalid flag value, or a project error. For `check` and `build`, this code means that validation finds one or more errors. |
| `130` | You stop a running `edit`, `preview`, or `build` command with `Ctrl+C` (SIGINT). |
| `143` | A running `edit`, `preview`, or `build` command receives SIGTERM. |

When a command fails, it prints an error line that names the failing stage and the problem. If the error includes a `Fix:` line, follow that instruction first. The help and version options exit with code `0`, as the global options section describes.

For a walkthrough that uses these commands in order, see [Getting started](../getting-started/index.md). For help with a specific error message, see [Troubleshooting](../help/troubleshooting.md).
