import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import * as parse5 from 'parse5';
import { discoverBlocks } from '../blocks/index.js';
import { readPackageVersion } from '../cli/version.js';
import { DEFAULT_BUILD_WORKERS, resolveStaticFiles } from '../config/index.js';
import { checkProject, formatDiagnosticLine } from '../content/check.js';
import { diagnoseRenderedLinks } from '../content/graph.js';
import { checkInputInventoryFreshness, collectInputInventory } from '../deploy/manifest.js';
import { compareSiblings } from '../playground/page-ordering.js';
import { startPlaygroundSession } from '../playground/runner.js';
import { AssetPipeline, createBlockedRssError, stripWordPressCoreNoise } from './assets.js';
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
  applySlotsAndPagefind,
  escapeAttr,
  escapeHtml,
  getAttr,
  relativeFileHref,
  relativePageHref,
  renderSearchDialogHtml,
  renderSearchSlotHtml,
  routeToOutputRelPath,
  siteRootRelativePath,
  walkElementsReadOnly,
} from './html-utils.js';
import { ResponsiveImageProcessor } from './images.js';
import { isGeneratedRedirectStub, renderRedirectStub, writeRedirectStubs } from './redirects.js';
import { buildPagefindIndex } from './search.js';
import { atomicSwapWithManifest, createStagingDirectory, validateStagingTree } from './staging.js';
import { validateStaticFileCollisions, writeStaticFiles } from './static-files.js';
import { extractTocAndStampHeadings, slugifyHeading } from './toc.js';

const DEFAULT_BUNDLED_THEME_DIR = path.resolve(import.meta.dirname, '../theme');
const DEFAULT_BUNDLED_BLOCKS_DIR = path.resolve(import.meta.dirname, '../blocks');
const BLOCK_RENDER_WARNING_CODES = new Set(['block-default-render', 'block-saved-wrapper']);

function normalizeBuildErrorPath(file, config) {
  if (!file || typeof file !== 'string') return null;
  const posix = file.replace(/\\/g, '/');
  const relDocs = config?.relativePaths?.docs?.replace(/\\/g, '/').replace(/\/+$/, '') || null;
  if (path.isAbsolute(file)) {
    for (const base of [config?.paths?.docs, config?.projectRoot]) {
      if (!base) continue;
      const rel = path.relative(base, file).replace(/\\/g, '/');
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel;
    }
    return posix;
  }
  return relDocs && posix.startsWith(`${relDocs}/`) ? posix.slice(relDocs.length + 1) : posix;
}

