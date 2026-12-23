import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { JsonParseError, parseStrictJson } from './json.js';

export const CONFIG_FILENAME = 'gutendocs.json';

export const DEFAULT_PATHS = Object.freeze({
  docs: 'docs',
  plugins: 'plugins',
  themes: 'themes',
  blocks: 'blocks',
  output: 'dist',
});

export const ALLOWED_TOP_LEVEL_KEYS = Object.freeze([
  'version',
  'title',
  'wordpress',
  'theme',
  'paths',
  'postTypes',
  'deploy',
]);

export const ALLOWED_PATH_KEYS = Object.freeze([
  'docs',
  'plugins',
  'themes',
  'blocks',
  'output',
]);

export const RESERVED_FOLDER_SLUGS = new Set(['pages', 'page', 'posts', 'post']);

export const RESERVED_WP_POST_TYPES = new Set([
  'post',
  'posts',
  'page',
  'pages',
  'attachment',
  'revision',
  'nav_menu_item',
  'custom_css',
  'customize_changeset',
  'oembed_cache',
  'user_request',
  'wp_block',
  'wp_template',
  'wp_template_part',
  'wp_global_styles',
  'wp_navigation',
  'wp_font_family',
  'wp_font_face',
]);

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const WP_TYPE_RE = /^[a-z0-9][a-z0-9_-]{0,19}$/;
const EXACT_WP_VERSION_RE = /^\d+\.\d+(?:\.\d+)?$/;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:/;
const UNC_OR_ROOT_RE = /^(?:[\\/]|\\\\)/;

export class ConfigError extends Error {
  constructor(message, { stage = 'config', key = null, path: filePath = null, hint = null } = {}) {
    super(message);
    this.name = 'ConfigError';
    this.stage = stage;
    this.key = key;
    this.path = filePath;
    this.hint = hint;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Check whether a string is an exact stable WordPress release number (e.g. "6.8" or "6.8.1").
 *
 * @param {string} value
 * @returns {boolean}
 */
export function isValidExactWordPressVersion(value) {
  return typeof value === 'string' && EXACT_WP_VERSION_RE.test(value);
}

/**
 * Resolve a path that may contain missing leaf segments AND/OR dangling symlinks.
 * Walks segment-by-segment using lstatSync/readlinkSync so even dangling symlinks
 * pointing outside the project root are resolved to their true target instead of being skipped.
 *
 * @param {string} baseDir
 * @param {string[]} relSegments
 * @param {string} key
 * @param {string} rawValue
 * @param {string} configPath
 * @returns {string}
 */
function resolveRealPathInspectingSymlinks(baseDir, relSegments, key, rawValue, configPath) {
  let current = path.resolve(baseDir);
  const queue = [...relSegments];
  let symlinkHops = 0;

  while (queue.length > 0) {
    const seg = queue.shift();
    if (!seg || seg === '.') continue;
    const candidate = path.resolve(current, seg);

    let stat;
    try {
      stat = lstatSync(candidate);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        current = candidate;
        continue;
      }
      throw err;
    }

    if (stat.isSymbolicLink()) {
      symlinkHops += 1;
      if (symlinkHops > 40) {
        throw new ConfigError(
          `Invalid paths.${key} ("${rawValue}"): too many symbolic link levels (possible loop).`,
          {
            key: `paths.${key}`,
            path: configPath,
            hint: `Point paths.${key} to a real directory inside the project root.`,
          },
        );
      }
      const linkTarget = readlinkSync(candidate);
      const resolvedTarget = path.resolve(path.dirname(candidate), linkTarget);
      const rootPrefix = path.parse(resolvedTarget).root;
      const targetRest = resolvedTarget
        .slice(rootPrefix.length)
        .split(path.sep)
        .filter(Boolean);
      current = rootPrefix;
      queue.unshift(...targetRest);
    } else {
      current = candidate;
    }
  }

  return current;
}

function resolveRealPathWithMissingLeaves(targetAbsPath) {
  const missingSegments = [];
  let cursor = path.resolve(targetAbsPath);
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    missingSegments.unshift(path.basename(cursor));
    cursor = parent;
  }
  const realBase = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return missingSegments.length > 0 ? path.join(realBase, ...missingSegments) : realBase;
}

