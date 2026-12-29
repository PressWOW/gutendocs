(() => {
  'use strict';

  const { createElement: h } = wp.element;
  const { useBlockProps } = wp.blockEditor;
  const LABELS = ['Callout', 'Tabs', 'Steps', 'Code', 'Tooltip', 'Columns', 'Cards', 'Custom block', 'WordPress core blocks'];

  wp.blocks.registerBlockType('marketing/block-explorer', {
    edit: () =>
      h(
        'div',
        useBlockProps({ className: 'gd-explorer-studio gd-frame' }),
        h(
          'div',
          { className: 'gd-explorer__choices', 'aria-hidden': 'true' },
          LABELS.map((label, i) =>
            h('span', { key: label, className: 'gd-explorer__choice-preview' + (i ? '' : ' is-active') }, label),
          ),
        ),
        h(
          'div',
          { className: 'gd-explorer__split' },
          h('div', { className: 'gd-explorer__raw' },
            h('div', { className: 'gd-pane-label' }, 'Markdown (.md)'),
            h('pre', { className: 'gd-explorer__syntax' },
              h('b', null, ':::tip'), h('i', null, '[Start here]'), '\nThis page takes about five minutes.\n', h('b', null, ':::'),
            ),
          ),
          h('div', { className: 'gd-explorer__paper' },
            h('div', { className: 'gd-pane-label' }, 'In Gutenberg & on your site'),
            h('div', { className: 'gd-explorer__render' },
              h('div', { className: 'gd-explorer__callout', role: 'note' },
                h('strong', null, 'Start here'), 'This page takes about five minutes.',
              ),
            ),
          ),
        ),
      ),
    save: () => null,
  });
})();
