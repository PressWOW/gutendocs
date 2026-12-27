import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMAND_HELP_TEXT } from '../help.js';

const SKILL_REL_PARTS = ['.agents', 'skills', 'gutendocs'];
const NO_FOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const USAGE = 'Usage: gutendocs skill install --global';
const SKILL_ERR = {
  stage: 'skill',
  hint: 'Remove or replace the conflicting path before running "gutendocs skill install --global".',
};

const resolveRealPathSafe = (p) => {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
};

const MODULE_DIR = path.dirname(resolveRealPathSafe(fileURLToPath(import.meta.url)));
export const BUNDLED_SKILL_DIR = path.join(path.resolve(MODULE_DIR, '..', '..', '..'), 'skills', 'gutendocs');

function stageError(stage, message, extra = {}) {
  return Object.assign(new Error(message), { stage, ...extra });
}

export function lstatKind(targetPath) {
  try {
    const stat = fs.lstatSync(targetPath);
    if (stat.isSymbolicLink()) return 'symlink';
    if (stat.isDirectory()) return 'dir';
    return stat.isFile() ? 'file' : 'other';
  } catch (err) {
    if (err?.code === 'ENOENT') return 'missing';
    throw err;
  }
}

export function assertSafeTarget(targetPath, kind, { stage = 'skill', hint, target, isRoot = false } = {}) {
  const actual = lstatKind(targetPath);
  if (actual === 'missing') return false;
  const extra = { path: targetPath, ...(target ? { target } : {}), ...(hint ? { hint } : {}) };
  if (actual === 'symlink') {
    throw stageError(stage, `Refusing to use symbolic link at "${targetPath}".`, extra);
  }
  if (actual !== kind) {
    const msg = kind === 'dir'
      ? isRoot
        ? `Target path "${targetPath}" exists and is not a directory.`
        : `Cannot create directory "${targetPath}": a file already exists at that path.`
      : actual === 'dir'
        ? `Cannot write file "${targetPath}": a directory already exists at that path.`
        : `Cannot write file "${targetPath}": target exists and is not a regular file.`;
    throw stageError(stage, msg, extra);
  }
  return true;
}

export function assertSafeAncestors(baseDir, segments, opts = {}) {
  let cursor = baseDir;
  for (let i = 0; i < segments.length; i += 1) {
    cursor = path.join(cursor, segments[i]);
    const isLast = i === segments.length - 1;
    if (!assertSafeTarget(cursor, 'dir', { ...opts, isRoot: Boolean(opts.isRoot && isLast) })) return false;
  }
  return true;
}

export function readExistingNoFollow(filePath, { stage = 'skill', hint } = {}) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | NO_FOLLOW);
    if (!fs.fstatSync(fd).isFile()) {
      throw stageError(stage, `Cannot write file "${filePath}": target exists and is not a regular file.`, { path: filePath, hint });
    }
    return fs.readFileSync(fd);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    if (err?.code === 'ELOOP') throw stageError(stage, `Refusing to use symbolic link at "${filePath}".`, { path: filePath, hint });
    throw err;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function resolveUserHome({ env = process.env, platform = process.platform, homedir = os.homedir } = {}) {
  const [primary, secondary] = platform === 'win32' ? ['USERPROFILE', 'HOME'] : ['HOME', 'USERPROFILE'];
  const pick = (key) => (typeof env?.[key] === 'string' && env[key].trim() ? env[key].trim() : null);
  const explicitEmpty = [primary, secondary].some((key) => Object.hasOwn(env ?? {}, key) && !pick(key));
  const raw = pick(primary) ?? pick(secondary) ?? (explicitEmpty ? '' : String(homedir?.() ?? '').trim());
  const hint = 'Set HOME (or USERPROFILE on Windows) to an existing directory.';

  if (!raw) throw stageError('skill', 'Could not resolve user home directory.', { hint });

  const resolved = path.resolve(raw);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw stageError('skill', `User home directory "${resolved}" does not exist.`, { path: resolved, hint });
  }
  if (!stat.isDirectory()) {
    throw stageError('skill', `User home path "${resolved}" is not a directory.`, { path: resolved, hint });
  }
  return resolved;
}

function collectBundledSkillFiles(sourceDir) {
  const rootKind = lstatKind(sourceDir);
  if (rootKind !== 'dir') {
    const reasons = {
      missing: `Bundled Gutendocs skill directory is missing at "${sourceDir}".`,
      symlink: `Refusing to read symbolic link skill directory at "${sourceDir}".`,
    };
    throw stageError('skill', reasons[rootKind] ?? `Bundled Gutendocs skill path "${sourceDir}" is not a directory.`, {
      path: sourceDir,
      hint: 'Reinstall Gutendocs or restore skills/gutendocs/.',
    });
  }

  const files = [];
  (function walk(absDir, relSegments) {
    for (const name of fs.readdirSync(absDir).sort()) {
      const absPath = path.join(absDir, name);
      const nextSegments = [...relSegments, name];
      const kind = lstatKind(absPath);
      if (kind === 'dir') {
        walk(absPath, nextSegments);
      } else if (kind === 'file') {
        files.push({ relSegments: nextSegments, relPath: nextSegments.join('/'), bytes: fs.readFileSync(absPath) });
      } else {
        throw stageError(
          'skill',
          `Refusing to install ${kind === 'symlink' ? 'symbolic link' : 'non-regular file'} "${absPath}" from bundled skill.`,
          { path: absPath, hint: 'Use regular files only inside skills/gutendocs/.' },
        );
      }
    }
  })(sourceDir, []);

  const skillMd = files.find((f) => f.relPath === 'SKILL.md');
  if (!skillMd || !skillMd.bytes.toString('utf8').trim()) {
    const skillPath = path.join(sourceDir, 'SKILL.md');
    throw stageError('skill', `Bundled Gutendocs skill is missing or empty at "${skillPath}".`, {
      path: skillPath,
      hint: 'Reinstall Gutendocs or restore skills/gutendocs/SKILL.md.',
    });
  }
  return files;
}

