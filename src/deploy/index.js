import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DeployError, toDeployError } from './errors.js';
import {
  compileExcludeMatcher,
  filterExcludedFiles,
  validateExcludePatterns,
} from './glob.js';
import {
  BUILD_MANIFEST_RELATIVE_PATH,
  DEPLOY_STATE_RELATIVE_DIR,
  comparePosixPaths,
  createBuildManifest,
  getDeployStatePath,
  hashFileSha256,
  readDeployState,
  verifyBuildManifest,
  writeDeployState,
} from './manifest.js';
import {
  collectEnvSecrets,
  createRedactedLogger,
  findPlaintextSecretInOptions,
  redactSecrets,
} from './redact.js';
import {
  ALL_NATIVE_REDIRECT_FILES,
  ALLOWED_REDIRECT_FORMATS,
  ALLOWED_TARGET_REDIRECTS,
  NATIVE_REDIRECT_FILE_BY_FORMAT,
  generateHtaccess,
  generateRedirectsFile,
  normalizeDeploySiteUrl,
  resolveTargetRedirectFormat,
  stageNativeRedirectSnapshot,
  validateRedirectExclusions,
} from './redirects.js';
import {
  BUILTIN_ADAPTERS,
  BUILTIN_ADAPTER_NAMES,
  DEFAULT_REDIRECT_CAPABILITIES,
  assertValidAdapterContract,
  getAdapterRedirectCapabilities,
  loadAdapter,
} from './registry.js';
import { assertValidSlug, isSameOrInside, resolveCanonicalPath } from './safety.js';
import {
  DEFAULT_PROTECTED_INSTALLER_FILES,
  EXPECTED_INSTALLER_CACHE_CONTROL,
  EXPECTED_INSTALLER_CONTENT_TYPE,
  EXPECTED_INSTALLER_XCTO,
  PROTECTED_HOST_PATHS,
  buildDefaultNegativeProbePaths,
  probeSiteStaticInstallers,
  probeStaticAbsence,
  probeStaticEndpoints,
  validateDeletePlan,
  validateStaticScriptBytes,
  verifyDeployDeleteSafety,
  verifyStaticDeliveryGuard,
} from './static-delivery.js';

const DEFAULT_PROJECT_PATHS = Object.freeze({
  docs: 'docs',
  plugins: 'plugins',
  themes: 'themes',
  blocks: 'blocks',
  output: 'dist',
});

const ALLOWED_TARGET_KEYS = new Set(['plugin', 'options', 'redirects']);

/**
 * Recursively freeze a plain value clone so adapters cannot mutate caller data.
 *
 * @template T
 * @param {T} value
 * @returns {T}
 */
function deepFreezeClone(value) {
  if (Array.isArray(value)) {
    return /** @type {T} */ (Object.freeze(value.map((item) => deepFreezeClone(item))));
  }
  if (value && typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const copy = {};
    for (const [k, v] of Object.entries(value)) {
      copy[k] = deepFreezeClone(v);
    }
    return /** @type {T} */ (Object.freeze(copy));
  }
  return value;
}

/**
 * Produce a canonical deterministic JSON string with recursively sorted object keys.
 *
 * @param {unknown} value
 * @returns {string}
 */
function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort(comparePosixPaths);
    const entries = keys.map(
      (k) => `${JSON.stringify(k)}:${canonicalJson(/** @type {Record<string, unknown>} */ (value)[k])}`,
    );
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Resolve project paths from pre-resolved `paths` or `config.paths` defaults.
 *
 * @param {string} projectRoot
 * @param {Record<string, unknown>} config
 * @param {Record<string, string> | undefined} preResolvedPaths
 * @returns {Promise<{ docs: string, plugins: string, themes: string, blocks: string, output: string }>}
 */
