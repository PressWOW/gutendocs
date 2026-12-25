import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parseDocument, serializeDocument } from '../../src/content/index.js';
import { buildPostContent, discoverBlocks } from '../../src/blocks/index.js';

const fixture = readFileSync(
  new URL('../fixtures/nested-docs/docs/pages/guide/install.md', import.meta.url),
  'utf8',
);
const registry = discoverBlocks();
const parse = (source) => parseDocument(Buffer.from(fixture + '\n' + source), registry);
const edit = (doc, before, after) => {
  assert.ok(doc.postContent.includes(before));
  return serializeDocument(doc, { postContent: doc.postContent.replace(before, after) }).toString();
};

const source = [
  '::::::note[Setup\\] guide]',
  ':::::tabs',
  '::::tab {"key":"sh","label":"Unix"}',
  ':::steps',
  '1. **Install** the package.',
  '2. Run `npm test`.',
  ':::',
  '::::',
  '::::tab {"label":"Windows"}',
  '```ts title="src/main.ts"',
  'if (a < b && c) alert("Hello");',
  '```',
  '::::',
  ':::::',
  '::::::',
  '',
  '::::cards',
  ':::card {"href":"../index.md","title":"Home"}',
  'Go *back*.',
  ':::',
  '::::',
  '',
  ':::since {"version":"v1.2+"}',
  ':::',
  '',
].join('\n');

test('nested fixture preserves untouched Markdown and edits in all six components', () => {
  const doc = parse(source);
  assert.equal(serializeDocument(doc), doc.buffer);
  assert.match(doc.postContent, /wp:gutendocs\/callout {"tone":"note","title":"Setup\] guide"}/);
  for (const [before, after] of [
    ['the package', 'the library'],
    ['Unix', 'Linux'],
    ['src/main.ts', 'index.ts'],
    ['Hello', 'World'],
    ['../index.md","title"', '../other.md","title"'],
    ['back', 'home'],
    ['v1.2+', 'Beta'],
    ['Setup', 'Start'],
  ]) {
    assert.equal(edit(doc, before, after), fixture + '\n' + source.replace(before, after));
  }
});

test('build import retains core blocks, semantic HTML, link destinations and accessible controls', () => {
  const doc = parse(source);
  const html = buildPostContent(doc);
  assert.match(html, /wp:group/);
  assert.match(html, /<ol class="wp-block-list">/);
  assert.match(html, /<a href="\.\.\/index.md">Home<\/a>/);
  assert.match(html, /<em>back<\/em>/);
  assert.match(html, /<span>v1\.2\+<\/span>/);
  assert.match(html, /<div class="wp-block-gutendocs-callout" role="note" data-tone="note"><strong>Setup\] guide<\/strong>/);
  assert.doesNotMatch(html, /<aside\b[^>]*wp-block-gutendocs-callout/);
  assert.match(html, /<span class="gd-code__title">src\/main\.ts<\/span>/);
  assert.match(html, /<div class="gd-code__actions" data-pagefind-ignore="">/);
  assert.match(html, /<button type="button" class="gd-code__copy" data-gd-copy aria-label="Copy code from src\/main\.ts" data-pagefind-ignore="">Copy<\/button>/);
  assert.match(html, /<span class="gd-code__status gd-sr-only" role="status" aria-live="polite" aria-atomic="true" data-pagefind-ignore=""><\/span>/);
  assert.match(html, /role="tablist"/);
  assert.match(html, /aria-controls="gd-panel-0-0".*data-gd-tab-key="sh"/);
  assert.match(html, /role="tabpanel" id="gd-panel-0-1".* hidden>/);
  assert.match(html, /aria-live="polite"/);
  assert.match(html, /<code [^>]*>if \(a &lt; b &amp;&amp; c\) alert\("Hello"\);<\/code>/);
  assert.doesNotMatch(doc.postContent, /role="tablist"/);
});

test('all callout aliases serialize compactly with escaped titles', () => {
  const doc = parse(':::note[A\\]B]\nbody\n:::\n');
  for (const tone of ['tip', 'warning', 'danger']) {
    assert.equal(
      edit(doc, '"note"', JSON.stringify(tone)),
      fixture + '\n:::' + tone + '[A\\]B]\nbody\n:::\n',
    );
  }
});

test('only a titled language fence opts into enhanced code and edited delimiters expand', () => {
  const plain = ['```js', 'a', '```', '', '~~~ title="test"', 'b', '~~~'].join('\n');
  const doc = parse(plain + '\n\n```js title="app.js"\noriginal\n```');
  assert.equal(doc.postContent.match(/<!-- wp:code /g).length, 2);
  assert.equal(doc.postContent.match(/<!-- wp:gutendocs\/code /g).length, 1);
  assert.ok(edit(doc, 'original', '```').endsWith(plain + '\n\n````js title="app.js"\n```\n````'));
  assert.match(
    edit(doc, '"language":"js"', '"extra":true,"language":"js"'),
    /wp:gutendocs\/code .*"extra":true/,
  );
});

