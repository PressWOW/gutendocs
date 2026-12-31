---
# docs-prior-knowledge: Has a working project and uses an AI agent in a terminal or editor.
# docs-task: Install the bundled Gutendocs skill for your agent and collaborate safely on the same local files.
# docs-goal: Install and update the agent skill globally, run safe turn-based editing between Gutenberg and an agent, and use internal review comments (:comment) to pass notes without publishing them.
# docs-scope: Installing and updating with gutendocs skill install --global (including reinstall overwrite warning), what the skill teaches an agent, turn-based editing workflow, :comment review notes, and validating edits with gutendocs check.
# docs-out-of-scope: General agent configuration for specific third-party AI tools, or authoring new agent skills from scratch.
title: Work with agents
order: 70
seo:
  description: Install the bundled Gutendocs skill for your agent, take turns editing the same local files with Gutenberg, pass review notes with :comment, and validate agent edits.
---

You and your agent edit the same local Markdown files in a Gutendocs project. The bundled Gutendocs skill gives your agent the project rules it needs, so it can run the CLI, edit pages and configuration, and validate its work without learning the format by trial and error.

## Before you start

Open a working Gutendocs project in your terminal. You also need an agent that reads skills from `~/.agents/skills/` and that can run commands and edit files in your project folder.

If you want to edit a page yourself first, see [Edit in Gutenberg](./edit-in-gutenberg.md) for the visual workflow and [Write in Markdown](./write-in-markdown.md) for the file format. This guide covers the shared workflow between you and your agent.

## Install or update the skill

The command installs the bundled skill for the current user. It works from any folder, and you do not need a `gutendocs.json` file in that folder. Run the same command again to update the skill after you update Gutendocs.

**Warning:** Reinstalling overwrites the bundled skill files in `~/.agents/skills/gutendocs/` with the versions that ship with Gutendocs. The command keeps custom files that you added to that folder.

```bash
gutendocs skill install --global
```

Gutendocs reports the folder it installed to, which is `~/.agents/skills/gutendocs/` for the current user, and lists the files it created, updated, or left unchanged. After you install or update the skill, start a new agent session so the agent loads the current version.

If your project contains a project-local skill at `.agents/skills/gutendocs`, Gutendocs reports that copy instead. A project-local copy takes precedence over the global copy for agents that work in that project. If you want agents to load the global skill, remove the project-local copy.

For the exact command syntax and options, see [CLI](../reference/cli.md).

## What the skill teaches your agent

The skill gives your agent working rules for Gutendocs, not a copy of this documentation. It covers the areas that an agent needs when it changes a project:

- The CLI workflow, from `gutendocs init` and `gutendocs edit` to `gutendocs check` and `gutendocs build`, including which command to run after a change.
- Safe Markdown editing, including frontmatter, relative `.md` links, local media paths, directives, and Gutenberg block markup.
- Turn-based editing, so the agent waits for a save in Gutenberg before it edits the same file and preserves text and markup that it did not change.
- Project configuration in `gutendocs.json`, plus themes, custom blocks, and plugins, with reference files that the agent loads only when a task needs them.
- Verification, so the agent runs `gutendocs check` after edits and runs `gutendocs build` when a change affects rendering.

The skill does not configure your agent, choose a model, or grant permissions. You set those controls in your agent tool, and you review what the agent proposes and writes.

## Take turns on the same file

You, Gutenberg, and your agent can all work on one project, but only one writer should change a file at a time. Gutendocs has no lock that stops another writer, so the last save overwrites earlier saves.

Use this sequence for a shared file:

1. Finish your edit in Gutenberg and select **Save**. Wait until **Save** clears.
2. Tell your agent which file to change and what result you want. When more than one file could match, name the file, such as `docs/pages/guides/example.md`.
3. Let the agent edit the file and run `gutendocs check`. While the agent works on that file, do not type in Gutenberg or in your text editor.
4. Read the agent changes in the file or in your version control diff. Check the wording, links, and block markup, not only the validation result.
5. Open the page in Gutenberg to continue visually. When Gutenberg has no unsaved changes, it loads the new file content on its own, and you do not need to restart `gutendocs edit`.

When you take the next turn in Gutenberg, save before you ask the agent to edit that file again. If a file changed while you have unsaved edits in Gutenberg, Gutenberg shows **Save my copy** and **Reload from disk**. See [Edit in Gutenberg](./edit-in-gutenberg.md) for how to recover both versions.

Give an agent a bounded task for each turn. A clear request names the page, the change, and any text or blocks that the agent must leave alone. Small turns make the diff readable and keep a mistake from spreading across pages that you did not ask the agent to touch.

## Leave review notes with :comment

A review comment attaches an internal note to a span of text in a Markdown file. You can leave a note for your agent, and your agent can leave a note for you when it needs a decision or flags a passage for your review.

Write the note in `:comment[...]` before the marked text, and close the span with `:comment[]`:

```markdown
:comment[Confirm the version with the team]Run `gutendocs check`:comment[] before you build.
```

The note is one line of plain text. The marked text must contain at least one visible character, and it can contain bold, italic, code, links, and a tooltip. Comments cannot nest or overlap, and `gutendocs check` rejects an empty, nested, overlapping, or unmatched comment.

You and your agent see the marked text in Markdown, in Gutenberg, and in `gutendocs preview`. `gutendocs build` removes the note and keeps the marked text, so a review comment never appears in the published site.

Do not put secrets or other private values in a review comment in a shared repository. Anyone who can read the repository can read the note, even though the built site omits it.

When your agent reads a note, ask it to report how it resolved the note. After you accept the change, ask it to remove the `:comment[...]` markers. Keep an open comment in the file while the question stays open, so the next reader sees the note in context.

## Validate agent edits

After your agent finishes a turn, run validation from the project root, even when the agent reports that it already ran the check:

```bash
gutendocs check
```

`gutendocs check` validates configuration, frontmatter, links, heading anchors, local assets, and round-trip integrity. A clean run reports `0 errors`. When the command reports an error, fix the file and line that the message names, or ask your agent to fix its own change and run the command again.

Validation does not replace your review. `gutendocs check` confirms that a file follows Gutendocs rules, but it does not check whether the agent wrote the right sentence, kept the meaning of a paragraph, or changed a page that you meant to leave alone. Read the diff before you commit, and run `gutendocs build` when the change affects how a page renders.
