import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import ssh2 from 'ssh2';
import { DeployError } from '../errors.js';
import { collectEnvSecrets, redactSecrets } from '../redact.js';
import { runRedirectRulesPreflight } from '../redirects.js';
import {
  assertSafeRelativePosixPath,
  validatePort,
  validateRemotePath,
  validateSshHost,
  validateSshUser,
} from '../safety.js';
import { resolveSshConnectionParams, verifyKnownHostKey } from '../ssh-utils.js';

const { Client: SshClient, utils: sshUtils } = ssh2;

const ALLOWED_KEYS = new Set(['host', 'path', 'user', 'port', 'concurrency', 'exclude']);
const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 16;

/**
 * Validate `sftp` adapter options.
 *
 * @param {unknown} options
 */
function validate(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new DeployError('sftp adapter requires an options object with "host" and "path".', {
      code: 'INVALID_OPTIONS',
      stage: 'validate',
      plugin: 'sftp',
    });
  }

  for (const key of Object.keys(options)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new DeployError(`Unknown option "${key}" for sftp adapter.`, {
        code: 'UNKNOWN_OPTION',
        stage: 'validate',
        plugin: 'sftp',
        hint: 'Allowed sftp options are: host, path, user, port, concurrency, exclude.',
      });
    }
  }

  const opts = /** @type {Record<string, unknown>} */ (options);
  validateSshHost(opts.host, { plugin: 'sftp' });
  validateRemotePath(opts.path, { plugin: 'sftp' });
  validateSshUser(opts.user, { plugin: 'sftp' });
  validatePort(opts.port, { plugin: 'sftp' });

  if (opts.concurrency !== undefined) {
    if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1 || opts.concurrency > MAX_CONCURRENCY) {
      throw new DeployError(
        `Invalid sftp concurrency "${String(opts.concurrency)}": must be an integer between 1 and ${MAX_CONCURRENCY}.`,
        {
          code: 'INVALID_OPTIONS',
          stage: 'validate',
          plugin: 'sftp',
        },
      );
    }
  }
}

/**
 * Promisified SFTP helper wrappers around ssh2 SFTPWrapper.
 *
 * @param {any} sftp
 */
function wrapSftp(sftp) {
  return {
    /** @param {string} p */
    realpath(p) {
      return new Promise((resolve, reject) => {
        sftp.realpath(p, (err, absPath) => (err ? reject(err) : resolve(absPath)));
      });
    },
    /** @param {string} p */
    lstat(p) {
      return new Promise((resolve, reject) => {
        sftp.lstat(p, (err, stats) => (err ? reject(err) : resolve(stats)));
      });
    },
    /** @param {string} p @param {number} [mode=0o755] */
    mkdir(p, mode = 0o755) {
      return new Promise((resolve, reject) => {
        sftp.mkdir(p, { mode }, (err) => (err ? reject(err) : resolve()));
      });
    },
    /** @param {string} p */
    unlink(p) {
      return new Promise((resolve, reject) => {
        sftp.unlink(p, (err) => (err ? reject(err) : resolve()));
      });
    },
    /** @param {string} oldPath @param {string} newPath */
    rename(oldPath, newPath) {
      return new Promise((resolve, reject) => {
        sftp.rename(oldPath, newPath, (err) => (err ? reject(err) : resolve()));
      });
    },
    /** @param {string} oldPath @param {string} newPath */
    posixRename(oldPath, newPath) {
      return new Promise((resolve, reject) => {
        if (typeof sftp.ext_openssh_rename !== 'function') {
          reject(Object.assign(new Error('posix-rename unsupported'), { code: 'UNSUPPORTED' }));
          return;
        }
        const ok = sftp.ext_openssh_rename(oldPath, newPath, (err) => (err ? reject(err) : resolve()));
        if (ok === false) {
          reject(Object.assign(new Error('posix-rename unsupported'), { code: 'UNSUPPORTED' }));
        }
      });
    },
    /** @param {string} p @param {number} mode */
    chmod(p, mode) {
      return new Promise((resolve, reject) => {
        sftp.chmod(p, mode, (err) => (err ? reject(err) : resolve()));
      });
    },
    /** @param {string} p @param {object} opts */
    createWriteStream(p, opts) {
      return sftp.createWriteStream(p, opts);
    },
    /** @param {string} p */
    createReadStream(p) {
      return sftp.createReadStream(p);
    },
  };
}

/**
 * Stream a remote SFTP file and compute its SHA-256 hex digest.
 *
 * @param {ReturnType<typeof wrapSftp>} sftp
 * @param {string} remoteFile
 * @returns {Promise<string>}
 */
async function hashRemoteSftpFile(sftp, remoteFile) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = sftp.createReadStream(remoteFile);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Check if an SFTP error indicates "no such file".
 *
 * @param {any} err
 * @returns {boolean}
 */