test('inline badge markup survives edits and unsafe links cannot become scripts', () => {
  const doc = parse(
    '<!-- wp:paragraph -->\n<p>New <!-- wp:gutendocs/since {"version":"Beta"} /--></p>\n<!-- /wp:paragraph -->',
  );
  assert.match(edit(doc, 'Beta', 'Deprecated'), /wp:gutendocs\/since {"version":"Deprecated"} \/-->/);
  const html = buildPostContent(parse(':::card {"title":"<unsafe>","href":"java\\tscript:alert(1)"}\n:::'));
  assert.match(html, /<strong>&lt;unsafe&gt;<\/strong>/);
});

test('new editor blocks serialize as directives and titled code without a prior source span', () => {
  const doc = parse('');
  const postContent =
    doc.postContent +
    '\n\n<!-- wp:gutendocs/code {"language":"ts","title":"index.ts","content":"let n = 1;"} /-->\n\n<!-- wp:gutendocs/since {"version":"Deprecated"} /-->';
  const saved = serializeDocument(doc, { postContent }).toString();
  assert.match(saved, /```ts title="index.ts"\nlet n = 1;\n```/);
  assert.match(saved, /:::since {"version":"Deprecated"}/);
});

test('opaque Gutenberg wrappers survive build imports', () => {
  const doc = parse(
    '<!-- wp:gutendocs/since {"version":"Beta"} -->\n<div class="badge">Beta</div>\n<!-- /wp:gutendocs/since -->',
  );
  assert.equal(buildPostContent(doc), doc.postContent);
});

test('shared builtin-blocks fixture parses all 8 built-in blocks and preserves untouched Markdown byte-for-byte', () => {
  const builtinFixtureBuf = readFileSync(
    new URL('../fixtures/builtin-blocks/docs/pages/index.md', import.meta.url),
  );
  const doc = parseDocument(builtinFixtureBuf, registry);

  // Collect all block names across the parsed tree
  const found = new Set();
  function walk(nodes) {
    for (const node of nodes) {
      found.add(node.name);
      if (node.children?.length) walk(node.children);
    }
  }
  walk(doc.tree.children);

  for (const expectedBlock of [
    'gutendocs/callout',
    'gutendocs/tabs',
    'gutendocs/tab',
    'gutendocs/code',
    'gutendocs/steps',
    'gutendocs/cards',
    'gutendocs/card',
    'gutendocs/since',
    'core/table',
    'core/code',
  ]) {
    assert.ok(found.has(expectedBlock), `expected shared fixture to include ${expectedBlock}`);
  }

  // Exact byte-for-byte no-op round-trip
  assert.deepEqual(serializeDocument(doc), builtinFixtureBuf);

  // Targeted edit preserves untouched table and plain code fence byte-for-byte
  const edited = serializeDocument(doc, {
    postContent: doc.postContent.replace('Important note', 'Revised note'),
  }).toString('utf8');
  assert.match(edited, /:::note\[Revised note\]/);
  assert.ok(edited.includes('| Table | GFM | Kept byte-for-byte |'));
  assert.ok(edited.includes('```json\n{\n  "preserved": true\n}\n```'));

  // Build HTML output contains semantic wrappers for all built-in blocks
  const buildHtml = buildPostContent(doc);
  assert.match(buildHtml, /<div class="wp-block-gutendocs-callout" role="note"/);
  assert.doesNotMatch(buildHtml, /<aside\b[^>]*wp-block-gutendocs-callout/);
  assert.match(buildHtml, /wp-block-gutendocs-tabs/);
  assert.match(buildHtml, /wp-block-gutendocs-tab/);
  assert.match(buildHtml, /wp-block-gutendocs-code/);
  assert.match(buildHtml, /wp-block-gutendocs-steps/);
  assert.match(buildHtml, /wp-block-gutendocs-cards/);
  assert.match(buildHtml, /wp-block-gutendocs-card/);
  assert.match(buildHtml, /wp-block-gutendocs-since/);
});

test('callout editor.js renders div role="note", BlockControls dropdown, inline RichText title, and preserves InnerBlocks.Content save()', () => {
  const editorPath = new URL('../../src/blocks/callout/editor.js', import.meta.url);
  let registered = null;
  const Fragment = Symbol('Fragment');
  const InnerBlocks = () => null;
  InnerBlocks.Content = Symbol('InnerBlocks.Content');
  const RichText = () => null;
  const BlockControls = () => null;
  const ToolbarGroup = () => null;
  const ToolbarDropdownMenu = () => null;
  const calls = [];
  runInNewContext(
    readFileSync(editorPath, 'utf8'),
    {
      wp: {
        element: {
          createElement: (type, props, ...children) => ({ type, props, children }),
          Fragment,
        },
        blockEditor: {
          BlockControls,
          InnerBlocks,
          RichText,
          useBlockProps: (extra = {}) => ({ ...extra }),
          useInnerBlocksProps: (props = {}) => ({ ...props, children: [] }),
        },
        components: {
          ToolbarDropdownMenu,
          ToolbarGroup,
        },
        blocks: {
          registerBlockType: (name, config) => {
            registered = { name, config };
          },
        },
      },
    },
    { filename: editorPath.pathname },
  );
  assert.equal(registered?.name, 'gutendocs/callout');
  const tree = registered.config.edit({
    attributes: { tone: 'warning', title: 'Watch & <out>' },
    setAttributes: (next) => calls.push(next),
  });
  assert.equal(calls.length, 0, 'callout edit() must not mutate attributes on mount');
  assert.equal(tree.type, Fragment);
  const div = tree.children.find((node) => node?.type === 'div');
  assert.ok(div, 'expected callout container <div>');
  assert.equal(div.props.role, 'note');
  assert.equal(div.props['data-tone'], 'warning');
  const richText = div.children.find(
    (node) => node?.type === RichText && node.props?.className === 'gd-callout__title',
  );
  assert.ok(richText, 'expected direct .gd-callout__title RichText');
  assert.equal(richText.props.tagName, 'strong');
  assert.deepEqual([...richText.props.allowedFormats], []);
  assert.equal(richText.props.value, 'Watch &amp; &lt;out&gt;');
  richText.props.onChange('A &amp; <em>B</em><br> &lt; C\nD');
  assert.equal(calls.at(-1)?.title, 'A & B  < C D');
  const saved = registered.config.save();
  assert.equal(saved.type, InnerBlocks.Content);
});

