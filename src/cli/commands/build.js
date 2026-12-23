import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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

async function resolveDefaultBuildHandler() {
  const buildIndexUrl = new URL('../../build/index.js', import.meta.url);
  if (existsSync(fileURLToPath(buildIndexUrl))) {
    const mod = await import(buildIndexUrl.href);
    const fn = mod.runBuild ?? mod.buildSite ?? mod.default;
    if (typeof fn === 'function') {
      return fn;
    }
  }
  return null;
}

/**
 * Execute `gutendocs build [--include-drafts]`.
 * Resolves and validates `gutendocs.json` (including optional `paths`) before invoking the build pipeline.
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

  const handler = buildHandler ?? (await resolveDefaultBuildHandler());
  if (!handler) {
    const err = new Error('Static build pipeline (src/build/index.js) is not installed yet.');
    err.stage = 'build';
    err.path = config.paths.output;
    err.hint = 'Ensure the GD-7 static build module is present before running "gutendocs build".';
    throw err;
  }

  return handler({
    config,
    includeDrafts,
    stdout,
    stderr,
  });
}
