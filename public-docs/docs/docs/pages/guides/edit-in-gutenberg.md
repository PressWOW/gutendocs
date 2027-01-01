---
# docs-prior-knowledge: Completed Getting started or has an existing Gutendocs project.
# docs-task: Edit pages and posts visually in Gutenberg and save changes safely back to Markdown.
# docs-goal: Open WordPress admin, insert and configure blocks, use inline tooltips and review comments in the editor, save updates back to the Markdown file, and handle file-change warnings when another editor or agent modified the file.
# docs-scope: Starting gutendocs edit, opening the Pages and Posts lists, brief orientation to the Gutenberg block inserter and Block settings sidebar with screenshots, saving changes, inline :tooltip and :comment editor controls, and conflict recovery.
# docs-out-of-scope: Exhaustive block option lists (link to Reference > Blocks), Markdown-only authoring, or Site Editor theme design.
title: Edit in Gutenberg
order: 10
seo:
  description: Edit pages and posts visually in Gutenberg, insert and configure blocks, add tooltips and review comments, save changes back to Markdown, and recover when a file changes elsewhere.
---

Edit a page or post visually in Gutenberg while Gutendocs keeps the Markdown file in your project as the source. You change blocks in the editor, save, and Gutendocs writes that change back to the matching Markdown file.

## Before you start

Complete [Getting started](../getting-started/index.md) or open an existing Gutendocs project in your terminal. Keep the terminal open while you edit, because closing it stops the local WordPress session.

If you prefer to edit the file directly, use [Write in Markdown](./write-in-markdown.md) instead. You can switch between the two methods on the same file, as long as you save in one place before you edit in the other.

## Start the editor and open a page

`gutendocs edit` starts a local WordPress session and opens the **Pages** list in your browser. If your browser does not open, copy the local URL that the command prints in your terminal.

1. In your terminal, go to your project folder.
2. Run `gutendocs edit`.
3. In WordPress admin, select **Pages** to see your pages, or **Posts** to see your posts.
4. Select the title of the page or post that you want to edit. Gutenberg opens with the content of its Markdown file.

To add an entry, follow these steps:

- Select **Pages** > **Add Page** or **Posts** > **Add Post**.
- Enter a title and content.
- Select **Save draft** or **Publish**. Gutendocs creates the new Markdown file when you save.

Gutendocs gives a new page or post a lowercase filename, regardless of the capitalization in its title.

WordPress calls pages and posts *post types*. Gutendocs stores pages under `docs/pages/` and posts under `docs/posts/` by default.

## Insert a block

The block inserter lists every block that you can add at the cursor. It groups core WordPress blocks with the built-in Gutendocs documentation blocks, such as **Callout**, **Tabs**, **Steps**, **Card**, and **Cards**, and with any custom blocks in your project.

1. In the top bar, select `+`, or on an empty block, select `+`. You can also type `/` on an empty line and start typing a block name.
2. In **Search**, enter a block name, or browse a group such as **Design**.
3. Select the block. Gutenberg inserts it at the cursor.
4. Enter the content for the block, or select it again later to change its settings.

![Block inserter open on the Blocks tab with the Design group visible. Core blocks such as Buttons, Columns, and Group appear next to the Gutendocs blocks Tabs, Callout, Card, and Cards, and Save is in the upper right.](./assets/editor-inserter.png)

Gutendocs saves each block in the form that keeps its content and settings. Plain text blocks save as Markdown, default layout and documentation blocks save as directives, and styled blocks save as Gutenberg block markup. See [Blocks](../reference/blocks/index.md) for what each block does and which options it supports.

## Configure a block

Select a block to work on it. Two control areas appear for the selected block, and each one covers a different kind of change.

- The floating toolbar over the block has the actions that you use most while writing, such as changing the block type, moving the block, setting alignment, and formatting text.
- The **Block** tab in the right sidebar contains the settings for that block. A **Columns** block, for example, has a **Stack on mobile** switch under **Settings** that puts its columns under each other on narrow screens.

![Gutenberg editor with a two-column Columns block selected. The floating block toolbar appears over the block, the Block tab in the right sidebar shows Settings with Stack on mobile turned on, and Save is in the upper right.](./assets/editor-block-controls.png)

Change a setting, check the block in the editor canvas, and then save. For the full list of settings for a block, see [Blocks](../reference/blocks/index.md). To change the look of the whole site instead of one block, see [Customize themes](./customize-themes.md).

## Save your changes

Saving writes the editor content back to the Markdown file. It does not build the static site and it does not change `dist/`.

1. In the upper right, select **Save**. You can also press `Ctrl+S` on Windows and Linux, or `Cmd+S` on macOS.
2. Wait until **Save** clears. Gutendocs writes the blocks that you changed and leaves the rest of the file, including its frontmatter, as it was.
3. In the top bar, select **View Page** to check the saved page in the active theme, or in a second terminal, run `gutendocs preview` to open the local site.
4. When you want to confirm the saved change, open the Markdown file in your text editor.

