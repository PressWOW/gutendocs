import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import folderAdapter from './adapters/folder.js';
import rsyncAdapter from './adapters/rsync.js';
import sftpAdapter from './adapters/sftp.js';
import { DeployError } from './errors.js';
import { assertValidSlug, isSameOrInside } from './safety.js';

export const BUILTIN_ADAPTERS = Object.freeze({
  folder: folderAdapter,
  rsync: rsyncAdapter,
  sftp: sftpAdapter,
});

export const BUILTIN_ADAPTER_NAMES = Object.freeze(Object.keys(BUILTIN_ADAPTERS));

/**
 * Check if `deploy-plugins/` contains a directory or file colliding with `pluginSlug` (case-insensitively).
 *
 * @param {string} deployPluginsDir
 * @param {string} pluginSlug
 * @returns {Promise<string | null>} Matching entry name if found, else null
 */
async function findCollisionInDeployPlugins(deployPluginsDir, pluginSlug) {
  let entries;
  try {
    entries = await fs.readdir(deployPluginsDir);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }

  const lowered = pluginSlug.toLowerCase();
  for (const name of entries) {
    if (name.toLowerCase() === lowered) {
      return name;
    }
  }
  return null;
}

/**
 * Validate that a loaded deploy plugin module conforms to the Gutendocs deploy plugin v1 contract.
 *
 * @param {unknown} adapter
 * @param {object} context
 * @param {string} context.slug
 * @param {string} context.sourcePath
 * @param {string} [context.target]
 */
export function assertValidAdapterContract(adapter, { slug, sourcePath, target }) {
  if (!adapter || typeof adapter !== 'object' || Array.isArray(adapter)) {
    throw new DeployError(
      `Deploy plugin "${slug}" at "${sourcePath}" must have a default object export.`,
      {
        code: 'INVALID_PLUGIN_CONTRACT',
        stage: 'resolve',
        target,
        plugin: slug,
        path: sourcePath,
        hint: 'Export default { version: 1, validate(options) {}, async deploy(ctx) {} }.',
      },
    );
  }

  const candidate = /** @type {Record<string, unknown>} */ (adapter);

  if (candidate.version !== 1) {
    throw new DeployError(
      `Deploy plugin "${slug}" at "${sourcePath}" has unsupported version "${String(candidate.version)}" (expected 1).`,
      {
        code: 'UNSUPPORTED_PLUGIN_VERSION',
        stage: 'resolve',
        target,
        plugin: slug,
        path: sourcePath,
      },
    );
  }

  if (typeof candidate.validate !== 'function') {
    throw new DeployError(
      `Deploy plugin "${slug}" at "${sourcePath}" is missing required validate(options) function.`,
      {
        code: 'INVALID_PLUGIN_CONTRACT',
        stage: 'resolve',
        target,
        plugin: slug,
        path: sourcePath,
      },
    );
  }

  if (typeof candidate.deploy !== 'function') {
    throw new DeployError(
      `Deploy plugin "${slug}" at "${sourcePath}" is missing required deploy(context) function.`,
      {
        code: 'INVALID_PLUGIN_CONTRACT',
        stage: 'resolve',
        target,
        plugin: slug,
        path: sourcePath,
      },
    );
  }
}

/**
 * Resolve a deploy adapter by slug: built-in (`folder`, `rsync`, `sftp`) from `src/deploy/`
 * or an explicitly named user ESM plugin at `<projectRoot>/deploy-plugins/<slug>/index.mjs`.
 * Rejects name collisions with built-ins and rejects symlink/path escapes outside `deploy-plugins/`.
 *
 * @param {object} params
 * @param {string} params.projectRoot - Absolute project root
 * @param {string} params.slug - Adapter slug
 * @param {string} [params.target] - Target name for error context
 * @returns {Promise<{ slug: string, builtin: boolean, sourcePath: string, adapter: { version: 1, validate: Function, deploy: Function, resolveDestinationKey?: Function } }>}
 */
