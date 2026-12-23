import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DeployError } from '../errors.js';
import { comparePosixPaths } from '../manifest.js';
import { collectEnvSecrets, redactSecrets } from '../redact.js';
import {
  assertSafeRelativePosixPath,
  validatePort,
  validateRemotePath,
  validateSshHost,
  validateSshUser,
} from '../safety.js';

const ALLOWED_KEYS = new Set(['host', 'path', 'user', 'port', 'exclude']);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/**
 * Validate `rsync` adapter options.
 *
 * @param {unknown} options
 */
function validate(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new DeployError('rsync adapter requires an options object with "host" and "path".', {
      code: 'INVALID_OPTIONS',
      stage: 'validate',
      plugin: 'rsync',
    });
  }

  for (const key of Object.keys(options)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new DeployError(`Unknown option "${key}" for rsync adapter.`, {
        code: 'UNKNOWN_OPTION',
        stage: 'validate',
        plugin: 'rsync',
        hint: 'Allowed rsync options are: host, path, user, port, exclude.',
      });
    }
  }

  const opts = /** @type {Record<string, unknown>} */ (options);
  validateSshHost(opts.host, { plugin: 'rsync' });
  validateRemotePath(opts.path, { plugin: 'rsync' });
  validateSshUser(opts.user, { plugin: 'rsync' });
  validatePort(opts.port, { plugin: 'rsync' });
}

/**
 * Quote a token for rsync's `--rsh` (`-e`) argument splitter if needed.
 * Rejects control characters and single quotes to keep transport invocation injection-free.
 *
 * @param {string} token
 * @param {string} label
 * @returns {string}
 */
function formatRshToken(token, label) {
  if (CONTROL_CHAR_RE.test(token) || token.includes("'") || token.includes('"')) {
    throw new DeployError(`Unsafe characters in ${label} for rsync SSH transport.`, {
      code: 'INVALID_SSH_OPTION',
      stage: 'deploy',
      plugin: 'rsync',
    });
  }
  return /\s/.test(token) ? `'${token}'` : token;
}

/**
 * Escape rsync filter wildcard metacharacters (`\`, `*`, `?`, `[`) in a literal relative path.
 *
 * @param {string} relPath
 * @returns {string}
 */