function writeAtomic(filePath, bytes) {
  const tmpPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmpPath, bytes, { flag: 'wx' });
    fs.renameSync(tmpPath, filePath);
  } finally {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
  }
}

export function getProjectLocalSkillNotice(
  dir,
  { homeDir = null, env = process.env, platform = process.platform, homedir = os.homedir } = {},
) {
  let resolvedHome = homeDir;
  if (!resolvedHome) {
    try { resolvedHome = resolveUserHome({ env, platform, homedir }); } catch { resolvedHome = null; }
  }
  const realDir = resolveRealPathSafe(dir);
  if (resolvedHome) {
    const realHome = resolveRealPathSafe(resolvedHome);
    if (platform === 'win32' ? realDir.toLowerCase() === realHome.toLowerCase() : realDir === realHome) return null;
  }
  if (lstatKind(path.join(realDir, ...SKILL_REL_PARTS)) === 'missing') return null;
  return 'Note: Project-local skill found at .agents/skills/gutendocs. It takes precedence over ~/.agents/skills/gutendocs/ in this project; remove it if you want agents to load the global skill.\n';
}

export function parseSkillArgs(args = []) {
  if (args.length === 0) throw stageError('cli', 'Missing subcommand for "skill".', { hint: USAGE });
  const [subcommand, ...rest] = args;
  if (subcommand === '-h' || subcommand === '--help') return { help: true };
  if (subcommand !== 'install') throw stageError('cli', `Unknown "skill" subcommand "${subcommand}".`, { hint: USAGE });

  let globalFlag = false;
  for (const arg of rest) {
    if (arg === '-h' || arg === '--help') return { help: true };
    if (arg !== '--global') throw stageError('cli', `Unknown option for "skill install": ${arg}`, { hint: USAGE });
    if (globalFlag) throw stageError('cli', 'Duplicate "--global" option for "skill install".', { hint: USAGE });
    globalFlag = true;
  }
  if (!globalFlag) throw stageError('cli', 'Missing required "--global" flag for "skill install".', { hint: USAGE });
  return { help: false, action: 'install', global: true };
}

export function installGlobalSkill({
  cwd = process.cwd(),
  env = process.env,
  platform = process.platform,
  homedir = os.homedir,
  bundledSkillDir = BUNDLED_SKILL_DIR,
} = {}) {
  const homeDir = resolveUserHome({ env, platform, homedir });
  const files = collectBundledSkillFiles(bundledSkillDir);
  const targetRoot = path.join(homeDir, ...SKILL_REL_PARTS);

  // Preflight target ancestors, subdirectories, and files before writing anything.
  if (assertSafeAncestors(homeDir, SKILL_REL_PARTS, SKILL_ERR)) {
    for (const { relSegments } of files) {
      if (assertSafeAncestors(targetRoot, relSegments.slice(0, -1), SKILL_ERR)) {
        assertSafeTarget(path.join(targetRoot, ...relSegments), 'file', SKILL_ERR);
      }
    }
  }

  fs.mkdirSync(targetRoot, { recursive: true });
  const created = [];
  const updated = [];
  const unchanged = [];

  for (const { relSegments, relPath, bytes } of files) {
    const destPath = path.join(targetRoot, ...relSegments);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const existing = readExistingNoFollow(destPath, SKILL_ERR);
    if (existing === null) {
      writeAtomic(destPath, bytes);
      created.push(relPath);
    } else if (Buffer.compare(existing, bytes) === 0) {
      unchanged.push(relPath);
    } else {
      writeAtomic(destPath, bytes);
      updated.push(relPath);
    }
  }

  const notice = getProjectLocalSkillNotice(cwd, { homeDir, env, platform, homedir });
  return { homeDir, targetDir: targetRoot, created, updated, unchanged, notice };
}

export async function runSkillCommand({
  args = [],
  cwd = process.cwd(),
  stdout = process.stdout,
  env = process.env,
  platform = process.platform,
  homedir = os.homedir,
  bundledSkillDir = BUNDLED_SKILL_DIR,
} = {}) {
  const parsed = parseSkillArgs(args);
  if (parsed.help) {
    stdout.write(COMMAND_HELP_TEXT.skill);
    return null;
  }

  const result = installGlobalSkill({ cwd, env, platform, homedir, bundledSkillDir });
  stdout.write(`Installed Gutendocs skill in ${result.targetDir}\n`);
  for (const [label, list] of [['Created', result.created], ['Updated', result.updated], ['Unchanged', result.unchanged]]) {
    if (list.length > 0) stdout.write(`${label}: ${list.join(', ')}\n`);
  }
  if (result.notice) stdout.write(result.notice);
  return result;
}