function createValidationBuildError(errors, config, stage = 'validate') {
  const first = errors[0];
  const lines = errors.map((d) => formatDiagnosticLine(d));
  const msg = errors.length === 1
    ? lines[0]
    : `Build validation failed with ${errors.length} errors:\n${lines.map((l) => `- ${l}`).join('\n')}`;
  const err = new BuildError(msg, {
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
  walkElementsReadOnly(document, (node) => {
    const id = getAttr(node, 'id')?.trim();
    if (id) anchors.add(id);
    if (node.tagName === 'a') {
      const name = getAttr(node, 'name')?.trim();
      if (name) anchors.add(name);
    }
  });
  return anchors;
}

export function orderNavigationByType(documents) {
  const byType = Map.groupBy(documents, (doc) => doc.wpType);
  for (const [type, group] of byType) {
    const keys = new Set(group.map((doc) => doc.key));
    const children = Map.groupBy(group, (doc) =>
      doc.hierarchical !== false && keys.has(doc.parentKey) ? doc.parentKey : null,
    );
    for (const siblings of children.values()) siblings.sort(compareSiblings).reverse();
    const stack = children.get(null) ?? [];
    const ordered = [];
    while (stack.length) {
      const doc = stack.pop();
      ordered.push(doc);
      const descendants = children.get(doc.key);
      if (descendants) stack.push(...descendants);
    }
    byType.set(type, ordered);
  }
  return byType;
}

function renderCompatNavSlots(orderedDocs, currentDoc, fromOutputRelPath) {
  const items = orderedDocs.map((entry) => {
    const href = relativePageHref(fromOutputRelPath, entry.route);
    const title = entry.metadata?.title || entry.route;
    const current = entry.key === currentDoc.key ? ' aria-current="page"' : '';
    return `<li><a href="${escapeAttr(href)}"${current}>${escapeHtml(title)}</a></li>`;
  });
  const idx = orderedDocs.findIndex((entry) => entry.key === currentDoc.key);
  const neighbors = [];
  if (idx > 0) {
    const prev = orderedDocs[idx - 1];
    neighbors.push(`<a rel="prev" href="${escapeAttr(relativePageHref(fromOutputRelPath, prev.route))}">${escapeHtml(prev.metadata?.title || prev.route)}</a>`);
  }
  if (idx >= 0 && idx < orderedDocs.length - 1) {
    const next = orderedDocs[idx + 1];
    neighbors.push(`<a rel="next" href="${escapeAttr(relativePageHref(fromOutputRelPath, next.route))}">${escapeHtml(next.metadata?.title || next.route)}</a>`);
  }
  return { sidebar: items.length > 0 ? `<ul>${items.join('')}</ul>` : '', prevNext: neighbors.join('') };
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  const err = new BuildError('Build aborted.', { stage: 'build', cause: signal.reason });
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  throw err;
}

function findConfiguredRssBlock(node) {
  for (const child of node?.children ?? []) {
    if (child?.name === 'core/rss') {
      const feedUrl = typeof child.attrs?.feedURL === 'string' ? child.attrs.feedURL.trim() : '';
      if (feedUrl) return feedUrl;
    }
    const nested = findConfiguredRssBlock(child);
    if (nested) return nested;
  }
  return null;
}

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
  if (!config?.paths?.docs || !config?.paths?.output) {
    throw new BuildError('Invalid build configuration: missing resolved project paths.', { stage: 'config' });
  }
  throwIfAborted(signal);
  progress?.start?.('check', 'Checking project and content');

  const emittedWarnings = new Set();
  const collectedWarnings = [];

  const emitWarningLine = (line, dedupeKey = line) => {
    if (!line || emittedWarnings.has(dedupeKey)) return;
    emittedWarnings.add(dedupeKey);
    collectedWarnings.push(line);
    if (progress?.warn) progress.warn(line);
    else stderr?.write(`${line}\n`);
  };

  const emitWarnings = (warnings) => {
    if (!Array.isArray(warnings)) return;
    for (const d of warnings) {
      const key = `${d.code ?? ''}|${d.file ?? ''}|${d.line ?? ''}|${d.column ?? ''}|${d.target ?? ''}|${d.message ?? ''}`;
      emitWarningLine(`Warning: ${formatDiagnosticLine(d)}`, key);
    }
  };

  // 1. Single validation pass via checkProject (skipping inverse round-trip check during build)
  const checkDeps = {
    discoverBlocksFn: () => discoverBlocks({ blocks: config.paths.blocks }),
    skipRoundTrip: true,
    ...(injectedContentAdapter ? { contentAdapter: injectedContentAdapter } : {}),
  };
  const checkResult = await checkProject(config, checkDeps);
  const deferredBlockWarnings = [];
  const preBuildWarnings = [];
  for (const w of checkResult.warnings ?? []) {
    (BLOCK_RENDER_WARNING_CODES.has(w?.code) ? deferredBlockWarnings : preBuildWarnings).push(w);
  }
  emitWarnings(preBuildWarnings);
  if (checkResult.exitCode !== 0 && checkResult.errors?.length > 0) {
    throw createValidationBuildError(checkResult.errors, config, 'validate');
  }

  const graph = checkResult.graph;
  const blockRegistry = checkResult.blockRegistry ?? discoverBlocks({ blocks: config.paths.blocks });
  const allDocuments = graph?.documents ?? [];
  const includedDocuments = includeDrafts
    ? allDocuments.filter((d) => (d.metadata?.status ?? 'publish') !== 'trash')
    : allDocuments.filter((d) => (d.metadata?.status ?? 'publish') === 'publish');

  const activeRedirects = Array.isArray(graph?.redirects)
    ? graph.redirects
        .filter((entry) => {
          const info = graph.aliasMap?.get(entry.from);
          return !info || info.ownerStatus === 'publish';
        })
        .map((entry) => ({ from: entry.from, to: entry.to, status: 301 }))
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

  validateReservedOutputCollisions(config, allDocuments);
  validateStaticFileCollisions(config, allDocuments, activeRedirects);
  resolveStaticFiles(config);
  for (const doc of includedDocuments) {
    const feedUrl = findConfiguredRssBlock(doc?.parsedDocument?.tree);
    if (feedUrl) throw createBlockedRssError(doc.relPath, feedUrl);
  }

  const resolvedByKey = new Map(includedDocuments.map((doc) => [doc.key, getResolvedMetadata(config, doc)]));
  const discoveryPlan = planDiscovery(config, includedDocuments);

  const buildMode = includeDrafts ? 'drafts' : 'public';
  const toolVersion = readPackageVersion();
  const extraRoots = [
    bundledThemeDir ?? DEFAULT_BUNDLED_THEME_DIR,
    bundledBlocksDir ?? DEFAULT_BUNDLED_BLOCKS_DIR,
  ];
  const inputInventory = collectInputInventory(config, { mode: buildMode, toolVersion, extraRoots });

  throwIfAborted(signal);
  progress?.done?.();

  const stagingDir = createStagingDirectory(config.paths.output);
  let session = null;
  let stopSessionPromise = null;

  try {
    const configuredWorkers = config.buildWorkers ?? DEFAULT_BUILD_WORKERS;
    const buildWorkers = includedDocuments.length >= 4
      ? Math.min(configuredWorkers, includedDocuments.length)
      : 1;
    const sessionOpts = {
      config,
      documents: includedDocuments,
      blockRegistry,
      mode: 'build',
      includeDrafts: Boolean(includeDrafts),
      workers: buildWorkers,
      wpVersionFetcher,
      progress,
      signal,
      retryCommand,
      ...(bridgeDir ? { bridgeDir } : {}),
      ...(bundledThemeDir ? { bundledThemeDir } : {}),
    };

    session = await startSession(sessionOpts);
    if (session.mode !== 'build') {
      throw new BuildError(
        'Refusing static build: Playground session is not in anonymous read-only build mode.',
        { stage: 'security' },
      );
    }
    throwIfAborted(signal);

    // Prepare asset/image pipeline before rendering so pages can be post-processed as they finish rendering.
    let assetPipeline = null;
    const imageProcessor = new ResponsiveImageProcessor({
      stagingDir,
      registerEmittedAsset: (rel) => assetPipeline?.registerEmittedAsset(rel),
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

    const memoEmit = (emitFn) => {
      let rel = null;
      return () => {
        if (!rel) {
          rel = emitFn().relPath;
          assetPipeline.registerEmittedAsset(rel);
        }
        return rel;
      };
    };
    const ensureClientScript = memoEmit(() => emitClientScript(stagingDir));
    const customCodeView = bundledBlocksDir ? path.join(bundledBlocksDir, 'code', 'view.js') : null;
    const codeViewPath = customCodeView && existsSync(customCodeView)
      ? customCodeView
      : blockRegistry.blocks.get('gutendocs/code')?.files?.viewScript;
    const ensureCodeView = memoEmit(() => emitCodeViewScript(stagingDir, codeViewPath));

    const searchMarkup = renderSearchSlotHtml();
    const orderedNavDocs = orderNavigationByType(includedDocuments);

    async function processPage({ doc, rawHtml }) {
      throwIfAborted(signal);
      const outputRelPath = routeToOutputRelPath(doc.route);
      const rootRel = siteRootRelativePath(outputRelPath);
      const resolved = resolvedByKey.get(doc.key) ?? getResolvedMetadata(config, doc);
      const ast = parse5.parse(rawHtml);

      stripWordPressCoreNoise(ast, session.playgroundOrigin);
      stripManagedHead(ast);
      const { tocHtml } = extractTocAndStampHeadings(ast);
      const compatNav = renderCompatNavSlots(orderedNavDocs.get(doc.wpType), doc, outputRelPath);
      const slotRes = applySlotsAndPagefind(ast, {
        slots: { toc: tocHtml, search: searchMarkup, sidebar: compatNav.sidebar, 'prev-next': compatNav.prevNext },
        indexable: true,
      });

      const rewriteRes = (await assetPipeline.rewriteDocument(ast, { doc, fromOutputRelPath: outputRelPath })) ?? {};
      const hasBlockSearch = Boolean(rewriteRes.hasBlockSearch);
      await applyDocumentHead(ast, {
        config,
        doc,
        resolved,
        assetPipeline,
        plan: discoveryPlan,
        outputRelPath,
        strip: false,
      });

      const htmlEl = ast.childNodes?.find((n) => n.tagName === 'html') ?? null;
      const bodyTarget = htmlEl?.childNodes?.find((n) => n.tagName === 'body') ?? htmlEl ?? ast;
      if (hasBlockSearch && !slotRes.hasSearchSlot && !slotRes.hasSearchDialog) {
        appendHtmlFragment(bodyTarget, `\n${renderSearchDialogHtml()}\n`);
      }

      if (slotRes.hasSearchSlot || hasBlockSearch || slotRes.hasSidebarToggle) {
        const scriptHref = relativeFileHref(outputRelPath, ensureClientScript());
        appendHtmlFragment(
          bodyTarget,
          `\n<script defer src="${escapeAttr(scriptHref)}" data-gutendocs-root="${escapeAttr(rootRel)}"></script>\n`,
        );
      }
      attachPlainCodeCopyScript(ast, { outputRelPath, ensureScript: ensureCodeView });

      const anchors = collectRenderedAnchors(ast);
      const finalHtml = parse5.serialize(ast);
      assetPipeline.validateFinalPage(ast, finalHtml, { doc });
      return { doc, outputRelPath, finalHtml, ast, anchors };
    }

    // 2 & 3. Pipeline canonical route rendering with bounded-concurrency page post-processing
    const totalPages = includedDocuments.length;
    progress?.start?.('render', 'Rendering pages', { current: 0, total: totalPages });

    const finalPages = new Array(totalPages);
    const renderErrors = new Map();
    const processErrors = new Map();
    const renderAbort = new AbortController();
    const onCallerAbort = () => renderAbort.abort(signal.reason);
    if (signal) {
      if (signal.aborted) renderAbort.abort(signal.reason);
      else signal.addEventListener('abort', onCallerAbort, { once: true });
    }

    const processConcurrency = Math.min(Math.max(2, buildWorkers), totalPages);
    const pendingProcess = [];
    const waitQueue = [];
    let activeProcessors = 0;
    let processedCount = 0;
    let assetsStageActive = false;

    function enqueueProcess(item) {
      pendingProcess.push((async () => {
        if (activeProcessors >= processConcurrency) {
          await new Promise((resolve) => waitQueue.push(resolve));
        }
        activeProcessors += 1;
        try {
          if (signal?.aborted || renderErrors.size > 0 || processErrors.size > 0) return;
          finalPages[item.idx] = await processPage(item);
          processedCount += 1;
          if (assetsStageActive) progress?.update?.({ current: processedCount, total: totalPages });
        } catch (err) {
          if (!signal?.aborted) {
            processErrors.set(item.idx, err);
            renderAbort.abort(err);
          }
        } finally {
          activeProcessors -= 1;
          waitQueue.shift()?.();
        }
      })());
    }

    let nextIdx = 0;
    let renderedCount = 0;

    async function renderWorker() {
      while (!renderAbort.signal.aborted) {
        const idx = nextIdx++;
        if (idx >= totalPages) return;
        const doc = includedDocuments[idx];
        const renderCtx = { stage: 'render', path: doc.relPath, target: doc.route };
        try {
          const res = await fetchImpl(`${session.playgroundOrigin}${doc.route}`, {
            method: 'GET',
            redirect: 'manual',
            signal: renderAbort.signal,
          });
          if (renderAbort.signal.aborted) return;
          if (res.status >= 300 && res.status < 400) {
            throw new BuildError(
              `Unexpected redirect (HTTP ${res.status} -> "${res.headers.get('location') || '(none)'}") while rendering route "${doc.route}" for "${doc.relPath}".`,
              renderCtx,
            );
          }
          if (res.status < 200 || res.status >= 300) {
            throw new BuildError(
              `Failed to render route "${doc.route}" for "${doc.relPath}" (HTTP ${res.status}).`,
              renderCtx,
            );
          }
          const rawHtml = await res.text();
          if (renderAbort.signal.aborted) return;
          if (!rawHtml.trim()) {
            throw new BuildError(
              `Empty HTML response while rendering route "${doc.route}" for "${doc.relPath}".`,
              renderCtx,
            );
          }
          renderedCount += 1;
          progress?.update?.({ current: renderedCount, total: totalPages });
          enqueueProcess({ idx, doc, rawHtml });
        } catch (err) {
          if (signal?.aborted || renderAbort.signal.aborted) {
            if (signal?.aborted) renderAbort.abort(signal.reason);
            return;
          }
          const buildErr = err instanceof BuildError
            ? err
            : new BuildError(
                `HTTP request failed while rendering route "${doc.route}" for "${doc.relPath}": ${err.message}`,
                { ...renderCtx, cause: err },
              );
          renderErrors.set(idx, buildErr);
          renderAbort.abort(buildErr);
          return;
        }
      }
    }

    try {
      await Promise.all(Array.from({ length: buildWorkers }, renderWorker));
    } finally {
      if (signal) signal.removeEventListener('abort', onCallerAbort);
    }

    if (signal?.aborted || renderErrors.size > 0) {
      await Promise.all(pendingProcess);
      throwIfAborted(signal);
      throw renderErrors.get(Math.min(...renderErrors.keys()));
    }
    progress?.done?.();
    throwIfAborted(signal);

    progress?.start?.('assets', 'Processing assets and images', { current: processedCount, total: totalPages });
    assetsStageActive = true;
    await Promise.all(pendingProcess);
    throwIfAborted(signal);
    if (processErrors.size > 0) throw processErrors.get(Math.min(...processErrors.keys()));
    assetPipeline.clearLoadedCache();
    progress?.done?.();
    throwIfAborted(signal);

    // Begin shutting down WordPress in the background while staging HTML, discovery, and Pagefind run.
    const wordpressVersion = session.wordpressVersion || config.wordpress;
    const sessionWarnings = Array.isArray(session.warnings) ? session.warnings : null;
    const activeSession = session;
    session = null;
    stopSessionPromise = Promise.resolve().then(() => activeSession.stop());
    stopSessionPromise.catch(() => {});

    // 4. Verify rendered links & anchors, write HTML to staging
    progress?.start?.('stage', 'Checking links and staging HTML');
    const allRenderedAnchors = new Map(finalPages.map((p) => [p.doc.key, p.anchors]));
    const renderedErrors = [];
    const renderedWarnings = [];
    for (const { doc, finalHtml, ast } of finalPages) {
      for (const diag of diagnoseRenderedLinks(graph, {
        key: doc.key,
        html: finalHtml,
        ast,
        allRenderedAnchors,
        includeDrafts: Boolean(includeDrafts),
      })) {
        (diag.severity === 'error' ? renderedErrors : renderedWarnings).push(diag);
      }
    }
    emitWarnings(renderedWarnings);
    if (renderedErrors.length > 0) throw createValidationBuildError(renderedErrors, config, 'validate');

    for (const { outputRelPath, finalHtml } of finalPages) {
      const dest = path.join(stagingDir, ...outputRelPath.split('/'));
      mkdirSync(path.dirname(dest), { recursive: true });
      writeFileSync(dest, finalHtml, 'utf8');
    }
    progress?.done?.();
    throwIfAborted(signal);

    // 5. Discovery, in-memory Pagefind index, await WordPress shutdown, redirects, static files, atomic swap
    progress?.start?.('discovery', 'Writing discovery files');
    writeDiscovery(stagingDir, discoveryPlan);
    progress?.done?.();
    throwIfAborted(signal);

    progress?.start?.('index', 'Indexing search');
    const searchResult = await buildPagefindIndex(
      stagingDir,
      finalPages.map(({ doc, finalHtml }) => ({ url: doc.route, html: finalHtml })),
    );
    finalPages.length = 0;
    progress?.done?.();
    throwIfAborted(signal);

    progress?.start?.('shutdown', 'Stopping WordPress');
    await stopSessionPromise;
    stopSessionPromise = null;
    progress?.done?.();
    throwIfAborted(signal);

    progress?.start?.('output', 'Writing output');
    writeRedirectStubs(stagingDir, activeRedirects, redirectSiteUrl);
    writeStaticFiles(stagingDir, config);

    const freshness = checkInputInventoryFreshness(
      config.projectRoot,
      { preview: Boolean(includeDrafts), inputInventory },
      { config, mode: buildMode, toolVersion, extraRoots },
    );
    if (!freshness.fresh) {
      throw new BuildError(
        `Build inputs changed during build (${freshness.reason}). Re-run the build to publish a consistent snapshot.`,
        {
          stage: 'build',
          path: config.projectRoot,
          hint: 'Wait for source edits to complete and run "gutendocs build" again.',
        },
      );
    }

    const manifest = await atomicSwapWithManifest({
      projectRoot: config.projectRoot,
      outputDir: config.paths.output,
      stagingDir,
      wordpressVersion,
      preview: Boolean(includeDrafts),
      redirects: activeRedirects,
      redirectSiteUrl,
      inputInventory,
      beforeSwapHook,
      afterSwapHook,
    });
    progress?.done?.();

    if (sessionWarnings !== null) {
      for (const warning of sessionWarnings) emitWarningLine(warning);
    } else if (deferredBlockWarnings.length > 0) {
      emitWarnings(deferredBlockWarnings);
    }

    const summary = {
      outputDir: config.paths.output,
      relativeOutputDir: config.relativePaths.output,
      wordpressVersion,
      preview: Boolean(includeDrafts),
      renderedPages: totalPages,
      processedAssets: assetPipeline.processedAssetCount,
      indexedPages: searchResult.indexedPages,
      redirects: activeRedirects,
      warnings: collectedWarnings,
      manifest,
    };

    if (!config.siteUrl && stdout) {
      stdout.write('No siteUrl configured. Skipping canonical and social URLs, sitemap and RSS.\n');
    }
    if (stdout) {
      const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
      const previewNote = summary.preview ? ' (preview: includes drafts)' : '';
      stdout.write(
        `Built ${plural(summary.renderedPages, 'page')}, ${plural(summary.processedAssets, 'asset')}, indexed ${plural(summary.indexedPages, 'page')} -> ${summary.relativeOutputDir}/${previewNote}\n`,
      );
    }
    return summary;
  } catch (err) {
    try {
      if (existsSync(stagingDir)) rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of staging directory on build failure.
    }
    throw err;
  } finally {
    const stopTask = session ? () => session.stop() : stopSessionPromise ? () => stopSessionPromise : null;
    if (stopTask) {
      try {
        await stopTask();
      } catch {
        // Best-effort shutdown of Playground session.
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
  buildPagefindIndex,
  createStagingDirectory,
  emitClientScript,
  emitCodeViewScript,
  extractTocAndStampHeadings,
  hasOptedInPlainCodeBlock,
  isGeneratedRedirectStub,
  planDiscovery,
  renderRedirectStub,
  renderSearchDialogHtml,
  renderSearchSlotHtml,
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
