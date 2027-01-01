---
# docs-prior-knowledge: Hit an error or unexpected behavior while installing, editing, previewing, or building.
# docs-task: Diagnose and fix a concrete problem.
# docs-goal: Match the symptom, understand the cause, apply the fix, and confirm the fix works.
# docs-scope: Plain-language symptom headings covering installation and Node/npm mismatches, browser not opening or port conflicts, file changed while editing in Gutenberg (recovery copies under `.gutendocs/recovery/`), Media Library delete protection and missing unreferenced files, validation errors (invalid filenames and case-only or reserved-path collisions, broken links, remote media, `parent:` frontmatter, unknown configuration keys, forbidden download file types, invalid synced pattern or navigation block references), and static build errors (dynamic PHP/admin links or `file://` preview issues).
# docs-out-of-scope: Complete CLI flag tables or feature tutorials.
title: Troubleshooting
order: 10
seo:
  description: Fix Gutendocs install, browser, editor conflict, validation, and static build problems by matching the symptom to its cause and confirming the fix.
---

Find the heading that matches what you see, then follow its fix. Most validation and build problems also appear when you run `gutendocs check`, which names the file, line, and change that fixes the error.

## Gutendocs will not install, or Node.js or npm is the wrong version

**Cause:** Gutendocs needs Node.js 24.18.0 or later and npm 11.16.0 or later. A version below those minimums, or a second Node.js install that your terminal finds first, blocks the install.

**Fix:**

1. Run `node --version` and `npm --version`.
2. Install or update Node.js until both commands report versions at or past the minimums.
3. Run the install command again. For every install method, see [CLI](../reference/cli.md).

**Confirm:** `gutendocs --version` prints a version, and `gutendocs check` runs in your project without a version error.

## The browser does not open

**Cause:** Your browser, operating system, or a headless terminal blocked the automatic open. The local WordPress session itself is usually running.

**Fix:**

1. In your terminal, look for the local address that `gutendocs edit`, `gutendocs preview`, or `gutendocs serve` printed, and open that address in your browser.
2. If you start the session again, add `--no-open` and open the printed address yourself.

For a guided first edit, see [Edit in Gutenberg](../guides/edit-in-gutenberg.md).

**Confirm:** The **Pages** list opens for `gutendocs edit`, or your site home page opens for `gutendocs preview` or `gutendocs serve`.

## The port is already in use, or the session will not start

**Cause:** Another program, often another Gutendocs session, already uses the port that Gutendocs tried.

**Fix:**

1. If you own the other session or program, stop it.
2. Start Gutendocs on a free port, for example `gutendocs edit --port 8899`.
3. If you passed `--port` yourself, change it, because an explicit port that is busy fails with an error. Without an explicit `--port`, `gutendocs edit` and `gutendocs preview` retry on a free port when the last-used port is busy, and `gutendocs serve` uses port `8000` or picks a free port when `8000` is busy.

**Confirm:** The command stays running and prints a local address that opens in your browser.

## Gutenberg warns that the file changed while you were editing

**Cause:** You, a text editor, or an agent saved the same Markdown file after you opened it in Gutenberg, and you have unsaved edits in the editor. Gutenberg shows: "This file changed on disk while you have unsaved edits. Save your copy to keep both versions, or reload from disk."

![Gutenberg editor showing the warning that the file changed while unsaved edits exist, with Save my copy and Reload from disk buttons under the message.](./conflict-warning-editor.png)

**Fix:** Choose one button in the warning:

- Select **Save my copy** to keep both versions. Gutendocs saves your unsaved edits as a recovery copy under `.gutendocs/recovery/` and loads the saved file version into the editor. Compare the recovery copy with the Markdown file. Merge what you want to keep. Save again.
- If the saved file already has the version you want, select **Reload from disk**. This drops your unsaved edits.

After this, edit in only one place at a time. Before you or an agent edits the same file elsewhere, save in Gutenberg. See [Edit in Gutenberg](../guides/edit-in-gutenberg.md).

**Confirm:** The warning disappears, the editor shows the merged content, and **Save** writes it without a new warning.

## Gutenberg shows that the Markdown file is invalid

**Cause:** An edit outside Gutenberg broke the frontmatter, a directive, or Gutenberg block markup, so Gutendocs pauses saving. The red banner starts with "Markdown file on disk is invalid" and names the file and line.

**Fix:**

1. If you have unsaved edits you want to keep, in the banner, select **Save my copy** first. Gutendocs saves the recovery copy under `.gutendocs/recovery/`.
2. In your text editor, fix the named file and line. For valid forms, see [Frontmatter](../reference/frontmatter.md).
3. Return to Gutenberg. Saving resumes once the file parses again.

**Confirm:** The banner disappears, and **Save** succeeds.

## The file was deleted or moved while you were editing

