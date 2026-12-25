---
# docs-goal: Write accessible documentation pages using alt text, heading levels, and descriptive link text.
# docs-audience: Writers and developers
# docs-proficiency: beginner
title: Accessible pages
order: 20
parent: authoring/index
seo:
  description: Make Gutendocs pages accessible with meaningful image alt text, ordered headings starting at H2, and descriptive link text.
---

The bundled Gutendocs theme handles page landmarks, keyboard focus, mobile table scrolling, and accessible search controls. Three habits in your page content keep documentation usable with screen readers and keyboards.

## Write meaningful alt text

Every informative image needs alt text that states what the image shows. For a screenshot, describe the visible state that matters to the reader. For a diagram, describe the elements and how they connect.

```md title="good-alt.md"
![Diagram with three boxes: your project on the left, gutendocs build in the middle, and the dist output folder on the right.](../architecture.svg)
```

- In Markdown, put alt text inside the square brackets: `![Alt text](image.png)`.
- In Gutenberg, select the **Image** block and fill in **Alternative text** in the block settings sidebar.
- Leave alt text empty only when an image is purely decorative and adds no information, as in `![](divider.jpg)` for a decorative divider image stored beside the page.

See [Images and assets](images.md) for storage and upload rules.

## Start body headings at level 2

The theme renders frontmatter `title` as the page's single `<h1>`. Start headings in the page body at `##` (`H2`), then nest `###` (`H3`) under `##` without skipping levels.

```md title="headings.md"
## Install the CLI

### Prerequisites
```

Consistent heading levels help screen-reader users jump through a page and produce a clean on-page table of contents and anchor links.

## Use descriptive link text

Write link text that makes sense out of context, because screen-reader users often scan a list of links on the page.

- Avoid vague labels such as "click here", "read more", or "this page".
- Avoid raw URLs as link text unless the URL itself is the subject.
- Name the destination: `See [Publish your site](../run-your-site/publish-your-site.md).`

## Accessible content blocks

Use semantic blocks instead of styling plain paragraphs to look like lists or headings.

- Use [Steps](../blocks/steps.md) for ordered procedures so the built HTML preserves list numbering for assistive technology.
- Use [Tabs](../blocks/tabs.md) for platform variants; built tabs support arrow keys, Home, and End.
- Use [Table](../blocks/table.md) with a clear header row for structured comparisons instead of screenshots of tables.