/**
 * Check whether pathA is equal to or inside pathB (case-folded POSIX comparison).
 *
 * @param {string} relA
 * @param {string} relB
 * @returns {boolean}
 */
function isSameOrNestedRel(relA, relB) {
  const a = relA.toLowerCase();
  const b = relB.toLowerCase();
  return a === b || a.startsWith(`${b}/`);
}

/**
 * Check whether two relative paths overlap in either direction (equal, inside, or containing).
 *
 * @param {string} relA
 * @param {string} relB
 * @returns {boolean}
 */
function pathsOverlapRel(relA, relB) {
  return isSameOrNestedRel(relA, relB) || isSameOrNestedRel(relB, relA);
}

/**
 * Check whether two absolute paths overlap in either direction (case-folded).
 *
 * @param {string} absA
 * @param {string} absB
 * @returns {boolean}
 */
function pathsOverlapAbs(absA, absB) {
  const normA = path.resolve(absA).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const normB = path.resolve(absB).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return normA === normB || normA.startsWith(`${normB}/`) || normB.startsWith(`${normA}/`);
}

/**
 * Validate a single relative directory string from paths.<key>.
 *
 * @param {string} key
 * @param {unknown} rawValue
 * @param {string} configPath
 * @returns {string} normalized POSIX relative path without leading/trailing slashes
 */
function validateRelativePathString(key, rawValue, configPath) {
  const fullKey = `paths.${key}`;
  if (typeof rawValue !== 'string' || rawValue.trim().length === 0) {
    throw new ConfigError(`Invalid ${fullKey}: expected a nonblank relative directory path.`, {
      key: fullKey,
      path: configPath,
      hint: `Set "${key}" to a relative path inside the project root, such as "${DEFAULT_PATHS[key]}".`,
    });
  }
  if (rawValue !== rawValue.trim() || rawValue.includes('\0')) {
    throw new ConfigError(
      `Invalid ${fullKey} ("${rawValue}"): path must not contain leading/trailing whitespace or null bytes.`,
      {
        key: fullKey,
        path: configPath,
        hint: `Use a clean relative path such as "${DEFAULT_PATHS[key]}".`,
      },
    );
  }
  if (WINDOWS_DRIVE_RE.test(rawValue) || UNC_OR_ROOT_RE.test(rawValue) || path.isAbsolute(rawValue)) {
    throw new ConfigError(
      `Invalid ${fullKey} ("${rawValue}"): absolute, drive-qualified, and UNC paths are not allowed.`,
      {
        key: fullKey,
        path: configPath,
        hint: `Use a relative directory path inside the project root, such as "${DEFAULT_PATHS[key]}".`,
      },
    );
  }
  if (rawValue.includes('\\')) {
    throw new ConfigError(
      `Invalid ${fullKey} ("${rawValue}"): use forward slashes ("/") for portable relative paths.`,
      {
        key: fullKey,
        path: configPath,
        hint: `Replace backslashes with "/" in ${fullKey}.`,
      },
    );
  }

  const rawSegments = rawValue.split('/');
  const cleanSegments = [];
  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i];
    if (seg === '') {
      // Allow trailing slash(es) like "docs/", reject leading/double slashes.
      if (i === rawSegments.length - 1) {
        continue;
      }
      throw new ConfigError(
        `Invalid ${fullKey} ("${rawValue}"): path must not contain empty segments.`,
        {
          key: fullKey,
          path: configPath,
          hint: `Remove duplicate slashes from ${fullKey}.`,
        },
      );
    }
    if (seg === '..') {
      throw new ConfigError(
        `Invalid ${fullKey} ("${rawValue}"): path traversal ("..") is not allowed.`,
        {
          key: fullKey,
          path: configPath,
          hint: `Choose a directory inside the project root without ".." segments.`,
        },
      );
    }
    if (seg === '.') {
      continue;
    }
    cleanSegments.push(seg);
  }

  if (cleanSegments.length === 0) {
    throw new ConfigError(
      `Invalid ${fullKey} ("${rawValue}"): path must not resolve to the project root itself.`,
      {
        key: fullKey,
        path: configPath,
        hint: `Choose a subdirectory such as "${DEFAULT_PATHS[key]}".`,
      },
    );
  }

  return cleanSegments.join('/');
}

