// SPDX-License-Identifier: CC0-1.0
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as parse5 from 'parse5';
import { BuildError, runBuild } from '../../src/build/index.js';
import {
  findElements,
  getAttr,
  getTextContent,
  hasAttr,
  hasClass,
} from '../../src/build/html-utils.js';
import { runBuildCommand } from '../../src/cli/commands/build.js';
import { runEditCommand } from '../../src/cli/commands/edit.js';
import { loadConfig } from '../../src/config/index.js';
import { checkProject } from '../../src/content/check.js';
import { startPlaygroundSession } from '../../src/playground/index.js';
import { connectSharedOrLaunchChromium, createBrowserContext } from '../helpers/cdp-browser.js';
import {
  createRasterPng,
  createReusableBuildSession,
  serveStaticDirectory,
} from '../helpers/compat-fixtures.js';
import {
  assertCleanBrowserSession,
  CHROME_BINARY,
  clickVisibleElement,
  GD29_SKIP_REASON,
} from './gd29-helpers.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BUNDLED_THEME_DIR = path.join(REPO_ROOT, 'src', 'theme');
const JOURNEY_TIMEOUT_MS = 360_000;
const NEGATIVE_TIMEOUT_MS = 180_000;

const CUSTOM_TAGLINE = 'GD-33 Portable Site Tagline';
const SEARCH_TOKEN = 'gd33SearchTargetOmega';
const PATTERN_MARKER = 'GD33_PATTERN_RENDERED_MARKER';
const UNTOUCHED_BOLD = '__UntouchedMdBold__';
const UNTOUCHED_BULLET = '+  Untouched list item';

const REQUIRED_CORE_BLOCKS = [
  // Group 1: content, legacy, media, layout, interactive
  'core/freeform',
  'core/details',
  'core/footnotes',
  'core/math',
  'core/preformatted',
  'core/verse',
  'core/pullquote',
  'core/more',
  'core/shortcode',
  'core/missing',
  'core/text-columns',
  'core/file',
  'core/audio',
  'core/video',
  'core/cover',
  'core/media-text',
  'core/gallery',
  'core/playlist',
  'core/playlist-track',
  'core/image',
  'core/icon',
  'core/buttons',
  'core/button',
  'core/spacer',
  'core/social-links',
  'core/social-link',
  'core/accordion',
  'core/accordion-item',
  'core/accordion-heading',
  'core/accordion-panel',
  'core/tabs',
  'core/tab-list',
  'core/tab-panels',
  'core/tab-panel',
  // Group 2: static search
  'core/search',
  // Group 3: boundaries
  'core/embed',
  'core/post-author',
  'core/post-author-name',
  'core/post-author-biography',
  'core/post-comments-count',
  'core/post-comments-form',
  'core/loginout',
  'core/rss',
  'core/avatar',
  'core/categories',
  'core/archives',
  'core/nextpage',
  'core/block',
  'core/navigation',
  // Group 4: site-only / FSE
  'core/site-tagline',
  'core/site-logo',
  'core/breadcrumbs',
  'core/post-featured-image',
  'core/post-time-to-read',
  'core/read-more',
  'core/latest-posts',
  'core/query',
  'core/query-total',
  'core/query-pagination',
  'core/query-pagination-next',
  'core/navigation-submenu',
  'core/navigation-overlay-close',
  'core/page-list',
  'core/page-list-item',
  'core/pattern',
];

function sha256(bufOrStr) {
  return createHash('sha256').update(bufOrStr).digest('hex');
}

function writeAtomic(filePath, data) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = path.join(
    path.dirname(filePath),
    `.gd33-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`,
  );
  try {
    writeFileSync(tmp, data, 'utf8');
    renameSync(tmp, filePath);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function createMinimalPdfBuffer() {
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R >>\nendobj\n',
    '4 0 obj\n<< /Length 44 >>\nstream\nBT /F1 12 Tf 10 50 Td (GD33 PDF) Tj ET\nendstream\nendobj\n',
  ];
  let body = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, 'ascii'));
    body += obj;
  }
  const xrefOffset = Buffer.byteLength(body, 'ascii');
  body += `xref\n0 ${objects.length + 1}\n`;
  body += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i += 1) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body, 'ascii');
}

function createMinimalWavBuffer() {
  const sampleRate = 8000;
  const numSamples = 800; // 0.1s 8-bit mono silence
  const buf = Buffer.alloc(44 + numSamples);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + numSamples, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // PCM fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate, 28); // byte rate
  buf.writeUInt16LE(1, 32); // block align
  buf.writeUInt16LE(8, 34); // bits per sample
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(numSamples, 40);
  buf.fill(128, 44);
  return buf;
}

async function createValidWebmBuffer(page) {
  const base64 = await page.evaluate(async () => {
    if (typeof MediaRecorder === 'undefined' || typeof HTMLCanvasElement === 'undefined') {
      return null;
    }
    const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp8')
      ? 'video/webm;codecs=vp8'
      : MediaRecorder.isTypeSupported('video/webm')
        ? 'video/webm'
        : null;
    if (!mime) return null;
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 48;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#0f52ba';
    ctx.fillRect(0, 0, 64, 48);
    const stream = canvas.captureStream(10);
    const recorder = new MediaRecorder(stream, { mimeType: mime });
    const chunks = [];
    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) chunks.push(ev.data);
    };
    const stopped = new Promise((resolve) => {
      recorder.onstop = resolve;
    });
    recorder.start();
    ctx.fillStyle = '#166534';
    ctx.fillRect(8, 8, 48, 32);
    await new Promise((resolve) => setTimeout(resolve, 180));
    recorder.stop();
    await stopped;
    stream.getTracks().forEach((t) => t.stop());
    const blob = new Blob(chunks, { type: 'video/webm' });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 1) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
  });
  if (base64) {
    return Buffer.from(base64, 'base64');
  }
  // Minimal EBML WebM header fallback if MediaRecorder is unavailable
  return Buffer.from(
    '1a45dfa39f4286810142f7810142f2810442f381084282847765626d4287810242858102185380670100000000000000',
    'hex',
  );
}

function assertCleanEditorSessionForMissingBlock(page, label) {
  const allowed = [];
  const filteredResponses = (page.responses || []).filter((r) => {
    if (r?.status === 403) {
      try {
        const u = new URL(r.url);
        if (
          u.pathname === '/wp-json/wp/v2/block-directory/search' &&
          u.searchParams.get('term') === 'block:gd33/unknown-fallback'
        ) {
          allowed.push({ url: r.url, status: r.status });
          return false;
        }
      } catch {
        // leave unparseable URL for strict assertion
      }
    }
    return true;
  });
  if (allowed.length > 0) {
    console.log(`[gd33-block-directory-403:${label}] ${JSON.stringify(allowed)}`);
  }
  assertCleanBrowserSession({
    pageErrors: page.pageErrors,
    consoleErrors: page.consoleErrors,
    responses: filteredResponses,
  });
}

async function openBrowserPage(cdp, { viewport = { width: 1280, height: 900 } } = {}) {
  const ctx = await createBrowserContext(cdp, { blockLoopback: false, discoverTargets: true });
  let page;
  try {
    page = await ctx.newPage();
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: 1,
      mobile: false,
    });
  } catch (err) {
    await ctx.close().catch(() => {});
    throw err;
  }

  async function waitFor(label, predicate, timeoutMs = 30_000, pollMs = 150) {
    return page.waitFor(predicate, {
      label,
      timeoutMs,
      pollMs,
      onTimeout: async () => {
        try {
          return JSON.stringify(
            await page.evaluate(() => ({
              url: window.location.href,
              pathname: window.location.pathname,
              search: window.location.search,
              title: document.title,
              activeTag: document.activeElement?.tagName || null,
              activeClass: document.activeElement?.className || null,
              notices: (window.wp?.data?.select?.('core/notices')?.getNotices?.() || []).map((n) => ({
                id: n.id,
                status: n.status,
                content: n.content,
              })),
              dirtyEntities: (window.wp?.data?.select?.('core')?.__experimentalGetDirtyEntityRecords?.() || []).map(
                (r) => ({ kind: r.kind, name: r.name, key: r.key }),
              ),
              sync: window.gutendocsEditorSync?.getState?.() || null,
            })),
          );
        } catch {
          return '{}';
        }
      },
    });
  }

  return {
    raw: page,
    pageErrors: page.pageErrors,
    consoleErrors: page.consoleErrors,
    responses: page.responses,
    evaluate: (fnOrExpr, opts) => page.evaluate(fnOrExpr, opts),
    navigate: (url) => page.goto(url),
    waitFor,
    close: () => ctx.close(),
  };
}

async function waitForClickableSelector(page, selector, { label = selector, timeoutMs = 30_000 } = {}) {
  const readReadyRect = (sel, allowScroll) => {
    const isHitInViewport = (el, rect) => {
      if (rect.width <= 0 || rect.height <= 0) return false;
      if (
        rect.left < -1 ||
        rect.top < -1 ||
        rect.right > window.innerWidth + 1 ||
        rect.bottom > window.innerHeight + 1
      ) {
        return false;
      }
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return Boolean(hit && (hit === el || el.contains(hit)));
    };
    for (const el of document.querySelectorAll(sel)) {
      if (!el || !el.isConnected || el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      const style = window.getComputedStyle(el);
      if (style.visibility === 'hidden' || style.display === 'none') continue;
      let opaque = true;
      for (let cur = el; cur && cur !== document.documentElement; cur = cur.parentElement) {
        const op = parseFloat(window.getComputedStyle(cur).opacity);
        if (!Number.isNaN(op) && op < 0.9) {
          opaque = false;
          break;
        }
      }
      if (!opaque) continue;
      let rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (!isHitInViewport(el, rect) && allowScroll) {
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        rect = el.getBoundingClientRect();
      }
      if (isHitInViewport(el, rect)) {
        return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
      }
    }
    return null;
  };
  await page.waitFor(
    `clickable ${label}`,
    `Boolean((${readReadyRect.toString()})(${JSON.stringify(selector)}, true))`,
    timeoutMs,
  );
  let prev = await page.evaluate(readReadyRect, { args: [selector, false] });
  for (let i = 0; i < 15; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 80));
    const next = await page.evaluate(readReadyRect, { args: [selector, false] });
    if (
      prev &&
      next &&
      Math.abs(prev.left - next.left) < 1 &&
      Math.abs(prev.top - next.top) < 1 &&
      Math.abs(prev.width - next.width) < 1 &&
      Math.abs(prev.height - next.height) < 1
    ) {
      return;
    }
    prev = next;
  }
  assert.fail(`Expected ${label} (${selector}) to stabilize in viewport before clicking`);
}

async function dismissModalIfPresent(page) {
  await new Promise((resolve) => setTimeout(resolve, 400));
  const hasModal = await page.evaluate(() => Boolean(document.querySelector('.components-modal__screen-overlay')));
  if (!hasModal) return;
  const closeCoords = await page.evaluate(() => {
    const btn = document.querySelector(
      '.components-modal__frame .components-modal__header button, .components-modal__frame button[aria-label*="Close"], .components-guide button[aria-label*="Close"]',
    );
    if (!btn) return null;
    const rect = btn.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  });
  if (closeCoords) {
    await page.raw.mouseClick(closeCoords.x, closeCoords.y);
  } else {
    await page.raw.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
    });
    await page.raw.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
    });
  }
  await page.waitFor('modal closed', `!document.querySelector('.components-modal__screen-overlay')`, 8_000);
}