If the file has a mixed-case name, such as `Release-Notes.md`, Gutendocs updates that exact file and does not create a lowercase duplicate. The page URL is lowercase, such as `/release-notes/`.

A normal `gutendocs build` skips draft pages and includes published pages. When you are ready to export static HTML, run the build from [Build and host](./build-and-host.md).

You cannot save two block forms to a Markdown file, because they point to a WordPress database entry instead of keeping their content in the file: synced patterns and navigation blocks with a database reference. If a save stops with the message that you must detach synced patterns and database references before saving, select the block. For a synced pattern, in its floating toolbar, open the three-dot menu and select **Detach**. Replace a referenced navigation block with regular blocks or links, and then save again.

## Add a tooltip or a review comment

Gutenberg adds two Gutendocs formats to the text formatting toolbar. Both formats attach to body text in paragraphs, headings, lists, quotes, and table cells. Their popovers have the same controls: a text field, **Apply** to confirm, and **Remove** when you edit an existing marker.

### Add a tooltip

A tooltip shows a short explanation when a reader selects its icon on the published page. Use it for a term or command that needs one sentence of help without breaking the reading flow.

1. Put the cursor where the tooltip icon belongs, usually right after the word or command that it explains. Do not put a tooltip inside a link or inside code.
2. In the formatting toolbar, select **Tooltip**. The button shows an information icon.
3. In **Tooltip text**, enter the explanation. Keep it to one line of plain text.
4. Select an **Icon**: **Info**, **Help**, **Warning**, or **Tip**. **Info** is the default.
5. Select **Apply**. Gutenberg inserts the icon at the cursor.
6. Select **Save** to write the tooltip to the file.

To change a tooltip, select its icon in the editor and update **Tooltip text** or **Icon**, and then select **Apply**. Select **Remove** in the same popover to delete the marker. In Markdown, Gutendocs stores the tooltip as `:tooltip[Explanation]` after the text, with `{icon=help}` added when you select an icon other than **Info**. See [Write in Markdown](./write-in-markdown.md) for the Markdown form.

### Add a review comment

A review comment attaches an internal note to a span of text. Readers see the marked text in Gutenberg and in `gutendocs preview`, with the note when they point at or select the text. `gutendocs build` removes the note and keeps the marked text, so comments never reach the published site. Do not put secrets in a comment when you share the repository.

1. Select the exact text for the note. The **Comment** button stays off until you select text.
2. In the formatting toolbar, select **Comment**. The button shows a speech bubble icon.
3. In **Comment text**, enter the note. Keep it to one line of plain text.
4. Select **Apply**. Gutenberg marks the selected text.
5. Select **Save** to write the comment to the file.

To change a comment, select the marked text and update **Comment text**, and then select **Apply**. Select **Remove** in the same popover to remove the note and keep the text. In Markdown, Gutendocs stores the form as `:comment[Note]marked text:comment[]`.

## Handle a file that changed while you edit

You, a text editor, and an agent can work on the same project, but only one writer should change a file at a time. Save in Gutenberg before you edit the same file elsewhere, and ask an agent to do the same. You do not need to restart `gutendocs edit` when a file changes.

What Gutenberg does next depends on whether you have typed since your last save:

- If you have no unsaved edits, Gutenberg replaces the open content with the new file content on its own. Keep editing and save as usual.
- If you have unsaved edits, Gutenberg keeps your text and shows a warning at the top of the editor: “This file changed on disk while you have unsaved edits. Save your copy to keep both versions, or reload from disk.”

![Gutenberg editor showing the warning that the file changed on disk while unsaved edits exist, with Save my copy and Reload from disk buttons under the message.](./assets/conflict-warning-editor.png)

Select one of the two buttons in the warning:

- Select **Save my copy** to keep both versions. Gutendocs saves your unsaved edits as a separate draft file under `.gutendocs/recovery/` and then loads the version from the Markdown file into the editor. Compare the two files, merge what you want to keep into the Markdown file, and save again.
- If the file already has the version that you want, select **Reload from disk**. This drops your unsaved edits and continues with the version in the Markdown file.

If the Markdown file no longer parses as valid Gutendocs Markdown, Gutenberg shows a red banner that names the file and line, such as “Markdown file on disk is invalid”, and pauses saving until someone fixes the file. If you have unsaved edits that you want to keep, in that banner, select **Save my copy** first.

![Gutenberg editor showing the red banner that the Markdown file is invalid, naming the file and line, with a Save my copy button under the message.](./assets/invalid-markdown-banner-editor.png)

For detailed recovery from a deleted or moved file, an invalid file, or a recovery copy, see [Troubleshooting](../help/troubleshooting.md).

## Next steps

Use these guides to continue working with your site:

- Write the same content directly in the file with [Write in Markdown](./write-in-markdown.md).
- Look up a single block and its options in [Blocks](../reference/blocks/index.md).
- Change the site design in the Site Editor with [Customize themes](./customize-themes.md).