test('card editor.js renders direct RichText title, Popover Remove type="button", and closes popover when deselected', () => {
  const editorPath = new URL('../../src/blocks/card/editor.js', import.meta.url);
  let registered = null;
  const Fragment = Symbol('Fragment');
  const InnerBlocks = () => null;
  InnerBlocks.Content = Symbol('InnerBlocks.Content');
  const RichText = () => null;
  const BlockControls = () => null;
  const ToolbarGroup = () => null;
  const ToolbarButton = () => null;
  const Popover = () => null;
  const TextControl = () => null;
  const Button = () => null;
  const stateValues = [];
  let cursor = 0;
  const useState = (initial) => {
    const idx = cursor++;
    if (stateValues.length <= idx) stateValues.push(initial);
    return [stateValues[idx], (next) => { stateValues[idx] = next; }];
  };
  const calls = [];
  runInNewContext(
    readFileSync(editorPath, 'utf8'),
    {
      wp: {
        element: {
          createElement: (type, props, ...children) => ({ type, props, children }),
          Fragment,
          useEffect: (fn) => fn(),
          useState,
        },
        blockEditor: {
          BlockControls,
          InnerBlocks,
          RichText,
          useBlockProps: (extra = {}) => ({ ...extra }),
          useInnerBlocksProps: (props = {}) => ({ ...props, children: [] }),
        },
        components: { Button, Popover, TextControl, ToolbarButton, ToolbarGroup },
        blocks: {
          registerBlockType: (name, config) => {
            registered = { name, config };
          },
        },
      },
    },
    { filename: editorPath.pathname },
  );
  assert.equal(registered?.name, 'gutendocs/card');
  const renderCard = (props) => {
    cursor = 0;
    return registered.config.edit(props);
  };
  const tree1 = renderCard({
    attributes: { title: 'Guide', href: '../guide/' },
    isSelected: true,
    setAttributes: (next) => calls.push(next),
  });
  assert.equal(calls.length, 0, 'card edit() must not mutate attributes on mount');
  const article = tree1.children.find((node) => node?.type === 'article');
  assert.ok(article);
  const titleEl = article.children.find((node) => node?.type === RichText);
  assert.equal(titleEl?.props?.tagName, 'strong');
  assert.equal(titleEl?.props?.className, 'gd-card__title is-linked');

  // Open link popover via ToolbarButton
  const toolbarButton = tree1.children[0].children[0].children[0];
  toolbarButton.props.onClick();
  const tree2 = renderCard({
    attributes: { title: 'Guide', href: '../guide/' },
    isSelected: true,
    setAttributes: (next) => calls.push(next),
  });
  const popover = tree2.children.find((node) => node?.type === Popover);
  assert.ok(popover, 'expected Popover when link button clicked');
  const form = popover.children[0];
  const actions = form.children[1].children;
  const removeBtn = actions.find((btn) => btn?.type === Button && btn.props?.isDestructive);
  assert.equal(removeBtn?.props?.type, 'button', 'Remove button must be type="button" inside form');

  // Deselecting closes popover
  const tree3 = renderCard({
    attributes: { title: 'Guide', href: '../guide/' },
    isSelected: false,
    setAttributes: (next) => calls.push(next),
  });
  assert.equal(tree3.children.find((node) => node?.type === Popover), undefined);
});

