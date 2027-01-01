import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  getContentTypes,
  getReservedOutputPaths,
  joinSiteUrl,
} from '../config/index.js';
import { resolveDocumentMetadata } from '../content/index.js';
import { BuildError } from './errors.js';
import { normalizeRoute, routeToOutputRelPath } from './html-utils.js';

const SITEMAP_NS = 'http://www.sitemaps.org/schemas/sitemap/0.9';
const DEFAULT_ROBOTS = Object.freeze({ rules: ['User-agent: *', 'Allow: /'] });

/**
 * Deterministic UTF-8 byte / Unicode codepoint comparison.
 *
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareUtf8Codepoints(a, b) {
  return Buffer.compare(Buffer.from(String(a), 'utf8'), Buffer.from(String(b), 'utf8'));
}

/**
 * Escape all five XML 1.0 special characters (`&`, `<`, `>`, `"`, `'`).
 *
 * @param {unknown} value
 * @returns {string}
 */
export function escapeXml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function normalizeOutputSegment(value) {
  return String(value ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
}

function pathsCollide(reserved, docRoutePath, outputRelPath) {
  const r = reserved.toLowerCase();
  const d = docRoutePath.toLowerCase();
  const o = outputRelPath.toLowerCase();
  if (!r) return false;
  if (o === r || o.startsWith(`${r}/`) || r.startsWith(`${o}/`)) {
    return true;
  }
  if (d && (d === r || d.startsWith(`${r}/`))) {
    return true;
  }
  return false;
}

/**
 * Return the resolved metadata snapshot for a scanned document, falling back to
 * `resolveDocumentMetadata` when `doc.resolved` was not attached by the scanner/mock.
 *
 * @param {object} config
 * @param {object} doc
 * @param {Map<string, object> | Array<object> | null} [documents]
 */
export function getResolvedMetadata(config, doc, documents = null) {
  if (doc?.resolved?.effective) {
    return doc.resolved;
  }
  const byKey = documents instanceof Map
    ? documents
    : Array.isArray(documents)
      ? new Map(documents.map((d) => [d.key, d]))
      : null;
  return resolveDocumentMetadata(config, doc, { byKey });
}

/**
 * Check all document routes and output paths against `getReservedOutputPaths(config)`,
 * catching both exact matches and file-vs-directory prefix conflicts (e.g. `/sitemap.xml/`,
 * `/feed.xml/`, `/posts/feed.xml/`, `/robots.txt/`, `/assets/`, `/pagefind/`, or routes
 * nested underneath any reserved path).
 *
 * @param {object} config
 * @param {Array<object>} documents
 */
export function validateReservedOutputCollisions(config, documents) {
  const reservedPaths = getReservedOutputPaths(config);
  const normalizedReserved = [...reservedPaths]
    .map((entry) => normalizeOutputSegment(entry))
    .filter(Boolean);

  for (const doc of documents ?? []) {
    if (doc?.public === false || !doc?.route) continue;
    const docRoute = normalizeRoute(doc.route);
    const docRoutePath = normalizeOutputSegment(docRoute);
    const outputRelPath = doc?.outputRelPath
      ? normalizeOutputSegment(doc.outputRelPath)
      : routeToOutputRelPath(docRoute);

    for (const reserved of normalizedReserved) {
      if (pathsCollide(reserved, docRoutePath, outputRelPath)) {
        throw new BuildError(
          `Document route "${docRoute}" (${doc?.relPath ?? doc?.key ?? outputRelPath}) collides with reserved output path "${reserved}".`,
          {
            stage: 'build',
            path: doc?.relPath ?? doc?.absPath ?? outputRelPath,
            target: reserved,
            hint: `Rename or move "${doc?.relPath ?? docRoute}" so its output path does not conflict with reserved Gutendocs output "${reserved}".`,
          },
        );
      }
    }
  }
}

/**
 * Render a deterministic XML 1.0 UTF-8 sitemap.
 *
 * @param {string[]} absoluteUrls
 * @returns {string}
 */
function renderSitemapXml(absoluteUrls) {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<urlset xmlns="${SITEMAP_NS}">`,
  ];
  for (const url of absoluteUrls) {
    lines.push('  <url>');
    lines.push(`    <loc>${escapeXml(url)}</loc>`);
    lines.push('  </url>');
  }
  lines.push('</urlset>');
  return `${lines.join('\n')}\n`;
}

/**
 * Render a deterministic RSS 2.0 XML document (no invented `<pubDate>` or `<lastBuildDate>`).
 *
 * @param {{
 *   title: string,
 *   link: string,
 *   description: string,
 *   items: Array<{ title: string, link: string, description: string | null }>,
 * }} channel
 * @returns {string}
 */
function renderRssXml({ title, link, description, items }) {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0">',
    '  <channel>',
    `    <title>${escapeXml(title)}</title>`,
    `    <link>${escapeXml(link)}</link>`,
    `    <description>${escapeXml(description)}</description>`,
  ];

  for (const item of items) {
    lines.push('    <item>');
    lines.push(`      <title>${escapeXml(item.title)}</title>`);
    lines.push(`      <link>${escapeXml(item.link)}</link>`);
    lines.push(`      <guid isPermaLink="true">${escapeXml(item.link)}</guid>`);
    if (item.description) {
      lines.push(`      <description>${escapeXml(item.description)}</description>`);
    }
    lines.push('    </item>');
  }

  lines.push('  </channel>');
  lines.push('</rss>');
  return `${lines.join('\n')}\n`;
}

function buildRssItem(siteUrl, { doc, resolved, normalizedRoute }) {
  const link = joinSiteUrl(siteUrl, normalizedRoute ?? normalizeRoute(doc.route));
  const title = resolved.effective?.title ?? doc.metadata?.title ?? '';
  const rawDescription = resolved.effective?.seo?.description;
  const description =
    typeof rawDescription === 'string' && rawDescription.trim().length > 0
      ? rawDescription
      : null;
  return { title, link, description };
}

/**
 * Plan generated discovery files (`sitemap.xml`, `feed.xml`, `<folder>/feed.xml`, `robots.txt`)
 * and feed metadata from resolved canonical published, indexable entries.
 *
 * @param {object} config
 * @param {Array<object>} documents
 * @returns {{
 *   files: Map<string, string>,
 *   feeds: Map<string, { title: string, href: string, folder: string | null }>,
 * }}
 */
export function planDiscovery(config, documents) {
  const files = new Map();
  const feeds = new Map();

  // Lazily build key map only if any document lacks pre-resolved metadata
  let byKey = null;
  const getByKey = () => (byKey ??= new Map((documents ?? []).map((d) => [d.key, d])));

  // Strictly canonical, published, indexable entries (even during --include-drafts previews)
  const qualifying = [];
  for (const doc of documents ?? []) {
    if (!doc || doc.public === false || !doc.route || doc.isRedirect || doc.redirectStub || doc.redirect) {
      continue;
    }
    const resolved = doc.resolved?.effective
      ? doc.resolved
      : getResolvedMetadata(config, doc, getByKey());
    const rawStatus = doc.metadata?.status ?? resolved.effective?.status ?? 'publish';
    const effectiveStatus = resolved.effective?.status ?? rawStatus;
    if (rawStatus !== 'publish' || effectiveStatus !== 'publish') {
      continue;
    }
    if (resolved.effective?.seo?.noindex) {
      continue;
    }
    qualifying.push({
      doc,
      resolved,
      normalizedRoute: normalizeRoute(doc.route),
    });
  }

  qualifying.sort((a, b) => {
    const routeCmp = compareUtf8Codepoints(a.normalizedRoute, b.normalizedRoute);
    if (routeCmp !== 0) return routeCmp;
    return compareUtf8Codepoints(a.doc.key ?? a.doc.relPath ?? '', b.doc.key ?? b.doc.relPath ?? '');
  });

  const siteUrl = config?.siteUrl ?? null;
  const sitemapEnabled = config?.sitemap !== false;
  const robotsConfig = config?.robots === undefined ? DEFAULT_ROBOTS : config.robots;

  if (siteUrl) {
    if (sitemapEnabled) {
      const sitemapUrls = qualifying.map(({ normalizedRoute }) => joinSiteUrl(siteUrl, normalizedRoute));
      files.set('sitemap.xml', renderSitemapXml(sitemapUrls));
    }

    // RSS 2.0 feeds are independent of config.sitemap
    const feedQualifying = qualifying.filter(({ resolved }) => resolved.effective?.feed === true);

    if (feedQualifying.length > 0) {
      const globalTitle = config.siteTitle;
      const globalLink = joinSiteUrl(siteUrl, '/');
      const globalDescription = config.defaults?.seo?.description || config.siteTitle;
      const globalHref = joinSiteUrl(siteUrl, 'feed.xml');

      files.set(
        'feed.xml',
        renderRssXml({
          title: globalTitle,
          link: globalLink,
          description: globalDescription,
          items: feedQualifying.map((entry) => buildRssItem(siteUrl, entry)),
        }),
      );
      feeds.set('feed.xml', {
        title: globalTitle,
        href: globalHref,
        folder: null,
      });

      const contentTypes = getContentTypes(config);
      for (const ct of contentTypes) {
        if (ct.public === false) continue;
        const folderEntries = feedQualifying.filter(({ doc }) => doc.folder === ct.folder);
        if (folderEntries.length === 0) {
          continue;
        }
        const folderFeedPath = `${ct.folder}/feed.xml`;
        const folderTitle = `${config.siteTitle} - ${ct.label}`;
        const folderLink = joinSiteUrl(
          siteUrl,
          ct.folder === 'pages' ? '/' : `/${ct.folder}/`,
        );
        const folderDescription =
          config.defaults?.seo?.description ||
          folderTitle;
        const folderHref = joinSiteUrl(siteUrl, folderFeedPath);

        files.set(
          folderFeedPath,
          renderRssXml({
            title: folderTitle,
            link: folderLink,
            description: folderDescription,
            items: folderEntries.map((entry) => buildRssItem(siteUrl, entry)),
          }),
        );
        feeds.set(folderFeedPath, {
          title: folderTitle,
          href: folderHref,
          folder: ct.folder,
        });
      }
    }
  }

  // robots.txt is emitted unless explicitly disabled (robots: false), independent of siteUrl
  if (robotsConfig !== false) {
    const rules = Array.isArray(robotsConfig?.rules)
      ? [...robotsConfig.rules]
      : [...DEFAULT_ROBOTS.rules];
    if (files.has('sitemap.xml')) {
      rules.push(`Sitemap: ${joinSiteUrl(siteUrl, 'sitemap.xml')}`);
    }
    files.set('robots.txt', `${rules.join('\n')}\n`);
  }

  return { files, feeds };
}

/**
 * Write all planned discovery files into `stagingDir` exclusively (`wx`),
 * failing loudly with `BuildError` if any output path collides.
 *
 * @param {string} stagingDir
 * @param {{ files: Map<string, string> }} plan
 * @returns {string[]} written output relative POSIX paths
 */
export function writeDiscovery(stagingDir, plan) {
  if (!plan?.files) {
    return [];
  }
  const written = [];
  for (const [outputRelPath, content] of plan.files.entries()) {
    const destAbsPath = path.join(stagingDir, ...outputRelPath.split('/'));
    try {
      mkdirSync(path.dirname(destAbsPath), { recursive: true });
      writeFileSync(destAbsPath, content, { encoding: 'utf8', flag: 'wx' });
    } catch (err) {
      if (err && (err.code === 'EEXIST' || err.code === 'EISDIR' || err.code === 'ENOTDIR')) {
        throw new BuildError(
          `Output collision while writing generated discovery file "${outputRelPath}".`,
          {
            stage: 'build',
            path: outputRelPath,
            target: outputRelPath,
            hint: `Ensure no document route or asset conflicts with reserved output "${outputRelPath}".`,
            cause: err,
          },
        );
      }
      throw err;
    }
    written.push(outputRelPath);
  }
  return written;
}
