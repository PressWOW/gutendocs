---
name: gutendocs
description: Author, edit, extend, check, preview, and build static documentation in a Gutendocs project. Use when editing Gutendocs Markdown pages or posts (directives or Gutenberg block markup), frontmatter, inline tooltips, inline comments, aliases, SEO metadata, featured images, built-in or custom blocks, themes, plugins, or gutendocs.json, or installing, updating, or running gutendocs init, edit, check, build, or preview. Not for generic WordPress sites or non-Gutendocs static site generators.
---

# Gutendocs

All Gutendocs-owned code, WordPress bridge files, bundled theme and blocks, agent skill, documentation, and assets are dedicated to the public domain under CC0 1.0 Universal (`CC0-1.0`). Third-party npm dependencies, WordPress Core, and WordPress Playground are fetched separately and remain under their own licenses (including `GPL-2.0-or-later`); never claim third-party software under CC0.

Writers edit visually in WordPress and Gutenberg; developers and coding agents edit the same Markdown files directly, taking turns one at a time. Saving or changing publication status in Gutenberg updates only the `.md` file on disk and never triggers `gutendocs build`.

## Before you start

Check whether `gutendocs.json` exists at the project root. It is optional: when absent, Gutendocs uses defaults (`docs/`, `dist/`, `plugins/`, `themes/`, `blocks/`, theme `gutendocs`, WordPress `latest`, and a title derived from the folder name). When present, read it first for configured `paths`, `siteUrl`, `postTypes`, `defaults`, and `staticFiles`. Never assume default paths or inherited metadata without checking.

## Workflow

1. Ground every documented product claim in project evidence before writing. State only commands, flags, options, outputs, and behavior verified from the user's prompt or project files. Omit unsupported flags, subcommands, exit codes, config options, or sample outputs. If essential facts are missing, ask the user and leave published pages untouched. Create a `status: draft` page (unlinked from published pages) only when explicitly requested. Never put editorial questions, TODOs, placeholders, or links to draft pages where `gutendocs build` would publish them.
2. For content edits, change only the requested files and sections under `paths.docs`. When explicitly asked to configure or extend the project, edit only the requested files under `blocks/`, `themes/`, `plugins/`, or `gutendocs.json` (see `### Custom blocks: blocks/<slug>/` when creating a custom block). Preserve untouched Markdown, Gutenberg block comments and wrapper HTML, existing frontmatter style and unknown YAML keys, and unrelated local edits.
3. Verify your edits: run `gutendocs check` for fast offline feedback (no WordPress, writes, or network), or `gutendocs build` to validate once and verify rendered HTML, dynamic heading anchors, search, and assets (`gutendocs build` is safe to run while `gutendocs edit` is open; it reads saved files from disk without touching the open editor or unsaved changes). Fix errors caused by your edits; leave pre-existing errors in unrelated files untouched and report their file, line, and error.
4. For static export or release preparation, run `gutendocs build` (or `gutendocs build --output <folder>` for a one-off destination without editing `gutendocs.json`), then stop and report the output folder. Transfer the built files with an external tool (such as `rsync` or a host uploader) only when expressly asked to publish.
5. Use `gutendocs edit` (WordPress admin Pages) or `gutendocs preview` (local WordPress site frontend `/`) when a human needs the visual editor or local site view. Both commands share one local WordPress session. Gutendocs is turn-based and does not merge simultaneous edits: confirm the writer has saved in Gutenberg before editing the same file, and write complete valid files atomically. External Markdown and media edits work without restarting `gutendocs edit`:
   - Opening a page loads the latest valid file from disk; an open clean editor refreshes automatically; idle Pages/Posts lists update automatically in place when files are added, moved, or removed (preserving selection, filters, and active Quick/bulk edits while keeping validation errors visible).
   - Replacing an image on disk updates without restarting `gutendocs edit`.
   - Unsaved edits trigger a non-dismissible conflict warning offering **Save my copy** (writes an unpublished draft under `.gutendocs/recovery/` outside content and output, then reloads the disk version) and **Reload from disk**. Invalid or deleted/moved files lock saving and offer **Save my copy** when dirty.

## Worked starter edit: docs/pages/index.md

In an empty folder, `gutendocs edit` runs the same setup as `gutendocs init`, scaffolds `docs/pages/index.md`, and opens Pages directly.

1. In Gutenberg, the writer opens `docs/pages/index.md`, changes the note title from `Next steps` to `Before you begin` and the note text to `Create a project folder.`, and clicks **Save**. `docs/pages/index.md` now holds:

```md
:::note[Before you begin]
Create a project folder.
:::
```

2. The coding agent receives this prompt:

```text
In docs/pages/index.md, change only 'Create a project folder.' to 'Create an empty project folder.' Keep the note title and the rest of the page unchanged.
```

3. After the edit on disk, `docs/pages/index.md` holds:

```md
:::note[Before you begin]
Create an empty project folder.
:::
```

4. The writer reopens the page or views the open clean editor in Gutenberg and sees `Before you begin` with `Create an empty project folder.` - no restart and no manual refresh. Run `gutendocs preview` to view the page on the local WordPress frontend (reusing any running `edit` session), and run `gutendocs build` to verify static output in `dist/`.

## Project structure

Default layout. Commit everything except `dist/` and `.gutendocs/`.

