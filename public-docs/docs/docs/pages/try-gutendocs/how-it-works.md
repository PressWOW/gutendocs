---
# docs-goal: Explain the mental model: Markdown source of truth, ephemeral WordPress, static output, and save vs publish.
# docs-audience: Evaluators, writers, and developers
# docs-proficiency: beginner
title: How Gutendocs works
order: 10
parent: try-gutendocs/index
seo:
  description: Understand how Gutendocs keeps Markdown files as the source of truth, runs WordPress only locally, and outputs static HTML.
---

Gutendocs separates authoring from hosting so writers can use Gutenberg while developers and coding agents work on plain Markdown files in Git.

## Markdown files are the source of truth

Every page and post lives as a `.md` file with YAML frontmatter under `docs/`. There is no production database. When a writer edits a page in Gutenberg and saves, Gutendocs writes a minimal diff back to that Markdown file so untouched text, comments, and frontmatter formatting stay intact.

Developers and coding agents edit the exact same `.md` files directly. Because Gutendocs does not merge simultaneous edits, writers and developers take turns on the same file.

## WordPress runs locally and resets each session

When you run `gutendocs edit`, `gutendocs preview`, or `gutendocs build`, Gutendocs starts a local WordPress session using WordPress Playground and PHP-WASM. You do not need PHP, MySQL, or a hosted WordPress server. `gutendocs edit` and `gutendocs preview` share the same running local WordPress site.

Each session loads your Markdown files, `gutendocs.json`, and any project themes, plugins, or blocks into a fresh SQLite database. Database-only state such as WordPress options, Customizer settings, or Site Editor database overrides resets on the next run. Everything you want to keep lives in project files under Git.

## The output is static HTML

`gutendocs build` renders your site through WordPress, generates responsive image variants, builds a Pagefind search index, and writes plain static files to `dist/`. You can host `dist/` on any static web server without PHP or a database.

## Saving is not publishing

Gutendocs keeps three states separate:

- **Save in Gutenberg** updates the local Markdown file on disk. The **Publish** button in Gutenberg also saves the entry and marks it as published in the file. Neither action changes `dist/` or your live website.
- **Preview** opens the frontend (`/`) of your local WordPress site via `gutendocs preview`, WordPress **View**, or Gutenberg **Preview** (reusing the same local session as `gutendocs edit`, including saved drafts and private pages).
- **Build and publish**: `gutendocs build` is the single export command that writes static HTML to `dist/` (or `paths.output` / `--output <folder>`). Transfer that built folder to your host with `rsync` or your host uploader.

## Next steps

- Install Gutendocs and try a starter project in [Getting started](../getting-started/index.md).
- Learn visual editing and browser-only previews in [Edit in Gutenberg](../write-pages/edit-in-gutenberg.md).
- Review the Markdown format in [Authoring](../authoring/index.md).
- Export static HTML and upload it in [Publish your site](../run-your-site/publish-your-site.md).
