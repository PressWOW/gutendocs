---
name: gutendocs
description: Author, extend, build, and deploy documentation in a Gutendocs project. Use when editing Gutendocs Markdown pages or posts, frontmatter, built-in documentation blocks, custom blocks/themes/plugins, gutendocs.json, or running gutendocs init, edit, build, or deploy.
---

# Gutendocs

Gutendocs is a source-available static documentation generator built on Markdown, WordPress, and Gutenberg. It is licensed under BSL 1.1, converting to Apache-2.0 three years after each release; only `src/wp-bridge/` is GPL-2.0-or-later. Describe it as source-available, never as OSI-approved open source.

Markdown files in Git are the source of truth. Edit the `.md` files, then verify with `gutendocs build`.

## Workflow

1. Find `gutendocs.json` at the project root and read it before editing.
2. Add or edit Markdown under the configured docs directory (default `docs/`).
3. Run `gutendocs build` after edits and fix every error it reports, including the file and line it names.
4. Use `gutendocs edit` only when the visual Gutenberg editor is needed. Do not hand-edit generated output.

## Project structure

Default layout. Every directory except `dist/` and `.gutendocs/` is committed to Git.

```text
gutendocs.json
docs/pages/index.md        Home page, owns /
docs/pages/<slug>.md       Pages; the pages folder is omitted from URLs
docs/posts/<slug>.md       Posts; URLs keep the posts folder
docs/<folder>/<slug>.md    Custom post types configured in gutendocs.json
docs/pages/guide/diagram.png  Example asset - keep assets next to the page that uses them
plugins/                   WordPress plugin folders
themes/                    Project block themes
blocks/                    Project Gutendocs blocks, one folder per slug
deploy-plugins/            Project deploy adapters, one folder per slug
dist/                      Build output - gitignore it, never edit it
.gutendocs/                Runtime and recovery state - gitignore it, never publish it
.agents/skills/gutendocs/  This skill, scaffolded by gutendocs init
```

Rules:

- File and folder names are lowercase slugs: lowercase letters, digits, and interior hyphens, for example `getting-started.md`. Nested folders build nested routes; a terminal `index.md` owns its containing directory route.
- Keep media next to the document that uses it and reference it with a relative path. Do not use absolute paths, session URLs, or URLs copied from the editor.
- Add these lines to `.gitignore`. `gutendocs init` adds them for a new project:

```text
dist/
.gutendocs/
```

If `paths.output` is changed, gitignore that directory instead of `dist/`.

## Configuration: gutendocs.json

`gutendocs init` writes only `version` and `title`. Every other key is optional.

Minimal config:

```json
{
  "version": 1,
  "title": "Docs"
}
```

Full config showing every optional path and a custom post type:

```json
{
  "version": 1,
  "title": "Docs",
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
  "deploy": {
    "default": { "plugin": "folder", "options": { "path": "../site" } }
  }
}
```

Config rules, enforced by validation before anything runs:

- `version` must be `1` and `title` a nonblank string. Unknown top-level keys are rejected.
- `wordpress` is `"latest"` (default) or an exact stable version such as `"6.8.1"`.
- `theme` is a lowercase slug under the themes directory. Default: `"gutendocs"`, the bundled theme.
- `paths` accepts only `docs`, `plugins`, `themes`, `blocks`, and `output`. Each value is a nonblank relative directory inside the project root. Omitted keys keep the defaults shown above. Absolute paths, `..` segments, and an output directory that overlaps any input directory are rejected.
- `postTypes` maps a docs folder slug to `{ "type", "label", "hierarchical" }`. `type` is a unique WordPress post type key of at most 20 lowercase letters, digits, underscores, or hyphens; `label` is nonblank; `hierarchical` is optional and defaults to `false`. The folder names `pages` and `posts` are built in and cannot be redefined. Files for the example above live in `docs/guides/`.
- `deploy` maps a target name to `{ "plugin", "options" }`. See Deploy targets below.

## Frontmatter

Every document starts with YAML frontmatter. Only four fields exist: `title`, `order`, `parent`, and `status`.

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
---

## Prerequisites