```text
gutendocs.json                 Optional - create only to override defaults
docs/pages/index.md            Home page, owns /
docs/pages/<slug>.md           Pages; the pages folder is omitted from URLs
docs/posts/<slug>.md           Posts; URLs keep the posts folder
docs/<folder>/<slug>.md        Custom post types configured in gutendocs.json
docs/pages/guide/diagram.png   Keep media next to the page that uses it
static/                        Optional flat files listed in gutendocs.json staticFiles
plugins/                       WordPress plugin folders (may contain PHP)
themes/                        Project WordPress themes (block, classic PHP, hybrid, or child)
blocks/                        Custom WordPress blocks, one folder per slug (block.json, optional render.php)
dist/                          Build output - gitignore it, never edit it
.gutendocs/                    Disposable project database, runtime state, and recovery - gitignore it, never publish it
.agents/skills/gutendocs/      Bundled skill, auto-refreshed when unmodified
```

- File and folder names are lowercase slugs (`[a-z0-9]` with interior hyphens, for example `getting-started.md`). Nested folders create nested routes; a terminal `index.md` owns its folder's route. Do not use `assets` or `pagefind` as page or top-level folder slugs, or collide with reserved outputs (`sitemap.xml`, `robots.txt`, `feed.xml`, `<folder>/feed.xml`). Place `.md` files only under `pages/`, `posts/`, or configured `postTypes` folders.
- Keep media next to the document that uses it and reference it with a relative path. Keep `dist/` (or custom `paths.output`) and `.gutendocs/` in `.gitignore` (`init` and empty-folder `edit` add both automatically).

## CLI workflow

Run every command from the project root. Pass `-h` or `--help` to `gutendocs` or any subcommand to print usage to `stdout` with zero side effects.

```bash
gutendocs init [directory]
gutendocs edit [--host HOST] [--port N] [--no-open] [-q|--quiet]
gutendocs check
gutendocs build [--output <folder>] [--include-drafts] [-q|--quiet]
gutendocs preview [--host HOST] [--port N] [--no-open] [-q|--quiet]
```

- `gutendocs edit`: opens WordPress admin at Pages (`/wp-admin/edit.php?post_type=page`) signed in as the local default administrator (no login). Starts the local WordPress site if not running (including empty-folder initialization and untouched bundled skill refresh) or reuses the active local session shared with `preview`. Binds `127.0.0.1` by default (explicit `--host` for private Tailscale access), accepts `--port N`, `--no-open`, and `-q`/`--quiet`, and remembers the last available host/port in `.gutendocs/edit-address.json`. Uses the shared read-only WordPress core cache per version in `~/.cache/gutendocs/wordpress/<version>/` (overridable via `GUTENDOCS_WP_CACHE_DIR` or `XDG_CACHE_HOME`; `"latest"` caches for 24 hours with offline fallback, and pinned versions install on demand) and one disposable project database at `.gutendocs/wordpress/db/site.sqlite` (rebuilt automatically from files and shared `seed.sqlite` if missing, corrupt, or when the WordPress version changes). Authoring menus, Site Editor, Media, plugin screens, deep links, WordPress **View**, and Gutenberg **Preview** work in the running session; View and Preview open the local WordPress frontend and show saved `publish`, `draft`, `private`, `pending`, and `future` (scheduled) entries (excluding trash) immediately after save without building static output. By default, `gutendocs edit` hides `Users`, `Tools`, `Comments`, and `Settings` from the admin sidebar unless a project plugin adds a submenu under that parent (top-level plugin menus, permissions, and `/wp/v2/settings` stay intact) and sets Screen Options ("Number of items per page:") to `200` for managed post types (`page`, `post`, configured `postTypes`), Media list view, and Plugins when no preference is saved yet, preserving any user-changed value across reloads and restarts.
- `gutendocs preview`: opens the frontend (`/`) of that same local WordPress site. Starts the local WordPress site if not running (including empty-folder initialization and untouched bundled skill refresh) or reuses the active `edit` session and project database without starting a second WordPress instance. Accepts the same flags as `edit` (`--host`, `--port`, `--no-open`, `-q`/`--quiet`), binds `127.0.0.1` by default, requires no `dist/` directory or static build, and lets the local author view saved `draft`, `private`, `pending`, `future`, and `publish` pages in the active theme.
- `gutendocs init [directory]`: idempotent setup that scaffolds `docs/pages/index.md`, `docs/posts/`, `.agents/skills/gutendocs/SKILL.md`, and `.gitignore` (`dist/`, `.gutendocs/`), without creating `gutendocs.json`. On rerun it adds missing files and refreshes a tracked unchanged bundled skill while preserving existing files and customized or untracked skills.
- `gutendocs check`: optional fast offline validator (zero WordPress, writes, or network) checking config, frontmatter, links (including public links to `draft`, `pending`, `private`, or `future` targets across all post types), heading anchors, local images, aliases, local blocks, and round-trip integrity. Exits `0` on pass/warnings, `1` on errors.
- `gutendocs build`: sole static export command. Runs the same validation as `gutendocs check` once (stopping before WordPress on errors), auto-selects build workers internally, and exports static HTML to the first matching destination: `--output <folder>` (also `--output=<folder>`) for one run without changing `gutendocs.json` or touching `dist/` / `paths.output`, otherwise `paths.output` in `gutendocs.json`, otherwise `dist/`. Safe to run concurrently while `gutendocs edit` is open: when `edit` is idle, `build` uses `.gutendocs/wordpress/db/site.sqlite` directly; when `edit` (or another build) is active, `build` leaves the live database and unsaved editor changes untouched and renders anonymously from an ephemeral copy of shared `seed.sqlite` (deleted on exit), always reading saved files from disk. Both `paths.output` and `--output` accept a project subdirectory or an external dedicated folder (such as `../site` or an absolute path), while protecting project/home/filesystem roots, `.git/`, `.gutendocs/`, symlinks, source directories, and unrelated files from cleanup. Normal builds include only published entries (explicit `status: publish` or omitted `status`) across `pages`, `posts`, and configured `postTypes`, excluding `draft`, `pending`, `private`, `future`, and trashed entries from direct URLs, navigation, Pagefind search, `sitemap.xml`, `feed.xml` / `<folder>/feed.xml`, aliases, and unique linked assets (inline images, `featuredImage`, `seo.image`, and downloadable files referenced only by excluded entries). `--include-drafts` includes all non-trash entries for local inspection only - never publish a draft build.
- `-q` / `--quiet`: `edit`, `build`, and `preview` write progress milestones to `stderr` and reserve `stdout` for summaries; `-q`/`--quiet` suppresses progress while keeping warnings, errors, exit codes, and `stdout`. `init` and `check` do not accept `-q`/`--quiet`.

