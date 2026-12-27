---
# docs-goal: Show how to use Gutendocs Version badge blocks (since) standalone and inline inside paragraphs.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: Version badge
order: 250
parent: blocks/index
seo:
  description: Use the Gutendocs Version badge block (gutendocs/since) as a standalone directive or inline inside a paragraph.
---

## What it is for

Use **Version badge** (**Since**, `gutendocs/since`) to show which version introduced a feature or flag so readers know whether it applies to their installation.

## Example

:::since {"version":"1.0"}
:::

This option is available in Gutendocs 1.0 and later.

## In Gutenberg

Click `+` to insert **Since** (under **Design**), type the version string (such as `1.0` or `1.2.0`) in the **Version** field, and click **Save**.

![Gutenberg editor with a Since version badge block set to 1.0 selected above an explanatory paragraph.](since-editor.png)

[Open full-size Version badge editor screenshot](since-editor.png)

## In Markdown

Write a standalone `since` directive with a `version` attribute above the section or sentence it applies to:

```md title="since.md"
:::since {"version":"1.0"}
:::

This option is available in Gutendocs 1.0 and later.
```

To place a badge inline inside a paragraph without splitting the paragraph, wrap the paragraph in `<!-- wp:paragraph -->` comments:

```md title="since-inline.md"
<!-- wp:paragraph -->
<p>Available since <!-- wp:gutendocs/since {"version":"1.0"} /--> in every project.</p>
<!-- /wp:paragraph -->
```

## Options

- `version` (required): version label rendered inside the badge.

## Limits

Putting a `<!-- wp:gutendocs/since ... /-->` comment directly inside a plain Markdown paragraph splits the paragraph on save; use explicit `<!-- wp:paragraph -->` comments for inline placement.
