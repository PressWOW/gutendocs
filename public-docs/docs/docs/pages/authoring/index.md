---
title: Authoring
order: 30
seo:
  description: Write pages as Markdown files with frontmatter, edit them in Gutenberg, and set SEO, Featured Image, and feed fields.
---

Pages are Markdown files with YAML frontmatter. A writer can edit a page visually with `gutendocs edit` in Gutenberg. A developer or coding agent can edit the same file in a text editor. Gutendocs does not merge simultaneous edits, so save in Gutenberg before editing the same file in another tool. Saving in Gutenberg updates the Markdown file, and sections that were not changed keep their exact text.

## Make a Markdown edit and check it

1. Save any unsaved edits in Gutenberg first. If you want to run CLI commands in the same terminal as `gutendocs edit`, stop the editor with `Ctrl+C` or open a second terminal in the project folder.
2. Open a Markdown file in a text editor, for example `docs/pages/index.md`. Change a line of text and save the file.
3. Run `gutendocs check`, then `gutendocs build`, then `gutendocs preview`. Open your page in the preview and check your change.
4. Stop the preview with `Ctrl+C` when you are done.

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

Don’t create both `guide.md` and `guide/index.md`. Both files use the URL `/guide/`. Use `guide.md` for a single page, or `guide/index.md` when the section needs child pages such as `guide/install.md`.

## Frontmatter

Every file starts with YAML frontmatter. `title` is the only required field. The rest set position, status, and redirect aliases, or override the SEO and feed values the entry inherits from `gutendocs.json`.

For a top-level page under `docs/pages/`, use `parent: null`:

```md title="docs/pages/getting-started.md"
---
title: Getting started
parent: null
---
```

| Field | Required | Meaning |
| --- | --- | --- |
| `title` | yes | Page title; can’t be blank. |
| `order` | no | Sort position among siblings, a signed integer (defaults to `0`). Lower numbers come first. |
| `parent` | no | Path to the parent page without `.md` (for example, `parent: getting-started/index`). Omit it to place the page under the nearest enclosing `index` page, or set `parent: null` for a top-level page. `parent` controls navigation only; it doesn’t change the page URL. |
| `status` | no | `publish` (default) or `draft`. Drafts are skipped by `gutendocs build` unless you pass `--include-drafts`. |
| `aliases` | no | Old published routes for this entry, as an array of distinct site-root-relative literal routes with a leading and trailing `/`, for example `/getting-started/install/`. Empty by default and independent of the `siteUrl` subpath. Aliases are validated on drafts too and are published only when the entry is published. External URLs, query strings, fragments, dot segments, wildcards, redirect cycles or chains, and collisions with live routes or generated files are rejected. |
| `seo.title` | no | Title for search results and social cards. Falls back to `title` when no layer sets it. |
| `seo.description` | no | Plain-text description for search results and social cards. Omitted from the page when no layer sets it. |
| `seo.noindex` | no | Boolean. Set `true` to keep the entry out of search indexes, `sitemap.xml`, and RSS feeds. Default `false`. |
| `seo.image` | no | Social card image, as a path relative to this file. Takes priority over `featuredImage` for social cards. |
| `featuredImage` | no | Featured Image for the entry, as a path relative to this file. Used for social cards when `seo.image` is not set. |
| `feed` | no | Boolean. Include this entry in RSS feeds, or keep it out. Inherits from config when omitted. |

```md title="docs/pages/guide/install.md"
---
title: Install
order: 10
parent: guide/index
status: publish
seo:
  title: Install the client
  description: Set up your first project.
featuredImage: ./assets/install.jpg
feed: false
---

## Requirements

Write the requirements for this page here.
```

All SEO and feed fields are optional. Leave a field out to inherit the value from `contentTypes` for the folder, from `defaults`, or from the built-in fallback, in that order. Set a field to override only that field. `false` counts as a value, so `feed: false` on an entry in a feed-enabled section keeps that entry out, and `seo.noindex: false` indexes an entry in a section that defaults to `noindex`. [Configuration](../configuration/index.md) lists each fallback.

