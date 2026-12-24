#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactSecrets } from '../playground/gateway.js';
import { runBuildCommand } from './commands/build.js';
import { runCheckCommand } from './commands/check.js';
import { runDeployCommand } from './commands/deploy.js';
import { runEditCommand } from './commands/edit.js';
import { runInitCommand } from './commands/init.js';
import { runPreviewCommand } from './commands/preview.js';

const MODULE_PATH = fileURLToPath(import.meta.url);
const PACKAGE_JSON_PATH = path.resolve(path.dirname(MODULE_PATH), '..', '..', 'package.json');

const HELP_TEXT = `Usage: gutendocs <command> [options]

Commands:
  init [directory]                                      Scaffold a minimal Gutendocs project
  edit [--host HOST] [--port N] [--no-open]             Start the local Gutenberg editor
  check                                                 Validate config, frontmatter, links, and round-trip integrity
  build [--include-drafts]                              Build the static site to paths.output
  preview [--host HOST] [--port N] [--no-open]          Preview the built static site locally
  deploy [target] [--dry-run] [--skip-build] [--delete] Deploy the built site to a target

Options:
  -h, --help      Show help
  -v, --version   Show version
`;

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
 * always redacting tokens or session credentials.
 *
 * @param {any} err
 * @returns {string}
 */
export function formatCliError(err) {
  const stage = err?.stage || 'error';
  const contextParts = [];
  if (err?.target) contextParts.push(`target=${err.target}`);
  if (err?.key) contextParts.push(`key=${err.key}`);
  if (err?.path) contextParts.push(`path=${err.path}`);
  const context = contextParts.length > 0 ? ` (${contextParts.join(', ')})` : '';
  const message = redactSecrets(err?.message || String(err));
  const lines = [`Error [${stage}]${context}: ${message}`];
  if (err?.hint) {
    lines.push(`Fix: ${redactSecrets(err.hint)}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Run the Gutendocs CLI programmatically or from process.argv.
 *
 * @param {string[]} argv Arguments after `gutendocs`
 * @param {{
 *   cwd?: string,
 *   stdout?: { write: Function },
 *   stderr?: { write: Function },
 *   buildHandler?: Function|null,
 *   deployHandler?: Function|null,
 *   editDeps?: object,
 *   checkDeps?: object,
 *   previewDeps?: object,
 * }} [deps]
 * @returns {Promise<number>} exit code (0 on success, 1 on error)
 */
export async function runCli(
  argv = process.argv.slice(2),
  {
    cwd = process.cwd(),
    stdout = process.stdout,
    stderr = process.stderr,
    buildHandler = null,
    deployHandler = null,
    editDeps = {},
    checkDeps = {},
    previewDeps = {},
  } = {},
) {
  const [command, ...rest] = argv;

  if (!command || command === '-h' || command === '--help' || command === 'help') {
    stdout.write(HELP_TEXT);
    return 0;
  }

  if (command === '-v' || command === '--version') {
    stdout.write(`${readVersion()}\n`);
    return 0;
  }

  try {
    switch (command) {
      case 'init':
        await runInitCommand({ args: rest, cwd, stdout });
        return 0;
      case 'edit':
        await runEditCommand({ args: rest, cwd, stdout, ...editDeps });
        return 0;
      case 'check':
        return await runCheckCommand({ args: rest, cwd, stdout, stderr, ...checkDeps });
      case 'build':
        await runBuildCommand({ args: rest, cwd, stdout, stderr, buildHandler });
        return 0;
      case 'preview':
        await runPreviewCommand({ args: rest, cwd, stdout, stderr, ...previewDeps });
        return 0;
      case 'deploy':
        await runDeployCommand({ args: rest, cwd, stdout, stderr, deployHandler });
        return 0;
      default: {
        const err = new Error(`Unknown command "${command}".`);
        err.stage = 'cli';
        err.hint = 'Run "gutendocs --help" to see available commands (init, edit, check, build, preview, deploy).';
        throw err;
      }
    }
  } catch (err) {
    stderr.write(formatCliError(err));
    return 1;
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
