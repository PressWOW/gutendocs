---
# docs-prior-knowledge: None about Gutendocs.
# docs-task: Understand what Gutendocs does and find the right starting point in the documentation.
# docs-goal: Know how local Markdown files, the local Gutenberg editor, and static HTML output fit together, and go to Getting started, Guides, Reference, or Help.
# docs-scope: Plain explanation of what Gutendocs is, a short overview of the local-files-to-static-site workflow, and routed links to the four main documentation sections.
# docs-out-of-scope: Installation commands, tutorials, exhaustive feature lists, or marketing slogans.
title: Gutendocs documentation
navTitle: Home
seo:
  description: What Gutendocs is, how local Markdown files, Gutenberg, and static HTML output fit together, and where to start in the documentation.
---

Gutendocs is a static site generator that stores pages as local Markdown files and lets you edit them visually in Gutenberg.

Your Markdown files are the source of your site. You and your agents can edit those files directly in a code editor. When you want a visual editor, Gutendocs runs a local WordPress session so you can edit the same files in Gutenberg. Saving in Gutenberg writes the changes back to the Markdown file, so you do not import or export your content to switch between the two ways of editing.

## How a site goes from files to published pages

Working on a Gutendocs site involves three stages:

1. **Edit.** You change a page either as a Markdown file or in Gutenberg. Both methods work on the same local file.
2. **Preview.** You view the site in the local WordPress session to check the page before you publish it. The preview uses your saved files and does not create the published site.
3. **Build.** Gutendocs exports static HTML and assets, by default to `dist/`. You upload the contents of `dist/` to any static host, and the exported site does not need WordPress or PHP at runtime.

## Find your starting point

::::cards
:::card {"title": "Getting started", "href": "./getting-started/index.md"}
Install Gutendocs, create a starter project, and edit, preview, and build your first page.
:::
:::card {"title": "Guides", "href": "./guides/index.md"}
Work through one task at a time, such as editing in Gutenberg, organizing a site, or building and hosting.
:::
:::card {"title": "Reference", "href": "./reference/index.md"}
Look up exact commands, configuration keys, frontmatter fields, syntax, and block options.
:::
:::card {"title": "Help", "href": "./help/index.md"}
Find a fix for a problem, check what changed in a release, or read the license.
:::
::::
