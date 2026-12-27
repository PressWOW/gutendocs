import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deriveTitle } from '../../config/index.js';
import { COMMAND_HELP_TEXT } from '../help.js';

function resolveRealPathSafe(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

const MODULE_DIR = path.dirname(resolveRealPathSafe(fileURLToPath(import.meta.url)));
const BUNDLED_SKILL_PATH = path.join(path.resolve(MODULE_DIR, '..', '..', '..'), 'skills', 'gutendocs', 'SKILL.md');
const SKILL_REL_PARTS = ['.agents', 'skills', 'gutendocs', 'SKILL.md'];
const REQUIRED_GITIGNORE_RULES = ['dist/', '.gutendocs/'];
const NO_FOLLOW = fs.constants.O_NOFOLLOW ?? 0;

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function initError(
  message,
  filePath,
  hint = 'Remove or replace the conflicting path before running "gutendocs init".',
) {
  return Object.assign(new Error(message), { stage: 'init', path: filePath, hint });
}

function lstatKind(targetPath) {
  try {
    const stat = fs.lstatSync(targetPath);
    if (stat.isSymbolicLink()) return 'symlink';
    if (stat.isDirectory()) return 'dir';
    if (stat.isFile()) return 'file';
    return 'other';
  } catch (err) {
    if (err?.code === 'ENOENT') return 'missing';
    throw err;
  }
}

function assertSafeTarget(targetPath, kind, isRoot = false) {
  const actual = lstatKind(targetPath);
  if (actual === 'missing') return false;
  if (actual === 'symlink') {
    throw initError(
      `Refusing to use symbolic link at "${targetPath}".`,
      targetPath,
      'Remove or replace the symbolic link before running "gutendocs init".',
    );
  }
  if (actual !== kind) {
    let message;
    if (kind === 'dir') {
      message = isRoot
        ? `Target path "${targetPath}" exists and is not a directory.`
        : `Cannot create directory "${targetPath}": a file already exists at that path.`;
    } else if (actual === 'dir') {
      message = `Cannot write file "${targetPath}": a directory already exists at that path.`;
    } else {
      message = `Cannot write file "${targetPath}": target exists and is not a regular file.`;
    }
    const hint = isRoot ? 'Choose a directory path for "gutendocs init [directory]".' : undefined;
    throw initError(message, targetPath, hint);
  }
  return true;
}

function preflightTargetDirectory(cwd, directory) {
  const resolvedCwd = path.resolve(cwd);
  const targetDir = directory && directory !== '.' ? path.resolve(resolvedCwd, directory) : resolvedCwd;

  let base = null;
  let segments = [];
  if (targetDir !== resolvedCwd) {
    const rel = path.relative(resolvedCwd, targetDir);
    const staysInsideCwd = rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
    if (staysInsideCwd) {
      base = resolvedCwd;
      segments = rel.split(path.sep).filter(Boolean);
    } else if (!path.isAbsolute(directory)) {
      const parts = path.normalize(directory).split(path.sep).filter((part) => part && part !== '.');
      const firstDown = parts.findIndex((part) => part !== '..');
      if (firstDown >= 0) {
        base = path.resolve(resolvedCwd, ...parts.slice(0, firstDown));
        segments = parts.slice(firstDown);
      }
    }
  }

  if (!base || segments.length === 0) {
    assertSafeTarget(targetDir, 'dir', true);
    return targetDir;
  }

  let cursor = base;
  for (let i = 0; i < segments.length; i += 1) {
    cursor = path.join(cursor, segments[i]);
    if (!assertSafeTarget(cursor, 'dir', i === segments.length - 1)) break;
  }
  return targetDir;
}

function readBundledSkill(skillPath = BUNDLED_SKILL_PATH) {
  try {
    const stat = fs.statSync(skillPath);
    if (stat.isFile() && stat.size > 0) {
      const bytes = fs.readFileSync(skillPath);
      if (bytes.toString('utf8').trim()) return bytes;
    }
  } catch {
    // Missing or unreadable bundled skill falls through to initError below.
  }
  throw initError(
    `Bundled Gutendocs skill is missing or empty at "${skillPath}".`,
    skillPath,
    'Reinstall Gutendocs or restore skills/gutendocs/SKILL.md.',
  );
}

function readNoFollow(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | NO_FOLLOW);
    return fs.fstatSync(fd).isFile() ? fs.readFileSync(fd) : 'unsafe';
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    if (err?.code === 'ELOOP') return 'symlink';
    return 'unsafe';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function readInstalledSkillSafe(targetDir) {
  let cursor = path.resolve(targetDir);
  for (let i = 0; i < SKILL_REL_PARTS.length; i += 1) {
    cursor = path.join(cursor, SKILL_REL_PARTS[i]);
    const kind = lstatKind(cursor);
    if (kind === 'missing') return null;
    const expectedKind = i === SKILL_REL_PARTS.length - 1 ? 'file' : 'dir';
    if (kind !== expectedKind) return 'preserved';
  }
  const bytes = readNoFollow(cursor);
  return Buffer.isBuffer(bytes) || bytes === null ? bytes : 'preserved';
}

function atomicWriteFile(filePath, content, beforeRename) {
  const tmpName = `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(path.dirname(filePath), tmpName);
  const writeOpts = Buffer.isBuffer(content) ? { flag: 'wx' } : { encoding: 'utf8', flag: 'wx' };
  try {
    fs.writeFileSync(tmpPath, content, writeOpts);
    if (beforeRename && !beforeRename()) return false;
    fs.renameSync(tmpPath, filePath);
    return true;
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors when the temp file was already renamed or removed.
    }
  }
}

function readSkillStateHash(targetDir) {
  const stateDir = path.join(targetDir, '.gutendocs');
  if (lstatKind(stateDir) !== 'dir') return null;
  const bytes = readNoFollow(path.join(stateDir, 'skill-state.json'));
  if (!Buffer.isBuffer(bytes)) return null;
  try {
    const parsed = JSON.parse(bytes.toString('utf8'));
    if (parsed?.version === 1 && typeof parsed.sha256 === 'string' && /^[0-9a-f]{64}$/.test(parsed.sha256)) {
      return parsed.sha256;
    }
    return null;
  } catch {
    return null;
  }
}

function tryWriteSkillState(targetDir, sha256) {
  const stateDir = path.join(targetDir, '.gutendocs');
  const statePath = path.join(stateDir, 'skill-state.json');
  try {
    const dirKind = lstatKind(stateDir);
    if (dirKind === 'missing') fs.mkdirSync(stateDir, { recursive: true });
    else if (dirKind !== 'dir') return;
    const fileKind = lstatKind(statePath);
    if (lstatKind(stateDir) === 'dir' && (fileKind === 'missing' || fileKind === 'file')) {
      atomicWriteFile(statePath, `${JSON.stringify({ version: 1, sha256 })}\n`);
    }
  } catch {
    // Best-effort state marker write.
  }
}

function refreshBundledSkillWithContent(targetDir, bundled) {
  const root = path.resolve(targetDir);
  const current = readInstalledSkillSafe(root);
  if (!Buffer.isBuffer(current)) {
    return current === null ? 'missing' : 'preserved';
  }

  const next = bundled ?? readBundledSkill();
  const currentHash = sha256Hex(current);
  const bundledHash = sha256Hex(next);
  const stateHash = readSkillStateHash(root);
  if (currentHash === bundledHash) {
    if (stateHash !== bundledHash) tryWriteSkillState(root, bundledHash);
    return 'unchanged';
  }

  if (currentHash !== stateHash) return 'preserved';

  const skillPath = path.join(root, ...SKILL_REL_PARTS);
  const replaced = atomicWriteFile(skillPath, next, () => {
    const reread = readInstalledSkillSafe(root);
    return Buffer.isBuffer(reread) && sha256Hex(reread) === currentHash;
  });
  if (!replaced) return 'preserved';
  tryWriteSkillState(root, bundledHash);
  return 'updated';
}

export function refreshBundledSkill(targetDir) {
  return refreshBundledSkillWithContent(targetDir);
}

function createFileIfMissing(filePath, content) {
  if (assertSafeTarget(filePath, 'file')) return false;
  const writeOpts = Buffer.isBuffer(content) ? { flag: 'wx' } : { encoding: 'utf8', flag: 'wx' };
  try {
    fs.writeFileSync(filePath, content, writeOpts);
    return true;
  } catch (err) {
    if (err?.code === 'EEXIST') {
      assertSafeTarget(filePath, 'file');
      return false;
    }
    throw err;
  }
}

function ensureGitignore(gitignorePath) {
  if (createFileIfMissing(gitignorePath, `${REQUIRED_GITIGNORE_RULES.join('\n')}\n`)) {
    return { action: 'created', added: [...REQUIRED_GITIGNORE_RULES] };
  }

  const bytes = readNoFollow(gitignorePath);
  if (!Buffer.isBuffer(bytes)) {
    const message = bytes === 'symlink'
      ? `Refusing to use symbolic link at "${gitignorePath}".`
      : `Refusing to read non-regular file "${gitignorePath}".`;
    throw initError(message, gitignorePath);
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
    const needsLeadingNewline = bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a;
    const chunk = Buffer.from(`${needsLeadingNewline ? '\n' : ''}${missing.join('\n')}\n`, 'utf8');
    let offset = 0;
    while (offset < chunk.length) {
      const written = fs.writeSync(fd, chunk, offset, chunk.length - offset);
      if (written <= 0) {
        throw initError(`Failed to append to "${gitignorePath}".`, gitignorePath, 'Verify write permissions on .gitignore.');
      }
      offset += written;
    }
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

export function initializeProject({
  cwd = process.cwd(),
  directory = '.',
  bundledSkillPath = BUNDLED_SKILL_PATH,
} = {}) {
  const targetDir = preflightTargetDirectory(cwd, directory);
  const dirTargets = ['docs', 'docs/pages', 'docs/posts', '.agents', '.agents/skills', '.agents/skills/gutendocs']
    .map((rel) => path.join(targetDir, ...rel.split('/')));

  const indexMdPath = path.join(targetDir, 'docs', 'pages', 'index.md');
  const skillPath = path.join(targetDir, ...SKILL_REL_PARTS);
  const gitignorePath = path.join(targetDir, '.gitignore');

  for (const dir of dirTargets) assertSafeTarget(dir, 'dir');
  for (const file of [indexMdPath, skillPath, gitignorePath]) assertSafeTarget(file, 'file');
  const bundledSkill = readBundledSkill(bundledSkillPath);
  for (const dir of [targetDir, ...dirTargets]) {
    fs.mkdirSync(dir, { recursive: true });
    assertSafeTarget(dir, 'dir', dir === targetDir);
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

  if (createFileIfMissing(skillPath, bundledSkill)) {
    created.push('.agents/skills/gutendocs/SKILL.md');
    tryWriteSkillState(targetDir, sha256Hex(bundledSkill));
  } else if (refreshBundledSkillWithContent(targetDir, bundledSkill) === 'updated') {
    created.push('.agents/skills/gutendocs/SKILL.md (updated)');
  } else {
    preserved.push('.agents/skills/gutendocs/SKILL.md');
  }

  const gi = ensureGitignore(gitignorePath);
  if (gi.action === 'preserved') preserved.push('.gitignore');
  else if (gi.action === 'appended') created.push(`.gitignore (+${gi.added.join(', ')})`);
  else created.push('.gitignore');

  return { targetDir, created, preserved };
}

export async function runInitCommand({ args = [], cwd = process.cwd(), stdout = process.stdout } = {}) {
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
  return result;
}
