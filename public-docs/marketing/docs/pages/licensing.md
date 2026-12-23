---
title: Licensing and commercial terms
order: 10
---

Gutendocs is source-available. You can read the source, use it under the terms below, and every release becomes Apache-2.0 three years after it ships. This page summarizes the terms in plain language. The license texts in the repository are the binding version.

## The two licenses

| Part of Gutendocs | License |
| --- | --- |
| Node.js CLI, Markdown converter, build pipeline, blocks, theme, and agent skill | Business Source License 1.1 (BSL 1.1) |
| Thin PHP layer that talks to WordPress (`src/wp-bridge/`) | GPL-2.0-or-later |

The PHP layer has its own directory and its own license file because it builds on WordPress hooks. Everything else is first-party Gutendocs code under BSL 1.1.

## Who can use Gutendocs for free

Under the BSL 1.1 additional use grant, Gutendocs is free for:

- individuals,
- non-profits, and
- commercial organizations with under EUR 1,000,000 in annual revenue and fewer than 10 employees.

The free grant does not include offering Gutendocs itself as a competing hosted or managed service.

## Who needs a commercial license

You need a paid commercial license if your organization is at or above EUR 1,000,000 in annual revenue, or has 10 or more employees. Paid plans can also add support, prioritized bugfixes, and direct developer access.

:::note[When in doubt, ask]
If you are close to either threshold, or you want to offer a hosted service built on Gutendocs, get in touch before you launch. Working it out up front is cheaper than fixing it later.
:::

## What happens after three years

Each release converts automatically to Apache-2.0 three years after its release date. Code you received under BSL 1.1 does not change terms retroactively, but the converted release can then be used under Apache-2.0 like any other Apache-2.0 project.

Back to the [home page](index.md), or continue to the [documentation](https://docs.gutendocs.com).
