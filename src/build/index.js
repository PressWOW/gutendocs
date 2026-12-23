import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import * as parse5 from 'parse5';
import { discoverBlocks } from '../blocks/index.js';
import {
  extractConfigAssets,
  getContentTypes,
  resolveMetadataAsset,
} from '../config/index.js';
import { extractMetadataAssets } from '../content/metadata.js';
import {
  loadContentAdapter,
  scanProjectDocuments,
  startPlaygroundSession,
} from '../playground/index.js';
import { AssetPipeline, stripWordPressCoreNoise } from './assets.js';
import { emitClientScript, resolveSearchResultUrl } from './client.js';
import {
  getResolvedMetadata,
  planDiscovery,
  validateReservedOutputCollisions,
  writeDiscovery,
} from './discovery.js';
import { BuildError } from './errors.js';
import { applyDocumentHead, stripManagedHead } from './head.js';
import {
  appendHtmlFragment,
  escapeAttr,
  findElements,
  relativeFileHref,
  routeToOutputRelPath,
  siteRootRelativePath,
} from './html-utils.js';
import { ResponsiveImageProcessor } from './images.js';
import { buildNavigation, renderPrevNextHtml, renderSidebarHtml } from './navigation.js';
import { buildPagefindIndex } from './search.js';
import { applySlotsAndPagefind, renderSearchSlotHtml } from './slots.js';
import {
  atomicSwapWithManifest,
  createStagingDirectory,
  validateStagingTree,
} from './staging.js';
import { extractTocAndStampHeadings } from './toc.js';

/**
 * Execute the full Gutendocs static build pipeline:
 * 1. Freeze project documents & canonical routes from resolved `paths.docs`.
 * 2. Launch a fresh read-only headless WordPress Playground session in `build` mode.
 * 3. Render every canonical route via anonymous HTTP requests (failing on redirects/non-2xx).
 * 4. Populate `data-gutendocs` slots, heading IDs/ToC, and Pagefind boundaries.
 * 5. Rewrite HTML/CSS references relative to each output file and generate responsive images via Sharp.
 * 6. Index the completed staging tree with Pagefind and bundle the lazy client script.
 * 7. Validate staging (zero `.md`, `llms.txt`, secrets, `.gutendocs/`), swap atomically with rollback,
 *    and write `.gutendocs/build-manifest.json`.
 *
 * @param {{
 *   config: ReturnType<import('../config/index.js').loadConfig>,
 *   includeDrafts?: boolean,
 *   stdout?: { write: Function }|null,
 *   stderr?: { write: Function }|null,
 *   contentAdapter?: object|null,
 *   startSession?: typeof startPlaygroundSession,
 *   fetchImpl?: typeof fetch,
 *   wpVersionFetcher?: typeof fetch,
 *   beforeSwapHook?: (() => void|Promise<void>)|null,
 *   afterSwapHook?: (() => void|Promise<void>)|null,
 *   bridgeDir?: string,
 *   bundledThemeDir?: string,
 *   bundledBlocksDir?: string,
 * }} options
 */
