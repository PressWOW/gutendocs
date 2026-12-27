---
# docs-goal: Set up, prompt, review, and update a coding agent that writes pages
# docs-audience: Developers using coding agents
# docs-proficiency: intermediate
title: Agent skill
order: 60
parent: write-pages/index
seo:
  description: Teach a coding agent to write Gutendocs pages with the bundled skill, review its edits file by file, and update the skill safely.
---

Writers edit pages visually in Gutenberg, the WordPress block editor. Developers and coding agents edit the same Markdown files directly. A Gutendocs project includes a skill file that teaches coding agents how to write pages and run the CLI, so they use valid frontmatter and block syntax instead of guessing. `gutendocs init` installs it at:

```text title="project skill path"
.agents/skills/gutendocs/SKILL.md
```

`gutendocs init` uses whichever Gutendocs CLI version is installed. It never overwrites an existing skill file, so re-running `init` adds the file if it is missing and leaves a customized file as it is.

## Install the CLI before you use the skill

Install Gutendocs first, then run `gutendocs --version`. [Getting started](../getting-started/index.md) has the install command and prerequisites, and [CLI reference](../getting-started/cli-reference.md) has update and uninstall steps.

## Does your agent load the skill?

`.agents/skills/` is the Agent Skills convention, but not every coding agent looks there. Check how your agent discovers skills before you use the prompt below:

1. Look for the skill in your agent's loaded or available skills after you open the project. Names and menus differ between agents.
2. If your agent uses a different folder or file, point it directly at `.agents/skills/gutendocs/SKILL.md` and ask it to follow that file.
3. If you're unsure, ask the agent which frontmatter fields and block directives it would use for a new page, and compare its answer with the skill file.

## Copyable prompt for a starter project

Use this prompt on a fresh project created with `gutendocs init my-docs`. No visual edit is needed first. Open your coding agent in the project root and give it this prompt:

```text title="agent-prompt.txt"
Add a top-level Getting started page with a short note callout and a steps block for the first build, and link to it from the home page.
```

Check the result:

1. Open `docs/pages/getting-started.md` and check for `parent: null`, the note, and the build steps. Open `docs/pages/index.md` and check that the new link points to `getting-started.md` and that existing blocks are unchanged.
2. Run `gutendocs check`, then `gutendocs build`, then `gutendocs preview` to open the local WordPress site frontend. `gutendocs check` validates configuration, frontmatter, links, and assets. Read the page to confirm every product claim matches your project.
3. Run `gutendocs edit` (reusing the running local WordPress session, or starting it after stopping `preview`) and open the new page in Gutenberg to check that it loads before the next edit.

## What the skill covers

The agent reads `gutendocs.json` at the project root first when present. `paths` and `postTypes` tell it where to find content and where `gutendocs build` exports static output. `siteUrl` sets the public address. `defaults` sets site-wide SEO and feed settings. `sitemap` and `robots` control `sitemap.xml` and `robots.txt`.

For edits, the skill sets these rules:

