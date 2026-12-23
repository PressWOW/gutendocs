import path from 'node:path';
import * as pagefind from 'pagefind';
import { BuildError } from './errors.js';

/**
 * Run Pagefind against the completed HTML staging tree and write the local search index
 * into `<stagingDir>/pagefind/`. Always closes the Pagefind worker cleanly.
 *
 * @param {string} stagingDir
 * @returns {Promise<{ indexedPages: number, outputDir: string }>}
 */
export async function buildPagefindIndex(stagingDir) {
  const outputDir = path.join(stagingDir, 'pagefind');

  try {
    const created = await pagefind.createIndex();
    if (created.errors?.length > 0 || !created.index) {
      throw new BuildError(
        `Failed to initialize Pagefind index: ${(created.errors ?? []).join('; ') || 'unknown error'}`,
        {
          stage: 'search',
          path: stagingDir,
        },
      );
    }

    const { index } = created;
    const added = await index.addDirectory({ path: stagingDir });
    if (added.errors?.length > 0) {
      throw new BuildError(
        `Pagefind failed while indexing HTML files: ${added.errors.join('; ')}`,
        {
          stage: 'search',
          path: stagingDir,
        },
      );
    }

    const written = await index.writeFiles({ outputPath: outputDir });
    if (written.errors?.length > 0) {
      throw new BuildError(
        `Pagefind failed while writing search bundle: ${written.errors.join('; ')}`,
        {
          stage: 'search',
          path: outputDir,
        },
      );
    }

    return {
      indexedPages: typeof added.page_count === 'number' ? added.page_count : 0,
      outputDir,
    };
  } finally {
    await pagefind.close();
  }
}
