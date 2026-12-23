---
title: Agent Skill
order: 60
---

Gutendocs projects carry a skill file that teaches coding agents how to author pages and run the CLI in that project, so an agent writes valid frontmatter and real block syntax instead of guessing. `gutendocs init` installs it at:

```text title="project skill path"
.agents/skills/gutendocs/SKILL.md
```

## What the skill covers

The bundled skill walks an agent through the same rules this documentation states:

- Pages live under `docs/pages/` and `docs/pages/index.md` owns `/`.
- Every Markdown file starts with YAML frontmatter containing at least `title`, plus `order`, `parent`, and `status` when needed.
- Documentation patterns use the built-in directives: callouts (`note`, `tip`, `warning`, `danger`), `tabs` and `tab`, fenced code with `title="..."`, `steps`, `cards` and `card`, and `since`.
- `gutendocs edit` opens the local editor, `gutendocs build` writes the static site, and `gutendocs deploy` publishes a configured target.

## Working with an agent in a Gutendocs project

:::steps
1. Run `gutendocs init` in the project, or check that `.agents/skills/gutendocs/SKILL.md` already exists in an older project.
2. Open your coding agent in the project root, so it picks up the skill from `.agents/skills/`.
3. Ask for the change in reader terms, for example "add an install page under Getting Started and link it from the home page cards."
4. Review the agent's diff like any other change. Pages are plain files, so the review is a normal Git review.
5. Run `gutendocs build` and read the output before you deploy.
:::

:::tip[Give the agent a page to imitate]
Agents copy structure well. Point yours at a finished page in the same section and say "match this page's frontmatter and heading structure." Consistent pages come from examples more reliably than from long instructions.
:::

## Keeping humans and agents in sync

Agents edit files; humans often prefer `gutendocs edit`. Both write the same Markdown, so there is nothing to reconcile beyond normal Git conflicts. If a page is open in the visual editor, let that edit save before an agent rewrites the same file, and commit after each finished change so the history shows who changed what and why.

Next: [Licensing and Commercial Terms](../licensing/index.md).
