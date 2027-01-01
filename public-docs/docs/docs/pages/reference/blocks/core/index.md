---
# docs-prior-knowledge: Read Blocks overview or knows Gutenberg core blocks.
# docs-task: Find the reference page for one of the 19 documented WordPress core blocks.
# docs-goal: See how Gutendocs stores each documented core block and open its reference page.
# docs-scope: Compact table listing all 19 documented core blocks grouped by storage form, plus a link to the WordPress Core Blocks Reference.
# docs-out-of-scope: Full block examples or options.
title: WordPress core blocks
order: 20
seo:
  description: Find the reference page for each of the 19 documented WordPress core blocks and see whether Gutendocs stores it as Markdown, a layout directive, or block markup.
---

Gutendocs documents 19 WordPress core blocks. Each block in the tables on this page links to its reference page, which gives an example, the Gutenberg controls, the exact stored form, options, and limits.

How Gutendocs stores a block depends on the block. Most text and media blocks stay as plain Markdown. Three layout blocks use a Gutendocs directive with default settings. The remaining blocks keep their Gutenberg block markup in the Markdown file.

## Plain Markdown

You write these blocks as ordinary Markdown, and Gutendocs maps them to the matching core block when you open the page in Gutenberg.

| Block | Stored as | Use it for |
| --- | --- | --- |
| [Paragraph](./paragraph.md) | `core/paragraph` | Body text with inline formatting |
| [Heading](./heading.md) | `core/heading` | Section headings and anchors |
| [List](./list.md) | `core/list` | Bulleted, numbered, and nested lists |
| [Quote](./quote.md) | `core/quote` | Block quotations |
| [Table](./table.md) | `core/table` | Data in rows and columns |
| [Code](./code.md) | `core/code` | Code snippets without a filename bar |
| [Image](./image.md) | `core/image` | A local image with alt text |
| [Separator](./separator.md) | `core/separator` | A horizontal rule between sections |

## Core layout directives

You write these blocks with a Gutendocs directive. The directive maps to the core block with its default settings. When a block needs non-default settings or styles, its reference page shows the block markup form instead.

| Block | Stored as | Use it for |
| --- | --- | --- |
| [Group](./group.md) | `:::group` (`core/group`) | Wrapping related blocks in one container |
| [Columns](./columns.md) | `::::columns` with `:::column` (`core/columns`, `core/column`) | Placing short blocks side by side |
| [Buttons](./buttons.md) | `::button` and `:::buttons` (`core/button`, `core/buttons`) | One or more link buttons |

## Gutenberg block markup

You store these blocks as Gutenberg block markup (`<!-- wp:... -->` comments) directly in the Markdown file because they have no plain Markdown or directive form.

| Block | Stored as | Use it for |
| --- | --- | --- |
| [Audio](./audio.md) | `core/audio` | A local audio clip with a browser player |
| [Cover](./cover.md) | `core/cover` | Text over a local background image |
| [Details](./details.md) | `core/details` | Optional detail in a collapsible section |
| [File](./file.md) | `core/file` | A local file download with a button |
| [Gallery](./gallery.md) | `core/gallery` | A grid of related local images |
| [Media and text](./media-text.md) | `core/media-text` | A local image beside text |
| [Spacer](./spacer.md) | `core/spacer` | Controlled vertical space between blocks |
| [Video](./video.md) | `core/video` | A local video or screencast |

## Other WordPress core blocks

Synced patterns (`core/block`) reference non-public Markdown files under `docs/patterns/` with a relative `.md` path in `ref`. Navigation blocks (`core/navigation`) store their items inline without a `ref` attribute, and numeric database `ref` IDs fail validation. For the full syntax and validation rules, see [Synced patterns and navigation blocks](../../markdown-and-directives.md#synced-patterns-and-navigation-blocks).

WordPress ships more core blocks than the 19 documented here. For blocks without a Gutendocs reference page, see the [WordPress Core Blocks Reference](https://developer.wordpress.org/block-editor/reference-guides/core-blocks/). Gutendocs has not verified those blocks, so before you rely on a block, test it in a draft page and run `gutendocs check`.
