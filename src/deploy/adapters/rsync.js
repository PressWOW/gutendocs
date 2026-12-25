import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { DeployError } from '../errors.js';
import { comparePosixPaths } from '../manifest.js';
import { collectEnvSecrets, redactSecrets } from '../redact.js';
import {
  assertSafeRelativePosixPath,
  runSubprocess,
  validatePort,
  validateRemotePath,
  validateSshHost,
  validateSshUser,
} from '../safety.js';

const ALLOWED_KEYS = new Set(['host', 'path', 'user', 'port', 'exclude']);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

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
  validateSshHost(options.host, { plugin: 'rsync' });
  validateRemotePath(options.path, { plugin: 'rsync' });
  validateSshUser(options.user, { plugin: 'rsync' });
  validatePort(options.port, { plugin: 'rsync' });
}

function assertSafeSshToken(token, label) {
  if (CONTROL_CHAR_RE.test(token) || token.includes("'") || token.includes('"')) {
    throw new DeployError(`Unsafe characters in ${label} for rsync SSH transport.`, {
      code: 'INVALID_SSH_OPTION',
      stage: 'deploy',
      plugin: 'rsync',
    });
  }
  return token;
}

function formatRshToken(token, label) {
  const safe = assertSafeSshToken(token, label);
  return /\s/.test(safe) ? `'${safe}'` : safe;
}

function buildSshInvocation(options, env = process.env) {
  const sshBin = assertSafeSshToken(env.GUTENDOCS_SSH_BIN || 'ssh', 'GUTENDOCS_SSH_BIN');
  const args = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes'];
  if (options.port !== undefined) {
    args.push('-p', String(options.port));
  }
  if (options.user !== undefined) {
    args.push('-l', assertSafeSshToken(options.user, 'options.user'));
  }
  if (env.GUTENDOCS_SSH_CONFIG) {
    args.push('-F', assertSafeSshToken(env.GUTENDOCS_SSH_CONFIG, 'GUTENDOCS_SSH_CONFIG'));
  }
  if (env.GUTENDOCS_SSH_KNOWN_HOSTS) {
    args.push(
      '-o',
      `UserKnownHostsFile=${assertSafeSshToken(env.GUTENDOCS_SSH_KNOWN_HOSTS, 'GUTENDOCS_SSH_KNOWN_HOSTS')}`,
    );
  }
  if (env.GUTENDOCS_SSH_KEY_FILE) {
    args.push(
      '-i',
      assertSafeSshToken(env.GUTENDOCS_SSH_KEY_FILE, 'GUTENDOCS_SSH_KEY_FILE'),
      '-o',
      'IdentitiesOnly=yes',
    );
  }
  return { sshBin, args };
}

export function buildRsyncRshCommand(options, env = process.env) {
  const { sshBin, args } = buildSshInvocation(options, env);
  const tokens = [formatRshToken(sshBin, 'GUTENDOCS_SSH_BIN')];
  for (const arg of args) {
    if (arg.startsWith('UserKnownHostsFile=')) {
      const value = arg.slice('UserKnownHostsFile='.length);
      tokens.push(`UserKnownHostsFile=${formatRshToken(value, 'GUTENDOCS_SSH_KNOWN_HOSTS')}`);
    } else {
      tokens.push(formatRshToken(arg, 'ssh argument'));
    }
  }
  return tokens.join(' ');
}

export function buildRsyncRemoteSpec(host, remotePath) {
  const formattedHost = net.isIPv6(host) ? `[${host}]` : host;
  return `${formattedHost}:${remotePath.replace(/\/+$/, '')}/`;
}

