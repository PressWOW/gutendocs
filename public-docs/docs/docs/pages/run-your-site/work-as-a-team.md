---
# docs-goal: Keep the right files in Git, review Markdown diffs, run gutendocs check in CI, and hand off edits across roles
# docs-audience: Teams of writers, developers, and agents
# docs-proficiency: intermediate
title: Work as a team
order: 50
parent: run-your-site/index
seo:
  description: Keep Gutendocs source files in Git, review clean Markdown diffs, run gutendocs check in CI, and coordinate writers, developers, and coding agents.
---

Every page is a Markdown file, and Gutenberg saves keep the parts of a file that did not change. Writers, developers, and coding agents can share one Git repository, and a review diff shows only the lines that changed.

## Files to keep in Git

Commit your source and project configuration, and leave generated build output ignored:

| Keep in Git | Keep out of Git (`.gitignore`) |
| --- | --- |
| `gutendocs.json` | `dist/` (static build output) |
| `docs/` (Markdown files and images beside them) | `.gutendocs/` (local WordPress state, recovery) |
| `.agents/skills/gutendocs/SKILL.md` | Local editor or OS scratch files |
| `themes/`, `plugins/`, `blocks/` (when present) | Never commit SSH keys, passwords, or tokens |

`gutendocs init` creates a `.gitignore` that excludes `dist/` and `.gutendocs/`.

## Review Markdown changes in Git

When a writer edits a page in Gutenberg and saves, Gutendocs patches only the changed blocks and frontmatter fields. Untouched paragraphs, YAML comments, key order, and line endings remain unchanged, so `git diff` shows only the actual edit.

Reviewers should read both the Markdown diff and the rendered preview for structural changes. In a Git repository, run `git status` to catch newly uploaded images under `docs/.../assets/` as well as untracked pages (`git diff` does not show untracked files).

## Run gutendocs check in CI

`gutendocs check` validates `gutendocs.json`, frontmatter, routes, aliases, internal links, heading anchors, and image paths without downloading or starting WordPress. That makes it fast enough to run on every pull request or push in CI:

```sh title="ci-check.sh"
gutendocs check
```

Exit codes:

- `0`: zero errors (warnings still exit with `0`).
- `1`: one or more errors in config, frontmatter, links, anchors, routes, or assets.

`gutendocs check` validates structure and links, not factual accuracy of commands or prose. If your project uses dynamic WordPress blocks or shortcodes that generate headings at render time, run `gutendocs build` in CI too so those anchors are verified against rendered HTML. See [CLI reference](../getting-started/cli-reference.md#troubleshooting).

## Hand off between writers, agents, and developers

Gutendocs does not merge simultaneous edits to the same file. Follow a simple turn-based handoff:

1. **Writer edits in Gutenberg**: run `gutendocs edit` (or open a shared `Network:` link), make edits, click **Save**, and verify the page with Gutenberg's **View** preview.
2. **Developer or coding agent edits Markdown**: once the writer has saved, edit the `.md` files directly or prompt your coding agent using `.agents/skills/gutendocs/SKILL.md`.
3. **Verify before merging or publishing**: run `gutendocs check` and `gutendocs build` (or `gutendocs build --output <folder>`), and inspect pages in `gutendocs preview` before transferring static output externally.
4. **Return to Gutenberg**: you do not need to restart `gutendocs edit`. Clean open pages refresh automatically after disk edits, and admin lists show a refresh notice when new files arrive.

If a file changes on disk while a writer has unsaved edits in Gutenberg, the editor blocks silent overwrites and asks whether to reload or overwrite. See [When the Markdown file changes on disk](../authoring/index.md#when-the-markdown-file-changes-on-disk) and [Agent skill](../agent-skill/index.md#handing-a-page-between-a-writer-an-agent-and-a-developer).
