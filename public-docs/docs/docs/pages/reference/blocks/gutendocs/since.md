---
# docs-prior-knowledge: Knows how to insert blocks in Gutenberg or edit a Markdown file in a Gutendocs project.
# docs-task: Mark the version when a feature arrived.
# docs-goal: Mark the version when a feature arrived.
# docs-scope: Fixed 6-section template with live example and current editor screenshot. :::since standalone block, inline <!-- wp:gutendocs/since --> inside a paragraph without splitting it.
# docs-out-of-scope: Installing Gutendocs, general Gutenberg basics, or unrelated blocks.
title: Since
order: 40
seo:
  description: Mark the version when a feature arrived with the Gutendocs Since block, as a standalone badge or inline in a paragraph.
---

## What it does

The Since block (`gutendocs/since`) shows a small pill-shaped badge with a version label. Readers see at a glance when a feature became available, without leaving the sentence or section that describes the feature.

When the badge belongs on its own line, for example under a heading, use the standalone form. When the version belongs inside a sentence, such as a note that a command gained a flag in a later release, use the inline form. Gutendocs displays the version text exactly as you write it, so `1.2.0`, `v1.2+`, and `Beta` all work as labels.

## Example

You can place a standalone badge after the text that introduces a feature. The badge states the version, and the body text under it explains what arrived in that version:

:::since {"version": "1.2.0"}
The `gutendocs build` command writes static HTML to `dist/`. This badge marks the release that introduced the build.
:::

<!-- wp:paragraph -->
<p>You can also put the badge inside a sentence. The report view <!-- wp:gutendocs/since {"version":"1.2.0"} /--> arrived in the same release, and the badge stays inside this paragraph instead of starting a new block.</p>
<!-- /wp:paragraph -->

The editor screenshot shows the standalone form in Gutenberg. The selected block shows its badge as an editable pill, with the block toolbar and the **Page / Since** breadcrumb at the bottom:

![Gutenberg editor with a selected Since block that shows an editable 1.0 badge pill, the block toolbar with the tag icon, and the Page and Since breadcrumb at the bottom](./assets/since-editor.png)

## In Gutenberg

To add a standalone Since badge in Gutenberg:

1. Place the cursor where the badge belongs.
2. Open the block inserter, search for **Since**, and select it. An empty badge pill appears with the placeholder `v1.0`.
3. Select the pill and enter the version label. The field takes one line, so pressing **Enter** does not add a line break.
4. If the badge needs an explanation, add body text under the badge. Otherwise, leave the body empty.
5. Select **Save**.

When you save, Gutendocs writes the block back to the `:::since` directive. An inline badge inside a paragraph stays inside that paragraph in the editor and shows as a pill in the text. You edit the surrounding words as normal paragraph text.

## In directive

Write the standalone form at the start of a line. Add one space after `:::since`, write the attributes as a single-line JSON object, write the optional body as Markdown, and close with `:::`:

```markdown
:::since {"version": "1.2.0"}
The build command writes static HTML to `dist/`.
:::
```

The body is optional. A badge without an explanation needs no body text:

```markdown
:::since {"version": "1.2.0"}
:::
```

Use double quotes in the JSON object and keep the object on one line. A malformed JSON object fails `gutendocs check`.

For the inline form, write Gutenberg block markup and wrap the paragraph in `<!-- wp:paragraph -->` comments. Put the self-closing Since comment inside the `<p>` element at the point where the badge belongs:

```markdown
<!-- wp:paragraph -->
<p>The report view <!-- wp:gutendocs/since {"version":"1.2.0"} /--> arrived in this release.</p>
<!-- /wp:paragraph -->
```

The paragraph wrapper keeps the badge inside the paragraph. Without the wrapper, the badge splits the text into separate blocks.

## Options

| Option | In a directive | In Gutenberg | Values |
| --- | --- | --- | --- |
| Version | `"version"` in the JSON object | Text inside the badge pill | Required. One line of plain text, such as `1.2.0`, `v1.2+`, or `Beta` |
| Body | Markdown between `:::since` and `:::` | Blocks under the badge | Optional. When the badge needs no explanation, leave the body empty |

## Limits

- You must set `version` to a non-empty value. A missing or empty version fails `gutendocs check`.
- The version is a display label only. Gutendocs does not compare, sort, or validate version numbers, and the badge does not link to a changelog or release note. If readers need more detail, link to the [Changelog](../../../help/changelog/index.md) in the body text. Write the label in the format your project uses.
- The version label takes one line of plain text. It takes no bold, links, or line breaks.
- The standalone `:::since` directive works only at block level. To show a badge inside a sentence, use the inline block markup inside a `<!-- wp:paragraph -->` wrapper instead of placing the directive in the middle of a paragraph.