function isSftpNotFound(err) {
  return Boolean(err && (err.code === 2 || err.code === 'ENOENT'));
}

/**
 * Check whether an SSH private key buffer/string can be parsed with the supplied optional passphrase.
 *
 * @param {Buffer | string} keyData
 * @param {string | undefined} passphrase
 * @returns {{ ok: boolean, encrypted: boolean, error?: Error }}
 */
function inspectPrivateKey(keyData, passphrase) {
  const parsed = sshUtils.parseKey(keyData, passphrase);
  if (parsed instanceof Error) {
    const encrypted = /encrypted|passphrase/i.test(parsed.message);
    return { ok: false, encrypted, error: parsed };
  }
  return { ok: true, encrypted: false };
}

/**
 * Load SSH authentication credentials from env, SSH agent, or parseable identity files.
 * Never passes an encrypted local key without passphrase when SSH_AUTH_SOCK is available.
 *
 * @param {Awaited<ReturnType<typeof resolveSshConnectionParams>>} conn
 * @returns {Promise<{ privateKey?: Buffer | string, passphrase?: string, agent?: string }>}
 */
async function resolveSshAuth(conn) {
  // 1. Explicit private key provided via environment variable
  if (conn.privateKeyEnv) {
    const check = inspectPrivateKey(conn.privateKeyEnv, conn.passphraseEnv);
    if (!check.ok) {
      throw new DeployError(
        check.encrypted
          ? 'GUTENDOCS_SSH_PRIVATE_KEY is encrypted and requires GUTENDOCS_SSH_PASSPHRASE.'
          : `GUTENDOCS_SSH_PRIVATE_KEY is not a valid SSH private key: ${check.error?.message ?? 'invalid format'}`,
        {
          code: check.encrypted ? 'SSH_AUTH_PASSPHRASE_REQUIRED' : 'SSH_AUTH_INVALID_KEY',
          stage: 'deploy',
          plugin: 'sftp',
        },
      );
    }
    return {
      privateKey: conn.privateKeyEnv,
      ...(conn.passphraseEnv ? { passphrase: conn.passphraseEnv } : {}),
    };
  }

  // 2. Explicit private key file configured via GUTENDOCS_SSH_KEY_FILE
  if (conn.explicitKeyFile) {
    let content;
    try {
      content = await fs.readFile(conn.explicitKeyFile);
    } catch (err) {
      throw new DeployError(
        `Failed to read GUTENDOCS_SSH_KEY_FILE "${conn.explicitKeyFile}": ${err instanceof Error ? err.message : String(err)}`,
        {
          code: 'SSH_AUTH_MISSING',
          stage: 'deploy',
          plugin: 'sftp',
          path: conn.explicitKeyFile,
          cause: err,
        },
      );
    }
    const check = inspectPrivateKey(content, conn.passphraseEnv);
    if (!check.ok) {
      throw new DeployError(
        check.encrypted
          ? `SSH key "${conn.explicitKeyFile}" is encrypted and requires GUTENDOCS_SSH_PASSPHRASE or ssh-agent.`
          : `SSH key "${conn.explicitKeyFile}" could not be parsed: ${check.error?.message ?? 'invalid format'}`,
        {
          code: check.encrypted ? 'SSH_AUTH_PASSPHRASE_REQUIRED' : 'SSH_AUTH_INVALID_KEY',
          stage: 'deploy',
          plugin: 'sftp',
          path: conn.explicitKeyFile,
        },
      );
    }
    return {
      privateKey: content,
      ...(conn.passphraseEnv ? { passphrase: conn.passphraseEnv } : {}),
    };
  }

  // 3. Prefer SSH agent when available; only fall back to local keys that parse cleanly
  let sawEncryptedLocalKey = false;
  let usableLocalKey;

  for (const keyPath of conn.identityFiles) {
    let content;
    try {
      content = await fs.readFile(keyPath);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'EACCES')) {
        continue;
      }
      throw err;
    }

    const check = inspectPrivateKey(content, conn.passphraseEnv);
    if (check.ok) {
      usableLocalKey = content;
      break;
    }
    if (check.encrypted) {
      sawEncryptedLocalKey = true;
    }
  }

  if (conn.agentSocket) {
    return {
      agent: conn.agentSocket,
      ...(usableLocalKey
        ? {
            privateKey: usableLocalKey,
            ...(conn.passphraseEnv ? { passphrase: conn.passphraseEnv } : {}),
          }
        : {}),
    };
  }

  if (usableLocalKey) {
    return {
      privateKey: usableLocalKey,
      ...(conn.passphraseEnv ? { passphrase: conn.passphraseEnv } : {}),
    };
  }

  if (sawEncryptedLocalKey) {
    throw new DeployError(
      `Local SSH key for "${conn.alias}" is encrypted and no SSH agent or passphrase is available.`,
      {
        code: 'SSH_AUTH_PASSPHRASE_REQUIRED',
        stage: 'deploy',
        plugin: 'sftp',
        hint: 'Add your key to ssh-agent (SSH_AUTH_SOCK) or set GUTENDOCS_SSH_PASSPHRASE.',
      },
    );
  }

  throw new DeployError(
    `No SSH credentials found for SFTP host "${conn.alias}".`,
    {
      code: 'SSH_AUTH_MISSING',
      stage: 'deploy',
      plugin: 'sftp',
      hint: 'Start an SSH agent (SSH_AUTH_SOCK), provide an SSH key in ~/.ssh/, or set GUTENDOCS_SSH_KEY_FILE / GUTENDOCS_SSH_PRIVATE_KEY.',
    },
  );
}

