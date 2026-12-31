---
# docs-prior-knowledge: Knows how to insert blocks in Gutenberg or edit a Markdown file in a Gutendocs project.
# docs-task: Display a grid of linked or unlinked navigation cards.
# docs-goal: Display a grid of linked or unlinked navigation cards.
# docs-scope: Fixed 6-section template with live example and current editor screenshot. ::::cards + :::card, required title, optional relative .md href, child restrictions.
# docs-out-of-scope: Installing Gutendocs, general Gutenberg basics, or unrelated blocks.
title: Cards
order: 20
seo:
  description: Use Cards and Card to show linked or unlinked navigation cards. Set a required title on each card and add an optional relative link.
---

## What it does

Cards (`gutendocs/cards`) groups Card blocks (`gutendocs/card`) into one set of navigation cards. Each card shows a title and a short description. Readers scan the titles and descriptions and open a card that has a link.

Use Cards on an overview page to link to several related pages. When a card only gives context and has no page to open, leave it unlinked.

## Example

::::cards
:::card {"title": "Callout", "href": "./callout.md"}
Highlight a note, tip, warning, or danger message.
:::
:::card {"title": "Tabs", "href": "./tabs.md"}
Show alternatives in tabs instead of repeating the same instructions.
:::
:::card {"title": "Steps", "href": "./steps.md"}
Format a numbered procedure with step styling.
:::
:::card[About this set]
These three cards link to sibling block pages. This card has a title and no link.
:::
::::

The editor screenshot shows a Cards block with two linked cards. The selected card shows the link button in its toolbar.

![Gutenberg editor with a Cards block that contains two linked cards titled Getting started and Configuration, with the link button selected in the card toolbar and the add button at the end of the first card](./assets/cards-editor.png)

## In Gutenberg

Insert **Cards** to add a set with one empty **Card**. Select a card and enter its title where the editor shows **Card title**, then enter a short description under the title.

To link the selected card, in the block toolbar, select the link button. WordPress labels the button **Add card link** when the card has no link and **Edit card link** when it has one. In the **Card link** field, enter the destination and select **Apply**. To remove the link, select the link button again and select **Remove**. The control clears the link and closes.

To add another card, select the **Cards** parent block and select the add (+) button inside the set. When you finish, select **Save**. The breadcrumb at the bottom of the editor shows **Page / Cards / Card** when you select a card, which helps you pick the parent block instead of a single card.

## In directive

Open the set with four colons as `::::cards` and add each card with three colons as `:::card`. Close each card with `:::` and close the set with `::::`. Start every directive at the beginning of a line.

For a linked card, add a space after `:::card` and write the attributes as one JSON object. The `title` value is the card heading and the `href` value is the destination. For an unlinked card, write the title in brackets and omit `href`.

This directive produces a linked card and an unlinked card. Replace the titles, descriptions, and `href` path with your own:

````markdown
::::cards
:::card {"title": "Callout", "href": "./callout.md"}
Highlight a note, tip, warning, or danger message.
:::
:::card[Release notes]
Read these notes before you upgrade.
:::
::::
````

Write an internal `href` as a relative `.md` path from the current file, as in `./callout.md`. Gutendocs validates that path when you run `gutendocs check` and rewrites it to the page URL when you preview or build the site. A card without `href` shows its title as plain text instead of a link.

## Options

The **Cards** block has no attributes of its own. Set the options on each **Card** child.

| Option | Required | Value |
| --- | --- | --- |
| `title` | Yes | Card heading in plain text. Write it as `:::card[Title]` for an unlinked card or as `"title"` in the JSON object. |
| `href` | No | Destination for the card title link. Use a relative `.md` path for a page in the project. |

The card body is the short description under the title. Keep it to one or two sentences so readers can compare cards without opening each page.

## Limits

`::::cards` accepts only `:::card` children directly inside it. Put paragraphs, lists, or other blocks inside a card, not directly between cards in the set.

Every card needs a `title`. A missing or empty title fails validation, and the JSON form needs valid JSON on the same line as `:::card`. Escape a closing bracket in a bracket title as `\]`.

An internal `href` must be a path to a file that exists. `gutendocs check` reports a relative `.md` path that does not resolve, so fix the path before you build.
