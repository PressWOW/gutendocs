import os from 'node:os';
import path from 'node:path';
import {
  CONFIG_FILENAME,
  DEFAULT_PATHS,
  loadConfig,
  normalizeSiteUrl,
  resolveProjectPaths as resolveConfigPaths,
} from '../config/index.js';
import folderAdapter from './adapters/folder.js';
import rsyncAdapter from './adapters/rsync.js';
import { DeployError, toDeployError } from './errors.js';
import { compileExcludeMatcher, filterExcludedFiles, validateExcludePatterns } from './glob.js';
import {
  BUILD_MANIFEST_RELATIVE_PATH,
  checkInputInventoryFreshness,
  collectInputInventory,
  comparePosixPaths,
  createBuildManifest,
  hashFileSha256,
  verifyBuildManifest,
} from './manifest.js';
import {
  collectEnvSecrets,
  createRedactedLogger,
  findPlaintextSecretInOptions,
  redactSecrets,
} from './redact.js';
import {
  assertValidSlug,
  resolveCanonicalPath,
  runSubprocess,
  validateLocalDestination,
} from './safety.js';

const ALLOWED_TARGET_KEYS = new Set(['plugin', 'options', 'redirects']);
const ALLOWED_COMMAND_KEYS = new Set(['command', 'args', 'exclude']);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const ADAPTERS = Object.freeze({ folder: folderAdapter, rsync: rsyncAdapter });

function deepFreezeClone(value) {
  if (Array.isArray(value)) {
    return Object.freeze(value.map(deepFreezeClone));
  }
  if (value && typeof value === 'object') {
    const copy = {};
    for (const [key, entry] of Object.entries(value)) {
      copy[key] = deepFreezeClone(entry);
    }
    return Object.freeze(copy);
  }
  return value;
}

export function isDirectFolderTarget(rawTarget) {
  if (typeof rawTarget !== 'string' || !rawTarget) {
    return false;
  }
  return (
    rawTarget === '.' ||
    rawTarget === '..' ||
    rawTarget === '~' ||
    path.isAbsolute(rawTarget) ||
    rawTarget.startsWith('./') ||
    rawTarget.startsWith('../') ||
    rawTarget.startsWith('~/') ||
    rawTarget.includes('/') ||
    rawTarget.includes('\\')
  );
}

function expandDirectPath(rawPath, env = process.env) {
  const norm = rawPath.replace(/\\/g, '/');
  const home = env.HOME || os.homedir();
  if (norm === '~') {
    return home;
  }
  if (norm.startsWith('~/')) {
    return path.join(home, norm.slice(2));
  }
  return norm;
}

function loadOrDefaultConfig(canonicalProjectRoot, suppliedConfig) {
  if (suppliedConfig) {
    return suppliedConfig;
  }
  try {
    return loadConfig(canonicalProjectRoot);
  } catch (err) {
    const configPath = path.join(canonicalProjectRoot, CONFIG_FILENAME);
    throw new DeployError(err instanceof Error ? err.message : String(err), {
      code: 'CONFIG_INVALID',
      stage: 'config',
      path: err?.path ?? configPath,
      hint: err?.hint,
      cause: err,
    });
  }
}

function resolvePathsForDeploy(canonicalProjectRoot, config, suppliedPaths) {
  if (suppliedPaths && typeof suppliedPaths === 'object') {
    const entries = Object.entries(DEFAULT_PATHS).map(([key, def]) => [
      key,
      suppliedPaths[key]
        ? path.resolve(canonicalProjectRoot, suppliedPaths[key])
        : path.join(canonicalProjectRoot, def),
    ]);
    return Object.fromEntries(entries);
  }
  if (config.paths && typeof config.paths.output === 'string' && path.isAbsolute(config.paths.output)) {
    return config.paths;
  }
  try {
    return resolveConfigPaths(config.paths, canonicalProjectRoot).absolute;
  } catch (err) {
    throw new DeployError(err instanceof Error ? err.message : String(err), {
      code: 'INVALID_CONFIG',
      stage: 'config',
      path: err?.path,
      hint: err?.hint,
      cause: err,
    });
  }
}

