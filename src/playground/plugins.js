import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { compareUtf8Bytes } from './ids.js';

export class ExtensionDiscoveryError extends Error {
  constructor(message, { stage = 'extensions', target = null, path: filePath = null, hint = null } = {}) {
    super(message);
    this.name = 'ExtensionDiscoveryError';
    this.stage = stage;
    this.target = target;
    this.path = filePath;
    this.hint = hint;
  }
}

/**
 * Parse standard WordPress plugin headers from the first 8 KiB of a PHP file.
 *
 * @param {string} phpContent
 * @returns {{ pluginName: string|null, requiresPlugins: string[], version: string|null }}
 */
export function parsePluginHeaders(phpContent) {
  const head = phpContent.slice(0, 8192).replace(/\r\n?/g, '\n');
  const nameMatch = head.match(/^[ \t/*#@]*Plugin Name:[ \t]*(.+)$/mi);
  const pluginName = nameMatch ? nameMatch[1].replace(/\s*\*\/.*$/, '').trim() : null;
  if (!pluginName) {
    return { pluginName: null, requiresPlugins: [], version: null };
  }

  const reqMatch = head.match(/^[ \t/*#@]*Requires Plugins:[ \t]*(.*)$/mi);
  const requiresPlugins = reqMatch
    ? reqMatch[1]
        .replace(/\s*\*\/.*$/, '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    : [];

  const verMatch = head.match(/^[ \t/*#@]*Version:[ \t]*(.+)$/mi);
  const version = verMatch ? verMatch[1].replace(/\s*\*\/.*$/, '').trim() : null;

  return { pluginName, requiresPlugins, version };
}

/**
 * Discover WordPress plugins in the configured `plugins` directory and sort them
 * in deterministic topological dependency order (`Requires Plugins:` first, UTF-8 slug tie-break).
 *
 * @param {string} pluginsDir
 * @returns {Array<{ slug: string, name: string, mainFile: string, pluginFile: string, dirPath: string, requiresPlugins: string[], version: string|null }>}
 */
export function discoverPlugins(pluginsDir) {
  if (!pluginsDir || !existsSync(pluginsDir)) {
    return [];
  }
  const entries = readdirSync(pluginsDir, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith('.'))
    .sort((a, b) => compareUtf8Bytes(a.name, b.name));

  const discovered = new Map();

  for (const entry of entries) {
    const entryPath = path.join(pluginsDir, entry.name);
    if (!entry.isDirectory()) {
      continue;
    }

    const slug = entry.name;
    const files = readdirSync(entryPath, { withFileTypes: true })
      .filter((f) => f.isFile() && f.name.endsWith('.php'))
      .sort((a, b) => compareUtf8Bytes(a.name, b.name));

    const matches = [];
    for (const file of files) {
      const fullPath = path.join(entryPath, file.name);
      const content = readFileSync(fullPath, 'utf8');
      const headers = parsePluginHeaders(content);
      if (headers.pluginName) {
        matches.push({
          slug,
          name: headers.pluginName,
          mainFile: file.name,
          pluginFile: `${slug}/${file.name}`,
          dirPath: entryPath,
          requiresPlugins: headers.requiresPlugins,
          version: headers.version,
        });
      }
    }

    if (matches.length === 0) {
      throw new ExtensionDiscoveryError(
        `Plugin folder "${slug}" has no PHP file with a WordPress "Plugin Name:" header.`,
        {
          stage: 'plugins',
          target: slug,
          path: entryPath,
          hint: `Add a valid WordPress plugin header to a top-level PHP file in "${slug}/", or remove the folder from plugins/.`,
        },
      );
    }

    if (matches.length > 1) {
      const filesList = matches.map((m) => m.mainFile).join(', ');
      throw new ExtensionDiscoveryError(
        `Ambiguous plugin "${slug}": multiple files declare a "Plugin Name:" header (${filesList}).`,
        {
          stage: 'plugins',
          target: slug,
          path: entryPath,
          hint: `Keep only one main plugin file with a "Plugin Name:" header inside "${slug}/".`,
        },
      );
    }

    const keyLower = slug.toLowerCase();
    if (discovered.has(keyLower)) {
      throw new ExtensionDiscoveryError(
        `Duplicate plugin slug "${slug}" (case-insensitive collision).`,
        {
          stage: 'plugins',
          target: slug,
          path: entryPath,
          hint: 'Use unique lowercase directory names under plugins/.',
        },
      );
    }
    discovered.set(keyLower, matches[0]);
  }

  // Validate dependencies exist
  for (const plugin of discovered.values()) {
    for (const dep of plugin.requiresPlugins) {
      if (!discovered.has(dep)) {
        throw new ExtensionDiscoveryError(
          `Plugin "${plugin.slug}" (${plugin.name}) requires missing plugin "${dep}".`,
          {
            stage: 'plugins',
            target: plugin.slug,
            path: plugin.dirPath,
            hint: `Install plugin "${dep}" in your configured plugins directory before running Gutendocs.`,
          },
        );
      }
    }
  }

  // Deterministic Kahn's topological sort (dependencies before dependents, UTF-8 slug tie-break)
  const inDegree = new Map();
  const dependents = new Map();
  for (const [slugLower, plugin] of discovered.entries()) {
    const uniqueDeps = [...new Set(plugin.requiresPlugins)];
    inDegree.set(slugLower, uniqueDeps.length);
    for (const dep of uniqueDeps) {
      if (!dependents.has(dep)) {
        dependents.set(dep, []);
      }
      dependents.get(dep).push(slugLower);
    }
  }

  const ready = [...inDegree.entries()]
    .filter(([, deg]) => deg === 0)
    .map(([slugLower]) => slugLower)
    .sort((a, b) => compareUtf8Bytes(discovered.get(a).slug, discovered.get(b).slug));

  const ordered = [];
  while (ready.length > 0) {
    const current = ready.shift();
    ordered.push(discovered.get(current));
    for (const next of dependents.get(current) ?? []) {
      const nextDeg = inDegree.get(next) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) {
        ready.push(next);
        ready.sort((a, b) => compareUtf8Bytes(discovered.get(a).slug, discovered.get(b).slug));
      }
    }
  }

  if (ordered.length !== discovered.size) {
    const remaining = [...discovered.keys()]
      .filter((k) => inDegree.get(k) > 0)
      .map((k) => discovered.get(k).slug)
      .sort(compareUtf8Bytes);
    throw new ExtensionDiscoveryError(
      `Circular plugin dependency detected involving: ${remaining.join(', ')}.`,
      {
        stage: 'plugins',
        target: remaining[0],
        path: pluginsDir,
        hint: 'Break the cycle in "Requires Plugins:" headers among these plugins.',
      },
    );
  }

  return ordered;
}

/**
 * Discover available block themes from the project's configured themes directory and bundled theme.
 *
 * @param {{ projectThemesDir: string, bundledThemeDir: string, selectedTheme: string }} options
 * @returns {{ activeTheme: { slug: string, dirPath: string|null, isBundledFallback: boolean }, themes: Array<{ slug: string, dirPath: string }> }}
 */
export function discoverThemes({ projectThemesDir, bundledThemeDir, selectedTheme }) {
  const themes = new Map();

  // Bundled default theme (`gutendocs`)
  if (bundledThemeDir && existsSync(path.join(bundledThemeDir, 'style.css'))) {
    themes.set('gutendocs', { slug: 'gutendocs', dirPath: bundledThemeDir });
  }

  // Project themes in configured paths.themes
  if (projectThemesDir && existsSync(projectThemesDir)) {
    const entries = readdirSync(projectThemesDir, { withFileTypes: true })
      .filter((e) => !e.name.startsWith('.') && e.isDirectory())
      .sort((a, b) => compareUtf8Bytes(a.name, b.name));

    for (const entry of entries) {
      const dirPath = path.join(projectThemesDir, entry.name);
      if (!existsSync(path.join(dirPath, 'style.css'))) {
        continue;
      }
      // Reject PHP files inside Gutendocs project block themes? Wait: WP custom themes might be pure block themes.
      themes.set(entry.name, { slug: entry.name, dirPath });
    }
  }

  if (selectedTheme === 'gutendocs') {
    const found = themes.get('gutendocs');
    return {
      activeTheme: found
        ? { slug: 'gutendocs', dirPath: found.dirPath, isBundledFallback: false }
        : { slug: 'gutendocs', dirPath: null, isBundledFallback: true },
      themes: [...themes.values()],
    };
  }

  const chosen = themes.get(selectedTheme);
  if (!chosen) {
    throw new ExtensionDiscoveryError(
      `Configured theme "${selectedTheme}" was not found in "${projectThemesDir}".`,
      {
        stage: 'themes',
        target: selectedTheme,
        path: projectThemesDir,
        hint: `Create "${selectedTheme}/style.css" inside your themes directory or set "theme": "gutendocs" in gutendocs.json.`,
      },
    );
  }

  return {
    activeTheme: { slug: chosen.slug, dirPath: chosen.dirPath, isBundledFallback: false },
    themes: [...themes.values()],
  };
}

/**
 * Recursively verify a directory contains no PHP files (lightweight blocks must be PHP-free).
 *
 * @param {string} dirPath
 * @returns {string|null} first PHP file path found, or null
 */
function findPhpFileRecursive(dirPath) {
  const entries = readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      const found = findPhpFileRecursive(full);
      if (found) return found;
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.php')) {
      return full;
    }
  }
  return null;
}

