---
# docs-goal: Install the skill globally, give a coding agent a bounded task, review its edits, and keep the global skill current.
# docs-audience: Single reader using coding agents
# docs-proficiency: Intermediate
title: Agent skill
order: 60
parent: write-pages/index
seo:
  description: Install the Gutendocs coding agent skill globally, run a bounded task on your project, review diffs, and hand off safely with Gutenberg.
---

Install the coding agent skill once for your user account. Rerunning the command replaces any edits you made to the bundled files (`SKILL.md` and the bundled `references/` files), keeps any extra files you added in `~/.agents/skills/gutendocs/`, and leaves project-local `.agents/skills/gutendocs/` copies alone:

```sh title="Install the skill globally"
gutendocs skill install --global
```

The command works outside any project. It installs `SKILL.md` and the `references/` files (`blocks.md`, `project.md`, and `custom-blocks.md`) to:

```text title="Global skill path"
~/.agents/skills/gutendocs/
```

`gutendocs init`, `gutendocs edit`, and `gutendocs preview` do not create `.agents/skills/gutendocs/` in a project.

The skill covers operating the CLI, managing a local project, and editing content safely. Agents load a reference file only when the task needs it: `references/blocks.md` for directives and Gutenberg block markup, `references/project.md` for `gutendocs.json`, frontmatter, theme slots, and plugins, and `references/custom-blocks.md` for creating or editing custom blocks.

## If a project still has a local skill

An existing `.agents/skills/gutendocs/` in a project takes precedence over the global copy for that project. `gutendocs skill install --global` and `gutendocs init` print a note when they see one. They do not delete or change it.

To use the global skill instead, move only `.agents/skills/gutendocs/` out of the project. Keep the copy if you customized it.

## Confirm your agent loaded the skill

1. Open your project in your coding agent and check its loaded or available skills list for `gutendocs`.
2. If your agent uses a different path, point it at `~/.agents/skills/gutendocs/SKILL.md` and tell it to follow that file.
3. Ask the agent what frontmatter and directive syntax it would use for a new top-level page, and check the answer against the skill before it edits.

## Run a bounded task on the starter project

On a starter project created with `gutendocs init my-docs`, give your agent a focused prompt:

```text title="Starter agent prompt"
Add a top-level Quick reference page at docs/pages/quick-reference.md with a short note callout and a steps block for checking and building, and link to it from docs/pages/index.md. Keep existing content on the home page unchanged.
```

Verify the work before you accept it:

1. Read `docs/pages/quick-reference.md` on disk. Check `parent: null`, the callout, the steps block, and every technical claim. Read `docs/pages/index.md` and check the relative link `quick-reference.md` and that existing content is unchanged.
2. If the project is a Git repository, run `git status` and `git diff`.
3. Run `gutendocs check`, then `gutendocs build`. You can also run `gutendocs preview` and open the site frontend (`/`) at the printed `Local:` address. `gutendocs check` validates structure, frontmatter, links, anchors, and assets. It does not verify prose accuracy.
4. Run `gutendocs edit`, open the WordPress Pages list (`/wp-admin/edit.php?post_type=page`) at the printed `Local:` address, and confirm the changed pages load in Gutenberg.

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

To create a custom block or theme with your agent, use `gutendocs scaffold block <slug>` or `gutendocs scaffold theme <slug> --type=classic|block`. See [Create a custom block](../customize/create-a-custom-block.md) and [CLI reference](../getting-started/cli-reference.md).

## Update the global skill

Run the install command again after updating the CLI. Rerunning it replaces any edits you made to the bundled files, keeps any extra files you added in `~/.agents/skills/gutendocs/`, and leaves project-local `.agents/skills/gutendocs/` copies alone:

```sh title="Update the global skill"
gutendocs skill install --global
```

Files that match the bundled copies are skipped. Changed bundled files are updated. Custom files and subfolders you added in `~/.agents/skills/gutendocs/` stay in place.
