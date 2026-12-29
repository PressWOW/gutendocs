import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discoverBlocks } from '../../src/blocks/index.js';
import { validateConfig } from '../../src/config/index.js';
import { checkProject } from '../../src/content/check.js';
import { parseDocument, serializeDocument } from '../../src/content/index.js';
import { verifyDocumentRoundTrip } from '../../src/content/roundtrip.js';

const registry = discoverBlocks();
const HEADER = '---\ntitle: Layout Directives\n---\n';
const DOC_PATH = 'docs/pages/layout.md';
const OPTS = { path: DOC_PATH, directives: registry.directives, fencedCode: registry.fencedCode };

const parse = (body, opts = {}) => parseDocument(Buffer.from(HEADER + body, 'utf8'), { ...OPTS, ...opts });
const parseRaw = (src, opts = {}) => parseDocument(Buffer.from(src, 'utf8'), { ...OPTS, ...opts });
const save = (doc, postContent, opts = {}) => serializeDocument(doc, { postContent, ...opts }).toString('utf8');
const edit = (doc, before, after, opts = {}) => {
  assert.ok(doc.postContent.includes(before), `Missing in postContent:\n${before}`);
  return save(doc, doc.postContent.replace(before, () => after), opts);
};
const linkHtml = (href, label, extra = '') =>
  `<a class="wp-block-button__link wp-element-button"${href !== null ? ` href="${href}"` : ''}${extra}>${label}</a>`;
const wpBlock = (name, inner, attrs = '') =>
  `<!-- wp:${name}${attrs ? ' ' + attrs : ''} -->\n${inner}\n<!-- /wp:${name} -->`;
const wpBtn = (inner, attrs = '') => wpBlock('button', `<div class="wp-block-button">${inner}</div>`, attrs);
const wpBtns = (items, attrs = '') => wpBlock('buttons', `<div class="wp-block-buttons">${items.join('\n\n')}</div>`, attrs);
const wpPara = (text) => wpBlock('paragraph', `<p>${text}</p>`);

test('core layout directives parse to native WP blocks, handle nesting, empty containers, formatting, fenced examples, and unknown ::slug literals', () => {
  const source = `${HEADER}
::::group
Outer **group** copy.

:::group
Inner group copy.

::button [Inside group](./install.md)
:::
::::

::::columns
:::column
### Writers

::button [Column CTA](./guide.md#start)
:::

:::column
- Plain [Markdown link](./plain.md) stays a paragraph.
:::
::::

::button [**Get** *started* \`now\` :comment[review]fast:comment[] :tooltip[literal]](./getting-started.md "Start here")

:::buttons
::button [Spaced URL](<./my docs/intro.md> "With spaces")
::button [External](https://example.com/docs)
::button [Same Page](#writers)
:::

:::group
:::

::::columns
:::column
:::
::::

:::buttons
:::

\`\`\`markdown
:::group
::button [Literal Example](./not-a-link.md)
:::
\`\`\`

::before stays literal text.

::note [Unknown leaf](./x.md)
`;

  const doc = parseRaw(source);
  const html = doc.postContent;
  assert.match(html, /<!-- wp:group \{"layout":\{"type":"constrained"\}\} -->\n<div class="wp-block-group">/);
  assert.match(html, /<!-- wp:columns -->\n<div class="wp-block-columns">/);
  assert.match(html, /<!-- wp:column -->\n<div class="wp-block-column">/);
  assert.match(
    html,
    /<!-- wp:buttons -->\s*<div class="wp-block-buttons">\s*<!-- wp:button -->\s*<div class="wp-block-button"><a class="wp-block-button__link wp-element-button" href="\.\/install\.md">Inside group<\/a><\/div>\s*<!-- \/wp:button -->\s*<\/div>\s*<!-- \/wp:buttons -->/,
  );
  for (const snippet of [
    linkHtml(
      './getting-started.md',
      '<strong>Get</strong> <em>started</em> <code>now</code> <span data-gd-comment="review" class="gd-comment">fast</span> :tooltip[literal]',
      ' title="Start here"',
    ),
    linkHtml('./my docs/intro.md', 'Spaced URL', ' title="With spaces"'),
    linkHtml('https://example.com/docs', 'External'),
    linkHtml('#writers', 'Same Page'),
    '<li>Plain <a href="./plain.md">Markdown link</a> stays a paragraph.</li>',
    '<p>::before stays literal text.</p>',
    '<p>::note <a href="./x.md">Unknown leaf</a></p>',
  ]) {
    assert.ok(html.includes(snippet), `Missing expected HTML:\n${snippet}`);
  }
  assert.match(html, /<pre class="wp-block-code"><code>:::group\n::button \[Literal Example\]\(\.\/not-a-link\.md\)\n:::<\/code><\/pre>/);
  assert.strictEqual(serializeDocument(doc), doc.buffer);
  assert.deepEqual(verifyDocumentRoundTrip(doc), []);
});

