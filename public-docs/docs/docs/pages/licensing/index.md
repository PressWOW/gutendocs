---
# docs-goal: State free use, commercial terms, and conversion to Apache-2.0
# docs-audience: Evaluators and organisations
# docs-proficiency: beginner
title: Licensing and commercial terms
order: 70
parent: help/index
seo:
  description: Who can use Gutendocs for free, who needs a commercial license, and when each release converts to Apache-2.0.
feed: false
---

Gutendocs is source-available, not OSI-approved open source. The license files in the repository are the binding texts:

- [LICENSE](https://github.com/PressWOW/gutendocs/blob/main/LICENSE) (Business Source License 1.1)
- [src/wp-bridge/LICENSE](https://github.com/PressWOW/gutendocs/blob/main/src/wp-bridge/LICENSE) (GPL-2.0-or-later)

The licensor is EVERYWOW AG (operating under the PressWOW brand), Albulastrasse 57, 8048 Zurich, Switzerland. The marketing site is at [gutendocs.com](https://gutendocs.com), and the source is at [github.com/PressWOW/gutendocs](https://github.com/PressWOW/gutendocs).

## The split

| Part | License | Where it lives |
| --- | --- | --- |
| CLI, Markdown converter, build pipeline, block and deployment systems, bundled theme, and agent skill | Business Source License 1.1 (BSL 1.1) | Repository root `LICENSE` |
| PHP layer that talks to WordPress | GPL-2.0-or-later | `src/wp-bridge/LICENSE` |

The PHP layer is separate because it builds on WordPress, which is GPL-licensed. Everything you write with Gutendocs (your Markdown, images, custom blocks, and themes) is yours; the licenses above cover the Gutendocs software itself, not your documentation.

## Free use

Under the BSL 1.1 additional use grant, you may use Gutendocs in production at no charge if you are:

- an individual using Gutendocs for personal or non-commercial projects,
- a registered non-profit organization, or
- a commercial organization that, together with its affiliates under common control, has less than EUR 1,000,000 in annual revenue and fewer than 10 employees.

In all cases, free use doesn’t include offering Gutendocs to third parties as a hosted or managed documentation service competing with EVERYWOW AG products or services. Building and hosting your own documentation is the intended use.

## Commercial licenses and support

All other production use needs a commercial license. Paid plans can include support, prioritized bug fixes, and direct developer access. If you’re unsure which side of a threshold you fall on, ask before rolling Gutendocs out across a large organization.

For a commercial Gutendocs license, contact [EVERYWOW AG](https://www.everywow.ch/en/contact-us/) (PressWOW).

## Conversion to Apache-2.0

Each Gutendocs release converts to Apache-2.0 three years after the version’s first public release date, or on the fourth anniversary of its first publicly available distribution, whichever comes first. A release you already use under BSL 1.1 keeps its original terms for you until that date and converts automatically when it arrives.

:::note[Why source-available]
The terms let small teams use Gutendocs without paying, let the project fund its own development through the organizations that get the most value from it, and still guarantee that every release becomes Apache-2.0 on a fixed date. The source stays readable the whole time.
:::
