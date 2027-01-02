---
name: gutendocs
description: Use when running gutendocs commands, editing docs pages, posts, or patterns, frontmatter, directives, raw HTML or Gutenberg block markup (including synced patterns and navigation blocks), gutendocs.json, permalinks, title patterns, custom blocks, themes, or plugins. Operates the Gutendocs CLI, edits Gutendocs Markdown safely, configures projects, and creates custom blocks or themes (with or without the CLI). Not for generic WordPress sites or other static site generators.
---

# Gutendocs

## Before you start

1. Check for `gutendocs.json` at the project root (optional). When present, read `paths`, `theme`, `postTypes`, and `siteUrl` before assuming defaults (`docs/`, `dist/`, `plugins/`, `themes/`, `blocks/`, theme `gutendocs`).
2. When the `gutendocs` CLI is available, run `gutendocs --help` or `gutendocs <command> --help` for exact flags instead of guessing.

## Operate the CLI

- Workflow: `init` creates a starter project; `edit` (WordPress admin **Pages** list, `/wp-admin/edit.php?post_type=page`) and `preview` (local site frontend `/`) share one local WordPress session with no build needed; `check` validates offline; `build` runs `check` once and exports static HTML (`--output <folder>` > `paths.output` > `dist/`); `serve` serves already-built static output over local HTTP (`--output <folder>` > `paths.output` > `dist/`, `--host`, `--port`, `--no-open`); `scaffold` creates starter blocks and themes; `skill install --global` installs this skill for the user.
- Pass `--no-open` with `edit`, `preview`, and `serve` in headless shells and open or report the printed `Local:` address (or `Network:` when bound to a non-loopback `--host`).
- `gutendocs serve` is read-only, does not auto-build or start WordPress, fails if the output folder is missing or empty, and runs alongside an active `edit` or `preview` session without lock conflicts. Run `gutendocs build` first when verifying changes, and use `gutendocs serve` instead of opening built HTML via `file://`. Passing `--output <folder>` works inside or outside a project without changing `gutendocs.json`.
- `gutendocs build` is safe to run while `gutendocs edit` is open: it reads saved files from disk without touching unsaved editor edits. Saving in Gutenberg updates only the `.md` file on disk, never `dist/`.
- Normal `gutendocs build` exports published entries only. Never publish output built with `--include-drafts`.
- Stop after `gutendocs build` and report the output folder; upload built files externally only when expressly asked.

## Edit content safely

