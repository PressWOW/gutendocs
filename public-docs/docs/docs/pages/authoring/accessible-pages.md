---
# docs-goal: Write pages that meet WCAG 2.2 AA text, image, heading, and link accessibility rules.
# docs-audience: Single reader
# docs-proficiency: Beginner to Gutendocs
title: Accessible pages
order: 20
parent: authoring/index
seo:
  description: Write accessible Gutendocs pages with meaningful alt text, ordered headings, descriptive link text, and semantic blocks.
---

The bundled Gutendocs theme provides page landmarks, keyboard focus handling, scrollable tables on narrow screens, and accessible search controls. Keep your page content accessible by following four habits.

## Write meaningful alt text

Every informative image needs alt text that states what matters in the image. For a screenshot, describe the visible state the reader needs to recognize. For a diagram, describe the elements and how they connect:

```md title="Descriptive alt text"
![Diagram with three stacked boxes connected by arrows: your project with docs and optional gutendocs.json at the top, gutendocs build in the middle, and dist or --output at the bottom.](../architecture.svg)
```

- In Markdown, put alt text inside square brackets: `![Alt text](image.png)`.
- In Gutenberg, select the **Image** block and fill in **Alternative text** in the **Block** settings sidebar.
- Leave alt text empty (`![](divider.jpg)`) only when an image is purely decorative and carries no information.
- Do not rely on color or screen position alone to identify a control; name the label as printed on screen.

See [Images and assets](images.md) for file placement and uploads.

## Keep headings in order

Gutendocs renders the page's effective title (from frontmatter `title`, a leading `#` H1, or the filename) as the single `<h1>`. Start body headings at `##` (`H2`), then nest `###` (`H3`) under `##` without skipping levels:

```md title="Ordered body headings"
## Install Gutendocs

### Prerequisites
```

Ordered headings let screen-reader users jump between sections and produce an accurate table of contents and `#heading-id` anchors.

## Use descriptive link text

Write link text that names the destination out of context:

- Avoid vague phrases such as "click here", "read more", or "this page".
- Avoid raw URLs as link text unless the URL itself is the subject.
- Name the target page or section: `See [Publish your site](../run-your-site/publish-your-site.md).`

## Use semantic content blocks

Use real blocks instead of styling plain paragraphs to look like lists or tables:

- Use [Steps](../blocks/steps.md) for ordered procedures so the HTML keeps semantic list numbering.
- Use [Tabs](../blocks/tabs.md) for parallel variants; built tabs support arrow keys, `Home`, and `End`.
- Use [Table](../blocks/table.md) with header rows for structured lookup data instead of screenshots of tables.