async function sendKey(page, key, code, virtualKeyCode, text = undefined) {
  const down = {
    type: 'keyDown',
    key,
    code,
    windowsVirtualKeyCode: virtualKeyCode,
    nativeVirtualKeyCode: virtualKeyCode,
  };
  if (text !== undefined) {
    down.text = text;
    down.unmodifiedText = text;
  }
  await page.raw.send('Input.dispatchKeyEvent', down);
  await page.raw.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key,
    code,
    windowsVirtualKeyCode: virtualKeyCode,
    nativeVirtualKeyCode: virtualKeyCode,
  });
}

async function waitForPostEditorReady(page, label = 'Gutenberg editor') {
  await page.waitFor(
    `${label} ready`,
    `typeof window.wp !== 'undefined'
      && typeof window.wp.data !== 'undefined'
      && window.wp.data.select('core/editor')?.getCurrentPost()?.id > 0
      && typeof window.gutendocsEditorSync !== 'undefined'`,
    60_000,
  );
  await dismissModalIfPresent(page);
}

async function waitForSiteEditorReady(page) {
  await page.waitFor(
    'native Site Editor loaded',
    `window.location.pathname.endsWith('/wp-admin/site-editor.php')
      && !window.location.href.includes('wp-login.php')
      && Boolean(document.querySelector('#site-editor'))
      && Boolean(document.querySelector('.edit-site-save-hub__button, .edit-site-sidebar-navigation-screen'))
      && typeof window.wp?.data?.resolveSelect === 'function'`,
    60_000,
  );
  await dismissModalIfPresent(page);
}

async function uploadMediaViaEditorRest(page, { filePath, filename, mimeType, postId = null }) {
  const base64 = readFileSync(filePath).toString('base64');
  return page.evaluate(
    async ({ b64, name, mime, pid }) => {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      const form = new FormData();
      form.append('file', new Blob([bytes], { type: mime }), name);
      if (pid) form.append('post', String(pid));
      const media = await window.wp.apiFetch({
        path: '/wp/v2/media',
        method: 'POST',
        body: form,
      });
      if (!media?.id || !media?.source_url) {
        throw new Error(`Unexpected /wp/v2/media upload response: ${JSON.stringify(media)}`);
      }
      return { id: media.id, source_url: media.source_url, mime_type: media.mime_type };
    },
    { args: [{ b64: base64, name: filename, mime: mimeType, pid: postId }] },
  );
}

async function saveSiteEditorChanges(page, expectedDirtyCheck) {
  await page.waitFor('Site Editor entities dirty', expectedDirtyCheck, 15_000);
  await waitForClickableSelector(page, '.edit-site-save-hub__button', {
    label: 'Site Editor Save Hub button',
  });
  await clickVisibleElement(page, '.edit-site-save-hub__button', {
    label: 'Site Editor Save Hub button',
  });
  await waitForClickableSelector(
    page,
    '.entities-saved-states__panel button.entities-saved-states__save-button',
    { label: 'EntitiesSavedStates Save button' },
  );
  await clickVisibleElement(
    page,
    '.entities-saved-states__panel button.entities-saved-states__save-button',
    { label: 'EntitiesSavedStates Save button' },
  );
  await page.waitFor(
    'Site Editor entities saved cleanly',
    `(() => {
      const core = window.wp.data.select('core');
      const dirty = core.__experimentalGetDirtyEntityRecords() || [];
      return dirty.length === 0 && !document.querySelector('.entities-saved-states__panel');
    })()`,
    45_000,
  );
}

