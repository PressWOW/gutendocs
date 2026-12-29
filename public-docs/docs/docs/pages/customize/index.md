---
# docs-goal: Route readers to theme creation and selection, custom block creation, and the WordPress extension contract.
# docs-audience: Single reader
# docs-proficiency: Advanced
title: Customize
order: 40
seo:
  description: Create and select a WordPress theme, build a custom block from block.json, or add WordPress plugins to a Gutendocs project.
---

Gutendocs includes a minimal block theme and six documentation blocks. Switch themes, build a custom block, or add WordPress plugins directly in your project folders.

The bundled default theme follows your operating system's light or dark mode by default and has a switcher in the header to change it manually. Its sidebar shows nested sections as collapsible groups, so long page trees stay scannable.

## Create, select, and edit a theme

1. Create a starter block theme under `themes/guide-block/` (`--type=block` creates 6 PHP-free files; `--type=classic` creates 3 files: `style.css`, `functions.php`, and `index.php`):

```sh title="Create a block theme starter"
gutendocs scaffold theme guide-block --type=block
```

2. Select `"guide-block"` in `gutendocs.json` (if you already have a `gutendocs.json`, keep your existing settings and add or update `"theme"`):

```json title="gutendocs.json"
{
  "version": 1,
  "siteTitle": "My Docs",
  "theme": "guide-block"
}
```

3. Change a color in the Site Editor and verify it in the build:
   - Run `gutendocs edit`, open **Appearance -> Editor** in the WordPress sidebar, and go to **Styles -> Colors -> Edit palette**.
   - Select **Accent**, pick a new color (such as `#b91c1c`), click **Review 1 change…**, and click **Save**.
   - Gutendocs writes the updated palette entry to `themes/guide-block/theme.json` on disk (commit `themes/` in Git to keep theme changes).
   - Run `gutendocs build` in another terminal and [inspect `dist/` locally](../run-your-site/publish-your-site.md#2-inspect-dist-locally) to see links rendered in the new accent color.

You can also select a stock WordPress theme (such as `"twentytwentyfive"`) directly without scaffolding, though unmodified stock `single.html` templates often emit author or comment links that fail static builds once posts exist (override `single.html` in a project copy or child theme). See [Themes in Extending Gutendocs](extending/index.md#themes) and [Scaffold a block or theme](../look-it-up/cli-reference.md#scaffold-a-block-or-theme).

## Guides

- [Create a custom block](create-a-custom-block.md): scaffold a dynamic block with `gutendocs scaffold block hint`, check and build from Markdown first, then edit and save in Gutenberg.
- [Extending Gutendocs](extending/index.md): full reference for themes (`themes/`), custom blocks (`blocks/`), WordPress plugins (`plugins/`), template slots, and static output limits.
- [Configuration](../look-it-up/configuration/index.md): `gutendocs.json` keys for `theme`, custom folder paths, and `postTypes`.
