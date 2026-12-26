---
# docs-goal: Edit Markdown files directly, manage folders, links, moves, and disk-change refreshes alongside Gutenberg.
# docs-audience: Developers and technical writers
# docs-proficiency: intermediate
title: Authoring in Markdown
order: 20
parent: write-pages/index
seo:
  description: Write pages as Markdown files with frontmatter, mix Markdown with Gutenberg blocks, handle moves and disk refreshes, and set SEO, Featured Image, and feed fields.
---

Pages are Markdown files with YAML frontmatter. A writer can edit a page visually with `gutendocs edit` in Gutenberg. A developer or coding agent can edit the same file in a text editor. Gutendocs does not merge simultaneous edits, so save in Gutenberg before editing the same file in another tool. Saving in Gutenberg updates the Markdown file, and sections that were not changed keep their exact text.

## Make a Markdown edit and check it

1. Save any unsaved edits in Gutenberg first. If you want to run CLI commands in the same terminal as `gutendocs edit`, stop the editor with `Ctrl+C` or open a second terminal in the project folder.
2. Open a Markdown file in a text editor, for example `docs/pages/index.md`. Change a line of text and save the file.
3. Run `gutendocs check`, then `gutendocs build` to verify static output, or run `gutendocs preview` to open the local WordPress site frontend (reusing any active `gutendocs edit` session).
4. Stop the local server with `Ctrl+C` when you are done.

