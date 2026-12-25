---
# docs-goal: Check, build, and preview a first edit
# docs-audience: New users
# docs-proficiency: beginner
title: Your first build
order: 10
parent: getting-started/index
seo:
  description: Run gutendocs check and gutendocs build, preview the result with gutendocs preview, and verify the first edit.
---

Before you start, finish the first edit in [Getting started](index.md) and stop `gutendocs edit` with `Ctrl+C`. Or open a second terminal in the project folder.

Check the project, build the site, and open the built page. To put the site on a host, see [Publish your site](../run-your-site/publish-your-site.md).

## Check the project

```sh title="check.sh"
gutendocs check
```

## Build the site

```sh title="build.sh"
gutendocs build
```

The terminal shows live progress as WordPress starts, renders pages, and indexes search, and ends with `Built ... -> dist/` and `Next: gutendocs preview`.

A normal build does not include pages or posts with `status: draft`. To build drafts on your machine, see [CLI reference](cli-reference.md#build-drafts).

## Preview the build

```sh title="preview.sh"
gutendocs preview
```

Gutendocs prints the address and opens the built site in your browser:

```text title="preview-output.txt"
Gutendocs preview ready (serving dist/)
Local:   http://127.0.0.1:<port>/
Network: http://<host>:<port>/
```

Do not open `dist/index.html` as a file. Page links and search need the preview server.

Open your changed page in the preview and check your change.

In a starter project created with `gutendocs init my-docs`, open the home page. The note title is `Before you begin` and the note text is `Create a project folder.`

Stop the preview with `Ctrl+C` before you run `gutendocs edit` or another command.

## Optional follow-up: make a second edit in a text editor or with a coding agent

This follow-up is optional. Do it in a starter project after the first preview, or skip it.

1. Open `docs/pages/index.md` in a text editor and change `Create a project folder.` to `Create an empty project folder.` Save the file. Or give a coding agent this prompt:

   ```text title="agent-prompt.txt"
   In docs/pages/index.md, change only 'Create a project folder.' to 'Create an empty project folder.' Keep the note title and the rest of the page unchanged.
   ```

2. Check the note in `docs/pages/index.md`:

   ```md title="docs/pages/index.md (note after the second edit)"
   :::note[Before you begin]
   Create an empty project folder.
   :::
   ```

   The note title is still `Before you begin`, and the rest of the page has its previous text.

3. Run `gutendocs check`, `gutendocs build`, and `gutendocs preview`. Open the home page and check that the note text is `Create an empty project folder.`

   ![Built My Docs home page in the browser preview. The note shows the title Before you begin and the text Create an empty project folder.](preview-before-you-begin.png)

4. Stop the preview with `Ctrl+C`. If `gutendocs edit` is still running in another terminal and the home page has no unsaved edits, it refreshes automatically to show `Before you begin` and `Create an empty project folder.` Otherwise run `gutendocs edit` and open the home page to check both changes in Gutenberg.

Gutendocs does not merge simultaneous edits. Save in Gutenberg before editing the same file in another tool. If a file changes on disk while you have unsaved edits in Gutenberg, the editor shows a warning with **Reload from disk** and **Overwrite file on disk** so you can choose which version to keep. See [Authoring](../authoring/index.md#when-the-markdown-file-changes-on-disk) for details.

## Rebuild after an edit

`gutendocs preview` shows the files in `dist/`. After you edit a Markdown file, an image, or `gutendocs.json`, run `gutendocs build` again and refresh the browser. If `dist/` has no built files, `gutendocs preview` stops and tells you to run `gutendocs build`.

For server options and command flags, see [CLI reference](cli-reference.md). Site settings are in [Configuration](../configuration/index.md). To publish the built site to a host, see [Publish your site](../run-your-site/publish-your-site.md).
