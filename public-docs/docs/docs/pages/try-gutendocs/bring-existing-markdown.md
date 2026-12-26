---
# docs-goal: Move existing Markdown files into a Gutendocs project manually and verify them with check.
# docs-audience: Developers and writers migrating docs
# docs-proficiency: intermediate
title: Bring existing Markdown
order: 30
parent: try-gutendocs/index
seo:
  description: Move an existing folder of Markdown documentation into a Gutendocs project manually, add frontmatter, fix relative links and images, and run gutendocs check.
---

Gutendocs has no import command. Move existing Markdown files into a project manually, adjust their frontmatter and links, and verify the result with `gutendocs check`. Install the Gutendocs CLI first. See [Getting started](../getting-started/index.md) for prerequisites and the install commands.

## 1. Choose where the files go

**New empty project**: run `gutendocs init my-docs` and work inside the new `my-docs` folder:

```sh title="init.sh"
gutendocs init my-docs
cd my-docs
```

`gutendocs init` creates `gutendocs.json`, `docs/pages/index.md`, `docs/posts/`, `.agents/skills/gutendocs/SKILL.md`, and `.gitignore`. It never overwrites existing files.

**Existing project**: open the project folder and add the files under its `docs/` folder in the next step. Run `gutendocs init` in that folder only if project files such as `gutendocs.json` are missing.

If your Markdown brings its own home page, decide what happens to the starter `docs/pages/index.md`: replace its content with your home page content, or keep the starter file as the home page and place the migrated home page at another path. Keep one `index.md` as the home page.

## 2. Place files in the folder layout

Copy your pages into `docs/pages/` and any chronological articles into `docs/posts/`.

- Use lowercase slugs with letters, digits, and interior hyphens (for example `install-guide.md`).
- Name a folder's landing page `index.md`.
- Avoid putting both `guide.md` and `guide/index.md` in the same folder, because both claim `/guide/`.
- Avoid reserved names: `assets`, a top-level `pagefind` folder, `sitemap.xml`, `robots.txt`, and `feed.xml`.

See [Structure the site](../run-your-site/structure-the-site.md) for section layout and custom content types.

## 3. Add required frontmatter

Every Markdown file must start with YAML frontmatter containing a nonblank `title`:

```md title="docs/pages/install.md"
---
title: Install
parent: null
order: 10
---

## Requirements

Install Node.js first.
```

- Set `parent: null` on top-level sibling pages under `docs/pages/` unless you want them nested under `docs/pages/index.md` in the sidebar.
- Remove any leading `# Page Title` heading from the Markdown body. The theme renders frontmatter `title` as the page `<h1>`, so body headings start at `##`.
- Review all supported frontmatter fields in [Page settings](../look-it-up/page-settings.md).

## 4. Fix relative links and images

- Point internal links to relative `.md` paths, such as `[Install](install.md)` or `[Configuration](../configuration/index.md)`.
- Copy images beside the pages that use them and update image paths to relative local paths. Remote `http://` or `https://` image URLs fail `gutendocs build`. See [Images and assets](../authoring/images.md).

## 5. Check, build, and preview

Run `gutendocs check` to find missing titles, invalid paths, broken internal links, bad heading anchors, and missing image files without starting WordPress:

```sh title="verify.sh"
gutendocs check
gutendocs build
gutendocs preview
```

Fix every reported error, then open the local WordPress frontend URL from `gutendocs preview` to check your pages and use `gutendocs build` to export static HTML with Pagefind search.