**Cause:** The Markdown file behind the open editor page was deleted, renamed, or moved. Gutenberg shows: "File deleted or moved on disk. Save your copy to rescue your unsaved edits."

**Fix:**

1. If you have unsaved edits, select **Save my copy**. Gutendocs writes them under `.gutendocs/recovery/`.
2. Restore the Markdown file to its place under `docs/`, or copy the text from the recovery copy into the file at its new place.
3. Update inbound links to the restored file.
4. In the **Pages** list, select the page again.

**Confirm:** The page opens from the list, and `gutendocs check` reports no broken link for the restored file.

## `gutendocs check` rejects a file or folder name, or two names differ only in letter case

**Cause:** Every part of a Markdown file or folder name must use ASCII letters or digits joined by single interior hyphens. A space, an underscore, a leading hyphen, a trailing hyphen, a double hyphen, or a non-ASCII character fails validation with error code `metadata-invalid`. A segment named `assets`, in any letter case and at any level, also fails with `metadata-invalid`, because Gutendocs reserves that path for built assets. Uppercase ASCII letters are valid. A name such as `Release-Notes.md`, a mixed-case `Index.md`, or an uppercase `.MD` extension passes validation, and its URL and built path use lowercase. Use lowercase names for new files and folders.

Two files or folders that differ only in letter case fail for a different reason. `About.md` next to `about.md`, and `Guides/` next to `guides/`, map to the same lowercase route or folder, so `gutendocs check` reports `route-conflict`. A top-level `Pagefind/` folder also reports `route-conflict` in any letter case, because its route collides with the reserved `pagefind` search output path.

**Fix:**

1. For a `metadata-invalid` error, rename the file or folder so each part uses ASCII letters or digits joined by single interior hyphens. For example, rename `Release Notes.md` or `release_notes.md` to `release-notes.md`, and rename an `Assets/` folder to a name that is not reserved.
2. For a `route-conflict` error, keep one of the two names and rename or merge the other, or move its files into the folder that you keep. Rename a top-level `Pagefind/` folder to a name that is not reserved.
3. Update relative `.md` links that point to a renamed file or folder. Links resolve without regard to letter case, so a link keeps working when only the letter case of the target name changes.

**Confirm:** Run `gutendocs check` again. It reports no `metadata-invalid` or `route-conflict` error for the renamed files, and `gutendocs build` writes the page under a lowercase path in `dist/`.

## `gutendocs check` reports a broken link or anchor

**Cause:** A relative `.md` link, site route, or `#anchor` points to a file, page, or heading that does not exist, or to a draft that a published page must not link to. The error codes include `broken-link`, `broken-anchor`, and `draft-link`.

**Fix:** Update the link to an existing published page and heading, publish the target, or remove the link. `gutendocs check` names the file and line.

**Confirm:** Run `gutendocs check` again. It reports no error for that file.

## `gutendocs check` rejects remote media or a missing file

**Cause:** Images, audio, video, and downloads must be local files under `docs/` next to your pages. A remote `http://` or `https://` media URL, a missing file, or a wrong relative path fails with codes such as `missing-asset` or `unsafe-asset`.

**Fix:** Download the file into your project under `docs/`, link it with a relative path, and add alt text for images. Move hidden files and files outside `docs/` into `docs/` as regular files.

**Confirm:** `gutendocs check` passes, and the media appears in the editor and in preview.

## Deleting a media item is blocked in Media > Library

**Cause:** The item is still referenced in your project, so WordPress shows: "Cannot delete this media item because it is referenced in your project files (Markdown or gutendocs.json). Remove its references from your content or configuration instead." Your Markdown files and `gutendocs.json` contain the references that matter, and deleting the item in WordPress would leave those references pointing to a file that is no longer listed.

**Fix:**

1. Find and remove every reference to the file in your Markdown content, in any `featuredImage` or `seo.image` value in frontmatter, and in `gutendocs.json` if you set the file there.
2. Save the files that you changed.
3. If you no longer need the file, delete the local file itself. For how references and the Media Library fit together, see [Images and media](../guides/images-and-media.md).

**Confirm:** Open **Media** > **Library** again. The item is gone, and `gutendocs check` passes.

## A local file does not appear in Media > Library

**Cause:** The Media Library lists only valid local assets that your project references, in Markdown content, in a `featuredImage` or `seo.image` value, or in `gutendocs.json`, plus files that you uploaded during the current edit session. A file under `docs/` without a reference does not appear, and neither does a forbidden file type or a dotfile.

**Fix:** Reference the file from a page or from `gutendocs.json`, or upload it in Gutenberg instead. Use a permitted local file under `docs/`, save the page or configuration, and keep the path relative. See [Images and media](../guides/images-and-media.md) for the forms each reference takes.

**Confirm:** The file appears in **Media** > **Library**, and `gutendocs check` passes.

