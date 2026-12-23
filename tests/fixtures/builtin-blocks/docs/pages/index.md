---
title: Built-in Blocks Fixture
order: 1
---

## Overview

This **untouched** overview keeps *exact* `Markdown` formatting and an [Example Reference](https://example.com/reference).

- Preserved bullet alpha
- Preserved bullet beta

:::note[Important note]
Initial callout body text.
:::

::::tabs
:::tab {"key":"npm","label":"npm"}
Run `npm install` to set up dependencies.
:::

:::tab {"key":"pnpm","label":"pnpm"}
Run `pnpm install` for faster workspace installs.
:::
::::

```ts title="src/config.ts"
export const config = { mode: 'docs' };
```

:::steps
1. Prepare the workspace.
2. Verify the output.
:::

::::cards
:::card {"href":"https://example.com/guide","title":"External Guide"}
Explore the external documentation guide.
:::

:::card {"href":"#untouched-reference","title":"Local Reference"}
Jump down to the untouched reference section.
:::
::::

:::since {"version":"v1.0"}
Available since the initial release.
:::

## Untouched Reference

| Component | Syntax | Notes |
| :--- | :---: | ---: |
| Table | GFM | Kept byte-for-byte |
| Code | Plain fence | Stays `core/code` |

```json
{
  "preserved": true
}
```
