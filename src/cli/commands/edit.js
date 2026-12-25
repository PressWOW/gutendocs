import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { discoverBlocks } from '../../blocks/index.js';
import { loadConfig } from '../../config/index.js';
import * as content from '../../content/index.js';
import { checkPortAvailable, resolveListenerPolicy, startPlaygroundSession as defaultStartSession } from '../../playground/runner.js';
import { openBrowserNonBlocking } from '../browser.js';
import { COMMAND_HELP_TEXT, hasHelpFlag } from '../help.js';

const EDIT_ADDRESS_FILE = 'edit-address.json';
const PAGES_PATH = '/wp-admin/edit.php?post_type=page';

function createAbortError(cause) {
  const err = new Error('Editor startup aborted.', cause ? { cause } : undefined);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  err.stage = 'edit';
  return err;
}

function parseEditArgsDetailed(args) {
  let host = '127.0.0.1';
  let port = 0;
  let openBrowser = true;
  let quiet = false;
  let hasExplicitHost = false;
  let hasExplicitPort = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--no-open') {
      openBrowser = false;
    } else if (arg === '-q' || arg === '--quiet') {
      quiet = true;
    } else if (arg === '--host' || arg.startsWith('--host=')) {
      const value = arg === '--host' ? args[++i] : arg.slice('--host='.length);
      if (!value || (arg === '--host' && value.startsWith('-'))) {
        const err = new Error('Missing value for --host.');
        err.stage = 'cli';
        err.hint = 'Usage: gutendocs edit [--host HOST] [--port N] [--no-open] [-q|--quiet]';
        throw err;
      }
      host = value;
      hasExplicitHost = true;
    } else if (arg === '--port' || arg.startsWith('--port=')) {
      const rawPort = arg === '--port' ? args[++i] : arg.slice('--port='.length);
      if (!rawPort || !/^\d+$/.test(rawPort)) {
        const err = new Error(`Invalid --port value "${rawPort ?? ''}".`);
        err.stage = 'cli';
        err.hint = 'Pass a port number between 1 and 65535 (or omit --port for an available port).';
        throw err;
      }
      port = Number(rawPort);
      if (port < 1 || port > 65535) {
        const err = new Error(`Port ${port} is out of valid range (1-65535).`);
        err.stage = 'cli';
        throw err;
      }
      hasExplicitPort = true;
    } else {
      const err = new Error(`Unknown option for "edit": ${arg}`);
      err.stage = 'cli';
      err.hint = 'Usage: gutendocs edit [--host HOST] [--port N] [--no-open] [-q|--quiet]';
      throw err;
    }
  }

  return { host, port, openBrowser, quiet, hasExplicitHost, hasExplicitPort };
}

export function parseEditArgs(args) {
  const { host, port, openBrowser, quiet } = parseEditArgsDetailed(args);
  return { host, port, openBrowser, quiet };
}

function isEmptyWorkspaceDir(dir) {
  if (!existsSync(dir)) return false;
  try {
    const entries = readdirSync(dir);
    return entries.every((name) => name === '.git');
  } catch {
    return false;
  }
}

function safeStateFilePath(projectRoot) {
  try {
    const realRoot = realpathSync(projectRoot);
    const stateDir = path.join(realRoot, '.gutendocs');
    const dirStat = lstatSync(stateDir, { throwIfNoEntry: false });
    if (dirStat && (dirStat.isSymbolicLink() || !dirStat.isDirectory())) return null;
    const filePath = path.join(stateDir, EDIT_ADDRESS_FILE);
    const fileStat = lstatSync(filePath, { throwIfNoEntry: false });
    if (fileStat && (fileStat.isSymbolicLink() || !fileStat.isFile())) return null;
    return { stateDir, filePath };
  } catch {
    return null;
  }
}

export function readRememberedEditAddress(projectRoot, expectedAccessMode) {
  const target = safeStateFilePath(projectRoot);
  if (!target || !existsSync(target.filePath)) return null;
  try {
    const data = JSON.parse(readFileSync(target.filePath, 'utf8'));
    if (!data || data.accessMode !== expectedAccessMode) return null;
    if (!Number.isInteger(data.port) || data.port < 1 || data.port > 65535) return null;
    if (typeof data.host !== 'string' || !data.host.trim()) return null;
    return { host: data.host.trim(), port: data.port, accessMode: data.accessMode };
  } catch {
    return null;
  }
}

