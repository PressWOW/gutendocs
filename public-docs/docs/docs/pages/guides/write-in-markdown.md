---
# docs-prior-knowledge: Completed Getting started or has an existing Gutendocs project.
# docs-task: Author and edit Gutendocs pages directly in Markdown while staying compatible with Gutenberg.
# docs-goal: Write valid frontmatter, relative links, directives, inline tooltips, review comments, raw HTML, Gutenberg block markup (including synced patterns and inline navigation blocks), add an existing Markdown file to docs/, and ignore generated folders in Git.
# docs-scope: How Markdown files map to Gutenberg blocks (saving in Gutenberg updates only edited parts), switching safely between a code editor and Gutenberg, frontmatter basics and ## headings, internal relative .md links and heading anchors, directives, inline :tooltip and :comment, raw HTML and block markup, referencing synced patterns (docs/patterns/) and inline core/navigation blocks, bringing an existing Markdown file into docs/ (linking to Organize your site for folder hierarchy), and ignoring dist/ and .gutendocs/ in .gitignore.
# docs-out-of-scope: Complete syntax tables for directives or frontmatter (link to Reference), folder-hierarchy tutorials (link to Organize your site), Git commit tutorials, or visual Gutenberg walkthroughs.
title: Write in Markdown
order: 20
seo:
  description: Write Gutendocs pages directly in Markdown with valid frontmatter, relative links, directives, tooltips, review comments, raw HTML, and block markup, and switch safely to Gutenberg.
---

Write a Gutendocs page as a Markdown file in your project, and edit that file in any text or code editor. Gutendocs reads the same file in Gutenberg, so you can start a page in Markdown, adjust a block visually, and return to the file without an import or export step.

## Before you start

Complete [Getting started](../getting-started/index.md) or open an existing Gutendocs project. Open the project folder in your editor so you can work under `docs/`, where Gutendocs stores pages in `docs/pages/` and posts in `docs/posts/` by default.

If you want to edit a page visually instead, use [Edit in Gutenberg](./edit-in-gutenberg.md). Both methods write to the same Markdown file.

## How a Markdown file becomes blocks

Gutendocs turns each part of a Markdown file into a Gutenberg block. A paragraph becomes a Paragraph block, a `##` heading becomes a Heading block, and lists, quotes, tables, code, images, and separators become their matching core blocks. Directives become Gutendocs or layout blocks, and Gutenberg block markup stays as the block it describes.

You do not need a different file format for Gutenberg. When you save in Gutenberg, Gutendocs writes only the blocks that changed back into the file and leaves the rest of your Markdown, including its wording, spacing, and frontmatter, as it was. A later edit in your editor therefore starts from the text you wrote, not from generated HTML.

Keep one writer on a file at a time:

1. Save the page in Gutenberg and wait until **Save** clears.
2. In your editor, edit the file and save it.
3. Run `gutendocs check` to validate the project.
4. When you need Gutenberg again, return to it. You do not need to restart `gutendocs edit`. When Gutenberg has no unsaved changes, it loads the new file content automatically.

If the file changed while you have unsaved edits in Gutenberg, Gutenberg shows a warning and offers **Save my copy** or **Reload from disk**. See [Edit in Gutenberg](./edit-in-gutenberg.md) for how to recover both versions.

## Add frontmatter and headings

A page can start with a YAML frontmatter block between two `---` lines. Write only the settings that differ from the defaults. This example sets a title and moves the page after a sibling with a lower `order` value:

```markdown
---
title: Write in Markdown
order: 20
---

## First section

Write the body here.
```

When frontmatter sets `title`, start body headings at `##`. Gutendocs uses the frontmatter title as the page title, so a second top-level heading would repeat it. If you omit `title`, you can start the file with one `#` heading instead, and Gutendocs takes the page title from that heading. If a file has neither, Gutendocs derives the title from the filename.

For every key, its type, and its default, see [Frontmatter](../reference/frontmatter.md).

## Write links between pages

Link to another Gutendocs page with a relative path to its Markdown file. Gutendocs checks that the file you link to exists. When you preview or build the site, Gutendocs rewrites the link to the published route. Relative `.md` links and internal route links resolve regardless of letter case, and Gutendocs writes the published link as the canonical lowercase URL.

```markdown
Edit the same page visually with [Edit in Gutenberg](./edit-in-gutenberg.md),
or look up a key in [Frontmatter](../reference/frontmatter.md).
```

Use `./` for a file in the same folder and `../` to move up one folder. Keep the `.md` extension in the source link, even though the published URL does not contain it. Do not link from a published page to a page whose frontmatter sets `status` to `draft`, `pending`, `private`, or `future`, because `gutendocs check` reports that link as an error.

