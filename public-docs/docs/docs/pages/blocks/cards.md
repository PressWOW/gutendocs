---
# docs-goal: Show how to use Gutendocs Cards blocks (cards and card) for linked navigation grids in Gutenberg and directives.
# docs-audience: Writers and developers
# docs-proficiency: beginner
title: Cards
order: 230
parent: blocks/index
seo:
  description: Use the Gutendocs Cards block (gutendocs/cards and gutendocs/card) to build linked card grids in Gutenberg and Markdown directives.
---

## What it is for

Use the Cards block (`gutendocs/cards`) with nested Card items (`gutendocs/card`) on landing pages or overview sections to link readers to related guides with a short description on each card.

## Example

::::cards
:::card {"title":"Getting started","href":"../getting-started/index.md"}
Install, create a project, and make your first edit.
:::
:::card {"title":"Configuration","href":"../configuration/index.md"}
Every field in `gutendocs.json`, with defaults and limits.
:::
:::card {"title":"Authoring in Markdown","href":"../authoring/index.md"}
Folders, links, moves, and disk-change refreshes.
:::
:::card {"title":"Extending Gutendocs","href":"../extending/index.md"}
Your own blocks, themes, plugins, and deploy adapters.
:::
::::

## In Gutenberg

Insert a **Cards** block with `+`, add **Card** items inside it, fill in each card's **Title** and optional link (`href`), and write a brief summary paragraph inside the card body.

## In Markdown

Open `cards` with four colons (`::::cards`) and nest three-colon `:::card` directives inside it:

````md title="cards.md"
::::cards
:::card {"title":"Getting started","href":"../getting-started/index.md"}
Install, create a project, and make your first edit.
:::
::::
````

## Options

- `title` (required on each `card`): heading shown at the top of the card. You can also write a card without a link using compact title syntax: `:::card[Card title]`.
- `href` (optional on each `card`): relative `.md` path or external URL. Relative `.md` links are validated by `gutendocs check` and rewritten to final URLs by `gutendocs build`.

## Limits

- `cards` allows only `card` children directly inside it.
- Keep card body text short (one or two sentences) so cards stay balanced across rows.
