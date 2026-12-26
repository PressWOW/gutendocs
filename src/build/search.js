import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as pagefind from 'pagefind';
import { BuildError } from './errors.js';

function readIndexedPageCount(outputDir, fallbackCount) {
  try {
    const entry = JSON.parse(readFileSync(path.join(outputDir, 'pagefind-entry.json'), 'utf8'));
    if (entry?.languages && typeof entry.languages === 'object') {
      return Object.values(entry.languages).reduce(
        (sum, lang) => sum + (typeof lang?.page_count === 'number' ? lang.page_count : 0),
        0,
      );
    }
  } catch {
    // Fall back to scanned count if entry JSON cannot be read or parsed
  }
  return typeof fallbackCount === 'number' ? fallbackCount : 0;
}

/**
 * Run Pagefind against in-memory pages (`[{ url, html }]`) or the HTML staging tree
 * and write the local search index into `<stagingDir>/pagefind/`.
 */
export async function buildPagefindIndex(stagingDir, pages = null) {
  const outputDir = path.join(stagingDir, 'pagefind');
  let primaryError = null;

  try {
    const created = await pagefind.createIndex();
    if (created.errors?.length > 0 || !created.index) {
      throw new BuildError(
        `Failed to initialize Pagefind index: ${(created.errors ?? []).join('; ') || 'unknown error'}`,
        { stage: 'search', path: stagingDir },
      );
    }

    const { index } = created;
    let fallbackCount = 0;
    if (Array.isArray(pages)) {
      const results = await Promise.all(
        pages.map(({ url, html }) => index.addHTMLFile({ url, content: html })),
      );
      const errors = results.flatMap((res) => res.errors ?? []);
      if (errors.length > 0) {
        throw new BuildError(`Pagefind failed while indexing HTML files: ${errors.join('; ')}`, {
          stage: 'search',
          path: stagingDir,
        });
      }
      fallbackCount = pages.length;
    } else {
      const added = await index.addDirectory({ path: stagingDir });
      if (added.errors?.length > 0) {
        throw new BuildError(`Pagefind failed while indexing HTML files: ${added.errors.join('; ')}`, {
          stage: 'search',
          path: stagingDir,
        });
      }
      fallbackCount = added.page_count;
    }

    const written = await index.writeFiles({ outputPath: outputDir });
    if (written.errors?.length > 0) {
      throw new BuildError(`Pagefind failed while writing search bundle: ${written.errors.join('; ')}`, {
        stage: 'search',
        path: outputDir,
      });
    }

    return { indexedPages: readIndexedPageCount(outputDir, fallbackCount), outputDir };
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    try {
      await pagefind.close();
    } catch (closeErr) {
      if (!primaryError) throw closeErr;
    }
  }
}
