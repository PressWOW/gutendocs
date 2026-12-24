#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMAND_HELP_TEXT, hasHelpFlag, ROOT_HELP_TEXT } from './help.js';
import { createProgress, sanitizeCliText } from './progress.js';

const MODULE_PATH = fileURLToPath(import.meta.url);
const PACKAGE_JSON_PATH = path.resolve(path.dirname(MODULE_PATH), '..', '..', 'package.json');

function readVersion() {
  try {
    const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, 'utf8'));
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Format an error cleanly with stage, path/target, message, and corrective hint,
 * always redacting tokens, session credentials, and private paths.
 *
 * @param {any} err
 * @param {{ env?: Record<string, string | undefined>, projectRoot?: string }} [options]
 * @returns {string}
 */
function flattenHeaderField(value) {
  return String(value).replace(/[\r\n]+/g, ' ').trim();
}

export function formatCliError(err, options = {}) {
  const stage = flattenHeaderField(err?.stage || 'error') || 'error';
  const contextParts = [];
  if (err?.target) contextParts.push(`target=${flattenHeaderField(err.target)}`);
  if (err?.key) contextParts.push(`key=${flattenHeaderField(err.key)}`);
  if (err?.path) contextParts.push(`path=${flattenHeaderField(err.path)}`);
  const context = contextParts.length > 0 ? ` (${contextParts.join(', ')})` : '';
  const message = err?.message || String(err);
  const lines = [`Error [${stage}]${context}: ${message}`];
  if (err?.hint) {
    lines.push(`Fix: ${err.hint}`);
  }
  return `${sanitizeCliText(lines.join('\n'), options)}\n`;
}

function attachStartupSignals(signalTarget, { progress, controller }) {
  /** @type {'SIGINT' | 'SIGTERM' | null} */
  let interruptedSignal = null;
  let detached = false;

  const onSigInt = () => handleSignal('SIGINT');
  const onSigTerm = () => handleSignal('SIGTERM');

  function detach() {
    if (detached) return;
    detached = true;
    signalTarget?.off?.('SIGINT', onSigInt);
    signalTarget?.off?.('SIGTERM', onSigTerm);
  }

  function handleSignal(sig) {
    if (interruptedSignal) return;
    interruptedSignal = sig;
    detach();
    progress.cancel();
    controller.abort(new Error(`Interrupted by ${sig}`));
  }

  signalTarget?.on?.('SIGINT', onSigInt);
  signalTarget?.on?.('SIGTERM', onSigTerm);

  return {
    detach,
    getInterruptedSignal: () => interruptedSignal,
  };
}

/**
 * Run the Gutendocs CLI programmatically or from process.argv.
 *
 * @param {string[]} argv Arguments after `gutendocs`
 * @param {{
 *   cwd?: string,
 *   stdout?: { write: Function },
 *   stderr?: { write: Function },
 *   env?: Record<string, string | undefined>,
 *   signalTarget?: { on?: Function, off?: Function } | null,
 *   buildHandler?: Function|null,
 *   deployHandler?: Function|null,
 *   editDeps?: object,
 *   checkDeps?: object,
 *   previewDeps?: object,
 * }} [deps]
 * @returns {Promise<number>} exit code (0 on success, 1 on error, 130/143 on SIGINT/SIGTERM)
 */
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
    stdout.write(`${readVersion()}\n`);
    return 0;
  }

  if (Object.prototype.hasOwnProperty.call(COMMAND_HELP_TEXT, command) && hasHelpFlag(rest)) {
    stdout.write(COMMAND_HELP_TEXT[command]);
    return 0;
  }

  let activeProgress = null;
  let signalBinding = null;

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
        const { runPreviewCommand } = await import('./commands/preview.js');
        await runPreviewCommand({ args: rest, cwd, stdout, stderr, ...previewDeps });
        return 0;
      }
      case 'build': {
        const { parseBuildArgs, runBuildCommand } = await import('./commands/build.js');
        const parsed = parseBuildArgs(rest);
        activeProgress = createProgress({
          stream: stderr,
          env,
          quiet: parsed.quiet,
          projectRoot: cwd,
        });
        const controller = new AbortController();
        signalBinding = attachStartupSignals(signalTarget, {
          progress: activeProgress,
          controller,
        });
        await runBuildCommand({
          args: rest,
          cwd,
          stdout,
          stderr,
          buildHandler,
          progress: activeProgress,
          signal: controller.signal,
        });
        const sig = signalBinding.getInterruptedSignal();
        if (sig) {
          return sig === 'SIGINT' ? 130 : 143;
        }
        activeProgress.finish();
        return 0;
      }
      case 'edit': {
        const { parseEditArgs, runEditCommand } = await import('./commands/edit.js');
        const parsed = parseEditArgs(rest);
        activeProgress = createProgress({
          stream: stderr,
          env,
          quiet: parsed.quiet,
          projectRoot: cwd,
        });
        const controller = new AbortController();
        signalBinding = attachStartupSignals(signalTarget, {
          progress: activeProgress,
          controller,
        });
        await runEditCommand({
          args: rest,
          cwd,
          stdout,
          ...editDeps,
          progress: activeProgress,
          signal: controller.signal,
          onReady: () => signalBinding?.detach(),
        });
        const sig = signalBinding.getInterruptedSignal();
        if (sig) {
          return sig === 'SIGINT' ? 130 : 143;
        }
        activeProgress.finish();
        return 0;
      }
      case 'deploy': {
        const { parseDeployArgs, runDeployCommand } = await import('./commands/deploy.js');
        const parsed = parseDeployArgs(rest);
        activeProgress = createProgress({
          stream: stderr,
          env,
          quiet: parsed.quiet,
          projectRoot: cwd,
        });
        const controller = new AbortController();
        signalBinding = attachStartupSignals(signalTarget, {
          progress: activeProgress,
          controller,
        });
        await runDeployCommand({
          args: rest,
          cwd,
          stdout,
          stderr,
          deployHandler,
          progress: activeProgress,
          signal: controller.signal,
        });
        const sig = signalBinding.getInterruptedSignal();
        if (sig) {
          return sig === 'SIGINT' ? 130 : 143;
        }
        activeProgress.finish();
        return 0;
      }
      default: {
        const err = new Error(`Unknown command "${command}".`);
        err.stage = 'cli';
        err.hint = 'Run "gutendocs --help" to see available commands (init, edit, check, build, preview, deploy).';
        throw err;
      }
    }
  } catch (err) {
    const sig = signalBinding?.getInterruptedSignal();
    if (sig) {
      return sig === 'SIGINT' ? 130 : 143;
    }
    const formatted = formatCliError(err, { env, projectRoot: cwd });
    if (activeProgress) {
      activeProgress.fail(formatted);
    } else {
      stderr.write(formatted);
    }
    return 1;
  } finally {
    signalBinding?.detach();
  }
}

// Execute when run directly as a CLI binary (resolving symlinks so npm/npx bin links work cleanly)
function resolveRealPathSafe(filePath) {
  try {
    return realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  resolveRealPathSafe(process.argv[1]) === resolveRealPathSafe(MODULE_PATH);

if (isMain) {
  const exitCode = await runCli(process.argv.slice(2));
  if (exitCode !== 0) {
    process.exitCode = exitCode;
  }
}