function escapeRsyncFilterLiteral(relPath) {
  return relPath.replace(/[\\*?[]/g, '\\$&');
}

/**
 * Build the `-e` SSH transport string for rsync with strict host verification and BatchMode.
 *
 * @param {Record<string, unknown>} options
 * @param {Record<string, string | undefined>} env
 * @returns {string}
 */
export function buildRsyncRshCommand(options, env = process.env) {
  const sshBin = env.GUTENDOCS_SSH_BIN || 'ssh';
  /** @type {string[]} */
  const tokens = [
    formatRshToken(sshBin, 'GUTENDOCS_SSH_BIN'),
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
  ];

  if (options.port !== undefined) {
    tokens.push('-p', String(options.port));
  }
  if (options.user !== undefined) {
    tokens.push('-l', formatRshToken(/** @type {string} */ (options.user), 'options.user'));
  }
  if (env.GUTENDOCS_SSH_CONFIG) {
    tokens.push('-F', formatRshToken(env.GUTENDOCS_SSH_CONFIG, 'GUTENDOCS_SSH_CONFIG'));
  }
  if (env.GUTENDOCS_SSH_KNOWN_HOSTS) {
    tokens.push(
      '-o',
      `UserKnownHostsFile=${formatRshToken(env.GUTENDOCS_SSH_KNOWN_HOSTS, 'GUTENDOCS_SSH_KNOWN_HOSTS')}`,
    );
  }
  if (env.GUTENDOCS_SSH_KEY_FILE) {
    tokens.push(
      '-i',
      formatRshToken(env.GUTENDOCS_SSH_KEY_FILE, 'GUTENDOCS_SSH_KEY_FILE'),
      '-o',
      'IdentitiesOnly=yes',
    );
  }

  return tokens.join(' ');
}

/**
 * Build the remote target specification (`host:path/` or `[ipv6]:path/`).
 *
 * @param {string} host
 * @param {string} remotePath
 * @returns {string}
 */
export function buildRsyncRemoteSpec(host, remotePath) {
  const normalized = remotePath.replace(/\/+$/, '');
  const formattedHost = net.isIPv6(host) ? `[${host}]` : host;
  return `${formattedHost}:${normalized}/`;
}

/**
 * Parse a single `--itemize-changes` output line from rsync.
 *
 * @param {string} line
 * @returns {{ kind: 'add' | 'update' | 'delete', path: string } | null}
 */
function parseItemizeLine(line) {
  if (line.startsWith('*deleting')) {
    const filePath = line.slice('*deleting'.length).trim();
    if (filePath.length > 0 && !filePath.endsWith('/')) {
      return { kind: 'delete', path: filePath };
    }
    return null;
  }

  // Standard rsync itemize format: 11-char code + single space + path (e.g. ">f+++++++++ index.html")
  if (line.length > 12 && line[11] === ' ') {
    const flags = line.slice(0, 11);
    const filePath = line.slice(12);
    if (!filePath || filePath.endsWith('/')) {
      return null;
    }
    // File transferred to receiver (`>` or `<` in local test harnesses, second char `f` = regular file)
    if ((flags[0] === '>' || flags[0] === '<') && flags[1] === 'f') {
      if (flags.slice(2) === '+++++++++') {
        return { kind: 'add', path: filePath };
      }
      return { kind: 'update', path: filePath };
    }
  }

  return null;
}

/**
 * Spawn rsync with argument array (no shell), piping `stdinPayload`, tracking itemized files,
 * and supporting clean cancellation via `AbortSignal`.
 *
 * @param {object} params
 * @param {string} params.rsyncBin
 * @param {string[]} params.args
 * @param {string} params.stdinPayload
 * @param {Record<string, string | undefined>} params.env
 * @param {AbortSignal | undefined} params.signal
 * @param {boolean} params.dryRun
 * @param {string[]} params.affectedFiles
 * @param {string[]} params.extraSecrets
 * @param {string | undefined} params.target
 * @param {string} params.remoteSpec
 * @returns {Promise<{ added: string[], updated: string[], deleted: string[] }>}
 */
async function runRsyncProcess({
  rsyncBin,
  args,
  stdinPayload,
  env,
  signal,
  dryRun,
  affectedFiles,
  extraSecrets,
  target,
  remoteSpec,
}) {
  if (signal?.aborted) {
    throw new DeployError('rsync deployment aborted before launching process.', {
      code: 'DEPLOY_ABORTED',
      stage: 'deploy',
      target,
      plugin: 'rsync',
      path: remoteSpec,
      affectedFiles,
      extraSecrets,
    });
  }

  return new Promise((resolve, reject) => {
    const useProcessGroup = process.platform !== 'win32';
    const child = spawn(rsyncBin, args, {
      shell: false,
      detached: useProcessGroup,
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    });

    /**
     * Terminate rsync and any child SSH process cleanly.
     * @param {NodeJS.Signals} sig
     */
    const terminateTree = (sig) => {
      if (useProcessGroup && typeof child.pid === 'number') {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // Process group may have already exited; fall back to child.kill
        }
      }
      if (!child.killed) {
        child.kill(sig);
      }
    };

    /** @type {string[]} */
    const added = [];
    /** @type {string[]} */
    const updated = [];
    /** @type {string[]} */
    const deleted = [];
    let stdoutBuf = '';
    let stderrText = '';
    let aborted = false;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let killTimer;

    const processLine = (rawLine) => {
      const line = rawLine.replace(/\r$/, '');
      const parsed = parseItemizeLine(line);
      if (!parsed) {
        return;
      }
      if (parsed.kind === 'add') {
        added.push(parsed.path);
        if (!dryRun) {
          affectedFiles.push(parsed.path);
        }
      } else if (parsed.kind === 'update') {
        updated.push(parsed.path);
        if (!dryRun) {
          affectedFiles.push(parsed.path);
        }
      } else if (parsed.kind === 'delete') {
        deleted.push(parsed.path);
        if (!dryRun) {
          affectedFiles.push(parsed.path);
        }
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      let nlIdx = stdoutBuf.indexOf('\n');
      while (nlIdx !== -1) {
        processLine(stdoutBuf.slice(0, nlIdx));
        stdoutBuf = stdoutBuf.slice(nlIdx + 1);
        nlIdx = stdoutBuf.indexOf('\n');
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrText += chunk;
    });

    const onAbort = () => {
      aborted = true;
      terminateTree('SIGTERM');
      killTimer = setTimeout(() => {
        terminateTree('SIGKILL');
      }, 1500);
      killTimer.unref?.();
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const cleanup = () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      if (killTimer) {
        clearTimeout(killTimer);
      }
    };

    child.on('error', (err) => {
      cleanup();
      if (err && err.code === 'ENOENT') {
        reject(
          new DeployError(`rsync executable "${rsyncBin}" was not found on PATH.`, {
            code: 'RSYNC_NOT_FOUND',
            stage: 'deploy',
            target,
            plugin: 'rsync',
            path: remoteSpec,
            hint: 'Install rsync on this machine, or switch the target plugin to "sftp" for pure-Node SSH uploads.',
            affectedFiles,
            extraSecrets,
            cause: err,
          }),
        );
        return;
      }
      reject(
        new DeployError(`Failed to spawn rsync: ${err.message}`, {
          code: 'RSYNC_SPAWN_ERROR',
          stage: 'deploy',
          target,
          plugin: 'rsync',
          path: remoteSpec,
          affectedFiles,
          extraSecrets,
          cause: err,
        }),
      );
    });

    child.on('close', (code, exitSignal) => {
      cleanup();
      if (stdoutBuf.length > 0) {
        processLine(stdoutBuf);
      }

      if (aborted || signal?.aborted) {
        reject(
          new DeployError(
            `rsync deployment aborted after modifying ${affectedFiles.length} file(s).`,
            {
              code: 'DEPLOY_ABORTED',
              stage: 'deploy',
              target,
              plugin: 'rsync',
              path: remoteSpec,
              affectedFiles,
              extraSecrets,
            },
          ),
        );
        return;
      }

      if (code !== 0) {
        const cleanStderr = redactSecrets(stderrText.trim(), extraSecrets);
        const detail = cleanStderr || (exitSignal ? `terminated by signal ${exitSignal}` : `exit code ${code}`);
        const isHostKeyFailure = /host key verification failed|known_hosts|remote host identification has changed/i.test(
          cleanStderr,
        );
        reject(
          new DeployError(`rsync failed for ${remoteSpec}: ${detail}`, {
            code: isHostKeyFailure ? 'HOST_VERIFICATION_FAILED' : 'RSYNC_FAILED',
            stage: 'deploy',
            target,
            plugin: 'rsync',
            path: remoteSpec,
            hint: isHostKeyFailure
              ? 'Verify the remote host fingerprint and add it to your SSH known_hosts file before deploying.'
              : 'Verify SSH connectivity, host key verification, and remote directory permissions.',
            affectedFiles,
            extraSecrets,
          }),
        );
        return;
      }

      resolve({ added, updated, deleted });
    });

    child.stdin.on('error', () => {
      // Ignore EPIPE if rsync exits early; handled in close event
    });
    child.stdin.end(stdinPayload, 'utf8');
  });
}

/**
 * Built-in rsync over SSH deployment adapter.
 */
const rsyncAdapter = {
  version: 1,
  validate,

  /**
   * Compute canonical destination key for state tracking.
   *
   * @param {Record<string, unknown>} options
   * @returns {string}
   */
  resolveDestinationKey(options) {
    const host = validateSshHost(options.host, { plugin: 'rsync' });
    const remotePath = validateRemotePath(options.path, { plugin: 'rsync' });
    const user = validateSshUser(options.user, { plugin: 'rsync' });
    const port = validatePort(options.port, { plugin: 'rsync' });
    const userPart = user ? `${user}@` : '';
    const portPart = port ? `:${port}` : '';
    return `rsync:${userPart}${host}${portPart}:${remotePath}`;
  },

  /**
   * Deploy files over rsync+SSH using explicit file list, `--checksum`, `--chmod=D755,F644`,
   * strict host checking, and scoped deletions restricted strictly to `deletePaths`.
   *
   * @param {object} ctx
   * @param {string} ctx.root
   * @param {readonly { path: string, size: number, sha256: string }[]} ctx.files
   * @param {Record<string, unknown>} ctx.options
   * @param {boolean} ctx.dryRun
   * @param {AbortSignal} [ctx.signal]
   * @param {(message: string) => void} [ctx.log]
   * @param {readonly string[]} [ctx.deletePaths]
   * @param {Record<string, string | undefined>} [ctx.env]
   * @param {string} [ctx.target]
   */
  async deploy({
    root,
    files,
    options,
    dryRun,
    signal,
    log = () => {},
    deletePaths = [],
    env = process.env,
    target,
  }) {
    const host = validateSshHost(options.host, { plugin: 'rsync', target });
    const remotePath = validateRemotePath(options.path, { plugin: 'rsync', target });
    validateSshUser(options.user, { plugin: 'rsync', target });
    validatePort(options.port, { plugin: 'rsync', target });

    const extraSecrets = collectEnvSecrets(env);
    const rsyncBin = env.GUTENDOCS_RSYNC_BIN || 'rsync';
    const rshCmd = buildRsyncRshCommand(options, env);
    const remoteSpec = buildRsyncRemoteSpec(host, remotePath);
    const sourceDir = `${path.resolve(root).replace(/\/+$/, '')}/`;

    /** @type {string[]} */
    const affectedFiles = [];
    /** @type {string[]} */
    let added = [];
    /** @type {string[]} */
    let updated = [];
    /** @type {string[]} */
    let deleted = [];

    // 1. Upload explicit file list
    if (files.length > 0) {
      const fileList = files
        .map((f) => assertSafeRelativePosixPath(f.path, { stage: 'deploy', target }))
        .sort(comparePosixPaths);

      const uploadArgs = [
        '-r',
        '--times',
        '--checksum',
        '--perms',
        '--chmod=D755,F644',
        '--itemize-changes',
        '--files-from=-',
        '--from0',
        '-e',
        rshCmd,
      ];
      if (dryRun) {
        uploadArgs.push('--dry-run');
      }
      uploadArgs.push(sourceDir, remoteSpec);

      const uploadResult = await runRsyncProcess({
        rsyncBin,
        args: uploadArgs,
        stdinPayload: `${fileList.join('\0')}\0`,
        env,
        signal,
        dryRun,
        affectedFiles,
        extraSecrets,
        target,
        remoteSpec,
      });

      added = uploadResult.added;
      updated = uploadResult.updated;
    }

    // 2. Scoped deletions restricted strictly to validated deletePaths
    const effectiveDeletePaths = options.delete === true ? deletePaths : [];
    if (effectiveDeletePaths.length > 0) {
      const safeDeletePaths = effectiveDeletePaths
        .map((p) => assertSafeRelativePosixPath(p, { stage: 'deploy', target }))
        .sort(comparePosixPaths);

      const emptyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gutendocs-rsync-del-'));
      try {
        /** @type {Set<string>} */
        const parentDirs = new Set();
        for (const relPath of safeDeletePaths) {
          const segments = relPath.split('/');
          for (let i = 1; i < segments.length; i += 1) {
            parentDirs.add(segments.slice(0, i).join('/'));
          }
        }

        const sortedParents = [...parentDirs].sort((a, b) => {
          const depthDiff = a.split('/').length - b.split('/').length;
          return depthDiff !== 0 ? depthDiff : comparePosixPaths(a, b);
        });

        for (const dir of sortedParents) {
          await fs.mkdir(path.join(emptyDir, ...dir.split('/')), { recursive: true });
        }

        /** @type {string[]} */
        const filterRules = [];
        for (const dir of sortedParents) {
          filterRules.push(`+ /${escapeRsyncFilterLiteral(dir)}/`);
        }
        for (const relPath of safeDeletePaths) {
          filterRules.push(`+ /${escapeRsyncFilterLiteral(relPath)}`);
        }
        filterRules.push('- *');

        const deleteArgs = [
          '-r',
          '--existing',
          '--delete',
          '--itemize-changes',
          '--filter=. -',
          '-e',
          rshCmd,
        ];
        if (dryRun) {
          deleteArgs.push('--dry-run');
        }
        deleteArgs.push(`${emptyDir.replace(/\/+$/, '')}/`, remoteSpec);

        const deleteResult = await runRsyncProcess({
          rsyncBin,
          args: deleteArgs,
          stdinPayload: `${filterRules.join('\n')}\n`,
          env,
          signal,
          dryRun,
          affectedFiles,
          extraSecrets,
          target,
          remoteSpec,
        });

        deleted = deleteResult.deleted;
      } finally {
        await fs.rm(emptyDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    const changedSet = new Set([...added, ...updated]);
    const unchanged = files.map((f) => f.path).filter((p) => !changedSet.has(p));

    if (dryRun) {
      for (const p of added) {
        log(`[dry-run] + ${p}`);
      }
      for (const p of updated) {
        log(`[dry-run] ~ ${p}`);
      }
      for (const p of deleted) {
        log(`[dry-run] - ${p}`);
      }
      log(
        `[dry-run] rsync ${remoteSpec}: ${added.length} add, ${updated.length} update, ${deleted.length} delete, ${unchanged.length} unchanged`,
      );
    } else {
      log(
        `Deployed via rsync to ${remoteSpec}: ${added.length} added, ${updated.length} updated, ${deleted.length} deleted, ${unchanged.length} unchanged`,
      );
    }

    return {
      dryRun,
      added,
      updated,
      deleted,
      unchanged,
      affectedFiles: dryRun ? [] : affectedFiles,
    };
  },
};

export default rsyncAdapter;