## `gutendocs check` rejects `parent:` in frontmatter

**Cause:** Gutendocs rejects `parent:` in frontmatter (error code `parent-invalid`), because folders define the parent of a page.

**Fix:** Remove the `parent:` line, and move the file into the folder of its parent page instead. For the full rules, see [Frontmatter](../reference/frontmatter.md).

**Confirm:** `gutendocs check` passes, and the sidebar shows the page under the intended parent.

## `gutendocs check` rejects an unknown key in `gutendocs.json`

**Cause:** The configuration file contains a key that Gutendocs does not accept. The error names the unknown key.

**Fix:** Rename `title` to `siteTitle` and `tagline` to `siteTagline`, or remove the unknown key. For every accepted key, see [Configuration](../reference/configuration.md).

**Confirm:** `gutendocs check` passes with your edited `gutendocs.json`.

## `gutendocs check` rejects a downloadable file type

**Cause:** A download link points to a file that static output must not include. The file name ends with `.php`, `.md`, `.pem`, or `.key`, or the file is hidden because its name starts with a dot. `gutendocs check` names the file and line.

**Fix:**

1. Point the download link to a permitted local file under `docs/`, such as a PDF or ZIP file, or remove the download link.
2. If the link points to a hidden file, rename the file so its name does not start with a dot, move it under `docs/` if needed, and update the link.

**Confirm:** Run `gutendocs check` again. It reports no error for that link, and `gutendocs build` exports the page.

## `gutendocs check` rejects a synced pattern or navigation block

**Cause:** A synced pattern or navigation block uses a form that Gutendocs cannot store as a portable Markdown file. `gutendocs check` and saving in Gutenberg reject the block when:

- A `core/block` or `core/navigation` block has a numeric database `ref` ID, or a `core/navigation` block has any `ref` attribute.
- A `core/block` block has no `ref`, or its `ref` path is not a relative `.md` path, points to a file that does not exist, escapes `docs/`, points to a document outside `docs/patterns/`, points to an unpublished pattern from a published document, or forms a circular reference with other patterns.
- An ordinary Markdown or HTML hyperlink points to a non-public file under `docs/patterns/`.
- A link, heading anchor, or local asset inside a file under `docs/patterns/` or inside a `core/navigation` block is broken.

**Fix:**

1. For a synced pattern, set `ref` to a relative `.md` path that points to a pattern file under `docs/patterns/`, relative to the file that contains the block. For example: `<!-- wp:block {"ref":"../patterns/cta.md"} /-->`.
2. Create a missing pattern file under `docs/patterns/`. If the path escapes `docs/` or points to a document outside `docs/patterns/`, point `ref` to a pattern file inside `docs/patterns/` instead.
3. If a published document points to an unpublished pattern, publish the pattern file or remove the pattern block from the published document.
4. If patterns form a circular reference, remove the pattern reference that closes the cycle.
5. For a navigation block, remove `ref` and keep the navigation items inline in the host file. For an internal `core/navigation-link` or `core/navigation-submenu` item, set `url` to a relative `.md` path and remove any numeric database ID from the block.
6. If an ordinary hyperlink points to a file under `docs/patterns/`, embed that pattern with a `core/block` block instead, or change the hyperlink to point to a public page.
7. Fix each broken link, anchor, or local asset that `gutendocs check` names. Inside a pattern file, write relative paths from the pattern file's own folder. For the full syntax, see [Synced patterns and navigation blocks](../reference/markdown-and-directives.md#synced-patterns-and-navigation-blocks).

**Confirm:** Run `gutendocs check` again. It reports no error for the pattern or navigation block, and the document saves in Gutenberg without a reference error.

## The static build rejects a WordPress-only link

**Cause:** `dist/` has no WordPress or PHP at runtime. A link or form that points to `/wp-admin/`, `/wp-json/`, `admin-ajax.php`, `wp-login.php`, or a similar live endpoint cannot work on a static host, so `gutendocs build` fails.

**Fix:** Replace the live target with a static page, a local file, or an external service that accepts the form or link. For the full publish path, see [Build and host](../guides/build-and-host.md).

**Confirm:** `gutendocs build` finishes and writes `dist/`.

## The built site looks broken when you open the files directly

**Cause:** Double-clicking `dist/index.html` opens it as a `file://` page. Internal pages use folder URLs that end in `/`, and a `file://` page does not resolve a folder URL to its `index.html`. Browsers also block the JavaScript module import and fetch requests that Pagefind search needs over `file://`.

**Fix:** In your project, run `gutendocs serve` to serve `dist/` over local HTTP. The command opens the built site in your browser. You can also upload `dist/` to a static host and open the hosted `http://` or `https://` address. See [Build and host](../guides/build-and-host.md).

**Confirm:** The page loads with styles, images, and working links at an `http://` or `https://` address.
