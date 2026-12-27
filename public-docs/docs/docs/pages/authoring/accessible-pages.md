---
# docs-goal: Write accessible page content that meets WCAG 2.2 AA rules for alt text, headings, links, and semantic blocks.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: Accessible pages
order: 20
parent: authoring/index
seo:
  description: Write accessible Gutendocs pages with meaningful alt text, ordered headings, descriptive link text, and semantic blocks.
---

The bundled theme handles landmarks, keyboard focus, scrollable tables on narrow screens, and accessible search controls. Keep your page content accessible with four habits.

## Write meaningful alt text

State what the reader needs to recognize in the image. For a screenshot, describe the visible control or state; for a diagram, describe the elements and how they connect:

```md title="Screenshot alt text"
![Gutenberg editor with My Docs open, the Callout block showing Before you begin and Create a project folder, and the Page updated notice at the bottom.](../getting-started/editor-note-before-you-begin.png)
```

- In Markdown, put alt text inside square brackets: `![Alt text](image.png)`.
- In Gutenberg, select the **Image** block and fill in **Alternative text** in the **Block** sidebar.
- Leave alt text empty (`![](divider.png)`) only when an image carries no information.
- Name controls by their printed label, not by color or screen position alone.

For file placement and Gutenberg uploads, see [Images and assets](images.md).

## Keep headings in order

Gutendocs renders the page title as the single `<h1>`. Start body headings at `##` (`H2`) and nest `###` (`H3`) under `##` without skipping levels:

```md title="Ordered body headings"
## Install Gutendocs

### Prerequisites
```

Ordered headings let screen-reader users jump between sections and build an accurate table of contents and `#heading-id` anchors.

## Use descriptive link text

Write link text that makes sense on its own:

- Avoid vague labels such as "click here", "read more", or "this page".
- Avoid raw URLs as link text unless the URL itself is the subject.
- Name the destination: `See [Publish your site](../run-your-site/publish-your-site.md).`

## Use semantic content blocks

Use real blocks instead of styling paragraphs to look like lists or tables:

- Use [Steps](../blocks/steps.md) for numbered procedures.
- Use [Tabs](../blocks/tabs.md) for parallel variants (supports arrow keys, `Home`, and `End`).
- Use [Table](../blocks/table.md) with a header row for structured data instead of a screenshot of a table.
