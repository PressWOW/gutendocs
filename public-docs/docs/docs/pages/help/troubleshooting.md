---
# docs-goal: Resolve common install, launch-token, link-check, image-build, conflict, and stale-preview problems
# docs-audience: All readers
# docs-proficiency: beginner
title: Troubleshooting
order: 10
parent: help/index
seo:
  description: Fix common Gutendocs problems by symptom, including install failures, used launch tokens, broken links, image errors, edit conflicts, and outdated previews.
---

Find the symptom below for the direct fix and a link to the full reference.

## Install fails or gutendocs is not found

Check these four causes first:

- **Incompatible Node.js and npm versions**: Gutendocs requires Node.js `>=24.18.0` and npm `>=11.16.0` as a compatible pair (for example, npm 12.2.x excludes Node.js 25). Run `node -v` and `npm -v`. If only Bun is installed, install Node.js first.
- **npm 12 `EALLOWGIT` error**: When installing directly with npm, pass `--allow-git=root` on that command (`npm install -g --allow-git=root github:PressWOW/gutendocs`). Do not change global npm `allow-git` or `allow-scripts` settings.
- **Git HTTPS rewrite**: If your Git config rewrites HTTPS URLs to SSH, the public install cannot use anonymous HTTPS. List the setting with the key in lowercase, as Git prints it: `git config --list | grep -i insteadof`. To fix it for the install, remove the entry that rewrites the Gutendocs address: run `git config --global --get-regexp 'url\..*\.insteadof'` to see the full key, then `git config --global --unset <full-key>` for that key. If you need the rewrite for other work, add it back after the install.
- **Unwritable global npm prefix or stale shell `PATH`**: Do not use `sudo`. Configure a user-local npm prefix. The installer prints the manual steps and does not change your configuration itself. Then open a new terminal window and run `gutendocs --version` there.
- **Install fails**: The installer reports the error and provides no rollback. Fix the cause and run the same install command again.

For install, update, and uninstall steps, see [CLI reference](../getting-started/cli-reference.md#install-upgrade-and-source-fallback).

## "Launch token has already been used"

The launch URL printed by `gutendocs edit` works only once. This message appears if you reload the original launch URL, open a link copied from an already-open browser address bar, or share a link that someone else already opened.

**Fix for writers with only a browser**: ask the person who runs the project for a new link. Each launch link works once, so ask for a fresh unused `Network:` link and open that one. **Fix if you run the project**: run `gutendocs edit` again (or `gutendocs edit --no-open` when you share the link) and use the new `Local:` or `Network:` link printed in the terminal. See [Edit in Gutenberg](../write-pages/edit-in-gutenberg.md#if-you-only-have-a-browser) and [CLI reference](../getting-started/cli-reference.md#launch-token-has-already-been-used).

## gutendocs check reports a broken link or anchor

`gutendocs check` prints the exact file, line, column, error code (such as `[broken-link]` or `[broken-anchor]`), and fix hint:

```text title="check-error.txt"
docs/pages/guide.md:10:25: error [broken-link] target="missing.md" Broken internal link "missing.md": destination document does not exist. Fix: Update the link to an existing document route or relative Markdown file.
```

**Fix**:

- Update the relative `.md` path or `#heading-id` fragment to match an existing file or heading.
- If the target page was moved, remember that `aliases` preserve published URL links (`/old-route/`) but cannot repair relative `.md` file links or `parent` keys. Update those manually.
- If a link points to a draft (`[draft-link]`), publish the target or remove the link from the published page.

See [Moving or renaming a page](../authoring/index.md#moving-or-renaming-a-page) and [CLI reference](../getting-started/cli-reference.md#troubleshooting).

## gutendocs build fails on an image

The build stops with an error that names the Markdown file and image reference when an image cannot be bundled:

- **Missing file on disk**: save the image beside the page (or in `./assets/` beside it) and match the filename and relative path exactly.
- **External `https://` or `http://` image URL**: Gutendocs does not hotlink remote images. Download the image into your `docs/` folder and use a relative path.
- **Local editor address**: replace any temporary editor URL with the relative path to the image file on disk.

See [Images and assets](../authoring/images.md#image-references-that-fail-the-build).

## Editor shows a file conflict or file error

If a Markdown file changes on disk while you have unsaved edits in Gutenberg, Gutendocs refuses to overwrite either version silently and shows a conflict warning:

- **Reload from disk** discards your unsaved editor edits and loads the disk file.
- **Overwrite file on disk** discards the external disk change and writes your editor edits (if no newer edit arrived first).
- **Keep both**: copy your unsaved editor edits somewhere safe, choose **Reload from disk**, and reapply them.

If the file on disk became invalid YAML or Markdown, Gutenberg blocks saving until the syntax error is fixed on disk. If the file was deleted or moved while open, copy your unsaved text from the editor before closing the tab. See [When the Markdown file changes on disk](../authoring/index.md#when-the-markdown-file-changes-on-disk).

## Preview looks outdated or dist/ is missing

- **Inside WordPress View, Gutenberg Preview, or `gutendocs preview`**: all three open the same local WordPress frontend directly from disk without needing `dist/`. If you have unsaved edits in Gutenberg, click **Save** first, then reload the preview page.
- **Updating `dist/` (or `paths.output` / `--output <folder>`)**: `gutendocs build` writes static HTML for hosting. If `dist/` is empty, missing, or outdated after Markdown, image, or config edits, run `gutendocs build`.
- **Opened `dist/index.html` directly as a file**: page links and Pagefind search expect an HTTP web root rather than `file://`. Use `gutendocs preview` for local viewing or serve the built folder over HTTP.

See [Edit in Gutenberg](../write-pages/edit-in-gutenberg.md#save-preview-and-publish-states) and [Your first build](../getting-started/first-build.md#rebuild-after-an-edit).
