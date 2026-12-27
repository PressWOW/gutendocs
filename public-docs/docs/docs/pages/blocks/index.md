---
# docs-goal: Explain how blocks map to Markdown, directives, or block markup and index every core and Gutendocs block page.
# docs-audience: Single reader
# docs-proficiency: Beginner to Gutendocs
title: Content blocks
order: 30
parent: write-pages/index
seo:
  description: How WordPress core blocks and Gutendocs documentation blocks map to Markdown or block markup, plus a guide for each block.
---

Use WordPress core blocks alongside six Gutendocs documentation blocks in Gutenberg. How Gutendocs stores a block in your `.md` file depends on whether Markdown has a plain form for it.

Inline tooltips (`:tooltip[...]`) and internal comments (`:comment[...]`) are inline text formats rather than blocks; see [Authoring in Markdown](../authoring/index.md#inline-tooltips).

## How blocks map to Markdown

- **Plain Markdown (eight core blocks)**: [Paragraph](paragraph.md), [Heading](heading.md), [List](list.md), [Quote](quote.md), [Table](table.md), [Code](code.md), [Image](image.md), and [Separator](separator.md) save as plain Markdown with no block comments. Adding Gutenberg-only styling (such as custom color or font) switches that block to block markup so the styling is preserved.
- **Markdown directives for core layout blocks**: [Group](group.md) writes as `:::group`, [Columns](columns.md) as `::::columns` with `:::column` inside, and [Buttons](buttons.md) as `::button [Label](url)` on its own or several `::button` lines inside `:::buttons`. These forms cover the default settings only. A group, column, or button with set widths, colors, an **Outline** style, or other Gutenberg settings keeps its block markup so nothing is lost on save.
- **Gutenberg block markup**: media blocks and styled layout blocks save as balanced block comments (`<!-- wp:... --> ... <!-- /wp:... -->`). Inner Markdown stays editable inside container blocks, and untouched blocks keep their exact bytes. See [Authoring in Markdown](../authoring/index.md#markdown-and-gutenberg-blocks-together).
- **Gutendocs documentation blocks**: six built-in blocks map to short colon directives or a titled code fence.

The pages below cover the core blocks documented for Gutendocs plus all six built-in blocks. For the wider catalog of WordPress core blocks, see the [WordPress core blocks reference](https://developer.wordpress.org/block-editor/reference-guides/core-blocks/).

:::warning[Unsupported blocks on save]
Synced patterns (`core/block`) with a `ref` and navigation blocks (`core/navigation`) with a `ref` are not supported when saving from Gutenberg because they reference database content outside your Markdown file. Remove the `ref` or replace the block before saving.
:::

## Text and structure

These seven core blocks save as plain Markdown:

- [Paragraph](paragraph.md) - Body text with inline formatting and links.
- [Heading](heading.md) - Section headings; H2 through H4 feed the table of contents.
- [List](list.md) - Bulleted and numbered lists, including nested lists.
- [Quote](quote.md) - Blockquotes for citations and highlighted remarks.
- [Table](table.md) - Pipe tables with optional column alignment.
- [Code](code.md) - Plain fenced code blocks without a filename header.
- [Separator](separator.md) - Horizontal thematic break between sections.

## Media

Image saves as plain Markdown. The other media blocks save as Gutenberg block markup and reference local files under `docs/`.

- [Image](image.md) - Local images with alt text and responsive build output.
- [Gallery](gallery.md) - Grid of local images.
- [Audio](audio.md) - Local audio file with browser playback controls.
- [Video](video.md) - Local video file with browser playback controls.
- [Cover](cover.md) - Image or color banner with overlaid text.
- [File](file.md) - Download link and button for a local file.

## Layout

Group, Columns, and Buttons write as Markdown directives with default settings and as Gutenberg block markup when you set widths, colors, or other styles. The remaining layout blocks save as block comments:

- [Group](group.md) - `:::group` container that groups related blocks together.
- [Columns](columns.md) - `::::columns` with `:::column` for side-by-side content.
- [Buttons](buttons.md) - `::button [Label](url)` for one linked button, or `:::buttons` for a row of buttons.
- [Details](details.md) - Collapsible disclosure section with a summary line.
- [Spacer](spacer.md) - Empty vertical space between blocks.
- [Media and text](media-text.md) - Two-column pairing of a local image and text.

## Gutendocs documentation blocks

These six built-in blocks use colon directives (or a titled code fence for Enhanced code). Container directives start at column 0 with at least three colons and close with the same colon count; outer nested containers need more colons. The core layout directives follow the same rule, except `::button`, which is a single line with two colons.

- [Callout](callout.md) - `note`, `tip`, `warning`, and `danger` callout boxes.
- [Tabs](tabs.md) - Tabbed panels with optional synchronized selection keys.
- [Steps](steps.md) - Numbered procedure lists.
- [Cards](cards.md) - Linked navigation card grids.
- [Enhanced code](enhanced-code.md) - Code blocks with a filename header and copy button.
- [Version badge](since.md) - `since` version markers, standalone or inline.

To add your own block in `blocks/<slug>/` with `block.json` and native WordPress rendering, see [Create a custom block](../customize/create-a-custom-block.md) and [Extending Gutendocs](../extending/index.md#custom-blocks).