async function resolveProjectPaths(projectRoot, config, preResolvedPaths) {
  const { canonicalPath: canonicalRoot } = await resolveCanonicalPath(projectRoot);
  const configPaths =
    config && typeof config.paths === 'object' && config.paths !== null && !Array.isArray(config.paths)
      ? /** @type {Record<string, unknown>} */ (config.paths)
      : {};

  /** @type {Record<string, string>} */
  const resolved = {};

  for (const [key, defaultRel] of Object.entries(DEFAULT_PROJECT_PATHS)) {
    if (preResolvedPaths && typeof preResolvedPaths[key] === 'string' && preResolvedPaths[key].length > 0) {
      resolved[key] = path.resolve(canonicalRoot, preResolvedPaths[key]);
      continue;
    }

    const raw = configPaths[key] ?? defaultRel;
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      throw new DeployError(`Invalid paths.${key}: must be a non-empty relative directory string.`, {
        code: 'INVALID_CONFIG',
        stage: 'config',
      });
    }
    if (path.isAbsolute(raw) || /^[a-zA-Z]:/.test(raw) || raw.startsWith('\\\\')) {
      throw new DeployError(`Invalid paths.${key} ("${raw}"): must be relative to project root.`, {
        code: 'INVALID_CONFIG',
        stage: 'config',
        path: raw,
      });
    }
    const candidate = path.resolve(canonicalRoot, raw);
    if (candidate === canonicalRoot || !isSameOrInside(candidate, canonicalRoot)) {
      throw new DeployError(`Invalid paths.${key} ("${raw}"): escapes or equals project root.`, {
        code: 'INVALID_CONFIG',
        stage: 'config',
        path: raw,
      });
    }
    resolved[key] = candidate;
  }

  return /** @type {{ docs: string, plugins: string, themes: string, blocks: string, output: string }} */ (resolved);
}

/**
 * Read `gutendocs.json` from `projectRoot` when caller does not supply a parsed config.
 *
 * @param {string} projectRoot
 * @returns {Promise<Record<string, unknown>>}
 */
async function loadProjectConfig(projectRoot) {
  const configPath = path.join(projectRoot, 'gutendocs.json');
  let raw;
  try {
    raw = await fs.readFile(configPath, 'utf8');
  } catch (err) {
    throw new DeployError(`Could not read "${configPath}": ${err instanceof Error ? err.message : String(err)}`, {
      code: 'CONFIG_MISSING',
      stage: 'config',
      path: configPath,
      hint: 'Run `gutendocs deploy` from the project root containing `gutendocs.json`.',
      cause: err,
    });
  }

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('gutendocs.json must contain a JSON object.');
    }
    return parsed;
  } catch (err) {
    throw new DeployError(`Failed to parse "${configPath}": ${err instanceof Error ? err.message : String(err)}`, {
      code: 'CONFIG_INVALID',
      stage: 'config',
      path: configPath,
      cause: err,
    });
  }
}

/**
 * Resolve and validate a deploy target, its adapter, its options, and its canonical destination key
 * BEFORE executing a build.
 *
 * @param {object} params
 * @param {string} params.projectRoot - Absolute path to project root
 * @param {Record<string, unknown>} [params.config] - Parsed gutendocs.json (loaded if omitted)
 * @param {Record<string, string>} [params.paths] - Pre-resolved project directories
 * @param {string} [params.target='default'] - Target name in `config.deploy`
 * @param {Record<string, string | undefined>} [params.env=process.env]
 * @returns {Promise<{
 *   target: string,
 *   plugin: string,
 *   redirects: 'auto' | 'html' | 'htaccess' | '_redirects',
 *   builtin: boolean,
 *   sourcePath: string,
 *   adapter: { version: 1, validate: Function, deploy: Function, resolveDestinationKey?: Function },
 *   options: Record<string, unknown>,
 *   excludePatterns: string[],
 *   destinationKey: string,
 *   projectRoot: string,
 *   paths: { docs: string, plugins: string, themes: string, blocks: string, output: string }
 * }>}
 */
