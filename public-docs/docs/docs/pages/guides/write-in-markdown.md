---
# docs-prior-knowledge: Completed Getting started or has an existing Gutendocs project.
# docs-task: Author and edit Gutendocs pages directly in Markdown while staying compatible with Gutenberg.
# docs-goal: Write valid frontmatter, internal links, directives, inline tooltips, review comments, raw HTML, and Gutenberg block markup, and manage source files cleanly in Git.
# docs-scope: How Markdown files map to Gutenberg blocks (updating only edited parts on save), switching between a code editor and Gutenberg safely, internal relative .md links and heading anchors, adding existing Markdown files, inline :tooltip and :comment in Markdown, and what to commit vs ignore in Git.
# docs-out-of-scope: Complete syntax tables for every directive or frontmatter key (link to Reference), or visual Gutenberg walkthroughs.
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

1. In Gutenberg, save and wait until **Save** clears.
2. Edit the file in your editor and save the file.
3. Run `gutendocs check` to validate the project.
4. Return to Gutenberg when you need it. You do not need to restart `gutendocs edit`, because an editor with no unsaved changes loads the new file content automatically.

If the file changed while Gutenberg held unsaved edits, Gutenberg shows a warning and offers **Save my copy** or **Reload from disk**. See [Edit in Gutenberg](./edit-in-gutenberg.md) for how to recover both versions.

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

Do not add a `parent:` key. Folders set the hierarchy: a file in `docs/pages/guides/` belongs under the `guides` section without extra frontmatter. Do not write `null` values, duplicate keys, or YAML anchors either, because `gutendocs check` rejects them.

For every key, its type, and its default, see [Frontmatter](../reference/frontmatter.md).

## Write links between pages

Link to another Gutendocs page with a relative path to its Markdown file. Gutendocs checks that the file you link to exists, then rewrites the link to the published route when you preview or build the site.

```markdown
Edit the same page visually with [Edit in Gutenberg](./edit-in-gutenberg.md),
or look up a key in [Frontmatter](../reference/frontmatter.md).
```

Use `./` for a file in the same folder and `../` to move up one folder. Keep the `.md` extension in the source link, even though the published URL does not contain it. Do not link from a published page to a page whose frontmatter sets `status` to `draft`, `pending`, `private`, or `future`, because `gutendocs check` reports that link as an error.

To link to a heading on a page, add `#` and the heading anchor after the filename:

```markdown
See [Save your changes](./edit-in-gutenberg.md#save-your-changes).
```

Gutendocs builds an anchor from the heading text by lowercasing it, replacing each run of characters other than letters and numbers with a hyphen, and trimming hyphens from both ends. “Save your changes” therefore becomes `save-your-changes`. If two headings on one page produce the same anchor, Gutendocs numbers the later ones `-2`, then `-3`, so rename a heading when you need a stable short anchor. After you change a heading that other pages link to, run `gutendocs check` to find anchors that no longer exist.

For images and other local media files, keep the file next to the page that uses it and reference it with a relative path. See [Images and media](./images-and-media.md) for placement and alt text.

## Use directives for Gutendocs blocks

A *directive* is Gutendocs colon syntax for a block. Container directives start at the beginning of a line with three or more colons, and a closing line repeats the same number of colons:

```markdown
:::note[Before you build]
Run `gutendocs check` first.
:::
```

That text becomes a Callout block in Gutenberg and on the published page. Use more colons for an outer container than for a container inside it, as `::::columns` does around each `:::column`. Directive names are lowercase, and Gutendocs leaves an unknown name as plain text, so check your spelling when a directive renders as text.

A single-line directive with two colons covers the Button block:

```markdown
::button [Getting started](../getting-started/index.md)
```

For the full list of directives, their options, and their limits, see [Markdown, directives, and markup](../reference/markdown-and-directives.md). When a layout block needs non-default settings such as a custom column width or a button style, use Gutenberg block markup for that block instead, as the next sections describe.

## Add a tooltip or a review comment

Two inline forms work inside paragraphs, headings, list items, quotes, and table cells. You write both directly in Markdown, and both also appear in Gutenberg.

A tooltip attaches a short explanation to the word or command before it. Readers see an icon on the published page and read the explanation when they select it:

```markdown
Run `gutendocs check`:tooltip[Validates configuration, links, anchors, and local files.] before you build.
```

