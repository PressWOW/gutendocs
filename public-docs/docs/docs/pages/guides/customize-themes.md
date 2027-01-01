---
# docs-prior-knowledge: Has a working project and basic familiarity with gutendocs.json.
# docs-task: Change the look and layout of a Gutendocs site using the bundled theme, a WordPress theme, or a custom theme.
# docs-goal: Select a theme in gutendocs.json, create a child theme of the bundled gutendocs theme, scaffold a block or classic theme, edit styles in the WordPress Site Editor with changes saved back to the theme folder, and wire optional template slots.
# docs-scope: Brief WordPress orientation to block themes vs classic themes and the Site Editor, bundled gutendocs theme features, child themes, gutendocs scaffold theme, Site Editor workflow with screenshots (including synced pattern references and shared navigation in templates and template parts), verifying changes after gutendocs build, and optional template slots.
# docs-out-of-scope: Full WordPress theme development tutorial, custom Gutenberg blocks, or PHP plugins.
title: Customize themes
order: 50
seo:
  description: Select a theme in gutendocs.json, create a child theme of the bundled gutendocs theme with light and dark palettes, scaffold a block or classic theme, and edit styles in the Site Editor.
---

Your site uses the bundled `gutendocs` theme unless you select another theme. You can keep that theme and adjust its colors, select a WordPress theme, create a child theme, or scaffold your own theme.

## Before you start

Open a working Gutendocs project in your terminal and confirm that you can edit `gutendocs.json`. If you have not created a project yet, complete [Getting started](../getting-started/index.md) first.

You need a text editor for theme files, because child themes and scaffolded themes are plain files in your project. The Site Editor sections need a running `gutendocs edit` session.

## Choose a theme approach

WordPress has two kinds of themes, and the kind determines how you change it.

- A *block theme* stores its templates as HTML files such as `templates/page.html` and its colors and fonts in `theme.json`. You edit a block theme visually in the Site Editor.
- A *classic theme* stores its templates as PHP files such as `index.php` and its styles in `style.css`. You edit a classic theme in your text editor, and the Site Editor does not open for it.

Pick the smallest change that gives you the look you want:

| Goal | Approach |
| --- | --- |
| Change colors or fonts only | Create a child theme of `gutendocs` |
| Use a ready-made WordPress design | Select a stock WordPress theme |
| Control templates and layout yourself | Scaffold a block or classic theme |
| Adjust a block theme visually | Edit it in the Site Editor |

## Select a theme in gutendocs.json

The `theme` key in `gutendocs.json` names the active theme by its folder name, which WordPress calls the theme *slug*. The default is `gutendocs`, so you only add the key when you select another theme.

The following example selects a theme folder called `my-theme` under `themes/`, which is the default value of `paths.themes`.

```json
{
  "version": 1,
  "siteTitle": "My Docs",
  "theme": "my-theme"
}
```

Use one of these values for `theme`:

- `gutendocs` for the bundled theme.
- The slug of a folder under `themes/` that contains a valid `style.css` file. A project theme with the slug `gutendocs` replaces the bundled theme.
- The slug of a stock WordPress theme, such as `twentytwentyfive`, when that folder does not exist in your project. Gutendocs uses the copy that comes with WordPress.

After you change the key, run `gutendocs check`. The command reports an error when a project theme folder exists but has no valid `style.css`. For every `gutendocs.json` key, see [Configuration](../reference/configuration.md).

## Use the bundled gutendocs theme

The bundled `gutendocs` theme is a block theme built for documentation. It has a collapsible sidebar with nested sections, a drawer for the sidebar on narrow screens, a search slot in the header, and an "On this page" list for pages that have headings.

The theme also has light and dark modes. It follows your operating system setting by default. The **Theme** selector in the header has **System**, **Light**, and **Dark**, and Gutendocs saves your choice in your browser and applies it before the page paints, so you do not see a flash of the wrong mode when you return.

Keep the bundled theme when its layout fits your site. In most cases, a child theme gives you the colors and fonts you want without copying the templates.

## Create a child theme of the bundled theme

A child theme inherits the templates and styles of a parent theme and overrides only the parts you set. Create the folder `themes/my-docs-theme/` and add two files to it.