### Installing, updating, and removing the CLI

`@presswow/gutendocs` is not published on npm yet. Both commands install the current public GitHub `main` snapshot from `PressWOW/gutendocs` (the website installer runs the first-party script from `gutendocs.com`).

Prerequisites: Node.js `>=24.18.0`, compatible npm `>=11.16.0` (for example npm 12.2.x excludes Node.js 25), and a user-writable global npm prefix on `PATH`. No Git, PHP, database, or WordPress install is needed. On Bun-only hosts, install Node.js first. Never use `sudo`, and ask before editing user npm config or shell profiles.

```sh
# macOS and Linux (bash or zsh)
curl -fsSL https://gutendocs.com/install.sh | bash

# Direct npm install (same public main snapshot)
npm install -g --allow-remote=root https://codeload.github.com/PressWOW/gutendocs/tar.gz/refs/heads/main
```

`--allow-remote=root` applies only to that command (without it, npm 12 fails with `EALLOWREMOTE`); never weaken global npm `allow-remote` or `allow-scripts`. On Windows, set up manually: install Node.js and compatible npm, add the global npm prefix to user `Path`, and run the direct npm command without weakening PowerShell execution policy.

- Verify: in a fresh terminal, run `gutendocs --version` (`0.0.0 (github PressWOW/gutendocs#<sha>)` for GitHub installs, or `0.0.0 (checkout <sha>)` in a Git checkout) and `gutendocs --help`.
- Update or reinstall: stop active sessions and rerun the same install command. npm installs directly with no automatic or manual rollback; on failure, report the error and retry with the same command. Existing projects and customized or untracked `.agents/skills/gutendocs/SKILL.md` files stay untouched (tracked unmodified bundled skills refresh automatically on `gutendocs init`, `gutendocs edit`, or `gutendocs preview`).
- Uninstall: run `npm uninstall -g @presswow/gutendocs` (existing projects stay untouched).

## Configuration: gutendocs.json

`gutendocs.json` is optional. Create it at the project root only when overriding defaults; `version` and `title` are required whenever the file exists.

Minimal config:

```json
{
  "version": 1,
  "title": "Docs"
}
```

Full config showing optional paths, custom post types, SEO defaults, and discovery settings:

```json
{
  "version": 1,
  "title": "Docs",
  "siteUrl": "https://docs.example.org/",
  "wordpress": "latest",
  "theme": "gutendocs",
  "paths": {
    "docs": "docs",
    "plugins": "plugins",
    "themes": "themes",
    "blocks": "blocks",
    "output": "dist"
  },
  "postTypes": {
    "guides": { "type": "guide", "label": "Guides", "hierarchical": true }
  },
  "defaults": {
    "seo": {
      "noindex": false,
      "image": "assets/social.png"
    },
    "feed": false
  },
  "sitemap": true,
  "robots": {
    "rules": ["User-agent: *", "Allow: /"]
  }
}
```