export async function runBuild({
  config,
  includeDrafts = false,
  stdout = process.stdout,
  stderr = process.stderr,
  contentAdapter: injectedContentAdapter = null,
  startSession = startPlaygroundSession,
  fetchImpl = globalThis.fetch,
  wpVersionFetcher = globalThis.fetch,
  beforeSwapHook = null,
  afterSwapHook = null,
  bridgeDir,
  bundledThemeDir,
  bundledBlocksDir,
}) {
  if (!config || !config.paths?.docs || !config.paths?.output) {
    throw new BuildError('Invalid build configuration: missing resolved project paths.', {
      stage: 'config',
    });
  }

  // 1. Freeze inputs, lightweight block directives, and canonical routes before starting Playground
  const contentAdapter = await loadContentAdapter(injectedContentAdapter);
  const blockRegistry = discoverBlocks({ blocks: config.paths.blocks });
  const parseOptions = {
    directives: blockRegistry.directives,
    fencedCode: blockRegistry.fencedCode,
  };
  const contentTypes = getContentTypes(config);
  const fullScan = scanProjectDocuments(config, contentAdapter, {
    includeDrafts: true,
    parseOptions,
  });
  const allDocuments = fullScan.documents;
  const includedDocuments = includeDrafts
    ? allDocuments
    : allDocuments.filter((doc) => (doc.metadata?.status ?? 'publish') !== 'draft');

  if (includedDocuments.length === 0) {
    throw new BuildError(
      includeDrafts
        ? `No documents found under "${config.relativePaths.docs}/".`
        : `No published documents found under "${config.relativePaths.docs}/".`,
      {
        stage: 'build',
        path: config.paths.docs,
        hint: includeDrafts
          ? 'Create at least one Markdown file such as docs/pages/index.md.'
          : 'Publish at least one document (status: publish) or run "gutendocs build --include-drafts".',
      },
    );
  }

  // Validate all config-level and document-level metadata assets (including shadowed defaults)
  // and reserved output collisions before starting WordPress Playground.
  for (const asset of extractConfigAssets(config)) {
    resolveMetadataAsset(config, asset.rawPath, {
      entryPath: null,
      field: asset.field,
      file: config.configPath,
      line: asset.line,
      column: asset.column,
    });
  }
  for (const doc of allDocuments) {
    for (const asset of extractMetadataAssets(doc.parsedDocument ?? doc)) {
      resolveMetadataAsset(config, asset.rawPath, {
        entryPath: doc.relPath,
        field: asset.field,
        file: doc.absPath ?? doc.relPath,
        line: asset.line,
        column: asset.column,
      });
    }
  }
  validateReservedOutputCollisions(config, allDocuments);

  const resolvedByKey = new Map();
  for (const doc of includedDocuments) {
    resolvedByKey.set(doc.key, getResolvedMetadata(config, doc));
  }
  const discoveryPlan = planDiscovery(config, includedDocuments);

  const navigation = buildNavigation(allDocuments, {
    contentTypes,
    includeDrafts,
  });

  const stagingDir = createStagingDirectory(config.paths.output);
  let session = null;

  try {
    // 2. Start fresh read-only headless Playground session (source writes & auto-login disabled)
    const sessionOpts = {
      config,
      mode: 'build',
      includeDrafts,
      contentAdapter,
      wpVersionFetcher,
    };
    if (bridgeDir) sessionOpts.bridgeDir = bridgeDir;
    if (bundledThemeDir) sessionOpts.bundledThemeDir = bundledThemeDir;
    if (bundledBlocksDir) sessionOpts.bundledBlocksDir = bundledBlocksDir;

    session = await startSession(sessionOpts);

    if (session.mode !== 'build' || session.loginSecret) {
      throw new BuildError(
        'Refusing static build: Playground session is not in anonymous read-only build mode.',
        { stage: 'security' },
      );
    }

    // 3. Render every canonical route via strictly anonymous HTTP GET
    const renderedPages = [];
    for (const doc of includedDocuments) {
      const routeUrl = `${session.playgroundOrigin}${doc.route}`;
      let res;
      try {
        res = await fetchImpl(routeUrl, {
          method: 'GET',
          redirect: 'manual',
        });
      } catch (err) {
        throw new BuildError(
          `HTTP request failed while rendering route "${doc.route}" for "${doc.relPath}": ${err.message}`,
          {
            stage: 'render',
            path: doc.relPath,
            target: doc.route,
            cause: err,
          },
        );
      }

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location') || '(none)';
        throw new BuildError(
          `Unexpected redirect (HTTP ${res.status} -> "${location}") while rendering route "${doc.route}" for "${doc.relPath}".`,
          {
            stage: 'render',
            path: doc.relPath,
            target: doc.route,
            hint: 'Ensure WordPress permalinks and plugins serve canonical Gutendocs routes without redirecting.',
          },
        );
      }

      if (res.status < 200 || res.status >= 300) {
        throw new BuildError(
          `Failed to render route "${doc.route}" for "${doc.relPath}" (HTTP ${res.status}).`,
          {
            stage: 'render',
            path: doc.relPath,
            target: doc.route,
            hint: 'Check that the document imported cleanly and no active plugin or theme broke route resolution.',
          },
        );
      }

      const rawHtml = await res.text();
      if (!rawHtml.trim()) {
        throw new BuildError(
          `Empty HTML response while rendering route "${doc.route}" for "${doc.relPath}".`,
          {
            stage: 'render',
            path: doc.relPath,
            target: doc.route,
          },
        );
      }

      renderedPages.push({ doc, rawHtml });
    }

    // 4. Process slots, ToC, Pagefind boundaries, responsive images, and HTML/CSS asset rewriting
    let assetPipeline = null;
    const imageProcessor = new ResponsiveImageProcessor({
      stagingDir,
      registerEmittedAsset: (relPath) => assetPipeline?.registerEmittedAsset(relPath),
    });

    assetPipeline = new AssetPipeline({
      config,
      stagingDir,
      playgroundOrigin: session.playgroundOrigin,
      documents: includedDocuments,
      allDocuments,
      imageProcessor,
      fetchImpl,
    });

    let clientScriptRelPath = null;
    function ensureClientScript() {
      if (!clientScriptRelPath) {
        const emitted = emitClientScript(stagingDir);
        clientScriptRelPath = emitted.relPath;
        assetPipeline.registerEmittedAsset(clientScriptRelPath);
      }
      return clientScriptRelPath;
    }

    const searchSlotMarkup = renderSearchSlotHtml();

    for (const { doc, rawHtml } of renderedPages) {
      const outputRelPath = routeToOutputRelPath(doc.route);
      const rootRel = siteRootRelativePath(outputRelPath);
      const resolved = resolvedByKey.get(doc.key) ?? getResolvedMetadata(config, doc);
      const ast = parse5.parse(rawHtml);

      // Strip known WordPress core dynamic-only head/emoji/speculationrules tags
      stripWordPressCoreNoise(ast, session.playgroundOrigin);

      // Strip managed SEO/social/discovery head tags before asset rewriting so obsolete
      // WordPress/theme head URLs are never fetched or retained
      stripManagedHead(ast);

      // Extract headings, preserve/deduplicate IDs, and build ToC HTML
      const { tocHtml } = extractTocAndStampHeadings(ast);

      // Populate present data-gutendocs slots, hide empty controls, and apply Pagefind boundaries
      const slotResult = applySlotsAndPagefind(ast, {
        slots: {
          sidebar: renderSidebarHtml(navigation, {
            currentRoute: doc.route,
            currentOutputRelPath: outputRelPath,
          }),
          toc: tocHtml,
          'prev-next': renderPrevNextHtml(navigation, {
            currentKey: doc.key,
            currentOutputRelPath: outputRelPath,
          }),
          search: searchSlotMarkup,
        },
        indexable: true,
      });

      // Rewrite links, .md refs, responsive images, and recursive CSS/JS/media assets
      await assetPipeline.rewriteDocument(ast, {
        doc,
        fromOutputRelPath: outputRelPath,
      });

      // Emit managed SEO, social card, canonical, and RSS discovery head tags
      await applyDocumentHead(ast, {
        config,
        doc,
        resolved,
        assetPipeline,
        plan: discoveryPlan,
        outputRelPath,
      });

      // Attach lazy client script when search slot or mobile sidebar toggle is present
      if (slotResult.hasSearchSlot || slotResult.hasSidebarToggle) {
        const scriptRel = ensureClientScript();
        const scriptHref = relativeFileHref(outputRelPath, scriptRel);
        const bodyEl = findElements(ast, (n) => n.tagName === 'body')[0];
        const htmlEl = findElements(ast, (n) => n.tagName === 'html')[0];
        const targetContainer = bodyEl ?? htmlEl ?? ast;
        appendHtmlFragment(
          targetContainer,
          `\n<script defer src="${escapeAttr(scriptHref)}" data-gutendocs-root="${escapeAttr(rootRel)}"></script>\n`,
        );
      }

      const finalHtml = parse5.serialize(ast);

      // Defense-in-depth validation before writing to staging
      assetPipeline.validateFinalPage(ast, finalHtml, { doc });

      const destAbsPath = path.join(stagingDir, ...outputRelPath.split('/'));
      mkdirSync(path.dirname(destAbsPath), { recursive: true });
      writeFileSync(destAbsPath, finalHtml, 'utf8');
    }

    const wordpressVersion = session.wordpressVersion || config.wordpress;
    const warnings = Array.isArray(session.warnings) ? [...session.warnings] : [];

    // 5. Shut down Playground cleanly before discovery output, indexing, and atomic swap
    await session.stop();
    session = null;

    // 6. Write generated discovery files (sitemap.xml, RSS feeds, robots.txt) exclusively to staging
    writeDiscovery(stagingDir, discoveryPlan);

    // 7. Run Pagefind search indexer against the completed HTML staging tree
    const searchResult = await buildPagefindIndex(stagingDir);

    // 8. Validate staging tree, swap atomically into paths.output with rollback, and write .gutendocs/build-manifest.json
    const manifest = await atomicSwapWithManifest({
      projectRoot: config.projectRoot,
      outputDir: config.paths.output,
      stagingDir,
      wordpressVersion,
      preview: Boolean(includeDrafts),
      beforeSwapHook,
      afterSwapHook,
    });

    const summary = {
      outputDir: config.paths.output,
      relativeOutputDir: config.relativePaths.output,
      wordpressVersion,
      preview: Boolean(includeDrafts),
      renderedPages: renderedPages.length,
      processedAssets: assetPipeline.processedAssetCount,
      indexedPages: searchResult.indexedPages,
      warnings,
      manifest,
    };

    if (stderr) {
      for (const warning of warnings) {
        stderr.write(`${warning}\n`);
      }
    }

    if (!config.siteUrl && stdout) {
      stdout.write(
        'No siteUrl configured. Skipping canonical and social URLs, sitemap and RSS.\n',
      );
    }

    if (stdout) {
      const pageLabel = summary.renderedPages === 1 ? 'page' : 'pages';
      const assetLabel = summary.processedAssets === 1 ? 'asset' : 'assets';
      const indexedLabel = summary.indexedPages === 1 ? 'page' : 'pages';
      const previewTag = summary.preview ? ' (preview: includes drafts)' : '';
      stdout.write(
        `Built ${summary.renderedPages} ${pageLabel}, ${summary.processedAssets} ${assetLabel}, indexed ${summary.indexedPages} ${indexedLabel} -> ${summary.relativeOutputDir}/${previewTag}\n`,
      );
    }

    return summary;
  } catch (err) {
    // Ensure staging dir is always cleaned up on failure; existing paths.output stays untouched
    try {
      if (existsSync(stagingDir)) {
        rmSync(stagingDir, { recursive: true, force: true });
      }
    } catch {
      // ignore cleanup errors
    }
    throw err;
  } finally {
    if (session) {
      await session.stop();
    }
  }
}

export const buildSite = runBuild;
export default runBuild;

export {
  applyDocumentHead,
  applySlotsAndPagefind,
  AssetPipeline,
  atomicSwapWithManifest,
  BuildError,
  buildNavigation,
  buildPagefindIndex,
  createStagingDirectory,
  emitClientScript,
  extractTocAndStampHeadings,
  planDiscovery,
  renderPrevNextHtml,
  renderSearchSlotHtml,
  renderSidebarHtml,
  resolveSearchResultUrl,
  ResponsiveImageProcessor,
  stripManagedHead,
  stripWordPressCoreNoise,
  validateReservedOutputCollisions,
  validateStagingTree,
  writeDiscovery,
};
