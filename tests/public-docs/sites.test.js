import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import * as parse5 from 'parse5';

const execFileAsync = promisify(execFile);
import { discoverBlocks } from '../../src/blocks/index.js';
import { planDiscovery } from '../../src/build/discovery.js';
import {
  findElements,
  getAttr,
  hasAttr,
  hasClass,
  routeToOutputRelPath,
} from '../../src/build/html-utils.js';
import { isGeneratedRedirectStub } from '../../src/build/redirects.js';
import { runCli } from '../../src/cli/index.js';
import { joinSiteUrl, loadConfig, resolveEntryMetadata } from '../../src/config/index.js';
import { parseDocument, serializeDocument, validateTree } from '../../src/content/index.js';
import {
  BUILD_MANIFEST_RELATIVE_PATH,
  resolveDeployTarget,
  verifyBuildManifest,
} from '../../src/deploy/index.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const SITES = [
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

function listFiles(dir, suffix) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, suffix));
    else if (entry.isFile() && entry.name.endsWith(suffix)) out.push(full);
  }
  return out.sort();
}

function listFilesRecursive(dir, prefix = '', acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listFilesRecursive(full, rel, acc);
    else if (entry.isFile()) acc.push(rel);
  }
  return acc.sort();
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function createBufferStream() {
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

function textContent(node) {
  if (!node) return '';
  if (node.nodeName === '#text') return node.value || '';
  if (!Array.isArray(node.childNodes)) return '';
  return node.childNodes.map(textContent).join('');
}

function loadSite(site) {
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

function stripFencedCodeBlocks(source) {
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

function relativeTargets(source) {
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

function readPngDimensions(file) {
  const buf = readFileSync(file);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(buf.length >= 24 && buf.subarray(0, 8).equals(sig), `${file} is not a valid PNG`);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

function resolveBuiltTarget(distDir, pageRelPath, rawRef) {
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

const DISCOVERY_LEAK_RE =
  /(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0|\/wp-admin|\/wp-json|xmlrpc\.php|wp-login\.php|playground\.wordpress\.net|gutendocs_login|x-gutendocs-(?:internal|login|proxy)-secret)/i;

function extractXmlTagValues(xml, tagName) {
  const re = new RegExp(`<${tagName}\\b[^>]*>([^<]*)</${tagName}>`, 'g');
  return [...xml.matchAll(re)].map((match) => match[1]);
}

function extractRssPermalinkGuids(xml) {
  return [...xml.matchAll(/<guid\s+isPermaLink="true">([^<]+)<\/guid>/g)].map((match) => match[1]);
}

function collectHeadMetadata(ast, label) {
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

function assertExportedSocialPng(distDir, siteUrl, imageUrl, expectedRelPathRe, label) {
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

function assertPageHeadSeo({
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

function resolveSitePageMetadata(site) {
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

function assertCleanBuiltHtmlAndLinks(distDir, siteName, { requireSearchDialog = false } = {}) {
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
    /(?:127\.0\.0\.1|localhost:\d+|\/wp-admin|\/wp-json|xmlrpc\.php|wp-login\.php|playground\.wordpress\.net|gutendocs_login|x-gutendocs-(?:internal|login|proxy)-secret)/i;
  const codeLeakRe =
    /(?:127\.0\.0\.1:\d+|localhost:\d+|\/wp-admin|\/wp-json|xmlrpc\.php|wp-login\.php|playground\.wordpress\.net|gutendocs_login|x-gutendocs-(?:internal|login|proxy)-secret)/i;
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

    // Every id attribute must be non-empty and unique; non-redirect pages must expose #gd-main-content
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

    // Every built page must have a non-empty <html lang> and non-empty <head><title>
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
      // Every built page must render exactly one <h1> (frontmatter title, no duplicate body H1)
      const h1s = findElements(ast, (n) => n.tagName === 'h1');
      assert.equal(
        h1s.length,
        1,
        `${siteName}: ${rel} must render exactly one <h1>, found ${h1s.length}`,
      );

      // Headings must not skip levels (starting at <h1>, each subsequent heading <= prev + 1)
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

      // Every built page with a search dialog (and all real public builds) must provide a visible close control and named results region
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

    // Every <aside> landmark on built pages must carry an accessible name, and built-in callouts must use <div role="note">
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

    // Every code block copy-button chrome element must carry data-pagefind-ignore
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

    // Every tab group on any built page must use unique data-gd-tab-key values within the group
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

    // Every <img> must have a non-empty alt attribute
    for (const img of findElements(ast, (n) => n.tagName === 'img')) {
      const alt = getAttr(img, 'alt');
      assert.ok(
        typeof alt === 'string' && alt.trim().length > 0,
        `${siteName}: ${rel} has <img> without non-empty alt text (src="${getAttr(img, 'src') || ''}")`,
      );
    }

    // Every aria-controls / aria-labelledby ID reference must resolve within the document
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

async function queryBuiltPagefind(distDir, queries) {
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

function collectPageCss(distDir, pageRelPath, ast) {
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

async function startStaticServer(rootDir, { mutateHtml = null, dropPaths = [] } = {}) {
  const dropped = new Set(dropPaths);
  const server = http.createServer((req, res) => {
    const rawPath = (req.url || '/').split('?')[0];
    const cleanRel = rawPath.replace(/^\/+/, '');
    if (dropped.has(cleanRel)) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    let full = path.join(rootDir, ...cleanRel.split('/'));
    if (!cleanRel || cleanRel.endsWith('/') || (existsSync(full) && statSync(full).isDirectory())) {
      full = path.join(full, 'index.html');
    }
    if (!existsSync(full) || !statSync(full).isFile()) {
      res.writeHead(404);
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

function createNodeShim(workDir) {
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

for (const site of SITES) {
  test(`${site.name}: valid config and offline resolveDeployTarget for hetzner rsync target`, async () => {
    const { config } = loadSite(site);
    assert.equal(config.version, 1);
    assert.equal(config.title, site.title);
    assert.equal(config.siteUrl, site.siteUrl);
    assert.equal(config.defaults?.seo?.image, site.defaultSocialImage);
    const defaultSocialImageAbs = path.resolve(
      config.paths.docs,
      ...config.defaults.seo.image.split('/'),
    );
    assert.ok(
      defaultSocialImageAbs.startsWith(config.paths.docs + path.sep),
      `${site.name}: defaults.seo.image must stay inside paths.docs`,
    );
    assert.ok(
      existsSync(defaultSocialImageAbs) && statSync(defaultSocialImageAbs).isFile(),
      `${site.name}: defaults.seo.image missing at ${config.defaults.seo.image}`,
    );
    readPngDimensions(defaultSocialImageAbs);
    if (site.name === 'marketing') {
      assert.equal(config.defaults?.feed, false);
    }
    if (site.name === 'docs') {
      assert.equal(config.contentTypes?.pages?.feed, true);
    }
    assert.deepEqual(Object.keys(config.deploy), ['live']);
    assert.equal(config.deploy.live.plugin, 'rsync');
    assert.equal(config.deploy.live.options.host, 'hetzner');
    assert.equal(config.deploy.live.options.path, site.deployPath);

    const resolved = await resolveDeployTarget({
      projectRoot: site.root,
      config,
      paths: config.paths,
      target: 'live',
    });
    assert.equal(resolved.target, 'live');
    assert.equal(resolved.plugin, 'rsync');
    assert.equal(resolved.builtin, true);
    assert.equal(resolved.options.host, 'hetzner');
    assert.equal(resolved.options.path, site.deployPath);
  });

  test(`${site.name}: tree parses with no duplicate routes, cycles, or missing parents and round-trips byte-identically`, () => {
    const { tree, documents, buffers, mdFiles } = loadSite(site);
    assert.equal(tree.length, documents.length);
    assert.ok(tree.some((entry) => entry.route === '/'), 'home route exists');
    const routes = tree.map((entry) => entry.route);
    assert.equal(new Set(routes).size, routes.length);

    for (let i = 0; i < documents.length; i += 1) {
      const roundTripped = serializeDocument(documents[i]);
      assert.equal(
        roundTripped.equals(buffers[i]),
        true,
        `${mdFiles[i]} must round-trip byte-identically through serializeDocument()`,
      );
    }
  });

  test(`${site.name}: every relative .md and asset link resolves to a real file`, () => {
    const { mdFiles } = loadSite(site);
    for (const file of mdFiles) {
      const source = readFileSync(file, 'utf8');
      for (const target of relativeTargets(source)) {
        const clean = target.split(/[?#]/)[0];
        const resolved = path.resolve(path.dirname(file), clean);
        assert.ok(existsSync(resolved), `${file} links to missing ${target}`);
      }
    }
  });

  test(`${site.name}: public copy never mislabels Gutendocs as open source`, () => {
    const files = [
      path.join(site.root, 'gutendocs.json'),
      ...listFiles(path.join(site.root, 'docs'), '.md'),
    ];
    for (const file of files) {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (/open[- ]source/i.test(line)) {
          assert.match(line, /not OSI-approved|never/i, `${file}: unqualified "open source" claim`);
        }
      }
      assert.doesNotMatch(readFileSync(file, 'utf8'), /lorem ipsum/i, `${file}: placeholder copy`);
    }
  });

  test(`${site.name}: copyable Markdown docs never leak internal hosting targets`, () => {
    const mdFiles = listFiles(path.join(site.root, 'docs'), '.md');
    assert.ok(mdFiles.length > 0, `${site.name}: expected Markdown docs under docs/`);
    for (const file of mdFiles) {
      assert.doesNotMatch(
        readFileSync(file, 'utf8'),
        /\bhetzner\b|public_html\//i,
        `${file}: must not leak internal hosting target details in copyable docs`,
      );
    }
  });
}

test('marketing and docs: GD-14 metadata resolution and planDiscovery match configured SEO, sitemap, robots, and RSS rules', () => {
  // Marketing: 2 pages, distinct descriptions, default social image, no RSS feeds
  const marketing = resolveSitePageMetadata(SITES[0]);
  assert.equal(marketing.pages.length, 2);
  const marketingDescriptions = marketing.pages.map((p) => (p.resolved.effective.seo.description || '').trim());
  assert.ok(marketingDescriptions.every(Boolean), 'marketing: every page must resolve a non-empty seo.description');
  assert.equal(new Set(marketingDescriptions).size, 2, 'marketing: seo.description values must be distinct');
  for (const page of marketing.pages) {
    assert.equal(page.resolved.socialImage?.docsRelativePath, 'assets/editor-session.png');
    assert.equal(page.resolved.effective.feed, false);
  }
  const marketingByRoute = new Map(marketing.pages.map((p) => [p.entry.route, p]));
  assert.equal(
    marketingByRoute.get('/').resolved.effective.seo.title,
    'Gutendocs: Write documentation visually or in Markdown',
  );
  assert.notEqual(
    marketingByRoute.get('/').resolved.effective.seo.title,
    marketingByRoute.get('/').entry.metadata.title,
  );
  assert.equal(
    marketingByRoute.get('/licensing/').resolved.effective.seo.title,
    'Licensing and commercial terms',
  );

  const marketingPlan = planDiscovery(
    marketing.config,
    marketing.pages.map((p) => p.scanDoc),
  );
  assert.deepEqual([...marketingPlan.files.keys()], ['sitemap.xml', 'robots.txt']);
  assert.equal(marketingPlan.feeds.size, 0);
  const marketingSitemap = marketingPlan.files.get('sitemap.xml');
  assert.doesNotMatch(marketingSitemap, DISCOVERY_LEAK_RE);
  assert.deepEqual(extractXmlTagValues(marketingSitemap, 'loc'), [
    'https://gutendocs.com/',
    'https://gutendocs.com/licensing/',
  ]);
  const marketingRobots = marketingPlan.files.get('robots.txt');
  assert.doesNotMatch(marketingRobots, DISCOVERY_LEAK_RE);
  assert.ok(
    marketingRobots.trim().split('\n').includes('Sitemap: https://gutendocs.com/sitemap.xml'),
    'marketing robots.txt must include Sitemap directive',
  );

  // Docs: 10 pages, 10 distinct descriptions, default social image, 9 guide items in RSS (excluding /licensing/)
  const docs = resolveSitePageMetadata(SITES[1]);
  assert.equal(docs.pages.length, 10);
  const docsDescriptions = docs.pages.map((p) => (p.resolved.effective.seo.description || '').trim());
  assert.ok(docsDescriptions.every(Boolean), 'docs: every page must resolve a non-empty seo.description');
  assert.equal(new Set(docsDescriptions).size, 10, 'docs: all 10 seo.description values must be distinct');
  for (const page of docs.pages) {
    assert.equal(page.resolved.socialImage?.docsRelativePath, 'pages/authoring/editor-session.png');
    if (page.entry.route === '/licensing/') {
      assert.equal(page.resolved.effective.feed, false);
    } else {
      assert.equal(page.resolved.effective.feed, true);
    }
  }

  const expectedDocsSitemapUrls = [
    'https://docs.gutendocs.com/',
    'https://docs.gutendocs.com/agent-skill/',
    'https://docs.gutendocs.com/authoring/',
    'https://docs.gutendocs.com/authoring/images/',
    'https://docs.gutendocs.com/blocks/',
    'https://docs.gutendocs.com/configuration/',
    'https://docs.gutendocs.com/extending/',
    'https://docs.gutendocs.com/getting-started/',
    'https://docs.gutendocs.com/getting-started/first-build/',
    'https://docs.gutendocs.com/licensing/',
  ];
  const expectedDocsFeedUrls = expectedDocsSitemapUrls.filter(
    (url) => url !== 'https://docs.gutendocs.com/licensing/',
  );

  const docsPlan = planDiscovery(
    docs.config,
    docs.pages.map((p) => p.scanDoc),
  );
  assert.deepEqual([...docsPlan.files.keys()], ['sitemap.xml', 'feed.xml', 'pages/feed.xml', 'robots.txt']);
  const docsSitemap = docsPlan.files.get('sitemap.xml');
  assert.doesNotMatch(docsSitemap, DISCOVERY_LEAK_RE);
  assert.deepEqual(extractXmlTagValues(docsSitemap, 'loc'), expectedDocsSitemapUrls);
  const docsRobots = docsPlan.files.get('robots.txt');
  assert.doesNotMatch(docsRobots, DISCOVERY_LEAK_RE);
  assert.ok(
    docsRobots.trim().split('\n').includes('Sitemap: https://docs.gutendocs.com/sitemap.xml'),
    'docs robots.txt must include Sitemap directive',
  );
  for (const feedRel of ['feed.xml', 'pages/feed.xml']) {
    const feedXml = docsPlan.files.get(feedRel);
    assert.ok(feedXml.includes('<rss version="2.0">'), `docs ${feedRel} must be RSS 2.0`);
    assert.doesNotMatch(feedXml, DISCOVERY_LEAK_RE);
    assert.doesNotMatch(feedXml, /<(?:pubDate|lastBuildDate)\b/i);
    assert.equal(feedXml.includes('https://docs.gutendocs.com/licensing/'), false);
    assert.deepEqual(extractRssPermalinkGuids(feedXml), expectedDocsFeedUrls);
  }
});

test('docs: covers the full v1 documentation tree', () => {
  const docs = SITES[1];
  const { tree } = loadSite(docs);
  for (const route of [
    '/',
    '/getting-started/',
    '/getting-started/first-build/',
    '/configuration/',
    '/authoring/',
    '/authoring/images/',
    '/blocks/',
    '/extending/',
    '/agent-skill/',
    '/licensing/',
  ]) {
    assert.ok(tree.some((entry) => entry.route === route), `missing route ${route}`);
  }
  assert.ok(
    tree.some((entry) => entry.parent !== null),
    'at least one nested page exercises parent navigation',
  );
});

test('docs: all six built-in doc blocks appear live', () => {
  const docs = SITES[1];
  const all = listFiles(path.join(docs.root, 'docs'), '.md')
    .map((file) => readFileSync(file, 'utf8'))
    .join('\n');
  for (const tone of ['note', 'tip', 'warning', 'danger']) {
    assert.match(all, new RegExp(`:::${tone}(\\[|\\s|\\{|$)`), `callout ${tone} present`);
  }
  assert.match(all, /:::tabs/, 'tabs present');
  assert.match(all, /:::tab\s+\{[^}]*"label"/, 'tab with label present');
  assert.match(all, /```\w+\s+title="[^"]+"/, 'enhanced code fence with title present');
  assert.match(all, /:::steps/, 'steps present');
  assert.match(all, /:::cards/, 'cards present');
  assert.match(all, /:::card\s+\{[^}]*"title"[^}]*"href"[^}]*\}/, 'card with title and href present');
  assert.match(all, /:::since\s+\{\s*"version"\s*:/, 'since badge present');
});

test('docs: relative SVG and raster images exercise responsive output', () => {
  const docs = SITES[1];
  const docsDir = path.join(docs.root, 'docs');
  assert.ok(listFiles(docsDir, '.svg').length >= 1, 'at least one SVG asset stored beside docs');
  const pngs = listFiles(docsDir, '.png');
  const jpgs = listFiles(docsDir, '.jpg');
  assert.ok(
    pngs.length + jpgs.length >= 1,
    'at least one PNG/JPG raster asset so srcset variants are exercised',
  );
  assert.ok(
    pngs.some((file) => readPngDimensions(file).width >= 1600),
    'at least one PNG asset must be >= 1600px wide so 480, 960, and 1440 srcset variants are generated',
  );
});

test('marketing: links to docs site and public source repository', () => {
  const marketing = SITES[0];
  const home = readFileSync(path.join(marketing.root, 'docs', 'pages', 'index.md'), 'utf8');
  assert.match(home, /https:\/\/docs\.gutendocs\.com/);
  assert.match(home, /https:\/\/docs\.gutendocs\.com\/getting-started\//);
  assert.match(home, /https:\/\/github\.com\/PressWOW\/gutendocs/);
  assert.match(home, /\(licensing\.md\)/);
  assert.match(home, /source-available/);
  assert.match(home, /not OSI-approved open source/);
  assert.doesNotMatch(home, /\bgit clone\b/i, 'marketing home must not duplicate git clone install steps');
  assert.doesNotMatch(home, /\bgutendocs init\b/i, 'marketing home must not duplicate gutendocs init steps');
  assert.doesNotMatch(home, /\bgutendocs deploy\b/i, 'marketing home must not duplicate gutendocs deploy steps');
  assert.doesNotMatch(home, /\btwo minutes\b/i, 'marketing home must not promise a "two minutes" setup time');
});

test('docs: links to marketing site and public source repository', () => {
  const docs = SITES[1];
  const home = readFileSync(path.join(docs.root, 'docs', 'pages', 'index.md'), 'utf8');
  assert.match(home, /https:\/\/gutendocs\.com/);
  assert.match(home, /https:\/\/github\.com\/PressWOW\/gutendocs/);
});

test('docs: home routes readers by tool and walks through a sequential handoff', () => {
  const docs = SITES[1];
  const home = readFileSync(path.join(docs.root, 'docs', 'pages', 'index.md'), 'utf8');
  assert.ok(
    home.includes('getting-started/index.md#edit-visually'),
    'docs home must link directly to getting-started/index.md#edit-visually',
  );
  assert.ok(home.includes('authoring/index.md'), 'docs home must link to authoring/index.md');
  assert.ok(home.includes('agent-skill/index.md'), 'docs home must link to agent-skill/index.md');
  assert.match(
    home,
    /\bgutendocs edit\b[\s\S]*?\bCtrl\+C\b/,
    'docs home handoff must show stopping gutendocs edit with Ctrl+C between visual and Markdown edits',
  );
  assert.doesNotMatch(
    home,
    /After excerpt:/i,
    'docs home must not contain stale "After excerpt:" label',
  );
});

test('docs: agent skill guide covers discovery, starter prompt, review, and safe skill update', () => {
  const docs = SITES[1];
  const guide = readFileSync(
    path.join(docs.root, 'docs', 'pages', 'agent-skill', 'index.md'),
    'utf8',
  );
  // Skill discovery verification
  assert.ok(guide.includes('Does your agent load the skill?'), 'agent skill guide must verify skill discovery');
  assert.ok(
    guide.includes('.agents/skills/gutendocs/SKILL.md'),
    'agent skill guide must name the installed skill path',
  );
  assert.match(guide, /never overwrites an existing skill file/i, 'agent skill guide must state init preserves the skill');
  // Starter-project prompt that works on a fresh gutendocs init project
  assert.ok(
    guide.includes(
      'Add a top-level Getting started page with a short note callout and a steps block for the first build, and link to it from the home page.',
    ),
    'agent skill guide starter prompt must work verbatim on a fresh gutendocs init project',
  );
  assert.ok(guide.includes('parent: null'), 'agent skill guide must document parent: null for top-level sibling pages');
  assert.doesNotMatch(
    guide,
    /Add an install page under Getting started and link it from the home page cards/,
    'agent skill guide must not use the stale starter prompt',
  );
  // Result review flow
  assert.ok(guide.includes('git diff'), 'agent skill guide must review results with git diff');
  assert.ok(guide.includes('gutendocs check'), 'agent skill guide must validate with gutendocs check');
  assert.ok(guide.includes('gutendocs build'), 'agent skill guide must review results with gutendocs build');
  assert.ok(
    guide.includes('gutendocs preview'),
    'agent skill guide must preview results with gutendocs preview',
  );
  assert.ok(
    guide.includes('--host 127.0.0.1'),
    'agent skill guide must document --host 127.0.0.1 for private draft previews',
  );
  assert.ok(guide.includes('gutendocs edit'), 'agent skill guide must reopen results in gutendocs edit');
  // Separate-project comparison skill-update workflow without removing the installed skill
  assert.ok(
    guide.includes('Updating an existing skill without losing customizations'),
    'agent skill guide must document updating an existing skill',
  );
  assert.ok(guide.includes('gutendocs --version'), 'skill update must confirm the installed CLI version');
  assert.ok(
    guide.includes('gutendocs init ../gutendocs-skill-check'),
    'skill update must init a separate project outside the working project',
  );
  assert.ok(
    guide.includes(
      'diff -u .agents/skills/gutendocs/SKILL.md ../gutendocs-skill-check/.agents/skills/gutendocs/SKILL.md',
    ),
    'skill update must compare the installed skill against the fresh bundled skill',
  );
  assert.match(
    guide,
    /without removing or moving/i,
    'skill update must leave the installed skill in the working project without removing or moving it',
  );
  assert.match(
    guide,
    /working project stays completely untouched/i,
    'skill update must state deleting the temporary project leaves the working project untouched',
  );
});

test('assertCleanBuiltHtmlAndLinks verifies cross-page #fragment targets', () => {
  const fixtureDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-anchor-check-'));
  try {
    mkdirSync(path.join(fixtureDir, 'getting-started'), { recursive: true });
    writeFileSync(
      path.join(fixtureDir, 'getting-started', 'index.html'),
      '<!doctype html><html lang="en"><head><title>Getting started</title></head><body><main id="gd-main-content"><h1>Getting started</h1><h2 id="edit-visually">Edit visually</h2></main></body></html>',
      'utf8',
    );
    writeFileSync(
      path.join(fixtureDir, 'index.html'),
      '<!doctype html><html lang="en"><head><title>Home</title></head><body><main id="gd-main-content"><h1>Home</h1><a href="getting-started/#edit-visually">Edit</a></main></body></html>',
      'utf8',
    );
    assertCleanBuiltHtmlAndLinks(fixtureDir, 'fixture');

    writeFileSync(
      path.join(fixtureDir, 'index.html'),
      '<!doctype html><html lang="en"><head><title>Home</title></head><body><main id="gd-main-content"><h1>Home</h1><a href="getting-started/#missing-section">Broken</a></main></body></html>',
      'utf8',
    );
    assert.throws(
      () => assertCleanBuiltHtmlAndLinks(fixtureDir, 'fixture'),
      /broken cross-page anchor href="getting-started\/#missing-section"/,
    );
  } finally {
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});

test('README and public docs avoid stale bootstrap copy, unpublished npm install commands, and live deploy examples', () => {
  const readmePath = path.join(repoRoot, 'README.md');
  const readme = readFileSync(readmePath, 'utf8');
  assert.doesNotMatch(readme, /not implemented yet/i, 'README.md contains stale "not implemented yet" text');
  assert.doesNotMatch(
    readme,
    /initial architecture and bootstrap/i,
    'README.md contains stale bootstrap description',
  );
  assert.doesNotMatch(readme, /Planned CLI commands/i, 'README.md contains stale "Planned CLI commands" heading');
  assert.ok(
    readme.includes('https://github.com/PressWOW/gutendocs.git'),
    'README.md must document the public GitHub clone install route',
  );

  const mdFiles = [readmePath, ...SITES.flatMap((site) => listFiles(site.root, '.md'))];
  for (const file of mdFiles) {
    const content = readFileSync(file, 'utf8');
    assert.doesNotMatch(
      content,
      /\b(?:npm\s+(?:i|install)\b[^\n]*@presswow\/gutendocs|npx\b[^\n]*@presswow\/gutendocs)/i,
      `${file}: must not recommend installing unpublished @presswow/gutendocs from npm`,
    );
    assert.doesNotMatch(
      content,
      /\bgutendocs\s+deploy\s+live\b/i,
      `${file}: must not show "gutendocs deploy live" in copyable examples`,
    );
  }
});

test('licensing pages on marketing and docs stay reconciled with LICENSE and commercial contact route', () => {
  const licensingFiles = [
    path.join(SITES[0].root, 'docs', 'pages', 'licensing.md'),
    path.join(SITES[1].root, 'docs', 'pages', 'licensing', 'index.md'),
  ];
  const requiredPhrases = [
    'EVERYWOW AG',
    'affiliates under common control',
    'EUR 1,000,000',
    '10 employees',
    'Apache-2.0',
    'GPL-2.0-or-later',
    'not OSI-approved open source',
    'https://github.com/PressWOW/gutendocs/blob/main/LICENSE',
    'https://github.com/PressWOW/gutendocs/blob/main/src/wp-bridge/LICENSE',
    'https://www.everywow.ch/en/contact-us/',
  ];
  for (const file of licensingFiles) {
    const content = readFileSync(file, 'utf8');
    for (const phrase of requiredPhrases) {
      assert.ok(content.includes(phrase), `${file}: missing required licensing phrase "${phrase}"`);
    }
  }
});

test('public-docs SVG diagrams include role="img", <title>, and <desc>', () => {
  const svgFiles = listFiles(path.join(repoRoot, 'public-docs'), '.svg');
  assert.ok(svgFiles.length >= 1, 'expected at least one SVG under public-docs/');
  for (const file of svgFiles) {
    const svg = readFileSync(file, 'utf8');
    assert.match(svg, /\brole="img"/, `${file}: SVG must set role="img"`);
    assert.match(svg, /<title\b[^>]*>[\s\S]*?\S[\s\S]*?<\/title>/i, `${file}: SVG must include a non-empty <title>`);
    assert.match(svg, /<desc\b[^>]*>[\s\S]*?\S[\s\S]*?<\/desc>/i, `${file}: SVG must include a non-empty <desc>`);
  }
});

const hasRepoBinScripts =
  existsSync(path.join(repoRoot, 'bin', 'deploy')) &&
  existsSync(path.join(repoRoot, 'bin', 'dev'));

test(
  'live gutendocs build on marketing & docs verifies routes, single H1, nav/ToC/prev-next, responsive srcset, all 6 blocks + CSS/JS, Pagefind search, and bin/deploy + bin/dev behavior offline',
  { timeout: 300_000 },
  async (t) => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-sites-e2e-'));
    const marketingProject = path.join(workDir, 'marketing');
    const docsProject = path.join(workDir, 'docs');

    try {
      await t.test('marketing: live build verifies routes, single H1, nav/ToC/prev-next, SVG asset, and Pagefind search', async () => {
        cpSync(SITES[0].root, marketingProject, { recursive: true });
        const origSvgPath = path.join(marketingProject, 'docs', 'pages', 'workflow.svg');
        const origSvgHash = sha256File(origSvgPath);

        const stdout = createBufferStream();
        const stderr = createBufferStream();
        const exitCode = await runCli(['build'], { cwd: marketingProject, stdout, stderr });
        assert.equal(exitCode, 0, stderr.toString());
        const stdoutText = stdout.toString();
        assert.match(stdoutText, /Built 2 pages, \d+ assets?, indexed 2 pages -> dist\//);
        assert.doesNotMatch(stdoutText, /No siteUrl configured/);

        const distDir = path.join(marketingProject, 'dist');
        const { emittedFiles } = assertCleanBuiltHtmlAndLinks(distDir, 'marketing', {
          requireSearchDialog: true,
        });

        // Expected routes
        assert.equal(existsSync(path.join(distDir, 'index.html')), true);
        assert.equal(existsSync(path.join(distDir, 'licensing', 'index.html')), true);

        // GD-14 discovery files: sitemap.xml and robots.txt present; RSS feeds omitted
        const sitemapPath = path.join(distDir, 'sitemap.xml');
        assert.equal(existsSync(sitemapPath), true, 'marketing dist/sitemap.xml must exist');
        const sitemapXml = readFileSync(sitemapPath, 'utf8');
        assert.doesNotMatch(sitemapXml, DISCOVERY_LEAK_RE, 'marketing sitemap.xml must not leak local/WP URLs');
        assert.deepEqual(extractXmlTagValues(sitemapXml, 'loc'), [
          'https://gutendocs.com/',
          'https://gutendocs.com/licensing/',
        ]);

        const robotsPath = path.join(distDir, 'robots.txt');
        assert.equal(existsSync(robotsPath), true, 'marketing dist/robots.txt must exist');
        const robotsTxt = readFileSync(robotsPath, 'utf8');
        assert.doesNotMatch(robotsTxt, DISCOVERY_LEAK_RE, 'marketing robots.txt must not leak local/WP URLs');
        const robotsLines = robotsTxt.trim().split('\n');
        assert.ok(robotsLines.includes('User-agent: *'));
        assert.ok(robotsLines.includes('Allow: /'));
        assert.ok(robotsLines.includes('Sitemap: https://gutendocs.com/sitemap.xml'));

        assert.equal(existsSync(path.join(distDir, 'feed.xml')), false, 'marketing dist/feed.xml must not exist');
        assert.equal(
          existsSync(path.join(distDir, 'pages', 'feed.xml')),
          false,
          'marketing dist/pages/feed.xml must not exist',
        );

        // Manifest valid & outside dist/
        assert.equal(existsSync(path.join(marketingProject, BUILD_MANIFEST_RELATIVE_PATH)), true);
        const verified = await verifyBuildManifest({ projectRoot: marketingProject, outputDir: distDir });
        assert.equal(verified.preview, false);
        assert.equal(verified.files.length, emittedFiles.length);

        // Source SVG untouched & emitted without raster srcset
        assert.equal(sha256File(origSvgPath), origSvgHash);
        const homeAst = parse5.parse(readFileSync(path.join(distDir, 'index.html'), 'utf8'));
        const licensingAst = parse5.parse(
          readFileSync(path.join(distDir, 'licensing', 'index.html'), 'utf8'),
        );

        // GD-14 <head> SEO, canonical, social card PNG, and absence of RSS discovery links
        const marketingMetaByOutput = new Map(
          resolveSitePageMetadata(SITES[0]).pages.map((p) => [p.outputRelPath, p]),
        );
        const homeMeta = marketingMetaByOutput.get('index.html');
        const licensingMeta = marketingMetaByOutput.get('licensing/index.html');
        assert.equal(
          homeMeta.resolved.effective.seo.title,
          'Gutendocs: Write documentation visually or in Markdown',
        );
        assert.equal(
          licensingMeta.resolved.effective.seo.title,
          'Licensing and commercial terms',
        );
        const homeHead = assertPageHeadSeo({
          ast: homeAst,
          distDir,
          siteUrl: 'https://gutendocs.com/',
          expectedCanonical: 'https://gutendocs.com/',
          expectedTitle: homeMeta.resolved.effective.seo.title,
          expectedDescription: homeMeta.resolved.effective.seo.description,
          expectedSocialImageRe: /^assets\/editor-session-[a-f0-9]+\.png$/,
          expectedRssHrefs: [],
          label: 'marketing: index.html',
        });
        const licensingHead = assertPageHeadSeo({
          ast: licensingAst,
          distDir,
          siteUrl: 'https://gutendocs.com/',
          expectedCanonical: 'https://gutendocs.com/licensing/',
          expectedTitle: licensingMeta.resolved.effective.seo.title,
          expectedDescription: licensingMeta.resolved.effective.seo.description,
          expectedSocialImageRe: /^assets\/editor-session-[a-f0-9]+\.png$/,
          expectedRssHrefs: [],
          label: 'marketing: licensing/index.html',
        });
        assert.notEqual(
          homeHead.metaByName.get('description'),
          licensingHead.metaByName.get('description'),
          'marketing pages must emit distinct meta descriptions',
        );

        const workflowImg = findElements(homeAst, (n) => n.tagName === 'img').find((img) =>
          /^assets\/workflow-[a-f0-9]+\.svg$/.test(getAttr(img, 'src') || ''),
        );
        assert.ok(workflowImg, 'marketing home emits workflow-*.svg image');
        assert.equal(hasAttr(workflowImg, 'srcset'), false, 'SVG must not emit raster srcset');

        // Sidebar, ToC, and prev/next navigation
        const sidebar = findElements(homeAst, (n) => getAttr(n, 'data-gutendocs') === 'sidebar')[0];
        assert.ok(sidebar && !hasAttr(sidebar, 'hidden'), 'marketing sidebar populated');
        const sidebarHrefs = findElements(sidebar, (n) => n.tagName === 'a').map((a) => getAttr(a, 'href'));
        assert.ok(sidebarHrefs.includes('./'), 'sidebar includes home link');
        assert.ok(sidebarHrefs.includes('licensing/'), 'sidebar includes licensing link');
        assert.ok(
          findElements(sidebar, (n) => n.tagName === 'a' && getAttr(n, 'aria-current') === 'page').length === 1,
          'active page marked in sidebar',
        );

        const toc = findElements(homeAst, (n) => getAttr(n, 'data-gutendocs') === 'toc')[0];
        assert.ok(toc && !hasAttr(toc, 'hidden'), 'marketing home ToC populated');
        assert.ok(findElements(toc, (n) => n.tagName === 'a').length >= 3, 'marketing ToC has heading links');

        const homePrevNext = findElements(homeAst, (n) => getAttr(n, 'data-gutendocs') === 'prev-next')[0];
        assert.ok(
          findElements(homePrevNext, (n) => n.tagName === 'a' && getAttr(n, 'rel') === 'next').some(
            (a) => getAttr(a, 'href') === 'licensing/',
          ),
          'marketing home links next -> licensing/',
        );
        const licPrevNext = findElements(licensingAst, (n) => getAttr(n, 'data-gutendocs') === 'prev-next')[0];
        assert.ok(
          findElements(licPrevNext, (n) => n.tagName === 'a' && getAttr(n, 'rel') === 'prev').some(
            (a) => getAttr(a, 'href') === '../',
          ),
          'marketing licensing links prev -> ../',
        );

        // Real Pagefind search index & hits
        assert.equal(existsSync(path.join(distDir, 'pagefind', 'pagefind.js')), true);
        const pfEntry = JSON.parse(
          readFileSync(path.join(distDir, 'pagefind', 'pagefind-entry.json'), 'utf8'),
        );
        const indexedPages = Object.values(pfEntry.languages || {}).reduce(
          (sum, l) => sum + (Number(l?.page_count) || 0),
          0,
        );
        assert.equal(indexedPages, 2, 'marketing Pagefind index has 2 pages');

        const search = await queryBuiltPagefind(distDir, ['Business Source License', 'Gutenberg']);
        assert.ok(
          search['Business Source License'].some((item) => item.url.includes('/licensing/')),
          'Pagefind search for "Business Source License" returns licensing page',
        );
        assert.ok(
          search.Gutenberg.some((item) => item.url === '/' || item.url === '/index.html'),
          'Pagefind search for "Gutenberg" returns marketing home page',
        );
      });

      await t.test('docs: live build verifies routes, single H1, nav/ToC/prev-next, responsive srcset, all 6 blocks + CSS/JS, and Pagefind search', async () => {
        cpSync(SITES[1].root, docsProject, { recursive: true });
        const origPngPath = path.join(docsProject, 'docs', 'pages', 'authoring', 'editor-session.png');
        const origPngHash = sha256File(origPngPath);

        const stdout = createBufferStream();
        const stderr = createBufferStream();
        const exitCode = await runCli(['build'], { cwd: docsProject, stdout, stderr });
        assert.equal(exitCode, 0, stderr.toString());
        const stdoutText = stdout.toString();
        assert.match(stdoutText, /Built 10 pages, \d+ assets?, indexed 10 pages -> dist\//);
        assert.doesNotMatch(stdoutText, /No siteUrl configured/);

        const distDir = path.join(docsProject, 'dist');
        const { emittedFiles } = assertCleanBuiltHtmlAndLinks(distDir, 'docs', {
          requireSearchDialog: true,
        });

        // Expected routes (root + nested)
        const expectedPages = [
          'index.html',
          'getting-started/index.html',
          'getting-started/first-build/index.html',
          'configuration/index.html',
          'authoring/index.html',
          'authoring/images/index.html',
          'blocks/index.html',
          'extending/index.html',
          'agent-skill/index.html',
          'licensing/index.html',
        ];
        for (const relPage of expectedPages) {
          assert.equal(
            existsSync(path.join(distDir, ...relPage.split('/'))),
            true,
            `docs missing built route ${relPage}`,
          );
        }

        // GD-14 discovery files: sitemap.xml (10 URLs), robots.txt, feed.xml & pages/feed.xml (9 guides, no /licensing/)
        const expectedDocsSitemapUrls = [
          'https://docs.gutendocs.com/',
          'https://docs.gutendocs.com/agent-skill/',
          'https://docs.gutendocs.com/authoring/',
          'https://docs.gutendocs.com/authoring/images/',
          'https://docs.gutendocs.com/blocks/',
          'https://docs.gutendocs.com/configuration/',
          'https://docs.gutendocs.com/extending/',
          'https://docs.gutendocs.com/getting-started/',
          'https://docs.gutendocs.com/getting-started/first-build/',
          'https://docs.gutendocs.com/licensing/',
        ];
        const expectedDocsFeedUrls = expectedDocsSitemapUrls.filter(
          (url) => url !== 'https://docs.gutendocs.com/licensing/',
        );

        const sitemapPath = path.join(distDir, 'sitemap.xml');
        assert.equal(existsSync(sitemapPath), true, 'docs dist/sitemap.xml must exist');
        const sitemapXml = readFileSync(sitemapPath, 'utf8');
        assert.doesNotMatch(sitemapXml, DISCOVERY_LEAK_RE, 'docs sitemap.xml must not leak local/WP URLs');
        assert.deepEqual(extractXmlTagValues(sitemapXml, 'loc'), expectedDocsSitemapUrls);

        const robotsPath = path.join(distDir, 'robots.txt');
        assert.equal(existsSync(robotsPath), true, 'docs dist/robots.txt must exist');
        const robotsTxt = readFileSync(robotsPath, 'utf8');
        assert.doesNotMatch(robotsTxt, DISCOVERY_LEAK_RE, 'docs robots.txt must not leak local/WP URLs');
        const robotsLines = robotsTxt.trim().split('\n');
        assert.ok(robotsLines.includes('User-agent: *'));
        assert.ok(robotsLines.includes('Allow: /'));
        assert.ok(robotsLines.includes('Sitemap: https://docs.gutendocs.com/sitemap.xml'));

        for (const feedRel of ['feed.xml', 'pages/feed.xml']) {
          const feedPath = path.join(distDir, ...feedRel.split('/'));
          assert.equal(existsSync(feedPath), true, `docs dist/${feedRel} must exist`);
          const feedXml = readFileSync(feedPath, 'utf8');
          assert.ok(feedXml.includes('<rss version="2.0">'), `docs ${feedRel} must be RSS 2.0`);
          assert.doesNotMatch(feedXml, DISCOVERY_LEAK_RE, `docs ${feedRel} must not leak local/WP URLs`);
          assert.doesNotMatch(
            feedXml,
            /<(?:pubDate|lastBuildDate)\b/i,
            `docs ${feedRel} must not invent <pubDate> or <lastBuildDate>`,
          );
          assert.equal(
            feedXml.includes('https://docs.gutendocs.com/licensing/'),
            false,
            `docs ${feedRel} must exclude /licensing/`,
          );
          assert.equal(
            (feedXml.match(/<item>/g) || []).length,
            9,
            `docs ${feedRel} must contain exactly 9 guide items`,
          );
          assert.deepEqual(extractRssPermalinkGuids(feedXml), expectedDocsFeedUrls);
        }

        // GD-14 <head> SEO, canonical, social card PNG, and RSS discovery links across all 10 pages
        const docsMetaByOutput = new Map(
          resolveSitePageMetadata(SITES[1]).pages.map((p) => [p.outputRelPath, p]),
        );
        const expectedDocsRssHrefs = [
          'https://docs.gutendocs.com/feed.xml',
          'https://docs.gutendocs.com/pages/feed.xml',
        ];
        const emittedDescriptions = new Set();
        for (const relPage of expectedPages) {
          const pageMeta = docsMetaByOutput.get(relPage);
          assert.ok(pageMeta, `docs metadata missing for ${relPage}`);
          const pageAst = parse5.parse(
            readFileSync(path.join(distDir, ...relPage.split('/')), 'utf8'),
          );
          const head = assertPageHeadSeo({
            ast: pageAst,
            distDir,
            siteUrl: 'https://docs.gutendocs.com/',
            expectedCanonical: pageMeta.canonicalUrl,
            expectedTitle: pageMeta.resolved.effective.seo.title,
            expectedDescription: pageMeta.resolved.effective.seo.description,
            expectedSocialImageRe: /^assets\/editor-session-[a-f0-9]+\.png$/,
            expectedRssHrefs: expectedDocsRssHrefs,
            label: `docs: ${relPage}`,
          });
          emittedDescriptions.add(head.metaByName.get('description'));
        }
        assert.equal(
          emittedDescriptions.size,
          expectedPages.length,
          'docs: all 10 built pages must emit distinct meta descriptions',
        );

        // Manifest valid & outside dist/
        assert.equal(existsSync(path.join(docsProject, BUILD_MANIFEST_RELATIVE_PATH)), true);
        const verified = await verifyBuildManifest({ projectRoot: docsProject, outputDir: distDir });
        assert.equal(verified.preview, false);
        assert.equal(verified.files.length, emittedFiles.length);

        // Original raster image in docs/ completely untouched
        assert.equal(sha256File(origPngPath), origPngHash, 'docs/ original editor-session.png untouched');

        // Responsive image variants (480, 960, 1440 + 1600 original) + SVGs emitted
        const imagesRel = 'authoring/images/index.html';
        const imagesAst = parse5.parse(
          readFileSync(path.join(distDir, ...imagesRel.split('/')), 'utf8'),
        );
        const editorImg = findElements(imagesAst, (n) => n.tagName === 'img').find((img) =>
          /editor-session-[a-f0-9]+\.png$/.test(getAttr(img, 'src') || ''),
        );
        assert.ok(editorImg, 'authoring/images/ emits editor-session.png <img>');
        const srcset = getAttr(editorImg, 'srcset') || '';
        const srcsetEntries = srcset
          .split(',')
          .map((part) => part.trim().split(/\s+/))
          .filter((parts) => parts.length === 2);
        const descriptorWidths = srcsetEntries.map(([, desc]) => desc);
        for (const widthDesc of ['480w', '960w', '1440w', '1600w']) {
          assert.ok(
            descriptorWidths.includes(widthDesc),
            `editor-session.png srcset missing ${widthDesc}: "${srcset}"`,
          );
        }
        for (const [urlPart, desc] of srcsetEntries) {
          const expectedWidth = Number(desc.replace(/w$/, ''));
          const resolved = resolveBuiltTarget(distDir, imagesRel, urlPart);
          assert.ok(resolved && existsSync(resolved.absPath), `missing srcset file ${urlPart}`);
          assert.equal(
            readPngDimensions(resolved.absPath).width,
            expectedWidth,
            `variant ${urlPart} width must match ${desc}`,
          );
        }

        // SVGs emitted without raster srcset
        assert.ok(
          emittedFiles.some((f) => /^assets\/architecture-[a-f0-9]+\.svg$/.test(f)),
          'architecture-*.svg emitted in dist/assets/',
        );
        assert.ok(
          emittedFiles.some((f) => /^assets\/assets-flow-[a-f0-9]+\.svg$/.test(f)),
          'assets-flow-*.svg emitted in dist/assets/',
        );
        const svgImg = findElements(imagesAst, (n) => n.tagName === 'img').find((img) =>
          /assets-flow-[a-f0-9]+\.svg$/.test(getAttr(img, 'src') || ''),
        );
        assert.ok(svgImg && !hasAttr(svgImg, 'srcset'), 'SVG emitted without raster srcset');

        // Sidebar, ToC, and prev/next navigation on nested + middle pages
        const blocksRel = 'blocks/index.html';
        const blocksAst = parse5.parse(
          readFileSync(path.join(distDir, ...blocksRel.split('/')), 'utf8'),
        );
        const sidebar = findElements(blocksAst, (n) => getAttr(n, 'data-gutendocs') === 'sidebar')[0];
        assert.ok(sidebar && !hasAttr(sidebar, 'hidden'), 'docs sidebar populated');
        const sidebarHrefs = findElements(sidebar, (n) => n.tagName === 'a').map((a) => getAttr(a, 'href'));
        assert.ok(sidebarHrefs.includes('../getting-started/first-build/'), 'sidebar includes nested child route');
        assert.ok(sidebarHrefs.includes('../authoring/images/'), 'sidebar includes nested images route');
        assert.ok(
          findElements(sidebar, (n) => n.tagName === 'a' && getAttr(n, 'aria-current') === 'page').some(
            (a) => getAttr(a, 'href') === './',
          ),
          'blocks page marked aria-current="page" in sidebar',
        );

        const toc = findElements(blocksAst, (n) => getAttr(n, 'data-gutendocs') === 'toc')[0];
        assert.ok(toc && !hasAttr(toc, 'hidden'), 'blocks ToC populated');
        const tocHrefs = findElements(toc, (n) => n.tagName === 'a').map((a) => getAttr(a, 'href'));
        for (const anchor of ['#callouts', '#tabs', '#enhanced-code', '#steps', '#cards', '#version-badges']) {
          assert.ok(tocHrefs.includes(anchor), `blocks ToC missing ${anchor}`);
        }

        const prevNext = findElements(blocksAst, (n) => getAttr(n, 'data-gutendocs') === 'prev-next')[0];
        assert.ok(prevNext && !hasAttr(prevNext, 'hidden'), 'blocks prev/next populated');
        assert.ok(
          findElements(prevNext, (n) => n.tagName === 'a' && getAttr(n, 'rel') === 'prev').some(
            (a) => getAttr(a, 'href') === '../authoring/images/',
          ),
          'blocks prev links to ../authoring/images/',
        );
        assert.ok(
          findElements(prevNext, (n) => n.tagName === 'a' && getAttr(n, 'rel') === 'next').some(
            (a) => getAttr(a, 'href') === '../extending/',
          ),
          'blocks next links to ../extending/',
        );

        // All 6 built-in doc blocks rendered on blocks/index.html
        // 1. Callouts (all 4 tones, rendered as non-landmark <div role="note">, leaving only 2 page <aside> landmarks)
        const callouts = findElements(blocksAst, (n) => hasClass(n, 'wp-block-gutendocs-callout'));
        assert.equal(callouts.length, 4, 'blocks/index.html renders all 4 callout tones');
        assert.equal(
          findElements(blocksAst, (n) => n.tagName === 'aside').length,
          2,
          'blocks/index.html should have only sidebar and ToC <aside> landmarks (no <aside> callouts)',
        );
        const renderedTones = new Set(callouts.map((c) => getAttr(c, 'data-tone')));
        for (const tone of ['note', 'tip', 'warning', 'danger']) {
          assert.ok(renderedTones.has(tone), `callout tone "${tone}" rendered`);
        }

        // 2. Tabs with distinct per-choice data-gd-tab-key values
        const tabsEl = findElements(
          blocksAst,
          (n) => hasClass(n, 'wp-block-gutendocs-tabs') && hasAttr(n, 'data-gd-tabs'),
        )[0];
        assert.ok(tabsEl, 'tabs block rendered');
        assert.equal(findElements(tabsEl, (n) => getAttr(n, 'role') === 'tablist').length, 1);
        const tabButtons = findElements(tabsEl, (n) => getAttr(n, 'role') === 'tab');
        assert.equal(tabButtons.length, 3);
        assert.deepEqual(
          tabButtons.map((tab) => getAttr(tab, 'data-gd-tab-key')),
          ['macos', 'windows', 'linux'],
          'OS tabs use distinct per-choice sync keys',
        );
        assert.equal(findElements(tabsEl, (n) => getAttr(n, 'role') === 'tabpanel').length, 3);

        // 3. Enhanced code with filename header and copy button
        const codeBlocks = findElements(
          blocksAst,
          (n) => hasClass(n, 'wp-block-gutendocs-code') && hasAttr(n, 'data-gd-code'),
        );
        assert.ok(codeBlocks.length >= 1, 'enhanced code block rendered');
        assert.ok(
          codeBlocks.some(
            (cb) =>
              findElements(cb, (n) => hasClass(n, 'gd-code__title')).some(
                (el) => textContent(el).trim() === 'scripts/release.sh',
              ) && findElements(cb, (n) => hasAttr(n, 'data-gd-copy')).length === 1,
          ),
          'enhanced code block renders filename title and copy button',
        );

        // 4. Steps
        const stepsEl = findElements(blocksAst, (n) => hasClass(n, 'wp-block-gutendocs-steps'))[0];
        assert.ok(stepsEl, 'steps block rendered');
        assert.equal(findElements(stepsEl, (n) => n.tagName === 'ol').length, 1);
        assert.equal(findElements(stepsEl, (n) => n.tagName === 'li').length, 4);

        // 5. Cards with rewritten relative links
        const cardsEl = findElements(blocksAst, (n) => hasClass(n, 'wp-block-gutendocs-cards'))[0];
        assert.ok(cardsEl, 'cards block rendered');
        const cardItems = findElements(cardsEl, (n) => hasClass(n, 'wp-block-gutendocs-card'));
        assert.equal(cardItems.length, 4, 'cards block renders 4 cards');
        const cardHrefs = findElements(cardsEl, (n) => n.tagName === 'a').map((a) => getAttr(a, 'href'));
        for (const expectedHref of [
          '../getting-started/',
          '../configuration/',
          '../authoring/',
          '../extending/',
        ]) {
          assert.ok(cardHrefs.includes(expectedHref), `card link rewritten to ${expectedHref}`);
        }

        // 6. Since badge
        const sinceEl = findElements(blocksAst, (n) => hasClass(n, 'wp-block-gutendocs-since'))[0];
        assert.ok(sinceEl, 'since block rendered');
        assert.equal(textContent(sinceEl).trim(), '1.0');

        // Block CSS & JS assets present for all 6 blocks
        const blocksCss = collectPageCss(distDir, blocksRel, blocksAst);
        for (const selector of [
          '.wp-block-gutendocs-callout',
          '.wp-block-gutendocs-tabs',
          '.wp-block-gutendocs-code',
          '.wp-block-gutendocs-steps',
          '.wp-block-gutendocs-cards',
          '.wp-block-gutendocs-card',
          '.wp-block-gutendocs-since',
          '.gd-search-close',
          '.gd-search-result-title',
          '.gd-search-result-excerpt',
          '.gd-search-status',
        ]) {
          assert.ok(blocksCss.includes(selector), `block/theme CSS missing rules for ${selector}`);
        }
        assert.doesNotMatch(
          blocksCss,
          /--wp--preset--(?:color--(?:base|base-2|contrast|contrast-2|contrast-3|primary)|font-family--monospace)\b/,
          'built blocks/index.html CSS must not reference undefined Twenty Twenty-Four CSS variables',
        );

        const scriptSrcs = findElements(blocksAst, (n) => n.tagName === 'script' && hasAttr(n, 'src')).map(
          (s) => getAttr(s, 'src'),
        );
        const scriptContents = scriptSrcs.map((src) => {
          const resolved = resolveBuiltTarget(distDir, blocksRel, src);
          assert.ok(resolved && existsSync(resolved.absPath), `missing script asset ${src}`);
          return readFileSync(resolved.absPath, 'utf8');
        });
        assert.ok(
          scriptContents.some((js) => js.includes('data-gd-copy')),
          'code block view.js script emitted and loaded on blocks/index.html',
        );
        assert.ok(
          scriptContents.some((js) => js.includes('data-gd-tabs')),
          'tabs block view.js script emitted and loaded on blocks/index.html',
        );
        assert.ok(
          scriptSrcs.some((src) => /gutendocs-client-[a-f0-9]+\.js$/.test(src)),
          'Gutendocs search/sidebar client script loaded on blocks/index.html',
        );

        // Real Pagefind search index & hits
        assert.equal(existsSync(path.join(distDir, 'pagefind', 'pagefind.js')), true);
        const pfEntry = JSON.parse(
          readFileSync(path.join(distDir, 'pagefind', 'pagefind-entry.json'), 'utf8'),
        );
        const indexedPages = Object.values(pfEntry.languages || {}).reduce(
          (sum, l) => sum + (Number(l?.page_count) || 0),
          0,
        );
        assert.equal(indexedPages, 10, 'docs Pagefind index has 10 pages');

        const search = await queryBuiltPagefind(distDir, [
          'deploy-plugins',
          'Ctrl+K',
          'resized variants',
          'first-build',
          'Copy',
          'scripts/release.sh',
        ]);
        assert.ok(
          search['deploy-plugins'].some((item) => item.url.includes('/extending/')),
          'Pagefind search for "deploy-plugins" returns /extending/',
        );
        assert.ok(
          search['Ctrl+K'].some((item) => item.url.includes('/blocks/')),
          'Pagefind search for "Ctrl+K" returns /blocks/',
        );
        assert.ok(
          search['resized variants'].some((item) => item.url.includes('/authoring/images/')),
          'Pagefind search for "resized variants" returns /authoring/images/',
        );
        assert.ok(
          search['first-build'].some((item) => item.url.includes('/getting-started/first-build/')),
          'Pagefind search for "first-build" returns /getting-started/first-build/',
        );
        assert.ok(
          search['scripts/release.sh'].some((item) => item.url.includes('/blocks/')),
          'Pagefind search for code filename "scripts/release.sh" returns /blocks/',
        );
        // Searching "Copy" preserves genuine prose matches (including /blocks/ and /extending/)
        // while excluding pages with no prose copy (/, /licensing/) and keeping excerpts free of copy-button chrome
        assert.ok(
          search.Copy.some((item) => item.url.includes('/blocks/')),
          'Pagefind search for "Copy" returns /blocks/ prose match',
        );
        assert.ok(
          search.Copy.some((item) => item.url.includes('/extending/')),
          'Pagefind search for "Copy" returns /extending/ prose match',
        );
        assert.equal(
          search.Copy.some((item) => item.url === '/' || item.url === '/index.html' || item.url.includes('/licensing/')),
          false,
          'Pagefind search for "Copy" must not match pages without prose copy (/ or /licensing/)',
        );
        for (const item of search.Copy) {
          assert.doesNotMatch(
            item.excerpt || '',
            /\b(?:sh|bash|md|json|text|js|ts|html|css|php)\s+<mark>Copy<\/mark>/,
            `Pagefind "Copy" excerpt on ${item.url} must not include copy-button/language-badge chrome: ${item.excerpt}`,
          );
        }
      });

      await t.test(
        'bin/dev and bin/deploy offline behavioral tests (stubbed CLI + live smoke check against local HTTP servers)',
        { skip: !hasRepoBinScripts },
        async () => {
          const cliPath = path.join(repoRoot, 'src', 'cli', 'index.js');
          const devBin = path.join(repoRoot, 'bin', 'dev');
          const deployBin = path.join(repoRoot, 'bin', 'deploy');
          const shim = createNodeShim(workDir);

          // 1. bin/dev default invocation -> public-docs/docs, edit --host 0.0.0.0 --no-open (headless Linux)
          execFileSync(devBin, [], { cwd: repoRoot, env: shim.env(), encoding: 'utf8' });
          let calls = shim.readCalls();
          assert.equal(calls.length, 1);
          assert.equal(calls[0].cwd, SITES[1].root);
          assert.equal(calls[0].args[0], cliPath);
          assert.equal(calls[0].args[1], 'edit');
          assert.ok(
            calls[0].args.includes('--host') && calls[0].args[calls[0].args.indexOf('--host') + 1] === '0.0.0.0',
            `bin/dev must bind 0.0.0.0 by default, got ${JSON.stringify(calls[0].args)}`,
          );

          // 2. bin/dev explicit project dir + --host / --port override
          shim.resetLog();
          execFileSync(devBin, ['public-docs/marketing', '--host', '127.0.0.1', '--port', '4123'], {
            cwd: repoRoot,
            env: shim.env(),
            encoding: 'utf8',
          });
          calls = shim.readCalls();
          assert.equal(calls.length, 1);
          assert.equal(calls[0].cwd, SITES[0].root);
          assert.deepEqual(calls[0].args.slice(0, 6), [
            cliPath,
            'edit',
            '--host',
            '127.0.0.1',
            '--port',
            '4123',
          ]);
          assert.equal(
            calls[0].args.includes('0.0.0.0'),
            false,
            'bin/dev must not override an explicit --host',
          );

          // 3. bin/dev error handling on missing project dir
          assert.throws(
            () => execFileSync(devBin, ['does-not-exist-dir'], { cwd: repoRoot, stdio: 'pipe' }),
            (err) => err.status === 1,
          );

          // 4. bin/deploy --dry-run invokes deploy live --dry-run on both sites & skips smoke checks
          shim.resetLog();
          const dryRunOut = execFileSync(deployBin, ['--dry-run'], {
            cwd: repoRoot,
            env: shim.env({
              GUTENDOCS_SMOKE_MARKETING_URL: 'http://127.0.0.1:1/',
              GUTENDOCS_SMOKE_DOCS_URL: 'http://127.0.0.1:1/',
            }),
            encoding: 'utf8',
          });
          assert.match(dryRunOut, /live HTTP smoke checks skipped/);
          calls = shim.readCalls();
          assert.equal(calls.length, 2);
          assert.equal(calls[0].cwd, SITES[0].root);
          assert.deepEqual(calls[0].args, [cliPath, 'deploy', 'live', '--dry-run']);
          assert.equal(calls[1].cwd, SITES[1].root);
          assert.deepEqual(calls[1].args, [cliPath, 'deploy', 'live', '--dry-run']);

          // 5. bin/deploy forwards --skip-build and --delete flags to both sites
          shim.resetLog();
          execFileSync(deployBin, ['--dry-run', '--skip-build', '--delete'], {
            cwd: repoRoot,
            env: shim.env(),
            encoding: 'utf8',
          });
          calls = shim.readCalls();
          assert.equal(calls.length, 2);
          assert.deepEqual(calls[0].args, [cliPath, 'deploy', 'live', '--dry-run', '--skip-build', '--delete']);
          assert.deepEqual(calls[1].args, [cliPath, 'deploy', 'live', '--dry-run', '--skip-build', '--delete']);

          // 6. bin/deploy rejects unknown options cleanly
          assert.throws(
            () => execFileSync(deployBin, ['--not-a-flag'], { cwd: repoRoot, stdio: 'pipe' }),
            (err) => err.status === 2,
          );

          // 7. bin/deploy non-dry-run runs real smoke checks against local HTTP servers serving built dist/
          const marketingServer = await startStaticServer(path.join(marketingProject, 'dist'));
          const docsServer = await startStaticServer(path.join(docsProject, 'dist'));
          try {
            shim.resetLog();
            const { stdout: liveOut } = await execFileAsync(deployBin, [], {
              cwd: repoRoot,
              env: shim.env({
                GUTENDOCS_SMOKE_MARKETING_URL: marketingServer.url,
                GUTENDOCS_SMOKE_DOCS_URL: docsServer.url,
              }),
              encoding: 'utf8',
            });
            assert.match(liveOut, /Deploy and live smoke checks passed/);
            calls = shim.readCalls();
            assert.equal(calls.length, 2);
            assert.deepEqual(calls[0].args, [cliPath, 'deploy', 'live']);
            assert.deepEqual(calls[1].args, [cliPath, 'deploy', 'live']);
          } finally {
            await marketingServer.close();
            await docsServer.close();
          }

          // 8. bin/deploy smoke check FAILS when navHtml leaks a local/WP URL
          const leakyMarketingServer = await startStaticServer(path.join(marketingProject, 'dist'), {
            mutateHtml: (relHtml, html) =>
              relHtml === 'licensing/index.html'
                ? `${html}\n<!-- leaked http://127.0.0.1:9400/wp-admin/ -->`
                : html,
          });
          const okDocsServer = await startStaticServer(path.join(docsProject, 'dist'));
          try {
            await assert.rejects(
              () =>
                execFileAsync(deployBin, [], {
                  cwd: repoRoot,
                  env: shim.env({
                    GUTENDOCS_SMOKE_MARKETING_URL: leakyMarketingServer.url,
                    GUTENDOCS_SMOKE_DOCS_URL: okDocsServer.url,
                  }),
                  encoding: 'utf8',
                }),
              (err) =>
                err.code !== 0 &&
                /leaked a local or WordPress URL/i.test(String(err.stderr || '')),
              'bin/deploy smoke check must fail when navHtml leaks a local/WP URL',
            );
          } finally {
            await leakyMarketingServer.close();
            await okDocsServer.close();
          }

          // 9. bin/deploy smoke check FAILS when Pagefind index is missing
          const okMarketingServer = await startStaticServer(path.join(marketingProject, 'dist'));
          const brokenDocsServer = await startStaticServer(path.join(docsProject, 'dist'), {
            dropPaths: ['pagefind/pagefind-entry.json'],
          });
          try {
            await assert.rejects(
              () =>
                execFileAsync(deployBin, [], {
                  cwd: repoRoot,
                  env: shim.env({
                    GUTENDOCS_SMOKE_MARKETING_URL: okMarketingServer.url,
                    GUTENDOCS_SMOKE_DOCS_URL: brokenDocsServer.url,
                  }),
                  encoding: 'utf8',
                }),
              (err) =>
                err.code !== 0 &&
                /Expected HTTP 200 for .*pagefind\/pagefind-entry\.json/i.test(String(err.stderr || '')),
              'bin/deploy smoke check must fail when Pagefind entry JSON returns 404',
            );
          } finally {
            await okMarketingServer.close();
            await brokenDocsServer.close();
          }
        },
      );
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);
