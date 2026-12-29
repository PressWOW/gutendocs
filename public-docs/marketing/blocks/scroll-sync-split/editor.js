(() => {
  'use strict';

  const { createElement: h } = wp.element;
  const { useBlockProps } = wp.blockEditor;

  const PAIRS = [
    [
      [
        h('div', { className: 'gd-pane-label', key: 'l' }, 'Gutenberg'),
        h('h3', { className: 'gd-paper__title', key: 't' }, 'Getting started'),
        h('p', { key: 'p' }, 'Welcome to your new site. This page is a plain Markdown file on your disk.'),
      ],
      [
        h('div', { className: 'gd-pane-label', key: 'l' }, 'Markdown (.md)'),
        h('pre', { key: 'c' }, h('b', null, '# Getting started'), '\n\nWelcome to your new site. This page is a plain Markdown file on your disk.'),
      ],
    ],
    [
      [h('h3', { key: 't' }, 'What to do first'), h('div', { className: 'gd-note', key: 'n' }, 'Check the launch date before publishing')],
      [h('pre', { key: 'c' }, h('b', null, '## :comment['), h('i', null, 'Check the launch date before publishing]'), 'What to do first', h('b', null, ':comment[]'))],
    ],
    [
      [h('ol', { key: 'o' },
        h('li', null, 'Edit this page in Gutenberg.'),
        h('li', null, 'Ask your agent to draft the next one.'),
        h('li', null, 'Publish the static site.'),
      )],
      [h('pre', { key: 'c' }, ':::steps\n1. Edit this page in Gutenberg.\n2. Ask your agent to draft the next one.\n3. Publish the static site.\n:::')],
    ],
    [
      [h('div', { className: 'gd-manuscript__terminal', key: 'm' }, h('div', null, 'Terminal'), h('code', null, 'gutendocs build'))],
      [h('pre', { key: 'c' }, '```sh title="Terminal"\ngutendocs build\n```')],
    ],
  ];

  wp.blocks.registerBlockType('marketing/scroll-sync-split', {
    edit: () =>
      h(
        'div',
        useBlockProps({ className: 'gd-scroll-track is-editor-preview' }),
        h(
          'div',
          { className: 'gd-manuscript gd-frame' },
          PAIRS.map(([paper, raw], idx) =>
            h('div', { className: 'gd-pair', key: idx },
              h('div', { className: 'gd-paper' }, paper),
              h('div', { className: 'gd-raw' }, raw),
            ),
          ),
        ),
      ),
    save: () => null,
  });
})();
