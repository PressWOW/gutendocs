import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_FILENAME } from '../../config/index.js';
import { COMMAND_HELP_TEXT } from '../help.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(MODULE_DIR, '..', '..', '..');
const BUNDLED_SKILL_PATH = path.join(PACKAGE_ROOT, 'skills', 'gutendocs', 'SKILL.md');

const FALLBACK_SKILL_CONTENT = `---
name: gutendocs
description: Author and build documentation in a Gutendocs project.
---

# Gutendocs authoring guide

- Pages live under \`docs/pages/\` (\`docs/pages/index.md\` owns \`/\`).
- Posts live under \`docs/posts/\`.
- Every Markdown file starts with YAML frontmatter containing at least \`title\`.
- Use \`:::note[Title]\` ... \`:::\` for callouts.
- Run \`gutendocs edit\` to open the local Gutenberg editor.
- Run \`gutendocs build\` to generate the static site in \`dist/\`.
`;

function deriveTitle(targetDir) {
  const base = path.basename(path.resolve(targetDir));
  if (!base || base === '.' || base === '/') {
    return 'Docs';
  }
  const cleaned = base
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) {
    return 'Docs';
  }
  return cleaned
    .split(' ')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

function readBundledSkill() {
  if (existsSync(BUNDLED_SKILL_PATH)) {
    const stat = statSync(BUNDLED_SKILL_PATH);
    if (stat.isFile() && stat.size > 0) {
      return readFileSync(BUNDLED_SKILL_PATH, 'utf8');
    }
  }
  return FALLBACK_SKILL_CONTENT;
}

function buildStarterHomeMarkdown(title) {
  return `---
title: ${JSON.stringify(title)}
---

Welcome to ${title}. Edit this page visually with \`gutendocs edit\` or edit the Markdown file directly.

:::note[Next steps]
Run \`gutendocs edit\` to open Gutenberg, or \`gutendocs build\` to generate static output in \`dist/\`.
:::
`;
}

function mergeGitignore(existingText) {
  const required = ['dist/', '.gutendocs/'];
  const lines = existingText ? existingText.replace(/\r\n/g, '\n').split('\n') : [];
  const existingSet = new Set(lines.map((l) => l.trim()));
  const toAdd = required.filter((rule) => !existingSet.has(rule));
  if (toAdd.length === 0) {
    return { content: existingText, added: [] };
  }
  const base = existingText ? (existingText.endsWith('\n') ? existingText : `${existingText}\n`) : '';
  return {
    content: `${base}${toAdd.join('\n')}\n`,
    added: toAdd,
  };
}

/**
 * Parse CLI arguments for `gutendocs init [directory]`.
 *
 * @param {string[]} [args=[]]
 * @returns {{ directory: string | null, help: boolean }}
 */
export function parseInitArgs(args = []) {
  let directory = null;

  for (const arg of args) {
    if (arg === '-h' || arg === '--help') {
      return { directory: null, help: true };
    }
    if (arg.startsWith('-')) {
      const err = new Error(`Unknown option for "init": ${arg}`);
      err.stage = 'cli';
      err.hint = 'Usage: gutendocs init [directory]';
      throw err;
    }
    if (directory === null) {
      directory = arg;
    } else {
      const err = new Error(`Unexpected extra arguments for "init": ${arg}`);
      err.stage = 'init';
      err.hint = 'Usage: gutendocs init [directory]';
      throw err;
    }
  }

  return { directory, help: false };
}

/**
 * Execute `gutendocs init [directory]`.
 * Preflights collisions, preserves existing files, writes minimal gutendocs.json (`version` + `title` only),
 * starter home doc with Markdown + callout, docs/posts/, bundled agent skill, and .gitignore entries.
 */
