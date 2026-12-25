import assert from 'node:assert/strict';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { parseFragment } from 'parse5';
import { buildPostContent, discoverBlocks } from '../../src/blocks/index.js';
import { parseDocument, serializeDocument } from '../../src/content/index.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const MARKETING_BLOCKS_DIR = path.join(REPO_ROOT, 'public-docs', 'marketing', 'blocks');
const INSTALL_OPTION_DIR = path.join(MARKETING_BLOCKS_DIR, 'install-option');
const VIEW_SCRIPT_PATH = path.join(INSTALL_OPTION_DIR, 'view.js');
const STYLE_CSS_PATH = path.join(INSTALL_OPTION_DIR, 'style.css');
const BLOCK_JSON_PATH = path.join(INSTALL_OPTION_DIR, 'block.json');
const SIDE_CAR_PATH = path.join(INSTALL_OPTION_DIR, 'gutendocs.json');
const EDITOR_JS_PATH = path.join(INSTALL_OPTION_DIR, 'editor.js');

const CODE_VIEW_SCRIPT_PATH = path.join(REPO_ROOT, 'src', 'blocks', 'code', 'view.js');
const INSTALL_OPTION_VIEW_SOURCE = readFileSync(VIEW_SCRIPT_PATH, 'utf8');
const CODE_VIEW_SOURCE = readFileSync(CODE_VIEW_SCRIPT_PATH, 'utf8');
const registry = discoverBlocks({ blocks: MARKETING_BLOCKS_DIR });

const THREE_OS_FIXTURE = [
  '---',
  'title: Install',
  '---',
  '',
  ':::install-option {"slug":"macos","title":"macOS"}',
  'Install from the public GitHub source:',
  '',
  '```sh title="Terminal"',
  'curl -fsSL https://gutendocs.com/install.sh | bash',
  '```',
  '',
  '[View script](https://gutendocs.com/install.sh) or download and inspect it first.',
  ':::',
  '',
  ':::install-option {"slug":"linux","title":"Linux"}',
  'Install from the public GitHub source:',
  '',
  '```sh title="Terminal"',
  'curl -fsSL https://gutendocs.com/install.sh | bash',
  '```',
  '',
  '[View script](https://gutendocs.com/install.sh) or download and inspect it first.',
  ':::',
  '',
  ':::install-option {"slug":"windows","title":"Windows"}',
  'Native Windows verification is pending. Install prerequisites manually before running the CLI.',
  ':::',
  '',
].join('\n');

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function collectFilesRecursive(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = lstatSync(full);
    out.push({ path: full, stat: st });
    if (st.isDirectory()) {
      out.push(...collectFilesRecursive(full));
    }
  }
  return out;
}

