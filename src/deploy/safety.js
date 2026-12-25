import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DeployError } from './errors.js';

export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const SSH_HOST_ALIAS_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const SSH_USER_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/;
const REMOTE_SEGMENT_RE = /^[A-Za-z0-9._+-]+$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function assertValidSlug(value, label, stage = 'validate') {
  if (typeof value !== 'string' || !SLUG_RE.test(value)) {
    throw new DeployError(
      `Invalid ${label} "${String(value)}": must use lowercase ASCII letters, digits, and interior hyphens.`,
      {
        code: 'INVALID_SLUG',
        stage,
        hint: 'Use a slug matching /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/, e.g. "default" or "live".',
      },
    );
  }
  return value;
}

export function assertSafeRelativePosixPath(filePath, context = {}) {
  const fail = (message) => {
    throw new DeployError(message, {
      code: 'INVALID_RELATIVE_PATH',
      stage: context.stage ?? 'manifest',
      target: context.target,
      path: typeof filePath === 'string' ? filePath : undefined,
    });
  };
  if (typeof filePath !== 'string' || !filePath) {
    fail('File path must be a non-empty relative POSIX path.');
  }
  if (CONTROL_CHAR_RE.test(filePath) || filePath.includes('\\')) {
    fail(`Unsafe file path "${filePath}": control characters and backslashes are forbidden.`);
  }
  if (filePath.startsWith('/') || filePath.endsWith('/') || /^[a-zA-Z]:/.test(filePath)) {
    fail(`Unsafe file path "${filePath}": must be a relative POSIX file path.`);
  }
  if (filePath.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
    fail(`Unsafe file path "${filePath}": contains empty or traversal segment.`);
  }
  return filePath;
}

export function isSameOrInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function pathsOverlap(a, b) {
  return isSameOrInside(a, b) || isSameOrInside(b, a);
}

export function isFilesystemRoot(absPath) {
  const normalized = path.resolve(absPath);
  return path.parse(normalized).root === normalized;
}

export async function resolveCanonicalPath(targetPath) {
  const tail = [];
  let cursor = path.resolve(targetPath);
  while (true) {
    try {
      const real = await fs.realpath(cursor);
      const canonicalPath = tail.length ? path.join(real, ...tail.reverse()) : real;
      return {
        canonicalPath,
        existingAncestor: real,
        targetExists: tail.length === 0,
      };
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        const parent = path.dirname(cursor);
        if (parent === cursor) {
          throw err;
        }
        tail.push(path.basename(cursor));
        cursor = parent;
        continue;
      }
      throw err;
    }
  }
}

