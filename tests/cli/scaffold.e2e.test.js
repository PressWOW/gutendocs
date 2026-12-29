import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as parse5 from 'parse5';
import { findElements, getAttr, hasAttr } from '../../src/build/html-utils.js';
import { runPreviewCommand } from '../../src/cli/commands/edit.js';
import { runCli } from '../../src/cli/index.js';

const SKIP_REASON =
  process.env.GUTENDOCS_SKIP_LIVE_PLAYGROUND === '1'
    ? 'GUTENDOCS_SKIP_LIVE_PLAYGROUND=1'
    : false;

function createBufferStream() {
  let text = '';
  return {
    write(chunk) { text += String(chunk); },
    toString() { return text; },
  };
}

function textOf(node) {
  if (node.nodeName === '#text') return node.value;
  return (node.childNodes ?? []).map(textOf).join('');
}

async function waitForFile(filePath, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(filePath) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
}

function collectDistCss(distDir, pageRel, htmlAst) {
  const pageDir = path.dirname(path.join(distDir, ...pageRel.split('/')));
  const inlineStyles = findElements(htmlAst, (n) => n.tagName === 'style').map(textOf).join('\n');
  const linkedCss = findElements(
    htmlAst,
    (n) => n.tagName === 'link' && getAttr(n, 'rel') === 'stylesheet' && hasAttr(n, 'href'),
  )
    .map((n) => getAttr(n, 'href'))
    .filter((href) => href && !/^https?:/i.test(href))
    .map((href) => {
      const target = path.resolve(pageDir, href);
      assert.equal(existsSync(target), true, `${pageRel}: linked stylesheet "${href}" missing in dist/`);
      return readFileSync(target, 'utf8');
    })
    .join('\n');
  return `${inlineStyles}\n${linkedCss}`;
}

function assertNavLinksToGuide(htmlAst, label) {
  const navLinks = findElements(htmlAst, (n) => n.tagName === 'nav').flatMap((nav) =>
    findElements(nav, (n) => n.tagName === 'a' && hasAttr(n, 'href')),
  );
  const guideLink = navLinks.find((a) => /(?:^|\/)guide\/?$/.test(getAttr(a, 'href') || ''));
  assert.ok(guideLink, `${label}: expected navigation link to Setup Guide (/guide/)`);
  assert.match(textOf(guideLink), /Setup Guide/);
}

async function verifyThemePreview(dir, theme) {
  let previewHandle = null;
  try {
    previewHandle = await runPreviewCommand({
      args: ['--no-open'],
      cwd: dir,
      stdout: createBufferStream(),
      waitForSignal: false,
    });
    assert.equal(previewHandle.session.theme, theme.slug, `preview must activate theme "${theme.slug}"`);
    const [homeRes, guideRes] = await Promise.all([
      fetch(previewHandle.links.localUrl, { redirect: 'manual' }),
      fetch(`${previewHandle.session.playgroundOrigin}/guide/`, { redirect: 'manual' }),
    ]);
    assert.equal(homeRes.status, 200, `${theme.slug}: preview / status`);
    assert.equal(guideRes.status, 200, `${theme.slug}: preview /guide/ status`);
    const [previewHtml, guideHtml] = await Promise.all([homeRes.text(), guideRes.text()]);
    assert.doesNotMatch(previewHtml, /(Fatal error|Warning:|Notice:|Deprecated:)/i, `${theme.slug}: PHP diagnostic`);
    assert.match(previewHtml, /Welcome to the multi-theme scaffold test\./);
    assert.match(previewHtml, theme.expectHtmlRe, `${theme.slug}: expected theme markup on preview`);
    assert.match(guideHtml, /scaffold-theme-guide/);

    const previewAst = parse5.parse(previewHtml);
    assertNavLinksToGuide(previewAst, `${theme.slug} preview`);

    if (theme.kind === 'classic') {
      const styleLink = findElements(
        previewAst,
        (n) =>
          n.tagName === 'link' &&
          getAttr(n, 'rel') === 'stylesheet' &&
          /brand-classic\/style\.css/.test(getAttr(n, 'href') || ''),
      )[0];
      assert.ok(styleLink, 'classic preview must link brand-classic/style.css');
      const cssUrl = new URL(getAttr(styleLink, 'href'), previewHandle.session.playgroundOrigin).toString();
      const cssRes = await fetch(cssUrl);
      assert.equal(cssRes.status, 200, `classic preview stylesheet ${cssUrl} must return 200`);
      assert.match(await cssRes.text(), /\.site-header\b/);
    } else {
      const globalStyles = findElements(
        previewAst,
        (n) => n.tagName === 'style' && getAttr(n, 'id') === 'global-styles-inline-css',
      )[0];
      assert.ok(globalStyles, 'block theme preview must emit global-styles-inline-css');
      assert.match(textOf(globalStyles), /\.site-header\b/);
    }
  } finally {
    if (previewHandle) await previewHandle.stop();
  }
}

