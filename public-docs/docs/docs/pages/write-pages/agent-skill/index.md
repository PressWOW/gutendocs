---
# docs-goal: Install the global skill, ask an agent to work on a starter project, review its edits, and hand off safely with Gutenberg.
# docs-audience: Single reader using an agent
# docs-proficiency: Intermediate
title: Agent skill
order: 60
seo:
  description: Install the Gutendocs agent skill globally, run a bounded task on your project, review diffs, and hand off safely with Gutenberg.
---

Install the Gutendocs agent skill once for your user account, then ask your agent to create or update pages in your project.

## 1. Install the skill globally

Run this command anywhere (it works outside any project). Reinstalling replaces edits to bundled files (`SKILL.md` and the three `references/` files) while leaving extra custom files in `~/.agents/skills/gutendocs/` and project-local `.agents/skills/gutendocs/` copies untouched:

```sh title="Install the skill globally"
gutendocs skill install --global
```

This writes `SKILL.md` and three on-demand reference files (`references/blocks.md`, `references/project.md`, and `references/custom-blocks.md`) into `~/.agents/skills/gutendocs/`.

## 2. Confirm your agent sees the skill

1. Open your project in your agent and check its loaded skills list for `gutendocs`.
2. If your agent uses a different skill directory, point it at `~/.agents/skills/gutendocs/SKILL.md`.
3. Ask the agent what frontmatter and directive syntax it would use for a new top-level page before letting it edit files.

## 3. Run a bounded task on the starter project

Inside a starter project created with `gutendocs init my-docs`, give your agent one clear task:

```text title="Starter agent prompt"
Add a top-level Quick reference page at docs/pages/quick-reference.md with a short note callout and a steps block for checking and building, and link to it from docs/pages/index.md. Keep existing content on the home page unchanged.
```

Verify the result before keeping it:

1. Read `docs/pages/quick-reference.md` and `docs/pages/index.md` (check that the new page sits directly in `docs/pages/` so it stays top-level, the relative link `quick-reference.md`, and every factual claim).
2. If the project uses Git, run `git status` and `git diff`.
3. Run `gutendocs check` and `gutendocs build` (or `gutendocs preview` and open the printed `Local:` link). `gutendocs check` verifies links, frontmatter, and assets, not prose accuracy.
4. Run `gutendocs edit` and open the changed pages in Gutenberg to confirm they load cleanly.

:::tip[Point the agent at an existing page]
When adding a page to an existing site, name a similar page in `docs/pages/` and ask the agent to match its structure.
:::

## 4. Hand off safely between Gutenberg and an agent

Gutendocs does not merge simultaneous edits to the same file:

:::steps
1. Click **Save** in Gutenberg before asking an agent to edit that file.
2. Let the agent edit the Markdown file, review the diff, and run `gutendocs check`.
3. Return to Gutenberg without restarting `gutendocs edit`. If a page is open and you have not typed anything you have yet to save, Gutenberg shows the new version on its own.
:::

If a file changes while you have typed in Gutenberg and not saved yet, see [If you change a file while Gutenberg is open](../authoring/index.md#if-you-change-a-file-while-gutenberg-is-open).

To scaffold a custom block or theme with your agent, use `gutendocs scaffold block <slug>` or `gutendocs scaffold theme <slug> --type=classic|block`; see [Create a custom block](../../customize/create-a-custom-block.md) and [CLI reference](../../look-it-up/cli-reference.md).

## Update the skill or handle a project-local copy

After updating the Gutendocs CLI, run `gutendocs skill install --global` again to refresh the bundled skill files.

`gutendocs init`, `gutendocs edit`, and `gutendocs preview` do not create `.agents/skills/gutendocs/` in projects. If an older project still has `.agents/skills/gutendocs/`, that copy takes precedence for that project; Gutendocs prints a note and leaves it untouched. Move `.agents/skills/gutendocs/` out of the project to use the global skill instead.
