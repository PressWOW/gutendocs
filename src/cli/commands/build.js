import { runBuild } from '../../build/index.js';
import { loadConfig } from '../../config/index.js';

export function parseBuildArgs(args) {
  let includeDrafts = false;
  for (const arg of args) {
    if (arg === '--include-drafts') {
      includeDrafts = true;
    } else {
      const err = new Error(`Unknown option for "build": ${arg}`);
      err.stage = 'cli';
      err.hint = 'Usage: gutendocs build [--include-drafts]';
      throw err;
    }
  }
  return { includeDrafts };
}

/**
 * Execute `gutendocs build [--include-drafts]`.
 * Resolves and validates `gutendocs.json` (including optional `paths`) before invoking the static build pipeline.
 */
export async function runBuildCommand({
  args = [],
  cwd = process.cwd(),
  stdout = process.stdout,
  stderr = process.stderr,
  buildHandler = null,
}) {
  const { includeDrafts } = parseBuildArgs(args);
  const config = loadConfig(cwd);
  const handler = buildHandler ?? runBuild;

  return handler({
    config,
    includeDrafts,
    stdout,
    stderr,
  });
}
