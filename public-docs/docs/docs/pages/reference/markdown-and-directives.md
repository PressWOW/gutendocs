---
# docs-prior-knowledge: Knows standard Markdown and uses Gutendocs.
# docs-task: Look up Gutendocs Markdown rules, directive tiers, inline formats, raw HTML behavior, and Gutenberg block comment rules.
# docs-goal: Write valid directives, inline :tooltip and :comment spans, layout containers, and raw Gutenberg block markup without validation errors.
# docs-scope: Markdown/directive/HTML/block-comment coexistence, directive tiers and nesting, reserved slugs, :tooltip and :comment syntax and escaping, core layout directives, compound-wrapper rule, synced patterns (core/block with relative .md ref to docs/patterns/) and inline navigation blocks (core/navigation), and what gutendocs check rejects.
# docs-out-of-scope: Visual Gutenberg walkthroughs or per-block editor screenshots.
title: Markdown, directives, and markup
order: 40
seo:
  description: Look up Gutendocs Markdown rules, directive colon tiers and nesting, :tooltip and :comment syntax, core layout directives, raw HTML, and Gutenberg block markup rules.
---

A Gutendocs page mixes four forms in one Markdown file. Plain Markdown covers most body content. Directives give selected blocks a short colon syntax. Raw HTML covers markup that Markdown cannot express. Gutenberg block markup stores any block that has no Markdown or directive form, and any block that needs Gutenberg-only settings.

For a task walkthrough, see [Write in Markdown](../guides/write-in-markdown.md). For one page per block, see [Blocks](./blocks/index.md).

## How the four forms coexist

Gutendocs reads a file from top to bottom and turns each part into one block:

| Form | Example form | Becomes |
| --- | --- | --- |
| Plain Markdown | Paragraphs, `##` headings, lists, quotes, pipe tables, fenced code, images, `---` | The matching core block, such as `core/paragraph` or `core/heading` |
| Directive | `:::note`, `::::columns`, `::button`, `:tooltip[...]` | A Gutendocs block or a core layout block |
| Raw HTML | A `<div>`, `<details>`, or other HTML fragment | An HTML block that Gutendocs keeps as written |
| Block markup | `<!-- wp:spacer -->` with its HTML | The exact block named in the comment |

Keep each form in its own syntax. Do not reformat block markup or raw HTML that you did not change, because Gutendocs preserves untouched parts as written and a reformat adds noise to Git diffs. When you save in Gutenberg, Gutendocs writes only the changed blocks back to the file.

## Gutendocs Markdown rules

Standard CommonMark and GitHub pipe tables work as you expect. Three rules are specific to Gutendocs.

### Keep media paths local and relative

Every local media path must point to a file inside `docs/` with a relative path. This rule covers Markdown images and the paths inside block markup for audio, video, downloadable files, and cover backgrounds.

```markdown
![Architecture diagram](./diagram.png)
```

A remote media URL, an absolute path, or a path that leaves `docs/` fails `gutendocs check`. Store the file next to the page that uses it, or in a folder beside that page.

### Put blank lines around `---` separators

Write a separator with a blank line before and after the `---` line:

```markdown
End of one section.

---

Start of the next section.
```

Without the blank lines, the parser can read `---` as part of the text around it. At the top of a file, two `---` lines also delimit frontmatter, so a separator at the very start of the body needs that blank-line spacing even more.

### Add a language and a title to switch a code fence

A fenced code block becomes a plain Code block by default. It becomes an Enhanced code block, with a filename bar and a copy button, only when the fence has both a language and an exact double-quoted `title="..."` with no other metadata:

````markdown
```js title="src/app.js"
console.log("Hello");
```
````

A fence with a language but no title, a title in single quotes, or extra metadata after the title stays a plain Code block. See [Enhanced code](./blocks/gutendocs/enhanced-code.md) and [Code](./blocks/core/code.md).

