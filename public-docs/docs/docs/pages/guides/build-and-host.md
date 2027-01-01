---
# docs-prior-knowledge: Has a working project ready to publish.
# docs-task: Validate a site, export static HTML, verify the build locally, and deploy it to a static host.
# docs-goal: Run gutendocs check and gutendocs build, inspect the exported dist/ folder over local HTTP with gutendocs serve, handle static/ root files, understand what a static host needs, and build cleanly in CI.
# docs-scope: gutendocs check, gutendocs build (default dist/, --output, --include-drafts warning), inspecting dist/ locally with gutendocs serve (and why file:// fails), static root files (staticFiles), portable HTML redirects, static-host requirements (any static web server, Amazon S3 / object storage static hosting, GitHub Pages, or similar hosts; copying the contents of dist/), and CI build pattern.
# docs-out-of-scope: Upload-tool tutorials (rsync, FTP, vendor CLIs), vendor-specific hosting walkthroughs, or SEO/sitemap configuration (link to SEO, sitemaps, and feeds).
title: Build and host
order: 80
seo:
  description: Validate a Gutendocs site with gutendocs check, export static HTML with gutendocs build, inspect dist/ locally with gutendocs serve, add static/ root files, and deploy to any static host or CI pipeline.
---

Your Markdown files are the source of your site. Publishing has two steps: `gutendocs check` validates those files, and `gutendocs build` exports static HTML that runs on any static host without WordPress or PHP.

## Before you start

Open a terminal in your project folder. Your project is ready when its pages have the status that you want to publish. A normal build includes published pages and posts only.

If you have not finished a site yet, complete [Getting started](../getting-started/index.md) first. To set canonical URLs, sitemaps, and feeds before you publish, see [SEO, sitemaps, and feeds](./seo-sitemaps-and-feeds.md).

## Validate the site

Run this command in your project folder:

```bash
gutendocs check
```

`gutendocs check` reads your Markdown files and `gutendocs.json` without starting WordPress. It reports broken internal links, invalid frontmatter, and other problems that would reach the published site.

Fix every error that the command reports and run it again. The command exits with code `0` when it finds no errors and with code `1` when it finds at least one error, so you can use the same command as a gate in a script or continuous integration (CI) pipeline. Warnings do not change the exit code, but read them before you build.

## Build the static site

Run this command in your project folder:

```bash
gutendocs build
```

The build runs the same validation as `gutendocs check` first. If validation fails, the build stops and leaves your previous output unchanged. When validation passes, Gutendocs renders your published pages and writes the complete site to `dist/`.

All page URLs and folder and file paths in `dist/` are lowercase, including canonical links, `sitemap.xml`, RSS feeds, search index entries, and redirects. This applies even when a source Markdown filename or folder contains uppercase ASCII letters, such as `Guides/Release-Notes.md`, which builds to `/guides/release-notes/`.

The output contains one HTML file for each page, along with its images and other assets. It also contains the search index, and it contains `sitemap.xml`, `robots.txt`, and RSS feeds when your configuration enables them. A rebuild replaces the previous output as a whole, so a page that you removed or unpublished disappears from `dist/` on the next build. Never edit files inside `dist/`, because the next build overwrites them.

You have two build options that matter for publishing:

- `gutendocs build --output site` writes the site to `site/` instead of `dist/`. You can also set the default output folder with `paths.output` in `gutendocs.json`.
- `gutendocs build --include-drafts` includes pages and posts whose `status` is `draft`, `pending`, `private`, or `future`. Use this option only to review unfinished work locally. Never upload output that you built with `--include-drafts`, because it contains content that a normal build leaves out.

For the full flag list, see [CLI](../reference/cli.md).

You can run `gutendocs build` while `gutendocs edit` is open. The build reads the saved Markdown files and ignores unsaved edits in Gutenberg.

Add `dist/` (or your custom output folder) and `.gutendocs/` to `.gitignore`, and deploy the output instead of committing it.

## Verify the build locally

Do not open pages in `dist/` by double-clicking them. Serve the folder over HTTP with `gutendocs serve` instead:

```bash
gutendocs serve
```

