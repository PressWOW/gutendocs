import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import * as parse5 from 'parse5';
import { discoverBlocks } from '../blocks/index.js';
import { readPackageVersion } from '../cli/version.js';
import { resolveStaticFiles } from '../config/index.js';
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
  findElements,
  getAttr,
  relativeFileHref,
  relativePageHref,
  renderSearchDialogHtml,
  renderSearchSlotHtml,
  routeToOutputRelPath,
  siteRootRelativePath,
  walkElements,
} from './html-utils.js';
import { ResponsiveImageProcessor } from './images.js';
import { isGeneratedRedirectStub, renderRedirectStub, writeRedirectStubs } from './redirects.js';
import { buildPagefindIndex } from './search.js';
import { atomicSwapWithManifest, createStagingDirectory, validateStagingTree } from './staging.js';
import { validateStaticFileCollisions, writeStaticFiles } from './static-files.js';
import { extractTocAndStampHeadings, slugifyHeading } from './toc.js';

const DEFAULT_BUNDLED_THEME_DIR = path.resolve(import.meta.dirname, '../theme');
const DEFAULT_BUNDLED_BLOCKS_DIR = path.resolve(import.meta.dirname, '../blocks');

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
  walkElements(document, (node) => {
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
    // Push siblings in reverse order so each subtree finishes before the next sibling.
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
  const sidebar = items.length > 0 ? `<ul>${items.join('')}</ul>` : '';

  const idx = orderedDocs.findIndex((entry) => entry.key === currentDoc.key);
  const neighbors = [];
  if (idx > 0) {
    const prev = orderedDocs[idx - 1];
    neighbors.push(
      `<a rel="prev" href="${escapeAttr(relativePageHref(fromOutputRelPath, prev.route))}">${escapeHtml(prev.metadata?.title || prev.route)}</a>`,
    );
  }
  if (idx >= 0 && idx < orderedDocs.length - 1) {
    const next = orderedDocs[idx + 1];
    neighbors.push(
      `<a rel="next" href="${escapeAttr(relativePageHref(fromOutputRelPath, next.route))}">${escapeHtml(next.metadata?.title || next.route)}</a>`,
    );
  }
  return { sidebar, prevNext: neighbors.join('') };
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

function validateNoRemoteRssBlocks(documents) {
  for (const doc of documents) {
    const feedUrl = findConfiguredRssBlock(doc?.parsedDocument?.tree);
    if (feedUrl) {
      throw createBlockedRssError(doc.relPath, feedUrl);
    }
  }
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
  const BLOCK_RENDER_WARNING_CODES = new Set(['block-default-render', 'block-saved-wrapper']);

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

  // 1. Single validation pass via checkProject (graph + blocks + metadata + assets)
  const checkDeps = { discoverBlocksFn: () => discoverBlocks({ blocks: config.paths.blocks }) };
  if (injectedContentAdapter) checkDeps.contentAdapter = injectedContentAdapter;
  const checkResult = await checkProject(config, checkDeps);
  const deferredBlockWarnings = [];
  const preBuildWarnings = [];
  for (const w of checkResult.warnings ?? []) {
    if (BLOCK_RENDER_WARNING_CODES.has(w?.code)) {
      deferredBlockWarnings.push(w);
    } else {
      preBuildWarnings.push(w);
    }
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
    const message = includeDrafts
      ? `No documents found under "${config.relativePaths.docs}/".`
      : `No published documents found under "${config.relativePaths.docs}/".`;
    const hint = includeDrafts
      ? 'Create at least one Markdown file such as docs/pages/index.md.'
      : 'Publish at least one document (status: publish) or run "gutendocs build --include-drafts".';
    throw new BuildError(message, { stage: 'build', path: config.paths.docs, hint });
  }

  validateReservedOutputCollisions(config, allDocuments);
  validateStaticFileCollisions(config, allDocuments, activeRedirects);
  resolveStaticFiles(config);
  validateNoRemoteRssBlocks(includedDocuments);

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

  try {
    const buildWorkers = includedDocuments.length >= 12 ? 2 : 1;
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
    };
    if (bridgeDir) sessionOpts.bridgeDir = bridgeDir;
    if (bundledThemeDir) sessionOpts.bundledThemeDir = bundledThemeDir;

    session = await startSession(sessionOpts);
    if (session.mode !== 'build') {
      throw new BuildError(
        'Refusing static build: Playground session is not in anonymous read-only build mode.',
        { stage: 'security' },
      );
    }
    throwIfAborted(signal);

    // 2. Render every canonical route over anonymous loopback HTTP
    progress?.start?.('render', 'Rendering pages', { current: 0, total: includedDocuments.length });
    const renderConcurrency = buildWorkers > 1 ? Math.min(buildWorkers, includedDocuments.length) : 1;
    const renderedPages = new Array(includedDocuments.length);
    const renderAbort = new AbortController();
    const onCallerAbort = () => renderAbort.abort(signal.reason);
    if (signal) {
      if (signal.aborted) renderAbort.abort(signal.reason);
      else signal.addEventListener('abort', onCallerAbort, { once: true });
    }
    const renderErrors = new Map();
    let nextIdx = 0;
    let completed = 0;

    async function renderWorker() {
      while (!renderAbort.signal.aborted) {
        const idx = nextIdx++;
        if (idx >= includedDocuments.length) return;
        const doc = includedDocuments[idx];
        const renderCtx = { stage: 'render', path: doc.relPath, target: doc.route };
        try {
          let res;
          try {
            res = await fetchImpl(`${session.playgroundOrigin}${doc.route}`, {
              method: 'GET',
              redirect: 'manual',
              signal: renderAbort.signal,
            });
          } catch (cause) {
            if (signal?.aborted || renderAbort.signal.aborted) return;
            throw new BuildError(
              `HTTP request failed while rendering route "${doc.route}" for "${doc.relPath}": ${cause.message}`,
              { ...renderCtx, cause },
            );
          }

          if (renderAbort.signal.aborted) return;
          if (res.status >= 300 && res.status < 400) {
            const location = res.headers.get('location') || '(none)';
            throw new BuildError(
              `Unexpected redirect (HTTP ${res.status} -> "${location}") while rendering route "${doc.route}" for "${doc.relPath}".`,
              renderCtx,
            );
          }
          if (res.status < 200 || res.status >= 300) {
            throw new BuildError(
              `Failed to render route "${doc.route}" for "${doc.relPath}" (HTTP ${res.status}).`,
              renderCtx,
            );
          }

          let rawHtml;
          try {
            rawHtml = await res.text();
          } catch (cause) {
            if (signal?.aborted || renderAbort.signal.aborted) return;
            throw new BuildError(
              `HTTP request failed while rendering route "${doc.route}" for "${doc.relPath}": ${cause.message}`,
              { ...renderCtx, cause },
            );
          }

          if (renderAbort.signal.aborted) return;
          if (!rawHtml.trim()) {
            throw new BuildError(
              `Empty HTML response while rendering route "${doc.route}" for "${doc.relPath}".`,
              renderCtx,
            );
          }

          renderedPages[idx] = { doc, rawHtml };
          completed += 1;
          progress?.update?.({ current: completed, total: includedDocuments.length });
        } catch (err) {
          if (signal?.aborted) {
            renderAbort.abort(signal.reason);
            return;
          }
          renderErrors.set(idx, err);
          renderAbort.abort(err);
          return;
        }
      }
    }

    try {
      await Promise.all(Array.from({ length: renderConcurrency }, renderWorker));
    } finally {
      if (signal) signal.removeEventListener('abort', onCallerAbort);
    }
    throwIfAborted(signal);
    if (renderErrors.size > 0) throw renderErrors.get(Math.min(...renderErrors.keys()));
    progress?.done?.();
    throwIfAborted(signal);

    // 3. Process ToC, export-only search, Pagefind boundaries, responsive images, and HTML/CSS assets
    progress?.start?.('assets', 'Processing assets and images', { current: 0, total: renderedPages.length });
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

    let clientScriptRel = null;
    const ensureClientScript = () => {
      if (!clientScriptRel) {
        clientScriptRel = emitClientScript(stagingDir).relPath;
        assetPipeline.registerEmittedAsset(clientScriptRel);
      }
      return clientScriptRel;
    };

    const customCodeView = bundledBlocksDir ? path.join(bundledBlocksDir, 'code', 'view.js') : null;
    const codeViewPath = customCodeView && existsSync(customCodeView)
      ? customCodeView
      : blockRegistry.blocks.get('gutendocs/code')?.files?.viewScript;
    let codeViewRel = null;
    const ensureCodeView = () => {
      if (!codeViewRel) {
        codeViewRel = emitCodeViewScript(stagingDir, codeViewPath).relPath;
        assetPipeline.registerEmittedAsset(codeViewRel);
      }
      return codeViewRel;
    };

    const searchMarkup = renderSearchSlotHtml();
    const orderedNavDocs = orderNavigationByType(includedDocuments);
    const allRenderedAnchors = new Map();
    const finalPages = [];

    for (const { doc, rawHtml } of renderedPages) {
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
        slots: {
          toc: tocHtml,
          search: searchMarkup,
          sidebar: compatNav.sidebar,
          'prev-next': compatNav.prevNext,
        },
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
      });

      const htmlEl = ast.childNodes?.find((n) => n.tagName === 'html') ?? null;
      const bodyTarget = htmlEl?.childNodes?.find((n) => n.tagName === 'body') ?? htmlEl ?? ast;
      if (
        hasBlockSearch &&
        !slotRes.hasSearchSlot &&
        findElements(ast, (n) => getAttr(n, 'id') === 'gd-search-dialog').length === 0
      ) {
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

      allRenderedAnchors.set(doc.key, collectRenderedAnchors(ast));
      const finalHtml = parse5.serialize(ast);
      assetPipeline.validateFinalPage(ast, finalHtml, { doc });
      finalPages.push({ doc, outputRelPath, finalHtml, ast });
      progress?.update?.({ current: finalPages.length, total: renderedPages.length });
    }

    const renderedPageCount = renderedPages.length;
    renderedPages.length = 0;
    assetPipeline.clearLoadedCache();
    progress?.done?.();
    throwIfAborted(signal);

    // 4. Verify rendered links & anchors, write HTML to staging
    progress?.start?.('stage', 'Checking links and staging HTML');
    const renderedErrors = [];
    const renderedWarnings = [];
    for (const { doc, finalHtml, ast } of finalPages) {
      const diags = diagnoseRenderedLinks(graph, {
        key: doc.key,
        html: finalHtml,
        ast,
        allRenderedAnchors,
        includeDrafts: Boolean(includeDrafts),
      });
      for (const diag of diags) {
        if (diag.severity === 'error') renderedErrors.push(diag);
        else renderedWarnings.push(diag);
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

    const wordpressVersion = session.wordpressVersion || config.wordpress;
    const sessionWarnings = Array.isArray(session.warnings) ? session.warnings : null;
    progress?.start?.('shutdown', 'Stopping WordPress');
    await session.stop();
    session = null;
    progress?.done?.();
    throwIfAborted(signal);

    // 5. Discovery, Pagefind index, redirect stubs, static files, freshness recheck, atomic swap
    progress?.start?.('discovery', 'Writing discovery files');
    writeDiscovery(stagingDir, discoveryPlan);
    progress?.done?.();
    throwIfAborted(signal);

    progress?.start?.('index', 'Indexing search');
    const searchResult = await buildPagefindIndex(stagingDir);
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
      for (const warning of sessionWarnings) {
        emitWarningLine(warning);
      }
    } else if (deferredBlockWarnings.length > 0) {
      emitWarnings(deferredBlockWarnings);
    }

    const summary = {
      outputDir: config.paths.output,
      relativeOutputDir: config.relativePaths.output,
      wordpressVersion,
      preview: Boolean(includeDrafts),
      renderedPages: renderedPageCount,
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
      const pageLabel = summary.renderedPages === 1 ? 'page' : 'pages';
      const assetLabel = summary.processedAssets === 1 ? 'asset' : 'assets';
      const indexedLabel = summary.indexedPages === 1 ? 'page' : 'pages';
      const previewNote = summary.preview ? ' (preview: includes drafts)' : '';
      stdout.write(
        `Built ${summary.renderedPages} ${pageLabel}, ${summary.processedAssets} ${assetLabel}, indexed ${summary.indexedPages} ${indexedLabel} -> ${summary.relativeOutputDir}/${previewNote}\n`,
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
    if (session) {
      try {
        await session.stop();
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
