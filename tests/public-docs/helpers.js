import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import * as parse5 from 'parse5';
import { discoverBlocks } from '../../src/blocks/index.js';
import {
  findElements,
  getAttr,
  hasAttr,
  hasClass,
  routeToOutputRelPath,
} from '../../src/build/html-utils.js';
import { isGeneratedRedirectStub } from '../../src/build/redirects.js';
import { joinSiteUrl, loadConfig, resolveEntryMetadata } from '../../src/config/index.js';
import { parseDocument, validateTree } from '../../src/content/index.js';

export const execFileAsync = promisify(execFile);

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const SITES = [
  {
    name: 'marketing',
    root: path.join(repoRoot, 'public-docs', 'marketing'),
    title: 'Gutendocs',
    siteUrl: 'https://gutendocs.com/',
    defaultSocialImage: 'assets/editor-session.png',
    expectedDefaultFeed: false,
    expectedPagesFeed: undefined,
    deployPath: '~/public_html/gutendocs.com',
  },
  {
    name: 'docs',
    root: path.join(repoRoot, 'public-docs', 'docs'),
    title: 'Gutendocs Docs',
    siteUrl: 'https://docs.gutendocs.com/',
    defaultSocialImage: 'pages/authoring/editor-session.png',
    expectedDefaultFeed: undefined,
    expectedPagesFeed: true,
    deployPath: '~/public_html/docs.gutendocs.com',
  },
];

export const EXPECTED_DOCS_ROUTES = Object.freeze([
  '/',
  '/getting-started/',
  '/getting-started/first-build/',
  '/getting-started/cli-reference/',
  '/configuration/',
  '/authoring/',
  '/authoring/images/',
  '/blocks/',
  '/extending/',
  '/agent-skill/',
  '/changelog/',
  '/licensing/',
]);

export const EXPECTED_DOCS_PAGES = Object.freeze([
  'index.html',
  'getting-started/index.html',
  'getting-started/first-build/index.html',
  'getting-started/cli-reference/index.html',
  'configuration/index.html',
  'authoring/index.html',
  'authoring/images/index.html',
  'blocks/index.html',
  'extending/index.html',
  'agent-skill/index.html',
  'changelog/index.html',
  'licensing/index.html',
]);

export const DOCS_NON_FEED_ROUTES = Object.freeze(new Set(['/licensing/', '/changelog/']));

export const EXPECTED_DOCS_SITEMAP_URLS = Object.freeze([
  'https://docs.gutendocs.com/',
  'https://docs.gutendocs.com/agent-skill/',
  'https://docs.gutendocs.com/authoring/',
  'https://docs.gutendocs.com/authoring/images/',
  'https://docs.gutendocs.com/blocks/',
  'https://docs.gutendocs.com/changelog/',
  'https://docs.gutendocs.com/configuration/',
  'https://docs.gutendocs.com/extending/',
  'https://docs.gutendocs.com/getting-started/',
  'https://docs.gutendocs.com/getting-started/cli-reference/',
  'https://docs.gutendocs.com/getting-started/first-build/',
  'https://docs.gutendocs.com/licensing/',
]);

export const EXPECTED_DOCS_FEED_URLS = Object.freeze(
  EXPECTED_DOCS_SITEMAP_URLS.filter(
    (url) =>
      url !== 'https://docs.gutendocs.com/licensing/' &&
      url !== 'https://docs.gutendocs.com/changelog/',
  ),
);

export const hasRepoBinScripts =
  existsSync(path.join(repoRoot, 'bin', 'deploy')) &&
  existsSync(path.join(repoRoot, 'bin', 'dev'));

export function listFiles(dir, suffix) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, suffix));
    else if (entry.isFile() && entry.name.endsWith(suffix)) out.push(full);
  }
  return out.sort();
}

export function listFilesRecursive(dir, prefix = '', acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listFilesRecursive(full, rel, acc);
    else if (entry.isFile()) acc.push(rel);
  }
  return acc.sort();
}

export function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function createBufferStream() {
  let out = '';
  return {
    write(chunk) {
      out += String(chunk);
    },
    toString() {
      return out;
    },
  };
}

