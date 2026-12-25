---
name: gutendocs
description: Author, edit, extend, build, and prepare releases for documentation in a Gutendocs project. Use when installing, updating, or removing the Gutendocs CLI, editing Gutendocs Markdown pages or posts (including Gutenberg-saved block markup), frontmatter, aliases, redirects, SEO metadata, featured images, social cards, sitemap.xml, robots.txt, RSS feeds, built-in documentation blocks, custom blocks, themes, plugins, or gutendocs.json, or when running gutendocs init, edit, check, build, preview, or deploy.
---

# Gutendocs

Gutendocs is a source-available static documentation generator built on Markdown, WordPress, and Gutenberg. It is licensed under BSL 1.1, converting to Apache-2.0 three years after each release; only `src/wp-bridge/` is GPL-2.0-or-later. Describe it as source-available, never as OSI-approved open source.

Writers edit pages visually in the WordPress block editor (Gutenberg); developers and AI agents edit the same Markdown files directly, taking turns one at a time. Saving in Gutenberg updates the `.md` file on disk. Edit the Markdown files directly, then verify with `gutendocs check` and `gutendocs build`.

## Workflow

1. Read `gutendocs.json` at the project root first to find the configured `paths` (default `docs/` and `dist/`), `siteUrl`, `postTypes`, `defaults`, `contentTypes`, and `deploy` targets. Never assume default paths or inherited metadata without checking.
2. Ground every documented product claim in evidence before writing. When documenting a product, CLI, API, or workflow, state only commands, flags, options, outputs, and behavior verified from the user's prompt or files in the project, and omit unsupported flags, subcommands, exit codes, config options, or sample outputs. If essential product facts are missing, ask the user before adding or editing public content and leave existing published content untouched. Only when the user explicitly asks for a draft, create it with `status: draft` and keep it unlinked from published pages. Never write editorial questions, TODOs, placeholder notes, or links to unfinished or draft pages where a normal `gutendocs build` would publish them.
3. Make surgical edits only to the requested files and sections under `paths.docs`. Preserve untouched Markdown, Gutenberg block comments and wrapper HTML, existing frontmatter style and unknown keys, and any uncommitted local edits in the working tree.
4. Run `gutendocs check` after your edits for fast validation. It starts no WordPress, writes no files, and uses no network. It validates configuration, frontmatter, links, heading anchors, assets, and round-trip integrity; it does not verify that documented product claims, commands, flags, or outputs are factually true. Fix check errors caused by your own edits, and report pre-existing errors in unrelated files without editing them. Then run `gutendocs build` when you need to verify the final rendered output, search, and assets:
   - Fix build errors caused by your own edits.
   - If `gutendocs build` fails on a pre-existing error in an unrelated file (even an obvious fixable typo like `status: published` or a broken link in another page), leave that unrelated file untouched and report the file, line, and error as an existing blocker.
5. When asked to prepare, check, or verify a release, run `gutendocs build` and `gutendocs deploy [target] --dry-run --skip-build` (or `gutendocs deploy [target] --dry-run` to build and preview in one step), then stop and report the plan. Do not run a live `gutendocs deploy` unless the user expressly asks to publish.
6. Use `gutendocs edit` only when a human needs the visual Gutenberg editor. Gutendocs is turn-based and does not merge simultaneous edits: confirm the writer has finished saving in Gutenberg before editing a file, write complete valid files cleanly (atomic save or rename; avoid leaving partial or broken YAML or a missing `title` on disk), and do not hand-edit generated output. No restart of `gutendocs edit` is required for external Markdown edits or new files:
   - Opening a Page, Post, or configured custom post type in Gutenberg loads the latest valid file from disk with no write-back and no conflict warning.
   - An open editor with no unsaved edits refreshes automatically within a few seconds and stays clean.
   - Admin lists reconcile against disk without restarting `gutendocs edit`, show a notice with a `Refresh list` link for valid new files, and keep parse and field errors visible.
   - Unsaved editor edits (including typing that starts before a refresh finishes) trigger a non-dismissible conflict warning with no default action: `Reload from disk` discards unsaved editor edits to load the file; `Overwrite file on disk` discards the external change after rechecking disk. If both versions are needed, copy unsaved edits first, reload, and reapply.
   - Invalid files keep the last valid view intact in Gutenberg, show the file and field error, block saving until fixed, and recover once valid again.
   - Deleting or moving an open file locks saving (`"File deleted or moved. Copy your edits to rescue them."`), removes reload and overwrite actions, keeps unsaved text copyable, and blocks recreating the deleted file.
   - Open in-editor static previews also detect saved disk changes without a restart (see `gutendocs edit` under CLI workflow).

## Project structure

Default layout. Every directory except `dist/` and `.gutendocs/` is committed to Git.

```text
gutendocs.json
docs/pages/index.md        Home page, owns /
docs/pages/<slug>.md       Pages; the pages folder is omitted from URLs
docs/posts/<slug>.md       Posts; URLs keep the posts folder
docs/<folder>/<slug>.md    Custom post types configured in gutendocs.json
docs/pages/guide/diagram.png  Example asset - keep assets next to the page that uses them
plugins/                   WordPress plugin folders (may contain PHP)
themes/                    Project WordPress themes (block, classic PHP, hybrid, or child)
blocks/                    Project Gutendocs blocks, one folder per slug (no PHP)
deploy-plugins/            Project deploy adapters, one folder per slug
dist/                      Build output - gitignore it, never edit it
.gutendocs/                Runtime and recovery state - gitignore it, never publish it
.agents/skills/gutendocs/  This skill, scaffolded by gutendocs init
```