- `version` must be `1` and `title` nonblank. Unknown top-level keys and duplicate JSON keys at any depth are rejected.
- `siteUrl` (optional): absolute `http://` or `https://` URL with optional subpath (normalized with a trailing `/`). Rejects credentials, queries, fragments, backslashes, dot segments, and loopback hosts (`localhost`, `127.x`, `::1`, `0.0.0.0`). Omit for local-only builds.
- `wordpress`: `"latest"` (default, cached for 24 hours with offline fallback) or an exact stable release such as `"6.8"` or `"6.8.1"` (installed on demand into the shared read-only core cache at `~/.cache/gutendocs/wordpress/<version>/`, overridable via `GUTENDOCS_WP_CACHE_DIR` or `XDG_CACHE_HOME`).
- `theme`: lowercase slug for a project theme under `paths.themes` or an installed stock WordPress theme (such as `"twentytwentyfive"`). Default: `"gutendocs"`. Project `themes/<slug>/style.css` takes precedence over bundled or stock themes.
- `paths`: input paths (`docs`, `plugins`, `themes`, `blocks`) must be relative forward-slash directories inside the project root without `..`, `.`, symlinks, collisions, or overlaps with `.git/`, `.gutendocs/`, or `output`. `output` (default `dist`) also accepts parent traversal (such as `../site`) or an absolute path to an external dedicated folder, while rejecting symlinks, project/home/filesystem roots, `.git/`, `.gutendocs/`, and overlaps with input folders.
- `staticFiles` (optional): array of flat portable filenames in project-root `static/` copied to site root on build (rejects dotfiles, paths, reserved outputs, `.md`, `.php`, and secrets).
- `postTypes`: maps custom docs folder slugs to `{ "type", "label", "hierarchical" }` (`type` is 1-20 lowercase letters/digits/`_`/`-`, not a reserved core type; `hierarchical` defaults to `false`). Built-in `pages`, `page`, `posts`, and `post` cannot be redefined.
- `defaults`: sets site-wide overrides for `seo` (`title`, `description`, `noindex`, `image`) and `feed` (boolean); entry-only fields (`title`, `order`, `parent`, `status`, `featuredImage`, `aliases`) are rejected. Inheritance resolves leaf by leaf: built-in fallback (`seo.title` -> entry `title`; `seo.noindex` -> `false`; `feed` -> `true` for `posts`, `false` elsewhere) -> `defaults` -> entry frontmatter. Config `seo.image` resolves relative to `paths.docs`.
- `sitemap` (default `true`): controls `sitemap.xml` when `siteUrl` is set. `robots`: defaults to `["User-agent: *", "Allow: /"]`, `false` disables `robots.txt`, or `{ "rules": [...] }` with single-line strings and no manual `Sitemap:` lines.

## Frontmatter

YAML frontmatter is optional. Plain Markdown files without frontmatter, or with only foreign YAML keys, are valid documents. Unrelated YAML keys, comments, quoting, and line endings are preserved on save; write only explicit overrides and avoid writing inherited `gutendocs.json` defaults or inferred/default values (filename-derived `title` on create, directory-inferred `parent`, default `status: publish`, or default `order: 0`).

```markdown
---
parent: null
---

Start here.

## Next steps

Read the install guide.
```

```markdown
---
title: Install Gutendocs
order: 10
parent: getting-started
seo:
  title: Install Gutendocs CLI
  description: Set up your first Gutendocs project.
featuredImage: ./guide/architecture.png
feed: false
---

## Prerequisites

Follow the steps below.
```