test('byte-preserving patch, standalone-to-buttons upgrade, newly inserted defaults, mixed composition, and lossless fallbacks', () => {
  const crlfSource = `---
title: Preservation
---

Lead __untouched__ line.

[Plain link](./plain.md)

<!-- wp:group -->
<div class="wp-block-group">

Bare group body.

</div>
<!-- /wp:group -->

<!-- wp:group {"layout":{"type":"constrained"}} -->
<div class="wp-block-group">

Prior Gutenberg group.

</div>
<!-- /wp:group -->

<!-- wp:buttons -->
<div class="wp-block-buttons">
<!-- wp:button -->
<div class="wp-block-button"><a class="wp-block-button__link wp-element-button" href="./prior.md">Prior Button</a></div>
<!-- /wp:button -->
</div>
<!-- /wp:buttons -->

:::buttons
::button [Explicit One](./one.md)
::button [Explicit Two](./two.md)
:::

::button [Solo :comment[note]word:comment[] :tooltip[lit]](./solo.md)

:::group
::button [Nested Solo](./nested.md)
:::
`.replaceAll('\n', '\r\n');

  const doc = parseRaw(crlfSource);
  assert.strictEqual(serializeDocument(doc), doc.buffer);
  for (const [from, to, srcFrom, srcTo] of [
    ['Lead', 'Edited', 'Lead', 'Edited'],
    ['Bare group body.', 'Bare group edited.', 'Bare group body.', 'Bare group edited.'],
    ['Prior Gutenberg group.', 'Prior group edited.', 'Prior Gutenberg group.', 'Prior group edited.'],
    ['>Prior Button<', '>Prior Edited<', '>Prior Button<', '>Prior Edited<'],
    ['>word<', '>updated<', 'word:comment[]', 'updated:comment[]'],
  ]) {
    assert.equal(edit(doc, from, to), crlfSource.replace(srcFrom, srcTo));
  }

  // Standalone ::button upgrades to :::buttons (and bumps enclosing :::group -> ::::group)
  const secondBtn = wpBtn(linkHtml('./second.md', 'Second'));
  const upgraded = save(doc, doc.postContent.replace(/(href="\.\/solo\.md"[\s\S]*?<!-- \/wp:button -->)/, `$1\n\n${secondBtn}`));
  assert.ok(upgraded.includes(':::buttons\r\n::button [Solo :comment[note]word:comment[] :tooltip[lit]](./solo.md)\r\n::button [Second](./second.md)\r\n:::'));
  assert.deepEqual(verifyDocumentRoundTrip(parseRaw(upgraded)), []);

  const bumped = save(doc, doc.postContent.replace(/(href="\.\/nested\.md"[\s\S]*?<!-- \/wp:button -->)/, `$1\n\n${secondBtn}`));
  assert.ok(bumped.includes('::::group\r\n:::buttons\r\n::button [Nested Solo](./nested.md)\r\n::button [Second](./second.md)\r\n:::\r\n::::'));
  assert.deepEqual(verifyDocumentRoundTrip(parseRaw(bumped)), []);

  // Shrinking/emptying explicit :::buttons keeps wrapper; styling an existing ::button falls back losslessly
  const stripBtn = (html, href) =>
    html.replace(new RegExp(`\\s*<!-- wp:button -->\\s*<div class="wp-block-button"><a[^>]*href="${href}"[\\s\\S]*?<!-- /wp:button -->`), '');
  const shrunk = save(doc, stripBtn(doc.postContent, '\\./two\\.md'));
  assert.ok(shrunk.includes(':::buttons\r\n::button [Explicit One](./one.md)\r\n:::'));
  const shrunkDoc = parseRaw(shrunk);
  const emptied = save(shrunkDoc, stripBtn(shrunkDoc.postContent, '\\./one\\.md'));
  assert.match(emptied, /:::buttons\r\n(?:\r\n)?:::/);
  assert.deepEqual(verifyDocumentRoundTrip(parseRaw(emptied)), []);

  const styledExisting = edit(
    doc,
    wpBtn(linkHtml('./two.md', 'Explicit Two')),
    wpBtn(linkHtml('./two.md', 'Explicit Two', ' target="_blank" rel="noopener"'), '{"className":"is-style-outline"}'),
  );
  assert.ok(styledExisting.includes('::button [Explicit One](./one.md)'));
  assert.ok(styledExisting.includes('is-style-outline') && styledExisting.includes('target="_blank"'));
  assert.deepEqual(verifyDocumentRoundTrip(parseRaw(styledExisting)), []);

  // Newly inserted default blocks (nested groups, buttons in group, columns, formatted button, empty containers)
  const empty = parse('');
  const constrained = '{"layout":{"type":"constrained"}}';
  const wpGroup = (inner, attrs = constrained) => wpBlock('group', `<div class="wp-block-group">${inner}</div>`, attrs);
  const wpCol = (inner, attrs = '') => wpBlock('column', `<div class="wp-block-column">${inner}</div>`, attrs);
  const wpCols = (inner, attrs = '') => wpBlock('columns', `<div class="wp-block-columns">${inner}</div>`, attrs);
  const savedNew = save(
    empty,
    [
      wpGroup(wpGroup(wpPara('Deep.'))),
      wpGroup(wpBtns([wpBtn(linkHtml('./a.md', 'A')), wpBtn(linkHtml('./b.md', 'B'))])),
      wpCols(`${wpCol(wpPara('Left'))}\n\n${wpCol(wpPara('Right'))}`),
      wpBtns([wpBtn(linkHtml('./start.md', '<strong>Start</strong> <em>here</em> <code>v1</code>', ' title="Begin"'))]),
      wpGroup(''),
      wpCols(''),
      wpBtns([]),
    ].join('\n\n'),
  );
  for (const expected of [
    '::::group\n:::group\nDeep.\n:::\n::::',
    '::::group\n:::buttons\n::button [A](./a.md)\n::button [B](./b.md)\n:::\n::::',
    '::::columns\n:::column\nLeft\n:::\n\n:::column\nRight\n:::\n::::',
    '::button [**Start** *here* `v1`](./start.md "Begin")',
  ]) {
    assert.ok(savedNew.includes(expected), `Missing newly inserted block:\n${expected}`);
  }
  assert.match(savedNew, /\n:{3,}group\n\n?:{3,}\n/);
  assert.match(savedNew, /\n:{3,}columns\n\n?:{3,}\n/);
  assert.match(savedNew, /\n:{3,}buttons\n\n?:{3,}\n/);
  assert.doesNotMatch(savedNew, /<!-- wp:(?:group|columns|column|buttons|button)\b/);
  assert.deepEqual(verifyDocumentRoundTrip(parseRaw(savedNew)), []);

  // Single-factor lossless Gutenberg fallbacks (verifying exact attribute/HTML retention)
  const fallbacks = [
    ['bare group', wpGroup(wpPara('Bare'), ''), ['<!-- wp:group -->'], true],
    ['group tagName', wpBlock('group', `<section class="wp-block-group">${wpPara('Sec')}</section>`, '{"tagName":"section","layout":{"type":"constrained"}}'), ['"tagName":"section"', '<section class="wp-block-group">'], true],
    ['group flex', wpGroup(wpPara('Row'), '{"layout":{"type":"flex"}}'), ['"type":"flex"'], true],
    ['group className', wpBlock('group', `<div class="wp-block-group hero">${wpPara('Hero')}</div>`, '{"className":"hero","layout":{"type":"constrained"}}'), ['"className":"hero"'], true],
    ['columns not stacked', wpBlock('columns', `<div class="wp-block-columns is-not-stacked-on-mobile">${wpCol(wpPara('Col'))}</div>`, '{"isStackedOnMobile":false}'), ['"isStackedOnMobile":false'], false],
    ['column width', wpCols(wpBlock('column', `<div class="wp-block-column" style="flex-basis:33.33%">${wpPara('Sized')}</div>`, '{"width":"33.33%"}')), ['"width":"33.33%"', 'flex-basis:33.33%'], false],
    ['attributed buttons with 1 plain button', wpBtns([wpBtn(linkHtml('./x.md', 'Centered'))], '{"layout":{"type":"flex","justifyContent":"center"}}'), ['<!-- wp:buttons', '"justifyContent":"center"'], false],
    ['outline button', wpBtns([wpBtn(linkHtml('./x.md', 'Outline'), '{"className":"is-style-outline"}')]), ['"className":"is-style-outline"'], false],
    ['colored button', wpBtns([wpBtn('<a class="wp-block-button__link has-white-color has-text-color wp-element-button" href="./x.md">Color</a>', '{"textColor":"white"}')]), ['"textColor":"white"'], false],
    ['width button', wpBtns([wpBtn(linkHtml('./x.md', 'Half'), '{"width":50}')]), ['"width":50'], false],
    ['target button', wpBtns([wpBtn(linkHtml('https://example.com', 'Ext', ' target="_blank"'))]), ['target="_blank"'], false],
    ['rel button', wpBtns([wpBtn(linkHtml('https://example.com', 'Rel', ' rel="nofollow"'))]), ['rel="nofollow"'], false],
    ['tagName button', wpBtns([wpBtn('<button type="button" class="wp-block-button__link wp-element-button">Action</button>', '{"tagName":"button"}')]), ['"tagName":"button"', '<button type="button"'], false],
    ['unlinked button', wpBtns([wpBtn(linkHtml(null, 'No href'))]), ['<!-- wp:button -->', '>No href</a>'], false],
    ['button with br', wpBtns([wpBtn(linkHtml('./x.md', 'Line 1<br>Line 2'))]), ['Line 1<br>Line 2'], false],
  ];
  for (const [label, blockHtml, snippets, forbidDirectives] of fallbacks) {
    const out = save(empty, blockHtml);
    const reparsed = parseRaw(out);
    for (const snippet of snippets) {
      assert.ok(out.includes(snippet), `${label}: serialized output lost ${snippet}`);
      assert.ok(reparsed.postContent.includes(snippet), `${label}: reparsed output lost ${snippet}`);
    }
    if (forbidDirectives) assert.doesNotMatch(out, /^:{2,}(?:group|columns|column|buttons|button)\b/m, label);
    assert.deepEqual(verifyDocumentRoundTrip(reparsed), [], label);
  }

  // Mixed composition: directives inside styled Gutenberg wrappers and styled blocks inside directives
  const mixed = `<!-- wp:columns {"isStackedOnMobile":false} -->
<div class="wp-block-columns is-not-stacked-on-mobile">

:::column
Mixed col.
:::

</div>
<!-- /wp:columns -->

::::columns
<!-- wp:column {"width":"33.33%"} -->
<div class="wp-block-column" style="flex-basis:33.33%">

Sized raw col.

</div>
<!-- /wp:column -->
::::

:::buttons
::button [Primary](./a.md)
<!-- wp:button {"className":"is-style-outline"} -->
<div class="wp-block-button is-style-outline"><a class="wp-block-button__link wp-element-button" href="./b.md">Secondary</a></div>
<!-- /wp:button -->
:::

<!-- wp:buttons {"layout":{"type":"flex","justifyContent":"center"}} -->
<div class="wp-block-buttons">

::button [Centered](./c.md)

</div>
<!-- /wp:buttons -->
`;
  const mixedDoc = parse(mixed);
  assert.strictEqual(serializeDocument(mixedDoc), mixedDoc.buffer);
  assert.deepEqual(verifyDocumentRoundTrip(mixedDoc), []);
  assert.equal(edit(mixedDoc, 'Mixed col.', 'Mixed col edited.'), HEADER + mixed.replace('Mixed col.', 'Mixed col edited.'));
  assert.equal(edit(mixedDoc, '>Centered<', '>Centered Edited<'), HEADER + mixed.replace('[Centered]', '[Centered Edited]'));
});

