---
title: Changelog
order: 65
seo:
  description: Changes to editing, checking, previewing and publishing sites with Gutendocs.
feed: false
---

## Unreleased

These changes are available from the [source repository](https://github.com/PressWOW/gutendocs). See [Getting started](../getting-started/index.md) for installation instructions.

### Added

- Readers can link directly to a section and copy complete commands from plain code blocks.
- Install Gutendocs in one command from the public GitHub repository without keeping a source checkout. `gutendocs --version` prints the installed public commit, and you can upgrade, roll back to a recorded commit, or uninstall and reinstall without changing project files or a customized agent skill.
- Write in the WordPress block editor or edit the same Markdown files directly. New projects include a [guide for coding agents](../agent-skill/index.md).
- Use [callouts, tabs, code examples, steps, cards and version badges](../blocks/index.md) in a guide.
- Run `gutendocs check` to catch broken links and missing assets before a build. Run `gutendocs preview` after building to test navigation and search in a browser.
- After you save a page in Gutenberg, open the static preview directly from the editor's **View** controls. The preview shows the saved page with the site theme, navigation, and search, and it does not publish the page.
- Keep old links working when a page moves by adding its former address to `aliases`. Gutendocs reports links that still point to the old address.
- Set search titles, descriptions and featured images in the editor. Configure social previews, sitemaps and RSS feeds for your site.
- Publish searchable static HTML to a local folder or transfer it to your host with rsync or SFTP.
- `gutendocs edit`, `gutendocs build`, and `gutendocs deploy` show live terminal progress (suppressible with `-q` / `--quiet`), and every subcommand accepts `--help` / `-h`.
- After the first run, `gutendocs edit` and `gutendocs build` reuse a clean WordPress installation from the local cache, and each run starts with fresh isolated state and reads your current Markdown files. Set `GUTENDOCS_DISABLE_WP_BASELINE=1` to skip the cached copy.
- Create a custom block with one metadata file: put the Markdown mapping in `block.json` under `gutendocs`, with only `block.json` and `editor.js` required. Gutendocs finds `editor.js`, `style.css`, and `view.js` in the block folder automatically when they are present and undeclared. See [Extending Gutendocs](../extending/index.md).

### Changed

- Undeclared `style.css` and `view.js` files inside `blocks/<slug>/` now load automatically. Add `"style": []` or `"viewScript": []` to that block’s `block.json` to keep a present file disabled.

### Fixed

- On phones, wide tables scroll within the page and the navigation drawer has a Close button. Keyboard focus stays visible below the header.
- Opening a page in Gutenberg loads the latest Markdown file without restarting `gutendocs edit`. Clean open pages refresh automatically after external file edits, unsaved edits trigger a reload-or-overwrite warning, and admin lists show a refresh notice for new files.
- The editor recognizes the built-in documentation blocks and warns about conflicting edits during network sessions.
- Custom block output appears on the built page.
- Search results exclude matches from code copy buttons and redirect pages. You can close search and return to your place with the keyboard.