Gutendocs saves only the values you set on the entry. Inherited values never appear in the file. If you hand-edit YAML, Gutendocs keeps the parts you did not touch as they are: comments, unknown keys, quoting, and LF or CRLF line endings stay in place, and a change touches only the field range it needs to.

Site-wide settings have no frontmatter form. `siteUrl`, `defaults`, `contentTypes`, `sitemap`, and `robots` are in `gutendocs.json` only.

The theme renders frontmatter `title` as the page’s `<h1>`, so start section headings in the Markdown body at `##`.

Navigation comes from this tree, not from a separate menu file. The sidebar follows `parent` and `order`. Previous and next links use the same order, and each page gets an on-page table of contents from its own headings.

## SEO, feeds, aliases, and Featured Images in Gutenberg

Run `gutendocs edit` and open a page, post, or custom type entry. The document sidebar has one panel named Gutendocs. It holds the SEO fields for the entry, the Aliases route list, and the feed control, and nothing else. There is no score, no extra metabox, and no separate save control. The regular editor save applies content, sidebar fields, and Featured Image together.

Inside the panel:

- SEO title, description, `noindex`, and social image show the value the entry will use. A field you have not set on this entry is marked as inherited and shows where it comes from.
- Aliases lists the old routes saved under `aliases` for this entry. Add, edit, or remove a route there and save to update the frontmatter. Choosing **Keep old URL as alias** during a move adds the old route to this list, so the sidebar and the file stay in sync.
- The feed control has three states: Inherit, On, and Off. Inherit follows `contentTypes` and `defaults`. On and Off set `feed` on this entry.
- Each field you override has a Reset action. Reset removes that override from the frontmatter, so the inherited value applies again. It writes no replacement value into the file.
- Set a field, save, and the file gains only that field. Clear it with Reset, save, and the field is removed from the file.

Use the Featured Image control that WordPress itself provides. It is enabled for `page`, `post`, and every custom post type you register. Pick an image and Gutendocs stores a portable path relative to the entry file in `featuredImage`, for example `./assets/install.jpg`. It never stores a database attachment ID or a temporary editor address, so the file stays valid when the repository moves to another machine.

Clear the Featured Image in the editor to remove `featuredImage` from the frontmatter. The image file stays on disk, so other entries can still use it and you can set it again later.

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

Markdown covers paragraphs, headings, lists, quotes, tables, separators, and code fences. When a page needs a Gutenberg block, write the block delimiters directly in the Markdown file and put Markdown inside the block:

```md title="mixed-content.md"
<!-- wp:group {"layout":{"type":"constrained"}} -->
<div class="wp-block-group">

## Inside the group

This paragraph is Markdown, edited as Markdown, stored as Markdown.

</div>
<!-- /wp:group -->
```

Gutendocs keeps untouched source byte for byte when it saves, so handwritten files stay clean in Git diffs. Documentation patterns such as callouts and tabs use a shorter directive syntax instead of block comments. [Built-in blocks](../blocks/index.md) covers each one.

A synced pattern (`core/block`) with a `ref` and a navigation block (`core/navigation`) with a `ref` aren’t supported when Gutendocs saves a page from Gutenberg, because both point to content stored outside the Markdown file. Remove the `ref` or replace the block before you save.

## Links and images

Link between pages with relative `.md` paths, exactly as the files sit on disk:

```md title="links.md"
See [Install](install.md) and [Configuration](../configuration/index.md).
```

Put images beside the page that uses them and reference them by relative path. [Images and assets](images.md) describes image file locations, uploads, the copies the build writes, and build errors.

![Diagram with three boxes: page.md and photo.jpg stored side by side, gutendocs build generating 480, 960, and 1440 pixel widths, and an img tag with srcset including the original.](assets-flow.svg)

:::tip[Alt text isn’t optional]
Write alt text that says what the image shows, as in the diagram above. The editor and the build keep the alt text in the page for screen readers.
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

After `gutendocs build`, `/getting-started/install/` has a static HTML redirect stub that points to `/guides/install/`. The stub is excluded from Pagefind search, `sitemap.xml`, and RSS feeds. A deploy target configured with `redirects: "htaccess"` or `redirects: "_redirects"` also stages matching 301 rules at deploy time.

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
