---
# docs-goal: Show how to use Gutendocs Version badge blocks (since) standalone and inline inside paragraphs.
# docs-audience: Writers and developers
# docs-proficiency: beginner
title: Version badge
order: 250
parent: blocks/index
seo:
  description: Use the Gutendocs Version badge block (gutendocs/since) as a standalone directive or inline inside a paragraph.
---

## What it is for

Use the Version badge block (`gutendocs/since`) to mark the version that introduced a feature or option so readers can tell whether it applies to their installation.

## Example

:::since {"version":"1.0"}
:::

## In Gutenberg

Insert a **Since** block with `+` and enter the version string (for example `1.0` or `1.2.0`) in the block's **Version** field.

## In Markdown

Write a standalone `since` directive with a `version` attribute:

```md title="since.md"
:::since {"version":"1.0"}
:::
```

To place a version badge inline inside a paragraph, wrap the paragraph in explicit Gutenberg block comments so the badge does not split the paragraph:

```md title="since-inline.md"
<!-- wp:paragraph -->
<p>Available since <!-- wp:gutendocs/since {"version":"1.0"} /--> in every project.</p>
<!-- /wp:paragraph -->
```

## Options

- `version` (required): version label rendered inside the badge.

## Limits

- Putting a `<!-- wp:gutendocs/since ... /-->` comment directly inside a plain Markdown paragraph splits the paragraph; wrap the paragraph in `<!-- wp:paragraph -->` comments for inline placement.
- Use version badges only where a version threshold affects a reader's setup, not as decoration at the top of every page.