export async function loadAdapter({ projectRoot, slug, target }) {
  const validSlug = assertValidSlug(slug, 'deploy plugin slug', 'resolve');
  const realProjectRoot = await fs.realpath(projectRoot);
  const deployPluginsDir = path.join(realProjectRoot, 'deploy-plugins');

  // Check for name collisions between deploy-plugins/<slug> and built-in adapters
  const isBuiltin = Object.prototype.hasOwnProperty.call(BUILTIN_ADAPTERS, validSlug);
  const collision = await findCollisionInDeployPlugins(deployPluginsDir, validSlug);

  if (isBuiltin) {
    if (collision !== null) {
      throw new DeployError(
        `Deploy plugin name collision: user plugin "deploy-plugins/${collision}" conflicts with built-in adapter "${validSlug}".`,
        {
          code: 'PLUGIN_NAME_COLLISION',
          stage: 'resolve',
          target,
          plugin: validSlug,
          path: path.join(deployPluginsDir, collision),
          hint: `Rename "deploy-plugins/${collision}" to a distinct slug (built-in names are: ${BUILTIN_ADAPTER_NAMES.join(', ')}).`,
        },
      );
    }

    return {
      slug: validSlug,
      builtin: true,
      sourcePath: `builtin:${validSlug}`,
      adapter: BUILTIN_ADAPTERS[/** @type {keyof typeof BUILTIN_ADAPTERS} */ (validSlug)],
    };
  }

  // User plugin resolution under deploy-plugins/<slug>/index.mjs
  let realPluginsDir;
  try {
    const dirStat = await fs.lstat(deployPluginsDir);
    if (dirStat.isSymbolicLink()) {
      throw new DeployError(
        `Refusing to load deploy plugin "${validSlug}" because "deploy-plugins/" is a symbolic link.`,
        {
          code: 'PLUGIN_PATH_ESCAPE',
          stage: 'resolve',
          target,
          plugin: validSlug,
          path: deployPluginsDir,
        },
      );
    }
    realPluginsDir = await fs.realpath(deployPluginsDir);
  } catch (err) {
    if (err instanceof DeployError) {
      throw err;
    }
    if (err && err.code === 'ENOENT') {
      throw new DeployError(
        `Unknown deploy plugin "${validSlug}": not a built-in adapter (${BUILTIN_ADAPTER_NAMES.join(', ')}) and "deploy-plugins/${validSlug}/index.mjs" was not found.`,
        {
          code: 'PLUGIN_NOT_FOUND',
          stage: 'resolve',
          target,
          plugin: validSlug,
          path: path.join(deployPluginsDir, validSlug, 'index.mjs'),
          hint: `Use a built-in plugin (${BUILTIN_ADAPTER_NAMES.join(', ')}) or create "deploy-plugins/${validSlug}/index.mjs".`,
        },
      );
    }
    throw err;
  }

  if (!isSameOrInside(realPluginsDir, realProjectRoot)) {
    throw new DeployError(`"deploy-plugins/" resolves outside the project root.`, {
      code: 'PLUGIN_PATH_ESCAPE',
      stage: 'resolve',
      target,
      plugin: validSlug,
      path: realPluginsDir,
    });
  }

  const pluginDir = path.join(realPluginsDir, validSlug);
  const entryPath = path.join(pluginDir, 'index.mjs');

  let realPluginDir;
  let realEntryPath;
  try {
    const pluginDirLstat = await fs.lstat(pluginDir);
    if (pluginDirLstat.isSymbolicLink()) {
      throw new DeployError(
        `Refusing to load deploy plugin "${validSlug}": plugin directory is a symbolic link.`,
        {
          code: 'PLUGIN_PATH_ESCAPE',
          stage: 'resolve',
          target,
          plugin: validSlug,
          path: pluginDir,
        },
      );
    }
    realPluginDir = await fs.realpath(pluginDir);

    const entryLstat = await fs.lstat(entryPath);
    if (entryLstat.isSymbolicLink()) {
      throw new DeployError(
        `Refusing to load deploy plugin "${validSlug}": "index.mjs" is a symbolic link.`,
        {
          code: 'PLUGIN_PATH_ESCAPE',
          stage: 'resolve',
          target,
          plugin: validSlug,
          path: entryPath,
        },
      );
    }
    if (!entryLstat.isFile()) {
      throw new DeployError(`Deploy plugin entry "${entryPath}" is not a regular file.`, {
        code: 'PLUGIN_NOT_FOUND',
        stage: 'resolve',
        target,
        plugin: validSlug,
        path: entryPath,
      });
    }
    realEntryPath = await fs.realpath(entryPath);
  } catch (err) {
    if (err instanceof DeployError) {
      throw err;
    }
    if (err && err.code === 'ENOENT') {
      throw new DeployError(
        `Deploy plugin "${validSlug}" not found at "deploy-plugins/${validSlug}/index.mjs".`,
        {
          code: 'PLUGIN_NOT_FOUND',
          stage: 'resolve',
          target,
          plugin: validSlug,
          path: entryPath,
          hint: `Create "deploy-plugins/${validSlug}/index.mjs" or choose a built-in plugin (${BUILTIN_ADAPTER_NAMES.join(', ')}).`,
        },
      );
    }
    throw err;
  }

  if (!isSameOrInside(realPluginDir, realPluginsDir) || !isSameOrInside(realEntryPath, realPluginDir)) {
    throw new DeployError(
      `Deploy plugin "${validSlug}" resolves outside "deploy-plugins/${validSlug}".`,
      {
        code: 'PLUGIN_PATH_ESCAPE',
        stage: 'resolve',
        target,
        plugin: validSlug,
        path: realEntryPath,
      },
    );
  }

  let mod;
  try {
    mod = await import(pathToFileURL(realEntryPath).href);
  } catch (err) {
    throw new DeployError(
      `Failed to load deploy plugin "${validSlug}" from "${realEntryPath}": ${err instanceof Error ? err.message : String(err)}`,
      {
        code: 'PLUGIN_LOAD_ERROR',
        stage: 'resolve',
        target,
        plugin: validSlug,
        path: realEntryPath,
        cause: err,
      },
    );
  }

  const adapter = mod?.default;
  assertValidAdapterContract(adapter, { slug: validSlug, sourcePath: realEntryPath, target });

  return {
    slug: validSlug,
    builtin: false,
    sourcePath: realEntryPath,
    adapter,
  };
}
