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

Gutendocs starts the editor and opens it in your browser, already signed in. Keep the terminal window open while you edit.

- If the project has `docs/pages/index.md`, `gutendocs edit` opens that home page. Otherwise it opens the Pages list.
- From an open page, click the WordPress icon at the top left to return to the Pages or Posts list and open any other entry.
- Stop the editor with `Ctrl+C` in the terminal when you finish, or open a second terminal to run `gutendocs check`, `gutendocs build`, or `gutendocs preview`.

## If you only have a browser

You do not need a terminal or the project files on your computer. As the writer, you do this:

1. Open the editor link the project operator sent you. If the WordPress Welcome Guide opens on your first visit, close it.
2. Open your page, make your change, and click **Save**.
3. Use Gutenberg's **View** controls to open the static preview in a new tab: choose **View** in the top bar, or choose **View Page** or **View Post** in the notice after you save. The preview uses the site theme and includes navigation, the table of contents, links, images, and Pagefind search.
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

## Save, preview, and publish states

After **Save**, the editor shows **Saved to Markdown**: the Markdown file on disk has your change. In the preview, **Previewed locally** means you are viewing a local static build of the saved files. Neither state publishes the page. Publishing is separate: **Deploy separately with gutendocs deploy**.

The preview has a status bar:

- While the preview builds, the bar shows progress.
- If you save again, or a developer or coding agent edits the Markdown file, the bar marks the open preview **Preview outdated**. Click **Refresh** in the bar to rebuild it from the saved files.
- If a build fails, the bar shows the error and a **Retry** button. Fix the problem, save, and retry. If an older preview exists, the bar keeps it marked **Previous preview · outdated**.
- Click **Return to editor** to go back to Gutenberg. Your editor tab stays open. If that tab has unsaved edits, the preview warns that it shows the last saved version without discarding or auto-saving your edits.
- A draft opens in an isolated **Draft preview** inside the editor, separate from published previews. The in-editor draft preview shows the saved draft only in this editing session. It does not add the draft to a normal build or to `dist/`.

## Create a page or post

1. If the editor fills the screen, click the WordPress icon at the top left to return to the sidebar.
2. Select **Pages -> Add Page** for a page or **Posts -> Add Post** for a post.
3. Add a title and content.
4. Select **Save draft** to save a draft, or **Publish** to save a published page or post. On a new entry, clicking **Publish** opens a confirmation step; click **Publish** again to confirm.

**Save draft** writes `status: draft` in the file. A normal `gutendocs build` leaves drafts out. **Publish** saves the entry and writes it as published in the file, so a normal build includes it. **Publish** in Gutenberg does not deploy the site. `gutendocs deploy` puts the built site on a host.

Gutendocs saves the file at `docs/pages/<slug>.md` for a page or `docs/posts/<slug>.md` for a post, deriving `<slug>` from the title. For example, a page titled "Install guide" is saved at `docs/pages/install-guide.md`.

## Page settings and images in Gutenberg

- Open the **Gutendocs** panel in the document sidebar to edit SEO title, SEO description, `noindex`, social card image, URL aliases, and RSS feed inclusion. See [Page settings](../look-it-up/page-settings.md).
- Use the native **Featured Image** control to attach a featured image. Gutendocs stores a relative path in `featuredImage` and never writes a database attachment ID.
- Upload images through the **Image** block to save them into `./assets/` beside the page. See [Images and assets](../authoring/images.md).

## Working alongside developers and agents

Gutendocs does not merge simultaneous edits. Save in Gutenberg before a developer or coding agent edits the same file, and wait for the updated page to appear before typing again.

You do not need to restart `gutendocs edit` when a Markdown file changes on disk: opening a page loads the latest valid file, a clean open page refreshes automatically, and admin lists show a refresh notice when new files arrive. If a file changes while you have unsaved edits, Gutendocs shows a conflict warning instead of overwriting either version. See [When the Markdown file changes on disk](../authoring/index.md#when-the-markdown-file-changes-on-disk) and [Agent skill](../agent-skill/index.md).