function validateCommandOptions(options, targetName, extraSecrets) {
  const fail = (message, code, hint) => {
    throw new DeployError(message, {
      code,
      stage: 'validate',
      target: targetName,
      plugin: 'command',
      hint,
      extraSecrets,
    });
  };
  for (const key of Object.keys(options)) {
    if (!ALLOWED_COMMAND_KEYS.has(key)) {
      fail(
        `Unknown option "${key}" for command target "${targetName}".`,
        'UNKNOWN_OPTION',
        'Allowed command options are: command, args, exclude.',
      );
    }
  }
  const cmd = options.command;
  if (typeof cmd !== 'string' || !cmd.trim() || cmd !== cmd.trim() || CONTROL_CHAR_RE.test(cmd)) {
    fail(
      `Deploy target "${targetName}" requires a non-empty options.command executable string.`,
      'INVALID_OPTIONS',
      'Set options.command to an executable name or path and options.args to an array of string arguments.',
    );
  }
  const args = options.args ?? [];
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string' || CONTROL_CHAR_RE.test(arg))) {
    fail(
      `Deploy target "${targetName}" options.args must be an array of strings without control characters.`,
      'INVALID_OPTIONS',
    );
  }
  return { command: cmd, args: [...args] };
}

async function runCommandTarget({ command, args, cwd, dryRun, signal, log, env, target, extraSecrets }) {
  const errCtx = { stage: 'deploy', target, plugin: 'command', extraSecrets };
  if (dryRun) {
    log(`[dry-run] command (${cwd}): ${[command, ...args].join(' ')}`);
    return { dryRun: true, mode: 'command', command, args, exitCode: 0 };
  }
  if (signal?.aborted) {
    throw new DeployError('Command deployment aborted before launching process.', {
      ...errCtx,
      code: 'DEPLOY_ABORTED',
    });
  }

  let res;
  try {
    const forwardLine = (line) => {
      if (line) log(line);
    };
    res = await runSubprocess({
      command,
      args,
      cwd,
      env,
      signal,
      onStdoutLine: forwardLine,
      onStderrLine: forwardLine,
    });
  } catch (err) {
    const notFound = err?.code === 'ENOENT';
    const message = notFound
      ? `Deploy command executable "${command}" was not found on PATH.`
      : `Failed to spawn deploy command "${command}": ${err.message}`;
    throw new DeployError(message, {
      ...errCtx,
      code: notFound ? 'COMMAND_NOT_FOUND' : 'COMMAND_FAILED',
      cause: err,
    });
  }
  if (res.aborted) {
    throw new DeployError(`Deploy command "${command}" aborted.`, {
      ...errCtx,
      code: 'DEPLOY_ABORTED',
    });
  }
  if (res.code !== 0) {
    const detail =
      redactSecrets(res.stderrText.trim(), extraSecrets) ||
      (res.exitSignal ? `terminated by signal ${res.exitSignal}` : `exit code ${res.code}`);
    throw new DeployError(`Deploy command "${command}" failed: ${detail}`, {
      ...errCtx,
      code: 'COMMAND_FAILED',
    });
  }
  return { dryRun: false, mode: 'command', command, args, exitCode: 0 };
}