test('tabs editor.js keeps useSelect referentially stable, selects tabs without stealing focus, and cancels rAF on unmount', () => {
  const editorPath = new URL('../../src/blocks/tabs/editor.js', import.meta.url);
  let registered = null;
  const InnerBlocks = () => null;
  InnerBlocks.Content = Symbol('InnerBlocks.Content');
  const selectCalls = [];
  const cleanups = [];
  const cancelled = [];
  const tabBlocksSource = [
    { clientId: 'tab-1', name: 'gutendocs/tab', attributes: { label: 'Unix' } },
    { clientId: 'tab-2', name: 'gutendocs/tab', attributes: { label: 'Windows' } },
  ];
  let lastSelector = null;
  const mockSelect = () => ({
    getBlocks: () => tabBlocksSource,
    getSelectedBlockClientId: () => 'unrelated-block',
    hasSelectedInnerBlock: () => false,
  });
  const windowStub = {
    requestAnimationFrame: () => 42,
    cancelAnimationFrame: (id) => cancelled.push(id),
    getComputedStyle: () => ({ direction: 'ltr' }),
  };
  runInNewContext(
    readFileSync(editorPath, 'utf8'),
    {
      window: windowStub,
      wp: {
        element: {
          createContext: () => ({ Provider: Symbol('Provider') }),
          createElement: (type, props, ...children) => ({ type, props, children }),
          useEffect: (fn) => {
            const cleanup = fn();
            if (typeof cleanup === 'function') cleanups.push(cleanup);
          },
          useRef: (initial) => ({ current: initial }),
          useState: (initial) => [initial, () => {}],
        },
        blockEditor: {
          InnerBlocks,
          useBlockProps: (extra = {}) => ({ ...extra }),
          useInnerBlocksProps: (props = {}) => ({ ...props, children: [] }),
        },
        blocks: {
          createBlock: () => ({ clientId: 'tab-new' }),
          registerBlockType: (name, config) => {
            registered = { name, config };
          },
        },
        data: {
          useSelect: (fn) => {
            lastSelector = fn;
            return fn(mockSelect);
          },
          useDispatch: () => ({
            insertBlock: () => {},
            selectBlock: (...args) => selectCalls.push(args),
            updateBlockAttributes: () => {},
          }),
        },
      },
    },
    { filename: editorPath.pathname },
  );
  const tree = registered.config.edit({ clientId: 'tabs-root' });
  assert.equal(lastSelector(mockSelect).tabBlocks, tabBlocksSource, 'tabBlocks should preserve store reference');
  const provider = tree.children[0];
  const tabBar = provider.children[0];
  const tabItems = tabBar.children[0];
  const activeInput = tabItems[0].children[1];
  activeInput.props.onFocus();
  assert.deepEqual(selectCalls.at(-1), ['tab-1', null], 'focusing label selects tab without stealing focus');

  const inactiveButton = tabItems[1];
  inactiveButton.props.onKeyDown({
    key: 'ArrowLeft',
    currentTarget: { closest: () => null },
    preventDefault: () => {},
    stopPropagation: () => {},
  });
  assert.deepEqual(selectCalls.at(-1), ['tab-1', null], 'keyboard tab switch selects tab without focus fight');
  for (const cleanup of cleanups) cleanup();
  assert.deepEqual(cancelled, [42], 'unmount must cancel pending requestAnimationFrame');
});

