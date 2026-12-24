import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { parseFragment } from 'parse5';
import { buildPostContent, discoverBlocks } from '../../src/blocks/index.js';
import { parseDocument } from '../../src/content/index.js';

const registry = discoverBlocks();

// Adapt just the DOM operations used by the two reader scripts. Test the HTML
// generated for build imports, including its real IDs, labels and code text.
function page(markdown, storage, clipboard) {
  const doc = parseDocument(Buffer.from('---\ntitle: Demo\n---\n' + markdown), registry);
  const document = parseFragment(buildPostContent(doc));
  const window = { addEventListener() {}, getComputedStyle: () => ({ direction: 'ltr' }) };
  Object.defineProperty(window, 'localStorage', { get: storage });
  function decorate(node) {
    const attrs = new Map(node.attrs?.map(({ name, value }) => [name, value]));
    const matches = (selector) => {
      if (selector === 'pre > code') return node.tagName === 'code' && node.parentNode.tagName === 'pre';
      if (selector.startsWith('.')) return attrs.get('class')?.split(' ').includes(selector.slice(1));
      const [, key, value] = /^\[([\w-]+)(?:="([^"]+)")?\]$/.exec(selector);
      return attrs.has(key) && (value === undefined || attrs.get(key) === value);
    };
    const listeners = {};
    const children = (node.childNodes ?? []).map(decorate);
    const descendants = children.flatMap((child) => [child, ...child.descendants]);
    return Object.assign(node, {
      descendants,
      matches,
      hidden: attrs.has('hidden'),
      textContent:
        node.nodeName === '#text' ? node.value : children.map((child) => child.textContent).join(''),
      getAttribute: (key) => attrs.get(key) ?? null,
      setAttribute: (key, value) => attrs.set(key, value),
      removeAttribute: (key) => attrs.delete(key),
      closest: (selector) => (matches(selector) ? node : node.parentNode?.closest(selector)),
      querySelectorAll: (selector) => descendants.filter((child) => child.matches(selector)),
      querySelector: (selector) => descendants.find((child) => child.matches(selector)),
      addEventListener: (type, handler) => {
        listeners[type] = handler;
      },
      emit: (type, target = node, key) => listeners[type]({ target, key, preventDefault() {} }),
      focus: () => {
        document.activeElement = node;
      },
    });
  }
  decorate(document);
  let reset;
  for (const { files } of registry.blocks.values()) {
    if (!files.viewScript) continue;
    runInNewContext(
      readFileSync(files.viewScript, 'utf8'),
      {
        document,
        window,
        navigator: { clipboard },
        setTimeout(fn) {
          reset = fn;
        },
        clearTimeout() {},
      },
      { filename: files.viewScript },
    );
  }
  return { document, reset: () => reset() };
}

function tabs(label, key) {
  return [
    '::::tabs',
    ':::tab {"label":"Other"}',
    'A',
    ':::',
    ':::tab ' + JSON.stringify({ label, key }),
    'B',
    ':::',
    '::::',
    '',
  ].join('\n');
}
const groups = tabs('Linux', 'sh') + tabs('Shell', 'sh') + tabs('Linux');

test('arrow navigation wraps and Home/End move focus, selection and visibility with storage blocked', () => {
  const { document } = page(groups, () => {
    throw new Error('blocked');
  });
  const list = document.querySelector('[role="tablist"]');
  const buttons = list.querySelectorAll('[role="tab"]');
  const panels = document.querySelectorAll('[role="tabpanel"]');
  for (const [key, i] of [
    ['ArrowLeft', 1],
    ['ArrowRight', 0],
    ['End', 1],
    ['Home', 0],
  ]) {
    list.emit('keydown', buttons[1 - i], key);
    assert.equal(document.activeElement, buttons[i]);
    assert.equal(buttons[i].getAttribute('aria-controls'), panels[i].getAttribute('id'));
    assert.equal(buttons[i].getAttribute('tabindex'), '0');
    assert.equal(buttons[1 - i].getAttribute('tabindex'), '-1');
    assert.equal(panels[i].hidden, false);
    assert.equal(panels[1 - i].hidden, true);
    assert.deepEqual(
      document.querySelectorAll('[aria-selected="true"]').map((tab) => tab.textContent),
      i ? ['Linux', 'Shell', 'Linux'] : ['Other', 'Other', 'Other'],
    );
  }
});

