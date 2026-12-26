import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverBlocks } from '../../blocks/index.js';
import { loadConfig } from '../../config/index.js';
import * as content from '../../content/index.js';
import {
  checkPortAvailable, formatUrlHost, HEALTH_PROBE_PATH,
  resolveListenerPolicy, startPlaygroundSession as defaultStartSession,
} from '../../playground/runner.js';
import { readLiveLockOwner } from '../../playground/wp-install.js';
import { writeAtomicJson } from '../../playground/wp-version.js';
import { openBrowserNonBlocking } from '../browser.js';
import { COMMAND_HELP_TEXT, hasHelpFlag } from '../help.js';

const EDIT_ADDRESS_FILE = 'edit-address.json';
const EDIT_LOCK_SEGMENTS = ['wordpress', 'edit.lock'];
const TARGET_PATHS = { edit: '/wp-admin/edit.php?post_type=page', preview: '/' };
const HEALTH_PROBE_TIMEOUT_MS = 2000;

const taggedError = (stage, message, extra = {}) => Object.assign(new Error(message), { stage, ...extra });

function createAbortError(command, cause) {
  return Object.assign(
    new Error(`${command === 'preview' ? 'Preview' : 'Editor'} startup aborted.`, cause ? { cause } : undefined),
    { name: 'AbortError', code: 'ABORT_ERR', stage: command },
  );
}

export function parseInteractiveArgs(args, command = 'edit') {
  let host = '127.0.0.1';
  let port = 0;
  let openBrowser = true;
  let quiet = false;
  let hasExplicitHost = false;
  let hasExplicitPort = false;

  const usage = `Usage: gutendocs ${command} [--host HOST] [--port N] [--no-open] [-q|--quiet]`;
  const portHint = 'Pass a port number between 1 and 65535 (or omit --port for an available port).';

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--no-open') {
      openBrowser = false;
    } else if (arg === '-q' || arg === '--quiet') {
      quiet = true;
    } else if (arg === '--host' || arg.startsWith('--host=')) {
      const isSeparate = arg === '--host';
      const value = isSeparate ? args[++i] : arg.slice('--host='.length);
      if (!value || (isSeparate && value.startsWith('-'))) {
        throw taggedError('cli', isSeparate ? 'Missing value for --host.' : 'Empty value for --host.', { hint: usage });
      }
      host = value;
      hasExplicitHost = true;
    } else if (arg === '--port' || arg.startsWith('--port=')) {
      const rawPort = arg === '--port' ? args[++i] : arg.slice('--port='.length);
      if (!rawPort || !/^\d+$/.test(rawPort)) {
        throw taggedError('cli', `Invalid --port value "${rawPort ?? ''}".`, { hint: portHint });
      }
      port = Number(rawPort);
      if (port < 1 || port > 65535) {
        throw taggedError('cli', `Port ${port} is out of valid range (1-65535).`, { hint: portHint });
      }
      hasExplicitPort = true;
    } else if (arg === '--include-drafts') {
      const hint = command === 'preview'
        ? 'Local WordPress preview already shows saved drafts and private pages. Omit --include-drafts.'
        : usage;
      throw taggedError('cli', `Unknown option for "${command}": --include-drafts.`, { hint });
    } else {
      throw taggedError('cli', `Unknown option for "${command}": ${arg}`, { hint: usage });
    }
  }

  return { host, port, openBrowser, quiet, hasExplicitHost, hasExplicitPort };
}

export function parseEditArgs(args) {
  const { host, port, openBrowser, quiet } = parseInteractiveArgs(args, 'edit');
  return { host, port, openBrowser, quiet };
}

export function parsePreviewArgs(args) {
  const { host, port, openBrowser, quiet } = parseInteractiveArgs(args, 'preview');
  return { host, port, openBrowser, quiet };
}

function isEmptyWorkspaceDir(dir) {
  try {
    return existsSync(dir) && readdirSync(dir).every((name) => name === '.git');
  } catch {
    return false;
  }
}

function resolveSafeStatePath(projectRoot, relSegments, throwOnUnsafe = true) {
  let realRoot;
  try {
    realRoot = realpathSync(projectRoot);
  } catch (err) {
    if (!throwOnUnsafe) return null;
    throw err;
  }

  let cursor = realRoot;
  const segments = ['.gutendocs', ...relSegments];
  for (let i = 0; i < segments.length; i += 1) {
    cursor = path.join(cursor, segments[i]);
    const st = lstatSync(cursor, { throwIfNoEntry: false });
    if (!st) continue;
    const isFile = i === segments.length - 1;
    if (st.isSymbolicLink() || (isFile ? !st.isFile() : !st.isDirectory())) {
      if (!throwOnUnsafe) return null;
      throw taggedError(
        'session',
        `Unsafe local state ${isFile ? 'file' : 'directory'} "${cursor}": symbolic links are not allowed.`,
        { path: cursor, hint: `Remove "${cursor}" and retry.` },
      );
    }
  }

  return { realRoot, stateDir: path.dirname(cursor), filePath: cursor };
}