test('invalid core layout directive syntax and nesting fail with file and line diagnostics', () => {
  const escapedPath = DOC_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const invalidCases = [
    [':::button hint', ':::button\nHi\n:::\n', '4', /::button \[Label\]\(url\)/],
    ['bare ::button', '::button\n', '4', /link|::button/i],
    ['missing space', '::button[Label](./a.md)\n', '4', /space|link|::button/i],
    ['empty label', '::button [](./a.md)\n', '4', /label|empty|link/i],
    ['empty url', '::button [Label]()\n', '4', /url|empty|link/i],
    ['reference link', '::button [Label][ref]\n\n[ref]: ./a.md\n', '4', /reference|inline|link/i],
    ['multiple links', '::button [A](./a.md) [B](./b.md)\n', '4', /single|one|trailing|link/i],
    ['trailing text', '::button [Label](./a.md) extra\n', '4', /trailing|single|only|link/i],
    [':::column at root', ':::column\nOrphan\n:::\n', '4', /columns|parent/i],
    [':::column in :::group', '::::group\n:::column\nNested\n:::\n::::\n', '5', /columns|parent/i],
    ['paragraph in ::::columns', '::::columns\nNot a column\n::::\n', '(?:4|5)', /column/i],
    ['group in ::::columns', '::::columns\n:::group\nNope\n:::\n::::\n', '(?:4|5)', /column/i],
    ['paragraph in :::buttons', ':::buttons\nNot a button\n:::\n', '(?:4|5)', /button/i],
    ['raw block in :::buttons', ':::buttons\n<!-- wp:paragraph -->\n<p>Nope</p>\n<!-- /wp:paragraph -->\n:::\n', '(?:4|5)', /button/i],
    ['[Title] tail on :::group', ':::group[Title]\nBody\n:::\n', '4', /attribute|title|tail|not support|invalid|unexpected/i],
    ['{...} tail on :::group', ':::group {"className":"x"}\nBody\n:::\n', '4', /attribute|tail|not support|invalid|unexpected/i],
    ['[Title] tail on ::::columns', '::::columns[Title]\n::::\n', '4', /attribute|title|tail|not support|invalid|unexpected/i],
    ['{...} tail on :::column', '::::columns\n:::column {"width":"50%"}\nHi\n:::\n::::\n', '5', /attribute|tail|not support|invalid|unexpected/i],
    ['{...} tail on :::buttons', ':::buttons {"layout":{"type":"flex"}}\n:::\n', '4', /attribute|tail|not support|invalid|unexpected/i],
  ];
  for (const [label, body, linePattern, pattern] of invalidCases) {
    assert.throws(
      () => parse(body),
      (err) => {
        assert.match(err.message, new RegExp(`${escapedPath}:${linePattern}:`), `${label}: ${err.message}`);
        assert.match(err.message, pattern, `${label}: ${err.message}`);
        return true;
      },
      label,
    );
  }
});