test('click selection persists and restores matching keys and labels', () => {
  const saved = new Map();
  const storage = () => ({
    getItem: (key) => saved.get(key),
    setItem: (key, value) => saved.set(key, value),
  });
  const { document } = page(groups, storage);
  const list = document.querySelector('[role="tablist"]');
  list.emit('click', list.querySelectorAll('[role="tab"]')[1]);
  const next = page(groups, storage).document;
  assert.deepEqual(
    next.querySelectorAll('[aria-selected="true"]').map((tab) => tab.textContent),
    ['Linux', 'Shell', 'Linux'],
  );
});

test('copy includes only raw code, reports success or rejection and resets', async () => {
  const raw = '  a && b < c\n  // "hello"';
  let copied;
  const clipboard = {
    writeText(text) {
      copied = text;
    },
  };
  const { document, reset } = page('```js title="app.js"\n' + raw + '\n```', undefined, clipboard);
  const title = document.querySelector('.gd-code__title');
  const actions = document.querySelector('.gd-code__actions');
  const button = document.querySelector('[data-gd-copy]');
  const status = document.querySelector('[role="status"]');
  assert.equal(title.getAttribute('data-pagefind-ignore'), null, 'code title must remain searchable');
  assert.equal(actions.getAttribute('data-pagefind-ignore'), '', 'code actions must be excluded from Pagefind');
  assert.equal(button.getAttribute('data-pagefind-ignore'), '', 'copy button must be excluded from Pagefind');
  assert.equal(status.getAttribute('data-pagefind-ignore'), '', 'copy status must be excluded from Pagefind');
  assert.equal(status.getAttribute('aria-live'), 'polite');
  await button.emit('click');
  assert.equal(copied, raw);
  assert.equal(button.textContent, 'Copied!');
  assert.match(status.textContent, /Copied/);
  assert.equal(button.getAttribute('data-pagefind-ignore'), '');
  reset();
  assert.equal(button.textContent, 'Copy');
  assert.equal(status.textContent, '');
  assert.equal(button.getAttribute('data-pagefind-ignore'), '');
  clipboard.writeText = async () => {
    throw new Error('blocked');
  };
  await button.emit('click');
  assert.match(status.textContent, /failed/);
});

