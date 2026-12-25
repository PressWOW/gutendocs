import { execFileSync, spawn } from 'node:child_process';
import os from 'node:os';

let cachedTailscaleStatus;

function getTailscaleStatus() {
  if (cachedTailscaleStatus !== undefined) {
    return cachedTailscaleStatus;
  }
  try {
    const raw = execFileSync('tailscale', ['status', '--json'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
      encoding: 'utf8',
    });
    cachedTailscaleStatus = JSON.parse(raw);
  } catch {
    cachedTailscaleStatus = null;
  }
  return cachedTailscaleStatus;
}

/**
 * Discover a reachable display hostname or IPv4 address for printing alongside localhost URLs.
 * Prefers Tailscale hostname when available, then first non-internal IPv4 address, then OS hostname.
 *
 * @returns {string}
 */
export function detectReachableHost() {
  const tsHost = getTailscaleStatus()?.Self?.HostName;
  if (typeof tsHost === 'string' && tsHost.trim().length > 0) {
    return tsHost.trim().toLowerCase();
  }
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const info of entries ?? []) {
      if (info.family === 'IPv4' && !info.internal && info.address) {
        return info.address;
      }
    }
  }
  return os.hostname().toLowerCase();
}

/**
 * Open a URL in the user's default browser without blocking the CLI process.
 * Silently ignores failures on headless hosts where no browser opener is installed.
 *
 * @param {string} url
 */
export function openBrowserNonBlocking(url) {
  const [cmd, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '', url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true, shell: false });
    child.on('error', () => {});
    child.unref();
  } catch {
    // Ignore browser launch errors
  }
}
