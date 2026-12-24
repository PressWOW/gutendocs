import { spawn } from 'node:child_process';

/**
 * Open a URL in the user's default browser without blocking the CLI process.
 * Silently ignores failures on headless hosts where no browser opener is installed.
 *
 * @param {string} url
 */
export function openBrowserNonBlocking(url) {
  let cmd;
  let args;
  if (process.platform === 'darwin') {
    cmd = 'open';
    args = [url];
  } else if (process.platform === 'win32') {
    cmd = 'cmd';
    args = ['/c', 'start', '', url];
  } else {
    cmd = 'xdg-open';
    args = [url];
  }
  try {
    const child = spawn(cmd, args, {
      stdio: 'ignore',
      detached: true,
      shell: false,
    });
    child.on('error', () => {
      // Ignore if browser opener is unavailable (e.g. headless server)
    });
    child.unref();
  } catch {
    // Ignore browser launch errors
  }
}
