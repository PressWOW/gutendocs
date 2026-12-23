---
title: Documentation your whole team can edit, stored as files in Git
order: 0
---

Gutendocs is a static documentation generator built on Markdown, WordPress, and Gutenberg. Your pages live as Markdown files in your repository. Anyone on the team can edit them visually in Gutenberg on their own machine, with no hosted editor or live WordPress server to maintain. When you build, Gutendocs writes static HTML that you can host anywhere.

![Diagram with three boxes: Markdown files in Git on the left, the Gutenberg editor and the gutendocs build in the middle, and static HTML on the right.](workflow.svg)

## Who Gutendocs is for

Gutendocs serves two groups that usually have to pick different tools:

- Mixed product and engineering teams, where developers and coding agents edit Markdown in Git while other team members prefer a visual editor.
- WordPress builders familiar with Gutenberg and block themes who want static documentation without running a WordPress server in production.

If your writers need Gutenberg, Gutendocs gives them the editor without a hosted WordPress site to maintain.

## Try it in two minutes

You need Node.js 24 or newer and Git. Gutendocs isn’t published on npm yet, so install it from the public GitHub repository:

```sh title="terminal.sh"
git clone https://github.com/PressWOW/gutendocs.git
cd gutendocs
npm ci
npm install --global .
cd ..
```

Keep the cloned `gutendocs` folder because the global install links to it. Then create a project and open the editor:

```sh title="start.sh"
gutendocs init my-docs
cd my-docs
gutendocs edit
```

`gutendocs edit` opens the local Gutenberg editor in your browser and signs you in automatically. Edit a page, save, and the change goes back to the Markdown file in your repository.

Build the site:

```sh title="build.sh"
gutendocs build
```

The first build fetches the current WordPress release and can take 35 to 60 seconds. By default, it writes the static site to `dist/`.

Preview the build over HTTP. Opening `dist/index.html` as a file breaks page links and search, so serve the folder:

```sh title="preview.sh"
python3 -m http.server -d dist
```

Open the local URL printed in your terminal (port 8000 by default for Python) and check the pages and search.

When the preview looks right, you can publish it. In `gutendocs.json` you define deploy targets: a local folder, or a server over `rsync` or `sftp`. The commands below use a local folder target named `local-copy`. [Configuration](https://docs.gutendocs.com/configuration/) shows how to define it. Start with a dry run before any remote upload:

```sh title="publish-dry-run.sh"
gutendocs deploy local-copy --dry-run
```

Once the dry run shows the changes you expect, deploy for real:

```sh title="publish.sh"
gutendocs deploy local-copy
```

See [Getting started](https://docs.gutendocs.com/getting-started/) for the full walkthrough.

## What you get

::::cards
:::card {"title":"Markdown in Git","href":"https://docs.gutendocs.com/authoring/"}
Every page is a `.md` file with YAML frontmatter for page metadata. You review documentation in the same pull requests as code.
:::
:::card {"title":"Visual editing in Gutenberg","href":"https://docs.gutendocs.com/getting-started/"}
Run `gutendocs edit` and writers get the full Gutenberg editor locally. Saving writes back to the Markdown files in your repository.
:::
:::card {"title":"Static HTML output","href":"https://docs.gutendocs.com/getting-started/first-build/"}
The build produces HTML, responsive images with `srcset`, and Pagefind search. There’s no database and no PHP runtime on the server that hosts your docs.
:::
:::card {"title":"Blocks made for docs","href":"https://docs.gutendocs.com/blocks/"}
Callouts, tabs, code blocks with a filename and copy button, steps, cards, and version badges are included. The documentation shows each one live on its Built-in blocks page.
:::
::::

:::note[One source of truth]
Markdown files in Git are authoritative. The editor is a view of those files, not a second copy of your content, so your docs never drift between a database and your repository.
:::

## Source-available, with the terms in plain language

Gutendocs is source-available, not OSI-approved open source. The core is licensed under the Business Source License 1.1 (BSL 1.1). It’s free for individuals using Gutendocs for personal or non-commercial projects, for registered non-profit organizations, and for commercial organizations that, including affiliates under common control, have less than EUR 1,000,000 in annual revenue and fewer than 10 employees. In all cases, the free license doesn’t cover offering Gutendocs itself as a competing hosted or managed service. Each release converts to Apache-2.0 three years after its release date. The thin PHP layer that talks to WordPress sits in its own folder under GPL-2.0-or-later.

Larger organizations need a commercial license, and paid support is available. The [Licensing](licensing.md) page explains the exact split and who needs which license.

## Where to go next

- Read the documentation at [docs.gutendocs.com](https://docs.gutendocs.com).
- Get the source and file issues at [github.com/PressWOW/gutendocs](https://github.com/PressWOW/gutendocs).
