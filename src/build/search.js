import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as pagefind from 'pagefind';
import { BuildError } from './errors.js';

/**
 * Read the actual number of indexed pages from Pagefind's written `pagefind-entry.json`.
 * `index.addDirectory().page_count` counts all scanned HTML files before `data-pagefind-ignore`
 * filtering, whereas `entry.languages[lang].page_count` reflects pages actually indexed.
 *
 * @param {string} outputDir
 * @param {number|undefined} fallbackCount
 * @returns {number}
 */
function readIndexedPageCount(outputDir, fallbackCount) {
  try {
    const entryPath = path.join(outputDir, 'pagefind-entry.json');
    const entry = JSON.parse(readFileSync(entryPath, 'utf8'));
    if (entry && typeof entry.languages === 'object' && entry.languages !== null) {
      let total = 0;
      for (const lang of Object.values(entry.languages)) {
        if (lang && typeof lang.page_count === 'number') {
          total += lang.page_count;
        }
      }
      return total;
    }
  } catch {
    // Fall back to addDirectory's count if entry JSON cannot be read or parsed
  }
  return typeof fallbackCount === 'number' ? fallbackCount : 0;
}

/**
 * Run Pagefind against the completed HTML staging tree and write the local search index
 * into `<stagingDir>/pagefind/`. Always closes the Pagefind worker cleanly.
 *
 * @param {string} stagingDir
 * @returns {Promise<{ indexedPages: number, outputDir: string }>}
 */
export async function buildPagefindIndex(stagingDir) {
  const outputDir = path.join(stagingDir, 'pagefind');
  let primaryError = null;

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
      indexedPages: readIndexedPageCount(outputDir, added.page_count),
      outputDir,
    };
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    try {
      await pagefind.close();
    } catch (closeErr) {
      if (!primaryError) {
        throw closeErr;
      }
    }
  }
}