- `title` (optional): nonblank string. When omitted, Gutendocs infers title from the first top-level `# H1` heading, then from the filename (`Home` for `docs/pages/index.md`, folder name for other `index.md`, or filename stem). On create, omit `title` (and frontmatter delimiters when nothing else is set) when it matches the filename-derived title. The effective title renders once as `<h1>` (an inferred H1 is not duplicated in the body); when `title` is set in frontmatter, start body headings at `##`.
- `order` (optional, default `0`): signed integer. Siblings sort by `order`, then stem. Omit `order` when `0`; changing `order` back to `0` removes the key instead of writing `order: 0`.
- `parent` (optional): same-type stem without `.md` (include `/index` for folder index pages, such as `parent: guide/index`). Omitting `parent` in a subfolder infers the nearest ancestor `<folder>/index` and falls back to root `index` (as do root siblings under `docs/pages/`). Omit `parent` when it matches the directory-inferred parent (creating, editing, or reordering back to the inferred parent removes the key); use `parent: null` only to override a non-null inferred parent for a top-level entry. Missing parents and cycles fail validation. `parent` affects navigation only, never URLs.
- `status` (optional, default `publish`): `publish`, `draft`, `private`, `pending`, or `future` (scheduled) across `pages`, `posts`, and configured `postTypes`. Omit `status` for published entries; changing `status` back to `publish` removes the key instead of writing `status: publish`. Normal `gutendocs build` includes only `publish` entries and excludes `draft`, `pending`, `private`, `future`, and trashed entries from direct URLs, navigation, Pagefind search, `sitemap.xml`, `feed.xml` / `<folder>/feed.xml`, aliases, and unique linked assets. Local WordPress **View**, Gutenberg **Preview**, and `gutendocs preview` show all five non-trash statuses without building; `gutendocs build --include-drafts` includes all non-trash entries for local inspection only. Changing status in Gutenberg updates only the `.md` file and never triggers `gutendocs build`.
- `date` (optional): ISO-8601 date or timestamp synced bidirectionally with WordPress `post_date` / `post_date_gmt` (changes made in Gutenberg's publish date picker write back to frontmatter). Each file's modification time (`mtime`) populates WordPress `post_modified` / `post_modified_gmt`.
- Custom frontmatter keys: any non-reserved top-level frontmatter key syncs bidirectionally with WordPress `wp_postmeta` (all non-underscore meta keys plus registered plugin post meta, excluding WordPress/Gutendocs internal keys).
- `seo` (optional): overrides for `seo.title`, `seo.description` (single-line plain text, no HTML), `seo.noindex` (boolean), and `seo.image` (relative local image path inside `docs/`).
- `featuredImage` (optional): relative path from the document to a regular local image inside `docs/` (`.png`, `.jpg`, `.jpeg`, `.webp`, `.avif`, `.gif`, `.svg`). Never store database attachment IDs, absolute paths, external URLs, or symlinks.
- `feed` (optional boolean): overrides `defaults` and built-in fallback for RSS feed inclusion.
- `aliases` (optional): distinct literal site-root-relative routes with leading and trailing `/` (for example `aliases: [/old-guide/]`), independent of `siteUrl` subpath. Validated on all entries and emitted only when published. Rejects external URLs, queries, fragments, dot segments, wildcards, cycles/chains, and collisions with live or reserved paths.
- Never add duplicate keys, YAML tags, YAML anchors/aliases (`&name` / `*name`), database IDs, or `null` except `parent: null`.

In `gutendocs edit`, writers edit `seo.*`, `aliases`, and `feed` in the **Gutendocs** sidebar panel and Featured Image in the native WordPress control (clearing it removes `featuredImage` without deleting the file). Renaming or moving a page applies directly without an interactive rename-impact review; add the old route to `aliases` if published URLs should redirect, and run `gutendocs check` or `gutendocs build` to find broken relative `.md` links or `parent` keys. When asked to move a page and keep links and media working, move or update co-located relative image paths (body, `featuredImage`, `seo.image`), add the old route to `aliases`, update inbound `.md` links and `parent` keys, and run `gutendocs check`.

## Authoring Markdown

Write plain CommonMark plus pipe tables. Headings, paragraphs, lists, quotes, links, images, separators, and fenced code need no block comments. Links and assets are always relative to the current file:

```markdown
See the [Install guide](./install.md) and the [home page](../index.md).

![Architecture diagram](./architecture.png)

| Option | Default |
| --- | --- |
| status | publish |
| order | 0 |
```

Link to other documents with relative `.md` paths (`./` or `../`); `gutendocs check` and `gutendocs build` fail on broken links or links from published entries to `draft`, `pending`, `private`, or `future` entries across `pages`, `posts`, and configured `postTypes`, and `gutendocs build` rewrites valid links to final routes. Reference local images inside `docs/` with relative paths; `edit` serves them directly and `build` generates responsive variants. Never link to `dist/`, editor URLs, loopback URLs, absolute paths, or external runtime assets (external hyperlinks are allowed; write local example URLs as inline code).

### Inline tooltips

Add inline tooltips in Markdown or with the **Tooltip** toolbar button in Gutenberg (an inline format, not a block):

```markdown
Run `gutendocs check`:tooltip[Validates config, links, anchors, and assets offline.] before building.

Keep media nearby:tooltip[Relative paths work in both edit and build.]{icon=help}.
```

- Syntax: `:tooltip[Plain text]` uses the default `info` icon; append `{icon=<name>}` immediately after `]` for `info`, `help`, `warning`, or `tip`.
- Text: plain single-line, nonblank text only (no line breaks). Quotes, HTML, and Markdown characters inside brackets stay literal plain text. Invalid forms (blank text, line breaks, or unknown icon names) stay literal text.
- Escaping: escape `]` as `\]`, `\` as `\\`, and table pipes as `\|`. Escape a literal prefix as `\:tooltip[...]`.
- Contexts: supported in paragraphs, body headings, list items, blockquotes, and table cells. Ignored inside code spans/blocks, raw HTML, images, and links (never place a tooltip inside a link; place it adjacent to the link instead).
- Rendering: renders in WordPress **View** and static builds across bundled and custom themes without polluting heading IDs, ToC entries, or Pagefind search.

### Inline comments

Add internal inline comments in Markdown or with the **Comment** toolbar button in Gutenberg (select text to open the popover with **Comment text** and **Apply**; place the caret inside a comment to edit or **Remove** it without deleting the text):

```markdown
:comment[Confirm prerequisites with Jo]Run **`gutendocs check`** from [Install](./install.md):tooltip[Validates offline.]:comment[] before building.
```

- Syntax and escaping: `:comment[note]marked text:comment[]` takes a single-line, nonblank plain-text note (quotes, HTML, and Markdown inside `[...]` stay literal) and closes with `:comment[]`. Escape `]` as `\]`, `\` as `\\`, table pipes as `\|`, and a literal prefix as `\:comment[...]`.
- Formatting and scope: preserves inner `**bold**`, `*italic*`, `` `code` ``, links, and `:tooltip[...]` and round-trips with Gutenberg. Works in body RichText fields only; a leading `#` H1 promoted to the document title stays plain text.
- Validation: nested, overlapping, or empty comment ranges are not allowed; unmatched or invalid markers fail `gutendocs check` and `gutendocs build`.
- Visibility and build stripping: visible in Markdown, Gutenberg, WordPress **View**, and `gutendocs preview`, and stripped from `gutendocs build` output (`dist/`, Pagefind search, feeds, and metadata, including `--include-drafts`) while keeping the marked text and formatting.
- Privacy: sharing the Markdown source repository or local WordPress preview still shares internal comments. Never put secrets in comments if the repository is shared.

### Core layout directives

Directives use three tiers: `:` for inline formats (`:tooltip`, `:comment`), `::` for single-line leaf blocks (`::button`), and `:::`+ for containers at column 0 (closing with the same colon count; outer nested containers use more colons than inner ones). Five reserved slugs map directly to native WordPress core layout blocks with default settings (`core/group`, `core/columns`, `core/column`, `core/buttons`, `core/button`):

