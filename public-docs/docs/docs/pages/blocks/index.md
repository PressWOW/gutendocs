---
# docs-goal: Explain how WordPress core blocks and Gutendocs blocks map to Markdown, directives, or block markup and index every block page.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: Content blocks
order: 30
parent: write-pages/index
seo:
  description: How WordPress core blocks and Gutendocs documentation blocks map to Markdown, directives, or block markup, plus a guide for each block.
---

Use WordPress core blocks alongside six built-in Gutendocs documentation blocks in Gutenberg. How Gutendocs writes a block into your `.md` file depends on whether Markdown has a plain form for it.

## How blocks save in Markdown

- **Plain Markdown (eight core blocks)**: [Paragraph](paragraph.md), [Heading](heading.md), [List](list.md), [Quote](quote.md), [Table](table.md), [Code](code.md), [Image](image.md), and [Separator](separator.md) save as plain Markdown. Adding Gutenberg-only styling (such as custom color or font size) saves that block as Gutenberg block markup so the styling is kept.
- **Core layout directives**: [Group](group.md) saves as `:::group`, [Columns](columns.md) as `::::columns` with `:::column`, and [Buttons](buttons.md) as `::button [Label](url)` standalone or inside `:::buttons`. Custom widths, colors, or other Gutenberg settings save as block markup.
- **Gutenberg block markup**: media blocks (other than plain Image) and styled layout blocks save as block comments (`<!-- wp:... --> ... <!-- /wp:... -->`). Single-tag containers such as Group and Column accept plain Markdown inside; compound blocks such as Cover, Details, and Media and text wrap inner content in nested block comments (such as `<!-- wp:paragraph -->`).
- **Gutendocs documentation blocks**: six built-in blocks save as colon directives (or a titled code fence for Enhanced code).

Synced patterns (`core/block` with a `ref`) and referenced navigation blocks (`core/navigation` with a `ref`) cannot save to Markdown because they reference database IDs; detach or replace them before clicking **Save**. Inline tooltips (`:tooltip[...]`) and internal comments (`:comment[...]`) are inline text formats rather than blocks; see [Authoring in Markdown](../authoring/index.md#inline-tooltips).

## Text and structure

- [Paragraph](paragraph.md) - Body text with inline formatting and links.
- [Heading](heading.md) - Section headings; H2 through H4 feed the table of contents.
- [List](list.md) - Bulleted and numbered lists, including nested items.
- [Quote](quote.md) - Blockquotes for citations and remarks.
- [Table](table.md) - Pipe tables with optional column alignment.
- [Code](code.md) - Plain fenced code blocks without a filename header.
- [Separator](separator.md) - Horizontal thematic break between sections.

## Media

- [Image](image.md) - Local images with alt text and responsive build output.
- [Gallery](gallery.md) - Grid of local images.
- [Audio](audio.md) - Local audio file with browser playback controls.
- [Video](video.md) - Local video file with browser playback controls.
- [Cover](cover.md) - Image or color banner with overlaid text.
- [File](file.md) - Download link and button for a local file.

## Layout

- [Group](group.md) - `:::group` container keeping related blocks together.
- [Columns](columns.md) - `::::columns` with `:::column` for side-by-side content.
- [Buttons](buttons.md) - `::button [Label](url)` for one link button, or `:::buttons` for a row.
- [Details](details.md) - Collapsible disclosure section with a summary line.
- [Spacer](spacer.md) - Empty vertical space between blocks.
- [Media and text](media-text.md) - Two-column pairing of a local image and text.

## Gutendocs documentation blocks

Container directives start at column 0 with at least three colons and close with the same colon count; outer nested containers need more colons.

- [Callout](callout.md) - `note`, `tip`, `warning`, and `danger` callout boxes.
- [Tabs](tabs.md) - Tabbed panels with optional synchronized selection keys.
- [Steps](steps.md) - Numbered procedure lists.
- [Cards](cards.md) - Linked navigation card grids.
- [Enhanced code](enhanced-code.md) - Code blocks with a filename header and copy button.
- [Version badge](since.md) - `since` version markers, standalone or inline.

For the full WordPress catalog, see the [WordPress core blocks reference](https://developer.wordpress.org/block-editor/reference-guides/core-blocks/). To build your own block under `blocks/<slug>/`, see [Create a custom block](../customize/create-a-custom-block.md).
