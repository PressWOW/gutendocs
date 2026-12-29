---
title: Gutendocs style guide
status: draft
parent: null
seo:
  noindex: true
  description: Concept 3 v7 design system reference showcasing core WordPress elements, Gutendocs blocks, Group styles, theme gradients, Core Grid rows, and custom blocks.
---

Review every styled core WordPress element, built-in Gutendocs block, inline format, theme gradient, Group block style, Core Grid fractional row layout, and custom block in `gutendocs preview` or `gutendocs edit`.

## Theme Gradients

The Concept 3 v7 surface gradients are registered as native WordPress theme gradients.

<!-- wp:group {"align":"wide","layout":{"type":"grid"},"rowColumns":"1 1 1, 1 1 1"} -->
<div class="wp-block-group alignwide">

<!-- wp:group {"gradient":"paper","layout":{"type":"default"}} -->
<div class="wp-block-group has-paper-gradient-background has-background">

### Paper

`paper` — `#173448` to `#0d1620`

</div>
<!-- /wp:group -->

<!-- wp:group {"gradient":"tile","layout":{"type":"default"}} -->
<div class="wp-block-group has-tile-gradient-background has-background">

### Tile

`tile` — `#101b26` to `#0a111a`

</div>
<!-- /wp:group -->

<!-- wp:group {"gradient":"cool-spotlight","layout":{"type":"default"}} -->
<div class="wp-block-group has-cool-spotlight-gradient-background has-background">

### Cool Spotlight

`cool-spotlight` — `#193b51` to `#0e1c29`

</div>
<!-- /wp:group -->

<!-- wp:group {"gradient":"warm-spotlight","layout":{"type":"default"}} -->
<div class="wp-block-group has-warm-spotlight-gradient-background has-background">

### Warm Spotlight

`warm-spotlight` — `#412c23` to `#19191b`

</div>
<!-- /wp:group -->

<!-- wp:group {"gradient":"picker","layout":{"type":"default"}} -->
<div class="wp-block-group has-picker-gradient-background has-background">

### Picker

`picker` — `#122130` to `#0e1822`

</div>
<!-- /wp:group -->

<!-- wp:group {"backgroundColor":"panel","layout":{"type":"default"}} -->
<div class="wp-block-group has-panel-background-color has-background">

<!-- wp:group {"className":"gd-gradient-swatch","gradient":"accent-rule","layout":{"type":"default"}} -->
<div class="wp-block-group gd-gradient-swatch has-accent-rule-gradient-background has-background"></div>
<!-- /wp:group -->

### Accent Rule

`accent-rule` — `#9adfff` through `#354657` to `#ffc493`

</div>
<!-- /wp:group -->

</div>
<!-- /wp:group -->

## Core Elements

### Headings and paragraphs