Group (`:::group` for default constrained `core/group`; nest with more colons such as `::::group` around `:::group`):

```markdown
:::group
### Overview

Group related Markdown blocks in one container.
:::
```

Columns (`::::columns` wrapping `:::column` children):

```markdown
::::columns
:::column
### Writers

Edit visually in Gutenberg.
:::

:::column
### Developers

Edit the same Markdown files directly.
:::
::::
```

Buttons (standalone 2-colon `::button [Label](url)` with no wrapper, or multiple `::button` lines inside `:::buttons`):

```markdown
::button [Install](./install.md)

:::buttons
::button [Install](./install.md)
::button [Configure](./configure.md)
:::
```

- `::button` rules: use two colons (never `:::button`), followed by a space and one inline Markdown link `[Label](url)` (optional `"Title"`, `<url with spaces>`, and inline `**bold**`, `*italic*`, `` `code` ``, or `:comment[...]`; never place `:tooltip[...]` inside links). Empty labels, empty URLs, reference links, multiple links, and trailing text fail validation; unknown `::slug` lines stay literal text. Relative `.md` links in `::button` are validated by `gutendocs check` and rewritten in preview and `gutendocs build`. Inside `:::group` or `:::column`, a standalone `::button` does not increase outer colon counts.
- Nesting, tails, and reserved slugs: `:::column` is valid only directly inside `::::columns` or `<!-- wp:columns -->`; `::::columns` accepts only `:::column` children; `:::buttons` accepts only `::button` or styled `<!-- wp:button -->` children (`::button` also works inside styled `<!-- wp:buttons -->`). Core container directives reject `[Title]` and `{...}` tails; empty containers round-trip cleanly. The slugs `group`, `columns`, `column`, `buttons`, and `button` are reserved and cannot be claimed by custom blocks in `blocks/<slug>/block.json`.
- Gutenberg fallback: use Gutenberg block markup when a core layout block needs non-default settings or styles, such as Row/Stack/Grid or semantic-tag `core/group`, column widths, `verticalAlignment`, `isStackedOnMobile: false`, colors, borders, spacing, unlinked buttons, Outline style (`is-style-outline`), `target`/`rel`, `tagName: "button"`, button width, `<br>` in labels, or custom classes.

### Built-in documentation blocks

Built-in documentation directives use the container tier (`:::`+ at column 0) and take attributes as compact `[Title]` (escape `]` as `\]`) or a space plus a single-line JSON object. Unregistered or uppercase slugs (`:::info`, `:::NOTE`) stay plain text.

Callouts (`note`, `tip`, `warning`, `danger`):

```markdown
:::note[Requirements]
Install **Node.js** first.
:::

:::warning
Back up your site before upgrading.
:::
```

Tabs (`tabs` contains only `tab` children; `label` required, optional `key` syncs tab groups):

````markdown
::::tabs
:::tab {"label": "npm", "key": "npm"}
Run `npm install`.
:::
:::tab {"label": "pnpm", "key": "pnpm"}
Run `pnpm install`.
:::
::::
````

Code (language plus exact `title="..."` uses the enhanced Code block with filename header and copy button):

````markdown
```js title="src/app.js"
console.log("Hello");
```
````

Steps (`steps` wraps one ordered list):

```markdown
:::steps
1. **Install** the package.
2. Run `gutendocs build`.
:::
```

Cards (`cards` contains only `card` children; `title` required, optional `href` follows relative `.md` link rules):

````markdown
::::cards
:::card {"title": "Install", "href": "./install.md"}
Set up the project.
:::
:::card {"title": "Configure", "href": "./configure.md"}
Set project options.
:::
::::
````

Since (`since` requires `version`):

```markdown
:::since {"version": "1.2.0"}
Available in current releases.
:::
```

Inline badge inside a paragraph:

```markdown
<!-- wp:paragraph -->
<p>Available since <!-- wp:gutendocs/since {"version":"1.2.0"} /--></p>
<!-- /wp:paragraph -->
```

Exact block names: `gutendocs/callout`, `gutendocs/tabs`, `gutendocs/tab`, `gutendocs/code`, `gutendocs/steps`, `gutendocs/cards`, `gutendocs/card`, `gutendocs/since`.

### Gutenberg comment fallback

Prefer Markdown and directives. For styled or non-default core layout blocks (such as Row/Stack/Grid groups, sized columns, Outline buttons, or `target`/`rel`) and blocks with no directive, write real Gutenberg block comments with wrapper tags on their own lines around inner Markdown:

```markdown
<!-- wp:group {"layout":{"type":"flex","flexWrap":"nowrap"}} -->
<div class="wp-block-group">

## Try it

Run `gutendocs build`.

</div>
<!-- /wp:group -->
```

Balance every opening and closing comment (or use `/-->`). Unknown blocks stay opaque; never invent block names, attributes, or wrapper markup, or reformat untouched blocks.

## Static build outputs