export function writeRememberedEditAddress(projectRoot, { host, port, accessMode }) {
  const target = safeStateFilePath(projectRoot);
  if (!target) return;
  try {
    mkdirSync(target.stateDir, { recursive: true, mode: 0o700 });
    const tmp = `${target.filePath}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, JSON.stringify({ host, port, accessMode }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, target.filePath);
  } catch {
    // Non-fatal: failing to persist remembered port never blocks editing
  }
}

/**
 * Execute `gutendocs edit [--host HOST] [--port N] [--no-open] [-q|--quiet]`.
 */
export async function runEditCommand({
  args = [],
  cwd = process.cwd(),
  stdout = process.stdout,
  startSession = null,
  openUrl = openBrowserNonBlocking,
  waitForSignal = true,
  progress = null,
  signal = undefined,
  onReady = null,
}) {
  if (hasHelpFlag(args)) {
    stdout.write(COMMAND_HELP_TEXT.edit);
    return null;
  }

  const parsed = parseEditArgsDetailed(args);
  const { host, port, openBrowser, hasExplicitPort } = parsed;

  // Workflow 1 & 11: auto-initialize empty folder via shared init scaffold, or refresh unchanged skill on existing project
  const { initializeProject, refreshBundledSkill } = await import('./init.js');
  const wasEmpty = isEmptyWorkspaceDir(cwd);
  if (wasEmpty) {
    initializeProject({ cwd, directory: '.' });
  }

  const config = loadConfig(cwd);
  if (!wasEmpty) {
    refreshBundledSkill(config.projectRoot);
  }

  progress?.heading?.({ command: 'edit', title: config.title });
  if (signal?.aborted) throw createAbortError(signal.reason);

  // Workflow 4: resolve remembered local address within the current access mode (never widening access)
  const accessMode = ['127.0.0.1', 'localhost', '::1'].includes(host.toLowerCase()) ? 'loopback' : 'private';
  let desiredPort = port;
  if (!hasExplicitPort) {
    const remembered = readRememberedEditAddress(config.projectRoot, accessMode);
    if (remembered) {
      let listenHost = '127.0.0.1';
      try {
        listenHost = resolveListenerPolicy({ host, mode: 'edit' }).listenHost;
      } catch {
        // Let startSession surface the security error cleanly
      }
      if (await checkPortAvailable(remembered.port, listenHost)) {
        desiredPort = remembered.port;
      }
    }
  }

  progress?.start?.('check', 'Loading project and content');
  const blockRegistry = discoverBlocks({ blocks: config.paths.blocks });
  const parseOptions = {
    directives: blockRegistry.directives,
    fencedCode: blockRegistry.fencedCode,
  };
  const scanResult = content.scanProjectDocuments(config, content, {
    includeDrafts: true,
    parseOptions,
    collectErrors: false,
  });
  progress?.done?.();

  if (signal?.aborted) throw createAbortError(signal.reason);

  const launchSession = startSession ?? defaultStartSession;
  let session;
  try {
    session = await launchSession({
      config,
      documents: scanResult.documents,
      blockRegistry,
      mode: 'edit',
      host,
      port: desiredPort,
      progress,
      signal,
      retryCommand: 'gutendocs edit',
    });
  } catch (err) {
    // If a remembered port raced and became busy, retry once on an ephemeral free port
    if (!hasExplicitPort && desiredPort > 0 && (err?.code === 'EADDRINUSE' || /EADDRINUSE|address already in use/i.test(err?.message || ''))) {
      session = await launchSession({
        config,
        documents: scanResult.documents,
        blockRegistry,
        mode: 'edit',
        host,
        port: 0,
        progress,
        signal,
        retryCommand: 'gutendocs edit',
      });
    } else {
      throw err;
    }
  }

  if (signal?.aborted) {
    await session.stop().catch(() => {});
    throw createAbortError(signal.reason);
  }

  writeRememberedEditAddress(config.projectRoot, {
    host,
    port: session.playgroundPort,
    accessMode,
  });

  const links = {
    localUrl: `${session.playgroundOrigin}${PAGES_PATH}`,
    networkUrl: session.networkOrigin ? `${session.networkOrigin}${PAGES_PATH}` : null,
  };

  progress?.finish?.();
  onReady?.();

  stdout.write(
    `Gutendocs edit ready (WordPress ${session.wordpressVersion}, ${session.importedCount} docs)\n`,
  );
  stdout.write(`Local:   ${links.localUrl}\n`);
  if (links.networkUrl) {
    stdout.write(`Network: ${links.networkUrl}\n`);
  }

  if (openBrowser) {
    openUrl(links.localUrl);
  }

  async function stop() {
    await session.stop();
  }

  if (!waitForSignal) {
    return { config, session, links, stop };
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

  return { config, session, links, stop };
}