function quoteShellLiteral(value) {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function remoteShellExpr(remotePath) {
  if (remotePath.startsWith('~/')) {
    const rest = remotePath.slice(2).replace(/\/+$/, '');
    return rest ? `"$HOME/"${quoteShellLiteral(rest)}` : '"$HOME"';
  }
  return quoteShellLiteral(remotePath.replace(/\/+$/, '') || '/');
}

function buildSiblingRemotePaths(remotePath, token) {
  const isHome = remotePath.startsWith('~/');
  const trimmed = (isHome ? remotePath.slice(2) : remotePath.slice(1)).replace(/\/+$/, '');
  const parts = trimmed.split('/');
  const baseName = parts.pop();
  const parentPrefix = isHome
    ? parts.length > 0 ? `~/${parts.join('/')}` : '~'
    : parts.length > 0 ? `/${parts.join('/')}` : '';
  const joinRemote = (name) => (parentPrefix === '~' ? `~/${name}` : `${parentPrefix}/${name}`);
  return {
    parentPath: parentPrefix || '/',
    stagePath: joinRemote(`.${baseName}.gutendocs-stage-${token}`),
    backupPath: joinRemote(`.${baseName}.gutendocs-prev-${token}`),
  };
}

function classifySshFailure(stderrText, exitSignal, code, defaultCode) {
  const isHostKey =
    /host key verification failed|known_hosts|remote host identification has changed/i.test(
      stderrText,
    );
  const detail =
    stderrText || (exitSignal ? `terminated by signal ${exitSignal}` : `exit code ${code}`);
  return {
    code: isHostKey ? 'HOST_VERIFICATION_FAILED' : defaultCode,
    detail,
    hint: isHostKey
      ? 'Verify the remote host fingerprint and add it to your SSH known_hosts file before deploying.'
      : 'Verify SSH connectivity, host key verification, and remote directory permissions.',
  };
}

async function runSshScript({
  options,
  host,
  script,
  stdinPayload,
  env,
  signal,
  extraSecrets,
  target,
  remoteSpec,
  failureLabel,
}) {
  const { sshBin, args } = buildSshInvocation(options, env);
  const errCtx = {
    stage: 'deploy',
    target,
    plugin: 'rsync',
    path: remoteSpec,
    extraSecrets,
  };
  if (signal?.aborted) {
    throw new DeployError('rsync deployment aborted before SSH command.', {
      ...errCtx,
      code: 'DEPLOY_ABORTED',
    });
  }

  let res;
  try {
    res = await runSubprocess({
      command: sshBin,
      args: [...args, '--', host, script],
      env,
      stdinPayload,
      signal,
    });
  } catch (err) {
    throw new DeployError(`Failed to run SSH (${sshBin}): ${err.message}`, {
      ...errCtx,
      code: err?.code === 'ENOENT' ? 'SSH_NOT_FOUND' : 'SSH_FAILED',
      cause: err,
    });
  }

  if (res.aborted) {
    throw new DeployError('rsync deployment aborted during remote operation.', {
      ...errCtx,
      code: 'DEPLOY_ABORTED',
    });
  }
  if (res.code !== 0) {
    const cleanStderr = redactSecrets(res.stderrText.trim(), extraSecrets);
    if (cleanStderr.startsWith('SYMLINK:')) {
      throw new DeployError(
        `Refusing to traverse or replace symbolic link "${cleanStderr.slice(8)}" on ${remoteSpec}.`,
        { ...errCtx, code: 'SYMLINK_ESCAPE' },
      );
    }
    if (cleanStderr.startsWith('CONFLICT:')) {
      throw new DeployError(
        `File/directory type conflict at "${cleanStderr.slice(9)}" on ${remoteSpec}.`,
        { ...errCtx, code: 'DESTINATION_CONFLICT' },
      );
    }
    const info = classifySshFailure(cleanStderr, res.exitSignal, res.code, 'RSYNC_FAILED');
    throw new DeployError(`${failureLabel} for ${remoteSpec}: ${info.detail}`, {
      ...errCtx,
      code: info.code,
      hint: info.hint,
    });
  }
  return res;
}

async function runRsyncUpload({
  rsyncBin,
  args,
  stdinPayload,
  env,
  signal,
  extraSecrets,
  target,
  remoteSpec,
}) {
  const errCtx = {
    stage: 'deploy',
    target,
    plugin: 'rsync',
    path: remoteSpec,
    extraSecrets,
  };
  if (signal?.aborted) {
    throw new DeployError('rsync deployment aborted before launching process.', {
      ...errCtx,
      code: 'DEPLOY_ABORTED',
    });
  }

  let res;
  try {
    res = await runSubprocess({
      command: rsyncBin,
      args,
      env,
      stdinPayload,
      signal,
    });
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new DeployError(`rsync executable "${rsyncBin}" was not found on PATH.`, {
        ...errCtx,
        code: 'RSYNC_NOT_FOUND',
        cause: err,
        hint: 'Install rsync on this machine, or use a local "folder" or external "command" target instead.',
      });
    }
    throw new DeployError(`Failed to spawn rsync: ${err.message}`, {
      ...errCtx,
      code: 'RSYNC_SPAWN_ERROR',
      cause: err,
    });
  }

  if (res.aborted) {
    throw new DeployError('rsync deployment aborted during file transfer.', {
      ...errCtx,
      code: 'DEPLOY_ABORTED',
    });
  }
  if (res.code !== 0) {
    const cleanStderr = redactSecrets(res.stderrText.trim(), extraSecrets);
    const info = classifySshFailure(cleanStderr, res.exitSignal, res.code, 'RSYNC_FAILED');
    throw new DeployError(`rsync failed for ${remoteSpec}: ${info.detail}`, {
      ...errCtx,
      code: info.code,
      hint: info.hint,
    });
  }
}