test('plain .gd-prose pre.wp-block-code gets progressive copy control, copies full long command, is idempotent, and skips enhanced/empty/custom blocks', async () => {
  const longCmd = 'kestrel verify --manifest /var/backups/daily.json';
  const html = [
    '<div class="gd-prose">',
    `<pre class="wp-block-code"><code>${longCmd}</code></pre>`,
    '<pre class="wp-block-code"><code>   \n  </code></pre>',
    '<div class="wp-block-gutendocs-code gd-code" data-gd-code>',
    '<div class="gd-code__header"><button type="button" class="gd-code__copy" data-gd-copy>Copy</button><span class="gd-code__status"></span></div>',
    '<pre class="wp-block-code gd-code__pre"><code>enhanced-code</code></pre>',
    '</div>',
    '</div>',
    '<div class="custom-prose"><pre class="wp-block-code"><code>custom-theme-code</code></pre></div>',
  ].join('');

  const root = parseFragment(html);

  function decorateNode(node) {
    const attrs = new Map(node.attrs?.map(({ name, value }) => [name, value]));
    const listeners = {};
    const getChildren = () => (node.childNodes ?? []).filter((c) => typeof c.tagName === 'string');
    const getAllDescendants = () => {
      const out = [];
      for (const child of node.childNodes ?? []) {
        if (typeof child.tagName === 'string') {
          out.push(child, ...child.getAllDescendants());
        }
      }
      return out;
    };
    const matches = (selector) => {
      if (selector === 'pre > code') {
        return node.tagName === 'code' && node.parentNode?.tagName === 'pre';
      }
      if (selector === '.gd-prose pre.wp-block-code') {
        const cls = (attrs.get('class') ?? '').split(/\s+/);
        if (node.tagName !== 'pre' || !cls.includes('wp-block-code')) return false;
        let cur = node.parentNode;
        while (cur) {
          if ((cur.getAttribute?.('class') ?? '').split(/\s+/).includes('gd-prose')) return true;
          cur = cur.parentNode;
        }
        return false;
      }
      if (selector.startsWith('.')) {
        return (attrs.get('class') ?? '').split(/\s+/).includes(selector.slice(1));
      }
      const attrMatch = /^\[([\w-]+)(?:="([^"]+)")?\]$/.exec(selector);
      if (attrMatch) {
        const [, key, value] = attrMatch;
        return attrs.has(key) && (value === undefined || attrs.get(key) === value);
      }
      return false;
    };
    const decorated = Object.assign(node, {
      getAllDescendants,
      matches,
      _text: node.nodeName === '#text' ? node.value : null,
      getAttribute: (key) => attrs.get(key) ?? null,
      setAttribute: (key, value) => attrs.set(key, String(value)),
      removeAttribute: (key) => attrs.delete(key),
      hasAttribute: (key) => attrs.has(key),
      closest: (selector) => (matches(selector) ? decorated : decorated.parentNode?.closest?.(selector) ?? null),
      querySelectorAll: (selector) => getAllDescendants().filter((child) => child.matches(selector)),
      querySelector: (selector) => getAllDescendants().find((child) => child.matches(selector)) ?? null,
      insertBefore(newChild, refChild) {
        if (!this.childNodes) this.childNodes = [];
        if (newChild.parentNode?.childNodes) {
          const oldIdx = newChild.parentNode.childNodes.indexOf(newChild);
          if (oldIdx !== -1) newChild.parentNode.childNodes.splice(oldIdx, 1);
        }
        newChild.parentNode = this;
        const idx = refChild ? this.childNodes.indexOf(refChild) : -1;
        if (idx === -1) this.childNodes.push(newChild);
        else this.childNodes.splice(idx, 0, newChild);
        return newChild;
      },
      appendChild(child) {
        return this.insertBefore(child, null);
      },
      addEventListener: (type, handler) => {
        if (!listeners[type]) listeners[type] = [];
        listeners[type].push(handler);
      },
      emit: async (type, target = decorated) => {
        for (const fn of listeners[type] ?? []) {
          await fn({ target, preventDefault() {} });
        }
      },
    });
    Object.defineProperties(decorated, {
      children: {
        configurable: true,
        get() {
          return getChildren();
        },
      },
      textContent: {
        configurable: true,
        get() {
          if (this.nodeName === '#text') return this._text ?? '';
          if (this._text !== null) return this._text;
          return (this.childNodes ?? []).map((c) => c.textContent ?? '').join('');
        },
        set(v) {
          this._text = String(v);
          this.childNodes = [];
        },
      },
    });
    for (const child of node.childNodes ?? []) {
      child.parentNode = decorated;
      decorateNode(child);
    }
    return decorated;
  }

  const document = decorateNode(root);
  document.createElement = (tag) =>
    decorateNode({ tagName: tag.toLowerCase(), attrs: [], childNodes: [], parentNode: null });

  let copied = null;
  let reset;
  const clipboard = {
    async writeText(text) {
      copied = text;
    },
  };
  const viewScriptPath = registry.blocks.get('gutendocs/code').files.viewScript;
  const scriptSrc = readFileSync(viewScriptPath, 'utf8');

  // Execute twice to verify idempotency
  for (let run = 0; run < 2; run += 1) {
    runInNewContext(
      scriptSrc,
      {
        document,
        window: {},
        navigator: { clipboard },
        setTimeout(fn) {
          reset = fn;
        },
        clearTimeout() {},
      },
      { filename: viewScriptPath },
    );
  }

  const plainWrappers = document.querySelectorAll('.gd-plain-code');
  assert.equal(plainWrappers.length, 1, 'only the single non-empty plain .gd-prose pre.wp-block-code must be wrapped');

  const wrapper = plainWrappers[0];
  const plainPre = wrapper.querySelector('[data-gd-plain-code]');
  assert.ok(plainPre, 'enhanced plain <pre> must carry data-gd-plain-code');
  assert.equal(plainPre.getAttribute('tabindex'), '0', 'plain <pre> must receive tabindex="0" for keyboard scroll');

  const actions = wrapper.querySelector('.gd-plain-code__actions');
  assert.ok(actions);
  assert.equal(wrapper.children[0], plainPre, 'plain <pre> precedes actions in DOM so flex places code left and Copy right');
  assert.equal(wrapper.children[1], actions);
  assert.equal(actions.getAttribute('data-pagefind-ignore'), '');

  const button = wrapper.querySelector('.gd-plain-code__copy');
  assert.ok(button);
  assert.equal(button.getAttribute('type'), 'button');
  assert.equal(button.getAttribute('aria-label'), 'Copy code');
  assert.equal(button.getAttribute('data-gd-copy'), '');
  assert.equal(button.getAttribute('data-pagefind-ignore'), '');
  assert.equal(button.textContent, 'Copy');

  const status = wrapper.querySelector('[role="status"]');
  assert.ok(status);
  assert.equal(status.getAttribute('aria-live'), 'polite');
  assert.equal(status.getAttribute('aria-atomic'), 'true');
  assert.equal(status.getAttribute('data-pagefind-ignore'), '');

  // Click copies exact 50-char command without truncation or button text
  await button.emit('click');
  assert.equal(copied, longCmd);
  assert.equal(button.textContent, 'Copied!');
  assert.equal(button.getAttribute('data-copied'), 'true');
  assert.equal(status.textContent, 'Copied to clipboard.');

  reset();
  assert.equal(button.textContent, 'Copy');
  assert.equal(button.getAttribute('data-copied'), null);
  assert.equal(status.textContent, '');

  // Rejection path sets data-copy-error="true" and announces failure
  clipboard.writeText = async () => {
    throw new Error('blocked');
  };
  await button.emit('click');
  assert.equal(button.textContent, 'Copy failed');
  assert.equal(button.getAttribute('data-copy-error'), 'true');
  assert.equal(status.textContent, 'Copy failed.');
  reset();
  assert.equal(button.textContent, 'Copy');
  assert.equal(status.textContent, '');

  // Scroll-end preservation: when pre is scrolled to the end and button text narrows clientWidth
  // (e.g. Copy -> Copied! or Copy failed -> Copy), scrollLeft stays pinned at scrollWidth - clientWidth;
  // start (0) and mid-scroll (60) positions remain untouched.
  plainPre.scrollWidth = 450;
  Object.defineProperty(plainPre, 'clientWidth', {
    configurable: true,
    get() {
      if (button.textContent === 'Copy failed') return 260;
      if (button.textContent === 'Copied!') return 281;
      return 293;
    },
  });

  // 1. At end -> Copied! (narrower clientWidth) -> reset (wider clientWidth)
  clipboard.writeText = async (text) => {
    copied = text;
  };
  plainPre.scrollLeft = plainPre.scrollWidth - plainPre.clientWidth; // 157
  await button.emit('click');
  assert.equal(button.textContent, 'Copied!');
  assert.equal(status.textContent, 'Copied to clipboard.');
  assert.equal(plainPre.scrollLeft, 450 - 281, 'scrollLeft must pin to new end when clientWidth narrows on Copied!');
  reset();
  assert.equal(button.textContent, 'Copy');
  assert.equal(status.textContent, '');
  assert.equal(plainPre.scrollLeft, 450 - 293, 'scrollLeft must stay pinned at end after reset');

  // 2. At end -> Copy failed (even narrower clientWidth) -> reset
  clipboard.writeText = async () => {
    throw new Error('blocked');
  };
  plainPre.scrollLeft = plainPre.scrollWidth - plainPre.clientWidth; // 157
  await button.emit('click');
  assert.equal(button.textContent, 'Copy failed');
  assert.equal(status.textContent, 'Copy failed.');
  assert.equal(plainPre.scrollLeft, 450 - 260, 'scrollLeft must pin to new end when clientWidth narrows on Copy failed');
  reset();
  assert.equal(button.textContent, 'Copy');
  assert.equal(status.textContent, '');
  assert.equal(plainPre.scrollLeft, 450 - 293, 'scrollLeft must stay pinned at end after failure reset');

  // 3. Start (0) and mid-scroll (60) positions are NEVER shifted
  clipboard.writeText = async (text) => {
    copied = text;
  };
  for (const pos of [0, 60]) {
    plainPre.scrollLeft = pos;
    await button.emit('click');
    assert.equal(status.textContent, 'Copied to clipboard.');
    assert.equal(plainPre.scrollLeft, pos, `scrollLeft (${pos}) must not change on Copied!`);
    reset();
    assert.equal(status.textContent, '');
    assert.equal(plainPre.scrollLeft, pos, `scrollLeft (${pos}) must not change on reset`);
  }

  // Custom theme pre outside .gd-prose and enhanced [data-gd-code] pre were NOT marked data-gd-plain-code
  const allMarkedPlain = document.querySelectorAll('[data-gd-plain-code]');
  assert.equal(allMarkedPlain.length, 1);
});
