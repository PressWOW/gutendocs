---
# docs-goal: Orient across custom blocks, themes, and WordPress plugins.
# docs-audience: Single reader
# docs-proficiency: Advanced
title: Customize
order: 40
parent: null
seo:
  description: Create custom WordPress blocks from block.json, add project themes, and run WordPress plugins in a Gutendocs project.
---

Gutendocs ships with a minimal pure-block theme and six documentation blocks. Add your own blocks, themes, or WordPress plugins directly in your project folders when you need custom markup, styling, or build-time hooks.

- [Create a custom block](create-a-custom-block.md): build one dynamic block in `blocks/hint/` from `block.json`, render it from Markdown on first build, and edit and save it in Gutenberg.
- [Extending Gutendocs](../extending/index.md): full extension contract for custom blocks (`blocks/`), themes (`themes/`), WordPress plugins (`plugins/`), template slots, and static output limits.
- [Configuration](../configuration/index.md): `gutendocs.json` keys for selecting a theme, overriding extension folders, and registering custom post types.