function buildNoDeletePreflightScript(remotePath) {
  const targetExpr = remoteShellExpr(remotePath);
  const homeGuard = remotePath.startsWith('~/') ? '[ -n "$HOME" ] || exit 95; ' : '';
  return [
    `${homeGuard}t=${targetExpr}`,
    'if [ -L "$t" ]; then printf "SYMLINK:%s\\n" "$t" >&2; exit 91; fi',
    'if [ -e "$t" ] && [ ! -d "$t" ]; then printf "CONFLICT:%s\\n" "$t" >&2; exit 92; fi',
    'if [ -d "$t" ]; then',
    '  while IFS= read -r rel; do',
    '    [ -n "$rel" ] || continue',
    '    cur="$t"',
    '    rest="$rel"',
    '    while case "$rest" in */*) true;; *) false;; esac; do',
    '      seg=${rest%%/*}',
    '      rest=${rest#*/}',
    '      cur="$cur/$seg"',
    '      if [ -L "$cur" ]; then printf "SYMLINK:%s\\n" "$rel" >&2; exit 91; fi',
    '      if [ -e "$cur" ] && [ ! -d "$cur" ]; then printf "CONFLICT:%s\\n" "$rel" >&2; exit 92; fi',
    '      [ -e "$cur" ] || break',
    '    done',
    '    leaf="$t/$rel"',
    '    if [ -L "$leaf" ]; then printf "SYMLINK:%s\\n" "$rel" >&2; exit 91; fi',
    '    if [ -d "$leaf" ]; then printf "CONFLICT:%s\\n" "$rel" >&2; exit 92; fi',
    '  done',
    'fi',
  ].join('\n');
}

