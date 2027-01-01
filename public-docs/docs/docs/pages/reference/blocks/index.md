---
# docs-prior-knowledge: Knows how to edit pages in Gutenberg or Markdown.
# docs-task: Understand how Gutendocs stores blocks in Markdown and locate a specific block reference page.
# docs-goal: Distinguish the four storage forms, know how synced patterns and navigation blocks are stored, and jump to either Gutendocs blocks or WordPress core blocks.
# docs-scope: Storage-mode overview table, synced patterns and navigation blocks note, summary tables linking to Gutendocs blocks (6) and WordPress core blocks (19), and a link to the WordPress Core Blocks Reference.
# docs-out-of-scope: Detailed options for individual blocks.
title: Blocks
order: 50
seo:
  description: Compare the four ways Gutendocs stores blocks in Markdown, see how synced patterns and navigation blocks are stored, and open the reference page for a Gutendocs or WordPress core block.
---

Gutendocs stores each supported block in a Markdown file, and the form depends on the block. Most content uses plain Markdown. Documentation blocks and a few layout blocks use short Gutendocs directives. The remaining blocks use Gutenberg block markup, which is the HTML comment form that Gutenberg itself writes.

For complete syntax, nesting, and escaping rules, see [Markdown, directives, and markup](../markdown-and-directives.md).

## Synced patterns and navigation blocks

Gutendocs stores synced patterns (`core/block`) as non-public Markdown files under `docs/patterns/`. A page embeds a pattern with a relative `.md` path in `ref`, such as `<!-- wp:block {"ref":"../patterns/cta.md"} /-->`. Gutendocs never stores a numeric database ID for a synced pattern.

Navigation blocks (`core/navigation`) store their items inline in block markup and have no `ref` attribute. Internal links in a navigation block use relative `.md` paths. To reuse the same menu across pages or templates, place the navigation block in a synced pattern or in a theme template part.

