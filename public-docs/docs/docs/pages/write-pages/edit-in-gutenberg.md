---
# docs-goal: Edit visually in Gutenberg, use browser-only editor links, preview changes, and save drafts.
# docs-audience: Writers using Gutenberg
# docs-proficiency: beginner
title: Edit in Gutenberg
order: 10
parent: write-pages/index
seo:
  description: Open a Gutendocs project in Gutenberg, edit from a browser-only link, preview saved changes locally, and create pages or drafts.
---

Writers edit documentation visually in Gutenberg, the WordPress block editor. When you click **Save**, Gutendocs writes your changes back to the page's Markdown file on disk. Saving does not publish the page to your live website.

## Open the editor on your machine

Open a terminal in the project folder and run:

```sh title="edit.sh"
gutendocs edit
```

Gutendocs starts the local WordPress site and opens WordPress admin at Pages (`/wp-admin/edit.php?post_type=page`), already signed in. Keep the terminal window open while you edit.

- Open any page or post from the Pages or Posts list to edit it in Gutenberg.
- From an open page, click the WordPress icon at the top left to return to the Pages or Posts list and open another entry.
- Run `gutendocs preview` in another terminal to open the frontend (`/`) of that same running local WordPress site without starting a second instance.
- Stop the server with `Ctrl+C` in the terminal when you finish, or open a second terminal to run `gutendocs check` or `gutendocs build`.

## If you only have a browser

You do not need a terminal or the project files on your computer. As the writer, you do this:

1. Open the editor link the project operator sent you. If the WordPress Welcome Guide opens on your first visit, close it.
2. Open your page, make your change, and click **Save**.
3. Use WordPress **View** or Gutenberg **Preview** to open the local WordPress frontend in a new tab. Saved `publish`, `draft`, `private`, `pending`, and `future` pages are visible to the local author immediately after saving.
4. If the page says the launch token has already been used, ask the project operator for a new link. Each launch link works once. Do not reuse a link copied from an open browser address bar.

For the project operator: run `gutendocs edit --no-open` in the project folder and send the writer the unused `Network:` link printed in the terminal. The writer's computer must be on the same network while the editor runs. Send a fresh link when the writer's link has been used.

## Add and change blocks

Click `+` in the editor to insert a block, then type or pick the content. Click a block to select it. Block options appear in the toolbar above the block and in the Block settings sidebar on the right. [Content blocks](../blocks/index.md) lists each block with an example and its options.

## Add an inline tooltip

1. Click where the tooltip icon should appear, or select the text it should follow.
2. Click **Tooltip** in the toolbar.
3. Enter the tooltip text, choose an icon (`info`, `help`, `warning`, or `tip`), and click **Apply**.

With no selection, Gutendocs inserts the icon at the cursor. With a selection, it keeps the selected text and inserts the icon after it.

To change a tooltip, click its icon, edit the text or icon, and click **Apply**. Click **Remove** in the same popover to delete the tooltip. Press `Escape` to close the popover without changing the page.

The **Tooltip** button is disabled inside links and code.

## Add an inline comment

1. Select body text.
2. Click **Comment** in the formatting toolbar to open the popover.
3. Enter plain text in **Comment text** and click **Apply**.

To change a comment, place the caret inside the marked text, edit **Comment text**, and click **Apply**. Click **Remove** to delete the note and keep the text and its formatting.

Hover over the marked text or move the caret into it in Gutenberg to read the note. In WordPress **View** or `gutendocs preview`, hover over the marked text or move keyboard focus to it to read the note.

Comments are internal notes. They are visible in Markdown, Gutenberg, WordPress **View**, and `gutendocs preview`, and `gutendocs build` removes them completely from the published output. Sharing the Markdown source or giving someone access to the local preview shares the comments.

Page titles stay plain text, so add comments to body text.

## Save, preview, and publish states

After **Save**, Gutendocs writes your changes to the Markdown file on disk. WordPress **View**, Gutenberg **Preview**, and `gutendocs preview` all open the frontend of the same local WordPress site, showing saved `publish`, `draft`, `private`, `pending`, and `future` entries immediately after saving without running `gutendocs build` or touching `dist/`.

Neither saving nor previewing publishes the site. To export static HTML for hosting, run `gutendocs build` (or `gutendocs build --output <folder>`), then upload the built folder to your host.

## Create a page or post

1. If the editor fills the screen, click the WordPress icon at the top left to return to the sidebar.
2. Select **Pages -> Add Page** for a page or **Posts -> Add Post** for a post.
3. Add a title and content.
4. Select **Save draft** to save a draft, or **Publish** to save a published page or post. On a new entry, clicking **Publish** opens a confirmation step; click **Publish** again to confirm.

**Save draft** writes `status: draft` in the file. A normal `gutendocs build` leaves drafts out. **Publish** saves the entry and writes it as published in the file, so a normal build includes it. **Publish** in Gutenberg does not upload the site; run `gutendocs build` and transfer the exported folder to your host.

Gutendocs saves the file at `docs/pages/<slug>.md` for a page or `docs/posts/<slug>.md` for a post, deriving `<slug>` from the title. For example, a page titled "Install guide" is saved at `docs/pages/install-guide.md`.

## Page settings and images in Gutenberg

- Open the **Gutendocs** panel in the document sidebar to edit SEO title, SEO description, `noindex`, social card image, URL aliases, and RSS feed inclusion. See [Page settings](../look-it-up/page-settings.md).
- Use the native **Featured Image** control to attach a featured image. Gutendocs stores a relative path in `featuredImage` and never writes a database attachment ID.
- Upload images through the **Image** block to save them into `./assets/` beside the page. See [Images and assets](../authoring/images.md).

## Working alongside developers and agents

Gutendocs does not merge simultaneous edits. Save in Gutenberg before a developer or coding agent edits the same file, and wait for the updated page to appear before typing again.

You do not need to restart `gutendocs edit` when a Markdown file changes on disk: opening a page loads the latest valid file, a clean open page refreshes automatically, and admin lists show a refresh notice when new files arrive. If a file changes while you have unsaved edits, Gutendocs shows a conflict warning instead of overwriting either version. See [When the Markdown file changes on disk](../authoring/index.md#when-the-markdown-file-changes-on-disk) and [Agent skill](../agent-skill/index.md).