function createLiveDom(
  html,
  { readyState = 'complete', direction = 'ltr', navigator, execCommand, scripts = ['install-option'] } = {},
) {
  const fragment = parseFragment(html);

  const docListeners = new Map();
  let activeElement = null;
  let lastReset = null;
  const document = {
    nodeType: 9,
    nodeName: '#document',
    readyState,
    childNodes: [],
    parentNode: null,
    get activeElement() {
      return activeElement;
    },
    set activeElement(node) {
      activeElement = node;
    },
    execCommand,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchDocumentEvent(type) {
      for (const fn of docListeners.get(type) ?? []) {
        fn({ type, target: document });
      }
    },
  };

  function makeNode(raw) {
    const node = raw;
    if (!Array.isArray(node.childNodes)) node.childNodes = [];
    const attrs = new Map((node.attrs ?? []).map(({ name, value }) => [name, value]));
    const listeners = new Map();
    const isText = node.nodeName === '#text';
    const isComment = node.nodeName === '#comment';
    const isElement = Boolean(node.tagName);

    const matchSimple = (sel) => {
      if (!isElement) return false;
      if (sel === 'pre > code') {
        return node.tagName === 'code' && node.parentNode?.tagName === 'pre';
      }
      if (sel.startsWith('.')) {
        return (attrs.get('class') ?? '').split(/\s+/).filter(Boolean).includes(sel.slice(1));
      }
      const attrMatch = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(sel);
      if (attrMatch) {
        const [, key, val] = attrMatch;
        return attrs.has(key) && (val === undefined || attrs.get(key) === val);
      }
      return node.tagName === sel.toLowerCase();
    };

    const liveDescendants = () => {
      const list = [];
      for (const child of node.childNodes) {
        list.push(child);
        if (child.childNodes?.length) {
          list.push(...child._allDescendants());
        }
      }
      return list;
    };

    const detach = (child) => {
      if (!child.parentNode) return;
      const siblings = child.parentNode.childNodes;
      const idx = siblings.indexOf(child);
      if (idx >= 0) siblings.splice(idx, 1);
      child.parentNode = null;
    };

    node.nodeType = isText ? 3 : isComment ? 8 : isElement ? 1 : 11;
    node.style = {};
    node._allDescendants = liveDescendants;
    node.matches = matchSimple;
    node.getAttribute = (key) => (attrs.has(key) ? attrs.get(key) : null);
    node.setAttribute = (key, value) => {
      const str = String(value);
      attrs.set(key, str);
      if (key === 'hidden') node._hidden = true;
    };
    node.removeAttribute = (key) => {
      attrs.delete(key);
      if (key === 'hidden') node._hidden = false;
    };
    node.appendChild = (child) => {
      detach(child);
      child.parentNode = node;
      node.childNodes.push(child);
      return child;
    };
    node.insertBefore = (child, ref) => {
      detach(child);
      child.parentNode = node;
      if (!ref) {
        node.childNodes.push(child);
        return child;
      }
      const idx = node.childNodes.indexOf(ref);
      if (idx < 0) node.childNodes.push(child);
      else node.childNodes.splice(idx, 0, child);
      return child;
    };
    node.removeChild = (child) => {
      const idx = node.childNodes.indexOf(child);
      if (idx >= 0) {
        node.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    };
    node.closest = (sel) => {
      let cur = node;
      while (cur) {
        if (cur.matches?.(sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    };
    node.querySelectorAll = (sel) => liveDescendants().filter((d) => d.matches?.(sel));
    node.querySelector = (sel) => liveDescendants().find((d) => d.matches?.(sel)) ?? null;
    node.addEventListener = (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    };
    node.focus = () => {
      activeElement = node;
    };
    node.select = () => {};
    node.setSelectionRange = () => {};
    node.emit = async (type, extra = {}) => {
      let stopped = false;
      let defaultPrevented = false;
      const event = {
        type,
        target: extra.target ?? node,
        key: extra.key,
        repeat: Boolean(extra.repeat),
        preventDefault() {
          defaultPrevented = true;
        },
        stopPropagation() {
          stopped = true;
        },
      };
      let cur = node;
      let lastResult;
      while (cur) {
        const list = cur._listeners?.get(type) ?? [];
        for (const fn of list) {
          lastResult = await fn(event);
        }
        if (stopped) break;
        cur = cur.parentNode;
      }
      return { defaultPrevented, stopped, lastResult };
    };
    node._listeners = listeners;
    node._hidden = attrs.has('hidden');

    Object.defineProperty(node, 'hidden', {
      configurable: true,
      get() {
        return Boolean(node._hidden);
      },
      set(v) {
        node._hidden = Boolean(v);
        if (v) attrs.set('hidden', '');
        else attrs.delete('hidden');
      },
    });
    Object.defineProperty(node, 'children', {
      configurable: true,
      get() {
        return node.childNodes.filter((c) => Boolean(c.tagName));
      },
    });
    Object.defineProperty(node, 'nextSibling', {
      configurable: true,
      get() {
        if (!node.parentNode) return null;
        const idx = node.parentNode.childNodes.indexOf(node);
        return idx >= 0 ? (node.parentNode.childNodes[idx + 1] ?? null) : null;
      },
    });
    Object.defineProperty(node, 'textContent', {
      configurable: true,
      get() {
        if (isText) return node.value ?? '';
        return node.childNodes.map((c) => c.textContent).join('');
      },
      set(text) {
        if (isText) {
          node.value = String(text);
          return;
        }
        const str = String(text);
        if (!str) {
          node.childNodes = [];
        } else {
          const textNode = makeNode({ nodeName: '#text', value: str, parentNode: node });
          node.childNodes = [textNode];
        }
      },
    });

    for (const child of node.childNodes) {
      child.parentNode = node;
      makeNode(child);
    }
    return node;
  }

  const bodyEl = makeNode({ tagName: 'body', nodeName: 'body', attrs: [], childNodes: fragment.childNodes });
  bodyEl.parentNode = document;
  document.body = bodyEl;
  document.childNodes = [bodyEl];
  document.querySelectorAll = (sel) => bodyEl.querySelectorAll(sel);
  document.querySelector = (sel) => bodyEl.querySelector(sel);
  document.createElement = (tag) =>
    makeNode({ tagName: tag.toLowerCase(), nodeName: tag.toLowerCase(), attrs: [], childNodes: [] });
  document.createTextNode = (value) => makeNode({ nodeName: '#text', value: String(value) });

  const timers = [];
  const windowObj = {
    getComputedStyle: () => ({ direction }),
  };
  const sandbox = {
    document,
    window: windowObj,
    navigator,
    setTimeout(fn) {
      timers.push(fn);
      lastReset = fn;
      return timers.length;
    },
    clearTimeout() {},
  };

  function runScript(kind) {
    if (kind === 'code') {
      runInNewContext(CODE_VIEW_SOURCE, sandbox, { filename: CODE_VIEW_SCRIPT_PATH });
    } else {
      runInNewContext(INSTALL_OPTION_VIEW_SOURCE, sandbox, { filename: VIEW_SCRIPT_PATH });
    }
  }

  for (const kind of scripts) {
    runScript(kind);
  }

  return {
    document,
    body: bodyEl,
    timers,
    runScript,
    runTimer: () => {
      assert.equal(typeof lastReset, 'function', 'expected copy reset timer to be scheduled');
      lastReset();
    },
  };
}

function renderFixture(markdown = THREE_OS_FIXTURE) {
  const doc = parseDocument(Buffer.from(markdown), registry);
  assert.equal(serializeDocument(doc).toString('utf8'), markdown, 'directive markdown must round-trip byte-identically');
  // Simulate WordPress do_blocks() stripping Gutenberg block delimiter comments.
  return buildPostContent(doc, { blocks: registry.blocks }).replace(/<!--\s*\/?wp:[^>]*-->/g, '');
}

// 1. Block metadata, sidecar, asset hygiene, and CSS safety
test('install-option block metadata, sidecar, registration, hygiene, and CSS safety rules', () => {
  const blockMeta = JSON.parse(readFileSync(BLOCK_JSON_PATH, 'utf8'));
  const sidecar = JSON.parse(readFileSync(SIDE_CAR_PATH, 'utf8'));
  const css = readFileSync(STYLE_CSS_PATH, 'utf8');
  const cssCode = stripCssComments(css);
  const editorJs = readFileSync(EDITOR_JS_PATH, 'utf8');

  assert.equal(blockMeta.apiVersion, 3);
  assert.equal(blockMeta.name, 'gutendocs/install-option');
  assert.deepEqual(blockMeta.attributes.slug.enum, ['macos', 'linux', 'windows']);
  assert.equal(blockMeta.attributes.title.type, 'string');
  assert.equal(blockMeta.editorScript, 'file:./editor.js');
  assert.equal(blockMeta.style, 'file:./style.css');
  assert.equal(blockMeta.viewScript, 'file:./view.js');

  assert.equal(sidecar.directive, 'install-option');
  assert.deepEqual(sidecar.required, ['slug', 'title']);
  assert.equal(sidecar.render.tag, 'section');
  assert.equal(sidecar.render.className, 'gd-install-option');
  assert.deepEqual(sidecar.render.text, { tag: 'h3', attribute: 'title' });
  assert.deepEqual(sidecar.render.data, { os: 'slug' });

  assert.ok(registry.blocks.has('gutendocs/install-option'));
  assert.ok(registry.blocks.has('gutendocs/code'));

  const files = collectFilesRecursive(INSTALL_OPTION_DIR);
  for (const item of files) {
    assert.equal(item.stat.isSymbolicLink(), false, `symlink forbidden in install-option: ${item.path}`);
    assert.equal(/\.php$/i.test(item.path), false, `PHP forbidden in install-option: ${item.path}`);
  }
  assert.equal(/https?:\/\//.test(editorJs), false, 'editor.js must not reference external runtime assets');
  assert.equal(/https?:\/\//.test(INSTALL_OPTION_VIEW_SOURCE), false, 'view.js must not reference external runtime assets');

  // CSS safety: zero > child combinators, zero external URLs/imports, GD-39 resets, narrow viewport rules
  assert.equal(cssCode.includes('>'), false, 'style.css must have zero > child combinators');
  assert.equal(/\burl\s*\(/i.test(cssCode), false, 'style.css must not use url(...)');
  assert.equal(/@import\b/i.test(cssCode), false, 'style.css must not use @import');
  assert.match(cssCode, /\.gd-install-option\[hidden\]\s*\{[^}]*display:\s*none/s);
  assert.match(cssCode, /\.gd-install-option\s+\.gd-code__copy\s*\{[^}]*display:\s*none/s);
  assert.match(cssCode, /\.gd-install-option\[data-gd-install-js='true'\]\s+\.gd-code__copy[\s\S]*?display:\s*inline-flex/);
  assert.match(
    cssCode,
    /\.gd-landing-home\s+\.gd-landing-prose\s+\.gd-install-option\s+p:first-of-type,\s*\.gd-landing-home\s+\.gd-landing-prose\s+\.gd-install-option\s+p:nth-of-type\(2\)\s*\{[^}]*font-size:\s*inherit[^}]*line-height:\s*inherit[^}]*color:\s*inherit/s,
  );
  assert.match(
    cssCode,
    /\.gd-landing-home\s+\.gd-landing-prose\s+\.gd-install-option\s+p:last-child\s*\{[^}]*margin-bottom:\s*0/s,
  );
  assert.match(
    cssCode,
    /\.gd-landing-home\s+\.gd-landing-prose\s+\.gd-install-option\s+p:nth-of-type\(2\)\s+a\s*\{[^}]*display:\s*inline[^}]*border:\s*0[^}]*box-shadow:\s*none[^}]*background-color:\s*transparent[^}]*padding:\s*0/s,
  );
  assert.match(
    cssCode,
    /\.gd-landing-home\s+\.gd-landing-prose\s+\.gd-install-option\s+p:nth-of-type\(2\)\s+a:hover\s*\{[^}]*background-color:\s*transparent/s,
  );
  assert.match(cssCode, /\.gd-install-option\s+\.gd-code__pre\s*\{[^}]*white-space:\s*pre-wrap[^}]*overflow-wrap:\s*anywhere[^}]*user-select:\s*text/s);
  assert.match(cssCode, /\.gd-install-option\s+\.gd-code__body\s*\{[^}]*white-space:\s*pre-wrap[^}]*overflow-wrap:\s*anywhere[^}]*user-select:\s*text/s);
  assert.match(cssCode, /@media\s*\(max-width:\s*26rem\)/);
  assert.match(cssCode, /\.gd-install-tabs__tab:focus-visible\s*\{[^}]*outline:/s);
  assert.match(cssCode, /\.gd-install-option:focus-visible[\s\S]*?\{[^}]*outline:/s);
  assert.match(cssCode, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  // No overflow: hidden or wide fixed min-width on tablist/option containers (breaks 320px/390px viewports).
  assert.equal(/\.gd-install-(?:tabs__list|option)\s*\{[^}]*overflow\s*:\s*hidden/s.test(cssCode), false);
  for (const m of cssCode.matchAll(/min-width\s*:\s*(\d+(?:\.\d+)?)(px|rem)/g)) {
    const px = m[2] === 'rem' ? Number(m[1]) * 16 : Number(m[1]);
    assert.ok(px <= 320, `min-width ${m[1]}${m[2]} exceeds 320px mobile viewport`);
  }
});