You do not need to restart `gutendocs edit` to see a saved Markdown edit in Gutenberg. See [When the Markdown file changes on disk](#when-the-markdown-file-changes-on-disk) below.

## Folder structure

The folder under `docs/` sets the content type. `pages` never appears in the URL, while other types keep their folder, so a post stays under `/posts/`. A file named `index.md` is the page for its folder URL. File and folder names use lowercase slug segments: letters, digits, and interior hyphens. The names `assets` and a top-level `pagefind` folder are reserved, along with generated output paths (`sitemap.xml`, `robots.txt`, `feed.xml`, and `<folder>/feed.xml`).

A page file and a folder with the same name cannot both own the same URL:

```text title="project layout"
my-docs/
  gutendocs.json
  docs/
    pages/
      index.md          -> /
      guide.md          -> /guide/ (a single page at this URL)
      section/
        index.md        -> /section/ (a section home page at this URL)
        install.md      -> /section/install/
    posts/
      launch.md         -> /posts/launch/
```

Do not create both `guide.md` and `guide/index.md`. Both files use the URL `/guide/`. Use `guide.md` for a single page, or `guide/index.md` when the section needs child pages such as `guide/install.md`. See [Structure the site](../run-your-site/structure-the-site.md) for planning sections and content types.

## Frontmatter essentials

Every file starts with YAML frontmatter. `title` is the only required field. For a top-level page beside `docs/pages/index.md`, set `parent: null` so it stays at the top level instead of nesting under the home page:

```md title="docs/pages/getting-started.md"
---
title: Getting started
parent: null
---
```

The theme renders frontmatter `title` as the page's `<h1>`, so start section headings in the Markdown body at `##`.

Optional fields control navigation (`order`, `parent`), visibility (`status: draft`), redirects (`aliases`), Featured Image (`featuredImage`), and per-entry overrides for `seo.*` and `feed`. Leave SEO and feed fields out to inherit from `gutendocs.json`. Gutendocs saves only explicit overrides and preserves untouched YAML comments, unknown keys, quoting, and line endings on save.

For the complete field table, types, defaults, and inheritance rules, see [Page settings](../look-it-up/page-settings.md).

## SEO, feeds, aliases, and Featured Images in Gutenberg

In Gutenberg, the Gutendocs panel in the document sidebar holds the SEO fields, the Aliases list, and the feed control for the open entry. Fields show the value in use and mark values that come from `gutendocs.json`. The standard Featured Image control sets `featuredImage` as a path relative to the entry file. Saving writes only the fields you set on that entry. [Page settings](../look-it-up/page-settings.md) describes each field, the Inherit, On, and Off feed states, and the Reset action.

## When the Markdown file changes on disk

Opening a Page, Post, or configured custom post type in Gutenberg loads the latest valid Markdown file from disk without restarting `gutendocs edit`. Opening a valid page does not write to disk and does not show a conflict warning.

If the page is already open in Gutenberg with no unsaved edits, a finished edit to its Markdown file or a referenced image refreshes the editor automatically within a few seconds. The editor stays clean after the refresh.

If you have unsaved edits in Gutenberg when the file changes on disk (including typing that starts before a refresh finishes), Gutendocs does not replace or merge either version. A warning that you cannot dismiss states: "Reload from disk keeps the file and discards your unsaved editor edits. Overwrite file on disk keeps your editor edits and replaces the file."

Neither option is a safe default, because both discard one version. Preserve any edits you want to keep separately before choosing:

- **Reload from disk** discards your unsaved editor edits and loads the file from disk, leaving the editor clean.
- **Overwrite file on disk** discards the external change on disk and saves your editor edits. Gutendocs rechecks the file before writing and rejects the overwrite if another external change arrived in the meantime.
- **To keep both versions**, copy your unsaved editor edits somewhere safe first, choose **Reload from disk**, and reapply them.

If the file on disk becomes invalid, Gutenberg keeps the last valid view, shows the file and field error, blocks saving until the file is valid again, and recovers once it is fixed.

If the file is deleted or moved while it is open, Gutenberg shows "File deleted or moved. Copy your edits to rescue them." It locks saving, removes reload and overwrite actions, and keeps unsaved text visible so you can copy it without recreating the deleted file.

In wp-admin, the Pages, Posts, and configured custom post type lists pick up disk changes without restarting `gutendocs edit`. When valid new files are available, the list shows a notice with a refresh link without interrupting a bulk or quick edit in progress, and file errors stay visible in the list.

## Markdown and Gutenberg blocks together

Markdown covers paragraphs, headings, lists, quotes, tables, separators, images, and code fences. When a page needs another Gutenberg block, write balanced block delimiters directly in the Markdown file and put Markdown inside the block:

```md title="mixed-content.md"
<!-- wp:group {"layout":{"type":"constrained"}} -->
<div class="wp-block-group">

## Inside the group

This paragraph is Markdown, edited as Markdown, stored as Markdown.

</div>
<!-- /wp:group -->
```

Gutendocs keeps untouched source byte for byte when it saves, so handwritten files stay clean in Git diffs. Documentation patterns such as callouts and tabs use a shorter directive syntax instead of block comments. [Content blocks](../blocks/index.md) covers the main blocks used in documentation, plus every Gutendocs block.

A synced pattern (`core/block`) with a `ref` and a navigation block (`core/navigation`) with a `ref` are not supported when Gutendocs saves a page from Gutenberg, because both point to content stored outside the Markdown file. Remove the `ref` or replace the block before you save.

## Inline tooltips

Use `:tooltip[...]` to add a short note beside a term without breaking the sentence:

```md title="tooltips.md"
Upload the contents of `dist/` :tooltip[Upload the files inside the folder, including index.html.]{icon=help}
```

Set `icon` to `info`, `help`, `warning`, or `tip`. Omit `{icon=...}` to use the default `info` icon. The tooltip text is plain text on one line. Characters that look like Markdown, links, or HTML inside the brackets are shown as literal plain text.

Escape characters that would end or alter the tooltip:

- Write `\]` for a literal `]` and `\\` for a literal backslash in the text.
- In a table cell, write `\|` for a literal pipe.
- Write `\:tooltip[Plain text]` when the syntax itself should stay as literal text.

Tooltips work in paragraphs, headings, lists, blockquotes, and table cells. Gutendocs skips them in code spans and code blocks, raw HTML, images, and links, so a tooltip never sits inside a link. Unknown icons and incomplete forms stay as literal text.

## Inline comments

Use `:comment[note]marked text:comment[]` to leave a note on body text for the next edit. The note comes first, the marked text follows, and the empty `:comment[]` closes the range:

```md title="comments.md"
:comment[Check the version number]**Install the CLI** before you continue.:comment[]
```

The note is plain text on one line. Write `\]` for a literal `]` and `\\` for a literal backslash in the note, and write `\|` for a literal pipe in a table cell. Write `\:comment[Example]` when the syntax itself should stay as literal text.

The marked text keeps its inline formatting, including bold, italic, code, links, and `:tooltip[...]` tooltips. Each comment must mark a nonblank range within one block, and several separate comments can share the same paragraph or block if they do not nest or overlap. Markers stay literal in inline code, fenced code blocks, and frontmatter, and an escaped `\:comment[...]` stays literal in body text. Unmatched or invalid live markers fail `gutendocs check` and `gutendocs build`. A leading H1 that Gutendocs promotes to the page title stays plain text, so put comments in body text and body headings.

`gutendocs build` removes inline comments from the published site. Only the underlying text, its formatting, and any public tooltips remain, with no comment text, markers, or comment assets in `dist/`, search, feeds, or metadata.

Comments live in the Markdown source files. Sharing the Markdown repository shares the comments, and anyone who can open the local WordPress preview can read them there.

## Links and images

Link between pages with relative `.md` paths, exactly as the files sit on disk:

```md title="links.md"
See [Install](install.md) and [Configuration](../configuration/index.md).
```

Put images beside the page that uses them and reference them by relative path. [Images and assets](images.md) describes image file locations, uploads, the copies the build writes, and build errors.

![Diagram with three boxes: page.md and photo.jpg stored side by side, gutendocs build generating 480, 960, and 1440 pixel widths, and an img tag with srcset including the original.](assets-flow.svg)

:::tip[Alt text for informative images]
For an image that carries information, write alt text that states what the image shows, as in the diagram above. Leave the alt text empty only for a purely decorative image. See [Accessible pages](accessible-pages.md) for alt text, heading levels, and link text guidance.
:::

## Moving or renaming a page

Suppose you move `docs/pages/getting-started/install.md`, published at `/getting-started/install/`, to `docs/pages/guides/install.md`, published at `/guides/install/`. Before the move is written, Gutendocs shows a move impact report in Gutenberg. The report lists each incoming link with its file and line, separates links a URL alias can preserve from links it cannot, and offers three choices: **Cancel**, **Review and continue**, or **Keep old URL as alias**.

In this example, two files link to the install page. `docs/pages/index.md` uses the published URL:

```md title="docs/pages/index.md"
[Install](/getting-started/install/)
```

Choose **Keep old URL as alias** in the impact report to preserve that link. Gutendocs moves the file and adds the old URL to the moved page:

```md title="docs/pages/guides/install.md"
---
title: Install
aliases:
  - /getting-started/install/
---
```

The frontmatter change is a byte-preserving diff, so unrelated lines in the file stay as they are. Relative images on the moved page are rebased for its new location. Gutendocs never rewrites other files.

After `gutendocs build`, `/getting-started/install/` has a portable static HTML redirect stub that points to `/guides/install/`. The stub is excluded from Pagefind search, `sitemap.xml`, and RSS feeds.

The second link needs a manual edit. `docs/posts/release.md` uses a relative Markdown source link:

```md title="docs/posts/release.md"
[Install guide](../pages/getting-started/install.md)
```

The impact report flags this link separately as not fixed by a URL alias. It points to a file path on disk, not to a published URL, so the alias cannot repair it. An explicit `parent` key has the same limit for the same reason. Update the link to the new path so the build passes:

```md title="docs/posts/release.md"
[Install guide](../pages/guides/install.md)
```

### Checking section anchors before a build

`gutendocs check` verifies section anchors such as `#heading-id` without starting WordPress. It checks headings written in Markdown, in static HTML, in built-in blocks, and in local blocks whose `gutendocs.json` defines `render.text` for `h2` through `h4`. Duplicate headings use the numbered forms, such as `-2` and `-3`. See [CLI reference](../getting-started/cli-reference.md#troubleshooting) for a worked broken-link example and CI exit codes.

Headings that exist only at runtime cannot be proven before rendering. This covers headings generated by dynamic WordPress or PHP blocks, by shortcodes, and by theme templates. For a page with dynamic blocks, `gutendocs check` reports a link to an unknown anchor as an unverified warning. It cannot detect an anchor that only a shortcode or a theme template would create. `gutendocs build` verifies these anchors against the rendered HTML.
