---
# docs-goal: Edit pages in Gutenberg using WordPress core blocks, Gutendocs documentation blocks, and custom blocks, then save and preview locally.
# docs-audience: Single reader
# docs-proficiency: Finished Getting started; new to Gutendocs editing
title: Edit in Gutenberg
order: 10
seo:
  description: Insert and edit WordPress core blocks, Gutendocs documentation blocks, and custom blocks in Gutenberg, save changes to Markdown, and preview drafts locally.
---

Edit pages visually in Gutenberg while keeping the Markdown files in `docs/` as your source of truth.

## Open a page in Gutenberg

In your project folder, run:

```sh title="Start the local editor"
gutendocs edit
```

`gutendocs edit` starts the local WordPress server, prints a `Local:` link to the list of pages (**Pages** in the WordPress sidebar), and tries to launch your browser. If no tab opens, visit the `Local:` link printed in your terminal. Keep this terminal running while you edit, and click a page title in the list of pages to edit it in Gutenberg.

## Insert core blocks and documentation blocks

Click `+` at the top left of the editor (or type `/` on a blank line) to open the **Block Inserter**.

Standard WordPress blocks for text, lists, quotes, tables, images, and layout sit alongside six built-in Gutendocs blocks: **Code Block** under **Text**, and **Callout**, **Tabs**, **Steps**, **Cards** (each item inside it is a **Card**), and **Since** under **Design**.

![Gutenberg Block Inserter open to the Design category showing core layout blocks like Buttons, Columns, and Group alongside Gutendocs blocks Tabs, Callout, Card, and Cards.](editor-inserter.png)

[Open full-size Block Inserter screenshot](editor-inserter.png)

Paragraph, Heading, List, Quote, Table, Code, Image, and Separator save as plain Markdown; default Group, Columns, Buttons, and Gutendocs documentation blocks save as colon directives; styled blocks and other media blocks save as Gutenberg block markup so no settings are lost. See [Content blocks](blocks/index.md) for every block's controls and Markdown form.

## Edit block settings and save to Markdown

Click any block on the page to show two control areas:

- The block toolbar above the block for common actions (block type, moving blocks, alignment, and formatting).
- The **Block** tab in the right sidebar for block-specific options such as **Stack on mobile** on a **Columns** block.

![Gutenberg editor on My Docs with a two-column Columns block selected, showing the floating block toolbar above the block, the Block tab open in the right sidebar with Settings and Stack on mobile enabled, and Save in the top right.](editor-block-controls.png)

[Open full-size block controls screenshot](editor-block-controls.png)

Click **Save** in the top right (or press `Ctrl+S` on Linux and Windows, `Cmd+S` on macOS) to write your changes to the page's `.md` file. Saving changes only what you edited and leaves the rest of the Markdown and the settings at the top of the file as they were.

## Use custom blocks in Gutenberg

Project blocks under `blocks/<slug>/` register in WordPress and appear in `+` alongside core and built-in blocks, so you can insert, configure, and save them without leaving Gutenberg. To build your first custom block, see [Create a custom block](../customize/create-a-custom-block.md).

## Inline tooltips and comments

Select body text in Gutenberg and use **Tooltip** or **Comment** in the formatting toolbar:

- **Tooltip**: inserts a public inline tooltip (`:tooltip[...]`) that stays visible in exported static builds.
- **Comment**: marks body text with an internal note (`:comment[...]`) visible in Gutenberg and `gutendocs preview`, and stripped by `gutendocs build`.

For Markdown syntax, escaping, and build behavior, see [Inline tooltips](authoring/index.md#inline-tooltips) and [Inline comments](authoring/index.md#inline-comments).

## Save, preview, and publish states

Clicking **Save** updates the Markdown file. It does not publish the site or update `dist/`.

To preview your changes on the local WordPress site, click **View Page** in the top bar, click **Preview** in Gutenberg, or run `gutendocs preview` in another terminal in your project folder. All three show published pages and saved unpublished pages (such as drafts and private pages) immediately without running a build.

To create a new page or post, open **Pages -> Add Page** or **Posts -> Add Post**, add your content, and click **Save draft** (`status: draft`, excluded from normal builds) or **Publish**. Gutendocs writes `docs/pages/<slug>.md` or `docs/posts/<slug>.md` from the title and omits default frontmatter values.

When you are ready to export static HTML for hosting, run `gutendocs build` in another terminal; see [Publish your site](../run-your-site/publish-your-site.md). Press `Ctrl+C` in the terminal running `gutendocs edit` when you are done.

## Page settings and images

Switch the right sidebar to the **Page** tab to open the **Gutendocs** panel (SEO title and description, URL `aliases`, and RSS `feed`) or set **Featured Image**; see [Page settings](../look-it-up/page-settings.md). When you upload an image in an **Image** block, Gutendocs saves it to `./assets/` beside the page; see [Images and assets](authoring/images.md).

## Synced patterns and referenced navigation blocks

Two database-backed WordPress block forms cannot be saved to a Markdown file:

- Synced patterns (`core/block` with a `ref`)
- Navigation blocks with a database reference (`core/navigation` with a `ref`)

If a page contains either block, clicking **Save** stops with `Detach synced patterns and database references before saving` so no broken ID is written to the file. For a synced pattern, select the block, open the three-dot **Options** menu in its block toolbar, and click **Detach** to turn it into regular blocks. For a referenced navigation block, replace it with regular links or another block, then click **Save** again.

## Switching to Markdown or an agent

Click **Save** in Gutenberg before editing the same file in a text editor or with an agent. You do not need to restart `gutendocs edit`. If the page is open and you have not typed anything you have yet to save, Gutenberg shows the new version on its own. If you have typed and not saved, Gutenberg shows **Save my copy** and **Reload from disk** so neither version overwrites the other. See [If you change a file while Gutenberg is open](authoring/index.md#if-you-change-a-file-while-gutenberg-is-open) and [Agent skill](agent-skill/index.md).