The first file, `style.css`, declares the child theme. The `Template: gutendocs` line makes `gutendocs` the parent.

```css
/*
Theme Name: My Docs Theme
Description: Child theme of the bundled Gutendocs theme.
Template: gutendocs
Version: 0.1.0
Text Domain: my-docs-theme
*/
```

The second file, `theme.json`, sets your palette. When a color slug matches a slug in the parent, your value replaces the parent value. If you want the layout and components to stay intact, keep the parent slugs `paper`, `surface`, `ink`, `muted`, `accent`, and `border`, and add your dark values under `settings.custom.dark`.

The following example sets a light palette and its dark counterpart. Replace the color values with your own.

```json
{
  "$schema": "https://schemas.wp.org/wp/6.6/theme.json",
  "version": 3,
  "settings": {
    "color": {
      "palette": [
        { "slug": "paper", "name": "Paper", "color": "#ffffff" },
        { "slug": "surface", "name": "Surface", "color": "#f4f8fb" },
        { "slug": "ink", "name": "Ink", "color": "#081b29" },
        { "slug": "muted", "name": "Muted", "color": "#465c70" },
        { "slug": "accent", "name": "Accent", "color": "#005d86" },
        { "slug": "border", "name": "Border", "color": "#d7e2ea" }
      ]
    },
    "custom": {
      "dark": {
        "paper": "#070c12",
        "surface": "#0d151e",
        "ink": "#eff6fc",
        "muted": "#adbbc9",
        "accent": "#9adfff",
        "border": "#293441"
      }
    }
  }
}
```

The parent theme reads its dark colors from `settings.custom.dark`. Use the same key names as the light palette there, such as `paper`, `surface`, and `ink`, with your dark values. You can also set `styles` in your `theme.json`, for example to change the base font or the link color site-wide.

Select the child theme after you create it:

1. Set `"theme": "my-docs-theme"` in `gutendocs.json`.
2. Run `gutendocs check` and confirm that it reports 0 errors.
3. Run `gutendocs edit` and open your site. Your palette applies in light mode, and the **Theme** selector in the header switches the same pages to your dark palette.

If a template needs a different layout, copy only that one file from the parent structure into the same relative path in your child theme, such as `parts/footer.html`, and edit the copy. WordPress uses your file instead of the parent file with the same path.

## Scaffold a new theme

Scaffold a theme when you want your own templates instead of the bundled layout. Create the theme folder first, then select it.

This command creates a block theme in `themes/my-theme/`:

```bash
gutendocs scaffold theme my-theme --type=block
```

It creates `style.css`, `theme.json`, `parts/header.html`, `parts/footer.html`, `templates/singular.html`, and `templates/index.html`, and prints the next step. The command does not overwrite an existing folder, and Gutendocs reserves the slug `gutendocs` for the bundled theme.

For a classic theme, change the type value:

```bash
gutendocs scaffold theme my-theme --type=classic
```

A classic scaffold creates `style.css`, `functions.php`, and `index.php`. Both scaffold types already contain the search and table of contents slots. See Wire optional template slots for how each slot works.

Now select the new theme:

1. Set `"theme": "my-theme"` in `gutendocs.json`, replacing `my-theme` with the slug you scaffolded.
2. Run `gutendocs check` and confirm that it reports 0 errors.
3. Run `gutendocs preview` to view the site with the new theme, or `gutendocs edit` to keep working in WordPress.

Edit the scaffold files in your text editor. In a block theme, change colors and fonts in `theme.json` and templates under `templates/` and `parts/`. In a classic theme, change styles in `style.css` and markup in `index.php`.

## Edit a block theme in the Site Editor

The Site Editor is the WordPress screen for editing a block theme's templates, template parts such as the header and footer, and global styles such as colors and fonts. It opens only for block themes.

1. Run `gutendocs edit` and keep the terminal open.
2. In WordPress admin, select **Appearance** > **Editor**.
3. Select **Styles** to change colors, fonts, and spacing for the whole site, or select **Templates** or **Patterns** to change a template or template part.
4. Make your change and select **Save**.