/**
 * Discover lightweight Gutendocs blocks from bundled `src/blocks/` and project `paths.blocks`.
 *
 * @param {{ bundledBlocksDir?: string, projectBlocksDir?: string }} options
 * @returns {Array<{ slug: string, name: string, dirPath: string, blockJson: object }>}
 */
export function discoverBlocks({ bundledBlocksDir, projectBlocksDir } = {}) {
  const seenNames = new Map();
  const blocks = [];

  const sources = [bundledBlocksDir, projectBlocksDir].filter((d) => d && existsSync(d));
  for (const rootDir of sources) {
    const entries = readdirSync(rootDir, { withFileTypes: true })
      .filter((e) => !e.name.startsWith('.') && e.isDirectory())
      .sort((a, b) => compareUtf8Bytes(a.name, b.name));

    for (const entry of entries) {
      const dirPath = path.join(rootDir, entry.name);
      const blockJsonPath = path.join(dirPath, 'block.json');
      if (!existsSync(blockJsonPath)) {
        continue;
      }

      const phpLeak = findPhpFileRecursive(dirPath);
      if (phpLeak) {
        throw new ExtensionDiscoveryError(
          `Lightweight block "${entry.name}" contains a PHP file (${path.basename(phpLeak)}).`,
          {
            stage: 'blocks',
            target: entry.name,
            path: phpLeak,
            hint: 'Lightweight blocks under blocks/ must be PHP-free; move server-side plugins to plugins/.',
          },
        );
      }

      let blockJson;
      try {
        blockJson = JSON.parse(readFileSync(blockJsonPath, 'utf8'));
      } catch (err) {
        throw new ExtensionDiscoveryError(
          `Invalid block.json in block "${entry.name}": ${err.message}`,
          {
            stage: 'blocks',
            target: entry.name,
            path: blockJsonPath,
            hint: 'Fix JSON syntax in block.json.',
          },
        );
      }

      if (typeof blockJson?.name !== 'string' || !blockJson.name.includes('/')) {
        throw new ExtensionDiscoveryError(
          `Block "${entry.name}" must declare a namespaced "name" in block.json (e.g. "my-docs/callout").`,
          {
            stage: 'blocks',
            target: entry.name,
            path: blockJsonPath,
            hint: 'Add a valid "namespace/name" field to block.json.',
          },
        );
      }

      if (seenNames.has(blockJson.name)) {
        throw new ExtensionDiscoveryError(
          `Duplicate block name "${blockJson.name}" found in "${dirPath}" (already declared in "${seenNames.get(blockJson.name)}").`,
          {
            stage: 'blocks',
            target: blockJson.name,
            path: blockJsonPath,
            hint: 'Use unique block names across bundled and project blocks.',
          },
        );
      }

      // Check local file references stay inside block dir
      for (const field of ['editorScript', 'style', 'editorStyle', 'viewScript']) {
        const ref = blockJson[field];
        const refs = Array.isArray(ref) ? ref : typeof ref === 'string' ? [ref] : [];
        for (const item of refs) {
          if (typeof item === 'string' && item.startsWith('file:')) {
            const relAsset = item.slice('file:'.length);
            const absAsset = path.resolve(dirPath, relAsset);
            const relFromBlock = path.relative(dirPath, absAsset);
            if (relFromBlock.startsWith('..') || path.isAbsolute(relFromBlock)) {
              throw new ExtensionDiscoveryError(
                `Block "${blockJson.name}" asset "${item}" escapes block directory.`,
                {
                  stage: 'blocks',
                  target: blockJson.name,
                  path: blockJsonPath,
                  hint: 'Keep all file: asset paths inside the block directory.',
                },
              );
            }
            if (!existsSync(absAsset) || !statSync(absAsset).isFile()) {
              throw new ExtensionDiscoveryError(
                `Block "${blockJson.name}" references missing asset "${item}".`,
                {
                  stage: 'blocks',
                  target: blockJson.name,
                  path: absAsset,
                  hint: `Create "${relAsset}" inside "${entry.name}/" or fix "${field}" in block.json.`,
                },
              );
            }
          }
        }
      }

      seenNames.set(blockJson.name, dirPath);
      blocks.push({
        slug: entry.name,
        name: blockJson.name,
        dirPath,
        blockJson,
      });
    }
  }

  return blocks;
}