export function readRememberedEditAddress(projectRoot, expectedAccessMode) {
  const target = resolveSafeStatePath(projectRoot, [EDIT_ADDRESS_FILE], false);
  if (!target || !existsSync(target.filePath)) return null;
  try {
    const data = JSON.parse(readFileSync(target.filePath, 'utf8'));
    if (
      data?.accessMode !== expectedAccessMode
      || !Number.isInteger(data.port) || data.port < 1 || data.port > 65535
      || typeof data.host !== 'string' || !data.host.trim()
    ) {
      return null;
    }
    return { host: data.host.trim(), port: data.port, accessMode: data.accessMode };
  } catch {
    return null;
  }
}

export function writeRememberedEditAddress(projectRoot, { host, port, accessMode }) {
  const target = resolveSafeStatePath(projectRoot, [EDIT_ADDRESS_FILE], false);
  if (!target) return;
  try {
    mkdirSync(target.stateDir, { recursive: true, mode: 0o700 });
    writeAtomicJson(target.filePath, { host, port, accessMode });
  } catch {
    // Non-fatal: failing to persist remembered port never blocks editing
  }
}

function hasSessionMetadata(lock, expectedRoot) {
  const okStr = (v) => typeof v === 'string' && v.trim().length > 0;
  return Boolean(
    lock
    && lock.projectRoot === expectedRoot
    && okStr(lock.token) && okStr(lock.sessionId) && okStr(lock.healthChallenge) && okStr(lock.listenHost)
    && (lock.accessMode === 'loopback' || lock.accessMode === 'private')
    && Number.isInteger(lock.port) && lock.port >= 1 && lock.port <= 65535,
  );
}

/**
 * Read the single local session lock (`.gutendocs/wordpress/edit.lock`) with symlink validation.
 * Optionally prunes a stale lock whose owner PID is no longer alive.
 */
export function readSessionLock(projectRoot, { pruneStale = false } = {}) {
  const target = resolveSafeStatePath(projectRoot, EDIT_LOCK_SEGMENTS, true);
  if (!existsSync(target.filePath)) return null;
  const live = readLiveLockOwner(target.filePath);
  if (!live) {
    if (pruneStale) {
      try { unlinkSync(target.filePath); } catch { /* ignore */ }
    }
    return null;
  }
  return { ...live, ready: hasSessionMetadata(live, target.realRoot) };
}

function validateReuseCompatibility(lock, { command, parsed, listenerPolicy }) {
  const { host, port, hasExplicitHost, hasExplicitPort } = parsed;
  const isPrivateOnly = lock.accessMode === 'private'
    && lock.listenHost !== '0.0.0.0'
    && lock.listenHost !== '::';

  if (hasExplicitPort && port !== lock.port) {
    throw taggedError(
      command,
      `A local WordPress session is already running on port ${lock.port}, not requested port ${port}.`,
      { hint: `Omit --port (or pass --port ${lock.port}) to reuse the running session, or stop it and restart with --port ${port}.` },
    );
  }
  if (!hasExplicitHost) {
    if (isPrivateOnly) {
      throw taggedError(
        command,
        `A local WordPress session is already running on private-only address ${lock.listenHost}:${lock.port}.`,
        { hint: `Pass --host ${lock.listenHost} to reuse it, or stop the running session and restart without --host for loopback access.` },
      );
    }
    return;
  }
  if (listenerPolicy.accessMode !== lock.accessMode || listenerPolicy.listenHost !== lock.listenHost) {
    const modeLabel = lock.accessMode === 'loopback' ? 'loopback' : 'private network';
    throw taggedError(
      command,
      `Cannot apply --host "${host}" to running session bound to ${modeLabel} (${lock.listenHost}:${lock.port}).`,
      { hint: `Omit the conflicting flag to reuse the active session, or stop the running session and restart with "gutendocs ${command}".` },
    );
  }
}

function resolveProbeHost(lock, listenerPolicy) {
  const lh = lock.listenHost;
  if (lock.accessMode === 'loopback') return lh === '127.0.0.1' || lh === '::1' ? lh : null;
  if (lh === '0.0.0.0') return '127.0.0.1';
  if (lh === '::') return '::1';
  return listenerPolicy.accessMode === 'private'
    && listenerPolicy.listenHost === lh
    && listenerPolicy.allowedLocalIps.includes(lh)
    ? lh
    : null;
}