Follow the steps below.
```

- `title` (required): nonblank string. The theme renders `title` as the page `<h1>`, so start body headings at `##`.
- `order` (optional, default `0`): signed integer. Siblings sort by `order`, then by stem.
- `parent` (optional): stem of another document of the same type, relative to that type's folder, without `.md` - for example `parent: guide/install` for `docs/pages/guide/install.md`. Use `parent: null` for a root document. If omitted, Gutendocs infers the nearest enclosing `index` document, then root. A missing parent or a parent cycle is an error. Parent changes navigation only, never the URL.
- `status` (optional, default `publish`): `publish` or `draft`. Drafts are excluded from `gutendocs build` unless `--include-drafts` is passed.
- Do not add other frontmatter keys, YAML tags, anchors, or aliases. Do not add database IDs, post IDs, or any WordPress field.

## Authoring Markdown

Write plain CommonMark plus pipe tables. Headings, paragraphs, lists, quotes, links, images, separators, and fenced code need no block comments.

Links and assets, always relative to the current file:

```markdown
See the [Install guide](./install.md) and the [home page](../index.md).

![Architecture diagram](./architecture.png)

| Option | Default |
| --- | --- |
| status | publish |
| order | 0 |
```

- Link to another document with its relative `.md` path, including `./` or `../`. The build rewrites it to the final URL and fails on unresolved internal targets.
- Reference an image with a relative asset path. The build copies it and generates responsive variants.
- Never link to `dist/` output, an editor session URL, or an absolute filesystem path.

### Built-in documentation blocks

Directives start a line with at least three colons and a registered slug, and close with a line of the same number of colons. Nested directives need more colons on the outer directive than on the inner ones. Attributes are either a compact `[Title]` or a space followed by a JSON object.

Callouts - `note`, `tip`, `warning`, and `danger` all map to the Callout block; the slug sets its tone:

```markdown
:::note[Requirements]
Install **Node.js** first.
:::

:::warning
Back up your site before upgrading.
:::
```

Escape a closing bracket inside a compact title as `\]`, for example `:::note[Setup\] guide]`.

Tabs - `tabs` contains only `tab` children. Each `tab` requires `label`; `key` is optional and syncs tab selection across tab groups:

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

Code - a fenced block with a language and `title="..."` uses the enhanced Code block with filename header and copy button. A fence without `title="..."` stays a plain core code block:

````markdown
```js title="src/app.js"
console.log("Hello");
```
````

Steps - `steps` wraps a single ordered list:

```markdown
:::steps
1. **Install** the package.
2. Run `gutendocs build`.
:::
```

Cards - `cards` contains only `card` children. Each `card` requires `title`; `href` is optional and uses the same relative `.md` rules as links:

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

Since - `since` requires `version` and renders a version badge:

```markdown
:::since {"version": "1.2.0"}
Available in current releases.
:::
```

For an inline badge inside a paragraph, wrap the paragraph in Gutenberg comments so the badge stays inline:

```markdown
<!-- wp:paragraph -->
<p>Available since <!-- wp:gutendocs/since {"version":"1.2.0"} /--></p>
<!-- /wp:paragraph -->
```

Exact block names if you need the Gutenberg form: `gutendocs/callout`, `gutendocs/tabs`, `gutendocs/tab`, `gutendocs/code`, `gutendocs/steps`, `gutendocs/cards`, `gutendocs/card`, `gutendocs/since`.

### Gutenberg comment fallback

Prefer Markdown and directives. When a layout block has no directive, write real Gutenberg block comments and put Markdown inside its wrapper. Keep the wrapper HTML exactly as the editor produces it:

```markdown
<!-- wp:group {"layout":{"type":"constrained"}} -->
<div class="wp-block-group">

## Try it

Run `gutendocs build`.

</div>
<!-- /wp:group -->
```

- Balance every opening comment with its closing comment, or use the self-closing form ending in `/-->`.
- Block attributes are a single JSON object in the opening comment.
- Unknown blocks are kept opaque. Do not invent block names, attributes, or wrapper markup.

## Extending Gutendocs

### Custom blocks: blocks/<slug>/

One folder per block. No PHP and no build step.