export async function resolveDeployTarget({
  projectRoot,
  config: suppliedConfig,
  paths: suppliedPaths,
  target = 'default',
  env = process.env,
}) {
  const extraSecrets = collectEnvSecrets(env);
  const { canonicalPath: canonicalProjectRoot } = await resolveCanonicalPath(projectRoot);
  const config = suppliedConfig ?? (await loadProjectConfig(canonicalProjectRoot));
  const targetName = assertValidSlug(target, 'deploy target', 'config');
  const resolvedPaths = await resolveProjectPaths(canonicalProjectRoot, config, suppliedPaths);

  const deployMap = config.deploy;
  if (!deployMap || typeof deployMap !== 'object' || Array.isArray(deployMap)) {
    throw new DeployError(
      `Deploy target "${targetName}" is not configured: gutendocs.json has no "deploy" targets.`,
      {
        code: 'TARGET_NOT_FOUND',
        stage: 'config',
        target: targetName,
        hint: `Add a "${targetName}" entry under "deploy" in gutendocs.json.`,
        extraSecrets,
      },
    );
  }

  const targetsRecord = /** @type {Record<string, unknown>} */ (deployMap);
  if (!Object.prototype.hasOwnProperty.call(targetsRecord, targetName)) {
    const available = Object.keys(targetsRecord).sort(comparePosixPaths);
    const hint =
      available.length > 0
        ? `Available targets: ${available.join(', ')}.`
        : `Add a "${targetName}" entry under "deploy" in gutendocs.json.`;
    throw new DeployError(`Deploy target "${targetName}" was not found in gutendocs.json.`, {
      code: 'TARGET_NOT_FOUND',
      stage: 'config',
      target: targetName,
      hint,
      extraSecrets,
    });
  }

  const targetDef = targetsRecord[targetName];
  if (!targetDef || typeof targetDef !== 'object' || Array.isArray(targetDef)) {
    throw new DeployError(`Deploy target "${targetName}" must be an object with "plugin" and "options".`, {
      code: 'INVALID_TARGET',
      stage: 'config',
      target: targetName,
      extraSecrets,
    });
  }

  const targetObj = /** @type {Record<string, unknown>} */ (targetDef);
  for (const key of Object.keys(targetObj)) {
    if (!ALLOWED_TARGET_KEYS.has(key)) {
      throw new DeployError(
        `Unknown property "${key}" on deploy target "${targetName}" (allowed: plugin, options, redirects).`,
        {
          code: 'INVALID_TARGET',
          stage: 'config',
          target: targetName,
          extraSecrets,
        },
      );
    }
  }

  const siteUrl = normalizeDeploySiteUrl(config.siteUrl, {
    target: targetName,
    stage: 'config',
  });

  if (
    targetObj.redirects !== undefined &&
    (typeof targetObj.redirects !== 'string' || !ALLOWED_TARGET_REDIRECTS.includes(targetObj.redirects))
  ) {
    throw new DeployError(
      `Invalid "redirects" value (${JSON.stringify(targetObj.redirects)}) on deploy target "${targetName}" (allowed: ${ALLOWED_TARGET_REDIRECTS.join(', ')}).`,
      {
        code: 'INVALID_TARGET',
        stage: 'config',
        target: targetName,
        extraSecrets,
      },
    );
  }

  const pluginSlug = assertValidSlug(targetObj.plugin, `plugin for target "${targetName}"`, 'config');

  if (!targetObj.options || typeof targetObj.options !== 'object' || Array.isArray(targetObj.options)) {
    throw new DeployError(`Deploy target "${targetName}" requires an "options" object.`, {
      code: 'INVALID_TARGET',
      stage: 'config',
      target: targetName,
      plugin: pluginSlug,
      extraSecrets,
    });
  }

  const rawOptions = /** @type {Record<string, unknown>} */ (targetObj.options);

  // Deletion intent must come strictly from the --delete CLI flag, never committed config
  if (Object.prototype.hasOwnProperty.call(rawOptions, 'delete')) {
    throw new DeployError(
      `Deploy target "${targetName}" must not set "options.delete" in gutendocs.json.`,
      {
        code: 'DELETE_IN_CONFIG_FORBIDDEN',
        stage: 'validate',
        target: targetName,
        plugin: pluginSlug,
        hint: 'Remove "delete" from target options and pass `--delete` on the command line when intentional cleanup is needed.',
        extraSecrets,
      },
    );
  }

  // Reject plaintext secrets/passwords in config options
  const secretKeyPath = findPlaintextSecretInOptions(rawOptions);
  if (secretKeyPath !== null) {
    throw new DeployError(
      `Refusing plaintext credential in deploy target "${targetName}" at "${secretKeyPath}".`,
      {
        code: 'PLAINTEXT_SECRET_FORBIDDEN',
        stage: 'validate',
        target: targetName,
        plugin: pluginSlug,
        hint: 'Supply credentials via SSH agent, SSH keys, or environment variables — never in gutendocs.json or CLI flags.',
        extraSecrets,
      },
    );
  }

  // Validate options.exclude globs
  const excludePatterns = validateExcludePatterns(rawOptions.exclude, { target: targetName });

  // Load adapter (built-in or deploy-plugins/<slug>/index.mjs)
  const loaded = await loadAdapter({
    projectRoot: canonicalProjectRoot,
    slug: pluginSlug,
    target: targetName,
  });

  // Validate target redirects mode against adapter capabilities BEFORE building
  const redirectsMode = targetObj.redirects === undefined ? 'auto' : targetObj.redirects;
  const redirectCapabilities = getAdapterRedirectCapabilities(loaded.adapter);
  const resolvedRedirectFormat = resolveTargetRedirectFormat({
    targetRedirects: redirectsMode,
    capabilities: redirectCapabilities,
    target: targetName,
    plugin: pluginSlug,
  });

  // Run adapter.validate(options) BEFORE any build executes
  const validationOptions = deepFreezeClone({ ...rawOptions });
  try {
    await loaded.adapter.validate(validationOptions);
  } catch (err) {
    throw toDeployError(err, {
      code: 'INVALID_OPTIONS',
      stage: 'validate',
      target: targetName,
      plugin: pluginSlug,
      extraSecrets,
    });
  }

  // Compute canonical destination key (and run local destination safety checks early)
  let destinationKey;
  if (typeof loaded.adapter.resolveDestinationKey === 'function') {
    try {
      destinationKey = await loaded.adapter.resolveDestinationKey(validationOptions, {
        projectRoot: canonicalProjectRoot,
        outputRoot: resolvedPaths.output,
        projectPaths: resolvedPaths,
        target: targetName,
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
  } else {
    const keyPayload = { ...rawOptions };
    delete keyPayload.exclude;
    delete keyPayload.delete;
    const digest = crypto.createHash('sha256').update(canonicalJson(keyPayload)).digest('hex');
    destinationKey = `plugin:${pluginSlug}:${digest}`;
  }

  return {
    target: targetName,
    plugin: pluginSlug,
    redirects: /** @type {'auto' | 'html' | 'htaccess' | '_redirects'} */ (redirectsMode),
    builtin: loaded.builtin,
    sourcePath: loaded.sourcePath,
    adapter: loaded.adapter,
    options: rawOptions,
    excludePatterns,
    redirectsMode: /** @type {'auto' | 'html' | 'htaccess' | '_redirects'} */ (redirectsMode),
    resolvedRedirectFormat,
    redirectCapabilities,
    siteUrl,
    destinationKey,
    projectRoot: canonicalProjectRoot,
    paths: resolvedPaths,
  };
}

/**
 * Compute the deployment plan from filtered snapshot files and prior deployment state.
 * Enforces that `--delete` requires a matching prior deployment manifest and never deletes
 * unmanaged or excluded files.
 *
 * @param {object} params
 * @param {readonly { path: string, size: number, sha256: string }[]} params.files - Filtered sorted snapshot files
 * @param {{ files: readonly { path: string, size: number, sha256: string }[] } | null} params.priorState
 * @param {boolean} params.deleteFlag
 * @param {string[]} params.excludePatterns
 * @param {string} params.target
 * @param {string} params.plugin
 * @param {string} params.destinationKey
 * @param {string} [params.stateReason]
 * @returns {Readonly<{
 *   add: readonly string[],
 *   update: readonly string[],
 *   unchanged: readonly string[],
 *   deletePaths: readonly string[]
 * }>}
 */
export function planDeploy({
  files,
  priorState,
  deleteFlag,
  excludePatterns,
  target,
  plugin,
  destinationKey,
  stateReason,
}) {
  if (deleteFlag && !priorState) {
    const detail =
      stateReason === 'destination_mismatch'
        ? `Prior deployment state for target "${target}" belongs to a different destination or plugin than "${destinationKey}".`
        : `No prior deployment state exists for target "${target}" at "${destinationKey}".`;
    throw new DeployError(
      `Refusing \`--delete\`: ${detail}`,
      {
        code: 'DELETE_REQUIRES_PRIOR_STATE',
        stage: 'plan',
        target,
        plugin,
        hint: `Run \`gutendocs deploy ${target}\` without \`--delete\` first to establish tracked deployment state for this target and destination.`,
      },
    );
  }

  const priorMap = new Map((priorState?.files ?? []).map((f) => [f.path, f]));
  const currentSet = new Set(files.map((f) => f.path));
  const isExcluded = compileExcludeMatcher(excludePatterns);

  /** @type {string[]} */
  const add = [];
  /** @type {string[]} */
  const update = [];
  /** @type {string[]} */
  const unchanged = [];

  for (const file of files) {
    const prior = priorMap.get(file.path);
    if (!prior) {
      add.push(file.path);
    } else if (prior.size !== file.size || prior.sha256 !== file.sha256) {
      update.push(file.path);
    } else {
      unchanged.push(file.path);
    }
  }

  /** @type {string[]} */
  const deletePaths = [];
  if (deleteFlag && priorState) {
    for (const priorFile of priorState.files) {
      if (!currentSet.has(priorFile.path) && !isExcluded(priorFile.path)) {
        deletePaths.push(priorFile.path);
      }
    }
    deletePaths.sort(comparePosixPaths);
  }

  return Object.freeze({
    add: Object.freeze(add),
    update: Object.freeze(update),
    unchanged: Object.freeze(unchanged),
    deletePaths: Object.freeze(deletePaths),
  });
}

/**
 * Orchestrate `gutendocs deploy [target] [--dry-run] [--skip-build] [--delete]`.
 *
 * Execution sequence:
 * 1. Validate target, config, adapter contract, adapter options, destination safety, and `--delete` prior state.
 * 2. Run `build()` once unless `skipBuild` is true.
 * 3. Verify `.gutendocs/` build manifest against resolved `paths.output` (rejecting missing, extra, modified, or preview files).
 * 4. Filter `options.exclude` project-style globs relative to output.
 * 5. Compute validated plan & deletion list (strictly previously deployed files for this target+destination, never excluded or unmanaged).
 * 6. Invoke adapter `deploy({ root, files, options, dryRun, signal, log })` with redacted logging and read-only inputs.
 * 7. Atomically update deployment state ONLY after a completely successful non-dry-run deploy.
 *
 * @param {object} params
 * @param {string} params.projectRoot - Absolute project root path
 * @param {Record<string, unknown>} [params.config] - Parsed gutendocs.json (loaded from projectRoot if omitted)
 * @param {Record<string, string>} [params.paths] - Optional pre-resolved project paths from src/config/
 * @param {string} [params.target='default'] - Target name from `config.deploy`
 * @param {boolean} [params.dryRun=false] - Report planned operations without modifying destination
 * @param {boolean} [params.skipBuild=false] - Skip building and deploy existing verified output
 * @param {boolean} [params.delete=false] - Delete previously deployed files no longer present
 * @param {(ctx: { projectRoot: string, config: Record<string, unknown>, paths: { docs: string, plugins: string, themes: string, blocks: string, output: string }, signal: AbortSignal, log: (msg: string) => void }) => Promise<void>} [params.build] - Build runner invoked once when `!skipBuild`
 * @param {AbortSignal} [params.signal] - Cancellation signal
 * @param {(message: string) => void} [params.log] - Output logger (automatically secret-redacted)
 * @param {{ start?: Function, phase?: Function, update?: Function, done?: Function, interrupt?: Function } | null} [params.progress] - Optional CLI progress reporter
 * @param {string} [params.manifestPath] - Optional override path to build manifest
 * @param {string} [params.stateDir] - Optional override directory for deployment state
 * @param {Record<string, string | undefined>} [params.env=process.env] - Environment variables
 */
export async function deploy(params) {
  const {
    projectRoot,
    config: suppliedConfig,
    paths: suppliedPaths,
    target = 'default',
    dryRun = false,
    skipBuild = false,
    delete: deleteFlag = false,
    build,
    signal: callerSignal,
    log: rawLog,
    progress = null,
    manifestPath,
    stateDir,
    env = process.env,
  } = params;

  const extraSecrets = collectEnvSecrets(env);
  const baseLog = createRedactedLogger(rawLog, extraSecrets);
  const log = progress?.interrupt
    ? (message) => {
        progress.interrupt(() => baseLog(message));
      }
    : baseLog;
  const signal = callerSignal ?? new AbortController().signal;

  if (signal.aborted) {
    throw new DeployError('Deployment aborted before starting.', {
      code: 'DEPLOY_ABORTED',
      stage: 'config',
      target,
      extraSecrets,
    });
  }

  // 1. Validate target, adapter, and destination BEFORE running build
  progress?.start?.('target', 'Validating target');
  const resolved = await resolveDeployTarget({
    projectRoot,
    config: suppliedConfig,
    paths: suppliedPaths,
    target,
    env,
  });

  // Fail fast on --delete without matching prior deployment state before running build
  const priorStateLookup = await readDeployState({
    projectRoot: resolved.projectRoot,
    target: resolved.target,
    plugin: resolved.plugin,
    destinationKey: resolved.destinationKey,
    stateDir,
  });

  if (deleteFlag && !priorStateLookup.matched) {
    planDeploy({
      files: [],
      priorState: null,
      deleteFlag: true,
      excludePatterns: resolved.excludePatterns,
      target: resolved.target,
      plugin: resolved.plugin,
      destinationKey: resolved.destinationKey,
      stateReason: priorStateLookup.reason,
    });
  }
  progress?.done?.();

  // 2. Build once by default unless --skip-build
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
      const effectiveConfig = suppliedConfig ?? (await loadProjectConfig(resolved.projectRoot));
      await build({
        projectRoot: resolved.projectRoot,
        config: effectiveConfig,
        paths: resolved.paths,
        signal,
        log,
        progress,
      });
      buildExecuted = true;
    } catch (err) {
      throw toDeployError(err, {
        code: 'BUILD_FAILED',
        stage: typeof err?.stage === 'string' && err.stage ? err.stage : 'build',
        target: resolved.target,
        plugin: resolved.plugin,
        path: err?.path,
        hint: err?.hint,
        extraSecrets,
      });
    }
  }

  // 3. Verify build manifest against resolved paths.output (including redirects & siteUrl)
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

  // 3.5 Prepare target-specific native redirect rules staging & validate exclusions
  progress?.start?.('plan', 'Planning deployment');
  const desiredNativeFile =
    resolved.resolvedRedirectFormat !== 'html' && snapshot.redirects.length > 0
      ? NATIVE_REDIRECT_FILE_BY_FORMAT[resolved.resolvedRedirectFormat]
      : null;

  const priorManagedRedirectFiles =
    priorStateLookup.matched && priorStateLookup.state
      ? [...priorStateLookup.state.managedRedirectFiles]
      : [];
  const staleManagedRedirectFiles = priorManagedRedirectFiles.filter(
    (p) => p !== desiredNativeFile,
  );

  validateRedirectExclusions({
    redirects: snapshot.redirects,
    nativeRulesPath: desiredNativeFile,
    excludePatterns: resolved.excludePatterns,
    priorManagedRedirectFiles,
    target: resolved.target,
    plugin: resolved.plugin,
  });

  // 4. Filter optional options.exclude before staging so excluded files are never copied into tempDir
  const { included: includedBaseFiles, excluded } = filterExcludedFiles(
    snapshot.files,
    resolved.excludePatterns,
  );

  let stagedSnapshot = null;
  let stagedSnapshotCleaned = false;
  if (desiredNativeFile !== null) {
    const rulesContent =
      resolved.resolvedRedirectFormat === 'htaccess'
        ? generateHtaccess(snapshot.redirects, resolved.siteUrl)
        : generateRedirectsFile(snapshot.redirects, resolved.siteUrl);

    stagedSnapshot = await stageNativeRedirectSnapshot({
      snapshotRoot: snapshot.root,
      snapshotFiles: includedBaseFiles,
      nativeRulesPath: desiredNativeFile,
      content: rulesContent,
      target: resolved.target,
      plugin: resolved.plugin,
    });
  }

  try {
    const effectiveRoot = stagedSnapshot ? stagedSnapshot.root : snapshot.root;
    const filteredFiles = stagedSnapshot ? stagedSnapshot.files : Object.freeze(includedBaseFiles);

    // 5. Compute deployment plan & validated deletion list
    const plan = planDeploy({
      files: filteredFiles,
      priorState: priorStateLookup.state,
      deleteFlag: Boolean(deleteFlag),
      excludePatterns: resolved.excludePatterns,
      target: resolved.target,
      plugin: resolved.plugin,
      destinationKey: resolved.destinationKey,
      stateReason: priorStateLookup.reason,
    });

    // 5.5 Prepare native redirect rules ownership/stale preflight guard
    const priorFileMap = new Map(
      (priorStateLookup.matched && priorStateLookup.state ? priorStateLookup.state.files : []).map(
        (f) => [f.path, f],
      ),
    );
    const priorManagedSet = new Set(priorManagedRedirectFiles);

    const writePaths =
      desiredNativeFile !== null
        ? [
            Object.freeze({
              path: desiredNativeFile,
              priorManagedSha256: priorManagedSet.has(desiredNativeFile)
                ? (priorFileMap.get(desiredNativeFile)?.sha256 ?? null)
                : null,
            }),
          ]
        : [];
    const stalePaths = staleManagedRedirectFiles.map((stalePath) =>
      Object.freeze({
        path: stalePath,
        priorManagedSha256: priorFileMap.get(stalePath)?.sha256 ?? null,
      }),
    );

    // Custom third-party adapters keep v1 context untouched; fail closed on stale managed native rules
    // when --delete is not explicitly requested.
    if (!resolved.builtin && stalePaths.length > 0 && !deleteFlag) {
      const staleList = stalePaths.map((s) => s.path).join(', ');
      throw new DeployError(
        `Stale managed native redirect rules (${staleList}) would remain on target "${resolved.target}".`,
        {
          code: 'STALE_NATIVE_REDIRECTS',
          stage: 'plan',
          target: resolved.target,
          plugin: resolved.plugin,
          path: stalePaths[0].path,
          hint: `Re-run with \`--delete\` if plugin "${resolved.plugin}" supports managed cleanup, or delete ${staleList} manually on the destination.`,
          extraSecrets,
        },
      );
    }

    const redirectRulesGuard = Object.freeze({
      writePaths: Object.freeze(writePaths),
      stalePaths: Object.freeze(stalePaths),
      deleteFlag: Boolean(deleteFlag),
    });

    progress?.done?.();

    // 6. Execute adapter with frozen contract inputs + redacted logger
    const adapterOptions = deepFreezeClone({
      ...resolved.options,
      delete: Boolean(deleteFlag),
    });

    if (signal.aborted) {
      throw new DeployError('Deployment aborted before invoking adapter.', {
        code: 'DEPLOY_ABORTED',
        stage: 'deploy',
        target: resolved.target,
        plugin: resolved.plugin,
        extraSecrets,
      });
    }

    if (dryRun) {
      progress?.start?.('dryRun', `Reviewing changes for ${resolved.target}`);
    } else {
      progress?.start?.('transfer', `Transferring files to ${resolved.target}`);
    }

    let adapterResult;
    try {
      const onProgress =
        progress?.update && !dryRun ? (metric) => progress.update(metric) : undefined;
      const adapterContext = resolved.builtin
        ? {
            root: effectiveRoot,
            files: filteredFiles,
            options: adapterOptions,
            dryRun: Boolean(dryRun),
            signal,
            log,
            deletePaths: plan.deletePaths,
            previousFiles: priorStateLookup.state ? priorStateLookup.state.files : null,
            plan,
            target: resolved.target,
            projectRoot: resolved.projectRoot,
            projectPaths: resolved.paths,
            env,
            redirectRulesGuard,
            ...(onProgress ? { onProgress } : {}),
          }
        : {
            root: effectiveRoot,
            files: filteredFiles,
            options: adapterOptions,
            dryRun: Boolean(dryRun),
            signal,
            log,
          };
      adapterResult = await resolved.adapter.deploy(adapterContext);
    } catch (err) {
      throw toDeployError(err, {
        code: signal.aborted ? 'DEPLOY_ABORTED' : 'DEPLOY_FAILED',
        stage: 'deploy',
        target: resolved.target,
        plugin: resolved.plugin,
        extraSecrets,
      });
    }

    // If adapter returned cleanly while signal was aborted, still treat as aborted & never update state
    if (signal.aborted) {
      const partial = Array.isArray(adapterResult?.affectedFiles) ? adapterResult.affectedFiles : [];
      throw new DeployError('Deployment aborted before completion.', {
        code: 'DEPLOY_ABORTED',
        stage: 'deploy',
        target: resolved.target,
        plugin: resolved.plugin,
        affectedFiles: partial,
        extraSecrets,
      });
    }

    // 7. Update deployment state ONLY after complete non-dry-run success.
    // For additive deploys (!deleteFlag), preserve prior tracked non-excluded files still
    // present on destination so a subsequent `--delete` can still clean them up,
    // while retiring any stale managed redirect files confirmed absent.
    let stateUpdated = false;
    if (!dryRun) {
      const absentStaleSet = new Set(
        Array.isArray(adapterResult?.absentStaleRedirectFiles)
          ? adapterResult.absentStaleRedirectFiles
          : [],
      );
      let nextStateFiles = [...filteredFiles];
      if (!deleteFlag && priorStateLookup.matched && priorStateLookup.state) {
        const currentPaths = new Set(filteredFiles.map((f) => f.path));
        const isExcluded = compileExcludeMatcher(resolved.excludePatterns);
        for (const priorFile of priorStateLookup.state.files) {
          if (
            !currentPaths.has(priorFile.path) &&
            !isExcluded(priorFile.path) &&
            !absentStaleSet.has(priorFile.path)
          ) {
            nextStateFiles.push(priorFile);
          }
        }
        nextStateFiles.sort((a, b) => comparePosixPaths(a.path, b.path));
      }

      const nextManagedRedirectFiles = desiredNativeFile ? [desiredNativeFile] : [];

      await writeDeployState({
        projectRoot: resolved.projectRoot,
        target: resolved.target,
        plugin: resolved.plugin,
        destinationKey: resolved.destinationKey,
        files: nextStateFiles,
        managedRedirectFiles: nextManagedRedirectFiles,
        stateDir,
      });
      stateUpdated = true;
    }

    if (stagedSnapshot) {
      await stagedSnapshot.cleanup();
      stagedSnapshotCleaned = true;
    }
    progress?.done?.();

    return {
      target: resolved.target,
      plugin: resolved.plugin,
      destinationKey: resolved.destinationKey,
      redirectFormat: resolved.resolvedRedirectFormat,
      nativeRedirectFile: desiredNativeFile,
      dryRun: Boolean(dryRun),
      skipBuild: Boolean(skipBuild),
      buildExecuted,
      stateUpdated,
      root: snapshot.root,
      fileCount: filteredFiles.length,
      excludedCount: excluded.length,
      plan,
      result: adapterResult ?? {
        dryRun: Boolean(dryRun),
        added: [...plan.add],
        updated: [...plan.update],
        deleted: [...plan.deletePaths],
        unchanged: [...plan.unchanged],
        affectedFiles: [],
      },
    };
  } finally {
    if (stagedSnapshot && !stagedSnapshotCleaned) {
      await stagedSnapshot.cleanup();
    }
  }
}

export {
  ALL_NATIVE_REDIRECT_FILES,
  ALLOWED_REDIRECT_FORMATS,
  ALLOWED_TARGET_REDIRECTS,
  BUILD_MANIFEST_RELATIVE_PATH,
  BUILTIN_ADAPTERS,
  BUILTIN_ADAPTER_NAMES,
  DEFAULT_PROTECTED_INSTALLER_FILES,
  DEFAULT_REDIRECT_CAPABILITIES,
  DEPLOY_STATE_RELATIVE_DIR,
  DeployError,
  EXPECTED_INSTALLER_CACHE_CONTROL,
  EXPECTED_INSTALLER_CONTENT_TYPE,
  EXPECTED_INSTALLER_XCTO,
  NATIVE_REDIRECT_FILE_BY_FORMAT,
  PROTECTED_HOST_PATHS,
  assertValidAdapterContract,
  buildDefaultNegativeProbePaths,
  collectEnvSecrets,
  compileExcludeMatcher,
  createBuildManifest,
  createRedactedLogger,
  filterExcludedFiles,
  generateHtaccess,
  generateRedirectsFile,
  getAdapterRedirectCapabilities,
  getDeployStatePath,
  hashFileSha256,
  loadAdapter,
  normalizeDeploySiteUrl,
  probeSiteStaticInstallers,
  probeStaticAbsence,
  probeStaticEndpoints,
  readDeployState,
  redactSecrets,
  resolveTargetRedirectFormat,
  stageNativeRedirectSnapshot,
  toDeployError,
  validateDeletePlan,
  validateExcludePatterns,
  validateRedirectExclusions,
  validateStaticScriptBytes,
  verifyBuildManifest,
  verifyDeployDeleteSafety,
  verifyStaticDeliveryGuard,
  writeDeployState,
};