test('relative .md links in ::button rewrite/restore for preview and participate in gutendocs check diagnostics', async () => {
  const source = '---\ntitle: Preview Links\n---\n\n:::group\n::button [**Read** guide](./target.md#install "Install")\n:::\n\n:::buttons\n::button [Sibling](../other.md)\n::button [Local](#local)\n:::\n';
  const doc = parseRaw(source, {
    path: 'docs/pages/guide/start.md',
    resolveAssetUrl: (rawUrl, _file, resolved) => {
      const hashIdx = rawUrl.indexOf('#');
      return '/preview/' + resolved + (hashIdx >= 0 ? rawUrl.slice(hashIdx) : '');
    },
  });
  assert.match(doc.postContent, /href="\/preview\/docs\/pages\/guide\/target\.md#install"/);
  assert.doesNotMatch(doc.postContent, /#install#install/);
  assert.match(doc.postContent, /href="\/preview\/docs\/pages\/other\.md"/);
  assert.match(doc.postContent, /href="#local"/);
  assert.strictEqual(serializeDocument(doc), doc.buffer);
  assert.equal(edit(doc, '<strong>Read</strong>', '<strong>Open</strong>'), source.replace('**Read**', '**Open**'));
  assert.equal(
    edit(doc, '/preview/docs/pages/guide/target.md#install', '/preview/docs/pages/guide/next.md#setup', {
      restoreAssetUrl: (u) => (u === '/preview/docs/pages/guide/next.md#setup' ? './next.md#setup' : undefined),
    }),
    source.replace('./target.md#install', './next.md#setup'),
  );

  const dir = mkdtempSync(path.join(os.tmpdir(), 'gd-layout-check-'));
  try {
    const pages = path.join(dir, 'docs', 'pages');
    mkdirSync(pages, { recursive: true });
    writeFileSync(path.join(pages, 'index.md'), '---\ntitle: Home\n---\n\n## Install\n\nReady.\n');
    writeFileSync(path.join(pages, 'draft-page.md'), '---\ntitle: Draft\nstatus: draft\n---\n\nWIP.\n');
    writeFileSync(
      path.join(pages, 'buttons.md'),
      '---\ntitle: Buttons Check\n---\n\n::button [Valid](./index.md#install)\n\n:::group\n::button [Nested Broken](./missing.md)\n:::\n\n:::buttons\n::button [Draft](./draft-page.md)\n::button [Bad Cross Anchor](./index.md#does-not-exist)\n::button [Bad Same Anchor](#nope)\n:::\n\n```markdown\n::button [Ignored Fenced](./definitely-missing.md)\n```\n',
    );
    writeFileSync(path.join(pages, 'invalid-nesting.md'), '---\ntitle: Bad\n---\n\n:::column\nOrphan\n:::\n');

    const result = await checkProject(validateConfig({ version: 1, siteTitle: 'Button Link Check' }, { projectRoot: dir }));
    assert.deepEqual(
      result.diagnostics.filter((d) => d.file === 'docs/pages/buttons.md').map((d) => [d.code, d.line]),
      [
        ['broken-link', 8],
        ['draft-link', 12],
        ['broken-anchor', 13],
        ['broken-anchor', 14],
      ],
    );
    assert.deepEqual(
      result.diagnostics.filter((d) => d.file === 'docs/pages/invalid-nesting.md').map((d) => [d.code, d.line]),
      [['parse-invalid', 5]],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
