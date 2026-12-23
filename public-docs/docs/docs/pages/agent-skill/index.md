---
title: Agent skill
order: 60
---

A Gutendocs project includes a skill file that teaches coding agents how to write pages and run the CLI, so they use valid frontmatter and block syntax instead of guessing. `gutendocs init` installs it at:

```text title="project skill path"
.agents/skills/gutendocs/SKILL.md
```

## Does your agent load the skill?

`.agents/skills/` is the Agent Skills convention, but not every coding agent looks there. Check how your agent discovers skills before you assume it has read this one:

1. Look for the skill in your agent’s loaded or available skills after you open the project. Names and menus differ between agents.
2. If your agent uses a different folder or file, point it directly at `.agents/skills/gutendocs/SKILL.md` and ask it to follow that file.
3. If you’re unsure, ask the agent which frontmatter fields and block directives it would use for a new page, and compare its answer with the skill file.

Re-running `gutendocs init` in an existing project adds `.agents/skills/gutendocs/SKILL.md` if it’s missing. It doesn’t overwrite a skill file you’ve changed.

## What the skill covers

The bundled skill gives the agent the same rules documented on this site:

- Pages live under `docs/pages/`, and `docs/pages/index.md` owns `/`.
- Every Markdown file starts with YAML frontmatter containing at least `title`, plus `order`, `parent`, and `status` when needed.
- Documentation patterns use the built-in directives: callouts (`note`, `tip`, `warning`, `danger`), `tabs` and `tab`, `steps`, `cards` and `card`, and `since`.
- A fenced code block with `title="..."` becomes an enhanced code block.
- `gutendocs edit` opens the local editor, `gutendocs build` writes the static site, and `gutendocs deploy` publishes to a configured target.

## Working with an agent in a Gutendocs project

:::steps
1. Run `gutendocs init` in the project, or check that `.agents/skills/gutendocs/SKILL.md` already exists in an older project.
2. Open your coding agent in the project root and confirm it has loaded the skill.
3. Ask for the change in reader terms, for example: “Add an install page under Getting started and link it from the home page cards.”
4. Review the agent’s diff like any other Git change; pages are plain Markdown files.
5. Run `gutendocs build` and inspect the built pages before you deploy.
:::

:::tip[Give the agent a page to imitate]
Agents copy structure well. Point yours at a finished page in the same section and say “match this page’s frontmatter and heading structure.” Examples produce consistent pages more reliably than long instructions.
:::

## Handing a page between a writer, an agent, and a developer

Writers and agents edit the same Markdown files, so only one should work on a page at a time. `gutendocs edit` picks up new Markdown files on startup, not while it’s running, so this order avoids stale copies and missed files:

:::steps
1. The writer runs `gutendocs edit` and edits the page in Gutenberg. The editor address carries a single-use launch token, so there’s no login screen. Reopening a used link shows “Launch token has already been used”; the writer runs `gutendocs edit` again for a fresh link.
2. The writer clicks Save. Gutendocs writes the change back to the Markdown file in place. Frontmatter and blocks the writer didn’t touch stay unchanged.
3. The writer stops `gutendocs edit` with `Ctrl+C`. Only then does the coding agent edit the file.
4. The coding agent makes a targeted Markdown edit and stops.
5. The developer reads `git diff`, runs `gutendocs build`, and checks the built page over local HTTP (for example `python3 -m http.server -d dist`, and open the local URL it prints).
6. The developer reopens `gutendocs edit` and confirms the updated page loads cleanly in Gutenberg before the next round of edits.
:::

If a file changes on disk while it’s open in Gutenberg, the editor detects the change within about 3 seconds. It blocks a save from the stale editor copy with HTTP 409 instead of overwriting the file, and offers “Reload from disk” or “Overwrite disk with my edits”. Choose “Reload from disk” to keep the version on disk, which is the normal case after an agent edit. Choose overwrite only when you mean to discard the change on disk.