To link to a heading on a page, add `#` and the heading anchor after the filename:

```markdown
See [Save your changes](./edit-in-gutenberg.md#save-your-changes).
```

Gutendocs builds an anchor from the heading text by lowercasing it, replacing each run of characters other than letters and numbers with a hyphen, and trimming hyphens from both ends. “Save your changes” therefore becomes `save-your-changes`. If two headings on one page produce the same anchor, Gutendocs appends `-2`, then `-3`, to the later anchors. When you need a stable short anchor, rename the heading. After you change a heading that other pages link to, run `gutendocs check` to find anchors that no longer exist.

For images and other local media files, keep the file next to the page that uses it and reference it with a relative path. See [Images and media](./images-and-media.md) for placement and alt text.

## Use directives for Gutendocs blocks

A *directive* is Gutendocs colon syntax for a block. Container directives start at the beginning of a line with three or more colons, and a closing line repeats the same number of colons:

```markdown
:::note[Before you build]
Run `gutendocs check` first.
:::
```

That text becomes a Callout block in Gutenberg and on the published page. Use more colons for an outer container than for a container inside it, as `::::columns` does around each `:::column`. Directive names are lowercase, and Gutendocs leaves an unknown name as plain text. When a directive renders as text, check your spelling.

A single-line directive with two colons covers the Button block:

```markdown
::button [Getting started](../getting-started/index.md)
```

For the full list of directives, their options, and their limits, see [Markdown, directives, and markup](../reference/markdown-and-directives.md). When a layout block needs non-default settings such as a custom column width or a button style, use Gutenberg block markup for that block instead.

## Add a tooltip or a review comment

Two inline forms work inside paragraphs, headings, list items, quotes, and table cells. You write both directly in Markdown, and both also appear in Gutenberg.

A tooltip attaches a short explanation to the word or command before it. Readers see an icon on the published page and read the explanation when they select the icon. Without an icon option, the tooltip uses the `info` icon:

```markdown
Run `gutendocs check`:tooltip[Validates configuration, links, anchors, and local files.] before you build.
```

Try the icon in the live sentence:

Run `gutendocs check`:tooltip[Validates configuration, links, anchors, and local files.] before you build.

To choose another icon, add `{icon=help}`, `{icon=warning}`, or `{icon=tip}` directly after the closing bracket:

```markdown
Keep each image beside its page:tooltip[Store the image next to the page that uses it and link to it with a relative path.]{icon=help}

Keep draft builds local:tooltip[Never publish output that you built with --include-drafts.]{icon=warning}

Preview the site locally:tooltip[The preview shows saved changes without a build.]{icon=tip}
```

All three icons are live in these sentences:

Keep each image beside its page:tooltip[Store the image next to the page that uses it and link to it with a relative path.]{icon=help}

Keep draft builds local:tooltip[Never publish output that you built with --include-drafts.]{icon=warning}

Preview the site locally:tooltip[The preview shows saved changes without a build.]{icon=tip}

You can also place a tooltip directly after a link, outside the link text:

```markdown
Edit the same page visually with [Edit in Gutenberg](./edit-in-gutenberg.md):tooltip[Shows how to edit this page in Gutenberg.] when you prefer a visual editor.
```

Select the icon after the link to try that placement:

Edit the same page visually with [Edit in Gutenberg](./edit-in-gutenberg.md):tooltip[Shows how to edit this page in Gutenberg.] when you prefer a visual editor.