- Naming and URLs: Use lowercase ASCII slugs (`[a-z0-9]` with single interior hyphens) for new Markdown files and folders under content directories; existing uppercase ASCII letters (including mixed-case `index.md` and `.md` extensions) are valid on disk and should stay in place when editing (Gutenberg saves update the same file without duplicating it). Final URLs and built `dist/` paths are always lowercase, including normalized `permalink` patterns and `aliases`. Case-only file/folder collisions and case-insensitive reserved paths (such as `assets/` or `pagefind/`) fail validation. Keep exact casing for `gutendocs.json` keys, `postTypes` folder keys, theme and block slugs, directive names, frontmatter keys, and `staticFiles` (such as `CNAME`).
- Routes and hierarchy: `docs/pages/index.md` owns `/`; files under `docs/pages/` omit `pages/` from URLs; `docs/posts/` and custom `postTypes` keep their folder; terminal `index.md` owns its folder route. Setting `permalink` on a post type replaces this default URL structure, including the folder segment. For hierarchical types (such as `pages`), parent hierarchy comes strictly from folders and matches case-insensitively: `sub1/page2.md` uses `sub1/index.md`, falls back to `sub1.md`, or synthesizes an empty lowercase `sub1/index.md` placeholder in preview/edit and build (recursively). Reusable patterns live on demand under `docs/patterns/*.md` as a built-in non-public post type (no public routes; excluded from `dist/`, sitemap, feeds, and search). Link internal docs with relative `.md` paths (`./`, `../`), which resolve case-insensitively (along with internal route links) to canonical lowercase URLs, and store media locally under `docs/` next to the page. Never link published pages to `draft`, `pending`, `private`, or `future` entries, and never link to `docs/patterns/*.md` with normal hyperlinks.
- Frontmatter: Optional YAML. Write explicit overrides only and omit defaults (`status: publish`, `order: 0`, filename-matching `title`). Never write `parent:` (removed and rejected on validation), empty `navTitle` or `seo.title` (omit to fall back to `title` or `titlePattern`), or `null` values. When frontmatter sets `title`, start body headings at `##`. When moving a page, update co-located media paths and inbound `.md` links, and add the old route to `aliases` if a redirect is wanted.
- Gutenberg coexistence: Edits are turn-based. Confirm the writer saved in Gutenberg before editing the same file, write complete valid files atomically, and do not restart `gutendocs edit` (clean editors auto-refresh). Preserve untouched Markdown, raw HTML, Gutenberg `<!-- wp:... -->` blocks, and unknown YAML keys. Reference synced patterns with relative `.md` paths (`<!-- wp:block {"ref":"../patterns/<slug>.md"} /-->` in Markdown; `patterns/<slug>.md` in theme templates/parts), and write `core/navigation` blocks inline without `ref` (using relative `.md` paths in `url` without database `id`). Never write numeric database `ref` IDs or `core/navigation` with `ref`. WordPress Media Library mirrors only local assets referenced in Markdown, frontmatter, or `gutendocs.json` (unreferenced files stay hidden, and deleting referenced items in WordPress is blocked); manage media by editing files and references on disk.
- Verify: Run `gutendocs check` after edits, and `gutendocs build` when rendering, blocks, themes, assets, or dynamic anchors change. Fix only errors your edits introduced and report pre-existing errors in unrelated files without editing them.

## Manage projects, themes, blocks, and plugins

- `gutendocs.json` is optional; create it only to override defaults (`version: 1` and nonblank `siteTitle` are required; legacy `title`/`tagline`, removed `defaults.seo.title`, and unknown keys fail). `postTypes` can configure built-in `pages`, `posts`, and `patterns` (`label`, plus `permalink` and `titlePattern` on public types, with `titlePattern` defaulting to `%title% | %site-title%`) as well as custom post types. Never edit or commit `dist/` (or `paths.output`) or `.gutendocs/`.
- Themes: Almost any WordPress theme works (block, classic PHP, hybrid, child, or stock WordPress). The bundled `gutendocs` theme includes light/dark mode (following OS preference with a header switcher) and collapsible nested sidebar navigation. Multiple themes coexist under `<paths.themes>/`. Run `gutendocs scaffold theme <slug> --type=block` or `--type=classic` for a starter, then activate it by setting `"theme": "<slug>"` in `gutendocs.json`.
- Custom blocks: Run `gutendocs scaffold block <slug>` when the CLI is available.
- Plugins: Place standard WordPress plugins under `<paths.plugins>/<slug>/`. Static output has no PHP or WordPress backend at runtime.

## References

Load a reference file only when your task needs it:

- Read `references/blocks.md` before writing or editing Gutendocs directives, inline `:tooltip` or `:comment`, core layout directives (`:::group`, `::::columns`/`:::column`, `::button`, `:::buttons`), synced patterns (`core/block`), navigation blocks (`core/navigation`), raw HTML, or original Gutenberg block markup.
- Read `references/project.md` when configuring `gutendocs.json` (`siteTitle`, `siteTagline`, `postTypes`, `permalink`, `titlePattern`, `defaults`, `staticFiles`), organizing folder hierarchy, file naming, or `docs/patterns/`, setting frontmatter fields (`navTitle`, `seo`, `aliases`, `date`, `featuredImage`, custom post meta), creating a Gutendocs project manually without the CLI, or wiring theme slots and plugins.
- Read `references/custom-blocks.md` when creating or editing custom blocks (with `gutendocs scaffold block` or manually without the CLI, including dynamic `render.php` and static `save()` blocks).
