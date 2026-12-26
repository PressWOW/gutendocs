---
name: gutendocs
description: Author, edit, extend, check, build, preview, and deploy documentation in a Gutendocs project. Use when editing Gutendocs Markdown pages or posts (including Gutenberg block markup), frontmatter, inline tooltips, aliases, SEO metadata, featured images, built-in or custom blocks, themes, plugins, or gutendocs.json, or when installing, updating, or running gutendocs init, edit, check, build, preview, or deploy. Not for generic WordPress sites or non-Gutendocs static site generators.
---

# Gutendocs

All Gutendocs-owned code, WordPress bridge files, bundled theme and blocks, agent skill, documentation, and assets are dedicated to the public domain under CC0 1.0 Universal (`CC0-1.0`). Third-party npm dependencies, WordPress Core, and WordPress Playground are fetched separately and remain under their own licenses (including `GPL-2.0-or-later`); never claim third-party software under CC0.

Writers edit visually in Gutenberg; developers and coding agents edit the same Markdown files directly, taking turns one at a time. Saving or changing publication status in Gutenberg updates only the `.md` file on disk and never triggers `gutendocs build` or `gutendocs deploy`.

## Before you start

Check whether `gutendocs.json` exists at the project root. It is optional: when absent, Gutendocs uses defaults (`docs/`, `dist/`, `plugins/`, `themes/`, `blocks/`, theme `gutendocs`, WordPress `latest`, and a title derived from the folder name). When present, read it first for configured `paths`, `siteUrl`, `postTypes`, `defaults`, `staticFiles`, and `deploy` targets. Never assume default paths or inherited metadata without checking.

## Workflow

1. Ground every documented product claim in project evidence before writing. State only commands, flags, options, outputs, and behavior verified from the user's prompt or project files. Omit unsupported flags, subcommands, exit codes, config options, or sample outputs. If essential facts are missing, ask the user and leave published pages untouched. Create a `status: draft` page (unlinked from published pages) only when explicitly requested. Never put editorial questions, TODOs, placeholders, or links to draft pages where `gutendocs build` would publish them.
2. For content edits, change only the requested files and sections under `paths.docs`. When explicitly asked to configure or extend the project, edit only the requested files under `blocks/`, `themes/`, `plugins/`, or `gutendocs.json` (see `### Custom blocks: blocks/<slug>/` when creating a custom block). Preserve untouched Markdown, Gutenberg block comments and wrapper HTML, existing frontmatter style and unknown YAML keys, and unrelated local edits.
3. Verify your edits: run `gutendocs check` for fast offline feedback (no WordPress, writes, or network), or `gutendocs build` to validate once and verify rendered HTML, dynamic heading anchors, search, and assets. Fix errors caused by your edits; leave pre-existing errors in unrelated files untouched and report their file, line, and error.
4. For release preparation or verification, run `gutendocs build` and `gutendocs deploy [target|path] --dry-run --skip-build` (or `gutendocs deploy [target|path] --dry-run`), then stop and report the plan. Run a live `gutendocs deploy` only when expressly asked to publish.
5. Use `gutendocs edit` only when a human needs the visual Gutenberg editor. Gutendocs is turn-based and does not merge simultaneous edits: confirm the writer has saved in Gutenberg before editing the same file, and write complete valid files atomically. External Markdown and media edits work without restarting `gutendocs edit`:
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