- `block.json` with `apiVersion: 3`, a unique `namespace/name`, `title`, `category`, attribute schemas, and `"editorScript": "file:./editor.js"`. Optional `style.css` and `view.js` are declared as `"style": "file:./style.css"` and `"viewScript": "file:./view.js"`.
- `editor.js` registers the block with the browser `wp` globals.
- `gutendocs.json` with `{ "version": 1, "directive": "<slug>" }` adds a Markdown directive for the block. Omit it for a markup-only block.
- Put server-side PHP in `plugins/`, never in `blocks/`.

### Themes: themes/<slug>/

A theme is a WordPress block theme folder (`style.css`, `theme.json`, `templates/`, `parts/`). Select it with the `theme` slug in `gutendocs.json`. Omit `theme` to use the bundled `gutendocs` theme.

### WordPress plugins: plugins/

One WordPress plugin folder per plugin, with a standard WordPress plugin header. Plugins are staged and activated in the editor and build sessions. Treat project code as trusted.

### Deploy targets and deploy-plugins/<slug>/index.mjs

Define targets in `gutendocs.json` under `deploy`. Built-in adapters and their options:

- `folder`: `{ "path": "../site" }`, plus optional `exclude` globs. `path` is relative to the project root or absolute, and must stay outside the project root and `paths.output`.
- `rsync`: `{ "host": "hetzner", "path": "~/public_html/example.com" }`, plus optional `user`, `port`, and `exclude`. Requires `rsync` and SSH on this machine.
- `sftp`: same options as `rsync`, plus optional `concurrency` (1-16). Pure Node SSH client; no `rsync` needed.

For a custom adapter, create `deploy-plugins/<slug>/index.mjs` and use its slug as the target's `plugin`. The file default-exports `{ version: 1, validate(options), async deploy(ctx) }`: `validate` throws on bad options, and `deploy` receives a read-only build snapshot. It must not reuse a built-in slug (`folder`, `rsync`, `sftp`).

Credentials come from the SSH agent, key files, or environment variables. Never put credentials in `gutendocs.json`, Markdown, or this skill.

## CLI workflow

Run every command from the project root. Each command exits non-zero with the failing stage and a fix hint when something is wrong.

```bash
gutendocs init [directory]
gutendocs edit [--host HOST] [--port N] [--no-open]
gutendocs build [--include-drafts]
gutendocs deploy [target] [--dry-run] [--skip-build] [--delete]
```

- `gutendocs init [directory]` scaffolds `gutendocs.json`, `docs/pages/index.md`, `docs/posts/`, `.agents/skills/gutendocs/SKILL.md`, and `.gitignore` rules. It never overwrites existing files, including a customized skill - re-running it only adds what is missing.
- `gutendocs edit` starts the local Gutenberg editor and opens the browser. `--no-open` prints the link without opening it; `--host` and `--port` pick the listen address. Edits in the editor are written back to the Markdown files.
- `gutendocs build` builds the static site into `paths.output` (default `dist/`). Drafts are excluded unless `--include-drafts` is passed. Run it after every content edit and fix all errors before continuing.
- `gutendocs deploy` builds once, then deploys to the named target (default target name: `default`). `--dry-run` reports changes without writing to the destination; `--skip-build` deploys the existing output and verifies its manifest; `--delete` also removes previously deployed files that are no longer in the build.
- Typical release: `gutendocs build`, then `gutendocs deploy --dry-run`, then `gutendocs deploy`.

## Pitfalls

- Do not commit SQLite or WordPress database IDs, and do not write them into Markdown. IDs are derived per session and are never source data.
- Do not use synced patterns or database references: never emit `core/block` or a `core/navigation` block with a `ref` attribute. Detach such blocks before saving.
- Do not emit MDX or JSX. No components, imports, expressions, or `{}` placeholders in Markdown.
- Do not create `llms.txt`, `llms-full.txt`, or `.md` output twins in the build output. The static HTML site is the only output.
- Do not edit files in the output directory or `.gutendocs/`, and do not commit either one.
- Do not invent directive slugs, block names, frontmatter keys, config keys, or CLI flags. If it is not listed here, check the project code or do not use it.
- Do not write absolute or session URLs into content. Use relative `.md` and asset paths.
- Keep prose short, concrete, and free of marketing filler.