export async function validateLocalDestination(rawDestPath, params) {
  const fail = (message, code, destPath, hint) => {
    throw new DeployError(message, {
      code,
      stage: params.stage ?? 'validate',
      target: params.target,
      plugin: 'folder',
      path: destPath,
      hint,
    });
  };
  if (typeof rawDestPath !== 'string' || !rawDestPath.trim() || CONTROL_CHAR_RE.test(rawDestPath)) {
    fail(
      'folder adapter requires a non-empty options.path string.',
      'INVALID_DESTINATION',
      undefined,
      'Configure options.path to a destination directory outside the project root, e.g. "../site".',
    );
  }
  const resolvedPath = path.resolve(params.projectRoot, rawDestPath);
  if (isFilesystemRoot(resolvedPath)) {
    fail(
      `Refusing to deploy to filesystem root "${resolvedPath}".`,
      'UNSAFE_DESTINATION',
      resolvedPath,
      'Choose a dedicated subdirectory for deployment.',
    );
  }
  try {
    const stat = await fs.lstat(resolvedPath);
    if (stat.isSymbolicLink()) {
      fail(
        `Refusing to deploy to symbolic link destination "${resolvedPath}".`,
        'SYMLINK_ESCAPE',
        resolvedPath,
        'Point options.path directly to a real directory, not a symbolic link.',
      );
    }
    if (!stat.isDirectory()) {
      fail(`Destination "${resolvedPath}" exists and is not a directory.`, 'INVALID_DESTINATION', resolvedPath);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw err;
    }
  }

  const { canonicalPath } = await resolveCanonicalPath(resolvedPath);
  if (isFilesystemRoot(canonicalPath)) {
    fail(`Refusing to deploy to filesystem root "${canonicalPath}".`, 'UNSAFE_DESTINATION', canonicalPath);
  }
  const homeDir = params.env?.HOME || os.homedir();
  if (homeDir) {
    const { canonicalPath: canonicalHome } = await resolveCanonicalPath(homeDir);
    if (canonicalPath === canonicalHome) {
      fail(
        `Refusing to deploy to home directory "${canonicalPath}".`,
        'UNSAFE_DESTINATION',
        canonicalPath,
        'Choose a dedicated subdirectory under home, e.g. "~/site".',
      );
    }
  }

  const checks = [
    [
      'the project directory',
      params.projectRoot,
      'Deploy to a directory outside the project root (for example "../site").',
    ],
  ];
  if (params.outputRoot) {
    checks.push([
      'the build output directory',
      params.outputRoot,
      'Choose a destination directory outside paths.output.',
    ]);
  }
  for (const [key, dirPath] of Object.entries(params.projectPaths ?? {})) {
    if (dirPath) {
      checks.push([`project directory paths.${key}`, dirPath, undefined]);
    }
  }
  for (const [label, dirPath, hint] of checks) {
    const { canonicalPath: other } = await resolveCanonicalPath(dirPath);
    if (pathsOverlap(canonicalPath, other)) {
      fail(
        `Refusing to deploy to "${canonicalPath}" because it overlaps ${label} ("${other}").`,
        'OVERLAPPING_DESTINATION',
        canonicalPath,
        hint,
      );
    }
  }
  return { resolvedPath, canonicalPath };
}

export function validateSshHost(host, context = {}) {
  const fail = (message, hint) => {
    throw new DeployError(message, {
      code: 'INVALID_HOST',
      stage: 'validate',
      target: context.target,
      plugin: context.plugin,
      hint,
    });
  };
  if (typeof host !== 'string' || !host.trim()) {
    fail(
      `${context.plugin ?? 'ssh'} adapter requires a non-empty options.host string.`,
      'Set options.host to an SSH config alias, hostname, or IP address.',
    );
  }
  if (host !== host.trim() || CONTROL_CHAR_RE.test(host) || host.startsWith('-')) {
    fail(`Invalid SSH host "${host}": must not contain whitespace, control characters, or start with "-".`);
  }
  if (!net.isIPv6(host) && (!SSH_HOST_ALIAS_RE.test(host) || host.includes('..'))) {
    fail(
      `Invalid SSH host "${host}": use a valid SSH host alias, DNS hostname, or IP address without user@ prefixes or shell characters.`,
    );
  }
  return host;
}

export function validateSshUser(user, context = {}) {
  if (user !== undefined && (typeof user !== 'string' || !SSH_USER_RE.test(user) || user.startsWith('-'))) {
    throw new DeployError(`Invalid SSH user "${String(user)}".`, {
      code: 'INVALID_USER',
      stage: 'validate',
      target: context.target,
      plugin: context.plugin,
    });
  }
  return user;
}

export function validatePort(port, context = {}) {
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new DeployError(`Invalid port "${String(port)}": must be an integer between 1 and 65535.`, {
      code: 'INVALID_PORT',
      stage: 'validate',
      target: context.target,
      plugin: context.plugin,
    });
  }
  return port;
}