`gutendocs serve` serves the static output that you already built. It does not start WordPress and it does not rebuild the site, so you test the exact files that you will deploy. By default it serves `dist/`, or the folder that `paths.output` sets in `gutendocs.json`. If you built to a custom folder, pass that folder for this run:

```bash
gutendocs serve --output site
```

The command opens the site in your browser. If your browser does not open, copy the local URL printed in your terminal. The command uses port `8000` when that port is free and picks another free port when `8000` is busy, so copy the printed URL instead of typing a fixed address. `gutendocs serve` runs alongside an active `gutendocs edit` or `gutendocs preview` session. Press `Ctrl+C` in the terminal to stop it. For options such as `--host`, `--port`, and `--no-open`, see [CLI](../reference/cli.md).

Double-clicking a file in `dist/` does not give you a working preview for two reasons. Internal links use folder URLs that end in `/`. When a browser loads a page over `file://`, it does not resolve a folder URL to the `index.html` inside the folder, and it blocks the module import and fetch requests that search needs.

The exported pages use page-relative paths for styles, scripts, and images. A page at the site root loads `assets/...`, and a page in a subfolder loads `../assets/...`. Search resolves `pagefind/pagefind.js` relative to the site root that Gutendocs stores in `data-gutendocs-root`.

`gutendocs preview` cannot show these problems, because it serves the site through WordPress rather than from the exported files.

Check the served output before you deploy:

1. Open the home page and follow links into a section.
2. Open a page with an image and confirm that the image loads.
3. Use the site search and open a result.
4. Open an old URL for a moved page and confirm that it opens the current page. Skip this step for pages that have no redirect alias.
5. Open each root file that you added through `static/`. Add its filename to the local URL printed in your terminal, for example by appending `/favicon.ico` to that URL.

## Add root files with `static/`

Some hosts and services expect a file at the root of your site, such as `favicon.ico` or a verification file. Put each such file in a `static/` folder at the root of your project and list its name in `staticFiles` in `gutendocs.json`:

```json
{
  "version": 1,
  "siteTitle": "My Docs",
  "staticFiles": ["favicon.ico"]
}
```

On build, Gutendocs copies each listed file unchanged to the root of `dist/` and preserves its exact letter case, so `CNAME` stays `CNAME`. Built content pages do not keep source case in this way. List flat filenames only: no folders, no dotfiles, and no Markdown or PHP files. Gutendocs rejects reserved filenames such as `sitemap.xml`, `robots.txt`, `feed.xml`, `index.html`, and `404.html`, because the build generates those files or reserves those paths. If a listed file is missing from `static/`, the build stops with an error that names the file.

## Redirect moved pages

When you move a published page, add its old URL to `aliases` in the frontmatter of the page at its new location:

```yaml
---
title: Build and host
aliases: [/guides/publish/]
---
```

The build writes a small portable HTML page at the old URL in `dist/`. The build normalizes the redirect path to lowercase, even when an `aliases` route contains uppercase ASCII letters. That page redirects browsers to the new URL immediately and contains a `noindex` tag, so search engines drop the old URL. Because the redirect is a plain HTML file, it works on every static host without server rules. Gutendocs writes redirects for published pages only.

## Deploy to a static host

Copy the contents of `dist/` to the document root or bucket of your host. Copy the contents, not the `dist/` folder itself.

No PHP, database, or WordPress runs on the host. The host only needs to meet these requirements:

- Serve static files.
- Resolve folder URLs to the `index.html` inside the folder.

If the host supports them, serve the site over HTTPS and use your custom `404.html` for missing pages.

Hosts that meet these requirements include a static web server such as Nginx or Apache, static website hosting on Amazon S3 or similar object storage, GitHub Pages, Cloudflare Pages, and Netlify. Use the copy method that your host provides.

## Build in CI

Run `gutendocs check` and `gutendocs build` in your pipeline, and deploy only when both pass:

```yaml
- run: gutendocs check
- run: gutendocs build
# Deploy dist/ to your static host here.
```

Although `gutendocs build` repeats the check, a separate `gutendocs check` step gives your pipeline a clear validation stage before the longer build starts. Publish the `dist/` folder that the build step produces in that same job, and make sure the pipeline does not add `--include-drafts`. For canonical URLs and sitemap settings that a public build needs, see [SEO, sitemaps, and feeds](./seo-sitemaps-and-feeds.md).
