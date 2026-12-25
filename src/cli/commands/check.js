import { COMMAND_HELP_TEXT, hasHelpFlag } from '../help.js';

export function parseCheckArgs(args = []) {
  for (const arg of args) {
    const err = new Error(`Unknown option or argument for "check": ${arg}`);
    err.stage = 'cli';
    err.hint = 'Usage: gutendocs check';
    throw err;
  }
  return {};
}

export async function runCheckCommand({
  args = [],
  cwd = process.cwd(),
  stdout = process.stdout,
  stderr = process.stderr,
  config = null,
  loadConfig,
  discoverBlocksFn,
  roundTripVerifier,
} = {}) {
  if (hasHelpFlag(args)) {
    stdout.write(COMMAND_HELP_TEXT.check);
    return 0;
  }
  parseCheckArgs(args);

  const { formatCheckSummary, formatDiagnosticLine, runProjectCheck } = await import('../../content/check.js');
  const deps = {};
  if (loadConfig !== undefined) deps.loadConfig = loadConfig;
  if (discoverBlocksFn !== undefined) deps.discoverBlocksFn = discoverBlocksFn;
  if (roundTripVerifier !== undefined) deps.roundTripVerifier = roundTripVerifier;

  const result = await runProjectCheck({ cwd, config, deps });
  for (const diagnostic of result.diagnostics) stderr.write(`${formatDiagnosticLine(diagnostic)}\n`);
  stdout.write(`${formatCheckSummary(result.documentCount, result.diagnostics)}\n`);
  return result.exitCode;
}