export function textContent(node) {
  if (!node) return '';
  if (node.nodeName === '#text') return node.value || '';
  if (!Array.isArray(node.childNodes)) return '';
  return node.childNodes.map(textContent).join('');
}

export function loadSite(site) {
  const config = loadConfig(site.root);
  const registry = discoverBlocks(config.paths);
  const mdFiles = listFiles(config.paths.docs, '.md');
  const buffers = mdFiles.map((file) => readFileSync(file));
  const documents = mdFiles.map((file, idx) => {
    const rel = path.relative(site.root, file).split(path.sep).join('/');
    return parseDocument(buffers[idx], { ...registry, path: rel });
  });
  const tree = validateTree(documents, {
    docsRoot: config.relativePaths.docs,
    postTypes: config.postTypes,
  });
  return { config, registry, mdFiles, buffers, documents, tree };
}

export function stripFencedCodeBlocks(source) {
  const lines = source.split(/\r?\n/);
  const out = [];
  let fenceChar = null;
  let fenceLen = 0;
  for (const line of lines) {
    if (!fenceChar) {
      const open = line.match(/^\s{0,3}(`{3,}|~{3,})/);
      if (open) {
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        continue;
      }
      out.push(line);
    } else {
      const close = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }
  return out.join('\n');
}

export function relativeTargets(source) {
  const body = stripFencedCodeBlocks(source);
  const targets = [];
  for (const match of body.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    targets.push(match[1]);
  }
  for (const match of body.matchAll(/"href"\s*:\s*"([^"]+)"/g)) {
    targets.push(match[1]);
  }
  return targets.filter(
    (target) => !/^(?:[a-z][a-z0-9+.-]*:|\/\/|\/|#)/i.test(target),
  );
}

export function readPngDimensions(file) {
  const buf = readFileSync(file);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(buf.length >= 24 && buf.subarray(0, 8).equals(sig), `${file} is not a valid PNG`);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

export function resolveBuiltTarget(distDir, pageRelPath, rawRef) {
  const ref = String(rawRef || '').trim();
  if (!ref || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(ref)) {
    return null;
  }
  const [withoutHash, fragment = ''] = ref.split('#');
  const clean = withoutHash.split('?')[0];
  if (!clean) {
    return { absPath: path.join(distDir, ...pageRelPath.split('/')), fragment, samePageOnly: true };
  }
  const baseDir = path.dirname(path.join(distDir, ...pageRelPath.split('/')));
  let resolved = clean.startsWith('/')
    ? path.resolve(distDir, clean.replace(/^\/+/, ''))
    : path.resolve(baseDir, clean);
  if (clean.endsWith('/') || (existsSync(resolved) && statSync(resolved).isDirectory())) {
    resolved = path.join(resolved, 'index.html');
  }
  return { absPath: resolved, fragment, samePageOnly: false };
}

function closestTabsAncestor(node) {
  let cursor = node?.parentNode;
  while (cursor) {
    if (hasAttr(cursor, 'data-gd-tabs')) return cursor;
    cursor = cursor.parentNode;
  }
  return null;
}

export const DISCOVERY_LEAK_RE =
  /(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0|\/wp-admin|\/wp-json|xmlrpc\.php|wp-login\.php|playground\.wordpress\.net|gutendocs_login|x-gutendocs-(?:internal|login|proxy)-secret)/i;

export function extractXmlTagValues(xml, tagName) {
  const re = new RegExp(`<${tagName}\\b[^>]*>([^<]*)</${tagName}>`, 'g');
  return [...xml.matchAll(re)].map((match) => match[1]);
}

export function extractRssPermalinkGuids(xml) {
  return [...xml.matchAll(/<guid\s+isPermaLink="true">([^<]+)<\/guid>/g)].map((match) => match[1]);
}

export function collectHeadMetadata(ast, label) {
  const headEl = findElements(ast, (n) => n.tagName === 'head')[0];
  assert.ok(headEl, `${label}: missing <head> element`);

  const titles = findElements(headEl, (n) => n.tagName === 'title');
  assert.equal(titles.length, 1, `${label}: expected exactly one <title> inside <head>`);
  const title = textContent(titles[0]).trim();

  const metaByName = new Map();
  const metaByProperty = new Map();
  for (const el of findElements(headEl, (n) => n.tagName === 'meta')) {
    const name = (getAttr(el, 'name') || '').toLowerCase().trim();
    const property = (getAttr(el, 'property') || '').toLowerCase().trim();
    const content = getAttr(el, 'content');
    if (name) {
      if (name === 'description' || name === 'robots' || name.startsWith('twitter:')) {
        assert.equal(
          metaByName.has(name),
          false,
          `${label}: duplicate <meta name="${name}"> in <head>`,
        );
      }
      metaByName.set(name, content);
    }
    if (property) {
      if (property.startsWith('og:')) {
        assert.equal(
          metaByProperty.has(property),
          false,
          `${label}: duplicate <meta property="${property}"> in <head>`,
        );
      }
      metaByProperty.set(property, content);
    }
  }

  const canonicalHrefs = [];
  const rssHrefs = [];
  for (const el of findElements(headEl, (n) => n.tagName === 'link')) {
    const relTokens = (getAttr(el, 'rel') || '')
      .toLowerCase()
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const type = (getAttr(el, 'type') || '').toLowerCase().trim();
    if (relTokens.includes('canonical')) {
      canonicalHrefs.push(getAttr(el, 'href'));
    }
    if (relTokens.includes('alternate') && type === 'application/rss+xml') {
      rssHrefs.push(getAttr(el, 'href'));
    }
  }

  return { title, metaByName, metaByProperty, canonicalHrefs, rssHrefs };
}

export function assertExportedSocialPng(distDir, siteUrl, imageUrl, expectedRelPathRe, label) {
  assert.ok(
    typeof imageUrl === 'string' && imageUrl.startsWith(siteUrl),
    `${label}: social image URL "${imageUrl}" must start with "${siteUrl}"`,
  );
  const relPath = imageUrl.slice(siteUrl.length);
  assert.match(
    relPath,
    expectedRelPathRe,
    `${label}: social image path "${relPath}" must match ${expectedRelPathRe}`,
  );
  const absPath = path.join(distDir, ...relPath.split('/'));
  assert.ok(
    existsSync(absPath) && statSync(absPath).isFile(),
    `${label}: exported social image missing at ${relPath}`,
  );
  const dims = readPngDimensions(absPath);
  assert.ok(dims.width > 0 && dims.height > 0, `${label}: social image ${relPath} must have non-zero PNG dimensions`);
  return relPath;
}

export function assertPageHeadSeo({
  ast,
  distDir,
  siteUrl,
  expectedCanonical,
  expectedTitle,
  expectedDescription,
  expectedOgType = 'website',
  expectedRobots = 'index,follow',
  expectedSocialImageRe,
  expectedRssHrefs,
  label,
}) {
  const head = collectHeadMetadata(ast, label);
  assert.ok(expectedTitle.length > 0, `${label}: expectedTitle must be non-empty`);
  assert.equal(head.title, expectedTitle, `${label}: <title> mismatch`);
  assert.ok(expectedDescription.length > 0, `${label}: expectedDescription must be non-empty`);
  assert.equal(head.metaByName.get('description'), expectedDescription, `${label}: meta description mismatch`);
  assert.equal(head.metaByName.get('robots'), expectedRobots, `${label}: meta robots mismatch`);
  assert.deepEqual(head.canonicalHrefs, [expectedCanonical], `${label}: canonical link mismatch`);
  assert.equal(head.metaByProperty.get('og:url'), expectedCanonical, `${label}: og:url mismatch`);
  assert.equal(head.metaByProperty.get('og:title'), expectedTitle, `${label}: og:title mismatch`);
  assert.equal(head.metaByProperty.get('og:description'), expectedDescription, `${label}: og:description mismatch`);
  assert.equal(head.metaByProperty.get('og:type'), expectedOgType, `${label}: og:type mismatch`);
  const ogImage = head.metaByProperty.get('og:image');
  assertExportedSocialPng(distDir, siteUrl, ogImage, expectedSocialImageRe, label);
  assert.equal(head.metaByName.get('twitter:card'), 'summary_large_image', `${label}: twitter:card mismatch`);
  assert.equal(head.metaByName.get('twitter:title'), expectedTitle, `${label}: twitter:title mismatch`);
  assert.equal(head.metaByName.get('twitter:description'), expectedDescription, `${label}: twitter:description mismatch`);
  assert.equal(head.metaByName.get('twitter:image'), ogImage, `${label}: twitter:image mismatch`);
  assert.deepEqual(head.rssHrefs, expectedRssHrefs, `${label}: RSS discovery link mismatch`);
  return head;
}

export function resolveSitePageMetadata(site) {
  const { config, documents, tree } = loadSite(site);
  const parsedByPath = new Map(documents.map((doc) => [doc.path, doc]));
  const docsPrefix = `${config.relativePaths.docs}/`;
  const pages = tree.map((entry) => {
    const parsed = parsedByPath.get(entry.path);
    const relPath = entry.path.startsWith(docsPrefix)
      ? entry.path.slice(docsPrefix.length)
      : entry.path;
    const outputRelPath = routeToOutputRelPath(entry.route);
    const canonicalUrl = joinSiteUrl(config.siteUrl, entry.route);
    const resolved = resolveEntryMetadata(config, entry.folder, parsed.authored, {
      entryPath: relPath,
    });
    return {
      entry,
      parsed,
      relPath,
      outputRelPath,
      canonicalUrl,
      resolved,
      scanDoc: {
        key: entry.path,
        folder: entry.folder,
        relPath,
        route: entry.route,
        metadata: entry.metadata,
        parsedDocument: parsed,
        resolved,
      },
    };
  });
  return { config, pages };
}

export function assertCleanBuiltHtmlAndLinks(distDir, siteName, { requireSearchDialog = false } = {}) {
  const emittedFiles = listFilesRecursive(distDir);
  assert.equal(
    emittedFiles.some((f) => f.endsWith('.md')),
    false,
    `${siteName}: dist/ must not contain .md files`,
  );
  assert.equal(
    emittedFiles.some((f) => /(?:^|\/)llms(?:-full)?\.txt$/i.test(f)),
    false,
    `${siteName}: dist/ must not contain llms.txt or llms-full.txt`,
  );
  assert.equal(
    emittedFiles.some((f) => f.split('/').includes('.gutendocs')),
    false,
    `${siteName}: dist/ must not contain .gutendocs/`,
  );

  const leakRe =
    /(?:127\.0\.0\.1|localhost:\d+|\/wp-admin|\/wp-json|xmlrpc\.php|wp-login\.php|wp-content\/gutendocs-media|playground\.wordpress\.net|gutendocs_login|x-gutendocs-(?:internal|login|proxy)-secret)/i;
  const codeLeakRe =
    /(?:127\.0\.0\.1:\d+|localhost:\d+|wp-content\/gutendocs-media|playground\.wordpress\.net|gutendocs_login|x-gutendocs-(?:internal|login|proxy)-secret)/i;
  const stripCodeBodies = (html) =>
    html
      .replace(/(<pre\b[^>]*>)[\s\S]*?(<\/pre>)/gi, '$1$2')
      .replace(/(<code\b[^>]*>)[\s\S]*?(<\/code>)/gi, '$1$2');

  for (const rel of emittedFiles) {
    if (rel.startsWith('pagefind/')) continue;
    if (rel.endsWith('.html')) {
      const content = readFileSync(path.join(distDir, ...rel.split('/')), 'utf8');
      assert.doesNotMatch(content, codeLeakRe, `${siteName}: leaked session/WP URL in ${rel}`);
      assert.doesNotMatch(
        stripCodeBodies(content),
        leakRe,
        `${siteName}: leaked session/WP URL outside code blocks in ${rel}`,
      );
    } else if (
      rel.endsWith('.css') ||
      rel.endsWith('.js') ||
      rel.endsWith('.xml') ||
      rel.endsWith('.txt')
    ) {
      const content = readFileSync(path.join(distDir, ...rel.split('/')), 'utf8');
      assert.doesNotMatch(content, leakRe, `${siteName}: leaked session/WP URL in ${rel}`);
    }
  }

  const htmlFiles = emittedFiles.filter((f) => f.endsWith('.html'));
  const astByAbsPath = new Map();
  const idsByAbsPath = new Map();
  const redirectStubAbsPaths = new Set();
  for (const rel of htmlFiles) {
    const abs = path.join(distDir, ...rel.split('/'));
    const rawHtml = readFileSync(abs, 'utf8');
    const ast = parse5.parse(rawHtml);
    astByAbsPath.set(abs, ast);
    const isRedirectStub = isGeneratedRedirectStub(rawHtml);
    if (isRedirectStub) {
      redirectStubAbsPaths.add(abs);
    }

    const idsOnPage = new Set();
    for (const el of findElements(ast, (n) => hasAttr(n, 'id'))) {
      const id = (getAttr(el, 'id') || '').trim();
      assert.ok(id.length > 0, `${siteName}: ${rel} has an empty id attribute on <${el.tagName}>`);
      assert.equal(
        idsOnPage.has(id),
        false,
        `${siteName}: ${rel} has duplicate id="${id}"`,
      );
      idsOnPage.add(id);
    }
    if (!isRedirectStub) {
      assert.ok(
        idsOnPage.has('gd-main-content'),
        `${siteName}: ${rel} is missing skip link target #gd-main-content`,
      );
    }
    idsByAbsPath.set(abs, idsOnPage);
  }

  for (const rel of htmlFiles) {
    const abs = path.join(distDir, ...rel.split('/'));
    const ast = astByAbsPath.get(abs);
    const idsOnPage = idsByAbsPath.get(abs);
    const isRedirectStub = redirectStubAbsPaths.has(abs);

    const htmlEl = findElements(ast, (n) => n.tagName === 'html')[0];
    assert.ok(
      htmlEl && (getAttr(htmlEl, 'lang') || '').trim().length > 0,
      `${siteName}: ${rel} must set a non-empty <html lang> attribute`,
    );
    const headEl = findElements(ast, (n) => n.tagName === 'head')[0];
    const titleEl = headEl ? findElements(headEl, (n) => n.tagName === 'title')[0] : null;
    assert.ok(
      titleEl && textContent(titleEl).trim().length > 0,
      `${siteName}: ${rel} must render a non-empty <title> inside <head>`,
    );

    if (isRedirectStub) {
      const bodyEl = findElements(ast, (n) => n.tagName === 'body')[0];
      assert.ok(
        bodyEl && hasAttr(bodyEl, 'data-pagefind-ignore'),
        `${siteName}: ${rel} redirect stub <body> must carry data-pagefind-ignore so obsolete URLs stay out of Pagefind`,
      );
    } else {
      const h1s = findElements(ast, (n) => n.tagName === 'h1');
      assert.equal(
        h1s.length,
        1,
        `${siteName}: ${rel} must render exactly one <h1>, found ${h1s.length}`,
      );

      const headings = findElements(ast, (n) => /^h[1-6]$/.test(n.tagName || ''));
      assert.ok(headings.length >= 1, `${siteName}: ${rel} must contain at least one heading`);
      assert.equal(
        Number(headings[0].tagName[1]),
        1,
        `${siteName}: ${rel} first heading must be <h1>, found <${headings[0].tagName}> ("${textContent(headings[0]).trim()}")`,
      );
      for (let i = 1; i < headings.length; i += 1) {
        const prevLevel = Number(headings[i - 1].tagName[1]);
        const currLevel = Number(headings[i].tagName[1]);
        assert.ok(
          currLevel <= prevLevel + 1,
          `${siteName}: ${rel} skips heading level from <${headings[i - 1].tagName}> ("${textContent(headings[i - 1]).trim()}") to <${headings[i].tagName}> ("${textContent(headings[i]).trim()}")`,
        );
      }

      const searchDialog = findElements(ast, (n) => n.tagName === 'dialog' && getAttr(n, 'id') === 'gd-search-dialog')[0];
      if (requireSearchDialog) {
        assert.ok(searchDialog, `${siteName}: ${rel} missing #gd-search-dialog`);
      }
      if (searchDialog) {
        const searchInput = findElements(searchDialog, (n) => n.tagName === 'input' && hasClass(n, 'gd-search-input'))[0];
        assert.ok(
          searchInput && hasAttr(searchInput, 'autofocus') && (getAttr(searchInput, 'aria-label') || '').trim().length > 0,
          `${siteName}: ${rel} search input must have autofocus and aria-label`,
        );
        const searchClose = findElements(searchDialog, (n) => n.tagName === 'button' && hasClass(n, 'gd-search-close'))[0];
        assert.ok(
          searchClose &&
            getAttr(searchClose, 'type') === 'button' &&
            (getAttr(searchClose, 'aria-label') || '').trim().length > 0 &&
            textContent(searchClose).trim().length > 0,
          `${siteName}: ${rel} search dialog must include a visible accessible Close button`,
        );
        const searchResults = findElements(searchDialog, (n) => hasClass(n, 'gd-search-results'))[0];
        assert.ok(
          searchResults &&
            getAttr(searchResults, 'role') === 'region' &&
            (getAttr(searchResults, 'aria-label') || '').trim().length > 0 &&
            getAttr(searchResults, 'aria-live') === 'polite',
          `${siteName}: ${rel} search results region must have role="region", aria-label, and aria-live="polite"`,
        );
      }
    }

    for (const asideEl of findElements(ast, (n) => n.tagName === 'aside')) {
      const hasName =
        (getAttr(asideEl, 'aria-label') || '').trim().length > 0 ||
        (getAttr(asideEl, 'aria-labelledby') || '').trim().length > 0;
      assert.ok(hasName, `${siteName}: ${rel} contains an unnamed <aside> landmark`);
      assert.equal(
        hasClass(asideEl, 'wp-block-gutendocs-callout'),
        false,
        `${siteName}: ${rel} callout must not render as an <aside> landmark`,
      );
    }
    for (const calloutEl of findElements(ast, (n) => hasClass(n, 'wp-block-gutendocs-callout'))) {
      assert.equal(calloutEl.tagName, 'div', `${siteName}: ${rel} callout must render as <div>`);
      assert.equal(getAttr(calloutEl, 'role'), 'note', `${siteName}: ${rel} callout must set role="note"`);
    }

    for (const chromeEl of findElements(
      ast,
      (n) =>
        hasClass(n, 'gd-code__actions') ||
        hasClass(n, 'gd-code__copy') ||
        hasAttr(n, 'data-gd-copy') ||
        hasClass(n, 'gd-code__status'),
    )) {
      assert.equal(
        hasAttr(chromeEl, 'data-pagefind-ignore'),
        true,
        `${siteName}: ${rel} code copy chrome <${chromeEl.tagName}> must carry data-pagefind-ignore`,
      );
    }

    for (const tabsGroup of findElements(ast, (n) => hasAttr(n, 'data-gd-tabs'))) {
      const ownTabs = findElements(
        tabsGroup,
        (n) => getAttr(n, 'role') === 'tab' && closestTabsAncestor(n) === tabsGroup,
      );
      const keys = ownTabs
        .map((tab) => (getAttr(tab, 'data-gd-tab-key') || '').trim())
        .filter(Boolean);
      assert.equal(
        new Set(keys).size,
        keys.length,
        `${siteName}: ${rel} has duplicate data-gd-tab-key values within a tab group: ${JSON.stringify(keys)}`,
      );
    }

    for (const img of findElements(ast, (n) => n.tagName === 'img')) {
      const alt = getAttr(img, 'alt');
      assert.ok(
        typeof alt === 'string' && alt.trim().length > 0,
        `${siteName}: ${rel} has <img> without non-empty alt text (src="${getAttr(img, 'src') || ''}")`,
      );
    }

    for (const el of findElements(
      ast,
      (n) => hasAttr(n, 'aria-controls') || hasAttr(n, 'aria-labelledby'),
    )) {
      for (const attrName of ['aria-controls', 'aria-labelledby']) {
        if (!hasAttr(el, attrName)) continue;
        const refIds = (getAttr(el, attrName) || '').trim().split(/\s+/).filter(Boolean);
        assert.ok(
          refIds.length > 0,
          `${siteName}: ${rel} has empty ${attrName} attribute on <${el.tagName}>`,
        );
        for (const refId of refIds) {
          assert.ok(
            idsOnPage.has(refId),
            `${siteName}: ${rel} ${attrName}="${refId}" on <${el.tagName}> does not match any element id`,
          );
        }
      }
    }

    for (const el of findElements(ast, (n) => hasAttr(n, 'href') || hasAttr(n, 'src') || hasAttr(n, 'srcset'))) {
      const refs = [];
      if (hasAttr(el, 'href')) refs.push({ attr: 'href', value: getAttr(el, 'href') });
      if (hasAttr(el, 'src')) refs.push({ attr: 'src', value: getAttr(el, 'src') });
      if (hasAttr(el, 'srcset')) {
        for (const candidate of getAttr(el, 'srcset').split(',')) {
          const urlPart = candidate.trim().split(/\s+/)[0];
          if (urlPart) refs.push({ attr: 'srcset', value: urlPart });
        }
      }

      for (const { attr, value } of refs) {
        const target = resolveBuiltTarget(distDir, rel, value);
        if (!target) continue;
        assert.ok(
          target.absPath.startsWith(distDir + path.sep) || target.absPath === distDir,
          `${siteName}: ${rel} ${attr}="${value}" escapes dist/`,
        );
        assert.ok(
          existsSync(target.absPath) && statSync(target.absPath).isFile(),
          `${siteName}: broken ${attr}="${value}" in ${rel} (missing ${path.relative(distDir, target.absPath)})`,
        );
        if (target.fragment) {
          const targetIds = target.samePageOnly ? idsOnPage : idsByAbsPath.get(target.absPath);
          if (targetIds) {
            let decodedFragment = target.fragment;
            try {
              decodedFragment = decodeURIComponent(target.fragment);
            } catch {
              // Keep raw fragment if percent-decoding fails
            }
            assert.ok(
              targetIds.has(target.fragment) || targetIds.has(decodedFragment),
              target.samePageOnly
                ? `${siteName}: broken in-page anchor #${target.fragment} in ${rel}`
                : `${siteName}: broken cross-page anchor ${attr}="${value}" in ${rel} (missing #${target.fragment} in ${path.relative(distDir, target.absPath)})`,
            );
          }
        }
      }
    }
  }

  return { emittedFiles, htmlFiles };
}

export async function queryBuiltPagefind(distDir, queries) {
  const server = http.createServer((req, res) => {
    const cleanPath = (req.url || '/').split('?')[0].replace(/^\/+/, '');
    const full = path.join(distDir, ...cleanPath.split('/'));
    if (existsSync(full) && statSync(full).isFile()) {
      res.writeHead(200);
      res.end(readFileSync(full));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  const base = `${origin}/`;

  const prevLocation = globalThis.location;
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const origFetch = globalThis.fetch;

  try {
    globalThis.location = { origin, href: base };
    globalThis.window = { location: globalThis.location };
    globalThis.document = {
      currentScript: null,
      querySelector: () => ({ getAttribute: () => 'en' }),
    };
    globalThis.fetch = (u, opts) => origFetch(new URL(u, base).href, opts);

    const pfClient = await import(
      `${path.join(distDir, 'pagefind', 'pagefind.js')}?q=${Date.now()}-${Math.random()}`
    );
    await pfClient.options({ basePath: '/pagefind/', baseUrl: '/' });
    await pfClient.init();

    const resultsByQuery = {};
    for (const query of queries) {
      const res = await pfClient.search(query);
      resultsByQuery[query] = await Promise.all(res.results.map((r) => r.data()));
    }
    await pfClient.destroy?.();
    return resultsByQuery;
  } finally {
    globalThis.fetch = origFetch;
    globalThis.location = prevLocation;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    await new Promise((resolve) => server.close(resolve));
  }
}

export function collectPageCss(distDir, pageRelPath, ast) {
  let combined = '';
  for (const styleEl of findElements(ast, (n) => n.tagName === 'style')) {
    combined += `${textContent(styleEl)}\n`;
  }
  for (const linkEl of findElements(ast, (n) => n.tagName === 'link' && getAttr(n, 'rel') === 'stylesheet')) {
    const href = getAttr(linkEl, 'href');
    const resolved = resolveBuiltTarget(distDir, pageRelPath, href);
    if (resolved && existsSync(resolved.absPath)) {
      combined += `${readFileSync(resolved.absPath, 'utf8')}\n`;
    }
  }
  return combined;
}

export async function startStaticServer(rootDir, { mutateHtml = null, dropPaths = [] } = {}) {
  const dropped = new Set(dropPaths);
  const server = http.createServer((req, res) => {
    const rawPath = (req.url || '/').split('?')[0];
    const cleanRel = rawPath.replace(/^\/+/, '');
    if (dropped.has(cleanRel)) {
      res.writeHead(404, { 'Cache-Control': 'no-store' });
      res.end('Not Found');
      return;
    }
    let full = path.join(rootDir, ...cleanRel.split('/'));
    if (!cleanRel || cleanRel.endsWith('/') || (existsSync(full) && statSync(full).isDirectory())) {
      full = path.join(full, 'index.html');
    }
    if (!existsSync(full) || !statSync(full).isFile()) {
      res.writeHead(404, { 'Cache-Control': 'no-store' });
      res.end('Not Found');
      return;
    }
    let body = readFileSync(full);
    if (full.endsWith('.html') && typeof mutateHtml === 'function') {
      const relHtml = path.relative(rootDir, full).split(path.sep).join('/');
      body = Buffer.from(mutateHtml(relHtml, body.toString('utf8')), 'utf8');
    }
    res.writeHead(200);
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/**
 * Start a minimal HTTP stub server matching the peer site's `bin/deploy` live smoke-check contract
 * so marketing-build.e2e.test.js and docs-build.e2e.test.js can run independently.
 *
 * @param {'marketing'|'docs'} siteKind
 */
export async function createSmokePeerStubServer(siteKind) {
  const routes =
    siteKind === 'marketing'
      ? {
          '/': '<!doctype html><html><body>Gutendocs <a href="licensing/">Licensing</a><link rel="stylesheet" href="assets/a.css"></body></html>',
          '/licensing/': '<!doctype html><html><body>Business Source License 1.1</body></html>',
          '/assets/a.css': 'body{}',
          '/pagefind/pagefind.js': 'export {};',
          '/pagefind/pagefind-entry.json': JSON.stringify({ languages: { en: { page_count: 2 } } }),
        }
      : {
          '/': '<!doctype html><html><body>Gutendocs <a href="getting-started/first-build/">First build</a><link rel="stylesheet" href="assets/a.css"></body></html>',
          '/getting-started/first-build/': '<!doctype html><html><body>Your first build</body></html>',
          '/assets/a.css': 'body{}',
          '/pagefind/pagefind.js': 'export {};',
          '/pagefind/pagefind-entry.json': JSON.stringify({ languages: { en: { page_count: EXPECTED_DOCS_PAGES.length } } }),
        };

  const staticInstallers =
    siteKind === 'marketing'
      ? new Map(
          ['install.sh', 'install.ps1'].map((name) => [
            `/${name}`,
            readFileSync(path.join(repoRoot, 'public-docs', 'marketing', 'static', name)),
          ]),
        )
      : null;

  const server = http.createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0];
    if (staticInstallers?.has(reqPath)) {
      const body = staticInstallers.get(reqPath);
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store, no-transform',
        'Content-Length': String(body.length),
      });
      res.end(body);
      return;
    }
    if (Object.prototype.hasOwnProperty.call(routes, reqPath)) {
      res.writeHead(200);
      res.end(routes[reqPath]);
      return;
    }
    res.writeHead(404, { 'Cache-Control': 'no-store' });
    res.end('Not Found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

export function createNodeShim(workDir) {
  const binDir = path.join(workDir, 'shim-bin');
  const logFile = path.join(workDir, 'node-shim.jsonl');
  const shimPath = path.join(binDir, 'node');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(
    shimPath,
    `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "--input-type=module" ]]; then
    exec "$REAL_NODE" "$@"
fi
"$REAL_NODE" -e '
const fs = require("node:fs");
fs.appendFileSync(
  process.env.SHIM_LOG,
  JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(1) }) + "\\n"
);
' -- "$@"
`,
    'utf8',
  );
  chmodSync(shimPath, 0o755);
  return {
    binDir,
    logFile,
    env(extra = {}) {
      const env = {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH || ''}`,
        REAL_NODE: process.execPath,
        SHIM_LOG: logFile,
        ...extra,
      };
      delete env.DISPLAY;
      delete env.WAYLAND_DISPLAY;
      return env;
    },
    readCalls() {
      if (!existsSync(logFile)) return [];
      return readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
    resetLog() {
      rmSync(logFile, { force: true });
    },
  };
}
