import { loadConfig } from '../../config/index.js';
import { buildMinimalChildEnv, resolvePlaygroundCliPath } from '../../playground/runner.js';
import {
  ensureProjectWordPressInstall,
  getSharedWordPressCacheRoot,
  inspectProjectWordPressInstall,
  resolveWordPressStorageLayout,
} from '../../playground/wp-install.js';
import { getPlaygroundCacheDir, resolveWordPressVersion } from '../../playground/wp-version.js';
import { COMMAND_HELP_TEXT, hasHelpFlag } from '../help.js';

function createAbortError(cause) {
  const err = new Error('WordPress update aborted.', cause ? { cause } : undefined);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  err.stage = 'wordpress';
  return err;
}

export function parseUpdateWordPressArgs(args = []) {
  let quiet = false;
  for (const arg of args) {
    if (arg === '-q' || arg === '--quiet') {
      quiet = true;
    } else {
      const err = new Error(`Unknown option for "update-wordpress": ${arg}`);
      err.stage = 'cli';
      err.hint = 'Usage: gutendocs update-wordpress [-q|--quiet]';
      throw err;
    }
  }
  return { quiet };
}

export async function runUpdateWordPressCommand({
  args = [],
  cwd = process.cwd(),
  stdout = process.stdout,
  progress = null,
  signal = undefined,
  fetchImpl = globalThis.fetch,
  cacheDir = getPlaygroundCacheDir(),
  sharedCacheRoot = getSharedWordPressCacheRoot(),
  playgroundCliPath = null,
  installHandler = null,
} = {}) {
  if (hasHelpFlag(args)) {
    stdout.write(COMMAND_HELP_TEXT['update-wordpress']);
    return null;
  }
  parseUpdateWordPressArgs(args);

  const config = loadConfig(cwd);
  const storage = config.wordpressStorage ?? 'shared';

  progress?.heading?.({ command: 'update-wordpress', title: config.title });
  if (signal?.aborted) throw createAbortError(signal.reason);

  // Remember previously installed version when using project-local storage
  let previousVersion = null;
  if (storage === 'project') {
    const projectLayout = resolveWordPressStorageLayout(config.projectRoot, {
      storage: 'project',
      sharedCacheRoot,
    });
    previousVersion = inspectProjectWordPressInstall(projectLayout, null).installedVersion;
  }

  const versionInfo = await resolveWordPressVersion(config.wordpress, {
    fetchImpl,
    cacheDir,
    forceRefresh: true,
    useCache: true,
    progress,
    signal,
  });
  if (signal?.aborted) throw createAbortError(signal.reason);

  const targetLayout = resolveWordPressStorageLayout(config.projectRoot, {
    storage,
    wpVersion: versionInfo.resolved,
    sharedCacheRoot,
  });
  const preCheck = inspectProjectWordPressInstall(targetLayout, versionInfo.resolved);

  progress?.start?.(
    'wordpress',
    preCheck.valid
      ? `Verifying WordPress ${versionInfo.resolved}`
      : `Installing WordPress ${versionInfo.resolved}`,
  );

  const installer = installHandler ?? ensureProjectWordPressInstall;
  const result = await installer({
    projectRoot: config.projectRoot,
    wpVersion: versionInfo.resolved,
    storage,
    sharedCacheRoot,
    playgroundCliPath: playgroundCliPath ?? resolvePlaygroundCliPath(),
    childEnv: buildMinimalChildEnv(),
    cacheDir,
    cachedZip: versionInfo.cachedZip,
    progress,
    signal,
  });

  progress?.done?.(
    result.installed
      ? `WordPress ${result.wordpressVersion} installed`
      : `WordPress ${result.wordpressVersion} is up to date`,
  );

  const storageLabel = storage === 'shared' ? 'shared cache' : 'project-local';
  if (result.installed) {
    const upgradeSuffix = previousVersion && previousVersion !== result.wordpressVersion
      ? ` (was ${previousVersion})`
      : '';
    stdout.write(`WordPress updated to ${result.wordpressVersion}${upgradeSuffix} (${storageLabel})\n`);
  } else {
    stdout.write(`WordPress ${result.wordpressVersion} is already up to date (${storageLabel})\n`);
  }
  if (config.wordpress !== 'latest') {
    stdout.write(`Note: "wordpress" is pinned to "${config.wordpress}" in gutendocs.json.\n`);
  }

  return {
    wordpressVersion: result.wordpressVersion,
    installed: result.installed,
    storage,
    pinned: config.wordpress !== 'latest',
  };
}
