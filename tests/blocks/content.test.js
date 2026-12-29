import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parseDocument, serializeDocument } from '../../src/content/index.js';
import { discoverBlocks } from '../../src/blocks/index.js';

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

test('inline badge markup survives edits', () => {
  const doc = parse(
    '<!-- wp:paragraph -->\n<p>New <!-- wp:gutendocs/since {"version":"Beta"} /--></p>\n<!-- /wp:paragraph -->',
  );
  assert.match(edit(doc, 'Beta', 'Deprecated'), /wp:gutendocs\/since {"version":"Deprecated"} \/-->/);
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

test('wp-bridge PHP renderers produce semantic HTML, nested tab IDs, escaping, safe/unsafe href filtering, and saved-wrapper pass-through for bundled blocks', () => {
  const importPhpPath = new URL('../../src/wp-bridge/includes/import.php', import.meta.url).pathname;
  const unsafeHrefs = ['javascript:alert(1)', 'java\tscript:alert(1)', 'DATA:text/html,<script>', 'vbscript:x'];
  const safeHrefs = ['https://example.com', 'http://example.com', 'mailto:hi@example.com', 'tel:+15551234', '../guide/', '/docs/', '#sec'];
  const allHrefs = [...unsafeHrefs, ...safeHrefs];

  const phpScript = `
    define('ABSPATH', '/tmp/');
    require ${JSON.stringify(importPhpPath)};

    $empty = (object) ['parsed_block' => ['innerHTML' => '']];
    $callout = gutendocs_render_bundled_block('gutendocs/callout', ['tone' => 'warning', 'title' => 'Watch & <out>'], '<p>Body</p>', $empty);
    $code = gutendocs_render_bundled_block('gutendocs/code', ['language' => 'ts', 'title' => 'a & <b.ts>', 'content' => 'if (x < y && z) {}'], '', $empty);
    $savedPass = gutendocs_render_bundled_block(
      'gutendocs/since',
      ['version' => 'Ignored'],
      '<div class="badge">Beta</div>',
      (object)['parsed_block' => ['innerHTML' => '<div class="badge">Beta</div>']]
    );
    $cards = [];
    foreach (json_decode(${JSON.stringify(JSON.stringify(allHrefs))}, true) as $href) {
      $cards[] = gutendocs_render_bundled_block('gutendocs/card', ['title' => 'T & <x>', 'href' => $href], '', $empty);
    }

    // Nested tabs: outer tabs -> tab 0 -> core/group -> inner tabs -> inner tab 0 & 1
    $outer = [
      'blockName' => 'gutendocs/tabs',
      'innerHTML' => '',
      'innerBlocks' => [
        [
          'blockName' => 'gutendocs/tab',
          'attrs' => ['label' => 'Outer & <A>', 'key' => 'k&<1>'],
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

    echo json_encode([
      'callout' => $callout,
      'code' => $code,
      'savedPass' => $savedPass,
      'cards' => $cards,
      'outerTabsHtml' => $outerTabsHtml,
      'sinceInline' => gutendocs_render_bundled_block('gutendocs/since', ['version' => 'v2.0'], '', $empty),
      'sinceBlock' => gutendocs_render_bundled_block('gutendocs/since', ['version' => 'v2.1'], '<p>Standalone body.</p>', $empty),
    ]);
  `;
  const out = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  assert.equal(
    out.callout,
    '<div class="wp-block-gutendocs-callout" role="note" data-tone="warning"><strong>Watch &amp; &lt;out&gt;</strong><p>Body</p></div>',
  );
  assert.match(out.code, /<span class="gd-code__title">a &amp; &lt;b\.ts&gt;<\/span>/);
  assert.match(out.code, /<code class="gd-code__body language-ts">if \(x &lt; y &amp;&amp; z\) \{\}<\/code>/);
  assert.equal(out.savedPass, '<div class="badge">Beta</div>');
  assert.equal(out.sinceInline, '<span class="wp-block-gutendocs-since"><span>v2.0</span></span>');
  assert.equal(out.sinceBlock, '<span class="wp-block-gutendocs-since"><span>v2.1</span></span><p>Standalone body.</p>');
  assert.match(out.outerTabsHtml, /id="gd-tab-0-0"[^>]*aria-controls="gd-panel-0-0"[^>]*data-gd-tab-key="k&amp;&lt;1&gt;"[^>]*>Outer &amp; &lt;A&gt;<\/button>/);
  assert.match(out.outerTabsHtml, /id="gd-panel-0-0"[^>]*aria-labelledby="gd-tab-0-0"/);
  assert.match(out.outerTabsHtml, /id="gd-tab-1-0"[^>]*aria-controls="gd-panel-1-0"/);
  assert.match(out.outerTabsHtml, /id="gd-panel-1-1"[^>]*aria-labelledby="gd-tab-1-1"[^>]* hidden>/);
  allHrefs.forEach((href, idx) => {
    if (unsafeHrefs.includes(href)) {
      assert.equal(out.cards[idx], '<article class="wp-block-gutendocs-card"><strong>T &amp; &lt;x&gt;</strong></article>');
    } else {
      assert.match(out.cards[idx], /^<article class="wp-block-gutendocs-card"><strong><a href="[^"]+">T &amp; &lt;x&gt;<\/a><\/strong><\/article>$/);
    }
  });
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

test('GD-46 Markdown preservation, inline/block since, core/columns cards, and CRLF code backticks', () => {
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

  // 3. Inline vs block since preservation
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
  assert.match(
    sinceDoc.postContent,
    /<p>Feature <span class="gd-since-inline">v2\.0<\/span> inline text\.<\/p>/,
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
});

test('bundled gutendocs/* blocks enable customClassName, round-trip className cleanly, and render it in PHP', () => {
  const { blocks, directives, fencedCode } = discoverBlocks();
  const registry = { directives, fencedCode };
  const bundledNames = [
    'gutendocs/callout',
    'gutendocs/tabs',
    'gutendocs/tab',
    'gutendocs/code',
    'gutendocs/steps',
    'gutendocs/cards',
    'gutendocs/card',
    'gutendocs/since',
  ];

  for (const name of bundledNames) {
    const plugin = blocks.get(name);
    assert.ok(plugin, `missing bundled block ${name}`);
    assert.notEqual(plugin.metadata.supports?.customClassName, false, `${name} must allow customClassName`);
  }

  // Directive & block round-trip with className (including block style classes and fenced code fallback)
  const source = [
    '---',
    'title: Styled Builtins',
    '---',
    '',
    ':::note {"className":"is-style-highlight custom-note","title":"Heads up"}',
    'Styled callout.',
    ':::',
    '',
    '::::tabs {"className":"is-style-pills"}',
    ':::tab {"className":"panel-a","label":"A"}',
    'Tab A.',
    ':::',
    '::::',
    '',
    ':::steps {"className":"is-style-compact"}',
    '1. First step.',
    ':::',
    '',
    '::::cards {"className":"grid-3"}',
    ':::card {"className":"featured-card","href":"/docs/","title":"Docs"}',
    'Read more.',
    ':::',
    '::::',
    '',
    ':::since {"className":"is-style-accent","version":"1.2.0"}',
    'Added in 1.2.',
    ':::',
    '',
    '<!-- wp:gutendocs/code {"className":"is-style-terminal","content":"npm test","language":"sh","title":"Test"} /-->',
    '',
  ].join('\n');

  const doc = parseDocument(Buffer.from(source), registry);
  assert.deepEqual(serializeDocument(doc), doc.buffer, 'no-op round-trip must stay byte-identical');
  const fresh = parseDocument(Buffer.from('---\ntitle: Styled Builtins\n---\n\n'), registry);
  const regenerated = serializeDocument(fresh, { postContent: doc.postContent }).toString('utf8');
  assert.equal(regenerated, source, 'fresh serialization must preserve className across all bundled blocks');

  // Adding className to a fenced code block preserves it via Gutenberg block markup
  const fencedDoc = parseDocument(Buffer.from('---\ntitle: Code\n---\n\n```sh title="Test"\nnpm test\n```\n'), registry);
  const styledCode = serializeDocument(fencedDoc, {
    postContent: fencedDoc.postContent.replace(
      '<!-- wp:gutendocs/code {',
      '<!-- wp:gutendocs/code {"className":"is-style-terminal",',
    ),
  }).toString('utf8');
  assert.ok(styledCode.includes('<!-- wp:gutendocs/code {"className":"is-style-terminal","language":"sh","title":"Test","content":"npm test"} /-->'));

  // PHP renderers include escaped className on all 8 bundled blocks
  const importPhpPath = new URL('../../src/wp-bridge/includes/import.php', import.meta.url).pathname;
  const phpScript = `
    define('ABSPATH', '/tmp/');
    require ${JSON.stringify(importPhpPath)};
    $empty = (object) ['parsed_block' => ['innerHTML' => '']];
    $tabsRaw = [
      'blockName' => 'gutendocs/tabs',
      'attrs' => ['className' => 'is-style-pills'],
      'innerHTML' => '',
      'innerBlocks' => [
        ['blockName' => 'gutendocs/tab', 'attrs' => ['label' => 'A', 'className' => 'panel-a'], 'innerHTML' => '', 'innerBlocks' => []],
      ],
    ];
    $filtered = gutendocs_filter_tabs_block_data($tabsRaw);
    $tabHtml = gutendocs_render_bundled_block('gutendocs/tab', $filtered['innerBlocks'][0]['attrs'], '<p>A</p>', (object) ['parsed_block' => $filtered['innerBlocks'][0]]);
    echo json_encode([
      'callout' => gutendocs_render_bundled_block('gutendocs/callout', ['tone' => 'tip', 'className' => 'is-style-a  extra"x'], '<p>Hi</p>', $empty),
      'tabs' => gutendocs_render_bundled_block('gutendocs/tabs', $filtered['attrs'], $tabHtml, (object) ['parsed_block' => $filtered]),
      'tabFallback' => gutendocs_render_bundled_block('gutendocs/tab', ['className' => 'solo-tab'], '<p>S</p>', $empty),
      'code' => gutendocs_render_bundled_block('gutendocs/code', ['language' => 'sh', 'title' => 'T', 'content' => 'ls', 'className' => 'is-style-term'], '', $empty),
      'steps' => gutendocs_render_bundled_block('gutendocs/steps', ['className' => 'is-style-compact'], '<ol><li>1</li></ol>', $empty),
      'cards' => gutendocs_render_bundled_block('gutendocs/cards', ['className' => 'grid-3'], '', $empty),
      'card' => gutendocs_render_bundled_block('gutendocs/card', ['title' => 'Docs', 'className' => 'featured-card'], '', $empty),
      'since' => gutendocs_render_bundled_block('gutendocs/since', ['version' => '1.2', 'className' => 'is-style-accent'], '', $empty),
    ]);
  `;
  const rendered = JSON.parse(execFileSync('php', ['-r', phpScript], { encoding: 'utf8' }));
  assert.match(rendered.callout, /^<div class="wp-block-gutendocs-callout is-style-a extra&quot;x" /);
  assert.match(rendered.tabs, /^<div class="wp-block-gutendocs-tabs gd-tabs is-style-pills" /);
  assert.match(rendered.tabs, /<div class="wp-block-gutendocs-tab gd-tabs__panel panel-a" role="tabpanel"/);
  assert.match(rendered.tabFallback, /^<div class="wp-block-gutendocs-tab gd-tabs__panel solo-tab">/);
  assert.match(rendered.code, /^<div class="wp-block-gutendocs-code gd-code is-style-term" /);
  assert.match(rendered.steps, /^<div class="wp-block-gutendocs-steps is-style-compact">/);
  assert.match(rendered.cards, /^<div class="wp-block-gutendocs-cards grid-3">/);
  assert.match(rendered.card, /^<article class="wp-block-gutendocs-card featured-card">/);
  assert.match(rendered.since, /^<span class="wp-block-gutendocs-since is-style-accent">/);
});
