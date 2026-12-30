---
# docs-goal: Edit Markdown files directly, resolve file conflicts, switch safely with Gutenberg and Git, write tooltips and comments, import an existing file, and rename pages.
# docs-audience: Single reader
# docs-proficiency: Intermediate
title: Authoring in Markdown
order: 20
aliases:
  - /try-gutendocs/bring-existing-markdown/
  - /run-your-site/work-as-a-team/
seo:
  description: Edit Gutendocs Markdown files directly, resolve file conflicts, switch safely with Gutenberg, write tooltips and internal comments, import existing Markdown, and rename pages.
---

Edit any file under `docs/` in your text editor or with an agent, and switch back to Gutenberg whenever you want visual controls.

A page is a short text file. The lines between the two `---` lines at the top are the page settings. The rest is the text of the page:

```md title="docs/pages/guide.md"
---
title: Guide
order: 10
---

## Start here

Write the text of your page here.

- Use a list when you have points to scan.
- Link to [another page](other-page.md) with a relative path.
```

You edit those lines. Change the title, fix a sentence, or add a heading, then save the file in your editor.

## Make a Markdown edit and check it

1. Edit a file under `docs/`, such as `docs/pages/index.md`, and save it in your editor.
2. Run `gutendocs check` to validate links, frontmatter, and assets offline, or `gutendocs build` to check and export `dist/`.
3. Run `gutendocs preview` to inspect the rendered page on the local WordPress site.

If the same page is open in Gutenberg, click **Save** there before you edit the file in another editor. That way Gutenberg and your editor take turns on the same file instead of working on it at the same time.

## If you change a file while Gutenberg is open

You do not need to restart `gutendocs edit` when you change a Markdown file or an image in another editor. When you open a page, Gutenberg shows the newest saved version. If the page is already open and you have not typed anything you have yet to save, Gutenberg shows the new version on its own. The list of pages also shows new and changed pages on its own.

### You have changes in Gutenberg that you have not saved yet

If the file changes in another editor while you have typed in Gutenberg and not yet saved, Gutenberg keeps both versions apart and shows a warning at the top of the editor. Nothing is overwritten.

![Gutenberg editor showing a warning that the file changed while you have changes you have not saved yet, with Save my copy and Reload from disk buttons.](../../help/conflict-warning-editor.png)

[Open full-size conflict warning screenshot](../../help/conflict-warning-editor.png)

The warning gives you two buttons:

1. Click **Save my copy** to save the version you typed in Gutenberg as a separate file under `.gutendocs/recovery/<page-key>-<YYYYMMDD-HHMMSSZ>-<hex>.md`, outside `docs/` and the build output. Gutenberg then shows the version from the file, and a notice tells you the exact path of your copy. If you miss the notice, sort `.gutendocs/recovery/` by modification time (`ls -lt .gutendocs/recovery/`) to find the newest copy, then copy back any lines you want to keep.
2. Click **Reload from disk** if you want the version from the file and you are sure you do not need the text you typed in Gutenberg. Gutenberg throws that unsaved text away and shows the file version.

### The file has a mistake in it

If you save a file with broken Markdown or a mistake in the settings at the top, Gutenberg shows a red error banner at the top of the editor. The banner names the file and the line with the mistake, and you cannot click **Save** in Gutenberg until you fix it.

![Gutenberg editor showing a red error banner that names the file and line with the mistake, with Save locked and a Save my copy button.](invalid-markdown-banner-editor.png)

[Open full-size invalid file screenshot](invalid-markdown-banner-editor.png)

Fix the mistake in the file, in your text editor. As soon as the file is correct again, the banner goes away and **Save** works again. If you have typed text in Gutenberg that you have not saved yet, click **Save my copy** first. That saves your Gutenberg text as the separate copy described above, so you keep it while you fix the file.

If you delete or move the open file, Gutenberg also locks **Save**. Click **Save my copy** to keep the text you typed, without bringing the deleted file back.

