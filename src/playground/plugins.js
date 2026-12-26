import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { compareUtf8Bytes } from './ids.js';

const PLUGIN_HEADER_MAX_BYTES = 8192;
const WP_HEADER_RE = {
  pluginName: /^[ \t/*#@]*Plugin Name:[ \t]*(.+)$/mi,
  requiresPlugins: /^[ \t/*#@]*Requires Plugins:[ \t]*(.+)$/mi,
  version: /^[ \t/*#@]*Version:[ \t]*(.+)$/mi,
  template: /^[ \t/*#@]*Template:[ \t]*(.+)$/mi,
};

function isRegularFile(filePath) {
  try {
    return Boolean(statSync(filePath, { throwIfNoEntry: false })?.isFile());
  } catch {
    return false;
  }
}

function extractWpHeader(head, regex) {
  const match = head.match(regex);
  const value = match ? match[1].replace(/\s*\*\/.*$/, '').trim() : '';
  return value || null;
}

function readFileHeadBytes(filePath, maxBytes = PLUGIN_HEADER_MAX_BYTES) {
  const buf = Buffer.allocUnsafe(maxBytes);
  const fd = openSync(filePath, 'r');
  try {
    let offset = 0;
    while (offset < maxBytes) {
      const bytesRead = readSync(fd, buf, offset, maxBytes - offset, offset);
      if (bytesRead <= 0) {
        break;
      }
      offset += bytesRead;
    }
    return buf.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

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
 * Parse standard WordPress plugin headers from the first 8 KiB (8192 bytes) of a PHP file.
 *
 * @param {string | Buffer} phpContent
 * @returns {{ pluginName: string|null, requiresPlugins: string[], version: string|null }}
 */
export function parsePluginHeaders(phpContent) {
  const rawBuf = Buffer.isBuffer(phpContent)
    ? phpContent.subarray(0, PLUGIN_HEADER_MAX_BYTES)
    : Buffer.from(
        String(phpContent ?? '').slice(0, PLUGIN_HEADER_MAX_BYTES),
        'utf8',
      ).subarray(0, PLUGIN_HEADER_MAX_BYTES);
  const head = rawBuf.toString('utf8').replace(/\r\n?/g, '\n');
  const pluginName = extractWpHeader(head, WP_HEADER_RE.pluginName);
  if (!pluginName) {
    return { pluginName: null, requiresPlugins: [], version: null };
  }

  const rawRequires = extractWpHeader(head, WP_HEADER_RE.requiresPlugins);
  const requiresPlugins = rawRequires
    ? rawRequires
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    : [];

  return {
    pluginName,
    requiresPlugins,
    version: extractWpHeader(head, WP_HEADER_RE.version),
  };
}

/**
 * Parse the WordPress `Template:` parent-theme header from the first 8 KiB of a theme's `style.css`.
 *
 * @param {string | null | undefined} dirPath
 * @returns {string | null}
 */
export function readThemeTemplate(dirPath) {
  if (!dirPath) {
    return null;
  }
  const stylePath = path.join(dirPath, 'style.css');
  if (!isRegularFile(stylePath)) {
    return null;
  }
  const head = readFileHeadBytes(stylePath, PLUGIN_HEADER_MAX_BYTES)
    .toString('utf8')
    .replace(/\r\n?/g, '\n');
  return extractWpHeader(head, WP_HEADER_RE.template);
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
      const content = readFileHeadBytes(fullPath, PLUGIN_HEADER_MAX_BYTES);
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
 * Discover available local themes from the project's configured themes directory and bundled theme.
 * Supports selecting a stock WordPress core theme by slug when no matching project copy exists,
 * while ensuring project copies always win and malformed `<projectThemesDir>/<selectedTheme>`
 * entries fail fast before Playground starts.
 *
 * @param {{ projectThemesDir: string, bundledThemeDir: string, selectedTheme: string }} options
 * @returns {{ activeTheme: { slug: string, dirPath: string|null, isBundledFallback: boolean }, themes: Array<{ slug: string, dirPath: string }> }}
 */
export function discoverThemes({ projectThemesDir, bundledThemeDir, selectedTheme }) {
  const themes = new Map();

  // Bundled default theme (`gutendocs`)
  if (bundledThemeDir && isRegularFile(path.join(bundledThemeDir, 'style.css'))) {
    themes.set('gutendocs', { slug: 'gutendocs', dirPath: bundledThemeDir });
  }

  // Project themes in configured paths.themes (always override bundled/stock themes of the same slug)
  if (projectThemesDir && existsSync(projectThemesDir)) {
    const entries = readdirSync(projectThemesDir, { withFileTypes: true })
      .filter((e) => !e.name.startsWith('.') && e.isDirectory())
      .sort((a, b) => compareUtf8Bytes(a.name, b.name));

    for (const entry of entries) {
      const dirPath = path.join(projectThemesDir, entry.name);
      if (!isRegularFile(path.join(dirPath, 'style.css'))) {
        continue;
      }
      themes.set(entry.name, { slug: entry.name, dirPath });
    }

    // Fail fast if <paths.themes>/<selectedTheme> exists on disk without a valid style.css
    // so a malformed project folder or non-directory entry never falls through silently.
    if (typeof selectedTheme === 'string' && selectedTheme.length > 0) {
      const selectedProjectPath = path.join(projectThemesDir, selectedTheme);
      const selectedEntryStat = lstatSync(selectedProjectPath, { throwIfNoEntry: false });
      if (selectedEntryStat) {
        const hasValidStyleCss =
          selectedEntryStat.isDirectory() && isRegularFile(path.join(selectedProjectPath, 'style.css'));
        if (!hasValidStyleCss) {
          throw new ExtensionDiscoveryError(
            `Project theme "${selectedTheme}" at "${selectedProjectPath}" is missing a valid style.css file.`,
            {
              stage: 'themes',
              target: selectedTheme,
              path: selectedProjectPath,
              hint: `Add a valid "${selectedTheme}/style.css" inside your themes directory, or remove "${selectedProjectPath}" if you intended to use a stock WordPress theme.`,
            },
          );
        }
      }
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
    // Nonlocal theme selection (e.g. a stock WordPress core theme such as "twentytwentyfive").
    // WordPress preflights existence, parent Template, and requirements before switch_theme().
    return {
      activeTheme: { slug: selectedTheme, dirPath: null, isBundledFallback: false },
      themes: [...themes.values()],
    };
  }

  return {
    activeTheme: { slug: chosen.slug, dirPath: chosen.dirPath, isBundledFallback: false },
    themes: [...themes.values()],
  };
}