![WordPress Site Editor with Styles selected in the Design sidebar. The Styles panel lists Typography, Colors, Background, Shadows, Layout, and Blocks and Elements for the whole site.](./assets/customize-themes-site-editor.png)

Saving in the Site Editor writes the change back to your theme folder, so the change survives a restart and a fresh checkout:

- Template saves update the matching file under `themes/<slug>/templates/`.
- Template part saves update the matching file under `themes/<slug>/parts/`.
- Style saves merge your colors and fonts into `themes/<slug>/theme.json`.

When the active theme is the bundled `gutendocs` theme or a stock WordPress theme, the first Site Editor save copies that theme into `themes/<slug>/` and writes your changes into the copy. Gutendocs never writes to the installed WordPress copy. The copy keeps the same slug, and WordPress uses it instead of the bundled or stock theme, so you do not need to change `gutendocs.json`.

Templates (`themes/<slug>/templates/*.html`) and template parts (`themes/<slug>/parts/*.html`) can embed synced patterns from `docs/patterns/`. Gutendocs saves those references with docs-root-relative paths such as `<!-- wp:block {"ref":"patterns/cta.md"} /-->`, so pages and templates share the same pattern file. Editing a **Navigation** block in a template or template part saves its items inline in the HTML file without a database `ref` ID, and internal page or post links stay portable across checkouts. Put a site-wide menu that you maintain in a template part such as `parts/header.html` or `parts/footer.html`, or in a synced pattern under `docs/patterns/`; for the full rules, see [Synced patterns and navigation blocks](../reference/markdown-and-directives.md#synced-patterns-and-navigation-blocks).

For a classic theme, skip the Site Editor and edit `style.css` and the PHP templates in your text editor. Your changes apply when you reload the preview or rerun the build.

## Wire optional template slots

Gutendocs fills three optional slots when your template provides them. A template of yours that omits a slot has no output for it, so you only add the slots you want.

### Table of contents

Add an empty element with `data-gutendocs="toc"` where the "On this page" list belongs, usually after the page content. Gutendocs builds the list from the `h2`, `h3`, and `h4` headings on the page and hides the element when the page has no headings.

```html
<nav data-gutendocs="toc" aria-label="Table of contents"></nav>
```

### Search

Add an empty element with `data-gutendocs="search"` in the header. Gutendocs turns it into a search button that opens the site search, which you can also open with `Ctrl+K` or `Cmd+K` after a build.

```html
<div data-gutendocs="search"></div>
```

### Theme switcher

If you scaffolded or wrote your own theme but want the built-in light and dark switcher, add an element with the `data-gd-theme-switcher` attribute and a child select element with `data-gd-theme-select`. Each option value sets a mode, and Gutendocs binds the selector and saves your choice in the browser.

```html
<div data-gd-theme-switcher>
  <select data-gd-theme-select aria-label="Theme">
    <option value="system">System</option>
    <option value="light">Light</option>
    <option value="dark">Dark</option>
  </select>
</div>
```

The switcher only changes the appearance when your theme reads the mode. The bundled theme does this through its `data-gd-theme` styles and its `settings.custom.dark` palette. In your own theme, read the selected mode from the `data-gd-theme` attribute on the `html` element in your CSS.

## Verify your changes

Confirm the theme works in the exported site, not only in the editor:

1. Run `gutendocs check` and fix any errors it reports.
2. Run `gutendocs build`.
3. Run `gutendocs serve` to serve `dist/` over local HTTP and open it in your browser, or upload `dist/` to your static host.
4. Check the header, sidebar, colors, and fonts in light and dark mode.
5. If you added slots, open a page with several headings and confirm that the table of contents lists them and that search opens from the header.

Saving in Gutenberg or the Site Editor does not update `dist/`. Only `gutendocs build` exports static HTML. For the full build and deployment workflow, see [Build and host](./build-and-host.md).

## Next steps

- Look up every theme-related key in [Configuration](../reference/configuration.md).
- Change a single page instead of the whole site with [Edit in Gutenberg](./edit-in-gutenberg.md).
- Publish the verified build with [Build and host](./build-and-host.md).
