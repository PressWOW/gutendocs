---
# docs-goal: Diagnose and fix common installation, link, image, conflict, and preview symptoms.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: Troubleshooting
order: 10
parent: help/index
seo:
  description: Diagnose and fix common Gutendocs errors by symptom, including editor file conflicts, install failures, broken links, image build errors, and outdated previews.
---

Find your symptom below for the cause, the direct fix, and the full procedure.

## The file changed while editing

This conflict warning appears when a Markdown file changes on disk (from a text editor or coding agent) while you have unsaved edits in Gutenberg.

- Click **Save my copy** to write your unsaved Gutenberg edits to `.gutendocs/recovery/` and reload the disk version so you keep both copies. Gutenberg shows a notice with the exact path (`.gutendocs/recovery/<page-key>-<YYYYMMDD-HHMMSSZ>-<hex>.md`); if you miss it, sort `.gutendocs/recovery/` by modification time (`ls -lt .gutendocs/recovery/`) to open the newest copy.
- Click **Reload from disk** to discard your unsaved Gutenberg edits and load the disk version.

Full conflict recovery procedure (including invalid or deleted files): [When the file changes on disk](../authoring/index.md#when-the-file-changes-on-disk).

## Editor says the file on disk is invalid or deleted

An external edit introduced invalid Markdown or YAML, or deleted or moved the open file on disk. Saving locks to prevent data loss.

- Click **Save my copy** if you have unsaved edits in Gutenberg to rescue them to `.gutendocs/recovery/`.
- For an invalid file, fix the file and line reported in the error banner so saving unlocks.

See [When the file changes on disk](../authoring/index.md#when-the-file-changes-on-disk).

## Install fails or `gutendocs` is not found

- **Incompatible Node.js and npm**: Gutendocs needs Node.js `>=24.18.0` and a compatible npm `>=11.16.0` (npm 12.2.x excludes Node.js 25). Check `node -v` and `npm -v`. On Bun-only machines, install Node.js first.
- **npm `EALLOWREMOTE` error**: Pass `--allow-remote=root` on the direct npm install command (`npm install -g --allow-remote=root https://codeload.github.com/PressWOW/gutendocs/tar.gz/refs/heads/main`). Never weaken global npm `allow-remote` or `allow-scripts` settings.
- **Global npm prefix not writable or missing from `PATH`**: Do not use `sudo`. Follow the user-local prefix steps printed by the installer, open a fresh terminal, and check `gutendocs --version`.

Full install, Windows, update, and uninstall steps: [CLI reference](../getting-started/cli-reference.md#install-update-and-uninstall).

## `gutendocs check` reports a broken link or anchor

`gutendocs check` prints the file, line, column, code (`[broken-link]`, `[broken-anchor]`, `[draft-link]`), and fix hint.

- Update the relative `.md` path or `#heading-id` fragment to match an existing file or heading.
- After renaming a page, remember `aliases` only redirect published URLs; update relative `.md` links and `parent` keys manually.
- If a published page links to an unpublished entry, remove the link or publish the target.

See [Rename or move a page](../authoring/index.md#rename-or-move-a-page) and [CLI reference](../getting-started/cli-reference.md#exit-codes-and-running-gutendocs-check-in-ci).

## `gutendocs build` fails on an image

- **Missing local file**: Save the image beside the page (or in `./assets/` beside it) and match the relative path.
- **External `http://` or `https://` image URL**: Download the image into `docs/` and use a relative path instead.
- **Local editor URL**: Replace any temporary session URL with the relative path on disk.

See [Images and assets](../authoring/images.md#references-that-fail-check-and-build).

## Local preview looks outdated

WordPress **View Page**, Gutenberg **Preview**, and `gutendocs preview` read saved files from disk directly with no build step.

- Click **Save** in Gutenberg first, then reload the preview page.

See [Edit in Gutenberg](../write-pages/edit-in-gutenberg.md#save-preview-and-publish-states) and [Getting started](../getting-started/index.md#check-build-and-preview).

## `dist/` is missing, outdated, or links break over `file://`

- Run `gutendocs build` after editing Markdown, images, or `gutendocs.json` to regenerate `dist/`.
- Serve `dist/` over HTTP (for example `python3 -m http.server 8000 --bind 127.0.0.1 --directory dist`) instead of opening `dist/index.html` via `file://`, because routes and Pagefind search require an HTTP root. (`gutendocs preview` opens the local WordPress site rather than `dist/`.)

See [Host the built site](../run-your-site/host-the-built-site.md).

## Cannot reach `gutendocs edit` from another device

By default, `gutendocs edit` binds `127.0.0.1`. Stop the session with `Ctrl+C` and restart with `--host <private-ip>` or `--host 0.0.0.0` so Gutendocs prints a `Network:` link reachable on your private network. See [CLI reference](../getting-started/cli-reference.md#editor-and-preview-options).