export function validateRemotePath(remotePath, context = {}) {
  const fail = (message, code = 'INVALID_REMOTE_PATH', hint) => {
    throw new DeployError(message, {
      code,
      stage: 'validate',
      target: context.target,
      plugin: context.plugin,
      path: typeof remotePath === 'string' ? remotePath : undefined,
      hint,
    });
  };
  if (typeof remotePath !== 'string' || !remotePath) {
    fail(
      `${context.plugin ?? 'remote'} adapter requires a non-empty options.path string.`,
      'INVALID_REMOTE_PATH',
      'Set options.path to an absolute path ("/var/www/docs") or home-relative path ("~/public_html/docs").',
    );
  }
  if (CONTROL_CHAR_RE.test(remotePath) || remotePath.includes('\\')) {
    fail(`Invalid remote path "${remotePath}": control characters and backslashes are forbidden.`);
  }
  if (remotePath === '~') {
    fail(
      'Refusing to deploy to remote home root "~".',
      'UNSAFE_DESTINATION',
      'Specify a dedicated subdirectory under home, e.g. "~/public_html/docs".',
    );
  }
  const prefix = remotePath.startsWith('~/') ? '~/' : remotePath.startsWith('/') ? '/' : null;
  if (!prefix) {
    fail(`Invalid remote path "${remotePath}": must start with "/" or "~/".`);
  }
  let rest = remotePath.slice(prefix.length);
  if (rest.endsWith('/')) {
    rest = rest.slice(0, -1);
  }
  if (!rest) {
    fail(
      `Refusing to deploy to remote root "${remotePath}".`,
      'UNSAFE_DESTINATION',
      'Specify a dedicated subdirectory, not "/" or "~/".',
    );
  }

  const segments = rest.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      fail(`Invalid remote path "${remotePath}": contains empty or traversal segment.`);
    }
    if (!REMOTE_SEGMENT_RE.test(seg) || seg.startsWith('-')) {
      fail(
        `Invalid remote path segment "${seg}" in "${remotePath}": only [A-Za-z0-9._+-] characters are permitted (and segments cannot start with "-").`,
      );
    }
  }
  return `${prefix}${segments.join('/')}`;
}

export function runSubprocess({
  command,
  args,
  cwd,
  env = process.env,
  stdinPayload = null,
  signal,
  onStdoutLine,
  onStderrLine,
}) {
  return new Promise((resolve, reject) => {
    const useProcessGroup = process.platform !== 'win32';
    const child = spawn(command, args, {
      cwd,
      env,
      shell: false,
      detached: useProcessGroup,
      stdio: [stdinPayload !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    const terminateTree = (sig) => {
      if (useProcessGroup && typeof child.pid === 'number') {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // Fall through to direct child kill.
        }
      }
      if (!child.killed) {
        child.kill(sig);
      }
    };

    let stderrText = '';
    let aborted = false;
    let killTimer;

    const attachLines = (stream, cb, collectErr) => {
      let buf = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        if (collectErr) {
          stderrText += chunk;
        }
        if (!cb) {
          return;
        }
        buf += chunk;
        for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
          cb(buf.slice(0, nl).replace(/\r$/, ''));
          buf = buf.slice(nl + 1);
        }
      });
      stream.on('end', () => {
        if (cb && buf) {
          cb(buf.replace(/\r$/, ''));
        }
      });
    };

    attachLines(child.stdout, onStdoutLine, false);
    attachLines(child.stderr, onStderrLine, true);

    const onAbort = () => {
      aborted = true;
      terminateTree('SIGTERM');
      killTimer = setTimeout(() => terminateTree('SIGKILL'), 1500);
      killTimer.unref?.();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      if (killTimer) {
        clearTimeout(killTimer);
      }
    };

    child.on('error', (err) => {
      cleanup();
      reject(err);
    });
    child.on('close', (code, exitSignal) => {
      cleanup();
      resolve({
        code,
        exitSignal,
        stderrText,
        aborted: aborted || Boolean(signal?.aborted),
      });
    });

    if (stdinPayload !== null && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdinPayload, 'utf8');
    }
  });
}