test('wp-bridge Live View PHP renderers match static build HTML for bundled blocks, nested tabs, and local renderPlan edge cases', () => {
  const importPhpPath = new URL('../../src/wp-bridge/includes/import.php', import.meta.url).pathname;
  const phpScript = `
    define('ABSPATH', '/tmp/');
    require ${JSON.stringify(importPhpPath)};

    $callout = gutendocs_render_bundled_block('gutendocs/callout', ['tone' => 'warning', 'title' => 'Watch & <out>'], '<p>Body</p>', null);
    $cardSafe = gutendocs_render_bundled_block('gutendocs/card', ['title' => 'Home', 'href' => '../index.md'], '<p>Go</p>', null);
    $cardUnsafe = gutendocs_render_bundled_block('gutendocs/card', ['title' => '<unsafe>', 'href' => "java\\tscript:alert(1)"], '', null);

    // Nested tabs: outer tabs -> tab 0 -> core/group -> inner tabs -> inner tab 0 & 1
    $outer = [
      'blockName' => 'gutendocs/tabs',
      'innerHTML' => '',
      'innerBlocks' => [
        [
          'blockName' => 'gutendocs/tab',
          'attrs' => ['label' => 'Outer A', 'key' => 'a'],
          'innerHTML' => '',
          'innerBlocks' => [
            [
              'blockName' => 'core/group',
              'innerHTML' => '<div></div>',
              'innerBlocks' => [
                [
                  'blockName' => 'gutendocs/tabs',
                  'innerHTML' => '',
                  'innerBlocks' => [
                    ['blockName' => 'gutendocs/tab', 'attrs' => ['label' => 'Inner 1'], 'innerHTML' => '', 'innerBlocks' => []],
                    ['blockName' => 'gutendocs/tab', 'attrs' => ['label' => 'Inner 2'], 'innerHTML' => '', 'innerBlocks' => []],
                  ],
                ],
              ],
            ],
          ],
        ],
        [
          'blockName' => 'gutendocs/tab',
          'attrs' => ['label' => 'Outer B'],
          'innerHTML' => '',
          'innerBlocks' => [],
        ],
      ],
    ];
    $filteredOuter = gutendocs_filter_tabs_block_data($outer);
    $filteredInner = gutendocs_filter_tabs_block_data($filteredOuter['innerBlocks'][0]['innerBlocks'][0]['innerBlocks'][0]);
    $innerPanel0 = gutendocs_render_bundled_block('gutendocs/tab', [], '<p>I1</p>', (object)['parsed_block' => $filteredInner['innerBlocks'][0]]);
    $innerPanel1 = gutendocs_render_bundled_block('gutendocs/tab', [], '<p>I2</p>', (object)['parsed_block' => $filteredInner['innerBlocks'][1]]);
    $innerTabsHtml = gutendocs_render_bundled_block('gutendocs/tabs', [], $innerPanel0 . $innerPanel1, (object)['parsed_block' => $filteredInner]);
    $outerPanel0 = gutendocs_render_bundled_block('gutendocs/tab', [], $innerTabsHtml, (object)['parsed_block' => $filteredOuter['innerBlocks'][0]]);
    $outerPanel1 = gutendocs_render_bundled_block('gutendocs/tab', [], '<p>OB</p>', (object)['parsed_block' => $filteredOuter['innerBlocks'][1]]);
    $outerTabsHtml = gutendocs_render_bundled_block('gutendocs/tabs', [], $outerPanel0 . $outerPanel1, (object)['parsed_block' => $filteredOuter]);

    // Local renderPlan block edge cases (empty object vs array, false/0/null/default-null, demo/hint text tag)
    $plan = [
      'tag' => 'aside',
      'classAttr' => 'wp-block-demo-hint',
      'text' => ['tag' => 'strong', 'attribute' => 'label'],
      'data' => [
        ['attr' => 'meta', 'suffix' => 'meta'],
        ['attr' => 'items', 'suffix' => 'items'],
        ['attr' => 'flag', 'suffix' => 'flag'],
        ['attr' => 'count', 'suffix' => 'count'],
        ['attr' => 'nullable', 'suffix' => 'nullable'],
        ['attr' => 'nested', 'suffix' => 'nested'],
      ],
    ];
    $wpBlock = (object)[
      'parsed_block' => ['innerHTML' => ''],
      'block_type' => (object)[
        'attributes' => [
          'label' => ['type' => 'string'],
          'meta' => ['type' => 'object'],
          'items' => ['type' => 'array'],
          'flag' => ['type' => 'boolean'],
          'count' => ['type' => 'integer'],
          'nullable' => ['type' => 'null', 'default' => null],
          'nested' => ['type' => 'object'],
        ],
      ],
    ];
    $localHtml = gutendocs_render_local_plan_block(
      $plan,
      [
        'label' => 'Tip & <hint>',
        'meta' => [],
        'items' => [],
        'flag' => false,
        'count' => 0,
        'nested' => ['b' => 2, 'a' => 'x/y'],
      ],
      '<p>Inside</p>',
      $wpBlock
    );

    echo json_encode([
      'callout' => $callout,
      'cardSafe' => $cardSafe,
      'cardUnsafe' => $cardUnsafe,
      'outerTabsHtml' => $outerTabsHtml,
      'localHtml' => $localHtml,
    ]);
  `;
  const out = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  assert.equal(
    out.callout,
    '<div class="wp-block-gutendocs-callout" role="note" data-tone="warning"><strong>Watch &amp; &lt;out&gt;</strong><p>Body</p></div>',
  );
  assert.equal(
    out.cardSafe,
    '<article class="wp-block-gutendocs-card"><strong><a href="../index.md">Home</a></strong><p>Go</p></article>',
  );
  assert.equal(
    out.cardUnsafe,
    '<article class="wp-block-gutendocs-card"><strong>&lt;unsafe&gt;</strong></article>',
  );
  assert.match(out.outerTabsHtml, /id="gd-tab-0-0"[^>]*aria-controls="gd-panel-0-0"/);
  assert.match(out.outerTabsHtml, /id="gd-panel-0-0"[^>]*aria-labelledby="gd-tab-0-0"/);
  assert.match(out.outerTabsHtml, /id="gd-tab-1-0"[^>]*aria-controls="gd-panel-1-0"/);
  assert.match(out.outerTabsHtml, /id="gd-panel-1-1"[^>]*aria-labelledby="gd-tab-1-1"[^>]* hidden>/);
  assert.equal(
    out.localHtml,
    '<aside class="wp-block-demo-hint" data-meta="{}" data-items="[]" data-flag="false" data-count="0" data-nullable="null" data-nested="{&quot;a&quot;:&quot;x/y&quot;,&quot;b&quot;:2}"><strong>Tip &amp; &lt;hint&gt;</strong><p>Inside</p></aside>',
  );
});

