---
# docs-prior-knowledge: Knows how to insert blocks in Gutenberg or edit a Markdown file in a Gutendocs project.
# docs-task: Format a numbered procedure with step styling.
# docs-goal: Format a numbered procedure with step styling.
# docs-scope: Fixed 6-section template with live example and current editor screenshot. :::steps wrapping a single ordered Markdown list, single-list limit.
# docs-out-of-scope: Installing Gutendocs, general Gutenberg basics, or unrelated blocks.
title: Steps
order: 50
seo:
  description: Format a numbered procedure with the Gutendocs Steps block, using the steps directive around a single ordered list in Markdown or Gutenberg.
---

## What it does

The Steps block (`gutendocs/steps`) wraps one ordered list and sets it apart from the body text with step styling. The list keeps its numbers, and each number appears larger and bolder than the step text, so readers can scan a procedure and see where they are in the sequence.

Use Steps for a procedure that readers follow in order, such as installing a project or running a check. For steps that readers can do in any order, write a plain list instead, as the [List](../core/list.md) page describes.

## Example

The live steps here show the first three commands in a Gutendocs project:

:::steps
1. Create the project with `gutendocs init my-docs`.
2. Edit your home page with `gutendocs edit`.
3. Export static HTML with `gutendocs build`.
:::

In Gutenberg, the Steps block shows the same ordered list, and the breadcrumb at the bottom shows **Page** and **Steps**:

![Gutenberg editor with a Steps block that lists three steps: create the project with gutendocs init my-docs, edit the home page with gutendocs edit, and export static HTML with gutendocs build. The block toolbar for the list is open, and the breadcrumb at the bottom reads Page and Steps.](./assets/steps-editor.png)

## In Gutenberg

Follow these steps to add a Steps block in Gutenberg:

1. Place the cursor where the procedure belongs.
2. Open the block inserter, search for **Steps**, and select it. An ordered list appears with one empty step.
3. Enter the first step, then press **Enter** to add the next step.
4. Select a step to edit its text, and use the list toolbar to work on the list, such as moving a step up or down.

This block adds no settings to the **Block** settings sidebar. To change a step, edit the step text in the list itself.

When you save, Gutendocs writes the block back as a `:::steps` directive that wraps the ordered list.

## In directive

Write `:::steps` at the start of a line, write one ordered Markdown list, and close with the same number of colons:

```markdown
:::steps
1. Create the project with `gutendocs init my-docs`.
2. Edit your home page with `gutendocs edit`.
3. Export static HTML with `gutendocs build`.
:::
```

Write each step as one item in the ordered list, and keep any explanation for a step inside that item. Put text that introduces the procedure before the directive, and put the result or next task after the closing `:::`.

When you need to write attributes as an object, for example when the block also has a custom CSS class from the **Advanced** section in Gutenberg, use a JSON object after one space:

```markdown
:::steps {"className": "is-style-compact"}
1. Create the project with `gutendocs init my-docs`.
:::
```

In the JSON form, use double quotes and keep the object on one line. A malformed JSON object fails `gutendocs check`.

To nest Steps inside another container directive, give the outer directive more colons than the Steps directive, as the directive rules in [Markdown, directives, and markup](../../markdown-and-directives.md) describe.

## Options

The following table lists the Steps options:

| Option | In a directive | In Gutenberg | Values |
| --- | --- | --- | --- |
| Custom CSS class | `"className"` in a JSON object | Additional CSS class field under **Advanced** in the **Block** settings sidebar | One or more class names. Gutenberg writes this attribute in JSON form when it saves |

The steps themselves are not an option. They are the items in the single ordered list that the block wraps.

## Limits

- Steps wraps a single ordered list. It takes no second list and no other block inside the directive, so put introductions, notes, and follow-up text outside the block.
- A long procedure stays one list inside one Steps block. If a procedure needs a heading or a pause between groups of steps, split it into separate sections and give each group its own Steps block.
- The block takes no title. If the procedure needs a heading, write the heading before the directive so readers and the table of contents can find the heading.
- You cannot change the number styling from the editor. The numbers keep the style that the block and your theme provide.