## Directive tiers

A *directive* is Gutendocs colon syntax for a block. The number of colons sets the tier:

| Tier | Colons | Form | Use |
| --- | --- | --- | --- |
| Inline | `:` | `:tooltip[...]`, `:comment[...]...:comment[]` | A span inside a paragraph, heading, list item, quote, or table cell |
| Leaf block | `::` | `::button [Label](./page.md)` | One standalone line with no closing line |
| Container block | `:::` or more | `:::note` ... `:::` | A block that wraps inner Markdown and needs a closing line |

Container directives start at the beginning of a line, in column 0. A closing line repeats the same number of colons with no slug after it. Indented or mid-line container syntax stays plain text.

### Nesting rules

An outer container must use more colons than every container inside it:

```markdown
::::columns
:::column
### Writers

Edit visually in Gutenberg.
:::

:::column
### Developers

Edit the same Markdown files directly.
:::
::::
```

Follow these rules when you nest directives:

- Close a container with exactly the same colon count that opened it. A closing line with fewer colons does not close it, and a closing line with more colons reports an error.
- Give each outer level one or more extra colons. `::::group` can wrap `:::group`, and `::::columns` wraps each `:::column`.
- A `::button` line keeps two colons wherever it appears. It does not raise the colon count of a `:::group` or `:::column` around it.
- Some containers accept only one child type. `::::columns` accepts only `:::column` directly inside it, `:::column` is valid only directly inside `::::columns` or `<!-- wp:columns -->`, and `:::buttons` accepts only `::button` lines or styled `<!-- wp:button -->` blocks.
- An unclosed container, a mismatched closing line, or a child of the wrong type fails `gutendocs check`.

### Slugs and reserved names

Directive slugs use lowercase letters, digits, and interior hyphens, and they are case-sensitive. Gutendocs leaves an unknown slug as literal text, so `:::info` and `:::NOTE` render as text rather than as a block. When a directive shows up as text on the page, check the spelling.

These slugs are reserved, so a custom block cannot claim them:

| Group | Reserved slugs |
| --- | --- |
| Core layout | `group`, `columns`, `column`, `buttons`, `button` |
| Gutendocs blocks | `note`, `tip`, `warning`, `danger`, `tabs`, `tab`, `steps`, `cards`, `card`, `since` |

The four callout slugs `note`, `tip`, `warning`, and `danger` all map to the Callout block and set its tone. For the options of each Gutendocs block, see [Gutendocs blocks](./blocks/gutendocs/index.md).

### Container attributes

Most container directives take an optional title in brackets or attributes as a single-line JSON object after one space:

```markdown
:::note[Requirements]
Install Node.js first.
:::

:::since {"version": "1.2.0"}
Available in current releases.
:::
```

Escape a literal `]` inside a bracket title as `\]`. Core layout directives are the exception: `:::group`, `::::columns`, `:::column`, and `:::buttons` reject both `[Title]` and `{...}` tails, because they map to core blocks with default settings only.

## Inline tooltip: `:tooltip`

A tooltip attaches a short explanation to the word or phrase before it. Readers see an icon and read the explanation when they select the icon.

The following Markdown shows the default `info` icon and the `help`, `warning`, and `tip` icons:

```markdown
Run `gutendocs check`:tooltip[Validates configuration, links, anchors, and assets.] before you build.

Keep media nearby:tooltip[Relative paths work in edit and build.]{icon=help}.

Check links to a page:tooltip[Deleting or moving a page breaks links that point to it.]{icon=warning} before you delete or move it.

Start with a starter project:tooltip[The starter project includes a home page that you can edit right away.]{icon=tip} when you create a new site.
```

The same lines render with a working icon after the word or code span. Select an icon to read the tooltip:

Run `gutendocs check`:tooltip[Validates configuration, links, anchors, and assets.] before you build.

Keep media nearby:tooltip[Relative paths work in edit and build.]{icon=help}.

