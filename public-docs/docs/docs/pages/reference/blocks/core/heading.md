---
# docs-prior-knowledge: Knows how to insert blocks in Gutenberg or edit a Markdown file in a Gutendocs project.
# docs-task: Structure page sections with headings and anchors.
# docs-goal: Structure page sections with headings and anchors.
# docs-scope: Fixed 6-section template with live example and current editor screenshot. Markdown ##-######, starting at ## when frontmatter sets title, generated anchor IDs and ToC behavior.
# docs-out-of-scope: Installing Gutendocs, general Gutenberg basics, or unrelated blocks.
title: Heading
order: 100
seo:
  description: Structure page sections with the Heading block. Use Markdown levels 2 to 6, generated anchor IDs with duplicate suffixes, and block markup for styled headings.
---

## What it does

The Heading block (`core/heading`) marks a section title so readers and tools can scan the page structure. Headings divide a page into sections, build the "On this page" table of contents, and give every section an anchor that other pages can link to.

When a new section starts, use a heading. Use a [Paragraph](./paragraph.md) for the text inside that section.

## Example

The editor screenshot shows a page with a level 2 heading, "Main section", a level 3 heading, "Subsection", and a sentence of body text after the headings. The selected level 2 heading shows the block toolbar with its **H2** level control. This page shows the example as a screenshot instead of live headings, so the table of contents for this page lists only the six sections of this reference page.

![Gutenberg editor with a Heading block selected. The block toolbar shows the H2 level control, the page shows a Main section heading above a Subsection heading, and the breadcrumb at the bottom reads Page and Heading 2.](./assets/heading-editor.png)

## In Gutenberg

Insert a heading and give it the right level:

1. Select **+** and insert the **Heading** block.
2. Enter the heading text.
3. In the block toolbar, select the level control, such as **H2**, and select the level you need.
4. Select **Save**.

A plain heading saves back to your Markdown file as a Markdown heading, as [In Markdown](#in-markdown) describes. If you change the alignment or a color, or you set a custom HTML anchor, Gutendocs saves the heading as Gutenberg block markup instead, as [Options](#options) describes.

## In Markdown

Write the number of `#` characters for the level, one space, and the heading text. Because the frontmatter of most Gutendocs pages sets `title`, start the body headings at `##` on those pages. The page title already fills the top level, so a body heading at `##` is the first section level.

````markdown
## Install

### Install on macOS

#### Check the result
````

Markdown gives you six levels. Write `#` for level 1 through `######` for level 6:

- `#` is level 1. Gutendocs reserves it for the page title. If a file has no `title` in frontmatter and its first block is a level 1 heading, Gutendocs uses that heading as the page title and removes it from the body. If frontmatter sets `title`, start the body at `##` and do not add a second level 1 heading at the top.
- `##` through `######` are levels 2 through 6. Use them for sections and subsections in order, and do not skip a level.

Gutendocs builds an anchor ID from the heading text. It lowercases the text, strips accents, replaces each run of characters that is not a letter or digit with one hyphen, and removes hyphens at the start and the end. For example, `## Install on macOS` gets the ID `install-on-macos`. A link such as `[Install on macOS](#install-on-macos)` reaches that section on the same page, and a relative `.md` link with the same fragment reaches that section from another file. `gutendocs check` reports a fragment that matches no anchor ID on the destination page.

If two headings would get the same ID, Gutendocs keeps the first ID and adds `-2` to the next one, then `-3` for a third heading with the same text. Two `## Setup` headings on one page get `setup` and `setup-2`. An ID that you set yourself also follows this rule. Gutendocs reserves custom IDs first, so a plain heading that would collide with a later custom ID gets the suffix, as [Options](#options) describes.

## Options

You set the heading text and level in both editors. Styling and a custom anchor need Gutenberg block markup.

| Value | In Gutenberg | In Markdown | What it does |
| --- | --- | --- | --- |
| Level (`level`) | Level control in the block toolbar, such as **H2** | Number of `#` characters, 1 to 6 | Sets how deep the section is in the page structure. When frontmatter sets `title`, start the body at level 2. |
| Text (`content`) | Text in the block | Text after the `#` characters | Shows the heading text and supplies the generated anchor ID. Inline bold, italic, code, and links work in the text. |
| Alignment (`textAlign`) | Alignment controls in the block toolbar | Block markup only | Aligns the heading to the left, center, or right. Any alignment other than the default saves as block markup. |
| Text and background color | Color controls in the **Block** settings sidebar | Block markup only | Sets the heading text or background color. A custom color saves as block markup. |
| HTML anchor (`anchor`) | **HTML anchor** field under **Advanced** in the **Block** settings sidebar | Block markup only | Sets a custom anchor ID instead of the generated one. A custom anchor saves as block markup. |

For example, the following block markup creates a level 3 heading with centered text and the custom anchor `quick-start`. Replace `Quick start` with your heading text:

```markdown
<!-- wp:heading {"level":3,"textAlign":"center","anchor":"quick-start"} -->
<h3 class="wp-block-heading has-text-align-center" id="quick-start">Quick start</h3>
<!-- /wp:heading -->
```

A plain level 2 heading needs no `level` value in block markup, because level 2 is the default. Every other level includes its `level` value, as the level 3 example shows.

## Limits

When you structure a page, keep these limits in mind:

- The "On this page" table of contents lists only levels 2, 3, and 4. Levels 5 and 6 still render as headings and get anchor IDs, but they do not appear in the table of contents. Level 1 does not appear either.
- Anchor IDs come from the heading text unless you set a custom HTML anchor. If you rename a heading, its generated ID changes, and links to the old fragment fail `gutendocs check`. After you rename a heading, update links that point to it.
- Keep the heading text short where you can. Punctuation becomes hyphens in the generated ID, so a long heading with much punctuation can produce an anchor that is hard to guess.
- Keep headings that readers need to find outside a closed [Details](./details.md) block. A heading inside closed detail content is easy to miss when readers scan the page.
- A heading contains one line of text. For a section title followed by an explanation, write the heading first and put the explanation in a [Paragraph](./paragraph.md) after it.
