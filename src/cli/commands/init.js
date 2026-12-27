import fs from 'node:fs';
import path from 'node:path';
import { deriveTitle } from '../../config/index.js';
import { COMMAND_HELP_TEXT } from '../help.js';
import {
  assertSafeAncestors,
  assertSafeTarget,
  getProjectLocalSkillNotice,
  readExistingNoFollow,
} from './skill.js';

const REQUIRED_GITIGNORE_RULES = ['dist/', '.gutendocs/'];
const NO_FOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const INIT_ERR = {
  stage: 'init',
  hint: 'Remove or replace the conflicting path before running "gutendocs init".',
};
const INIT_ROOT_ERR = {
  stage: 'init',
  isRoot: true,
  hint: 'Choose a directory path for "gutendocs init [directory]".',
};

function initError(message, filePath, hint = INIT_ERR.hint) {
  return Object.assign(new Error(message), { stage: 'init', path: filePath, hint });
}

function preflightTargetDirectory(cwd, directory) {
  const resolvedCwd = path.resolve(cwd);
  const targetDir = directory && directory !== '.' ? path.resolve(resolvedCwd, directory) : resolvedCwd;

  if (targetDir !== resolvedCwd) {
    const rel = path.relative(resolvedCwd, targetDir);
    if (rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
      assertSafeAncestors(resolvedCwd, rel.split(path.sep).filter(Boolean), INIT_ROOT_ERR);
      return targetDir;
    }
    if (!path.isAbsolute(directory)) {
      const parts = path.normalize(directory).split(path.sep).filter((part) => part && part !== '.');
      const firstDown = parts.findIndex((part) => part !== '..');
      if (firstDown >= 0) {
        assertSafeAncestors(path.resolve(resolvedCwd, ...parts.slice(0, firstDown)), parts.slice(firstDown), INIT_ROOT_ERR);
        return targetDir;
      }
    }
  }

  assertSafeTarget(targetDir, 'dir', INIT_ROOT_ERR);
  return targetDir;
}

function createFileIfMissing(filePath, content) {
  if (assertSafeTarget(filePath, 'file', INIT_ERR)) return false;
  try {
    fs.writeFileSync(filePath, content, { encoding: 'utf8', flag: 'wx' });
    return true;
  } catch (err) {
    if (err?.code === 'EEXIST') {
      assertSafeTarget(filePath, 'file', INIT_ERR);
      return false;
    }
    throw err;
  }
}

function ensureGitignore(gitignorePath) {
  if (createFileIfMissing(gitignorePath, `${REQUIRED_GITIGNORE_RULES.join('\n')}\n`)) {
    return { action: 'created', added: [...REQUIRED_GITIGNORE_RULES] };
  }

  const bytes = readExistingNoFollow(gitignorePath, INIT_ERR);
  if (!Buffer.isBuffer(bytes)) {
    throw initError(`Refusing to read non-regular file "${gitignorePath}".`, gitignorePath);
  }

  const existing = new Set(bytes.toString('utf8').split(/\r?\n/).map((line) => line.trim()));
  const missing = REQUIRED_GITIGNORE_RULES.filter((rule) => !existing.has(rule));
  if (missing.length === 0) return { action: 'preserved', added: [] };

  let fd;
  try {
    fd = fs.openSync(gitignorePath, fs.constants.O_WRONLY | fs.constants.O_APPEND | NO_FOLLOW);
    if (!fs.fstatSync(fd).isFile()) {
      throw initError(`Refusing to append to non-regular file "${gitignorePath}".`, gitignorePath);
    }
    const prefix = bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a ? '\n' : '';
    fs.writeFileSync(fd, `${prefix}${missing.join('\n')}\n`, 'utf8');
  } catch (err) {
    if (err?.code === 'ELOOP') throw initError(`Refusing to use symbolic link at "${gitignorePath}".`, gitignorePath);
    throw err;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return { action: 'appended', added: missing };
}

export function parseInitArgs(args = []) {
  let directory = null;
  for (const arg of args) {
    if (arg === '-h' || arg === '--help') return { directory: null, help: true };
    if (arg.startsWith('-')) {
      throw Object.assign(new Error(`Unknown option for "init": ${arg}`), {
        stage: 'cli',
        hint: 'Usage: gutendocs init [directory]',
      });
    }
    if (directory !== null) {
      throw Object.assign(new Error(`Unexpected extra arguments for "init": ${arg}`), {
        stage: 'init',
        hint: 'Usage: gutendocs init [directory]',
      });
    }
    directory = arg;
  }
  return { directory, help: false };
}

export function initializeProject({ cwd = process.cwd(), directory = '.' } = {}) {
  const targetDir = preflightTargetDirectory(cwd, directory);
  const dirTargets = ['docs', 'docs/pages', 'docs/posts'].map((rel) => path.join(targetDir, ...rel.split('/')));
  const indexMdPath = path.join(targetDir, 'docs', 'pages', 'index.md');
  const gitignorePath = path.join(targetDir, '.gitignore');

  for (const dir of dirTargets) assertSafeTarget(dir, 'dir', INIT_ERR);
  for (const file of [indexMdPath, gitignorePath]) assertSafeTarget(file, 'file', INIT_ERR);
  for (const dir of [targetDir, ...dirTargets]) {
    fs.mkdirSync(dir, { recursive: true });
    assertSafeTarget(dir, 'dir', dir === targetDir ? INIT_ROOT_ERR : INIT_ERR);
  }

  const title = deriveTitle(targetDir);
  const created = [];
  const preserved = [];

  const starterHome = `---
title: ${JSON.stringify(title)}
---

Welcome to ${title}. Edit this page in WordPress with \`gutendocs edit\` or edit the Markdown file directly.

:::note[Next steps]
Run \`gutendocs edit\` to open WordPress admin Pages, \`gutendocs preview\` to open the local site frontend, or \`gutendocs build\` (or \`gutendocs build --output <folder>\`) to export static HTML to \`dist/\`.
:::
`;

  if (createFileIfMissing(indexMdPath, starterHome)) created.push('docs/pages/index.md');
  else preserved.push('docs/pages/index.md');

  const gi = ensureGitignore(gitignorePath);
  if (gi.action === 'preserved') preserved.push('.gitignore');
  else created.push(gi.action === 'appended' ? `.gitignore (+${gi.added.join(', ')})` : '.gitignore');

  return { targetDir, created, preserved };
}

export async function runInitCommand({ args = [], cwd = process.cwd(), stdout = process.stdout, env = process.env } = {}) {
  const { directory, help } = parseInitArgs(args);
  if (help) {
    stdout.write(COMMAND_HELP_TEXT.init);
    return null;
  }
  const result = initializeProject({ cwd, directory: directory ?? '.' });
  stdout.write(`Initialized Gutendocs project in ${path.relative(cwd, result.targetDir) || '.'}\n`);
  if (result.created.length > 0) stdout.write(`Created: ${result.created.join(', ')}\n`);
  if (result.preserved.length > 0) stdout.write(`Preserved: ${result.preserved.join(', ')}\n`);
  stdout.write('Next: run "gutendocs edit"\n');
  const notice = getProjectLocalSkillNotice(result.targetDir, { env });
  if (notice) stdout.write(notice);
  return result;
}