Check links to a page:tooltip[Deleting or moving a page breaks links that point to it.]{icon=warning} before you delete or move it.

Start with a starter project:tooltip[The starter project includes a home page that you can edit right away.]{icon=tip} when you create a new site.

- Write `:tooltip[Text]` with single-line, nonblank, plain text. Markup inside the brackets stays literal.
- The icon defaults to `info`. Add `{icon=<name>}` directly after the closing bracket, with no space, to use `help`, `warning`, or `tip` instead.
- An invalid tooltip stays literal text instead of failing validation. When a tooltip does not appear, check the rendered page.
- Gutendocs excludes tooltip text from heading IDs, the table of contents, and Pagefind search text.

### Where a tooltip works

A tooltip works in paragraphs, body headings, list items, blockquotes, and table cells. It stays literal inside code spans, code blocks, raw HTML, images, and links. Place a tooltip next to a link rather than inside its label:

```markdown
See the [CLI reference](./cli.md):tooltip[Lists every command and flag.] for the full flag list.
```

The same line renders with a working icon after the link. Select the icon to read the tooltip:

See the [CLI reference](./cli.md):tooltip[Lists every command and flag.] for the full flag list.

### Escape a tooltip

Use these escapes inside the tooltip text, and the same escapes inside a `:comment` note:

| Write | For |
| --- | --- |
| `\]` | A literal `]` that does not close the bracket |
| `\\` | A literal backslash |
| `\|` | A literal pipe inside a table cell |
| `\:tooltip[...]` | The literal text `:tooltip[...]` in body text |

Outside a table, a plain `|` needs no escape. When you need the literal text `:comment[...]` in body text, write `\:comment[...]`.

## Inline comment: `:comment`

A comment attaches an internal note to a span of text. You and your agents can read the note in the Markdown file and in Gutenberg, and readers see the marked text in `gutendocs preview`. `gutendocs build` removes the note and keeps the marked text, including when you build with `--include-drafts`, so a comment never reaches the published site.

```markdown
:comment[Confirm the version with the team]Run `gutendocs check`:comment[] before you build.
```

- Write `:comment[note]marked text:comment[]`. The note takes single-line, nonblank, plain text, with the escapes in the tooltip table.
- The marked text can contain **bold**, *italic*, `code`, [links](./cli.md), and a `:tooltip[...]` span.
- The marked text must contain at least one visible character. An empty range fails validation.
- Comments cannot nest or overlap, and a comment cannot cross an HTML tag boundary. Nested, overlapping, empty, or unmatched markers fail `gutendocs check` and `gutendocs build`.
- A comment works in body text only. In a leading `#` heading that Gutendocs promotes to the page title, the markers stay plain text.
- Do not store secrets in a comment in a shared repository. The build strips the note from the site, but every reader of the repository can see it in the file.

## Core layout directives

Five reserved slugs map to core layout blocks with default settings. An empty container still round-trips cleanly, so you can add its inner blocks later.

### Group

`:::group` maps to a constrained `core/group`:

```markdown
:::group
### Overview

Group related Markdown blocks in one container.
:::
```

### Columns and column

