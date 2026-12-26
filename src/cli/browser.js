import { spawn } from 'node:child_process';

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
