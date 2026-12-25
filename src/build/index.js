import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import * as parse5 from 'parse5';
import { discoverBlocks } from '../blocks/index.js';
import {
  extractConfigAssets,
  getContentTypes,
  resolveMetadataAsset,
  resolveStaticFiles,
} from '../config/index.js';
import { extractMetadataAssets } from '../content/metadata.js';
import {
  buildContentGraph,
  diagnoseRenderedLinks,
  validateContentGraph,
} from '../content/graph.js';
import {
  loadContentAdapter,
  startPlaygroundSession,
} from '../playground/index.js';
import { AssetPipeline, stripWordPressCoreNoise } from './assets.js';
import {
  attachPlainCodeCopyScript,
  emitClientScript,
  emitCodeViewScript,
  hasOptedInPlainCodeBlock,
  resolveSearchResultUrl,
} from './client.js';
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
  getAttr,
  relativeFileHref,
  routeToOutputRelPath,
  siteRootRelativePath,
  walkElements,
} from './html-utils.js';
import { ResponsiveImageProcessor } from './images.js';
import { buildNavigation, renderPrevNextHtml, renderSidebarHtml } from './navigation.js';
import {
  isGeneratedRedirectStub,
  renderRedirectStub,
  writeRedirectStubs,
} from './redirects.js';
import { buildPagefindIndex } from './search.js';
import { applySlotsAndPagefind, renderSearchSlotHtml } from './slots.js';
import {
  atomicSwapWithManifest,
  createStagingDirectory,
  validateStagingTree,
} from './staging.js';
import { validateStaticFileCollisions, writeStaticFiles } from './static-files.js';
import { extractTocAndStampHeadings, slugifyHeading } from './toc.js';

function normalizeBuildErrorPath(file, config) {
  if (!file || typeof file !== 'string') return null;
  const posix = file.replace(/\\/g, '/');
  const relDocs = config?.relativePaths?.docs
    ? config.relativePaths.docs.replace(/\\/g, '/').replace(/\/+$/, '')
    : null;
  if (path.isAbsolute(file)) {
    if (config?.paths?.docs) {
      const relFromDocs = path.relative(config.paths.docs, file).replace(/\\/g, '/');
      if (relFromDocs && !relFromDocs.startsWith('..') && !path.isAbsolute(relFromDocs)) {
        return relFromDocs;
      }
    }
    if (config?.projectRoot) {
      const relFromRoot = path.relative(config.projectRoot, file).replace(/\\/g, '/');
      if (relFromRoot && !relFromRoot.startsWith('..') && !path.isAbsolute(relFromRoot)) {
        return relFromRoot;
      }
    }
    return posix;
  }
  if (relDocs && posix.startsWith(`${relDocs}/`)) {
    return posix.slice(relDocs.length + 1);
  }
  return posix;
}

function formatDiagnosticLine(diag) {
  const loc =
    diag.file && Number.isInteger(diag.line) && diag.line > 0
      ? `${diag.file}:${diag.line}${Number.isInteger(diag.column) && diag.column > 0 ? `:${diag.column}` : ''}`
      : diag.file || '(unknown)';
  const codePrefix = diag.code ? `[${diag.code}] ` : '';
  const targetSuffix =
    diag.target && !String(diag.message || '').includes(diag.target)
      ? ` (${diag.target})`
      : '';
  const fixSuffix = diag.fix ? ` Fix: ${diag.fix}` : '';
  return `${loc}: ${codePrefix}${diag.message}${targetSuffix}${fixSuffix}`;
}

function createValidationBuildError(errors, config, stage = 'validate') {
  const first = errors[0];
  const lines = errors.map((d) => formatDiagnosticLine(d));
  const message =
    errors.length === 1
      ? lines[0]
      : `Build validation failed with ${errors.length} errors:\n${lines.map((l) => `- ${l}`).join('\n')}`;
  const err = new BuildError(message, {
    stage,
    path: normalizeBuildErrorPath(first?.file, config),
    target: first?.target ?? null,
    hint: first?.fix ?? null,
  });
  err.code = first?.code ?? null;
  err.diagnostics = errors;
  return err;
}

function collectRenderedAnchors(document) {
  const anchors = new Set();
  walkElements(document, (node) => {
    const id = getAttr(node, 'id');
    if (id && id.trim().length > 0) {
      anchors.add(id.trim());
    }
    if (node.tagName === 'a') {
      const name = getAttr(node, 'name');
      if (name && name.trim().length > 0) {
        anchors.add(name.trim());
      }
    }
  });
  return anchors;
}