## Switch safely and track files in Git

Gutendocs is turn-based and does not merge simultaneous edits:

1. Click **Save** in Gutenberg before editing that file in a text editor or with an agent.
2. Finish the file in your editor, save it, and run `gutendocs check`.
3. Return to Gutenberg without restarting `gutendocs edit`.

Keep source files in Git and leave generated folders ignored (`.gitignore` excludes `dist/` and `.gutendocs/`):

| Keep in Git | Keep out of Git (`.gitignore`) |
| --- | --- |
| `docs/` (Markdown files and local media) | `dist/` (or custom `paths.output`) |
| `gutendocs.json` (when present) | `.gutendocs/` (local database, session state, recovery) |
| `blocks/`, `themes/`, `plugins/`, `static/` (when present) | Scratch files, secrets, keys, or credentials |

Because Gutenberg saves patch only changed blocks, `git diff` stays limited to what you edited. Run `git status` too so you notice new pages or images uploaded under `docs/.../assets/`. To run `gutendocs check` in CI, see [CLI reference](../../look-it-up/cli-reference.md#exit-codes-and-running-gutendocs-check-in-ci).

## Folder layout and URLs

The top-level folder under `docs/` sets the content type. `pages` is omitted from URLs; `posts` and custom post type folders stay in the URL. `index.md` owns its folder's URL.

```text title="Project folder layout"
my-docs/
  gutendocs.json        (optional)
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

Use lowercase slugs (`a-z`, `0-9`, interior hyphens). Do not put both `guide.md` and `guide/index.md` in the same folder, do not use `assets` or top-level `pagefind` as slugs, and avoid generated output paths (`sitemap.xml`, `robots.txt`, `feed.xml`). See [Structure the site](../../run-your-site/structure-the-site.md).

## Frontmatter essentials

YAML frontmatter is optional. Without frontmatter `title`, Gutendocs uses the first `#` H1 heading, then falls back to the filename (`Home` for `docs/pages/index.md`, folder name for other `index.md` files, or filename stem). Because the theme renders the title as `<h1>`, start body headings at `##` when frontmatter sets `title`.

Gutendocs omits default values when creating or saving files (`status: publish`, `order: 0`, and filename-matching `title` on create). There is no `parent` frontmatter field; a `parent` key fails validation. The folder a file sits in defines its parent, so a file directly beside `docs/pages/index.md` is a top-level page and a file inside a subfolder nests under that folder's section page. See [Structure the site](../../run-your-site/structure-the-site.md#nesting-and-order).

For every frontmatter field and inheritance rule, see [Page settings](../../look-it-up/page-settings.md).

## Inline tooltips

Insert a public inline tooltip with `:tooltip[...]`:

```md title="Inline tooltips"
Run `gutendocs check`:tooltip[Validates config, links, anchors, and assets offline.] before building.

Keep media nearby:tooltip[Relative paths work in both edit and build.]{icon=help}.
```

- Default icon is `info`; optional `{icon=...}` accepts `info`, `help`, `warning`, or `tip`.
- Text must be nonblank, single-line plain text. Escape `]` as `\]`, `\` as `\\`, table pipes as `\|`, and a literal prefix as `\:tooltip[...]`.
- Supported in paragraphs, body headings, lists, blockquotes, and table cells; place tooltips beside links, never inside them or inside code.
- Visible in Gutenberg, `gutendocs preview`, and exported `gutendocs build` output without changing heading IDs, the table of contents, or Pagefind search.

For toolbar steps in Gutenberg, see [Edit in Gutenberg](../edit-in-gutenberg.md#inline-tooltips-and-comments).

## Inline comments

Leave an internal note on body text with `:comment[Note]marked text:comment[]`:

```md title="Inline comments"
:comment[Confirm Node.js minimum version]Install **Node.js** from [Getting started](../../getting-started/index.md):tooltip[No PHP or database needed.]:comment[] first.
```

- The note inside `[...]` is nonblank, single-line plain text. Escape `]` as `\]`, `\` as `\\`, table pipes as `\|`, and a literal prefix as `\:comment[...]`.
- Marked text keeps inline formatting, links, and tooltips, and works in body text only (not in an H1 document title).
- Do not nest, overlap, or leave empty comment ranges; unmatched markers fail `gutendocs check` and `gutendocs build`.
- Comments show in Markdown, Gutenberg, WordPress **View**, and `gutendocs preview`. `gutendocs build` strips them from `dist/`, search, feeds, and metadata (even with `--include-drafts`) while keeping the marked text. Do not put secrets in comments in a shared repository.

For toolbar steps in Gutenberg, see [Edit in Gutenberg](../edit-in-gutenberg.md#inline-tooltips-and-comments).

## Use an existing Markdown file

Copy an existing Markdown file and its local images straight into `docs/pages/`:

1. Copy the page (such as `guide.md`) and any images it references into `docs/pages/` or a subfolder.
2. Check that the filename is a lowercase slug and that the file sits in the folder whose section it belongs to, because the folder defines its parent in the sidebar. Keep either a frontmatter `title` (starting body headings at `##`) or a single leading `#` H1.
3. Point internal links to relative `.md` paths and images to relative local paths (remote `http://` or `https://` image URLs fail builds).
4. Run `gutendocs check`, fix any reported file and line errors, then run `gutendocs build` or `gutendocs preview`.

