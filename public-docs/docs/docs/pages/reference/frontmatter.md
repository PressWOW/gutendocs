---
# docs-prior-knowledge: Knows that Gutendocs pages can begin with a YAML frontmatter block.
# docs-task: Look up valid frontmatter keys, types, defaults, and restrictions.
# docs-goal: Set page-level overrides and custom post meta accurately.
# docs-scope: Worked frontmatter example, full table of reserved keys (`title`, `navTitle`, `order`, `status`, `date`, `seo`, `featuredImage`, `feed`, `aliases`), defaults to omit, custom top-level keys syncing to WordPress post meta, and rejected patterns (`parent:`, blank `navTitle` or `seo.title`, `navTitle` on `docs/patterns/`, `null` values, duplicate keys, YAML anchors/tags, database IDs).
# docs-out-of-scope: Body Markdown syntax or site-wide gutendocs.json keys.
title: Frontmatter
order: 30
seo:
  description: Look up Gutendocs frontmatter keys, types, defaults, title inference, custom post meta, and rejected patterns such as parent, null values, and duplicate keys.
---

Frontmatter is an optional YAML block at the very top of a Markdown file, between two `---` lines. It sets values for that page only. Site-wide settings belong in `gutendocs.json` instead. See [Configuration](./configuration.md).

Write only the values that differ from the defaults. Gutendocs reads the block when you edit, preview, check, or build the site, and Gutenberg writes changed values back to the same block when you save.

## Worked example

This example sets typical page values and one custom key. Replace the paths, date, and routes with your own values.

```yaml
---
title: Install Gutendocs
navTitle: Install
order: 10
date: 2026-05-01
seo:
  title: Install Gutendocs on macOS and Linux
  description: Install Gutendocs, create a starter project, and open it in Gutenberg.
  noindex: false
  image: assets/install-social.jpg
featuredImage: ./install-hero.jpg
feed: true
aliases: [/install/]
author: Stefanie Hetjens
---

## Before you start

Write the body here.
```

The body starts with a `##` heading because frontmatter already sets `title`. The `navTitle` line sets a shorter label for automatic navigation menus, and the page heading keeps the full `title`. The `author` line is not a reserved key, so Gutendocs stores it as custom post meta. The other lines use reserved keys from the Reserved keys table.

You can omit the whole block. A file with no frontmatter and a first line of `# Install Gutendocs` gets its title from that heading, publishes normally, and sorts with the default `order` of `0`.

## Reserved keys

Use these keys with the exact names and types shown here. Keys are case-sensitive, so `featuredimage` is not `featuredImage`. It becomes a custom key instead of the featured image setting.

| Key | Type | Default when omitted | What it does |
| --- | --- | --- | --- |
| `title` | string | Inferred from the body or filename | Sets the page title. The value must not be blank. |
| `navTitle` | string | The page's `title` | Sets the label in automatic navigation menus. When present, use one nonblank line of plain text. |
| `order` | integer | `0` | Sets the sort position among sibling pages. Negative values sort before `0`. |
| `status` | string | `publish` | Sets the WordPress status. Use `publish`, `draft`, `private`, `pending`, or `future`. |
| `date` | string | No date | Sets the publication date. Use an ISO-8601 date such as `2026-05-01`, or a timestamp such as `2026-05-01T12:30:00Z`. |
| `seo` | mapping | See `seo` subkeys | Groups the four `seo` subkeys. `seo.title` overrides the post type's `titlePattern`. The other subkeys inherit from `defaults.seo` in `gutendocs.json`. |
| `featuredImage` | string | No featured image | Points to a local image with a path relative to the page, such as `./hero.jpg`. |
| `feed` | boolean | `true` for posts, `false` for other types | Includes or excludes the entry from RSS feeds. Use `true` or `false`. |
| `aliases` | list of strings | No aliases | Lists old routes that redirect to this page, such as `[/old-guide/]`. Each route starts and ends with `/`. |

A few values need more detail:

- `date` has no default, but a post type whose `permalink` pattern uses a date placeholder needs a valid `date` on every file in that type. See [Organize your site](../guides/organize-your-site.md) for permalink patterns.
- `featuredImage` must point inside your `docs` folder. Use a `.png`, `.jpg`, `.jpeg`, `.webp`, `.avif`, `.gif`, or `.svg` file, and do not use a remote URL, an absolute path, or a query string.
- `aliases` routes must be site-root-relative and use ASCII letters, digits, and single interior hyphens in each segment. Write them in lowercase. Gutendocs normalizes alias routes and their generated redirect paths in `dist/` to lowercase. Gutendocs checks uniqueness and collisions with live routes, other aliases, or reserved paths such as `sitemap.xml` or `assets` regardless of letter case. An alias must not form a chain or cycle, or point back to its own page. Gutendocs writes the redirect when it builds a published page, so an alias on a draft takes effect when you publish that page.

### `navTitle` behavior

Set `navTitle` in a public entry's frontmatter only. Do not set it in `defaults` in `gutendocs.json`, and do not set it on non-public entries in `docs/patterns/`.

When you set `navTitle`, automatic navigation uses it instead of `title` in local preview and static builds. The `navTitle` label applies to `core/page-list` (including the bundled theme sidebar), classic WordPress page lists such as `wp_list_pages()`, and theme compatibility slots with `data-gutendocs="sidebar"` or `data-gutendocs="prev-next"`.

The page heading, `<title>`, `og:title`, `twitter:title`, `titlePattern`, search results, RSS feeds, and the WordPress admin Pages list keep using `title`. Sibling pages still sort by `order`, then `title`, and manual labels that you set on `core/navigation-link` and `core/navigation-submenu` blocks stay unchanged.

To remove `navTitle` from frontmatter:

1. In Gutenberg, open the **Gutendocs** panel.
2. Clear **Navigation title** or select **Reset**.
3. Select **Save**.

### `seo` subkeys

Write `seo` as a mapping with indented subkeys, as in the worked example. `seo.title` overrides the post type's `titlePattern` for this page. `seo.description`, `seo.noindex`, and `seo.image` override the matching value in `defaults.seo` in `gutendocs.json` for this page.

| Subkey | Type | Default when omitted | What it does |
| --- | --- | --- | --- |
| `seo.title` | string | Resolves the post type's `titlePattern`, or `%title% \| %site-title%` when no pattern is set | Sets the complete text for `<title>`, `og:title`, and `twitter:title`. The value must be a nonblank single-line string when present. |
| `seo.description` | string | Inherits `defaults.seo.description` | Sets the meta description. Use one line of plain text with no HTML. |
| `seo.noindex` | boolean | `false`, or the value in `defaults.seo` | Set `true` to add a `noindex` directive for this page. |
| `seo.image` | string | Inherits `defaults.seo.image` | Points to the social sharing image with a path relative to the page, such as `./social.jpg`. A site-wide image in `defaults.seo` uses a path relative to your `docs` folder instead. |

Only `seo.description` accepts `""`, which clears an inherited `defaults.seo.description` for one page. To use the post type's `titlePattern` for a page, omit `seo.title`. Gutendocs rejects a blank `seo.title` value and rejects `null` for both `seo.title` and `seo.description`.

## Defaults to omit

Frontmatter stores overrides, not a full copy of every setting. When you want the default, leave the key out. Gutenberg removes a reserved key again when you change its value back to the default in the editor.

| Setting | Omit it when |
| --- | --- |
| `status: publish` | The page publishes normally, which is the default. |
| `order: 0` | The default sort position is fine. |
| `title` that matches the filename | You create a page whose filename already gives the title you want, such as `install.md` for “Install”. |
| `navTitle` | You want the page's `title` to appear in automatic navigation menus. |
| `feed` | The type default is fine, which is `true` for posts and `false` for pages and other types. |
| `seo.noindex: false` | The page stays indexable and no site-wide default needs clearing. |
| `aliases: []` | The page has no old routes to redirect. |

Keep the block short. A page that needs no overrides can start directly with its body or with a single `#` heading.