`::::columns` maps to `core/columns`, and each `:::column` maps to `core/column`. See the nesting example in [Directive tiers](#directive-tiers). Column widths and other settings need block markup, as [When to switch to block markup](#when-to-switch-to-block-markup) describes.

### Button and buttons

`::button` takes one space and one inline Markdown link on the same line. A standalone `::button` wraps itself in a Buttons block, and `:::buttons` groups several buttons:

```markdown
::button [Install](../getting-started/index.md)

:::buttons
::button [Install](../getting-started/index.md)
::button [Configure](./configuration.md)
:::
```

- The label can contain `**bold**`, `*italic*`, `` `code` ``, and a `:comment[...]` span. Never put a `:tooltip[...]` inside a link label.
- You can add an optional `"Title"` after the URL, and you can write a URL with spaces as `<url with spaces>`.
- Relative `.md` links follow the normal internal link rules. `gutendocs check` validates them, and `gutendocs preview` and `gutendocs build` rewrite them to the published route.
- Never write `:::button`. That form fails validation, because `button` is a leaf directive with two colons only.
- An empty label, an empty URL, a reference-style link, more than one link, or trailing text after the link fails validation.

## When to switch to block markup

When a layout block needs a non-default setting or style, use block markup instead of a layout directive:

| Block | Switch to block markup for |
| --- | --- |
| Group | Row, Stack, or Grid layouts, a semantic tag such as `section` or `aside`, colors, borders, spacing, or a custom class |
| Columns and column | An explicit width such as `66.66%`, vertical alignment, `isStackedOnMobile: false`, colors, borders, or spacing |
| Buttons and button | An unlinked button, the Outline style, `target` or `rel`, `tagName: "button"`, colors, a set width, a `<br>` in the label, or a custom class |

This Group uses a flex layout, so it takes block markup with inner Markdown:

```markdown
<!-- wp:group {"layout":{"type":"flex","flexWrap":"nowrap"}} -->
<div class="wp-block-group">

## Try it

Run `gutendocs build`.

</div>
<!-- /wp:group -->
```

For per-block options, see [Group](./blocks/core/group.md), [Columns](./blocks/core/columns.md), and [Buttons](./blocks/core/buttons.md).

## Raw HTML

You can write ordinary HTML directly in a Markdown file, and Gutendocs keeps it as an HTML block. Use raw HTML for markup that neither Markdown nor a directive expresses, such as a `<kbd>` element inside a paragraph or a small hand-written table wrapper.

Keep copyable commands and code as text, not inside an image or an attribute that readers cannot copy. Raw HTML does not give you a Gutenberg block with settings in the editor sidebar. When you need a named block with attributes, use block markup instead.

## Gutenberg block markup

A block with no Markdown or directive form uses its original Gutenberg block markup in the Markdown file. The same applies when a plain core block has a Gutenberg-only setting, such as a color, an alignment, a caption, or a citation.

Write paired blocks with matching opening and closing comments, and self-closing blocks with ` /-->`:

```markdown
<!-- wp:spacer {"height":"32px"} -->
<div style="height:32px" aria-hidden="true" class="wp-block-spacer"></div>
<!-- /wp:spacer -->
```

- Put attributes in the opening comment as one JSON object, such as `{"height":"32px"}`. A malformed JSON object or a malformed `<!-- wp:... -->` comment fails validation.
- When the block stores a value in both the comment and the HTML, keep the value consistent. The Spacer stores `height` in both places, the Cover stores its image in `url` and in the `<img src>`, and the File block stores its path in `href` and in each `<a href>`.
- Keep every local `src` and `href` relative and inside `docs/`, under the same media rule as Markdown images.
- Leave block markup that you did not change exactly as written. Gutenberg may reformat it on save, and Gutendocs then writes only that block back to the file.

### The compound-wrapper rule

Wrapper blocks form two groups with different inner content:

| Wrapper kind | Inner content |
| --- | --- |
| Single-tag wrapper, such as `core/group` with one `<div class="wp-block-group">` line | Inner Markdown, as in the Group example in [When to switch to block markup](#when-to-switch-to-block-markup) |
| Compound wrapper: `core/details`, `core/media-text`, `core/cover` | Inner Gutenberg block comments, such as `<!-- wp:paragraph -->` and `<!-- wp:heading -->` |

A compound wrapper contains more than one HTML tag around its inner blocks, so plain Markdown inside it gives Gutenberg no block boundaries to load. Write each inner block with its own comments:

```markdown
<!-- wp:details -->
<details class="wp-block-details"><summary>Show example output</summary><!-- wp:paragraph -->
<p>Checked 12 documents. 0 errors, 0 warnings.</p>
<!-- /wp:paragraph --></details>
<!-- /wp:details -->
```

The same rule covers Media and text (text beside an image) and Cover (text over a background image):

```markdown
<!-- wp:media-text {"mediaLink":"./diagram.png","mediaType":"image"} -->
<div class="wp-block-media-text is-stacked-on-mobile"><figure class="wp-block-media-text__media"><img src="./diagram.png" alt="Architecture diagram"/></figure><div class="wp-block-media-text__content"><!-- wp:paragraph -->
<p>Keep images beside the Markdown file that uses them.</p>
<!-- /wp:paragraph --></div></div>
<!-- /wp:media-text -->
```

For the full form of each block, see [Details](./blocks/core/details.md), [Media and text](./blocks/core/media-text.md), and [Cover](./blocks/core/cover.md).

### Synced patterns and navigation blocks

**Synced and unsynced user patterns (`core/block`)**

Gutendocs stores synced patterns and user-created unsynced patterns as Markdown files under `docs/patterns/`. Gutendocs creates the folder on demand, and you can organize patterns in subfolders. An unsynced user pattern has `wp_pattern_sync_status: unsynced` in its frontmatter:

```markdown
---
wp_pattern_sync_status: unsynced
---
```

Pattern files are non-public, so a pattern file has no page of its own and Gutendocs renders its content where you embed it. Pattern files have no public URL routes and no standalone HTML files in `dist/`. Gutendocs excludes them from `sitemap.xml`, RSS feeds, Pagefind and local search, page lists, and `prev`/`next` navigation. Pattern files have no SEO, `aliases`, or `featuredImage` settings in Gutenberg.

In a Markdown file, set `ref` to a `.md` path relative to the file that contains the reference. Gutendocs preserves pattern overrides in `content` and other attributes on the block:

```markdown
<!-- wp:block {"ref":"../patterns/cta.md"} /-->
```

In Site Editor theme templates and template parts (`themes/<slug>/templates/*.html` and `parts/*.html`), use a docs-root-relative path instead:

```markdown
<!-- wp:block {"ref":"patterns/cta.md"} /-->
```

Relative `.md` links and local assets inside a pattern file resolve relative to the pattern file's own folder in `edit`, `preview`, and `build`. This rule applies regardless of the folder depth of the host page and for patterns nested inside other patterns.

**Navigation blocks (`core/navigation`)**

Store a navigation block with its inner items inline and without a `ref` attribute. Use this form in a host Markdown file, a synced pattern, or a theme template or template part. For internal page and post links (`core/navigation-link` and `core/navigation-submenu`), store a relative `.md` path in `url` with no numeric `id`:

```markdown
<!-- wp:navigation -->
<!-- wp:navigation-link {"label":"Install","url":"./install.md"} /-->
<!-- wp:navigation-link {"label":"Configure","url":"./configure.md"} /-->
<!-- /wp:navigation -->
```

Gutendocs preserves active-page highlighting (`aria-current="page"`) and Gutenberg's link picker for these links. Keep automatic docs navigation with `core/page-list`. To share one menu across pages, place it in a synced pattern under `docs/patterns/` or in a theme template part such as `parts/header.html` or `parts/footer.html`.

**What `gutendocs check` and saving reject**

Gutendocs rejects the following when you run `gutendocs check` or save in Gutenberg:

- a numeric database `ref` ID on `core/block` or `core/navigation`, and any `ref` attribute on `core/navigation`
- a `core/block` `ref` that is not a relative `.md` path, escapes `docs/`, is missing, or points to a non-pattern document
- a published document that references an unpublished pattern
- a pattern reference cycle
- an ordinary Markdown or HTML link (`<a href>`) that targets a non-public `docs/patterns/*.md` file
- broken links, anchors, or local assets authored inside `docs/patterns/*.md` or inside navigation blocks
