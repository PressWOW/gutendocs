---
# docs-prior-knowledge: Has a working project ready to publish.
# docs-task: Validate a site, export static HTML, verify the build locally, and deploy it to a static host.
# docs-goal: Run gutendocs check and gutendocs build, inspect the exported dist/ folder over local HTTP, handle static/ root files, and deploy dist/ cleanly to any static host or CI pipeline.
# docs-scope: gutendocs check, gutendocs build (default dist/, --output, --include-drafts warning), inspecting dist/ locally (why file:// fails), staticFiles, and deploying dist/ to static hosts.
# docs-out-of-scope: Vendor-specific hosting walkthroughs for every cloud provider, or SEO/sitemap configuration.
title: Build and host
order: 80
seo:
  description: Validate a Gutendocs site with gutendocs check, export static HTML with gutendocs build, verify dist/ over local HTTP, add static/ root files, and deploy to any static host or CI pipeline.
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

Fix every error that the command reports and run it again. The command exits with code `0` when it finds no errors and with code `1` when it finds at least one error, so you can use the same command as a gate in a script or CI pipeline. Warnings do not change the exit code, but read them before you build.

## Build the static site

Run this command in your project folder:

```bash
gutendocs build
```

The build runs the same validation as `gutendocs check` first. If validation fails, the build stops and leaves your previous output unchanged. When validation passes, Gutendocs renders your published pages and writes the complete site to `dist/`.

The output contains one HTML file per page, along with its images and other assets. It also contains the search index, and it contains `sitemap.xml`, `robots.txt`, and RSS feeds when your configuration enables them. A rebuild replaces the previous output as a whole, so a page that you removed or unpublished disappears from `dist/` on the next build. Never edit files inside `dist/`, because the next build overwrites them.

You have two build options that matter for publishing:

- `gutendocs build --output site` writes the site to `site/` instead of `dist/`. You can also set the default output folder with `paths.output` in `gutendocs.json`.
- `gutendocs build --include-drafts` includes pages and posts with draft, pending, private, and future status. Use this option only to review unfinished work locally. Never upload output that you built with `--include-drafts`, because it contains content that a normal build leaves out.

For the full flag list, see [CLI](../reference/cli.md).

It is safe to run `gutendocs build` while `gutendocs edit` is open. The build reads the saved Markdown files and ignores unsaved edits in Gutenberg. Add `dist/` (or your custom output folder) and `.gutendocs/` to `.gitignore`, and deploy the output instead of committing it.

## Verify the build locally

Do not open pages in `dist/` by double-clicking them. Serve the folder over HTTP instead:

```bash
python3 -m http.server 8000 --directory dist
```

Open `http://localhost:8000/` in your browser. If Python is not available, use any other static file server that takes `dist/` as its document root.

The exported pages use root-relative paths such as `/assets/...` for styles, scripts, and images, and search loads its index from `/pagefind/`. A `file://` page has no site root, so those paths point at your file system root and fail, and browsers block the requests that search needs. The local preview in `gutendocs preview` cannot show you this problem, because it serves the site through WordPress rather than from the exported files.

Check these pages in the served output before you deploy:

1. Open the home page and follow links into a section.
2. Open a page with an image and confirm that the image loads.
3. Use the site search and open a result.
4. If your site uses redirect aliases, open a URL for a moved page and confirm that it opens the current page.
5. Open each root file that you added through `static/`, for example `http://localhost:8000/favicon.ico`.

## Add root files with static/

Some hosts and services expect a file at the root of your site, such as `favicon.ico` or a verification file. Put each such file in a `static/` folder at the root of your project and list its name in `staticFiles` in `gutendocs.json`:

```json
{
  "version": 1,
  "siteTitle": "My Docs",
  "staticFiles": ["favicon.ico"]
}
```

On build, Gutendocs copies each listed file unchanged to the root of `dist/`. List flat filenames only: no folders, no dotfiles, and no Markdown or PHP files. Gutendocs refuses names that it generates itself, such as `sitemap.xml`, `robots.txt`, `feed.xml`, `index.html`, and `404.html`, because the build writes those files or reserves those paths. If a listed file is missing from `static/`, the build stops with an error that names the file.

## Redirect moved pages

When you move a published page, add its old URL to `aliases` in the frontmatter of the page at its new location:

```yaml
---
title: Build and host
aliases: [/guides/publish/]
---
```

The build writes a small portable HTML page at the old URL in `dist/`. That page sends browsers to the new URL at once and contains a `noindex` tag, so search engines drop the old URL. Because the redirect is a plain HTML file, it works on every static host without server rules. Gutendocs writes redirects for published pages only.

## Deploy to a static host

Your host needs to serve static files over HTTPS and return the `index.html` inside a folder for folder URLs. No PHP, database, or WordPress install runs on the host. Upload the contents of `dist/`, not the `dist/` folder itself, to the document root of your site.

With `rsync`, preview the upload first. Replace `user@example.com` and `/var/www/example/` with your login and document root:

```bash
rsync -av --delete --dry-run dist/ user@example.com:/var/www/example/
```

Read the dry run output. `--delete` removes files in the document root that are not in `dist/`, which keeps moved and deleted pages from staying online. Only when the listed changes match what you expect, run the same command without `--dry-run`. Point `--delete` at a dedicated document root for this site; never point it at a folder that holds files from another site or from the host itself.

After the upload, open your public URL and repeat the local checks: the home page, a section page, an image, search, and one redirect. If a section page returns the host’s 404 page but the home page works, confirm that you uploaded the contents of `dist/` and that the host serves `index.html` for folder URLs.

## Build in CI

Run the same two commands in your pipeline, and deploy only when both pass:

```yaml
- run: gutendocs check
- run: gutendocs build
# Deploy dist/ to your static host here.
```

`gutendocs build` repeats the check, so the separate `gutendocs check` step gives your pipeline a clear validation stage before the longer build starts. Publish the `dist/` folder that the build step produced in that same job, and make sure the pipeline does not add `--include-drafts`. For canonical URLs and sitemap settings that a public build needs, see [SEO, sitemaps, and feeds](./seo-sitemaps-and-feeds.md).