Keep the tooltip text to one line of plain text. Place the tooltip directly after the word, command, or link that it explains, and never inside a link or inside code. For the full syntax and escaping rules, see [Markdown, directives, and markup](../reference/markdown-and-directives.md#inline-tooltip-tooltip).

A review comment attaches an internal note to a span of text:

```markdown
:comment[Confirm the version with the team]Run `gutendocs check`:comment[] before you build.
```

Readers see the marked text in Gutenberg and in `gutendocs preview`. `gutendocs build` removes the note and keeps the marked text, so a comment does not appear on the published site. The marked text can contain bold, italic, code, links, and a tooltip. The note itself is one line of plain text. A comment must wrap at least one visible character, and comments cannot nest or overlap, because `gutendocs check` rejects those forms. Do not put secrets in a comment in a shared repository.

## Use raw HTML and block markup when Markdown has no form

You can write ordinary HTML directly in a Markdown file, and Gutendocs keeps it as an HTML block. Use raw HTML for markup that Markdown does not express, and keep copyable commands and code in text rather than in images or attributes that readers cannot copy.

Blocks without a Markdown or directive form use their original Gutenberg block markup, which is HTML with `<!-- wp:... -->` comments:

```markdown
<!-- wp:spacer {"height":"32px"} -->
<div style="height:32px" aria-hidden="true" class="wp-block-spacer"></div>
<!-- /wp:spacer -->
```

When a block stores the same setting in both places, as the Spacer `height` does here, keep the value in the block comment and the value in the HTML consistent. Do not reformat block markup that you did not change, because Gutendocs preserves untouched blocks as written.

Some wrapper blocks, such as Details, Media and text, and Cover, need their inner content as Gutenberg block comments rather than plain Markdown. For the exact form for each block, see [Markdown, directives, and markup](../reference/markdown-and-directives.md) and [Blocks](../reference/blocks/index.md).

### Reference a synced pattern

A *synced pattern* is a reusable block group that you store once and insert into many pages. Gutendocs stores synced patterns and user-created unsynced patterns as Markdown files under `docs/patterns/`. The folder appears when you create your first pattern, and you can organize patterns in subfolders under it. Pattern files have no public page of their own.

To reuse a pattern, create its Markdown file under `docs/patterns/`, add the blocks that you want to share, and reference the file from a page with block markup. This example inserts `docs/patterns/cta.md` into a page:

```markdown
<!-- wp:block {"ref":"../patterns/cta.md"} /-->
```

Adjust the relative path so it resolves from the file that contains the reference, and keep the `.md` extension. Use a relative `.md` path in `ref` for a synced pattern. Pattern overrides that Gutenberg stores in `content` and any other attributes on the block stay in the reference when you save.

For an unsynced user pattern, set `wp_pattern_sync_status: unsynced` in the pattern file's frontmatter:

```markdown
---
wp_pattern_sync_status: unsynced
---

## Call to action

Write the shared content here.
```

Relative `.md` links and local assets inside a pattern file resolve from the pattern file's own folder, even when Gutendocs embeds the pattern in a page in another folder. Link between published pages with ordinary Markdown links, and reference pattern files only with the `wp:block` markup. An ordinary Markdown link to a file under `docs/patterns/` fails validation, because pattern files have no public route.

### Add a navigation block

A `core/navigation` block stores its menu items inline in the file that contains it. Write the block without a `ref` attribute, and store each internal page or post link as a relative `.md` path in `url` without a numeric `id`:

```markdown
<!-- wp:navigation -->
<!-- wp:navigation-link {"label":"Write in Markdown","url":"./write-in-markdown.md"} /-->
<!-- wp:navigation-link {"label":"Frontmatter","url":"../reference/frontmatter.md"} /-->
<!-- /wp:navigation -->
```

Adjust each `url` so it resolves from the file that contains the navigation block. To use one curated menu on several pages or templates, put the navigation block in a synced pattern under `docs/patterns/` and reference that pattern from each page, or place the block in a theme template part.

For the complete syntax and the `gutendocs check` rules for both block forms, see [Synced patterns and navigation blocks](../reference/markdown-and-directives.md#synced-patterns-and-navigation-blocks).

## Add an existing Markdown file

You can add a Markdown file from another project or a draft without an import command:

1. Copy the `.md` file into `docs/pages/` for a page or `docs/posts/` for a post.
2. When you can, use a lowercase slug: lowercase ASCII letters, digits, and single interior hyphens, such as `release-notes.md`. Gutendocs recommends lowercase but does not require it. Gutendocs accepts uppercase ASCII letters in file names and subfolders, mixed-case `Index.md`, and uppercase `.MD` extensions, and every file publishes at a lowercase URL with a lowercase path in `dist/`. When a name uses spaces, underscores, leading, trailing, or double hyphens, or non-ASCII characters, causes a case-only collision such as `About.md` alongside `about.md`, or uses a reserved name such as `assets` in any letter case, rename the file or folder.
3. Set `title` in frontmatter or start the file with one `#` heading. When the default sibling order is wrong, also add `order`.
4. Update relative links and media paths so they resolve from the new location, and move any media files next to the page.
5. Run `gutendocs check` and fix each reported link, anchor, asset, and frontmatter error.
6. Optional: run `gutendocs edit` and open the page once to confirm that Gutenberg loads it.

For folder hierarchy, section index pages, and URLs, see [Organize your site](./organize-your-site.md).

## What to ignore in Git

Add the generated folders to `.gitignore` so you track only your Markdown files, media, `gutendocs.json`, and any custom `themes/`, `blocks/`, or `plugins/`:

```gitignore
dist/
.gutendocs/
```

`dist/` contains the static site from `gutendocs build`, and Gutendocs can rebuild it from your source files. `.gutendocs/` contains the local WordPress session and recovery copies for one machine. If you build to a different output folder through `paths.output`, ignore that folder instead of `dist/`, or ignore both folders.
