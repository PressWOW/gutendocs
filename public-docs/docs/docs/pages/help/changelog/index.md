---
# docs-prior-knowledge: Uses Gutendocs or evaluates recent changes.
# docs-task: See what changed in each release and what upgrade steps readers need to take.
# docs-goal: Understand reader-visible additions, fixes, and breaking changes by version.
# docs-scope: Unreleased section plus dated release sections newest first, written in plain reader terms with upgrade notes when needed.
# docs-out-of-scope: Internal refactors, test changes, or ticket IDs.
title: Changelog
order: 20
seo:
  description: User-visible changes to editing, checking, previewing, building, and customizing sites with Gutendocs.
feed: false
---

## Unreleased

- Added `gutendocs serve` to serve an already-built site over local HTTP without starting WordPress, rebuilding, or using Python or another static server. After `gutendocs build`, run `gutendocs serve` to serve `dist/` (or `paths.output` from `gutendocs.json`); pass `--output <folder>` to serve another folder, including outside a project, `--host HOST` (default `127.0.0.1`), `--port N` (default `8000` or another free port), or `--no-open` to keep your browser closed. Folder URLs serve `index.html`, folder URLs without a trailing slash redirect, and missing pages return `404.html` with status `404` when present, or a plain `404` response otherwise, so assets, Pagefind search, `static/` root files, and redirect aliases work as built. `gutendocs serve` runs alongside `gutendocs edit` and `gutendocs preview` and stops with `Ctrl+C`.
- WordPress **Media** > **Library** and the Gutenberg **Media Library** picker now show referenced local assets automatically, without copying files. This covers images, SVG, audio, video, and downloadable files in Markdown, galleries, covers, and media-text blocks, plus `featuredImage`, `seo.image`, `logo`, and `defaults.seo.image`. Unreferenced files under `docs/` stay out of the library.
- Gutendocs assigns a single-page asset to its page under **Uploaded to** and **Uploaded to this page**, lists a shared asset under one primary page so you can select it on any page, and leaves site-only assets unattached. Reference changes update the library and remove stale entries, session uploads stay available until you save, and permanent deletion of a referenced item is blocked. Plain images save as Markdown, and styled images and other media blocks save as block markup, with relative local paths in both cases.
- Cleaned up the local WordPress admin in `gutendocs edit` and `gutendocs preview`: hid the top-bar user menu, removed the default Plugins sidebar entry without affecting project plugins or their admin screens, disabled the Gutenberg Welcome Guide in the block editor and Site Editor, and removed the WordPress welcome and update banners and the Site Health Status, Activity, and WordPress Events and News widgets from the Dashboard.
- Page titles for `<title>`, `og:title`, and `twitter:title` now resolve in two steps in static builds, in local preview, and in the **Gutendocs** document settings panel in Gutenberg. When you set `seo.title` in frontmatter, Gutendocs uses that value as the complete title. Otherwise, Gutendocs resolves the `titlePattern` for the post type from `gutendocs.json`. When that post type has no `titlePattern`, Gutendocs uses `%title% | %site-title%`. When the page title is empty, `%title%` resolves to an empty string.
- **Breaking change:** Gutendocs removes `defaults.seo.title` from `gutendocs.json` and rejects blank `seo.title` values in frontmatter. To upgrade, remove `defaults.seo.title` from `gutendocs.json` and set `titlePattern` under `postTypes` instead. In frontmatter, omit `seo.title` instead of setting `seo.title: ""`. You can still set `seo.description: ""` to clear an inherited `defaults.seo.description`.
- The default theme now places a compact table-of-contents icon button beside the page heading on smaller screens, keeps the mobile table of contents collapsed under the heading until opened, fills the full sidebar menu width, aligns the search overlay close button cleanly, adds bottom clearance above the footer, and frames article images with a border and rounded corners.
- Rebuilt the documentation site (`docs.gutendocs.com`) and `README.md` from scratch into Getting started, Guides, Reference (including all 25 block pages under Reference > Blocks), and Help, with plain task-oriented prose and updated editor screenshots.
- In Gutenberg, you can place the cursor immediately after inline code or a link and insert an inline tooltip outside the code or link. **Tooltip** stays disabled when the cursor is inside code or a link. The `info`, `help`, `warning`, and `tip` tooltip icons and open tooltip bubbles also keep clear contrast in dark mode.

## 0.8.0 - 2026-12-29

- Initial version