Open the project folder in a terminal. Run `gutendocs check` from the **project folder**. A relative link starts from the *current file*. See the [tables reference](#tables) for the next step.

#### Heading level 4 (22px, weight 630)

##### Heading level 5 (19px, weight 630)

###### Heading level 6 (16px, weight 630)

### Lists

Unordered list with nested items:

- Project settings
- Documentation
  - Getting started
  - Command reference
- Images

Ordered list with decimal markers:

1. Choose a file.
2. Make your edits.
3. Save the changes.

### Images and alignments

Default width:

<!-- wp:image -->
<figure class="wp-block-image"><img src="./assets/style-guide-terrain.svg" alt="Concept 3 terrain default width"/><figcaption class="wp-element-caption">Default width (45rem reading measure)</figcaption></figure>
<!-- /wp:image -->

Wide alignment:

<!-- wp:image {"align":"wide"} -->
<figure class="wp-block-image alignwide"><img src="./assets/style-guide-terrain.svg" alt="Concept 3 terrain wide alignment"/><figcaption class="wp-element-caption">Wide alignment (1160px)</figcaption></figure>
<!-- /wp:image -->

Full alignment:

<!-- wp:image {"align":"full"} -->
<figure class="wp-block-image alignfull"><img src="./assets/style-guide-terrain.svg" alt="Concept 3 terrain full alignment"/><figcaption class="wp-element-caption">Full alignment (100%)</figcaption></figure>
<!-- /wp:image -->

<!-- wp:group {"className":"gd-flow-text","layout":{"type":"default"}} -->
<div class="wp-block-group gd-flow-text">

<!-- wp:image {"align":"left"} -->
<figure class="wp-block-image alignleft"><img src="./assets/style-guide-terrain.svg" alt="Concept 3 terrain left alignment"/><figcaption class="wp-element-caption">Left alignment</figcaption></figure>
<!-- /wp:image -->

Float a small supporting image to the left when the reader needs to see it before reading the text. Its width is 40% with a 24px gap beside it, stacking above the text at 760px and below.

</div>
<!-- /wp:group -->

<!-- wp:group {"className":"gd-flow-text","layout":{"type":"default"}} -->
<div class="wp-block-group gd-flow-text">

<!-- wp:image {"align":"right"} -->
<figure class="wp-block-image alignright"><img src="./assets/style-guide-terrain.svg" alt="Concept 3 terrain right alignment"/><figcaption class="wp-element-caption">Right alignment</figcaption></figure>
<!-- /wp:image -->

Place a supporting visual on the right to keep the start of the paragraph aligned with the reading edge. At 760px and below, floats clear cleanly above the paragraph.

</div>
<!-- /wp:group -->

### Quotes

<!-- wp:quote -->
<blockquote class="wp-block-quote"><!-- wp:paragraph -->
<p>Keep the caption with the image so the next paragraph clears the figure cleanly.</p>
<!-- /wp:paragraph --><cite>Gutendocs style guide, Image positioning</cite></blockquote>
<!-- /wp:quote -->

> A relative link starts from the current file.

### Tables

| Command | Purpose | When to run it |
| --- | --- | --- |
| `gutendocs check` | Find broken links and invalid blocks | After editing |
| `gutendocs build` | Generate static HTML pages | Before publishing |
| `gutendocs preview` | Inspect drafts locally | While reviewing |

<!-- wp:table -->
<figure class="wp-block-table"><table class="has-fixed-layout"><tbody><tr><td>Node.js</td><td>24.18.0 or later</td></tr><tr><td>npm</td><td>11.16.0 or later</td></tr></tbody></table><figcaption class="wp-element-caption">System requirements</figcaption></figure>
<!-- /wp:table -->

### Separators

Default hairline separator:

---

Wide gradient accent separator:

<!-- wp:separator {"align":"wide","className":"is-style-accent"} -->
<hr class="wp-block-separator alignwide has-alpha-channel-opacity is-style-accent"/>
<!-- /wp:separator -->

### Buttons

<!-- wp:buttons -->
<div class="wp-block-buttons">
::button [Try the form](#form-controls)
</div>
<!-- /wp:buttons -->

<!-- wp:buttons -->
<div class="wp-block-buttons">
::button [Primary action](#custom-blocks)
<!-- wp:button {"className":"is-style-outline"} -->
<div class="wp-block-button is-style-outline"><a class="wp-block-button__link wp-element-button" href="#gutendocs-blocks">Outline action</a></div>
<!-- /wp:button -->
</div>
<!-- /wp:buttons -->

### Details

<!-- wp:details {"showContent":true} -->
<details class="wp-block-details" open><summary>When should I use a disclosure?</summary><!-- wp:paragraph -->
<p>Keep optional examples and reference material inside disclosures, while leaving required steps visible.</p>
<!-- /wp:paragraph --></details>
<!-- /wp:details -->

<!-- wp:details -->
<details class="wp-block-details"><summary>Can I expand more than one section at once?</summary><!-- wp:paragraph -->
<p>Yes. Native WordPress Details blocks open and close independently without JavaScript.</p>
<!-- /wp:paragraph --></details>
<!-- /wp:details -->

### Columns

::::columns
:::column
#### Writers

Draft and edit visually in Gutenberg with live preview.
:::

:::column
#### Developers

Edit the exact same Markdown files directly in any editor or with an agent.
:::
::::

### Form controls

Try a local review request. The example keeps your entries on this page and sends nothing.

<!-- wp:html -->
<form class="gd-form" data-gd-local-preview>
  <label>Page title<input type="text" name="title" placeholder="Getting started" required></label>
  <label>Review notes<textarea name="notes" rows="3" placeholder="Which part needs a second look?"></textarea></label>
  <fieldset>
    <legend>Check for</legend>
    <label><input type="checkbox" name="checks" value="links" checked>Broken links</label>
    <label><input type="checkbox" name="checks" value="images">Missing image descriptions</label>
  </fieldset>
  <fieldset>
    <legend>Scope</legend>
    <label><input type="radio" name="scope" value="page" checked>This page</label>
    <label><input type="radio" name="scope" value="section">Entire section</label>
  </fieldset>
  <label>Reviewer<select name="reviewer"><option>Editor</option><option>Author</option><option>Designer</option></select></label>
  <div class="gd-form-actions"><button type="submit" class="gd-primary">Preview request</button><span role="status"></span></div>
</form>
<!-- /wp:html -->

## Gutendocs Blocks

### Callout tones

:::note[Note]
Drafts appear in the local preview and stay excluded from normal builds.
:::

:::tip[Tip]
Save images beside the page that uses them.
:::

:::warning[Warning]
Check the destination links before publishing.
:::

:::danger[Danger]
Deleting this folder removes its Markdown source files.
:::

### Synced Tabs

::::tabs
:::tab {"label":"npm","key":"npm"}
`npm install`
:::
:::tab {"label":"pnpm","key":"pnpm"}
`pnpm install`
:::
::::

::::tabs
:::tab {"label":"npm","key":"npm"}
`npm test`
:::
:::tab {"label":"pnpm","key":"pnpm"}
`pnpm test`
:::
::::

### Numbered Steps

:::steps
1. Open the project folder.
2. Preview the draft locally.
3. Check links and build static HTML.
:::

### Linked Cards

::::cards
:::card {"title":"Documentation","href":"https://docs.gutendocs.com/"}
Read the complete Gutendocs documentation.
:::
:::card {"title":"GitHub repository","href":"https://github.com/PressWOW/gutendocs"}
Inspect the source code and open issues.
:::
::::

### Enhanced Code Block

```sh title="Build static site"
gutendocs check && gutendocs build
```

### Version Badge (`since`)

:::since {"version":"1.0.0"}
Standalone version badge block.
:::

<!-- wp:paragraph -->
<p>Inline version badge inside a paragraph: <!-- wp:gutendocs/since {"version":"1.0.0"} /--></p>
<!-- /wp:paragraph -->

### Inline Tooltip and Private Review Comment

Run `gutendocs check`:tooltip[Validates config, links, anchors, and assets offline.] before building, check help tips:tooltip[Store relative media next to each page.]{icon=help}, read warnings:tooltip[Draft links fail public builds.]{icon=warning}, and note quick tips:tooltip[Use Ctrl+S in Gutenberg to sync immediately.]{icon=tip}.

:comment[Verify launch copy before publishing]Publish the release notes on Friday.:comment[]

## Group Block Styles and Core Grid Extension

### Three-row fractional grid (`1 1 1, 1 2, 2 1`)

<!-- wp:group {"align":"wide","layout":{"type":"grid"},"rowColumns":"1 1 1, 1 2, 2 1"} -->
<div class="wp-block-group alignwide">

<!-- wp:group {"className":"is-style-bento-tile","layout":{"type":"default"}} -->
<div class="wp-block-group is-style-bento-tile">

:::icon {"color":"ice","icon":"callout","size":"md"}
:::

#### Row 1 — 1fr

Standard `is-style-bento-tile` card.

</div>
<!-- /wp:group -->

<!-- wp:group {"className":"is-style-bento-tile","layout":{"type":"default"}} -->
<div class="wp-block-group is-style-bento-tile">

:::icon {"color":"ice","icon":"tabs","size":"md"}
:::

#### Row 1 — 1fr

Equal third track in row 1.

</div>
<!-- /wp:group -->

<!-- wp:group {"className":"is-style-bento-tile","layout":{"type":"default"}} -->
<div class="wp-block-group is-style-bento-tile">

:::icon {"color":"ice","icon":"steps","size":"md"}
:::

#### Row 1 — 1fr

Final third track in row 1.

</div>
<!-- /wp:group -->

<!-- wp:group {"className":"is-style-bento-tile","layout":{"type":"default"}} -->
<div class="wp-block-group is-style-bento-tile">

:::icon {"color":"ice","icon":"code","size":"md"}
:::

#### Row 2 — 1fr

Narrow 1-of-3 supporting tile.

</div>
<!-- /wp:group -->

<!-- wp:group {"className":"is-style-bento-spotlight-cool","layout":{"type":"default"}} -->
<div class="wp-block-group is-style-bento-spotlight-cool">

:::icon {"color":"ice","icon":"spotlight-editors","size":"drawing"}
:::

#### Row 2 — 2fr Cool Spotlight

Wide 2-of-3 `is-style-bento-spotlight-cool` card with hover diagram lift.

</div>
<!-- /wp:group -->

<!-- wp:group {"className":"is-style-bento-spotlight-warm","layout":{"type":"default"}} -->
<div class="wp-block-group is-style-bento-spotlight-warm">

:::icon {"color":"copper","icon":"spotlight-search","size":"drawing"}
:::

#### Row 3 — 2fr Warm Spotlight

Wide 2-of-3 `is-style-bento-spotlight-warm` card with copper lens lift.

</div>
<!-- /wp:group -->

<!-- wp:group {"className":"is-style-bento-tile","layout":{"type":"default"}} -->
<div class="wp-block-group is-style-bento-tile">

:::icon {"color":"ice","icon":"preview","size":"md"}
:::

#### Row 3 — 1fr

Narrow 1-of-3 supporting tile.

</div>
<!-- /wp:group -->

</div>
<!-- /wp:group -->

## Custom Blocks

### Install Command (`marketing/install-command`)

:::install-command
:::

### Scroll-Sync Split (`marketing/scroll-sync-split`)

:::scroll-sync-split
:::

### Block Explorer (`marketing/block-explorer`)

:::block-explorer
:::

### Terminal (`marketing/terminal`)

Three-line session (scroll-reveal typing):

:::terminal {"content":"gutendocs init my-docs\ncd my-docs\ngutendocs edit"}
:::

Single-line session (immediate display):

:::terminal {"content":"gutendocs preview","title":"Preview"}
:::

### Curated Icon Set (`marketing/icon`)

All 13 stroke icons, size variants (`sm`, `md`, `lg`), color tokens (`ice`, `copper`, `mint`, `text`, `muted`), both animated spotlight drawings, and the closing flow arrow:

<!-- wp:group {"align":"wide","layout":{"type":"flex","flexWrap":"wrap"}} -->
<div class="wp-block-group alignwide">

:::icon {"color":"ice","icon":"callout","size":"md"}
:::

:::icon {"color":"ice","icon":"tabs","size":"md"}
:::

:::icon {"color":"ice","icon":"steps","size":"md"}
:::

:::icon {"color":"ice","icon":"code","size":"md"}
:::

:::icon {"color":"ice","icon":"tooltip","size":"md"}
:::

:::icon {"color":"ice","icon":"columns","size":"md"}
:::

:::icon {"color":"ice","icon":"cards","size":"md"}
:::

:::icon {"color":"ice","icon":"custom-block","size":"md"}
:::

:::icon {"color":"ice","icon":"core-blocks","size":"md"}
:::

:::icon {"color":"copper","icon":"check","size":"sm"}
:::

:::icon {"color":"mint","icon":"share","size":"md"}
:::

:::icon {"color":"text","icon":"theme","size":"lg"}
:::

:::icon {"color":"muted","icon":"preview","size":"md"}
:::

</div>
<!-- /wp:group -->

:::icon {"color":"ice","icon":"flow-arrow","size":"flow"}
:::
