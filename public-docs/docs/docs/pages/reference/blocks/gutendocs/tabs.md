---
# docs-prior-knowledge: Knows how to insert blocks in Gutenberg or edit a Markdown file in a Gutendocs project.
# docs-task: Present tabbed alternatives such as operating systems or package managers.
# docs-goal: Present tabbed alternatives such as operating systems or package managers.
# docs-scope: Fixed 6-section template with live example and current editor screenshot. ::::tabs + :::tab, required label, optional key sync across tab groups.
# docs-out-of-scope: Installing Gutendocs, general Gutenberg basics, or unrelated blocks.
title: Tabs
order: 60
seo:
  description: Present alternatives with the Gutendocs Tabs block. Set a required label on each tab and use an optional sync key to link tab groups.
---

## What it does

The Tabs block (`gutendocs/tabs`) shows one panel at a time from a set of Tab blocks (`gutendocs/tab`). Each tab has a label in a row at the top, and readers select a label to read the panel for that choice.

When the same task changes by choice, such as an operating system or a package manager, use Tabs. Write the shared steps outside the block, and put only the part that changes inside each panel. Readers can move between tabs with a pointer or with the ArrowLeft, ArrowRight, Home, and End keys.

## Example

::::tabs
:::tab {"label": "macOS", "key": "macos"}
Open Terminal and run `gutendocs edit`.
:::
:::tab {"label": "Linux", "key": "linux"}
In your terminal, run `gutendocs edit`.
:::
:::tab {"label": "Windows", "key": "windows"}
From PowerShell, run `gutendocs edit`.
:::
::::

The editor screenshot shows the same kind of set. The macOS tab is selected, and the **Block** settings sidebar shows the sync key for that tab:

![Gutenberg editor with a Tabs block that has macOS, Windows, and Linux tabs, with macOS selected and the panel text Run gutendocs edit in Terminal. The Block settings sidebar shows Tab settings with the Sync key field set to macos, and the breadcrumb at the bottom reads Page, Tabs, and Tab.](./assets/tabs-editor.png)

## In Gutenberg

Follow these steps to add a Tabs block in Gutenberg:

1. Place the cursor where the alternatives belong.
2. Open the block inserter, search for **Tabs**, and select it. A set appears with **Tab 1** and **Tab 2**.
3. Select a tab label and enter the label for that choice, such as macOS.
4. Enter the content for that choice in the panel under the label row. Add paragraphs, lists, code, or other blocks inside the panel as needed.
5. In the label row, select the **+** button to add another tab, then set its label and panel content.
6. Optional: Select the Tab block for that choice.
7. Optional: In the **Block** settings sidebar, enter a value in the **Sync key** field under **Tab settings** to set a sync key.
8. Select **Save**.

Select the tab label to work on that panel. The breadcrumb at the bottom of the editor reads **Page / Tabs / Tab** when you select a Tab block. Use the breadcrumb to select the parent Tabs block or one Tab block.

When you save, Gutendocs writes the set back as a `::::tabs` directive with one `:::tab` directive for each tab.

## In directive

Open the set with four colons as `::::tabs`. Add each tab with three colons as `:::tab`, write the tab content, close the tab with `:::`, and close the set with `::::`. Start every directive at the beginning of a line.

Write the attributes for each tab as a JSON object after one space. Set `label` to the text that readers select. This example has the same three tabs as the live example:

````markdown
::::tabs
:::tab {"label": "macOS", "key": "macos"}
Open Terminal and run `gutendocs edit`.
:::
:::tab {"label": "Linux", "key": "linux"}
In your terminal, run `gutendocs edit`.
:::
:::tab {"label": "Windows", "key": "windows"}
From PowerShell, run `gutendocs edit`.
:::
::::
````

Use double quotes in the JSON object and keep the object on one line. A malformed JSON object fails `gutendocs check`.

When readers should switch every set with one selection, give matching tabs in different sets the same `key`. For example, set `"key": "npm"` on the npm tab in an install set and on the npm tab in a build set. When a reader selects one of those tabs, the other set shows its npm panel, and the site remembers that choice on the page. Tabs without a `key` still match when their labels are the same.

To nest Tabs inside another container directive, give the outer directive more colons than the `::::tabs` directive, as the directive rules in [Markdown, directives, and markup](../../markdown-and-directives.md) describe.

## Options

The **Tabs** block has no attributes of its own. Set the options on each **Tab** child.

| Option | Required | In a directive | In Gutenberg |
| --- | --- | --- | --- |
| `label` | Yes | `"label"` in the JSON object after `:::tab` | Tab label in the label row |
| `key` | No | `"key"` in the same JSON object | **Sync key** field under **Tab settings** in the **Block** settings sidebar |

Use a short `key` that names the choice, such as `macos`, `linux`, `windows`, `npm`, or `pnpm`. Use the same spelling in every set that should switch together.

The panel content is not an option. It is the content inside one `:::tab` directive, where you write the instructions for that choice.

## Limits

The Tabs block has these limits:

- `::::tabs` accepts only `:::tab` children directly inside it. Put paragraphs, lists, code, and other content inside a tab, not directly between tabs in the set.
- A `:::tab` block belongs only inside `::::tabs`. It has no use as a standalone block.
- Every tab needs a `label`. A missing or empty label fails validation, so set the label before you run `gutendocs check`.
- Readers see one panel at a time. The page shows the first tab unless a remembered choice from another set on the page matches. Do not put required shared steps inside only one panel, because readers who pick another tab miss them.
- A sync `key` links choices across tab sets on the same page. It does not link tabs on different pages, and it does not change the labels that readers see.