Keep the tooltip text to one line of plain text. The default icon is **Info**. To choose another icon, add `{icon=help}` directly after the closing bracket, with `help`, `warning`, or `tip` as the other values. Do not place a tooltip inside a link or inside code. To write a literal `]` or `\` inside the text, escape it as `\]` or `\\`. Write `\:` before `tooltip` when you need the literal text `:tooltip[...]` in a paragraph.

A review comment attaches an internal note to a span of text:

```markdown
:comment[Confirm the version with the team]Run `gutendocs check`:comment[] before you build.
```

Readers see the marked text in Gutenberg and in `gutendocs preview`. `gutendocs build` removes the note and keeps the marked text, so a comment never reaches the published site. The marked text can contain bold, italic, code, links, and a tooltip. The note itself is one line of plain text. A comment must wrap at least one visible character, and comments cannot nest or overlap, because `gutendocs check` rejects those forms. Do not put secrets in a comment in a shared repository.

## Use raw HTML and block markup when Markdown has no form

You can write ordinary HTML directly in a Markdown file, and Gutendocs keeps it as an HTML block. Use raw HTML for markup that Markdown does not express, and keep copyable commands and code in text rather than in images or attributes that readers cannot copy.

Blocks without a Markdown or directive form use their original Gutenberg block markup, which is HTML with `<!-- wp:... -->` comments:

```markdown
<!-- wp:spacer {"height":"32px"} -->
<div style="height:32px" aria-hidden="true" class="wp-block-spacer"></div>
<!-- /wp:spacer -->
```

Keep the value in the block comment and the value in the HTML consistent when a block stores the same setting in both places, as the Spacer `height` does here. Do not reformat block markup that you did not change, because Gutendocs preserves untouched blocks as written and a needless reformat creates noisy Git diffs.

Some wrapper blocks, such as Details, Media and text, and Cover, need their inner content as Gutenberg block comments rather than plain Markdown. For the exact form for each block, see [Markdown, directives, and markup](../reference/markdown-and-directives.md) and [Blocks](../reference/blocks/index.md).

Do not use a synced pattern (`core/block`) or a navigation block (`core/navigation`) with a `ref` in a Markdown file. Those forms refer to a WordPress database entry instead of storing their content in the file, and Gutendocs rejects them when you save or validate.

## Add an existing Markdown file

You can bring a Markdown file from another project or an earlier draft without an import command:

1. Copy the `.md` file into the right content folder, such as `docs/pages/guides/` for a guide or `docs/posts/` for a post.
2. Rename the file to a lowercase slug when needed: lowercase letters and numbers joined by single hyphens, such as `release-notes.md`.
3. Fix its frontmatter and remove any `parent:` key.
4. Set `title` or start with one `#` heading, and add `order` only when the default sibling order is wrong.
5. Update relative links and media paths so they resolve from the new location, and move any media files next to the page.
6. Run `gutendocs check` and fix each reported link, anchor, asset, and frontmatter error.
7. Optional: run `gutendocs edit` and open the page once to confirm that Gutenberg loads it without a recovery message.

Folder position sets the page route and, for pages, its parent. A file named `index.md` is the page at its folder route, so `docs/pages/guides/index.md` is the guides section page itself. Gutendocs creates a placeholder section page in the editor and the build when a folder has no `index.md` or matching section file, but an explicit section page lets you write the section introduction yourself.

## Check your work and commit the source

Run this command from the project root after a Markdown editing session:

```bash
gutendocs check
```

The command validates frontmatter, links, heading anchors, local assets, and block syntax, and it prints one line for each problem, with the file and line. A clean run ends with `0 errors`. Fix errors in the file that the message names rather than editing generated output.

Commit the source that rebuilds the site:

- Markdown files under `docs/`, including the media files stored next to them
- `gutendocs.json` when your project has one, plus `.gitignore`
- Custom content under `themes/`, `blocks/`, and `plugins/` when your project has it

Do not commit build or runtime output. Your `.gitignore` needs these two lines, which `gutendocs init` writes for a new project:

```gitignore
dist/
.gutendocs/
```

`dist/` contains the static site from `gutendocs build`, and Gutendocs can rebuild it from the committed source. `.gutendocs/` contains the local WordPress session and recovery copies, which belong to one machine only. If you build to a different output folder through `paths.output`, ignore that folder instead of, or as well as, `dist/`.

When you are ready to publish, follow [Build and host](./build-and-host.md) to export and deploy `dist/`.
