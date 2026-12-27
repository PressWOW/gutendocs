---
# docs-goal: Diagnose and fix common installation, link, image, conflict, and preview symptoms.
# docs-audience: Single reader
# docs-proficiency: Beginner to Gutendocs
title: Troubleshooting
order: 10
parent: help/index
seo:
  description: Diagnose and fix common Gutendocs errors by symptom, including install failures, broken links, image build errors, editor conflicts, and outdated previews.
---

Match the symptom below for the cause, the direct fix, and the page with the full procedure.

## Install fails or `gutendocs` is not found

- **Incompatible Node.js and npm**: Gutendocs requires Node.js `>=24.18.0` and a compatible npm `>=11.16.0` (npm 12.2.x excludes Node.js 25). Run `node -v` and `npm -v`. On Bun-only machines, install Node.js first.
- **npm 12 `EALLOWGIT` error**: Pass `--allow-git=root` on the direct install command (`npm install -g --allow-git=root github:PressWOW/gutendocs`). Never weaken global npm `allow-git` or `allow-scripts` settings.
- **Git rewrites HTTPS to SSH**: If a `url.<...>.insteadOf` rule in your Git configuration rewrites `https://github.com/PressWOW/gutendocs.git` to SSH, the anonymous HTTPS install fails. Find which file sets the rule with `git config --show-origin --get-regexp '^url\..*\.insteadof$'`. To install without changing your Git config for other repositories, run the direct npm install with Git config bypassed for that single command (`GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null npm install -g --allow-git=root github:PressWOW/gutendocs`). If you instead remove the rule from your global Git config, all repositories matched by that rule will stop rewriting HTTPS URLs to SSH.
- **Global npm prefix not writable or missing from `PATH`**: Do not use `sudo`. Follow the user-local prefix steps printed by the installer, open a fresh terminal, and check `gutendocs --version`.
- **Failed install**: The installer reports the error with no rollback. Fix the reported blocker and rerun the same install command.

Full install, Windows, update, and uninstall steps live in [CLI reference](../getting-started/cli-reference.md#install-update-and-uninstall).

## `gutendocs check` reports a broken link or anchor

`gutendocs check` prints the file, line, column, code (`[broken-link]`, `[broken-anchor]`, `[draft-link]`), and fix hint.

- Update the relative `.md` path or `#heading-id` fragment to match an existing file or heading.
- After renaming or moving a page, remember that `aliases` redirect published URLs (`/old-route/`) only; update relative `.md` links and `parent` keys manually.
- If a published page links to a `draft`, `pending`, `private`, or `future` entry, remove the link or publish the target.

See [Rename or move a page](../authoring/index.md#rename-or-move-a-page) and [CLI reference](../getting-started/cli-reference.md#exit-codes-and-running-gutendocs-check-in-ci).

## `gutendocs build` fails on an image

- **Missing local file**: Save the image beside the page (or in `./assets/` beside it) and match the relative path exactly.
- **External `http://` or `https://` image URL**: Download the image into `docs/` and replace the remote URL with a relative path.
- **Local editor URL**: Replace any temporary session URL with the relative path to the image on disk.

See [Images and assets](../authoring/images.md#references-that-fail-check-and-build).

## Editor shows a file conflict

This happens when a Markdown file changes on disk while you have unsaved edits in Gutenberg.

- Click **Save my copy** to write your unsaved edits as an unpublished draft under `.gutendocs/recovery/` and reload the disk version so you keep both copies.
- Click **Reload from disk** to discard your unsaved editor edits and load the disk version.

See [When the file changes on disk](../authoring/index.md#when-the-file-changes-on-disk) for exact notices and recovery steps.

## Editor says the file on disk is invalid or deleted

This happens when an external edit introduces invalid Markdown/YAML syntax or deletes/moves the open file on disk. Saving locks to prevent data loss.

- If you have unsaved edits in Gutenberg, click **Save my copy** to rescue them to `.gutendocs/recovery/`.
- For an invalid file, fix the reported file and line error on disk so saving unlocks.

See [When the file changes on disk](../authoring/index.md#when-the-file-changes-on-disk).

## Local preview looks outdated

WordPress **View**, Gutenberg **Preview**, and `gutendocs preview` all read saved files from disk directly with no build required.

- Click **Save** in Gutenberg first, then reload the preview page.

See [Edit in Gutenberg](../write-pages/edit-in-gutenberg.md#save-preview-and-publish-states) and [Getting started](../getting-started/index.md#check-build-and-preview).

## `dist/` is missing, outdated, or links break over `file://`

`gutendocs build` writes static HTML and Pagefind search to `dist/` (or `paths.output` / `--output <folder>`).

- Run `gutendocs build` after editing Markdown, images, or `gutendocs.json` to regenerate static output.
- Serve the built folder over HTTP (for example `python3 -m http.server 8000 --bind 127.0.0.1 --directory dist`) instead of opening `dist/index.html` over `file://`, because relative routes and Pagefind search expect a web root. (`gutendocs preview` opens the local WordPress site rather than `dist/`.)

See [Host the built site](../run-your-site/host-the-built-site.md).

## Cannot reach `gutendocs edit` from another device

By default, `gutendocs edit` binds `127.0.0.1` (loopback only). Stop the session and restart with `--host <private-ip>` or `--host 0.0.0.0` so Gutendocs prints a `Network:` URL reachable on your private network. See [CLI reference](../getting-started/cli-reference.md#editor-and-preview-options).