test('all 8 bundled editor.js scripts mount with zero setAttributes calls, keep save contracts, escape card titles, and drop parent lock on card', () => {
  const cardBlockJson = JSON.parse(
    readFileSync(new URL('../../src/blocks/card/block.json', import.meta.url), 'utf8'),
  );
  assert.equal(Object.hasOwn(cardBlockJson, 'parent'), false, 'gutendocs/card must not lock parent to gutendocs/cards');

  const bundled = [
    { slug: 'callout', name: 'gutendocs/callout', populated: { tone: 'tip', title: 'Heads & <up>' }, expectNullSave: false },
    { slug: 'tabs', name: 'gutendocs/tabs', populated: {}, expectNullSave: false },
    { slug: 'tab', name: 'gutendocs/tab', populated: { label: 'Unix & <macOS>', key: 'unix' }, expectNullSave: false },
    { slug: 'code', name: 'gutendocs/code', populated: { language: 'ts', title: 'a & <b.ts>', content: 'const a = 1 < 2 && 3;' }, expectNullSave: true },
    { slug: 'steps', name: 'gutendocs/steps', populated: {}, expectNullSave: false },
    { slug: 'cards', name: 'gutendocs/cards', populated: {}, expectNullSave: false },
    { slug: 'card', name: 'gutendocs/card', populated: { title: 'Docs & <API>', href: '../api/' }, expectNullSave: false },
    { slug: 'since', name: 'gutendocs/since', populated: { version: 'v2.0' }, expectNullSave: false },
  ];

  for (const entry of bundled) {
    const editorUrl = new URL(`../../src/blocks/${entry.slug}/editor.js`, import.meta.url);
    const Fragment = Symbol('Fragment');
    const InnerBlocks = () => null;
    InnerBlocks.Content = Symbol('InnerBlocks.Content');
    const RichText = () => null;
    const PlainText = () => null;
    const noopComp = () => null;
    const TabsProvider = Symbol('TabsProvider');
    const TabsContext = { Provider: TabsProvider };
    const tabList = [
      { clientId: 'tab-1', name: 'gutendocs/tab', attributes: { label: 'One' } },
      { clientId: 'tab-2', name: 'gutendocs/tab', attributes: { label: 'Two' } },
    ];
    let registered = null;
    const registeredFormats = [];
    const setCalls = [];
    const windowStub = {
      __gutendocsTabsContext: TabsContext,
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      getComputedStyle: () => ({ direction: 'ltr' }),
    };

    runInNewContext(
      readFileSync(editorUrl, 'utf8'),
      {
        window: windowStub,
        wp: {
          richText: {
            registerFormatType: (name, settings) => {
              registeredFormats.push({ name, settings });
            },
          },
          element: {
            createContext: () => TabsContext,
            createElement: (type, props, ...children) => ({ type, props, children }),
            Fragment,
            useContext: () => 'tab-1',
            useEffect: (fn) => {
              const cleanup = fn();
              if (typeof cleanup === 'function') cleanup();
            },
            useRef: (initial) => ({ current: initial }),
            useState: (initial) => [initial, () => {}],
          },
          blockEditor: {
            BlockControls: noopComp,
            InnerBlocks,
            InspectorControls: noopComp,
            PlainText,
            RichText,
            useBlockProps: (extra = {}) => ({ ...extra }),
            useInnerBlocksProps: (props = {}) => ({ ...props, children: [] }),
          },
          components: {
            Button: noopComp,
            PanelBody: noopComp,
            Popover: noopComp,
            TextControl: noopComp,
            ToolbarButton: noopComp,
            ToolbarDropdownMenu: noopComp,
            ToolbarGroup: noopComp,
          },
          blocks: {
            createBlock: (name, attributes) => ({ clientId: 'new-1', name, attributes }),
            registerBlockType: (name, config) => {
              registered = { name, config };
            },
          },
          data: {
            useSelect: (fn) =>
              fn(() => ({
                getBlocks: () => tabList,
                getSelectedBlockClientId: () => null,
                hasSelectedInnerBlock: () => false,
              })),
            useDispatch: () => ({
              insertBlock: () => {},
              selectBlock: () => {},
              updateBlockAttributes: () => {},
            }),
          },
        },
      },
      { filename: editorUrl.pathname },
    );

    if (entry.slug === 'since') {
      assert.equal(registeredFormats.length, 1, 'since editor.js must register gutendocs/inline-since format');
      assert.equal(registeredFormats[0].name, 'gutendocs/inline-since');
      assert.equal(registeredFormats[0].settings.tagName, 'span');
      assert.equal(registeredFormats[0].settings.className, 'gd-since-inline');
    }

    assert.equal(registered?.name, entry.name);
    for (const [label, attrs] of [['empty', {}], ['populated', entry.populated]]) {
      const tree = registered.config.edit({
        clientId: `${entry.slug}-1`,
        attributes: attrs,
        isSelected: false,
        setAttributes: (next) => setCalls.push({ label, next }),
      });
      assert.ok(tree, `${entry.name} (${label}) should render a tree`);
    }
    assert.deepEqual(setCalls, [], `${entry.name} must not call setAttributes on mount (zero dirty state)`);

    const saved = registered.config.save();
    if (entry.expectNullSave) {
      assert.equal(saved, null, `${entry.name} save() must return null`);
    } else {
      assert.equal(saved?.type, InnerBlocks.Content, `${entry.name} save() must return InnerBlocks.Content`);
    }

    if (entry.slug === 'card') {
      const tree = registered.config.edit({
        clientId: 'card-escape',
        attributes: { title: 'Docs & <API>', href: '../api/' },
        isSelected: false,
        setAttributes: (next) => setCalls.push(next),
      });
      const article = tree.children.find((node) => node?.type === 'article');
      const richText = article.children.find((node) => node?.type === RichText);
      assert.equal(richText.props.value, 'Docs &amp; &lt;API&gt;');
      richText.props.onChange('One &amp; <b>Two</b><br> &lt; Three\nFour');
      assert.equal(setCalls.at(-1)?.title, 'One & Two  < Three Four');
    }
  }
});

