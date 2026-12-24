import { loadConfig } from '../../config/index.js';
import { COMMAND_HELP_TEXT, hasHelpFlag } from '../help.js';

function createAbortError(cause) {
  const err = new Error('Build aborted.', cause ? { cause } : undefined);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  err.stage = 'build';
  return err;
}

export function parseBuildArgs(args) {
  let includeDrafts = false;
  let quiet = false;
  for (const arg of args) {
    if (arg === '--include-drafts') {
      includeDrafts = true;
    } else if (arg === '-q' || arg === '--quiet') {
      quiet = true;
    } else {
      const err = new Error(`Unknown option for "build": ${arg}`);
      err.stage = 'cli';
      err.hint = 'Usage: gutendocs build [--include-drafts] [-q|--quiet]';
      throw err;
    }
  }
  return { includeDrafts, quiet };
}

/**
 * Execute `gutendocs build [--include-drafts] [-q|--quiet]`.
 * Resolves and validates `gutendocs.json` (including optional `paths`) before lazily importing
 * the static build pipeline.
 */
export async function runBuildCommand({
  args = [],
  cwd = process.cwd(),
  stdout = process.stdout,
  stderr = process.stderr,
  buildHandler = null,
  progress = null,
  signal = undefined,
  config: preloadedConfig = null,
  emitHeading = true,
  retryCommand = 'gutendocs build',
}) {
  if (hasHelpFlag(args)) {
    stdout.write(COMMAND_HELP_TEXT.build);
    return null;
  }
  const { includeDrafts } = parseBuildArgs(args);
  const config = preloadedConfig ?? loadConfig(cwd);

  if (emitHeading) {
    progress?.heading?.({
      command: 'build',
      title: config.title,
      includeDrafts,
    });
  }

  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }

  progress?.start?.('check', 'Checking project and content');

  const handler = buildHandler ?? (await import('../../build/index.js')).runBuild;

  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }

  const result = await handler({
    config,
    includeDrafts,
    stdout,
    stderr,
    progress,
    signal,
    retryCommand,
  });

  progress?.done?.();
  return result;
}