export async function resolveDeployTarget({
  projectRoot,
  config: suppliedConfig,
  paths: suppliedPaths,
  target = undefined,
  env = process.env,
}) {
  const extraSecrets = collectEnvSecrets(env);
  const { canonicalPath: canonicalProjectRoot } = await resolveCanonicalPath(projectRoot);
  const config = loadOrDefaultConfig(canonicalProjectRoot, suppliedConfig);
  const resolvedPaths = resolvePathsForDeploy(canonicalProjectRoot, config, suppliedPaths);

  let siteUrl = null;
  if (config.siteUrl !== undefined && config.siteUrl !== null) {
    try {
      siteUrl = normalizeSiteUrl(config.siteUrl);
    } catch (err) {
      throw new DeployError(err instanceof Error ? err.message : String(err), {
        code: 'INVALID_SITE_URL',
        stage: 'config',
        target: typeof target === 'string' ? target : undefined,
        hint: err?.hint,
        cause: err,
        extraSecrets,
      });
    }
  }

  if (isDirectFolderTarget(target)) {
    const { canonicalPath } = await validateLocalDestination(expandDirectPath(target, env), {
      projectRoot: canonicalProjectRoot,
      outputRoot: resolvedPaths.output,
      projectPaths: resolvedPaths,
      target,
      env,
      stage: 'validate',
    });
    return {
      target: canonicalPath,
      direct: true,
      plugin: 'folder',
      adapter: folderAdapter,
      options: { path: canonicalPath },
      excludePatterns: [],
      siteUrl,
      destination: canonicalPath,
      projectRoot: canonicalProjectRoot,
      paths: resolvedPaths,
      config,
    };
  }

  const deployMap =
    config.deploy && typeof config.deploy === 'object' && !Array.isArray(config.deploy)
      ? config.deploy
      : {};
  const available = Object.keys(deployMap).sort(comparePosixPaths);
  const explicitTarget = target !== undefined && target !== null;

  let targetName;
  if (explicitTarget) {
    targetName = assertValidSlug(target, 'deploy target', 'config');
    if (!Object.prototype.hasOwnProperty.call(deployMap, targetName)) {
      const hint =
        available.length > 0
          ? `Available targets: ${available.join(', ')}. To deploy to a local folder named "${targetName}", pass "./${targetName}".`
          : `To deploy to a local folder named "${targetName}", pass "./${targetName}", or add "${targetName}" under "deploy" in gutendocs.json.`;
      throw new DeployError(`Deploy target "${targetName}" was not found in gutendocs.json.`, {
        code: 'TARGET_NOT_FOUND',
        stage: 'config',
        target: targetName,
        hint,
        extraSecrets,
      });
    }
  } else if (available.length === 0) {
    throw new DeployError('No deploy targets are configured in gutendocs.json.', {
      code: 'TARGET_NOT_FOUND',
      stage: 'config',
      extraSecrets,
      hint: 'Pass a local folder path (for example "gutendocs deploy ../site") or configure a target under "deploy" in gutendocs.json.',
    });
  } else if (Object.prototype.hasOwnProperty.call(deployMap, 'default')) {
    targetName = 'default';
  } else if (available.length === 1) {
    targetName = available[0];
  } else {
    throw new DeployError(
      `Multiple deploy targets are configured (${available.join(', ')}) and no "default" target exists.`,
      {
        code: 'TARGET_AMBIGUOUS',
        stage: 'config',
        extraSecrets,
        hint: `Specify a target explicitly, e.g. "gutendocs deploy ${available[0]}". Available targets: ${available.join(', ')}.`,
      },
    );
  }

  const failTarget = (message, code, extra = {}) => {
    throw new DeployError(message, {
      code,
      stage: 'config',
      target: targetName,
      extraSecrets,
      ...extra,
    });
  };
  const targetObj = deployMap[targetName];
  if (!targetObj || typeof targetObj !== 'object' || Array.isArray(targetObj)) {
    failTarget(
      `Deploy target "${targetName}" must be an object with "plugin" and "options".`,
      'INVALID_TARGET',
    );
  }
  for (const key of Object.keys(targetObj)) {
    if (!ALLOWED_TARGET_KEYS.has(key)) {
      failTarget(
        `Unknown property "${key}" on deploy target "${targetName}" (allowed: plugin, options, redirects).`,
        'INVALID_TARGET',
      );
    }
  }

  let retiredRedirect = null;
  if (targetObj.redirects === 'htaccess' || targetObj.redirects === '_redirects') {
    retiredRedirect = targetObj.redirects;
  } else if (targetObj.options?.redirects === 'htaccess' || targetObj.options?.redirects === '_redirects') {
    retiredRedirect = targetObj.options.redirects;
  }
  if (retiredRedirect) {
    failTarget(
      `Host-specific redirect generation ("deploy.${targetName}.redirects": "${retiredRedirect}") has been retired.`,
      'RETIRED_REDIRECTS',
      {
        hint: `Remove "deploy.${targetName}.redirects" from gutendocs.json and manage Apache .htaccess or _redirects rules separately on your host; Gutendocs continues emitting portable HTML redirects.`,
      },
    );
  }
  if (targetObj.redirects !== undefined && targetObj.redirects !== 'auto' && targetObj.redirects !== 'html') {
    failTarget(
      `Invalid "redirects" value (${JSON.stringify(targetObj.redirects)}) on deploy target "${targetName}".`,
      'INVALID_TARGET',
    );
  }

  const pluginSlug = assertValidSlug(targetObj.plugin, `plugin for target "${targetName}"`, 'config');
  if (pluginSlug === 'sftp') {
    failTarget(
      `Deploy target "${targetName}" uses retired plugin "sftp" ("deploy.${targetName}.plugin").`,
      'RETIRED_PLUGIN',
      {
        plugin: 'sftp',
        hint: 'Switch "plugin" to "rsync", or run an external SFTP publisher via a named "command" target ({"plugin":"command","options":{"command":"...","args":[...]}}).',
      },
    );
  }
  if (pluginSlug !== 'folder' && pluginSlug !== 'rsync' && pluginSlug !== 'command') {
    failTarget(
      `Deploy target "${targetName}" uses retired custom plugin "${pluginSlug}" ("deploy.${targetName}.plugin").`,
      'RETIRED_PLUGIN',
      {
        plugin: pluginSlug,
        hint: `Migrate to an explicit "command" target with {"plugin":"command","options":{"command":"<executable>","args":[...]}} and run "gutendocs deploy ${targetName}".`,
      },
    );
  }
  if (pluginSlug === 'command' && !explicitTarget) {
    failTarget(
      `Command deploy target "${targetName}" requires an explicit target name.`,
      'EXPLICIT_TARGET_REQUIRED',
      {
        plugin: 'command',
        hint: `Command targets never run implicitly. Run "gutendocs deploy ${targetName}" explicitly.`,
      },
    );
  }
  if (!targetObj.options || typeof targetObj.options !== 'object' || Array.isArray(targetObj.options)) {
    failTarget(`Deploy target "${targetName}" requires an "options" object.`, 'INVALID_TARGET', {
      plugin: pluginSlug,
    });
  }

  const rawOptions = targetObj.options;
  if (
    Object.prototype.hasOwnProperty.call(rawOptions, 'delete') ||
    Object.prototype.hasOwnProperty.call(rawOptions, 'noDelete')
  ) {
    failTarget(
      `Deploy target "${targetName}" must not set "options.delete" or "options.noDelete" in gutendocs.json.`,
      'DELETE_IN_CONFIG_FORBIDDEN',
      {
        stage: 'validate',
        plugin: pluginSlug,
        hint: 'Remove deletion options from gutendocs.json. Deployment performs a complete fresh replacement by default; pass `--no-delete` on the command line only when destination-only files must be retained.',
      },
    );
  }
  const secretKeyPath = findPlaintextSecretInOptions(rawOptions);
  if (secretKeyPath !== null) {
    failTarget(
      `Refusing plaintext credential in deploy target "${targetName}" at "${secretKeyPath}".`,
      'PLAINTEXT_SECRET_FORBIDDEN',
      {
        stage: 'validate',
        plugin: pluginSlug,
        hint: 'Supply credentials via SSH agent, SSH keys, or environment variables - never in gutendocs.json or CLI flags.',
      },
    );
  }

  const excludePatterns = validateExcludePatterns(rawOptions.exclude, { target: targetName });
  if (pluginSlug === 'command') {
    const commandSpec = validateCommandOptions(rawOptions, targetName, extraSecrets);
    return {
      target: targetName,
      direct: false,
      plugin: 'command',
      adapter: null,
      options: rawOptions,
      commandSpec,
      excludePatterns,
      siteUrl,
      destination: [commandSpec.command, ...commandSpec.args].join(' '),
      projectRoot: canonicalProjectRoot,
      paths: resolvedPaths,
      config,
    };
  }

  const adapter = ADAPTERS[pluginSlug];
  const validationOptions = deepFreezeClone({ ...rawOptions });
  try {
    await adapter.validate(validationOptions);
  } catch (err) {
    throw toDeployError(err, {
      code: 'INVALID_OPTIONS',
      stage: 'validate',
      target: targetName,
      plugin: pluginSlug,
      extraSecrets,
    });
  }

  let destination;
  try {
    destination = await adapter.resolveDestination(validationOptions, {
      projectRoot: canonicalProjectRoot,
      outputRoot: resolvedPaths.output,
      projectPaths: resolvedPaths,
      target: targetName,
      env,
    });
  } catch (err) {
    throw toDeployError(err, {
      code: 'UNSAFE_DESTINATION',
      stage: 'validate',
      target: targetName,
      plugin: pluginSlug,
      extraSecrets,
    });
  }

  return {
    target: targetName,
    direct: false,
    plugin: pluginSlug,
    adapter,
    options: rawOptions,
    excludePatterns,
    siteUrl,
    destination,
    projectRoot: canonicalProjectRoot,
    paths: resolvedPaths,
    config,
  };
}

