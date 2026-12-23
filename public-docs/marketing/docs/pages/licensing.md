---
title: Licensing and commercial terms
order: 10
seo:
  description: Gutendocs is source-available under Business Source License 1.1, with the WordPress PHP layer under GPL-2.0-or-later.
---

Gutendocs is source-available, not OSI-approved open source. You can read the source and use it under the terms below, and every release becomes Apache-2.0 three years after it ships. This page summarizes the terms in plain language. The license texts in the repository are binding:

- [LICENSE](https://github.com/PressWOW/gutendocs/blob/main/LICENSE) (Business Source License 1.1)
- [src/wp-bridge/LICENSE](https://github.com/PressWOW/gutendocs/blob/main/src/wp-bridge/LICENSE) (GPL-2.0-or-later)

The licensor is EVERYWOW AG (operating under the PressWOW brand), Albulastrasse 57, 8048 Zurich, Switzerland.

## The two licenses

| Part of Gutendocs | License |
| --- | --- |
| Node.js CLI, Markdown converter, build pipeline, blocks, theme, and agent skill | Business Source License 1.1 (BSL 1.1) |
| Thin PHP layer that talks to WordPress (`src/wp-bridge/`) | GPL-2.0-or-later |

The PHP layer has its own directory and license file because it builds on WordPress hooks. Everything else is first-party Gutendocs code under BSL 1.1.

## Who can use Gutendocs for free

Under the BSL 1.1 additional use grant, you may use Gutendocs in production at no charge if you are:

- an individual using Gutendocs for personal or non-commercial projects,
- a registered non-profit organization, or
- a commercial organization that, together with its affiliates under common control, has less than EUR 1,000,000 in annual revenue and fewer than 10 employees.

In all cases, free use doesn’t cover offering Gutendocs to third parties as a hosted or managed documentation service competing with EVERYWOW AG products or services.

## Who needs a commercial license

All other production use needs a paid commercial license. Paid plans can also include support, prioritized bug fixes, and direct developer access.

For a commercial Gutendocs license, contact [EVERYWOW AG](https://www.everywow.ch/en/contact-us/) (PressWOW).

:::note[When in doubt, ask]
If you’re close to either threshold or want to offer a hosted service built on Gutendocs, get in touch before you launch. Working it out up front is cheaper than fixing it later.
:::

## What happens after three years

Each release converts automatically to Apache-2.0 three years after its first public release date, or on the fourth anniversary of its first publicly available distribution, whichever comes first. The terms for code you received under BSL 1.1 don’t change retroactively, but you can use the converted release under Apache-2.0 like any other Apache-2.0 project.

Back to the [home page](index.md), or continue to the [documentation](https://docs.gutendocs.com).