4. The writer reopens the page or views the open clean editor in Gutenberg and sees `Before you begin` with `Create an empty project folder.` - no restart and no manual refresh. Run `gutendocs build` (or `gutendocs preview` to auto-build and serve) to verify `dist/`.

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
blocks/                        Lightweight Gutendocs blocks, one folder per slug (no PHP)
dist/                          Build output - gitignore it, never edit it
.gutendocs/                    Local WordPress core, state, and recovery - gitignore it, never publish it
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
gutendocs build [--include-drafts] [-q|--quiet]
gutendocs preview [--host HOST] [--port N] [--no-open] [--include-drafts] [-q|--quiet]
gutendocs deploy [target|path] [--dry-run] [--skip-build] [--no-delete] [-q|--quiet]
gutendocs update-wordpress [-q|--quiet]
```

- `gutendocs edit`: binds `127.0.0.1` by default, accepts `--no-open` for headless/agent runs, and stays running until stopped. Initializes an empty folder (same scaffold as `init`, no `gutendocs.json`), auto-refreshes an unchanged bundled `.agents/skills/gutendocs/SKILL.md` on existing projects (preserving local customizations), reuses a shared read-only WordPress install per version in `~/.cache/gutendocs/wordpress/` by default (override with `"wordpressStorage": "project"` in `gutendocs.json`), remembers the last available host/port in `.gutendocs/edit-address.json`, and opens direct `/wp-admin/edit.php?post_type=page` signed in as the local default administrator (no login, no launch tokens, no gateway). Native menus, plugin screens, deep links, and active-theme **View** work in the running editor; View shows saved `publish`, `draft`, `private`, `pending`, and `future` (scheduled) entries (excluding trash) across `pages`, `posts`, and configured `postTypes` without building or deploying.
- `gutendocs update-wordpress [-q|--quiet]`: forces a fresh wordpress.org check (bypassing the 24-hour `"latest"` cache) and installs or verifies the resolved WordPress release in the configured WordPress storage (`"shared"` cache by default, or `"project"` when configured in `gutendocs.json`).
- `gutendocs init [directory]`: idempotent setup that scaffolds `docs/pages/index.md`, `docs/posts/`, `.agents/skills/gutendocs/SKILL.md`, and `.gitignore` (`dist/`, `.gutendocs/`), without creating `gutendocs.json`. On rerun it adds missing files and refreshes an unchanged bundled skill while preserving existing files and customized skills.
- `gutendocs check`: optional fast offline validator (zero WordPress, writes, or network) checking config, frontmatter, links (including public links to `draft`, `pending`, `private`, or `future` targets across all post types), heading anchors, local images, aliases, local blocks, and round-trip integrity. Exits `0` on pass/warnings, `1` on errors.
- `gutendocs build`: validates once (stopping before WordPress on errors) and exports the static site to `dist/` (or `paths.output`). Normal builds include only published entries (explicit `status: publish` or omitted `status`) across `pages`, `posts`, and configured `postTypes`, excluding `draft`, `pending`, `private`, `future`, and trashed entries from direct URLs, navigation, Pagefind search, `sitemap.xml`, `feed.xml` / `<folder>/feed.xml`, aliases, and unique linked assets (inline images, `featuredImage`, `seo.image`, and downloadable files referenced only by excluded entries). `--include-drafts` includes all non-trash entries for preview only and cannot be deployed.
- `gutendocs preview`: checks the build manifest's input inventory, auto-builds when output is missing, stale, or in another mode, and serves the static output over HTTP (zero WordPress when fresh), staying running until stopped (pass `--no-open` for headless/agent runs). Honors `siteUrl` subpath, serves HTML redirect stubs and real HTTP `404` responses, warns on `--include-drafts`, and binds `0.0.0.0` by default (use `--host 127.0.0.1` for local-only draft preview).
- `gutendocs deploy`: builds once by default (unless `--skip-build`) and performs a full fresh replacement of the dedicated destination directory for a configured target or direct local folder path (such as `gutendocs deploy ../site`), removing previously published pages and their unique assets from that managed destination. `--dry-run` previews planned changes and builds first unless `--skip-build` is passed. `--skip-build` requires an existing non-draft `.gutendocs/build-manifest.json`, verifies hashes on existing public output without WordPress, and rejects `--include-drafts` builds. `--no-delete` (on `folder` and `rsync` targets only; rejected on `command` targets) overwrites matching files while retaining destination-only files (such as `.htaccess`) with a stale-files warning. `--delete` is retired and rejected before transfer. Default replacement cleans only the managed dedicated destination; it cannot remove copies from `--no-delete` targets, external `command` targets unless the external publisher replaces the destination, browser or CDN caches, or independently hosted or third-party copies.
- `-q` / `--quiet`: `edit`, `build`, `preview`, `deploy`, and `update-wordpress` write progress milestones to `stderr` and reserve `stdout` for summaries; `-q`/`--quiet` suppresses progress while keeping warnings, errors, exit codes, and `stdout`. `init` and `check` do not accept `-q`/`--quiet`.

### Installing, updating, and removing the CLI

Gutendocs is not published as a stable npm package yet. The website installer downloads and executes a first-party script for the current GitHub `main` snapshot from `PressWOW/gutendocs`; state this clearly before running it.

Prerequisites: Node.js `>=24.18.0`, compatible npm `>=11.16.0` (for example npm 12.2.x excludes Node.js 25), Git on `PATH` with anonymous HTTPS access, and a user-writable global npm prefix on `PATH`. No PHP, database, or WordPress install is needed. On Bun-only hosts, install Node.js first. Never use `sudo`, and ask before editing user npm config or shell profiles.

```sh
# macOS and Linux (bash or zsh)
curl -fsSL https://gutendocs.com/install.sh | bash