/**
 * Resolve and validate optional `paths` overrides merged with defaults.
 *
 * @param {unknown} rawPaths
 * @param {string} projectRoot
 * @param {string} configPath
 * @returns {{ relative: Record<string, string>, absolute: Record<string, string>, realProjectRoot: string }}
 */
export function resolveProjectPaths(rawPaths, projectRoot, configPath = path.join(projectRoot, CONFIG_FILENAME)) {
  const absProjectRoot = path.resolve(projectRoot);
  const realProjectRoot = existsSync(absProjectRoot)
    ? realpathSync(absProjectRoot)
    : absProjectRoot;

  if (rawPaths !== undefined && !isPlainObject(rawPaths)) {
    throw new ConfigError('Invalid "paths": expected an object mapping path keys to relative directories.', {
      key: 'paths',
      path: configPath,
      hint: `Allowed keys in "paths": ${ALLOWED_PATH_KEYS.join(', ')}.`,
    });
  }

  if (rawPaths) {
    for (const key of Object.keys(rawPaths)) {
      if (!ALLOWED_PATH_KEYS.includes(key)) {
        throw new ConfigError(`Unknown key "paths.${key}" in ${CONFIG_FILENAME}.`, {
          key: `paths.${key}`,
          path: configPath,
          hint: `Allowed keys in "paths": ${ALLOWED_PATH_KEYS.join(', ')}.`,
        });
      }
    }
  }

  const relative = {};
  const absolute = {};
  const resolvedReal = {};

  for (const key of ALLOWED_PATH_KEYS) {
    const rawValue = rawPaths && Object.prototype.hasOwnProperty.call(rawPaths, key)
      ? rawPaths[key]
      : DEFAULT_PATHS[key];
    const rel = validateRelativePathString(key, rawValue, configPath);
    const realPath = resolveRealPathInspectingSymlinks(
      realProjectRoot,
      rel.split('/'),
      key,
      rawValue,
      configPath,
    );

    // Ensure realPath is strictly inside realProjectRoot (catches symlink escapes through existing parents)
    const relFromRealRoot = path.relative(realProjectRoot, realPath);
    if (
      relFromRealRoot === '' ||
      relFromRealRoot === '.' ||
      relFromRealRoot.startsWith('..') ||
      path.isAbsolute(relFromRealRoot)
    ) {
      throw new ConfigError(
        `Invalid paths.${key} ("${rawValue}"): resolved path escapes the project root via symlink or parent.`,
        {
          key: `paths.${key}`,
          path: configPath,
          hint: `Point paths.${key} to a directory whose ancestors stay inside the project root.`,
        },
      );
    }

    // Reject overlap with .git or .gutendocs
    for (const reservedDir of ['.git', '.gutendocs']) {
      const reservedReal = resolveRealPathWithMissingLeaves(path.join(realProjectRoot, reservedDir));
      if (pathsOverlapRel(rel, reservedDir) || pathsOverlapAbs(realPath, reservedReal)) {
        throw new ConfigError(
          `Invalid paths.${key} ("${rawValue}"): path must not overlap with reserved directory "${reservedDir}/".`,
          {
            key: `paths.${key}`,
            path: configPath,
            hint: `Choose a directory outside "${reservedDir}/".`,
          },
        );
      }
    }

    relative[key] = rel;
    absolute[key] = realPath;
    resolvedReal[key] = realPath;
  }

  // Check case-folded collisions between any two configured paths (both relative and realpath-resolved)
  for (let i = 0; i < ALLOWED_PATH_KEYS.length; i += 1) {
    for (let j = i + 1; j < ALLOWED_PATH_KEYS.length; j += 1) {
      const keyA = ALLOWED_PATH_KEYS[i];
      const keyB = ALLOWED_PATH_KEYS[j];
      const sameRel = relative[keyA].toLowerCase() === relative[keyB].toLowerCase();
      const sameReal =
        resolvedReal[keyA].replace(/\\/g, '/').toLowerCase() ===
        resolvedReal[keyB].replace(/\\/g, '/').toLowerCase();
      if (sameRel || sameReal) {
        throw new ConfigError(
          `Path collision between paths.${keyA} ("${relative[keyA]}") and paths.${keyB} ("${relative[keyB]}").`,
          {
            key: `paths.${keyB}`,
            path: configPath,
            hint: `Assign distinct directories to paths.${keyA} and paths.${keyB}.`,
          },
        );
      }
    }
  }

  // Reject output equal to, inside, or containing any input directory (including deploy-plugins/)
  const inputDirs = [
    { key: 'paths.docs', rel: relative.docs, real: resolvedReal.docs },
    { key: 'paths.plugins', rel: relative.plugins, real: resolvedReal.plugins },
    { key: 'paths.themes', rel: relative.themes, real: resolvedReal.themes },
    { key: 'paths.blocks', rel: relative.blocks, real: resolvedReal.blocks },
    {
      key: 'deploy-plugins',
      rel: 'deploy-plugins',
      real: resolveRealPathWithMissingLeaves(path.join(realProjectRoot, 'deploy-plugins')),
    },
  ];

  for (const input of inputDirs) {
    if (
      pathsOverlapRel(relative.output, input.rel) ||
      pathsOverlapAbs(resolvedReal.output, input.real)
    ) {
      throw new ConfigError(
        `Invalid paths.output ("${relative.output}"): output directory overlaps with ${input.key} ("${input.rel}").`,
        {
          key: 'paths.output',
          path: configPath,
          hint: `Keep paths.output disjoint from all input directories (docs, plugins, themes, blocks, deploy-plugins).`,
        },
      );
    }
  }

  return {
    relative,
    absolute,
    realProjectRoot,
  };
}

