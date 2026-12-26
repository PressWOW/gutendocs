import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readPackageVersion } from '../cli/version.js';
import { isValidExactWordPressVersion } from '../config/index.js';

const WP_VERSION_CHECK_URL = 'https://api.wordpress.org/core/version-check/1.7/';
export const LATEST_WP_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const LATEST_WP_CACHE_FILENAME = 'gutendocs-latest-wp.json';

export class WordPressVersionError extends Error {
  constructor(message, { requestedVersion, hint = null, cause = undefined } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'WordPressVersionError';
    this.stage = 'wordpress-version';
    this.requestedVersion = requestedVersion;
    this.hint = hint;
  }
}

export function makeAbortError(message = 'WordPress installation aborted.', stage = 'wordpress', cause = undefined) {
  const err = new Error(message, cause ? { cause } : undefined);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  err.stage = stage;
  return err;
}

export function writeAtomicJson(targetPath, data) {
  const tmp = `${targetPath}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, targetPath);
}

function isRegularNonEmptyFile(filePath) {
  try {
    const stat = statSync(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

function safeStatRegularFile(filePath) {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return null;
    return { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino };
  } catch {
    return null;
  }
}

function sameFileSnapshot(a, b) {
  if (!a || !b) return false;
  return a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino;
}

function compareVersionDesc(a, b) {
  const partsA = a.split('.').map(Number);
  const partsB = b.split('.').map(Number);
  const maxLen = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < maxLen; i += 1) {
    const diff = (partsB[i] ?? 0) - (partsA[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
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

export function getLatestVersionCachePath(cacheDir = getPlaygroundCacheDir()) {
  return path.join(cacheDir, LATEST_WP_CACHE_FILENAME);
}

export function readCachedLatestWordPressVersion(cacheDir = getPlaygroundCacheDir()) {
  const filePath = getLatestVersionCachePath(cacheDir);
  try {
    const data = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!data || typeof data.version !== 'string' || !isValidExactWordPressVersion(data.version)) {
      return null;
    }
    const checkedAtMs = typeof data.checkedAt === 'string' ? Date.parse(data.checkedAt) : Number(data.checkedAtMs);
    if (!Number.isFinite(checkedAtMs)) {
      return null;
    }
    return { version: data.version, checkedAtMs };
  } catch {
    return null;
  }
}

export function writeCachedLatestWordPressVersion(cacheDir = getPlaygroundCacheDir(), version, nowMs = Date.now()) {
  if (!cacheDir || typeof version !== 'string' || !isValidExactWordPressVersion(version)) {
    return;
  }
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    writeAtomicJson(getLatestVersionCachePath(cacheDir), {
      version,
      checkedAt: new Date(nowMs).toISOString(),
    });
  } catch {
    // Best-effort cache write; never fail a command if cache dir is read-only.
  }
}

function findAnyInstalledWordPressVersion(installedVersionsDir) {
  if (!installedVersionsDir || !existsSync(installedVersionsDir)) {
    return null;
  }
  let entries;
  try {
    entries = readdirSync(installedVersionsDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const versions = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isValidExactWordPressVersion(entry.name)) {
      continue;
    }
    const verDir = path.join(installedVersionsDir, entry.name);
    if (
      existsSync(path.join(verDir, 'install.json')) &&
      existsSync(path.join(verDir, 'core', 'wp-load.php')) &&
      existsSync(path.join(verDir, 'seed.sqlite'))
    ) {
      versions.push(entry.name);
    }
  }
  return versions.length > 0 ? versions.sort(compareVersionDesc)[0] : null;
}

/**
 * Check whether a verified non-empty cached zip exists for a resolved WordPress version.
 * Checks `<version>.zip` first (current `@wp-playground/cli` cache layout), then legacy names.
 *
 * @param {string} version
 * @param {string} [cacheDir]
 * @returns {string|null}
 */
export function findCachedWordPressZip(version, cacheDir = getPlaygroundCacheDir()) {
  const candidates = [
    path.join(cacheDir, `${version}.zip`),
    path.join(cacheDir, `wordpress-${version}.zip`),
    path.join(cacheDir, `wp-${version}.zip`),
  ];
  for (const file of candidates) {
    if (isRegularNonEmptyFile(file)) {
      return file;
    }
  }
  return null;
}

/**
 * Find the newest usable non-empty cached exact WordPress version (`<ver>.zip`) in `cacheDir`, if any.
 *
 * @param {string} [cacheDir]
 * @param {{ excludeVersion?: string | null }} [options]
 * @returns {string|null}
 */
export function findAnyCachedWordPressVersion(
  cacheDir = getPlaygroundCacheDir(),
  { excludeVersion = null } = {},
) {
  let entries;
  try {
    entries = readdirSync(cacheDir);
  } catch {
    return null;
  }
  /** @type {Set<string>} */
  const versions = new Set();
  for (const name of entries) {
    const match = /^(\d+\.\d+(?:\.\d+)?)\.zip$/.exec(name);
    if (!match) continue;
    const ver = match[1];
    if (excludeVersion && ver === excludeVersion) continue;
    if (!isValidExactWordPressVersion(ver)) continue;
    if (isRegularNonEmptyFile(path.join(cacheDir, name))) {
      versions.add(ver);
    }
  }
  if (versions.size === 0) {
    return null;
  }
  return [...versions].sort(compareVersionDesc)[0];
}

function buildVersionPinHint(cacheDir) {
  const cached = findAnyCachedWordPressVersion(cacheDir);
  if (cached) {
    return `Check network connectivity and retry, or pin "wordpress": "${cached}" in gutendocs.json to use your cached version.`;
  }
  return 'Check network connectivity and retry, or pin an exact version using the "wordpress" setting in gutendocs.json (e.g. "wordpress": "6.8.1").';
}

/**
 * Check whether `cachedZip` is the exact `<cacheDir>/<version>.zip` path that `@wp-playground/cli`
 * actually uses without re-downloading.
 *
 * @param {string} version
 * @param {string | null | undefined} cachedZip
 * @param {string} [cacheDir]
 * @returns {boolean}
 */
function isUsablePlaygroundCacheZip(version, cachedZip, cacheDir = getPlaygroundCacheDir()) {
  if (!cachedZip) return false;
  const primaryZip = path.join(cacheDir, `${version}.zip`);
  return path.resolve(cachedZip) === path.resolve(primaryZip);
}

/**
 * Observe `@wp-playground/cli`'s `<version>.zip.partial` -> `<version>.zip` download transitions
 * truthfully without ever contradicting an already-announced state or trusting stale partials.
 *
 * @param {{
 *   version: string,
 *   cacheDir?: string,
 *   initialCachedZip?: string | null,
 *   postDownloadPhase?: { id: string, label: string } | null,
 * }} options
 */
export function createWordPressDownloadObserver({
  version,
  cacheDir = getPlaygroundCacheDir(),
  initialCachedZip = null,
  postDownloadPhase = { id: 'boot', label: 'Starting WordPress and importing docs' },
}) {
  const zipPath = path.join(cacheDir, `${version}.zip`);
  const partialPath = path.join(cacheDir, `${version}.zip.partial`);

  const initialZipSnap = safeStatRegularFile(zipPath);
  const initialPartialSnap = safeStatRegularFile(partialPath);

  // Only claim a cached launch when `@wp-playground/cli` can actually use `<cacheDir>/<version>.zip`.
  let usedCache = Boolean(
    initialZipSnap &&
      initialZipSnap.size > 0 &&
      isUsablePlaygroundCacheZip(version, initialCachedZip, cacheDir),
  );
  let inDownloadPhase = false;
  let lastPartialSize = -1;
  let stopped = false;

  return {
    didUseCache() {
      return usedCache;
    },
    wasDownloading() {
      return inDownloadPhase;
    },
    stop() {
      stopped = true;
    },
    poll(progress) {
      if (stopped || !progress) {
        return;
      }

      const partialSnap = safeStatRegularFile(partialPath);
      const zipSnap = safeStatRegularFile(zipPath);

      if (partialSnap) {
        // Ignore untouched stale partials that existed before spawn
        const isStale = initialPartialSnap && sameFileSnapshot(partialSnap, initialPartialSnap);
        if (!isStale && (partialSnap.size > 0 || inDownloadPhase)) {
          usedCache = false;
          if (!inDownloadPhase) {
            inDownloadPhase = true;
            lastPartialSize = partialSnap.size;
            progress.phase?.('download', `Downloading WordPress ${version}`, {
              bytes: partialSnap.size,
            });
          } else if (partialSnap.size !== lastPartialSize) {
            lastPartialSize = partialSnap.size;
            progress.update?.({ bytes: partialSnap.size });
          }
          return;
        }
      }

      // Observe rename from `.zip.partial` to final `<version>.zip`
      if (
        inDownloadPhase &&
        !partialSnap &&
        zipSnap &&
        zipSnap.size > 0 &&
        !sameFileSnapshot(zipSnap, initialZipSnap)
      ) {
        progress.update?.({ bytes: zipSnap.size });
        if (postDownloadPhase?.id && postDownloadPhase?.label) {
          progress.phase?.(postDownloadPhase.id, postDownloadPhase.label);
        }
        inDownloadPhase = false;
        stopped = true;
      }
    },
  };
}

/**
 * Resolve the WordPress version once per invocation.
 * - Exact pins (`"6.8.1"`) are validated and returned directly (with cache info).
 * - `"latest"` queries the WordPress.org stable release API once and freezes the exact version string.
 *
 * @param {string} requestedVersion
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   cacheDir?: string,
 *   progress?: { start?: Function, done?: Function } | null,
 *   signal?: AbortSignal,
 * }} [options]
 * @returns {Promise<{ requested: string, resolved: string, cachedZip: string|null }>}
 */
export async function resolveWordPressVersion(
  requestedVersion = 'latest',
  {
    fetchImpl = globalThis.fetch,
    timeoutMs = 15_000,
    cacheDir = getPlaygroundCacheDir(),
    progress = null,
    signal = undefined,
    forceRefresh = false,
    useCache = fetchImpl === globalThis.fetch,
    ttlMs = LATEST_WP_CACHE_TTL_MS,
    nowMs = Date.now(),
    installedVersionsDir = null,
  } = {},
) {
  if (signal?.aborted) {
    throw makeAbortError('WordPress version resolution aborted.', 'wordpress-version', signal.reason);
  }

  progress?.start?.(
    'resolve',
    requestedVersion === 'latest'
      ? (forceRefresh ? 'Checking latest WordPress version' : 'Resolving WordPress version')
      : `Checking WordPress ${requestedVersion}`,
  );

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
    const cachedZip = findCachedWordPressZip(requestedVersion, cacheDir);
    const usableCache = isUsablePlaygroundCacheZip(requestedVersion, cachedZip, cacheDir);
    progress?.done?.(`WordPress ${requestedVersion}${usableCache ? ' (cached)' : ''}`);
    return {
      requested: requestedVersion,
      resolved: requestedVersion,
      cachedZip,
    };
  }

  const envResolvedLatest = process.env.GUTENDOCS_TEST_RESOLVED_LATEST_WP;
  const hasEnvOverride = fetchImpl === globalThis.fetch && envResolvedLatest !== undefined;
  if (
    !forceRefresh &&
    hasEnvOverride &&
    typeof envResolvedLatest === 'string' &&
    isValidExactWordPressVersion(envResolvedLatest)
  ) {
    const cachedZip = findCachedWordPressZip(envResolvedLatest, cacheDir);
    const usableCache = isUsablePlaygroundCacheZip(envResolvedLatest, cachedZip, cacheDir);
    progress?.done?.(`WordPress ${envResolvedLatest}${usableCache ? ' (cached)' : ''}`);
    return {
      requested: 'latest',
      resolved: envResolvedLatest,
      cachedZip,
    };
  }

  const cachedLatest = !hasEnvOverride ? readCachedLatestWordPressVersion(cacheDir) : null;
  if (
    !forceRefresh &&
    useCache &&
    !hasEnvOverride &&
    cachedLatest &&
    nowMs - cachedLatest.checkedAtMs >= 0 &&
    nowMs - cachedLatest.checkedAtMs < ttlMs
  ) {
    const cachedZip = findCachedWordPressZip(cachedLatest.version, cacheDir);
    progress?.done?.(`WordPress ${cachedLatest.version} (cached)`);
    return {
      requested: 'latest',
      resolved: cachedLatest.version,
      cachedZip,
    };
  }

  const controller = new AbortController();
  const onCallerAbort = () => controller.abort(signal.reason);
  if (signal) {
    if (signal.aborted) {
      throw makeAbortError('WordPress version resolution aborted.', 'wordpress-version', signal.reason);
    }
    signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const response = await fetchImpl(WP_VERSION_CHECK_URL, {
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        'User-Agent': `Gutendocs/${readPackageVersion()}`,
      },
    });
    if (!response.ok) {
      throw new WordPressVersionError(
        `Failed to resolve latest stable WordPress version (HTTP ${response.status}).`,
        {
          requestedVersion,
          hint: buildVersionPinHint(cacheDir),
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
          hint: buildVersionPinHint(cacheDir),
        },
      );
    }

    if ((useCache || forceRefresh) && !hasEnvOverride) {
      writeCachedLatestWordPressVersion(cacheDir, resolved, nowMs);
    }

    const cachedZip = findCachedWordPressZip(resolved, cacheDir);
    const usableCache = isUsablePlaygroundCacheZip(resolved, cachedZip, cacheDir);
    progress?.done?.(`WordPress ${resolved}${usableCache ? ' (cached)' : ''}`);
    return {
      requested: 'latest',
      resolved,
      cachedZip,
    };
  } catch (err) {
    if (signal?.aborted) {
      throw makeAbortError('WordPress version resolution aborted.', 'wordpress-version', signal.reason ?? err);
    }
    if (!forceRefresh && useCache && !hasEnvOverride) {
      const offlineFallback =
        cachedLatest?.version ??
        findAnyInstalledWordPressVersion(installedVersionsDir) ??
        findAnyCachedWordPressVersion(cacheDir);
      if (offlineFallback) {
        const cachedZip = findCachedWordPressZip(offlineFallback, cacheDir);
        progress?.done?.(`WordPress ${offlineFallback} (offline cache)`);
        return {
          requested: 'latest',
          resolved: offlineFallback,
          cachedZip,
        };
      }
    }
    if (err instanceof WordPressVersionError) {
      throw err;
    }
    throw new WordPressVersionError(
      `Could not resolve latest stable WordPress version: ${err.message}`,
      {
        requestedVersion,
        hint: buildVersionPinHint(cacheDir),
        cause: err,
      },
    );
  } finally {
    clearTimeout(timer);
    if (signal) {
      signal.removeEventListener('abort', onCallerAbort);
    }
  }
}
