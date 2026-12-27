---
# docs-goal: Edit Markdown files directly, switch safely with Gutenberg and Git, resolve disk conflicts, write tooltips and comments, bring an existing file, and rename pages.
# docs-audience: Single reader
# docs-proficiency: Intermediate
title: Authoring in Markdown
order: 20
parent: write-pages/index
aliases:
  - /try-gutendocs/bring-existing-markdown/
  - /run-your-site/work-as-a-team/
seo:
  description: Edit Gutendocs Markdown files directly, switch safely with Gutenberg, resolve disk-change conflicts, write tooltips and internal comments, add an existing Markdown file, and rename pages.
---

Edit documentation files directly in your text editor or with a coding agent, and switch back to Gutenberg whenever you want the visual editor. Saving in Gutenberg patches only what changed and keeps untouched Markdown and YAML bytes intact.

If you arrived here looking for Git tracking, clean diffs, or safe handoffs across editors and collaborators, jump to [Switch safely and track files in Git](#switch-safely-and-track-files-in-git).

## Make a Markdown edit and check it

1. Save any open edits in Gutenberg first.
2. Edit a file under `docs/`, for example `docs/pages/index.md`, and save it.
3. Run `gutendocs check` for fast offline validation without starting WordPress, or run `gutendocs build` to check once and export static HTML to `dist/`.
4. Open the local WordPress frontend with `gutendocs preview` (which reuses an active `gutendocs edit` session) to check the rendered page.

## Folder layout and URLs

The top-level folder under `docs/` sets the content type. `pages` is omitted from URLs; `posts` and custom post type folders stay in the URL. A file named `index.md` owns its folder's URL.

Use lowercase slug segments (letters, digits, and interior hyphens). Do not use `assets` or a top-level `pagefind` folder as slugs, and avoid generated output paths (`sitemap.xml`, `robots.txt`, `feed.xml`, `<folder>/feed.xml`).

```text title="Project folder layout"
my-docs/
  gutendocs.json        (optional; add only to override defaults)
  docs/
    pages/
      index.md          -> /
      guide.md          -> /guide/
      section/
        index.md        -> /section/
        install.md      -> /section/install/
    posts/
      launch.md         -> /posts/launch/
```

Do not place both `guide.md` and `guide/index.md` in the same folder; both claim `/guide/`. See [Structure the site](../run-your-site/structure-the-site.md) for section hierarchy and custom post types.

## Frontmatter essentials

YAML frontmatter is optional. Plain Markdown files without frontmatter are valid documents.

When `title` is omitted from frontmatter, Gutendocs uses the first top-level `#` H1 heading and falls back to the filename (`Home` for `docs/pages/index.md`, the folder name for other `index.md` files, or the filename stem otherwise). Because the theme renders the effective title once as `<h1>`, start body headings at `##` whenever `title` is set in frontmatter.

Gutendocs omits inferred and default values when creating or saving files:

- On create, `title` is omitted (along with frontmatter delimiters when nothing else is set) if it matches the filename-derived title and the body does not start with an `#` H1.
- `parent` is omitted when it matches the folder-inferred parent. Set `parent: null` only to override a non-null inferred parent, such as a top-level sibling beside `docs/pages/index.md`:

```md title="docs/pages/guide.md"
---
parent: null
---

## Overview

Start here.
```

- `status: publish` and `order: 0` are omitted on create and removed when changed back to those defaults.
- Untouched YAML keys, comments, quoting, and line endings stay byte-identical on save.

For every frontmatter field, default, inheritance rule, and Gutenberg sidebar control, see [Page settings](../look-it-up/page-settings.md).

## Switch safely and track files in Git

Gutendocs is turn-based and does not merge simultaneous edits:

1. Click **Save** in Gutenberg and wait for the save to finish before editing that file in a text editor or with a coding agent.
2. Make your disk edits, save complete valid files, and run `gutendocs check` or `gutendocs build`.
3. Return to Gutenberg without restarting `gutendocs edit`; a clean open page refreshes automatically.

Keep source files in Git and leave generated folders ignored (`.gitignore` excludes `dist/` and `.gutendocs/` automatically):

| Keep in Git | Keep out of Git (`.gitignore`) |
| --- | --- |
| `docs/` (Markdown files and images beside them) | `dist/` (or custom `paths.output`) |
| `gutendocs.json` (when present) | `.gutendocs/` (local database, session state, recovery) |
| `blocks/`, `themes/`, `plugins/`, `static/` (when present) | OS or editor scratch files; secrets, keys, or credentials |

The agent skill is installed globally at `~/.agents/skills/gutendocs/` and is not part of the project. See [Agent skill](../agent-skill/index.md).

Because Gutenberg saves preserve untouched Markdown and YAML bytes, `git diff` stays limited to the lines you changed. Run `git status` as well so you spot untracked pages and images uploaded under `docs/.../assets/`. To run `gutendocs check` automatically in CI, see [CLI reference](../getting-started/cli-reference.md).

## When the file changes on disk

You do not need to restart `gutendocs edit` after external Markdown or image edits:

- **Opening a page** loads the latest valid file from disk.
- **A clean open editor** refreshes automatically within a few seconds when its Markdown file or a referenced image changes on disk.
- **Idle admin lists** (Pages, Posts, and configured custom post types) update in place as files are added, moved, or removed, without interrupting bulk or quick edits in progress.

If the file changes on disk while you have **unsaved edits** in Gutenberg, Gutendocs blocks silent overwrites and displays a non-dismissible warning: *"This file changed on disk while you have unsaved edits. Save your copy to keep both versions, or reload from disk."* Choose one of the two buttons:

- **Save my copy**: saves your unsaved Gutenberg edits as an unpublished recovery draft under `.gutendocs/recovery/` (outside `docs/` and build output), then reloads the disk version into the editor so you keep both versions and can merge what you need.
- **Reload from disk**: discards your unsaved Gutenberg edits and loads the file from disk.

If the file on disk becomes **invalid**, Gutenberg locks saving, keeps the last valid view, and displays a non-dismissible error starting with *"Markdown file on disk is invalid:"* naming the file and line. **Save my copy** is offered if you have unsaved edits. Fix the file on disk to resume saving.

If the file is **deleted or moved** on disk while open, Gutenberg locks saving and displays *"File deleted or moved on disk. Save your copy to rescue your unsaved edits."* Use **Save my copy** when you have unsaved edits to save a recovery draft under `.gutendocs/recovery/` without recreating the deleted file.

## Inline tooltips

Insert a public inline tooltip with `:tooltip[...]`:

```md title="Inline tooltips"
Run `gutendocs check`:tooltip[Validates config, links, anchors, and assets offline.] before building.

Keep media nearby:tooltip[Relative paths work in both edit and build.]{icon=help}.
```

- Omit `{icon=...}` for the default `info` icon, or set `icon` to `info`, `help`, `warning`, or `tip`.
- Text must be nonblank, single-line plain text. Quotes, Markdown, and HTML inside `[...]` render as literal plain text. Invalid forms (blank text, line breaks, or unknown icons) stay as literal text.
- Escape `]` as `\]`, `\` as `\\`, table pipes as `\|`, and a literal prefix as `\:tooltip[...]`.
- Supported in paragraphs, body headings, list items, blockquotes, and table cells. Ignored in code spans, code blocks, raw HTML, images, and links (place tooltips adjacent to links, never inside them).
- Visible in Gutenberg, WordPress **View**, `gutendocs preview`, and exported `gutendocs build` output without polluting heading IDs, the table of contents, or Pagefind search.

For toolbar steps in Gutenberg, see [Edit in Gutenberg](../write-pages/edit-in-gutenberg.md#add-an-inline-tooltip-in-the-toolbar).

## Inline comments

Leave an internal note on body text with `:comment[Note]marked text:comment[]`:

```md title="Inline comments"
:comment[Confirm Node.js minimum version]Install **Node.js** from [Getting started](../getting-started/index.md):tooltip[No PHP or database needed.]:comment[] first.
```

- The note inside `[...]` is nonblank, single-line plain text (HTML and Markdown inside `[...]` stay literal). Escape `]` as `\]`, `\` as `\\`, table pipes as `\|`, and a literal prefix as `\:comment[...]`.
- Marked text keeps inline formatting (`**bold**`, `*italic*`, `` `code` ``, links, and `:tooltip[...]`) and round-trips with Gutenberg.
- Comments work in body RichText fields only; a leading `#` H1 promoted to the document title stays plain text.
- Do not nest, overlap, or leave empty comment ranges. Unmatched or invalid comment markers fail `gutendocs check` and `gutendocs build`.
- **Visibility and builds**: comments appear in Markdown, Gutenberg, WordPress **View**, and `gutendocs preview`. `gutendocs build` removes them completely (including with `--include-drafts`) from `dist/`, Pagefind search, feeds, and metadata while keeping the marked text, its formatting, and any public tooltips.
- **Privacy**: comments live in the Markdown files. Sharing the Markdown repository or giving access to the local WordPress preview shares those internal comments. Do not put secrets in comments in a shared repository.