- Ground product claims in project evidence and omit unsupported flags, options, exit codes, or sample outputs. Ask for essential missing facts before adding public content rather than writing editorial questions into published pages, and keep any explicitly requested draft at `status: draft` and unlinked from published pages.
- Make targeted edits to the requested files and sections only. Preserve Gutenberg block comments and wrapper HTML, existing frontmatter style and unknown keys, and any uncommitted local edits in the working tree.
- Run `gutendocs check` after editing for a fast check that does not start WordPress, then run `gutendocs build`. Fix errors the edit caused. If `gutendocs check` or the build reports a pre-existing error in an unrelated file, leave that file untouched and report the file, line, and error as an existing blocker.
- Give each page a `title`. Use `order` and `parent` to position it in navigation and `status` to mark it as `publish` or `draft`. For a top-level sibling page under `docs/pages/`, such as `docs/pages/getting-started.md`, set `parent: null`. If you omit `parent` there, Gutendocs infers `parent: index` and nests the page under the home page (`docs/pages/index.md`).
- Write only explicit overrides for `seo.title`, `seo.description`, `seo.noindex`, `seo.image`, and `feed` in frontmatter. Omitted fields inherit values from the folder’s `contentTypes` settings, then from `defaults` in `gutendocs.json`.
- Set `featuredImage` on the entry itself using a path relative to its Markdown file. Social cards use the entry’s `seo.image` first, then its Featured Image, then the configured image.
- Use the built-in documentation directives: callouts (`note`, `tip`, `warning`, `danger`), `tabs` with `tab` children, `steps`, `cards` with `card` children, and `since` for a version badge. A fenced code block with a language and `title="..."` becomes the enhanced code block with a filename header and copy button.
- Custom blocks in `blocks/<slug>/` are standard WordPress blocks with `block.json` as the only metadata file. Add a `gutendocs` object in `block.json` for a Markdown directive, and render with `render.php` or a static `save()` in `editor.js`. Custom blocks can use standard WordPress PHP during `gutendocs edit` and `gutendocs build`. A `gutendocs.json` file inside a block folder is rejected. See [Extending Gutendocs](../extending/index.md#custom-blocks).
- Run the CLI as `gutendocs init`, `gutendocs edit`, `gutendocs check`, `gutendocs build`, `gutendocs preview`, and `gutendocs update-wordpress`. When asked to prepare or verify a release, run `gutendocs build` (or `gutendocs build --output <folder>`) and stop; transfer files externally only when expressly asked to publish.
- Use `aliases` for old published routes. A URL alias preserves published URL links with a portable HTML redirect stub when a page moves, while relative `.md` links and `parent` keys point to files and navigation and need a manual update.

## Working with an agent in a Gutendocs project

A fresh `gutendocs init` project has one page, `docs/pages/index.md`. Use the prompt at the top of this page on that starter project as written:

:::steps
1. Run `gutendocs init` in the project, or check that `.agents/skills/gutendocs/SKILL.md` already exists in an older project.
2. Open your coding agent in the project root and confirm it has loaded the skill.
3. Give the agent the prompt from [Copyable prompt for a starter project](#copyable-prompt-for-a-starter-project).
4. Check the new and changed files, run `gutendocs check`, `gutendocs build`, and `gutendocs preview`, and stop the preview with `Ctrl+C`. In a Git repository, you can also run `git status` to list untracked files and `git diff` to review unstaged changes to tracked files. `git diff` skips the contents of untracked files.
5. Run `gutendocs edit` again and open the changed pages in Gutenberg to check that they load before the next round of edits.
:::

:::tip[Give the agent a page to imitate]
Agents copy structure well. On a starter project, point yours at `docs/pages/index.md` and say "match this page's frontmatter and heading structure." A real page in the project gives more consistent results than a long description of the format.
:::

## Handing a page between a writer, an agent, and a developer

### Two-editor handoff prompt

Use this prompt only after a writer has changed the starter note in Gutenberg to `Before you begin` with the text `Create a project folder.` and clicked **Save** (see [Getting started](../getting-started/index.md#edit-visually)). Give your coding agent this prompt:

```text title="agent-prompt.txt"
In docs/pages/index.md, change only 'Create a project folder.' to 'Create an empty project folder.' Keep the note title and the rest of the page unchanged.
```

The agent edits `docs/pages/index.md` only. After the edit, the note is `:::note[Before you begin]` with the text `Create an empty project folder.`

Writers and agents edit the same Markdown files. Gutendocs does not merge simultaneous edits, so save in Gutenberg before an agent edits the same file. You do not need to restart `gutendocs edit` after an agent finishes editing or adds a valid new file: opening a page loads the latest valid file, an open page with no unsaved edits refreshes automatically, and admin lists show a notice with a refresh link when new files are available. Use this order:

:::steps
1. The writer runs `gutendocs edit` and edits the page in Gutenberg. The writer is signed in with no login screen. For the editor address and the "Launch token has already been used" message, see [CLI reference](../getting-started/cli-reference.md).
2. The writer clicks **Save** and waits for the save to finish. Gutendocs writes the change back to the Markdown file in place. Frontmatter and blocks the writer did not touch stay unchanged.
3. The coding agent makes a targeted Markdown edit, finishes saving the file, and stops editing that file.
4. The developer reads each new or changed Markdown file, runs `gutendocs check`, `gutendocs build`, and `gutendocs preview`, and checks the result at the address printed in the terminal. For a private draft preview, see [CLI reference](../getting-started/cli-reference.md#build-drafts). Stop `gutendocs preview` with `Ctrl+C` when done.
5. The writer opens the changed page in Gutenberg, or waits for an open clean page to show the updated file, before typing again. Restarting `gutendocs edit` is not required.
:::

A clean page updates automatically, so a conflict warning appears only when the writer has unsaved edits in Gutenberg. Neither choice in that warning is a default: preserve any edits you want to keep separately before choosing. **Reload from disk** discards the writer's unsaved editor edits to load the file on disk; **Overwrite file on disk** discards the file change on disk to write the editor version (and stops if another external edit arrived first). If you need both versions, copy the unsaved edits first, choose **Reload from disk**, and reapply them. See [Authoring](../authoring/index.md#when-the-markdown-file-changes-on-disk) for invalid, moved, and deleted file behavior.

## Updating an existing skill without losing customizations

Re-running `gutendocs init` in your working project will not update a customized skill, because `init` preserves an existing `.agents/skills/gutendocs/SKILL.md`. To see what a newer CLI version ships, compare against a separate project instead of touching the installed file:

1. Run `gutendocs --version` to record the installed commit and compare it with the commit you intend to use. A standalone install from the public GitHub repository prints `0.0.0 (github PressWOW/gutendocs#<sha>)`, so you do not need a kept `../gutendocs` checkout. A CLI installed from a local checkout prints `0.0.0 (checkout <sha>)` with the checkout commit. Gutendocs is not published on npm yet.
2. Initialize a separate, empty project outside the working project, for example `gutendocs init ../gutendocs-skill-check`. Leave your working project's `.agents/skills/gutendocs/SKILL.md` in place without removing or moving it.
3. Compare the fresh bundled file in the temporary project against the copy in your working project: `diff -u .agents/skills/gutendocs/SKILL.md ../gutendocs-skill-check/.agents/skills/gutendocs/SKILL.md`.
4. If you stop here, delete the temporary `../gutendocs-skill-check` folder. Your working project stays completely untouched.
5. To adopt changes, back up your local `.agents/skills/gutendocs/SKILL.md` first, or make sure it is committed in Git. Bring across only the upstream updates you want, keeping your project-specific instructions in place throughout. Then delete the temporary folder and confirm your coding agent discovers and loads the updated skill, using the checks under "Does your agent load the skill?" above.
