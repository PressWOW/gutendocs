import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import * as parse5 from 'parse5';
import sharp from 'sharp';
import { isValidExactWordPressVersion } from '../../src/config/index.js';
import { findElements, getAttr } from '../../src/build/html-utils.js';

export const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

const loggedWordPressVersions = new Set();

const STATIC_MIME_BY_EXT = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.pf_meta': 'application/octet-stream',
  '.pf_index': 'application/octet-stream',
  '.pf_fragment': 'application/octet-stream',
  '.pagefind': 'application/octet-stream',
});

export async function createRasterPng(
  filePath,
  { width = 960, height = 540, background = { r: 30, g: 100, b: 190 } } = {},
) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  await sharp({
    create: { width, height, channels: 3, background },
  })
    .png()
    .toFile(filePath);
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

export async function withTempDir(prefix, fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Wrap a real `startPlaygroundSession({ config, mode: 'build' })` session so intermediate
 * `runBuild({ config, startSession: () => reusable })` calls treat `stop()` as a no-op.
 * Call `reusable.dispose()` (idempotent) to stop the underlying session for real.
 */
export function createReusableBuildSession(session) {
  let disposed = false;
  let disposePromise = null;
  const noopStop = async () => {};
  const dispose = () => {
    if (disposePromise) return disposePromise;
    disposed = true;
    disposePromise = Promise.resolve().then(() => session.stop?.());
    return disposePromise;
  };
  return new Proxy(session, {
    get(target, prop) {
      if (prop === 'stop') return noopStop;
      if (prop === 'dispose') return dispose;
      if (prop === 'isDisposed') return disposed;
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * Atomically write `gd-test-mode.json` (temp file + rename) inside a mounted theme or plugin
 * directory so PHP reads the updated mode without OPcache staleness or partial JSON reads.
 */
export function writeTestModeFile(dir, modeObj) {
  mkdirSync(dir, { recursive: true });
  const targetPath = path.join(dir, 'gd-test-mode.json');
  const tmpPath = path.join(
    dir,
    `.gd-test-mode.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  try {
    writeFileSync(tmpPath, JSON.stringify(modeObj), 'utf8');
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
  return targetPath;
}

export function collectCookieJar(existingJar, response) {
  const jar = new Map(existingJar);
  const setCookies = response.headers.getSetCookie?.() ?? [];
  for (const header of setCookies) {
    const firstPart = header.split(';')[0];
    const eq = firstPart.indexOf('=');
    if (eq > 0) {
      const name = firstPart.slice(0, eq).trim();
      const val = firstPart.slice(eq + 1).trim();
      jar.set(name, val);
    }
  }
  return jar;
}

export function formatCookieHeader(jar) {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

export async function authenticateEditSession(gateway, postId) {
  const origin = gateway.localOrigin;
  const { token } = gateway.issueLaunchUrl(origin);
  const loginRes = await fetch(`${origin}/_gutendocs/session`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: origin,
    },
    body: JSON.stringify({ token }),
  });
  assert.equal(loginRes.status, 200, 'Expected gateway token exchange to return HTTP 200');
  const cookieJar = collectCookieJar(new Map(), loginRes);
  const editorRes = await fetch(`${origin}/wp-admin/post.php?post=${postId}&action=edit`, {
    redirect: 'manual',
    headers: { Cookie: formatCookieHeader(cookieJar) },
  });
  assert.equal(editorRes.status, 200, `Expected block editor for post ${postId} to return HTTP 200`);
  const editorHtml = await editorRes.text();
  const nonceMatch =
    editorHtml.match(/wpApiSettings\s*=\s*\{[^}]*"nonce"\s*:\s*"([a-f0-9]+)"/i) ||
    editorHtml.match(/createNonceMiddleware\(\s*"([a-f0-9]+)"\s*\)/i);
  assert.ok(nonceMatch, 'Expected WP REST nonce in block editor HTML');
  const restNonce = nonceMatch[1];
  return {
    origin,
    cookieJar,
    restNonce,
    editorHtml,
    authHeaders: {
      Cookie: formatCookieHeader(cookieJar),
      Origin: origin,
      'X-WP-Nonce': restNonce,
    },
  };
}

export async function queryBuiltPagefind(distDir, query, { mountPrefix = '/' } = {}) {
  const escapedPrefix = mountPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mountPrefixRe = new RegExp(`^${escapedPrefix}`);
  const server = http.createServer((req, res) => {
    const rawPath = (req.url || '/').split('?')[0];
    const cleanPath = rawPath.replace(mountPrefixRe, '');
    const resolved = path.resolve(distDir, ...cleanPath.split('/').filter(Boolean));
    if (resolved !== distDir && !resolved.startsWith(`${distDir}${path.sep}`)) {
      res.writeHead(403);
      res.end();
      return;
    }
    if (existsSync(resolved) && statSync(resolved).isFile()) {
      const ext = path.extname(resolved).toLowerCase();
      res.writeHead(200, { 'Content-Type': STATIC_MIME_BY_EXT[ext] || 'application/octet-stream' });
      res.end(readFileSync(resolved));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const base = `${origin}${mountPrefix}`;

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
    await pfClient.options({ basePath: `${mountPrefix}pagefind/`, baseUrl: mountPrefix });
    await pfClient.init();
    const res = await pfClient.search(query);
    const items = await Promise.all(res.results.map((r) => r.data()));
    await pfClient.destroy?.();
    return { items, base };
  } finally {
    globalThis.fetch = origFetch;
    globalThis.location = prevLocation;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    await new Promise((resolve) => server.close(resolve));
  }
}

export async function serveStaticDirectory(rootDir) {
  const absRoot = path.resolve(rootDir);
  const server = http.createServer((req, res) => {
    let rawPath;
    try {
      rawPath = decodeURIComponent((req.url || '/').split('?')[0]);
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    const segments = rawPath.split('/').filter(Boolean);
    if (segments.some((seg) => seg === '..' || seg.includes('\\'))) {
      res.writeHead(403);
      res.end();
      return;
    }

    const candidate = path.resolve(absRoot, ...segments);
    if (candidate !== absRoot && !candidate.startsWith(`${absRoot}${path.sep}`)) {
      res.writeHead(403);
      res.end();
      return;
    }

    let filePath = null;
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      filePath = candidate;
    } else {
      const indexCandidate = path.join(candidate, 'index.html');
      if (existsSync(indexCandidate) && statSync(indexCandidate).isFile()) {
        filePath = indexCandidate;
      }
    }

    if (!filePath) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = STATIC_MIME_BY_EXT[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(readFileSync(filePath));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    origin: `http://127.0.0.1:${port}`,
    port,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

export function assertHtmlAssetLink(ast, distDir, pageDir, { tag, attr, filenamePattern }) {
  const absDist = path.resolve(distDir);
  const matches = findElements(ast, (node) => {
    if (node.tagName !== tag) return false;
    if (tag === 'link') {
      const relTokens = (getAttr(node, 'rel') || '').toLowerCase().trim().split(/\s+/);
      if (!relTokens.includes('stylesheet')) return false;
    }
    const rawVal = getAttr(node, attr) || '';
    const baseName = path.posix.basename(rawVal.split('?')[0]);
    return filenamePattern.test(baseName);
  });
  assert.ok(
    matches.length >= 1,
    `Expected <${tag} ${attr}> matching ${filenamePattern} in HTML output`,
  );
  const attrVal = getAttr(matches[0], attr) || '';
  assert.ok(attrVal, `Expected non-empty ${attr} attribute on <${tag}>`);
  const absPath = path.resolve(pageDir, attrVal.split('?')[0]);
  assert.ok(
    absPath.startsWith(`${absDist}${path.sep}`),
    `Expected asset "${attrVal}" to resolve inside ${absDist}, got ${absPath}`,
  );
  assert.equal(existsSync(absPath), true, `Expected asset "${attrVal}" to exist at ${absPath}`);
  return { attrVal, absPath, node: matches[0] };
}

export function assertPopulatedGutendocsSlots(ast, slots, { expectHref, expectTocAnchor } = {}) {
  for (const slot of slots) {
    const node = findElements(ast, (n) => getAttr(n, 'data-gutendocs') === slot)[0];
    assert.ok(node, `Expected slot container data-gutendocs="${slot}"`);
    if (slot === 'sidebar') {
      const links = findElements(node, (n) => n.tagName === 'a' && Boolean(getAttr(n, 'href')));
      assert.ok(links.length >= 1, 'Expected sidebar slot to contain at least one navigation link');
      if (expectHref) {
        assert.ok(
          links.some((a) => getAttr(a, 'href') === expectHref),
          `Expected sidebar slot to include link href="${expectHref}", got: ${links.map((a) => getAttr(a, 'href')).join(', ')}`,
        );
      }
    } else if (slot === 'toc') {
      const anchors = findElements(node, (n) => n.tagName === 'a' && (getAttr(n, 'href') || '').startsWith('#'));
      assert.ok(anchors.length >= 1, 'Expected toc slot to contain at least one #anchor link');
      if (expectTocAnchor) {
        assert.ok(
          anchors.some((a) => getAttr(a, 'href') === expectTocAnchor),
          `Expected toc slot to include "${expectTocAnchor}", got: ${anchors.map((a) => getAttr(a, 'href')).join(', ')}`,
        );
      }
    } else if (slot === 'prev-next') {
      const links = findElements(node, (n) => n.tagName === 'a' && Boolean(getAttr(n, 'href')));
      assert.ok(links.length >= 1, 'Expected prev-next slot to contain at least one link');
    } else if (slot === 'search') {
      const controls = findElements(
        node,
        (n) => n.tagName === 'button' || n.tagName === 'input',
      );
      assert.ok(controls.length >= 1, 'Expected search slot to contain a button or input trigger');
    } else {
      assert.ok(node.childNodes.length > 0, `Expected populated slot "${slot}"`);
    }
  }
}

export function assertWordPressVersionConsistency({
  sessionVersion = null,
  buildSummary,
}) {
  assert.ok(
    buildSummary && typeof buildSummary.wordpressVersion === 'string',
    'buildSummary.wordpressVersion must be a string',
  );
  const version = buildSummary.wordpressVersion;
  assert.equal(
    isValidExactWordPressVersion(version),
    true,
    `Expected exact stable WordPress version, got "${version}"`,
  );

  if (sessionVersion !== null && sessionVersion !== undefined) {
    assert.equal(
      sessionVersion,
      version,
      `Session wordpressVersion ("${sessionVersion}") must match buildSummary ("${version}")`,
    );
  }

  if (!loggedWordPressVersions.has(version)) {
    loggedWordPressVersions.add(version);
    console.log(`[gd34-wp-version] tested WordPress ${version}`);
  }

  return version;
}

export async function writeDocsFixture(
  projectDir,
  { includePosts = true, includeFeaturedImage = true } = {},
) {
  mkdirSync(path.join(projectDir, 'docs', 'pages'), { recursive: true });
  const homeFeaturedLine = includeFeaturedImage ? 'featuredImage: ./hero.png\n' : '';
  writeFileSync(
    path.join(projectDir, 'docs', 'pages', 'index.md'),
    `---\ntitle: Home\norder: 1\n${homeFeaturedLine}---\n\nUnique home token: gd34-home-alpha.\n\n## Overview\n\nWelcome to the compatibility site.\n\n## Setup\n\nRead the [Guide](./guide.md) or the [External Ref](https://example.org/docs-ref).\n`,
    'utf8',
  );
  writeFileSync(
    path.join(projectDir, 'docs', 'pages', 'guide.md'),
    `---\ntitle: Guide\norder: 10\nparent: null\n---\n\nUnique guide token: gd34-guide-beta.\n\n## Installation\n\nInstall the package.\n\n## Setup\n\nFirst setup section.\n\n## Setup\n\nDuplicate setup section. Return [Home](./index.md).\n`,
    'utf8',
  );

  if (includePosts) {
    mkdirSync(path.join(projectDir, 'docs', 'posts'), { recursive: true });
    const postFeaturedLine = includeFeaturedImage ? 'featuredImage: ../pages/hero.png\n' : '';
    writeFileSync(
      path.join(projectDir, 'docs', 'posts', 'release.md'),
      `---\ntitle: Release Notes\n${postFeaturedLine}---\n\nUnique post token: gd34-post-gamma.\n\n## Highlights\n\nSee the [Guide](../pages/guide.md).\n`,
      'utf8',
    );
  }

  if (includeFeaturedImage) {
    await createRasterPng(path.join(projectDir, 'docs', 'pages', 'hero.png'));
  }
}

export function writeStandardBlockTheme(
  projectDir,
  slug,
  { withSlots = false, withFunctions = true } = {},
) {
  const themeDir = path.join(projectDir, 'themes', slug);
  mkdirSync(path.join(themeDir, 'assets'), { recursive: true });
  mkdirSync(path.join(themeDir, 'parts'), { recursive: true });
  mkdirSync(path.join(themeDir, 'templates'), { recursive: true });

  writeFileSync(
    path.join(themeDir, 'style.css'),
    `/*\nTheme Name: Standard Block Theme\nText Domain: ${slug}\nVersion: 1.0.0\nRequires at least: 6.6\n*/\n`,
    'utf8',
  );
  writeFileSync(
    path.join(themeDir, 'assets', 'test-font.woff2'),
    Buffer.from('wOF2test-font-bytes'),
  );
  writeFileSync(
    path.join(themeDir, 'assets', 'block-theme.css'),
    '.std-block-marker { color: #111; }\n',
    'utf8',
  );
  writeFileSync(
    path.join(themeDir, 'assets', 'block-editor.css'),
    '.std-block-editor { outline: 1px solid #333; }\n',
    'utf8',
  );

  writeFileSync(
    path.join(themeDir, 'theme.json'),
    JSON.stringify(
      {
        $schema: 'https://schemas.wp.org/wp/6.6/theme.json',
        version: 3,
        settings: {
          typography: {
            fontFamilies: [
              {
                name: 'GD34 Sans',
                slug: 'gd34-sans',
                fontFamily: '"GD34 Sans", sans-serif',
                fontFace: [
                  {
                    fontFamily: 'GD34 Sans',
                    fontStyle: 'normal',
                    fontWeight: '400',
                    src: ['file:./assets/test-font.woff2'],
                  },
                ],
              },
            ],
          },
        },
        templateParts: [
          { name: 'header', title: 'Header', area: 'header' },
          { name: 'footer', title: 'Footer', area: 'footer' },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );

  if (withFunctions) {
    writeFileSync(
      path.join(themeDir, 'functions.php'),
      `<?php
defined( 'ABSPATH' ) || exit;
add_action( 'wp_enqueue_scripts', function () {
	wp_enqueue_style( 'std-block-style', get_theme_file_uri( 'assets/block-theme.css' ), array(), '1.0.0' );
} );
add_action( 'enqueue_block_editor_assets', function () {
	wp_enqueue_style( 'std-block-editor-style', get_theme_file_uri( 'assets/block-editor.css' ), array(), '1.0.0' );
} );
`,
      'utf8',
    );
  } else {
    rmSync(path.join(themeDir, 'functions.php'), { force: true });
  }

  const headerHtml = withSlots
    ? `<!-- wp:html -->
<div class="std-header-chrome" data-pagefind-ignore>
  <span>HeaderChromeUniqueToken</span>
  <button type="button" data-gutendocs-toggle="sidebar" aria-controls="gd-sidebar">Menu</button>
  <div data-gutendocs="search"></div>
</div>
<!-- /wp:html -->
`
    : `<!-- wp:paragraph -->
<p class="std-header-chrome">HeaderChromeUniqueToken</p>
<!-- /wp:paragraph -->
`;

  const footerHtml = withSlots
    ? `<!-- wp:html -->
<div class="std-footer-chrome" data-pagefind-ignore>FooterChromeUniqueToken</div>
<!-- /wp:html -->
`
    : `<!-- wp:paragraph -->
<p class="std-footer-chrome">FooterChromeUniqueToken</p>
<!-- /wp:paragraph -->
`;

  writeFileSync(path.join(themeDir, 'parts', 'header.html'), headerHtml, 'utf8');
  writeFileSync(path.join(themeDir, 'parts', 'footer.html'), footerHtml, 'utf8');

  const buildTemplate = (templateKey) =>
    withSlots
      ? `<!-- wp:template-part {"slug":"header","tagName":"header"} /-->
<!-- wp:html -->
<aside id="gd-sidebar" data-pagefind-ignore><nav data-gutendocs="sidebar"></nav></aside>
<!-- /wp:html -->
<!-- wp:group {"tagName":"main","layout":{"type":"constrained"}} -->
<main class="wp-block-group std-template-${templateKey}">
<!-- wp:html -->
<div class="std-article-body" data-pagefind-body>
<!-- /wp:html -->
<!-- wp:post-featured-image /-->
<!-- wp:post-title {"level":1} /-->
<!-- wp:post-content /-->
<!-- wp:html -->
</div>
<nav data-gutendocs="prev-next"></nav>
<!-- /wp:html -->
</main>
<!-- /wp:group -->
<!-- wp:html -->
<aside class="std-toc" data-pagefind-ignore><nav data-gutendocs="toc"></nav></aside>
<!-- /wp:html -->
<!-- wp:template-part {"slug":"footer","tagName":"footer"} /-->
`
      : `<!-- wp:template-part {"slug":"header","tagName":"header"} /-->
<!-- wp:group {"tagName":"main","layout":{"type":"constrained"}} -->
<main class="wp-block-group std-template-${templateKey}">
<!-- wp:post-featured-image /-->
<!-- wp:post-title {"level":1} /-->
<!-- wp:post-content /-->
</main>
<!-- /wp:group -->
<!-- wp:template-part {"slug":"footer","tagName":"footer"} /-->
`;

  writeFileSync(path.join(themeDir, 'templates', 'index.html'), buildTemplate('index'), 'utf8');
  writeFileSync(path.join(themeDir, 'templates', 'page.html'), buildTemplate('page'), 'utf8');
  writeFileSync(path.join(themeDir, 'templates', 'single.html'), buildTemplate('single'), 'utf8');

  return themeDir;
}

export function writeClassicPhpTheme(projectDir, slug, options = {}) {
  const {
    withSlots = false,
    semanticWrapper = true,
    includeTitleTagSupport = true,
    includeProfileLink = true,
    includePingbackLink = true,
    includeSearchForm = false,
    includeCommentForm = false,
    includeExternalFormAction = false,
    includeFormactionButton = false,
    includeLocalRestRoute = false,
  } = options;

  const themeDir = path.join(projectDir, 'themes', slug);
  mkdirSync(path.join(themeDir, 'assets'), { recursive: true });

  writeFileSync(
    path.join(themeDir, 'style.css'),
    `/*\nTheme Name: Classic PHP Theme\nText Domain: ${slug}\nVersion: 1.0.0\n*/\n`,
    'utf8',
  );
  writeFileSync(
    path.join(themeDir, 'assets', 'badge.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>',
    'utf8',
  );
  writeFileSync(
    path.join(themeDir, 'assets', 'classic.css'),
    '.classic-badge { background-image: url("./badge.svg"); }\n',
    'utf8',
  );
  writeFileSync(
    path.join(themeDir, 'assets', 'classic.js'),
    'window.__gd34ClassicThemeLoaded = true;\n',
    'utf8',
  );
  writeFileSync(
    path.join(themeDir, 'assets', 'classic-editor.css'),
    '.classic-editor-marker { border-left: 2px solid #222; }\n',
    'utf8',
  );

  const fnSuffix = slug.replace(/[^a-zA-Z0-9_]/g, '_');
  const modeFn = `gd34_classic_mode_${fnSuffix}`;
  const boolPhp = (val) => (val ? 'true' : 'false');

  writeFileSync(
    path.join(themeDir, 'functions.php'),
    `<?php
defined( 'ABSPATH' ) || exit;
if ( ! function_exists( '${modeFn}' ) ) {
	function ${modeFn}(): array {
		$defaults = array(
			'withSlots'                 => ${boolPhp(withSlots)},
			'semanticWrapper'           => ${boolPhp(semanticWrapper)},
			'includeTitleTagSupport'    => ${boolPhp(includeTitleTagSupport)},
			'includeProfileLink'        => ${boolPhp(includeProfileLink)},
			'includePingbackLink'       => ${boolPhp(includePingbackLink)},
			'includeSearchForm'         => ${boolPhp(includeSearchForm)},
			'includeCommentForm'        => ${boolPhp(includeCommentForm)},
			'includeExternalFormAction' => ${boolPhp(includeExternalFormAction)},
			'includeFormactionButton'   => ${boolPhp(includeFormactionButton)},
			'includeLocalRestRoute'     => ${boolPhp(includeLocalRestRoute)},
		);
		$path = __DIR__ . '/gd-test-mode.json';
		clearstatcache( true, $path );
		if ( ! is_file( $path ) ) {
			return $defaults;
		}
		$raw = file_get_contents( $path );
		if ( ! is_string( $raw ) ) {
			return $defaults;
		}
		$decoded = json_decode( $raw, true );
		return is_array( $decoded ) ? array_merge( $defaults, $decoded ) : $defaults;
	}
}
add_action( 'after_setup_theme', function () {
	register_nav_menus( array( 'primary' => 'Primary Menu' ) );
	$gd_mode = ${modeFn}();
	if ( ! empty( $gd_mode['includeTitleTagSupport'] ) ) {
		add_theme_support( 'title-tag' );
	}
} );
add_action( 'wp_enqueue_scripts', function () {
	wp_enqueue_style( 'classic-style', get_template_directory_uri() . '/assets/classic.css', array(), '1.0.0' );
	wp_enqueue_script( 'classic-script', get_template_directory_uri() . '/assets/classic.js', array(), '1.0.0', true );
} );
add_action( 'enqueue_block_editor_assets', function () {
	wp_enqueue_style( 'classic-editor-style', get_template_directory_uri() . '/assets/classic-editor.css', array(), '1.0.0' );
} );
`,
    'utf8',
  );

  writeFileSync(
    path.join(themeDir, 'header.php'),
    `<?php $gd_mode = ${modeFn}(); ?>
<!doctype html>
<html <?php language_attributes(); ?>>
<head>
<meta charset="utf-8">
<?php if ( empty( $gd_mode['includeTitleTagSupport'] ) ) : ?>
<title>Hardcoded Classic Theme Title</title>
<?php endif; ?>
<?php if ( ! empty( $gd_mode['includeProfileLink'] ) ) : ?>
<link rel="profile" href="https://gmpg.org/xfn/11">
<?php endif; ?>
<?php if ( ! empty( $gd_mode['includePingbackLink'] ) ) : ?>
<link rel="pingback" href="<?php bloginfo( 'pingback_url' ); ?>">
<?php endif; ?>
<?php wp_head(); ?>
</head>
<body <?php body_class(); ?>>
<header class="classic-header"<?php echo ! empty( $gd_mode['withSlots'] ) ? ' data-pagefind-ignore' : ''; ?>>
  <a class="classic-site-link" href="<?php echo esc_url( home_url( '/' ) ); ?>"><?php bloginfo( 'name' ); ?></a>
  <p class="classic-chrome-text">ZebraNavSentinelOne</p>
  <nav class="classic-pages-nav"><ul><?php wp_list_pages( array( 'title_li' => '' ) ); ?></ul></nav>
  <?php wp_nav_menu( array( 'theme_location' => 'primary', 'fallback_cb' => 'wp_page_menu' ) ); ?><?php if ( ! empty( $gd_mode['withSlots'] ) ) : ?>

  <button type="button" data-gutendocs-toggle="sidebar" aria-controls="gd-sidebar">Menu</button>
  <div data-gutendocs="search"></div><?php endif; ?>

</header>
`,
    'utf8',
  );

  writeFileSync(
    path.join(themeDir, 'footer.php'),
    `<?php $gd_mode = ${modeFn}(); ?>
<?php if ( ! empty( $gd_mode['withSlots'] ) ) : ?>
<nav data-gutendocs="prev-next"></nav>
<?php endif; ?>
<footer class="classic-footer"<?php echo ! empty( $gd_mode['withSlots'] ) ? ' data-pagefind-ignore' : ''; ?>><p>QuartzFootSentinelOne</p><a class="gd34-external-form-link" href="https://forms.example.invalid/contact">Contact Form</a></footer>
<?php wp_footer(); ?>
</body>
</html>
`,
    'utf8',
  );

  const writeTemplate = (filename, templateName) => {
    writeFileSync(
      path.join(themeDir, filename),
      `<?php
$gd_mode = ${modeFn}();
get_header();
if ( ! empty( $gd_mode['withSlots'] ) ) {
	echo '<aside id="gd-sidebar" data-pagefind-ignore><nav data-gutendocs="sidebar"></nav></aside>' . "\\n";
}
$gd_render_negative = static function ( array $m ): void {
	if ( ! empty( $m['includeSearchForm'] ) ) {
		get_search_form();
	}
	if ( ! empty( $m['includeCommentForm'] ) ) {
		comment_form();
	}
	if ( ! empty( $m['includeExternalFormAction'] ) ) {
		echo '<form method="post" action="https://forms.example.invalid/submit"><button type="submit">Send</button></form>' . "\\n";
	}
	if ( ! empty( $m['includeFormactionButton'] ) ) {
		echo '<form><button type="submit" formaction="/wp-admin/admin-ajax.php">Run</button></form>' . "\\n";
	}
	if ( ! empty( $m['includeLocalRestRoute'] ) ) {
		echo '<a href="/?rest_route=/wp/v2/posts">Local REST Route</a>' . "\\n";
	}
};
if ( ! empty( $gd_mode['semanticWrapper'] ) ) :
?>
<main>
<article class="classic-article" data-classic-template="${templateName}"<?php echo ! empty( $gd_mode['withSlots'] ) ? ' data-pagefind-body' : ''; ?>>
<?php while ( have_posts() ) : the_post(); ?>
  <?php the_title( '<h1>', '</h1>' ); ?>
  <?php if ( has_post_thumbnail() ) { the_post_thumbnail( 'full' ); } ?>
  <div class="entry-content"><?php the_content(); ?></div>
  <?php $gd_render_negative( $gd_mode ); ?>
<?php endwhile; ?>
</article>
</main>
<?php else : ?>
<div class="classic-shell" data-classic-template="${templateName}">
<div class="classic-copy">
<?php while ( have_posts() ) : the_post(); ?>
  <?php the_title( '<h1>', '</h1>' ); ?>
  <?php if ( has_post_thumbnail() ) { the_post_thumbnail( 'full' ); } ?>
  <?php the_content(); ?>
  <?php $gd_render_negative( $gd_mode ); ?>
<?php endwhile; ?>
</div>
</div>
<?php
endif;
if ( ! empty( $gd_mode['withSlots'] ) ) {
	echo '<aside class="classic-toc" data-pagefind-ignore><nav data-gutendocs="toc"></nav></aside>' . "\\n";
}
get_footer();
?>
`,
      'utf8',
    );
  };

  writeTemplate('index.php', 'index');
  writeTemplate('page.php', 'page');
  writeTemplate('single.php', 'single');

  return themeDir;
}

export function writeHybridTheme(projectDir, slug, { withSlots = false } = {}) {
  const themeDir = path.join(projectDir, 'themes', slug);
  mkdirSync(path.join(themeDir, 'assets'), { recursive: true });
  mkdirSync(path.join(themeDir, 'parts'), { recursive: true });

  writeFileSync(
    path.join(themeDir, 'style.css'),
    `/*\nTheme Name: Hybrid Theme\nText Domain: ${slug}\nVersion: 1.0.0\n*/\n`,
    'utf8',
  );
  writeFileSync(
    path.join(themeDir, 'theme.json'),
    JSON.stringify(
      {
        $schema: 'https://schemas.wp.org/wp/6.6/theme.json',
        version: 3,
        settings: {
          color: {
            palette: [{ name: 'Ink', slug: 'ink', color: '#111111' }],
          },
        },
        templateParts: [
          { name: 'header', title: 'Header', area: 'header' },
          { name: 'footer', title: 'Footer', area: 'footer' },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );
  writeFileSync(
    path.join(themeDir, 'assets', 'hybrid.css'),
    '.hybrid-marker { color: #222; }\n',
    'utf8',
  );
  writeFileSync(
    path.join(themeDir, 'assets', 'hybrid-editor.css'),
    '.hybrid-editor-marker { color: #222; }\n',
    'utf8',
  );
  writeFileSync(
    path.join(themeDir, 'functions.php'),
    `<?php
defined( 'ABSPATH' ) || exit;
add_action( 'after_setup_theme', function () {
	add_theme_support( 'title-tag' );
	add_theme_support( 'block-template-parts' );
} );
add_action( 'wp_enqueue_scripts', function () {
	wp_enqueue_style( 'hybrid-style', get_theme_file_uri( 'assets/hybrid.css' ), array(), '1.0.0' );
} );
add_action( 'enqueue_block_editor_assets', function () {
	wp_enqueue_style( 'hybrid-editor-style', get_theme_file_uri( 'assets/hybrid-editor.css' ), array(), '1.0.0' );
} );
`,
    'utf8',
  );

  const headerPart = withSlots
    ? `<!-- wp:paragraph -->
<p class="hybrid-header-text">ZebraNavSentinelTwo</p>
<!-- /wp:paragraph -->
<!-- wp:html -->
<button type="button" data-gutendocs-toggle="sidebar" aria-controls="gd-sidebar">Menu</button>
<div data-gutendocs="search"></div>
<!-- /wp:html -->
`
    : `<!-- wp:paragraph -->
<p class="hybrid-header-text">ZebraNavSentinelTwo</p>
<!-- /wp:paragraph -->
`;
  const footerPart = `<!-- wp:paragraph -->
<p class="hybrid-footer-text">QuartzFootSentinelTwo</p>
<!-- /wp:paragraph -->
`;
  writeFileSync(path.join(themeDir, 'parts', 'header.html'), headerPart, 'utf8');
  writeFileSync(path.join(themeDir, 'parts', 'footer.html'), footerPart, 'utf8');

  const ignoreAttr = withSlots ? ' data-pagefind-ignore' : '';
  const bodyPf = withSlots ? ' data-pagefind-body' : '';
  const sidebarSlot = withSlots
    ? '<aside id="gd-sidebar" data-pagefind-ignore><nav data-gutendocs="sidebar"></nav></aside>\n'
    : '';
  const tocSlot = withSlots
    ? '<aside class="hybrid-toc" data-pagefind-ignore><nav data-gutendocs="toc"></nav></aside>\n'
    : '';
  const prevNextSlot = withSlots ? '<nav data-gutendocs="prev-next"></nav>\n' : '';

  const writeHybridTpl = (filename, templateName) => {
    writeFileSync(
      path.join(themeDir, filename),
      `<!doctype html>
<html <?php language_attributes(); ?>>
<head>
<meta charset="utf-8">
<?php wp_head(); ?>
</head>
<body <?php body_class(); ?>>
<header class="hybrid-header"${ignoreAttr}><?php block_template_part( 'header' ); ?></header>
${sidebarSlot}<main>
<article class="hybrid-article" data-hybrid-template="${templateName}"${bodyPf}>
<?php while ( have_posts() ) : the_post(); ?>
  <?php the_title( '<h1>', '</h1>' ); ?>
  <?php if ( has_post_thumbnail() ) { the_post_thumbnail( 'full' ); } ?>
  <div class="entry-content"><?php the_content(); ?></div>
<?php endwhile; ?>
</article>
</main>
${tocSlot}${prevNextSlot}<footer class="hybrid-footer"${ignoreAttr}><?php block_template_part( 'footer' ); ?></footer>
<?php wp_footer(); ?>
</body>
</html>
`,
      'utf8',
    );
  };

  writeHybridTpl('index.php', 'index');
  writeHybridTpl('page.php', 'page');
  writeHybridTpl('single.php', 'single');

  return themeDir;
}

export function writeChildTheme(
  projectDir,
  slug,
  { parentSlug, withSlots = false, isBlockChild = false } = {},
) {
  const themeDir = path.join(projectDir, 'themes', slug);
  mkdirSync(path.join(themeDir, 'assets'), { recursive: true });

  writeFileSync(
    path.join(themeDir, 'style.css'),
    `/*\nTheme Name: Child Theme (${slug})\nTemplate: ${parentSlug}\nText Domain: ${slug}\nVersion: 1.0.0\n*/\n`,
    'utf8',
  );
  writeFileSync(
    path.join(themeDir, 'assets', 'child.css'),
    '.gd34-child-style { letter-spacing: 0.01em; }\n',
    'utf8',
  );
  writeFileSync(
    path.join(themeDir, 'functions.php'),
    `<?php
defined( 'ABSPATH' ) || exit;
add_action( 'wp_enqueue_scripts', function () {
	wp_enqueue_style( 'gd34-child-style', get_stylesheet_directory_uri() . '/assets/child.css', array(), '1.0.0' );
} );
add_action( 'enqueue_block_editor_assets', function () {
	wp_enqueue_style( 'gd34-child-editor-style', get_stylesheet_directory_uri() . '/assets/child.css', array(), '1.0.0' );
} );
`,
    'utf8',
  );

  if (isBlockChild) {
    mkdirSync(path.join(themeDir, 'templates'), { recursive: true });
    const blockTpl = (name) =>
      withSlots
        ? `<!-- wp:html -->
<header class="gd34-child-header" data-pagefind-ignore>
  <button type="button" data-gutendocs-toggle="sidebar" aria-controls="gd-sidebar">Menu</button>
  <div data-gutendocs="search"></div>
</header>
<aside id="gd-sidebar" data-pagefind-ignore><nav data-gutendocs="sidebar"></nav></aside>
<!-- /wp:html -->
<!-- wp:group {"tagName":"main","layout":{"type":"constrained"}} -->
<main class="wp-block-group gd34-child-${name}">
<!-- wp:html -->
<span data-gd34-child-template="1"></span>
<div class="gd34-child-body" data-pagefind-body>
<!-- /wp:html -->
<!-- wp:post-featured-image /-->
<!-- wp:post-title {"level":1} /-->
<!-- wp:post-content /-->
<!-- wp:html -->
</div>
<nav data-gutendocs="prev-next"></nav>
<!-- /wp:html -->
</main>
<!-- /wp:group -->
<!-- wp:html -->
<aside class="gd34-child-toc" data-pagefind-ignore><nav data-gutendocs="toc"></nav></aside>
<footer class="gd34-child-footer" data-pagefind-ignore>ChildFooterChrome</footer>
<!-- /wp:html -->
`
        : `<!-- wp:group {"tagName":"main","layout":{"type":"constrained"}} -->
<main class="wp-block-group gd34-child-${name}">
<!-- wp:html -->
<span data-gd34-child-template="1"></span>
<!-- /wp:html -->
<!-- wp:post-featured-image /-->
<!-- wp:post-title {"level":1} /-->
<!-- wp:post-content /-->
</main>
<!-- /wp:group -->
`;

    writeFileSync(path.join(themeDir, 'templates', 'page.html'), blockTpl('page'), 'utf8');
    writeFileSync(path.join(themeDir, 'templates', 'single.html'), blockTpl('single'), 'utf8');
  } else {
    const searchSlot = withSlots
      ? '<div class="classic-child-search" data-pagefind-ignore><div data-gutendocs="search"></div></div>\n'
      : '';
    const sidebarSlot = withSlots
      ? '<aside id="gd-sidebar" data-pagefind-ignore><nav data-gutendocs="sidebar"></nav></aside>\n'
      : '';
    const tocSlot = withSlots
      ? '<aside class="classic-toc" data-pagefind-ignore><nav data-gutendocs="toc"></nav></aside>\n'
      : '';
    const bodyPf = withSlots ? ' data-pagefind-body' : '';

    writeFileSync(
      path.join(themeDir, 'page.php'),
      `<?php get_header(); ?>
${searchSlot}${sidebarSlot}<main>
<article class="classic-child-article" data-gd34-child-override="1"${bodyPf}>
<?php while ( have_posts() ) : the_post(); ?>
  <?php the_title( '<h1>', '</h1>' ); ?>
  <?php if ( has_post_thumbnail() ) { the_post_thumbnail( 'full' ); } ?>
  <div class="entry-content"><?php the_content(); ?></div>
<?php endwhile; ?>
</article>
</main>
${tocSlot}<?php get_footer(); ?>
`,
      'utf8',
    );
  }

  return themeDir;
}

export function writeEditorControlsPlugin(projectDir, slug = 'gd34-editor-controls') {
  const pluginDir = path.join(projectDir, 'plugins', slug);
  mkdirSync(path.join(pluginDir, 'assets'), { recursive: true });

  writeFileSync(
    path.join(pluginDir, 'assets', 'editor-controls.js'),
    'window.__gd34EditorControlsLoaded = true;\n',
    'utf8',
  );
  writeFileSync(
    path.join(pluginDir, 'assets', 'editor-controls.css'),
    '.gd34-editor-controls-only { outline: 1px dashed #666; }\n',
    'utf8',
  );
  writeFileSync(
    path.join(pluginDir, `${slug}.php`),
    `<?php
/**
 * Plugin Name: GD34 Editor Controls
 * Version: 1.0.0
 */
defined( 'ABSPATH' ) || exit;
add_action( 'enqueue_block_editor_assets', function () {
	wp_enqueue_script( 'gd34-editor-controls-js', plugin_dir_url( __FILE__ ) . 'assets/editor-controls.js', array(), '1.0.0', true );
	wp_enqueue_style( 'gd34-editor-controls-css', plugin_dir_url( __FILE__ ) . 'assets/editor-controls.css', array(), '1.0.0' );
} );
add_action( 'admin_menu', function () {
	add_menu_page(
		'GD34 Controls',
		'GD34 Controls',
		'manage_options',
		'gd34-controls-top',
		function () { echo '<div class="wrap"><h1>GD34 Controls Page</h1></div>'; },
		'dashicons-admin-tools',
		81
	);
	add_options_page(
		'GD34 Nested Settings',
		'GD34 Nested Settings',
		'manage_options',
		'gd34-controls-nested',
		function () { echo '<div class="wrap"><h1>GD34 Nested Settings Page</h1></div>'; }
	);
} );
`,
    'utf8',
  );

  return pluginDir;
}

export function writeDepBasePlugin(projectDir, slug = 'gd34-dep-base') {
  const pluginDir = path.join(projectDir, 'plugins', slug);
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    path.join(pluginDir, `${slug}.php`),
    `<?php
/**
 * Plugin Name: GD34 Dependency Base
 * Version: 1.0.0
 */
defined( 'ABSPATH' ) || exit;
if ( ! defined( 'GD34_DEP_BASE_READY' ) ) {
	define( 'GD34_DEP_BASE_READY', true );
}
register_activation_hook( __FILE__, function () {
	$order = get_option( 'gd34_activation_order', array() );
	if ( ! is_array( $order ) ) {
		$order = array();
	}
	$order[] = '${slug}';
	update_option( 'gd34_activation_order', $order );
} );
`,
    'utf8',
  );
  return pluginDir;
}

export function writeBuildRenderPlugin(
  projectDir,
  slug = 'gd34-build-render',
  { requiresPlugins = [] } = {},
) {
  const pluginDir = path.join(projectDir, 'plugins', slug);
  const blockDir = path.join(pluginDir, 'blocks', 'dynamic-tpl');
  mkdirSync(path.join(pluginDir, 'assets'), { recursive: true });
  mkdirSync(blockDir, { recursive: true });

  writeFileSync(
    path.join(pluginDir, 'assets', 'dot.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><circle cx="4" cy="4" r="3"/></svg>',
    'utf8',
  );
  writeFileSync(
    path.join(pluginDir, 'assets', 'plugin-front.css'),
    '.gd34-shortcode-box { background-image: url("./dot.svg"); }\n',
    'utf8',
  );
  writeFileSync(
    path.join(pluginDir, 'assets', 'plugin-front.js'),
    'window.__gd34PluginFront = true;\n',
    'utf8',
  );

  writeFileSync(
    path.join(blockDir, 'block.json'),
    JSON.stringify(
      {
        apiVersion: 3,
        name: 'gd34/dynamic-tpl',
        title: 'GD34 Dynamic Template',
        category: 'widgets',
        attributes: {
          label: { type: 'string', default: '' },
        },
        render: 'file:./render.php',
      },
      null,
      2,
    ),
    'utf8',
  );
  writeFileSync(
    path.join(blockDir, 'render.php'),
    `<?php
defined( 'ABSPATH' ) || exit;
$label = isset( $attributes['label'] ) ? (string) $attributes['label'] : '';
echo '<section class="gd34-dynamic-tpl"><p>Render template token: gd34-tpl-search-hit. ' . esc_html( $label ) . '</p></section>';
`,
    'utf8',
  );

  const reqHeader =
    requiresPlugins.length > 0 ? ` * Requires Plugins: ${requiresPlugins.join(', ')}\n` : '';
  const depCheck = requiresPlugins.includes('gd34-dep-base')
    ? `\tif ( ! defined( 'GD34_DEP_BASE_READY' ) ) {\n\t\tthrow new RuntimeException( 'Dependency gd34-dep-base not loaded before ${slug}' );\n\t}\n`
    : '';

  writeFileSync(
    path.join(pluginDir, `${slug}.php`),
    `<?php
/**
 * Plugin Name: GD34 Build Render
${reqHeader} * Version: 1.0.0
 */
defined( 'ABSPATH' ) || exit;

register_activation_hook( __FILE__, function () {
${depCheck}	$order = get_option( 'gd34_activation_order', array() );
	if ( ! is_array( $order ) ) {
		$order = array();
	}
	$order[] = '${slug}';
	update_option( 'gd34_activation_order', $order );
} );

add_shortcode( 'gd34_callout', function () {
	return '<div class="gd34-shortcode-box"><h3>Shortcode Heading</h3><p>Shortcode token: gd34-shortcode-search-hit.</p></div>';
} );

add_action( 'init', function () {
	register_block_type( 'gd34/dynamic-cb', array(
		'render_callback' => function ( $attributes ) {
			$label = isset( $attributes['label'] ) ? (string) $attributes['label'] : '';
			return '<section class="gd34-dynamic-cb"><h3>Dynamic Callback Heading</h3><p>Callback token: gd34-cb-search-hit. ' . esc_html( $label ) . '</p></section>';
		},
	) );
	register_block_type( __DIR__ . '/blocks/dynamic-tpl' );
} );

add_filter( 'the_content', function ( $content ) {
	$order = get_option( 'gd34_activation_order', array() );
	$joined = is_array( $order ) ? implode( ',', $order ) : '';
	return $content . '<p class="gd34-content-filter">Filtered by GD34 plugin. Activation order: ' . esc_html( $joined ) . '</p>';
} );

add_filter( 'render_block', function ( $block_content, $block ) {
	if ( ( $block['blockName'] ?? '' ) === 'core/paragraph' && is_string( $block_content ) ) {
		return preg_replace( '/<p\\b/', '<p data-gd34-render-block="1"', $block_content, 1 );
	}
	return $block_content;
}, 10, 2 );

add_action( 'wp_enqueue_scripts', function () {
	wp_enqueue_style( 'gd34-plugin-front-css', plugin_dir_url( __FILE__ ) . 'assets/plugin-front.css', array(), '1.0.0' );
	wp_enqueue_script( 'gd34-plugin-front-js', plugin_dir_url( __FILE__ ) . 'assets/plugin-front.js', array(), '1.0.0', true );
} );
`,
    'utf8',
  );

  return pluginDir;
}

export function writeLiveBackendPlugin(projectDir, slug = 'gd34-live-backend', { mode }) {
  const pluginDir = path.join(projectDir, 'plugins', slug);
  mkdirSync(pluginDir, { recursive: true });

  const contentSnippets = {
    'admin-ajax-form':
      '<form method="post" action="/wp-admin/admin-ajax.php"><button type="submit">Go</button></form>',
    'wp-json-link': '<a href="/wp-json/wp/v2/pages">WP JSON</a>',
    'wp-login-link': '<a href="/wp-login.php">Sign in</a>',
    'xmlrpc-link': '<a href="/xmlrpc.php">XML-RPC</a>',
    'comments-post-form':
      '<form method="post" action="/wp-comments-post.php"><button type="submit">Comment</button></form>',
    'rest-route-link': '<a href="/?rest_route=/wp/v2/pages">REST Route</a>',
  };

  const phpSingleQuoted = (val) => `'${String(val).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  const readModePhp = `
$gd34_read_mode = static function (): string {
	$path = __DIR__ . '/gd-test-mode.json';
	clearstatcache( true, $path );
	if ( ! is_file( $path ) ) {
		return ${phpSingleQuoted(mode)};
	}
	$raw = file_get_contents( $path );
	if ( ! is_string( $raw ) ) {
		return ${phpSingleQuoted(mode)};
	}
	$decoded = json_decode( $raw, true );
	if ( is_array( $decoded ) && isset( $decoded['mode'] ) && is_string( $decoded['mode'] ) ) {
		return $decoded['mode'];
	}
	return ${phpSingleQuoted(mode)};
};`;

  if (mode === 'client-js-fetch') {
    mkdirSync(path.join(pluginDir, 'assets'), { recursive: true });
    writeFileSync(
      path.join(pluginDir, 'assets', 'live-fetch.js'),
      `window.__gd34RunLiveRequests = async function () {
  var restRes = await fetch('/wp-json/gd34/v1/ping');
  var ajaxRes = await fetch('/wp-admin/admin-ajax.php?action=gd34_ping', { method: 'POST' });
  return { rest: restRes.status, ajax: ajaxRes.status };
};
`,
      'utf8',
    );
  } else if (!contentSnippets[mode]) {
    throw new Error(`Unknown live backend fixture mode: ${mode}`);
  }

  const snippetsPhp = Object.entries(contentSnippets)
    .map(([key, html]) => `\t${phpSingleQuoted(key)} => ${phpSingleQuoted(html)},`)
    .join('\n');

  writeFileSync(
    path.join(pluginDir, `${slug}.php`),
    `<?php
/**
 * Plugin Name: GD34 Live Backend (${mode})
 * Version: 1.0.0
 */
defined( 'ABSPATH' ) || exit;
${readModePhp}
$gd34_snippets = array(
${snippetsPhp}
);
add_action( 'rest_api_init', static function () use ( $gd34_read_mode ) {
	if ( $gd34_read_mode() !== 'client-js-fetch' ) {
		return;
	}
	register_rest_route( 'gd34/v1', '/ping', array(
		'methods'             => 'GET',
		'permission_callback' => '__return_true',
		'callback'            => function () { return array( 'ok' => true ); },
	) );
} );
add_action( 'wp_enqueue_scripts', static function () use ( $gd34_read_mode ) {
	if ( $gd34_read_mode() === 'client-js-fetch' && is_file( __DIR__ . '/assets/live-fetch.js' ) ) {
		wp_enqueue_script( 'gd34-live-fetch-js', plugin_dir_url( __FILE__ ) . 'assets/live-fetch.js', array(), '1.0.0', true );
	}
} );
add_filter( 'the_content', static function ( $content ) use ( $gd34_read_mode, $gd34_snippets ) {
	$active_mode = $gd34_read_mode();
	if ( isset( $gd34_snippets[ $active_mode ] ) ) {
		return $content . $gd34_snippets[ $active_mode ];
	}
	return $content;
} );
`,
    'utf8',
  );
  return pluginDir;
}

export function writePersistenceProbePlugin(projectDir, slug = 'gd34-persistence-probe') {
  const pluginDir = path.join(projectDir, 'plugins', slug);
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    path.join(pluginDir, `${slug}.php`),
    `<?php
/**
 * Plugin Name: GD34 Persistence Probe
 * Version: 1.0.0
 */
defined( 'ABSPATH' ) || exit;

function gd34_persist_inspect_state(): array {
	$opt = get_option( 'gd34_ephemeral_opt', null );
	$theme_mod = get_theme_mod( 'gd34_customizer_mod', null );
	$templates = get_posts( array(
		'post_type'      => 'wp_template',
		'name'           => 'gd34-ephemeral-tpl',
		'post_status'    => 'any',
		'posts_per_page' => -1,
		'fields'         => 'ids',
	) );
	$global_styles = get_posts( array(
		'post_type'      => 'wp_global_styles',
		'name'           => 'gd34-ephemeral-styles',
		'post_status'    => 'any',
		'posts_per_page' => -1,
		'fields'         => 'ids',
	) );
	$nav_menu = wp_get_nav_menu_object( 'GD34 Ephemeral Menu' );
	$widgets = get_option( 'widget_text', array() );
	$widget_title = ( is_array( $widgets ) && isset( $widgets[2]['title'] ) ) ? (string) $widgets[2]['title'] : null;

	return array(
		'option'            => $opt,
		'themeMod'          => $theme_mod,
		'templateCount'     => count( $templates ),
		'globalStylesCount' => count( $global_styles ),
		'navMenuExists'     => false !== $nav_menu,
		'widgetTitle'       => $widget_title,
	);
}

add_action( 'rest_api_init', function () {
	register_rest_route( 'gd34-persist/v1', '/mutate', array(
		'methods'             => 'POST',
		'permission_callback' => function () { return current_user_can( 'manage_options' ); },
		'callback'            => function () {
			update_option( 'gd34_ephemeral_opt', 'written-in-session-1' );
			set_theme_mod( 'gd34_customizer_mod', 'custom-accent' );
			$tpl_id = wp_insert_post( array(
				'post_type'    => 'wp_template',
				'post_name'    => 'gd34-ephemeral-tpl',
				'post_title'   => 'GD34 Ephemeral Template',
				'post_status'  => 'publish',
				'post_content' => '<!-- wp:paragraph --><p>Ephemeral</p><!-- /wp:paragraph -->',
			) );
			if ( ! is_wp_error( $tpl_id ) && $tpl_id > 0 ) {
				wp_set_object_terms( $tpl_id, get_stylesheet(), 'wp_theme' );
			}
			$styles_id = wp_insert_post( array(
				'post_type'    => 'wp_global_styles',
				'post_name'    => 'gd34-ephemeral-styles',
				'post_title'   => 'GD34 Ephemeral Styles',
				'post_status'  => 'publish',
				'post_content' => '{"version":3,"isGlobalStylesUserThemeJSON":true,"styles":{"color":{"background":"#fefefe"}}}',
			) );
			if ( ! is_wp_error( $styles_id ) && $styles_id > 0 ) {
				wp_set_object_terms( $styles_id, get_stylesheet(), 'wp_theme' );
			}
			wp_create_nav_menu( 'GD34 Ephemeral Menu' );
			update_option( 'widget_text', array( 2 => array( 'title' => 'Ephemeral Widget' ) ) );
			return gd34_persist_inspect_state();
		},
	) );

	register_rest_route( 'gd34-persist/v1', '/inspect', array(
		'methods'             => 'GET',
		'permission_callback' => function () { return current_user_can( 'manage_options' ); },
		'callback'            => function () {
			return gd34_persist_inspect_state();
		},
	) );
} );
`,
    'utf8',
  );
  return pluginDir;
}

export function writeFailingActivationPlugin(projectDir, slug, { failureKind }) {
  const pluginDir = path.join(projectDir, 'plugins', slug);
  mkdirSync(pluginDir, { recursive: true });

  if (failureKind === 'wp_error') {
    writeFileSync(
      path.join(pluginDir, `${slug}.php`),
      `<?php
/**
 * Plugin Name: GD34 WP Error Plugin (${slug})
 * Requires PHP: 99.0
 * Version: 1.0.0
 */
defined( 'ABSPATH' ) || exit;
`,
      'utf8',
    );
    return pluginDir;
  }

  if (failureKind === 'throwable') {
    writeFileSync(
      path.join(pluginDir, `${slug}.php`),
      `<?php
/**
 * Plugin Name: GD34 Throw Plugin (${slug})
 * Version: 1.0.0
 */
defined( 'ABSPATH' ) || exit;
register_activation_hook( __FILE__, function () {
	throw new RuntimeException( 'gd34-activation-throw-boom' );
} );
`,
      'utf8',
    );
    return pluginDir;
  }

  if (failureKind === 'fatal_exit') {
    writeFileSync(
      path.join(pluginDir, `${slug}.php`),
      `<?php
/**
 * Plugin Name: GD34 Fatal Exit Plugin (${slug})
 * Version: 1.0.0
 */
defined( 'ABSPATH' ) || exit;
register_activation_hook( __FILE__, function () {
	exit( 1 );
} );
`,
      'utf8',
    );
    return pluginDir;
  }

  throw new Error(`Unknown failureKind: ${failureKind}`);
}

export function extractThemesPhpSlugs(html) {
  const ast = parse5.parse(html);
  const domSlugs = [...new Set(
    findElements(
      ast,
      (n) => (getAttr(n, 'class') || '').split(/\s+/).includes('theme-name') && (getAttr(n, 'id') || '').endsWith('-name'),
    ).map((el) => getAttr(el, 'id').slice(0, -'-name'.length)),
  )].sort();
  const settingsMatch = html.match(/var\s+_wpThemeSettings\s*=\s*(\{[\s\S]*?\});/);
  assert.ok(settingsMatch, 'Expected _wpThemeSettings on themes.php');
  const parsed = JSON.parse(settingsMatch[1]);
  const jsonSlugs = [...new Set((parsed?.themes || []).map((t) => t?.id).filter(Boolean))].sort();
  assert.deepEqual(domSlugs, jsonSlugs, 'themes.php DOM cards must match _wpThemeSettings');
  return domSlugs;
}