## Markdown and Gutenberg blocks together

Plain Markdown covers paragraphs, headings, lists, quotes, tables, separators, images, and code fences. Default layout blocks also have short directives: `:::group`, `::::columns` with `:::column`, and `::button [Label](url)` standalone or inside `:::buttons`:

```md title="Layout blocks in Markdown"
::::columns
:::column
**Writers**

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
::button [Get started](../../getting-started/index.md)
::button [Content blocks](../blocks/index.md)
:::
```

Give an outer container more colons than containers inside it (`::::columns` over `:::column`). Standalone `::button` keeps two colons. For styled layout blocks or other WordPress blocks, write block comments with wrapper tags on their own lines and Markdown inside:

```md title="Mixed Markdown and Gutenberg block"
<!-- wp:group {"layout":{"type":"flex","flexWrap":"nowrap"}} -->
<div class="wp-block-group">

## Inside the group

This paragraph is edited and stored as Markdown.

</div>
<!-- /wp:group -->
```

Built-in documentation blocks use colon directives (`:::note`, `:::tabs`, `:::steps`, `:::cards`, `:::since`); see [Content blocks](../blocks/index.md). Synced patterns (`core/block` with `ref`) and referenced navigation blocks (`core/navigation` with `ref`) cannot save from Gutenberg; detach or replace them before saving.

## Links, images, and section anchors

Link between pages with relative `.md` paths (`./` or `../`). `gutendocs check` and `gutendocs build` reject broken links, broken `#heading-id` anchors, and links from published pages to unpublished entries. Store images beside the page that uses them; see [Images and assets](images.md) and [Accessible pages](accessible-pages.md).

## Rename or move a page

Changing a page's slug in Gutenberg renames its `.md` file in the same folder. Changing page order in WordPress admin sorts siblings within the same folder only; it does not move the file or change its parent. To change a page's parent, move its file into the other section's folder. Gutendocs does not edit other files automatically.

After renaming or moving a published page:

1. Add the old route with leading and trailing slashes (such as `/old-guide/`) to `aliases` in frontmatter or the **Gutendocs** sidebar panel so `gutendocs build` writes a redirect stub.
2. If you moved the file across folders, move or update any relative image paths in the body, `featuredImage`, and `seo.image`.
3. Run `gutendocs check` to find broken relative `.md` links in other pages, and update them.
