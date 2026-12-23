import { existsSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isValidExactWordPressVersion } from '../config/index.js';

const WP_VERSION_CHECK_URL = 'https://api.wordpress.org/core/version-check/1.7/';

export class WordPressVersionError extends Error {
  constructor(message, { requestedVersion, hint = null, cause = undefined } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'WordPressVersionError';
    this.stage = 'wordpress-version';
    this.requestedVersion = requestedVersion;
    this.hint = hint;
  }
}

/**
 * Return the local Playground cache directory (`~/.wordpress-playground` by default).
 *
 * @param {string} [homeDir]
 * @returns {string}
 */
export function getPlaygroundCacheDir(homeDir = os.homedir()) {
  return path.join(homeDir, '.wordpress-playground');
}

/**
 * Check whether a verified non-empty cached zip exists for a resolved WordPress version.
 *
 * @param {string} version
 * @param {string} [cacheDir]
 * @returns {string|null}
 */
export function findCachedWordPressZip(version, cacheDir = getPlaygroundCacheDir()) {
  const candidates = [
    path.join(cacheDir, `wordpress-${version}.zip`),
    path.join(cacheDir, `wp-${version}.zip`),
  ];
  for (const file of candidates) {
    if (existsSync(file)) {
      const stat = statSync(file);
      if (stat.isFile() && stat.size > 0) {
        return file;
      }
    }
  }
  return null;
}

/**
 * Resolve the WordPress version once per invocation.
 * - Exact pins (`"6.8.1"`) are validated and returned directly (with cache info).
 * - `"latest"` queries the WordPress.org stable release API once and freezes the exact version string.
 *
 * @param {string} requestedVersion
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number, cacheDir?: string }} [options]
 * @returns {Promise<{ requested: string, resolved: string, cachedZip: string|null }>}
 */
export async function resolveWordPressVersion(
  requestedVersion = 'latest',
  { fetchImpl = globalThis.fetch, timeoutMs = 15_000, cacheDir = getPlaygroundCacheDir() } = {},
) {
  if (requestedVersion !== 'latest') {
    if (!isValidExactWordPressVersion(requestedVersion)) {
      throw new WordPressVersionError(
        `Invalid WordPress version pin "${requestedVersion}".`,
        {
          requestedVersion,
          hint: 'Set "wordpress" in gutendocs.json to "latest" or an exact stable release like "6.8.1".',
        },
      );
    }
    return {
      requested: requestedVersion,
      resolved: requestedVersion,
      cachedZip: findCachedWordPressZip(requestedVersion, cacheDir),
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(WP_VERSION_CHECK_URL, {
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        'User-Agent': 'Gutendocs/0.0.0',
      },
    });
    if (!response.ok) {
      throw new WordPressVersionError(
        `Failed to resolve latest stable WordPress version (HTTP ${response.status}).`,
        {
          requestedVersion,
          hint: 'Retry when online or pin an exact cached version in gutendocs.json (e.g. "wordpress": "6.8.1").',
        },
      );
    }
    const payload = await response.json();
    const offers = Array.isArray(payload?.offers) ? payload.offers : [];
    const stableOffer =
      offers.find((offer) => offer?.response === 'upgrade' && isValidExactWordPressVersion(offer?.current)) ??
      offers.find((offer) => isValidExactWordPressVersion(offer?.current)) ??
      offers.find((offer) => isValidExactWordPressVersion(offer?.version));

    const resolved = stableOffer?.current ?? stableOffer?.version ?? null;
    if (!resolved || !isValidExactWordPressVersion(resolved)) {
      throw new WordPressVersionError(
        'WordPress.org version API returned no valid stable release version.',
        {
          requestedVersion,
          hint: 'Retry later or pin an exact version in gutendocs.json (e.g. "wordpress": "6.8.1").',
        },
      );
    }

    return {
      requested: requestedVersion,
      resolved,
      cachedZip: findCachedWordPressZip(resolved, cacheDir),
    };
  } catch (err) {
    if (err instanceof WordPressVersionError) {
      throw err;
    }
    throw new WordPressVersionError(
      `Could not resolve latest stable WordPress version: ${err.message}`,
      {
        requestedVersion,
        hint: 'Check network connectivity and retry, or pin a cached version in gutendocs.json (e.g. "wordpress": "6.8.1").',
        cause: err,
      },
    );
  } finally {
    clearTimeout(timer);
  }
}