For toolbar steps in Gutenberg, see [Edit in Gutenberg](../write-pages/edit-in-gutenberg.md#add-an-inline-comment-in-the-toolbar).

## Use an existing Markdown file

Copy an existing Markdown page and its image into a starter project directly; no import tool is required:

1. Copy the page (for example `guide.md`) and any image it references (for example `diagram.png`) into `docs/pages/` (or a subfolder such as `docs/pages/guide/`).
2. Check the filename is a lowercase slug (`a-z`, `0-9`, interior hyphens). If the file sits directly in `docs/pages/` beside `index.md` and should appear at the top level of the sidebar, add `parent: null` in frontmatter. Keep its leading `#` H1 heading or set `title` in frontmatter (if both exist, demote the body heading to `##`).
3. Update internal links to relative `.md` paths (such as `[Home](index.md)`) and image links to relative local paths (such as `![Overview diagram](diagram.png)`). Remote `http://` or `https://` image URLs fail builds.
4. Run `gutendocs check`:

```sh title="Check copied file"
gutendocs check
```

Fix any file and line errors `gutendocs check` reports, then run `gutendocs build` or `gutendocs preview` to inspect the rendered page.

## Markdown and Gutenberg blocks together

Plain CommonMark plus pipe tables cover paragraphs, headings, lists, quotes, tables, separators, images, and code fences.

Three WordPress layout blocks also have a Markdown form with default settings. Write a group as `:::group`, columns as `::::columns` with `:::column` inside, and a linked button as `::button [Label](url)` on its own or inside `:::buttons`:

```md title="Layout blocks in Markdown"
::::columns
:::column
### Writers

Edit visually in Gutenberg.
:::

:::column
Details sit in the second column.

::button [Buttons](../blocks/buttons.md)
:::
::::

:::group
Related blocks stay in one container.
:::

:::buttons
::button [Get started](../getting-started/index.md)
::button [Content blocks](../blocks/index.md)
:::
```

Give an outer container more colons than the containers inside it, as `::::columns` does over `:::column`. A standalone `::button` keeps two colons even inside `:::group` or `:::column`. See [Group](../blocks/group.md), [Columns](../blocks/columns.md), and [Buttons](../blocks/buttons.md) for the full rules.

For other Gutenberg blocks, and for a group, column, or button with set widths, colors, an **Outline** button style, `target` or `rel`, or a Row, Stack, or Grid group layout, write balanced block comments with wrapper tags on their own lines and Markdown inside. Saving in Gutenberg keeps that markup when the Markdown form would lose the setting:

```md title="Mixed Markdown and Gutenberg block"
<!-- wp:group {"layout":{"type":"flex","flexWrap":"nowrap"}} -->
<div class="wp-block-group">

## Inside the group

This paragraph is Markdown, edited and stored as Markdown.

</div>
<!-- /wp:group -->
```

Built-in documentation patterns use colon directives (`:::note`, `:::tabs`, `:::steps`, `:::cards`, `:::since`); see [Content blocks](../blocks/index.md).

Synced patterns (`core/block` with `ref`) and navigation blocks (`core/navigation` with `ref`) are not supported when saving from Gutenberg because they reference database content outside the Markdown file. Remove the `ref` or replace the block before saving.

## Links, images, and section anchors

Link between pages with relative `.md` paths (`./` or `../`). `gutendocs check` and `gutendocs build` reject broken links and links from published entries to `draft`, `pending`, `private`, or `future` entries. Store images beside the page that uses them and reference them with relative paths; see [Images and assets](images.md) and [Accessible pages](accessible-pages.md).

`gutendocs check` validates `#heading-id` anchors for Markdown headings offline (duplicate headings add `-2`, `-3`, and so on). For dynamic PHP blocks (`render.php`) or shortcodes that generate headings at render time, see [CLI reference](../getting-started/cli-reference.md#exit-codes-and-running-gutendocs-check-in-ci).

## Rename or move a page

Changing a page's slug in Gutenberg renames its `.md` file directly on save within the same folder. There is no interactive rename-impact dialog, and Gutendocs does not edit other files automatically. Cross-type moves, moves onto an existing filename, and parent cycles are rejected.

Changing **Parent** or reordering pages in WordPress updates navigation hierarchy only (`parent` and `order` in frontmatter); it does not move the file on disk or change its URL.

When you rename or move a published page (in Gutenberg or on disk):

1. Add the old published route (with leading and trailing `/`, such as `/old-guide/`) to `aliases` in frontmatter or the **Gutendocs** sidebar panel so `gutendocs build` emits a portable HTML redirect stub at the old URL.
2. If you moved the file across folders on disk, move or update any co-located relative image paths (in the body, `featuredImage`, and `seo.image`).
3. Run `gutendocs check` to find any broken relative `.md` links or `parent` keys in other files, and update them manually.
