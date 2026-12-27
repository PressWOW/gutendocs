---
# docs-goal: Explain how Gutenberg core blocks and Gutendocs documentation blocks map to Markdown and index every block guide.
# docs-audience: Writers and developers
# docs-proficiency: beginner
title: Content blocks
order: 30
parent: write-pages/index
seo:
  description: Overview of Gutenberg core blocks and Gutendocs documentation blocks, how each maps to Markdown or block markup, and guides for individual blocks.
---

You can use the main WordPress core blocks in Gutenberg alongside six Gutendocs blocks built for documentation. How a block is stored in your `.md` file depends on whether Markdown has a lossless form for it.

## How blocks map to Markdown

- **Blocks stored as plain Markdown**: eight core blocks are stored as plain Markdown with no block comments: [Paragraph](paragraph.md), [Heading](heading.md), [List](list.md), [Quote](quote.md), [Table](table.md), [Code](code.md), [Image](image.md), and [Separator](separator.md). If you set custom styling on one of these blocks in Gutenberg, such as a font or a color, Gutendocs stores that block as block markup so the styling stays in the file.
- **Other Gutenberg core blocks**: layout and media blocks that have no plain Markdown equivalent (such as Group, Columns, Details, Cover, or Gallery) are saved as balanced Gutenberg block comments (`<!-- wp:... --> ... <!-- /wp:... -->`) in your `.md` file. Plain Markdown can still sit inside container blocks, and untouched blocks stay byte for byte as written. See [Authoring in Markdown](../authoring/index.md#markdown-and-gutenberg-blocks-together).
- **Gutendocs documentation blocks**: six built-in blocks ([Callout](callout.md), [Tabs](tabs.md), [Steps](steps.md), [Cards](cards.md), [Enhanced code](enhanced-code.md), and [Version badge](since.md)) map to short colon directives or titled code fences in Markdown.

For the full catalog of WordPress core blocks and their block settings, see the [WordPress core blocks reference](https://developer.wordpress.org/block-editor/reference-guides/core-blocks/). The subpages below cover the core blocks most used in documentation plus every built-in Gutendocs block.

:::warning[Unsupported blocks on save]
A synced pattern (`core/block`) with a `ref` and a navigation block (`core/navigation`) with a `ref` are not supported when saving from Gutenberg, because both point to content stored in the database outside your Markdown file. Remove the `ref` or replace the block before saving.
:::

## Text and structure

These seven core blocks are stored as plain Markdown.

- [Paragraph](paragraph.md) - Body text with inline formatting and links.
- [Heading](heading.md) - Section headings. Levels H2 through H4 appear in the on-page table of contents.
- [List](list.md) - Bulleted and numbered lists, including nested items.
- [Quote](quote.md) - Blockquotes for citations and highlighted remarks.
- [Table](table.md) - Pipe tables with optional column alignment.
- [Code](code.md) - Plain fenced code blocks without a filename header.
- [Separator](separator.md) - Horizontal thematic break between sections.

## Media

Image is stored as plain Markdown. The other media blocks are stored as Gutenberg block markup and use local files under `docs/`.

- [Image](image.md) - Local images with alt text and responsive build output.
- [Gallery](gallery.md) - Grid of local images.
- [Audio](audio.md) - Local audio file with browser playback controls.
- [Video](video.md) - Local video file with browser playback controls.
- [Cover](cover.md) - Image or color banner with overlaid text.
- [File](file.md) - Download link and button for a local file.

## Layout

Layout blocks have no plain Markdown equivalent and are stored as Gutenberg block comments in your `.md` file.

- [Group](group.md) - Container that groups related blocks together.
- [Columns](columns.md) - Multi-column horizontal layout.
- [Buttons](buttons.md) - One or more styled link buttons.
- [Details](details.md) - Collapsible disclosure section with a summary line.
- [Spacer](spacer.md) - Empty vertical space between blocks.
- [Media and text](media-text.md) - Two-column pairing of a local image and text.

## Gutendocs documentation blocks

These six blocks ship with Gutendocs and use short Markdown directives (or a titled code fence for Enhanced code). Directives start at column 0 with at least three colons and close with the same number of colons; nested directives use more colons on the outer container.

- [Callout](callout.md) - `note`, `tip`, `warning`, and `danger` callout boxes.
- [Tabs](tabs.md) - Tabbed panels with optional synchronized selection keys.
- [Steps](steps.md) - Numbered procedure lists.
- [Cards](cards.md) - Linked navigation card grids.
- [Enhanced code](enhanced-code.md) - Code blocks with a filename header and copy button.
- [Version badge](since.md) - `since` version markers, standalone or inline.

Need a block that is not listed here? Build a custom WordPress block in `blocks/<slug>/` with `block.json` and native WordPress rendering (`render.php` or `save()`). See [Extending Gutendocs](../extending/index.md#custom-blocks).