/**
 * Validate a parsed gutendocs.json object and resolve all defaults and project paths.
 *
 * @param {unknown} rawConfig
 * @param {{ projectRoot: string, configPath?: string }} options
 */
export function validateConfig(rawConfig, { projectRoot, configPath } = {}) {
  if (!projectRoot || typeof projectRoot !== 'string') {
    throw new ConfigError('validateConfig requires a projectRoot string.');
  }
  const resolvedConfigPath = configPath ?? path.join(path.resolve(projectRoot), CONFIG_FILENAME);

  if (!isPlainObject(rawConfig)) {
    throw new ConfigError(`${CONFIG_FILENAME} must contain a JSON object at the top level.`, {
      path: resolvedConfigPath,
      hint: 'Wrap configuration fields in a JSON object: { "version": 1, "title": "My Docs" }.',
    });
  }

  for (const key of Object.keys(rawConfig)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.includes(key)) {
      throw new ConfigError(`Unknown configuration key "${key}" in ${CONFIG_FILENAME}.`, {
        key,
        path: resolvedConfigPath,
        hint: `Allowed top-level keys: ${ALLOWED_TOP_LEVEL_KEYS.join(', ')}.`,
      });
    }
  }

  if (rawConfig.version !== 1) {
    throw new ConfigError(
      `Unsupported or missing "version" (${JSON.stringify(rawConfig.version)}) in ${CONFIG_FILENAME}.`,
      {
        key: 'version',
        path: resolvedConfigPath,
        hint: 'Set "version": 1.',
      },
    );
  }

  if (typeof rawConfig.title !== 'string' || rawConfig.title.trim().length === 0) {
    throw new ConfigError(`Invalid or missing "title" in ${CONFIG_FILENAME}: expected a nonblank string.`, {
      key: 'title',
      path: resolvedConfigPath,
      hint: 'Set "title" to a nonblank string, e.g. "Docs".',
    });
  }
  const title = rawConfig.title.trim();

  // wordpress
  let wordpress = 'latest';
  if (rawConfig.wordpress !== undefined) {
    if (typeof rawConfig.wordpress !== 'string') {
      throw new ConfigError('Invalid "wordpress": expected "latest" or an exact stable version string.', {
        key: 'wordpress',
        path: resolvedConfigPath,
        hint: 'Use "latest" or an exact release like "6.8.1".',
      });
    }
    if (rawConfig.wordpress !== 'latest' && !isValidExactWordPressVersion(rawConfig.wordpress)) {
      throw new ConfigError(
        `Invalid "wordpress" version "${rawConfig.wordpress}": expected "latest" or an exact stable release number.`,
        {
          key: 'wordpress',
          path: resolvedConfigPath,
          hint: 'Use "latest" or an exact stable WordPress version like "6.8.1".',
        },
      );
    }
    wordpress = rawConfig.wordpress;
  }

  // theme
  let theme = 'gutendocs';
  if (rawConfig.theme !== undefined) {
    if (typeof rawConfig.theme !== 'string' || !SLUG_RE.test(rawConfig.theme)) {
      throw new ConfigError(
        `Invalid "theme" (${JSON.stringify(rawConfig.theme)}): expected a lowercase slug.`,
        {
          key: 'theme',
          path: resolvedConfigPath,
          hint: 'Use "gutendocs" or a lowercase theme folder slug inside your configured themes directory.',
        },
      );
    }
    theme = rawConfig.theme;
  }

  // postTypes
  const postTypes = {};
  if (rawConfig.postTypes !== undefined) {
    if (!isPlainObject(rawConfig.postTypes)) {
      throw new ConfigError('Invalid "postTypes": expected an object mapping folder slugs to definitions.', {
        key: 'postTypes',
        path: resolvedConfigPath,
        hint: 'Define custom post types as { "guides": { "type": "guide", "label": "Guides" } }.',
      });
    }
    const usedWpTypes = new Set();
    for (const [folderSlug, def] of Object.entries(rawConfig.postTypes)) {
      const entryKey = `postTypes.${folderSlug}`;
      if (!SLUG_RE.test(folderSlug)) {
        throw new ConfigError(
          `Invalid post type folder key "${folderSlug}": use lowercase ASCII letters, digits, and interior hyphens.`,
          {
            key: entryKey,
            path: resolvedConfigPath,
            hint: 'Rename the folder key to a lowercase slug such as "guides" or "api-reference".',
          },
        );
      }
      if (RESERVED_FOLDER_SLUGS.has(folderSlug)) {
        throw new ConfigError(
          `Reserved post type folder name "${folderSlug}" cannot be redefined in "postTypes".`,
          {
            key: entryKey,
            path: resolvedConfigPath,
            hint: '"pages" and "posts" are built-in content folders; choose a different folder name.',
          },
        );
      }
      if (!isPlainObject(def)) {
        throw new ConfigError(`Invalid ${entryKey}: expected an object with "type" and "label".`, {
          key: entryKey,
          path: resolvedConfigPath,
          hint: 'Provide { "type": "...", "label": "...", "hierarchical": false }.',
        });
      }
      for (const prop of Object.keys(def)) {
        if (prop !== 'type' && prop !== 'label' && prop !== 'hierarchical') {
          throw new ConfigError(`Unknown key "${entryKey}.${prop}" in ${CONFIG_FILENAME}.`, {
            key: `${entryKey}.${prop}`,
            path: resolvedConfigPath,
            hint: 'Allowed fields for a postType entry: type, label, hierarchical.',
          });
        }
      }
      if (typeof def.type !== 'string' || !WP_TYPE_RE.test(def.type)) {
        throw new ConfigError(
          `Invalid ${entryKey}.type (${JSON.stringify(def.type)}): must be 1-20 lowercase ASCII letters, digits, underscores, or hyphens.`,
          {
            key: `${entryKey}.type`,
            path: resolvedConfigPath,
            hint: 'Use a WordPress-compatible post type slug such as "guide".',
          },
        );
      }
      if (RESERVED_WP_POST_TYPES.has(def.type)) {
        throw new ConfigError(
          `Reserved WordPress post type "${def.type}" cannot be used in ${entryKey}.type.`,
          {
            key: `${entryKey}.type`,
            path: resolvedConfigPath,
            hint: 'Choose a custom WordPress post type key that does not collide with core types.',
          },
        );
      }
      if (usedWpTypes.has(def.type)) {
        throw new ConfigError(
          `Duplicate WordPress post type "${def.type}" in ${entryKey}.type.`,
          {
            key: `${entryKey}.type`,
            path: resolvedConfigPath,
            hint: 'Assign a unique WordPress "type" to each custom postTypes entry.',
          },
        );
      }
      usedWpTypes.add(def.type);

      if (typeof def.label !== 'string' || def.label.trim().length === 0) {
        throw new ConfigError(`Invalid ${entryKey}.label: expected a nonblank string.`, {
          key: `${entryKey}.label`,
          path: resolvedConfigPath,
          hint: 'Set "label" to a human-readable plural label such as "Guides".',
        });
      }
      if (def.hierarchical !== undefined && typeof def.hierarchical !== 'boolean') {
        throw new ConfigError(`Invalid ${entryKey}.hierarchical: expected a boolean.`, {
          key: `${entryKey}.hierarchical`,
          path: resolvedConfigPath,
          hint: 'Set "hierarchical" to true or false (or omit it to default to false).',
        });
      }

      postTypes[folderSlug] = {
        folder: folderSlug,
        type: def.type,
        label: def.label.trim(),
        hierarchical: def.hierarchical === true,
      };
    }
  }

  // deploy
  const deploy = {};
  if (rawConfig.deploy !== undefined) {
    if (!isPlainObject(rawConfig.deploy)) {
      throw new ConfigError('Invalid "deploy": expected an object mapping target names to adapter configs.', {
        key: 'deploy',
        path: resolvedConfigPath,
        hint: 'Define deploy targets as { "default": { "plugin": "folder", "options": { "path": "../site" } } }.',
      });
    }
    for (const [targetName, targetDef] of Object.entries(rawConfig.deploy)) {
      const targetKey = `deploy.${targetName}`;
      if (!SLUG_RE.test(targetName)) {
        throw new ConfigError(
          `Invalid deploy target name "${targetName}": use lowercase ASCII letters, digits, and interior hyphens.`,
          {
            key: targetKey,
            path: resolvedConfigPath,
            hint: 'Rename the target to a lowercase slug such as "default" or "live".',
          },
        );
      }
      if (!isPlainObject(targetDef)) {
        throw new ConfigError(`Invalid ${targetKey}: expected an object with "plugin" and "options".`, {
          key: targetKey,
          path: resolvedConfigPath,
          hint: 'Provide { "plugin": "folder", "options": {} }.',
        });
      }
      for (const prop of Object.keys(targetDef)) {
        if (prop !== 'plugin' && prop !== 'options') {
          throw new ConfigError(`Unknown key "${targetKey}.${prop}" in ${CONFIG_FILENAME}.`, {
            key: `${targetKey}.${prop}`,
            path: resolvedConfigPath,
            hint: 'Allowed fields for a deploy target: plugin, options.',
          });
        }
      }
      if (typeof targetDef.plugin !== 'string' || !SLUG_RE.test(targetDef.plugin)) {
        throw new ConfigError(
          `Invalid ${targetKey}.plugin (${JSON.stringify(targetDef.plugin)}): expected a lowercase adapter slug.`,
          {
            key: `${targetKey}.plugin`,
            path: resolvedConfigPath,
            hint: 'Use a built-in adapter ("folder", "rsync", "sftp") or a slug under deploy-plugins/.',
          },
        );
      }
      if (!isPlainObject(targetDef.options)) {
        throw new ConfigError(`Invalid ${targetKey}.options: expected an object.`, {
          key: `${targetKey}.options`,
          path: resolvedConfigPath,
          hint: 'Provide an options object matching the selected deploy adapter.',
        });
      }
      deploy[targetName] = {
        plugin: targetDef.plugin,
        options: structuredClone(targetDef.options),
      };
    }
  }

  // paths
  const resolvedPaths = resolveProjectPaths(rawConfig.paths, projectRoot, resolvedConfigPath);

  return {
    version: 1,
    title,
    wordpress,
    theme,
    postTypes,
    deploy,
    projectRoot: resolvedPaths.realProjectRoot,
    configPath: resolvedConfigPath,
    paths: resolvedPaths.absolute,
    relativePaths: resolvedPaths.relative,
  };
}

