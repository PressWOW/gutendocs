import { COMMAND_HELP_TEXT, hasHelpFlag } from '../help.js';

/**
 * Parse CLI arguments for `gutendocs check`.
 *
 * @param {string[]} args
 * @returns {{}}
 */
export function parseCheckArgs(args = []) {
  for (const arg of args) {
    const err = new Error(`Unknown option or argument for "check": ${arg}`);
    err.stage = 'cli';
    err.hint = 'Usage: gutendocs check';
    throw err;
  }
  return {};
}

/**
 * Execute `gutendocs check` with zero WordPress startup, zero disk writes,
 * and zero external network requests.
 *
 * Prints sorted diagnostics to `stderr` and a concise summary line to `stdout`.
 * Returns exit code `0` on pass/warnings-only and `1` when any error is present.
 *
 * @param {{
 *   args?: string[],
 *   cwd?: string,
 *   stdout?: { write: Function },
 *   stderr?: { write: Function },
 *   config?: any,
 *   loadConfig?: Function,
 *   contentAdapter?: any,
 *   graphApi?: any,
 *   metadataApi?: any,
 *   configModule?: any,
 *   discoverBlocksFn?: Function,
 *   roundTripVerifier?: Function,
 * }} [options]
 * @returns {Promise<number>}
 */
export async function runCheckCommand({
  args = [],
  cwd = process.cwd(),
  stdout = process.stdout,
  stderr = process.stderr,
  config = null,
  loadConfig,
  contentAdapter,
  graphApi,
  metadataApi,
  configModule,
  discoverBlocksFn,
  roundTripVerifier,
} = {}) {
  if (hasHelpFlag(args)) {
    stdout.write(COMMAND_HELP_TEXT.check);
    return 0;
  }

  parseCheckArgs(args);

  const {
    formatCheckSummary,
    formatDiagnosticLine,
    runProjectCheck,
  } = await import('../../content/check.js');

  const deps = {};
  if (loadConfig !== undefined) deps.loadConfig = loadConfig;
  if (contentAdapter !== undefined) deps.contentAdapter = contentAdapter;
  if (graphApi !== undefined) deps.graphApi = graphApi;
  if (metadataApi !== undefined) deps.metadataApi = metadataApi;
  if (configModule !== undefined) deps.configModule = configModule;
  if (discoverBlocksFn !== undefined) deps.discoverBlocksFn = discoverBlocksFn;
  if (roundTripVerifier !== undefined) deps.roundTripVerifier = roundTripVerifier;

  const result = await runProjectCheck({ cwd, config, deps });

  for (const diagnostic of result.diagnostics) {
    stderr.write(`${formatDiagnosticLine(diagnostic)}\n`);
  }
  stdout.write(`${formatCheckSummary(result.documentCount, result.diagnostics)}\n`);

  return result.exitCode;
}
