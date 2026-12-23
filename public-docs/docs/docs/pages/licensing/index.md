---
title: Licensing and Commercial Terms
order: 70
---

Gutendocs is source-available, not OSI-approved open source. This page states the terms as they apply to using the tool. The license files in the repository are the binding texts.

## The split

| Part | License | Where it lives |
| --- | --- | --- |
| CLI, Markdown converter, build pipeline, block and deploy systems, bundled theme, agent skill | Business Source License 1.1 (BSL 1.1) | Repository root `LICENSE` |
| PHP layer that talks to WordPress | GPL-2.0-or-later | `src/wp-bridge/`, with its own `LICENSE` |

The PHP layer is separate because it builds on WordPress, which is GPL-licensed. Everything you write with Gutendocs (your Markdown, your images, your custom blocks and themes) is yours; the licenses above cover the Gutendocs software itself, not your documentation.

## Free use

Under the BSL 1.1 grant, Gutendocs is free for individuals, non-profits, and commercial organizations with under EUR 1,000,000 in annual revenue and fewer than 10 employees. Building and hosting your own documentation with it is exactly the intended use. The free grant excludes offering Gutendocs itself as a competing hosted or managed service.

## Commercial licenses and support

Organizations at or above EUR 1,000,000 in annual revenue, or with 10 or more employees, need a commercial license. Paid plans can add support, prioritized bugfixes, and direct developer access. If you are unsure which side of a threshold you are on, ask before you roll Gutendocs out across a large organization.

## Conversion to Apache-2.0

Each Gutendocs release converts to Apache-2.0 three years after its release date. A release you already use under BSL 1.1 keeps its original terms for you until that date arrives, and converts automatically when it does.

:::note[Why source-available]
The terms let small teams use Gutendocs without paying, let the project fund its own development from the organizations that get the most value from it, and still guarantee that every release becomes Apache-2.0 on a fixed date. The source stays readable the whole time.
:::

Back to the [home page](../index.md).