test('GD-46 Markdown preservation, inline/block since, core/columns cards, CRLF code backticks, escaped titles, and unsafe href parity', () => {
  const importPhpPath = new URL('../../src/wp-bridge/includes/import.php', import.meta.url).pathname;
  const stripComments = (html) => html.replace(/\n?<!--\s*\/?wp:[\s\S]*?-->\n?/g, '').trim();

  // 1. Existing ::::cards preserved byte-for-byte on unrelated edit
  const cardsDocSource = [
    '---',
    'title: Cards Preservation',
    '---',
    '',
    'Intro paragraph before cards.',
    '',
    '::::cards',
    ':::card {"href":"https://example.com/a","title":"Alpha & <One>"}',
    'First card **body**.',
    ':::',
    '',
    ':::card {"title":"Unlinked Beta"}',
    'Second card body.',
    ':::',
    '::::',
    '',
    'Outro paragraph after cards.',
    '',
  ].join('\n');
  const cardsDoc = parseDocument(Buffer.from(cardsDocSource), registry);
  assert.deepEqual(serializeDocument(cardsDoc), cardsDoc.buffer);
  const editedCardsDoc = serializeDocument(cardsDoc, {
    postContent: cardsDoc.postContent.replace('Intro paragraph before cards.', 'Updated intro paragraph.'),
  }).toString('utf8');
  const expectedCardsBlock = cardsDocSource.slice(cardsDocSource.indexOf('::::cards'), cardsDocSource.indexOf('Outro paragraph'));
  assert.ok(editedCardsDoc.includes(expectedCardsBlock), 'untouched ::::cards block must survive unrelated edit byte-for-byte');

  // 2. Standalone card + core/columns containing two gutendocs/card blocks round-trip byte-for-byte on unrelated edit
  const columnsSource = [
    '---',
    'title: Columns Cards',
    '---',
    '',
    'Lead text.',
    '',
    ':::card {"href":"../solo/","title":"Solo Card"}',
    'Full-width standalone card.',
    ':::',
    '',
    '<!-- wp:columns -->',
    '<div class="wp-block-columns">',
    '<!-- wp:column -->',
    '<div class="wp-block-column">',
    '<!-- wp:gutendocs/card {"title":"Left & <1>","href":"/left/"} -->',
    '<!-- wp:paragraph -->',
    '<p>Left column content.</p>',
    '<!-- /wp:paragraph -->',
    '<!-- /wp:gutendocs/card -->',
    '</div>',
    '<!-- /wp:column -->',
    '<!-- wp:column -->',
    '<div class="wp-block-column">',
    '<!-- wp:gutendocs/card {"title":"Right"} -->',
    '<!-- wp:paragraph -->',
    '<p>Right column content.</p>',
    '<!-- /wp:paragraph -->',
    '<!-- /wp:gutendocs/card -->',
    '</div>',
    '<!-- /wp:column -->',
    '</div>',
    '<!-- /wp:columns -->',
    '',
  ].join('\n');
  const columnsDoc = parseDocument(Buffer.from(columnsSource), registry);
  assert.deepEqual(serializeDocument(columnsDoc), columnsDoc.buffer);
  const columnsEdited = serializeDocument(columnsDoc, {
    postContent: columnsDoc.postContent.replace('Lead text.', 'Edited lead text.'),
  }).toString('utf8');
  const colsSlice = columnsSource.slice(columnsSource.indexOf('<!-- wp:columns -->'));
  assert.ok(columnsEdited.includes(colsSlice), 'core/columns + gutendocs/card must stay byte-for-byte identical on unrelated edit');
  const columnsHtml = buildPostContent(columnsDoc);
  assert.match(columnsHtml, /<div class="wp-block-columns">[\s\S]*<div class="wp-block-column">[\s\S]*<article class="wp-block-gutendocs-card"><strong><a href="\/left\/">Left &amp; &lt;1&gt;<\/a><\/strong>/);
  assert.match(columnsHtml, /<article class="wp-block-gutendocs-card"><strong>Right<\/strong>/);

  // 3. Inline vs block since preservation and build/PHP parity
  const sinceSource = [
    '---',
    'title: Since Variants',
    '---',
    '',
    'First paragraph.',
    '',
    '<!-- wp:paragraph -->',
    '<p>Feature <!-- wp:gutendocs/since {"version":"v2.0"} /--> inline text.</p>',
    '<!-- /wp:paragraph -->',
    '',
    ':::since {"version":"v2.1"}',
    'Standalone body.',
    ':::',
    '',
    ':::since {"version":"v2.2"}',
    ':::',
    '',
  ].join('\n');
  const sinceDoc = parseDocument(Buffer.from(sinceSource), registry);
  assert.deepEqual(serializeDocument(sinceDoc), sinceDoc.buffer);
  const sinceEdited = serializeDocument(sinceDoc, {
    postContent: sinceDoc.postContent.replace('First paragraph.', 'Changed first paragraph.'),
  }).toString('utf8');
  assert.ok(sinceEdited.includes('<p>Feature <!-- wp:gutendocs/since {"version":"v2.0"} /--> inline text.</p>'));
  assert.ok(sinceEdited.includes(':::since {"version":"v2.1"}\nStandalone body.\n:::'));
  assert.ok(sinceEdited.includes(':::since {"version":"v2.2"}\n:::'));
  const sinceBuild = buildPostContent(sinceDoc);
  assert.match(
    sinceBuild,
    /<p>Feature <span class="gd-since-inline">v2\.0<\/span> inline text\.<\/p>/,
  );
  assert.match(
    sinceBuild,
    /<span class="wp-block-gutendocs-since"><span>v2\.1<\/span><\/span><!-- wp:paragraph -->\n<p>Standalone body\.<\/p>/,
  );

  // 4. CRLF + code backticks preserved and delimiter expands cleanly on edit
  const crlfSource =
    '---\r\ntitle: CRLF Code\r\n---\r\n\r\nLead line.\r\n\r\n```ts title="a & <b.ts>"\r\nconst tick = "`ok`";\r\n```\r\n';
  const crlfDoc = parseDocument(Buffer.from(crlfSource), registry);
  assert.deepEqual(serializeDocument(crlfDoc), crlfDoc.buffer);
  const crlfUnrelated = serializeDocument(crlfDoc, {
    postContent: crlfDoc.postContent.replace('Lead line.', 'Edited lead.'),
  }).toString('utf8');
  assert.ok(crlfUnrelated.endsWith('```ts title="a & <b.ts>"\r\nconst tick = "`ok`";\r\n```\r\n'));
  const crlfExpanded = serializeDocument(crlfDoc, {
    postContent: crlfDoc.postContent.replace('`ok`', '```nested```'),
  }).toString('utf8');
  assert.ok(crlfExpanded.includes('````ts title="a & <b.ts>"\r\nconst tick = "```nested```";\r\n````\r\n'));

  // 5. Escaped & / < / > titles and unsafe vs safe href parity across buildPostContent and PHP Live View
  const calloutEscDoc = parseDocument(Buffer.from(':::warning[Watch & <check>]\nBody.\n:::\n'), registry);
  const calloutBuild = stripComments(buildPostContent(calloutEscDoc));
  const codeEscDoc = parseDocument(Buffer.from('```ts title="a & <b.ts>"\nif (x < y && z) {}\n```\n'), registry);
  const codeBuild = stripComments(buildPostContent(codeEscDoc));
  const tabEscDoc = parseDocument(Buffer.from('::::tabs\n:::tab {"key":"k&<1>","label":"A & <B>"}\nHi.\n:::\n::::\n'), registry);
  const tabBuild = stripComments(buildPostContent(tabEscDoc));

  const unsafeHrefs = ['javascript:alert(1)', 'java\tscript:alert(1)', 'DATA:text/html,<script>', 'vbscript:x'];
  const safeHrefs = ['https://example.com', 'http://example.com', 'mailto:hi@example.com', 'tel:+15551234', '../guide/', '/docs/', '#sec'];
  const cardCases = [...unsafeHrefs, ...safeHrefs].map((href) => {
    const doc = parseDocument(
      Buffer.from(`:::card ${JSON.stringify({ title: 'T & <x>', href })}\n:::\n`),
      registry,
    );
    return { href, buildHtml: stripComments(buildPostContent(doc)) };
  });

  const phpScript = `
    define('ABSPATH', '/tmp/');
    require ${JSON.stringify(importPhpPath)};
    $empty = (object) array('parsed_block' => array('innerHTML' => ''));
    $tabs_data = gutendocs_filter_tabs_block_data(array(
      'blockName' => 'gutendocs/tabs',
      'innerHTML' => '',
      'innerBlocks' => array(
        array('blockName' => 'gutendocs/tab', 'attrs' => array('key' => 'k&<1>', 'label' => 'A & <B>'), 'innerHTML' => '', 'innerBlocks' => array()),
      ),
    ));
    $tab_html = gutendocs_render_bundled_block('gutendocs/tab', array(), '<p>Hi.</p>', (object) array('parsed_block' => $tabs_data['innerBlocks'][0]));
    $tabs_html = gutendocs_render_bundled_block('gutendocs/tabs', array(), $tab_html, (object) array('parsed_block' => $tabs_data));
    $cards = array();
    foreach (json_decode(${JSON.stringify(JSON.stringify([...unsafeHrefs, ...safeHrefs]))}, true) as $href) {
      $cards[] = gutendocs_render_bundled_block('gutendocs/card', array('title' => 'T & <x>', 'href' => $href), '', $empty);
    }
    echo json_encode(array(
      'callout' => gutendocs_render_bundled_block('gutendocs/callout', array('tone' => 'warning', 'title' => 'Watch & <check>'), '<p>Body.</p>', $empty),
      'code' => gutendocs_render_bundled_block('gutendocs/code', array('language' => 'ts', 'title' => 'a & <b.ts>', 'content' => 'if (x < y && z) {}'), '', $empty),
      'tabs' => $tabs_html,
      'sinceInline' => gutendocs_render_bundled_block('gutendocs/since', array('version' => 'v2.0'), '', $empty),
      'sinceBlock' => gutendocs_render_bundled_block('gutendocs/since', array('version' => 'v2.1'), '<p>Standalone body.</p>', $empty),
      'cards' => $cards,
    ));
  `;
  const phpOut = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  assert.equal(phpOut.callout, calloutBuild);
  assert.equal(phpOut.code, codeBuild);
  assert.equal(phpOut.tabs, tabBuild);
  assert.equal(phpOut.sinceInline, '<span class="wp-block-gutendocs-since"><span>v2.0</span></span>');
  assert.equal(phpOut.sinceBlock, '<span class="wp-block-gutendocs-since"><span>v2.1</span></span><p>Standalone body.</p>');

  cardCases.forEach(({ href, buildHtml }, idx) => {
    assert.equal(phpOut.cards[idx], buildHtml, `card parity mismatch for href=${JSON.stringify(href)}`);
    if (unsafeHrefs.includes(href)) {
      assert.equal(buildHtml, '<article class="wp-block-gutendocs-card"><strong>T &amp; &lt;x&gt;</strong></article>');
    } else {
      assert.match(buildHtml, /^<article class="wp-block-gutendocs-card"><strong><a href="[^"]+">T &amp; &lt;x&gt;<\/a><\/strong><\/article>$/);
    }
  });
});