export async function runInitCommand({ args = [], cwd = process.cwd(), stdout = process.stdout }) {
  const { directory, help } = parseInitArgs(args);
  if (help) {
    stdout.write(COMMAND_HELP_TEXT.init);
    return null;
  }

  const targetDir = directory ? path.resolve(cwd, directory) : path.resolve(cwd);

  // Preflight: ensure targetDir is not an existing file
  if (existsSync(targetDir) && !statSync(targetDir).isDirectory()) {
    const err = new Error(`Target path "${targetDir}" exists and is not a directory.`);
    err.stage = 'init';
    err.path = targetDir;
    err.hint = 'Choose a directory path for "gutendocs init [directory]".';
    throw err;
  }

  // Preflight file/directory type collisions before writing anything
  const dirTargets = [
    path.join(targetDir, 'docs'),
    path.join(targetDir, 'docs', 'pages'),
    path.join(targetDir, 'docs', 'posts'),
    path.join(targetDir, '.agents', 'skills', 'gutendocs'),
  ];
  for (const dirPath of dirTargets) {
    if (existsSync(dirPath) && !statSync(dirPath).isDirectory()) {
      const err = new Error(`Cannot create directory "${dirPath}": a file already exists at that path.`);
      err.stage = 'init';
      err.path = dirPath;
      err.hint = 'Remove or rename the conflicting file before running "gutendocs init".';
      throw err;
    }
  }

  const fileTargets = [
    path.join(targetDir, CONFIG_FILENAME),
    path.join(targetDir, 'docs', 'pages', 'index.md'),
    path.join(targetDir, '.agents', 'skills', 'gutendocs', 'SKILL.md'),
    path.join(targetDir, '.gitignore'),
  ];
  for (const filePath of fileTargets) {
    if (existsSync(filePath) && statSync(filePath).isDirectory()) {
      const err = new Error(`Cannot write file "${filePath}": a directory already exists at that path.`);
      err.stage = 'init';
      err.path = filePath;
      err.hint = 'Remove or rename the conflicting directory before running "gutendocs init".';
      throw err;
    }
  }

  mkdirSync(targetDir, { recursive: true });
  for (const dirPath of dirTargets) {
    mkdirSync(dirPath, { recursive: true });
  }

  const title = deriveTitle(targetDir);
  const created = [];
  const preserved = [];

  const configPath = path.join(targetDir, CONFIG_FILENAME);
  if (existsSync(configPath)) {
    preserved.push(CONFIG_FILENAME);
  } else {
    // Minimal gutendocs.json: ONLY version and title
    writeFileSync(configPath, `${JSON.stringify({ version: 1, title }, null, 2)}\n`, 'utf8');
    created.push(CONFIG_FILENAME);
  }

  const indexMdPath = path.join(targetDir, 'docs', 'pages', 'index.md');
  if (existsSync(indexMdPath)) {
    preserved.push('docs/pages/index.md');
  } else {
    writeFileSync(indexMdPath, buildStarterHomeMarkdown(title), 'utf8');
    created.push('docs/pages/index.md');
  }

  const skillPath = path.join(targetDir, '.agents', 'skills', 'gutendocs', 'SKILL.md');
  if (existsSync(skillPath)) {
    preserved.push('.agents/skills/gutendocs/SKILL.md');
  } else {
    writeFileSync(skillPath, readBundledSkill(), 'utf8');
    created.push('.agents/skills/gutendocs/SKILL.md');
  }

  const gitignorePath = path.join(targetDir, '.gitignore');
  const existingGitignore = existsSync(gitignorePath) ? readFileSync(gitignorePath, 'utf8') : '';
  const merged = mergeGitignore(existingGitignore);
  if (merged.added.length > 0) {
    writeFileSync(gitignorePath, merged.content, 'utf8');
    created.push(existingGitignore ? `.gitignore (+${merged.added.join(', ')})` : '.gitignore');
  } else {
    preserved.push('.gitignore');
  }

  const relRoot = path.relative(cwd, targetDir) || '.';
  stdout.write(`Initialized Gutendocs project in ${relRoot}\n`);
  if (created.length > 0) {
    stdout.write(`Created: ${created.join(', ')}\n`);
  }
  if (preserved.length > 0) {
    stdout.write(`Preserved: ${preserved.join(', ')}\n`);
  }
  stdout.write('Next: run "gutendocs edit"\n');

  return { targetDir, created, preserved };
}
