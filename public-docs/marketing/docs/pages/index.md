---
title: Documentation your whole team can edit, stored as files in Git
order: 0
---

Gutendocs is a static documentation generator built on Markdown, WordPress, and Gutenberg. Your pages live as Markdown files in your repository. Anyone on the team can edit them visually in the Gutenberg block editor, on their own machine, without a hosted editor or a live WordPress server to maintain. When you build, Gutendocs writes plain static HTML that you can host anywhere.

![Diagram with three boxes: Markdown files in Git on the left, the Gutenberg editor and the gutendocs build in the middle, and static HTML on the right.](workflow.svg)

## Who Gutendocs is for

Gutendocs serves two groups that usually have to pick different tools:

- Mixed product and engineering teams, where developers and coding agents edit Markdown in Git while product managers, marketers, and writers prefer a visual editor.
- WordPress builders who already know Gutenberg and block themes and want static documentation without running a WordPress server in production.

If you write every page yourself in a text editor and never need a visual editor, a plain Markdown generator may be enough. If your writers need Gutenberg, Gutendocs is the part that was missing.

## Try it in two minutes

You need Node.js 24 or newer. Then:

```sh title="terminal.sh"
npm install --global @presswow/gutendocs
gutendocs init my-docs
cd my-docs
gutendocs edit
```

`gutendocs edit` opens the local Gutenberg editor in your browser, already logged in. Edit a page, save, and the change lands back in the Markdown file in your repository. When you are ready to publish:

```sh title="publish.sh"
gutendocs build
gutendocs deploy live
```

`gutendocs build` writes the static site to `dist/` by default. `gutendocs deploy` uploads a target you define in `gutendocs.json`, for example over `rsync` or `sftp`. See [Getting Started](https://docs.gutendocs.com/getting-started/) for the full walkthrough.

## What you get

::::cards
:::card {"title":"Markdown in Git","href":"https://docs.gutendocs.com/authoring/"}
Every page is a `.md` file with YAML frontmatter for its title, order, parent page, and status. You review documentation changes in the same pull requests as code changes.
:::
:::card {"title":"Visual editing in Gutenberg","href":"https://docs.gutendocs.com/getting-started/"}
Run `gutendocs edit` and writers get the real block editor locally. Saving writes back to the Markdown files, so there is one source of truth and it is in your repository.
:::
:::card {"title":"Static HTML output","href":"https://docs.gutendocs.com/getting-started/"}
The build produces plain HTML, responsive images with `srcset`, and Pagefind search. There is no database and no PHP runtime on the server that hosts your docs.
:::
:::card {"title":"Blocks made for docs","href":"https://docs.gutendocs.com/blocks/"}
Callouts, tabs, code blocks with a filename and copy button, steps, cards, and version badges ship built in. The documentation shows each one live on its Built-in Blocks page.
:::
::::

:::note[One source of truth]
Markdown files in Git are authoritative. The editor is a view on those files, not a second copy of your content, so your docs never drift between a database and your repository.
:::

## Source-available, with the terms in plain language

Gutendocs is source-available, not OSI-approved open source. The core is licensed under the Business Source License 1.1 (BSL 1.1). It is free for individuals, non-profits, and commercial organizations with under EUR 1,000,000 in annual revenue and fewer than 10 employees. The one thing the free grant does not cover is offering Gutendocs itself as a competing hosted or managed service. Each release converts to Apache-2.0 three years after its release date. The thin PHP layer that talks to WordPress sits in its own directory under GPL-2.0-or-later.

Larger organizations need a commercial license, and paid support is available. The exact split and who needs what is on the [Licensing](licensing.md) page.

## Where to go next

- Read the documentation at [docs.gutendocs.com](https://docs.gutendocs.com).
- Get the source and file issues at [github.com/PressWOW/gutendocs](https://github.com/PressWOW/gutendocs).