// 2. Real Markdown -> Gutenberg HTML zero-JS static output & validation
test('install-option static HTML exposes all three OS sections with zero hidden attributes and rejects invalid attrs', () => {
  const html = renderFixture();
  const frag = parseFragment(html);
  const sections = [];
  const walk = (node) => {
    if (node.tagName === 'section') sections.push(node);
    const attrs = new Map((node.attrs ?? []).map((a) => [a.name, a.value]));
    assert.equal(attrs.has('hidden'), false, `static HTML must not contain hidden attribute on <${node.tagName}>`);
    assert.notEqual(attrs.get('aria-hidden'), 'true', `static HTML must not contain aria-hidden="true" on <${node.tagName}>`);
    assert.notEqual(attrs.get('role'), 'tablist', 'static HTML must not pre-render JS tablist');
    assert.notEqual(attrs.get('role'), 'tab', 'static HTML must not pre-render JS tabs');
    for (const child of node.childNodes ?? []) walk(child);
  };
  walk(frag);

  assert.equal(sections.length, 3);
  assert.deepEqual(
    sections.map((s) => s.attrs.find((a) => a.name === 'data-os')?.value),
    ['macos', 'linux', 'windows'],
  );
  assert.deepEqual(
    sections.map((s) => s.childNodes.find((c) => c.tagName === 'h3')?.childNodes[0]?.value),
    ['macOS', 'Linux', 'Windows'],
  );

  // Exact verbatim command inside <code> with no prompt prefix or Copy text
  assert.match(html, /<code[^>]*>curl -fsSL https:\/\/gutendocs\.com\/install\.sh \| bash<\/code>/);

  // Invalid slug and missing title fail parseDocument validation
  assert.throws(
    () => parseDocument(Buffer.from('---\ntitle: Bad\n---\n\n:::install-option {"slug":"freebsd","title":"FreeBSD"}\nx\n:::\n'), registry),
  );
  assert.throws(
    () => parseDocument(Buffer.from('---\ntitle: Bad\n---\n\n:::install-option {"slug":"linux"}\nx\n:::\n'), registry),
  );
});

