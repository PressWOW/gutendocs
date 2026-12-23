import { spawn } from 'node:child_process';
import { loadConfig } from '../../config/index.js';
import {
  startEditGateway,
  startPlaygroundSession,
} from '../../playground/index.js';

function openBrowserNonBlocking(url) {
  let cmd;
  let args;
  if (process.platform === 'darwin') {
    cmd = 'open';
    args = [url];
  } else if (process.platform === 'win32') {
    cmd = 'cmd';
    args = ['/c', 'start', '', url];
  } else {
    cmd = 'xdg-open';
    args = [url];
  }
  try {
    const child = spawn(cmd, args, {
      stdio: 'ignore',
      detached: true,
      shell: false,
    });
    child.on('error', () => {
      // Ignore if browser opener is unavailable (e.g. headless server)
    });
    child.unref();
  } catch {
    // Ignore browser launch errors
  }
}

export function parseEditArgs(args) {
  let host = '0.0.0.0';
  let port = 0;
  let openBrowser = true;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--no-open') {
      openBrowser = false;
    } else if (arg === '--host') {
      const next = args[i + 1];
      if (!next || next.startsWith('-')) {
        const err = new Error('Missing value for --host.');
        err.stage = 'cli';
        err.hint = 'Usage: gutendocs edit [--host HOST] [--port N] [--no-open]';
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
      err.hint = 'Usage: gutendocs edit [--host HOST] [--port N] [--no-open]';
      throw err;
    }
  }

  return { host, port, openBrowser };
}

/**
 * Execute `gutendocs edit [--host HOST] [--port N] [--no-open]`.
 */
export async function runEditCommand({
  args = [],
  cwd = process.cwd(),
  stdout = process.stdout,
  startSession = startPlaygroundSession,
  startGateway = startEditGateway,
  openUrl = openBrowserNonBlocking,
  waitForSignal = true,
}) {
  const { host, port, openBrowser } = parseEditArgs(args);
  const config = loadConfig(cwd);

  const session = await startSession({
    config,
    mode: 'edit',
    includeDrafts: true,
  });

  let gateway = null;
  try {
    gateway = await startGateway({
      session,
      host,
      port,
    });
  } catch (err) {
    await session.stop();
    throw err;
  }

  const links = gateway.issueLaunchLinks();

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
    await gateway.stop();
    await session.stop();
  }

  if (!waitForSignal) {
    return { config, session, gateway, links, stop };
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

  return { config, session, gateway, links, stop };
}