## Title inference

To determine a page's title, Gutendocs checks three sources in order:

1. The `title` value in frontmatter.
2. The first `#` heading at the top of the body.
3. The filename, or the folder name for `index.md`. Gutendocs turns the stem into words, so `getting-started.md` becomes “Getting Started”, and the root `index.md` becomes “Home”.

When you want the heading text and the page title to differ, or when you want the title to stay stable when you rename the first heading, set `title` in frontmatter. When frontmatter sets `title`, start body headings at `##`, because Gutendocs already shows the title as the page heading. A second `#` heading repeats it.

When the title comes from a `#` heading, Gutendocs uses that heading as the title and does not repeat it in the body. Keep the rest of your sections at `##` and deeper so the page has one clear heading order.

## Custom keys and WordPress post meta

Any other top-level key is a custom key. Gutendocs syncs custom keys with WordPress post meta in both directions, so a value you write in frontmatter appears as post meta in WordPress, and a change to that post meta in WordPress comes back into frontmatter on save.

This example adds three custom keys with different value types. Replace the key names and values with your own:

```yaml
---
title: Release notes
owner: Stefanie Hetjens
reviewCycleDays: 90
audiences:
  - developers
  - administrators
---
```

Custom values can be strings, numbers, booleans, lists, or nested mappings. Use a name that describes the value, and do not reuse a reserved key name for a different purpose. Once other code or templates read the name, keep the name stable. A nested mapping under a custom key is part of that key, so `meta: {team: docs}` is one custom value named `meta`.

Two limits apply. Keys that start with `_` are WordPress internal meta, and Gutendocs syncs them only when a plugin has registered that meta key for the post type. Gutendocs also reserves and manages the `footnotes` key, so do not set it in frontmatter.

## Rejected patterns

`gutendocs check` rejects the following patterns. After you edit frontmatter, run the command so you catch the file and line before you build.

| Pattern | Why it fails | Write this instead |
| --- | --- | --- |
| `parent:` | Folders define the hierarchy, so Gutendocs rejects `parent:` in frontmatter. | Move the file into its parent folder. See [Organize your site](../guides/organize-your-site.md). |
| `null` values such as `title: null` or `order: ~` | Reserved keys need a real value of the stated type. | Set a valid value or remove the key. Use `""` only to clear `seo.description`. |
| Blank `seo.title`, such as `seo.title: ""` | `seo.title` must be nonblank when present. | Omit `seo.title` to use the post type's `titlePattern`, or set a nonblank title. |
| Blank `navTitle`, such as `navTitle: ""` or a value with only spaces, or `navTitle: null` | `navTitle` must be a nonblank string when present. | Omit `navTitle` to use `title` in automatic navigation menus, or set a nonblank label. |
| Multiline `navTitle`, or a value with HTML tags or control characters | `navTitle` must be single-line plain text with no HTML tags or control characters. | Write the label as one line of plain text. |
| `navTitle` on a non-public file in `docs/patterns/` | Patterns have no public route and do not appear in navigation menus. | Remove `navTitle` from the pattern file. |
| Duplicate keys, such as two `title:` lines | One key can have only one value, so two lines leave the value ambiguous. | Keep one line for each key and merge the values manually. |
| YAML anchors, aliases, and tags, such as `title: &t Install` or `*t` | Frontmatter accepts strings, numbers, booleans, mappings, and lists only. | Write each value out in full. Do not confuse YAML anchors with the `aliases` frontmatter key, which takes route strings. |
| Database IDs, such as an `id:` key meant to set the WordPress post ID | No frontmatter key sets a database ID. The file path identifies the page. | Identify the page by its file and folder. Let WordPress assign its internal ID. |
| Wrong types, such as `order: ten` or `feed: yes` | `order` needs an integer and `feed` needs `true` or `false`. | Use `order: 10` and `feed: true`, or remove the key to take the default. |

Frontmatter must also be a YAML mapping at the top of the file. A block that contains only a list or a single word fails, and a missing closing `---` fails.
