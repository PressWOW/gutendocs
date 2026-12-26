#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMAND_HELP_TEXT, hasHelpFlag, ROOT_HELP_TEXT } from './help.js';
import { createProgress, sanitizeCliText } from './progress.js';
import { resolveCliVersion } from './version.js';

const MODULE_PATH = fileURLToPath(import.meta.url);

function flatten(value) {
  return String(value).replace(/[\r\n]+/g, ' ').trim();
}

function resolveRealPathSafe(filePath) {
  try {
    return realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

export function formatCliError(err, options = {}) {
  const stage = flatten(err?.stage || 'error') || 'error';
  const contextParts = ['target', 'key', 'path']
    .filter((key) => err?.[key])
    .map((key) => `${key}=${flatten(err[key])}`);
  const contextSuffix = contextParts.length > 0 ? ` (${contextParts.join(', ')})` : '';
  const lines = [`Error [${stage}]${contextSuffix}: ${err?.message || String(err)}`];
  if (err?.hint) lines.push(`Fix: ${err.hint}`);
  return `${sanitizeCliText(lines.join('\n'), options)}\n`;
}

function attachStartupSignals(signalTarget, { progress, controller }) {
  let interrupted = null;
  let detached = false;

  const onInt = () => handle('SIGINT');
  const onTerm = () => handle('SIGTERM');

  function detach() {
    if (detached) return;
    detached = true;
    signalTarget?.off?.('SIGINT', onInt);
    signalTarget?.off?.('SIGTERM', onTerm);
  }

  function handle(signalName) {
    if (interrupted) return;
    interrupted = signalName;
    detach();
    progress.cancel();
    controller.abort(new Error(`Interrupted by ${signalName}`));
  }

  signalTarget?.on?.('SIGINT', onInt);
  signalTarget?.on?.('SIGTERM', onTerm);
  return { detach, getInterruptedSignal: () => interrupted };
}

export async function runCli(
  argv = process.argv.slice(2),
  {
    cwd = process.cwd(),
    stdout = process.stdout,
    stderr = process.stderr,
    env = process.env,
    signalTarget = process,
    buildHandler = null,
    deployHandler = null,
    editDeps = {},
    checkDeps = {},
    previewDeps = {},
  } = {},
) {
  const [command, ...rest] = argv;
  if (!command || command === '-h' || command === '--help' || command === 'help') {
    stdout.write(ROOT_HELP_TEXT);
    return 0;
  }
  if (command === '-v' || command === '--version') {
    stdout.write(`${resolveCliVersion({ env })}\n`);
    return 0;
  }
  if (Object.hasOwn(COMMAND_HELP_TEXT, command) && hasHelpFlag(rest)) {
    stdout.write(COMMAND_HELP_TEXT[command]);
    return 0;
  }

  let activeProgress = null;
  let signalBinding = null;

  async function runTracked(quiet, fn) {
    activeProgress = createProgress({ stream: stderr, env, quiet: Boolean(quiet), projectRoot: cwd });
    const controller = new AbortController();
    signalBinding = attachStartupSignals(signalTarget, { progress: activeProgress, controller });
    await fn({
      progress: activeProgress,
      signal: controller.signal,
      detachSignals: () => signalBinding?.detach(),
    });
    const interruptedSignal = signalBinding.getInterruptedSignal();
    if (interruptedSignal) return interruptedSignal === 'SIGINT' ? 130 : 143;
    activeProgress.finish();
    return 0;
  }

  try {
    switch (command) {
      case 'init': {
        const { runInitCommand } = await import('./commands/init.js');
        await runInitCommand({ args: rest, cwd, stdout });
        return 0;
      }
      case 'check': {
        const { runCheckCommand } = await import('./commands/check.js');
        return await runCheckCommand({ args: rest, cwd, stdout, stderr, ...checkDeps });
      }
      case 'preview': {
        const { parsePreviewArgs, runPreviewCommand } = await import('./commands/preview.js');
        return await runTracked(parsePreviewArgs(rest).quiet, ({ progress, signal, detachSignals }) =>
          runPreviewCommand({
            args: rest, cwd, stdout, stderr, progress, signal, onReady: detachSignals, ...previewDeps,
          }),
        );
      }
      case 'build': {
        const { parseBuildArgs, runBuildCommand } = await import('./commands/build.js');
        return await runTracked(parseBuildArgs(rest).quiet, ({ progress, signal }) =>
          runBuildCommand({ args: rest, cwd, stdout, stderr, buildHandler, progress, signal }),
        );
      }
      case 'edit': {
        const { parseEditArgs, runEditCommand } = await import('./commands/edit.js');
        return await runTracked(parseEditArgs(rest).quiet, ({ progress, signal, detachSignals }) =>
          runEditCommand({
            args: rest, cwd, stdout, ...editDeps, progress, signal, onReady: detachSignals,
          }),
        );
      }
      case 'deploy': {
        const { parseDeployArgs, runDeployCommand } = await import('./commands/deploy.js');
        return await runTracked(parseDeployArgs(rest).quiet, ({ progress, signal }) =>
          runDeployCommand({ args: rest, cwd, stdout, stderr, deployHandler, progress, signal }),
        );
      }
      case 'update-wordpress': {
        const { parseUpdateWordPressArgs, runUpdateWordPressCommand } = await import('./commands/update-wordpress.js');
        return await runTracked(parseUpdateWordPressArgs(rest).quiet, ({ progress, signal }) =>
          runUpdateWordPressCommand({ args: rest, cwd, stdout, progress, signal }),
        );
      }
      default:
        throw Object.assign(new Error(`Unknown command "${command}".`), {
          stage: 'cli',
          hint: 'Run "gutendocs --help" to see available commands (init, edit, check, build, preview, deploy, update-wordpress).',
        });
    }
  } catch (err) {
    const interruptedSignal = signalBinding?.getInterruptedSignal();
    if (interruptedSignal) return interruptedSignal === 'SIGINT' ? 130 : 143;
    const formatted = formatCliError(err, { env, projectRoot: cwd });
    if (activeProgress) activeProgress.fail(formatted);
    else stderr.write(formatted);
    return 1;
  } finally {
    signalBinding?.detach();
  }
}

if (Boolean(process.argv[1]) && resolveRealPathSafe(process.argv[1]) === resolveRealPathSafe(MODULE_PATH)) {
  const exitCode = await runCli(process.argv.slice(2));
  if (exitCode !== 0) process.exitCode = exitCode;
}
