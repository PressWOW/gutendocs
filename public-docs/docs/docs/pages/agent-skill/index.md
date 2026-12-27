---
# docs-goal: Load the bundled skill, give a coding agent a bounded task, review its edits, and keep a customized skill current.
# docs-audience: Single reader using coding agents
# docs-proficiency: Intermediate
title: Agent skill
order: 60
parent: write-pages/index
seo:
  description: Load the bundled Gutendocs coding agent skill, run a bounded task on your project, review diffs, hand off safely with Gutenberg, and update a customized skill.
---

`gutendocs init` (and empty-folder `gutendocs edit`) installs a coding agent skill at:

```text title="Project skill path"
.agents/skills/gutendocs/SKILL.md
```

The skill teaches coding agents Gutendocs folder rules, frontmatter conventions, directives, CLI commands, and how to extend a project without guessing.

Running `gutendocs init`, `gutendocs edit`, or `gutendocs preview` refreshes an unmodified bundled skill automatically after CLI updates while leaving a customized skill file untouched.

## Confirm your agent loaded the skill

`.agents/skills/` follows the Agent Skills convention, though discovery varies by tool:

1. Open the project in your coding agent and check its loaded or available skills list for `gutendocs`.
2. If your agent uses a different path, point it at `.agents/skills/gutendocs/SKILL.md` and tell it to follow that file.
3. If you want to verify before editing, ask the agent what frontmatter and directive syntax it would use for a new top-level page and confirm its answer matches the skill.

## Run a bounded task on the starter project

On a starter project created with `gutendocs init my-docs`, give your agent a focused prompt:

```text title="Starter agent prompt"
Add a top-level Quick reference page at docs/pages/quick-reference.md with a short note callout and a steps block for checking and building, and link to it from docs/pages/index.md. Keep existing content on the home page unchanged.
```

Verify the agent's work before accepting it:

1. Open and read `docs/pages/quick-reference.md` directly on disk to check `parent: null`, the callout, the steps block, and every technical claim. Open `docs/pages/index.md` to confirm the relative link `quick-reference.md` and verify that existing content stayed unchanged.
2. If your project is in a Git repository, run `git status` and `git diff` to review new and modified files.
3. Run `gutendocs check`, then `gutendocs build` (or `gutendocs preview` to inspect the local WordPress frontend). `gutendocs check` validates structure, frontmatter, links, anchors, and assets; it does not verify prose accuracy.
4. Open the changed pages in `gutendocs edit` to confirm they load cleanly in Gutenberg.

:::tip[Point the agent at an existing page]
When adding a page to a real project, point your agent at a similar page in `docs/pages/` and ask it to match that page's structure and tone.
:::

## Hand off safely between Gutenberg and an agent

Gutendocs does not merge simultaneous edits to the same file. Follow this order:

:::steps
1. Click **Save** in Gutenberg and wait for the save to finish before starting an agent edit on that file.
2. Let the agent edit and save the Markdown file, then review the diff and run `gutendocs check`.
3. Return to Gutenberg without restarting `gutendocs edit`. Opening the page loads the latest valid file, and an open clean editor refreshes automatically.
:::

If a file changes on disk while you still have unsaved edits in Gutenberg, see [When the file changes on disk](../authoring/index.md#when-the-file-changes-on-disk) for the **Save my copy** and **Reload from disk** recovery flow.

To build a custom block with your agent using the bundled skill, follow [Create a custom block](../customize/create-a-custom-block.md).

## Update a customized skill without losing changes

Because Gutendocs never overwrites a customized `.agents/skills/gutendocs/SKILL.md`, compare against a fresh temporary project after updating the CLI:

1. Check your installed CLI revision with `gutendocs --version` (see [CLI reference](../getting-started/cli-reference.md) for updating the CLI).
2. Scaffold a temporary project outside your working repository:

```sh title="Scaffold temporary skill copy"
gutendocs init ../gutendocs-skill-check
```

3. Diff your customized skill against the bundled copy:

```sh title="Compare customized skill"
diff -u .agents/skills/gutendocs/SKILL.md ../gutendocs-skill-check/.agents/skills/gutendocs/SKILL.md
```

4. Copy over the upstream updates you want while keeping your project-specific rules, then remove `../gutendocs-skill-check`.