/**
 * Connect an ssh2 Client with strict known_hosts verification and AbortSignal support.
 *
 * @param {object} params
 * @param {Awaited<ReturnType<typeof resolveSshConnectionParams>>} params.conn
 * @param {Awaited<ReturnType<typeof resolveSshAuth>>} params.auth
 * @param {AbortSignal | undefined} params.signal
 * @param {string[]} params.extraSecrets
 * @param {string | undefined} params.target
 * @returns {Promise<{ client: InstanceType<typeof SshClient>, sftp: ReturnType<typeof wrapSftp> }>}
 */
async function connectSftp({ conn, auth, signal, extraSecrets, target }) {
  if (signal?.aborted) {
    throw new DeployError('SFTP deployment aborted before connecting.', {
      code: 'DEPLOY_ABORTED',
      stage: 'deploy',
      target,
      plugin: 'sftp',
      extraSecrets,
    });
  }

  return new Promise((resolve, reject) => {
    const client = new SshClient();
    let settled = false;
    /** @type {{ ok: boolean, reason: string, file?: string } | null} */
    let hostCheckResult = null;
    /** @type {Error | null} */
    let hostCheckError = null;

    const finishReject = (err) => {
      if (settled) {
        return;
      }
      settled = true;
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      try {
        client.end();
        client.destroy();
      } catch {
        // ignore cleanup errors
      }
      reject(err);
    };

    const onAbort = () => {
      finishReject(
        new DeployError('SFTP connection aborted.', {
          code: 'DEPLOY_ABORTED',
          stage: 'deploy',
          target,
          plugin: 'sftp',
          extraSecrets,
        }),
      );
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    client.on('error', (err) => {
      if (hostCheckError) {
        finishReject(
          new DeployError(`Failed to verify SSH known_hosts: ${hostCheckError.message}`, {
            code: 'HOST_VERIFICATION_FAILED',
            stage: 'deploy',
            target,
            plugin: 'sftp',
            extraSecrets,
            cause: hostCheckError,
          }),
        );
        return;
      }

      if (hostCheckResult && !hostCheckResult.ok) {
        let msg;
        if (hostCheckResult.reason === 'mismatch') {
          msg = `Host key mismatch for "${conn.alias}" (${conn.hostName}:${conn.port}) against "${hostCheckResult.file}".`;
        } else if (hostCheckResult.reason === 'revoked') {
          msg = `Host key for "${conn.alias}" (${conn.hostName}:${conn.port}) is marked @revoked in "${hostCheckResult.file}".`;
        } else if (hostCheckResult.reason === 'no_file') {
          msg = `SSH known_hosts file "${hostCheckResult.file}" does not exist; refusing unverified connection to "${conn.alias}".`;
        } else {
          msg = `Host "${conn.alias}" (${conn.hostName}:${conn.port}) is not present in known_hosts "${hostCheckResult.file}".`;
        }
        finishReject(
          new DeployError(msg, {
            code: 'HOST_VERIFICATION_FAILED',
            stage: 'deploy',
            target,
            plugin: 'sftp',
            path: hostCheckResult.file,
            hint: 'Verify the server host key fingerprint and add it to known_hosts before deploying.',
            extraSecrets,
            cause: err,
          }),
        );
        return;
      }

      finishReject(
        new DeployError(
          `SFTP connection to ${conn.hostName}:${conn.port} failed: ${redactSecrets(err.message, extraSecrets)}`,
          {
            code: 'SFTP_CONNECTION_FAILED',
            stage: 'deploy',
            target,
            plugin: 'sftp',
            extraSecrets,
            cause: err,
          },
        ),
      );
    });

    client.on('ready', () => {
      if (settled) {
        return;
      }
      if (typeof client.setNoDelay === 'function') {
        client.setNoDelay(true);
      }
      client.sftp((err, rawSftp) => {
        if (err) {
          finishReject(
            new DeployError(`Failed to open SFTP subsystem on "${conn.alias}": ${err.message}`, {
              code: 'SFTP_SUBSYSTEM_FAILED',
              stage: 'deploy',
              target,
              plugin: 'sftp',
              extraSecrets,
              cause: err,
            }),
          );
          return;
        }
        settled = true;
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
        resolve({ client, sftp: wrapSftp(rawSftp) });
      });
    });

    client.on('close', () => {
      if (!settled) {
        finishReject(
          new DeployError(
            `SFTP connection to ${conn.hostName}:${conn.port} closed before session became ready.`,
            {
              code: 'SFTP_CONNECTION_CLOSED',
              stage: 'deploy',
              target,
              plugin: 'sftp',
              extraSecrets,
            },
          ),
        );
      }
    });

    try {
      client.connect({
        host: conn.hostName,
        port: conn.port,
        username: conn.user,
        readyTimeout: 20_000,
        ...auth,
        hostVerifier: (serverKey, verify) => {
          const keyBuf = Buffer.isBuffer(serverKey) ? serverKey : Buffer.from(serverKey);
          verifyKnownHostKey({
            serverKey: keyBuf,
            alias: conn.alias,
            hostName: conn.hostName,
            port: conn.port,
            knownHostsFiles: conn.knownHostsFiles,
          })
            .then((result) => {
              hostCheckResult = result;
              verify(result.ok);
            })
            .catch((err) => {
              hostCheckError = err;
              verify(false);
            });
        },
      });
    } catch (syncErr) {
      finishReject(
        new DeployError(
          `SFTP connection setup for ${conn.hostName}:${conn.port} failed: ${redactSecrets(
            syncErr instanceof Error ? syncErr.message : String(syncErr),
            extraSecrets,
          )}`,
          {
            code: 'SFTP_CONNECTION_FAILED',
            stage: 'deploy',
            target,
            plugin: 'sftp',
            extraSecrets,
            cause: syncErr,
          },
        ),
      );
    }
  });
}

/**
 * Safely walk intermediate segments inside `remoteBase` and verify none is a symlink.
 *
 * @param {ReturnType<typeof wrapSftp>} sftp
 * @param {string} remoteBase
 * @param {string} relPath
 * @param {Set<string>} verifiedDirs
 * @param {boolean} createMissing
 * @param {string | undefined} target
 */
async function ensureRemoteParentDirs(sftp, remoteBase, relPath, verifiedDirs, createMissing, target) {
  const segments = relPath.split('/');
  segments.pop(); // drop file name
  let current = remoteBase;

  for (const seg of segments) {
    current = path.posix.join(current, seg);
    if (verifiedDirs.has(current)) {
      continue;
    }

    try {
      const stat = await sftp.lstat(current);
      if (stat.isSymbolicLink()) {
        throw new DeployError(
          `Refusing to traverse remote symbolic link directory "${current}".`,
          {
            code: 'SYMLINK_ESCAPE',
            stage: 'deploy',
            target,
            plugin: 'sftp',
            path: current,
          },
        );
      }
      if (!stat.isDirectory()) {
        throw new DeployError(
          `Remote path "${current}" exists and is not a directory.`,
          {
            code: 'DESTINATION_CONFLICT',
            stage: 'deploy',
            target,
            plugin: 'sftp',
            path: current,
          },
        );
      }
      verifiedDirs.add(current);
    } catch (err) {
      if (isSftpNotFound(err)) {
        if (!createMissing) {
          return;
        }
        try {
          await sftp.mkdir(current, 0o755);
        } catch (mkdirErr) {
          // Concurrent worker may have created the directory; re-verify with lstat
          const recheck = await sftp.lstat(current).catch(() => null);
          if (!recheck || !recheck.isDirectory() || recheck.isSymbolicLink()) {
            throw mkdirErr;
          }
        }
        verifiedDirs.add(current);
        continue;
      }
      throw err;
    }
  }
}

/**
 * Ensure `remoteBase` directory chain exists without traversing symlinks.
 *
 * @param {ReturnType<typeof wrapSftp>} sftp
 * @param {string} remoteBase
 * @param {string | undefined} target
 */
async function ensureRemoteBaseDir(sftp, remoteBase, target) {
  const parts = remoteBase.split('/').filter(Boolean);
  let current = '';
  for (const part of parts) {
    current += `/${part}`;
    try {
      const stat = await sftp.lstat(current);
      if (stat.isSymbolicLink() && current === remoteBase) {
        throw new DeployError(`Refusing to deploy to remote symbolic link destination "${remoteBase}".`, {
          code: 'SYMLINK_ESCAPE',
          stage: 'deploy',
          target,
          plugin: 'sftp',
          path: remoteBase,
        });
      }
      if (!stat.isDirectory() && current === remoteBase) {
        throw new DeployError(`Remote destination "${remoteBase}" exists and is not a directory.`, {
          code: 'INVALID_DESTINATION',
          stage: 'deploy',
          target,
          plugin: 'sftp',
          path: remoteBase,
        });
      }
    } catch (err) {
      if (isSftpNotFound(err)) {
        await sftp.mkdir(current, 0o755);
      } else {
        throw err;
      }
    }
  }
}

/**
 * Rename a remote temp file into place atomically when `posix-rename@openssh.com` is supported,
 * with a clean SFTP v3 fallback when overwriting an existing file.
 *
 * @param {ReturnType<typeof wrapSftp>} sftp
 * @param {string} tmpRemote
 * @param {string} destRemote
 */
async function renameRemoteAtomic(sftp, tmpRemote, destRemote) {
  try {
    await sftp.posixRename(tmpRemote, destRemote);
    return;
  } catch (err) {
    // Fall back to standard SFTP v3 rename if server does not advertise posix-rename
    const unsupported =
      err &&
      (err.code === 'UNSUPPORTED' ||
        err.code === 8 ||
        /not support|unsupported/i.test(String(err.message)));
    if (!unsupported) {
      throw err;
    }
  }

  try {
    await sftp.rename(tmpRemote, destRemote);
  } catch (err) {
    // SFTP v3 rename fails with FAILURE (code 4) when target exists; unlink target and retry
    const stat = await sftp.lstat(destRemote).catch(() => null);
    if (stat && stat.isFile() && !stat.isSymbolicLink()) {
      await sftp.unlink(destRemote);
      await sftp.rename(tmpRemote, destRemote);
      return;
    }
    throw err;
  }
}

/**
 * Run async tasks over `items` with a bounded worker pool that stops launching new work on abort/error.
 *
 * @template T
 * @param {readonly T[]} items
 * @param {number} limit
 * @param {AbortSignal | undefined} signal
 * @param {(item: T) => Promise<void>} worker
 */
async function runBoundedPool(items, limit, signal, worker) {
  const poolSize = Math.max(1, Math.min(limit, items.length));
  let index = 0;
  /** @type {unknown} */
  let firstError = null;

  const runWorker = async () => {
    while (firstError === null && !signal?.aborted) {
      const currentIndex = index;
      index += 1;
      if (currentIndex >= items.length) {
        return;
      }
      try {
        await worker(items[currentIndex]);
      } catch (err) {
        if (firstError === null) {
          firstError = err;
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: poolSize }, () => runWorker()));
  if (firstError !== null) {
    throw firstError;
  }
}

/**
 * Built-in SFTP deployment adapter using ssh2.
 */
const sftpAdapter = {
  version: 1,
  capabilities: Object.freeze({
    redirects: Object.freeze({
      formats: Object.freeze(['html', 'htaccess', '_redirects']),
      default: 'html',
    }),
  }),
  validate,

  /**
   * Compute canonical destination key for state tracking.
   *
   * @param {Record<string, unknown>} options
   * @returns {string}
   */
  resolveDestinationKey(options) {
    const host = validateSshHost(options.host, { plugin: 'sftp' });
    const remotePath = validateRemotePath(options.path, { plugin: 'sftp' });
    const user = validateSshUser(options.user, { plugin: 'sftp' });
    const port = validatePort(options.port, { plugin: 'sftp' }) ?? 22;
    const userPart = user ? `${user}@` : '';
    return `sftp:${userPart}${host}:${port}:${remotePath}`;
  },

  /**
   * Deploy files over SFTP with known-host verification, bounded concurrency, and temp-upload atomic rename.
   *
   * @param {object} ctx
   * @param {string} ctx.root
   * @param {readonly { path: string, size: number, sha256: string }[]} ctx.files
   * @param {Record<string, unknown>} ctx.options
   * @param {boolean} ctx.dryRun
   * @param {AbortSignal} [ctx.signal]
   * @param {(message: string) => void} [ctx.log]
   * @param {readonly string[]} [ctx.deletePaths]
   * @param {readonly { path: string, size: number, sha256: string }[] | null} [ctx.previousFiles]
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
    previousFiles = null,
    env = process.env,
    target,
    redirectRulesGuard = null,
    onProgress = null,
  }) {
    const host = validateSshHost(options.host, { plugin: 'sftp', target });
    const remotePath = validateRemotePath(options.path, { plugin: 'sftp', target });
    const user = validateSshUser(options.user, { plugin: 'sftp', target });
    const port = validatePort(options.port, { plugin: 'sftp', target });
    const concurrency =
      typeof options.concurrency === 'number' ? options.concurrency : DEFAULT_CONCURRENCY;

    const extraSecrets = collectEnvSecrets(env);
    const conn = await resolveSshConnectionParams({ host, user, port, env });
    const auth = await resolveSshAuth(conn);

    const { client, sftp } = await connectSftp({ conn, auth, signal, extraSecrets, target });

    /** @type {string[]} */
    const affectedFiles = [];
    let remoteBase = remotePath;

    // Close client immediately if caller cancels mid-session
    const onAbortDisconnect = () => {
      try {
        client.end();
      } catch {
        // ignore
      }
    };
    if (signal) {
      signal.addEventListener('abort', onAbortDisconnect, { once: true });
    }

    try {
      // Resolve leading ~/ against SFTP home directory
      if (remotePath.startsWith('~/')) {
        const remoteHome = await sftp.realpath('.');
        if (!remoteHome || !remoteHome.startsWith('/')) {
          throw new DeployError(`Failed to resolve remote home directory for "${remotePath}".`, {
            code: 'INVALID_REMOTE_PATH',
            stage: 'deploy',
            target,
            plugin: 'sftp',
            path: remotePath,
            extraSecrets,
          });
        }
        remoteBase = path.posix.join(remoteHome, remotePath.slice(2));
        if (remoteBase === '/' || remoteBase === remoteHome) {
          throw new DeployError(`Refusing to deploy to remote root or home root "${remoteBase}".`, {
            code: 'UNSAFE_DESTINATION',
            stage: 'deploy',
            target,
            plugin: 'sftp',
            path: remoteBase,
            extraSecrets,
          });
        }
      }

      let remoteBaseExists = false;
      try {
        const baseStat = await sftp.lstat(remoteBase);
        if (baseStat.isSymbolicLink()) {
          throw new DeployError(`Refusing to deploy to remote symbolic link "${remoteBase}".`, {
            code: 'SYMLINK_ESCAPE',
            stage: 'deploy',
            target,
            plugin: 'sftp',
            path: remoteBase,
            extraSecrets,
          });
        }
        if (!baseStat.isDirectory()) {
          throw new DeployError(`Remote destination "${remoteBase}" exists and is not a directory.`, {
            code: 'INVALID_DESTINATION',
            stage: 'deploy',
            target,
            plugin: 'sftp',
            path: remoteBase,
            extraSecrets,
          });
        }
        remoteBaseExists = true;
      } catch (err) {
        if (!isSftpNotFound(err)) {
          throw err;
        }
      }

      const priorMap = new Map((previousFiles ?? []).map((f) => [f.path, f]));
      /** @type {Set<string>} */
      const verifiedDirs = new Set(remoteBaseExists ? [remoteBase] : []);

      // Preflight native redirect rules before any upload or delete (including dry-run & unchanged plans)
      const preflight = await runRedirectRulesPreflight({
        guard: redirectRulesGuard,
        target,
        plugin: 'sftp',
        inspectPath: async (relPath) => {
          if (!remoteBaseExists) {
            return { status: 'absent' };
          }
          const safeRel = assertSafeRelativePosixPath(relPath, { stage: 'deploy', target });
          await ensureRemoteParentDirs(sftp, remoteBase, safeRel, verifiedDirs, false, target);
          const remoteFile = path.posix.join(remoteBase, safeRel);
          try {
            const stat = await sftp.lstat(remoteFile);
            if (stat.isSymbolicLink()) {
              return { status: 'symlink', path: remoteFile };
            }
            if (!stat.isFile()) {
              return { status: 'non_file', path: remoteFile };
            }
            const sha256 = await hashRemoteSftpFile(sftp, remoteFile);
            return { status: 'file', sha256, path: remoteFile };
          } catch (err) {
            if (isSftpNotFound(err)) {
              return { status: 'absent' };
            }
            throw err;
          }
        },
      });

      /** @type {Array<{ path: string, size: number, sha256: string }>} */
      const toAdd = [];
      /** @type {Array<{ path: string, size: number, sha256: string }>} */
      const toUpdate = [];
      /** @type {string[]} */
      const unchanged = [];
      /** @type {string[]} */
      const toDelete = [];

      // Inspect remote state with bounded concurrency
      await runBoundedPool(files, concurrency, signal, async (file) => {
        const safeRel = assertSafeRelativePosixPath(file.path, { stage: 'deploy', target });
        if (!remoteBaseExists) {
          toAdd.push(file);
          return;
        }

        await ensureRemoteParentDirs(sftp, remoteBase, safeRel, verifiedDirs, false, target);
        const remoteFile = path.posix.join(remoteBase, safeRel);
        try {
          const stat = await sftp.lstat(remoteFile);
          if (stat.isSymbolicLink()) {
            throw new DeployError(`Refusing to overwrite remote symbolic link "${safeRel}".`, {
              code: 'SYMLINK_ESCAPE',
              stage: 'deploy',
              target,
              plugin: 'sftp',
              path: remoteFile,
              extraSecrets,
            });
          }
          if (stat.isDirectory()) {
            throw new DeployError(`Cannot overwrite remote directory "${safeRel}" with a file.`, {
              code: 'DESTINATION_CONFLICT',
              stage: 'deploy',
              target,
              plugin: 'sftp',
              path: remoteFile,
              extraSecrets,
            });
          }
          const prior = priorMap.get(safeRel);
          if (prior && prior.sha256 === file.sha256 && prior.size === file.size && stat.size === file.size) {
            unchanged.push(safeRel);
          } else {
            toUpdate.push(file);
          }
        } catch (err) {
          if (isSftpNotFound(err)) {
            toAdd.push(file);
          } else {
            throw err;
          }
        }
      });

      const effectiveDeletePaths = options.delete === true ? deletePaths : [];
      if (remoteBaseExists && effectiveDeletePaths.length > 0) {
        await runBoundedPool(effectiveDeletePaths, concurrency, signal, async (relPath) => {
          const safeRel = assertSafeRelativePosixPath(relPath, { stage: 'deploy', target });
          // Verify every intermediate parent directory inside remoteBase is not a symlink
          await ensureRemoteParentDirs(sftp, remoteBase, safeRel, verifiedDirs, false, target);
          const remoteFile = path.posix.join(remoteBase, safeRel);
          try {
            const stat = await sftp.lstat(remoteFile);
            if (stat.isSymbolicLink()) {
              throw new DeployError(`Refusing to delete remote symbolic link "${safeRel}".`, {
                code: 'SYMLINK_ESCAPE',
                stage: 'deploy',
                target,
                plugin: 'sftp',
                path: remoteFile,
                extraSecrets,
              });
            }
            if (stat.isFile()) {
              toDelete.push(safeRel);
            }
          } catch (err) {
            if (!isSftpNotFound(err)) {
              throw err;
            }
          }
        });
      }

      if (signal?.aborted) {
        throw new DeployError('SFTP deployment aborted while planning remote changes.', {
          code: 'DEPLOY_ABORTED',
          stage: 'deploy',
          target,
          plugin: 'sftp',
          path: remoteBase,
          affectedFiles,
          extraSecrets,
        });
      }

      toAdd.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      toUpdate.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      unchanged.sort();
      toDelete.sort();

      if (dryRun) {
        for (const f of toAdd) {
          log(`[dry-run] + ${f.path}`);
        }
        for (const f of toUpdate) {
          log(`[dry-run] ~ ${f.path}`);
        }
        for (const p of toDelete) {
          log(`[dry-run] - ${p}`);
        }
        log(
          `[dry-run] sftp ${conn.alias}:${remotePath}: ${toAdd.length} add, ${toUpdate.length} update, ${toDelete.length} delete, ${unchanged.length} unchanged`,
        );
        return {
          dryRun: true,
          added: toAdd.map((f) => f.path),
          updated: toUpdate.map((f) => f.path),
          deleted: [...toDelete],
          unchanged,
          affectedFiles: [],
          absentStaleRedirectFiles: preflight.absentStalePaths,
        };
      }

      if (signal?.aborted) {
        throw new DeployError('SFTP deployment aborted before uploading files.', {
          code: 'DEPLOY_ABORTED',
          stage: 'deploy',
          target,
          plugin: 'sftp',
          path: remoteBase,
          affectedFiles,
          extraSecrets,
        });
      }

      if (!remoteBaseExists) {
        await ensureRemoteBaseDir(sftp, remoteBase, target);
        verifiedDirs.add(remoteBase);
      }

      /** @type {string[]} */
      const addedDone = [];
      /** @type {string[]} */
      const updatedDone = [];
      /** @type {string[]} */
      const deletedDone = [];

      const uploads = [
        ...toAdd.map((file) => ({ file, kind: 'add' })),
        ...toUpdate.map((file) => ({ file, kind: 'update' })),
      ];

      const totalOps = uploads.length + toDelete.length;
      let completedOps = 0;
      const reportOp = () => {
        if (typeof onProgress === 'function' && totalOps > 0) {
          onProgress({ current: completedOps, total: totalOps });
        }
      };
      reportOp();

      // Create all needed parent directories sequentially first to avoid parallel mkdir races
      for (const { file } of uploads) {
        if (signal?.aborted) {
          throw new DeployError('SFTP deployment aborted while preparing remote directories.', {
            code: 'DEPLOY_ABORTED',
            stage: 'deploy',
            target,
            plugin: 'sftp',
            path: remoteBase,
            affectedFiles,
            extraSecrets,
          });
        }
        await ensureRemoteParentDirs(sftp, remoteBase, file.path, verifiedDirs, true, target);
      }

      // Bounded parallel uploads: upload to sibling temp file, chmod 0644, rename into place
      await runBoundedPool(uploads, concurrency, signal, async ({ file, kind }) => {
        if (signal?.aborted) {
          throw new DeployError(
            `SFTP deployment aborted after modifying ${affectedFiles.length} file(s).`,
            {
              code: 'DEPLOY_ABORTED',
              stage: 'deploy',
              target,
              plugin: 'sftp',
              path: remoteBase,
              affectedFiles,
              extraSecrets,
            },
          );
        }

        const localFile = path.join(root, ...file.path.split('/'));
        const remoteFile = path.posix.join(remoteBase, file.path);
        const remoteDir = path.posix.dirname(remoteFile);
        const tmpRemote = path.posix.join(
          remoteDir,
          `.${path.posix.basename(remoteFile)}.gutendocs-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
        );

        try {
          await pipeline(
            createReadStream(localFile),
            sftp.createWriteStream(tmpRemote, { mode: 0o644 }),
            ...(signal ? [{ signal }] : []),
          );
          await sftp.chmod(tmpRemote, 0o644).catch(() => {});
          await renameRemoteAtomic(sftp, tmpRemote, remoteFile);
        } catch (err) {
          await sftp.unlink(tmpRemote).catch(() => {});
          throw err;
        }

        affectedFiles.push(file.path);
        if (kind === 'add') {
          addedDone.push(file.path);
        } else {
          updatedDone.push(file.path);
        }
        completedOps += 1;
        reportOp();
      });

      if (signal?.aborted) {
        throw new DeployError(
          `SFTP deployment aborted after modifying ${affectedFiles.length} file(s).`,
          {
            code: 'DEPLOY_ABORTED',
            stage: 'deploy',
            target,
            plugin: 'sftp',
            path: remoteBase,
            affectedFiles,
            extraSecrets,
          },
        );
      }

      // Delete ONLY validated deletePaths, re-verifying every intermediate parent directory
      /** @type {Set<string>} */
      const deleteVerifiedDirs = new Set([remoteBase]);
      await runBoundedPool(toDelete, concurrency, signal, async (relPath) => {
        if (signal?.aborted) {
          throw new DeployError(
            `SFTP deployment aborted during cleanup after modifying ${affectedFiles.length} file(s).`,
            {
              code: 'DEPLOY_ABORTED',
              stage: 'deploy',
              target,
              plugin: 'sftp',
              path: remoteBase,
              affectedFiles,
              extraSecrets,
            },
          );
        }
        await ensureRemoteParentDirs(sftp, remoteBase, relPath, deleteVerifiedDirs, false, target);
        const remoteFile = path.posix.join(remoteBase, relPath);
        const stat = await sftp.lstat(remoteFile);
        if (stat.isSymbolicLink()) {
          throw new DeployError(`Refusing to delete remote symbolic link "${relPath}".`, {
            code: 'SYMLINK_ESCAPE',
            stage: 'deploy',
            target,
            plugin: 'sftp',
            path: remoteFile,
            extraSecrets,
          });
        }
        if (stat.isFile()) {
          await sftp.unlink(remoteFile);
          affectedFiles.push(relPath);
          deletedDone.push(relPath);
          completedOps += 1;
          reportOp();
        }
      });

      if (signal?.aborted) {
        throw new DeployError(
          `SFTP deployment aborted after modifying ${affectedFiles.length} file(s).`,
          {
            code: 'DEPLOY_ABORTED',
            stage: 'deploy',
            target,
            plugin: 'sftp',
            path: remoteBase,
            affectedFiles,
            extraSecrets,
          },
        );
      }

      addedDone.sort();
      updatedDone.sort();
      deletedDone.sort();

      log(
        `Deployed via sftp to ${conn.alias}:${remotePath}: ${addedDone.length} added, ${updatedDone.length} updated, ${deletedDone.length} deleted, ${unchanged.length} unchanged`,
      );

      return {
        dryRun: false,
        added: addedDone,
        updated: updatedDone,
        deleted: deletedDone,
        unchanged,
        affectedFiles: [...affectedFiles].sort(),
        absentStaleRedirectFiles: preflight.absentStalePaths,
      };
    } catch (err) {
      if (err instanceof DeployError) {
        throw new DeployError(err.message, {
          code: err.code,
          stage: err.stage,
          target: err.target ?? target,
          plugin: 'sftp',
          path: err.path ?? remoteBase,
          hint: err.hint,
          affectedFiles: [...new Set([...err.affectedFiles, ...affectedFiles])],
          extraSecrets,
          cause: err.cause ?? err,
        });
      }
      const isAbort = err && (err.name === 'AbortError' || err.code === 'ABORT_ERR' || signal?.aborted);
      throw new DeployError(
        isAbort
          ? `SFTP deployment aborted after modifying ${affectedFiles.length} file(s).`
          : `SFTP deployment failed: ${redactSecrets(err instanceof Error ? err.message : String(err), extraSecrets)}`,
        {
          code: isAbort ? 'DEPLOY_ABORTED' : 'SFTP_DEPLOY_FAILED',
          stage: 'deploy',
          target,
          plugin: 'sftp',
          path: remoteBase,
          affectedFiles,
          extraSecrets,
          cause: err,
        },
      );
    } finally {
      if (signal) {
        signal.removeEventListener('abort', onAbortDisconnect);
      }
      try {
        client.end();
      } catch {
        // ignore cleanup errors
      }
    }
  },
};

export default sftpAdapter;