async function probeRunningSession({ lock, probeHost, fetchImpl, signal }) {
  const probeOrigin = `http://${formatUrlHost(probeHost)}:${lock.port}`;
  const timeoutSignal = AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  try {
    const res = await fetchImpl(`${probeOrigin}${HEALTH_PROBE_PATH}`, {
      method: 'GET',
      redirect: 'manual',
      headers: { 'X-Gutendocs-Health-Challenge': lock.healthChallenge },
      signal: combinedSignal,
    });
    if (!res?.ok) {
      await res?.body?.cancel?.().catch(() => {});
      return null;
    }
    const health = await res.json();
    const matches = health?.ok === true
      && health.sessionId === lock.sessionId
      && health.challenge === lock.healthChallenge
      && health.mode === 'edit';
    return matches ? { health, probeOrigin } : null;
  } catch {
    return null;
  }
}

function formatLinks(localOrigin, networkOrigin, targetPath, announceNetwork) {
  const localUrl = `${localOrigin}${targetPath}`;
  const networkUrl = announceNetwork && networkOrigin && networkOrigin !== localOrigin
    ? `${networkOrigin}${targetPath}`
    : null;
  return { localUrl, networkUrl };
}

/**
 * Execute `gutendocs edit` or `gutendocs preview` against the single shared local WordPress site.
 */
