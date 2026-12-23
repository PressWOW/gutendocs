import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../config/index.js';
import { runBuildCommand } from './build.js';

export function parseDeployArgs(args) {
  let target = 'default';
  let targetSpecified = false;
  let dryRun = false;
  let skipBuild = false;
  let deleteFiles = false;

  for (const arg of args) {
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--skip-build') {
      skipBuild = true;
    } else if (arg === '--delete') {
      deleteFiles = true;
    } else if (arg.startsWith('-')) {
      const err = new Error(`Unknown option for "deploy": ${arg}`);
      err.stage = 'cli';
      err.hint = 'Usage: gutendocs deploy [target] [--dry-run] [--skip-build] [--delete]';
      throw err;
    } else if (!targetSpecified) {
      target = arg;
      targetSpecified = true;
    } else {
      const err = new Error(`Unexpected extra argument for "deploy": ${arg}`);
      err.stage = 'cli';
      err.hint = 'Usage: gutendocs deploy [target] [--dry-run] [--skip-build] [--delete]';
      throw err;
    }
  }

  return { target, dryRun, skipBuild, delete: deleteFiles };
}

async function resolveDefaultDeployHandler() {
  const deployIndexUrl = new URL('../../deploy/index.js', import.meta.url);
  if (existsSync(fileURLToPath(deployIndexUrl))) {
    const mod = await import(deployIndexUrl.href);
    if (typeof mod.deploy === 'function') {
      return async ({ config, target, dryRun, skipBuild, delete: deleteFlag, stdout, stderr }) => {
        const summary = await mod.deploy({
          projectRoot: config.projectRoot,
          config,
          paths: config.paths,
          target,
          dryRun,
          skipBuild,
          delete: deleteFlag,
          build: async () => {
            await runBuildCommand({ args: [], cwd: config.projectRoot, stdout, stderr });
          },
          log: (message) => {
            if (message) stdout.write(`${message}\n`);
          },
        });
        const modeLabel = dryRun ? 'Dry-run deploy' : 'Deployed';
        stdout.write(
          `${modeLabel} target "${summary.target}" (${summary.plugin}): ${summary.fileCount} files\n`,
        );
        return summary;
      };
    }
    const fn = mod.runDeploy ?? mod.deploySite ?? mod.default;
    if (typeof fn === 'function') {
      return fn;
    }
  }
  return null;
}

/**
 * Execute `gutendocs deploy [target] [--dry-run] [--skip-build] [--delete]`.
 * Validates `gutendocs.json`, resolved `paths`, and target existence before calling the deploy pipeline.
 */
export async function runDeployCommand({
  args = [],
  cwd = process.cwd(),
  stdout = process.stdout,
  stderr = process.stderr,
  deployHandler = null,
}) {
  const parsed = parseDeployArgs(args);
  const config = loadConfig(cwd);

  const targetConfig = config.deploy[parsed.target];
  if (!targetConfig) {
    const available = Object.keys(config.deploy);
    const err = new Error(`Deploy target "${parsed.target}" is not defined in gutendocs.json.`);
    err.stage = 'deploy';
    err.target = parsed.target;
    err.path = config.configPath;
    err.hint =
      available.length > 0
        ? `Available targets: ${available.join(', ')}.`
        : 'Add a "deploy" target to gutendocs.json before running "gutendocs deploy".';
    throw err;
  }

  const handler = deployHandler ?? (await resolveDefaultDeployHandler());
  if (!handler) {
    const err = new Error('Deploy pipeline (src/deploy/index.js) is not installed yet.');
    err.stage = 'deploy';
    err.target = parsed.target;
    err.hint = 'Ensure the GD-10 deploy module is present before running "gutendocs deploy".';
    throw err;
  }

  return handler({
    config,
    target: parsed.target,
    targetConfig,
    dryRun: parsed.dryRun,
    skipBuild: parsed.skipBuild,
    delete: parsed.delete,
    stdout,
    stderr,
  });
}