const rsyncAdapter = {
  version: 1,
  validate,

  resolveDestination(options) {
    const host = validateSshHost(options.host, { plugin: 'rsync' });
    const remotePath = validateRemotePath(options.path, { plugin: 'rsync' });
    const user = validateSshUser(options.user, { plugin: 'rsync' });
    const port = validatePort(options.port, { plugin: 'rsync' });
    return `${user ? `${user}@` : ''}${host}${port ? `:${port}` : ''}:${remotePath}`;
  },

  async deploy({
    root,
    files,
    options,
    dryRun,
    noDelete = false,
    signal,
    log = () => {},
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
    const fileList = files
      .map((file) => assertSafeRelativePosixPath(file.path, { stage: 'deploy', target }))
      .sort(comparePosixPaths);
    const mode = noDelete ? 'no-delete' : 'replace';

    if (dryRun) {
      for (const relPath of fileList) {
        log(`[dry-run] + ${relPath}`);
      }
      if (noDelete) {
        log(
          `Warning: --no-delete retains destination-only files at ${remoteSpec}; previously published pages or removed assets may remain accessible.`,
        );
      }
      const modeLabel = noDelete ? 'full copy, --no-delete' : 'full replacement';
      log(`[dry-run] rsync ${remoteSpec}: ${fileList.length} files (${modeLabel})`);
      return { dryRun: true, mode, copied: fileList, affectedFiles: [] };
    }

    if (noDelete) {
      await runSshScript({
        options,
        host,
        script: buildNoDeletePreflightScript(remotePath),
        stdinPayload: `${fileList.join('\n')}\n`,
        env,
        signal,
        extraSecrets,
        target,
        remoteSpec,
        failureLabel: 'Remote preflight failed',
      });

      if (fileList.length > 0) {
        const uploadArgs = [
          '-r',
          '--times',
          '--ignore-times',
          '--whole-file',
          '--perms',
          '--chmod=D755,F644',
          '--itemize-changes',
          '--files-from=-',
          '--from0',
          '-e',
          rshCmd,
          sourceDir,
          remoteSpec,
        ];
        await runRsyncUpload({
          rsyncBin,
          args: uploadArgs,
          stdinPayload: `${fileList.join('\0')}\0`,
          env,
          signal,
          extraSecrets,
          target,
          remoteSpec,
        });
      }

      log(
        `Warning: --no-delete retains destination-only files at ${remoteSpec}; previously published pages or removed assets may remain accessible.`,
      );
      log(`Deployed via rsync to ${remoteSpec}: ${fileList.length} files (full copy, --no-delete)`);
      return { dryRun: false, mode, copied: fileList, affectedFiles: fileList };
    }

    const token = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    const { parentPath, stagePath, backupPath } = buildSiblingRemotePaths(remotePath, token);
    const homeGuard = remotePath.startsWith('~/') ? '[ -n "$HOME" ] || exit 95; ' : '';
    const parentExpr = remoteShellExpr(parentPath);
    const targetExpr = remoteShellExpr(remotePath);
    const stageExpr = remoteShellExpr(stagePath);
    const backupExpr = remoteShellExpr(backupPath);
    const stageRemoteSpec = buildRsyncRemoteSpec(host, stagePath);

    const prepareScript = [
      `${homeGuard}p=${parentExpr}; t=${targetExpr}; s=${stageExpr}`,
      'if [ -L "$t" ]; then printf "SYMLINK:%s\\n" "$t" >&2; exit 91; fi',
      'if [ -e "$t" ] && [ ! -d "$t" ]; then printf "CONFLICT:%s\\n" "$t" >&2; exit 92; fi',
      'mkdir -p -m 755 "$p" && mkdir -m 755 "$s"',
    ].join('\n');

    const cleanupStage = async () => {
      const cleanupScript = `${homeGuard}rm -rf ${stageExpr}`;
      await runSshScript({
        options,
        host,
        script: cleanupScript,
        env,
        extraSecrets,
        target,
        remoteSpec,
        failureLabel: 'Remote cleanup failed',
      }).catch(() => {});
    };

    await runSshScript({
      options,
      host,
      script: prepareScript,
      env,
      signal,
      extraSecrets,
      target,
      remoteSpec,
      failureLabel: 'Remote staging setup failed',
    });

    try {
      if (fileList.length > 0) {
        const uploadArgs = [
          '-r',
          '--times',
          '--ignore-times',
          '--whole-file',
          '--perms',
          '--chmod=D755,F644',
          '--itemize-changes',
          '--files-from=-',
          '--from0',
          '-e',
          rshCmd,
          sourceDir,
          stageRemoteSpec,
        ];
        await runRsyncUpload({
          rsyncBin,
          args: uploadArgs,
          stdinPayload: `${fileList.join('\0')}\0`,
          env,
          signal,
          extraSecrets,
          target,
          remoteSpec: stageRemoteSpec,
        });
      }

      const promoteScript = [
        `${homeGuard}t=${targetExpr}; s=${stageExpr}; b=${backupExpr}`,
        'if [ -L "$t" ]; then printf "SYMLINK:%s\\n" "$t" >&2; exit 91; fi',
        'if [ -e "$t" ] && [ ! -d "$t" ]; then printf "CONFLICT:%s\\n" "$t" >&2; exit 92; fi',
        'if [ -e "$t" ]; then',
        '  mv "$t" "$b" || exit 1',
        '  if ! mv "$s" "$t"; then mv "$b" "$t"; rm -rf "$s"; exit 1; fi',
        '  rm -rf "$b"',
        'else',
        '  mv "$s" "$t" || exit 1',
        'fi',
      ].join('\n');

      await runSshScript({
        options,
        host,
        script: promoteScript,
        env,
        signal,
        extraSecrets,
        target,
        remoteSpec,
        failureLabel: 'Remote atomic swap failed',
      });
    } catch (err) {
      await cleanupStage();
      throw err;
    }

    log(`Deployed via rsync to ${remoteSpec}: ${fileList.length} files (full replacement)`);
    return { dryRun: false, mode, copied: fileList, affectedFiles: fileList };
  },
};

export default rsyncAdapter;