# Inspect first without refetching
curl -fsS -o install.sh https://gutendocs.com/install.sh && less install.sh && bash ./install.sh

# Direct npm fallback (same public main snapshot)
npm install -g --allow-git=root github:PressWOW/gutendocs
```

`--allow-git=root` applies only to that command; never weaken global npm `allow-git` or `allow-scripts`. On Windows, install Node.js, compatible npm, and Git for Windows manually, add the global npm prefix to user `Path`, and use the direct npm command without weakening PowerShell execution policy.

Verify in a fresh terminal with `gutendocs --version` (`0.0.0 (github PressWOW/gutendocs#<sha>)` or `0.0.0 (checkout <sha>)`) and `gutendocs --help`. Pin or roll back with a 40-hex SHA via `GUTENDOCS_COMMIT=<sha>` (plus `GUTENDOCS_REPLACE_SHA=<old-sha>` for unattended replacement) or `npm install -g --allow-git=root "github:PressWOW/gutendocs#<sha>"`. Update by rerunning the installer or direct npm command after stopping active sessions; unmodified `.agents/skills/gutendocs/SKILL.md` refreshes automatically on project setup or `gutendocs edit`. Remove with `npm uninstall -g @presswow/gutendocs` (existing projects stay untouched).

## Configuration: gutendocs.json

`gutendocs.json` is optional. Create it at the project root only when overriding defaults; `version` and `title` are required whenever the file exists.

Minimal config:

```json
{
  "version": 1,
  "title": "Docs"
}
```

Full config showing optional paths, custom post types, SEO defaults, discovery settings, and a deploy target:

```json
{
  "version": 1,
  "title": "Docs",
  "siteUrl": "https://docs.example.org/",
  "wordpress": "latest",
  "wordpressStorage": "shared",
  "buildWorkers": 4,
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
  },
  "deploy": {
    "default": { "plugin": "folder", "options": { "path": "../site" } }
  }
}
```

- `version` must be `1` and `title` nonblank. Unknown top-level keys and duplicate JSON keys at any depth are rejected.
- `siteUrl` (optional): absolute `http://` or `https://` URL with optional subpath (normalized with a trailing `/`). Rejects credentials, queries, fragments, backslashes, dot segments, and loopback hosts (`localhost`, `127.x`, `::1`, `0.0.0.0`). Omit for local-only builds.
- `wordpress`: `"latest"` (default) or exact stable release such as `"6.8"` or `"6.8.1"`.
- `theme`: lowercase slug for a project theme under `paths.themes` or an installed stock WordPress theme (such as `"twentytwentyfive"`). Default: `"gutendocs"`. Project `themes/<slug>/style.css` takes precedence over bundled or stock themes.
- `paths`: `docs`, `plugins`, `themes`, `blocks`, and `output` as relative forward-slash directories inside the project root without `..`, `.`, symlinks, collisions, or overlaps with `.git/`, `.gutendocs/`, or `output`.
- `staticFiles` (optional): array of flat portable filenames in project-root `static/` copied to site root on build (rejects dotfiles, paths, reserved outputs, `.md`, `.php`, and secrets).
- `postTypes`: maps custom docs folder slugs to `{ "type", "label", "hierarchical" }` (`type` is 1-20 lowercase letters/digits/`_`/`-`, not a reserved core type; `hierarchical` defaults to `false`). Built-in `pages`, `page`, `posts`, and `post` cannot be redefined.
- `defaults`: sets site-wide overrides for `seo` (`title`, `description`, `noindex`, `image`) and `feed` (boolean); entry-only fields (`title`, `order`, `parent`, `status`, `featuredImage`, `aliases`) are rejected. Inheritance resolves leaf by leaf: built-in fallback (`seo.title` -> entry `title`; `seo.noindex` -> `false`; `feed` -> `true` for `posts`, `false` elsewhere) -> `defaults` -> entry frontmatter. Config `seo.image` resolves relative to `paths.docs`. `contentTypes` metadata inheritance is retired; use `defaults` or per-document frontmatter instead (`postTypes` remains for registering custom content folders).
- `sitemap` (default `true`): controls `sitemap.xml` when `siteUrl` is set. `robots`: defaults to `["User-agent: *", "Allow: /"]`, `false` disables `robots.txt`, or `{ "rules": [...] }` with single-line strings and no manual `Sitemap:` lines.
- `deploy`: maps target slugs to `{ "plugin", "options" }` (`"folder"`, `"rsync"`, or `"command"`).

## Frontmatter

YAML frontmatter is optional. Plain Markdown files without frontmatter, or with only foreign YAML keys, are valid documents. Unrelated YAML keys, comments, quoting, and line endings are preserved on save; write only explicit overrides and never copy inherited `gutendocs.json` defaults into frontmatter.

```markdown
---
title: Getting Started
parent: null
---

Start here.

## Next steps

Read the install guide.
```

```markdown
---
title: Install
order: 10
parent: getting-started
status: publish
seo:
  title: Install Gutendocs
  description: Set up your first Gutendocs project.
featuredImage: ./guide/architecture.png
feed: false
---

## Prerequisites

Follow the steps below.
```

- `title` (optional): nonblank string. When omitted, Gutendocs infers title from the first top-level `# H1` heading, then from the filename (`Home` for `docs/pages/index.md`, folder name for other `index.md`, or filename stem). The effective title renders once as `<h1>` (an inferred H1 is not duplicated in the body); when `title` is set in frontmatter, start body headings at `##`.
- `order` (optional, default `0`): signed integer. Siblings sort by `order`, then stem.
- `parent` (optional): same-type stem without `.md` (include `/index` for folder index pages, such as `parent: guide/index`). Omitting `parent` in a subfolder infers the nearest ancestor `<folder>/index` and falls back to root `index` (as do root siblings under `docs/pages/`), so use `parent: null` for a top-level entry even inside a subfolder without an `index.md`. Missing parents and cycles fail validation. `parent` affects navigation only, never URLs.
- `status` (optional, default `publish`): `publish`, `draft`, `private`, `pending`, or `future` (scheduled) across `pages`, `posts`, and configured `postTypes`. Omitting `status` defaults to `publish`. Normal `gutendocs build` and `gutendocs deploy` include only `publish` entries and exclude `draft`, `pending`, `private`, `future`, and trashed entries from direct URLs, navigation, Pagefind search, `sitemap.xml`, `feed.xml` / `<folder>/feed.xml`, aliases, and unique linked assets. Local **View** shows all five non-trash statuses without building or deploying; `--include-drafts` includes all non-trash entries for local preview only. Changing status in Gutenberg updates only the `.md` file and never triggers `build` or `deploy`.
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

### Built-in documentation blocks

Directives start at column 0 with at least three colons and a registered lowercase slug, closing with the same colon count (outer nested directives need more colons). Attributes use compact `[Title]` (escape `]` as `\]`) or a space plus a single-line JSON object. Unregistered or uppercase slugs (`:::info`, `:::NOTE`) render as plain text.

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

Prefer Markdown and directives. For layout blocks with no directive, write real Gutenberg block comments with wrapper tags on their own lines around inner Markdown:

```markdown
<!-- wp:group {"layout":{"type":"constrained"}} -->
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
- Redirects and anchors: published `aliases` emit portable HTML redirect stubs after Pagefind indexing (excluded from Pagefind, `sitemap.xml`, and feeds). `gutendocs check` verifies `#heading-id` anchors for Markdown, static HTML, built-in blocks, and local blocks with `render.text` (`h2`-`h4`); dynamic PHP anchors warn in `check` and verify in `build`.

## Extending Gutendocs

### Custom blocks: blocks/<slug>/

Lightweight blocks use thin native WordPress registration (`block.json` + conventional assets + optional Markdown mapping): one lowercase slug folder per block, no PHP, no symlinks, no build step.

Working titled block with editable children and styling (`blocks/hint/block.json`, `blocks/hint/editor.js`, `blocks/hint/style.css`; no `$schema` or explicit asset fields needed):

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
    "version": 1,
    "directive": "hint",
    "render": {
      "tag": "aside",
      "text": { "tag": "strong", "attribute": "title" }
    }
  }
}
```

```js
(() => {
  const { createElement: h } = wp.element;
  const { InnerBlocks, RichText, useBlockProps } = wp.blockEditor;
  wp.blocks.registerBlockType('demo/hint', {
    edit: ({ attributes, setAttributes }) =>
      h('aside', useBlockProps(),
        h(RichText, {
          tagName: 'strong',
          allowedFormats: [],
          placeholder: 'Hint title',
          value: attributes.title || '',
          onChange: (title) => setAttributes({ title }),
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

Markdown usage (`[Title]` shorthand maps directly to `attributes.title`; `aliasAttribute` maps `aliases` slugs to an attribute):

```markdown
:::hint[Keep media nearby]
Store images next to the page and link them with relative paths.
:::
```

- `save()` and static rendering: mapped blocks MUST return `h(InnerBlocks.Content)` in `save()` with no wrapper HTML or `useBlockProps.save()`. `gutendocs.render` builds the static wrapper (`<tag class="wp-block-<namespace>-<name> [className]"><text.tag>...</text.tag>...</tag>`, where `render.text` is `{ "tag": "...", "attribute": "..." }` and emits an unclassed `<tag>` before inner content, and `render.className` appends extra classes alongside `wp-block-<namespace>-<name>`). Raw wrapper HTML in `save()` triggers a build warning and causes Gutenberg block recovery after Markdown edits.
- Editor globals and conventional assets: without `.asset.php`, Gutendocs auto-enqueues `wp.blocks`, `wp.element`, `wp.blockEditor`, `wp.components`, and `wp.i18n`. Omitting `editorScript` requires `editor.js`; omitting `style` or `viewScript` auto-loads `style.css` or `view.js` whenever present. Explicit `file:./...` overrides replace auto-discovery; `"style": []` or `"viewScript": []` opts out (`"editorScript": []` is rejected):

```json
{
  "apiVersion": 3,
  "name": "demo/hint",
  "title": "Hint",
  "category": "text",
  "editorScript": "file:./js/edit.js",
  "style": ["file:./css/base.css", "file:./css/hint.css"],
  "viewScript": [],
  "gutendocs": {
    "version": 1,
    "directive": "hint",
    "render": { "tag": "aside" }
  }
}
```

- Rules: `apiVersion: 3`, unique `namespace/name` (not `core/*` or `core-embed/*`, unique `<ns>-<name>` handle), nonblank `title` and `category`, no `"source"` attributes on mapped blocks. Put mapping keys inside `"gutendocs"` (or legacy sibling `gutendocs.json`, never both): `version: 1`, unique lowercase slug `directive` (hyphens allowed), optional `aliases`, `aliasAttribute`, `required`, and `render` (`tag` in `div`/`aside`/`section`/`article`/`blockquote`, `className`, `text` as `{ "tag": "<strong|span|em|small|p|h2-h6>", "attribute": "<attr>" }`, `data` without `gd`/`gutendocs`/`wp`/`pagefind` prefixes; `"render": {}` silences the default warning). Root `render`, `script`, `editorStyle`, `viewStyle`, `viewScriptModule`, and non-array `variations` are rejected. Put PHP in `plugins/`, never `blocks/`.
- Markup-only blocks: omit `"gutendocs"` and any sibling `gutendocs.json` when you do not need a Markdown directive. Return wrapper markup via `useBlockProps.save()` in `save()` and author the block in Markdown using Gutenberg block comments.
- Verify a custom block: (1) run `gutendocs check`; (2) run `gutendocs build` and confirm zero warnings plus one rendered block instance and block CSS (inlined `<style>` or `dist/assets/`) in `dist/`; (3) in Gutenberg, insert the block, save, edit the Markdown on disk, and reopen without block recovery.

### Themes: themes/<slug>/

User themes (`themes/<slug>/` or stock WordPress core themes) may contain PHP; only the bundled `gutendocs` theme and `blocks/` are PHP-free. Block, stock, classic PHP, hybrid, and child themes (`Template:` pointing to a sibling or stock parent) are supported. Pin `"wordpress"` or commit the theme under `themes/<slug>/` for reproducibility.

- Site Editor persistence: block themes use native templates, template parts, and navigation. Committed Site Editor saves in `gutendocs edit` persist automatically into project theme files under `themes/<slug>/` (copying the bundled theme into the project on first customization) with portable navigation markup and normalized local URLs.
- Export slots and containers: optional `data-gutendocs` slots are `toc` and `search`. Heading IDs and ToC inspect `.gd-prose`, `.wp-block-post-content`, `.entry-content`, `<article>`, or `<main>`. Pagefind scopes indexing to `data-pagefind-body`, `article.gd-article`, a non-nested `<article>`, or `<main>`, ignoring outer `<header>`, `<nav>`, `<aside>`, and `<footer>`. Unmodified stock `single.html` templates may emit author/category/comment links that fail static validation; override `single.html` in a child theme or project copy.

### WordPress plugins: plugins/<slug>/

Place each plugin in `plugins/<slug>/` with one top-level PHP file declaring `Plugin Name:` within the first `8192` bytes (`Requires Plugins:` sets activation order). Editor plugins run in `gutendocs edit` without leaking into `dist/`; build-time plugins (shortcodes, dynamic blocks, content/block filters, local CSS/JS) render into static HTML. Plugins can read frontmatter-backed custom and registered post meta, and updates saved on a post write back to Markdown frontmatter automatically. Static output has no PHP runtime or database: links, forms, or assets pointing to `/wp-admin/`, `admin-ajax.php`, `/wp-json/`, `?rest_route=`, `wp-login.php`, `xmlrpc.php`, `wp-comments-post.php`, or external `<form action="https://...">` fail build validation. Commit repository files as source of truth; database-only plugin state (`wp_options`, widgets) stays local to `.gutendocs/`.

### Deploy targets

Deploy to a local folder path directly without `gutendocs.json` (any argument equal to `.`, `..`, `~`, absolute, starting with `./`, `../`, `~/`, or containing `/` or `\`). Deployment performs a full fresh replacement of the dedicated destination directory by default; pass `--no-delete` to overwrite matching files while retaining destination-only files (such as `.htaccess`) with a stale-files warning:

```sh
gutendocs deploy ../site
```

Or configure named targets under `deploy` in `gutendocs.json`:

- `folder`: `{ "plugin": "folder", "options": { "path": "../site", "exclude": [...] } }` (`path` outside project root and `paths.output`).
- `rsync`: `{ "plugin": "rsync", "options": { "host": "docs.example.com", "path": "/var/www/docs", "user": "deploy", "port": 22, "exclude": [...] } }` (`path` starts with `/` or `~/`, no spaces or `..`; requires `rsync` and SSH).
- `command`: spawns an external publisher once (`shell: false`, cwd set to verified build output):

```json
{
  "deploy": {
    "publish": {
      "plugin": "command",
      "options": { "command": "my-publisher", "args": ["--site", "docs"] }
    }
  }
}
```

- Resolution: plain `gutendocs deploy` uses `default` if present, or infers a sole `folder` or `rsync` target; multiple targets without `default` require an explicit target name. `command` targets never run implicitly, always require `gutendocs deploy <name>`, reject `--no-delete`, and never run during `edit`, `check`, `build`, or `preview`.
- Removal limit: default full-copy replacement removes previously published pages and their unique assets only from the managed dedicated destination (leaving siblings outside it untouched). It cannot remove copies from `--no-delete` targets, external `command` targets unless the external publisher replaces the destination, browser or CDN caches, or independently hosted or third-party copies.
- Security: never put deletion options or plaintext credentials in `gutendocs.json`; pass `--no-delete` on the CLI when destination-only files must be retained, and supply credentials via SSH agent, key files, or environment variables.
- Retired options: `--delete`, built-in `sftp`, custom `deploy-plugins/` adapters, and host-specific redirect generation (`htaccess`, `_redirects`) are removed. Remove `--delete` (full replacement is now the default, or pass `--no-delete` on `folder`/`rsync` targets), migrate SFTP to `rsync` or a named `command` target, migrate custom adapters to a named `command` target, and manage Apache `.htaccess` or `_redirects` separately on your host (portable HTML redirects via `aliases` remain built in).

## Pitfalls

- Do not invent CLI flags, config keys, frontmatter keys, directive slugs, block names, or undocumented product claims; verify from project files or omit.
- Do not treat a passing `gutendocs check` as factual verification of page prose; it checks structure, links, anchors, assets, and round-trip integrity only.
- Do not edit unrelated files to fix pre-existing check or build errors during a scoped task; report the file, line, and error instead.
- Do not edit or delete a Markdown file while a writer has unsaved edits in `gutendocs edit`, or leave partial or broken YAML on disk.
- Do not silently rewrite unrelated files after a page rename or move unless asked; `aliases` preserves published URLs only, not relative `.md` links or `parent` keys.
- Do not run a live `gutendocs deploy` when asked to prepare, check, or verify a release; stop at `--dry-run`.
- Do not write database IDs, inherited `gutendocs.json` defaults, loopback/session/absolute URLs, external runtime assets, `core/block`, `core/navigation` with `ref`, or MDX/JSX into Markdown.
- Do not create `llms.txt`, `llms-full.txt`, or `.md` output twins in the build output; static HTML is the only output.
- Do not edit or commit `dist/` (or `paths.output`) or `.gutendocs/`.
- Do not weaken global npm `allow-git`/`allow-scripts`, use `sudo`, or relax PowerShell execution policy.

## Done when

- Only the requested files changed, with untouched Markdown, Gutenberg markup, and unrelated YAML preserved.
- `gutendocs check` passes with zero errors introduced by your edits (and `gutendocs build` passes when rendered HTML, dynamic anchors, search, or assets are affected).
- Any release check stopped at `gutendocs deploy [target|path] --dry-run --skip-build` unless live publishing was expressly requested.
