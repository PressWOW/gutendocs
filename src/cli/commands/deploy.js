import { loadConfig } from '../../config/index.js';
import { deploy, resolveDeployTarget } from '../../deploy/index.js';
import { COMMAND_HELP_TEXT, hasHelpFlag } from '../help.js';
import { runBuildCommand } from './build.js';

const DEPLOY_USAGE = 'Usage: gutendocs deploy [target|path] [--dry-run] [--skip-build] [--no-delete] [-q|--quiet]';

function abortError(cause) {
  return Object.assign(new Error('Deployment aborted.', cause ? { cause } : undefined), {
    name: 'AbortError',
    code: 'ABORT_ERR',
    stage: 'deploy',
  });
}

export function parseDeployArgs(args) {
  let target = null;
  let targetSpecified = false;
  let dryRun = false;
  let skipBuild = false;
  let deleteFiles = false;
  let noDelete = false;
  let quiet = false;

  for (const arg of args) {
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--skip-build') skipBuild = true;
    else if (arg === '--delete') deleteFiles = true;
    else if (arg === '--no-delete') noDelete = true;
    else if (arg === '-q' || arg === '--quiet') quiet = true;
    else if (arg.startsWith('-')) {
      throw Object.assign(new Error(`Unknown option for "deploy": ${arg}`), { stage: 'cli', hint: DEPLOY_USAGE });
    } else if (!targetSpecified) {
      target = arg;
      targetSpecified = true;
    } else {
      throw Object.assign(new Error(`Unexpected extra argument for "deploy": ${arg}`), {
        stage: 'cli',
        hint: DEPLOY_USAGE,
      });
    }
  }
  return { target, dryRun, skipBuild, delete: deleteFiles, noDelete, quiet };
}

export async function runDeployCommand({
  args = [],
  cwd = process.cwd(),
  stdout = process.stdout,
  stderr = process.stderr,
  deployHandler = null,
  progress = null,
  signal = undefined,
}) {
  if (hasHelpFlag(args)) {
    stdout.write(COMMAND_HELP_TEXT.deploy);
    return null;
  }

  const parsed = parseDeployArgs(args);
  const config = loadConfig(cwd);
  progress?.heading?.({ command: 'deploy', title: config.title, target: parsed.target, dryRun: parsed.dryRun });
  if (signal?.aborted) throw abortError(signal.reason);

  if (deployHandler) {
    if (parsed.delete) {
      throw Object.assign(
        new Error('The `--delete` flag has been retired because deployment now performs a complete fresh replacement by default.'),
        {
          code: 'DELETE_FLAG_RETIRED',
          stage: 'validate',
          hint: 'Remove `--delete` for full replacement, or pass `--no-delete` (folder/rsync only) to retain destination-only files.',
        },
      );
    }
    progress?.start?.('target', 'Validating target');
    const resolved = await resolveDeployTarget({
      projectRoot: config.projectRoot, config, paths: config.paths, target: parsed.target,
    });
    if (signal?.aborted) throw abortError(signal.reason);
    const result = await deployHandler({
      config,
      target: resolved.target,
      targetConfig: { plugin: resolved.plugin, options: resolved.options },
      resolved,
      dryRun: parsed.dryRun,
      skipBuild: parsed.skipBuild,
      noDelete: parsed.noDelete,
      stdout,
      stderr,
      progress,
      signal,
    });
    progress?.done?.();
    return result;
  }

  const retryCommand = parsed.target ? `gutendocs deploy ${parsed.target}` : 'gutendocs deploy';
  const summary = await deploy({
    projectRoot: config.projectRoot,
    config,
    paths: config.paths,
    target: parsed.target,
    dryRun: parsed.dryRun,
    skipBuild: parsed.skipBuild,
    delete: parsed.delete,
    noDelete: parsed.noDelete,
    progress,
    signal,
    build: async ({ signal: buildSignal }) => {
      await runBuildCommand({
        args: [],
        cwd: config.projectRoot,
        config,
        stdout,
        stderr,
        progress,
        signal: buildSignal ?? signal,
        emitHeading: false,
        retryCommand,
      });
    },
    log: (message) => {
      if (message) stdout.write(`${message}\n`);
    },
  });

  const verb = parsed.dryRun ? 'Dry-run deploy' : 'Deployed';
  stdout.write(`${verb} target "${summary.target}" (${summary.plugin}): ${summary.fileCount} files\n`);
  progress?.done?.();
  return summary;
}
