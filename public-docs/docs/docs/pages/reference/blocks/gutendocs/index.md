---
# docs-prior-knowledge: Read Blocks overview or knows Gutendocs includes built-in documentation blocks.
# docs-task: Choose between the six Gutendocs documentation blocks.
# docs-goal: Open the reference page for the needed Gutendocs block.
# docs-scope: Short table listing the six Gutendocs blocks, their directive or fence syntax, and a one-sentence purpose for each.
# docs-out-of-scope: Full block examples or options.
title: Gutendocs blocks
order: 10
seo:
  description: Choose between the six Gutendocs documentation blocks - Callout, Cards, Enhanced code, Since, Steps, and Tabs - by syntax and purpose, and open the reference page for the block you need.
---

Gutendocs adds six blocks for documentation patterns that plain Markdown does not cover. Pick the block that fits the content you want to show.

| Block | Syntax in Markdown | Purpose |
| --- | --- | --- |
| [Callout](./callout.md) | `:::note`, `:::tip`, `:::warning`, or `:::danger` | Highlight a note, tip, warning, or danger message so readers notice it before they act. |
| [Cards](./cards.md) | `::::cards` with `:::card` children | Show a grid of linked or unlinked cards that readers can scan to choose a next page. |
| [Enhanced code](./enhanced-code.md) | A fenced code block with a language and `title="..."` | Show code with a filename bar and a copy button, so readers see which file the code belongs to. |
| [Since](./since.md) | `:::since {"version": "1.2.0"}` | Mark the Gutendocs version in which a feature became available. |
| [Steps](./steps.md) | `:::steps` around an ordered list | Format a numbered procedure with step styling that sets the sequence apart from body text. |
| [Tabs](./tabs.md) | `::::tabs` with `:::tab` children | Present alternatives, such as operating systems or package managers, in tabs instead of repeating the same instructions. |

Open a block name to read its full reference page, with an example, the Gutenberg controls, and its options and limits. For the four ways Gutendocs stores blocks in Markdown, see [Blocks](../index.md). For directive rules that apply across blocks, see [Markdown, directives, and markup](../../markdown-and-directives.md).