A numeric database `ref` ID fails validation on save and in `gutendocs check`. For full syntax and validation rules, see [Synced patterns and navigation blocks](../markdown-and-directives.md#synced-patterns-and-navigation-blocks).

## Block storage forms

Plain Markdown covers most body content, and directives cover the documentation blocks and three layout blocks. Gutenberg block markup covers the remaining documented blocks:

| Storage form | What you write | Blocks that use it | Read next |
| --- | --- | --- | --- |
| Plain Markdown | Paragraphs, `##` headings, lists, quotes, pipe tables, fenced code, images, and `---` | [Paragraph](./core/paragraph.md), [Heading](./core/heading.md), [List](./core/list.md), [Quote](./core/quote.md), [Table](./core/table.md), [Code](./core/code.md), [Image](./core/image.md), and [Separator](./core/separator.md) | [Markdown, directives, and markup](../markdown-and-directives.md) |
| Gutendocs directives | A colon directive such as `:::note`, `::::tabs`, or a fenced code block with a language and a `title="..."` | [Callout](./gutendocs/callout.md), [Cards](./gutendocs/cards.md), [Enhanced code](./gutendocs/enhanced-code.md), [Since](./gutendocs/since.md), [Steps](./gutendocs/steps.md), and [Tabs](./gutendocs/tabs.md) | [Gutendocs blocks](./gutendocs/index.md) |
| Core layout directives | A reserved colon directive such as `:::group`, `::::columns`, or `::button` with default settings | [Group](./core/group.md), [Columns](./core/columns.md), and [Buttons](./core/buttons.md) | [Markdown, directives, and markup](../markdown-and-directives.md) |
| Gutenberg block markup | The original `<!-- wp:... -->` comments with the block HTML | [Audio](./core/audio.md), [Cover](./core/cover.md), [Details](./core/details.md), [File](./core/file.md), [Gallery](./core/gallery.md), [Media and text](./core/media-text.md), [Spacer](./core/spacer.md), and [Video](./core/video.md) | [WordPress core blocks](./core/index.md) |

A block uses Gutenberg block markup instead of Markdown or a directive when you add a Gutenberg-only setting. A Quote with a citation, an Image with a set size or a caption, and a Group with a flex layout or custom colors all use Gutenberg block markup, because the simpler form has nowhere to store those settings. Each block reference page shows its exact switch point.

## Gutendocs blocks

Six Gutendocs blocks cover notes, navigation cards, code, version marks, procedures, and tabbed alternatives. Each one uses a directive or a marked code fence:

| Block | Syntax | Purpose |
| --- | --- | --- |
| [Callout](./gutendocs/callout.md) | `:::note`, `:::tip`, `:::warning`, or `:::danger` | Highlight a note, tip, warning, or danger message. |
| [Cards](./gutendocs/cards.md) | `::::cards` with `:::card` children | Show a grid of linked or unlinked navigation cards. |
| [Enhanced code](./gutendocs/enhanced-code.md) | A fenced code block with a language and `title="..."` | Show code with a filename bar and a copy button. |
| [Since](./gutendocs/since.md) | `:::since {"version": "1.2.0"}` | Mark the version in which a feature arrived. |
| [Steps](./gutendocs/steps.md) | `:::steps` around one ordered list | Format a numbered procedure with step styling. |
| [Tabs](./gutendocs/tabs.md) | `::::tabs` with `:::tab` children | Present tabbed alternatives, such as operating systems or package managers. |

To compare the six blocks before you choose one, see [Gutendocs blocks](./gutendocs/index.md).

## WordPress core blocks

Gutendocs documents 19 WordPress core blocks, and they split across plain Markdown, core layout directives, and Gutenberg block markup:

| Block | Storage form | Purpose |
| --- | --- | --- |
| [Audio](./core/audio.md) | Gutenberg block markup | Embed a local audio clip with a browser player. |
| [Buttons](./core/buttons.md) | Core layout directive | Add one or more styled link buttons. |
| [Code](./core/code.md) | Plain Markdown | Show a plain code snippet without a filename bar. |
| [Columns](./core/columns.md) | Core layout directive | Place short content blocks side by side. |
| [Cover](./core/cover.md) | Gutenberg block markup | Create a banner with text over a local background image. |
| [Details](./core/details.md) | Gutenberg block markup | Hide optional detail inside a collapsible disclosure. |
| [File](./core/file.md) | Gutenberg block markup | Offer a local file download with a download button. |
| [Gallery](./core/gallery.md) | Gutenberg block markup | Display a grid of related local images. |
| [Group](./core/group.md) | Core layout directive | Wrap related blocks in one layout container. |
| [Heading](./core/heading.md) | Plain Markdown | Structure page sections with headings and anchors. |
| [Image](./core/image.md) | Plain Markdown | Insert a local image with alt text and an optional caption. |
| [List](./core/list.md) | Plain Markdown | Create unordered, ordered, and nested lists. |
| [Media and text](./core/media-text.md) | Gutenberg block markup | Place a local image beside explanatory text. |
| [Paragraph](./core/paragraph.md) | Plain Markdown | Write standard body text with inline formatting. |
| [Quote](./core/quote.md) | Plain Markdown | Format a block quotation, with an optional citation in Gutenberg block markup. |
| [Separator](./core/separator.md) | Plain Markdown | Insert a horizontal rule between sections. |
| [Spacer](./core/spacer.md) | Gutenberg block markup | Add controlled vertical space between blocks. |
| [Table](./core/table.md) | Plain Markdown | Present structured data in rows and columns. |
| [Video](./core/video.md) | Gutenberg block markup | Embed a local video or screencast. |

To see the same blocks grouped only by storage form, see [WordPress core blocks](./core/index.md).

WordPress ships many more core blocks than the 19 documented here, and Gutendocs has not verified every other core block in a Markdown file. Before you rely on an undocumented block, test it with `gutendocs check`. For the full list, see the [WordPress Core Blocks Reference](https://developer.wordpress.org/block-editor/reference-guides/core-blocks/).
