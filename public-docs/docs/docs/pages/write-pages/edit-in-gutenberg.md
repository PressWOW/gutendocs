---
# docs-goal: Open the local project in Gutenberg, edit and save pages, preview drafts, and create pages or posts.
# docs-audience: Single reader
# docs-proficiency: Beginner to Gutendocs
title: Edit in Gutenberg
order: 10
parent: write-pages/index
seo:
  description: Open a Gutendocs project in Gutenberg, save edits to Markdown, use Tooltip and Comment toolbar controls, preview drafts locally, and create pages or posts.
---

Edit pages visually in Gutenberg while keeping your Markdown files on disk as the source of truth. Clicking **Save** writes your changes back to the page's `.md` file; it does not publish the site.

## Open the editor

In your project folder, run:

```sh title="Open WordPress admin"
gutendocs edit
```

`gutendocs edit` starts the local WordPress site and opens Pages (`/wp-admin/edit.php?post_type=page`) signed in automatically. Keep the terminal open while you edit.

- Open any page or post to edit it in Gutenberg. Click the WordPress icon at the top left of the editor to return to the Pages or Posts list.
- WordPress hides **Users**, **Tools**, **Comments**, and **Settings** by default so only authoring menus stay in view (a project plugin that adds a submenu under one of those menus brings that parent back). Lists default to 200 items per page until you change **Screen Options**.
- To open the editor from another computer on your private network (such as Tailscale), pass `--host` with that address or `0.0.0.0`, for example `gutendocs edit --host 0.0.0.0 --no-open`. Gutendocs prints both `Local:` and `Network:` URLs for direct browser access with no login screen. See [CLI reference](../getting-started/cli-reference.md) for `--host` and `--port`.
- Press `Ctrl+C` in the terminal when you finish, or open a second terminal to run `gutendocs check`, `gutendocs build`, or `gutendocs preview`.

## Add and edit blocks

Click `+` to insert a block, and use the block toolbar and **Block** settings sidebar to adjust it. See [Content blocks](../blocks/index.md) for every supported core block and Gutendocs block.

## Add an inline tooltip in the toolbar

1. Place the cursor where the tooltip icon should appear, or select the text it should follow.
2. Click **Tooltip** in the formatting toolbar.
3. Enter single-line plain text, pick an icon (`info`, `help`, `warning`, or `tip`), and click **Apply**.

To edit or delete a tooltip, click its icon in the editor, change the text or icon, and click **Apply**, or click **Remove**. Press `Escape` to close the popover without changes. **Tooltip** is disabled inside links and code.

For the Markdown syntax, escaping rules, and how tooltips render in exported builds, see [Authoring in Markdown](../authoring/index.md#inline-tooltips).

## Add an inline comment in the toolbar

1. Select body text.
2. Click **Comment** in the formatting toolbar.
3. Enter single-line plain text in **Comment text** and click **Apply**.

To edit or delete a comment, place the cursor inside the marked text, change **Comment text**, and click **Apply**, or click **Remove** (the underlying text and formatting stay intact). Hover over the marked text or move the cursor into it in Gutenberg to read the note; in WordPress **View** or `gutendocs preview`, hover over or focus the marked text to read it.

Page titles stay plain text, so add comments to body text only. For Markdown syntax, visibility, privacy, and how `gutendocs build` strips comments, see [Authoring in Markdown](../authoring/index.md#inline-comments).

## Save, preview, and publish states

Clicking **Save** updates the Markdown file on disk. WordPress **View**, Gutenberg **Preview**, and `gutendocs preview` all open the frontend of that same local WordPress site and show saved `publish`, `draft`, `private`, `pending`, and `future` pages immediately without running `gutendocs build` or touching `dist/`.

Neither saving nor previewing publishes the site. To export static HTML for hosting, run `gutendocs build` and transfer the output folder; see [Publish your site](../run-your-site/publish-your-site.md).

## Create a page or post

1. From the WordPress admin sidebar, select **Pages -> Add Page** or **Posts -> Add Post**.
2. Enter a title and content.
3. Click **Save draft** to save with `status: draft` (excluded from a normal `gutendocs build`), or click **Publish** (and confirm **Publish**) to save as a published entry included in `gutendocs build`.

Gutendocs writes the new file to `docs/pages/<slug>.md` or `docs/posts/<slug>.md`, using a lowercase slug derived from the title (for example, `Install guide` saves to `docs/pages/install-guide.md`). Inferred defaults such as `status: publish`, `order: 0`, folder-inferred `parent`, and a filename-matching `title` stay out of the YAML frontmatter.

## Page settings and images

- Open the **Gutendocs** panel in the document sidebar to edit SEO metadata, URL `aliases`, and RSS `feed` overrides. See [Page settings](../look-it-up/page-settings.md) for every field and inheritance rule.
- Use WordPress **Featured Image** in the sidebar to set or clear `featuredImage` as a relative local path (clearing it removes the field without deleting the image file).
- Upload images through the **Image** block to save them into `./assets/` beside the page. See [Images and assets](../authoring/images.md).

## Switching to Markdown or a coding agent

Gutendocs does not merge simultaneous edits. Click **Save** in Gutenberg before editing the same file in a text editor or with a coding agent. You do not need to restart `gutendocs edit` when files change on disk: clean open pages refresh automatically, and unsaved edits trigger a conflict notice instead of overwriting either version. See [When the file changes on disk](../authoring/index.md#when-the-file-changes-on-disk) and [Agent skill](../agent-skill/index.md).
