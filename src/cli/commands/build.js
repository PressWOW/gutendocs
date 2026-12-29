import { loadConfig, resolveBuildOutputConfig } from '../../config/index.js';
import { COMMAND_HELP_TEXT, hasHelpFlag } from '../help.js';

const BUILD_USAGE = 'Usage: gutendocs build [--output <folder>] [--include-drafts] [-q|--quiet]';

function createAbortError(cause) {
  const err = new Error('Build aborted.', cause ? { cause } : undefined);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  err.stage = 'build';
  return err;
}

function cliError(message, hint = BUILD_USAGE) {
  return Object.assign(new Error(message), { stage: 'cli', hint });
}

export function parseBuildArgs(args) {
  let output = undefined;
  let hasOutput = false;
  let includeDrafts = false;
  let quiet = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--include-drafts') {
      includeDrafts = true;
    } else if (arg === '-q' || arg === '--quiet') {
      quiet = true;
    } else if (arg === '--output' || arg.startsWith('--output=')) {
      if (hasOutput) {
        throw cliError('Repeated --output option for "build".', 'Pass --output only once per build.');
      }
      const isSeparate = arg === '--output';
      const value = isSeparate ? args[++i] : arg.slice('--output='.length);
      if (value === undefined || (isSeparate && value.startsWith('-'))) {
        throw cliError('Missing value for --output.');
      }
      if (!value.trim()) {
        throw cliError('Empty value for --output.');
      }
      output = value;
      hasOutput = true;
    } else {
      throw cliError(`Unknown option for "build": ${arg}`);
    }
  }
  return { output, includeDrafts, quiet };
}

export async function runBuildCommand({
  args = [],
  cwd = process.cwd(),
  stdout = process.stdout,
  stderr = process.stderr,
  buildHandler = null,
  progress = null,
  signal = undefined,
}) {
  if (hasHelpFlag(args)) {
    stdout.write(COMMAND_HELP_TEXT.build);
    return null;
  }
  const { output, includeDrafts } = parseBuildArgs(args);
  const loadedConfig = loadConfig(cwd);
  const config = output !== undefined ? resolveBuildOutputConfig(loadedConfig, output) : loadedConfig;
  progress?.heading?.({ command: 'build', title: config.siteTitle, includeDrafts });
  if (signal?.aborted) throw createAbortError(signal.reason);

  const handler = buildHandler ?? (await import('../../build/index.js')).runBuild;
  if (signal?.aborted) throw createAbortError(signal.reason);

  const result = await handler({ config, includeDrafts, stdout, stderr, progress, signal });
  progress?.done?.();
  return result;
}