export async function runInteractiveCommand({
  command = 'edit',
  args = [],
  cwd = process.cwd(),
  stdout = process.stdout,
  startSession = null,
  openUrl = openBrowserNonBlocking,
  fetchImpl = globalThis.fetch,
  interfaces = os.networkInterfaces(),
  waitForSignal = true,
  progress = null,
  signal = undefined,
  onReady = null,
} = {}) {
  const cmd = command === 'preview' ? 'preview' : 'edit';
  if (hasHelpFlag(args)) {
    stdout.write(COMMAND_HELP_TEXT[cmd]);
    return null;
  }

  const parsed = parseInteractiveArgs(args, cmd);
  const { host, port, openBrowser, hasExplicitHost, hasExplicitPort } = parsed;
  const listenerPolicy = resolveListenerPolicy({ host, mode: 'edit', interfaces });

  const { initializeProject, refreshBundledSkill } = await import('./init.js');
  const wasEmpty = isEmptyWorkspaceDir(cwd);
  if (wasEmpty) initializeProject({ cwd, directory: '.' });

  const config = loadConfig(cwd);
  if (!wasEmpty) refreshBundledSkill(config.projectRoot);

  progress?.heading?.({ command: cmd, title: config.title });
  if (signal?.aborted) throw createAbortError(cmd, signal.reason);

  const realRoot = realpathSync(config.projectRoot);
  const targetPath = TARGET_PATHS[cmd];
  const editLockTarget = resolveSafeStatePath(realRoot, EDIT_LOCK_SEGMENTS, true);

  // Reuse an active verified session from edit.lock without booting a second WordPress instance.
  const activeLock = readSessionLock(realRoot, { pruneStale: true });
  if (activeLock) {
    if (activeLock.ready) {
      validateReuseCompatibility(activeLock, { command: cmd, parsed, listenerPolicy });
      const probeHost = resolveProbeHost(activeLock, listenerPolicy);
      const probe = probeHost ? await probeRunningSession({ lock: activeLock, probeHost, fetchImpl, signal }) : null;
      const postLock = probe ? readSessionLock(realRoot) : null;
      if (
        probe
        && postLock?.pid === activeLock.pid
        && postLock?.token === activeLock.token
        && postLock?.sessionId === activeLock.sessionId
        && postLock?.port === activeLock.port
      ) {
        const announceNetwork = hasExplicitHost && listenerPolicy.accessMode === 'private';
        const networkOrigin = announceNetwork && listenerPolicy.networkHost
          ? `http://${formatUrlHost(listenerPolicy.networkHost)}:${activeLock.port}`
          : null;
        const links = formatLinks(probe.probeOrigin, networkOrigin, targetPath, announceNetwork);
        const wpVersion = probe.health.wordpressVersion || activeLock.wordpressVersion || config.wordpress;
        const importedCount = Number.isInteger(probe.health.importedCount) && probe.health.importedCount >= 0
          ? probe.health.importedCount
          : (activeLock.importedCount ?? 0);

        progress?.finish?.();
        onReady?.();
        stdout.write(`Gutendocs ${cmd} ready (reused WordPress ${wpVersion}, ${importedCount} docs)\n`);
        stdout.write(`Local:   ${links.localUrl}\n`);
        if (links.networkUrl) stdout.write(`Network: ${links.networkUrl}\n`);
        if (openBrowser) openUrl(links.localUrl);

        return { config, session: null, reused: true, links, stop: async () => {} };
      }
    }

    throw taggedError(
      cmd,
      `Another local WordPress session (PID ${activeLock.pid}) is active for this project but not ready.`,
      { path: editLockTarget.filePath, hint: 'Wait for the existing session to finish starting or stop it, then retry.' },
    );
  }

  let desiredPort = port;
  if (!hasExplicitPort) {
    const remembered = readRememberedEditAddress(realRoot, listenerPolicy.accessMode);
    if (remembered && await checkPortAvailable(remembered.port, listenerPolicy.listenHost)) {
      desiredPort = remembered.port;
    }
  }

  progress?.start?.('check', 'Loading project and content');
  const blockRegistry = discoverBlocks({ blocks: config.paths.blocks });
  const scanResult = content.scanProjectDocuments(config, content, {
    includeDrafts: true,
    parseOptions: { directives: blockRegistry.directives, fencedCode: blockRegistry.fencedCode },
    collectErrors: false,
  });
  progress?.done?.();

  if (signal?.aborted) throw createAbortError(cmd, signal.reason);

  const launchSession = startSession ?? defaultStartSession;
  const sessionOptions = {
    config, documents: scanResult.documents, blockRegistry, mode: 'edit', host,
    port: desiredPort, progress, signal, retryCommand: `gutendocs ${cmd}`, listenerPolicy, interfaces,
  };
  let session;
  try {
    session = await launchSession(sessionOptions);
  } catch (err) {
    const isAddrInUse = err?.code === 'EADDRINUSE' || /EADDRINUSE|address already in use/i.test(err?.message || '');
    if (!hasExplicitPort && desiredPort > 0 && isAddrInUse) {
      session = await launchSession({ ...sessionOptions, port: 0 });
    } else {
      throw err;
    }
  }

  let links;
  try {
    if (signal?.aborted) throw createAbortError(cmd, signal.reason);

    // Ensure edit.lock carries live session metadata (runner.js writes it natively; fallback covers custom startSession mocks).
    const currentLock = readSessionLock(realRoot);
    if (currentLock && !currentLock.ready && session.sessionId && session.healthChallenge) {
      const { ready: _ready, ...lockFields } = currentLock;
      writeAtomicJson(editLockTarget.filePath, {
        ...lockFields,
        projectRoot: realRoot,
        sessionId: session.sessionId,
        healthChallenge: session.healthChallenge,
        accessMode: listenerPolicy.accessMode,
        listenHost: session.listenHost ?? listenerPolicy.listenHost,
        port: session.playgroundPort,
        localOrigin: session.playgroundOrigin,
        networkOrigin: session.networkOrigin ?? null,
        wordpressVersion: session.wordpressVersion,
        importedCount: session.importedCount,
      });
    }

    writeRememberedEditAddress(realRoot, {
      host: listenerPolicy.listenHost,
      port: session.playgroundPort,
      accessMode: listenerPolicy.accessMode,
    });

    links = formatLinks(
      session.playgroundOrigin,
      session.networkOrigin,
      targetPath,
      hasExplicitHost && listenerPolicy.accessMode === 'private',
    );
  } catch (postLaunchErr) {
    await session.stop().catch(() => {});
    throw postLaunchErr;
  }

  progress?.finish?.();
  onReady?.();

  stdout.write(`Gutendocs ${cmd} ready (WordPress ${session.wordpressVersion}, ${session.importedCount} docs)\n`);
  stdout.write(`Local:   ${links.localUrl}\n`);
  if (links.networkUrl) stdout.write(`Network: ${links.networkUrl}\n`);
  if (openBrowser) openUrl(links.localUrl);

  const stop = () => session.stop();
  if (!waitForSignal) {
    return { config, session, reused: false, links, stop };
  }

  await new Promise((resolve) => {
    let stopping = false;
    const onSignal = async () => {
      if (stopping) return;
      stopping = true;
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      await stop();
      resolve();
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    session.exitPromise?.then(onSignal);
  });

  return { config, session, reused: false, links, stop };
}

export const runEditCommand = (options = {}) => runInteractiveCommand({ ...options, command: 'edit' });
export const runPreviewCommand = (options = {}) => runInteractiveCommand({ ...options, command: 'preview' });
