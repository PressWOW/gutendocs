import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_FILENAME } from '../../config/index.js';
import { COMMAND_HELP_TEXT } from '../help.js';

function resolveRealPathSafe(filePath) {
  try {
    return realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

const MODULE_DIR = path.dirname(resolveRealPathSafe(fileURLToPath(import.meta.url)));
const PACKAGE_ROOT = path.resolve(MODULE_DIR, '..', '..', '..');
const BUNDLED_SKILL_PATH = path.join(PACKAGE_ROOT, 'skills', 'gutendocs', 'SKILL.md');

const REQUIRED_GITIGNORE_RULES = ['dist/', '.gutendocs/'];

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

function createInitError(message, filePath, hint) {
  const err = new Error(message);
  err.stage = 'init';
  err.path = filePath;
  err.hint = hint;
  return err;
}

function lstatOrNull(targetPath) {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

function assertSafeDirectoryTarget(dirPath, { isTargetRoot = false } = {}) {
  const stat = lstatOrNull(dirPath);
  if (!stat) {
    return null;
  }
  if (stat.isSymbolicLink()) {
    throw createInitError(
      `Refusing to use symbolic link at "${dirPath}".`,
      dirPath,
      'Remove or replace the symbolic link before running "gutendocs init".',
    );
  }
  if (!stat.isDirectory()) {
    throw createInitError(
      isTargetRoot
        ? `Target path "${dirPath}" exists and is not a directory.`
        : `Cannot create directory "${dirPath}": a file already exists at that path.`,
      dirPath,
      isTargetRoot
        ? 'Choose a directory path for "gutendocs init [directory]".'
        : 'Remove or rename the conflicting file before running "gutendocs init".',
    );
  }
  return stat;
}

function assertSafeFileTarget(filePath) {
  const stat = lstatOrNull(filePath);
  if (!stat) {
    return null;
  }
  if (stat.isSymbolicLink()) {
    throw createInitError(
      `Refusing to use symbolic link at "${filePath}".`,
      filePath,
      'Remove or replace the symbolic link before running "gutendocs init".',
    );
  }
  if (stat.isDirectory()) {
    throw createInitError(
      `Cannot write file "${filePath}": a directory already exists at that path.`,
      filePath,
      'Remove or rename the conflicting directory before running "gutendocs init".',
    );
  }
  if (!stat.isFile()) {
    throw createInitError(
      `Cannot write file "${filePath}": target exists and is not a regular file.`,
      filePath,
      'Remove or replace the conflicting path before running "gutendocs init".',
    );
  }
  return stat;
}

function preflightTargetDirectory(cwd, directory) {
  const resolvedCwd = path.resolve(cwd);
  const targetDir = directory ? path.resolve(resolvedCwd, directory) : resolvedCwd;

  if (directory) {
    const rel = path.relative(resolvedCwd, targetDir);
    if (rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
      const segments = rel.split(path.sep).filter(Boolean);
      let cursor = resolvedCwd;
      for (let i = 0; i < segments.length; i += 1) {
        cursor = path.join(cursor, segments[i]);
        const stat = assertSafeDirectoryTarget(cursor, {
          isTargetRoot: i === segments.length - 1,
        });
        if (!stat) {
          return targetDir;
        }
      }
      return targetDir;
    }

    if (!path.isAbsolute(directory)) {
      const normalized = path.normalize(directory);
      const parts = normalized.split(path.sep).filter((part) => part && part !== '.');
      let upCount = 0;
      while (upCount < parts.length && parts[upCount] === '..') {
        upCount += 1;
      }
      if (upCount < parts.length) {
        let cursor = path.resolve(resolvedCwd, ...parts.slice(0, upCount));
        for (let i = upCount; i < parts.length; i += 1) {
          cursor = path.join(cursor, parts[i]);
          const stat = assertSafeDirectoryTarget(cursor, {
            isTargetRoot: i === parts.length - 1,
          });
          if (!stat) {
            return targetDir;
          }
        }
        return targetDir;
      }
    }
  }

  assertSafeDirectoryTarget(targetDir, { isTargetRoot: true });
  return targetDir;
}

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
  try {
    const stat = statSync(BUNDLED_SKILL_PATH);
    if (stat.isFile() && stat.size > 0) {
      return readFileSync(BUNDLED_SKILL_PATH);
    }
  } catch {
    // Fall back to embedded starter skill if bundled file is unavailable
  }
  return Buffer.from(FALLBACK_SKILL_CONTENT, 'utf8');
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

function createFileIfMissing(filePath, content) {
  const existing = assertSafeFileTarget(filePath);
  if (existing) {
    return false;
  }
  try {
    writeFileSync(
      filePath,
      content,
      Buffer.isBuffer(content) ? { flag: 'wx' } : { encoding: 'utf8', flag: 'wx' },
    );
    return true;
  } catch (err) {
    if (err?.code === 'EEXIST') {
      assertSafeFileTarget(filePath);
      return false;
    }
    throw err;
  }
}

function findMissingGitignoreRules(existingBytes) {
  const existingText = existingBytes.toString('utf8');
  const lines = existingText.split(/\r?\n/);
  const existingSet = new Set(lines.map((line) => line.trim()));
  return REQUIRED_GITIGNORE_RULES.filter((rule) => !existingSet.has(rule));
}

function writeAllSync(fd, buffer, filePath) {
  let offset = 0;
  while (offset < buffer.length) {
    const written = writeSync(fd, buffer, offset, buffer.length - offset);
    if (written <= 0) {
      throw createInitError(
        `Failed to append to "${filePath}".`,
        filePath,
        'Verify write permissions on .gitignore and retry "gutendocs init".',
      );
    }
    offset += written;
  }
}

function ensureGitignore(gitignorePath) {
  const existingStat = assertSafeFileTarget(gitignorePath);
  if (!existingStat) {
    try {
      writeFileSync(gitignorePath, `${REQUIRED_GITIGNORE_RULES.join('\n')}\n`, {
        encoding: 'utf8',
        flag: 'wx',
      });
      return { action: 'created', added: [...REQUIRED_GITIGNORE_RULES] };
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        throw err;
      }
      assertSafeFileTarget(gitignorePath);
    }
  }

  const noFollow = constants.O_NOFOLLOW ?? 0;
  let existingBytes;
  let readFd;
  try {
    readFd = openSync(gitignorePath, constants.O_RDONLY | noFollow);
    if (!fstatSync(readFd).isFile()) {
      throw createInitError(
        `Refusing to read non-regular file "${gitignorePath}".`,
        gitignorePath,
        'Remove or replace the conflicting path before running "gutendocs init".',
      );
    }
    existingBytes = readFileSync(readFd);
  } catch (err) {
    if (err?.code === 'ELOOP') {
      throw createInitError(
        `Refusing to use symbolic link at "${gitignorePath}".`,
        gitignorePath,
        'Remove or replace the symbolic link before running "gutendocs init".',
      );
    }
    throw err;
  } finally {
    if (readFd !== undefined) {
      closeSync(readFd);
    }
  }

  const missing = findMissingGitignoreRules(existingBytes);
  if (missing.length === 0) {
    return { action: 'preserved', added: [] };
  }

  let appendFd;
  try {
    appendFd = openSync(gitignorePath, constants.O_WRONLY | constants.O_APPEND | noFollow);
    if (!fstatSync(appendFd).isFile()) {
      throw createInitError(
        `Refusing to append to non-regular file "${gitignorePath}".`,
        gitignorePath,
        'Remove or replace the conflicting path before running "gutendocs init".',
      );
    }
    const needsLeadingNewline =
      existingBytes.length > 0 && existingBytes[existingBytes.length - 1] !== 0x0a;
    const prefix = needsLeadingNewline ? '\n' : '';
    const appendBuf = Buffer.from(`${prefix}${missing.join('\n')}\n`, 'utf8');
    writeAllSync(appendFd, appendBuf, gitignorePath);
  } catch (err) {
    if (err?.code === 'ELOOP') {
      throw createInitError(
        `Refusing to use symbolic link at "${gitignorePath}".`,
        gitignorePath,
        'Remove or replace the symbolic link before running "gutendocs init".',
      );
    }
    throw err;
  } finally {
    if (appendFd !== undefined) {
      closeSync(appendFd);
    }
  }

  return { action: 'appended', added: missing };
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
 * Preflights collisions and symlink redirections, preserves existing files without overwrite,
 * writes minimal gutendocs.json (`version` + `title` only), starter home doc with Markdown + callout,
 * docs/posts/, bundled agent skill, and append-only .gitignore entries.
 */
export async function runInitCommand({ args = [], cwd = process.cwd(), stdout = process.stdout }) {
  const { directory, help } = parseInitArgs(args);
  if (help) {
    stdout.write(COMMAND_HELP_TEXT.init);
    return null;
  }

  const targetDir = preflightTargetDirectory(cwd, directory);

  // Preflight every scaffold ancestor, directory, and file target before writing anything
  const dirTargets = [
    path.join(targetDir, 'docs'),
    path.join(targetDir, 'docs', 'pages'),
    path.join(targetDir, 'docs', 'posts'),
    path.join(targetDir, '.agents'),
    path.join(targetDir, '.agents', 'skills'),
    path.join(targetDir, '.agents', 'skills', 'gutendocs'),
  ];

  const configPath = path.join(targetDir, CONFIG_FILENAME);
  const indexMdPath = path.join(targetDir, 'docs', 'pages', 'index.md');
  const skillPath = path.join(targetDir, '.agents', 'skills', 'gutendocs', 'SKILL.md');
  const gitignorePath = path.join(targetDir, '.gitignore');

  const fileTargets = [configPath, indexMdPath, skillPath, gitignorePath];

  for (const dirPath of dirTargets) {
    assertSafeDirectoryTarget(dirPath);
  }
  for (const filePath of fileTargets) {
    assertSafeFileTarget(filePath);
  }

  mkdirSync(targetDir, { recursive: true });
  assertSafeDirectoryTarget(targetDir, { isTargetRoot: true });
  for (const dirPath of dirTargets) {
    mkdirSync(dirPath, { recursive: true });
    assertSafeDirectoryTarget(dirPath);
  }

  const title = deriveTitle(targetDir);
  const created = [];
  const preserved = [];

  if (createFileIfMissing(configPath, `${JSON.stringify({ version: 1, title }, null, 2)}\n`)) {
    created.push(CONFIG_FILENAME);
  } else {
    preserved.push(CONFIG_FILENAME);
  }

  if (createFileIfMissing(indexMdPath, buildStarterHomeMarkdown(title))) {
    created.push('docs/pages/index.md');
  } else {
    preserved.push('docs/pages/index.md');
  }

  if (createFileIfMissing(skillPath, readBundledSkill())) {
    created.push('.agents/skills/gutendocs/SKILL.md');
  } else {
    preserved.push('.agents/skills/gutendocs/SKILL.md');
  }

  const gitignoreResult = ensureGitignore(gitignorePath);
  if (gitignoreResult.action === 'created') {
    created.push('.gitignore');
  } else if (gitignoreResult.action === 'appended') {
    created.push(`.gitignore (+${gitignoreResult.added.join(', ')})`);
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
