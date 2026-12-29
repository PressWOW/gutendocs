---
# docs-goal: Show how to use Gutendocs Cards blocks (cards and card) for linked navigation grids in Gutenberg and directives.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: Cards
order: 230
seo:
  description: Use the Gutendocs Cards block (gutendocs/cards and gutendocs/card) to build linked card grids in Gutenberg and Markdown directives.
---

## What it is for

Use **Cards** (`gutendocs/cards`) with nested **Card** items (`gutendocs/card`) on overview pages to link related guides with a short summary on each card.

## Example

::::cards
:::card {"title":"Getting started","href":"../../getting-started/index.md"}
Install, create a starter project, and make your first edit.
:::
:::card {"title":"Configuration","href":"../../look-it-up/configuration/index.md"}
Every field in `gutendocs.json`, with defaults and limits.
:::
::::

## In Gutenberg

Click `+` to insert **Cards**, click `+` inside it to add **Card** items, enter each card's title and short summary, set its destination link with the link control in the toolbar, and click **Save**.

![Gutenberg editor with a Cards block showing linked Getting started and Configuration cards side by side, the link button in the toolbar, and the add-card control.](cards-editor.png)

[Open full-size Cards editor screenshot](cards-editor.png)

## In Markdown

Open `cards` with four colons (`::::cards`) and nest three-colon `:::card` directives inside it. This Markdown produces the two cards above:

````md title="cards.md"
::::cards
:::card {"title":"Getting started","href":"../../getting-started/index.md"}
Install, create a starter project, and make your first edit.
:::
:::card {"title":"Configuration","href":"../../look-it-up/configuration/index.md"}
Every field in `gutendocs.json`, with defaults and limits.
:::
::::
````

## Options

- `title` (required on each `card`): heading at the top of the card. For an unlinked card, you can use bracket shorthand: `:::card[Card title]`.
- `href` (optional on each `card`): relative `.md` path (checked by `gutendocs check` and rewritten by `gutendocs build`) or external URL.

## Limits

`::::cards` accepts only `:::card` blocks directly inside it. Keep card descriptions to one or two sentences so rows stay balanced.