/**
 * Load and validate gutendocs.json from the given project root directory.
 *
 * @param {string} [projectRoot=process.cwd()]
 */
export function loadConfig(projectRoot = process.cwd()) {
  const absRoot = path.resolve(projectRoot);
  const configPath = path.join(absRoot, CONFIG_FILENAME);

  if (!existsSync(configPath)) {
    throw new ConfigError(`Missing ${CONFIG_FILENAME} in ${absRoot}.`, {
      path: configPath,
      hint: 'Run "gutendocs init" in your project root or cd into an existing Gutendocs project.',
    });
  }

  let rawText;
  try {
    rawText = readFileSync(configPath, 'utf8');
  } catch (err) {
    throw new ConfigError(`Failed to read ${configPath}: ${err.message}`, {
      path: configPath,
      hint: 'Check file permissions on gutendocs.json.',
    });
  }

  let parsed;
  try {
    parsed = parseStrictJson(rawText);
  } catch (err) {
    if (err instanceof JsonParseError) {
      throw new ConfigError(`Invalid JSON in ${CONFIG_FILENAME}: ${err.message}`, {
        key: err.key,
        path: configPath,
        hint: err.key
          ? `Remove the duplicate key "${err.key}" in ${CONFIG_FILENAME}.`
          : `Fix JSON syntax in ${CONFIG_FILENAME}.`,
      });
    }
    throw new ConfigError(`Invalid JSON in ${CONFIG_FILENAME}: ${err.message}`, {
      path: configPath,
      hint: `Fix JSON syntax in ${CONFIG_FILENAME}.`,
    });
  }

  return validateConfig(parsed, { projectRoot: absRoot, configPath });
}

/**
 * Return the full ordered list of content types (built-in pages, posts, plus configured postTypes).
 *
 * @param {ReturnType<typeof validateConfig>} config
 */
export function getContentTypes(config) {
  const types = [
    { folder: 'pages', type: 'page', label: 'Pages', hierarchical: true, builtin: true },
    { folder: 'posts', type: 'post', label: 'Posts', hierarchical: false, builtin: true },
  ];
  for (const folder of Object.keys(config.postTypes).sort()) {
    types.push({ ...config.postTypes[folder], builtin: false });
  }
  return types;
}