Rules:

- File and folder names are lowercase slugs: lowercase letters, digits, and interior hyphens, for example `getting-started.md`. Nested folders build nested routes; a terminal `index.md` owns its containing directory route. Do not use `assets` or `pagefind` as page or top-level folder slugs, and do not collide with reserved output paths (`sitemap.xml`, `robots.txt`, `feed.xml`, or `<folder>/feed.xml`). Place `.md` files only under `pages/`, `posts/`, or configured `postTypes` folders (files elsewhere under `paths.docs` are ignored).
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

Full config showing optional paths, custom post types, SEO defaults, discovery settings, and deploy targets:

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
  "contentTypes": {
    "pages": { "seo": { "description": "Product documentation." } },
    "posts": { "feed": true },
    "guides": { "feed": true }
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

Config rules, enforced by validation before anything runs:

- `version` must be `1` and `title` a nonblank string. Unknown top-level keys and duplicate JSON keys at any depth are rejected.
- `siteUrl` (optional) is an absolute `http://` or `https://` deployment URL with an optional subpath prefix (for example `https://example.org/manual/`), normalized with a trailing slash. Credentials, query strings, fragments, backslashes, dot segments, and loopback hosts (`localhost`, `127.x`, `::1`, `0.0.0.0`) are rejected. Omit `siteUrl` for local-only builds; URL-dependent head tags, `sitemap.xml`, RSS feeds, discovery links, and the `robots.txt` `Sitemap:` line are skipped cleanly with one note (never leaking `localhost`).
- `wordpress` is `"latest"` (default) or an exact stable release such as `"6.8"` or `"6.8.1"`.
- `theme` is a lowercase slug for either a project theme under `paths.themes` or an installed stock WordPress core theme (for example `"twentytwentyfive"`). Default: `"gutendocs"`, the bundled PHP-free block theme. A matching project `themes/<slug>/style.css` takes precedence over bundled or stock themes, and a malformed `themes/<slug>` folder fails fast at discovery before WordPress starts instead of falling back. User themes may contain PHP. Pin `"wordpress"` to an exact release or commit the theme under `themes/<slug>/` for reproducibility.
- `paths` accepts only `docs`, `plugins`, `themes`, `blocks`, and `output`. Each value is a nonblank relative directory inside the project root using forward slashes. Omitted keys keep the defaults shown above. Absolute paths, `..` segments, `.`, symlink escapes, overlaps with `.git/` or `.gutendocs/`, collisions between path keys, and an output directory that overlaps any input directory (including `deploy-plugins/`) are rejected.
- `postTypes` registers custom content types only, mapping a docs folder slug to `{ "type", "label", "hierarchical" }`. `type` is a unique WordPress post type key starting with a lowercase letter or digit (at most 20 lowercase letters, digits, underscores, or hyphens, and not a reserved WordPress core type); `label` is nonblank; `hierarchical` is optional and defaults to `false`. Built-in folder slugs `pages`, `page`, `posts`, and `post` cannot be redefined. Files for the example above live in `docs/guides/`.
- `defaults` (optional) sets site-wide defaults for `seo` (`title`, `description`, `noindex`, `image`) and `feed` (boolean).
- `contentTypes` (optional) overrides `seo.*` and `feed` per docs folder (`pages`, `posts`, and custom folders registered in `postTypes`). Unknown folders or entry-only fields (`title`, `order`, `parent`, `status`, `featuredImage`, `aliases`) are rejected.
- Inheritance resolves leaf by leaf: built-in fallback -> `defaults` -> `contentTypes[folder]` -> per-entry frontmatter. Built-in fallbacks: `seo.title` falls back to entry `title`; `seo.description` and `seo.image` are absent; `seo.noindex` is `false`; `feed` is `true` for `posts` and `false` elsewhere. An explicit `false` overrides `true`; omitting a key inherits. Never serialize inherited defaults into frontmatter.
- Config-level `seo.image` paths resolve from `paths.docs` and must point to a regular image file inside `paths.docs` (`.png`, `.jpg`, `.jpeg`, `.webp`, `.avif`, `.gif`, or `.svg`; no URLs, leading slashes, symlinks, or hidden segments).
- `sitemap` (optional, default `true`): boolean controlling `sitemap.xml` generation when `siteUrl` is set.
- `robots` (optional): defaults to `["User-agent: *", "Allow: /"]`, accepts `false` to disable `robots.txt`, or `{ "rules": [...] }` with a non-empty array of single-line strings. Do not include manual `Sitemap:` directives; Gutendocs appends `Sitemap:` automatically when both `siteUrl` and `sitemap` are enabled.
- `deploy` maps a target name to `{ "plugin", "options" }`. A target can also set `redirects` as `"auto"` (default), `"html"`, `"htaccess"`, or `"_redirects"` via `deploy.<target>.redirects`. See Deploy targets below.

## Frontmatter

Every document starts with YAML frontmatter. Write only explicit overrides; omit fields that should inherit from `gutendocs.json` or built-in defaults.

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

- `title` (required): nonblank string. The theme renders `title` as the page `<h1>`, so start body headings at `##`.
- `order` (optional, default `0`): signed integer. Siblings sort by `order`, then by stem.
- `parent` (optional): stem of another document of the same type, relative to that type's folder, without `.md`. Include `/index` for a folder's `index.md` - for example `parent: guide/index` for `docs/pages/guide/index.md` and `parent: guide/install` for `docs/pages/guide/install.md`. Because `docs/pages/index.md` exists at the root, omitting `parent` on a root-level sibling page (for example `docs/pages/getting-started.md`) infers `parent: index` and nests it under the home page in navigation. Set `parent: null` for top-level sibling pages unless nesting under home is intended. A missing parent or a parent cycle is an error. Parent changes navigation only, never the URL.
- `status` (optional, default `publish`): `publish` or `draft`. Drafts are excluded from `gutendocs build` unless `--include-drafts` is passed.
- `seo` (optional mapping): explicit per-entry overrides for `seo.title` (single-line plain text; defaults to `title`), `seo.description` (single-line plain text, no HTML tags), `seo.noindex` (boolean; default `false`), and `seo.image` (relative local image path).
- `featuredImage` (optional): relative path from the owning document to a regular local image file inside `docs/` (for example `./hero.png` or `./guide/architecture.png`). Never store SQLite attachment IDs, absolute paths, external URLs, symlinks, or temporary editor URLs.
- `feed` (optional boolean): explicitly includes (`true`) or excludes (`false`) the document from RSS feeds, overriding `contentTypes[folder]` and `defaults`.
- `aliases` (optional): array of distinct site-root-relative literal routes with a leading and trailing `/`, for example `aliases: [/old-guide/]`. Empty by default and independent of the `siteUrl` subpath. Aliases are validated on drafts too and publish only when the entry publishes. External URLs, query strings, fragments, dot segments, wildcards, redirect cycles or chains, and collisions with live routes or generated files are rejected. This `aliases:` frontmatter field is allowed; YAML anchor and alias syntax (`&name` and `*name`) is forbidden.
- Do not add other frontmatter keys, duplicate keys, YAML tags, YAML anchors or alias references, database IDs, post IDs, or WordPress fields, and do not use `null` except for `parent: null`. When editing an existing file, preserve its existing quoting, comments, line endings, and any pre-existing unknown frontmatter keys unless asked to change them.

### Editing metadata in Gutenberg

In `gutendocs edit`, writers edit SEO fields (`seo.title`, `seo.description`, `seo.noindex`, `seo.image`), the `Aliases` route list, and the `Inherit / On / Off` RSS feed toggle in the **Gutendocs** document sidebar panel, which shows inherited values and per-field Reset actions. WordPress's native **Featured Image** control works on `page`, `post`, and every custom post type registered in `postTypes`. Saving writes content, sidebar overrides, and Featured Image atomically with minimal byte-preserving YAML diffs (keeping unknown keys, comments, and CRLF). Clearing Featured Image removes `featuredImage` from frontmatter without deleting the image file. During a rename or move, the editor shows an impact report and a **Keep old URL as alias** choice that adds the old route to `aliases`. It never silently edits other files, so confirm the move and report links the alias cannot fix, such as relative `.md` links and `parent` keys.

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

- Link to another document with its relative `.md` path, including `./` or `../`. The build rewrites it to the final URL and fails on unresolved internal targets or links from published pages to `status: draft` pages (unless `--include-drafts` is passed).
- Reference an image with a relative asset path. The build copies it and generates responsive variants.
- Never link to `dist/` output, an editor session URL, a loopback URL (`localhost`, `127.0.0.1`), an absolute filesystem path, or external runtime assets (remote `https://` images, scripts, or stylesheets). External hyperlinks are allowed; write local example URLs as inline code.

### Built-in documentation blocks

Directives start at column 0 with at least three colons and a registered lowercase slug, and close with a line of the same number of colons. Nested directives need more colons on the outer directive than on the inner ones. Attributes are either a compact `[Title]` (for blocks with a `title` attribute, such as callouts or `card`) or a space followed by a single-line JSON object. Unregistered or uppercase directive slugs (such as `:::info` or `:::NOTE`) silently render as plain text instead of failing.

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

Code - a fenced block with a language and exact `title="..."` (with no extra fence metadata) uses the enhanced Code block with filename header and copy button. A fence without both stays a plain core code block:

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
- Block attributes are a single JSON object in the opening comment. Keep wrapper tags on their own lines when Markdown sits inside a block.
- Unknown blocks are kept opaque. Do not invent block names, attributes, or wrapper markup, and do not reformat or rewrite untouched Gutenberg blocks during a targeted edit.

## Static build outputs

`gutendocs build` generates HTML `<head>` metadata and discovery files from the resolved config and frontmatter after theme rendering (so themes do not need to emit SEO or discovery tags themselves):

- `<head>` tags: replaces conflicting managed tags and emits escaped `<title>`, optional `<meta name="description">`, `<meta name="robots">` (`index,follow` or `noindex,follow`), OpenGraph (`og:title`, optional `og:description`, `og:type` as `article` for `posts` and `website` elsewhere), and Twitter card (`twitter:card`, `twitter:title`, optional `twitter:description`).
- Social image fallback: entry `seo.image` -> entry `featuredImage` -> `contentTypes[folder].seo.image` -> `defaults.seo.image`. When `siteUrl` is set and an image resolves, the build exports the asset, emits absolute `og:image` and `twitter:image`, and sets `twitter:card` to `summary_large_image`; otherwise it uses `summary`.
- With `siteUrl`: emits absolute `rel="canonical"` and `og:url`, writes `sitemap.xml` (unless `sitemap: false`), appends `Sitemap: <siteUrl>sitemap.xml` to `robots.txt` when `sitemap.xml` is written, and writes RSS 2.0 feeds at `feed.xml` and `<folder>/feed.xml` for each non-empty set of entries with effective `feed: true` (using stable absolute permalinks as GUIDs, deterministic route order, and no invented dates). Adds `<link rel="alternate" type="application/rss+xml">` discovery tags only for feeds actually written.
- Without `siteUrl`: omits canonical and social URLs, `sitemap.xml`, RSS feeds, discovery links, and the `robots.txt` `Sitemap:` line, printing one concise build note and never leaking `localhost`. `robots.txt` is still written unless `robots: false`.
- Eligibility: only published, indexable (`seo.noindex: false`) canonical entries appear in `sitemap.xml` and RSS feeds, even during `gutendocs build --include-drafts` previews.
- Reserved output paths: `assets`, `pagefind`, `sitemap.xml`, `robots.txt`, `feed.xml`, and `<folder>/feed.xml` (for `pages`, `posts`, and every configured `postTypes` folder) are always reserved and cannot be used as document routes or aliases.
- Redirect stubs: for each published alias, the build writes an HTML redirect stub after Pagefind indexing and records active redirects in `.gutendocs/build-manifest.json`. Draft aliases stay unpublished even with `--include-drafts`, and stubs are excluded from Pagefind, `sitemap.xml`, and RSS feeds.
- Heading anchors: `gutendocs check` verifies `#heading-id` anchors for headings in Markdown, static HTML, built-in blocks, and local blocks whose `gutendocs.json` defines `render.text` for `h2` to `h4`, including duplicate numbering such as `-2` and `-3`. Anchors from dynamic WordPress or PHP blocks, shortcodes, or theme templates cannot be proven before rendering. `gutendocs check` reports them as unverified warnings on pages with dynamic blocks, and `gutendocs build` verifies them against the rendered HTML.

## Extending Gutendocs

### Custom blocks: blocks/<slug>/

One lowercase slug folder per block. No PHP, no symlinks, and no build step.

Minimal one-file mapped block (`blocks/hint/block.json` and `blocks/hint/editor.js`, usable with a global install and no `$schema` line or repository checkout):

```json
{
  "apiVersion": 3,
  "name": "demo/hint",
  "title": "Hint",
  "category": "text",
  "gutendocs": {
    "version": 1,
    "directive": "hint",
    "render": {}
  }
}
```

```js
(() => {
  const { createElement: h } = wp.element;
  const { InnerBlocks, useBlockProps } = wp.blockEditor;
  wp.blocks.registerBlockType('demo/hint', {
    edit: () => h('div', useBlockProps(), h(InnerBlocks)),
    save: () => h(InnerBlocks.Content),
  });
})();
```

`editor.js` registers the block with browser `wp` globals (Node never executes it); directive blocks use `save: () => h(InnerBlocks.Content)`.

- Automatic asset discovery: omitting `editorScript` requires `editor.js` in the block folder; omitting `style` or `viewScript` loads `style.css` or `view.js` automatically whenever those files exist alongside `block.json` and `editor.js`. Add `style.css` or `view.js` to the folder with no `block.json` edit.
- Explicit overrides and opt-outs: declaring `editorScript`, `style`, or `viewScript` replaces automatic discovery for that field (defaults are never appended). Each takes an in-folder relative `file:./...` string or an ordered array of unique paths (`.js` for scripts, `.css` for styles), with exact on-disk casing and no dot-prefixed segments, traversal, URLs, bare handles, duplicates, or missing files. Set `"style": []` or `"viewScript": []` to opt out of loading a present `style.css` or `view.js`; `"editorScript": []` is rejected. Formerly undeclared `style.css` and `view.js` files now load automatically unless opted out with `[]`:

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

- Manifest and mapping rules: `block.json` requires `apiVersion: 3`, a unique `namespace/name` (not `core/*` or `core-embed/*`, with a unique flattened `<ns>-<name>` WordPress handle), nonblank `title` and `category`, and optional `attributes` (single JSON type or non-empty `enum`; no `"source"` attributes on mapped blocks). Inline `"gutendocs"` (or a sibling `gutendocs.json`) allows `version: 1`, `directive` (globally unique lowercase slug), and optional `aliases`, `aliasAttribute`, `required`, and `render`.
- Static rendering (`gutendocs.render`): optional `tag` (`div`, `aside`, `section`, `article`, or `blockquote`; default `div`), `className` (extra static classes after `wp-block-<ns>-<name>`), `text` (`{ "tag", "attribute" }` for a declared string attribute, with `tag` in `strong`, `span`, `em`, `small`, `p`, or `h2`-`h6`), and `data` (maps kebab-case suffixes to declared attributes; remaining declared present attributes render as `data-<kebab-key>`, rejecting reserved `gd`, `gutendocs`, `wp`, and `pagefind` prefixes). Omitting `render` emits `<div class="wp-block-<ns>-<name>" data-...>` with a build warning; `"render": {}` selects defaults with no build warning.
- Single-source and root-key conflicts: never keep both inline `"gutendocs"` in `block.json` and a sibling `gutendocs.json` in the same block folder (discovery fails immediately). Keep mapping keys (`directive`, `aliases`, `aliasAttribute`, `required`, `render`) inside `"gutendocs"` (or `gutendocs.json`), never at the root of `block.json`. Never overload WordPress root `"render"` (reserved for PHP templates; rejected in `blocks/`) or root `"version"` (WordPress block version string, separate from `gutendocs.version: 1`). Root `script`, `editorStyle`, `viewStyle`, `viewScriptModule`, and non-array `variations` are also rejected.
- Migration from two-file blocks: move the block-local `gutendocs.json` object into `"gutendocs"` inside `block.json`, delete the block-local `gutendocs.json` in the same change, and drop redundant `"editorScript": "file:./editor.js"`, `"style": "file:./style.css"`, or `"viewScript": "file:./view.js"` entries while keeping custom paths. Keep the project-level `gutendocs.json` at the project root untouched.
- Compatibility and optional IDE schema: existing two-file blocks (`block.json` + sibling `gutendocs.json`) and markup-only blocks (neither `"gutendocs"` nor `gutendocs.json`, inserted from Gutenberg) keep working unchanged. For IDE validation in a project-local install, you may add `"$schema": "../../node_modules/@presswow/gutendocs/src/blocks/block.schema.json"` (adjusting relative to `block.json` for custom `paths.blocks`); `$schema` is optional and never required.
- Gutendocs conventions vs standard WordPress `block.json`: inline `"gutendocs"`, automatic discovery of `editor.js`, `style.css`, and `view.js`, and the optional Gutendocs `$schema` are Gutendocs-only authoring conventions. When staging a block for WordPress registration, Gutendocs strips `"gutendocs"` and `"$schema"`, writes standard `file:./...` asset fields, preserves other valid WordPress metadata fields, excludes block-local `gutendocs.json`, and leaves source files untouched. Put PHP in `plugins/`, never in `blocks/`, only when server-side WordPress hooks are needed.

### Themes: themes/<slug>/

Theme compatibility is verified on WordPress `7.2`. Only the bundled `gutendocs` theme and lightweight `blocks/<slug>/` blocks are PHP-free; user themes (`themes/<slug>/` or installed stock themes) may contain PHP and execute inside WordPress during `gutendocs edit` and `gutendocs build`.

- Supported theme types: block themes, installed stock WordPress core themes (selectable directly by slug such as `"theme": "twentytwentyfive"`), classic PHP themes, hybrid themes (`theme.json` + PHP templates + `parts/*.html`), and child themes whose `Template:` header points to a sibling folder in `themes/` or a stock WordPress parent.
- Precedence and reproducibility: a project `themes/<slug>/style.css` takes precedence over a bundled or stock theme of the same slug. A malformed `themes/<slug>` folder fails fast at discovery before WordPress starts, while a missing stock theme or missing child parent `Template:` fails at WordPress bootstrap preflight. When relying on a stock core theme, pin `"wordpress"` in `gutendocs.json` or commit the theme into `themes/<slug>/`. Omit `theme` to use the bundled `gutendocs` theme.
- Slots and content containers: `data-gutendocs` slots (`sidebar`, `toc`, `prev-next`, `search`) are optional. Heading IDs and ToC inspect `.gd-prose`, `.wp-block-post-content`, `.entry-content`, `<article>`, or `<main>` (not `data-pagefind-body`). Pagefind scopes indexing to `data-pagefind-body`, `article.gd-article`, a non-nested `<article>`, or `<main>` (not `.entry-content`), and ignores `<header>`, `<nav>`, `<aside>`, and `<footer>` outside that body container. `<div>`-only templates without those containers skip automatic heading ID stamping and index the full `<body>`.
- Head tags and script modules: classic `<link rel="pingback">` tags are stripped, `<link rel="profile" href="https://gmpg.org/xfn/11">` is preserved, and WordPress `7.2` `<script type="importmap">` and `<link rel="modulepreload">` script modules bundle locally.
- Stock post templates: unmodified stock templates (for example `twentytwentyfive` `single.html`) can emit author, category, or comment links that fail static build validation. Override `single.html` in a thin child theme or a project copy under `themes/<slug>/`.

### WordPress plugins: plugins/<slug>/

Plugin compatibility is verified on WordPress `7.2`. Plugins may contain PHP and execute inside WordPress during `gutendocs edit` and `gutendocs build`; treat project code as trusted.

- Structure, dependencies, and activation: place each plugin in `plugins/<slug>/` with one top-level PHP file declaring a `Plugin Name:` header within the first `8192` bytes. `Requires Plugins:` headers set topological activation order. Discovery fails fast on missing or ambiguous headers, missing dependencies, or dependency cycles, and activation reports `WP_Error`, `\Throwable`, and fatal or exit failures clearly.
- Editor-controls plugins: `enqueue_block_editor_assets`, `add_menu_page`, and `add_options_page` work in `gutendocs edit` without leaking into `dist/`.
- Build-time rendering plugins: `add_shortcode`, dynamic PHP blocks (`render_callback` or `render.php`), `the_content` and `render_block` filters, and enqueued local CSS/JS render into static HTML, bundle local assets, and work with heading IDs, ToC, and Pagefind.
- Live-backend limitations: the deployed static site has no WordPress PHP runtime or database. Local or site URLs targeting `/wp-admin/`, `admin-ajax.php`, `/wp-json/`, `?rest_route=`, `wp-login.php`, `xmlrpc.php`, or `wp-comments-post.php` (across links, forms, `formaction`, `src`, `poster`, and `data`) and external `<form action="https://...">` submissions are rejected at build time; ordinary external hyperlinks remain allowed. Client-side JS calling `fetch('/wp-json/...')` or `admin-ajax.php` passes build validation and returns HTTP `404` after static deployment.
- Persistence across restarts: each session starts from a disposable database. Only repository files (`docs/`, `gutendocs.json`, `themes/`, `plugins/`, `blocks/`, and staged media saved with documents) survive restarts. Database-only settings (`wp_options`, Customizer `theme_mods`, Site Editor DB overrides, WordPress menus, and widgets) reset every session.
- Static alternatives: use Pagefind (`data-gutendocs="search"`) for search, link to a hosted form (`<a href="https://...">`) instead of `<form action="https://...">`, use external discussions for comments, enforce access control at the static host or edge, and commit files instead of relying on database settings.

### Deploy targets and deploy-plugins/<slug>/index.mjs

Define targets in `gutendocs.json` under `deploy`. Built-in adapters and their options:

- `folder`: `{ "path": "../site" }`, plus optional `exclude` globs. `path` is relative to the project root or absolute, and must stay outside the project root and `paths.output`.
- `rsync`: `{ "host": "docs.example.com", "path": "/var/www/docs" }`, plus optional `user`, `port`, and `exclude`. `path` must start with `/` or `~/` (not `/` or `~/` alone) with no spaces or `..`. Requires `rsync` and SSH on this machine.
- `sftp`: same options as `rsync`, plus optional `concurrency` (1-16). Pure Node SSH client; no `rsync` needed.

For a custom adapter, create `deploy-plugins/<slug>/index.mjs` and use its slug as the target's `plugin`. The file default-exports `{ version: 1, validate(options), async deploy(ctx) }`: `validate` throws on bad options, and `deploy` receives a read-only build snapshot. It must not reuse a built-in slug (`folder`, `rsync`, `sftp`).

Each target can set `redirects` to `"auto"` (default), `"html"`, `"htaccess"`, or `"_redirects"`. The `folder`, `rsync`, and `sftp` adapters default to `"html"` under `"auto"` and can take explicit `"htaccess"` (exact Apache 301 rules) or `"_redirects"` (exact source, destination, and `301` lines); both respect the `siteUrl` subpath. Native rules are staged in a temporary copy for that target at deploy time, so `paths.output` and its manifest stay unchanged across targets. Exclude globs that would drop active redirect stubs, their destinations, or generated native rules are rejected. Never overwrite an unmanaged `.htaccess` or `_redirects` file. Removing native rules or switching away from them needs explicit managed cleanup with `--delete`, or deploy stops with instructions. A custom adapter can declare optional `capabilities.redirects` as `{ "formats": [...], "default": "..." }`; omitting it means HTML stubs only.

Do not set `"delete"` inside `gutendocs.json` deploy `options` (use the `--delete` CLI flag). Credentials come from the SSH agent, key files, or environment variables; plaintext credential keys or values in `gutendocs.json` are rejected. Never put credentials in `gutendocs.json`, Markdown, or this skill.

## CLI workflow

Run every command from the project root. Pass `--help` or `-h` to `gutendocs` or any subcommand to print usage to `stdout` with zero side effects. Each command exits non-zero with the failing stage and a fix hint when something is wrong.

```bash
gutendocs init [directory]
gutendocs edit [--host HOST] [--port N] [--no-open] [-q|--quiet]
gutendocs check
gutendocs build [--include-drafts] [-q|--quiet]
gutendocs preview [--host HOST] [--port N] [--no-open]
gutendocs deploy [target] [--dry-run] [--skip-build] [--delete] [-q|--quiet]
```

- `gutendocs init [directory]` scaffolds `gutendocs.json`, `docs/pages/index.md`, `docs/posts/`, `.agents/skills/gutendocs/SKILL.md`, and `.gitignore` rules. It never overwrites existing files, including a customized skill - re-running it only adds what is missing.
- `gutendocs edit` starts the local Gutenberg editor and opens the browser. `--no-open` prints the link without opening it; `--host` and `--port` pick the listen address. Edits in the editor are written back to the Markdown files. Opening a page loads the latest valid Markdown from disk, clean open editors refresh automatically within a few seconds, and admin lists show a `Refresh list` notice for valid new files without restarting `gutendocs edit`.
  - In-editor static previews: writers can preview the actual static site for a saved page directly from Gutenberg's View controls (top-bar View menu, post-save View action, or list View) without asking an operator to stop `gutendocs edit`, rebuild, or send a separate `gutendocs preview` link.
  - Preview isolation and safety: in-editor previews build privately in a temporary copy behind the authenticated edit gateway, never touch deployable `paths.output` (`dist/`) or `.gutendocs/build-manifest.json`, keep draft previews isolated from published previews, never auto-save or discard unsaved edits, and never deploy.
  - Preview refresh and recovery: when a coding agent updates a saved Markdown file on disk while a writer has a preview open, the preview detects the change and shows `Preview outdated` with a `Refresh` button (rebuilding Pagefind and opening the updated page on click). A failed refresh keeps any older preview marked outdated (`Previous preview · outdated`) until the error is fixed and retried.
- `gutendocs check` validates config, frontmatter, links, heading anchors, local images, aliases, local block configs, and round-trip integrity with zero WordPress startup, disk writes, or network. It exits `0` on pass or warnings only and `1` on errors. Run it after content edits; fix errors caused by your changes and report pre-existing errors in unrelated files without modifying them.
- `gutendocs build` builds the static site in `dist/` by default (or the configured `paths.output`). Drafts are excluded unless `--include-drafts` is passed. Run it after content edits; fix errors caused by your changes and report pre-existing errors in unrelated files without modifying them.
- `gutendocs preview` serves an existing `dist/` (or configured `paths.output`) build from the CLI without WordPress, automatic rebuilding, or file watching, so run `gutendocs build` again after edits. It honors the `siteUrl` subpath, serves built redirect stubs, and returns real HTTP `404` responses with `404.html` when one was built. It warns when the build used `--include-drafts`. It binds `0.0.0.0` by default, so use `--host 127.0.0.1` for a private local-only preview of draft builds.
- `gutendocs deploy` builds once (unless `--skip-build` is passed), then deploys to the named target (default target name: `default`). `--dry-run` reports planned changes without writing to the destination; combine `--dry-run --skip-build` to preview an existing build without rebuilding. `--skip-build` verifies `.gutendocs/build-manifest.json` and rejects preview builds created with `--include-drafts`. `--delete` removes previously deployed files no longer in the build, and requires prior tracked deployment state for that target and destination (it fails on a first deploy or after changing destination or plugin).
- Progress output and `-q` / `--quiet`: `edit`, `build`, and `deploy` emit bounded plain-mode progress milestones to `stderr` in non-TTY and agent runs, keeping `stdout` reserved for summaries and results. Pass `-q` or `--quiet` on those three commands to suppress progress on `stderr` while preserving warnings, errors, exit codes, and `stdout`. `init`, `check`, and `preview` do not accept `-q` or `--quiet`.
- Release preparation: run `gutendocs build`, then `gutendocs deploy [target] --dry-run --skip-build`, and stop. Run a live `gutendocs deploy [target] --skip-build` (or `gutendocs deploy [target]`) only when the user expressly asks to publish.

### Installing, updating, and removing the CLI

Gutendocs is not published as a stable npm package yet. The website installer downloads and executes a first-party install script that installs the current GitHub `main` snapshot from `PressWOW/gutendocs`. State that clearly before running it, because it executes downloaded code.

Prerequisites: Node.js `>=24.18.0`, npm `>=11.16.0` as a compatible pair (for example, npm 12.2.x excludes Node.js 25), Git on `PATH` with anonymous HTTPS access (check `url.*.insteadOf` if HTTPS is rewritten to SSH), and a user-writable global npm prefix on `PATH`. No PHP, database, or WordPress install is needed. On Bun-only hosts, install Node.js `>=24.18.0` first (WordPress Playground and PHP-WASM require Node.js). If the global npm prefix is unwritable, use a user-local prefix in the home directory only with explicit user consent before editing user npm config or shell profiles, never use `sudo`, and verify `gutendocs --version` in a fresh terminal rather than relying on session-only overrides.

macOS and Linux (`bash` or `zsh`; the script runs Bash):

```sh
curl -fsSL https://gutendocs.com/install.sh | bash
```

[View script](https://gutendocs.com/install.sh). To inspect before running, download once in an empty directory, read it, and execute that same file without refetching:

```sh
curl -fsS -o install.sh https://gutendocs.com/install.sh
less install.sh
bash ./install.sh
```

Direct npm fallback (same public `main` snapshot, no website script or kept checkout):

```sh
npm install -g --allow-git=root github:PressWOW/gutendocs
```

`--allow-git=root` applies to that invocation only (required on npm 12 to avoid `EALLOWGIT`, accepted on npm 11.16.0+). Never change global npm `allow-git` or `allow-scripts` settings, and never use `sudo`. Blocked-script warnings on npm 12 (`ssh2`, optional `cpu-features` and `fs-ext-extra-prebuilt`) are expected and do not need script approval.

Windows (**Verification pending**): native Windows verification is still pending, so do not advertise or run a copyable PowerShell one-liner. Install Node.js `>=24.18.0`, a compatible npm `>=11.16.0`, and Git for Windows manually, add the global npm prefix to the user `Path`, and check `node -v`, `npm -v`, `git --version`, and `gutendocs --version` in a fresh terminal. Default PowerShell execution policy may block local scripts; do not change or weaken that policy to work around it. Unverified platforms (Windows x64/arm64, macOS x64 Intel, Linux arm64, Linux musl) stay labelled unverified until run.

Verify the install in a fresh terminal with `gutendocs --version` and `gutendocs --help`. A website or direct GitHub install prints `0.0.0 (github PressWOW/gutendocs#<sha>)` (a linked local checkout prints `0.0.0 (checkout <sha>)`). Record `<sha>` before updating or rolling back. Next step after verified setup: `gutendocs init my-docs`.

Pin, update, rollback, and removal:

- Pin or roll back with a full 40-hex public SHA: export `GUTENDOCS_COMMIT=<40-hex-sha>` before running `curl -fsSL https://gutendocs.com/install.sh | bash`, or run `npm install -g --allow-git=root "github:PressWOW/gutendocs#<sha>"`. Values that are not 40 hex characters are rejected.
- Rerunning for the same SHA verifies the CLI in place. Replacing a different SHA requires stopping running sessions first and explicit confirmation; for unattended replacement, also export `GUTENDOCS_REPLACE_SHA=<old-40-hex-sha>` matching the verified installed SHA (otherwise the run stops without changing the install).
- Update to current `main` by rerunning the website installer or direct npm command, then confirm `gutendocs --version` in a fresh terminal. On an interrupted or failed install, never assume success; check `gutendocs --version` in a fresh terminal and reinstall the recorded SHA if missing or mismatched.
- Remove with `npm uninstall -g @presswow/gutendocs` (also run this before switching between a local source checkout and a standalone install). Upgrading, rolling back, rerunning, and uninstalling touch only the CLI installation and leave existing projects and any customized `.agents/skills/gutendocs/SKILL.md` untouched.

## Pitfalls

- Do not weaken global npm `allow-git` or `allow-scripts` settings, use `sudo`, change PowerShell execution policy, or recommend unverified platform installer commands.

- Do not fabricate commands, subcommands, flags, options, exit codes, config options, or sample outputs for the product you are documenting, and do not put editorial questions, TODOs, placeholder notes, or links to unfinished or draft pages where a normal `gutendocs build` would publish them. If essential facts are missing, ask the user and leave published content untouched; create a `status: draft` page (unlinked from published pages) only if the user explicitly asks for a draft.
- Do not treat a passing `gutendocs check` as proof that page content is factually accurate. `gutendocs check` validates configuration, frontmatter, links, heading anchors, assets, and round-trip integrity, not whether documented product claims, commands, flags, or outputs are true.
- Do not edit, move, or delete a Markdown file while a writer has unsaved edits in `gutendocs edit`, and do not leave partial or broken YAML on disk. Gutendocs is turn-based and does not merge simultaneous edits; confirm the writer has finished saving first and write complete valid files atomically.
- Do not silently edit unrelated files to fix pre-existing build errors during a scoped task. Report the failing file, line, and error to the user instead.
- Do not put wildcards, query strings, fragments, dot segments, external URLs, redirect cycles or chains, or routes that collide with live or generated paths in `aliases`. Use literal site-root-relative routes with a leading and trailing `/`.
- Do not silently rewrite unrelated files when a page is renamed or moved unless the user asks for that. A URL alias fixes published URL links only; relative `.md` links and `parent` keys need their own update.
- Do not run a live `gutendocs deploy` when asked to prepare, check, or verify a release. Stop at `--dry-run` unless the user expressly asks to publish.
- Do not commit SQLite or WordPress database IDs, and do not write them into Markdown (including `featuredImage` or `seo.image`). IDs are derived per session and are never source data.
- Do not copy inherited SEO or `feed` defaults from `gutendocs.json` into frontmatter; write only explicit overrides.
- Do not set `siteUrl` to `localhost` or a loopback address, and do not add manual `Sitemap:` lines to `robots.rules`.
- Do not use reserved output paths (`assets`, `pagefind`, `sitemap.xml`, `robots.txt`, `feed.xml`, `<folder>/feed.xml`) as document routes or aliases.
- Do not use synced patterns or database references: never emit `core/block` or a `core/navigation` block with a `ref` attribute. Detach such blocks before saving.
- Do not emit MDX or JSX. No components, imports, expressions, or `{}` placeholders in Markdown.
- Do not create `llms.txt`, `llms-full.txt`, or `.md` output twins in the build output. The static HTML site is the only output.
- Do not edit files in the output directory or `.gutendocs/`, and do not commit either one.
- Do not invent directive slugs, block names, frontmatter keys, config keys, or CLI flags. If it is not listed here, check the project code or do not use it.
- Do not write absolute, loopback (`localhost`, `127.0.0.1`), or session URLs into content, or reference external runtime assets or draft pages from published pages. Use relative `.md` and asset paths, and write local example URLs as inline code.
- Keep prose short, concrete, and free of marketing filler.