export async function deploy({
  projectRoot,
  config: suppliedConfig,
  paths: suppliedPaths,
  target = undefined,
  dryRun = false,
  skipBuild = false,
  delete: deleteFlag = false,
  noDelete = false,
  build,
  signal: callerSignal,
  log: rawLog,
  progress = null,
  manifestPath,
  env = process.env,
  beforeSwapHook = null,
}) {
  const extraSecrets = collectEnvSecrets(env);
  const log = createRedactedLogger(rawLog, extraSecrets);
  const signal = callerSignal ?? new AbortController().signal;

  if (signal.aborted) {
    throw new DeployError('Deployment aborted before starting.', {
      code: 'DEPLOY_ABORTED',
      stage: 'config',
      target,
      extraSecrets,
    });
  }

  if (deleteFlag) {
    throw new DeployError(
      'The `--delete` flag has been retired because deployment now performs a complete fresh replacement by default.',
      {
        code: 'DELETE_FLAG_RETIRED',
        stage: 'validate',
        target,
        hint: 'Remove `--delete` for full replacement, or pass `--no-delete` (folder/rsync only) to retain destination-only files.',
        extraSecrets,
      },
    );
  }

  progress?.start?.('target', 'Validating target');
  const resolved = await resolveDeployTarget({
    projectRoot,
    config: suppliedConfig,
    paths: suppliedPaths,
    target,
    env,
  });

  if (resolved.plugin === 'command' && noDelete) {
    throw new DeployError(
      `Deploy target "${resolved.target}" uses plugin "command", which does not support \`--no-delete\`.`,
      {
        code: 'NO_DELETE_UNSUPPORTED',
        stage: 'validate',
        target: resolved.target,
        plugin: 'command',
        hint: 'Remove `--no-delete`; an external command target owns its destination behavior.',
        extraSecrets,
      },
    );
  }
  progress?.done?.();

  let buildExecuted = false;
  if (!skipBuild) {
    if (typeof build !== 'function') {
      throw new DeployError(
        'No build runner was provided to deploy(). Pass a `build` callback or use `--skip-build`.',
        {
          code: 'BUILD_RUNNER_MISSING',
          stage: 'build',
          target: resolved.target,
          plugin: resolved.plugin,
          extraSecrets,
        },
      );
    }
    if (signal.aborted) {
      throw new DeployError('Deployment aborted before build.', {
        code: 'DEPLOY_ABORTED',
        stage: 'build',
        target: resolved.target,
        plugin: resolved.plugin,
        extraSecrets,
      });
    }
    try {
      await build({
        projectRoot: resolved.projectRoot,
        config: resolved.config,
        paths: resolved.paths,
        signal,
        log,
        progress,
      });
      buildExecuted = true;
    } catch (err) {
      const stage = typeof err?.stage === 'string' && err.stage ? err.stage : 'build';
      throw toDeployError(err, {
        code: 'BUILD_FAILED',
        stage,
        target: resolved.target,
        plugin: resolved.plugin,
        path: err?.path,
        hint: err?.hint,
        extraSecrets,
      });
    }
  }

  progress?.start?.('verify', 'Verifying build manifest');
  const snapshot = await verifyBuildManifest({
    projectRoot: resolved.projectRoot,
    outputDir: resolved.paths.output,
    manifestPath,
    target: resolved.target,
    signal,
    siteUrl: resolved.siteUrl,
  });
  progress?.done?.();

  const { included, excluded } = filterExcludedFiles(snapshot.files, resolved.excludePatterns);
  const filteredFiles = Object.freeze(included);

  if (signal.aborted) {
    throw new DeployError('Deployment aborted before transfer.', {
      code: 'DEPLOY_ABORTED',
      stage: 'deploy',
      target: resolved.target,
      plugin: resolved.plugin,
      extraSecrets,
    });
  }

  const destLabel = resolved.direct
    ? `Destination: ${resolved.destination} (folder)`
    : `Destination: ${resolved.target} (${resolved.plugin} -> ${resolved.destination})`;
  log(destLabel);

  if (dryRun) {
    progress?.start?.('dryRun', `Reviewing changes for ${resolved.target}`);
  } else {
    progress?.start?.('transfer', `Transferring files to ${resolved.target}`);
  }

  let adapterResult;
  try {
    if (resolved.plugin === 'command') {
      adapterResult = await runCommandTarget({
        command: resolved.commandSpec.command,
        args: resolved.commandSpec.args,
        cwd: snapshot.root,
        dryRun: Boolean(dryRun),
        signal,
        log,
        env,
        target: resolved.target,
        extraSecrets,
      });
    } else {
      const progressHook =
        progress?.update && !dryRun ? { onProgress: (metric) => progress.update(metric) } : {};
      adapterResult = await resolved.adapter.deploy({
        root: snapshot.root,
        files: filteredFiles,
        options: deepFreezeClone(resolved.options),
        dryRun: Boolean(dryRun),
        noDelete: Boolean(noDelete),
        signal,
        log,
        target: resolved.target,
        projectRoot: resolved.projectRoot,
        projectPaths: resolved.paths,
        env,
        beforeSwapHook,
        ...progressHook,
      });
    }
  } catch (err) {
    throw toDeployError(err, {
      code: signal.aborted ? 'DEPLOY_ABORTED' : 'DEPLOY_FAILED',
      stage: 'deploy',
      target: resolved.target,
      plugin: resolved.plugin,
      extraSecrets,
    });
  }

  if (signal.aborted) {
    const affectedFiles = Array.isArray(adapterResult?.affectedFiles) ? adapterResult.affectedFiles : [];
    throw new DeployError('Deployment aborted before completion.', {
      code: 'DEPLOY_ABORTED',
      stage: 'deploy',
      target: resolved.target,
      plugin: resolved.plugin,
      affectedFiles,
      extraSecrets,
    });
  }

  progress?.done?.();
  return {
    target: resolved.target,
    direct: resolved.direct,
    plugin: resolved.plugin,
    destination: resolved.destination,
    mode: resolved.plugin === 'command' ? 'command' : noDelete ? 'no-delete' : 'replace',
    dryRun: Boolean(dryRun),
    skipBuild: Boolean(skipBuild),
    noDelete: Boolean(noDelete),
    buildExecuted,
    root: snapshot.root,
    fileCount: filteredFiles.length,
    excludedCount: excluded.length,
    result: adapterResult,
  };
}

export {
  BUILD_MANIFEST_RELATIVE_PATH,
  DeployError,
  checkInputInventoryFreshness,
  collectEnvSecrets,
  collectInputInventory,
  compileExcludeMatcher,
  createBuildManifest,
  createRedactedLogger,
  filterExcludedFiles,
  hashFileSha256,
  redactSecrets,
  toDeployError,
  validateExcludePatterns,
  verifyBuildManifest,
};