- `<head>`: emits `<title>`, optional `description`, `robots` (`index,follow` or `noindex,follow`), OpenGraph (`og:title`, `og:description`, `og:type` `article` for `posts` and `website` elsewhere), and Twitter card tags. Social image fallback: entry `seo.image` -> entry `featuredImage` -> `defaults.seo.image` (absolute `og:image`/`twitter:image` and `summary_large_image` when `siteUrl` is set).
- Discovery: with `siteUrl`, emits `rel="canonical"`, `og:url`, `sitemap.xml` (unless `sitemap: false`), appends `Sitemap:` to `robots.txt`, and writes RSS 2.0 feeds (`feed.xml`, `<folder>/feed.xml`) plus discovery links for non-empty `feed: true` sets. Without `siteUrl`, skips URL-dependent outputs cleanly (never leaking `localhost`). Only published, indexable (`seo.noindex: false`) entries across `pages`, `posts`, and configured `postTypes` enter `sitemap.xml` and feeds.
- Redirects and anchors: published `aliases` emit portable HTML redirect stubs after Pagefind indexing (excluded from Pagefind, `sitemap.xml`, and feeds). `gutendocs check` verifies `#heading-id` anchors for Markdown, static HTML, and inner Markdown headings inside custom blocks; unresolved anchors targeting dynamic blocks (`render.php` or wrapperless custom blocks) defer to `gutendocs build`, which verifies them against rendered HTML.

## Extending Gutendocs

### Custom blocks: blocks/<slug>/

Place each custom block in its own lowercase slug folder under `blocks/<slug>/` using standard WordPress `block.json` metadata and native WordPress rendering. Project blocks may use `render.php` and `.asset.php` during `gutendocs edit` and `gutendocs build` (exported `dist/` has no PHP runtime). No symlinks, no paths escaping the block folder, and no build step required.

Working dynamic block (`blocks/hint/block.json`, `blocks/hint/render.php`, `blocks/hint/editor.js`, `blocks/hint/style.css`; no `$schema` or explicit asset fields needed):

```json
{
  "apiVersion": 3,
  "name": "demo/hint",
  "title": "Hint",
  "category": "text",
  "attributes": {
    "title": { "type": "string", "default": "" }
  },
  "gutendocs": {
    "directive": "hint"
  }
}
```

```php
<?php
$title = isset( $attributes['title'] ) ? (string) $attributes['title'] : '';
?>
<aside <?php echo get_block_wrapper_attributes(); ?>>
<?php if ( $title !== '' ) : ?>
  <strong><?php echo esc_html( $title ); ?></strong>
<?php endif; ?>
<?php echo $content; ?>
</aside>
```

```js
(() => {
  const { createElement: h } = wp.element;
  const { InnerBlocks, useBlockProps } = wp.blockEditor;
  wp.blocks.registerBlockType('demo/hint', {
    edit: ({ attributes, setAttributes }) =>
      h('aside', useBlockProps(),
        h('input', {
          type: 'text',
          'aria-label': 'Hint title',
          placeholder: 'Hint title',
          value: attributes.title || '',
          onChange: (event) => setAttributes({ title: event.target.value }),
        }),
        h(InnerBlocks),
      ),
    save: () => h(InnerBlocks.Content),
  });
})();
```

```css
.wp-block-demo-hint {
  margin: 1.5rem 0;
  padding: 1rem 1.25rem;
  border-left: 4px solid currentColor;
  background: rgba(127, 127, 127, 0.08);
}
.wp-block-demo-hint > strong {
  display: block;
  margin-bottom: 0.5rem;
}
```

Markdown usage (`[Title]` maps to `attributes.title`; multi-attribute directives use JSON such as `:::hint {"title": "..."}`):

```markdown
:::hint[Keep media nearby]
Store images next to the page and link them with relative paths.
:::
```

This builds cleanly on a first `gutendocs build` before ever opening Gutenberg, then opens, edits, and saves in Gutenberg without block recovery.

- Dynamic blocks (`render.php`): return `h(InnerBlocks.Content)` in `save()` for blocks with inner blocks, or `save: () => null` when there are no inner blocks (no wrapper HTML or `useBlockProps.save()`). For plain-text attributes escaped with `esc_html()` in `render.php`, use a plain-text control in `editor.js` (`<input type="text">` or `wp.components.TextControl`, not `RichText`) to avoid HTML entity drift so `<`, `>`, `&`, and quotes match identically across Gutenberg, local preview, and exported static HTML.
- Static `save()` blocks: omit `"gutendocs"` and `render.php`, return static wrapper markup via `useBlockProps.save()` in `save()`, and author the block in Markdown using Gutenberg block markup.
- Metadata and Markdown mapping: `block.json` is the only block metadata file (no `$schema` needed; stray `gutendocs.json` files or root-level mapping keys in a block folder fail validation). Use a unique custom `namespace/name` (not `core/*` or `core-embed/*`). Optional `"gutendocs"` allows only four keys: `directive` (required unique lowercase slug), `aliases` (array of unique lowercase slugs), `aliasAttribute` (declared attribute accepting every slug), and `required` (array of declared attribute names), with no `null` values, no unknown keys, no `"source"` attributes on mapped blocks, and no collisions with built-in or reserved core slugs (`group`, `columns`, `column`, `buttons`, `button`). Gutendocs strips `"gutendocs"` and `"$schema"` when staging `block.json` for WordPress without modifying source files.
- Asset auto-discovery and explicit paths: when omitted in `block.json`, Gutendocs auto-discovers `editor.js` (`editorScript`), `style.css` (`style`), `view.js` (`viewScript`), and `render.php` (`render`) if present in the block folder; opt out of `editorScript`, `style`, or `viewScript` with `[]` (`render` has no `[]` opt-out). Explicit `file:./...` in-folder paths work across standard WordPress resource fields (`render`, `editorScript`, `script`, `viewScript`, `style`, `editorStyle`, `viewStyle`, `viewScriptModule`, plus sibling `.asset.php`). Without `.asset.php`, default Gutenberg editor globals (`wp.blocks`, `wp.element`, `wp.blockEditor`, `wp.components`, `wp.i18n`) are pre-registered.
- Verify a custom block: (1) run `gutendocs check` (checks block metadata, directive attributes, links, and inner Markdown headings offline); (2) run `gutendocs build` and confirm rendered block HTML, bundled styles, and any dynamic heading anchors in `dist/`; (3) open, edit, and save the page in Gutenberg (`gutendocs edit`), edit the Markdown on disk, and reopen without block recovery.