function throwIfBuildAborted(signal) {
  if (signal?.aborted) {
    const err = new BuildError('Build aborted.', {
      stage: 'build',
      cause: signal.reason,
    });
    err.name = 'AbortError';
    err.code = 'ABORT_ERR';
    throw err;
  }
}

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
 *   progress?: { start?: Function, phase?: Function, update?: Function, done?: Function, warn?: Function }|null,
 *   signal?: AbortSignal,
 *   retryCommand?: string,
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
  progress = null,
  signal = undefined,
  retryCommand = 'gutendocs build',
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

  throwIfBuildAborted(signal);
  progress?.start?.('check', 'Checking project and content');

  const emittedWarnings = new Set();
  function emitWarnings(warnings) {
    if ((!stderr && !progress) || !Array.isArray(warnings)) return;
    for (const diag of warnings) {
      const dedupeKey = `${diag.code ?? ''}|${diag.file ?? ''}|${diag.line ?? ''}|${diag.column ?? ''}|${diag.target ?? ''}|${diag.message ?? ''}`;
      if (emittedWarnings.has(dedupeKey)) continue;
      emittedWarnings.add(dedupeKey);
      const line = `Warning: ${formatDiagnosticLine(diag)}`;
      if (progress?.warn) {
        progress.warn(line);
      } else if (stderr) {
        stderr.write(`${line}\n`);
      }
    }
  }

  // 1. Freeze inputs, lightweight block directives, content graph, and canonical routes before starting Playground
  const contentAdapter = await loadContentAdapter(injectedContentAdapter);
  const blockRegistry = discoverBlocks({ blocks: config.paths.blocks });
  const parseOptions = {
    directives: blockRegistry.directives,
    fencedCode: blockRegistry.fencedCode,
  };
  const contentTypes = getContentTypes(config);
  let graph;
  try {
    graph = buildContentGraph(config, {
      contentAdapter,
      includeDrafts: true,
      parseOptions,
      blocks: blockRegistry.blocks,
    });
  } catch (err) {
    if (err instanceof BuildError) {
      throw err;
    }
    const wrapped = new BuildError(err?.message ?? String(err), {
      stage: 'validate',
      path: normalizeBuildErrorPath(err?.path, config),
      target: err?.diagnostics?.[0]?.target ?? null,
      hint: err?.hint ?? null,
      cause: err,
    });
    wrapped.code = err?.code ?? err?.diagnostics?.[0]?.code ?? null;
    if (Array.isArray(err?.diagnostics) && err.diagnostics.length > 0) {
      wrapped.diagnostics = err.diagnostics;
    }
    throw wrapped;
  }
  const graphValidation = validateContentGraph(graph, { config });
  emitWarnings(graphValidation.warnings);
  if (!graphValidation.ok && graphValidation.errors.length > 0) {
    throw createValidationBuildError(graphValidation.errors, config, 'validate');
  }

  const allDocuments = graph.documents;
  const includedDocuments = includeDrafts
    ? allDocuments
    : allDocuments.filter((doc) => (doc.metadata?.status ?? 'publish') !== 'draft');

  // Active redirects include ONLY aliases owned by published documents (even in preview builds)
  const activeRedirects = Array.isArray(graph.redirects)
    ? graph.redirects
        .filter((entry) => {
          const aliasInfo = graph.aliasMap?.get(entry.from);
          return !aliasInfo || aliasInfo.ownerStatus === 'publish';
        })
        .map((entry) => ({
          from: entry.from,
          to: entry.to,
          status: 301,
        }))
        .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0))
    : [];
  const activeAliasRoutes = new Map(activeRedirects.map((entry) => [entry.from, entry.to]));
  const redirectSiteUrl = config.siteUrl ?? null;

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
  validateStaticFileCollisions(config, allDocuments, activeRedirects);
  resolveStaticFiles(config);

  const resolvedByKey = new Map();
  for (const doc of includedDocuments) {
    resolvedByKey.set(doc.key, getResolvedMetadata(config, doc));
  }
  const discoveryPlan = planDiscovery(config, includedDocuments);

  const navigation = buildNavigation(allDocuments, {
    contentTypes,
    includeDrafts,
  });

  throwIfBuildAborted(signal);
  progress?.done?.();

  const stagingDir = createStagingDirectory(config.paths.output);
  let session = null;

  try {
    // 2. Start fresh read-only headless Playground session (source writes & auto-login disabled)
    const buildWorkers = includedDocuments.length >= 12 ? 2 : 1;
    const sessionOpts = {
      config,
      mode: 'build',
      includeDrafts,
      workers: buildWorkers,
      contentAdapter,
      wpVersionFetcher,
      progress,
      signal,
      retryCommand,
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

    throwIfBuildAborted(signal);

    // 3. Render every canonical route via strictly anonymous HTTP GET
    progress?.start?.('render', 'Rendering pages', {
      current: 0,
      total: includedDocuments.length,
    });
    const renderConcurrency = buildWorkers > 1 ? Math.min(buildWorkers, includedDocuments.length) : 1;
    const renderedPages = new Array(includedDocuments.length);
    const renderAbortController = new AbortController();
    const onCallerAbort = () => renderAbortController.abort(signal.reason);
    if (signal) {
      if (signal.aborted) {
        renderAbortController.abort(signal.reason);
      } else {
        signal.addEventListener('abort', onCallerAbort, { once: true });
      }
    }
    const renderErrors = new Map();
    let nextIndex = 0;
    let completed = 0;

    async function renderWorker() {
      while (!renderAbortController.signal.aborted) {
        const idx = nextIndex;
        if (idx >= includedDocuments.length) {
          return;
        }
        nextIndex += 1;
        const doc = includedDocuments[idx];
        const routeUrl = `${session.playgroundOrigin}${doc.route}`;
        try {
          let res;
          try {
            res = await fetchImpl(routeUrl, {
              method: 'GET',
              redirect: 'manual',
              signal: renderAbortController.signal,
            });
          } catch (err) {
            if (signal?.aborted || renderAbortController.signal.aborted) {
              return;
            }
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

          if (renderAbortController.signal.aborted) {
            return;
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

          let rawHtml;
          try {
            rawHtml = await res.text();
          } catch (err) {
            if (signal?.aborted || renderAbortController.signal.aborted) {
              return;
            }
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

          if (renderAbortController.signal.aborted) {
            return;
          }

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

          renderedPages[idx] = { doc, rawHtml };
          completed += 1;
          progress?.update?.({
            current: completed,
            total: includedDocuments.length,
          });
        } catch (err) {
          if (signal?.aborted) {
            renderAbortController.abort(signal.reason);
            return;
          }
          renderErrors.set(idx, err);
          renderAbortController.abort(err);
          return;
        }
      }
    }

    try {
      await Promise.all(Array.from({ length: renderConcurrency }, () => renderWorker()));
    } finally {
      if (signal) {
        signal.removeEventListener('abort', onCallerAbort);
      }
    }

    if (signal?.aborted) {
      throwIfBuildAborted(signal);
    }
    if (renderErrors.size > 0) {
      const lowestIdx = Math.min(...renderErrors.keys());
      throw renderErrors.get(lowestIdx);
    }
    progress?.done?.();

    throwIfBuildAborted(signal);

    // 4. Process slots, ToC, Pagefind boundaries, responsive images, and HTML/CSS asset rewriting
    progress?.start?.('assets', 'Processing assets and images', {
      current: 0,
      total: renderedPages.length,
    });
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
      aliasRoutes: activeAliasRoutes,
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

    const customCodeViewPath = bundledBlocksDir
      ? path.join(bundledBlocksDir, 'code', 'view.js')
      : null;
    const codeViewScriptPath =
      customCodeViewPath && existsSync(customCodeViewPath)
        ? customCodeViewPath
        : blockRegistry.blocks.get('gutendocs/code')?.files?.viewScript;
    let codeViewScriptRelPath = null;
    function ensureCodeViewScript() {
      if (!codeViewScriptRelPath) {
        const emitted = emitCodeViewScript(stagingDir, codeViewScriptPath);
        codeViewScriptRelPath = emitted.relPath;
        assetPipeline.registerEmittedAsset(codeViewScriptRelPath);
      }
      return codeViewScriptRelPath;
    }

    const searchSlotMarkup = renderSearchSlotHtml();
    const allRenderedAnchors = new Map();
    const finalPages = [];

    for (const { doc, rawHtml } of renderedPages) {
      throwIfBuildAborted(signal);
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
        const htmlEl = ast.childNodes?.find((n) => n.tagName === 'html') ?? null;
        const bodyEl = htmlEl?.childNodes?.find((n) => n.tagName === 'body') ?? null;
        const targetContainer = bodyEl ?? htmlEl ?? ast;
        appendHtmlFragment(
          targetContainer,
          `\n<script defer src="${escapeAttr(scriptHref)}" data-gutendocs-root="${escapeAttr(rootRel)}"></script>\n`,
        );
      }

      // Attach progressive plain core/code copy script once on plain-code-only pages
      attachPlainCodeCopyScript(ast, {
        outputRelPath,
        ensureScript: ensureCodeViewScript,
      });

      allRenderedAnchors.set(doc.key, collectRenderedAnchors(ast));

      const finalHtml = parse5.serialize(ast);

      // Defense-in-depth validation before writing to staging
      assetPipeline.validateFinalPage(ast, finalHtml, { doc });

      finalPages.push({ doc, outputRelPath, finalHtml });
      progress?.update?.({
        current: finalPages.length,
        total: renderedPages.length,
      });
    }
    const renderedPageCount = renderedPages.length;
    renderedPages.length = 0;
    progress?.done?.();

    throwIfBuildAborted(signal);

    // Verify rendered-only links and plugin/theme anchors across all rendered pages
    progress?.start?.('stage', 'Checking links and staging HTML');
    const renderedErrors = [];
    const renderedWarnings = [];
    for (const { doc, finalHtml } of finalPages) {
      const renderedDiagnostics = diagnoseRenderedLinks(graph, {
        key: doc.key,
        html: finalHtml,
        allRenderedAnchors,
      });
      for (const diag of renderedDiagnostics) {
        if (diag.severity === 'error') {
          renderedErrors.push(diag);
        } else if (diag.severity === 'warning') {
          renderedWarnings.push(diag);
        }
      }
    }
    emitWarnings(renderedWarnings);
    if (renderedErrors.length > 0) {
      throw createValidationBuildError(renderedErrors, config, 'validate');
    }

    for (const { outputRelPath, finalHtml } of finalPages) {
      const destAbsPath = path.join(stagingDir, ...outputRelPath.split('/'));
      mkdirSync(path.dirname(destAbsPath), { recursive: true });
      writeFileSync(destAbsPath, finalHtml, 'utf8');
    }
    progress?.done?.();

    const wordpressVersion = session.wordpressVersion || config.wordpress;
    const warnings = Array.isArray(session.warnings) ? [...session.warnings] : [];

    // 5. Shut down Playground cleanly before discovery output, indexing, and atomic swap
    progress?.start?.('shutdown', 'Stopping WordPress');
    await session.stop();
    session = null;
    progress?.done?.();

    throwIfBuildAborted(signal);

    // 6. Write generated discovery files (sitemap.xml, RSS feeds, robots.txt) exclusively to staging
    progress?.start?.('discovery', 'Writing discovery files');
    writeDiscovery(stagingDir, discoveryPlan);
    progress?.done?.();

    throwIfBuildAborted(signal);

    // 7. Run Pagefind search indexer against the completed HTML staging tree
    progress?.start?.('index', 'Indexing search');
    const searchResult = await buildPagefindIndex(stagingDir);
    progress?.done?.();

    throwIfBuildAborted(signal);

    // 7b. Write static HTML redirect stubs AFTER Pagefind indexing so stubs are never indexed
    // 8. Validate staging tree, swap atomically into paths.output with rollback, and write .gutendocs/build-manifest.json
    progress?.start?.('output', 'Writing output');
    writeRedirectStubs(stagingDir, activeRedirects, redirectSiteUrl);
    writeStaticFiles(stagingDir, config);

    const manifest = await atomicSwapWithManifest({
      projectRoot: config.projectRoot,
      outputDir: config.paths.output,
      stagingDir,
      wordpressVersion,
      preview: Boolean(includeDrafts),
      redirects: activeRedirects,
      redirectSiteUrl,
      beforeSwapHook,
      afterSwapHook,
    });
    progress?.done?.();

    const summary = {
      outputDir: config.paths.output,
      relativeOutputDir: config.relativePaths.output,
      wordpressVersion,
      preview: Boolean(includeDrafts),
      renderedPages: renderedPageCount,
      processedAssets: assetPipeline.processedAssetCount,
      indexedPages: searchResult.indexedPages,
      redirects: activeRedirects,
      warnings,
      manifest,
    };

    if (progress?.warn) {
      for (const warning of warnings) {
        progress.warn(warning);
      }
    } else if (stderr) {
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
      try {
        await session.stop();
      } catch {
        // Ignore shutdown errors when unwinding a build failure
      }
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
  attachPlainCodeCopyScript,
  BuildError,
  buildNavigation,
  buildPagefindIndex,
  createStagingDirectory,
  emitClientScript,
  emitCodeViewScript,
  extractTocAndStampHeadings,
  hasOptedInPlainCodeBlock,
  isGeneratedRedirectStub,
  planDiscovery,
  renderPrevNextHtml,
  renderRedirectStub,
  renderSearchSlotHtml,
  renderSidebarHtml,
  resolveSearchResultUrl,
  ResponsiveImageProcessor,
  slugifyHeading,
  stripManagedHead,
  stripWordPressCoreNoise,
  validateReservedOutputCollisions,
  validateStagingTree,
  validateStaticFileCollisions,
  writeDiscovery,
  writeRedirectStubs,
  writeStaticFiles,
};
