---
# docs-goal: Diagnose and fix common installation, link, image, conflict, and preview symptoms.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: Troubleshooting
order: 10
seo:
  description: Diagnose and fix common Gutendocs errors by symptom, including editor file conflicts, install failures, broken links, image build errors, and outdated previews.
---

Find your symptom below for the cause, the direct fix, and the full procedure.

## The file changed while you were typing in Gutenberg

This is the warning to look for: you typed in Gutenberg and have not saved yet, and the same file changed in another editor, for example because you or an agent saved it there. Gutenberg keeps both versions apart. Nothing is overwritten.

![Gutenberg editor showing a warning that the file changed while you have changes you have not saved yet, with Save my copy and Reload from disk buttons.](conflict-warning-editor.png)

[Open full-size conflict warning screenshot](conflict-warning-editor.png)

- Click **Save my copy** to save the text you typed in Gutenberg as a separate file in `.gutendocs/recovery/`, then see the version from the file. You keep both. Gutenberg shows a notice with the exact path (`.gutendocs/recovery/<page-key>-<YYYYMMDD-HHMMSSZ>-<hex>.md`); if you miss it, sort `.gutendocs/recovery/` by modification time (`ls -lt .gutendocs/recovery/`) to open the newest copy.
- Click **Reload from disk** only if you do not need the text you typed in Gutenberg. Gutenberg throws that text away and shows the version from the file.

Full procedure: [If you change a file while Gutenberg is open](../write-pages/authoring/index.md#if-you-change-a-file-while-gutenberg-is-open).

## Gutenberg says the file has a mistake, or the file is gone

If you save a file with broken Markdown or a mistake in the settings at the top, Gutenberg shows a red error banner. The banner names the file and the line with the mistake. You cannot save in Gutenberg until you fix that line in your text editor.

![Gutenberg editor showing a red error banner that names the file and line with the mistake, with Save locked and a Save my copy button.](../write-pages/authoring/invalid-markdown-banner-editor.png)

[Open full-size invalid file screenshot](../write-pages/authoring/invalid-markdown-banner-editor.png)

- Click **Save my copy** first if you have typed text in Gutenberg that you have not saved yet. That keeps your Gutenberg text as a separate copy in `.gutendocs/recovery/` while you fix the file.
- Fix the file and line named in the banner. When the file is correct again, the banner goes away and **Save** works again.
- If you deleted or moved the open file, **Save** also stays locked. Click **Save my copy** to keep the text you typed, without bringing the deleted file back.

See [The file has a mistake in it](../write-pages/authoring/index.md#the-file-has-a-mistake-in-it).

## Install fails or `gutendocs` is not found

- **Incompatible Node.js and npm**: Gutendocs needs Node.js `>=24.18.0` and a compatible npm `>=11.16.0` (npm 12.2.x excludes Node.js 25). Check `node -v` and `npm -v`. On Bun-only machines, install Node.js first.
- **npm `EALLOWREMOTE` error**: Pass `--allow-remote=root` on the direct npm install command (`npm install -g --allow-remote=root https://codeload.github.com/PressWOW/gutendocs/tar.gz/refs/heads/main`). Never weaken global npm `allow-remote` or `allow-scripts` settings.
- **Global npm prefix not writable or missing from `PATH`**: Do not use `sudo`. Follow the user-local prefix steps printed by the installer, open a fresh terminal, and check `gutendocs --version`.

Full install, Windows, update, and uninstall steps: [CLI reference](../look-it-up/cli-reference.md#install-update-and-uninstall).

## `gutendocs check` reports a broken link or anchor

`gutendocs check` prints the file, line, column, code (`[broken-link]`, `[broken-anchor]`, `[draft-link]`), and fix hint.

- Update the relative `.md` path or `#heading-id` fragment to match an existing file or heading.
- After renaming a page, remember `aliases` only redirect published URLs; update relative `.md` links manually.
- If a published page links to an unpublished entry, remove the link or publish the target.

See [Rename or move a page](../write-pages/authoring/index.md#rename-or-move-a-page) and [CLI reference](../look-it-up/cli-reference.md#exit-codes-and-running-gutendocs-check-in-ci).

## `gutendocs build` fails on an image

- **Missing local file**: Save the image beside the page (or in `./assets/` beside it) and match the relative path.
- **External `http://` or `https://` image URL**: Download the image into `docs/` and use a relative path instead.
- **Local editor URL**: Replace any temporary session URL with the relative path to the file.

See [Images and assets](../write-pages/authoring/images.md#references-that-fail-check-and-build).

## Local preview looks outdated

WordPress **View Page**, Gutenberg **Preview**, and `gutendocs preview` show your saved files directly, with no build step.

- Click **Save** in Gutenberg first, then reload the preview page.

See [Edit in Gutenberg](../write-pages/edit-in-gutenberg.md#save-preview-and-publish-states) and [Getting started](../getting-started/index.md#check-build-and-preview).

## `dist/` is missing, outdated, or links break over `file://`

- Run `gutendocs build` after editing Markdown, images, or `gutendocs.json` to regenerate `dist/`.
- Serve `dist/` over HTTP (for example `python3 -m http.server 8000 --bind 127.0.0.1 --directory dist`) instead of opening `dist/index.html` via `file://`, because routes and Pagefind search require an HTTP root. (`gutendocs preview` opens the local WordPress site rather than `dist/`.)

See [Host the built site](../run-your-site/host-the-built-site.md).

## Cannot reach `gutendocs edit` from another device

By default, `gutendocs edit` binds `127.0.0.1`. Stop the session with `Ctrl+C` and restart with `--host <private-ip>` or `--host 0.0.0.0` so Gutendocs prints a `Network:` link reachable on your private network. See [CLI reference](../look-it-up/cli-reference.md#editor-and-preview-options).