### Themes: themes/<slug>/

User themes (`themes/<slug>/` or stock WordPress core themes) may contain PHP; only the bundled `gutendocs` theme is PHP-free. Block, stock, classic PHP, hybrid, and child themes (`Template:` pointing to a sibling or stock parent) are supported. By default (`"theme": "gutendocs"`), WordPress exposes only `gutendocs` and valid project themes in `paths.themes`; stock themes remain in the shared core cache and mount only when selected via `"theme"` in `gutendocs.json` or referenced by a child theme's `Template:` header. Pin `"wordpress"` or commit the theme under `themes/<slug>/` for reproducibility.

- Site Editor persistence: block themes use native templates, template parts, and navigation. Committed Site Editor saves in `gutendocs edit` persist automatically into project theme files under `themes/<slug>/` (copying `gutendocs` or an explicitly selected stock block theme into the project on first customization) with portable navigation markup and normalized local URLs.
- Export slots and containers: optional `data-gutendocs` slots are `toc` and `search`. Heading IDs and ToC inspect `.gd-prose`, `.wp-block-post-content`, `.entry-content`, `<article>`, or `<main>`. Pagefind scopes indexing to `data-pagefind-body`, `article.gd-article`, a non-nested `<article>`, or `<main>`, ignoring outer `<header>`, `<nav>`, `<aside>`, and `<footer>`. Unmodified stock `single.html` templates may emit author/category/comment links that fail static validation; override `single.html` in a child theme or project copy.

### WordPress plugins: plugins/<slug>/

Place each plugin in `plugins/<slug>/` with one top-level PHP file declaring `Plugin Name:` within the first `8192` bytes (`Requires Plugins:` sets activation order). WordPress omits bundled Hello Dolly and Akismet plugins and exposes only project plugins under `paths.plugins`. Editor plugins run in `gutendocs edit` without leaking into `dist/` (top-level menus via `add_menu_page` stay visible, and adding a submenu via `add_options_page`, `add_management_page`, `add_users_page`, or `add_comments_page` keeps that parent menu visible with only the plugin submenu); build-time plugins (shortcodes, dynamic blocks, content/block filters, local CSS/JS) render into static HTML. Plugins can read frontmatter-backed custom and registered post meta, and updates saved on a post write back to Markdown frontmatter automatically. Static output has no PHP runtime or database: links, forms, or assets pointing to `/wp-admin/`, `admin-ajax.php`, `/wp-json/`, `?rest_route=`, `wp-login.php`, `xmlrpc.php`, `wp-comments-post.php`, or external `<form action="https://...">` fail build validation. Commit repository files as source of truth; database-only plugin state (`wp_options`, widgets) stays local to `.gutendocs/`.

## Pitfalls

- Do not invent CLI flags, config keys, frontmatter keys, directive slugs, block names, or undocumented product claims; verify from project files or omit.
- Do not treat a passing `gutendocs check` as factual verification of page prose; it checks structure, links, anchors, assets, and round-trip integrity only.
- Do not edit unrelated files to fix pre-existing check or build errors during a scoped task; report the file, line, and error instead.
- Do not edit or delete a Markdown file while a writer has unsaved edits in `gutendocs edit`, or leave partial or broken YAML on disk.
- Do not silently rewrite unrelated files after a page rename or move unless asked; `aliases` preserves published URLs only, not relative `.md` links or `parent` keys.
- Do not upload or publish built output externally (for example with `rsync` or a host uploader) unless expressly asked; stop after `gutendocs build` when asked to prepare or verify a build, and never publish output built with `--include-drafts`.
- Do not write database IDs, inherited `gutendocs.json` defaults, redundant inferred or default frontmatter (`status: publish`, `order: 0`, directory-inferred `parent`, or filename-derived `title` on create), loopback/session/absolute URLs, external runtime assets, `core/block`, `core/navigation` with `ref`, or MDX/JSX into Markdown.
- Do not create `llms.txt`, `llms-full.txt`, or `.md` output twins in the build output; static HTML is the only output.
- Do not edit or commit `dist/` (or `paths.output`) or `.gutendocs/`.
- Do not weaken global npm `allow-remote`/`allow-scripts`, use `sudo`, or relax PowerShell execution policy.

## Done when

- Only the requested files changed, with untouched Markdown, Gutenberg markup, and unrelated YAML preserved.
- `gutendocs check` passes with zero errors introduced by your edits (and `gutendocs build` passes when rendered HTML, dynamic anchors, search, or assets are affected).
- Any release check stopped after `gutendocs build` unless live external publishing was expressly requested.
