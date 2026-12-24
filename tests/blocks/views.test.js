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