// 3. node:vm live DOM harness (view.js alone, zero docs client JS)
test('install-option view.js upgrades adjacent sections into compact tablist without reordering DOM or stealing focus', () => {
  const html = renderFixture();
  const { document } = createLiveDom(html, {
    readyState: 'loading',
    navigator: { platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Gecko/20100101 Firefox/132.0', maxTouchPoints: 0 },
  });

  // Deferred until DOMContentLoaded when readyState is 'loading'
  assert.equal(document.querySelector('[role="tablist"]'), null);
  document.dispatchDocumentEvent('DOMContentLoaded');

  const tablist = document.querySelector('[role="tablist"]');
  assert.ok(tablist, 'expected tablist inserted on DOMContentLoaded');
  assert.equal(tablist.getAttribute('aria-label'), 'Operating system');
  assert.equal(tablist.getAttribute('data-pagefind-ignore'), '');

  const sections = document.querySelectorAll('.gd-install-option');
  assert.deepEqual(sections.map((s) => s.getAttribute('data-os')), ['macos', 'linux', 'windows']);
  assert.equal(tablist.nextSibling, sections[0], 'tablist must be inserted immediately before first section');

  const tabs = tablist.querySelectorAll('[role="tab"]');
  assert.deepEqual(tabs.map((t) => t.textContent), ['macOS', 'Linux', 'Windows']);
  for (let i = 0; i < 3; i++) {
    assert.equal(tabs[i].getAttribute('aria-controls'), sections[i].getAttribute('id'));
    assert.equal(sections[i].getAttribute('aria-labelledby'), tabs[i].getAttribute('id'));
    assert.equal(sections[i].getAttribute('role'), 'tabpanel');
    assert.equal(sections[i].getAttribute('data-gd-install-js'), 'true');
  }

  // Confident Linux desktop pre-selected without moving focus
  assert.equal(document.activeElement, null, 'init must not steal focus');
  assert.deepEqual(tabs.map((t) => t.getAttribute('aria-selected')), ['false', 'true', 'false']);
  assert.deepEqual(tabs.map((t) => t.getAttribute('tabindex')), ['-1', '0', '-1']);
  assert.deepEqual(sections.map((s) => s.hidden), [true, false, true]);
  assert.equal(tabs[1].getAttribute('data-gd-suggested'), 'true');
  assert.equal(sections[1].getAttribute('data-gd-suggested'), 'true');
  const badge = sections[1].querySelector('[data-gd-suggested-badge]');
  assert.ok(badge);
  assert.equal(badge.textContent, 'Suggested');
  assert.equal(badge.getAttribute('data-pagefind-ignore'), '');

  // Standalone non-adjacent single option must NOT create a 1-tab tablist
  const singleHtml = renderFixture([
    '---',
    'title: Single',
    '---',
    '',
    ':::install-option {"slug":"linux","title":"Linux"}',
    '```sh',
    'curl -fsSL https://gutendocs.com/install.sh | bash',
    '```',
    ':::',
    '',
  ].join('\n'));
  const single = createLiveDom(singleHtml, {
    navigator: { platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' },
  });
  assert.equal(single.document.querySelector('[role="tablist"]'), null);
  assert.equal(single.document.querySelector('.gd-install-option').getAttribute('data-gd-suggested'), 'true');

  // Non-adjacent options separated by a paragraph must NOT merge into one tablist
  const separatedHtml = renderFixture([
    '---',
    'title: Separated',
    '---',
    '',
    ':::install-option {"slug":"macos","title":"macOS"}',
    'A',
    ':::',
    '',
    'Between options.',
    '',
    ':::install-option {"slug":"linux","title":"Linux"}',
    'B',
    ':::',
    '',
  ].join('\n'));
  const separated = createLiveDom(separatedHtml, { navigator: undefined });
  assert.equal(separated.document.querySelector('[role="tablist"]'), null);

  // Raw Gutenberg output with #comment delimiters between adjacent install-option sections still groups cleanly
  const rawDoc = parseDocument(Buffer.from(THREE_OS_FIXTURE), registry);
  const rawHtmlWithComments = buildPostContent(rawDoc, { blocks: registry.blocks });
  assert.match(rawHtmlWithComments, /<!--\s*\/wp:gutendocs\/install-option\s*-->/);
  const commented = createLiveDom(rawHtmlWithComments, { navigator: undefined });
  assert.equal(commented.document.querySelectorAll('[role="tablist"]').length, 1);
  assert.equal(commented.document.querySelectorAll('[role="tab"]').length, 3);
});

test('install-option view.js progressive OS detection matrix handles desktop, mobile, iPadOS, ambiguous, and absent navigator', () => {
  const html = renderFixture();
  const cases = [
    {
      name: 'desktop macOS',
      nav: { platform: 'MacIntel', maxTouchPoints: 0, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5)' },
      selected: 'macos',
      suggested: true,
    },
    {
      name: 'desktop Linux',
      nav: { platform: 'Linux x86_64', maxTouchPoints: 0, userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' },
      selected: 'linux',
      suggested: true,
    },
    {
      name: 'desktop Windows',
      nav: {
        platform: 'Win32',
        maxTouchPoints: 0,
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        userAgentData: { platform: 'Windows', mobile: false },
      },
      selected: 'windows',
      suggested: true,
    },
    {
      name: 'iPhone mobile',
      nav: { platform: 'iPhone', maxTouchPoints: 5, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' },
      selected: 'macos',
      suggested: false,
    },
    {
      name: 'Android mobile',
      nav: { platform: 'Linux armv8l', maxTouchPoints: 5, userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8)' },
      selected: 'macos',
      suggested: false,
    },
    {
      name: 'uaData mobile true',
      nav: { platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', userAgentData: { platform: 'Linux', mobile: true } },
      selected: 'macos',
      suggested: false,
    },
    {
      name: 'desktop-mode iPadOS',
      nav: { platform: 'MacIntel', maxTouchPoints: 5, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
      selected: 'macos',
      suggested: false,
    },
    {
      name: 'ChromeOS',
      nav: { platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0)' },
      selected: 'macos',
      suggested: false,
    },
    {
      name: 'FreeBSD',
      nav: { platform: 'FreeBSD amd64', userAgent: 'Mozilla/5.0 (X11; FreeBSD amd64)' },
      selected: 'macos',
      suggested: false,
    },
    {
      name: 'conflicting platform vs UA',
      nav: { platform: 'Win32', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5)' },
      selected: 'macos',
      suggested: false,
    },
    {
      name: 'absent navigator',
      nav: undefined,
      selected: 'macos',
      suggested: false,
    },
    {
      name: 'empty navigator object',
      nav: {},
      selected: 'macos',
      suggested: false,
    },
    {
      name: 'userAgentData disagrees with platform',
      nav: { platform: 'MacIntel', maxTouchPoints: 0, userAgentData: { platform: 'Linux', mobile: false } },
      selected: 'macos',
      suggested: false,
    },
    {
      name: 'mixed Windows and Linux UA (WSL)',
      nav: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Linux x86_64)' },
      selected: 'macos',
      suggested: false,
    },
    {
      name: 'Windows Phone mobile',
      nav: { platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows Phone 10.0; Android 6.0.1)' },
      selected: 'macos',
      suggested: false,
    },
    {
      name: 'userAgentData-only desktop Windows',
      nav: { userAgentData: { platform: 'Windows', mobile: false } },
      selected: 'windows',
      suggested: true,
    },
    {
      name: 'MacIntel with maxTouchPoints 1 stays desktop macOS',
      nav: { platform: 'MacIntel', maxTouchPoints: 1, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5)' },
      selected: 'macos',
      suggested: true,
    },
  ];

  for (const tc of cases) {
    const { document } = createLiveDom(html, { navigator: tc.nav });
    const tabs = document.querySelectorAll('[role="tab"]');
    const sections = document.querySelectorAll('.gd-install-option');
    const selectedTab = tabs.find((t) => t.getAttribute('aria-selected') === 'true');
    assert.equal(selectedTab.getAttribute('data-os'), tc.selected, `${tc.name} selected tab mismatch`);
    assert.equal(document.activeElement, null, `${tc.name} must not steal focus`);
    const suggestedCount = document.querySelectorAll('[data-gd-suggested="true"]').length;
    const badgeCount = document.querySelectorAll('[data-gd-suggested-badge]').length;
    if (tc.suggested) {
      assert.equal(suggestedCount, 2, `${tc.name} expected suggested attr on tab and section`);
      assert.equal(badgeCount, 1, `${tc.name} expected Suggested badge`);
    } else {
      assert.equal(suggestedCount, 0, `${tc.name} must not mark any OS as suggested`);
      assert.equal(badgeCount, 0, `${tc.name} must not render Suggested badge`);
    }
    assert.deepEqual(
      sections.map((s) => !s.hidden),
      sections.map((s) => s.getAttribute('data-os') === tc.selected),
      `${tc.name} panel visibility mismatch`,
    );
  }
});

test('install-option view.js supports click, LTR/RTL arrow wrapping, Home/End, roving tabindex, unique IDs, and idempotent re-init', async () => {
  const html = renderFixture();

  // LTR
  {
    const { document, runScript } = createLiveDom(html, { navigator: undefined });
    const tabs = document.querySelectorAll('[role="tab"]');
    const panels = document.querySelectorAll('[role="tabpanel"]');
    const allIds = [...tabs, ...panels].map((el) => el.getAttribute('id'));
    assert.equal(new Set(allIds).size, allIds.length, 'tab and panel IDs must be globally unique');

    // Re-running view.js must be idempotent (no duplicate tablist).
    runScript('install-option');
    assert.equal(document.querySelectorAll('[role="tablist"]').length, 1);

    const assertSelected = (idx, label) => {
      assert.deepEqual(
        tabs.map((t) => t.getAttribute('aria-selected')),
        [0, 1, 2].map((i) => (i === idx ? 'true' : 'false')),
        `${label} aria-selected mismatch`,
      );
      assert.deepEqual(
        tabs.map((t) => t.getAttribute('tabindex')),
        [0, 1, 2].map((i) => (i === idx ? '0' : '-1')),
        `${label} tabindex mismatch`,
      );
      assert.deepEqual(
        panels.map((p) => p.hidden),
        [0, 1, 2].map((i) => i !== idx),
        `${label} panel hidden mismatch`,
      );
    };

    await tabs[2].emit('click');
    assertSelected(2, 'click tab 2');

    const wrapRight = await tabs[2].emit('keydown', { key: 'ArrowRight' });
    assert.equal(wrapRight.defaultPrevented, true);
    assert.equal(document.activeElement, tabs[0]);
    assertSelected(0, 'ArrowRight wrap 2->0');

    const wrapLeft = await tabs[0].emit('keydown', { key: 'ArrowLeft' });
    assert.equal(wrapLeft.defaultPrevented, true);
    assert.equal(document.activeElement, tabs[2]);
    assertSelected(2, 'ArrowLeft wrap 0->2');

    const homeEvt = await tabs[2].emit('keydown', { key: 'Home' });
    assert.equal(homeEvt.defaultPrevented, true);
    assert.equal(document.activeElement, tabs[0]);
    assertSelected(0, 'Home');

    const endEvt = await tabs[0].emit('keydown', { key: 'End' });
    assert.equal(endEvt.defaultPrevented, true);
    assert.equal(document.activeElement, tabs[2]);
    assertSelected(2, 'End');

    // Unhandled keys must NOT call preventDefault().
    for (const key of ['Tab', 'Enter', 'ArrowDown']) {
      const evt = await tabs[2].emit('keydown', { key });
      assert.equal(evt.defaultPrevented, false, `key ${key} must not call preventDefault()`);
    }
  }

  // Multiple adjacent groups get distinct IDs
  {
    const multiHtml = renderFixture([
      '---',
      'title: Multi',
      '---',
      '',
      ':::install-option {"slug":"macos","title":"macOS"}',
      'A1',
      ':::',
      ':::install-option {"slug":"linux","title":"Linux"}',
      'B1',
      ':::',
      '',
      'Separator paragraph.',
      '',
      ':::install-option {"slug":"macos","title":"macOS"}',
      'A2',
      ':::',
      ':::install-option {"slug":"windows","title":"Windows"}',
      'C2',
      ':::',
      '',
    ].join('\n'));
    const { document } = createLiveDom(multiHtml, { navigator: undefined });
    assert.equal(document.querySelectorAll('[role="tablist"]').length, 2);
    const ids = [...document.querySelectorAll('[role="tab"]'), ...document.querySelectorAll('[role="tabpanel"]')].map((el) => el.getAttribute('id'));
    assert.equal(new Set(ids).size, ids.length, 'multiple groups must have globally unique IDs');
  }

  // RTL
  {
    const { document } = createLiveDom(html, { direction: 'rtl', navigator: undefined });
    const tabs = document.querySelectorAll('[role="tab"]');
    const panels = document.querySelectorAll('[role="tabpanel"]');
    await tabs[0].emit('keydown', { key: 'ArrowRight' });
    assert.equal(document.activeElement, tabs[2], 'RTL ArrowRight moves backward');
    assert.deepEqual(tabs.map((t) => t.getAttribute('aria-selected')), ['false', 'false', 'true']);
    assert.deepEqual(panels.map((p) => p.hidden), [true, true, false]);
    await tabs[2].emit('keydown', { key: 'ArrowLeft' });
    assert.equal(document.activeElement, tabs[0], 'RTL ArrowLeft moves forward');
    assert.deepEqual(tabs.map((t) => t.getAttribute('aria-selected')), ['true', 'false', 'false']);
    assert.deepEqual(panels.map((p) => p.hidden), [false, true, true]);
  }
});

test('install-option view.js copy controls copy verbatim command, support keyboard, ignore repeat, fallback, and coordinate with code/view.js', async () => {
  const html = renderFixture();
  const expectedCmd = 'curl -fsSL https://gutendocs.com/install.sh | bash';

  // Primary navigator.clipboard success + click/Enter/Space/repeat + timer reset
  {
    const copied = [];
    const { document, runTimer } = createLiveDom(html, {
      navigator: { clipboard: { async writeText(text) { copied.push(text); } } },
    });
    const section = document.querySelector('.gd-install-option');
    const button = section.querySelector('[data-gd-copy]');
    const status = section.querySelector('[role="status"]');

    await button.emit('click');
    assert.deepEqual(copied, [expectedCmd]);
    assert.equal(button.textContent, 'Copied!');
    assert.equal(button.getAttribute('data-copied'), 'true');
    assert.equal(status.textContent, 'Copied to clipboard.');
    runTimer();
    assert.equal(button.textContent, 'Copy');
    assert.equal(button.getAttribute('data-copied'), null);
    assert.equal(status.textContent, '');

    const repeatEvt = await button.emit('keydown', { key: 'Enter', repeat: true });
    assert.equal(repeatEvt.defaultPrevented, false);
    assert.equal(copied.length, 1, 'repeated keydown must not trigger copy');

    const enterEvt = await button.emit('keydown', { key: 'Enter' });
    assert.equal(enterEvt.defaultPrevented, true);
    const spaceEvt = await button.emit('keydown', { key: ' ' });
    assert.equal(spaceEvt.defaultPrevented, true);
    assert.deepEqual(copied, [expectedCmd, expectedCmd, expectedCmd]);
  }

  // Dual-script coexistence: both load orders produce ONE writeText and ONE timer per click
  for (const scripts of [['code', 'install-option'], ['install-option', 'code']]) {
    const copied = [];
    const { document, timers } = createLiveDom(html, {
      scripts,
      navigator: { clipboard: { async writeText(text) { copied.push(text); } } },
    });
    const button = document.querySelector('.gd-install-option').querySelector('[data-gd-copy]');
    await button.emit('click');
    assert.deepEqual(copied, [expectedCmd], `load order ${scripts.join(' -> ')} must bind copy once`);
    assert.equal(timers.length, 1, `load order ${scripts.join(' -> ')} must schedule one reset timer`);
  }

  // Multiline command with &&, quotes, $, and HTML-escaped characters copied verbatim
  {
    const rawCmd = 'GUTENDOCS_COMMIT="abc" curl -fsSL https://gutendocs.com/install.sh | bash && echo "$HOME" <ok> & done';
    const richHtml = renderFixture([
      '---',
      'title: Special',
      '---',
      '',
      ':::install-option {"slug":"linux","title":"Linux"}',
      '```sh title="Terminal"',
      rawCmd,
      '```',
      ':::',
      '',
    ].join('\n'));
    const copied = [];
    const { document } = createLiveDom(richHtml, {
      navigator: { clipboard: { async writeText(text) { copied.push(text); } } },
    });
    await document.querySelector('[data-gd-copy]').emit('click');
    assert.deepEqual(copied, [rawCmd]);
  }

  // Switching to Linux tab reveals the Linux panel and clicking Copy copies verbatim command
  {
    const copied = [];
    const { document } = createLiveDom(html, {
      navigator: { clipboard: { async writeText(text) { copied.push(text); } } },
    });
    const tabs = document.querySelectorAll('[role="tab"]');
    const panels = document.querySelectorAll('[role="tabpanel"]');
    await tabs[1].emit('click');
    assert.equal(tabs[1].getAttribute('aria-selected'), 'true');
    assert.equal(panels[0].hidden, true);
    assert.equal(panels[1].hidden, false);
    const linuxBtn = panels[1].querySelector('[data-gd-copy]');
    const linuxStatus = panels[1].querySelector('[role="status"]');
    await linuxBtn.emit('click');
    assert.deepEqual(copied, [expectedCmd]);
    assert.equal(linuxBtn.textContent, 'Copied!');
    assert.equal(linuxStatus.textContent, 'Copied to clipboard.');
  }

  // Undefined navigator.clipboard falls back directly to execCommand('copy') with exact textarea value
  {
    let execCalled = 0;
    let textareaValue = null;
    const { document } = createLiveDom(html, {
      navigator: {},
      execCommand(cmd) {
        assert.equal(cmd, 'copy');
        textareaValue = document.querySelector('textarea')?.value ?? null;
        execCalled++;
        return true;
      },
    });
    await document.querySelector('[data-gd-copy]').emit('click');
    assert.equal(execCalled, 1);
    assert.equal(textareaValue, expectedCmd);
  }

  // Clipboard rejection falls back to document.execCommand('copy') with exact textarea value and restores focus
  {
    let execCalled = 0;
    let textareaValue = null;
    const { document } = createLiveDom(html, {
      navigator: { clipboard: { async writeText() { throw new Error('denied'); } } },
      execCommand(cmd) {
        assert.equal(cmd, 'copy');
        textareaValue = document.querySelector('textarea')?.value ?? null;
        execCalled++;
        return true;
      },
    });
    const button = document.querySelector('[data-gd-copy]');
    const status = document.querySelector('[role="status"]');
    button.focus();
    await button.emit('click');
    assert.equal(execCalled, 1);
    assert.equal(textareaValue, expectedCmd);
    assert.equal(button.textContent, 'Copied!');
    assert.equal(status.textContent, 'Copied to clipboard.');
    assert.equal(document.activeElement, button, 'fallback copy must restore previous activeElement');
    assert.equal(document.querySelector('textarea'), null, 'fallback textarea must be removed');
  }

  // Both clipboard API and execCommand fail
  {
    const { document, runTimer } = createLiveDom(html, {
      navigator: { clipboard: { async writeText() { throw new Error('denied'); } } },
      execCommand: () => false,
    });
    const button = document.querySelector('[data-gd-copy]');
    const status = document.querySelector('[role="status"]');
    await button.emit('click');
    assert.equal(button.textContent, 'Copy failed');
    assert.equal(button.getAttribute('data-copy-error'), 'true');
    assert.equal(status.textContent, 'Copy failed.');
    runTimer();
    assert.equal(button.textContent, 'Copy');
    assert.equal(button.getAttribute('data-copy-error'), null);
    assert.equal(status.textContent, '');
  }
});

// 4. Cross-surface consistency & PM Windows gate
test('public docs, README, SKILL, and changelog obey Windows gate, policy rules, and link consistency', () => {
  const surfaces = [
    'README.md',
    'public-docs/marketing/docs/pages/index.md',
    'public-docs/docs/docs/pages/getting-started/index.md',
    'public-docs/docs/docs/pages/getting-started/cli-reference.md',
    'public-docs/docs/docs/pages/changelog/index.md',
    'skills/gutendocs/SKILL.md',
  ];

  // Broadened gate catching piped, parenthesized, multiline, backtick-continued, and DownloadString patterns.
  const psOneLinerPattern =
    /\b(?:irm|iwr|Invoke-RestMethod|Invoke-WebRequest)\b[\s\S]{0,160}(?:\||`|\n|\)\s*)\s*(?:iex|Invoke-Expression)\b|\b(?:iex|Invoke-Expression)\b[\s\S]{0,160}\b(?:irm|iwr|Invoke-RestMethod|Invoke-WebRequest|DownloadString)\b|install\.ps1[\s\S]{0,80}\|\s*(?:iex|pwsh|powershell)/i;
  for (const rel of surfaces) {
    const full = path.join(REPO_ROOT, rel);
    const text = readFileSync(full, 'utf8');
    assert.equal(psOneLinerPattern.test(text), false, `${rel} must not advertise an unverified PowerShell one-liner`);
    assert.equal(/-(?:executionpolicy|ep|ex|exec)[\s:]+['"]?(?:bypass|unrestricted)/i.test(text), false, `${rel} must not recommend execution-policy bypass`);
    assert.equal(/npm\s+config\s+set\s+(?:--[\w-]+(?:=[\w-]+)?\s+)*(?:allow-git|allow-scripts)/i.test(text), false, `${rel} must not weaken global npm config`);
  }

  const changelog = readFileSync(path.join(REPO_ROOT, 'public-docs', 'docs', 'docs', 'pages', 'changelog', 'index.md'), 'utf8');
  assert.match(changelog, /^## Unreleased$/m);
  assert.equal(/\bGD-\d+\b/.test(changelog), false, 'public changelog must not leak internal ticket IDs');

  const readme = readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  const marketingHome = readFileSync(path.join(REPO_ROOT, 'public-docs', 'marketing', 'docs', 'pages', 'index.md'), 'utf8');
  const gettingStarted = readFileSync(path.join(REPO_ROOT, 'public-docs', 'docs', 'docs', 'pages', 'getting-started', 'index.md'), 'utf8');
  const cliRef = readFileSync(path.join(REPO_ROOT, 'public-docs', 'docs', 'docs', 'pages', 'getting-started', 'cli-reference.md'), 'utf8');

  assert.ok(readme.includes('https://docs.gutendocs.com/changelog/'));
  assert.ok(marketingHome.includes('https://docs.gutendocs.com/changelog/'));
  for (const docText of [readme, gettingStarted, cliRef]) {
    assert.ok(docText.includes('24.18.0'));
    assert.ok(docText.includes('11.16.0'));
    assert.ok(docText.includes('--allow-git=root'));
  }
  assert.ok(readme.includes('0.0.0 (github PressWOW/gutendocs#<sha>)'));
  assert.ok(cliRef.includes('0.0.0 (github PressWOW/gutendocs#<sha>)'));
  assert.ok(readme.includes('gutendocs init my-docs'));
  assert.ok(gettingStarted.includes('gutendocs init my-docs'));
  // GD-38 browser-only preview boundary remains intact in Getting Started.
  assert.match(gettingStarted, /^### If you only have a browser$/m);

  // skills/gutendocs/SKILL.md required install/update/removal contract
  const skill = readFileSync(path.join(REPO_ROOT, 'skills', 'gutendocs', 'SKILL.md'), 'utf8');
  for (const required of [
    'curl -fsSL https://gutendocs.com/install.sh | bash',
    '[View script](https://gutendocs.com/install.sh)',
    '24.18.0',
    '11.16.0',
    '--allow-git=root',
    '0.0.0 (github PressWOW/gutendocs#<sha>)',
    'Verification pending',
    'GUTENDOCS_COMMIT',
    'GUTENDOCS_REPLACE_SHA',
    'gutendocs init my-docs',
    'npm uninstall -g @presswow/gutendocs',
  ]) {
    assert.ok(skill.includes(required), `skills/gutendocs/SKILL.md missing required installer text: ${required}`);
  }
});

test('GD-39 landing theme invariants hold for public-docs/marketing/themes/landing', () => {
  const landingDir = path.join(REPO_ROOT, 'public-docs', 'marketing', 'themes', 'landing');
  assert.equal(existsSync(landingDir), true, 'public-docs/marketing/themes/landing must exist');

  for (const item of collectFilesRecursive(landingDir)) {
    assert.equal(item.stat.isSymbolicLink(), false, `symlink forbidden in landing theme: ${item.path}`);
    assert.equal(/\.php$/i.test(item.path), false, `PHP forbidden in landing theme: ${item.path}`);
  }
  const styleCss = readFileSync(path.join(landingDir, 'style.css'), 'utf8');
  const themeJson = JSON.parse(readFileSync(path.join(landingDir, 'theme.json'), 'utf8'));
  const stylesCss = themeJson?.styles?.css ?? '';
  const compactStyleCss = styleCss.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ').trim();
  assert.equal(stylesCss, compactStyleCss, 'landing theme.json styles.css must stay exact-synced with style.css');
  const cleanCss = stripCssComments(stylesCss);
  assert.equal(cleanCss.includes('>'), false, 'landing theme styles.css must have zero > combinators');
  assert.equal(/\burl\s*\(\s*['"]?https?:/i.test(cleanCss), false, 'landing theme must not load external assets via url()');
});

test('Phase 2 marketing home ## Install invariants hold for public-docs/marketing/docs/pages/index.md', () => {
  const marketingHome = readFileSync(path.join(REPO_ROOT, 'public-docs', 'marketing', 'docs', 'pages', 'index.md'), 'utf8');
  assert.match(marketingHome, /^## Install$/m, 'marketing home must contain ## Install');

  const workflowIdx = marketingHome.indexOf('## One page, changed in both editors');
  const installIdx = marketingHome.indexOf('## Install');
  assert.ok(workflowIdx > 0 && installIdx > workflowIdx, '## Install must appear after ## One page, changed in both editors');

  const bodyAfterFrontmatter = marketingHome.replace(/^---[\s\S]*?---\n+/, '');
  const paragraphs = bodyAfterFrontmatter.split(/\n\n+/).map((p) => p.trim()).filter(Boolean);
  assert.match(
    paragraphs[0],
    /Writers edit pages in Gutenberg[\s\S]*same local Markdown files/,
    'hero paragraph 1 shared-Markdown workflow text must remain intact',
  );
  assert.match(
    paragraphs[1],
    /^\[Get started\]\(https:\/\/docs\.gutendocs\.com\/getting-started\/\)\s+\[Install\]\(#install\)$/,
    'hero paragraph 2 must place [Install](#install) right beside [Get started](...)',
  );

  // Render real marketing home through parseDocument + buildPostContent + parse5.
  const doc = parseDocument(Buffer.from(marketingHome), registry);
  const renderedHtml = buildPostContent(doc, { blocks: registry.blocks }).replace(/<!--\s*\/?wp:[^>]*-->/g, '');
  const frag = parseFragment(renderedHtml);
  const sections = [];
  const anchors = [];
  const walk = (node) => {
    const attrs = new Map((node.attrs ?? []).map((a) => [a.name, a.value]));
    assert.equal(attrs.has('hidden'), false, 'static marketing HTML must not hide OS options');
    if (node.tagName === 'section' && (attrs.get('class') ?? '').includes('gd-install-option')) {
      sections.push({ os: attrs.get('data-os'), node });
    }
    if (node.tagName === 'a') {
      anchors.push(attrs.get('href') ?? '');
    }
    for (const child of node.childNodes ?? []) walk(child);
  };
  walk(frag);
  assert.deepEqual(sections.map((s) => s.os), ['macos', 'linux', 'windows']);
  assert.ok(anchors.includes('#install'), 'rendered marketing home must include href="#install" jump link');

  const installSection = marketingHome.slice(installIdx);
  assert.equal(/::::tabs\b/.test(installSection), false, '## Install must use install-option, not gutendocs/tabs');
  for (const slug of ['macos', 'linux']) {
    const match = new RegExp(`:::install-option\\s+\\{"slug":"${slug}"[^}]*\\}([\\s\\S]*?):::`).exec(installSection);
    assert.ok(match, `expected closed ${slug} install-option block`);
    assert.ok(match[1].includes('bash / zsh'), `${slug} block must label shell (bash / zsh)`);
    assert.ok(match[1].includes('curl -fsSL https://gutendocs.com/install.sh | bash'), `${slug} block must include install.sh command`);
    assert.match(match[1], /\[View script\]\(https:\/\/gutendocs\.com\/install\.sh\)/i, `${slug} block must link View script`);
    assert.match(match[1], /https:\/\/docs\.gutendocs\.com\/getting-started\/#macos-and-linux/, `${slug} block must link to docs inspection steps`);
    assert.equal(match[1].includes('curl -fsS -o install.sh'), false, `${slug} block must not inline inspection commands on marketing home`);
  }
  const winMatch = /:::install-option\s+\{"slug":"windows"[^}]*\}([\s\S]*?):::/.exec(installSection);
  assert.ok(winMatch, 'expected closed windows install-option block');
  assert.match(winMatch[1], /Verification pending/i, 'windows block must plainly show verification-pending status');
  assert.match(winMatch[1], /https:\/\/docs\.gutendocs\.com\/getting-started\/#windows/, 'windows block must link to docs Windows status and prerequisites');
  const psOneLinerPattern =
    /\b(?:irm|iwr|Invoke-RestMethod|Invoke-WebRequest)\b[\s\S]{0,160}(?:\||`|\n|\)\s*)\s*(?:iex|Invoke-Expression)\b|\b(?:iex|Invoke-Expression)\b[\s\S]{0,160}\b(?:irm|iwr|Invoke-RestMethod|Invoke-WebRequest|DownloadString)\b|install\.ps1[\s\S]{0,80}\|\s*(?:iex|pwsh|powershell)/i;
  assert.equal(psOneLinerPattern.test(winMatch[1]), false, 'windows block must not publish a PowerShell one-liner before Windows proof');
  assert.match(installSection, /\[View script\]\(https:\/\/gutendocs\.com\/install\.sh\)/i);
  assert.match(installSection, /inspect/i);
  assert.match(installSection, /not a stable release|not a stable npm release|moving `main`|current public source/i);
  assert.equal(marketingHome.includes('--allow-git=root'), false, 'marketing home must not repeat raw --allow-git=root npm command (lives in docs/README/SKILL)');
  assert.equal(marketingHome.includes('curl -fsS -o install.sh'), false, 'marketing home must not inline download-and-inspect commands (lives in docs)');
  assert.ok(installSection.includes('https://docs.gutendocs.com/getting-started/'));
  assert.ok(installSection.includes('https://docs.gutendocs.com/getting-started/cli-reference/'));
  assert.ok(installSection.includes('https://docs.gutendocs.com/getting-started/#if-you-only-have-a-browser'));
});