async function verifyThemeBuild(dir, theme) {
  const buildOut = createBufferStream();
  const buildErr = createBufferStream();
  const buildCode = await runCli(['build'], { cwd: dir, stdout: buildOut, stderr: buildErr });
  assert.equal(buildCode, 0, `${theme.slug}: build failed:\n${buildOut.toString()}\n${buildErr.toString()}`);

  const distDir = path.join(dir, 'dist');
  const builtHome = readFileSync(path.join(distDir, 'index.html'), 'utf8');
  const builtGuide = readFileSync(path.join(distDir, 'guide', 'index.html'), 'utf8');
  for (const [label, html] of [
    [`${theme.slug}: dist/index.html`, builtHome],
    [`${theme.slug}: dist/guide/index.html`, builtGuide],
  ]) {
    assert.doesNotMatch(html, /127\.0\.0\.1|localhost|\/wp-admin|\/wp-json|xmlrpc\.php|wp-login\.php/, label);
    const ast = parse5.parse(html);
    assert.equal(findElements(ast, (n) => n.tagName === 'h1').length, 1, `${label}: single <h1>`);
    assert.equal(findElements(ast, (n) => n.tagName === 'main').length, 1, `${label}: single <main>`);
    assert.equal(findElements(ast, (n) => getAttr(n, 'data-gutendocs') === 'search').length, 1, `${label}: search slot`);
  }

  const homeAst = parse5.parse(builtHome);
  assertNavLinksToGuide(homeAst, `${theme.slug} dist/index.html`);
  assert.match(collectDistCss(distDir, 'index.html', homeAst), /\.site-header\b/);

  const tocSlot = findElements(homeAst, (n) => getAttr(n, 'data-gutendocs') === 'toc')[0];
  assert.ok(tocSlot, `${theme.slug}: dist/index.html must contain [data-gutendocs="toc"]`);
  const tocHrefs = findElements(tocSlot, (n) => n.tagName === 'a').map((a) => getAttr(a, 'href'));
  assert.ok(tocHrefs.includes('#overview'), `${theme.slug}: ToC must link #overview, got ${JSON.stringify(tocHrefs)}`);
  assert.ok(tocHrefs.includes('#next-steps'), `${theme.slug}: ToC must link #next-steps, got ${JSON.stringify(tocHrefs)}`);

  assert.match(builtHome, theme.expectHtmlRe);
  assert.match(builtHome, /Welcome to the multi-theme scaffold test\./);
  assert.match(builtGuide, /scaffold-theme-guide/);
  assert.equal(existsSync(path.join(distDir, 'pagefind', 'pagefind.js')), true);
}

test(
  'coexisting scaffolded classic and block themes switch cleanly via gutendocs.json on both local preview and static build',
  { skip: SKIP_REASON, timeout: 180_000 },
  async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-scaffold-themes-e2e-'));
    const dir = path.join(root, 'site');
    mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
    mkdirSync(path.join(dir, 'docs', 'posts'), { recursive: true });

    try {
      writeFileSync(
        path.join(dir, 'docs', 'pages', 'index.md'),
        [
          '---',
          'title: Home',
          '---',
          '',
          'Welcome to the multi-theme scaffold test.',
          '',
          '## Overview',
          '',
          'Read the [Setup Guide](./guide.md).',
          '',
          '## Next Steps',
          '',
          'Switch themes explicitly in `gutendocs.json`.',
          '',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        path.join(dir, 'docs', 'pages', 'guide.md'),
        '---\ntitle: Setup Guide\n---\n\nGuide body marker: scaffold-theme-guide.\n',
        'utf8',
      );

      // Scaffold both classic and block themes side by side under themes/
      for (const args of [
        ['scaffold', 'theme', 'brand-classic', '--type=classic'],
        ['scaffold', 'theme', 'brand-block', '--type=block'],
      ]) {
        assert.equal(await runCli(args, { cwd: dir, stdout: createBufferStream(), stderr: createBufferStream() }), 0);
      }

      const dbLockPath = path.join(dir, '.gutendocs', 'wordpress', 'db.lock');
      for (const theme of [
        { slug: 'brand-classic', kind: 'classic', expectHtmlRe: /class="[^"]*\bentry-content\b/ },
        { slug: 'brand-block', kind: 'block', expectHtmlRe: /class="[^"]*\bwp-site-blocks\b/ },
      ]) {
        writeFileSync(
          path.join(dir, 'gutendocs.json'),
          JSON.stringify({ version: 1, siteTitle: 'Scaffold Theme Site', theme: theme.slug }, null, 2),
          'utf8',
        );

        // Overlap preview and ephemeral-DB build for the active theme on the same project directory.
        const previewTask = verifyThemePreview(dir, theme);
        await waitForFile(dbLockPath);
        await Promise.all([previewTask, verifyThemeBuild(dir, theme)]);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
