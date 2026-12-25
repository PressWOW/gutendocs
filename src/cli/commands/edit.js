import { loadConfig } from '../../config/index.js';
import { openBrowserNonBlocking } from '../browser.js';
import { COMMAND_HELP_TEXT, hasHelpFlag } from '../help.js';

function createAbortError(cause) {
  const err = new Error('Editor startup aborted.', cause ? { cause } : undefined);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  err.stage = 'edit';
  return err;
}

export function parseEditArgs(args) {
  let host = '0.0.0.0';
  let port = 0;
  let openBrowser = true;
  let quiet = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--no-open') {
      openBrowser = false;
    } else if (arg === '-q' || arg === '--quiet') {
      quiet = true;
    } else if (arg === '--host') {
      const next = args[i + 1];
      if (!next || next.startsWith('-')) {
        const err = new Error('Missing value for --host.');
        err.stage = 'cli';
        err.hint = 'Usage: gutendocs edit [--host HOST] [--port N] [--no-open] [-q|--quiet]';
        throw err;
      }
      host = next;
      i += 1;
    } else if (arg.startsWith('--host=')) {
      host = arg.slice('--host='.length);
      if (!host) {
        const err = new Error('Empty value for --host.');
        err.stage = 'cli';
        throw err;
      }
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
    } else {
      const err = new Error(`Unknown option for "edit": ${arg}`);
      err.stage = 'cli';
      err.hint = 'Usage: gutendocs edit [--host HOST] [--port N] [--no-open] [-q|--quiet]';
      throw err;
    }
  }

  return { host, port, openBrowser, quiet };
}

/**
 * Execute `gutendocs edit [--host HOST] [--port N] [--no-open] [-q|--quiet]`.
 */
export async function runEditCommand({
  args = [],
  cwd = process.cwd(),
  stdout = process.stdout,
  startSession = null,
  startGateway = null,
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
  const { host, port, openBrowser } = parseEditArgs(args);
  const config = loadConfig(cwd);

  progress?.heading?.({
    command: 'edit',
    title: config.title,
  });

  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }

  progress?.start?.('check', 'Checking project and content');

  let resolveStartSession = startSession;
  let resolveStartGateway = startGateway;
  if (!resolveStartSession || !resolveStartGateway) {
    const playgroundMod = await import('../../playground/index.js');
    resolveStartSession = resolveStartSession ?? playgroundMod.startPlaygroundSession;
    resolveStartGateway = resolveStartGateway ?? playgroundMod.startEditGateway;
  }

  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }

  const session = await resolveStartSession({
    config,
    mode: 'edit',
    includeDrafts: true,
    progress,
    signal,
    retryCommand: 'gutendocs edit',
  });

  if (signal?.aborted) {
    await session.stop().catch(() => {});
    throw createAbortError(signal.reason);
  }

  // No-op if runner already completed check/resolve/wordpress; closes check for injected mocks.
  progress?.done?.();
  progress?.start?.('gateway', 'Starting editor gateway');

  let gateway = null;
  let writerPreview = null;
  let links = null;
  try {
    if (session.store) {
      const { createWriterPreview } = await import('../../playground/writer-preview.js');
      writerPreview = createWriterPreview({ config, session });
    }
    gateway = await resolveStartGateway({
      session,
      writerPreview,
      host,
      port,
      ...(session.assetRoots ? { assetRoots: session.assetRoots } : {}),
    });
    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }
    links = gateway.issueLaunchLinks();
  } catch (err) {
    await stop().catch(() => {});
    throw err;
  }

  progress?.done?.();
  progress?.finish?.();

  // Hand off startup signal listeners before printing ready output and registering ready-state stop handler
  onReady?.();

  stdout.write(
    `Gutendocs edit ready (WordPress ${session.wordpressVersion}, ${session.importedCount} docs)\n`,
  );
  stdout.write(`Local:   ${links.localUrl}\n`);
  if (links.networkUrl) {
    stdout.write(`Network: ${links.networkUrl}\n`);
  }

  if (openBrowser) {
    openUrl(links.browserUrl);
  }

  async function stop() {
    try {
      await Promise.allSettled([gateway?.stop(), writerPreview?.stop()]);
    } finally {
      await session.stop();
    }
  }

  if (!waitForSignal) {
    return { config, session, gateway, writerPreview, links, stop };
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

  return { config, session, gateway, writerPreview, links, stop };
}