async function seedProjectA(projectDir, externalLogoPath) {
  mkdirSync(path.join(projectDir, 'docs', 'pages', 'assets'), { recursive: true });
  mkdirSync(path.join(projectDir, 'docs', 'pages', 'guide'), { recursive: true });
  mkdirSync(path.join(projectDir, 'docs', 'posts'), { recursive: true });

  writeFileSync(
    path.join(projectDir, 'gutendocs.json'),
    JSON.stringify({ version: 1, title: 'GD-33 Core Blocks Docs' }, null, 2),
    'utf8',
  );

  // Start from bundled pure-block theme and add test-only pattern + bare header part (no search slot/sidebar)
  const themeDir = path.join(projectDir, 'themes', 'gutendocs');
  cpSync(BUNDLED_THEME_DIR, themeDir, { recursive: true });
  mkdirSync(path.join(themeDir, 'patterns'), { recursive: true });
  writeFileSync(
    path.join(themeDir, 'patterns', 'gd33-banner.php'),
    `<?php
/**
 * Title: GD33 Banner
 * Slug: gutendocs/gd33-banner
 * Categories: text
 */
?>
<!-- wp:paragraph {"className":"gd33-pattern-banner"} -->
<p class="gd33-pattern-banner">${PATTERN_MARKER}</p>
<!-- /wp:paragraph -->
`,
    'utf8',
  );
  writeFileSync(
    path.join(themeDir, 'parts', 'header-bare.html'),
    '<!-- wp:group {"className":"gd33-bare-header"} -->\n<div class="wp-block-group gd33-bare-header"><!-- wp:site-title {"level":0} /--></div>\n<!-- /wp:group -->\n',
    'utf8',
  );
  const themeJsonPath = path.join(themeDir, 'theme.json');
  const themeJson = JSON.parse(readFileSync(themeJsonPath, 'utf8'));
  themeJson.templateParts.push({ name: 'header-bare', title: 'Bare Header', area: 'header' });
  writeFileSync(themeJsonPath, `${JSON.stringify(themeJson, null, 2)}\n`, 'utf8');

  // Seed local assets in docs/pages/assets/ + external logo for genuine Site Editor upload
  await createRasterPng(path.join(projectDir, 'docs', 'pages', 'assets', 'photo.png'), {
    width: 160,
    height: 120,
    background: { r: 22, g: 101, b: 192 },
  });
  await createRasterPng(path.join(projectDir, 'docs', 'pages', 'assets', 'gallery-2.png'), {
    width: 120,
    height: 90,
    background: { r: 22, g: 101, b: 52 },
  });
  await createRasterPng(externalLogoPath, {
    width: 96,
    height: 64,
    background: { r: 180, g: 83, b: 9 },
  });
  writeFileSync(path.join(projectDir, 'docs', 'pages', 'assets', 'sample.pdf'), createMinimalPdfBuffer());
  writeFileSync(path.join(projectDir, 'docs', 'pages', 'assets', 'tone.wav'), createMinimalWavBuffer());

  // Seed docs
  const readingFiller = Array.from(
    { length: 45 },
    (_, i) => `word${i + 1}`,
  ).join(' ');
  writeFileSync(
    path.join(projectDir, 'docs', 'pages', 'index.md'),
    [
      '---',
      'title: Home',
      'order: 1',
      'featuredImage: ./assets/photo.png',
      '---',
      '',
      `Welcome to GD-33 live core block verification. ${readingFiller}.`,
      '',
      'Links: [Blocks](./blocks.md), [Bare Search](./search-bare.md), [Boundaries](./boundaries.md), [Child](./guide/child.md).',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    path.join(projectDir, 'docs', 'pages', 'blocks.md'),
    [
      '---',
      'title: Core Blocks Showcase',
      'order: 2',
      '---',
      '',
      `${UNTOUCHED_BOLD} paragraph preserved across editor round-trips.`,
      '',
      `${UNTOUCHED_BULLET}`,
      '',
      '<!-- wp:more -->',
      '<!--more-->',
      '<!-- /wp:more -->',
      '',
      '<!-- wp:shortcode -->[gd33_literal_shortcode]<!-- /wp:shortcode -->',
      '',
      '<!-- wp:text-columns {"columns":2} -->',
      '<div class="wp-block-text-columns alignundefined columns-2"><div class="wp-block-column"><p>GD33 Text Column One</p></div><div class="wp-block-column"><p>GD33 Text Column Two</p></div></div>',
      '<!-- /wp:text-columns -->',
      '',
      '<!-- wp:gd33/unknown-fallback -->',
      '<p class="gd33-missing-fallback">GD33 Missing Fallback Body</p>',
      '<!-- /wp:gd33/unknown-fallback -->',
      '',
      '::::tabs',
      ':::tab {"key":"gd-one","label":"GD Tab One"}',
      'Gutendocs custom tab one content.',
      ':::',
      '',
      ':::tab {"key":"gd-two","label":"GD Tab Two"}',
      'Gutendocs custom tab two content.',
      ':::',
      '::::',
      '',
    ].join('\n'),
    'utf8',
  );

  const untouchedContent = [
    '---',
    '# keep untouched',
    'title: Untouched Sibling',
    'order: 3',
    '---',
    '',
    '__Verbatim__ sibling text without footnotes.',
    '',
    '+  Sibling bullet preserved verbatim.',
    '',
  ].join('\n');
  writeFileSync(path.join(projectDir, 'docs', 'pages', 'untouched.md'), untouchedContent, 'utf8');

  writeFileSync(
    path.join(projectDir, 'docs', 'pages', 'search-bare.md'),
    [
      '---',
      'title: Bare Search Host',
      'order: 4',
      '---',
      '',
      'This page uses a header part with no data-gutendocs search slot and no sidebar.',
      '',
      '<!-- wp:html -->',
      '<search class="wp-block-search gd33-semantic-search"><form role="search" method="get" action="/"><label class="wp-block-search__label" for="gd33-sem-s">Semantic Search</label><div class="wp-block-search__inside-wrapper"><input id="gd33-sem-s" class="wp-block-search__input" type="search" name="s" placeholder="Semantic query"><button class="wp-block-search__button" type="submit">Find Semantic</button></div></form></search>',
      '<!-- /wp:html -->',
      '',
      '<!-- wp:search {"label":"Expandable Search","buttonText":"Expand Search","buttonPosition":"button-only","buttonUseIcon":false,"className":"gd33-button-only-search"} /-->',
      '',
      '<!-- wp:search {"label":"Keyboard Search","buttonPosition":"no-button","placeholder":"Type and press Enter","className":"gd33-no-button-search"} /-->',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    path.join(projectDir, 'docs', 'pages', 'target.md'),
    [
      '---',
      'title: Search Target Alpha',
      'order: 5',
      '---',
      '',
      `Unique verification token: ${SEARCH_TOKEN}.`,
      '',
      'Reached via Pagefind static search result navigation.',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    path.join(projectDir, 'docs', 'pages', 'boundaries.md'),
    [
      '---',
      'title: Static Boundaries',
      'order: 6',
      '---',
      '',
      '<!-- wp:embed {"url":"https://example.org/gd33-static-talk","type":"rich"} -->',
      '<figure class="wp-block-embed"><div class="wp-block-embed__wrapper">',
      'https://example.org/gd33-static-talk',
      '</div><figcaption class="wp-element-caption">GD33 Embed Caption</figcaption></figure>',
      '<!-- /wp:embed -->',
      '',
      '<!-- wp:post-author {"showAvatar":true,"showBio":true} /-->',
      '',
      '<!-- wp:post-author-name {"isLink":false} /-->',
      '',
      '<!-- wp:post-author-biography /-->',
      '',
      '<!-- wp:post-comments-count /-->',
      '',
      'Return [Back Home](./index.md).',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    path.join(projectDir, 'docs', 'pages', 'guide', 'index.md'),
    '---\ntitle: Guide\norder: 7\n---\n\nGuide parent page for breadcrumb checks.\n',
    'utf8',
  );
  writeFileSync(
    path.join(projectDir, 'docs', 'pages', 'guide', 'child.md'),
    '---\ntitle: Nested Guide Child\norder: 8\n---\n\nNested child page for breadcrumb trail verification.\n',
    'utf8',
  );
  writeFileSync(
    path.join(projectDir, 'docs', 'posts', 'release.md'),
    '---\ntitle: Release One\n---\n\nPublished release post for query and latest-posts verification.\n',
    'utf8',
  );

  return { untouchedHash: sha256(untouchedContent) };
}

test(
  'GD-33 browser journey: core content/media/interactive blocks, Site Editor tagline/logo and FSE templates, subpath static core/search, and positive static boundaries',
  { skip: GD29_SKIP_REASON, timeout: JOURNEY_TIMEOUT_MS },
  async () => {
    assert.ok(CHROME_BINARY, 'Chromium binary is required in CI');
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'gd33-core-blocks-'));
    const projectA = path.join(workDir, 'project-a');
    const projectB = path.join(workDir, 'project-b-reopen');
    const projectC = path.join(workDir, 'project-c-build');
    const externalLogoPath = path.join(workDir, 'site-logo.png');

    let browser = null;
    let editA = null;
    let editB = null;
    let staticServer = null;

    try {
      const { untouchedHash } = await seedProjectA(projectA, externalLogoPath);
      browser = await connectSharedOrLaunchChromium({ prefix: 'gutendocs-gd33-chrome-' });

      // Generate a real playable WebM clip inside Chromium (zero external tools required)
      const prepPage = await openBrowserPage(browser.cdp);
      try {
        await prepPage.navigate('about:blank');
        const webmBuf = await createValidWebmBuffer(prepPage);
        writeFileSync(path.join(projectA, 'docs', 'pages', 'assets', 'clip.webm'), webmBuf);
        console.log(`[gd33-media] clip.webm bytes=${webmBuf.length}`);
      } finally {
        await prepPage.close();
      }

      // ===== PHASE A: Edit Session A (Group 1 + Group 4) =====
      editA = await runEditCommand({ args: ['--no-open'], cwd: projectA, stdout: { write() {} }, waitForSignal: false });
      const originA = editA.session.playgroundOrigin;
      const blocksPostId = editA.session.keyToPostId['pages/blocks'];
      assert.ok(blocksPostId > 0, 'expected pages/blocks post ID');

      // A1. Open blocks.md in Gutenberg, inspect WP 7.2 registry, insert & save Group 1 blocks
      const editorPageA = await openBrowserPage(browser.cdp);
      let uploadedPhoto = null;
      try {
        await editorPageA.navigate(`${originA}/wp-admin/post.php?post=${blocksPostId}&action=edit`);
        await waitForPostEditorReady(editorPageA, 'Session A blocks.md Gutenberg');

        const registryReport = await editorPageA.evaluate((required) => {
          const types = window.wp.blocks.getBlockTypes();
          const coreNames = types.map((b) => b.name).filter((n) => n.startsWith('core/')).sort();
          const coreSet = new Set(coreNames);
          const missing = required.filter((name) => !coreSet.has(name));
          const inspect = (name) => {
            const bt = window.wp.blocks.getBlockType(name);
            return bt
              ? {
                  name: bt.name,
                  attrs: Object.keys(bt.attributes || {}),
                  allowedBlocks: bt.allowedBlocks || null,
                  parent: bt.parent || null,
                }
              : null;
          };
          return {
            coreCount: coreNames.length,
            missing,
            schemas: {
              math: inspect('core/math'),
              icon: inspect('core/icon'),
              playlist: inspect('core/playlist'),
              playlistTrack: inspect('core/playlist-track'),
              accordion: inspect('core/accordion'),
              tabs: inspect('core/tabs'),
              tabList: inspect('core/tab-list'),
              tabPanels: inspect('core/tab-panels'),
              tabPanel: inspect('core/tab-panel'),
              navOverlayClose: inspect('core/navigation-overlay-close'),
              breadcrumbs: inspect('core/breadcrumbs'),
            },
          };
        }, { args: [REQUIRED_CORE_BLOCKS] });

        console.log(
          `[gd33-inventory] coreCount=${registryReport.coreCount} missing=${JSON.stringify(registryReport.missing)}`,
        );
        console.log(`[gd33-schemas] ${JSON.stringify(registryReport.schemas)}`);
        assert.deepEqual(
          registryReport.missing,
          [],
          `Missing expected WP 7.2 core blocks: ${JSON.stringify(registryReport.missing)}`,
        );

        // Upload photo.png so core/image lightbox gets a real ephemeral SQLite attachment ID
        uploadedPhoto = await uploadMediaViaEditorRest(editorPageA, {
          filePath: path.join(projectA, 'docs', 'pages', 'assets', 'photo.png'),
          filename: 'lightbox-photo.png',
          mimeType: 'image/png',
          postId: blocksPostId,
        });
        console.log(`[gd33-lightbox-upload] id=${uploadedPhoto.id} url=${uploadedPhoto.source_url}`);

        const hashBeforeSave = await editorPageA.evaluate(() => window.gutendocsEditorSync.getState().baseHash);
        const insertedSummary = await editorPageA.evaluate(
          ({ origin, photo }) => {
            const { createBlock, getBlockType } = window.wp.blocks;
            const { select, dispatch } = window.wp.data;
            const mediaBase = `${origin}/wp-content/gutendocs-media/pages/assets`;
            const make = (name, attrs = {}, inner = []) => createBlock(name, attrs, inner);

            const hasAttr = (name, key) => Boolean(getBlockType(name)?.attributes && key in getBlockType(name).attributes);

            // Build math block using live WP 7.2 schema
            const mathAttrs = hasAttr('core/math', 'latex')
              ? { latex: 'E = mc^2' }
              : hasAttr('core/math', 'content')
                ? { content: 'E = mc^2' }
                : {};
            const mathBlock = make('core/math', mathAttrs);

            // Build icon block using live WP 7.2 schema (namespaced collection/icon-name)
            const iconType = getBlockType('core/icon');
            const iconAttrs = {};
            if (iconType?.attributes?.iconName) iconAttrs.iconName = 'core/star-filled';
            else if (iconType?.attributes?.icon) iconAttrs.icon = 'core/star-filled';
            else if (iconType?.attributes?.name) iconAttrs.name = 'core/star-filled';
            const iconBlock = make('core/icon', iconAttrs);

            // Build playlist + playlist-track using live WP 7.2 schema
            const trackType = getBlockType('core/playlist-track');
            const trackAttrs = {};
            if (trackType?.attributes?.src) trackAttrs.src = `${mediaBase}/tone.wav`;
            else if (trackType?.attributes?.url) trackAttrs.url = `${mediaBase}/tone.wav`;
            if (trackType?.attributes?.image) trackAttrs.image = `${mediaBase}/gallery-2.png`;
            if (trackType?.attributes?.title) trackAttrs.title = 'GD33 Track One';
            if (trackType?.attributes?.artist) trackAttrs.artist = 'Gutendocs';
            const playlistBlock = make('core/playlist', {}, [make('core/playlist-track', trackAttrs)]);

            // Build accordion (item -> heading + panel)
            const accordionBlock = make('core/accordion', {}, [
              make('core/accordion-item', {}, [
                make('core/accordion-heading', { title: 'GD33 Accordion Question' }),
                make('core/accordion-panel', {}, [
                  make('core/paragraph', { content: 'GD33 Accordion Answer Body' }),
                ]),
              ]),
            ]);

            // Build core/tabs (distinct from gutendocs/tabs) using live WP 7.2 schema
            const tabListType = getBlockType('core/tab-list');
            const tabListAttrs = tabListType?.attributes?.tabs
              ? { tabs: [{ label: 'Core Tab One' }, { label: 'Core Tab Two' }] }
              : { tabLabels: ['Core Tab One', 'Core Tab Two'] };
            const coreTabsBlock = make('core/tabs', {}, [
              make('core/tab-list', tabListAttrs),
              make('core/tab-panels', {}, [
                make('core/tab-panel', { label: 'Core Tab One' }, [
                  make('core/paragraph', { content: 'Core Tab Panel One Body' }),
                ]),
                make('core/tab-panel', { label: 'Core Tab Two' }, [
                  make('core/paragraph', { content: 'Core Tab Panel Two Body' }),
                ]),
              ]),
            ]);

            const additions = [
              make('core/freeform', { content: '<p>GD33 Classic block with <strong>bold</strong>.</p>' }),
              make('core/details', { summary: 'GD33 Disclosure Toggle' }, [
                make('core/paragraph', { content: 'GD33 Disclosure Secret Body' }),
              ]),
              make('core/paragraph', {
                content:
                  'Footnote reference text.<sup data-fn="gd33-fn-1" class="fn"><a href="#gd33-fn-1" id="gd33-fn-1-link">1</a></sup>',
              }),
              mathBlock,
              make('core/preformatted', { content: 'GD33 Preformatted\n  indented line' }),
              make('core/verse', { content: 'GD33 Verse line one\nGD33 Verse line two' }),
              make('core/pullquote', { value: 'GD33 Pullquote Text', citation: 'GD33 Author' }),
              make('core/file', {
                href: `${mediaBase}/sample.pdf`,
                fileName: 'GD33 Sample PDF',
                showDownloadButton: true,
                displayPreview: true,
              }),
              make('core/audio', { src: `${mediaBase}/tone.wav`, preload: 'metadata' }),
              make('core/video', {
                src: `${mediaBase}/clip.webm`,
                poster: `${mediaBase}/photo.png`,
                preload: 'metadata',
              }),
              make('core/cover', { url: `${mediaBase}/photo.png`, hasParallax: true }, [
                make('core/paragraph', { content: 'GD33 Cover Overlay Text' }),
              ]),
              make(
                'core/media-text',
                {
                  mediaUrl: `${mediaBase}/photo.png`,
                  mediaLink: `${mediaBase}/photo.png`,
                  mediaType: 'image',
                },
                [make('core/paragraph', { content: 'GD33 Media Text Body' })],
              ),
              make('core/gallery', {}, [
                make('core/image', { url: `${mediaBase}/photo.png`, alt: 'Gallery Photo One' }),
                make('core/image', { url: `${mediaBase}/gallery-2.png`, alt: 'Gallery Photo Two' }),
              ]),
              playlistBlock,
              make('core/image', {
                id: photo.id,
                url: photo.source_url,
                alt: 'GD33 Lightbox Photo',
                lightbox: { enabled: true },
              }),
              iconBlock,
              make('core/buttons', {}, [
                make('core/button', { text: 'GD33 Target Button', url: '/target/' }),
              ]),
              make('core/spacer', { height: '24px' }),
              make('core/social-links', {}, [
                make('core/social-link', {
                  service: 'github',
                  url: 'https://github.com/PressWOW/gutendocs',
                }),
              ]),
              accordionBlock,
              coreTabsBlock,
              make('core/footnotes'),
            ];

            const existing = select('core/block-editor').getBlocks();
            dispatch('core/block-editor').insertBlocks(additions, existing.length);
            dispatch('core/editor').editPost({
              meta: {
                footnotes: JSON.stringify([{ id: 'gd33-fn-1', content: 'GD33 footnote note text.' }]),
              },
            });
            return {
              addedCount: additions.length,
              totalCount: select('core/block-editor').getBlocks().length,
              names: select('core/block-editor').getBlocks().map((b) => b.name),
              coreTabsSerialized: window.wp.blocks.serialize([coreTabsBlock]).slice(0, 600),
            };
          },
          { args: [{ origin: originA, photo: uploadedPhoto }] },
        );
        console.log(`[gd33-insert] ${JSON.stringify(insertedSummary)}`);

        await editorPageA.waitFor(
          'blocks.md editor dirty after inserting Group 1 blocks',
          `window.wp.data.select('core/editor').isEditedPostDirty() === true`,
          10_000,
        );
        await clickVisibleElement(editorPageA, /^(Save|Update)$/i, { label: 'Gutenberg Save button' });
        await editorPageA.waitFor(
          'blocks.md save completes and advances baseHash',
          `window.gutendocsEditorSync.getState().baseHash !== ${JSON.stringify(hashBeforeSave)}
            && !window.wp.data.select('core/editor').isSavingPost()
            && !window.wp.data.select('core/editor').isEditedPostDirty()`,
          45_000,
        );
        assertCleanEditorSessionForMissingBlock(editorPageA, 'sessionA');
      } finally {
        await editorPageA.close();
      }

      // Verify disk persistence after blocks.md save
      const savedBlocksMd = readFileSync(path.join(projectA, 'docs', 'pages', 'blocks.md'), 'utf8');
      assert.ok(savedBlocksMd.includes('<!-- wp:freeform -->'), 'saved blocks.md must contain explicit <!-- wp:freeform -->');
      assert.ok(savedBlocksMd.includes('<!-- /wp:freeform -->'), 'saved blocks.md must contain closing <!-- /wp:freeform -->');
      assert.match(savedBlocksMd, /^footnotes:/m, 'saved blocks.md must persist footnotes frontmatter');
      assert.ok(savedBlocksMd.includes('gd33-fn-1'), 'saved blocks.md footnotes must include gd33-fn-1');
      assert.doesNotMatch(savedBlocksMd, /\/wp-content\/gutendocs-media\//, 'saved blocks.md must not leak media URLs');
      assert.doesNotMatch(savedBlocksMd, /127\.0\.0\.1|localhost|\[::1\]/i, 'saved blocks.md must not leak local origins');
      assert.ok(savedBlocksMd.includes(UNTOUCHED_BOLD), 'untouched bold Markdown must survive');
      assert.ok(savedBlocksMd.includes(UNTOUCHED_BULLET), 'untouched list item Markdown must survive');
      for (const expectedAsset of ['sample.pdf', 'tone.wav', 'clip.webm', 'photo.png', 'gallery-2.png']) {
        assert.ok(savedBlocksMd.includes(expectedAsset), `saved blocks.md must reference ${expectedAsset}`);
      }
      const untouchedAfterA = readFileSync(path.join(projectA, 'docs', 'pages', 'untouched.md'), 'utf8');
      assert.equal(sha256(untouchedAfterA), untouchedHash, 'untouched sibling file must remain byte-identical');
      assert.doesNotMatch(untouchedAfterA, /^footnotes:/m, 'untouched sibling file must have no footnotes key');

      // A2. Native Site Editor: upload logo, edit tagline/logo + header/front-page/page templates
      const sitePageA = await openBrowserPage(browser.cdp);
      try {
        await sitePageA.navigate(`${originA}/wp-admin/site-editor.php`);
        await waitForSiteEditorReady(sitePageA);

        const uploadedLogo = await uploadMediaViaEditorRest(sitePageA, {
          filePath: externalLogoPath,
          filename: 'site-logo.png',
          mimeType: 'image/png',
        });
        console.log(`[gd33-logo-upload] id=${uploadedLogo.id} url=${uploadedLogo.source_url}`);

        const staged = await sitePageA.evaluate(
          async ({ origin, tagline, logoId }) => {
            const { resolveSelect, dispatch } = window.wp.data;
            const navOverlayMeta = window.wp.blocks.getBlockType('core/navigation-overlay-close');
            const templateParts = await resolveSelect('core').getEntityRecords('postType', 'wp_template_part', {
              per_page: -1,
            });
            const headerRecord = (templateParts || []).find((p) => p.slug === 'header');
            if (!headerRecord) throw new Error('Missing gutendocs//header template part');

            const templates = await resolveSelect('core').getEntityRecords('postType', 'wp_template', {
              per_page: -1,
            });
            const frontPageRecord = (templates || []).find((t) => t.slug === 'front-page');
            const pageRecord = (templates || []).find((t) => t.slug === 'page');
            if (!frontPageRecord || !pageRecord) {
              throw new Error(`Missing front-page/page templates: ${(templates || []).map((t) => t.slug).join(', ')}`);
            }

            // Stage root site settings (tagline + logo)
            dispatch('core').editEntityRecord('root', 'site', undefined, {
              description: tagline,
              site_logo: logoId,
            });

            // Header: keep existing data-gutendocs="search" slot AND add site-logo, site-tagline,
            // core/search (button-outside), and inline core/navigation (home-link, navigation-submenu, page-list)
            const rawHeader =
              typeof headerRecord.content === 'string' ? headerRecord.content : headerRecord.content?.raw || '';
            const overlayCloseMarkup = navOverlayMeta
              ? '<!-- wp:navigation-overlay-close /-->\n'
              : '';
            const headerAddition = [
              '',
              '<!-- wp:site-logo {"width":96} /-->',
              '<!-- wp:site-tagline /-->',
              '<!-- wp:search {"label":"Header Core Search","buttonText":"Go","className":"gd33-header-core-search"} /-->',
              '<!-- wp:navigation {"className":"gd33-site-nav","overlayMenu":"never"} -->',
              `<!-- wp:home-link {"label":"GD33 Home","url":${JSON.stringify(origin)}} /-->`,
              `<!-- wp:navigation-submenu {"label":"GD33 Docs","url":${JSON.stringify(`${origin}/guide/`)}} -->`,
              `<!-- wp:navigation-link {"label":"GD33 Blocks","type":"custom","url":${JSON.stringify(`${origin}/blocks/`)},"kind":"custom"} /-->`,
              '<!-- /wp:navigation-submenu -->',
              '<!-- wp:page-list /-->',
              overlayCloseMarkup.trim(),
              '<!-- /wp:navigation -->',
              '',
            ]
              .filter((line) => line !== undefined)
              .join('\n');
            const lastDivIdx = rawHeader.lastIndexOf('</div>');
            if (lastDivIdx === -1) throw new Error('Missing closing </div> in header');
            dispatch('core').editEntityRecord('postType', 'wp_template_part', headerRecord.id, {
              content: rawHeader.slice(0, lastDivIdx) + headerAddition + rawHeader.slice(lastDivIdx),
            });

            // front-page: Route 1 (header with search slot + core/search) + uncovered FSE blocks
            const frontPageMarkup = [
              '<!-- wp:template-part {"slug":"header","tagName":"header","className":"gd-site-header"} /-->',
              '<!-- wp:group {"tagName":"main","anchor":"gd-main-content","className":"gd-main","layout":{"type":"constrained"}} -->',
              '<main id="gd-main-content" class="wp-block-group gd-main">',
              '<!-- wp:post-title {"level":1} /-->',
              '<!-- wp:post-featured-image /-->',
              '<!-- wp:post-time-to-read /-->',
              '<!-- wp:pattern {"slug":"gutendocs/gd33-banner"} /-->',
              '<!-- wp:post-content {"className":"gd-prose"} /-->',
              '<!-- wp:latest-posts {"postsToShow":5,"className":"gd33-latest-posts"} /-->',
              '<!-- wp:query {"queryId":0,"query":{"perPage":10,"pages":0,"offset":0,"postType":"post","order":"desc","orderBy":"date","inherit":false},"className":"gd33-posts-query"} -->',
              '<div class="wp-block-query gd33-posts-query">',
              '<!-- wp:query-total {"className":"gd33-query-total"} /-->',
              '<!-- wp:post-template -->',
              '<!-- wp:post-title {"isLink":true} /-->',
              '<!-- wp:read-more {"content":"Read release","className":"gd33-read-more"} /-->',
              '<!-- /wp:post-template -->',
              '</div>',
              '<!-- /wp:query -->',
              '</main>',
              '<!-- /wp:group -->',
              '<!-- wp:template-part {"slug":"footer","tagName":"footer","className":"gd-site-footer"} /-->',
              '',
            ].join('\n');
            dispatch('core').editEntityRecord('postType', 'wp_template', frontPageRecord.id, {
              content: frontPageMarkup,
            });

            // page: Route 2 (bare header with NO search slot & NO sidebar) + core/breadcrumbs
            const pageMarkup = [
              '<!-- wp:template-part {"slug":"header-bare","tagName":"header","className":"gd33-bare-site-header"} /-->',
              '<!-- wp:group {"tagName":"main","anchor":"gd-main-content","className":"gd-main","layout":{"type":"constrained"}} -->',
              '<main id="gd-main-content" class="wp-block-group gd-main">',
              '<!-- wp:breadcrumbs {"className":"gd33-breadcrumbs"} /-->',
              '<!-- wp:post-title {"level":1} /-->',
              '<!-- wp:post-content {"className":"gd-prose"} /-->',
              '</main>',
              '<!-- /wp:group -->',
              '<!-- wp:template-part {"slug":"footer","tagName":"footer","className":"gd-site-footer"} /-->',
              '',
            ].join('\n');
            dispatch('core').editEntityRecord('postType', 'wp_template', pageRecord.id, {
              content: pageMarkup,
            });

            return {
              headerId: headerRecord.id,
              frontPageId: frontPageRecord.id,
              pageId: pageRecord.id,
              hasNavOverlayClose: Boolean(navOverlayMeta),
            };
          },
          { args: [{ origin: originA, tagline: CUSTOM_TAGLINE, logoId: uploadedLogo.id }] },
        );
        console.log(`[gd33-site-editor-staged] ${JSON.stringify(staged)}`);

        await saveSiteEditorChanges(
          sitePageA,
          `(() => {
            const items = window.wp?.data?.select('core')?.__experimentalGetDirtyEntityRecords?.() || [];
            const has = (kind, name) => items.some((r) => r.kind === kind && r.name === name);
            return has('root', 'site')
              && has('postType', 'wp_template_part')
              && has('postType', 'wp_template');
          })()`,
        );
        assertCleanBrowserSession(sitePageA);
      } finally {
        await sitePageA.close();
      }

      // Verify portable gutendocs.json and theme files on disk
      const cfgA = JSON.parse(readFileSync(path.join(projectA, 'gutendocs.json'), 'utf8'));
      assert.equal(cfgA.tagline, CUSTOM_TAGLINE, 'gutendocs.json must persist tagline');
      assert.match(cfgA.logo || '', /^pages\/assets\/site-logo.*\.png$/, `expected portable logo path, got ${cfgA.logo}`);
      assert.equal(typeof cfgA.logo, 'string', 'logo must be a relative path string, never an attachment ID');

      for (const rel of ['parts/header.html', 'templates/front-page.html', 'templates/page.html']) {
        const html = readFileSync(path.join(projectA, 'themes', 'gutendocs', ...rel.split('/')), 'utf8');
        assert.doesNotMatch(html, /"ref"\s*:/, `${rel} must not contain wp_navigation ref IDs`);
        assert.doesNotMatch(html, /127\.0\.0\.1|localhost|\[::1\]/i, `${rel} must not leak local origins`);
      }

      await editA.stop();
      editA = null;

      // ===== PORTABLE COPY (NO .gutendocs/) TO BOTH B AND C =====
      for (const dest of [projectB, projectC]) {
        mkdirSync(dest, { recursive: true });
        cpSync(path.join(projectA, 'gutendocs.json'), path.join(dest, 'gutendocs.json'));
        cpSync(path.join(projectA, 'docs'), path.join(dest, 'docs'), { recursive: true });
        cpSync(path.join(projectA, 'themes'), path.join(dest, 'themes'), { recursive: true });
        assert.equal(existsSync(path.join(dest, '.gutendocs')), false, `${dest} must have no .gutendocs/`);
      }

      // ===== PHASE B: Fresh Checkout Reopen & Clearing =====
      editB = await runEditCommand({ args: ['--no-open'], cwd: projectB, stdout: { write() {} }, waitForSignal: false });
      const originB = editB.session.playgroundOrigin;
      assert.notEqual(originB, originA, 'fresh checkout editB must use a distinct origin');
      const blocksPostIdB = editB.session.keyToPostId['pages/blocks'];

      // B1. Reopen blocks.md: zero block recovery prompts, footnotes persisted, then clear footnotes
      const editorPageB = await openBrowserPage(browser.cdp);
      try {
        await editorPageB.navigate(`${originB}/wp-admin/post.php?post=${blocksPostIdB}&action=edit`);
        await waitForPostEditorReady(editorPageB, 'Session B blocks.md reopen');

        const reopenReport = await editorPageB.evaluate(() => {
          const flatten = (list, out = []) => {
            for (const b of list || []) {
              out.push({
                name: b.name,
                isValid: b.isValid,
                validationIssues: (b.validationIssues || []).length,
                attrs: b.name === 'core/image' ? { lightbox: b.attributes?.lightbox, alt: b.attributes?.alt } : undefined,
              });
              if (b.innerBlocks?.length) flatten(b.innerBlocks, out);
            }
            return out;
          };
          const blocks = flatten(window.wp.data.select('core/block-editor').getBlocks());
          const iframe = document.querySelector('iframe[name="editor-canvas"]');
          const canvasText = (iframe?.contentDocument?.body?.innerText || '').toLowerCase();
          const shellText = (document.body?.innerText || '').toLowerCase();
          return {
            blocks,
            metaFootnotes: window.wp.data.select('core/editor').getEditedPostAttribute('meta')?.footnotes ?? null,
            hasRecoveryText:
              canvasText.includes('attempt block recovery') ||
              canvasText.includes('attempt recovery') ||
              canvasText.includes('unexpected or invalid content') ||
              shellText.includes('attempt block recovery'),
          };
        });

        assert.equal(reopenReport.hasRecoveryText, false, 'reopen in fresh checkout B must show zero block recovery prompts');
        const invalidKnown = reopenReport.blocks.filter((b) => b.name !== 'core/missing' && b.isValid === false);
        assert.deepEqual(invalidKnown, [], `known blocks must reopen valid in B: ${JSON.stringify(invalidKnown)}`);
        const namesInB = new Set(reopenReport.blocks.map((b) => b.name));
        for (const expected of [
          'core/freeform',
          'core/details',
          'core/footnotes',
          'core/file',
          'core/audio',
          'core/video',
          'core/cover',
          'core/media-text',
          'core/gallery',
          'core/playlist',
          'core/playlist-track',
          'core/image',
          'core/accordion',
          'core/tabs',
          'gutendocs/tabs',
        ]) {
          assert.ok(namesInB.has(expected), `expected ${expected} on reopen in B`);
        }
        assert.ok(
          typeof reopenReport.metaFootnotes === 'string' && reopenReport.metaFootnotes.includes('gd33-fn-1'),
          `expected footnotes meta persisted on reopen in B, got ${JSON.stringify(reopenReport.metaFootnotes)}`,
        );

        // Clear footnotes via Gutenberg editor and save
        const hashBeforeClear = await editorPageB.evaluate(() => window.gutendocsEditorSync.getState().baseHash);
        await editorPageB.evaluate(() => {
          const { select, dispatch } = window.wp.data;
          const fnBlocks = select('core/block-editor').getBlocks().filter((b) => b.name === 'core/footnotes');
          if (fnBlocks.length) {
            dispatch('core/block-editor').removeBlocks(fnBlocks.map((b) => b.clientId));
          }
          const paraWithFn = select('core/block-editor')
            .getBlocks()
            .find((b) => b.name === 'core/paragraph' && String(b.attributes?.content || '').includes('gd33-fn-1'));
          if (paraWithFn) {
            dispatch('core/block-editor').updateBlockAttributes(paraWithFn.clientId, {
              content: 'Footnote reference cleared.',
            });
          }
          dispatch('core/editor').editPost({ meta: { footnotes: '' } });
        });
        await clickVisibleElement(editorPageB, /^(Save|Update)$/i, { label: 'Gutenberg Save button (clear footnotes)' });
        await editorPageB.waitFor(
          'clear footnotes save completes',
          `window.gutendocsEditorSync.getState().baseHash !== ${JSON.stringify(hashBeforeClear)}
            && !window.wp.data.select('core/editor').isSavingPost()
            && !window.wp.data.select('core/editor').isEditedPostDirty()`,
          45_000,
        );
        assertCleanEditorSessionForMissingBlock(editorPageB, 'sessionB');
      } finally {
        await editorPageB.close();
      }

      const blocksAfterClear = readFileSync(path.join(projectB, 'docs', 'pages', 'blocks.md'), 'utf8');
      assert.doesNotMatch(blocksAfterClear, /^footnotes:/m, 'clearing footnotes must remove footnotes key from frontmatter');
      assert.equal(
        sha256(readFileSync(path.join(projectB, 'docs', 'pages', 'untouched.md'), 'utf8')),
        untouchedHash,
        'untouched sibling file must remain byte-identical after footnotes clear',
      );

      // B2. Local View verifies persisted tagline + site-logo dimensions, then Site Editor clears both
      const viewPageB = await openBrowserPage(browser.cdp);
      try {
        await viewPageB.navigate(`${originB}/`);
        await viewPageB.waitFor(
          'fresh checkout local view shows tagline and logo',
          `document.body.innerText.includes(${JSON.stringify(CUSTOM_TAGLINE)})
            && Boolean(document.querySelector('.wp-block-site-logo img'))`,
          30_000,
        );
        const logoMetrics = await viewPageB.evaluate(() => {
          const img = document.querySelector('.wp-block-site-logo img');
          const r = img ? img.getBoundingClientRect() : null;
          return {
            src: img?.getAttribute('src') || null,
            complete: Boolean(img?.complete),
            naturalWidth: img?.naturalWidth || 0,
            naturalHeight: img?.naturalHeight || 0,
            renderedWidth: r ? Math.round(r.width) : 0,
            renderedHeight: r ? Math.round(r.height) : 0,
            leakedOriginA: false,
          };
        });
        console.log(`[gd33-site-logo-fresh-checkout] ${JSON.stringify(logoMetrics)}`);
        assert.equal(logoMetrics.complete, true, 'fresh checkout site-logo img must be complete');
        assert.ok(logoMetrics.naturalWidth > 0 && logoMetrics.naturalHeight > 0, 'fresh checkout site-logo must load non-zero natural dimensions');
        assert.ok(logoMetrics.renderedWidth > 0 && logoMetrics.renderedHeight > 0, 'fresh checkout site-logo must render visibly');
        const viewHtmlB = await viewPageB.evaluate(() => document.documentElement.outerHTML);
        assert.equal(viewHtmlB.includes(originA), false, 'fresh checkout view must not leak originA');
        assertCleanBrowserSession(viewPageB);
      } finally {
        await viewPageB.close();
      }

      const sitePageB = await openBrowserPage(browser.cdp);
      try {
        await sitePageB.navigate(`${originB}/wp-admin/site-editor.php`);
        await waitForSiteEditorReady(sitePageB);
        const loadedSettings = await sitePageB.evaluate(async () => {
          const site = await window.wp.data.resolveSelect('core').getEntityRecord('root', 'site');
          return { description: site?.description ?? null, site_logo: site?.site_logo ?? null };
        });
        assert.equal(loadedSettings.description, CUSTOM_TAGLINE, 'Site Editor must reload saved tagline');
        assert.ok(loadedSettings.site_logo > 0, 'Site Editor must reload saved site_logo');

        await sitePageB.evaluate(() => {
          window.wp.data.dispatch('core').editEntityRecord('root', 'site', undefined, {
            description: '',
            site_logo: null,
          });
        });
        await saveSiteEditorChanges(
          sitePageB,
          `(() => (window.wp?.data?.select('core')?.__experimentalGetDirtyEntityRecords?.() || []).some((r) => r.kind === 'root' && r.name === 'site'))()`,
        );
        assertCleanBrowserSession(sitePageB);
      } finally {
        await sitePageB.close();
      }

      const cfgB = JSON.parse(readFileSync(path.join(projectB, 'gutendocs.json'), 'utf8'));
      assert.equal(Object.hasOwn(cfgB, 'tagline'), false, 'clearing tagline must remove tagline key from gutendocs.json');
      assert.equal(Object.hasOwn(cfgB, 'logo'), false, 'clearing logo must remove logo key from gutendocs.json');

      const clearedViewB = await openBrowserPage(browser.cdp);
      try {
        await clearedViewB.navigate(`${originB}/`);
        await clearedViewB.waitFor(
          'cleared local View hides tagline and logo',
          `document.readyState === 'complete'
            && !document.body.innerText.includes(${JSON.stringify(CUSTOM_TAGLINE)})
            && !document.querySelector('.wp-block-site-logo img')`,
          20_000,
        );
        assertCleanBrowserSession(clearedViewB);
      } finally {
        await clearedViewB.close();
      }

      await editB.stop();
      editB = null;

      // ===== PHASE C: Clean Static Build C (served under /sub/docs/) =====
      await runBuildCommand({ args: [], cwd: projectC, stdout: { write() {} }, stderr: { write() {} } });
      const distC = path.join(projectC, 'dist');

      for (const rel of [
        'index.html',
        'blocks/index.html',
        'search-bare/index.html',
        'boundaries/index.html',
        'guide/child/index.html',
      ]) {
        const html = readFileSync(path.join(distC, ...rel.split('/')), 'utf8');
        assert.doesNotMatch(html, /https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])/i, `${rel} must not leak local origins`);
        assert.doesNotMatch(html, /\/wp-content\/gutendocs-media\//, `${rel} must not leak media staging path`);
        assert.doesNotMatch(html, /\/wp-admin\/|\/wp-json\//i, `${rel} must not leak backend URLs`);
      }

      const blocksAst = parse5.parse(readFileSync(path.join(distC, 'blocks', 'index.html'), 'utf8'));
      const interactivityEl = findElements(
        blocksAst,
        (n) => n.tagName === 'script' && getAttr(n, 'id') === 'wp-script-module-data-@wordpress/interactivity',
      )[0];
      assert.ok(interactivityEl, 'expected Interactivity API script data on blocks/index.html');
      const interactivityJson = JSON.parse(getTextContent(interactivityEl));
      const interactivityRaw = JSON.stringify(interactivityJson);
      assert.doesNotMatch(interactivityRaw, /127\.0\.0\.1|localhost|\/wp-content\/gutendocs-media\//i);
      const imageMetaEntries = Object.values(interactivityJson?.state?.['core/image']?.metadata || {});
      assert.ok(
        imageMetaEntries.some((m) => typeof m?.uploadedSrc === 'string' && /^\.\.\/assets\/.+\.png$/.test(m.uploadedSrc)),
        `expected rewritten core/image lightbox uploadedSrc, got ${JSON.stringify(imageMetaEntries)}`,
      );
      const playlistState = interactivityJson?.state?.['core/playlist'] || {};
      const playlistTracks = Array.isArray(playlistState.tracks)
        ? playlistState.tracks
        : Object.values(playlistState.playlists || {}).flatMap((p) => Object.values(p?.tracks || {}));
      console.log(`[gd33-playlist-json] ${JSON.stringify(interactivityJson?.state?.['core/playlist'] || null)}`);
      assert.ok(playlistTracks.length >= 1, `expected playlist tracks in Interactivity API JSON: ${JSON.stringify(playlistState)}`);
      assert.ok(
        playlistTracks.every((t) => !t.url || /^\.\.\/assets\//.test(t.url)),
        `expected rewritten playlist track url: ${JSON.stringify(playlistTracks)}`,
      );
      assert.ok(
        playlistTracks.every((t) => !t.image || /^\.\.\/assets\//.test(t.image)),
        `expected rewritten playlist track image: ${JSON.stringify(playlistTracks)}`,
      );

      const webroot = path.join(workDir, 'webroot');
      const subDocsDir = path.join(webroot, 'sub', 'docs');
      mkdirSync(path.dirname(subDocsDir), { recursive: true });
      cpSync(distC, subDocsDir, { recursive: true });
      staticServer = await serveStaticDirectory(webroot);
      const subBase = `${staticServer.origin}/sub/docs`;

      const staticPage = await openBrowserPage(browser.cdp);
      try {
        // C1. Route 1 (/sub/docs/): Group 4 FSE blocks + Group 2 slot + core/search (zero duplicate modal)
        await staticPage.navigate(`${subBase}/`);
        await staticPage.waitFor(
          'static /sub/docs/ loaded',
          `document.readyState === 'complete' && Boolean(document.querySelector('#gd-search-dialog'))`,
          20_000,
        );
        const route1 = await staticPage.evaluate(() => {
          const logoImg = document.querySelector('.wp-block-site-logo img');
          const logoRect = logoImg ? logoImg.getBoundingClientRect() : null;
          const featImg = document.querySelector('.wp-block-post-featured-image img');
          return {
            dialogCount: document.querySelectorAll('#gd-search-dialog').length,
            clientScriptCount: document.querySelectorAll('script[data-gutendocs-root]').length,
            tagline: (document.querySelector('.wp-block-site-tagline')?.textContent || '').trim(),
            logo: {
              src: logoImg?.getAttribute('src') || null,
              complete: Boolean(logoImg?.complete),
              naturalWidth: logoImg?.naturalWidth || 0,
              naturalHeight: logoImg?.naturalHeight || 0,
              renderedWidth: logoRect ? Math.round(logoRect.width) : 0,
              renderedHeight: logoRect ? Math.round(logoRect.height) : 0,
            },
            featuredLoaded: Boolean(featImg && featImg.complete && featImg.naturalWidth > 0),
            timeToRead: (document.querySelector('.wp-block-post-time-to-read')?.textContent || '').trim(),
            hasPattern: document.body.innerText.includes('GD33_PATTERN_RENDERED_MARKER'),
            latestPostsLink: document.querySelector('.gd33-latest-posts a')?.getAttribute('href') || null,
            queryTotal: (document.querySelector('.gd33-query-total')?.textContent || '').trim(),
            readMoreHref: document.querySelector('.gd33-read-more')?.getAttribute('href') || null,
            hasSubmenu: Boolean(document.querySelector('.gd33-site-nav .wp-block-navigation-submenu')),
            hasPageList: Boolean(document.querySelector('.gd33-site-nav .wp-block-pages-list__item')),
          };
        });
        console.log(`[gd33-site-logo-static-build] ${JSON.stringify(route1.logo)}`);
        console.log(`[gd33-route1-fse] ${JSON.stringify(route1)}`);
        assert.equal(route1.dialogCount, 1, 'Route 1 must have exactly one #gd-search-dialog');
        assert.equal(route1.clientScriptCount, 1, 'Route 1 must load client.js once');
        assert.equal(route1.tagline, CUSTOM_TAGLINE);
        assert.equal(route1.logo.complete, true);
        assert.ok(route1.logo.naturalWidth > 0 && route1.logo.renderedWidth > 0);
        assert.match(route1.logo.src || '', /^assets\/site-logo.*\.png$/);
        assert.equal(route1.featuredLoaded, true, 'post-featured-image must load');
        assert.ok(route1.timeToRead.length > 0, 'post-time-to-read must render text');
        assert.equal(route1.hasPattern, true, 'core/pattern banner must render');
        assert.match(route1.latestPostsLink || '', /posts\/release\/$/);
        assert.ok(route1.queryTotal.length > 0, 'core/query-total must render count');
        assert.match(route1.readMoreHref || '', /posts\/release\/$/);
        assert.equal(route1.hasSubmenu, true, 'core/navigation-submenu must render');
        assert.equal(route1.hasPageList, true, 'core/page-list items must render');

        // Route 1 core/search: keyboard Enter -> no ?s=, prefilled dialog, real Pagefind result, Escape restores focus
        await clickVisibleElement(staticPage, '.gd33-header-core-search input[type="search"]', {
          label: 'Route 1 core/search input',
        });
        await staticPage.raw.send('Input.insertText', { text: SEARCH_TOKEN });
        await sendKey(staticPage, 'Enter', 'Enter', 13, '\r');
        await staticPage.waitFor(
          'Route 1 Pagefind search dialog opened with result',
          `document.querySelector('#gd-search-dialog')?.open === true
            && document.querySelector('#gd-search-dialog .gd-search-input')?.value === ${JSON.stringify(SEARCH_TOKEN)}
            && window.location.search === ''
            && Boolean(document.querySelector('#gd-search-dialog a.gd-search-result-link'))`,
          15_000,
        );
        const r1Result = await staticPage.evaluate(() => {
          const link = document.querySelector('#gd-search-dialog a.gd-search-result-link');
          return { text: (link?.textContent || '').trim(), href: link?.href || null };
        });
        assert.match(r1Result.text, /Search Target Alpha/);
        assert.ok(r1Result.href?.endsWith('/sub/docs/target/'), `unexpected Route 1 result href: ${r1Result.href}`);
        await sendKey(staticPage, 'Escape', 'Escape', 27);
        await staticPage.waitFor(
          'Route 1 dialog closed and focus restored',
          `document.querySelector('#gd-search-dialog')?.open === false
            && Boolean(document.activeElement?.closest?.('.gd33-header-core-search'))`,
          8_000,
        );
        // Submit via button click and follow result link
        await clickVisibleElement(staticPage, '.gd33-header-core-search button[type="submit"]', {
          label: 'Route 1 core/search submit button',
        });
        await staticPage.waitFor(
          'Route 1 button click opens dialog with result',
          `document.querySelector('#gd-search-dialog')?.open === true
            && Boolean(document.querySelector('#gd-search-dialog a.gd-search-result-link'))`,
          15_000,
        );
        await clickVisibleElement(staticPage, '#gd-search-dialog a.gd-search-result-link', {
          label: 'Route 1 Pagefind result link',
        });
        await staticPage.waitFor(
          'navigated to /sub/docs/target/',
          `window.location.pathname === '/sub/docs/target/' && document.body.innerText.includes(${JSON.stringify(SEARCH_TOKEN)})`,
          15_000,
        );

        // C2. Route 2 (/sub/docs/search-bare/): NO search slot, NO sidebar, 3 core/search variants
        await staticPage.navigate(`${subBase}/search-bare/`);
        await staticPage.waitFor(
          'static /sub/docs/search-bare/ loaded',
          `document.readyState === 'complete' && Boolean(document.querySelector('#gd-search-dialog'))`,
          20_000,
        );
        const bareCounts = await staticPage.evaluate(() => ({
          triggers: document.querySelectorAll('[data-gutendocs-search-trigger]').length,
          dialogs: document.querySelectorAll('#gd-search-dialog').length,
          clientScripts: document.querySelectorAll('script[data-gutendocs-root]').length,
          searchForms: document.querySelectorAll('form[data-gutendocs-search-form]').length,
          sidebars: document.querySelectorAll('#gd-sidebar').length,
        }));
        assert.deepEqual(bareCounts, {
          triggers: 0,
          dialogs: 1,
          clientScripts: 1,
          searchForms: 3,
          sidebars: 0,
        });

        // Variant A: semantic <search class="wp-block-search"><form>
        await clickVisibleElement(staticPage, '.gd33-semantic-search input[type="search"]', {
          label: 'semantic search input',
        });
        await staticPage.raw.send('Input.insertText', { text: SEARCH_TOKEN });
        await clickVisibleElement(staticPage, '.gd33-semantic-search button[type="submit"]', {
          label: 'semantic search submit button',
        });
        await staticPage.waitFor(
          'semantic search opens Pagefind modal with result',
          `document.querySelector('#gd-search-dialog')?.open === true
            && window.location.search === ''
            && document.querySelector('#gd-search-dialog .gd-search-input')?.value === ${JSON.stringify(SEARCH_TOKEN)}
            && Boolean(document.querySelector('#gd-search-dialog a.gd-search-result-link'))`,
          15_000,
        );
        await sendKey(staticPage, 'Escape', 'Escape', 27);
        await staticPage.waitFor(
          'semantic search Escape restores focus',
          `document.querySelector('#gd-search-dialog')?.open === false
            && Boolean(document.activeElement?.closest?.('.gd33-semantic-search'))`,
          8_000,
        );

        // Variant B: button-only expandable core/search (first click expands, then type + submit)
        await clickVisibleElement(staticPage, '.gd33-button-only-search .wp-block-search__button', {
          label: 'button-only search expand button',
        });
        await staticPage.waitFor(
          'button-only search input expands without navigating',
          `window.location.pathname === '/sub/docs/search-bare/'
            && window.location.search === ''
            && document.querySelector('#gd-search-dialog')?.open === false
            && (() => {
              const inp = document.querySelector('.gd33-button-only-search input[type="search"]');
              return Boolean(inp && inp.getBoundingClientRect().width > 0 && inp.getAttribute('aria-hidden') !== 'true');
            })()`,
          10_000,
        );
        await staticPage.evaluate(() => {
          document.querySelector('.gd33-button-only-search input[type="search"]')?.focus();
        });
        await staticPage.raw.send('Input.insertText', { text: SEARCH_TOKEN });
        await clickVisibleElement(staticPage, '.gd33-button-only-search .wp-block-search__button', {
          label: 'button-only search submit button',
        });
        await staticPage.waitFor(
          'button-only search opens Pagefind modal with result',
          `document.querySelector('#gd-search-dialog')?.open === true
            && window.location.search === ''
            && document.querySelector('#gd-search-dialog .gd-search-input')?.value === ${JSON.stringify(SEARCH_TOKEN)}
            && Boolean(document.querySelector('#gd-search-dialog a.gd-search-result-link'))`,
          15_000,
        );
        await sendKey(staticPage, 'Escape', 'Escape', 27);
        await staticPage.waitFor(
          'button-only search Escape restores focus cleanly inside form',
          `document.querySelector('#gd-search-dialog')?.open === false
            && Boolean(document.activeElement?.closest?.('.gd33-button-only-search'))`,
          8_000,
        );

        // Variant C: no-button core/search (Enter submit + click result navigation under /sub/docs/)
        await clickVisibleElement(staticPage, '.gd33-no-button-search input[type="search"]', {
          label: 'no-button search input',
        });
        await staticPage.raw.send('Input.insertText', { text: SEARCH_TOKEN });
        await sendKey(staticPage, 'Enter', 'Enter', 13, '\r');
        await staticPage.waitFor(
          'no-button search opens Pagefind modal with result',
          `document.querySelector('#gd-search-dialog')?.open === true
            && window.location.search === ''
            && document.querySelector('#gd-search-dialog .gd-search-input')?.value === ${JSON.stringify(SEARCH_TOKEN)}
            && Boolean(document.querySelector('#gd-search-dialog a.gd-search-result-link'))`,
          15_000,
        );
        await clickVisibleElement(staticPage, '#gd-search-dialog a.gd-search-result-link', {
          label: 'Route 2 Pagefind result link',
        });
        await staticPage.waitFor(
          'Route 2 result navigates cleanly to /sub/docs/target/',
          `window.location.pathname === '/sub/docs/target/' && document.body.innerText.includes(${JSON.stringify(SEARCH_TOKEN)})`,
          15_000,
        );

        // C3. Nested page (/sub/docs/guide/child/): core/breadcrumbs
        await staticPage.navigate(`${subBase}/guide/child/`);
        await staticPage.waitFor(
          'nested child page loaded',
          `document.readyState === 'complete' && Boolean(document.querySelector('.gd33-breadcrumbs'))`,
          15_000,
        );
        const breadcrumbs = await staticPage.evaluate(() => ({
          text: (document.querySelector('.gd33-breadcrumbs')?.textContent || '').trim(),
          links: Array.from(document.querySelectorAll('.gd33-breadcrumbs a')).map((a) => ({
            text: (a.textContent || '').trim(),
            href: a.getAttribute('href'),
          })),
        }));
        console.log(`[gd33-breadcrumbs] ${JSON.stringify(breadcrumbs)}`);
        assert.ok(breadcrumbs.links.length >= 1, 'core/breadcrumbs must render working ancestor link(s)');

        // C4. Group 1 (/sub/docs/blocks/): media, interactions, lightbox, accordion, core tabs vs gutendocs tabs
        await staticPage.navigate(`${subBase}/blocks/`);
        await staticPage.waitFor(
          'static /sub/docs/blocks/ loaded',
          `document.readyState === 'complete' && Boolean(document.querySelector('.wp-block-file'))`,
          20_000,
        );
        const mediaChecks = await staticPage.evaluate(async () => {
          const fileObj = document.querySelector('.wp-block-file object');
          const fileLink = document.querySelector('.wp-block-file a[href]');
          const audio = document.querySelector('audio');
          const video = document.querySelector('video');
          const cover = document.querySelector('.wp-block-cover, .wp-block-cover__image-background');
          const coverBgEl = Array.from(document.querySelectorAll('.wp-block-cover, .wp-block-cover *')).find((el) =>
            getComputedStyle(el).backgroundImage.includes('url('),
          );
          const mediaTextImg = document.querySelector('.wp-block-media-text img');
          const galleryImgs = Array.from(document.querySelectorAll('.wp-block-gallery img'));
          const urlsToProbe = [
            fileLink?.href || null,
            fileObj?.data || null,
            audio?.currentSrc || audio?.getAttribute('src') || null,
            video?.currentSrc || video?.getAttribute('src') || null,
            video?.getAttribute('poster') ? new URL(video.getAttribute('poster'), window.location.href).href : null,
          ].filter(Boolean);
          const fetches = [];
          for (const url of new Set(urlsToProbe)) {
            const res = await fetch(url);
            const buf = new Uint8Array(await res.arrayBuffer());
            const head = String.fromCharCode(...buf.slice(0, 8));
            fetches.push({ url, status: res.status, bytes: buf.length, head });
          }
          return {
            hasClassicBold: Array.from(document.querySelectorAll('strong')).some((el) => el.textContent === 'bold'),
            hasMath: Boolean(document.querySelector('.wp-block-math, math')),
            hasPreformatted: Boolean(document.querySelector('.wp-block-preformatted')),
            hasVerse: Boolean(document.querySelector('.wp-block-verse')),
            hasPullquote: Boolean(document.querySelector('.wp-block-pullquote')),
            hasTextColumns: Boolean(document.querySelector('.wp-block-text-columns')),
            hasMissingFallback: document.body.innerText.includes('GD33 Missing Fallback Body'),
            hasButtons: Boolean(document.querySelector('.wp-block-buttons .wp-block-button a')),
            hasSpacer: Boolean(document.querySelector('.wp-block-spacer')),
            hasSocialLinks: Boolean(document.querySelector('.wp-block-social-links a')),
            hasIconSvg: Boolean(document.querySelector('.wp-block-icon svg')),
            hasFootnotes:
              Boolean(document.querySelector('sup[data-fn="gd33-fn-1"]')) &&
              Boolean(document.querySelector('ol.wp-block-footnotes #gd33-fn-1')),
            hasGutendocsTabs: Boolean(document.querySelector('.wp-block-gutendocs-tabs')),
            hasCoreTabs: Boolean(document.querySelector('.wp-block-tabs')),
            fileObjData: fileObj?.getAttribute('data') || null,
            fileLinkHref: fileLink?.getAttribute('href') || null,
            audioSrc: audio?.getAttribute('src') || null,
            videoSrc: video?.getAttribute('src') || null,
            videoPoster: video?.getAttribute('poster') || null,
            coverBg: coverBgEl ? getComputedStyle(coverBgEl).backgroundImage : cover ? getComputedStyle(cover).backgroundImage : null,
            mediaTextOk: Boolean(mediaTextImg && mediaTextImg.complete && mediaTextImg.naturalWidth > 0),
            galleryOk: galleryImgs.length === 2 && galleryImgs.every((img) => img.complete && img.naturalWidth > 0),
            fetches,
          };
        });
        console.log(`[gd33-blocks-media] ${JSON.stringify(mediaChecks)}`);
        assert.equal(mediaChecks.hasClassicBold, true);
        assert.equal(mediaChecks.hasPreformatted, true);
        assert.equal(mediaChecks.hasVerse, true);
        assert.equal(mediaChecks.hasPullquote, true);
        assert.equal(mediaChecks.hasTextColumns, true);
        assert.equal(mediaChecks.hasMissingFallback, true);
        assert.equal(mediaChecks.hasButtons, true);
        assert.equal(mediaChecks.hasSpacer, true);
        assert.equal(mediaChecks.hasSocialLinks, true);
        assert.equal(mediaChecks.hasIconSvg, true, 'core/icon must render an SVG');
        assert.equal(mediaChecks.hasFootnotes, true, 'core/footnotes reference and list must render');
        assert.equal(mediaChecks.hasGutendocsTabs, true, 'gutendocs/tabs must coexist with core/tabs');
        assert.equal(mediaChecks.hasCoreTabs, true, 'core/tabs must render');
        assert.match(mediaChecks.fileLinkHref || '', /^\.\.\/assets\/sample.*\.pdf$/);
        if (mediaChecks.fileObjData) {
          assert.match(mediaChecks.fileObjData, /^\.\.\/assets\/sample.*\.pdf$/);
        }
        assert.match(mediaChecks.audioSrc || '', /^\.\.\/assets\/tone.*\.wav$/);
        assert.match(mediaChecks.videoSrc || '', /^\.\.\/assets\/clip.*\.webm$/);
        assert.match(mediaChecks.videoPoster || '', /^\.\.\/assets\/photo.*\.png$/);
        assert.match(mediaChecks.coverBg || '', /assets\/photo.*\.png/);
        assert.equal(mediaChecks.mediaTextOk, true, 'core/media-text image must load');
        assert.equal(mediaChecks.galleryOk, true, 'core/gallery images must load');
        for (const f of mediaChecks.fetches) {
          assert.equal(f.status, 200, `expected HTTP 200 for ${f.url}`);
          if (f.url.endsWith('.pdf')) assert.ok(f.head.startsWith('%PDF-1.4'), `expected PDF header at ${f.url}`);
        }

        // core/details interactive toggle
        assert.equal(await staticPage.evaluate(() => document.querySelector('details.wp-block-details')?.open), false);
        await clickVisibleElement(staticPage, 'details.wp-block-details summary', { label: 'core/details summary' });
        assert.equal(await staticPage.evaluate(() => document.querySelector('details.wp-block-details')?.open), true);
        await clickVisibleElement(staticPage, 'details.wp-block-details summary', { label: 'core/details summary close' });
        assert.equal(await staticPage.evaluate(() => document.querySelector('details.wp-block-details')?.open), false);

        // core/accordion interactive toggle
        const accBtnSel = '.wp-block-accordion .wp-block-accordion-heading__toggle';
        const accBefore = await staticPage.evaluate(
          (sel) => document.querySelector(sel)?.getAttribute('aria-expanded'),
          { args: [accBtnSel] },
        );
        await clickVisibleElement(staticPage, accBtnSel, { label: 'core/accordion heading toggle' });
        await staticPage.waitFor(
          'core/accordion toggled',
          `document.querySelector(${JSON.stringify(accBtnSel)})?.getAttribute('aria-expanded') !== ${JSON.stringify(accBefore)}`,
          8_000,
        );

        // core/tabs interactive switch (distinct from gutendocs/tabs)
        const coreTab2Sel = '.wp-block-tabs [role="tab"]:nth-of-type(2), .wp-block-tabs button[role="tab"]:nth-child(2)';
        await clickVisibleElement(staticPage, coreTab2Sel, { label: 'core/tabs second tab' });
        await staticPage.waitFor(
          'core/tabs switched to second panel',
          `document.body.innerText.includes('Core Tab Panel Two Body')`,
          8_000,
        );

        // core/image lightbox with ephemeral Session A attachment ID (absent from Build C SQLite)
        await clickVisibleElement(staticPage, '.wp-lightbox-container button.lightbox-trigger, .wp-lightbox-container img', {
          label: 'core/image lightbox trigger',
        });
        await staticPage.waitFor(
          'lightbox overlay opens with loaded rewritten image',
          `(() => {
            const overlay = document.querySelector('.wp-lightbox-overlay.active');
            const img = overlay?.querySelector('.lightbox-image-container:not(.lightbox-thumbnail-container) img');
            return Boolean(overlay && img && img.complete && img.naturalWidth > 0 && !/127\\.0\\.0\\.1|localhost|wp-content/.test(img.getAttribute('src') || ''));
          })()`,
          10_000,
        );
        await sendKey(staticPage, 'Escape', 'Escape', 27);
        await staticPage.waitFor(
          'lightbox overlay closes on Escape',
          `!document.querySelector('.wp-lightbox-overlay.active')`,
          8_000,
        );

        // C5. Group 3 positive page (/sub/docs/boundaries/)
        await staticPage.navigate(`${subBase}/boundaries/`);
        await staticPage.waitFor(
          'static /sub/docs/boundaries/ loaded',
          `document.readyState === 'complete' && Boolean(document.querySelector('.wp-block-embed'))`,
          20_000,
        );
        const boundaryCheck = await staticPage.evaluate(() => ({
          embedHref: document.querySelector('.wp-block-embed a[href]')?.getAttribute('href') || null,
          embedIframes: document.querySelectorAll('.wp-block-embed iframe').length,
          embedScripts: document.querySelectorAll('.wp-block-embed script').length,
          authorText: (document.querySelector('.wp-block-post-author')?.textContent || '').trim(),
          authorNameText: (document.querySelector('.wp-block-post-author-name')?.textContent || '').trim(),
          gravatarImgs: Array.from(document.querySelectorAll('img')).filter((img) =>
            /gravatar\.com/i.test(`${img.getAttribute('src') || ''} ${img.getAttribute('srcset') || ''}`),
          ).length,
          hasCommentsCount: Boolean(document.querySelector('.wp-block-post-comments-count')),
          homeLinkHref: Array.from(document.querySelectorAll('a')).find((a) => (a.textContent || '').trim() === 'Back Home')?.getAttribute('href') || null,
        }));
        assert.equal(boundaryCheck.embedHref, 'https://example.org/gd33-static-talk');
        assert.equal(boundaryCheck.embedIframes, 0);
        assert.equal(boundaryCheck.embedScripts, 0);
        assert.ok(boundaryCheck.authorText.length > 0 && boundaryCheck.authorNameText.length > 0);
        assert.equal(boundaryCheck.gravatarImgs, 0);
        assert.equal(boundaryCheck.hasCommentsCount, true);
        assert.equal(boundaryCheck.homeLinkHref, '../');

        assertCleanBrowserSession(staticPage);
      } finally {
        await staticPage.close();
      }
    } finally {
      if (staticServer) await staticServer.close().catch(() => {});
      if (editB) await editB.stop().catch(() => {});
      if (editA) await editA.stop().catch(() => {});
      if (browser) await browser.close().catch(() => {});
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);

test(
  'GD-33 static boundaries: live-only forms/controls, remote RSS/Gravatar, unavailable archives/pagination, and DB-only ref detach diagnostics',
  { skip: GD29_SKIP_REASON, timeout: NEGATIVE_TIMEOUT_MS },
  async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'gd33-negative-boundaries-'));
    let reusable = null;

    try {
      // 1. Offline preflight: configured core/rss in Markdown + DB-only core/block & core/navigation ref detach guidance
      const offDir = path.join(workDir, 'offline');
      mkdirSync(path.join(offDir, 'docs', 'pages'), { recursive: true });
      writeFileSync(path.join(offDir, 'gutendocs.json'), JSON.stringify({ version: 1, title: 'GD33 Offline Neg' }));
      writeFileSync(
        path.join(offDir, 'docs', 'pages', 'index.md'),
        '---\ntitle: Home\n---\n\n<!-- wp:rss {"feedURL":"https://example.org/md-feed.xml"} /-->\n',
      );
      let startCalls = 0;
      await assert.rejects(
        () =>
          runBuild({
            config: loadConfig(offDir),
            stdout: null,
            startSession: async () => {
              startCalls += 1;
              throw new Error('must not start session');
            },
          }),
        (err) =>
          err instanceof BuildError &&
          err.stage === 'validate' &&
          /core\/rss/i.test(err.message) &&
          /ordinary link/i.test(err.hint || ''),
      );
      assert.equal(startCalls, 0);

      for (const [label, markup] of [
        ['core/block', '<!-- wp:block {"ref":42} /-->'],
        ['core/navigation with ref', '<!-- wp:navigation {"ref":99} /-->'],
      ]) {
        writeFileSync(path.join(offDir, 'docs', 'pages', 'index.md'), `---\ntitle: Home\n---\n\n${markup}\n`);
        const res = await checkProject(loadConfig(offDir));
        assert.equal(res.ok, false, `expected checkProject failure for ${label}`);
        assert.ok(
          res.errors.some(
            (e) =>
              e.code === 'roundtrip-mismatch' &&
              /Detach synced patterns and database references before saving/i.test(e.message),
          ),
          `expected detach guidance for ${label}, got: ${JSON.stringify(res.errors)}`,
        );
      }

      // 2. Single reusable live build-mode session for all FSE/rendered negative boundaries
      const negDir = path.join(workDir, 'live-neg');
      const themeDir = path.join(negDir, 'themes', 'neg-theme');
      mkdirSync(path.join(themeDir, 'templates'), { recursive: true });
      mkdirSync(path.join(negDir, 'docs', 'pages'), { recursive: true });
      mkdirSync(path.join(negDir, 'docs', 'posts'), { recursive: true });

      writeFileSync(
        path.join(negDir, 'gutendocs.json'),
        JSON.stringify({ version: 1, title: 'GD33 Neg Theme', theme: 'neg-theme' }),
      );
      writeFileSync(
        path.join(themeDir, 'style.css'),
        '/*\nTheme Name: GD33 Neg Theme\nText Domain: neg-theme\nVersion: 1.0.0\n*/\n',
      );
      writeFileSync(
        path.join(themeDir, 'theme.json'),
        JSON.stringify({ $schema: 'https://schemas.wp.org/wp/6.6/theme.json', version: 3 }, null, 2),
      );
      const minimalTpl = '<!-- wp:post-title {"level":1} /--><!-- wp:post-content /-->\n';
      const minimalTitleOnlyTpl = '<!-- wp:post-title {"level":1} /-->\n';
      const frontPagePath = path.join(themeDir, 'templates', 'front-page.html');
      const singlePath = path.join(themeDir, 'templates', 'single.html');
      writeFileSync(frontPagePath, minimalTpl);
      writeFileSync(singlePath, minimalTpl);
      writeFileSync(path.join(themeDir, 'templates', 'index.html'), minimalTpl);
      writeFileSync(path.join(themeDir, 'templates', 'page.html'), minimalTpl);

      writeFileSync(path.join(negDir, 'docs', 'pages', 'index.md'), '---\ntitle: Home\norder: 1\n---\n\nHome body.\n');
      writeFileSync(path.join(negDir, 'docs', 'pages', 'second.md'), '---\ntitle: Second\norder: 2\n---\n\nSecond body.\n');
      writeFileSync(
        path.join(negDir, 'docs', 'posts', 'sample.md'),
        [
          '---',
          'title: Sample Post',
          '---',
          '',
          'First page of post.',
          '',
          '<!-- wp:nextpage -->',
          '<!--nextpage-->',
          '<!-- /wp:nextpage -->',
          '',
          'Second page of post.',
          '',
        ].join('\n'),
      );

      const negConfig = loadConfig(negDir);
      const rawSession = await startPlaygroundSession({ config: negConfig, mode: 'build', includeDrafts: false });
      reusable = createReusableBuildSession(rawSession);

      const runNegCase = async (label, { frontPage = minimalTpl, single = minimalTitleOnlyTpl }, assertErr) => {
        writeAtomic(frontPagePath, frontPage);
        writeAtomic(singlePath, single);
        await assert.rejects(
          () => runBuild({ config: negConfig, startSession: async () => reusable, stdout: null, stderr: null }),
          (err) => {
            assert.ok(err instanceof BuildError, `${label}: expected BuildError, got ${err}`);
            console.log(
              `[gd33-neg:${label}] ${JSON.stringify({ stage: err.stage, target: err.target ?? null, message: err.message, hint: err.hint ?? null })}`,
            );
            assertErr(err);
            return true;
          },
          `expected ${label} to fail build cleanly`,
        );
      };

      // Probe core/nextpage rendering directly against live WP 7.2 first so we report exact behavior
      const nextpageProbe = await fetch(`${reusable.playgroundOrigin}/posts/sample/`);
      const nextpageHtml = await nextpageProbe.text();
      console.log(
        `[gd33-nextpage-wp72] status=${nextpageProbe.status} hasPage2Link=${/\/posts\/sample\/2\/|post-page-numbers/.test(nextpageHtml)}`,
      );
      if (/\/posts\/sample\/2\/|post-page-numbers/.test(nextpageHtml)) {
        await runNegCase('core/nextpage', { single: minimalTpl }, (err) => {
          assert.match(`${err.message}\n${err.hint || ''}`, /Unresolved internal link|archive\/pagination/i);
        });
      }

      // Live-only loginout link & login form
      await runNegCase(
        'core/loginout link',
        { frontPage: '<!-- wp:loginout /-->\n<!-- wp:post-title /-->\n' },
        (err) => assert.match(`${err.message}\n${err.hint || ''}`, /login|wp-login\.php/i),
      );
      await runNegCase(
        'core/loginout form',
        { frontPage: '<!-- wp:loginout {"displayLoginAsForm":true} /-->\n<!-- wp:post-title /-->\n' },
        (err) => assert.match(`${err.message}\n${err.hint || ''}`, /login|comment/i),
      );

      // Live-only comment form on single post + reply/edit controls
      await runNegCase(
        'core/post-comments-form',
        { single: '<!-- wp:post-title /-->\n<!-- wp:post-comments-form /-->\n' },
        (err) => assert.match(`${err.message}\n${err.hint || ''}`, /comment/i),
      );
      await runNegCase(
        'comment reply/edit links',
        {
          frontPage:
            '<!-- wp:html --><a class="comment-reply-link" href="#respond">Reply</a><a class="comment-edit-link" href="#comment-1">Edit</a><!-- /wp:html -->\n',
        },
        (err) => assert.match(`${err.message}\n${err.hint || ''}`, /comment/i),
      );

      // Remote core/rss inside FSE template
      await runNegCase(
        'core/rss in FSE template',
        { frontPage: '<!-- wp:rss {"feedURL":"https://example.org/template-feed.xml"} /-->\n' },
        (err) => {
          assert.match(err.message, /core\/rss/i);
          assert.match(err.hint || '', /ordinary link/i);
        },
      );

      // Standalone Gravatar core/avatar
      await runNegCase(
        'core/avatar gravatar',
        { frontPage: '<!-- wp:avatar {"userId":1} /-->\n<!-- wp:post-title /-->\n' },
        (err) => {
          assert.match(err.message, /External runtime dependency/i);
          assert.match(err.hint || '', /ordinary link/i);
        },
      );

      // Query-only pagination (?query-0-page=2)
      await runNegCase(
        'core/query-pagination (?query-0-page=2)',
        {
          frontPage: [
            '<!-- wp:query {"queryId":0,"query":{"perPage":1,"pages":0,"offset":0,"postType":"page","order":"asc","orderBy":"menu_order","inherit":false}} -->',
            '<div class="wp-block-query"><!-- wp:post-template --><!-- wp:post-title /--><!-- /wp:post-template -->',
            '<!-- wp:query-pagination --><!-- wp:query-pagination-next /--><!-- /wp:query-pagination --></div>',
            '<!-- /wp:query -->',
            '',
          ].join('\n'),
        },
        (err) => {
          assert.match(`${err.message}\n${err.target || ''}`, /query-\d+-page/i);
          assert.match(
            err.hint || '',
            /Link to (?:an existing published document route or relative \.md file|a published page),? or remove (?:unavailable|the) archive\/pagination controls?\./,
          );
        },
      );

      // Unavailable archive/taxonomy blocks
      await runNegCase(
        'core/categories',
        { frontPage: '<!-- wp:categories /-->\n<!-- wp:post-title /-->\n' },
        (err) => assert.match(`${err.message}\n${err.hint || ''}`, /Unresolved internal link|archive\/pagination/i),
      );
      await runNegCase(
        'core/archives',
        { frontPage: '<!-- wp:archives /-->\n<!-- wp:post-title /-->\n' },
        (err) => assert.match(`${err.message}\n${err.hint || ''}`, /Unresolved internal link|archive\/pagination/i),
      );
    } finally {
      if (reusable) await reusable.dispose().catch(() => {});
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);
