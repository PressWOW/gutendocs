# Gutendocs blocks, HTML, and Markdown reference

## Contents

1. [Markdown, raw HTML, and Gutenberg block markup](#markdown-raw-html-and-gutenberg-block-markup)
2. [Directive tiers and nesting](#directive-tiers-and-nesting)
3. [Inline formats](#inline-formats)
4. [Core layout directives](#core-layout-directives)
5. [Built-in documentation blocks](#built-in-documentation-blocks)
6. [Original Gutenberg markup for core blocks without directives](#original-gutenberg-markup-for-core-blocks-without-directives)
7. [Synced patterns and navigation blocks](#synced-patterns-and-navigation-blocks)

## Markdown, raw HTML, and Gutenberg block markup

- Standard CommonMark and pipe tables round-trip as plain Markdown (`core/paragraph`, `core/heading`, `core/list`, `core/quote`, `core/table`, `core/code`, `core/image`, `core/separator`).
- **Any HTML markup can stay in the `.md` file.**
- **Blocks without a Markdown or directive syntax use original Gutenberg block markup** (`<!-- wp:... --> ... <!-- /wp:... -->` or `/-->`) directly in the `.md` file. The same applies when a plain core block gets Gutenberg-only styling or settings (such as colors, alignment, captions, or citations). Single-tag wrappers (like `<div class="wp-block-group">` on its own line) accept inner Markdown; multi-tag wrappers (like `core/details`, `core/media-text`, and `core/cover`) require inner Gutenberg block comments (`<!-- wp:paragraph -->`, `<!-- wp:heading -->`) so Gutenberg loads them without block recovery. Never reformat untouched blocks.
- Gutendocs-specific Markdown rules:
  - All local media paths (images, audio, video, downloadable files) must be relative paths inside `docs/`; remote media URLs fail validation.
  - Keep a blank line above and below `---` separators in the body.
  - A fenced code block with both a language token and an exact double-quoted `title="..."` (and no other metadata) switches from `core/code` to `gutendocs/code`.

## Directive tiers and nesting

| Tier | Syntax | Scope |
| --- | --- | --- |
| Inline format (`:`) | `:tooltip[...]`, `:comment[note]text:comment[]` | Inside RichText (paragraphs, headings, list items, quotes, table cells) |
| Single-line leaf block (`::`) | `::button [Label](url)` | Standalone or directly inside `:::buttons` / `<!-- wp:buttons -->` |
| Container block (`:::`+) | `:::slug` ... `:::` | Starts at column 0; closes with the same colon count |

- Outer nested container directives must use more colons than inner containers (`::::columns` around `:::column`, `::::group` around `:::group`).
- Standalone `::button` inside `:::group` or `:::column` stays two colons and does not increase outer colon counts.
- Directive slugs are lowercase and case-sensitive; unknown or uppercase container slugs (`:::info`, `:::NOTE`) and unknown `::slug` lines stay literal text.
- Reserved core slugs (`group`, `columns`, `column`, `buttons`, `button`) and built-in documentation slugs (`note`, `tip`, `warning`, `danger`, `tabs`, `tab`, `steps`, `cards`, `card`, `since`) cannot be claimed by custom blocks.

## Inline formats

### Inline tooltip (`:tooltip`)

```markdown
Run `gutendocs check`:tooltip[Validates config, links, anchors, and assets offline.] before building.

Keep media nearby:tooltip[Relative paths work in edit and build.]{icon=help}.
```

- **Options**: `:tooltip[Text]` defaults to `icon=info`; optional `{icon=<name>}` immediately after `]` accepts `info`, `help`, `warning`, or `tip`.
- **Escaping**: escape `]` as `\]`, `\` as `\\`, table pipes as `\|`, and a literal prefix as `\:tooltip[...]`.
- **Limits**: single-line nonblank plain text only (invalid forms stay literal text). Works in paragraphs, body headings, lists, blockquotes, and table cells; ignored in code spans/blocks, raw HTML, images, and links (place adjacent to a link, never inside it). Excluded from heading IDs, ToC entries, and Pagefind search.

### Internal inline comment (`:comment`)

Visible in Markdown, Gutenberg, WordPress **View**, and `gutendocs preview`; stripped from `gutendocs build` output (including `--include-drafts`) while keeping the marked text:

```markdown
:comment[Confirm version with team]Run **`gutendocs check`** from [Install](./install.md):tooltip[Validates offline.]:comment[] before building.
```

- **Syntax and escaping**: `:comment[note]marked text:comment[]` requires a single-line nonblank plain-text note. Escape `]` as `\]`, `\` as `\\`, table pipes as `\|`, and a literal prefix as `\:comment[...]`.
- **Formatting**: preserves inner `**bold**`, `*italic*`, `` `code` ``, links, and `:tooltip[...]`.
- **Limits**: body RichText only (a leading `#` H1 promoted to document title stays plain text). Nested, overlapping, empty, or unmatched markers fail `gutendocs check` and `gutendocs build`. Never store secrets in comments in a shared repo.

## Core layout directives

Five reserved slugs map to native WordPress core layout blocks with default settings. Empty containers round-trip cleanly. Core container directives reject `[Title]` and `{...}` tails.

### Group (`:::group` -> `core/group`)

Maps to default constrained `core/group` (`{"layout":{"type":"constrained"}}`):

```markdown
:::group
### Overview

Group related Markdown blocks in one container.
:::
```

### Columns and Column (`::::columns`, `:::column` -> `core/columns`, `core/column`)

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

- **Limits**: `::::columns` accepts only `:::column` children directly inside it; `:::column` is valid only directly inside `::::columns` or `<!-- wp:columns -->`.

### Button and Buttons (`::button`, `:::buttons` -> `core/button`, `core/buttons`)

```markdown
::button [Install](./install.md)

:::buttons
::button [Install](./install.md)
::button [Configure](./configure.md)
:::
```

- **Syntax**: `::button` + space + one inline Markdown link `[Label](url)` (optional `"Title"`, `<url with spaces>`, and inline `**bold**`, `*italic*`, `` `code` ``, or `:comment[...]`; never put `:tooltip[...]` inside links).
- **Links**: relative `.md` links are validated by `gutendocs check` and rewritten in preview and `gutendocs build`.
- **Limits**: never write `:::button` (validation error). Empty labels, empty URLs, reference links, multiple links, and trailing text fail validation. `:::buttons` accepts only `::button` or styled `<!-- wp:button -->` children (`::button` also works inside styled `<!-- wp:buttons -->`).

### When core layout blocks use original Gutenberg markup instead

Use balanced Gutenberg block comments whenever a core layout block needs non-default settings or styles:
- **Group**: Row/Stack/Grid flex layouts, semantic tags (`section`, `aside`), colors, borders, spacing, custom classes.
- **Columns / Column**: explicit widths (such as `66.66%`), `verticalAlignment`, `isStackedOnMobile: false`, colors, borders, spacing.
- **Buttons / Button**: unlinked buttons, Outline style (`is-style-outline`), `target`/`rel`, `tagName: "button"`, colors, width, `<br>` in labels, custom classes.

```markdown
<!-- wp:group {"layout":{"type":"flex","flexWrap":"nowrap"}} -->
<div class="wp-block-group">

## Try it

Run `gutendocs build`.

</div>
<!-- /wp:group -->
```

## Built-in documentation blocks

Container directives start at column 0 (`:::`+) and take attributes as compact `[Title]` (escape `]` as `\]`) or a space plus a single-line JSON object.

### Callout (`gutendocs/callout`)

Slugs `note`, `tip`, `warning`, `danger` set `tone`; optional `[Title]` sets `title`:

```markdown
:::note[Requirements]
Install **Node.js** first.
:::

:::warning
Back up your config before changing `paths.output`.
:::
```

### Tabs (`gutendocs/tabs`, `gutendocs/tab`)

`tabs` accepts only `tab` children directly inside it. `label` is required; optional `key` syncs active tabs across groups:

````markdown
::::tabs
:::tab {"label": "npm", "key": "npm"}
Run `npm install`.
:::
:::tab {"label": "pnpm", "key": "pnpm"}
Run `pnpm install`.
:::
::::
````

### Steps (`gutendocs/steps`)

Wraps a single ordered Markdown list (`core/list`):

```markdown
:::steps
1. **Install** the package.
2. Run `gutendocs build`.
:::
```

### Cards (`gutendocs/cards`, `gutendocs/card`)

`cards` accepts only `card` children directly inside it. `title` is required (`:::card[Title]` works for unlinked cards); optional `href` follows relative `.md` link rules:

```markdown
::::cards
:::card {"title": "Install", "href": "./install.md"}
Set up the project.
:::
:::card {"title": "Configure", "href": "./configure.md"}
Set project options.
:::
::::
```

### Enhanced code (`gutendocs/code`)

Requires both a language identifier and an exact double-quoted `title="..."` with no other fence metadata (renders filename header and copy button):

````markdown
```js title="src/app.js"
console.log("Hello");
```
````

### Version badge (`gutendocs/since`)

Requires `version`. Standalone directive (body optional):

```markdown
:::since {"version": "1.2.0"}
Available in current releases.
:::
```

Inline badge inside a paragraph (wrap the paragraph in `<!-- wp:paragraph -->` comments so the badge does not split the paragraph):

```markdown
<!-- wp:paragraph -->
<p>Available since <!-- wp:gutendocs/since {"version":"1.2.0"} /--></p>
<!-- /wp:paragraph -->
```

## Original Gutenberg markup for core blocks without directives

For blocks with no Markdown or directive syntax, write their original WordPress Gutenberg block markup directly in the `.md` file. All media paths must be relative local files under `docs/`.

### Details (`core/details`)

Optional `"showContent":true` (with `open` on `<details>`) opens by default. Avoid hiding required instructions or ToC headings inside a closed block:

```markdown
<!-- wp:details -->
<details class="wp-block-details"><summary>Show example output</summary><!-- wp:paragraph -->
<p>Checked 12 documents. 0 errors, 0 warnings.</p>
<!-- /wp:paragraph --></details>
<!-- /wp:details -->
```

### Spacer (`core/spacer`)

Keep `height` in the comment matching inline `style`:

```markdown
<!-- wp:spacer {"height":"32px"} -->
<div style="height:32px" aria-hidden="true" class="wp-block-spacer"></div>
<!-- /wp:spacer -->
```

### Media & Text (`core/media-text`)

```markdown
<!-- wp:media-text {"mediaLink":"./diagram.png","mediaType":"image"} -->
<div class="wp-block-media-text is-stacked-on-mobile"><figure class="wp-block-media-text__media"><img src="./diagram.png" alt="Architecture diagram"/></figure><div class="wp-block-media-text__content"><!-- wp:heading {"level":3} -->
<h3 class="wp-block-heading">Local image beside text</h3>
<!-- /wp:heading -->

<!-- wp:paragraph -->
<p>Keep images beside the Markdown file that uses them.</p>
<!-- /wp:paragraph --></div></div>
<!-- /wp:media-text -->
```

### Gallery (`core/gallery`)

```markdown
<!-- wp:gallery {"columns":2,"linkTo":"none"} -->
<figure class="wp-block-gallery has-nested-images columns-2 is-cropped">
<!-- wp:image -->
<figure class="wp-block-image"><img src="./first.png" alt="First screenshot"/></figure>
<!-- /wp:image -->

<!-- wp:image -->
<figure class="wp-block-image"><img src="./second.png" alt="Second screenshot"/></figure>
<!-- /wp:image -->
</figure>
<!-- /wp:gallery -->
```

### Audio (`core/audio`) and Video (`core/video`)

Optional `<figcaption class="wp-element-caption">` and local `poster` on `<video>`:

```markdown
<!-- wp:audio -->
<figure class="wp-block-audio"><audio controls src="./walkthrough.mp3"></audio></figure>
<!-- /wp:audio -->
```

```markdown
<!-- wp:video -->
<figure class="wp-block-video"><video controls src="./demo.mp4"></video></figure>
<!-- /wp:video -->
```

### Cover (`core/cover`)

Keep `url` and `<img src>` pointing to the same local image under `docs/`:

```markdown
<!-- wp:cover {"url":"./banner.jpg","dimRatio":50,"minHeight":220,"minHeightUnit":"px"} -->
<div class="wp-block-cover" style="min-height:220px"><span aria-hidden="true" class="wp-block-cover__background has-background-dim"></span><img class="wp-block-cover__image-background" alt="Banner description" src="./banner.jpg" data-object-fit="cover"/><div class="wp-block-cover__inner-container"><!-- wp:heading {"level":3} -->
<h3 class="wp-block-heading">Section banner</h3>
<!-- /wp:heading -->

<!-- wp:paragraph -->
<p>Short text placed over a dimmed background image.</p>
<!-- /wp:paragraph --></div></div>
<!-- /wp:cover -->
```

### File (`core/file`)

Forbidden extensions (`.php`, `.md`, `.pem`, `.key`) and dotfiles are rejected; keep comment `href` and `<a href>` aligned:

```markdown
<!-- wp:file {"href":"./sample.pdf"} -->
<div class="wp-block-file"><a href="./sample.pdf">sample.pdf</a><a href="./sample.pdf" class="wp-block-file__button wp-element-button" download>Download</a></div>
<!-- /wp:file -->
```

## Synced patterns and navigation blocks

### Synced and user patterns (`core/block`, `docs/patterns/`)

- Store WordPress `wp_block` patterns (synced and user-created unsynced) as normal Markdown files under `docs/patterns/` (subfolders supported; created on demand and not scaffolded by `gutendocs init`).
- `docs/patterns/` is a built-in non-public post type: it creates no public URLs or standalone HTML files in `dist/` and is excluded from `sitemap.xml`, RSS feeds, Pagefind/local search, page lists, and `prev`/`next` navigation.
- User-created unsynced patterns store `wp_pattern_sync_status: unsynced` in YAML frontmatter; synced patterns omit it.
- In Markdown files, reference a synced pattern with a relative `.md` path in `ref` (preserving `content` overrides and any other block attributes):

```html
<!-- wp:block {"ref":"../patterns/cta.md"} /-->

<!-- wp:block {"ref":"../patterns/cta.md","content":{"cta-heading":{"content":"Start free"}}} /-->
```

- In Site Editor templates and template parts (`themes/<slug>/templates/*.html`, `parts/*.html`), use a docs-root-relative `.md` path:

```html
<!-- wp:block {"ref":"patterns/cta.md"} /-->
```

- Relative `.md` links (such as `../pages/install.md`) and local assets inside a pattern resolve relative to the pattern file's own folder in `edit`, `preview`, and `build`, even when embedded in pages at different depths or nested inside another pattern. Do not use relative non-`.md` route links in patterns (patterns have no public route); use a relative `.md` path, a site-root `/` route, or a local asset path.
- Validation (`gutendocs check` and saves) rejects numeric database `ref` IDs, non-relative or non-`.md` `ref` values, missing targets, non-pattern targets outside `docs/patterns/`, unpublished patterns referenced by a published document, circular pattern reference cycles, and ordinary Markdown or `<a href>` hyperlinks to `docs/patterns/*.md`.

### Navigation blocks (`core/navigation`)

- `core/navigation` blocks are saved inline in Markdown files, synced patterns, and Site Editor templates/parts, with no `"ref"` attribute on disk and no `docs/navigation/` folder. Keep automatic site/docs navigation on-the-fly with `core/page-list` (pages with frontmatter `navTitle` use that label in `core/page-list`, while manual `core/navigation-link` and `core/navigation-submenu` blocks keep their authored `label`).
- For internal page/post links (`core/navigation-link` and `core/navigation-submenu`), store the target as a relative `.md` path in `url` and omit numeric database `id` attributes. Gutendocs restores WordPress link-picker metadata and active-page `aria-current="page"` automatically in `edit`, `preview`, and `build`:

```markdown
<!-- wp:navigation -->
<!-- wp:navigation-link {"label":"Install","url":"./install.md","kind":"post-type","type":"page"} /-->
<!-- wp:navigation-link {"label":"Configure","url":"./configure.md","kind":"post-type","type":"page"} /-->
<!-- /wp:navigation -->
```

- To reuse a curated navigation menu across pages or templates, put the inline `core/navigation` block inside a synced pattern (`docs/patterns/*.md`) or a theme template part (`parts/header.html`, `parts/footer.html`).
- Validation (`gutendocs check` and saves) rejects `core/navigation` with a `"ref"` attribute and validates all links, anchors, and local assets inside navigation blocks.
